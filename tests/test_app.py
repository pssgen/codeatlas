"""Adding codebases, settings and the web API, end to end against Neo4j. No network and no real model is used."""
import io
import json
import stat
import time
import zipfile

import pytest
from fastapi.testclient import TestClient

from atlas import agent, graph, jobs, models, pipeline, settings, sources
from atlas.db import AtlasError, run
from atlas.server import app


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    """Keep tests away from the user's own codebases, settings and credential store."""
    vault = {}
    monkeypatch.setattr(sources, "CODEBASES", tmp_path / "codebases")
    monkeypatch.setattr(graph, "DIR", tmp_path / "graphs")
    monkeypatch.setattr(settings, "FILE", tmp_path / "settings.json")
    monkeypatch.setattr(settings, "_store", lambda a, k: vault.update({a: k}) if k else vault.pop(a, None))
    monkeypatch.setattr(settings, "secret", lambda p, u: vault.get(settings._account(p, u)))
    monkeypatch.setattr(jobs, "start_embedding", lambda name, job=None: None)  # loads a large model
    for k in ("ATLAS_PROVIDER", "ATLAS_MODEL"):
        monkeypatch.delenv(k, raising=False)
    return vault


@pytest.fixture
def api():
    yield TestClient(app)
    for r in run("MATCH (r:Repo) WHERE r.name STARTS WITH 'atlas-test-' RETURN r.name AS n"):
        pipeline.forget(r["n"])


def make_zip(files, **attrs):
    b = io.BytesIO()
    with zipfile.ZipFile(b, "w", zipfile.ZIP_DEFLATED) as z:
        for n, c in files.items():
            i = zipfile.ZipInfo(n)
            i.external_attr = attrs.get(n, 0)
            z.writestr(i, c)
    return b.getvalue()


def finish(api, r):
    assert r.status_code == 202, r.text
    for _ in range(300):
        j = api.get("/api/jobs/" + r.json()["id"]).json()
        if j["state"] not in ("queued", "running"):
            return j
        time.sleep(0.1)
    raise AssertionError("job did not finish")


GOOD = {"proj/main.py": "def main():\n    helper()\n\n\ndef helper():\n    return 1\n", "proj/evil.exe": "MZ", "proj/node_modules/x/index.js": "function no(){}", "proj/README.md": "# Hi\n"}


def test_upload_then_explore_then_remove(api):
    j = finish(api, api.post("/api/codebases/upload", params={"filename": "atlas-test-up.zip"}, content=make_zip(GOOD)))
    assert j["state"] == "done", j
    name, root = j["repo"], sources.CODEBASES / "atlas-test-up"
    assert name == "atlas-test-up" and sorted(p.name for p in root.iterdir()) == ["README.md", "main.py"]  # only source is written
    assert j["graph"] and j["shown"] <= j["seconds"] + 1
    start = api.get(f"/api/codebases/{name}/graph").json()
    assert {n["name"] for n in start["nodes"]} >= {"main", "helper"} and [l["lines"] for l in start["links"]] == [[2]]
    main = next(n["id"] for n in start["nodes"] if n["name"] == "main")
    assert api.get(f"/api/codebases/{name}/graph/node/{main}").json()["callees"][0]["name"] == "helper"
    assert api.post(f"/api/codebases/{name}/graph/expand", json={"id": main, "have": [main]}).json()["nodes"][1]["name"] == "helper"
    assert api.get(f"/api/codebases/{name}/graph/node/9999").status_code == 400 and api.get("/api/codebases/..%5Cx/graph").status_code in (400, 404)
    assert [c["kind"] for c in api.get("/api/codebases").json()["codebases"] if c["name"] == name] == ["upload"]
    q = lambda text: api.post(f"/api/codebases/{name}/graph/query", json={"q": text}).json()
    assert [r["name"] for r in q("what calls helper")["refs"]] == ["main"] and q("why is it slow?") == {"type": "ask"}
    assert api.get(f"/api/codebases/{name}/graph/place").json()["files"] == 1 and api.get(f"/api/codebases/{name}/graph/tree").json()[0]["path"] == "main.py"
    assert api.get(f"/api/codebases/{name}/graph/place", params={"path": "nope"}).status_code == 400
    assert api.get(f"/api/codebases/{name}/lines", params={"path": "../x", "start": 1, "end": 2}).status_code == 404
    assert api.delete(f"/api/codebases/{name}").status_code == 200
    assert not root.exists() and api.delete(f"/api/codebases/{name}").status_code == 404


def test_local_folder_is_read_in_place_and_never_deleted(api, tmp_path):
    src = tmp_path / "atlas-test-folder"
    src.mkdir()
    (src / "a.py").write_text("def a(): pass\n")
    assert finish(api, api.post("/api/codebases/folder", json={"path": str(src)}))["state"] == "done"
    again = api.post("/api/codebases/folder", json={"path": str(src)})
    assert again.status_code == 409 and again.json()["repo"] == "atlas-test-folder"
    (src / "b.py").write_text("def b(): pass\n")
    assert finish(api, api.post("/api/codebases/atlas-test-folder/refresh"))["state"] == "done"
    assert api.get("/api/codebases/atlas-test-folder/graph/search", params={"q": "b"}).json()[0]["name"] == "b"
    api.delete("/api/codebases/atlas-test-folder")
    assert (src / "a.py").exists()


def test_failures_are_explained_and_leave_nothing_behind(api, tmp_path):
    (tmp_path / "atlas-test-empty").mkdir()
    j = finish(api, api.post("/api/codebases/folder", json={"path": str(tmp_path / "atlas-test-empty")}))
    assert j["state"] == "failed" and "No supported source code" in j["error"]
    j = finish(api, api.post("/api/codebases/upload", params={"filename": "atlas-test-bad.zip"}, content=b"not a zip"))
    assert j["state"] == "failed" and "not a readable ZIP" in j["error"]
    assert not any(c["name"].startswith("atlas-test-") for c in api.get("/api/codebases").json()["codebases"])
    assert not list(sources.CODEBASES.glob("*"))
    for path in ("relative", "C:\\", "/", str(tmp_path / "missing")):
        assert api.post("/api/codebases/folder", json={"path": path}).status_code == 400
    assert api.post("/api/codebases/upload", params={"filename": "x.zip"}, content=b"").status_code == 400


def test_upload_size_limit(api, monkeypatch):
    monkeypatch.setattr(sources, "MAX_UPLOAD", 10)
    r = api.post("/api/codebases/upload", params={"filename": "x.zip"}, content=b"x" * 11)
    assert r.status_code == 400 and "larger than" in r.json()["error"]


@pytest.mark.parametrize("name", ["../evil.py", "a/../../evil.py", "/etc/evil.py", "C:/evil.py", "..\\evil.py", "a.py:stream.py"])
def test_unsafe_zip_paths(tmp_path, name):
    z, dest = tmp_path / "x.zip", tmp_path / "out" / "in"
    dest.mkdir(parents=True)
    z.write_bytes(make_zip({"ok.py": "x=1", name: "x=1"}))
    with pytest.raises(AtlasError, match="unsafe path"):
        sources.unpack(z, dest)
    assert not list(tmp_path.rglob("evil*"))


def test_zip_symlinks_reserved_names_and_bombs(tmp_path, monkeypatch):
    z, dest = tmp_path / "x.zip", tmp_path / "out"
    dest.mkdir()
    z.write_bytes(make_zip({"p/a.py": "x=1", "p/link.py": "/etc/passwd", "p/con.py": "x", "p/big.py": "0" * (sources.MAX_FILE + 1)}, **{"p/link.py": (stat.S_IFLNK | 0o777) << 16}))
    sources.unpack(z, dest)
    assert [p.name for p in dest.rglob("*")] == ["a.py"]
    monkeypatch.setattr(sources, "MAX_TOTAL", 100)
    z.write_bytes(make_zip({f"{i}.py": "0" * 60 for i in range(3)}))
    with pytest.raises(AtlasError, match="more than 2 GB"):
        sources.unpack(z, dest)


@pytest.mark.parametrize("text,url,name", [
    ("https://github.com/a/b", "https://github.com/a/b", "b"), ("github.com/a/b.git", "https://github.com/a/b.git", "b"), ("a/b", "https://github.com/a/b", "b"),
    (" https://github.com/a/b/tree/main/src?x=1#L3 ", "https://github.com/a/b", "b"), ("https://gitlab.com/g/s/p/-/blob/main/x.py", "https://gitlab.com/g/s/p", "p"),
    ("https://git.example.org:8443/team/app/", "https://git.example.org:8443/team/app", "app")])
def test_git_urls(text, url, name):
    assert sources.parse_git_url(text) == (url, name)


@pytest.mark.parametrize("text", ["git@host:a/b", "file:///etc", "https://x/--upload-pack=evil", "ext::sh -c id", "http://h/a/b", "https://user:pw@h/a/b", "-x", "hello", "https://github.com"])
def test_rejected_git_urls(text):
    with pytest.raises(AtlasError):
        sources.parse_git_url(text)


def test_only_managed_copies_can_be_deleted(tmp_path):
    (tmp_path / "mine").mkdir()
    for p in (tmp_path / "mine", tmp_path, sources.CODEBASES):
        sources.CODEBASES.mkdir(exist_ok=True)
        with pytest.raises(AtlasError):
            sources.remove_tree(p)


def test_settings_never_return_the_key(api, home):
    assert api.get("/api/settings").json()["active"] is None
    f = {"provider": "openai", "model": "some-model"}
    assert "Enter an API key" in api.put("/api/settings", json=f).json()["error"]
    r = api.put("/api/settings", json={**f, "api_key": "sk-very-secret"})
    assert r.json()["active"]["model"] == "some-model" and next(p for p in r.json()["providers"] if p["id"] == "openai")["has_key"]
    assert "sk-very-secret" not in r.text + api.get("/api/settings").text + settings.FILE.read_text()
    assert settings.active().key == "sk-very-secret"
    bad = api.put("/api/settings", json={"provider": "openai", "model": 5, "api_key": "sk-very-secret"})
    assert bad.status_code == 422 and "sk-very-secret" not in bad.text
    assert api.delete("/api/settings/keys/openai").json()["active"] is None and not home


def test_a_saved_key_is_not_sent_to_a_different_server(api):
    api.put("/api/settings", json={"provider": "custom", "model": "m", "base_url": "https://good.example/v1", "api_key": "k1"})
    assert settings.resolve("custom", "m", "https://good.example/v1").key == "k1"
    assert settings.resolve("custom", "m", "https://evil.example/v1").key is None
    assert settings.resolve("openai", "m", "https://evil.example", "k").base_url == "https://api.openai.com/v1"  # fixed for known providers
    for url in ("ftp://x", "http://public.example/v1", "https://u:p@x/v1", "nonsense", ""):
        with pytest.raises(AtlasError):
            settings.resolve("custom", "m", url)


def test_asking_without_a_model_says_so(api):
    finish(api, api.post("/api/codebases/upload", params={"filename": "atlas-test-ask.zip"}, content=make_zip(GOOD)))
    r = api.post("/api/codebases/atlas-test-ask/ask", json={"question": "What does `helper` do?"})
    found, end = [json.loads(l) for l in r.text.splitlines()]  # the matching code is still shown
    assert found["type"] == "relevant" and found["lit"] and end["code"] == "no_model"


def test_ask_streams_progress_and_hides_internal_errors(api, monkeypatch):
    finish(api, api.post("/api/codebases/upload", params={"filename": "atlas-test-ask.zip"}, content=make_zip(GOOD)))
    api.put("/api/settings", json={"provider": "ollama", "model": "m"})

    def fake(repo, q, model, emit, history, fresh):
        emit({"type": "text", "text": "hi"})
        if q == "boom":
            raise RuntimeError("secret detail")
        return {"answer": f"{len(history)}", "citations": [], "steps": [], "model": "m"}

    monkeypatch.setattr(agent, "ask", fake)
    ask = lambda q, h=[]: [json.loads(l) for l in api.post("/api/codebases/atlas-test-ask/ask", json={"question": q, "history": h}).text.splitlines()]
    assert [e["type"] for e in ask("hello", [{"question": "a", "answer": "b"}])] == ["text", "result"]
    assert ask("boom")[-1]["type"] == "error" and "secret detail" not in json.dumps(ask("boom"))


def test_other_sites_cannot_drive_the_server(api):
    for h in ({"Origin": "https://evil.example"}, {"Sec-Fetch-Site": "cross-site"}):
        assert api.post("/api/codebases/git", json={"url": "a/b"}, headers=h).status_code == 403
    assert api.get("/api/codebases", headers={"Host": "evil.example"}).status_code == 400
    assert api.get("/api/nope").status_code == 404


def test_connection_check_reports_tool_support(api, monkeypatch):
    class Fake:
        user = lambda self, t: None
        turn = lambda self: ("", [(None, "grep", {"text": "hello"})])
    monkeypatch.setattr(models, "backend", lambda m, s: Fake())
    assert api.post("/api/settings/test", json={"provider": "ollama", "model": "m"}).json()["tools"] is True
    assert "Could not reach" in api.post("/api/settings/models", json={"provider": "lmstudio", "base_url": "http://127.0.0.1:9/v1"}).json()["error"]

"""End-to-end tests against Neo4j, on tests/fixture. The language model is scripted; everything else is real."""
import json
import shutil
from pathlib import Path

import networkx as nx
import pytest

from atlas import agent, arch, pipeline, retrieve
from atlas.db import AtlasError, require_repo, run, split_ident
from atlas.tools import Toolbox

REPO = "atlas-test-fixture"


@pytest.fixture(scope="module")
def box(tmp_path_factory):
    src = tmp_path_factory.mktemp("src") / "fx"
    shutil.copytree(Path(__file__).parent / "fixture", src)
    pipeline.forget(REPO)
    pipeline.index(str(src), REPO, embed=False)
    b = Toolbox(REPO)
    b.src = src
    yield b
    pipeline.forget(REPO)


def test_trace_follows_calls_in_order(box):
    t = box.trace("app/main.py:6", "callees", 3)
    assert t.index("Service.order") < t.index("price") < t.index("Base.save") < t.index("Repo.insert")
    assert "[app/service.py:14]" in t or "[app/service.py:13]" in t


def test_callers_and_impact(box):
    assert "Service.order" in box.trace("price", "callers")
    t = box.impact("price")
    assert "Service.order" in t and "main [app/main.py" in t and "app/test_service.py" in t


def test_trace_offers_implementations(box):
    assert "may dispatch to Mem.Put" in box.trace("svc/main.go:9", "callees", 1)


def test_find_path(box):
    assert "calls" in box.find_path("app/main.py:6", "price")
    assert "No static dependency path" in box.find_path("price", "app/main.py:6")


def test_model_arguments_are_checked(box):
    for name, args in [("nope", {}), ("trace", {}), ("trace", {"name": 3}), ("grep", {"text": "x", "extra": 1}), ("read_symbol", {"name": "doesNotExist"}),
                       ("read_lines", {"path": "../../secret.py", "start": 1, "end": 2}), ("read_lines", {"path": "app/util.py", "start": "x", "end": 2}), ("search_code", {"query": "AND OR NOT ((("})]:
        text, err = box.call(name, args)
        assert err or text == "No matches.", (name, args, text)


def test_read_reports_changed_file(box):
    p = box.src / "app/util.py"
    old = p.read_bytes()
    assert "changed since indexing" not in box.read_lines("app/util.py", 1, 2)
    p.write_bytes(b"# new\n" + old)
    try:
        assert "changed since indexing" in box.read_lines("app/util.py", 1, 2)
    finally:
        p.write_bytes(old)


def test_search_without_embeddings(box):
    assert retrieve.search(REPO, "compute the price of items", k=3)[0]["qname"] == "price"
    assert retrieve.search(REPO, "`Repo.insert`", k=1)[0]["qname"] == "Repo.insert"


def test_reindex_is_idempotent_and_drops_deleted_code(box):
    count = lambda: run("MATCH (n:Entity {repo:$r}) OPTIONAL MATCH (n)-[e]->() RETURN count(DISTINCT n) AS n, count(e) AS e", r=REPO)
    before = count()
    run("MATCH (s:Symbol {repo:$r, name:'price'}) SET s.embedding=[1.0]", r=REPO)
    extra = box.src / "app/extra.py"
    extra.write_text("def gone(): pass\n")
    pipeline.index(str(box.src), REPO, embed=False)
    assert retrieve.find(REPO, "gone")
    extra.unlink()
    pipeline.index(str(box.src), REPO, embed=False)
    assert not retrieve.find(REPO, "gone") and count() == before
    assert run("MATCH (s:Symbol {repo:$r, name:'price'}) RETURN s.embedding AS e", r=REPO)[0]["e"] == [1.0]  # unchanged symbol keeps its vector


def test_name_collision_is_refused(box, tmp_path):
    (tmp_path / "a.py").write_text("x = 1\n")
    with pytest.raises(AtlasError, match="already belongs"):
        pipeline.index(str(tmp_path), REPO, embed=False)
    with pytest.raises(AtlasError, match="not indexed"):
        require_repo("missing")


@pytest.mark.parametrize("url", ["git@host:a/b", "file:///etc", "https://x/--upload-pack=evil", "ext::sh -c id", "http://h/a/b"])
def test_only_https_clone_urls(url):
    with pytest.raises(AtlasError):
        pipeline.fetch(url)


def test_architecture(box):
    a = arch.load(REPO)
    names = {c["name"] for c in a["components"]}
    assert any(n.startswith("app") for n in names) and any(n.startswith("svc") for n in names)
    assert {"main function"} <= {e["why"] for e in a["entry_points"]}
    assert a["roles"]["test"] == 1
    for e in a["links"]:
        path, line = e["evidence"][0]["at"].rsplit(":", 1)
        assert int(line) <= len((box.src / path).read_text().splitlines())


def test_layers_flag_the_weak_edge_of_a_cycle():
    g = nx.DiGraph()
    g.add_edge("ui", "core", weight=10)
    g.add_edge("core", "db", weight=10)
    g.add_edge("db", "ui", weight=1)
    lay, back = arch.layers(g)
    assert back == {("db", "ui")} and lay == {"ui": 2, "core": 1, "db": 0}


def test_citation_checks(box):
    b = Toolbox(REPO)
    b.read_symbol("price")
    got = {c["cite"]: c["status"] for c in agent.verify(b, "See [app/util.py:1-2], [util.py:2], [app/util.py:99], [app/nope.py:1] and [app/base.py:2]. http://localhost:80")}
    assert got == {"app/util.py:1-2": "verified", "util.py:2": "verified", "app/util.py:99": "invalid", "app/nope.py:1": "invalid", "app/base.py:2": "unseen"}


class Scripted:
    label = "scripted"

    def __init__(self, *turns):
        self.turns, self.sent = list(turns), []

    def user(self, t):
        self.sent.append(t)

    def results(self, rs, note=None):
        self.sent += [r[2] for r in rs] + ([note] if note else [])

    def turn(self, final=False):
        return self.turns.pop(0) if not final else ("done [app/util.py:1]", [])


def test_agent_uses_tools_then_repairs_citations(box):
    m = Scripted(("", [("1", "read_symbol", {"name": "Base.save"})]), ("It saves [app/base.py:400].", []), ("It saves [app/base.py:2].", []))
    r = agent.ask(REPO, "what does `price` do?", backend=m)
    assert r["answer"] == "It saves [app/base.py:2]." and [c["status"] for c in r["citations"]] == ["verified"]
    assert "def price" in m.sent[0] and "def save" in m.sent[1] and "app/base.py:400" in m.sent[2]


def test_agent_stops_a_model_that_never_answers(box):
    m = Scripted(*[("", [("1", "architecture", {})])] * 50)
    r = agent.ask(REPO, "`price`", backend=m)
    assert r["answer"].startswith("done") and len(r["steps"]) < 20


def test_evidence_mode_needs_no_model(box):
    r = agent.ask(REPO, "who calls `price`?", llm="none")
    assert "Service.order" in r["answer"] and r["citations"] and all(c["status"] == "verified" for c in r["citations"])


def test_claude_request_shape(box, monkeypatch):
    """The Claude backend against a fake transport: the real SDK builds, sends and parses the messages."""
    import anthropic
    import httpx2
    seen = []
    replies = [
        {"stop_reason": "tool_use", "content": [{"type": "thinking", "thinking": "", "signature": "sig"}, {"type": "tool_use", "id": "t1", "name": "read_symbol", "input": {"name": "price"}}]},
        {"stop_reason": "end_turn", "content": [{"type": "text", "text": "It sums the items [app/util.py:1-2]."}]}]

    def handler(req):
        seen.append(json.loads(req.content))
        return httpx2.Response(200, json={"id": "m", "type": "message", "role": "assistant", "model": agent.CLAUDE_MODEL, "stop_sequence": None,
                                          "usage": {"input_tokens": 1, "output_tokens": 1}, **replies[len(seen) - 1]})

    real = anthropic.Anthropic
    monkeypatch.setattr(anthropic, "Anthropic", lambda: real(api_key="test", http_client=anthropic.DefaultHttpxClient(transport=httpx2.MockTransport(handler))))
    r = agent.ask(REPO, "what does `price` do?", llm="claude")
    assert r["citations"][0]["status"] == "verified"
    assert seen[1]["messages"][:1] == seen[0]["messages"]  # append-only history
    assert seen[1]["messages"][1]["content"][0]["signature"] == "sig"  # thinking is replayed unchanged
    assert seen[1]["messages"][2]["content"][0]["tool_use_id"] == "t1"


def test_small_model_tool_calls_written_as_text():
    assert agent.json_calls('```json\n{"name": "grep", "arguments": {"text": "x"}}\n```') == [(None, "grep", {"text": "x"})]
    assert agent.json_calls('{"name": "rm", "arguments": {}}') == [] and agent.json_calls("plain text") == []


def test_server(box):
    from fastapi.testclient import TestClient
    from atlas.server import app
    c = TestClient(app)
    assert c.get(f"/api/{REPO}/architecture").json()["repo"] == REPO
    s = c.get(f"/api/{REPO}/symbol", params={"id": "price"}).json()
    assert "def price" in s["code"] and any(x["name"] == "Service.order" for x in s["in"])
    assert c.get(f"/api/{REPO}/lines", params={"path": "../x", "start": 1, "end": 2}).status_code == 404
    assert c.get("/api/missing/architecture").status_code == 400
    assert c.get("/api/repos", headers={"Host": "evil.example"}).status_code == 400
    events = [json.loads(l) for l in c.post(f"/api/{REPO}/ask", json={"question": "who calls `price`?", "llm": "none"}).text.splitlines()]
    assert events[-1]["type"] == "result" and events[0]["type"] == "tool"


def test_split_ident_matches_indexer():
    assert split_ident("parseHTTPHeader") == "parse http header" and split_ident("a_b.C2D") == "a b c2 d"


def test_citation_pattern():
    f = lambda t: [m[0] for m in agent.CITE.finditer(t)]
    assert f("[app/[id]/page.tsx:3-9], (src/a-b.test.js:4) `x.go:1–2` v1.2:3 http://host.com:80") == ["app/[id]/page.tsx:3-9", "src/a-b.test.js:4", "x.go:1–2"]

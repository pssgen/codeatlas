"""End-to-end tests against Neo4j, on tests/fixture. The language model is scripted; everything else is real."""
import json
import shutil
from pathlib import Path

import networkx as nx
from httpx import Client as httpx_client
import pytest

from atlas import agent, arch, models, pipeline, retrieve
from atlas.db import AtlasError, require_repo, run, split_ident
from atlas.settings import Model
from atlas.tools import Toolbox

REPO = "atlas-test-fixture"


@pytest.fixture(scope="module")
def box(tmp_path_factory):
    src = tmp_path_factory.mktemp("src") / "fx"
    shutil.copytree(Path(__file__).parent / "fixture", src)
    pipeline.forget(REPO)
    pipeline.index(src, REPO, {"kind": "folder"})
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
    assert "price" in [h["qname"] for h in retrieve.search(REPO, "compute the price of items", k=4)]
    assert retrieve.search(REPO, "`Repo.insert`", k=1)[0]["qname"] == "Repo.insert"


def test_reindex_is_idempotent_and_drops_deleted_code(box):
    count = lambda: run("MATCH (n:Entity {repo:$r}) OPTIONAL MATCH (n)-[e]->() RETURN count(DISTINCT n) AS n, count(e) AS e", r=REPO)
    before = count()
    run("MATCH (s:Symbol {repo:$r, name:'price'}) SET s.embedding=[1.0]", r=REPO)
    extra = box.src / "app/extra.py"
    extra.write_text("def gone(): pass\n")
    pipeline.index(box.src, REPO, {"kind": "folder"})
    assert retrieve.find(REPO, "gone")
    extra.unlink()
    pipeline.index(box.src, REPO, {"kind": "folder"})
    assert not retrieve.find(REPO, "gone") and count() == before
    assert run("MATCH (s:Symbol {repo:$r, name:'price'}) RETURN s.embedding AS e", r=REPO)[0]["e"] == [1.0]  # unchanged symbol keeps its vector


def test_name_collision_is_refused(box, tmp_path):
    (tmp_path / "a.py").write_text("x = 1\n")
    with pytest.raises(AtlasError, match="already belongs"):
        pipeline.index(tmp_path, REPO, {})
    with pytest.raises(AtlasError, match="not indexed"):
        require_repo("missing")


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
    assert got == {"app/util.py:1-2": "found", "util.py:2": "found", "app/util.py:99": "invalid", "app/nope.py:1": "invalid", "app/base.py:2": "unseen"}


class Scripted:
    """A model that follows a script. `verdicts` are the replies of the separate checking pass, in order."""
    small = False

    def __init__(self, *turns, verdicts=()):
        self.turns, self.sent, self.verdicts, self.judged = list(turns), [], list(verdicts), []

    def fresh(self, system):
        assert "Be strict" in system
        j = Scripted()
        j.user = self.judged.append
        j.turn = lambda final=False, emit=None: (self.verdicts.pop(0) if self.verdicts else "1: yes\n2: yes\n3: yes", [])
        return j

    def user(self, t):
        self.sent.append(t)

    def results(self, rs, note=None):
        self.sent += [r[2] for r in rs] + ([note] if note else [])

    def turn(self, final=False, emit=lambda t: None):
        return self.turns.pop(0) if self.small or not final else ("done [app/util.py:1]", [])


def test_agent_uses_tools_then_repairs_citations(box):
    m = Scripted(("", [("1", "read_symbol", {"name": "Base.save"})]), ("It saves [app/base.py:400].", []), ("It saves [app/base.py:2].", []))
    r = agent.ask(REPO, "what does `price` do?", m)
    assert r["answer"] == "It saves [app/base.py:2]." and [c["status"] for c in r["citations"]] == ["supported"]
    assert "def price" in m.sent[0] and "def save" in m.sent[1] and "app/base.py:400" in m.sent[2]


def test_real_but_irrelevant_citation_is_not_confirmed(box):
    """A citation may exist and have been shown, yet say nothing about the claim."""
    wrong = "`price` sorts the delivery routes by distance [app/util.py:1-2]."
    m = Scripted((wrong, []), (wrong, []), verdicts=["1: no, it only sums the items", "1: no, it only sums the items"])
    r = agent.ask(REPO, "what does `price` do?", m)
    assert [(c["status"], c["why"]) for c in r["citations"]] == [("unconfirmed", "it only sums the items")]
    assert "return sum(items)" in m.judged[0] and "sorts the delivery routes" in m.judged[0]
    assert "does not support" in m.sent[1]  # the model was asked to correct it once


def test_a_lenient_judge_is_overruled_when_nothing_matches(box):
    wrong = "`price` sorts the delivery routes by distance [app/util.py:1-2]."
    r = agent.ask(REPO, "what does `price` do?", Scripted((wrong, []), (wrong, [])))  # the judge says yes
    assert r["citations"][0]["status"] == "unconfirmed"


def test_unreadable_verdict_is_reported_as_unchecked(box):
    r = agent.ask(REPO, "what does `price` do?", Scripted(("It sums the items [app/util.py:1-2].", []), verdicts=["I think so"]))
    assert r["citations"][0]["status"] == "unchecked"


def test_claims_are_paired_with_their_sentence(box):
    t = "Intro. `a.b` adds numbers [x.py:1]. Then it stores the sum in a table. [x.py:2]\n- item three does that [x.py:3]"
    got = [said for _, said in agent.claims(t, [{"cite": f"x.py:{i}"} for i in (1, 2, 3)])]
    assert "adds numbers" in got[0] and "Then" not in got[0] and "stores the sum" in got[1] and got[2].startswith("item three")


def test_agent_stops_a_model_that_never_answers(box):
    r = agent.ask(REPO, "`price`", Scripted(*[("", [("1", "architecture", {})])] * 50))
    assert r["answer"].startswith("done") and len(r["steps"]) < 20


def test_evidence_contains_the_code_asked_about(box):
    got = "\n".join(t for _, _, t in agent.gather(Toolbox(REPO), "who calls `price`?", agent.plan(REPO, "who calls `price`?"), lambda e: None))
    assert "Service.order" in got and "app/util.py:1" in got


def reply_lines(*events):
    return "\n".join("data: " + (e if isinstance(e, str) else json.dumps(e)) for e in events) + "\n"


def with_transport(monkeypatch, handler):
    import httpx
    monkeypatch.setattr(models.httpx, "Client", lambda **k: httpx_client(transport=httpx.MockTransport(handler)))


def test_openai_compatible_backend(box, monkeypatch):
    import httpx
    seen = []
    chunk = lambda **d: {"choices": [{"delta": d, "finish_reason": None}]}
    script = [
        [chunk(tool_calls=[{"index": 0, "id": "c1", "function": {"name": "read_symbol", "arguments": '{"na'}}]), chunk(tool_calls=[{"index": 0, "function": {"arguments": 'me": "price"}'}}]), "[DONE]"],
        [chunk(content="It sums the "), chunk(content="items [app/util.py:1-2]."), "[DONE]"],
        [chunk(content="1: yes"), "[DONE]"]]

    def handler(req):
        seen.append((req, json.loads(req.content)))
        return httpx.Response(200, text=reply_lines(*script[len(seen) - 1]))

    with_transport(monkeypatch, handler)
    m = Model("custom", "some-model", "https://llm.example/v1", "sk-secret-123")
    text = []
    r = agent.ask(REPO, "what does `price` do?", models.backend(m, agent.SYSTEM), lambda e: text.append(e["text"]) if e["type"] == "text" else None)
    assert r["citations"][0]["status"] == "supported" and "".join(text) == r["answer"]
    assert seen[0][0].headers["authorization"] == "Bearer sk-secret-123" and str(seen[0][0].url) == "https://llm.example/v1/chat/completions"
    assert seen[1][1]["messages"][-1] | {"content": ""} == {"role": "tool", "tool_call_id": "c1", "content": ""}
    assert "def price" in seen[1][1]["messages"][-1]["content"]
    assert len(seen[2][1]["messages"]) == 2  # the check does not see the conversation


def test_model_without_tool_support_still_answers(monkeypatch):
    import httpx
    seen = []

    def handler(req):
        seen.append(json.loads(req.content))
        return httpx.Response(400, json={"error": "this model does not support tools"}) if "tools" in seen[-1] else httpx.Response(200, text=reply_lines({"choices": [{"delta": {"content": "hi"}}]}))

    with_transport(monkeypatch, handler)
    b = models.backend(Model("lmstudio", "m", "http://127.0.0.1:1234/v1"), "s")
    b.user("x")
    assert b.turn() == ("hi", []) and "tools" in seen[0] and "tools" not in seen[1]


def test_provider_errors_never_reveal_the_key(monkeypatch):
    import httpx
    key = "sk-abcdef123456"
    for status in (400, 401, 404, 429, 500):
        with_transport(monkeypatch, lambda req: httpx.Response(status, json={"error": {"message": f"bad key {key} supplied"}}))
        b = models.backend(Model("openai", "m", "https://api.openai.com/v1", key), "s")
        b.user("x")
        with pytest.raises(AtlasError) as e:
            b.turn()
        assert key not in str(e.value)
    assert key not in repr(b.m)


def test_anthropic_request_shape(box, monkeypatch):
    """The real SDK against a fake transport: it builds, sends and parses the messages."""
    import anthropic
    import httpx2
    seen = []
    text = lambda t: [{"type": "text", "text": ""}, {"type": "text_delta", "text": t}]
    script = [
        ("tool_use", [[{"type": "thinking", "thinking": "", "signature": ""}, {"type": "signature_delta", "signature": "sig"}],
                      [{"type": "tool_use", "id": "t1", "name": "read_symbol", "input": {}}, {"type": "input_json_delta", "partial_json": '{"name": "price"}'}]]),
        ("end_turn", [text("It sums the items [app/util.py:1-2].")]), ("end_turn", [text("1: yes")])]

    def handler(req):
        seen.append(json.loads(req.content))
        stop, blocks = script[len(seen) - 1]
        ev = [("message_start", {"message": {"id": "m", "type": "message", "role": "assistant", "model": "x", "content": [], "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 1, "output_tokens": 1}}})]
        for i, (start, delta) in enumerate(blocks):
            ev += [("content_block_start", {"index": i, "content_block": start}), ("content_block_delta", {"index": i, "delta": delta}), ("content_block_stop", {"index": i})]
        ev += [("message_delta", {"delta": {"stop_reason": stop, "stop_sequence": None}, "usage": {"output_tokens": 1}}), ("message_stop", {})]
        return httpx2.Response(200, headers={"content-type": "text/event-stream"}, text="".join(f"event: {n}\ndata: {json.dumps({'type': n, **d})}\n\n" for n, d in ev))

    real = anthropic.Anthropic
    monkeypatch.setattr(anthropic, "Anthropic", lambda **k: real(**k, http_client=anthropic.DefaultHttpxClient(transport=httpx2.MockTransport(handler))))
    r = agent.ask(REPO, "what does `price` do?", models.backend(Model("anthropic", "claude-opus-5-6", "https://api.anthropic.com", "k"), agent.SYSTEM))
    assert r["citations"][0]["status"] == "supported"
    assert seen[1]["messages"][:1] == seen[0]["messages"]  # append-only history
    assert seen[1]["messages"][1]["content"][0]["signature"] == "sig"  # thinking is replayed unchanged
    assert seen[1]["messages"][2]["content"][0]["tool_use_id"] == "t1"


def test_small_model_tool_calls_written_as_text():
    assert models.json_calls('```json\n{"name": "grep", "arguments": {"text": "x"}}\n```') == [(None, "grep", {"text": "x"})]
    assert models.json_calls('{"name": "rm", "arguments": {}}') == [] and models.json_calls("plain text") == []


def test_split_ident_matches_indexer():
    assert split_ident("parseHTTPHeader") == "parse http header" and split_ident("a_b.C2D") == "a b c2 d"


def test_citation_pattern():
    f = lambda t: [m[0] for m in agent.CITE.finditer(t)]
    assert f("[app/[id]/page.tsx:3-9], (src/a-b.test.js:4) `x.go:1–2` v1.2:3 http://host.com:80") == ["app/[id]/page.tsx:3-9", "src/a-b.test.js:4", "x.go:1–2"]


def test_local_model_gets_one_short_focused_prompt(box):
    m = Scripted(("It returns the sum of all items [app/util.py:1-2].", []))
    m.small = True
    events = []
    r = agent.ask(REPO, "what does `price` do with the items?", m, events.append)
    assert r["check"] == "words" and r["citations"][0]["status"] == "supported" and not m.judged
    assert len(m.sent) == 1 and "2| " in m.sent[0] and len(m.sent[0]) < 7000
    kinds = [e["type"] for e in events]
    assert kinds.index("relevant") < kinds.index("thinking") and events[kinds.index("relevant")]["items"][0]["name"] == "price"


def test_answers_are_cached_until_the_code_or_question_changes(box):
    def model(text):
        m = Scripted((text, []))
        m.m = Model("custom", "cached-model", "https://x/v1")
        return m
    a = agent.ask(REPO, "What does `price` do?", model("It sums the items [app/util.py:2]."))
    b = agent.ask(REPO, "what does  `price` do?", model("other"))
    assert not a["cached"] and b["cached"] and b["answer"] == a["answer"]
    assert not agent.ask(REPO, "What does `price` do?", model("It sums [app/util.py:2]."), fresh=True)["cached"]
    assert not agent.ask(REPO, "What does `price` do?", model("It sums [app/util.py:2]."), history=[("q", "a")])["cached"]


def test_missing_references_are_matched_not_invented(box):
    m = Scripted(("`price` returns the sum of the items. It also orders a pizza for the whole team.", []))
    m.small = True
    r = agent.ask(REPO, "what does `price` do with the items?", m)
    assert r["added"] == 1 and len(m.sent) == 1
    assert "sum of the items [app/util.py:" in r["answer"] and r["answer"].endswith("whole team.")


def test_local_model_is_corrected_when_it_cites_the_wrong_code(box):
    wrong = "`price` sorts the delivery routes by distance [app/util.py:1-2]."
    m = Scripted((wrong, []), ("`price` returns the sum of the items [app/util.py:2].", []))
    m.small = True
    m.turn = lambda final=False, emit=None: m.turns.pop(0)
    r = agent.ask(REPO, "what does `price` do?", m)
    assert r["citations"][0]["status"] == "supported" and len(m.sent) == 2


def test_statement_about_other_code_is_not_confirmed(box):
    found = lambda cite, path, a, b: {"cite": cite, "path": path, "start": a, "end": b, "status": "found"}
    for said, why in (("`Repo.insert` returns the sum of items", "does not appear there"), ("The items are summed in app/service.py for return", "points elsewhere"), ("`price` returns the sum of items", None)):
        c = found("app/util.py:1-2", "app/util.py", 1, 2)
        agent.check_support(box, None, f"{said} [app/util.py:1-2].", [c])
        assert (c["status"] == "supported") if why is None else (c["status"] == "unconfirmed" and why in c["why"]), c


def long_function(at, total=120):
    """A function whose top lines mention the subject repeatedly and whose answer sits at line `at`."""
    body = [f"    note({i}, 'sentence of the prisoner')" if i < 15 else f"    step_{i} = value_{i} + 1" for i in range(1, total)]
    body[at - 2] = "    share = total / 3 if never_convicted else total / 2  # one third or one half of the maximum"
    return ["def decide(total, never_convicted):", *body]


@pytest.mark.parametrize("at", [20, 60, 95, 119])
def test_excerpt_reaches_the_answer_anywhere_in_a_long_function(at):
    lines = long_function(at)
    keep, share, best = retrieve.passages(lines, "Which function decides between one third and one half of the maximum sentence?", 900)
    assert at - 1 in keep and 0 in keep and abs(best - (at - 1)) <= 1 and share > 0.5
    assert sum(len(lines[i]) + 6 for i in keep) <= 900


def test_likely_place_is_shown_when_the_model_finds_nothing(box):
    (box.src / "app/law.py").write_text("\n".join(long_function(60)) + "\n")
    pipeline.index(box.src, REPO, {"kind": "folder"})
    try:
        m = Scripted(("The function is not explicitly named in the provided code.", []))
        m.small = True
        r = agent.ask(REPO, "Which function decides between one third and one half of the maximum sentence?", m)
        assert "never_convicted else" in m.sent[0]
        assert r["likely"]["name"] == "decide" and r["likely"]["start"] <= 60 <= r["likely"]["end"]
        m = Scripted(("It does not contain any code about that.", []))
        m.small = True
        assert agent.ask(REPO, "Where are unpaid parking fines stored?", m)["likely"] is None
    finally:
        (box.src / "app/law.py").unlink()
        pipeline.index(box.src, REPO, {"kind": "folder"})

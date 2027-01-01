"""The call graph: direction, call lines, entry points, constructors, callbacks, tracing and paths. Needs the indexer, not the database."""
import json
import subprocess
from pathlib import Path

import pytest

from atlas import graph
from atlas.db import AtlasError
from atlas.query import Query, ideas, suggest


@pytest.fixture(scope="module")
def g(tmp_path_factory):
    out = tmp_path_factory.mktemp("g") / "g.json"
    subprocess.run([str(graph.INDEXER), "-repo", "fx", "-graph", str(out), str(Path(__file__).parent / "fixture")], check=True, capture_output=True)
    return graph.CallGraph(json.loads(out.read_text("utf8")))


def one(g, name, file=None):
    got = [i for i in range(len(g.N)) if g.name(i) == name and (not file or g.F[g.N[i][3]][0] == file)]
    assert len(got) == 1, (name, got)
    return got[0]


def test_known_calls_point_the_right_way(g):
    for a, af, b, line in [
            ("main", "app/main.py", "Service.order", 7), ("main", "app/main.py", "Service.__init__", 6), ("Service.order", None, "price", 13), ("Service.order", None, "Base.save", 14),
            ("Service.order", None, "Repo.insert", 15), ("Base.save", None, "Base.validate", 4), ("fact", None, "fact", 26), ("main", "svc/main.go", "New", 10),
            ("main", "svc/main.go", "Mem.Put", 12), ("main", "svc/main.go", "Keeper.Put", 14), ("Mem.Put", None, "disk.flush", 15), ("run.helper", None, "Http.send", 5), ("Http.send", None, "Logger.write", 4)]:
        x, y = one(g, a, af), one(g, b)
        assert line in g.links[x, y][2], (a, b, g.links[x, y])
        assert g.links[x, y][0] == "call" and (x == y or (y, x) not in g.links)
        src = g.source(g.F[g.N[x][3]][0])[line - 1]
        assert b.split(".")[-1].replace("__init__", "Service") in src  # the line really contains the call


def test_entry_points(g):
    why = {(g.name(i), g.F[g.N[i][3]][0]): w for i, w in g.entry.items()}
    assert why["main", "app/main.py"] == why["main", "svc/main.go"] == "main function"
    assert why["main.py (top level)", "app/main.py"] == "run as a script"
    assert not any("test" in f for _, f in why)


def test_interface_methods_lead_to_their_implementations(g):
    assert g.links[one(g, "Keeper.Put"), one(g, "Mem.Put")][0] == "implementation"


def test_start_trace_expand_and_path(g):
    s = g.start()
    ids = {n["id"] for n in s["nodes"]}
    assert one(g, "main", "app/main.py") in ids and all(l["source"] in ids and l["target"] in ids for l in s["links"])
    assert len(g.start(3, 8)["nodes"]) <= 8
    main, flush = one(g, "main", "svc/main.go"), one(g, "disk.flush")
    t = {g.name(n["id"]) for n in g.trace(main)["nodes"]}
    assert {"main", "New", "Mem.Put", "Keeper.Put", "disk.flush"} == t
    p = g.path(main, flush)
    assert [g.name(i) for i in p["path"]] == ["main", "Mem.Put", "disk.flush"] and not p["reversed"]
    assert g.path(flush, main)["reversed"] and g.path(flush, one(g, "price"))["path"] == []
    e = g.expand(main, "out", {main})
    assert {g.name(n["id"]) for n in e["nodes"]} == {"main", "New", "Mem.Put", "Keeper.Put"} and e["left"] == 0
    assert [l for l in g.expand(flush, "in", {flush})["links"] if l["target"] == flush]


def test_detail_and_search(g):
    d = g.detail(one(g, "Service.order"))
    assert d["code"].startswith("    def order") and [c["name"] for c in d["callees"]] == ["price", "Base.save", "Repo.insert"]
    assert {c["name"] for c in d["from"]} == {"main", "test_order"} and d["from"][-1]["test"]
    assert g.search("order")[0]["name"] == "Service.order" and g.search("repo insert")[0]["name"] == "Repo.insert" and g.search("") == []
    assert g.name(g.at("app/service.py", 14)["id"]) == "Service.order"


def test_names_cannot_leave_the_graph_folder():
    for bad in ("../x", "a/b", "..", "a\\b", ""):
        with pytest.raises(AtlasError):
            graph.file(bad)


def test_inner_functions_hang_off_the_function_that_creates_them(tmp_path):
    (tmp_path / "a.js").write_text("class A {\n  wrap(r) {\n    r.json = () => this.parse()\n    return r\n  }\n  parse() {}\n}\n")
    out = tmp_path / "g.json"
    subprocess.run([str(graph.INDEXER), "-repo", "x", "-graph", str(out), str(tmp_path)], check=True, capture_output=True)
    g = graph.CallGraph(json.loads(out.read_text("utf8")))
    assert [g.name(i) for i in g.path(one(g, "A.wrap"), one(g, "A.parse"))["path"]] == ["A.wrap", "A.wrap.json", "A.parse"]


def test_library_opens_on_its_public_functions(tmp_path):
    """What tests use ranks above helpers; inner functions, properties and callers of a better start are left out."""
    (tmp_path / "lib.py").write_text("""class Command:
    def main(self):
        return self.parse() or self.show()

    def parse(self):
        pass

    def show(self):
        pass

    @property
    def eta(self):
        return self.parse()


def option():
    def decorator():
        return Command()
    return decorator


def run_for_tests():
    Command().main()


APP = option()
""")
    (tmp_path / "test_lib.py").write_text("from lib import Command\n\n\ndef test_a():\n    Command().main()\n")
    out = tmp_path / "g.json"
    subprocess.run([str(graph.INDEXER), "-repo", "x", "-graph", str(out), str(tmp_path)], check=True, capture_output=True)
    g = graph.CallGraph(json.loads(out.read_text("utf8")))
    assert g.name(g.order()[0]) == "Command.main"
    assert not {"Command.eta", "option.decorator"} & {g.name(i) for i in g.entry}
    shown = {n["name"] for n in g.start()["nodes"]}
    assert {"Command.main", "Command.parse", "Command.show"} <= shown and "run_for_tests" not in shown
    assert one(g, "option") in g.out[one(g, "lib.py (top level)")]  # a call made by a top-level assignment


def names(r):
    return [x["name"] for x in r["refs"]]


@pytest.mark.parametrize("q, kind, found", [
    ("what calls fact?", "callers", ["Repo.insert"]), ("who calls Service.order", "callers", ["main", "test_order"]), ("callers of `price`", "callers", ["Service.order"]),
    ("how many functions call fact", "callers", ["Repo.insert"]), ("what does order call", "callees", ["price", "Base.save", "Repo.insert"]), ("Service.order", "function", []),
    ("path from Service.order to fact", "path", ["Service.order", "Repo.insert", "fact"]), ("does order call Repo.insert", "path", ["Service.order", "Repo.insert"]),
    ("show everything in app/util.py", "place", ["price"]), ("how many functions are in util.py", "place", ["price"]), ("tests for order", "tests", ["test_order"]),
])
def test_structural_questions_need_no_model(g, q, kind, found):
    r = Query(g).answer(q)
    assert r["kind"] == kind and names(r) == found
    assert len(r["part"]["nodes"]) > 1 or kind == "place"  # never a lone dot


def test_counts_follow_ups_and_impact(g):
    assert Query(g).answer("how many functions call fact")["figure"] == 1 and "calls itself" in Query(g).answer("what calls fact")["text"]
    assert Query(g, one(g, "price")).answer("what calls it")["title"] == "What calls price" and Query(g).answer("what calls it")["type"] == "none"
    r = Query(g).answer("what happens if I change fact")
    assert {"Repo.insert", "Service.order"} <= set(names(r)) and r["refs"][0]["name"] == "Repo.insert"
    line = Query(g).answer("what calls price")["refs"][0]["code"][0]
    assert line[0] == 13 and "compute_price(items)" in line[1]
    assert Query(g).answer("how many files are there?")["figure"] == sum(1 for s in g.size if s or True)


def test_overloads_are_one_function(g):
    assert len(Query(g).functions("pick")) == 2  # one in Python, one in TypeScript
    d = g.detail(next(i for i in Query(g).functions("pick") if "over.py" in g.node(i)["file"]))
    assert d["line"] == 8 and "return items[0]" in d["code"]


def test_what_is_not_found_or_not_structural(g):
    r = Query(g).answer("what calls prise")
    assert r["type"] == "none" and "price" in r["near"] and Query(g).answer("nope_nope")["type"] == "none"
    for q in ("How does ordering work?", "why is price slow", "explain the service", "what does this project do?"):
        assert Query(g).answer(q) is None, q


def test_places_cover_everything_and_open_down_to_functions(g):
    m = g.places()
    assert sum(n["functions"] for n in m["nodes"]) == sum(g.size) and len({n["id"] for n in m["nodes"]}) == len(m["nodes"])
    few = g.places("", 6)["nodes"]
    assert len(few) <= 8 and sum(n["functions"] for n in few) == sum(g.size)
    rest = next((n for n in few if "*" in n["place"]), None)
    assert rest is None or g.inside(rest["place"])["total"] >= rest["functions"]
    v = g.inside("app/service.py")
    assert not v["map"] and {"Service.order", "Repo.insert", "fact"} <= {n["name"] for n in v["nodes"]}
    with pytest.raises(AtlasError):
        g.inside("nowhere")


def test_around_never_shows_a_lone_dot(g):
    a = g.around(one(g, "Service.order"))
    assert {"main", "price", "Base.save"} <= {n["name"] for n in a["nodes"]} and a["why"] is None
    lonely = next(i for i in range(len(g.N)) if g.N[i][2] in graph.FUNCS and not g.inn[i] and not g.out[i])
    a = g.around(lonely)
    assert len(a["nodes"]) > 1 and "Nothing here calls" in a["why"]


def test_suggestions(g):
    s = suggest(g, "what calls pri")
    assert s[0]["q"] == "what calls price" and suggest(g, "service.p")[0]["kind"] == "file" and suggest(g, "") == []
    assert ideas(g) and all(Query(g).answer(q) for q in ideas(g) if not q.startswith("How"))

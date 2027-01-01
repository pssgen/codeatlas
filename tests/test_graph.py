"""The call graph: direction, call lines, entry points, constructors, callbacks, tracing and paths. Needs the indexer, not the database."""
import json
import subprocess
from pathlib import Path

import pytest

from atlas import graph
from atlas.db import AtlasError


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

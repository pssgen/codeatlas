"""Architecture analysis: components, layers, cycles, important symbols, entry points."""
import json
import math
import re
import tomllib
from collections import Counter, defaultdict
from pathlib import Path, PurePosixPath

import networkx as nx

from .db import run

EDGE_WEIGHT = {"CALLS": 1, "REFERENCES": 0.5, "EXTENDS": 3, "IMPLEMENTS": 3}
SIDE_DIRS = {"example", "examples", "_examples", "docs", "doc", "samples", "benchmark", "benchmarks", "bench", "scripts", "tools", "build"}
ROUTE = re.compile(r"(^|\.)(tool|resource|prompt)\b|(^|\.)(route|get|post|put|patch|delete|websocket|command|group|task|on_event|callback)\(|"
                   r"^(Get|Post|Put|Patch|Delete|Request)Mapping|^(Get|Post|Put|Delete|Patch|Controller)\(")


def role(path, test):
    """source | test | side (examples, docs, scripts: real code, but not the system itself)."""
    if test:
        return "test"
    return "side" if SIDE_DIRS & {p.lower() for p in PurePosixPath(path).parts[:-1]} else "source"


def pagerank(edges, d=0.85, iters=60):
    """Weighted PageRank over (src, dst, weight)."""
    nodes = {n for a, b, _ in edges for n in (a, b)}
    if not nodes:
        return {}
    out, total = defaultdict(list), defaultdict(float)
    for a, b, w in edges:
        out[a].append((b, w))
        total[a] += w
    rank = dict.fromkeys(nodes, 1 / len(nodes))
    for _ in range(iters):
        dangling = sum(r for n, r in rank.items() if n not in out)
        new = dict.fromkeys(nodes, (1 - d + d * dangling) / len(nodes))
        for a, ts in out.items():
            for b, w in ts:
                new[b] += d * rank[a] * w / total[a]
        rank = new
    return rank


def components(files, file_graph):
    """Map each source file to a component.

    Directories are the unit developers chose, so they come first: a directory is split into its children while it
    holds more than a third of the code. A flat directory that still dominates is split into files, or into
    dependency communities when it has too many files for that to be readable.
    """
    size = {f["path"]: f["lines"] for f in files}
    total = sum(size.values()) or 1
    out = {}

    def weight(ps):
        return sum(size[p] for p in ps)

    def place(d, paths):
        kids, loose = defaultdict(list), []
        for p in paths:
            rest = p[len(d) + 1:] if d else p
            if "/" in rest:
                kids[(d + "/" if d else "") + rest.split("/")[0]].append(p)
            else:
                loose.append(p)
        if not loose and len(kids) == 1:  # src/main/java/... chains
            return place(*next(iter(kids.items())))
        if weight(paths) <= total / 3 and d:
            out.update(dict.fromkeys(paths, d))
            return
        for k, ps in kids.items():
            place(k, ps)
        if not loose:
            return
        if len(loose) > 1 and weight(loose) > total / 3:
            if len(loose) <= 30:
                out.update({p: p for p in loose})
                return
            sub = file_graph.subgraph(loose).to_undirected()
            sub = nx.Graph(sub)
            sub.add_nodes_from(loose)
            groups = nx.community.louvain_communities(sub, weight="weight", seed=0)
            alone = {p for g in groups if len(g) == 1 for p in g}
            out.update(dict.fromkeys(alone, f"{d or '.'} [independent files]"))
            for com in groups:
                if len(com) == 1:
                    continue
                lead = max(sorted(com), key=lambda p: sub.degree(p, weight="weight"))
                out.update(dict.fromkeys(com, f"{d or '.'} [{PurePosixPath(lead).stem} group]"))
        else:
            out.update(dict.fromkeys(loose, d or "(root)"))

    place("", list(size))
    return out


def order(g):
    """Order nodes so that dependencies point forward as much as possible (Eades-Lin-Smyth, weighted)."""
    g = g.copy()
    left, right = [], []
    while g:
        moved = True
        while moved:
            moved = False
            for n in sorted(g):
                if g.out_degree(n) == 0:
                    right.append(n)
                elif g.in_degree(n) == 0:
                    left.append(n)
                else:
                    continue
                g.remove_node(n)
                moved = True
        if g:
            n = max(sorted(g), key=lambda n: g.out_degree(n, weight="weight") - g.in_degree(n, weight="weight"))
            left.append(n)
            g.remove_node(n)
    return left + right[::-1]


def layers(g):
    """Layer 0 depends on nothing else. Returns (layer by node, edges that point against the layering)."""
    pos = {n: i for i, n in enumerate(order(g))}
    back = {(a, b) for a, b in g.edges if pos[a] > pos[b]}
    dag = nx.DiGraph((a, b) for a, b in g.edges if (a, b) not in back)
    dag.add_nodes_from(g)
    lay = {}
    for n in reversed(list(nx.topological_sort(dag))):
        lay[n] = max((lay[m] + 1 for m in dag.successors(n)), default=0)
    return lay, back


def manifests(root):
    """Declared entry points from package.json / pyproject.toml. Parsed as data, never executed."""
    out = []
    root = Path(root)

    def read(name):
        p = root / name
        return p.read_text("utf8", "replace") if p.is_file() and not p.is_symlink() and p.stat().st_size < 1 << 20 else None

    try:
        if t := read("package.json"):
            j = json.loads(t)
            b = j.get("bin") or {}
            out += [(f"bin {k}", v) for k, v in (b.items() if isinstance(b, dict) else [(j.get("name"), b)])]
            if isinstance(j.get("main"), str):
                out.append(("package main", j["main"]))
    except (ValueError, AttributeError):
        pass
    try:
        if t := read("pyproject.toml"):
            out += [(f"console script {k}", v) for k, v in tomllib.loads(t).get("project", {}).get("scripts", {}).items()]
    except (ValueError, AttributeError):
        pass
    return [{"what": str(a), "target": str(b)} for a, b in out]


def analyze(repo, root, g):
    """Compute the architecture from the indexer's graph file (see graph.read). Needs no database; `store` saves the result there."""
    F, N = g["files"], g["nodes"]
    files = [{"path": p, "lang": lang, "lines": lines, "test": test} for p, lang, lines, test, _ in F]
    syms = [{"id": f"{repo}:{F[n[3]][0]}#{n[0]}", "name": n[1], "qname": n[0].split("~")[0] if n[2] != "file" else F[n[3]][0], "kind": n[2], "path": F[n[3]][0], "start": n[4], "end": n[5],
             "test": n[6], "exported": n[7], "doc": n[8], "decorators": n[9] or [], "lang": F[n[3]][1]} for n in N]
    names = {"c": "CALLS", "r": "REFERENCES", "t": "REFERENCES", "e": "EXTENDS", "i": "IMPLEMENTS"}
    edges = [{"a": syms[a]["id"], "b": syms[b]["id"], "t": names[k], "n": max(1, len(lines)), "lines": lines} for a, b, k, conf, lines in g["edges"] or [] if conf >= 0.9 and a != b]
    imports = [{"a": F[a][0], "b": F[b][0], "lines": [line], "via": "use" if use else "import"} for a, b, line, use in g["imports"] or []]
    members = [{"a": syms[p]["id"], "b": syms[m]["id"]} for m, p in g["parents"] or []]
    S = {s["id"]: s for s in syms}
    for f in files:
        f["role"] = "doc" if f["lang"] == "markdown" else role(f["path"], f["test"])
    roles = {f["path"]: f["role"] for f in files}
    src = [f for f in files if f["role"] == "source"]
    if not src:  # e.g. a repository that is all examples
        src = [f for f in files if f["role"] == "side"]
        for f in src:
            f["role"] = roles[f["path"]] = "source"
    is_src = lambda sid: roles[S[sid]["path"]] == "source" and not S[sid]["test"]

    # --- file graph -> components -> component graph
    fg = nx.DiGraph()
    fg.add_nodes_from(f["path"] for f in src)
    evidence = defaultdict(list)

    def link(a, b, w, text):
        if a != b and a in fg and b in fg:
            old = fg.get_edge_data(a, b, {"weight": 0})["weight"]
            fg.add_edge(a, b, weight=old + w)
            evidence[a, b].append((w, text))

    for e in imports:
        link(e["a"], e["b"], 1, {"from": e["a"], "to": e["b"], "how": "uses" if e["via"] == "use" else "imports", "at": f"{e['a']}:{(e['lines'] or [1])[0]}"})
    good = [e for e in edges if is_src(e["a"]) and is_src(e["b"])]
    for e in good:
        a, b = S[e["a"]], S[e["b"]]
        link(a["path"], b["path"], EDGE_WEIGHT[e["t"]] * min(e["n"], 10),
             {"from": a["qname"], "to": b["qname"], "how": e["t"].lower(), "at": f"{a['path']}:{(e['lines'] or [a['start']])[0]}"})
    comp = components(src, fg)
    cg = nx.DiGraph()
    cg.add_nodes_from(set(comp.values()))
    cev = defaultdict(list)
    for a, b, d in fg.edges(data=True):
        ca, cb = comp[a], comp[b]
        if ca != cb:
            old = cg.get_edge_data(ca, cb, {"weight": 0})["weight"]
            cg.add_edge(ca, cb, weight=old + d["weight"])
            cev[ca, cb] += evidence[a, b]
    lay, back = layers(cg)

    # --- importance
    parent = {m["b"]: m["a"] for m in members}
    rank = pagerank([(e["a"], e["b"], EDGE_WEIGHT[e["t"]] * min(e["n"], 5)) for e in good])
    callers, called_files, callees = defaultdict(set), defaultdict(set), defaultdict(set)
    for e in good:
        callers[e["b"]].add(e["a"])
        callees[e["a"]].add(e["b"])
        if S[e["a"]]["path"] != S[e["b"]]["path"]:
            called_files[e["b"]].add(S[e["a"]]["path"])
    own = defaultdict(float)  # a type's weight includes the use of its members
    own_files = defaultdict(set)
    own_callers = defaultdict(set)
    for sid in set(rank) | set(callers):
        t = sid
        while t in parent and S[t]["kind"] in ("method", "function", "constant", "variable"):
            t = parent[t]
        own[t] += rank.get(sid, 0)
        own_files[t] |= called_files[sid]
        own_callers[t] |= callers[sid]
    score = {t: own[t] * (1 + math.log1p(len(own_files[t]))) for t in own if S[t]["kind"] not in ("file", "doc", "variable")}

    def card(sid, **extra):
        s = S[sid]
        return {"id": sid, "name": s["qname"], "kind": s["kind"], "at": f"{s['path']}:{s['start']}", "component": comp.get(s["path"]),
                "doc": (s["doc"] or "").split("\n\n")[0].replace("\n", " ")[:220], **extra}

    key = [card(t, used_by_files=len(own_files[t]), used_by_symbols=len(own_callers[t]),
                used_by_components=len({comp[p] for p in own_files[t]})) for t in sorted(score, key=score.get, reverse=True)[:25]]

    between = nx.betweenness_centrality(fg, k=min(len(fg), 300), seed=0) if len(fg) > 2 else {}
    hubs = [{"path": p, "betweenness": round(b, 3), "depends_on": fg.out_degree(p), "used_by": fg.in_degree(p)}
            for p, b in sorted(between.items(), key=lambda x: -x[1])[:10] if b > 0]

    # --- entry points
    entries = []
    for s in syms:
        if roles[s["path"]] != "source" or s["test"]:
            continue
        if s["name"] == "main" and s["kind"] in ("function", "method") and (s["lang"] != "go" or "/" not in s["qname"]):
            entries.append(card(s["id"], why="main function"))
        elif "__main__" in s["decorators"]:
            entries.append(card(s["id"], why="runnable script"))
        elif dec := next((d for d in s["decorators"] or [] if ROUTE.search(d)), None):
            entries.append(card(s["id"], why="@" + dec[:80]))
    call_graph = nx.DiGraph((e["a"], e["b"]) for e in good if e["t"] == "CALLS")
    for m in members:  # entering a type can reach its methods
        if m["a"] in call_graph and m["b"] in call_graph:
            call_graph.add_edge(m["a"], m["b"])
    roots = [s["id"] for s in syms if s["id"] in call_graph and s["exported"] and is_src(s["id"]) and s["kind"] not in ("file", "variable", "constant")
             and not own_files[s["id"]] and not any(S[c]["kind"] != "file" and parent.get(c) != parent.get(s["id"], 0) for c in callers[s["id"]])]
    roots = sorted(roots, key=lambda i: -call_graph.out_degree(i))[:150]
    reach = sorted(((len(nx.descendants(call_graph, i)), i) for i in roots), reverse=True)[:12]
    surface = [card(i, reaches=n) for n, i in reach if n > 2]

    # --- file cycles and misplaced files
    cycles = sorted((sorted(c) for c in nx.strongly_connected_components(fg) if len(c) > 1), key=len, reverse=True)
    misplaced = []
    for p in fg:
        w = Counter()
        for q in set(fg.successors(p)) | set(fg.predecessors(p)):
            w[comp[q]] += fg.get_edge_data(p, q, {"weight": 0})["weight"] + fg.get_edge_data(q, p, {"weight": 0})["weight"]
        if w and comp[p] != p:
            top, n = w.most_common(1)[0]
            if top != comp[p] and n >= 10 and n > 3 * w[comp[p]]:
                misplaced.append({"path": p, "component": comp[p], "coupled_to": top, "weight": round(n), "own_weight": round(w[comp[p]])})

    by_comp = defaultdict(list)
    for f in src:
        by_comp[comp[f["path"]]].append(f)
    tops = defaultdict(list)
    for t in sorted(score, key=score.get, reverse=True):
        c = comp[S[t]["path"]]
        if len(tops[c]) < 6:
            tops[c].append({"id": t, "name": S[t]["qname"], "kind": S[t]["kind"], "at": f"{S[t]['path']}:{S[t]['start']}"})
    fdoc = {s["path"]: s["doc"] for s in syms if s["kind"] == "file" and s["doc"]}
    comps = []
    for c, fs in sorted(by_comp.items()):
        ca, ce = cg.in_degree(c), cg.out_degree(c)
        doc = next((fdoc[f["path"]] for f in sorted(fs, key=lambda f: (PurePosixPath(f["path"]).stem not in ("__init__", "doc", "lib", "mod", "index", PurePosixPath(c).name), f["path"])) if f["path"] in fdoc), "")
        comps.append({"name": c, "files": len(fs), "lines": sum(f["lines"] for f in fs), "langs": sorted({f["lang"] for f in fs}), "layer": lay[c],
                      "used_by": ca, "depends_on": ce, "instability": round(ce / (ca + ce), 2) if ca + ce else None,
                      "doc": doc.split("\n\n")[0].replace("\n", " ")[:240], "top": tops[c]})
    links = [{"from": a, "to": b, "weight": round(d["weight"], 1), "back": (a, b) in back,
              "evidence": [t for _, t in sorted(cev[a, b], key=lambda x: -x[0])[:4]]} for a, b, d in cg.edges(data=True)]
    links.sort(key=lambda e: -e["weight"])
    used = defaultdict(set)
    for f, name in g["external"] or []:
        if roles[F[f][0]] == "source" and not name.endswith("(std)") and not name.startswith("?"):
            used[name].add(f)
    ext = [{"name": n, "files": len(f)} for n, f in sorted(used.items(), key=lambda x: (-len(x[1]), x[0]))[:25]]
    arch = {"repo": repo, "components": comps, "links": links, "key_symbols": key, "hubs": hubs, "entry_points": entries[:40], "surface": surface,
            "declared": manifests(root), "cycles": cycles[:10], "misplaced": misplaced[:10], "external": ext,
            "roles": dict(Counter(f["role"] for f in files)), "languages": dict(Counter(f["lang"] for f in src).most_common())}

    ranks = [{"id": i, "rank": r * len(rank)} for i, r in rank.items()]
    return arch, {"files": [{"path": f["path"], "role": f["role"], "component": comp.get(f["path"])} for f in files], "ranks": ranks}


def store(repo, arch, extra):
    """Save the analysis beside the code graph, for retrieval and the component views."""
    comps, links = arch["components"], arch["links"]
    run("MATCH (c:Component {repo:$r}) DETACH DELETE c", r=repo)
    run("UNWIND $rows AS x CREATE (c:Entity:Component {id:'component:'+$r+':'+x.name, repo:$r, name:x.name, files:x.files, lines:x.lines, layer:x.layer})",
        rows=[{k: c[k] for k in ("name", "files", "lines", "layer")} for c in comps], r=repo)
    run("UNWIND $rows AS x MATCH (f:Entity {id:'file:'+$r+':'+x.path}) SET f.role=x.role, f.component=x.component "
        "WITH f, x WHERE x.component IS NOT NULL MATCH (c:Entity {id:'component:'+$r+':'+x.component}) CREATE (f)-[:IN_COMPONENT]->(c)", rows=extra["files"], r=repo)
    run("UNWIND $rows AS x MATCH (a:Entity {id:'component:'+$r+':'+x.from}), (b:Entity {id:'component:'+$r+':'+x.to}) "
        "CREATE (a)-[:COMPONENT_DEPENDS_ON {weight:x.weight, back:x.back}]->(b)", rows=[{k: e[k] for k in ("from", "to", "weight", "back")} for e in links], r=repo)
    for i in range(0, len(extra["ranks"]), 5000):
        run("UNWIND $rows AS x MATCH (s:Entity {id:x.id}) SET s.rank=x.rank", rows=extra["ranks"][i:i + 5000])
    run("MATCH (r:Repo {name:$r}) SET r.arch=$a", r=repo, a=json.dumps(arch))


def inside(repo, name):
    """The map of one component: its own files, grouped and linked the same way as the whole codebase."""
    files = run("MATCH (f:File {repo:$r, component:$c}) OPTIONAL MATCH (f)-[:CONTAINS]->(s:Symbol) WHERE s.kind IN $kinds AND NOT (:Symbol)-[:HAS_MEMBER]->(s) "
                "WITH f, s ORDER BY s.rank DESC RETURN f.path AS path, f.lines AS lines, f.lang AS lang, "
                "[x IN collect(s)[..12] | {id:x.id, name:x.qname, kind:x.kind, start:x.start}] AS symbols",
                r=repo, c=name, kinds=["class", "struct", "interface", "trait", "function", "enum", "type", "record", "method"])
    if not files:
        return None
    rows = run("MATCH (a:File {repo:$r, component:$c})-[e:IMPORTS]->(b:File {component:$c}) RETURN a.path AS a, b.path AS b, 'imports' AS how, a.path AS f, b.path AS t, 1.0 AS w, e.lines[0] AS l "
               "UNION ALL MATCH (a:File {repo:$r, component:$c})-[:CONTAINS]->(x:Symbol)-[e:CALLS|EXTENDS|IMPLEMENTS]->(y:Symbol)<-[:CONTAINS]-(b:File {component:$c}) WHERE a <> b AND e.conf >= 0.9 "
               "RETURN a.path AS a, b.path AS b, toLower(type(e)) AS how, x.qname AS f, y.qname AS t, 1.0 + e.count AS w, e.lines[0] AS l", r=repo, c=name)
    g = nx.DiGraph()
    g.add_nodes_from(f["path"] for f in files)
    for e in rows:
        old = g.get_edge_data(e["a"], e["b"], {"weight": 0})["weight"]
        g.add_edge(e["a"], e["b"], weight=old + min(e["w"], 10))
    comp = components(files, g)
    cg, seen = nx.DiGraph(), defaultdict(list)
    cg.add_nodes_from(set(comp.values()))
    for e in rows:
        a, b = comp[e["a"]], comp[e["b"]]
        if a != b:
            cg.add_edge(a, b, weight=cg.get_edge_data(a, b, {"weight": 0})["weight"] + min(e["w"], 10))
            seen[a, b].append((e["w"], {"from": e["f"], "to": e["t"], "how": e["how"], "at": f"{e['a']}:{e['l'] or 1}"}))
    lay, back = layers(cg)
    by = defaultdict(list)
    for f in files:
        by[comp[f["path"]]].append(f)
    return {"components": [{"name": c, "files": len(fs), "lines": sum(f["lines"] for f in fs), "layer": lay[c], "used_by": cg.in_degree(c), "depends_on": cg.out_degree(c), "doc": "", "top": [],
                            "contents": [{"path": f["path"], "lines": f["lines"], "symbols": [s for s in f["symbols"] if s["id"]]} for f in sorted(fs, key=lambda f: -f["lines"])]}
                           for c, fs in sorted(by.items())],
            "links": [{"from": a, "to": b, "weight": round(d["weight"], 1), "back": (a, b) in back, "evidence": [x for _, x in sorted(seen[a, b], key=lambda x: -x[0])[:4]]}
                      for a, b, d in cg.edges(data=True)]}


def load(repo):
    from . import graph
    if a := graph.saved_arch(repo):  # available before the database is filled
        return a
    return json.loads(run("MATCH (r:Repo {name:$r}) RETURN r.arch AS a", r=repo)[0]["a"])


def mermaid(arch, max_links=40):
    ids = {c["name"]: f"c{i}" for i, c in enumerate(arch["components"])}
    esc = lambda s: s.replace('"', "'")
    out = ["flowchart TD"]
    for lv in sorted({c["layer"] for c in arch["components"]}, reverse=True):
        out.append(f'  subgraph L{lv}["Layer {lv}"]')
        out += [f'    {ids[c["name"]]}["{esc(c["name"])}<br/>{c["files"]} files, {c["lines"]} lines"]' for c in arch["components"] if c["layer"] == lv]
        out.append("  end")
    for e in arch["links"][:max_links]:
        out.append(f'  {ids[e["from"]]} {"-.->" if e["back"] else "-->"} {ids[e["to"]]}')
    return "\n".join(out)


def report(arch, diagram=True):
    """The architecture map as Markdown. Every statement is computed from the graph and carries its location."""
    a = arch
    L = [f"# Architecture of {a['repo']}", ""]
    L.append(f"{a['roles'].get('source', 0)} source files in {len(a['components'])} components. Languages: "
             + ", ".join(f"{k} ({v})" for k, v in a["languages"].items()) + ".")
    if diagram:
        L += ["", "```mermaid", mermaid(a), "```", "", "Arrows point from a component to what it depends on. Dashed arrows run against the layering."]
    L += ["", "## Components (top layer first)", ""]
    for c in sorted(a["components"], key=lambda c: (-c["layer"], -c["lines"])):
        L.append(f"- **{c['name']}** (layer {c['layer']}, {c['files']} files, {c['lines']} lines; used by {c['used_by']}, depends on {c['depends_on']})"
                 + (f": {c['doc']}" if c["doc"] else ""))
        if c["top"]:
            L.append("  - main symbols: " + ", ".join(f"`{t['name']}` [{t['at']}]" for t in c["top"][:4]))
    L += ["", "## Strongest dependencies", ""]
    for e in a["links"][:15]:
        v = e["evidence"][0]
        L.append(f"- {e['from']} -> {e['to']} (weight {e['weight']:g}{', against layering' if e['back'] else ''}): `{v['from']}` {v['how']} `{v['to']}` [{v['at']}]")
    L += ["", "## Most important symbols", ""]
    L += [f"- `{k['name']}` ({k['kind']}) [{k['at']}]: used by {k['used_by_symbols']} symbols in {k['used_by_files']} other files"
          + (f". {k['doc']}" if k["doc"] else "") for k in a["key_symbols"][:12]]
    if a["entry_points"] or a["declared"]:
        L += ["", "## Entry points", ""]
        L += [f"- {d['what']}: `{d['target']}`" for d in a["declared"]]
        L += [f"- `{e['name']}` [{e['at']}]: {e['why']}" for e in a["entry_points"][:15]]
    if a["surface"]:
        L += ["", "## Public surface (exported, not used internally, widest reach)", ""]
        L += [f"- `{e['name']}` [{e['at']}]: reaches {e['reaches']} symbols" for e in a["surface"][:10]]
    if a["hubs"]:
        L += ["", "## Files that connect the system", ""]
        L += [f"- {h['path']}: used by {h['used_by']} files, depends on {h['depends_on']}" for h in a["hubs"][:6]]
    if a["cycles"]:
        L += ["", "## Dependency cycles between files", ""]
        L += [f"- {len(c)} files: " + ", ".join(c[:8]) + (" …" if len(c) > 8 else "") for c in a["cycles"][:5]]
    if a["misplaced"]:
        L += ["", "## Files coupled more to another component than their own", ""]
        L += [f"- {m['path']} -> {m['coupled_to']} (weight {m['weight']} vs {m['own_weight']})" for m in a["misplaced"]]
    if a["external"]:
        L += ["", "## External dependencies", "", ", ".join(f"{x['name']} ({x['files']})" for x in a["external"])]
    return "\n".join(L) + "\n"

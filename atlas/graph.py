"""The call graph, served from the indexer's own output. It works within seconds of parsing and does not touch the database.

Nodes are functions and methods, plus the top-level code of files that do something when run. A call to a class is a call to its
constructor. Links: call, callback (a function handed over, for example to a router) and implementation (an interface method may run it)."""
import heapq
import json
import math
import os
import re
import subprocess
import threading
from collections import defaultdict, deque
from pathlib import Path

from .arch import ROUTE, SIDE_DIRS, components
from .db import HOME, ROOT, AtlasError, run

DIR = HOME / "graphs"
INDEXER = ROOT / "bin" / ("atlas-index.exe" if os.name == "nt" else "atlas-index")
FUNCS = {"function", "method", "macro"}
TYPES = {"class", "struct", "record", "enum", "trait", "interface", "type"}
GUESS = 0.9
VERSION = 2  # of the indexer's graph file, see indexer/graph.go


def file(repo):
    if not re.fullmatch(r"[A-Za-z0-9_][\w.-]{0,119}", repo):  # the name becomes a file name
        raise AtlasError("No such codebase.")
    return DIR / f"{repo}.json"


def read(repo):
    try:
        return json.loads(file(repo).read_text("utf8"))
    except (OSError, ValueError):
        return None


def saved_arch(repo):
    try:
        return json.loads((DIR / f"{repo}.arch.json").read_text("utf8"))
    except (OSError, ValueError):
        return None


def save_arch(repo, arch):
    tmp = DIR / f"{repo}.arch.tmp"
    tmp.write_text(json.dumps(arch), "utf8")
    os.replace(tmp, DIR / f"{repo}.arch.json")


def forget(repo):
    for p in (file(repo), DIR / f"{repo}.arch.json", DIR / f"{repo}.vectors.npz"):
        p.unlink(missing_ok=True)
    with _lock:
        _loaded.pop(repo, None)


class CallGraph:
    def __init__(self, g):
        F, N = g["files"], g["nodes"]
        self.repo, self.root, self.F, self.N = g["repo"], Path(g["root"]), F, N
        at = {(n[3], n[0]): i for i, n in enumerate(N)}
        owner = {m: p for m, p in g["parents"] or []}
        members = defaultdict(dict)
        for m, p in owner.items():
            if N[m][2] in FUNCS:
                members[p].setdefault(N[m][1], m)

        def target(i):  # Class() runs its constructor
            if N[i][2] in TYPES:
                m = members[i]
                return m.get("__init__", m.get("constructor", m.get(N[i][1], i)))
            return i

        links = {}  # (a, b) -> [kind, conf, lines]; a call outranks a callback
        for a, b, k, conf, lines in g["edges"] or []:
            if k not in "cr" or (k == "r" and N[b][2] not in FUNCS):
                continue
            if N[a][2] in TYPES:  # code in a class body runs when the file is loaded
                a = at.get((N[a][3], ""), a)
            b = target(b)
            if k == "r" and a == b:
                continue
            kind, old = ("call" if k == "c" else "callback"), links.get((a, b))
            if old is None or (old[0] != "call" and kind == "call"):
                links[a, b] = [kind, conf, lines]
            elif old[0] == kind:
                links[a, b] = [kind, max(conf, old[1]), sorted({*old[2], *lines})]
        for a, b, k, _, _ in g["edges"] or []:  # interface method -> the methods that implement it
            if k in "ie" and (k == "i" or N[b][2] in ("interface", "trait")):
                for name, m in members[b].items():
                    if (impl := members[a].get(name)) and impl != m:
                        links.setdefault((m, impl), ["implementation", 1.0, [N[impl][4]]])
        # A function written inside another and never called by name (assigned, returned, passed on) is still reached through it.
        reached = {b for a, b in links if a != b}
        for m, p in owner.items():
            if N[m][2] in FUNCS and N[p][2] in FUNCS and m not in reached:
                links[p, m] = ["callback", 1.0, [N[m][4]]]
        self.bases = defaultdict(list)  # class -> classes and interfaces it builds on
        for a, b, k, conf, _ in g["edges"] or []:
            if k in "ei" and a != b:
                self.bases[a].append(b)
        self.owner = owner
        self.links = links
        self.out, self.inn = defaultdict(list), defaultdict(list)
        for (a, b), (kind, conf, lines) in links.items():
            self.out[a].append(b)
            self.inn[b].append(a)
        for a in self.out:  # the order in which the code makes its calls
            self.out[a].sort(key=lambda b: (links[a, b][2] or [0])[0])
        self.target, self.members = target, members
        self.in_file = defaultdict(list)
        for i, n in enumerate(N):
            self.in_file[F[n[3]][0]].append(i)
        self.test = [bool(n[6] or F[n[3]][3]) for n in N]
        self.size = [0] * len(F)  # functions in each file
        for n in N:
            self.size[n[3]] += n[2] in FUNCS
        self.side = [bool(SIDE_DIRS & set(p.lower() for p in f[0].split("/")[:-1])) for f in F]
        self._modules(g)
        self._entries()

    def _modules(self, g):
        import networkx as nx
        src = [f for i, f in enumerate(self.F) if not f[3] and not self.side[i]] or [f for f in self.F if not f[3]] or self.F
        keep = {f[0] for f in src}
        fg = nx.DiGraph()
        fg.add_nodes_from(keep)
        for (a, b), _ in self.links.items():
            x, y = self.F[self.N[a][3]][0], self.F[self.N[b][3]][0]
            if x != y and x in keep and y in keep:
                fg.add_edge(x, y, weight=fg.get_edge_data(x, y, {"weight": 0})["weight"] + 1)
        comp = components([{"path": f[0], "lines": f[2]} for f in src], fg)
        self.module = [comp.get(f[0]) or ("tests" if f[3] else "/".join(f[0].split("/")[:2]) if "/" in f[0] else "(root)") for f in self.F]

    def _entries(self):
        """Where the code starts, best first. For a library that is its public surface, which shows in what its tests and examples call."""
        N, F = self.N, self.F
        self.entry, self.score = {}, {}
        for i, n in enumerate(N):
            if self.test[i] or self.side[n[3]]:
                continue
            why, base = None, 0
            dec = n[9] or []
            inner = N[self.owner[i]][2] in FUNCS if i in self.owner else False
            callers = [a for a in self.inn[i] if a != i and not self.test[a] and not self.side[N[a][3]]]
            users = len({N[a][3] for a in self.inn[i] if self.test[a] or self.side[N[a][3]]})  # test and example files that use it
            quiet = n[1].startswith("_") or any(re.match(r"(functools\.)?(cached_)?property\b|\w+\.(setter|getter)|overload|abstractmethod", d) for d in dec)
            if n[1] == "main" and n[2] in FUNCS and (F[n[3]][1] != "go" or n[0] == "main"):
                why, base = "main function", 70
            elif n[2] == "file":
                if "__main__" in dec and self.out[i]:
                    why, base = "run as a script", 45
                elif self.out[i] and F[n[3]][0].split("/")[-1].split(".")[0].lower() in ("index", "main", "app", "server", "cli", "__main__", "program") and F[n[3]][1] != "go":
                    why, base = "runs when loaded", 50 - 6 * F[n[3]][0].count("/")
            elif d := next((d for d in dec if ROUTE.search(d)), None):
                kind = next((w for w in ("tool", "command", "route", "resource", "prompt", "group") if re.search(rf"(^|\.){w}\b", d)), "route")
                why, base = {"tool": "tool handler", "command": "CLI command", "group": "CLI command", "route": "route handler"}.get(kind, f"{kind} handler"), 50
            elif n[2] in FUNCS and not quiet and not inner:
                if not callers and n[7] and self.out[i]:
                    why, base = "public, nothing here calls it", 15
                elif callers and all(self.links[a, i][0] == "callback" for a in callers):
                    why, base = "handed over as a callback", 12
                elif n[7] and users >= 3 and len(self.out[i]) > 1:
                    why, base = "public, used by tests or examples", 18
            if why:
                hidden = F[n[3]][0].split("/")[-1].split(".")[0].lower().strip("_") in ("testing", "utils", "util", "helpers", "compat") or any(p.startswith("_") and p != "__init__.py" and p != "__main__.py" for p in F[n[3]][0].split("/"))
                self.entry[i] = why
                self.score[i] = base - (12 if inner else 0) - (10 if hidden else 0) + min(30, 7 * math.log2(1 + users)) + min(6, 2 * len(callers) ** 0.5)
        if not self.entry:  # for example, a codebase that is all tests or examples
            top = heapq.nlargest(20, (i for i in range(len(N)) if self.out[i]), key=lambda i: len(self.out[i]))
            self.entry, self.score = {i: "calls the most" for i in top}, {i: len(self.out[i]) for i in top}
        self.reach = {i: self._reach(i) for i in self.entry}
        for i, r in self.reach.items():
            self.score[i] += min(24, 4 * math.log2(1 + r)) - (25 if not r else 0)

    def _reach(self, i, cap=200):
        seen, todo = {i}, deque([(i, 0)])
        while todo and len(seen) < cap:
            a, d = todo.popleft()
            if d < 5:
                for b in self.out[a]:
                    if b not in seen and not self.test[b]:
                        seen.add(b)
                        todo.append((b, d + 1))
        return len(seen) - 1

    # --- what the UI asks for

    def overrides(self, i):
        """The methods of parent classes that this one replaces, nearest first."""
        own, name, out = self.owner.get(i), self.N[i][1], []
        seen, todo = {own}, deque(self.bases.get(own, ()))
        while todo:
            c = todo.popleft()
            if c in seen:
                continue
            seen.add(c)
            if name in self.members[c]:
                out.append(self.members[c][name])
            todo.extend(self.bases.get(c, ()))
        return out

    def name(self, i):
        n = self.N[i]
        return f"{self.F[n[3]][0].split('/')[-1]} (top level)" if n[2] == "file" else n[0].split("~")[0]

    def node(self, i):
        n = self.N[i]
        d = {"id": i, "name": self.name(i), "file": self.F[n[3]][0], "line": n[4], "module": self.module[n[3]], "kind": n[2], "calls": len(self.out[i]), "callers": len(self.inn[i])}
        if self.test[i]:
            d["test"] = True
        if i in self.entry:
            d["entry"] = self.entry[i]
        return d

    def link(self, a, b):
        kind, conf, lines = self.links[a, b]
        d = {"source": a, "target": b, "kind": kind, "lines": lines}
        if conf < GUESS:
            d["guess"] = True
        return d

    def sub(self, ids):
        """The nodes with every link among them."""
        ids = list(dict.fromkeys(ids))
        have = set(ids)
        return {"nodes": [self.node(i) for i in ids], "links": [self.link(a, b) for a in ids for b in self.out[a] if b in have and a != b]}

    def order(self):
        return sorted(self.entry, key=lambda i: (-self.score[i], i))

    def start(self, starts=7, cap=42):
        """A first view that can be read at a glance: a few starting points from different places, each with its main direct calls."""
        order, picked, per = self.order(), [], defaultdict(int)
        modules = len({self.module[self.N[i][3]] for i in order[:60]})
        for limit in (max(1, round(starts / max(modules, 1))) + 1, starts):
            for e in order:
                m, kind = self.module[self.N[e][3]], self.entry[e]
                if set(self.out[e]) & set(picked) or any(e in self.out[p] for p in picked):  # part of a better starting point
                    continue
                if len(picked) < starts and e not in picked and self.out[e] and per[m] < limit and not (self.owner.get(e) is not None and per[self.owner[e], "class"] >= 2):
                    picked.append(e)
                    per[m] += 1
                    per[self.owner.get(e), "class"] += 1
        each = min(6, max(3, (cap - len(picked)) // max(1, len(picked))))
        seen, chosen = set(picked), list(picked)
        for e in picked:
            # the calls that lead furthest say most about what it does; they are shown in the order they are made
            own = [b for b in self.out[e] if b != e and not self.test[b]]
            new = sorted((b for b in own if b not in seen), key=lambda b: (-min(len(self.out[b]), 6), own.index(b)))[:each]
            edge, steps = list(new), 0
            while len(own) == 1 and len(new) < 3 and edge and steps < 3:  # a thin wrapper such as main -> run: show what is behind it
                edge = list(dict.fromkeys(c for b in edge for c in self.out[b] if c not in seen and c not in new and not self.test[c]))[:each + 1 - len(new)]
                new += edge
                steps += 1
            new = new[:max(0, cap - len(seen))]
            seen |= set(new)
            chosen += new
        funcs = sum(n[2] in FUNCS for n in self.N)
        return {**self.sub(chosen), "total": {"functions": funcs, "links": len(self.links), "entries": len(self.entry)}}

    def entries(self):
        by = defaultdict(list)
        for i in self.order():
            by[self.module[self.N[i][3]]].append({"id": i, "name": self.name(i), "why": self.entry[i], "reach": self.reach[i]})
        return [{"module": m, "items": v[:40], "total": len(v)} for m, v in sorted(by.items(), key=lambda x: -max(e["reach"] for e in x[1]))]

    def at(self, path, line):
        """The innermost function at a place in the code."""
        spans = [i for i in self.in_file.get(path, ()) if self.N[i][4] <= line <= self.N[i][5]]
        here = [i for i in spans if self.N[i][2] in FUNCS] or [i for i in spans if self.N[i][2] in TYPES]
        if not here:
            raise AtlasError("No function there.")
        return self.node(min(here, key=lambda i: self.N[i][5] - self.N[i][4]))

    def check(self, i):
        if not 0 <= i < len(self.N):
            raise AtlasError("No such function.")
        return i

    def expand(self, i, way, have, limit=30):
        """The next step from a node. Returns only what the UI does not show yet, and how much was left out."""
        side = self.out[i] if way == "out" else self.inn[i]
        new = [j for j in side if j not in have and (way == "out" or not self.test[j] or self.test[i])]
        if way == "in":
            new.sort(key=lambda j: -len(self.inn[j]))
        show = new[:limit]
        ids = {i, *show}
        near = ids | set(have)
        links = [self.link(a, b) for a in ids for b in self.out[a] if b in near and a != b]
        links += [self.link(a, b) for b in ids for a in self.inn[b] if a in near and a not in ids and a != b]
        return {"nodes": [self.node(j) for j in [i, *show]], "links": links, "left": len(new) - len(show)}

    def callers(self, i, guess=False):
        """Functions that call this one, tests last. With `guess`, only those matched by name alone."""
        rows = [a for a in self.inn[i] if a != i and (self.links[a, i][1] < GUESS) == guess]
        return sorted(rows, key=lambda a: (self.test[a], self.side[self.N[a][3]], -len(self.inn[a]), a))

    def around(self, i, keep=(), callers=8, callees=12):
        """A function in the middle, who calls it and what it calls. When neither exists, its neighbours in the code, and a reason."""
        before = self.callers(i) + self.callers(i, True)
        first = [a for a in before if not self.test[a]] or before
        after = [b for b in self.out[i] if b != i]
        near = [k for k in keep if 0 <= k < len(self.N) and ((k, i) in self.links or (i, k) in self.links)]
        ids, why = [i, *near, *first[:callers], *after[:callees]], None
        if len(set(ids)) == 1:
            own = self.owner.get(i)
            mates = [m for m in (self.members[own].values() if own is not None else self.in_file[self.F[self.N[i][3]][0]]) if m != i and self.N[m][2] in FUNCS]
            mates = mates or [m for m in self.in_file[self.F[self.N[i][3]][0]] if m != i and (self.N[m][2] in FUNCS or self.out[m])]
            home = self.F[self.N[i][3]][0].rpartition("/")[0]
            if not mates:  # alone in its file: the same folder, then whatever is best connected
                mates = [m for f, ms in self.in_file.items() if f.rpartition("/")[0] == home for m in ms if m != i and self.N[m][2] in FUNCS] or [e for e in self.order() if e != i]
            why = f"Nothing here calls {self.name(i)}, and it calls nothing in this codebase." + (" The others shown are its neighbours." if mates else "")
            ids += mates[:12]
        return {**self.sub(ids), "focus": i, "why": why}

    def trace(self, i, cap=80, depth=6):
        """Everything a function sets in motion, breadth first."""
        seen, todo, cut = {i: 0}, deque([i]), False
        while todo:
            a = todo.popleft()
            for b in self.out[a]:
                if b in seen or self.test[b]:
                    continue
                if len(seen) >= cap or seen[a] >= depth:
                    cut = True
                    continue
                seen[b] = seen[a] + 1
                todo.append(b)
        return {**self.sub(seen), "cut": cut}

    def path(self, a, b):
        """Shortest way from one function to another along calls; the other direction if there is none."""
        def find(x, y):
            prev, todo = {x: None}, deque([x])
            while todo:
                n = todo.popleft()
                if n == y:
                    out = []
                    while n is not None:
                        out.append(n)
                        n = prev[n]
                    return out[::-1]
                for m in self.out[n]:
                    if m not in prev:
                        prev[m] = n
                        todo.append(m)
        p = find(a, b)
        turned = not p
        p = p or find(b, a)
        if not p:
            return {"nodes": [self.node(a), self.node(b)], "links": [], "path": [], "reversed": False}
        return {"nodes": [self.node(i) for i in p], "links": [self.link(x, y) for x, y in zip(p, p[1:])], "path": p, "reversed": turned}

    # --- the codebase from above

    def _children(self, place):
        """What is directly inside a folder: (path, its files), largest first. Folders that hold only one folder are skipped through."""
        by = defaultdict(list)
        for k, f in enumerate(self.F):
            if not place or f[0].startswith(place + "/"):
                rest = f[0][len(place) + 1 if place else 0:]
                if self.size[k] or self.in_file.get(f[0]):
                    by[(place + "/" if place else "") + rest.split("/")[0]].append(k)
        out = []
        for path, ks in by.items():
            while len(ks) > 1 or self.F[ks[0]][0] != path:  # src -> src/click
                deeper = {self.F[k][0][len(path) + 1:].split("/")[0] for k in ks}
                if len(deeper) > 1:
                    break
                path += "/" + deeper.pop()
            out.append((path, ks))
        return sorted(out, key=lambda c: (-sum(self.size[k] for k in c[1]), c[0]))

    def members_of(self, place):
        """Files of a place: a file, a folder, or `folder/*12`, the smaller things in a folder from the 12th on."""
        if m := re.fullmatch(r"(.*?)/?\*(\d+)", place):
            return [k for _, ks in self._children(m[1])[int(m[2]):] for k in ks]
        return [k for k, f in enumerate(self.F) if f[0] == place or f[0].startswith(place + "/") or not place]

    def _split(self, place, room):
        if m := re.fullmatch(r"(.*?)/?\*(\d+)", place):
            base, at = m[1], int(m[2])
        else:
            base, at = place, 0
        rows = self._children(base)[at:]
        if len(rows) > room:
            rest = [k for _, ks in rows[room - 1:] for k in ks]
            rows = rows[:room - 1] + [((base + "/" if base else "") + f"*{at + room - 1}", rest)]
        return rows

    def places(self, place="", room=26):
        """The parts of a folder (or of everything) with their sizes, and how many calls run between them."""
        parts = self._split(place, room)
        while len(parts) < 7:  # a few large folders say little: look inside the largest
            big = next(((p, ks) for p, ks in sorted(parts, key=lambda c: -sum(self.size[k] for k in c[1] if not self.F[k][3])) if len(ks) > 1 and not p.rsplit("/", 1)[-1].startswith("*") and not all(self.F[k][3] for k in ks)), None)
            if not big or len(inner := self._split(big[0], max(5, room - len(parts) + 1))) < 2:
                break
            parts = [p for p in parts if p[0] != big[0]] + inner
        parts = [p for p in parts if sum(self.size[k] for k in p[1])] or parts
        where = {k: i for i, (_, ks) in enumerate(parts) for k in ks}
        weight = defaultdict(int)
        tests = {i for i, (_, ks) in enumerate(parts) if all(self.F[k][3] for k in ks)}
        for (a, b), (_, conf, lines) in self.links.items():
            if self.test[a] and len(tests) < len(parts):  # tests call everything, which would bury the rest
                continue
            x, y = where.get(self.N[a][3]), where.get(self.N[b][3])
            if x is not None and y is not None and x != y and conf >= GUESS:
                weight[x, y] += max(1, len(lines))
        def label(p, ks):
            last = p.rsplit("/", 1)[-1]
            return f"{len(self._children(p.rsplit('/', 1)[0] if '/' in p else '')) - int(last[1:])} more" if re.fullmatch(r"\*\d+", last) else p
        nodes = []
        for i, (p, ks) in enumerate(parts):
            alone = len(ks) == 1 and self.F[ks[0]][0] == p
            nodes.append({"id": -1 - i, "name": label(p, ks), "place": p, "kind": "place", "file": p, "line": 0, "module": p, "functions": sum(self.size[k] for k in ks), "files": len(ks), "alone": alone,
                          "calls": sum(w for (a, _), w in weight.items() if a == i), "callers": sum(w for (_, b), w in weight.items() if b == i), **({"test": True} if all(self.F[k][3] for k in ks) else {})})
        # each part's strongest connections; the rest would only be clutter
        keep = set()
        for i in range(len(parts)):
            for side, n in ((0, 2), (1, 1)):
                keep |= set(sorted((e for e in weight if e[side] == i), key=lambda e: -weight[e])[:n])
        return {"nodes": nodes, "links": [{"source": -1 - a, "target": -1 - b, "kind": "call", "lines": [], "weight": weight[a, b]} for a, b in sorted(keep, key=lambda e: -weight[e])[:70]]}

    def inside(self, place, room=26, cap=60):
        """Opens a place: its functions when they fit on the screen, otherwise its parts."""
        ks = set(self.members_of(place))
        if not ks:
            raise AtlasError(f"There is nothing called {place} here.")
        ids = [i for i, n in enumerate(self.N) if n[3] in ks and (n[2] in FUNCS or (n[2] == "file" and self.out[i]))]
        one = len(ks) == 1
        if not one and len(ids) > 45:
            m = self.places(place, room)
            if len(m["nodes"]) > 1:
                return {**m, "map": True, "total": len(ids), "files": len(ks)}
        show = ids
        if len(ids) > cap:  # the ones most connected to the rest of the code
            show = sorted(heapq.nlargest(cap, ids, key=lambda i: (len(self.inn[i]) + len(self.out[i]), -i)))
        return {**self.sub(show), "map": False, "total": len(ids), "files": len(ks)}

    def tree(self):
        """Every file with its number of functions, for the file list."""
        return [{"path": f[0], "functions": self.size[k], "lines": f[2], **({"test": True} if f[3] else {})} for k, f in enumerate(self.F) if self.size[k] or self.in_file.get(f[0])]

    def search(self, q, limit=20):
        q = q.strip().lower()
        words = re.findall(r"[a-z0-9_$]+", q)
        if not words:
            return []
        flat = re.sub(r"[^a-z0-9]", "", q)
        best = []
        for i, n in enumerate(self.N):
            if n[2] not in FUNCS and not (n[2] == "file" and self.out[i]) and not (n[2] in TYPES and (self.out[i] or self.inn[i])):
                continue
            name, full = n[1].lower(), n[0].lower()
            if name == q or full == q:
                s = 100
            elif name.startswith(q):
                s = 80 - len(name) / 10
            elif flat and flat in re.sub(r"[^a-z0-9]", "", full):
                s = 60 - len(full) / 10
            elif all(w in full or w in self.F[n[3]][0].lower() for w in words):
                s = 30 - len(full) / 10
            else:
                continue
            best.append((s - 40 * self.test[i] + min(len(self.inn[i]), 20) / 10 + 3 * (i in self.entry), -i))
        return [self.node(-i) for _, i in heapq.nlargest(limit, best)]

    def source(self, path):
        p = self.root / path
        if p.is_symlink() or not p.is_file():
            raise AtlasError(f"{path} no longer exists on disk. Index the codebase again.")
        return p.read_bytes().decode("utf8", "replace").split("\n")

    def detail(self, i):
        """A function with its source, callers and callees, each with the lines where the call happens."""
        n = self.N[i]
        d = {**self.node(i), "end": n[5], "doc": n[8], "decorators": [x for x in n[9] or [] if x != "__main__"]}
        try:
            lines = self.source(self.F[n[3]][0])
            last = min(n[5], len(lines), n[4] + (1499 if n[2] == "file" else 799))
            d["code"] = "\n".join(l.rstrip() for l in lines[n[4] - 1:last])
        except AtlasError as e:
            d["code"], d["problem"] = None, str(e)
        rel = lambda j, a, b: {"id": j, "name": self.name(j), "short": self.N[j][1], "file": self.F[self.N[j][3]][0], "line": self.N[j][4], "test": self.test[j], **{k: v for k, v in self.link(a, b).items() if k in ("kind", "lines", "guess")}}
        d["callees"] = [rel(j, i, j) for j in self.out[i]][:300]
        d["from"] = sorted((rel(j, j, i) for j in self.inn[i]), key=lambda r: (r["test"], r["file"], r["line"]))[:300]
        for r in d["callees"]:  # a constructor is written as its class
            if r["short"] in ("__init__", "constructor"):
                r["short"] = r["name"].split(".")[-2] if "." in r["name"] else r["short"]
        return d


def current(p):
    try:
        with p.open("rb") as f:
            return f.read(16).startswith(b'{"v":%d,' % VERSION)
    except OSError:
        return False


_loaded, _lock, _building = {}, threading.Lock(), defaultdict(threading.Lock)


def load(repo):
    """The graph of a codebase, kept in memory. Codebases indexed by an older version get theirs written now."""
    p = file(repo)
    with _building[repo]:
        if not current(p):
            row = run("MATCH (r:Repo {name:$r}) RETURN r.root AS root", r=repo)
            if not row:
                raise AtlasError(f"{repo!r} is not here.")
            DIR.mkdir(parents=True, exist_ok=True)
            r = subprocess.run([str(INDEXER), "-repo", repo, "-graph", str(p), row[0]["root"]], capture_output=True, text=True, encoding="utf8")
            if r.returncode and not p.exists():
                raise AtlasError("The call graph could not be built: " + (r.stderr.strip().splitlines() or ["unknown error"])[-1])
        stamp = p.stat().st_mtime_ns
        with _lock:
            got = _loaded.get(repo)
        if got and got[0] == stamp:
            return got[1]
        g = CallGraph(read(repo))
        with _lock:
            _loaded[repo] = (stamp, g)
            while len(_loaded) > 4:
                _loaded.pop(next(iter(_loaded)))
        return g

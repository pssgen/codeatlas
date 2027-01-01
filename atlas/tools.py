"""The agent's read-only tools over the graph. Everything they show is recorded, so citations can be checked against it."""
import hashlib
from collections import defaultdict
from pathlib import Path

from . import arch, retrieve
from .db import run

LOC = lambda s: f"{s['path']}:{s['start']}-{s['end']}"


class Toolbox:
    def __init__(self, repo):
        self.repo = repo
        self.seen = defaultdict(list)  # path -> [(start, end)] line ranges shown to the model
        self.names = set()

    def _saw(self, path, start, end=None):
        self.seen[path].append((start, end or start))

    def _find(self, name):
        found = retrieve.find(self.repo, name)
        if not found:
            near = retrieve.fulltext(self.repo, name, 5)
            raise LookupError(f"No symbol named {name!r}." + (" Similar: " + ", ".join(f"{h['qname']} [{h['path']}:{h['start']}]" for h in near) if near else ""))
        return found

    def _pick(self, name):
        found = self._find(name)
        return found[0], [f for f in found[1:] if f["name"] == found[0]["name"]]

    def source(self, path, start, end):
        """Plain source lines of an indexed file. Paths are looked up in the index, so nothing else on disk is reachable."""
        f = run("MATCH (r:Repo {name:$r}), (f:File {repo:$r, path:$p}) RETURN r.root AS root, f.lines AS lines, f.hash AS hash", r=self.repo, p=path)
        if not f:
            raise LookupError(f"{path!r} is not an indexed file.")
        p = Path(f[0]["root"]) / path
        if p.is_symlink() or not p.is_file():
            raise LookupError(f"{path} no longer exists on disk. Index the codebase again.")
        raw = p.read_bytes()
        self.stale = hashlib.sha256(raw).hexdigest()[:16] != f[0]["hash"]
        text = raw.decode("utf8", "replace").split("\n")
        start, end = max(1, start), min(end, f[0]["lines"], len(text))
        if end < start:
            raise LookupError(f"{path} has {f[0]['lines']} lines.")
        return "\n".join(l.rstrip() for l in text[start - 1:end])

    def _lines(self, path, start, end):
        """The same, numbered for the model and recorded as seen."""
        code = self.source(path, start, end).split("\n")
        start = max(1, start)
        self._saw(path, start, start + len(code) - 1)
        return ("(file changed since indexing; line numbers may be off)\n" if self.stale else "") + "\n".join(f"{i:5}| {l}" for i, l in enumerate(code, start))

    # --- tools

    def architecture(self):
        a = arch.load(self.repo)
        for k in a["key_symbols"] + a["entry_points"] + a["surface"] + [t for c in a["components"] for t in c["top"]]:
            self._saw(k["at"].rsplit(":", 1)[0], int(k["at"].rsplit(":", 1)[1]))
        for e in a["links"]:
            p, l = e["evidence"][0]["at"].rsplit(":", 1)
            self._saw(p, int(l))
        return arch.report(a, diagram=False)

    def search_code(self, query, k=8):
        hits = retrieve.search(self.repo, query, k=min(max(int(k), 1), 20))
        if not hits:
            return "No matches."
        out = []
        code = {r["id"]: r["c"] for r in run("UNWIND $ids AS i MATCH (s:Entity {id:i}) RETURN i AS id, s.code AS c", ids=[h["id"] for h in hits])}
        for h in hits:
            self._saw(h["path"], h["start"])
            out.append(f"- {h['qname']} ({h['kind']}) [{LOC(h)}]\n    {h['signature'][:200]}" + (f"\n    {' '.join(h['doc'].split())[:200]}" if h["doc"] else ""))
            if h["kind"] not in ("file", "doc"):  # a file entry's text is not contiguous
                for n, text in retrieve.best_lines(code[h["id"]], h["start"], query):
                    self._saw(h["path"], n)
                    out.append(f"    {n}| {text}")
        return "\n".join(out)

    def read_symbol(self, name, max_lines=120):
        s, others = self._pick(name)
        end = min(s["end"], s["start"] + max_lines - 1)
        out = [f"{s['qname']} ({s['kind']}) [{LOC(s)}]", self._lines(s["path"], s["start"], end)]
        if end < s["end"]:
            out.append(f"  ... {s['end'] - end} more lines; use read_lines")
        if s["kind"] in ("class", "struct", "interface", "trait", "enum", "namespace", "record", "type"):
            ms = run("MATCH (:Entity {id:$i})-[:HAS_MEMBER]->(m:Symbol) RETURN m.name AS name, m.path AS path, m.start AS start ORDER BY m.path, m.start LIMIT 80", i=s["id"])
            if ms:
                out.append("members: " + ", ".join(f"{m['name']} [{m['path']}:{m['start']}]" for m in ms))
                for m in ms:
                    self._saw(m["path"], m["start"])
        for label, q in (("is a", "(:Entity {id:$i})-[e:EXTENDS|IMPLEMENTS]->(o:Symbol)"), ("extended or implemented by", "(:Entity {id:$i})<-[e:EXTENDS|IMPLEMENTS]-(o:Symbol)")):
            rs = run(f"MATCH {q} RETURN o.qname AS n, o.path AS path, o.start AS start LIMIT 20", i=s["id"])
            if rs:
                out.append(f"{label}: " + ", ".join(f"{r['n']} [{r['path']}:{r['start']}]" for r in rs))
                for r in rs:
                    self._saw(r["path"], r["start"])
        if others:
            out.append("other symbols with this name: " + ", ".join(f"{o['qname']} [{o['path']}:{o['start']}]" for o in others[:6]))
        return "\n".join(out)

    def read_lines(self, path, start, end):
        start, end = int(start), int(end)
        return f"{path}:{start}-{min(end, start + 249)}\n" + self._lines(path, start, min(end, start + 249))

    def file_outline(self, path):
        ss = run("MATCH (s:Symbol {repo:$r, path:$p}) WHERE s.kind <> 'file' RETURN s.qname AS n, s.kind AS k, s.start AS a, s.end AS b, s.signature AS sig ORDER BY a", r=self.repo, p=path)
        io = run("MATCH (f:File {repo:$r, path:$p}) RETURN f.lines AS lines, f.component AS c, [(f)-[:IMPORTS]->(g) | g.path] AS out, [(f)<-[:IMPORTS]-(g) | g.path] AS inn", r=self.repo, p=path)
        if not io:
            raise LookupError(f"{path!r} is not an indexed file.")
        for s in ss:
            self._saw(path, s["a"], s["b"])
        x = io[0]
        return "\n".join([f"{path} ({x['lines']} lines, component {x['c']})", "imports: " + (", ".join(sorted(x["out"])) or "nothing in this repository"),
                          "imported by: " + (", ".join(sorted(x["inn"])[:30]) or "nothing in this repository")] + [f"  {s['a']}-{s['b']} {s['k']} {s['n']}" for s in ss])

    def trace(self, name, direction="callees", depth=2):
        """Follow calls out of (callees) or into (callers) a symbol."""
        if direction not in ("callees", "callers"):
            raise LookupError("direction must be callees or callers")
        root, _ = self._pick(name)
        fwd = direction == "callees"
        depth = min(max(int(depth), 1), 5)
        out, done, shown = [f"{direction} of {root['qname']} [{LOC(root)}]"], {root["id"]}, 0
        ids = [root["id"]]
        if root["kind"] in ("class", "struct", "interface", "trait"):
            ids += [m["id"] for m in run("MATCH (:Entity {id:$i})-[:HAS_MEMBER]->(m:Symbol) RETURN m.id AS id", i=root["id"])]
        self._saw(root["path"], root["start"])

        def step(ids, level):
            nonlocal shown
            arrow = "(a)-[e:CALLS]->(s:Symbol)" if fwd else "(a)<-[e:CALLS]-(s:Symbol)"
            rows = run(f"UNWIND $ids AS i MATCH (a:Entity {{id:i}}) MATCH {arrow} WHERE s.id <> i RETURN s.id AS id, s.qname AS qname, s.path AS path, s.start AS start, s.test AS test, "
                       "e.lines AS lines, e.conf AS conf, a.path AS apath, a.qname AS aq ORDER BY s.test, e.conf < 0.9, e.lines[0], s.id", ids=ids) if level <= depth else []
            # a call to an interface method may land in any implementation
            impl = run("UNWIND $ids AS i MATCH (m:Entity {id:i})<-[:HAS_MEMBER]-(t:Symbol)<-[:IMPLEMENTS]-(c:Symbol)-[:HAS_MEMBER]->(s:Symbol) WHERE s.name=m.name "
                       "RETURN s.id AS id, s.qname AS qname, s.path AS path, s.start AS start LIMIT 8", ids=ids) if fwd else []
            tests = 0
            for r in rows:
                if r["test"] and not root["test"] and not fwd:
                    tests += 1
                    continue
                if shown >= 80:
                    out.append("  ... truncated")
                    return
                site = f"{r['apath'] if fwd else r['path']}:{(r['lines'] or [r['start']])[0]}"
                p, l = site.rsplit(":", 1)
                self._saw(p, int(l))
                self._saw(r["path"], r["start"])
                again = r["id"] in done
                out.append(f"{'  ' * level}- {r['qname']} [{r['path']}:{r['start']}] called at [{site}]" + (" (guess: matched by name only)" if r["conf"] < 0.9 else "")
                           + (" (already shown)" if again else ""))
                shown += 1
                if not again and r["conf"] >= 0.9 and (fwd or level < depth):
                    done.add(r["id"])
                    step([r["id"]], level + 1)
            for r in impl:
                if shown < 80:
                    again = r["id"] in done
                    done.add(r["id"])
                    shown += 1
                    self._saw(r["path"], r["start"])
                    out.append(f"{'  ' * level}- may dispatch to {r['qname']} [{r['path']}:{r['start']}]{' (already shown)' if again else ''}")
                    if level < depth and not again:
                        step([r["id"]], level + 1)
            if tests:
                out.append(f"{'  ' * level}- plus {tests} test caller(s)")

        step(ids, 1)
        return "\n".join(out) if len(out) > 1 else out[0] + "\n  none found in this repository"

    def find_path(self, source, target):
        """Shortest dependency path between two symbols."""
        a, b = self._pick(source)[0], self._pick(target)[0]
        rows = []
        for rels in ("CALLS", "CALLS|REFERENCES", "CALLS|REFERENCES|HAS_MEMBER|EXTENDS|IMPLEMENTS"):  # a pure call chain says most
            if not rows and a["id"] != b["id"]:
                rows = run(f"MATCH (a:Entity {{id:$a}}), (b:Entity {{id:$b}}) MATCH p = shortestPath((a)-[:{rels}*..12]->(b)) "
                           "RETURN [n IN nodes(p) | {n:n.qname, path:n.path, start:n.start}] AS ns, [e IN relationships(p) | {t:type(e), lines:e.lines, conf:e.conf}] AS es", a=a["id"], b=b["id"])
        if not rows:
            self._saw(a["path"], a["start"])
            self._saw(b["path"], b["start"])
            return (f"No static dependency path from {a['qname']} [{a['path']}:{a['start']}] to {b['qname']} [{b['path']}:{b['start']}]. "
                    "They may still connect at run time through a stored function or an untyped value, which the index does not follow.")
        ns, es = rows[0]["ns"], rows[0]["es"]
        out = [f"{ns[0]['n']} [{ns[0]['path']}:{ns[0]['start']}]"]
        self._saw(ns[0]["path"], ns[0]["start"])
        for prev, n, e in zip(ns, ns[1:], es):
            at = f" at [{prev['path']}:{e['lines'][0]}]" if e["lines"] else ""
            if at:
                self._saw(prev["path"], e["lines"][0])
            self._saw(n["path"], n["start"])
            out.append(f"  -{e['t'].lower().replace('_', ' ')}{at}{' (guess)' if (e['conf'] or 1) < 0.9 else ''}-> {n['n']} [{n['path']}:{n['start']}]")
        return "\n".join(out)

    def impact(self, name):
        """What could be affected by changing a symbol: everything that transitively depends on it."""
        s, _ = self._pick(name)
        rows = run("""MATCH (t:Entity {id:$i}) OPTIONAL MATCH (t)-[:HAS_MEMBER]->(m:Symbol) WITH t, collect(m) + t AS ts UNWIND ts AS x
            MATCH p = (d:Symbol)-[:CALLS|REFERENCES|EXTENDS|IMPLEMENTS*1..4]->(x) WHERE all(e IN relationships(p) WHERE e.conf >= 0.9) AND NOT d IN ts
            WITH d, min(length(p)) AS dist MATCH (f:File)-[:CONTAINS]->(d)
            RETURN d.qname AS n, d.path AS path, d.start AS start, d.test AS test, dist, f.component AS c ORDER BY dist, d.rank DESC, d.id""", i=s["id"])
        code = [r for r in rows if not r["test"]]
        tests = sorted({r["path"] for r in rows if r["test"]})
        out = [f"Changing {s['qname']} [{LOC(s)}] can affect {len(code)} symbols in {len({r['path'] for r in code})} files (up to 4 steps away), and {len(tests)} test files."]
        self._saw(s["path"], s["start"])
        comps = defaultdict(int)
        for r in code:
            comps[r["c"] or "examples/docs"] += 1
        if comps:
            out.append("by component: " + ", ".join(f"{c} ({n})" for c, n in sorted(comps.items(), key=lambda x: -x[1])))
        for r in code[:30]:
            self._saw(r["path"], r["start"])
            out.append(f"  {'direct' if r['dist'] == 1 else str(r['dist']) + ' steps'}: {r['n']} [{r['path']}:{r['start']}]")
        if len(code) > 30:
            out.append(f"  ... {len(code) - 30} more")
        if tests:
            out.append("tests to run: " + ", ".join(tests[:15]) + (" ..." if len(tests) > 15 else ""))
        return "\n".join(out)

    def grep(self, text):
        """Exact, case-insensitive text search over indexed code."""
        if len(text) < 2:
            raise LookupError("search text is too short")
        rows = run("MATCH (s:Symbol {repo:$r}) WHERE toLower(s.code) CONTAINS toLower($t) AND s.kind <> 'file' AND NOT (s)-[:HAS_MEMBER]->(:Symbol) "
                   "RETURN s.qname AS n, s.path AS path, s.start AS start, s.code AS code ORDER BY s.test, s.path, s.start LIMIT 200", r=self.repo, t=text)
        out = []
        for r in rows:
            for i, l in enumerate(r["code"].split("\n")):
                if text.lower() in l.lower():
                    self._saw(r["path"], r["start"] + i)
                    out.append(f"{r['path']}:{r['start'] + i}: {l.strip()[:160]}  (in {r['n']})")
        return "\n".join(out[:40]) + (f"\n... {len(out) - 40} more" if len(out) > 40 else "") if out else "No matches inside named symbols."

    def call(self, name, args):
        """Run a tool by name with model-supplied arguments. Returns (text, is_error)."""
        spec = next((t for t in SCHEMAS if t["name"] == name), None)
        if not spec:
            return f"Unknown tool {name!r}.", True
        props, need = spec["input_schema"]["properties"], spec["input_schema"]["required"]
        if not isinstance(args, dict) or any(k not in args for k in need) or any(k not in props for k in args):
            return f"Invalid arguments. {name} takes {list(props)}; required: {need}.", True
        for k, v in args.items():
            if props[k]["type"] == "string" and not isinstance(v, str):
                return f"{k} must be a string.", True
        try:
            return getattr(self, name)(**args), False
        except (LookupError, ValueError, TypeError) as e:
            return str(e), True


def _t(tool, desc, required=(), **props):
    return {"name": tool, "description": desc, "input_schema": {"type": "object", "additionalProperties": False, "required": list(required),
            "properties": {k: {"type": t, "description": d} for k, (t, d) in props.items()}}}


NAME = ("string", "Symbol name, qualified name (Class.method) or path:line")
SCHEMAS = [
    _t("architecture", "The computed architecture map: components, layers, strongest dependencies, key symbols, entry points, cycles. Use for questions about overall structure."),
    _t("search_code", "Find symbols by meaning or keywords. Use when you do not know the name of what you need.", ["query"],
       query=("string", "What to look for, in plain words or identifiers"), k=("integer", "Results, 1-20 (default 8)")),
    _t("read_symbol", "Source code of one symbol with line numbers, plus its members, bases and subtypes.", ["name"], name=NAME),
    _t("read_lines", "Source lines from an indexed file, at most 250.", ["path", "start", "end"], path=("string", "Repository-relative path"), start=("integer", "First line"), end=("integer", "Last line")),
    _t("file_outline", "All symbols in a file, and which files it imports or is imported by.", ["path"], path=("string", "Repository-relative path")),
    _t("trace", "Follow resolved calls from a symbol. callees: what it does step by step. callers: who uses it.", ["name"], name=NAME,
       direction=("string", "callees (default) or callers"), depth=("integer", "1-5, default 2")),
    _t("find_path", "Shortest chain of calls and references from one symbol to another.", ["source", "target"], source=NAME, target=NAME),
    _t("impact", "Everything that transitively depends on a symbol, by component, and the tests that cover it.", ["name"], name=NAME),
    _t("grep", "Exact text search in code, for strings, error messages and config keys.", ["text"], text=("string", "Literal text")),
]

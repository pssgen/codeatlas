"""Score the indexer's CALLS edges against ground truth.

    python eval/calls.py go <repo>       # truth: go/types (loads packages, so dependencies must be downloadable)
    python eval/calls.py ts <repo>       # truth: the TypeScript compiler (JavaScript too)
    python eval/calls.py python <repo>   # truth: Jedi static inference

Scored per call site (file, line, callee name), for calls whose true target is a function in the repository.
  recall    = true call sites where the indexer produced the true target
  precision = predicted call sites whose target is the true one, among sites where truth is known
"""
import ast, json, subprocess, sys, tempfile
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXE = ".exe" if sys.platform == "win32" else ""


def truth_go(repo):
    out = subprocess.run([str(ROOT / "bin" / f"gotruth{EXE}"), str(repo)], capture_output=True, check=True).stdout
    return [(c["path"], c["line"], c["name"], c["tpath"], c["tline"]) for c in json.loads(out)]


def truth_ts(repo):
    out = subprocess.run(["node", str(ROOT / "eval/tstruth/truth.mjs"), str(repo)], capture_output=True, check=True).stdout
    return [(c["path"], c["line"], c["name"], c["tpath"], c["tline"]) for c in json.loads(out)]


def truth_python(repo):
    import jedi
    # explicit sys_path: otherwise `import click` finds the copy installed next to Jedi, not the repository's
    project = jedi.Project(str(repo), sys_path=[str(repo / "src"), str(repo)], load_unsafe_extensions=False)
    for path in sorted(repo.rglob("*.py")):
        src = path.read_text("utf8", "replace")
        script = jedi.Script(src, path=path, project=project)
        for n in ast.walk(ast.parse(src)):
            if not isinstance(n, ast.Call):
                continue
            f = n.func
            if isinstance(f, ast.Name):
                name, line, col = f.id, f.lineno, f.col_offset
            elif isinstance(f, ast.Attribute):
                name, line, col = f.attr, f.end_lineno, f.end_col_offset - len(f.attr)
            else:
                continue
            try:
                defs = script.goto(line, col, follow_imports=True)
            except Exception:
                continue
            for d in defs[:1]:
                if d.type not in ("function", "class") or not d.module_path:
                    continue
                p = Path(d.module_path)
                inside = p.is_relative_to(repo)
                yield (path.relative_to(repo).as_posix(), line, name, p.relative_to(repo).as_posix() if inside else "", d.line)


def main(lang, repo):
    repo = Path(repo).resolve()
    with tempfile.TemporaryDirectory() as t:
        out = Path(t) / "ix.json"
        subprocess.run([str(ROOT / "bin" / f"atlas-index{EXE}"), "-json", str(out), str(repo)], check=True, capture_output=True)
        ix = json.loads(out.read_text("utf8"))
    sym = {s["id"]: s for s in ix["symbols"]}
    pred = defaultdict(list)  # (path, line, name) -> [(target, conf)]
    for e in ix["edges"]:
        if e["type"] == "CALLS" and e["to"] in sym:
            t = sym[e["to"]]
            for line in e["lines"]:
                pred[sym[e["from"]]["path"], line, t["name"]].append((t, e["conf"], e["via"]))
    truth = defaultdict(set)
    for p, l, n, tp, tl in {"go": truth_go, "ts": truth_ts, "python": truth_python}[lang](repo):
        truth[p, l, n].add((tp, tl))
    spans = defaultdict(list)
    for s in ix["symbols"]:
        spans[s["path"]].append(s)

    def hit(t, tr):
        for p, l in tr:
            if t["path"] == p and t["start"] <= l <= t["end"]:
                return True
            # Jedi reports the first @overload stub; any definition with the same qualified name is the same function
            if any(s["qname"] == t["qname"] and s["start"] <= l <= s["end"] for s in spans[p] if p == t["path"]):
                return True
        return False

    inside = {k: v for k, v in truth.items() if any(p for p, _ in v)}
    found = sum(any(hit(t, v) for t, *_ in pred.get(k, [])) for k, v in inside.items())
    found_hi = sum(any(hit(t, v) and c >= .9 for t, c, _ in pred.get(k, [])) for k, v in inside.items())
    print(f"{repo.name}: {len(inside)} true in-repo call sites ({len(truth)} with known targets)")
    print(f"  recall     {found / len(inside):6.1%}   (high-confidence edges only {found_hi / len(inside):.1%})")
    for label, lo, hi in (("conf >= 0.9", .9, 2), ("conf 0.5 (unique name)", 0, .9)):
        judged = [hit(t, truth[k]) for k, ts in pred.items() if k in truth for t, c, _ in ts if lo <= c < hi]
        if judged:
            print(f"  precision  {sum(judged) / len(judged):6.1%}   {label}, n={len(judged)}")
    if "-v" in sys.argv:
        for k, v in list(inside.items()):
            if not any(hit(t, v) for t, *_ in pred.get(k, [])):
                print("  MISS", *k, "->", v)
        for k, ts in pred.items():
            for t, c, via in ts:
                if k in truth and not hit(t, truth[k]) and c >= .9:
                    print("  WRONG", *k, "->", t["id"], via, truth[k])


main(sys.argv[1], sys.argv[2])

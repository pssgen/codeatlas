"""atlas: understand an unfamiliar repository."""
import argparse
import json
import sys

from . import agent, arch, pipeline
from .db import AtlasError, repos, require_repo
from .tools import Toolbox


def main(argv=None):
    for s in (sys.stdout, sys.stderr):
        s.reconfigure(encoding="utf8", errors="replace")
    p = argparse.ArgumentParser(prog="atlas", description=__doc__)
    sub = p.add_subparsers(dest="cmd", required=True)

    def cmd(name, help, repo=True):
        c = sub.add_parser(name, help=help)
        if repo:
            c.add_argument("--repo", "-r", help="indexed repository (optional when there is only one)")
        return c

    c = cmd("index", "index a folder or an https git URL", repo=False)
    c.add_argument("source")
    c.add_argument("--name")
    c.add_argument("--no-embed", action="store_true", help="skip embeddings: much faster, search uses text and graph only")
    cmd("repos", "list indexed repositories", repo=False)
    cmd("forget", "remove a repository from the graph (never touches its files)", repo=False).add_argument("name")
    c = cmd("map", "print the architecture map")
    c.add_argument("--json", action="store_true")
    c = cmd("ask", "ask a question")
    c.add_argument("question")
    c.add_argument("--llm", choices=["auto", "claude", "ollama", "none"], default="auto")
    for name, help in (("search", "find symbols by meaning, words or name"), ("show", "show a symbol's source"), ("impact", "what depends on a symbol")):
        cmd(name, help).add_argument("what")
    c = cmd("trace", "follow calls from or to a symbol")
    c.add_argument("what")
    c.add_argument("--callers", action="store_true")
    c.add_argument("--depth", type=int, default=3)
    c = cmd("path", "how one symbol reaches another")
    c.add_argument("source")
    c.add_argument("target")
    c = cmd("serve", "open the web UI", repo=False)
    c.add_argument("--port", type=int, default=8200)
    a = p.parse_args(argv)
    try:
        return dispatch(a)
    except AtlasError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130


def dispatch(a):
    log = lambda m: print(f"  {m}", file=sys.stderr)
    if a.cmd == "index":
        info, m = pipeline.index(a.source, a.name, not a.no_embed, log)
        s = info["stats"]
        c = s["calls"]
        print(f"{info['repo']}: {s['files']} files, {s['symbols']} symbols, {sum(s['edges'].values())} edges, {len(m['components'])} components")
        print(f"call sites: {c.get('resolved', 0)} resolved to this repository, {c.get('guessed', 0)} guessed by name, {c.get('external', 0)} external, "
              f"{c.get('unresolved', 0)} on values of unknown type (often library objects)")
        if s["partial_files"]:
            print(f"{s['partial_files']} files have syntax Tree-sitter could not fully parse")
        print(f"next: atlas map -r {info['repo']}")
    elif a.cmd == "repos":
        for r in repos():
            print(f"{r['name']:24} {r['files'] or 0:6} files {r['symbols'] or 0:7} symbols  {r['status']:9} {r['root']}")
    elif a.cmd == "forget":
        if a.name not in [r["name"] for r in repos()]:
            raise AtlasError(f"{a.name!r} is not indexed.")
        pipeline.forget(a.name)
    elif a.cmd == "serve":
        import uvicorn
        print(f"http://127.0.0.1:{a.port}")
        uvicorn.run("atlas.server:app", host="127.0.0.1", port=a.port, log_level="warning")
    else:
        repo = require_repo(a.repo)["name"]
        if a.cmd == "map":
            m = arch.load(repo)
            print(json.dumps(m, indent=1) if a.json else arch.report(m))
        elif a.cmd == "ask":
            def emit(e):
                if e["type"] == "tool":
                    log(f"{e['name']} {json.dumps(e['args'], ensure_ascii=False)}")
                elif e["type"] == "repair":
                    log("checking citations: " + e["problem"][:200])
            r = agent.ask(repo, a.question, a.llm, emit)
            print(r["answer"])
            bad = [c for c in r["citations"] if c["status"] != "verified"]
            print(f"\n[{r['backend']}] {len(r['citations']) - len(bad)} of {len(r['citations'])} citations verified")
            for c in bad:
                print(f"  not verified: {c['cite']}: {c['why']}")
        else:
            box = Toolbox(repo)
            text, err = {"search": lambda: box.call("search_code", {"query": a.what, "k": 10}), "show": lambda: box.call("read_symbol", {"name": a.what}),
                         "impact": lambda: box.call("impact", {"name": a.what}),
                         "trace": lambda: box.call("trace", {"name": a.what, "direction": "callers" if a.callers else "callees", "depth": a.depth}),
                         "path": lambda: box.call("find_path", {"source": a.source, "target": a.target})}[a.cmd]()
            if err:
                raise AtlasError(text)
            print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())

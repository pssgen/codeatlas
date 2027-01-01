"""codeatlas: understand an unfamiliar codebase."""
import argparse
import json
import re
import subprocess
import sys
import time

from . import agent, arch, jobs, models, pipeline, settings
from .db import ROOT, AtlasError, repos, require_repo
from .tools import Toolbox


def main(argv=None):
    for s in (sys.stdout, sys.stderr):
        s.reconfigure(encoding="utf8", errors="replace")
    p = argparse.ArgumentParser(prog="codeatlas", description=__doc__)
    sub = p.add_subparsers(dest="cmd", required=True)

    def cmd(name, help, repo=True):
        c = sub.add_parser(name, help=help)
        if repo:
            c.add_argument("--repo", "-r", help="codebase name (optional when there is only one)")
        return c

    c = cmd("serve", "start the app in your browser", repo=False)
    c.add_argument("--port", type=int, default=8200)
    c.add_argument("--no-browser", action="store_true")
    c = cmd("index", "add a local folder or a Git URL", repo=False)
    c.add_argument("source")
    c.add_argument("--no-embed", action="store_true", help="skip search by meaning: much faster")
    cmd("repos", "list codebases", repo=False)
    cmd("remove", "remove a codebase (your own folders are never deleted)", repo=False).add_argument("name")
    cmd("map", "print the architecture map").add_argument("--json", action="store_true")
    cmd("ask", "ask a question, using the model chosen in Settings").add_argument("question")
    for name, help in (("search", "find symbols by meaning, words or name"), ("show", "show a symbol's source"), ("impact", "what depends on a symbol")):
        cmd(name, help).add_argument("what")
    c = cmd("trace", "follow calls from or to a symbol")
    c.add_argument("what")
    c.add_argument("--callers", action="store_true")
    c.add_argument("--depth", type=int, default=3)
    c = cmd("path", "how one symbol reaches another")
    c.add_argument("source")
    c.add_argument("target")
    a = p.parse_args(argv)
    try:
        return dispatch(a)
    except AtlasError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130


def log(m):
    print(f"  {m}", file=sys.stderr)


def ensure_database():
    """Start the bundled Neo4j container when nothing answers yet."""
    try:
        return repos()
    except AtlasError:
        log("starting the database")
    try:
        r = subprocess.run(["docker", "compose", "up", "-d"], cwd=ROOT, capture_output=True, text=True)
    except OSError:
        return log("Docker was not found; start Neo4j yourself.")
    if r.returncode:
        return log("could not start it: " + (r.stderr.strip().splitlines() or ["is Docker running?"])[-1])
    for _ in range(45):
        time.sleep(2)
        try:
            return repos()
        except AtlasError:
            pass


def dispatch(a):
    if a.cmd == "serve":
        import threading
        import webbrowser

        import uvicorn
        ensure_database()
        url = f"http://127.0.0.1:{a.port}"
        print(f"CodeAtlas is running at {url}")
        if not a.no_browser:
            threading.Timer(1.5, webbrowser.open, [url]).start()
        uvicorn.run("atlas.server:app", host="127.0.0.1", port=a.port, log_level="warning")
    elif a.cmd == "index":
        from pathlib import Path
        job = jobs.add_folder(str(Path(a.source).resolve())) if Path(a.source).is_dir() else jobs.add_git(a.source)
        if a.no_embed:
            jobs.start_embedding = lambda *_: None
        last = None
        while job.state in ("queued", "running") or job.search is not None:
            now = f"{job.stage}{'' if job.pct is None else f' {job.pct}%'}" if job.state != "done" else f"improving search {job.search}%"
            if now != last:
                log(now)
                last = now
            time.sleep(0.3)
        if job.state != "done":
            raise AtlasError(job.error or "cancelled")
        print(f"{job.repo}: {job.result['files']} files, {job.result['symbols']} symbols\nnext: codeatlas map -r {job.repo}")
    elif a.cmd == "repos":
        for r in repos():
            print(f"{r['name']:24} {r['files'] or 0:6} files {r['symbols'] or 0:7} symbols  {r['status']:9} {r['root']}")
    elif a.cmd == "remove":
        if a.name not in [r["name"] for r in repos()]:
            raise AtlasError(f"{a.name!r} is not here.")
        pipeline.remove(a.name)
    else:
        repo = require_repo(a.repo)["name"]
        if a.cmd == "map":
            m = arch.load(repo)
            print(json.dumps(m, indent=1) if a.json else arch.report(m))
        elif a.cmd == "ask":
            m = settings.active()
            if not m:
                raise AtlasError("No model is set up. Choose one under Settings in the app (codeatlas serve).")
            r = agent.ask(repo, a.question, models.backend(m), lambda e: log(f"{e['name']} {json.dumps(e['args'], ensure_ascii=False)}") if e["type"] == "tool" else None)
            print(r["answer"])
            bad = [c for c in r["citations"] if c["status"] != "supported"]
            print(f"\n[{r['model']}] {len(r['citations']) - len(bad)} of {len(r['citations'])} references back up the answer")
            for c in bad:
                print(f"  not confirmed: {c['cite']}: {c['why']}")
        else:
            box = Toolbox(repo)
            text, err = {"search": lambda: box.call("search_code", {"query": a.what, "k": 10}), "show": lambda: box.call("read_symbol", {"name": a.what}),
                         "impact": lambda: box.call("impact", {"name": a.what}),
                         "trace": lambda: box.call("trace", {"name": a.what, "direction": "callers" if a.callers else "callees", "depth": a.depth}),
                         "path": lambda: box.call("find_path", {"source": a.source, "target": a.target})}[a.cmd]()
            if err:
                raise AtlasError(text)
            print(re.sub(r"^(\s*- |callees of |callers of )?" + re.escape(repo) + ":", r"\1", text, flags=re.M))
    return 0


if __name__ == "__main__":
    sys.exit(main())

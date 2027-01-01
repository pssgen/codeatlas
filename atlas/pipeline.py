"""Index a codebase: run the Go indexer, analyse the architecture, embed for search."""
import json
import os
import subprocess
import sys
import threading
from pathlib import Path

from . import arch, graph, retrieve, sources
from .db import PASSWORD, ROOT, URI, USER, AtlasError, run, run_batched

INDEXER = ROOT / "bin" / ("atlas-index.exe" if sys.platform == "win32" else "atlas-index")


def index(path, name, source, step=lambda stage, pct=None: None, cancel=None, on_graph=lambda: None):
    """Parse, show, then store. `on_graph` is called as soon as the call graph and the architecture can be viewed; the database is
    filled after that. Everything but search by meaning works when this returns."""
    cancel = cancel or threading.Event()
    path = Path(path).resolve()
    if not INDEXER.exists():
        raise AtlasError("The indexer has not been built. Run: bash build.sh")
    old = run("MATCH (r:Repo {name:$n}) RETURN r.root AS root", n=name)
    if old and Path(old[0]["root"]) != path:
        raise AtlasError(f"The name {name!r} already belongs to {old[0]['root']}.")
    step("parsing")
    graph.DIR.mkdir(parents=True, exist_ok=True)
    p = subprocess.Popen([str(INDEXER), "-graph", str(graph.file(name)), "-neo4j", URI, "-repo", name, str(path)], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                         text=True, encoding="utf8", env=dict(os.environ, NEO4J_USER=USER, NEO4J_PASSWORD=PASSWORD))
    threading.Thread(target=lambda: cancel.wait() and p.poll() is None and p.kill(), daemon=True).start()
    err = []
    reader = threading.Thread(target=lambda: err.extend(p.stderr.read().strip().splitlines()), daemon=True)
    reader.start()
    info, found = {}, None
    try:
        for line in p.stdout:
            d = json.loads(line)
            if d.get("stage") == "graph":
                info["graph_ms"] = d["ms"]
                found = arch.analyze(name, str(path), graph.read(name))
                graph.save_arch(name, found[0])
                graph.load(name)
                step("storing", 0)
                on_graph()
            elif d.get("stage") == "storing":
                step("storing", d["pct"])
            else:
                info |= d
    except BaseException:
        p.kill()
        raise
    p.wait()
    reader.join(5)
    if cancel.is_set():
        raise sources.Cancelled
    if p.returncode or not found:
        msg = err[-1].removeprefix("error: ") if err else "The indexer stopped unexpectedly."
        if "no supported source files" in msg:
            msg = "No supported source code was found. Supported: Go, Python, JavaScript, TypeScript, Java and Rust."
        raise AtlasError(msg)
    info["warnings"] = err
    step("storing", 99)
    arch.store(name, *found)
    if cancel.is_set():
        raise sources.Cancelled
    run("MATCH (r:Repo {name:$n}) SET r.status='ready', r.embedded=false, r.source=$s", n=name, s=json.dumps(source))
    return info, found[0]


def embed(name, progress=lambda done, total: None, cancel=None):
    """Compute embeddings in a separate low-priority process, so the app stays responsive and the memory is returned afterwards."""
    low = {"creationflags": subprocess.IDLE_PRIORITY_CLASS} if os.name == "nt" else {"preexec_fn": lambda: os.nice(19)}
    p = subprocess.Popen([sys.executable, "-m", "atlas.pipeline", name], cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
                         env=dict(os.environ, ATLAS_EMBED_THREADS="2"), **low)
    if cancel is not None:
        threading.Thread(target=lambda: cancel.wait() and p.poll() is None and p.kill(), daemon=True).start()
    for line in p.stdout:
        done, total = line.split()
        progress(int(done), int(total))
    if p.wait():
        if cancel is not None and cancel.is_set():
            raise sources.Cancelled
        raise RuntimeError("the embedding process failed")
    run("MATCH (r:Repo {name:$n}) SET r.embedded=true", n=name)


def forget(name):
    graph.forget(name)
    run_batched("MATCH (:Entity {repo:$n})-[e]->() CALL (e) { DELETE e } IN TRANSACTIONS OF 10000 ROWS", n=name)
    run_batched("MATCH (n:Entity {repo:$n}) CALL (n) { DETACH DELETE n } IN TRANSACTIONS OF 5000 ROWS", n=name)
    run("MATCH (r:Repo {name:$n}) DELETE r", n=name)


def remove(name):
    """Remove a codebase from the app. Files are deleted only if the app made the copy; a user's own folder is never touched."""
    row = run("MATCH (r:Repo {name:$n}) RETURN r.root AS root, r.source AS s", n=name)
    forget(name)
    if row and sources.describe(row[0]["s"]).get("kind") in ("git", "upload"):
        sources.remove_tree(row[0]["root"])


if __name__ == "__main__":  # the worker started by embed()
    retrieve.embed_repo(sys.argv[1], lambda d, t: print(d, t, flush=True))

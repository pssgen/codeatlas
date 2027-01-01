"""Index a codebase: run the Go indexer, analyse the architecture, embed for search."""
import json
import os
import subprocess
import sys
import threading
from pathlib import Path

from . import arch, retrieve, sources
from .db import PASSWORD, ROOT, URI, USER, AtlasError, run

INDEXER = ROOT / "bin" / ("atlas-index.exe" if sys.platform == "win32" else "atlas-index")


def index(path, name, source, step=lambda stage, pct=None: None, cancel=None):
    """Parse and analyse. The codebase is usable when this returns; `embed` only improves search by meaning."""
    cancel = cancel or threading.Event()
    path = Path(path).resolve()
    if not INDEXER.exists():
        raise AtlasError("The indexer has not been built. Run: bash build.sh")
    old = run("MATCH (r:Repo {name:$n}) RETURN r.root AS root", n=name)
    if old and Path(old[0]["root"]) != path:
        raise AtlasError(f"The name {name!r} already belongs to {old[0]['root']}.")
    step("parsing")
    p = subprocess.Popen([str(INDEXER), "-neo4j", URI, "-repo", name, str(path)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf8",
                         env=dict(os.environ, NEO4J_USER=USER, NEO4J_PASSWORD=PASSWORD))
    while True:
        try:
            out, err = p.communicate(timeout=0.5)
            break
        except subprocess.TimeoutExpired:
            if cancel.is_set():
                p.kill()
                p.communicate()
                raise sources.Cancelled from None
    if p.returncode:
        msg = err.strip().splitlines()[-1].removeprefix("error: ") if err.strip() else "The indexer stopped unexpectedly."
        if "no supported source files" in msg:
            msg = "No supported source code was found. Supported: Go, Python, JavaScript, TypeScript, Java and Rust."
        raise AtlasError(msg)
    info = json.loads(out)
    info["warnings"] = err.strip().splitlines()
    run("MATCH (r:Repo {name:$n}) SET r.source=$s", n=name, s=json.dumps(source))
    step("mapping")
    a = arch.analyze(name)
    if cancel.is_set():
        raise sources.Cancelled
    run("MATCH (r:Repo {name:$n}) SET r.status='ready', r.embedded=false", n=name)
    return info, a


def embed(name, progress=lambda done, total: None, cancel=None):
    """Compute embeddings in a separate low-priority process, so the app stays responsive and the memory is returned afterwards."""
    cpus = os.cpu_count() or 4
    low = {"creationflags": subprocess.BELOW_NORMAL_PRIORITY_CLASS} if os.name == "nt" else {"preexec_fn": lambda: os.nice(10)}
    p = subprocess.Popen([sys.executable, "-m", "atlas.pipeline", name], cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
                         env=dict(os.environ, ATLAS_EMBED_THREADS=str(max(2, cpus // 3))), **low)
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
    run("MATCH (n:Entity {repo:$n}) CALL (n) { DETACH DELETE n }", n=name)
    run("MATCH (r:Repo {name:$n}) DELETE r", n=name)


def remove(name):
    """Remove a codebase from the app. Files are deleted only if the app made the copy; a user's own folder is never touched."""
    row = run("MATCH (r:Repo {name:$n}) RETURN r.root AS root, r.source AS s", n=name)
    forget(name)
    if row and sources.describe(row[0]["s"]).get("kind") in ("git", "upload"):
        sources.remove_tree(row[0]["root"])


if __name__ == "__main__":  # the worker started by embed()
    retrieve.embed_repo(sys.argv[1], lambda d, t: print(d, t, flush=True))

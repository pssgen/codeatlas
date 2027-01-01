"""Point it at a repository: fetch if needed, run the Go indexer, analyse, embed."""
import json
import os
import re
import subprocess
import sys
from pathlib import Path

from . import arch, retrieve
from .db import DATA, PASSWORD, ROOT, URI, USER, AtlasError, run

INDEXER = ROOT / "bin" / ("atlas-index.exe" if sys.platform == "win32" else "atlas-index")
NAME = re.compile(r"[A-Za-z0-9][\w.-]*")


def fetch(source):
    """Return a local directory for a path or an https git URL (cloned shallowly, without running anything from it)."""
    if re.match(r"(https?|ssh|git|file)://|git@", source):
        m = re.fullmatch(r"https://[\w.-]+(?::\d+)?/[\w./~-]+?/([\w.-]+?)(?:\.git)?/?", source)
        if not m or not NAME.fullmatch(m[1]):
            raise AtlasError("Only plain https:// git URLs are supported; clone it yourself and pass the folder otherwise.")
        dest = DATA / "repos" / m[1]
        env = dict(os.environ, GIT_TERMINAL_PROMPT="0", GIT_LFS_SKIP_SMUDGE="1")
        if dest.exists():
            have = subprocess.run(["git", "-C", str(dest), "remote", "get-url", "origin"], capture_output=True, text=True).stdout.strip()
            norm = lambda u: u.removesuffix("/").removesuffix(".git").lower()
            if norm(have) != norm(source):
                raise AtlasError(f"{dest} already holds {have or 'something else'}. Move it, or clone this one yourself and pass the folder.")
            print(f"using the existing clone in {dest}", file=sys.stderr)
            return dest
        dest.parent.mkdir(parents=True, exist_ok=True)
        r = subprocess.run(["git", "-c", "core.symlinks=false", "clone", "--quiet", "--depth", "1", "--no-recurse-submodules", "--", source, str(dest)],
                           env=env, capture_output=True, text=True)
        if r.returncode:
            raise AtlasError(f"git clone failed: {r.stderr.strip()}")
        return dest
    p = Path(source).expanduser().resolve()
    if not p.is_dir():
        raise AtlasError(f"{p} is not a directory.")
    return p


def index(source, name=None, embed=True, log=lambda m: None):
    path = fetch(source)
    name = name or path.name
    if not NAME.fullmatch(name):
        raise AtlasError(f"{name!r} cannot be used as a repository name; pass --name.")
    if not INDEXER.exists():
        raise AtlasError(f"{INDEXER} is missing. Build it with: bash build.sh")
    old = run("MATCH (r:Repo {name:$n}) RETURN r.root AS root", n=name)
    if old and Path(old[0]["root"]) != path:
        raise AtlasError(f"The name {name!r} already belongs to {old[0]['root']}. Pass --name to index this one separately.")
    log("parsing and resolving")
    r = subprocess.run([str(INDEXER), "-neo4j", URI, "-repo", name, str(path)], capture_output=True, text=True, encoding="utf8",
                       env=dict(os.environ, NEO4J_USER=USER, NEO4J_PASSWORD=PASSWORD))
    if r.returncode:
        raise AtlasError(r.stderr.strip() or "the indexer failed")
    info = json.loads(r.stdout)
    for w in r.stderr.splitlines():
        log(w)
    log("analysing architecture")
    a = arch.analyze(name)
    run("MATCH (r:Repo {name:$n}) SET r.status='ready'", n=name)  # usable now; embeddings only improve search
    if embed:
        info["embedded"] = retrieve.embed_repo(name, lambda d, t: log(f"embedding {d}/{t}"))
    return info, a


def forget(name):
    run("MATCH (n:Entity {repo:$n}) CALL (n) { DETACH DELETE n }", n=name)
    run("MATCH (r:Repo {name:$n}) DELETE r", n=name)

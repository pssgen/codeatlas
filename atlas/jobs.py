"""Background work with progress the UI can show. One codebase is indexed at a time; embedding has its own queue."""
import itertools
import logging
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from . import pipeline, sources
from .db import AtlasError, run

log = logging.getLogger("atlas")
_index = ThreadPoolExecutor(1, "index")
_embed = ThreadPoolExecutor(1, "embed")
_ids = itertools.count(1)
_lock = threading.Lock()
JOBS = {}


class Job:
    """state: queued | running | done | failed | cancelled. stage: fetching | unpacking | parsing | storing"""

    def __init__(self, label, source, first):
        self.id, self.label, self.source, self.first = str(next(_ids)), label, source, first
        self.state, self.stage, self.pct, self.error, self.repo = "queued", first, None, None, None
        self.graph = False  # the call graph can be viewed
        self.search = None  # embedding progress, 0-100
        self.result, self.cancel, self.started, self.shown = None, threading.Event(), time.time(), None
        with _lock:
            JOBS[self.id] = self
            for k in [k for k, j in JOBS.items() if j.state not in ("queued", "running") and j.started < time.time() - 3600]:
                del JOBS[k]

    def step(self, stage, pct=None):
        self.stage, self.pct = stage, pct

    def public(self):
        return {k: getattr(self, k) for k in ("id", "label", "state", "stage", "pct", "error", "repo", "graph", "search", "result", "first")} | {"seconds": round(time.time() - self.started), "shown": self.shown}


def submit(label, source, get, first, replace=None):
    """`get(job)` returns (folder, name). Everything it created is cleaned up if indexing fails."""
    job = Job(label, source, first)

    def work():
        if job.cancel.is_set():
            job.state = "cancelled"
            return
        job.state, path, name = "running", None, None
        try:
            path, name = get(job)

            def shown():
                job.repo, job.graph, job.shown = name, True, round(time.time() - job.started, 1)

            info, _ = pipeline.index(path, name, source, job.step, job.cancel, shown)
            job.result = {"files": info["stats"]["files"], "symbols": info["stats"]["symbols"]}
            job.repo, job.state = name, "done"
            start_embedding(name, job)
            return
        except sources.Cancelled:
            job.state = "cancelled"
        except AtlasError as e:
            job.error, job.state = str(e), "failed"
        except Exception:
            log.exception("indexing failed")
            job.error, job.state = "Something went wrong while indexing. The details are in the server log.", "failed"
        job.graph = False
        if name and not replace:  # leave nothing half-added behind
            try:
                pipeline.forget(name)
                if source["kind"] in ("git", "upload") and path:
                    sources.remove_tree(path)
            except Exception:
                log.exception("cleanup failed")

    _index.submit(work)
    return job


def start_embedding(name, job=None):
    job = job or Job(name, {}, "parsing")
    job.repo, job.graph, job.state, job.search = name, True, "done", 0

    def work():
        try:
            pipeline.embed(name, lambda d, t: setattr(job, "search", round(100 * d / max(t, 1))), job.cancel)
        except sources.Cancelled:
            pass
        except Exception:
            log.exception("embedding failed")  # search by name and text still works
        job.search = None

    _embed.submit(work)


def resume():
    """After a restart: finish embeddings that were interrupted."""
    for r in run("MATCH (r:Repo) RETURN r.name AS n, r.status AS s, r.embedded AS e, r.source AS src"):
        if r["s"] == "ready" and r["e"] is False:
            start_embedding(r["n"])


def stop_for(name):
    for j in JOBS.values():
        if j.repo == name:
            j.cancel.set()


def add_git(text):
    url, name = sources.parse_git_url(text)
    for r in run("MATCH (r:Repo {status:'ready'}) RETURN r.name AS n, r.source AS s"):
        if sources.same_url(sources.describe(r["s"]).get("url"), url):
            raise Duplicate(r["n"])

    def get(job):
        n = sources.free_name(name)
        dest = sources.CODEBASES / n
        job.step("fetching", 0)
        sources.clone(url, dest, lambda p: job.step("fetching", p), job.cancel)
        return dest, n

    return submit(url.removeprefix("https://"), {"kind": "git", "url": url}, get, "fetching")


def add_folder(path):
    p = Path(path.strip().strip('"')).expanduser()
    if not p.is_absolute() or not p.is_dir():
        raise AtlasError("That folder does not exist. Enter its full path.")
    p = p.resolve()
    if p == Path(p.anchor) or p == Path.home():
        raise AtlasError("Choose the project's own folder, not a whole drive or your home folder.")
    for r in run("MATCH (r:Repo {status:'ready'}) RETURN r.name AS n, r.root AS root"):
        if Path(r["root"]) == p:
            raise Duplicate(r["n"])
    return submit(str(p), {"kind": "folder", "path": str(p)}, lambda job: (p, sources.free_name(p.name)), "parsing")


def add_upload(tmp, filename):
    stem = Path(filename.replace("\\", "/")).name.removesuffix(".zip").removesuffix(".ZIP") or "upload"

    def get(job):
        n = sources.free_name(stem)
        dest = sources.CODEBASES / n
        try:
            job.step("unpacking", 0)
            dest.mkdir(parents=True)
            sources.unpack(tmp, dest, lambda p: job.step("unpacking", p), job.cancel)
        except BaseException:
            sources.remove_tree(dest)
            raise
        finally:
            Path(tmp).unlink(missing_ok=True)
        return dest, n

    return submit(stem, {"kind": "upload", "file": filename[:200]}, get, "unpacking")


def refresh(name, root, source):
    """Index again. Cloned repositories are fetched first; the old version stays in place if that fails."""
    stop_for(name)

    def get(job):
        if source.get("kind") == "git":
            tmp = sources.CODEBASES / f"{name}.new"
            sources.remove_tree(tmp)
            job.step("fetching", 0)
            sources.clone(source["url"], tmp, lambda p: job.step("fetching", p), job.cancel)
            sources.remove_tree(root)
            tmp.rename(root)
        elif not Path(root).is_dir():
            raise AtlasError(f"The folder {root} no longer exists.")
        return Path(root), name

    return submit(name, source, get, "fetching" if source.get("kind") == "git" else "parsing", replace=name)


class Duplicate(AtlasError):
    def __init__(self, repo):
        super().__init__(f"This codebase is already here as {repo}.")
        self.repo = repo

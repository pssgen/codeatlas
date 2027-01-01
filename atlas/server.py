"""Local web API and UI. Binds to localhost only."""
import json
import logging
import queue
import tempfile
import threading
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool
from starlette.middleware.trustedhost import TrustedHostMiddleware

from . import agent, graph, jobs, models, pipeline, query, retrieve, settings, sources
from .db import AtlasError, repos, require_repo
from .tools import Toolbox

STATIC = Path(__file__).parent / "static"
log = logging.getLogger("atlas")


@asynccontextmanager
async def lifespan(_):
    def start():
        try:
            jobs.resume()
        except AtlasError:
            pass  # the UI reports that the database is down
        retrieve.preload()
    threading.Thread(target=start, daemon=True).start()
    yield
    for j in list(jobs.JOBS.values()):
        j.cancel.set()


app = FastAPI(title="CodeAtlas", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)


@app.middleware("http")
async def same_site(req: Request, call_next):
    """Other websites must not be able to drive this local server through the user's browser."""
    if req.method not in ("GET", "HEAD"):
        origin = req.headers.get("origin")
        if (origin and urlsplit(origin).hostname not in ("127.0.0.1", "localhost")) or req.headers.get("sec-fetch-site") == "cross-site":
            return JSONResponse({"error": "Requests from other sites are not allowed."}, 403)
    res = await call_next(req)
    res.headers["X-Content-Type-Options"] = "nosniff"
    res.headers["X-Frame-Options"] = "DENY"
    res.headers["Content-Security-Policy"] = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; frame-ancestors 'none'"
    return res


app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost", "testserver"])  # blocks DNS rebinding


@app.exception_handler(jobs.Duplicate)
def duplicate(_: Request, e: jobs.Duplicate):
    return JSONResponse({"error": str(e), "code": "duplicate", "repo": e.repo}, 409)


@app.exception_handler(AtlasError)
def atlas_error(_: Request, e: AtlasError):
    down = "Neo4j" in str(e)
    return JSONResponse({"error": str(e), "code": "database" if down else "error"}, 503 if down else 400)


@app.exception_handler(RequestValidationError)
def invalid(_: Request, e: RequestValidationError):
    # The default handler echoes the submitted body, which may hold an API key.
    return JSONResponse({"error": "The request was not valid: " + ", ".join(str(x["loc"][-1]) for x in e.errors())}, 422)


# --- codebases

def card(r):
    s = sources.describe(r["source"])
    return {"name": r["name"], "status": r["status"], "files": r["files"], "symbols": r["symbols"], "indexed_at": r["indexed_at"], "kind": s.get("kind", "folder"),
            "origin": s.get("url") or s.get("file") or r["root"], "langs": {k: v for k, v in (json.loads(r["stats"] or "{}").get("langs") or {}).items() if k != "markdown"}}


@app.get("/api/codebases")
def list_codebases():
    rows = [card(r) for r in repos()]
    for j in jobs.JOBS.values():  # its graph can be explored while the rest is still being stored
        if j.state == "running" and j.graph:
            rows = [c for c in rows if c["name"] != j.repo] + [{"name": j.repo, "status": "preparing", "files": 0, "symbols": 0, "indexed_at": "9", "kind": j.source.get("kind", "folder"), "origin": j.label, "langs": {}}]
    return {"codebases": sorted(rows, key=lambda c: c["name"].lower()), "jobs": [j.public() for j in jobs.JOBS.values() if j.state in ("queued", "running", "failed") or j.search is not None]}


class AddGit(BaseModel):
    url: str = Field(min_length=1, max_length=2000)


class AddFolder(BaseModel):
    path: str = Field(min_length=1, max_length=4000)


@app.post("/api/codebases/git", status_code=202)
def add_git(body: AddGit):
    return jobs.add_git(body.url).public()


@app.post("/api/codebases/folder", status_code=202)
def add_folder(body: AddFolder):
    return jobs.add_folder(body.path).public()


@app.post("/api/codebases/upload", status_code=202)
async def add_upload(req: Request, filename: str):
    """The request body is the ZIP itself, streamed to disk so its size is checked as it arrives."""
    await run_in_threadpool(repos)  # fail before the upload when the database is down
    size, done = 0, False
    with tempfile.NamedTemporaryFile(prefix="atlas-", suffix=".zip", delete=False) as f:
        try:
            async for chunk in req.stream():
                size += len(chunk)
                if size > sources.MAX_UPLOAD:
                    raise AtlasError("The upload is larger than 500 MB. Leave out build output and dependencies, or add it as a local folder.")
                f.write(chunk)
            if not size:
                raise AtlasError("The upload was empty.")
            done = True
        finally:
            f.close()
            if not done:
                Path(f.name).unlink(missing_ok=True)
    return jobs.add_upload(f.name, filename[:300]).public()


@app.get("/api/folders")
def folders(path: str = ""):
    return sources.folders(path or None)


@app.get("/api/jobs/{id}")
def job(id: str):
    if id not in jobs.JOBS:
        raise HTTPException(404, "That job no longer exists.")
    return jobs.JOBS[id].public()


@app.delete("/api/jobs/{id}")
def cancel(id: str):
    if j := jobs.JOBS.get(id):
        if j.state in ("queued", "running"):
            j.cancel.set()
        else:
            jobs.JOBS.pop(id, None)
    return {"ok": True}


@app.delete("/api/codebases/{repo}")
def remove(repo: str):
    if repo not in [r["name"] for r in repos()]:
        raise HTTPException(404, "No such codebase.")
    jobs.stop_for(repo)
    pipeline.remove(repo)
    return {"ok": True}


@app.post("/api/codebases/{repo}/refresh", status_code=202)
def refresh(repo: str):
    r = next((r for r in repos() if r["name"] == repo), None)
    if not r:
        raise HTTPException(404, "No such codebase.")
    s = sources.describe(r["source"])
    return jobs.refresh(repo, r["root"], s or {"kind": "folder", "path": r["root"]}).public()


# --- model settings

class ModelForm(BaseModel):
    provider: str = Field(max_length=40)
    model: str = Field("", max_length=200)
    base_url: str | None = Field(None, max_length=500)
    api_key: str | None = Field(None, max_length=1000, repr=False)

    def args(self):
        return self.provider, self.model, self.base_url, self.api_key


@app.get("/api/settings")
def get_settings():
    return settings.public()


@app.put("/api/settings")
def put_settings(f: ModelForm):
    settings.save(*f.args())
    return settings.public()


@app.post("/api/settings/models")
def list_models(f: ModelForm):
    return {"models": models.available(settings.resolve(*f.args()))}


@app.post("/api/settings/test")
def test_model(f: ModelForm):
    return models.check(settings.resolve(*f.args()))


@app.post("/api/settings/warm", status_code=202)
def warm_model():
    if m := settings.active():
        threading.Thread(target=models.warm, args=(m,), daemon=True).start()
    return {"ok": True}


@app.delete("/api/settings/keys/{provider}")
def delete_key(provider: str):
    settings.forget_key(provider)
    return settings.public()


# --- exploring one codebase

@app.get("/api/codebases/{repo}/graph")
def graph_start(repo: str, starts: int = 7, cap: int = 42):
    return graph.load(repo).start(min(max(starts, 1), 40), min(max(cap, 8), 600))


@app.get("/api/codebases/{repo}/graph/entries")
def graph_entries(repo: str):
    return graph.load(repo).entries()


@app.get("/api/codebases/{repo}/graph/search")
def graph_search(repo: str, q: str):
    return graph.load(repo).search(q[:200])


@app.get("/api/codebases/{repo}/graph/suggest")
def graph_suggest(repo: str, q: str = ""):
    g = graph.load(repo)
    return query.suggest(g, q[:200]) if q.strip() else query.ideas(g)


class Query(BaseModel):
    q: str = Field(min_length=1, max_length=4000)
    focus: int | None = None  # the function that is selected, for "what calls it"


@app.post("/api/codebases/{repo}/graph/query")
def graph_query(repo: str, body: Query):
    """Structural questions are answered here, without a model. Anything else comes back as {"type": "ask"}."""
    return query.Query(graph.load(repo), body.focus).answer(body.q) or {"type": "ask"}


@app.get("/api/codebases/{repo}/graph/tree")
def graph_tree(repo: str):
    return graph.load(repo).tree()


_warmed = set()


def warm_search(repo):
    """Reads the search index of a codebase into memory when it is opened, so that the first question finds its code quickly."""
    if repo not in _warmed:
        _warmed.add(repo)
        def work():
            try:
                agent.look_up(repo, "where does it start")
            except Exception:  # not stored yet; asking reports real problems
                _warmed.discard(repo)
        threading.Thread(target=work, daemon=True).start()


@app.get("/api/codebases/{repo}/graph/place")
def graph_place(repo: str, path: str = "", room: int = 26):
    warm_search(repo)
    g, room = graph.load(repo), min(max(room, 6), 60)
    return g.inside(path, room) if path else {**g.places("", room), "map": True, "total": sum(g.size), "files": sum(bool(s) for s in g.size)}


@app.get("/api/codebases/{repo}/graph/around")
def graph_around(repo: str, id: int, keep: int = -1):
    g = graph.load(repo)
    return g.around(g.check(id), (keep,))


@app.get("/api/codebases/{repo}/graph/at")
def graph_at(repo: str, path: str, line: int):
    return graph.load(repo).at(path, line)


@app.get("/api/codebases/{repo}/graph/node/{i}")
def graph_node(repo: str, i: int):
    g = graph.load(repo)
    return g.detail(g.check(i))


class Expand(BaseModel):
    id: int
    way: Literal["out", "in"] = "out"
    have: list[int] = Field([], max_length=2000)


@app.post("/api/codebases/{repo}/graph/expand")
def graph_expand(repo: str, body: Expand):
    g = graph.load(repo)
    return g.expand(g.check(body.id), body.way, set(body.have))


@app.get("/api/codebases/{repo}/graph/trace")
def graph_trace(repo: str, id: int, cap: int = 80):
    g = graph.load(repo)
    return g.trace(g.check(id), min(max(cap, 5), 600))


@app.get("/api/codebases/{repo}/graph/path")
def graph_path(repo: str, a: int, b: int):
    g = graph.load(repo)
    return g.path(g.check(a), g.check(b))


@app.get("/api/codebases/{repo}/lines")
def lines(repo: str, path: str, start: int, end: int):
    first = max(1, start - 6)
    try:
        return {"path": path, "start": first, "code": Toolbox(repo).source(path, first, min(end + 12, start + 300))}
    except LookupError as e:
        raise HTTPException(404, str(e)) from e


class Turn(BaseModel):
    question: str = Field(max_length=4000)
    answer: str = Field(max_length=20000)


class Ask(BaseModel):
    question: str = Field(min_length=2, max_length=4000)
    history: list[Turn] = Field([], max_length=6)
    fresh: bool = False  # skip the cache


def on_graph(g, path, line):
    """The function at a place in the code, as shown in the graph: a class stands for its constructor."""
    try:
        return g.target(g.at(path, line)["id"])
    except AtlasError:
        return None


def show_found(g, e):
    """Adds the part of the graph that goes with the code found for a question."""
    for r in e["items"]:
        path, line = r["at"].rsplit(":", 1)
        r["node"] = on_graph(g, path, int(line))
    lit = list(dict.fromkeys(r["node"] for r in e["items"] if r["node"] is not None))
    near = [b for i in lit for b in g.out[i][:4] if not g.test[b]]
    return {**e, "part": g.sub([*lit, *near][:max(24, len(lit))]), "lit": lit}


def show_sources(g, r):
    """The code an answer came from: what it cites first, then what the model was given to read."""
    r = {**r, "citations": [{**c, "node": on_graph(g, c["path"], c["start"])} for c in r["citations"]], "sources": []}
    spans = [(c["path"], c["start"], c["end"], True) for c in r["citations"] if c["status"] in ("supported", "unchecked")]
    spans += [(s["path"], s["start"], s["end"], False) for s in r.pop("read", [])]
    seen = set()
    for path, a, b, cited in spans:
        i = on_graph(g, path, a)
        if i is None or i in seen or len(seen) >= 8:
            continue
        try:
            src = g.source(path)
        except AtlasError:
            continue
        seen.add(i)
        last = min(len(src), b, a + 7) if b > a else min(len(src), a + 2)
        r["sources"].append({"id": i, "name": g.name(i), "file": path, "line": a, "cited": cited, "code": [[n, src[n - 1].rstrip()[:200]] for n in range(max(a, 1), last + 1)]})
    lit = list(dict.fromkeys([c["node"] for c in r["citations"] if c["node"] is not None and c["status"] != "invalid"] + [s["id"] for s in r["sources"]]))
    return {**r, "part": g.sub(lit), "lit": lit}


@app.post("/api/codebases/{repo}/ask")
def ask(repo: str, body: Ask):
    """Streams newline-delimited JSON: the code found, then progress and text as they happen, then one result or error."""
    g = graph.load(repo)
    require_repo(repo)
    m = settings.active()
    q, stop = queue.Queue(), threading.Event()

    def emit(e):
        if stop.is_set():
            raise sources.Cancelled
        q.put(show_found(g, e) if e["type"] == "relevant" else e)

    def work():
        try:
            if not m:
                items = agent.look_up(repo, body.question)
                emit({"type": "relevant", "items": items})
                q.put({"type": "error", "code": "no_model", "error": ("This is the code that matches. " if items else "") + "For a written answer, choose an AI model in Settings."})
                return
            r = agent.ask(repo, body.question, models.backend(m), emit, [(t.question, t.answer) for t in body.history], body.fresh)
            q.put({"type": "result", **show_sources(g, r)})
        except sources.Cancelled:
            pass
        except AtlasError as e:
            q.put({"type": "error", "error": str(e)})
        except Exception:
            log.exception("answering failed")
            q.put({"type": "error", "error": "Something went wrong while answering. The details are in the server log."})
        finally:
            q.put(None)

    def stream():
        threading.Thread(target=work, daemon=True).start()
        try:
            for e in iter(q.get, None):
                yield json.dumps(e) + "\n"
        finally:
            stop.set()  # the browser went away or pressed Stop

    return StreamingResponse(stream(), media_type="application/x-ndjson")


# --- the UI

@app.exception_handler(HTTPException)
def http_error(_: Request, e: HTTPException):
    return JSONResponse({"error": e.detail}, e.status_code)


if (STATIC / "assets").is_dir():
    app.mount("/assets", StaticFiles(directory=STATIC / "assets"))


@app.get("/{path:path}")
def ui(path: str):
    if path.startswith("api/"):
        raise HTTPException(404, "Not found.")
    if (STATIC / "index.html").is_file():
        return FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-cache"})
    return HTMLResponse("<p>The web interface has not been built. Run <code>bash build.sh</code> and reload.</p>", 503)

"""Local web API and UI. Binds to localhost; all endpoints are read-only."""
import json
import queue
import threading
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel, Field
from starlette.middleware.trustedhost import TrustedHostMiddleware

from . import agent, arch, retrieve
from .db import AtlasError, repos, require_repo, run
from .tools import Toolbox

app = FastAPI(title="CodeAtlas", docs_url=None, redoc_url=None)
app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost", "testserver"])  # blocks DNS rebinding


@app.exception_handler(AtlasError)
def atlas_error(_: Request, e: AtlasError):
    return JSONResponse({"error": str(e)}, 400)


@app.get("/")
def home():
    return FileResponse(Path(__file__).parent / "static" / "index.html")


@app.get("/api/repos")
def list_repos():
    return [r for r in repos() if r["status"] == "ready"]


@app.get("/api/{repo}/architecture")
def architecture(repo: str):
    require_repo(repo)
    return arch.load(repo)


@app.get("/api/{repo}/component")
def component(repo: str, name: str):
    fs = run("MATCH (f:File {repo:$r, component:$c}) OPTIONAL MATCH (f)-[:CONTAINS]->(s:Symbol) WHERE s.kind IN ['class','struct','interface','trait','function','enum','type','record','method'] "
             "AND NOT (:Symbol)-[:HAS_MEMBER]->(s) WITH f, s ORDER BY s.rank DESC RETURN f.path AS path, f.lines AS lines, "
             "[x IN collect(s)[..12] | {id:x.id, name:x.qname, kind:x.kind, start:x.start}] AS symbols ORDER BY lines DESC", r=repo, c=name)
    if not fs:
        raise HTTPException(404, "No such component")
    return fs


@app.get("/api/{repo}/search")
def search(repo: str, q: str, k: int = 12):
    require_repo(repo)
    return retrieve.search(repo, q[:500], k=min(max(k, 1), 30))


@app.get("/api/{repo}/symbol")
def symbol(repo: str, id: str):
    found = retrieve.find(repo, id, 1)
    if not found:
        raise HTTPException(404, "No such symbol")
    s = found[0]
    try:
        s["code"] = Toolbox(repo)._lines(s["path"], s["start"], min(s["end"], s["start"] + 399))
    except LookupError as e:
        s["code"] = str(e)
    rel = lambda pat: run(f"MATCH {pat} WHERE o.id <> $i RETURN o.id AS id, o.qname AS name, o.path AS path, o.start AS start, o.test AS test, type(e) AS type, e.conf AS conf, e.lines AS lines "
                          "ORDER BY o.test, e.conf < 0.9, e.lines[0] LIMIT 60", i=s["id"])
    s["out"] = rel("(:Entity {id:$i})-[e:CALLS|EXTENDS|IMPLEMENTS]->(o:Symbol)")
    s["in"] = rel("(:Entity {id:$i})<-[e:CALLS|EXTENDS|IMPLEMENTS|REFERENCES]-(o:Symbol)")
    s["members"] = run("MATCH (:Entity {id:$i})-[:HAS_MEMBER]->(o:Symbol) RETURN o.id AS id, o.qname AS name, o.path AS path, o.start AS start ORDER BY start", i=s["id"])
    return s


@app.get("/api/{repo}/lines")
def lines(repo: str, path: str, start: int, end: int):
    try:
        return {"code": Toolbox(repo)._lines(path, max(1, start - 4), min(end + 8, start + 200))}
    except LookupError as e:
        raise HTTPException(404, str(e)) from e


class Ask(BaseModel):
    question: str = Field(min_length=3, max_length=4000)
    llm: Literal["auto", "claude", "ollama", "none"] = "auto"


@app.post("/api/{repo}/ask")
def ask(repo: str, body: Ask):
    """Streams newline-delimited JSON: progress events, then one result or error."""
    require_repo(repo)
    q = queue.Queue()

    def work():
        try:
            q.put({"type": "result", **agent.ask(repo, body.question, body.llm, q.put)})
        except AtlasError as e:
            q.put({"type": "error", "error": str(e)})
        except Exception as e:
            q.put({"type": "error", "error": f"Internal error: {type(e).__name__}"})
            raise
        finally:
            q.put(None)

    threading.Thread(target=work, daemon=True).start()
    return StreamingResponse((json.dumps(e) + "\n" for e in iter(q.get, None)), media_type="application/x-ndjson")

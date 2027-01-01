"""Configuration and Neo4j access."""
import os
import re
from functools import lru_cache
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
URI = os.environ.get("NEO4J_URI", "bolt://127.0.0.1:7688")
USER = os.environ.get("NEO4J_USER", "neo4j")
PASSWORD = os.environ.get("NEO4J_PASSWORD", "codeatlas-local")
HOME = Path(os.environ.get("ATLAS_HOME", Path.home() / ".codeatlas"))  # settings and fetched codebases; outside any repository


class AtlasError(Exception):
    """A problem the user can act on; shown without a traceback."""


@lru_cache(maxsize=1)
def driver():
    import neo4j
    return neo4j.GraphDatabase.driver(URI, auth=(USER, PASSWORD), notifications_min_severity="OFF")


def run(query, **params):
    from neo4j.exceptions import AuthError, ServiceUnavailable
    try:
        return [r.data() for r in driver().execute_query(query, parameters_=params).records]
    except ServiceUnavailable as e:
        raise AtlasError(f"Neo4j is not reachable at {URI}. Start it with: docker compose up -d") from e
    except AuthError as e:
        raise AtlasError(f"Neo4j rejected the login for user {USER!r}; set NEO4J_PASSWORD.") from e


def run_batched(query, **params):
    """For CALL … IN TRANSACTIONS, which manages its own transactions: large deletes do not fit in one."""
    with driver().session() as s:
        s.run(query, parameters=params).consume()


def repos():
    return run("MATCH (r:Repo) RETURN r.name AS name, r.root AS root, r.commit AS commit, r.status AS status, "
               "r.files AS files, r.symbols AS symbols, r.stats AS stats, r.indexed_at AS indexed_at, r.source AS source ORDER BY name")


def require_repo(name=None):
    """Return the named repo, or the only one when no name is given."""
    found = repos()
    if name is None and len(found) == 1:
        name = found[0]["name"]
    for r in found:
        if r["name"] == name:
            if r["status"] != "ready":
                raise AtlasError(f"{name!r} is only partly indexed (status: {r['status']}). Run `codeatlas index` again.")
            return r
    have = ", ".join(r["name"] for r in found) or "none"
    raise AtlasError(f"Repository {name!r} is not indexed (indexed: {have})." if name else
                     f"Say which repository with --repo (indexed: {have}).")


def split_ident(s):
    """parseHTTPHeader -> parse http header. Mirrors splitIdent in indexer/store.go."""
    s = re.sub(r"[^A-Za-z0-9]+", " ", s)
    s = re.sub(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])", " ", s)
    return " ".join(s.lower().split())

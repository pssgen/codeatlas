"""Symbol-level hybrid retrieval: full-text + embeddings + exact names, fused; interface hits bring their implementations."""
import hashlib
import os
import re
from functools import lru_cache

from .db import DATA, ROOT, run, split_ident

EMBED_MODEL = os.environ.get("ATLAS_EMBED_MODEL", "BAAI/bge-small-en-v1.5")
# Includes every stop word of the index analyser: a query made only of those would match everything.
STOP = set("but if no not such they a an and are as at be by can do does for from how i in into is it its me my of on or that the their them then there these this to "
           "was what when where which who why will with you your explain show tell happens work works code repo repository codebase find implemented "
           "implementation handle handled".split())
FIELDS = ("s.id AS id, s.name AS name, s.qname AS qname, s.kind AS kind, s.path AS path, s.start AS start, s.end AS end, "
          "s.signature AS signature, s.doc AS doc, s.test AS test, s.rank AS rank")


@lru_cache(maxsize=1)
def _model():
    from fastembed import TextEmbedding
    return TextEmbedding(EMBED_MODEL, cache_dir=str(ROOT / "models"))


def embed_repo(repo, progress=lambda done, total: None):
    """Embed symbols that have no up-to-date vector. Tests and plain variables stay reachable through full-text search."""
    model = f"{EMBED_MODEL}"
    run("MATCH (s:Symbol {repo:$r}) WHERE s.embedding IS NOT NULL AND coalesce(s.embed_model,'') <> $m REMOVE s.embedding", r=repo, m=model)
    rows = run("MATCH (s:Symbol {repo:$r}) WHERE s.embedding IS NULL AND NOT s.test AND NOT s.kind IN ['variable','constant'] AND NOT (s.kind='file' AND s.code='' AND s.doc='') "
               "RETURN s.id AS id, s.kind AS kind, s.qname AS qname, s.path AS path, s.signature AS sig, s.doc AS doc, s.code AS code "
               "ORDER BY coalesce(s.rank, 0) DESC", r=repo)
    texts = [f"{x['kind']} {x['qname']} ({split_ident(x['qname'])}) in {x['path']}\n{(x['doc'] or '')[:350]}\n{(x['code'] or '')[:450]}" for x in rows]
    # Most important symbols first, saved in chunks: an interrupted run is already useful and resumes where it stopped.
    for at in range(0, len(rows), 128):
        chunk = sorted(range(at, min(at + 128, len(rows))), key=lambda i: len(texts[i]))  # similar lengths: less padding
        vecs = _model().embed([texts[i] for i in chunk], batch_size=32)
        run("UNWIND $b AS x MATCH (s:Entity {id:x.id}) SET s.embedding=x.v, s.embed_model=$m", m=model,
            b=[{"id": rows[i]["id"], "v": [float(z) for z in v]} for i, v in zip(chunk, vecs)])
        progress(at + len(chunk), len(rows))
    return len(rows)


def _words(q):
    return [w for w in dict.fromkeys(split_ident(q).split()) if w not in STOP and len(w) > 1]


def fulltext(repo, q, n=40):
    words = _words(q)
    if not words:
        return []
    key = "r" + hashlib.sha256(repo.encode()).hexdigest()[:16]  # repoKey in indexer/store.go
    t = " ".join(f'"{w}"' for w in words)  # quoted: AND/OR/NOT are words here, not operators
    return run(f"CALL db.index.fulltext.queryNodes('code_text', $q, {{limit:$n}}) YIELD node AS s, score RETURN {FIELDS}, score",
               q=f"+repo_key:{key} +(name_words:({t})^2 doc:({t})^2 words:({t})^0.5)", n=n)


def vector(repo, q, n=40):
    # Exact scan: a shared vector index cannot pre-filter by repository and would lose recall when several are loaded.
    # Vectors from another embedding model are ignored: they are not comparable.
    if not run("MATCH (s:Symbol {repo:$r, embed_model:$m}) WHERE s.embedding IS NOT NULL RETURN 1 AS x LIMIT 1", r=repo, m=EMBED_MODEL):
        return []
    v = next(iter(_model().query_embed([q])))
    return run(f"MATCH (s:Symbol {{repo:$r}}) WHERE s.embedding IS NOT NULL AND s.embed_model = $m WITH s, vector.similarity.cosine(s.embedding, $v) AS score "
               f"ORDER BY score DESC LIMIT $n RETURN {FIELDS}, score", r=repo, v=[float(z) for z in v], n=n, m=EMBED_MODEL)


def mentioned(repo, text):
    """Symbols the text names explicitly: `backticked`, dotted, snake_case, camelCase, call() or a Capitalised type name."""
    names = re.findall(r"`([\w.$:#~/-]+?)(?:\(\))?`", text)
    bare = re.sub(r"`[^`]*`", " ", text)
    for m in re.finditer(r"[A-Za-z_$][\w$]*(?:(?:\.|::)[A-Za-z_$][\w$]*)*(\(\))?", bare):
        w = m.group(0).removesuffix("()")
        if m.group(1) or "." in w or "::" in w or "_" in w.strip("_") or re.search(r"[a-z0-9][A-Z]", w) or (w[0].isupper() and m.start() > 0):
            names.append(w)
    out = []
    for n in dict.fromkeys(names):
        if (s := find(repo, n, limit=1)) and not any(s[0]["id"] == o["id"] for o in out):
            out.append(s[0])
    return out


def find(repo, name, limit=8):
    """Look a symbol up by id, path:line, qualified name or plain name; best match first."""
    name = name.strip().strip("`").removesuffix("()").replace("::", ".")
    if m := re.fullmatch(r"(.+\.\w+):(\d+)(?:-\d+)?", name):
        return run(f"MATCH (s:Symbol {{repo:$r}}) WHERE (s.path=$p OR s.path ENDS WITH '/'+$p) AND s.start<=$l AND s.end>=$l "
                   f"RETURN {FIELDS} ORDER BY s.end-s.start LIMIT $k", r=repo, p=m[1], l=int(m[2]), k=limit)
    last = re.split(r"[.#]", name)[-1]
    return run(f"""MATCH (s:Symbol {{repo:$r}}) WHERE s.name=$last OR s.id=$n OR s.qname=$n OR s.path=$n
        WITH s, CASE WHEN s.id=$n OR s.qname=$n OR s.path=$n THEN 0 WHEN s.qname ENDS WITH '.'+$n OR s.id ENDS WITH $n THEN 1
          WHEN s.name=$n THEN 2 ELSE 9 END AS q WHERE q < 9
        RETURN {FIELDS} ORDER BY q, s.test, s.kind IN ['doc','variable'], coalesce(s.rank,0) DESC, s.id LIMIT $k""",
               r=repo, n=name, last=last, k=limit)


def search(repo, q, k=10, use=("text", "vector", "names", "graph"), kinds=None):
    """Reciprocal-rank fusion of the retrievers named in `use`."""
    hits, score, why = {}, {}, {}

    def add(rows, weight, label):
        for i, h in enumerate(rows):
            hits.setdefault(h["id"], h)
            score[h["id"]] = score.get(h["id"], 0) + weight / (10 + i)
            why.setdefault(h["id"], []).append(label)

    if "text" in use:
        add(fulltext(repo, q), 1, "text")
    if "vector" in use:
        add(vector(repo, q), 1, "meaning")
    if "names" in use:
        add(mentioned(repo, q), 2, "named")
    tests = re.search(r"\btest(s|ed|ing)?\b", q, re.I)
    for i, h in hits.items():
        if h["test"] and not tests:
            score[i] *= 0.4
        if h["kind"] in ("file", "doc", "variable", "constant"):
            score[i] *= 0.7
    if "graph" in use and score:
        top = sorted(score, key=score.get, reverse=True)[:5]
        # An interface method is a promise; the implementations are where it is kept.
        for r in run(f"UNWIND $ids AS i MATCH (:Entity {{id:i}})<-[:HAS_MEMBER]-(t:Symbol)<-[:IMPLEMENTS|EXTENDS]-(c:Symbol)-[:HAS_MEMBER]->(s:Symbol) "
                     f"MATCH (m:Entity {{id:i}}) WHERE t.kind IN ['interface','trait'] AND s.name = m.name AND NOT s.test RETURN {FIELDS}, i AS src", ids=top):
            src = r.pop("src")
            hits.setdefault(r["id"], r)
            if score.get(r["id"], 0) < score[src] * 0.95:
                score[r["id"]] = score[src] * 0.95
                why.setdefault(r["id"], []).append("implements")
    out = [dict(hits[i], score=round(score[i], 4), why=why[i]) for i in sorted(score, key=score.get, reverse=True)]
    return [h for h in out if not kinds or h["kind"] in kinds][:k]

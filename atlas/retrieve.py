"""Symbol-level hybrid retrieval: full-text + embeddings + exact names, fused; interface hits bring their implementations."""
import hashlib
import math
import os
import re
import threading
import time
from functools import lru_cache

import numpy as np

from .db import HOME, ROOT, run, split_ident

EMBED_MODEL = os.environ.get("ATLAS_EMBED_MODEL", "BAAI/bge-small-en-v1.5")
# Includes every stop word of the index analyser: a query made only of those would match everything.
STOP = set("but if no not such they a an and are as at be by can do does for from how i in into is it its me my of on or that the their them then there these this to "
           "was what when where which who why will with you your explain show tell happens work works code repo repository codebase find implemented "
           "implementation handle handled function functions method methods class classes type types file files".split())
# Questions describe behaviour; code names the mechanism. Each row is one concept in everyday and in programming words.
CONCEPTS = [row.split() for row in """rank ranks ranking ranked prioritize priority sort sorted order ordering compare severity score
    delete remove erase destroy drop purge
    create build construct new make
    fetch download request get retrieve load
    store save persist write insert put
    validate check verify ensure assert
    start launch begin boot run serve listen init
    stop shutdown close terminate cancel kill
    retry backoff attempt
    limit throttle quota rate max
    login authenticate auth credentials token signin
    parse decode unmarshal deserialize read
    serialize encode marshal dump format
    error fail failure exception panic recover
    log print report trace
    send emit publish dispatch notify
    receive consume subscribe handler listener
    schedule cron timer interval ticker
    convert transform map translate
    combine merge join aggregate chain compose
    filter select exclude match
    choose pick select decide
    config settings options preferences environment env
    cache memoize memo
    regular expression regex regexp rex pattern""".split("\n")]
W = 0.1  # weight of coverage(), chosen on eval/questions.json
FIELDS = ("s.id AS id, s.name AS name, s.qname AS qname, s.kind AS kind, s.path AS path, s.start AS start, s.end AS end, "
          "s.signature AS signature, s.doc AS doc, s.test AS test, s.rank AS rank")


@lru_cache(maxsize=1)
def _model():
    from fastembed import TextEmbedding
    return TextEmbedding(EMBED_MODEL, cache_dir=str(ROOT / "models"), threads=int(os.environ.get("ATLAS_EMBED_THREADS", 0)) or None)


def preload():
    """Load the query model ahead of the first search."""
    try:
        list(_model().query_embed(["warm up"]))
    except Exception:  # offline before the first download: search by name and text still works
        pass


MAX_EMBED = 3000


def embed_repo(repo, progress=lambda done, total: None):
    """Embed symbols that have no up-to-date vector. Tests and plain variables stay reachable through full-text search."""
    model = f"{EMBED_MODEL}"
    run("MATCH (s:Symbol {repo:$r}) WHERE s.embedding IS NOT NULL AND coalesce(s.embed_model,'') <> $m REMOVE s.embedding", r=repo, m=model)
    # Enough for the code that matters; on a large codebase the rest would keep the processor busy for an hour. Text search covers everything.
    have = run("MATCH (s:Symbol {repo:$r}) WHERE s.embedding IS NOT NULL RETURN count(s) AS n", r=repo)[0]["n"]
    rows = run("MATCH (s:Symbol {repo:$r}) WHERE s.embedding IS NULL AND NOT s.test AND NOT s.kind IN ['variable','constant'] AND NOT (s.kind='file' AND s.code='' AND s.doc='') "
               "RETURN s.id AS id, s.kind AS kind, s.qname AS qname, s.path AS path, s.signature AS sig, s.doc AS doc, s.code AS code "
               "ORDER BY coalesce(s.rank, 0) DESC LIMIT $n", r=repo, n=max(0, MAX_EMBED - have))
    texts = [f"{x['kind']} {x['qname']} ({split_ident(x['qname'])}) in {x['path']}\n{(x['doc'] or '')[:350]}\n{(x['code'] or '')[:450]}" for x in rows]
    # Most important symbols first, saved in chunks: an interrupted run is already useful and resumes where it stopped.
    for at in range(0, len(rows), 48):
        chunk = sorted(range(at, min(at + 48, len(rows))), key=lambda i: len(texts[i]))  # similar lengths: less padding
        vecs = _model().embed([texts[i] for i in chunk], batch_size=16)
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
    weight = dict.fromkeys(words, 1.0)
    for w in words:
        for row in CONCEPTS:
            if w in row:
                for other in row:
                    weight.setdefault(other, 0.35)
    # The index spans every codebase, so its own word statistics call "gpu" rare inside a GPU project. Weigh by this codebase instead.
    stats = {r["w"]: r["n"] for r in run(
        "UNWIND $ws AS w CALL (w) { CALL db.index.fulltext.queryNodes('code_text', '+repo_key:' + $k + ' +(name_words:\"' + w + '\" doc:\"' + w + '\" words:\"' + w + '\")') "
        "YIELD node RETURN count(node) AS n } RETURN w, n", ws=list(weight), k=key)}
    total = max(run("MATCH (r:Repo {name:$r}) RETURN r.symbols AS n", r=repo)[0]["n"] or 1, 1)
    t = " ".join(f'"{w}"^{max(x * math.log(1 + total / stats[w]) / math.log(1 + total), 0.01):.3f}' for w, x in weight.items() if stats.get(w))  # quoted: AND/OR/NOT are plain words
    if not t:
        return []
    return run(f"CALL db.index.fulltext.queryNodes('code_text', $q, {{limit:$n}}) YIELD node AS s, score RETURN {FIELDS}, score",
               q=f"+repo_key:{key} +(name_words:({t})^2 doc:({t})^2 words:({t})^0.5)", n=n)


def _stem(w):
    for end in ("ings", "ing", "ies", "ed", "es", "s"):
        if w.endswith(end) and len(w) - len(end) >= 3:
            return w[:-len(end)] + ("y" if end == "ies" else "")
    return w


def concepts(q):
    """The question's distinct ideas: for each word, its stem and the stems of related programming words."""
    return [(_stem(w), {_stem(o) for row in CONCEPTS if w in row for o in row} - {_stem(w)}) for w in _words(q)]


def coverage(repo, q, ids):
    """How much of the question each symbol's own text covers, 0-1. Ideas that are rare among the candidates count for more."""
    ideas = concepts(q)
    texts = {r["id"]: set(map(_stem, (r["t"] or "").lower().split())) for r in run(
        "UNWIND $ids AS i MATCH (s:Entity {id:i}) RETURN i AS id, s.name_words + ' ' + s.words AS t", ids=ids)}
    hit = {i: [1.0 if w in t else 0.7 if near & t else 0.0 for w, near in ideas] for i, t in texts.items()}
    weight = [math.log(1 + len(hit) / (1 + sum(h[k] > 0 for h in hit.values()))) for k in range(len(ideas))]
    return {i: sum(x * w for x, w in zip(h, weight)) / (sum(weight) or 1) for i, h in hit.items()}


def best_lines(code, start, q, n=3):
    """The lines of a symbol that mention the most ideas from the question."""
    ideas, rows = concepts(q), []
    for i, l in enumerate((code or "").split("\n")):
        t = set(map(_stem, split_ident(l).split()))
        if s := sum(1.0 if w in t else 0.6 if near & t else 0 for w, near in ideas):
            rows.append((-s, start + i, l.strip()[:160]))
    return sorted((l, t) for _, l, t in sorted(rows)[:n])


_matrix = {}  # repo -> (stamp, ids, unit vectors)
_matrix_lock = threading.Lock()


def passages(lines, q, budget):
    """Which lines of a symbol to show for a question: its first lines, then the best matching places wherever they are.

    Ideas that occur all over the symbol say little about where the answer is, so rare ones weigh more. Returns (line indexes, share of the
    question's ideas found in the best place, index of that place)."""
    ideas = concepts(q)
    words = [set(map(_stem, split_ident(l).split())) for l in lines]
    hit = [[1.0 if w in t else 0.6 if near & t else 0.0 for w, near in ideas] for t in words]
    weight = [math.log(1 + len(lines) / (1 + sum(h[k] > 0 for h in hit))) for k in range(len(ideas))]
    span = lambda i: range(max(0, i - 1), min(len(lines), i + 2))
    near_by = [sum(w * max(hit[j][k] for j in span(i)) for k, w in enumerate(weight)) for i in range(len(lines))]
    score = [(near_by[i] + 0.5 * sum(x * w for x, w in zip(hit[i], weight)), i) for i in range(len(lines)) if any(hit[i])]
    cost = lambda ix: sum(min(len(lines[i]), 260) + 6 for i in ix)
    keep = set(range(min(2, len(lines))))
    for _, i in sorted(score, key=lambda x: (-x[0], x[1])):
        new = set(range(max(0, i - 2), min(len(lines), i + 4)))
        if cost(keep | new) > budget:
            new = {i}  # a long line may fit without its surroundings
            if cost(keep | new) > budget:
                continue
        keep |= new
    best = max(score, key=lambda x: (x[0], -x[1]), default=(0, 0))[1]
    found = sum(w for k, w in enumerate(weight) if max((hit[j][k] for j in range(max(0, best - 3), min(len(lines), best + 4))), default=0) > 0) if lines else 0
    return keep, found / (sum(weight) or 1), best


def _saved(repo, stamp):
    """The vectors as last read from the database, which takes many seconds for a large codebase."""
    try:
        with np.load(vector_file(repo), allow_pickle=False) as z:
            if z["stamp"].tolist() == [EMBED_MODEL, str(stamp["t"]), str(stamp["n"])]:
                return z["ids"].tolist(), z["m"]
    except (OSError, ValueError, KeyError):
        pass
    return None, None


def _save(repo, stamp, ids, m):
    p = vector_file(repo)
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_suffix(".tmp.npz")
        np.savez(tmp, stamp=np.array([EMBED_MODEL, str(stamp["t"]), str(stamp["n"])]), ids=np.array(ids), m=m)
        os.replace(tmp, p)
    except OSError:
        pass  # only slower next time


def vector_file(repo):
    return HOME / "graphs" / f"{repo}.vectors.npz"


def _vectors(repo):
    """This codebase's vectors, kept in memory: an exact scan takes about a millisecond. Vectors of another embedding model are ignored."""
    stamp = run("MATCH (r:Repo {name:$r}) OPTIONAL MATCH (s:Symbol {repo:$r, embed_model:$m}) WHERE s.embedding IS NOT NULL RETURN r.indexed_at AS t, count(s) AS n", r=repo, m=EMBED_MODEL)[0]
    with _matrix_lock:
        old = _matrix.get(repo)
        # while embedding is still running, reload only when it has grown noticeably
        if old and old[0][0] == stamp["t"] and old[0][1] <= stamp["n"] <= old[0][1] * 1.2:
            return old
        ids, m = _saved(repo, stamp)
        if m is None:
            rows = run("MATCH (s:Symbol {repo:$r, embed_model:$m}) WHERE s.embedding IS NOT NULL RETURN s.id AS id, s.embedding AS v", r=repo, m=EMBED_MODEL) if stamp["n"] else []
            ids, m = [r["id"] for r in rows], np.array([r["v"] for r in rows], dtype=np.float32) if rows else np.zeros((0, 1), np.float32)
            if len(m):
                m /= np.linalg.norm(m, axis=1, keepdims=True) + 1e-9
                _save(repo, stamp, ids, m)
        _matrix[repo] = ((stamp["t"], stamp["n"]), ids, m)
        while len(_matrix) > 4:
            _matrix.pop(next(iter(_matrix)))
        return _matrix[repo]


def vector(repo, q, n=40):
    _, ids, m = _vectors(repo)
    if not ids:
        return []
    try:
        v = np.asarray(next(iter(_model().query_embed([q]))), dtype=np.float32)
    except Exception:  # the model could not be downloaded: the other signals still work
        return []
    sims = m @ (v / (np.linalg.norm(v) + 1e-9))
    best = np.argsort(-sims)[:n]
    rows = {r["id"]: r for r in run(f"UNWIND $ids AS i MATCH (s:Entity {{id:i}}) WHERE s:Symbol RETURN {FIELDS}", ids=[ids[i] for i in best])}
    return [dict(rows[ids[i]], score=float(sims[i])) for i in best if ids[i] in rows]


def mentioned(repo, text):
    """Symbols the text names explicitly: `backticked`, dotted, snake_case, camelCase, call() or a Capitalised type name."""
    names = re.findall(r"`([\w.$:#~/-]+?)(?:\(\))?`", text)
    bare = re.sub(r"`[^`]*`", " ", text)
    for m in re.finditer(r"[A-Za-z_$][\w$]*(?:(?:\.|::)[A-Za-z_$][\w$]*)*(\(\))?", bare):
        w = m.group(0).removesuffix("()")
        if m.group(1) or "." in w or "::" in w or "_" in w.strip("_") or re.search(r"[a-z0-9][A-Z]", w) or (w[0].isupper() and not w.isupper() and m.start() > 0):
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


_recent = {}


def search(repo, q, k=10, use=("text", "vector", "names", "coverage", "graph"), kinds=None):
    """`rank`, remembered for a few seconds: answering one question looks the same thing up several times."""
    key, now = (repo, q, use), time.monotonic()
    got = _recent.get(key)
    if not got or now - got[0] > 20:
        for old in [x for x, v in list(_recent.items()) if now - v[0] > 20]:
            _recent.pop(old, None)
        got = _recent[key] = (now, rank(repo, q, use))
    return [h for h in got[1] if not kinds or h["kind"] in kinds][:k]


def rank(repo, q, use):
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
    if "coverage" in use and score:
        top = sorted(score, key=score.get, reverse=True)[:40]
        for i, c in coverage(repo, q, top).items():
            score[i] += W * c * (0.7 if hits[i]["kind"] in ("file", "doc", "variable", "constant") else 1) * (0.4 if hits[i]["test"] and not tests else 1)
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
    return out[:60]

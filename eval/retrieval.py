"""Retrieval quality on hand-labelled questions: does a symbol that answers the question appear in the top k?

    python eval/retrieval.py [repo ...]      # the repos must be indexed
"""
import json, sys, time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from atlas.retrieve import search

Q = json.loads((Path(__file__).parent / "questions.json").read_text("utf8"))
CONFIGS = {"text only": ("text",), "vectors only": ("vector",), "text+vectors": ("text", "vector"), "+ names": ("text", "vector", "names"),
           "+ coverage": ("text", "vector", "names", "coverage"), "+ implementations (default)": ("text", "vector", "names", "coverage", "graph")}
repos = [a for a in sys.argv[1:] if a != "-v"] or list(Q)
n = sum(len(Q[r]) for r in repos)
print(f"{n} questions over {', '.join(repos)}\n{'':28}hit@1  hit@5  hit@10   MRR    ms")
for label, use in CONFIGS.items():
    ranks, t = [], time.time()
    for r in repos:
        for q, gold in Q[r]:
            hits = [h["qname"] for h in search(r, q, k=10, use=use)]
            rank = next((i for i, h in enumerate(hits, 1) if h in gold), None)
            ranks.append(rank)
            if "-v" in sys.argv and "default" in label and (not rank or rank > 5):
                print("   ", rank, r, q, hits[:5])
    at = lambda k: sum(bool(x and x <= k) for x in ranks) / n
    print(f"{label:28}{at(1):5.0%}{at(5):7.0%}{at(10):8.0%}{sum(1 / x for x in ranks if x) / n:7.2f}{(time.time() - t) / n * 1000:6.0f}")

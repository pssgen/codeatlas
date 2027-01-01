# CodeAtlas

Point it at an unfamiliar repository. It builds an architecture map, traces dependencies, finds the components that matter, and answers questions with `file:line` references that are checked against the source.

```
atlas index https://github.com/pallets/flask
atlas map
atlas ask "What happens when a view raises an exception?"
atlas trace Flask.wsgi_app
atlas impact AppContext.push
atlas serve            # web UI on http://127.0.0.1:8200
```

`atlas trace Flask.wsgi_app --depth 2` prints the request lifecycle in execution order:

```
callees of Flask.wsgi_app [src/flask/app.py:1627-1677]
  - Flask.request_context [src/flask/app.py:1562] called at [src/flask/app.py:1653]
  - AppContext.push [src/flask/ctx.py:416] called at [src/flask/app.py:1657]
  - Flask.full_dispatch_request [src/flask/app.py:1023] called at [src/flask/app.py:1658]
    - Flask.preprocess_request [src/flask/app.py:1409] called at [src/flask/app.py:1049]
    - Flask.dispatch_request [src/flask/app.py:993] called at [src/flask/app.py:1051]
  ...
```

## How it works

```mermaid
flowchart LR
  repo[Repository] --> idx["Go indexer<br/>Tree-sitter, name and type resolution"]
  idx --> db[("Neo4j<br/>symbols, calls, imports")]
  db <--> arch["Architecture analysis<br/>components, layers, PageRank"]
  db <--> rag["Hybrid retrieval<br/>full-text, vectors, names"]
  rag --> agent["Agent<br/>plan, use tools, answer"]
  db --> agent
  agent --> check["Citation check"]
```

- **Indexer** (`indexer/`, Go). Parses Go, Python, JavaScript, TypeScript, Java and Rust with the official Tree-sitter grammars. It resolves each call through scopes, imports, re-exports, inheritance and locally inferred types instead of matching names. Every edge stores its call sites, how it was resolved, and a confidence. Calls matched by name only are marked as guesses.
- **Architecture** (`atlas/arch.py`). Groups files into components, orders them into layers, flags dependencies that run against the layering, and ranks symbols. Each dependency comes with the line that causes it.
- **Retrieval** (`atlas/retrieve.py`). The unit is a symbol, not a text chunk. Full-text and embedding results are fused; names mentioned in the question are looked up exactly.
- **Agent** (`atlas/agent.py`, `atlas/tools.py`). Plans the first lookups from the question, then lets the model call nine read-only tools. Every line a tool shows is recorded. A citation counts as verified only if the location exists *and* was shown while answering; failed ones go back to the model once for correction, and any that remain are reported.

The check proves that a cited location is real and was read. It does not prove that the sentence next to it is right, so the UI opens the source for every citation.

## Setup

Needs Docker, Go 1.27+, Python 3.12+, [uv](https://docs.astral.sh/uv/) and Git. On Windows, run the scripts in Git Bash. A C compiler is optional: without gcc or clang, zig from the Python environment is used.

```bash
uv venv --python 3.12 && uv pip install -e ".[dev]"
docker compose up -d     # Neo4j on ports 7475/7688
bash build.sh            # builds bin/atlas-index; the first build takes a few minutes
```

Activate the environment or call `.venv/bin/atlas` (`.venv\Scripts\atlas` on Windows).

Questions can be answered by:

| `--llm` | Needs |
|---|---|
| `claude` | `ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart`. Code excerpts are sent to the Claude API. The default model, `claude-opus-5-6`, requires 30-day data retention; set `ATLAS_MODEL` to change it. |
| `ollama` | A local Ollama with `qwen2.5-coder:7b` (`ATLAS_OLLAMA_MODEL`). Nothing leaves the machine. Answers are shallower. |
| `none` | Nothing. Prints the gathered evidence without an explanation. |

The default, `auto`, uses the first one available. **If Claude credentials are present, `auto` sends code excerpts to the Claude API.**

Embedding runs on the CPU and is the slow part of indexing. Everything works while it runs, and the most important symbols go first. `--no-embed` skips it.

## Measured accuracy

Call resolution, compared with each language's own analyser (go/types, Jedi, the TypeScript compiler). Reproduce with `bash eval/all_calls.sh`.

| Repository | Language | Recall | Precision of edges not marked as guesses |
|---|---|---|---|
| chi * | Go | 99.4% | 100.0% |
| cobra | Go | 100.0% | 100.0% |
| gin | Go | 97.9% | 100.0% |
| flask * | Python | 97.8% | 100.0% |
| click | Python | 95.7% | 99.9% |
| requests | Python | 97.1% | 99.9% |
| hono * | TypeScript | 79.8% | 99.9% |
| zustand * | TypeScript | 98.5% | 100.0% |
| zod * | TypeScript | 88.8% | 100.0% |

\* Used to find and fix bugs in the resolver, so these are not held-out results. Precision covers only call sites where the reference analyser knows the target; recall counts only calls into the repository. **Java and Rust have no such measurement**, only tests and manual spot checks.

Retrieval on 40 hand-written questions over flask, chi and express (`python eval/retrieval.py`): an answering symbol is in the top 5 for 85% and in the top 10 for 90%. The fusion weights were chosen on these same questions, so expect somewhat less elsewhere. On this set, vectors alone do as well at 5 (88%); fusion helps at 10 and for exact names.

## Limits

- The Claude backend is tested against a simulated API only; it has not yet been run with a real account. The Ollama backend has been run for real.
- The accuracy table is being re-measured on the latest resolver.
- Static analysis only. Calls through untyped values, stored functions, reflection, dependency injection or framework magic are missed. This is most visible in JavaScript and in callback-heavy TypeScript.
- Calls inside Rust macro bodies are not seen.
- Files over 1 MiB, minified files and `vendor`/`node_modules` are skipped.
- A re-index parses everything again (seconds) but only re-embeds symbols that changed.

## Safety

The indexer only reads. It never runs, builds or installs anything from the repository, does not follow symlinks, and disables Git's `fsmonitor` hook. Repository text is given to the model as data, and the model's tools cannot write or reach files outside the index. The web server listens on localhost only and has no login.

## Tests

```bash
bash test.sh                  # Go and Python tests; needs Neo4j
node tests/ui.mjs flask       # UI in headless Chrome; needs `atlas serve` and an indexed repo
```

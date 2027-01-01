# CodeAtlas

Add a codebase you have never seen. CodeAtlas maps how it fits together, traces what depends on what, and answers questions with links to the lines of code behind each answer.

- **Add code** by Git URL, ZIP or folder upload, or a local folder.
- **Map**: parts of the system, what each depends on and the line that causes it, most used symbols, entry points.
- **Ask**: the relevant code appears in a second or two, then the written answer with clickable references.
- **Code**: find functions and classes by name or by what they do.

Supports Go, Python, JavaScript, TypeScript, Java and Rust. Code is read, never run.

## Setup

Needs Docker, Go 1.27+, Node 22+, Python 3.12+, [uv](https://docs.astral.sh/uv/) and Git. On Windows, run the commands in Git Bash. A C compiler is optional: zig from the Python environment is used when there is none.

```bash
uv venv --python 3.12 && uv pip install -e ".[dev]"
bash build.sh            # indexer and web interface; the first build takes a few minutes
.venv/bin/atlas serve    # .venv/Scripts/atlas on Windows
```

`atlas serve` starts the database (Neo4j in Docker, ports 7475 and 7688) and opens http://127.0.0.1:8200.

## Choosing a model

The map and code search need no model. To ask questions, open **Settings**, choose a provider, paste a key, pick a model and test it.

| | |
|---|---|
| Hosted | OpenAI, Anthropic, Google Gemini, Mistral, Groq, DeepSeek, xAI, OpenRouter |
| This computer | Ollama, LM Studio |
| Custom | any OpenAI-compatible server, by base URL |

With a hosted provider, questions and the code excerpts they need are sent to that provider. With a local model nothing leaves the computer, but without a GPU an answer takes a minute or more.

Keys are kept in the operating system's credential store (a private file under `~/.codeatlas` where there is none). They are never returned by the API, and a saved key is only ever sent to the server it was entered for.

For scripts: `ATLAS_PROVIDER`, `ATLAS_MODEL`, `ATLAS_API_KEY`, `ATLAS_BASE_URL`.

## Command line

```
atlas index https://github.com/pallets/flask
atlas map -r flask
atlas trace Flask.wsgi_app -r flask --depth 2
atlas impact AppContext.push -r flask
atlas ask "What happens when a view raises an exception?" -r flask
```

`atlas trace` lists calls in execution order:

```
callees of Flask.wsgi_app [src/flask/app.py:1627-1677]
  - Flask.request_context [src/flask/app.py:1562] called at [src/flask/app.py:1653]
  - AppContext.push [src/flask/ctx.py:416] called at [src/flask/app.py:1657]
  - Flask.full_dispatch_request [src/flask/app.py:1023] called at [src/flask/app.py:1658]
    - Flask.preprocess_request [src/flask/app.py:1409] called at [src/flask/app.py:1049]
  ...
```

## How it works

```mermaid
flowchart LR
  repo[Codebase] --> idx["Go indexer<br/>Tree-sitter, name and type resolution"]
  idx --> db[("Neo4j<br/>symbols, calls, imports")]
  db <--> arch["Architecture analysis<br/>parts, layers, importance"]
  db <--> rag["Retrieval<br/>text, meaning, names, coverage"]
  rag --> agent["Agent<br/>plan, look up, answer"]
  db --> agent
  agent --> check["Check each statement<br/>against the code it cites"]
```

- **Indexer** (`indexer/`, Go) resolves each call through scopes, imports, re-exports, inheritance and locally inferred types, not by matching names. The few calls matched by name only are marked as possible matches.
- **Architecture** (`atlas/arch.py`) groups files into parts, orders them into layers and ranks symbols by how much of the code relies on them.
- **Retrieval** (`atlas/retrieve.py`) works on whole functions and classes, not text chunks.
- **Agent** (`atlas/agent.py`) starts from lookups chosen for the question. Hosted models can then use nine read-only tools; local models get one short, focused prompt.
- **Web interface** (`web/`) is React with [shadcn/ui](https://ui.shadcn.com) and React Flow.

### What the reference check means

A reference first has to point at lines that exist and were shown while answering. Then the statement next to it is compared with those lines:

- **Hosted models**: a separate pass, without the conversation, judges whether the code does what the statement says. Code named in the statement must be at the cited place, and the two must share ideas.
- **Local models**: only the last two rules, by comparing words. They are too slow and too weak to judge themselves. This catches references to unrelated code; it does not prove the answer.

Anything that fails goes back to the model once. What still fails is shown as not confirmed, with the reason. Open the reference when it matters.

## Measured accuracy

Call resolution, compared with each language's own analyser (go/types, Jedi, the TypeScript compiler). Reproduce with `bash eval/all_calls.sh`.

| Repository | Language | Recall | Precision of edges not marked as guesses |
|---|---|---|---|
| chi * | Go | 99.4% | 100.0% |
| cobra | Go | 100.0% | 100.0% |
| gin | Go | 97.9% | 100.0% |
| flask * | Python | 97.8% | 100.0% |
| click | Python | 95.7% | 99.9% |
| requests | Python | 97.1% | 99.8% |
| hono * | TypeScript | 79.8% | 99.9% |
| zustand * | TypeScript | 98.5% | 100.0% |
| zod * | TypeScript | 88.8% | 100.0% |

\* Used to find and fix bugs in the resolver, so these are not held-out results. Precision covers only call sites where the reference analyser knows the target; recall counts only calls into the repository. **Java and Rust have no such measurement**, only tests and manual spot checks.

Retrieval on 40 hand-written questions over flask, chi and express (`python eval/retrieval.py`): a symbol that answers the question is in the top 5 for 90% and the top 10 for 92%. The ranking weights were chosen on these same questions, so expect somewhat less elsewhere.

## Limits

- Hosted providers have been tested against simulated servers only, not with real accounts. Ollama has been used for real.
- Static analysis only. Calls through untyped values, stored functions, reflection, dependency injection or framework magic are missed. This is most visible in JavaScript and in callback-heavy TypeScript.
- Calls inside Rust macro bodies are not seen.
- Files over 1 MiB, minified files and `vendor`/`node_modules` are skipped.
- A re-index parses everything again (seconds) but only re-embeds symbols that changed.

## Safety

The indexer only reads. Nothing from a codebase is run, built or installed. Git hooks, submodules and symlinks are not followed.

From a ZIP, only source files and project manifests are written to disk. Paths that leave the target folder are refused, and size is limited to 500 MB packed and 2 GB unpacked, counted while unpacking. Removing a codebase deletes the copy CodeAtlas made, never your own folder.

The server listens on this computer only, has no login, and rejects requests from other websites. Repository text is given to the model as material to analyse. Answers cannot load images or link out.

## Tests

```bash
bash test.sh           # Go and Python; needs Neo4j
node tests/ui.mjs      # the real app in headless Chrome; needs `atlas serve`
```

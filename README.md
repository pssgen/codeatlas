# CodeAtlas

Add a codebase you have never seen. CodeAtlas maps how it fits together, traces what depends on what, and answers questions with links to the lines of code behind each answer.

- **Add code** by Git URL, ZIP or folder upload, or a local folder.
- **Overview**: the whole codebase as a map of its parts, with their sizes and the calls between them. Click a part, or zoom into it, to see its functions. In 3D or 2D.
- **One bar for everything**: type a name, a question or a command, and the answer lights up on the graph, with the code beside it. Each step has its own address, so Back works and links can be shared.

| Type | You get |
|---|---|
| `make_context` | the function, its callers on the left and its calls on the right |
| `what calls echo`, `what does prompt call` | the exact list, with the line of each call |
| `how many functions call echo` | the count |
| `path from main to echo` | the shortest chain of calls |
| `impact of make_context` | everything a change can reach |
| `trace main`, `tests for style`, `unused functions`, `most used functions` | as it says |
| `show everything in termui.py` | the functions of a file or folder |
| `How are errors shown to the user?` | the matching code at once, then a written answer with references |

All but the last are read from the graph, in well under a second and without an AI model. Press `?` for the keyboard shortcuts.

Supports Go, Python, JavaScript, TypeScript, Java and Rust. Code is read, never run.

## Setup

Needs Docker, Go 1.27+, Python 3.12+, [uv](https://docs.astral.sh/uv/) and Git. On Windows, run the commands in Git Bash. A C compiler is optional: zig from the Python environment is used when there is none.

```bash
uv venv --python 3.12 && uv pip install -e ".[dev]"
bash build.sh            # the indexer; the first build takes a few minutes
.venv/bin/codeatlas serve    # .venv/Scripts/codeatlas on Windows
```

The built web interface is included. With Node 22+ installed, `build.sh` rebuilds it from `web/`.

`codeatlas serve` starts the database (Neo4j in Docker, ports 7475 and 7688) and opens http://127.0.0.1:8200.

## Choosing a model

Names, callers, paths and counts need no model. For written answers, open **Settings**, choose a provider, paste a key, pick a model and test it.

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
codeatlas index https://github.com/pallets/flask
codeatlas map -r flask
codeatlas trace Flask.wsgi_app -r flask --depth 2
codeatlas impact AppContext.push -r flask
codeatlas ask "What happens when a view raises an exception?" -r flask
```

`codeatlas trace` lists calls in execution order:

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
  idx --> graph["Call graph<br/>in memory, shown first"]
  idx --> db[("Neo4j<br/>symbols, calls, imports")]
  db <--> arch["Architecture analysis<br/>parts, layers, importance"]
  db <--> rag["Retrieval<br/>text, meaning, names, coverage"]
  rag --> agent["Agent<br/>plan, look up, answer"]
  db --> agent
  agent --> check["Check each statement<br/>against the code it cites"]
```

- **Indexer** (`indexer/`, Go) resolves each call through scopes, imports, re-exports, inheritance and locally inferred types, not by matching names. The few calls matched by name only are marked as possible matches.
- **Call graph** (`atlas/graph.py`) is read straight from the indexer's output, so it is on screen before the database is filled. Starting points are main functions, scripts, commands, routes, tool handlers, callbacks and public functions. For a library, those its tests and examples use most come first.
- **Architecture** (`atlas/arch.py`) groups files into parts, orders them into layers and ranks symbols by how much of the code relies on them.
- **Questions about structure** (`atlas/query.py`) are recognised by their wording and answered from the graph. Everything else goes to the agent.
- **Retrieval** (`atlas/retrieve.py`) works on whole functions and classes, not text chunks.
- **Agent** (`atlas/agent.py`) starts from lookups chosen for the question. Hosted models can then use nine read-only tools; local models get one short, focused prompt.
- **Web interface** (`web/`) is React with [shadcn/ui](https://ui.shadcn.com) and [3d-force-graph](https://github.com/vasturiano/3d-force-graph). Without WebGL the graph is 2D.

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

## Speed

Measured on a laptop without a working graphics card, from pasting the URL to the graph on screen:

| Repository | Functions | Graph on screen | Everything stored |
|---|---|---|---|
| python-dotenv | 206 | 5 s | under 10 s |
| ky | 1,427 | 3 s | under 10 s |
| awslabs/mcp | 36,828 | 40 s, of which about 25 s is the download | 78 s |

Turning the graph in 3D runs at 41 frames per second or more. At most 220 functions are shown at once in 3D and 450 in 2D. After a question, the matching code is on the graph within about a second; the written answer follows at the speed of the model. `node tests/graph.mjs <out-dir> <git-url>` repeats the measurement.

Search by meaning is prepared afterwards at the lowest priority, for the 3,000 most used symbols.

## Limits

- Hosted providers have been tested against simulated servers only, not with real accounts. Ollama has been used for real.
- Static analysis only. Calls through untyped values, stored functions, reflection, dependency injection or framework magic are missed. This is most visible in JavaScript and in callback-heavy TypeScript.
- In the graph, violet links are functions handed over (to a router, for example) or possible implementations of an interface method: they may run, but the code does not show when. Orange links were matched by name only.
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
node tests/ui.mjs      # the real app in headless Chrome; needs `codeatlas serve`
node tests/look.mjs shots flask       # first views: names readable, nothing cut, 3D and 2D, desktop and phone
node tests/graph.mjs shots https://github.com/theskumar/python-dotenv tests/calls/python-dotenv.json   # a first-time user
```

## License

[Apache 2.0](LICENSE). The built interface includes third-party code and a font under their own licenses, listed in [THIRD_PARTY_LICENSES.md](atlas/static/THIRD_PARTY_LICENSES.md).

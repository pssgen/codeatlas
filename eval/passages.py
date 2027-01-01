"""Does the excerpt a local model gets from a long function contain the lines that answer the question?

    python eval/passages.py      # needs the clones made by eval/all_calls.sh, not the database

Each case: file, first line of the function (text), question, and text on the line that answers it."""
import ast, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from atlas.retrieve import passages

CASES = [
    ("requests/src/requests/sessions.py", "def resolve_redirects", "Where is the limit on the number of redirects enforced?", "TooManyRedirects("),
    ("requests/src/requests/sessions.py", "def resolve_redirects", "What happens to cookies when following a redirect?", 'headers.pop("Cookie"'),
    ("requests/src/requests/adapters.py", "def send(", "Which exception is raised when the proxy fails?", "raise ProxyError("),
    ("requests/src/requests/adapters.py", "def send(", "How is a tuple of connect and read timeouts handled?", "connect, read = timeout"),
    ("requests/src/requests/models.py", "def prepare_url", "What happens when the URL has no scheme?", "raise MissingSchema("),
    ("requests/src/requests/utils.py", "def super_len", "How is the length of a file opened in text mode handled?", "FileModeWarning"),
    ("flask/src/flask/app.py", "def make_response", "What happens if a view returns None?", "did not"),
    ("flask/src/flask/app.py", "def make_response", "How are status and headers unpacked from a three item tuple?", "rv, status, headers = rv"),
    ("flask/src/flask/config.py", "def from_prefixed_env", "How are nested dictionaries set with a double underscore?", 'split("__")'),
    ("click/src/click/core.py", "def main(", "What happens on a keyboard interrupt?", "KeyboardInterrupt"),
    ("chi/tree.go", "func (n *node) findRoute(", "Where is the regular expression of a parameter tested?", "rex.MatchString"),
    ("chi/mux.go", "func (mx *Mux) Mount(", "What happens when mounting on an existing path?", "existing path"),
    ("gin/context.go", "func (c *Context) ClientIP(", "How are trusted proxies validated?", "validateHeader"),
]


def body(path, head):
    """The function's lines, found by its first line."""
    lines = (ROOT / "data/repos" / path).read_text("utf8").split("\n")
    a = [i for i, l in enumerate(lines) if l.strip().startswith(head)][-1]  # the last one skips @overload stubs
    if path.endswith(".py"):
        end = next(n.end_lineno for n in ast.walk(ast.parse("\n".join(lines))) if isinstance(n, ast.FunctionDef) and n.lineno == a + 1)
    else:
        end = next(i for i in range(a + 1, len(lines)) if lines[i].startswith("}")) + 1
    return lines[a:end]


ok = 0
for path, head, q, want in CASES:
    lines = body(path, head)
    at = [i for i, l in enumerate(lines) if want in l]
    keep, share, best = passages(lines, q, 1700)
    hit = any(i in keep for i in at)
    ok += hit
    print("ok  " if hit else "MISS", f"{path}:{head} ({len(lines)} lines, answer at {[i + 1 for i in at]}, best {best + 1}, share {share:.2f}) {q}")
print(f"{ok} of {len(CASES)}")

"""Bring a codebase onto disk: clone a Git URL, unpack an uploaded ZIP, or use a local folder. Nothing in it is ever run."""
import json
import os
import re
import shutil
import stat
import subprocess
import threading
import zipfile
from pathlib import Path, PurePosixPath

from .db import HOME, AtlasError, run

CODEBASES = HOME / "codebases"
NAME = re.compile(r"[A-Za-z0-9_][\w.-]{0,99}")
MAX_UPLOAD = 500 << 20  # compressed
MAX_TOTAL = 2 << 30  # unpacked source
MAX_ENTRIES = 300_000
MAX_FILE = 1 << 20  # the indexer skips larger files anyway
EXTS = {".go", ".py", ".pyi", ".js", ".jsx", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".tsx", ".java", ".rs", ".md"}
MANIFEST = {"go.mod", "cargo.toml", "package.json", "pyproject.toml", "tsconfig.json", "jsconfig.json", "tsconfig.base.json"}
SKIP = {"node_modules", ".git", ".venv", "venv", "__pycache__", "vendor", "third_party", "__macosx", ".tox", "site-packages"}
RESERVED = re.compile(r"(con|prn|aux|nul|com\d|lpt\d)(\.|$)", re.I)


class Cancelled(Exception):
    pass


def parse_git_url(text):
    """Accepts https URLs, `github.com/owner/repo`, `owner/repo`, and links to a page inside a GitHub or GitLab repository."""
    t = text.strip()
    if re.fullmatch(r"[\w-]+/[\w.-]+", t):
        t = "https://github.com/" + t
    elif re.match(r"[\w-]+(\.[\w-]+)+/", t):
        t = "https://" + t
    t = re.sub(r"[?#].*$", "", t)
    t = re.sub(r"^(https://[^/]+/.+?)/(-/)?(tree|blob|commit|pull|pulls|issues|releases|actions|wiki)(/.*)?$", r"\1", t)
    m = re.fullmatch(r"https://[\w.-]+(?::\d+)?/(?:[\w.~][\w.~-]*/)*([\w.][\w.-]*?)(?:\.git)?/?", t)
    if not m or not NAME.fullmatch(m[1]):
        raise AtlasError("That does not look like a repository address. Paste an https:// link, such as https://github.com/owner/repo.")
    return t.rstrip("/"), m[1]


def same_url(a, b):
    norm = lambda u: (u or "").rstrip("/").removesuffix(".git").lower()
    return norm(a) == norm(b)


def free_name(name):
    """`name`, or `name-2`, `name-3`… when taken by another codebase."""
    name = re.sub(r"[^\w.-]+", "-", name).strip("-.")[:80] or "codebase"
    taken = {r["n"].lower() for r in run("MATCH (r:Repo) RETURN r.name AS n")} | ({p.name.lower() for p in CODEBASES.iterdir()} if CODEBASES.exists() else set())
    out, i = name, 1
    while out.lower() in taken:
        i += 1
        out = f"{name}-{i}"
    return out


def clone(url, dest, progress=lambda pct: None, cancel=None):
    cancel = cancel or threading.Event()
    dest.parent.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ, GIT_TERMINAL_PROMPT="0", GCM_INTERACTIVE="never", GIT_LFS_SKIP_SMUDGE="1", GIT_ASKPASS="", LC_ALL="C")
    p = subprocess.Popen(["git", "-c", "core.symlinks=false", "-c", "core.longpaths=true", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
                          "clone", "--progress", "--depth", "1", "--single-branch", "--no-recurse-submodules", "--", url, str(dest)],
                         env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, start_new_session=os.name != "nt")

    def watch():
        cancel.wait()
        if p.poll() is None:
            if os.name == "nt":  # git does the transfer in child processes, which outlive a plain kill and keep files locked
                subprocess.run(["taskkill", "/F", "/T", "/PID", str(p.pid)], capture_output=True)
            else:
                os.killpg(p.pid, 9)

    threading.Thread(target=watch, daemon=True).start()
    buf, tail = b"", ""
    while chunk := p.stderr.read1(4096):
        buf = (buf + chunk)[-4000:]
        tail = buf.decode("utf8", "replace")
        if m := re.findall(r"Receiving objects:\s+(\d+)%", tail):
            progress(int(m[-1]))
    if p.wait() == 0:
        return
    remove_tree(dest)
    if cancel.is_set():
        raise Cancelled
    low = tail.lower()
    if "not found" in low or "could not read username" in low or "authentication failed" in low or "terminal prompts disabled" in low:
        raise AtlasError("That repository was not found, or it is private. Check the address, or clone it yourself and add the folder.")
    if "could not resolve host" in low:
        raise AtlasError("That server could not be found. Check the address and your connection.")
    raise AtlasError("Git could not clone the repository: " + (tail.strip().splitlines() or ["unknown error"])[-1][:300])


def unpack(zip_path, dest, progress=lambda pct: None, cancel=None):
    """Extract only source files and manifests. Every path is validated and every byte is counted as it is written."""
    dest = dest.resolve()
    try:
        z = zipfile.ZipFile(zip_path)
    except (zipfile.BadZipFile, OSError, ValueError) as e:
        raise AtlasError("That file is not a readable ZIP archive.") from e
    with z:
        infos = z.infolist()
        if len(infos) > MAX_ENTRIES:
            raise AtlasError(f"The ZIP holds more than {MAX_ENTRIES:,} files.")
        want = []
        for i in infos:
            raw = i.filename.replace("\\", "/")
            parts = PurePosixPath(raw).parts
            if i.is_dir() or not parts:
                continue
            if raw.startswith("/") or ".." in parts or ":" in raw or any(ord(c) < 32 for c in raw):
                raise AtlasError(f"The ZIP contains an unsafe path ({raw[:80]!r}), so it was not unpacked.")
            mode = i.external_attr >> 16
            if stat.S_IFMT(mode) not in (0, stat.S_IFREG):  # symlinks, devices
                continue
            if {p.lower() for p in parts[:-1]} & SKIP or any(RESERVED.match(p) or p.endswith((".", " ")) for p in parts):
                continue
            name = parts[-1].lower()
            if (PurePosixPath(name).suffix in EXTS or name in MANIFEST) and i.file_size <= MAX_FILE:
                if i.flag_bits & 1:
                    raise AtlasError("The ZIP is password-protected. Upload one without a password.")
                want.append((i, parts))
        if not any(PurePosixPath(p[-1].lower()).suffix in EXTS - {".md"} for _, p in want):
            raise AtlasError("No supported source code was found in the upload. Supported: Go, Python, JavaScript, TypeScript, Java and Rust.")
        top = {p[0] for _, p in want}
        strip = 1 if len(top) == 1 and all(len(p) > 1 for _, p in want) else 0  # archives usually wrap everything in one folder
        total = 0
        for n, (i, parts) in enumerate(want):
            if cancel is not None and cancel.is_set():
                raise Cancelled
            out = dest.joinpath(*parts[strip:])
            if not out.resolve().is_relative_to(dest):
                raise AtlasError("The ZIP contains an unsafe path, so it was not unpacked.")
            try:
                out.parent.mkdir(parents=True, exist_ok=True)
                with z.open(i) as src:
                    data = src.read(MAX_FILE + 1)  # the declared size can lie
            except (zipfile.BadZipFile, NotImplementedError, EOFError, RuntimeError) as e:
                raise AtlasError("The ZIP is damaged or uses an unsupported format.") from e
            except OSError as e:
                raise AtlasError(f"Could not write {'/'.join(parts)[:120]}: {e.strerror}") from e
            if len(data) > MAX_FILE:
                continue
            total += len(data)
            if total > MAX_TOTAL:
                raise AtlasError("The ZIP unpacks to more than 2 GB of source code.")
            out.write_bytes(data)
            if n % 50 == 0:
                progress(round(100 * n / len(want)))
        return want[0][1][0] if strip else None


def folders(path=None):
    """Directories the user can pick from. Lists names only, never file contents."""
    if not path and os.name == "nt":
        import string
        drives = [f"{d}:\\" for d in string.ascii_uppercase if os.path.exists(f"{d}:\\")]
        home = str(Path.home())
        return {"path": "", "parent": None, "folders": [{"name": "Home", "path": home}, *({"name": d, "path": d} for d in drives)]}
    p = Path(path or Path.home()).expanduser()
    try:
        p = p.resolve()
        rows = [e for e in os.scandir(p) if e.is_dir(follow_symlinks=False) and not e.name.startswith((".", "$"))]
    except (OSError, ValueError) as e:
        raise AtlasError("That folder does not exist or cannot be opened.") from e
    parent = str(p.parent) if p.parent != p else ("" if os.name == "nt" else None)
    return {"path": str(p), "parent": parent, "folders": [{"name": e.name, "path": e.path} for e in sorted(rows, key=lambda e: e.name.lower())][:1000],
            "git": (p / ".git").exists()}


def remove_tree(path):
    """Delete a managed copy. Refuses anything outside the app's own folder."""
    path = Path(path)
    if not path.exists():
        return
    real = path.resolve()
    if path.is_symlink() or real.parent != CODEBASES.resolve():
        raise AtlasError("Refusing to delete files outside the app's own folder.")

    def unlock(fn, p, _):  # Git marks its objects read-only, which blocks deletion on Windows
        os.chmod(p, stat.S_IWRITE)
        fn(p)

    shutil.rmtree(real, onexc=unlock)


def describe(row):
    try:
        return json.loads(row or "{}")
    except ValueError:
        return {}

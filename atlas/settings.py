"""Model provider settings. Keys go to the operating system's credential store and are never returned by any function here
except `secret`, which only the model backends call."""
import json
import os
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

from .db import HOME, AtlasError

FILE = HOME / "settings.json"
KEY_FILE = HOME / "keys.json"  # only used when the system has no credential store
SERVICE = "codeatlas"


def _p(id, name, kind, base_url, key_url=None, needs_key=True, editable=False, local=False):
    return {"id": id, "name": name, "kind": kind, "base_url": base_url, "key_url": key_url, "needs_key": needs_key, "editable_base": editable, "local": local}


PROVIDERS = {p["id"]: p for p in [
    _p("openai", "OpenAI", "openai", "https://api.openai.com/v1", "https://platform.openai.com/api-keys"),
    _p("anthropic", "Anthropic", "anthropic", "https://api.anthropic.com", "https://console.anthropic.com/settings/keys"),
    _p("google", "Google Gemini", "openai", "https://generativelanguage.googleapis.com/v1beta/openai", "https://aistudio.google.com/apikey"),
    _p("mistral", "Mistral", "openai", "https://api.mistral.ai/v1", "https://console.mistral.ai/api-keys"),
    _p("groq", "Groq", "openai", "https://api.groq.com/openai/v1", "https://console.groq.com/keys"),
    _p("deepseek", "DeepSeek", "openai", "https://api.deepseek.com", "https://platform.deepseek.com/api_keys"),
    _p("xai", "xAI", "openai", "https://api.x.ai/v1", "https://console.x.ai"),
    _p("openrouter", "OpenRouter", "openai", "https://openrouter.ai/api/v1", "https://openrouter.ai/keys"),
    _p("ollama", "Ollama (this computer)", "ollama", "http://127.0.0.1:11434", needs_key=False, editable=True, local=True),
    _p("lmstudio", "LM Studio (this computer)", "openai", "http://127.0.0.1:1234/v1", needs_key=False, editable=True, local=True),
    _p("custom", "Custom (OpenAI-compatible)", "openai", "", needs_key=False, editable=True),
]}


@dataclass(frozen=True)
class Model:
    """Everything a backend needs to make a request. `key` is hidden from repr so it cannot reach a log by accident."""
    provider: str
    model: str
    base_url: str
    key: str | None = None

    def __repr__(self):
        return f"Model({self.provider}, {self.model}, {self.base_url})"

    @property
    def kind(self):
        return PROVIDERS[self.provider]["kind"]


def _read(path):
    try:
        return json.loads(path.read_text("utf8"))
    except (OSError, ValueError):
        return {}


def _write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf8") as f:
        json.dump(data, f, indent=1)
    os.replace(tmp, path)


def base_url(provider, given=None):
    """The address requests go to. Only self-hosted and custom providers may change it."""
    if provider not in PROVIDERS:
        raise AtlasError("Unknown provider.")
    p = PROVIDERS[provider]
    url = (given or "").strip().rstrip("/") if p["editable_base"] else ""
    url = url or p["base_url"]
    u = urlsplit(url)
    if u.scheme not in ("http", "https") or not u.hostname or u.username or u.query or u.fragment:
        raise AtlasError("Enter the base URL as https://host/path, without a user name or query.")
    if u.scheme == "http" and not p["local"] and u.hostname not in ("localhost", "127.0.0.1", "::1") and not _private(u.hostname):
        raise AtlasError("Use https:// for a server outside your network, so the key and code are encrypted.")
    return url


def _private(host):
    import ipaddress
    try:
        return ipaddress.ip_address(host).is_private
    except ValueError:
        return host.endswith((".local", ".internal", ".lan")) or "." not in host


def _account(provider, url):
    # Bound to the server it was entered for: changing the base URL never sends an old key to a new host.
    u = urlsplit(url)
    return f"{provider}@{u.scheme}://{u.netloc}"


def _store(account, key):
    try:
        import keyring
        if key is None:
            try:
                keyring.delete_password(SERVICE, account)
            except keyring.errors.PasswordDeleteError:
                pass
        else:
            keyring.set_password(SERVICE, account, key)
            return
    except Exception:  # no usable credential store (typical on servers): private file instead
        if key is not None:
            _write(KEY_FILE, {**_read(KEY_FILE), account: key})
            return
    if account in (old := _read(KEY_FILE)):
        old.pop(account)
        _write(KEY_FILE, old)


def secret(provider, url):
    account = _account(provider, url)
    try:
        import keyring
        if key := keyring.get_password(SERVICE, account):
            return key
    except Exception:
        pass
    return _read(KEY_FILE).get(account)


def resolve(provider, model, url=None, key=None):
    """Build a Model from form input, using the stored key when none was typed."""
    url = base_url(provider, url)
    key = (key or "").strip() or secret(provider, url)
    if key and (not key.isascii() or any(c.isspace() for c in key)):
        raise AtlasError("That API key contains spaces or unusual characters. Copy it again.")
    if PROVIDERS[provider]["needs_key"] and not key:
        raise AtlasError(f"Enter an API key for {PROVIDERS[provider]['name']}.")
    return Model(provider, (model or "").strip(), url, key)


def save(provider, model, url=None, key=None):
    m = resolve(provider, model, url, key)
    if not m.model:
        raise AtlasError("Choose a model.")
    if (key or "").strip():
        _store(_account(provider, m.base_url), m.key)
    s = _read(FILE)
    s["active"] = {"provider": provider, "model": m.model, "base_url": m.base_url}
    s.setdefault("base_urls", {})[provider] = m.base_url
    _write(FILE, s)
    return m


def forget_key(provider):
    _store(_account(provider, base_url(provider, _read(FILE).get("base_urls", {}).get(provider))), None)
    s = _read(FILE)
    if s.get("active", {}).get("provider") == provider and PROVIDERS[provider]["needs_key"]:
        s.pop("active")
        _write(FILE, s)


def active():
    """The configured model, or None. Environment variables win, for use in scripts."""
    env = os.environ
    if env.get("ATLAS_PROVIDER") and env.get("ATLAS_MODEL"):
        return resolve(env["ATLAS_PROVIDER"], env["ATLAS_MODEL"], env.get("ATLAS_BASE_URL"), env.get("ATLAS_API_KEY"))
    a = _read(FILE).get("active")
    if not a or a.get("provider") not in PROVIDERS:
        return None
    try:
        return resolve(a["provider"], a["model"], a["base_url"])
    except AtlasError:  # the key was removed outside the app
        return None


def public():
    """Settings for the UI: says whether a key exists, never what it is."""
    urls, m = _read(FILE).get("base_urls", {}), active()
    out = []
    for p in PROVIDERS.values():
        url = urls.get(p["id"]) or p["base_url"]
        out.append({**p, "base_url": url, "has_key": bool(url and secret(p["id"], url))})
    return {"active": {"provider": m.provider, "provider_name": PROVIDERS[m.provider]["name"], "model": m.model, "local": PROVIDERS[m.provider]["local"]} if m else None, "providers": out}

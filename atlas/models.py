"""Model backends behind one small interface: user(), results(), turn() -> (text, tool calls)."""
import json
import time

import httpx

from .db import AtlasError
from .settings import PROVIDERS
from .tools import SCHEMAS

TIMEOUT = httpx.Timeout(600, connect=10)
# Accept effort and server-side fallbacks; other Anthropic models reject the parameters.
TUNABLE = ("claude-opus-5", "claude-sonnet-5-5", "claude-sonnet-5-6", "claude-fable-5")


def clean_error(m, text):
    """Provider errors sometimes echo the key back. Never let it through."""
    text = " ".join(str(text).split())[:400]
    return text.replace(m.key, "[key]") if m.key else text


def explain(m, status, detail=""):
    name = PROVIDERS[m.provider]["name"]
    d = clean_error(m, detail)
    if status in (401, 403):
        return f"{name} rejected the API key." + (f" It said: {d}" if d and m.key is None else "")
    if status == 404:
        return f"{name} has no model called {m.model!r}, or the base URL is wrong."
    if status == 402 or "quota" in d.lower() or "credit" in d.lower():
        return f"{name} refused the request because of quota or billing: {d}"
    if status == 429:
        return f"{name} is rate limiting this key. Try again in a minute."
    if status >= 500:
        return f"{name} had a server error ({status}). Try again shortly."
    return f"{name} returned an error ({status}): {d}"


def _detail(body):
    try:
        j = json.loads(body)
        if isinstance(j, list) and j:
            j = j[0]
        e = j.get("error", j)
        return e.get("message") or json.dumps(e) if isinstance(e, dict) else str(e)
    except (ValueError, AttributeError):
        return body[:300]


def _unreachable(m, e):
    name = PROVIDERS[m.provider]["name"]
    if isinstance(e, httpx.TimeoutException) and not isinstance(e, httpx.ConnectTimeout):
        return AtlasError(f"{name} did not answer in time.")
    return AtlasError(f"Could not reach {name} at {m.base_url}." + (" Is it running?" if PROVIDERS[m.provider]["local"] else " Check the address and your connection."))


class Http:
    """Shared plumbing for the two HTTP backends."""

    def __init__(self, m, system, client=None):
        self.m, self.http = m, client or httpx.Client(timeout=TIMEOUT)
        self.messages = [{"role": "system", "content": system}]
        self.tools = [{"type": "function", "function": {"name": t["name"], "description": t["description"], "parameters": t["input_schema"]}} for t in SCHEMAS]

    def user(self, text):
        self.messages.append({"role": "user", "content": text})

    def _stream(self, path, body):
        headers = {"Authorization": f"Bearer {self.m.key}"} if self.m.key else {}
        try:
            with self.http.stream("POST", self.m.base_url + path, json=body, headers=headers) as r:
                if r.status_code != 200:
                    detail = _detail(r.read().decode("utf8", "replace"))
                    # Some local models cannot call tools. They can still answer from the evidence gathered up front.
                    if r.status_code == 400 and "tools" in body and "tool" in detail.lower():
                        self.tools = None
                    else:
                        raise AtlasError(explain(self.m, r.status_code, detail))
                else:
                    yield from (line for line in r.iter_lines() if line.strip())
                    return
        except httpx.HTTPError as e:
            raise _unreachable(self.m, e) from e
        body.pop("tools")
        body.pop("tool_choice", None)
        yield from self._stream(path, body)


class OpenAICompatible(Http):
    small = False

    def results(self, rs, note=None):
        self.messages += [{"role": "tool", "tool_call_id": i, "content": t} for i, _, t, _ in rs]
        if note:
            self.user(note)

    def turn(self, final=False, emit=lambda t: None):
        limit = "max_completion_tokens" if self.m.provider == "openai" else "max_tokens"
        body = {"model": self.m.model, "messages": self.messages, "stream": True, limit: 16000 if not PROVIDERS[self.m.provider]["local"] else 3000}
        if self.tools:
            body |= {"tools": self.tools, "tool_choice": "none" if final else "auto"}
        text, reasoning, calls, finish = "", "", {}, None
        for line in self._stream("/chat/completions", body):
            if not line.startswith("data:") or line[5:].strip() == "[DONE]":
                continue
            d = json.loads(line[5:])
            if d.get("error"):
                raise AtlasError(explain(self.m, 500 if not isinstance(d["error"], dict) else int(d["error"].get("code") or 500) if str(d["error"].get("code") or "").isdigit() else 400, _detail(line[5:])))
            for c in d.get("choices") or []:
                finish = c.get("finish_reason") or finish
                delta = c.get("delta") or {}
                if delta.get("content"):
                    text += delta["content"]
                    emit(delta["content"])
                reasoning += delta.get("reasoning_content") or ""
                for t in delta.get("tool_calls") or []:
                    # providers that send whole calls may omit the index
                    k = t["index"] if t.get("index") is not None else (len(calls) if t.get("id") or not calls else len(calls) - 1)
                    got = calls.setdefault(k, {"id": None, "type": "function", "function": {"name": "", "arguments": ""}})
                    got["id"] = t.get("id") or got["id"]
                    f = t.get("function") or {}
                    got["function"]["name"] += f.get("name") or ""
                    got["function"]["arguments"] += f.get("arguments") or ""
                    if t.get("extra_content"):  # Gemini thought signatures must be sent back unchanged
                        got["extra_content"] = t["extra_content"]
        if finish == "content_filter":
            raise AtlasError("The model's content filter blocked this answer.")
        if finish == "length":
            raise AtlasError("The answer was cut off at the model's output limit. Ask something narrower.")
        done = [calls[k] for k in sorted(calls)]
        for n, c in enumerate(done):
            c["id"] = c["id"] or f"call_{len(self.messages)}_{n}"
        msg = {"role": "assistant", "content": text or None}
        if done:
            msg["tool_calls"] = done
            if reasoning and self.m.provider == "deepseek":
                msg["reasoning_content"] = reasoning
        self.messages.append(msg if done or text else {"role": "assistant", "content": ""})
        return text, [(c["id"], c["function"]["name"], _args(c["function"]["arguments"])) for c in done]


def _args(s):
    try:
        return json.loads(s or "{}")
    except ValueError:
        return None  # Toolbox.call reports it to the model as invalid


class Ollama(Http):
    """The native API, because the OpenAI-compatible one cannot raise Ollama's small default context window."""
    small = True

    def results(self, rs, note=None):
        self.messages += [{"role": "tool", "tool_name": n, "content": t[:6000]} for _, n, t, _ in rs]
        if note:
            self.user(note)

    def turn(self, final=False, emit=lambda t: None):
        body = {"model": self.m.model, "stream": True, "messages": self.messages, "keep_alive": "15m", "options": {"num_ctx": 8192, "temperature": 0, "num_predict": 500}}
        if self.tools and not final:
            body["tools"] = self.tools
        text, calls = "", []
        for line in self._stream("/api/chat", body):
            d = json.loads(line)
            if d.get("error"):
                raise AtlasError(f"Ollama error: {clean_error(self.m, d['error'])}")
            msg = d.get("message") or {}
            if msg.get("content"):
                text += msg["content"]
                if not text.lstrip().startswith(("{", "```json", "<tool_call>")):
                    emit(msg["content"])
            calls += msg.get("tool_calls") or []
        self.messages.append({"role": "assistant", "content": text, **({"tool_calls": calls} if calls else {})})
        out = [(None, c["function"]["name"], c["function"]["arguments"]) for c in calls]
        return text, out or ([] if final else json_calls(text))


def json_calls(text):
    """Small models often write a tool call as JSON text instead of using the tool-call channel."""
    import re
    t = re.sub(r"^```\w*\s*|\s*```$|</?tool_call>", "", text.strip()).strip()
    out, dec = [], json.JSONDecoder()
    while t.startswith("{"):
        try:
            j, n = dec.raw_decode(t)
        except ValueError:
            break
        if isinstance(j.get("arguments"), dict) and any(s["name"] == j.get("name") for s in SCHEMAS):
            out.append((None, j["name"], j["arguments"]))
        t = t[n:].strip()
    return out


class Anthropic:
    small = False

    def __init__(self, m, system, client=None):
        import anthropic
        self.m, self.sdk, self.system, self.messages = m, anthropic, system, []
        self.client = client or anthropic.Anthropic(api_key=m.key, base_url=m.base_url)

    def user(self, text):
        self.messages.append({"role": "user", "content": text})

    def results(self, rs, note=None):
        content = [{"type": "tool_result", "tool_use_id": i, "content": t, "is_error": e} for i, _, t, e in rs]
        self.messages.append({"role": "user", "content": content + ([{"type": "text", "text": note}] if note else [])})

    def turn(self, final=False, emit=lambda t: None):
        extra = {"output_config": {"effort": "medium"}, "betas": ["server-side-fallback-2026-07-01"], "fallbacks": "default"} if self.m.model.startswith(TUNABLE) and self.m.model != "claude-sonnet-5" else {}
        with self.errors():
            with self.client.beta.messages.stream(model=self.m.model, max_tokens=16000, system=self.system, tools=SCHEMAS, messages=self.messages,
                                                  tool_choice={"type": "none" if final else "auto"}, cache_control={"type": "ephemeral"}, **extra) as s:
                for t in s.text_stream:
                    emit(t)
                r = s.get_final_message()
        self.messages.append({"role": "assistant", "content": r.content})
        if r.stop_reason == "refusal":
            raise AtlasError("The model declined to answer this question.")
        if r.stop_reason == "max_tokens":
            raise AtlasError("The answer was cut off at the model's output limit. Ask something narrower.")
        text = "".join(b.text for b in r.content if b.type == "text")
        return text, [(b.id, b.name, b.input) for b in r.content if b.type == "tool_use"] if r.stop_reason == "tool_use" else []

    def errors(self):
        from contextlib import contextmanager
        a, m = self.sdk, self.m

        @contextmanager
        def wrap():
            try:
                yield
            except a.APIStatusError as e:
                raise AtlasError(explain(m, e.status_code, e.message)) from e
            except a.APIConnectionError as e:
                raise AtlasError("Could not reach Anthropic. Check your connection.") from e
        return wrap()


def warm(m):
    """Ask Ollama to load the model, so that the first question does not wait for it."""
    if m.kind == "ollama":
        try:
            httpx.post(m.base_url + "/api/generate", json={"model": m.model, "keep_alive": "15m", "options": {"num_ctx": 8192}}, timeout=120)
        except httpx.HTTPError:
            pass


KINDS = {"openai": OpenAICompatible, "ollama": Ollama, "anthropic": Anthropic}


for _c in KINDS.values():  # a new, empty conversation with the same model
    _c.fresh = lambda self, system: type(self)(self.m, system)


def backend(m, system=None):
    from . import agent
    return KINDS[m.kind](m, system or (agent.LOCAL if KINDS[m.kind].small else agent.SYSTEM))


def available(m):
    """Model ids the provider offers, chat models first guess. Empty when the server has no list."""
    if m.kind == "anthropic":
        b = Anthropic(m, "")
        with b.errors():
            return [x.id for x in b.client.with_options(timeout=20, max_retries=1).models.list(limit=100).data]
    path = "/api/tags" if m.kind == "ollama" else "/models"
    try:
        r = httpx.get(m.base_url + path, headers={"Authorization": f"Bearer {m.key}"} if m.key else {}, timeout=15)
    except httpx.HTTPError as e:
        raise _unreachable(m, e) from e
    if r.status_code != 200:
        raise AtlasError(explain(m, r.status_code, _detail(r.text)) if r.status_code != 404 else f"Nothing that looks like a model server answered at {m.base_url}.")
    try:
        j = r.json()
        rows = j.get("models") if m.kind == "ollama" else j.get("data")
        ids = [x.get("name") if m.kind == "ollama" else x.get("id") for x in rows or []]
    except (ValueError, AttributeError) as e:
        raise AtlasError(f"The server at {m.base_url} did not return a model list.") from e
    skip = ("embed", "whisper", "tts", "dall-e", "image", "moderation", "audio", "realtime", "transcribe", "sora", "guard", "veo", "imagen")
    return sorted((i.removeprefix("models/") for i in ids if i and not any(s in i.lower() for s in skip)), key=str.lower)


def check(m):
    """Send one real request. Reports whether the model can call tools, which the agent relies on."""
    if not m.model:
        raise AtlasError("Choose a model.")
    b = backend(m, "You are a connection test.")
    b.user("Call the grep tool with the text 'hello'.")
    t = time.time()
    text, calls = b.turn()
    if not text.strip() and not calls:
        raise AtlasError("The model connected but returned an empty answer.")
    return {"ok": True, "ms": round((time.time() - t) * 1000), "tools": any(c[1] == "grep" for c in calls)}

"""Answers questions about structure straight from the call graph: no model, exact, and within milliseconds.

`answer` returns None when the question is not about structure; the caller then hands it to the model."""
import difflib
import re
from collections import deque

from .db import AtlasError
from .graph import FUNCS, GUESS, TYPES

NAME = r"[`\"'“]?([^`\"'“”?]+?)[`\"'”]?(?:\(\))?"
FN = r"(?:functions?|methods?|places?|callers?|things?|code|parts?|classes|files?)"
CALL = r"(?:calls?|uses?|invokes?|runs?|reach(?:es)?|depends? on|called by|used by|references?)"
END = r"\s*[?.!]*$"
RULES = [(k, re.compile("^" + p + END, re.I)) for k, p in [
    ("path", rf"(?:show |find |what is |what's |is there |trace )?(?:me )?(?:the |a |any )?(?:shortest |call )?(?:path|route|way|chain|connection|link)s?(?: of calls)? (?:from|between) {NAME} (?:to|and|->|→) {NAME}"),
    ("path", rf"(?:how )(?:does|do|is|can) {NAME} (?:reach|get to|lead to|end up (?:in|at)|connect(?:ed)? to|arrive at|(?:ever )?call) {NAME}"),
    ("path", rf"(?:does|can|is) {NAME} (?:ever |eventually |connected to )?(?:call|reach|lead to|use|connected to) {NAME}"),
    ("path", rf"from {NAME} to {NAME}"),
    ("path", rf"{NAME} ?(?:->|→) ?{NAME}"),
    ("count_out", rf"how many (?:other |different )?{FN} (?:does|do|are called by|are used by) {NAME}(?: call| use| run| invoke)?"),
    ("count_in", rf"how many (?:other |different )?{FN}?(?: of code)? ?(?:directly )?{CALL} {NAME}"),
    ("count_in", rf"how (?:many times|often) (?:is|do we call|does anything call) {NAME}(?: called| used)?"),
    ("count_in", rf"(?:how many|number of|count(?: the)?) callers (?:does|of|for) {NAME}(?: have)?"),
    ("count_place", r"how many (functions|methods|classes|files|lines)(?: and methods)? ?(?:are |does )?(?:there)? ?(?:in |inside |of )?(.*?)(?: have| contain)?"),
    ("tests", rf"(?:what|which|show|list)?(?: me)?(?: the)? ?tests? (?:for|of|cover(?:s|ing)?|call(?:s|ing)?|use|check(?:s)?|that (?:call|use|cover)) {NAME}"),
    ("tests", rf"(?:how|where) is {NAME} tested|is {NAME} tested"),
    ("impact", rf"what (?:could |would |might |can |will )?(?:break|be affected|change|be impacted|happens?|breaks|is affected)(?: if| when) (?:i |we |you )?(?:change|remove|delete|rename|edit|modify|touch) {NAME}"),
    ("impact", rf"(?:impact|effect|blast radius) of (?:changing |removing )?{NAME}"),
    ("impact", rf"(?:everything|what|who) (?:that )?(?:depends on|leads to|reaches) {NAME}"),
    ("callers", rf"(?:show |list |find )?(?:me )?(?:what|who|which {FN}|where|all|everything|every {FN}|{FN})(?: that| which)? ?(?:all |directly |else )?(?:calls?|uses?|invokes?|runs?|references?) {NAME}"),
    ("callers", rf"(?:show |list |find |who are )?(?:me )?(?:all )?(?:the )?(?:callers?|users?|usages?|uses) (?:of|for) {NAME}"),
    ("callers", rf"(?:where|by what|by whom) (?:is|are|do we use|do we call) {NAME}(?: being)?(?: called| used| invoked)?(?: from)?"),
    ("callers", rf"(?:what|who) is {NAME} (?:called|used|invoked) by"),
    ("callers", rf"{NAME} callers"),
    ("callees", rf"(?:what|which {FN})(?: {FN})?(?: does| do| can) {NAME} (?:call|use|invoke|run|depend on)"),
    ("callees", rf"(?:show |list )?(?:me )?(?:all )?(?:the )?(?:callees|calls) (?:of|from|made by|made in|in) {NAME}"),
    ("callees", rf"(?:what|which {FN}) (?:is|are) (?:called|used|invoked) (?:by|from|in) {NAME}"),
    ("callees", rf"{NAME} (?:callees|calls)"),
    ("trace", rf"(?:trace|follow)(?: everything)?(?: from)? {NAME}"),
    ("trace", rf"(?:show |what is )?(?:everything|what|all) (?:that )?{NAME} (?:sets in motion|triggers|leads to|starts|causes)"),
    ("unused", r"(?:show |list |find |what |which |are there )?(?:me )?(?:all |any )?(?:the )?(?:unused|dead|uncalled|never called)(?: functions?| methods?| code)?(?: are there| is there)?|(?:what|which functions?|functions?)(?: is| are| that are)? (?:never called|not called|unused|never used|nobody calls|nothing calls)"),
    ("top", r"(?:show |list |what (?:is|are) |which (?:is|are) )?(?:me )?(?:the )?(?:\d+ )?(most[- ](?:called|used|important|connected)|biggest|longest|largest)(?: functions?| methods?| ones)?(?: here)?"),
    ("top", r"which functions? (?:is|are) (?:the )?(most[- ](?:called|used|important|connected)|biggest|longest|called most|used most)(?: often)?"),
    ("starts", r"(?:show |list |what are |where (?:are|is) )?(?:me )?(?:all )?(?:the )?(?:starting points?|entry ?points?)|where does (?:it|this|the code|the program|execution) (?:start|begin)|where (?:do|should) i start"),
    ("map", r"(?:show |open )?(?:me )?(?:the )?(?:overview|map|whole codebase|everything|whole thing|all modules|modules)"),
    ("place", rf"(?:show |list |open |what(?:'s| is| are)? )(?:me )?(?:everything|all|all the|the)?(?: ?(?:functions?|methods?|code|contents?|calls?|things?))?(?: and methods)?(?: that (?:is|are))? ?(?:in|inside|of|from|defined in) {NAME}"),
    ("open", rf"(?:show|open|find|go to|jump to|locate|where is|where's|look at|see)(?: me)?(?: the)?(?: definition of| source of| code of| code for)? {NAME}(?: defined| implemented| declared)?"),
]]
FILLER = re.compile(r"^(?:the|a|an|our|my|function|method|class|module|file|folder|package|called|named)\s+", re.I)
TAIL = re.compile(r"\s+(?:function|method|class|module|file|folder|package|here|in this (?:codebase|project|repo(?:sitory)?)|please|directly)$", re.I)
SELF = {"it", "this", "that", "this function", "that function", "this one", "here", "this method", "selected function", "the selected function"}
ASKS = re.compile(r"^(?:how|why|what|when|where|who|which|explain|describe|does|do|is|are|can|could|should|would|tell|summari[sz]e|compare|walk|give|help|in what|if)\b", re.I)


def plural(n, one, many=None):
    return f"{n:,} {one if n == 1 else many or one + 's'}"


def tidy(s):
    s = s.strip().strip("`'\"“”").strip()
    while (t := TAIL.sub("", FILLER.sub("", s))) != s:
        s = t
    return s.removesuffix("()").strip("`'\"“” ")


class Query:
    def __init__(self, g, focus=None):
        self.g, self.focus, self.files = g, focus if focus is not None and 0 <= focus < len(g.N) else None, {}

    # --- names

    def place(self, s):
        """The file or folder a text names, or None."""
        s = s.replace("\\", "/").strip("/ ").lower()
        if not s:
            return None
        files = [f[0] for f in self.g.F]
        hit = [f for f in files if f.lower() == s] or [f for f in files if f.lower().endswith("/" + s)]
        if not hit and re.fullmatch(r"[\w.-]+", s) and "." not in s:
            hit = [f for f in files if f.split("/")[-1].split(".")[0].lower() == s]
        if hit:
            k = {f[0]: i for i, f in enumerate(self.g.F)}
            return min(hit, key=lambda f: (self.g.F[k[f]][3], self.g.side[k[f]], -self.g.size[k[f]], len(f)))
        folders = {f.rsplit("/", i)[0] for f in files for i in range(1, f.count("/") + 1)}
        hit = [d for d in folders if d.lower() == s] or [d for d in folders if d.lower().endswith("/" + s)]
        return min(hit, key=lambda d: (len(d), d)) if hit else None

    def functions(self, s):
        """Functions a text names, best first. `name in file` narrows it down."""
        g, where = self.g, None
        s = tidy(s)
        if s.lower() in SELF:
            return [self.focus] if self.focus is not None else []
        if m := re.fullmatch(r"(.+\.\w+):(\d+)", s):
            p = self.place(m[1])
            try:
                return [g.target(g.at(p, int(m[2]))["id"])] if p else []
            except AtlasError:
                return [i for i in g.in_file.get(p, ()) if g.N[i][2] == "file"]
        if m := re.fullmatch(r"(.+?) (?:in|from|of|@) (\S+)", s):
            if where := self.place(m[2]):
                s = tidy(m[1])
        s = s.replace("::", ".").replace("#", ".")
        low, flat = s.lower(), re.sub(r"[^a-z0-9]", "", s.lower())
        if not flat or len(s) > 120:
            return []
        keep, best = set(g.members_of(where)) if where else None, {}
        for i, n in enumerate(g.N):
            if n[2] == "file" or (keep is not None and n[3] not in keep):
                continue
            full = g.name(i)
            if full == s:
                r = 0
            elif full.endswith("." + s):
                r = 1
            elif full.lower() == low:
                r = 2
            elif full.lower().endswith("." + low):
                r = 3
            elif len(flat) > 3 and re.sub(r"[^a-z0-9]", "", full.lower()) == flat or len(flat) > 3 and re.sub(r"[^a-z0-9]", "", n[1].lower()) == flat:
                r = 4
            else:
                continue
            if r == 4 and g.test[i]:
                continue
            t = g.target(i)
            if n[2] not in FUNCS and t == i and not (g.inn[i] or g.out[i]) and n[2] not in ("class", "struct"):
                continue
            best[t] = min(best.get(t, 9), r)
        # an exact spelling wins; then real code over tests and examples; then what is used most
        return sorted(best, key=lambda i: (g.test[i], g.side[g.N[i][3]], best[i], -len([a for a in g.inn[i] if not g.test[a]]), -len(g.out[i]), i))

    def near(self, s, n=5):
        s, names = tidy(s).lower(), {}
        for i, x in enumerate(self.g.N):
            if x[2] in FUNCS and not self.g.test[i]:
                names.setdefault(x[1].lower(), i)
        got = [k for k in names if len(s) > 2 and s in k][:n] + difflib.get_close_matches(s.split(".")[-1], names, n, 0.7)
        return [self.g.name(names[k]) for k in dict.fromkeys(got)][:n]

    # --- answers

    def line(self, path, n):
        if path not in self.files:
            try:
                self.files[path] = self.g.source(path)
            except Exception:
                self.files[path] = []
        src = self.files[path]
        return src[n - 1].strip()[:200] if 0 < n <= len(src) else ""

    def ref(self, i, lines=None, kind="call", guess=False):
        n, path = self.g.N[i], self.g.F[self.g.N[i][3]][0]
        at = (lines or [n[4]])[:6]
        d = {"id": i, "name": self.g.name(i), "file": path, "line": at[0], "code": [[l, self.line(path, l)] for l in at[:3]], "lines": len(lines or [])}
        if self.g.test[i]:
            d["test"] = True
        if kind != "call":
            d["kind"] = kind
        if guess:
            d["guess"] = True
        return d

    def link_ref(self, show, a, b):
        kind, conf, lines = self.g.links[a, b]
        return self.ref(show, lines if show == a and kind != "implementation" else None, kind, conf < GUESS)

    def out(self, kind, title, text, ids=(), refs=(), focus=None, lit=None, layout="around", **extra):
        ids = list(dict.fromkeys(ids))
        part = extra.pop("part", None) or self.g.sub(ids)
        return {"type": "answer", "kind": kind, "title": title, "text": text, "part": part, "lit": list(lit if lit is not None else ids), "focus": focus, "layout": layout, "refs": list(refs)[:60], "more": max(0, len(refs) - 60), **extra}

    def also(self, found, ask):
        """Other functions with the same name, as questions that single them out."""
        g, out = self.g, []
        last = g.N[found[0]][1].lower()
        for i in [i for i in found[1:] if g.N[i][1].lower() == last and (not g.test[i] or g.test[found[0]])][:5]:
            name = g.name(i)
            same = sum(g.name(j) == name for j in found) > 1
            out.append({"name": name, "file": g.F[g.N[i][3]][0], "q": ask(f"{name} in {g.F[g.N[i][3]][0]}" if same else name)})
        return out

    def missing(self, s, q):
        near = self.near(s)
        return {"type": "none", "title": f"Nothing here is called {tidy(s)}", "text": "No function, class or file has that name." + (" Did you mean one of these?" if near else " Check the spelling, or ask it as a question."), "near": near, "next": [{"label": "Ask it as a question", "ask": q}]}

    def callers(self, found, count=False):
        g, i = self.g, found[0]
        sure, maybe = g.callers(i), g.callers(i, True)
        code, tests, name = [a for a in sure if not g.test[a]], [a for a in sure if g.test[a]], g.name(i)
        calls = [a for a in code if g.links[a, i][0] == "call"]
        passed = [a for a in code if g.links[a, i][0] == "callback"]
        iface = [a for a in code if g.links[a, i][0] == "implementation"]
        where = sum(len(g.links[a, i][2]) for a in calls)
        bits = []
        if calls:
            bits.append(f"**{plural(len(calls), 'function')}** {'calls' if len(calls) == 1 else 'call'} `{name}`" + (f", on {where} lines" if where != len(calls) else "") + ".")
        else:
            bits.append(f"**No function** outside the tests calls `{name}` directly.")
        if (i, i) in g.links:
            bits.append("It also calls itself.")
        if passed:
            bits.append(f"{plural(len(passed), 'function hands', 'functions hand')} it over to be called later.")
        if iface:
            bits.append(f"It may run through the interface {'method' if len(iface) == 1 else 'methods'} " + ", ".join(f"`{g.name(a)}`" for a in iface[:3]) + ".")
        if tests:
            bits.append(f"{plural(len(tests), 'test function')} {'uses' if len(tests) == 1 else 'use'} it{' too' if calls else ''}.")
        if maybe:
            bits.append(f"{plural(len(maybe), 'more possible caller')}, matched by name only.")
        if not sure and not maybe:
            bits.append("It may be called from outside this codebase" + (f": {g.entry[i]}." if i in g.entry else ", or in a way the code does not show."))
        order = code + maybe + tests
        show = (code + maybe or tests)[:36]
        r = self.out("callers", f"What calls {name}", " ".join(bits), [i, *show], [self.link_ref(a, a, i) for a in order], focus=i, also=self.also(found, lambda x: f"what calls {x}"), figure=len(calls) if count else None,
                     next=[{"label": f"What {g.N[i][1]} calls", "q": f"what does {name} call"}, {"label": "What could break if it changes", "q": f"impact of {name}"}])
        if not show:  # never a lone dot
            r["part"] = (a := g.around(i))
            r["lit"], r["text"] = [n["id"] for n in a["nodes"]], r["text"] + " The graph shows what is around it."
        elif len(show) < len(code) + len(maybe):
            r["text"] += f" The graph shows {len(show)} of them; all are listed here."
        return r

    def callees(self, found, count=False):
        g, i = self.g, found[0]
        name = g.name(i)
        rows = [b for b in g.out[i] if b != i]
        sure = [b for b in rows if g.links[i, b][1] >= GUESS]
        calls = [b for b in sure if g.links[i, b][0] == "call"]
        text = f"`{name}` calls **{plural(len(calls), 'function')}** of this codebase{', in this order' if len(calls) > 1 else ''}." if calls else f"`{name}` calls **no function** of this codebase."
        if len(sure) > len(calls):
            text += f" It reaches {len(sure) - len(calls)} more indirectly: handed over to be called later, or behind an interface."
        if len(rows) > len(sure):
            text += f" {plural(len(rows) - len(sure), 'more possible call')}, matched by name only."
        text += " Calls to the language's own or installed libraries are not counted."
        def ref(b):
            kind, conf, lines = g.links[i, b]
            d = self.ref(b, None, kind, conf < GUESS)
            path = g.F[g.N[i][3]][0]
            return {**d, "from": {"id": i, "file": path, "line": (lines or [0])[0]}, "code": [[l, self.line(path, l)] for l in lines[:2]] if kind != "implementation" else d["code"]}
        show = rows[:36]
        r = self.out("callees", f"What {name} calls", text, [i, *show], [ref(b) for b in rows], focus=i, also=self.also(found, lambda x: f"what does {x} call"), figure=len(calls) if count else None,
                     next=[{"label": f"What calls {g.N[i][1]}", "q": f"what calls {name}"}, {"label": "Follow everything it starts", "q": f"trace {name}"}])
        if not show:
            r["part"] = (a := g.around(i))
            r["lit"], r["text"] = [n["id"] for n in a["nodes"]], r["text"] + " The graph shows what is around it."
        return r

    def path(self, xs, ys):
        g = self.g
        def walk(x, targets, sure):
            prev, todo = {x: None}, deque([x])
            while todo:
                n = todo.popleft()
                for m in g.out[n]:
                    if m not in prev and not (sure and g.links[n, m][1] < GUESS) and (not g.test[m] or g.test[x]):
                        prev[m] = n
                        todo.append(m)
            return {t: trail(prev, t) for t in targets if t in prev and t != x}
        def trail(prev, t):
            out = []
            while t is not None:
                out.append(t)
                t = prev[t]
            return out[::-1]
        xs, ys = xs[:8], ys[:8]
        for sure in (True, False):
            for turned, (p, q) in enumerate(((xs, ys), (ys, xs))):
                best = None
                for a, x in enumerate(p):
                    for y, way in walk(x, q, sure).items():
                        rank = a + q.index(y) + (4 if g.test[x] or g.test[y] else 0)
                        if best is None or (rank, len(way)) < best[:2]:
                            best = (rank, len(way), way)
                if not best:
                    continue
                way = best[2]
                hops = list(zip(way, way[1:]))
                a, b = g.name(way[0]), g.name(way[-1])
                loose = [g.links[h][0] for h in hops if g.links[h][0] != "call"]
                text = (f"There is no way from `{b}` to `{a}`, but the calls run the other way: " if turned else "") + f"`{a}` reaches `{b}` in **{plural(len(hops), 'step')}**" + (", the shortest way." if len(hops) > 1 else ": it calls it directly.")
                if loose:
                    text += f" {plural(len(loose), 'step is', 'steps are')} not a direct call, but a function handed over or behind an interface, so it may run."
                if not sure:
                    text += " At least one step was matched by name only, so check it."
                refs = [self.link_ref(x, x, y) for x, y in hops] + [self.ref(way[-1])]
                near = list(way)
                return self.out("path", f"From {a} to {b}", text, near, refs, focus=way[0], lit=way, layout="flow", path=way, part={"nodes": [g.node(i) for i in way], "links": [g.link(x, y) for x, y in hops]},
                                next=[{"label": f"What calls {g.N[way[-1]][1]}", "q": f"what calls {b}"}, {"label": f"Everything {g.N[way[0]][1]} starts", "q": f"trace {a}"}])
        x, y = xs[0], ys[0]
        a, b = g.name(x), g.name(y)
        if x == y:
            return self.callers([x])
        # nothing connects them: show what comes closest, a function that leads to both
        def up(i):
            dist, todo = {i: 0}, deque([i])
            prev = {i: None}
            while todo:
                n = todo.popleft()
                for m in g.inn[n]:
                    if m not in dist and not g.test[m] and g.links[m, n][1] >= GUESS:
                        dist[m], prev[m] = dist[n] + 1, n
                        todo.append(m)
            return dist, prev
        (dx, px), (dy, py) = up(x), up(y)
        both = min((m for m in dx if m in dy), key=lambda m: dx[m] + dy[m], default=None)
        text = f"No chain of calls connects `{a}` and `{b}`, in either direction."
        if both is not None:
            way = lambda prev, m: [m, *way(prev, prev[m])] if prev[m] is not None else [m]
            ids = way(px, both) + way(py, both)
            return self.out("path", f"From {a} to {b}", text + f" They meet in `{g.name(both)}`, which leads to both.", ids, [self.ref(i) for i in dict.fromkeys(ids)], focus=both, layout="flow", next=[{"label": f"What calls {b}", "q": f"what calls {b}"}])
        ids = [x, *g.out[x][:5], *g.callers(x)[:5], y, *g.out[y][:5], *g.callers(y)[:5]]
        return self.out("path", f"From {a} to {b}", text + " They may still meet at run time in a way the code does not show. The graph shows what is around each.", ids, [self.ref(x), self.ref(y)], lit=ids, layout="flow",
                        next=[{"label": f"What calls {b}", "q": f"what calls {b}"}, {"label": f"What {a} calls", "q": f"what does {a} call"}])

    def impact(self, found):
        g, i = self.g, found[0]
        seen, todo, tests = {i: 0}, deque([i]), set()
        while todo:
            n = todo.popleft()
            for m in g.inn[n]:
                if g.links[m, n][1] < GUESS:
                    continue
                if g.test[m]:
                    tests.add(m)
                elif m not in seen:
                    seen[m] = seen[n] + 1
                    todo.append(m)
        name, all_ = g.name(i), [m for m in seen if m != i]
        direct = sum(d == 1 for d in seen.values())
        files = {g.F[g.N[m][3]][0] for m in all_}
        text = (f"**{plural(len(all_), 'function')}** in {plural(len(files), 'file')} can be affected by a change to `{name}`: {direct} {'uses' if direct == 1 else 'use'} it directly, {len(all_) - direct} through others." if all_ else f"Nothing outside the tests leads to `{name}`, so a change stays local.") + (f" {plural(len(tests), 'test function')} {'runs' if len(tests) == 1 else 'run'} it on the way, directly or not." if tests else "")
        show = sorted(all_, key=lambda m: (seen[m], -len(g.inn[m])))[:40]
        if len(show) < len(all_):
            text += f" The graph shows the {len(show)} closest."
        r = self.out("impact", f"What a change to {name} can affect", text, [i, *show], [self.ref(m) for m in sorted(all_, key=lambda m: seen[m])], focus=i, also=self.also(found, lambda x: f"impact of {x}"), next=[{"label": "Its tests", "q": f"tests for {name}"}])
        if not show:
            r["part"] = (a := g.around(i))
            r["lit"] = [n["id"] for n in a["nodes"]]
        return r

    def tests(self, found):
        g, i = self.g, found[0]
        rows, name = [a for a in g.callers(i) if g.test[a]], g.name(i)
        if not rows:
            r = self.impact(found)
            return {**r, "kind": "tests", "title": f"Tests for {name}", "text": f"**No test** calls `{name}` directly. " + r["text"]}
        return self.out("tests", f"Tests for {name}", f"**{plural(len(rows), 'test function')}** {'calls' if len(rows) == 1 else 'call'} `{name}` directly." + (f" The graph shows {36} of them." if len(rows) > 36 else ""), [i, *rows[:36]], [self.link_ref(a, a, i) for a in rows], focus=i, also=self.also(found, lambda x: f"tests for {x}"))

    def trace(self, found, cap=40):
        g, i = self.g, found[0]
        t, name = g.trace(i, cap), g.name(i)
        if len(t["nodes"]) == 1:
            r = self.callees(found)
            return {**r, "kind": "trace", "title": f"Everything {name} starts"}
        ids = [n["id"] for n in t["nodes"]]
        total = g._reach(i, 100000)
        return self.out("trace", f"Everything {name} starts", f"`{name}` leads to **{plural(total, 'function')}**" + (", up to five calls deep" if total > len(ids) else "") + (f". The graph shows the nearest {len(ids) - 1}; +3 means three more calls." if t["cut"] else "."),
                        ids, [self.ref(j) for j in ids], focus=i, part=t, layout="flow", also=self.also(found, lambda x: f"trace {x}"), next=[{"label": f"What calls {g.N[i][1]}", "q": f"what calls {name}"}])

    def in_place(self, place, what=None):
        g = self.g
        v = g.inside(place)
        ks = g.members_of(place)
        funcs, lines = v["total"], sum(g.F[k][2] for k in ks)
        ids = [i for k in ks for i in g.in_file[g.F[k][0]]]
        classes = sum(g.N[i][2] in TYPES for i in ids)
        fn = sum(g.size[k] for k in ks)
        figure = {"functions": fn, "methods": sum(g.N[i][2] == "method" for i in ids), "classes": classes, "files": len(ks), "lines": lines}.get(what)
        name = place.split("/")[-1] if len(ks) == 1 else place or "This codebase"
        text = f"`{name}` has **{plural(fn, 'function')}**" + (f" and methods, {plural(classes, 'class or type', 'classes and types')}" if classes else "") + (f" in {plural(len(ks), 'file')}" if len(ks) > 1 else "") + f", {plural(lines, 'line')}."
        if what == "methods":
            text = f"`{name}` has **{plural(figure, 'method')}** and {plural(fn - figure, 'plain function')}."
        elif figure is not None and what != "functions":
            text = f"`{name}` has **{plural(figure, {'classes': 'class or type', 'files': 'code file', 'lines': 'line'}[what], {'classes': 'classes and types'}.get(what))}**, with {plural(fn, 'function')}."
        if v["map"]:
            text += " The graph shows its parts. Click one to open it."
        elif len(v["nodes"]) < funcs:
            text += f" The graph shows the {len(v['nodes'])} most connected."
        rows = [i for i in ids if g.N[i][2] in FUNCS]
        return self.out("place", place.split("/")[-1] if place else "The whole codebase", text, [n["id"] for n in v["nodes"]], [] if v["map"] else [self.ref(i) for i in sorted(rows, key=lambda i: (g.N[i][3], g.N[i][4]))], part={"nodes": v["nodes"], "links": v["links"]}, layout="map" if v["map"] else "flow", place=place, figure=figure)

    def unused(self):
        g = self.g
        twins = {n[0].split("~")[0] for n in g.N if "~" in n[0]}  # defined twice, for example once per platform
        rows = [i for i, n in enumerate(g.N) if n[2] in FUNCS and not g.test[i] and not g.side[n[3]] and n[0].split("~")[0] not in twins and not [a for a in g.inn[i] if a != i] and i not in g.entry and not n[9] and not g.overrides(i) and not re.fullmatch(r"__\w+__|constructor|init|main|String|Error", n[1])
                and not (i in g.owner and g.N[g.owner[i]][2] in ("interface", "trait"))]
        text = (f"Nothing in this codebase calls **{plural(len(rows), 'function')}**." if rows else "**Every function** is called from somewhere.") + " Starting points, special methods, overriding methods and functions with decorators are left out. Code outside this codebase, or calls the code does not show, may still use them."
        rows.sort(key=lambda i: (bool(g.N[i][7]), g.N[i][3], g.N[i][4]))
        if not rows:
            return {"type": "none", "title": "Unused functions", "text": text, "near": [], "next": []}
        return self.out("unused", "Functions nothing calls", text + (" Private ones come first." if any(g.N[i][7] for i in rows) else ""), rows[:45], [self.ref(i) for i in rows], layout="flow", figure=len(rows))

    def top(self, what):
        g, big = self.g, re.search("big|long|larg", what, re.I)
        ids = [i for i, n in enumerate(g.N) if n[2] in FUNCS and not g.test[i] and not g.side[n[3]]]
        count = (lambda i: g.N[i][5] - g.N[i][4] + 1) if big else (lambda i: sum(not g.test[a] and a != i for a in g.inn[i]))
        ids = sorted(ids, key=lambda i: (-count(i), i))[:15]
        if not ids:
            return None
        refs = [{**self.ref(i), "note": plural(count(i), "line") if big else plural(count(i), "caller")} for i in ids]
        return self.out("top", "The longest functions" if big else "The most used functions", f"`{g.name(ids[0])}` comes first, with **{plural(count(ids[0]), 'line') if big else plural(count(ids[0]), 'caller')}**. Tests are not counted.", ids, refs, layout="flow")

    def starts(self):
        g = self.g
        s = g.start()
        ids = [n["id"] for n in s["nodes"]]
        e = g.order()
        return self.out("starts", "Starting points", f"**{plural(len(e), 'place')}** where this code starts: main functions, commands, routes and public functions. The graph shows the main ones and what they call.", ids, [{**self.ref(i), "note": g.entry[i]} for i in e], part={"nodes": s["nodes"], "links": s["links"]}, layout="flow")

    def map(self):
        g = self.g
        m = g.places()
        fn = sum(g.size)
        text = f"{plural(fn, 'function')} in {plural(sum(bool(s) for s in g.size), 'file')}. Arrows point from the part that calls to the part that is called. Click a part to open it."
        return self.out("map", "Overview", text, part=m, layout="map", place="")

    def function(self, found):
        g, i = self.g, found[0]
        a = g.around(i)
        return self.out("function", g.name(i), a["why"] or "", part=a, lit=[n["id"] for n in a["nodes"]], focus=i, also=self.also(found, lambda x: x))

    def answer(self, q):
        q = re.sub(r"\s+", " ", q.strip())
        q = re.sub(r"^(?:please |hey |ok(?:ay)?,? |can you |could you )+", "", q, flags=re.I)
        bare = tidy(q.rstrip("?.! "))
        if not bare:
            return None
        if self.place(bare) and ("." in bare or "/" in bare) and " " not in bare:
            return self.in_place(self.place(bare))
        if found := self.functions(bare):
            return self.function(found)
        for kind, rule in RULES:
            m = rule.match(q)
            if not m:
                continue
            args = [a for a in m.groups() if a]
            if kind in ("unused", "starts", "map"):
                return getattr(self, kind)()
            if kind == "top":
                return self.top(args[0])
            if kind == "count_place":
                what, where = m[1].lower(), tidy(m[2] or "")
                if not where or re.fullmatch(r"(?:this |the )?(?:whole )?(?:codebase|project|repo|repository|here|total|in total|it|altogether)?", where, re.I):
                    return self.in_place("", what)
                if p := self.place(where):
                    return self.in_place(p, what)
                continue
            if kind == "place":
                if p := self.place(tidy(args[0])):
                    return self.in_place(p)
                continue
            if kind == "open":
                if (p := self.place(tidy(args[0]))) and not self.functions(args[0]):
                    return self.in_place(p)
            if kind == "path":
                sides = [self.functions(a) for a in args[:2]]
                if all(sides):
                    return self.path(*sides)
                bad = args[0] if not sides[0] else args[1]
                if code_like(bad) and all(code_like(a) for a in args[:2]):
                    return self.missing(bad, q)
                continue
            found = self.functions(args[0])
            if not found:
                if tidy(args[0]).lower() in SELF:
                    return {"type": "none", "title": "Which function?", "text": "Click a function first, or write its name.", "near": [], "next": []}
                if p := self.place(args[0]) if kind in ("callers", "callees", "impact") else None:
                    return self.in_place(p)
                if code_like(args[0]):
                    return self.missing(args[0], q)
                continue
            if kind in ("count_in", "count_out"):
                return (self.callers if kind == "count_in" else self.callees)(found, True)
            return {"open": self.function}.get(kind, getattr(self, kind, None))(found)
        if p := self.place(bare):
            return self.in_place(p)
        if code_like(bare) and not ASKS.match(q):
            return self.missing(bare, q)
        return None


def code_like(s):
    return " " not in tidy(s)


def suggest(g, text, limit=8):
    """While typing: functions and files for the last words. After a command such as `what calls`, the rest of the command is kept."""
    text = text.strip()
    lead, last = "", text
    if m := re.match(r"^(.*\b(?:calls?|uses?|call|from|to|of|for|in|does|trace|show|open|changing?|find|explain)\s+)(\S*)$", text, re.I):
        lead, last = m[1], m[2]
    last = last.strip("`'\"")
    if len(last) < 2 or " " in last and not lead and len(last.split()) > 3:
        return []
    out, seen, low = [], set(), last.lower()
    files = not lead or re.search(r"\b(in|show|open|of|from)\s+$", lead, re.I)
    for n in g.search(last, limit):
        if n["name"] not in seen or not lead:
            seen.add(n["name"])
            out.append({"kind": "function", "id": n["id"], "name": n["name"], "file": n["file"], "line": n["line"], "q": lead + n["name"] if lead else None, **({"test": True} if n.get("test") else {})})
    if files:
        hits = sorted((f for k, f in enumerate(g.F) if low in f[0].split("/")[-1].lower() and g.size[k]), key=lambda f: (f[3], not f[0].split("/")[-1].lower().startswith(low), len(f[0])))[:3]
        rows = [{"kind": "file", "name": f[0].split("/")[-1], "file": f[0], "q": "show everything in " + f[0]} for f in hits]
        out = rows + out if "." in last else out[:limit - len(rows)] + rows
    return out[:limit]


def ideas(g):
    """A few questions that make sense for this very codebase."""
    q = Query(g)
    used = sorted((i for i, n in enumerate(g.N) if n[2] in FUNCS and not g.test[i] and not g.side[n[3]] and len(n[1]) > 2), key=lambda i: -sum(not g.test[a] for a in g.inn[i]))[:12]
    out = []
    if used:
        out.append(f"what calls {g.name(used[0])}")
    for s in g.order()[:12]:
        far = next((w for u in used if u != s and (w := g.path(s, u)) and w["path"] and not w["reversed"] and len(w["path"]) in (3, 4, 5)), None)
        if far and g.N[s][2] in FUNCS:
            a, b = g.name(far["path"][0]), g.name(far["path"][-1])
            if q.functions(a)[:1] == [far["path"][0]]:
                out.append(f"path from {a} to {b}")
                break
    big = max((k for k, f in enumerate(g.F) if not f[3] and not g.side[k]), key=lambda k: (g.size[k] if g.size[k] <= 60 else 0) * (0.3 if g.F[k][0].split("/")[-1].startswith("_") else 1), default=None)
    if big is not None and g.size[big]:
        out.append(f"show everything in {g.F[big][0].split('/')[-1]}")
    main = next((i for i in g.order() if g.N[i][2] in FUNCS and len(g.out[i]) > 1), used[0] if used else None)
    if main is not None:
        out.append(f"How does {g.name(main)} work?")
    return out

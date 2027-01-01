import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { ArrowLeft, ArrowRight, Box as Cube, FolderTree, Keyboard, Map as MapIcon, Maximize, Minus, Plus, Play, Square } from "lucide-react"
import { useTheme } from "next-themes"
import { useLocation, useNavigate } from "react-router-dom"
import { toast } from "sonner"

import { type Entry, AnswerPanel, describe } from "@/components/answer"
import { AskBar } from "@/components/ask-bar"
import { Problem } from "@/components/common"
import { Files } from "@/components/files"
import { type FnPanel, FunctionPanel, LinesPanel } from "@/components/fn-panel"
import { Breadcrumb, BreadcrumbEllipsis, BreadcrumbItem, BreadcrumbList, BreadcrumbSeparator } from "@/components/ui/breadcrumb"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { SidebarTrigger } from "@/components/ui/sidebar"
import { Spinner } from "@/components/ui/spinner"
import { type Around, type ApiError, type Direct, type GLink, type GNode, type GraphPart, type Missing, type Place, ApiError as Failure, ask as askModel, at, get, post } from "@/lib/api"
import { type Engine, type VLink, type VNode, createEngine, webgl } from "@/lib/engine"
import type { Layout } from "@/lib/layout"
import { labels, shorten } from "@/lib/path"
import { useStore } from "@/lib/state"
import { cn } from "@/lib/utils"

// Distinguishable with the common colour-vision deficiencies. Further modules share grey, and the legend says so.
const DARK = ["#56b4e9", "#e69f00", "#2fbf8f", "#cc79a7", "#f0e442", "#e8743b", "#8f9bff", "#9fd356"]
const LIGHT = ["#0072b2", "#b87700", "#00795a", "#a8477d", "#857700", "#c04a00", "#4b55c9", "#4e7d12"]
// Measured without a graphics card: beyond these, turning the graph is no longer smooth.
const CAP = { "3d": 220, "2d": 450 }
const key = (l: { source: number; target: number }) => l.source + ">" + l.target
const vkey = (l: VLink) => l.from + ">" + l.to

type PanelState = FnPanel | { kind: "answer"; id: number } | { kind: "lines"; path: string; start: number; end: number }
/** One step of the exploration: what is on the graph, what is lit, and what is open beside it. */
type View = {
  title: string; url: string; minor?: boolean // a small change, such as expanding: back undoes it, the trail does not list it
  nodes: GNode[]; links: GLink[]; rest?: { nodes: GNode[]; links: GLink[] }
  layout: Layout["kind"]; lit: number[] | null; path?: number[]; focus: number | null; centre?: number | null // whose callers stand left and calls right
  panel: PanelState | null; answer?: number; place?: string; map?: boolean; status: string
  grown?: boolean // the user opened more calls, so nothing is left out on a small screen
}
/** A phone has room for about a dozen readable names above the panel. The panel lists everything. */
function small(v: View): GNode[] {
  const most = v.panel ? 12 : 24
  if (!phone() || v.map || v.grown || v.nodes.length <= most + 1) return v.nodes
  if (v.layout !== "around" || v.centre == null) return v.nodes.slice(0, most)
  const into = new Set(v.links.filter((l) => l.target === v.centre).map((l) => l.source)), others = v.nodes.filter((n) => n.id !== v.centre)
  const a = others.filter((n) => into.has(n.id)), b = others.filter((n) => !into.has(n.id)), half = Math.floor((most - 1) / 2)
  const first = a.slice(0, Math.max(half, most - 1 - b.length))
  return [...v.nodes.filter((n) => n.id === v.centre), ...first, ...b.slice(0, most - 1 - first.length)]
}

const useWide = () => useSyncExternalStore((f) => { const m = matchMedia("(min-width: 1024px)"); m.addEventListener("change", f); return () => m.removeEventListener("change", f) }, () => matchMedia("(min-width: 1024px)").matches)
const same = (a: string, b: string) => new URLSearchParams(a).toString() === new URLSearchParams(b).toString()
const phone = () => window.innerWidth < 640
const sides = () => (phone() ? "Callers above, calls below" : "Callers on the left, calls on the right")
const count = (n: number, one: string, many = one + "s") => `${n.toLocaleString()} ${n === 1 ? one : many}`

export default function GraphPage({ repo }: { repo: string }) {
  const { resolvedTheme } = useTheme(), dark = resolvedTheme === "dark"
  const { settings } = useStore()
  const wide = useWide()
  const gl = useMemo(webgl, [])
  const [mode, setMode] = useState<"3d" | "2d">(() => (gl && localStorage.getItem("graph-mode") !== "2d" ? "3d" : "2d"))
  const box = useRef<HTMLDivElement>(null), mini = useRef<HTMLCanvasElement>(null), input = useRef<HTMLInputElement>(null)
  const engine = useRef<Engine | null>(null)
  const nodes = useRef(new Map<number, VNode>()), links = useRef(new Map<string, VLink>())
  const lit = useRef<{ ids: Set<number>; keys: Set<string>; focus: number | null }>({ ids: new Set(), keys: new Set(), focus: null })
  const past = useRef<View[]>([]), now = useRef(-1)
  const [, tick] = useState(0)
  const redraw = () => tick((n) => n + 1)
  const view = past.current[now.current] as View | undefined
  const answers = useRef<Entry[]>([])
  const stop = useRef<AbortController | null>(null)
  const [hover, setHover] = useState<VNode | null>(null)
  const [picking, setPicking] = useState<{ id: number; name: string } | null>(null) // first end of "path to"
  const pick = useRef(picking)
  pick.current = picking
  const [only, setOnly] = useState<string | null>(null)
  const [error, setError] = useState<ApiError | null>(null)
  const [busy, setBusy] = useState(0)
  const [files, setFiles] = useState(false), [keys, setKeys] = useState(false)
  const colour = useRef(new Map<string, number>()), group = useRef<(n: GNode) => string>((n) => n.module)
  const [legend, setLegend] = useState<[string, number][]>([])
  const location = useLocation(), navigate = useNavigate()

  // --- drawing

  const look = useCallback(() => {
    const palette = dark ? DARK : LIGHT, grey = dark ? "#8b8f94" : "#767b80", bg = dark ? "#0a0a0a" : "#ffffff"
    const dimNode = dark ? "#2a2d30" : "#dfe2e5", dimLink = dark ? "#1d1f21" : "#eceef0"
    return {
      background: bg, text: dark ? "#f4f4f5" : "#18181b", faint: dark ? "#9ca3af" : "#6b7280", dim: dark ? "#62666c" : "#a5a9ae",
      node: (n: VNode) => (n.rest || (lit.current.ids.size && !lit.current.ids.has(n.id)) ? dimNode : palette[colour.current.get(group.current(n)) ?? 99] ?? grey),
      link: (l: VLink) => {
        if (l.rest) return dimLink
        if (lit.current.ids.size) { if (!lit.current.keys.has(vkey(l))) return dimLink; if (l.from === lit.current.focus) return dark ? "#56b4e9" : "#0072b2"; if (l.to === lit.current.focus) return dark ? "#2fbf8f" : "#00795a" }
        if (l.side) return l.guess ? (dark ? "#4f3319" : "#ecd3bb") : dark ? "#33373c" : "#d3d7db"
        return l.guess ? (dark ? "#c87425" : "#c9772b") : l.kind === "call" ? (dark ? "#9da3ab" : "#7d838a") : dark ? "#8f7cc9" : "#8a74cc"
      },
    }
  }, [dark])

  /** What stands out: the answer, or one function with what touches it. Everything else fades. */
  const light = useCallback((v: View | undefined, over?: number | null) => {
    const ids = new Set<number>(), ks = new Set<string>(), one = over ?? (v && !v.lit ? v.focus : null)
    if (one !== null && one !== undefined) { ids.add(one); for (const l of links.current.values()) if (l.from === one || l.to === one) { ids.add(l.from); ids.add(l.to); ks.add(vkey(l)) } }
    else if (v?.path) v.path.forEach((n, i, p) => { ids.add(n); if (i) { ks.add(p[i - 1] + ">" + n); ks.add(n + ">" + p[i - 1]) } })
    else if (v?.lit) { v.lit.forEach((n) => ids.add(n)); for (const l of links.current.values()) if (ids.has(l.from) && ids.has(l.to)) ks.add(vkey(l)) }
    lit.current = { ids, keys: ks, focus: one ?? v?.focus ?? null }
    engine.current?.restyle()
  }, [])

  /** Puts a view on the screen. Functions that stay glide to their new place. */
  const paint = useCallback((v: View) => {
    const old = nodes.current, N = new Map<number, VNode>(), L = new Map<string, VLink>()
    const list = small(v).slice(0, CAP[mode]), have = new Set(list.map((n) => n.id))
    const from = v.focus !== null ? old.get(v.focus) : undefined
    const add = (n: GNode, rest: boolean) => { const o = old.get(n.id), same = o && (o.place ?? "") === (n.place ?? ""); N.set(n.id, { ...n, added: 0, rest, ...(rest && same && { tx: o.tx, ty: o.ty, side: o.side }), ...(same && o.x !== undefined ? { x: o.x, y: o.y, z: o.z ?? 0 } : from?.x !== undefined && !rest ? { x: from.x, y: from.y, z: from.z ?? 0 } : {}) }) }
    for (const n of list) add(n, false)
    // ids of parts are only unique within one map
    const rest = phone() ? undefined : v.rest, clash = list.some((n) => n.place !== undefined)
    for (const n of rest?.nodes ?? []) if (!have.has(n.id) && !(clash && n.place !== undefined)) add(n, true)
    for (const l of [...v.links, ...(rest?.links ?? [])]) { const a = N.get(l.source), b = N.get(l.target); if (a && b && !L.has(key(l))) L.set(key(l), { ...l, from: l.source, to: l.target, rest: a.rest || b.rest }) }

    // colours: by folder on the map, by module in a graph, by file when it all is one module
    const mine = [...N.values()].filter((n) => !n.rest)
    const modules = new Set(mine.map((n) => n.module))
    group.current = mine.some((n) => n.place !== undefined) ? (n) => (n.alone ? n.file.slice(0, Math.max(0, n.file.lastIndexOf("/"))) || "(root)" : n.file.split("/").slice(0, 2).join("/")) : modules.size < 2 ? (n) => n.file : (n) => n.module
    const sizes = new Map<string, number>()
    for (const n of mine) sizes.set(group.current(n), (sizes.get(group.current(n)) ?? 0) + 1)
    const top = [...sizes].sort((a, b) => b[1] - a[1])
    for (const [m] of top) if (!colour.current.has(m)) { const used = new Set([...colour.current].filter(([x]) => sizes.has(x)).map(([, c]) => c)); const free = DARK.findIndex((_, i) => !used.has(i)); if (free >= 0) colour.current.set(m, free) }
    setLegend(top)

    // Same name in several places, such as main: say which one.
    const places = mine.filter((n) => n.place !== undefined), short = labels(places.map((n) => n.name))
    for (const n of places) { n.label = short.get(n.name); n.sub = count(n.functions!, "function") }
    const same = new Map<string, number>()
    for (const n of mine) same.set(n.name, (same.get(n.name) ?? 0) + 1)
    const where = labels([...new Set(mine.map((n) => n.file))])
    for (const n of mine) if (n.place === undefined && same.get(n.name)! > 1) n.label = `${n.name} (${where.get(n.file)})`

    nodes.current = N; links.current = L
    setOnly(null)
    light(v)
    engine.current?.set([...N.values()], [...L.values()], { kind: v.layout, focus: v.centre })
    engine.current?.frame(v.path ?? v.lit ?? (v.focus !== null ? [...lit.current.ids] : undefined))
  }, [light, mode])

  // --- steps: every one can be undone with Back, in the page or in the browser

  const turn = useRef(0)
  const open = useCallback((v: View, how: "push" | "replace" = "push") => {
    turn.current++
    setError(null); setPicking(null)
    const first = now.current < 0
    if (how === "push" && !first) { past.current = [...past.current.slice(0, now.current + 1), v]; now.current++ } else if (first) { past.current = [v]; now.current = 0 } else past.current[now.current] = v
    navigate({ search: v.url }, { state: { v: now.current }, replace: first || how === "replace" })
    paint(v); redraw()
  }, [navigate, paint])
  /** Changes the current step without adding one. */
  const amend = useCallback((change: Partial<View>, again = false) => { const v = { ...past.current[now.current], ...change }; past.current[now.current] = v; if (again) paint(v); else light(v); redraw() }, [light, paint])
  const jump = useCallback((i: number) => {
    const v = past.current[i], by = i - now.current
    if (!v || !by) return
    turn.current++; now.current = i; setPicking(null); paint(v); redraw() // at once; the address follows
    navigate(by)
  }, [navigate, paint])

  /** Loads something. The newest step wins: `late` says that something else was asked, clicked or gone back to since. */
  const attempt = useCallback(async (f: (late: () => boolean) => Promise<void>) => {
    const mine = ++turn.current, late = () => mine !== turn.current
    setBusy((b) => b + 1)
    try { await f(late) } catch (e) { if (!late()) { if (now.current < 0) setError(e as ApiError); else toast.error((e as Error).message) } }
    setBusy((b) => b - 1)
  }, [])
  /** The current picture, to stay in the background of the next. */
  const behind = () => { const v = past.current[now.current]; return v && v.nodes.length ? { nodes: v.nodes.slice(0, 70), links: v.links } : undefined }

  const openPlace = useCallback((place: string) => attempt(async (late) => {
    const r = await get<Place>(at(repo, "graph/place", { path: place, room: phone() ? 12 : 26 }))
    if (late()) return
    const name = place.split("/").pop()!, more = /^\*\d+$/.test(name)
    open({
      title: !place ? "Overview" : more ? "More parts" : name, url: place ? "?in=" + encodeURIComponent(place) : "", nodes: r.nodes, links: r.links, layout: r.map ? "map" : "flow", lit: null, focus: null, panel: null, place, map: r.map,
      status: r.map ? `${count(r.total, "function")} in ${count(r.files, "file")}. Arrows point to what is called; calls from tests are left out. Click a part to open it.` : r.nodes.length < r.total ? `The ${r.nodes.length} most connected of ${count(r.total, "function")}` : count(r.total, "function"),
    })
  }), [attempt, open, repo])

  const select = useCallback((id: number, line?: number, note?: string) => {
    const v = past.current[now.current], n = nodes.current.get(id)
    if (!v || !n) return
    if (v.panel?.kind === "function" && v.panel.id === id) return amend({ panel: { ...v.panel, line, note }, focus: id, lit: null })
    open({ ...v, title: n.name, url: `?fn=${encodeURIComponent(`${n.file}:${n.line}`)}`, minor: false, focus: id, lit: null, path: undefined, panel: { kind: "function", id, line, note }})
  }, [amend, open])

  const around = useCallback(async (late: () => boolean, id: number, near?: number, line?: number, also?: FnPanel["also"]) => {
    const r = await get<Around>(at(repo, "graph/around", { id, keep: near ?? -1 }))
    if (late()) return
    const n = r.nodes.find((x) => x.id === id)!
    open({ title: n.name, url: `?fn=${encodeURIComponent(`${n.file}:${n.line}`)}`, nodes: r.nodes, links: r.links, rest: behind(), layout: "around", centre: id, lit: r.why ? r.nodes.map((x) => x.id) : null, focus: id, panel: { kind: "function", id, line, also }, answer: past.current[now.current]?.answer, status: r.why ?? sides() })
  }, [open, repo])
  /** Flies to a function: within the picture when it is there, otherwise to a new one around it. */
  const goTo = useCallback((id: number, line?: number, near?: number) => {
    const n = nodes.current.get(id)
    if (n && !n.rest) select(id, line)
    else void attempt((late) => around(late, id, near, line))
  }, [around, attempt, select])

  const openLines = useCallback((path: string, start: number, end: number) => { const v = past.current[now.current]; open({ ...v, title: path.split("/").pop()!, minor: true, panel: { kind: "lines", path, start, end } }) }, [open])

  // --- questions

  const askWritten = useCallback(async (q: string) => {
    stop.current?.abort()
    const id = answers.current.length, ctl = (stop.current = new AbortController())
    const history = answers.current.filter((e) => e.answer).slice(-4).map((e) => ({ question: e.q, answer: e.answer!.answer.slice(0, 20000) }))
    const again = answers.current.some((e) => e.q === q && e.answer)
    answers.current.push({ q, status: "working", note: "Looking for the code" })
    const back = behind(), cur = past.current[now.current]
    open({ ...cur, title: q, url: "?q=" + encodeURIComponent(q), minor: false, panel: { kind: "answer", id }, answer: id, lit: cur.lit ?? [], focus: null, path: undefined })
    const edit = (f: (e: Entry) => Partial<Entry>) => { answers.current[id] = { ...answers.current[id], ...f(answers.current[id]) }; redraw() }
    /** The functions of this answer, when its step is still the one on screen or anywhere in the history. */
    const place = (part: GraphPart, on: number[], status: string) => {
      if (!part.nodes.length) return
      past.current.forEach((v, i) => {
        if (v.answer !== id || v.panel?.kind !== "answer") return
        const had = new Set(v.rest ? v.nodes.map((n) => n.id) : []), fresh = !v.rest || part.nodes.some((n) => !had.has(n.id))
        const both = v.rest ? { nodes: [...v.nodes, ...part.nodes.filter((n) => !had.has(n.id))], links: [...v.links, ...part.links] } : part
        const next: View = { ...v, ...both, rest: v.rest ?? back ?? { nodes: [], links: [] }, layout: "flow", lit: on, map: false, place: undefined, status }
        past.current[i] = next
        if (i === now.current) { if (fresh) paint(next); else light(next) }
      })
      redraw()
    }
    const start = performance.now()
    try {
      let ended = false
      await askModel(repo, { question: q, history, fresh: again }, ctl.signal, (ev) => {
        if (ev.type === "tool") edit(() => ({ note: describe(ev), text: "" }))
        else if (ev.type === "relevant") { edit(() => ({ relevant: ev.items, note: ev.items.length ? "Found the code. Writing the answer" : "Writing the answer", seconds: (performance.now() - start) / 1000 })); place(ev.part, ev.lit, "The code that matches the question, and what it calls") }
        else if (ev.type === "thinking") edit((e) => ({ note: e.relevant?.length ? "Found the code. Writing the answer" : "Thinking", text: "" }))
        else if (ev.type === "checking") edit(() => ({ note: "Checking the answer against the code" }))
        else if (ev.type === "repair") edit(() => ({ note: "Correcting the answer", text: "" }))
        else if (ev.type === "text") edit((e) => ({ text: (e.text ?? "") + ev.text }))
        else if (ev.type === "error") { ended = true; edit(() => ({ status: "failed", error: ev.error, code: ev.code })) }
        else { ended = true; edit(() => ({ status: "done", answer: ev, text: "" })); if (ev.lit.length) place(ev.part, ev.lit, "The code this answer came from") }
      })
      if (!ended) edit(() => ({ status: "failed", error: "The connection closed before the answer was complete." }))
    } catch (e) {
      if ((e as Error).name === "AbortError") edit(() => ({ status: "stopped" }))
      else edit(() => ({ status: "failed", error: e instanceof Failure ? e.message : "The connection was lost. Try again." }))
    }
  }, [light, open, paint, repo])

  const ask = useCallback((q: string, model = false) => {
    const first = pick.current
    if (first) q = `path from ${nodes.current.get(first.id)?.file ?? ""}:${nodes.current.get(first.id)?.line ?? ""} to ${q}`
    setPicking(null)
    if (model) return void askWritten(q)
    return attempt(async (late) => {
      const v = past.current[now.current], focus = v?.focus ?? null
      const r = await post<Direct | Missing | { type: "ask" }>(at(repo, "graph/query"), { q, focus })
      if (late()) return
      if (r.type === "ask") { if (now.current < 0) await openPlace(""); return void askWritten(q) }
      const url = "?q=" + encodeURIComponent(q)
      if (r.type === "answer" && r.kind === "function") {
        const n = r.part.nodes.find((x) => x.id === r.focus)!
        return open({ title: n.name, url, nodes: r.part.nodes, links: r.part.links, rest: behind(), layout: "around", centre: r.focus, lit: r.text ? r.lit : null, focus: r.focus, panel: { kind: "function", id: r.focus!, also: r.also }, answer: v?.answer, status: r.text || sides() })
      }
      if (now.current < 0 && r.type === "none") await openPlace("")
      const id = answers.current.push({ q, direct: r }) - 1
      if (r.type === "none") return open({ ...past.current[now.current], title: q, url, panel: { kind: "answer", id }, answer: id })
      open({ title: r.title, url, nodes: r.part.nodes, links: r.part.links, rest: r.layout === "map" ? undefined : behind(), layout: r.layout, centre: r.focus, lit: r.layout === "map" || r.kind === "place" ? null : r.lit, path: r.path, focus: r.layout === "around" ? r.focus : null, panel: r.kind === "map" ? null : { kind: "answer", id }, answer: id, place: r.place, map: r.layout === "map", status: r.kind === "path" && r.path ? `${count(r.path.length - 1, "step")}, ${phone() ? "from top to bottom" : "from left to right"}` : r.layout === "around" ? sides() : "" })
    })
  }, [askWritten, attempt, open, openPlace, repo])

  // --- opening and closing calls

  /** The same picture, now about this function; the panel follows when it shows a function. */
  const about = (v: View, id: number): Partial<View> => ({ minor: v.panel?.kind !== "function" || v.panel.id === id, focus: id, lit: null, path: undefined, ...(v.panel?.kind === "function" && v.panel.id !== id && { title: nodes.current.get(id)?.name ?? v.title, panel: { kind: "function", id } }) })
  const expand = useCallback((id: number, way: "out" | "in") => attempt(async (late) => {
    const v = past.current[now.current], r = await post<GraphPart & { left: number }>(at(repo, "graph/expand"), { id, way, have: v.nodes.filter((n) => n.place === undefined && nodes.current.has(n.id)).map((n) => n.id) })
    if (late()) return
    const have = new Set(v.nodes.filter((n) => nodes.current.has(n.id)).map((n) => n.id)), seen = new Set(v.links.map(key)), fresh = r.nodes.filter((n) => !have.has(n.id))
    if (!fresh.length) { const name = nodes.current.get(id)?.name; return void toast(way === "out" ? `Every function ${name} calls is already shown.` : `Every caller of ${name} is already shown.`) }
    open({ ...v, ...about(v, id), grown: true, nodes: [...v.nodes.filter((n) => nodes.current.has(n.id)), ...fresh], links: [...v.links, ...r.links.filter((l) => !seen.has(key(l)))], status: r.left ? `${r.left} more are listed in the panel` : v.status })
  }), [attempt, open, repo])

  const collapse = useCallback((id: number) => {
    const v = past.current[now.current], out = new Map<number, number[]>()
    for (const l of v.links) if (l.source !== l.target) out.set(l.source, [...(out.get(l.source) ?? []), l.target])
    const walk = (from: number[], skip: number | null) => { const seen = new Set(from); for (const todo = [...from]; todo.length;) { const a = todo.pop()!; if (a !== skip) for (const b of out.get(a) ?? []) if (!seen.has(b)) { seen.add(b); todo.push(b) } } return seen }
    const below = walk([id], null)
    const keep = walk([...v.nodes.filter((n) => !below.has(n.id)).map((n) => n.id), id], id) // what something else still leads to
    const left = v.nodes.filter((n) => keep.has(n.id))
    if (left.length === v.nodes.length || left.length < 2) return void toast(left.length < 2 ? "Only this function would be left, so its calls stay." : "Other functions shown here also call these, so they stay.")
    open({ ...v, ...about(v, id), nodes: left, links: v.links.filter((l) => keep.has(l.source) && keep.has(l.target) && l.source !== id) })
  }, [open])

  const up = useCallback(() => {
    const v = past.current[now.current], f = v?.focus !== null ? nodes.current.get(v?.focus ?? -1) : undefined
    const file = f?.file ?? (v && !v.map && v.place ? undefined : v?.nodes[0]?.file)
    void openPlace(v?.place ? v.place.replace(/\/?[^/]*$/, "") : file && v && !v.map && new Set(v.nodes.map((n) => n.file)).size === 1 ? file.replace(/\/?[^/]*$/, "") : "")
  }, [openPlace])

  // --- the engine; rebuilt only when switching between 3D and 2D

  const act = useRef({ select, expand, collapse, openPlace, ask, goTo, up, amend })
  act.current = { select, expand, collapse, openPlace, ask, goTo, up, amend }
  const barred = useRef(wide)
  barred.current = wide
  useEffect(() => {
    let dead = false, made: Engine | null = null, later: ReturnType<typeof setTimeout> | undefined
    createEngine(box.current!, {
      mode, look: look(), mini: mini.current,
      inset: (w) => (barred.current && document.querySelector("[data-hint]") ? { t: 56, b: 196, l: 26, r: 26 } : !barred.current ? { t: 44, b: w < 640 ? 14 : 60, l: 12, r: w < 640 ? 54 : 14 } : w < 896 ? { t: 56, b: 168, l: 22, r: 22 } : { t: 56, b: 112, l: 26, r: 26 }),
      rank: (n) => (n.rest ? -1 : n.place !== undefined ? 50 + n.functions! / 1e6 : lit.current.ids.size ? (lit.current.focus === n.id ? 900 : lit.current.ids.has(n.id) ? 100 + Math.min(n.callers, 9) / 10 : -0.5) : n.entry ? 10 + Math.min(n.calls, 9) : Math.min(n.callers, 9) / 10),
      onHover: (n) => { setHover(n); const v = past.current[now.current]; if (!v?.lit && !n?.rest) light(v, n && n.place === undefined ? n.id : undefined) },
      onClick: (n) => {
        if (n.place !== undefined) return void act.current.openPlace(n.place)
        if (pick.current !== null) return void act.current.ask(`${n.file}:${n.line}`)
        clearTimeout(later); later = setTimeout(() => act.current.goTo(n.id), 260) // opening the panel moves the graph, so wait for a second click
      },
      onDouble: (n) => { clearTimeout(later); if (n.place === undefined) void act.current.expand(n.id, "out") },
      onToggle: (n, more) => { clearTimeout(later); if (more) void act.current.expand(n.id, "out"); else act.current.collapse(n.id) },
      onLink: (l) => { if (!l.rest && !l.weight) act.current.select(l.from, l.lines[0], `${nodes.current.get(l.from)?.name} ${l.kind === "call" ? "calls" : l.kind === "callback" ? "hands over" : "may run"} ${nodes.current.get(l.to)?.name}`) },
      onBackground: () => { const v = past.current[now.current]; if (v?.panel?.kind === "function" && !v.lit) act.current.amend({ panel: null, focus: null }) },
      onZoomPast: (way, n) => { if (way === "in") void act.current.openPlace(n!.place!); else if (past.current[now.current]?.place !== "") act.current.up() },
    }).then((e) => {
      if (dead) return e.destroy()
      made = engine.current = e
      nodes.current = new Map() // both engines write into the nodes, so they are made anew
      if (past.current[now.current]) paint(past.current[now.current])
    }, (e) => { console.error(e); if (!dead && mode === "3d") { toast("3D could not start here, so this is the 2D view."); setMode("2d") } })
    return () => { dead = true; clearTimeout(later); engine.current = null; made?.destroy() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, repo])
  useEffect(() => { engine.current?.restyle(look()) }, [look])

  // --- the address: each step has one, so that Back works and a link opens the same view

  const load = useCallback(() => {
    const p = new URLSearchParams(window.location.search)
    const fn = p.get("fn"), q = p.get("q")
    if (fn) return void ask(fn)
    if (q) return void ask(q)
    void openPlace(p.get("in") ?? "")
  }, [ask, openPlace])
  useEffect(() => {
    const v = (location.state as { v?: number } | null)?.v
    if (v !== undefined && past.current[v] && same(past.current[v].url, location.search)) { if (v !== now.current) { turn.current++; now.current = v; setPicking(null); paint(past.current[v]); redraw() } return }
    if (v !== undefined || now.current < 0) { past.current = []; now.current = -1 }
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key])
  useEffect(() => () => stop.current?.abort(), [])
  // Load a local model as soon as the page opens, so that the first answer starts sooner.
  const local = settings?.active?.local
  useEffect(() => { if (local) post("/settings/warm").catch(() => {}) }, [local])

  const close = useCallback(() => { const v = past.current[now.current]; if (v?.panel) amend({ panel: null, ...(v.panel.kind === "function" ? { focus: null } : {}) }, phone()) }, [amend])
  const swap = () => { const m = mode === "3d" ? "2d" : "3d"; localStorage.setItem("graph-mode", m); setMode(m) }

  /** Arrow keys walk along the calls. */
  const step = useCallback((k: string) => {
    const v = past.current[now.current], all = [...nodes.current.values()].filter((n) => !n.rest && n.place === undefined), cur = v && v.focus !== null ? nodes.current.get(v.focus) : undefined
    if (!all.length) return
    if (!cur) return select(all[0].id)
    const near = (list: VNode[]) => list.sort((a, b) => Math.abs(a.ty! - cur.ty!) - Math.abs(b.ty! - cur.ty!))[0]
    const along = (out: boolean) => [...links.current.values()].filter((l) => !l.rest && l.from !== l.to && (out ? l.from : l.to) === cur.id).map((l) => nodes.current.get(out ? l.to : l.from)!)
    const to = k === "ArrowRight" ? near(along(true)) : k === "ArrowLeft" ? near(along(false)) : all.filter((n) => (k === "ArrowDown" ? n.ty! > cur.ty! + 1 : n.ty! < cur.ty! - 1)).sort((a, b) => Math.hypot((a.tx! - cur.tx!) * 1.5, a.ty! - cur.ty!) - Math.hypot((b.tx! - cur.tx!) * 1.5, b.ty! - cur.ty!))[0]
    if (to) select(to.id)
    else if (k === "ArrowRight" && cur.more) void expand(cur.id, "out")
    else if (k === "ArrowLeft") void expand(cur.id, "in")
  }, [expand, select])
  useEffect(() => {
    const press = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement, typing = t.matches?.("input, textarea, [contenteditable]")
      if ((e.ctrlKey || e.metaKey) && e.key === "k") { e.preventDefault(); return input.current?.focus() }
      if (typing || e.ctrlKey || e.metaKey || e.altKey || document.querySelector("[role=dialog],[role=alertdialog],[role=menu]")) return
      const f = past.current[now.current]?.focus ?? null, n = f !== null ? nodes.current.get(f) : undefined
      const run: Record<string, () => void> = {
        "/": () => input.current?.focus(), Escape: () => (pick.current ? setPicking(null) : close()), "[": () => jump(now.current - 1), "]": () => jump(now.current + 1), Backspace: () => jump(now.current - 1),
        o: () => void openPlace(""), s: () => void ask("starting points"), u: up, f: () => engine.current?.fit(), l: () => setFiles(true), "?": () => setKeys(true), "+": () => engine.current?.zoom(1.4), "=": () => engine.current?.zoom(1.4), "-": () => engine.current?.zoom(1 / 1.4),
        e: () => { if (n) { if (n.more) void expand(n.id, "out"); else collapse(n.id) } }, c: () => { if (n) void expand(n.id, "in") },
      }
      if (e.key.startsWith("Arrow") && !t.closest?.("aside, pre, [role=tab]")) { e.preventDefault(); return step(e.key) }
      if (run[e.key]) { e.preventDefault(); run[e.key]() }
    }
    window.addEventListener("keydown", press)
    return () => window.removeEventListener("keydown", press)
  }, [ask, close, collapse, expand, jump, openPlace, step, up])

  const filter = (m: string) => {
    const on = only === m ? null : m
    setOnly(on)
    if (on === null) return light(past.current[now.current])
    const ids = new Set([...nodes.current.values()].filter((n) => !n.rest && group.current(n) === on).map((n) => n.id))
    lit.current = { ids, keys: new Set([...links.current.values()].filter((l) => ids.has(l.from) && ids.has(l.to)).map(vkey)), focus: null }
    engine.current?.restyle()
  }

  // --- the page

  const p = view?.panel, entry = p?.kind === "answer" ? answers.current[p.id] : undefined
  const back = view?.answer !== undefined && p?.kind !== "answer" ? (() => { for (let i = now.current; i >= 0; i--) { const x = past.current[i].panel; if (x?.kind === "answer" && x.id === view.answer) return () => jump(i) } })() : undefined
  const names = useMemo(() => labels(legend.map(([m]) => m)), [legend])
  const bar = <AskBar repo={repo} input={input} busy={busy > 0} picking={picking?.name ?? null} cancel={() => setPicking(null)} ask={(q) => void ask(q)} go={(s) => (picking ? void ask(`${s.file}:${s.line}`) : void attempt((late) => around(late, s.id!)))} />
  const ghost = "bg-background"
  return (
    <>
      <header className="flex h-14 shrink-0 items-center gap-1.5 border-b px-3">
        <SidebarTrigger />
        <Button size="icon" variant="ghost" aria-label="Back" title="Back ( [ )" disabled={now.current < 1} onClick={() => jump(now.current - 1)}><ArrowLeft /></Button>
        <Button size="icon" variant="ghost" aria-label="Forward" title="Forward ( ] )" disabled={now.current >= past.current.length - 1} onClick={() => jump(now.current + 1)}><ArrowRight /></Button>
        <Trail repo={repo} past={past.current} now={now.current} jump={jump} />
        <div className="ml-auto flex items-center gap-1.5">
          <Button variant="outline" aria-label="Overview" title="The whole codebase ( o )" onClick={() => void openPlace("")}><MapIcon /><span className="max-md:hidden">Overview</span></Button>
          <Button variant="outline" aria-label="Starting points" title="Where the code starts ( s )" className="max-sm:hidden" onClick={() => void ask("starting points")}><Play /><span className="max-xl:hidden">Starting points</span></Button>
          <Popover open={files} onOpenChange={setFiles}>
            <PopoverTrigger asChild><Button variant="outline" aria-label="Files" title="Files and folders ( l )"><FolderTree /><span className="max-md:hidden">Files</span></Button></PopoverTrigger>
            <PopoverContent align="end" className="w-96 max-w-[calc(100vw-1.5rem)] gap-0 p-0"><Files repo={repo} here={view?.place || undefined} open={(x) => { setFiles(false); void openPlace(x) }} /></PopoverContent>
          </Popover>
          <Button size="icon" variant="ghost" className="max-sm:hidden" aria-label="Keyboard shortcuts" title="Keyboard shortcuts ( ? )" onClick={() => setKeys(true)}><Keyboard /></Button>
        </div>
      </header>
      <main className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
        <div className="@container relative min-h-0 min-w-0 flex-1 overflow-hidden" data-graph={mode}>
          <div ref={box} className="absolute inset-0 touch-none" role="application" aria-label="Graph of the code. Arrow keys walk along the calls, / goes to the question bar." />
          {error && <div className="absolute inset-0 grid place-items-center p-4"><div className="max-w-md"><Problem title="Could not load the graph" retry={() => { setError(null); load() }}>{error.message}</Problem></div></div>}
          {!error && !view && <div className="absolute inset-0 grid place-items-center"><Spinner /></div>}
          <div className="pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between gap-4 px-4 pt-3 text-xs text-muted-foreground">
            <p data-status className="line-clamp-2 max-w-[60ch] bg-background/80">{hover ? <><span className="text-foreground">{hover.label ?? hover.name}</span> · {hover.place !== undefined ? `${count(hover.functions!, "function")} in ${count(hover.files!, "file")}, ${count(hover.calls, "call")} out, ${hover.callers.toLocaleString()} in` : `${shorten(hover.file)}:${hover.line} · calls ${hover.calls}, called by ${hover.callers}`}</> : <>{view?.status}{view && phone() && small(view).length < view.nodes.length && `${view.status ? ". " : ""}Showing ${small(view).length} of ${view.nodes.length}`}</>}</p>
            {legend.length > 1 && (
              <ul className="pointer-events-auto flex max-w-[50%] flex-wrap justify-end gap-x-1 max-sm:hidden" aria-label="Colours. Click one to show only its functions.">
                {legend.filter(([m]) => colour.current.has(m)).slice(0, 6).map(([m]) => <li key={m}><button type="button" aria-pressed={only === m} title={`Show only ${m}`} className={cn("flex max-w-44 items-center gap-1.5 rounded px-1.5 py-0.5 hover:bg-accent", only === m && "bg-accent text-foreground", only && only !== m && "opacity-50")} onClick={() => filter(m)}><span className="size-2 shrink-0 rounded-full" style={{ background: (dark ? DARK : LIGHT)[colour.current.get(m)!] }} /><span className="truncate">{names.get(m)}</span></button></li>)}
                {legend.length > 6 && <li className="px-1.5 py-0.5">{legend.length - 6} more</li>}
              </ul>
            )}
          </div>
          <canvas ref={mini} data-mini aria-hidden className={cn("absolute left-3 h-20 w-36 cursor-crosshair touch-none rounded-md border bg-background/90", wide ? "bottom-18 @min-[56rem]:bottom-3" : "bottom-3 max-sm:hidden")} />
          <div className={cn("absolute right-3 flex gap-1", wide ? "bottom-18 @min-[56rem]:bottom-3" : "bottom-3 max-sm:flex-col")}>
            <Button size="icon" variant="outline" className={ghost} aria-label="Zoom in" title="Zoom in ( + )" onClick={() => engine.current?.zoom(1.4)}><Plus /></Button>
            <Button size="icon" variant="outline" className={ghost} aria-label="Zoom out" title="Zoom out ( - )" onClick={() => engine.current?.zoom(1 / 1.4)}><Minus /></Button>
            <Button size="icon" variant="outline" className={ghost} aria-label="Fit to screen" title="Fit to screen ( f )" onClick={() => engine.current?.fit()}><Maximize /></Button>
            <Button size="icon" variant="outline" className={cn(ghost, "max-sm:hidden")} disabled={!gl} aria-label={mode === "3d" ? "Switch to 2D" : gl ? "Switch to 3D" : "3D needs WebGL, which this browser does not offer"} title={mode === "3d" ? "Switch to 2D" : gl ? "Switch to 3D" : "3D needs WebGL, which this browser does not offer"} onClick={swap}>{mode === "3d" ? <Square /> : <Cube />}</Button>
          </div>
          {wide && <div className="absolute bottom-3 left-1/2 w-[min(36rem,calc(100%-1.5rem))] -translate-x-1/2">{bar}</div>}
        </div>
        {p && (
          <aside key={p.kind === "function" ? "f" + p.id : p.kind === "answer" ? "a" + p.id : p.path + p.start} aria-label={p.kind === "function" ? "Function" : p.kind === "answer" ? "Answer" : "Code"} className={cn("flex h-[46svh] shrink-0 flex-col border-t bg-background lg:h-auto lg:border-t-0 lg:border-l", p.kind === "answer" ? "lg:w-[25rem]" : "lg:w-[30rem] xl:w-[34rem]")}>
            {p.kind === "function" ? <FunctionPanel repo={repo} panel={p} close={close} back={back} go={(id) => goTo(id, undefined, p.id)} ask={(q) => void ask(q)} show={(w) => void expand(p.id, w)} startPath={() => { const n = nodes.current.get(p.id)!; setPicking({ id: p.id, name: n.name }); input.current?.focus() }} line={(l) => amend({ panel: { ...p, line: l } })} />
              : p.kind === "lines" ? <LinesPanel repo={repo} path={p.path} start={p.start} end={p.end} close={close} back={back} />
              : entry && <AnswerPanel e={entry} close={close} ask={(q, m) => void ask(q, m)} go={(id, l) => goTo(id, l)} lines={openLines} stop={() => stop.current?.abort()} />}
          </aside>
        )}
        {!wide && <div className="border-t p-2">{bar}</div>}
      </main>
      <Keys open={keys} set={setKeys} />
    </>
  )
}

/** The steps taken so far. Any of them can be returned to. */
function Trail({ repo, past, now, jump }: { repo: string; past: View[]; now: number; jump: (i: number) => void }) {
  const steps = past.slice(0, now + 1).map((v, i) => [v, i] as const).filter(([v], i) => !v.minor || i === 0)
  const show = steps.slice(-3), hidden = steps.slice(0, -3)
  return (
    <Breadcrumb aria-label="Steps taken" className="min-w-0">
      <BreadcrumbList className="flex-nowrap gap-1 sm:gap-1.5">
        <BreadcrumbItem className="max-lg:hidden"><span className="max-w-40 truncate font-medium text-foreground">{repo}</span></BreadcrumbItem>
        {hidden.length > 0 && <><BreadcrumbSeparator className="max-lg:hidden" /><BreadcrumbItem className="max-sm:hidden"><DropdownMenu><DropdownMenuTrigger aria-label="Earlier steps"><BreadcrumbEllipsis className="size-5" /></DropdownMenuTrigger><DropdownMenuContent align="start" className="max-h-80 w-72">{hidden.map(([v, i]) => <DropdownMenuItem key={i} onSelect={() => jump(i)}><span className="truncate">{v.title}</span></DropdownMenuItem>)}</DropdownMenuContent></DropdownMenu></BreadcrumbItem></>}
        {show.map(([v, i], k) => (
          <Fragment key={i}>
            <BreadcrumbSeparator className={cn(k === 0 && !hidden.length && "max-lg:hidden", k < show.length - 1 && "max-sm:hidden", k === show.length - 1 && "max-sm:hidden")} />
            <BreadcrumbItem className={cn("min-w-0", k < show.length - 1 && "max-md:hidden")}><button type="button" aria-current={k === show.length - 1 ? "page" : undefined} title={v.title} className={cn("max-w-44 truncate rounded px-1 py-0.5 hover:bg-accent", k === show.length - 1 && "max-w-64 text-foreground")} onClick={() => jump(i)}>{v.title}</button></BreadcrumbItem>
          </Fragment>
        ))}
      </BreadcrumbList>
    </Breadcrumb>
  )
}

const KEYS: [string, string][] = [["/", "Find or ask"], ["[  ]", "Back, forward"], ["← →", "Go to a caller, to a call"], ["↑ ↓", "Go to the function above, below"], ["e", "Show or hide the calls of the selected function"], ["c", "Show its callers"], ["o", "Overview"], ["u", "One level up"], ["s", "Starting points"], ["l", "Files"], ["f", "Fit to screen"], ["+ −", "Zoom"], ["Esc", "Close the panel"]]
const Keys = ({ open, set }: { open: boolean; set: (o: boolean) => void }) => (
  <Dialog open={open} onOpenChange={set}>
    <DialogContent className="sm:max-w-md">
      <DialogHeader><DialogTitle>Getting around</DialogTitle><DialogDescription>Click a function to read it. + shows its hidden calls, − hides them. Zoom far out for the overview, far into a part to open it.</DialogDescription></DialogHeader>
      <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-2 text-sm">{KEYS.map(([k, v]) => <Fragment key={k}><dt><kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-xs whitespace-nowrap">{k}</kbd></dt><dd>{v}</dd></Fragment>)}</dl>
      <p className="text-xs text-muted-foreground">Orange lines were matched by name only, so they are possible calls. Violet lines are functions handed over, or reached through an interface.</p>
    </DialogContent>
  </Dialog>
)

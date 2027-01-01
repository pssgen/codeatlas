import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Box as Cube, ListTree, Maximize, Minus, Plus, RotateCcw, Route, Search, Square, Waypoints, X } from "lucide-react"
import { useTheme } from "next-themes"
import { useSearchParams } from "react-router-dom"
import { toast } from "sonner"

import { CallCode } from "@/components/call-code"
import { Problem } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { type ApiError, type Call, type EntryGroup, type FnDetail, type GLink, type GNode, type GraphPart, type GraphPath, type GraphStart, at, get, post } from "@/lib/api"
import { type Engine, type VLink, type VNode, createEngine, webgl } from "@/lib/engine"
import { labels, shorten } from "@/lib/path"
import { useLoad } from "@/lib/state"
import { cn } from "@/lib/utils"

// Distinguishable with the common colour-vision deficiencies. Further modules share grey, and the legend says so.
const DARK = ["#56b4e9", "#e69f00", "#2fbf8f", "#cc79a7", "#f0e442", "#e8743b", "#8f9bff", "#9fd356"]
const LIGHT = ["#0072b2", "#b87700", "#00795a", "#a8477d", "#857700", "#c04a00", "#4b55c9", "#4e7d12"]
// Measured without a graphics card: beyond these, turning the graph is no longer smooth.
const CAP = { "3d": 220, "2d": 450 }
const key = (l: { from: number; to: number }) => l.from + ">" + l.to

type Panel = { id: number; line?: number; note?: string }

export default function GraphPage({ repo }: { repo: string }) {
  const { resolvedTheme } = useTheme()
  const dark = resolvedTheme === "dark"
  const gl = useMemo(webgl, [])
  const [mode, setMode] = useState<"3d" | "2d">(() => (gl && localStorage.getItem("graph-mode") !== "2d" ? "3d" : "2d"))
  const box = useRef<HTMLDivElement>(null)
  const engine = useRef<Engine | null>(null)
  const nodes = useRef(new Map<number, VNode>())
  const links = useRef(new Map<string, VLink>())
  const lit = useRef<{ ids: Set<number>; keys: Set<string>; focus: number | null }>({ ids: new Set(), keys: new Set(), focus: null })
  const age = useRef(0)
  const [panel, setPanel] = useState<Panel | null>(null)
  const chosen = useRef<number | null>(null)
  const [hover, setHover] = useState<VNode | null>(null)
  const [picking, setPicking] = useState<number | null>(null) // first end of "path to"
  const pick = useRef<number | null>(null)
  const [total, setTotal] = useState<GraphStart["total"] | null>(null)
  const [view, setView] = useState("Starting points and what they call")
  const [error, setError] = useState<ApiError | null>(null)
  const [busy, setBusy] = useState(true)
  const [modules, setModules] = useState<[string, number][]>([])
  const colour = useRef(new Map<string, number>())
  const [params, setParams] = useSearchParams()

  const look = useCallback(() => {
    const palette = dark ? DARK : LIGHT, grey = dark ? "#8b8f94" : "#767b80", bg = dark ? "#0a0a0a" : "#ffffff"
    const dimNode = dark ? "#2a2d30" : "#dfe2e5", dimLink = dark ? "#1d1f21" : "#eceef0"
    return {
      background: bg, text: dark ? "#f4f4f5" : "#18181b", faint: dark ? "#9ca3af" : "#6b7280",
      node: (n: VNode) => {
        if (lit.current.ids.size && !lit.current.ids.has(n.id)) return dimNode
        return palette[colour.current.get(n.module) ?? 99] ?? grey
      },
      link: (l: VLink) => {
        if (lit.current.keys.size || lit.current.ids.size) { if (!lit.current.keys.has(key(l))) return dimLink; if (l.from === lit.current.focus) return dark ? "#56b4e9" : "#0072b2"; if (l.to === lit.current.focus) return dark ? "#2fbf8f" : "#00795a" }
        if (l.side) return l.guess ? (dark ? "#4f3319" : "#ecd3bb") : dark ? "#33373c" : "#d3d7db"
        return l.guess ? (dark ? "#c87425" : "#c9772b") : l.kind === "call" ? (dark ? "#9da3ab" : "#7d838a") : dark ? "#8f7cc9" : "#8a74cc"
      },
    }
  }, [dark])

  /** Highlight one function with its direct callers and callees, or the current path. */
  const light = useCallback((id: number | null, path?: number[]) => {
    const ids = new Set<number>(), keys = new Set<string>()
    if (path) path.forEach((n, i) => { ids.add(n); if (i) { keys.add(path[i - 1] + ">" + n); keys.add(n + ">" + path[i - 1]) } })
    else if (id !== null) { ids.add(id); for (const l of links.current.values()) if (l.from === id || l.to === id) { ids.add(l.from); ids.add(l.to); keys.add(key(l)) } }
    lit.current = { ids, keys, focus: path ? null : id }
    engine.current?.restyle()
  }, [])

  /** Put nodes on screen: together with what is there, or instead of it. */
  const show = useCallback((part: { nodes: GNode[]; links: GLink[] }, how: "add" | "replace", near?: number) => {
    const t = ++age.current, N = nodes.current, L = links.current
    if (how === "replace") { N.clear(); L.clear() }
    const from = near !== undefined ? N.get(near) : undefined
    for (const n of part.nodes) {
      const old = N.get(n.id)
      if (old) { old.added = t; continue }
      N.set(n.id, { ...n, added: t, ...(from?.x !== undefined && { x: from.x, y: from.y, z: from.z ?? 0 }) })
    }
    for (const l of part.links) if (N.has(l.source) && N.has(l.target)) { const v = { ...l, from: l.source, to: l.target }; if (!L.has(key(v))) L.set(key(v), v) }
    const over = N.size - CAP[mode]
    if (over > 0) {
      const keep = new Set([near, chosen.current])
      const gone = [...N.values()].filter((n) => n.added < t && !keep.has(n.id)).sort((a, b) => a.added - b.added || Number(!!a.entry) - Number(!!b.entry)).slice(0, over)
      for (const n of gone) N.delete(n.id)
      for (const [k, l] of L) if (!N.has(l.from) || !N.has(l.to)) L.delete(k)
      if (gone.length) toast(`Hid ${gone.length} older functions to keep the graph smooth.`)
    }
    const count = new Map<string, number>()
    for (const n of N.values()) count.set(n.module, (count.get(n.module) ?? 0) + 1)
    const top = [...count].sort((a, b) => b[1] - a[1])
    for (const [m] of top) if (!colour.current.has(m)) { const used = new Set([...colour.current].filter(([x]) => count.has(x)).map(([, c]) => c)); const free = DARK.findIndex((_, i) => !used.has(i)); if (free >= 0) colour.current.set(m, free) }
    setModules(top)
    // Same name in several places, such as main: say which one.
    const same = new Map<string, number>()
    for (const n of N.values()) same.set(n.name, (same.get(n.name) ?? 0) + 1)
    const short = labels(top.map(([m]) => m)), files = labels([...new Set([...N.values()].map((n) => n.file))])
    const within = new Set<string>(), twice = new Set<string>()
    for (const n of N.values()) { const k = n.name + "|" + n.module; if (within.has(k)) twice.add(k); within.add(k) }
    for (const n of N.values()) n.label = same.get(n.name)! > 1 ? `${n.name} (${twice.has(n.name + "|" + n.module) ? files.get(n.file) : short.get(n.module)!.replace(/^\((.*)\)$/, "$1")})` : undefined
    engine.current?.set([...N.values()], [...L.values()])
    engine.current?.frame(near === undefined ? undefined : [near, ...part.nodes.map((n) => n.id)])
  }, [mode])

  const attempt = useCallback(async (f: () => Promise<void>) => { setBusy(true); try { await f() } catch (e) { toast.error((e as Error).message) } setBusy(false) }, [])

  const select = useCallback((id: number, line?: number, note?: string) => {
    chosen.current = id; setPanel({ id, line, note }); light(id)
    // after the panel has taken its space
    setTimeout(() => engine.current?.frame([...lit.current.ids]), 60)
  }, [light])

  /** Bring a function into view, adding it and its links when it is not on screen. */
  const goTo = useCallback((id: number, near?: number) => attempt(async () => {
    if (!nodes.current.has(id)) show(await get<GraphPart>(at(repo, `graph/trace`, { id, cap: 12 })), "add", near)
    if (near !== undefined) { const e = await post<GraphPart>(at(repo, "graph/expand"), { id, way: "out", have: [...nodes.current.keys()] }); show({ nodes: e.nodes.filter((n) => nodes.current.has(n.id)), links: e.links }, "add") }
    select(id)
  }), [attempt, repo, select, show])

  const expand = useCallback((id: number, way: "out" | "in") => attempt(async () => {
    const r = await post<GraphPart & { left: number }>(at(repo, "graph/expand"), { id, way, have: [...nodes.current.keys()] })
    if (r.nodes.length < 2) toast(way === "out" ? "Every function it calls is already shown." : "Every caller is already shown.")
    show(r, "add", id)
    select(id)
    if (r.left) toast(`${r.left} more not shown. They are listed in the panel.`)
  }), [attempt, repo, select, show])

  const path = useCallback((a: number, b: number) => attempt(async () => {
    setPicking(null); pick.current = null
    const r = await get<GraphPath>(at(repo, "graph/path", { a, b }))
    const name = (i: number) => r.nodes.find((n) => n.id === i)!.name
    if (!r.path.length) return void toast(`No chain of calls connects ${name(a)} and ${name(b)}. They may still meet at run time in a way the code does not show.`)
    show(r, "replace")
    setView(`${r.reversed ? "The calls run the other way: " : "Path: "}${name(r.path[0])} to ${name(r.path.at(-1)!)}, ${r.path.length - 1} ${r.path.length === 2 ? "step" : "steps"}`)
    setPanel({ id: r.path[0], line: r.links[0]?.lines[0] }); chosen.current = r.path[0]
    light(null, r.path)
  }), [attempt, repo, show, light])

  const trace = useCallback((id: number, name: string) => attempt(async () => {
    const r = await get<GraphPart & { cut: boolean }>(at(repo, "graph/trace", { id, cap: window.innerWidth < 640 ? 18 : 40 }))
    setPanel(null); chosen.current = null; light(null) // the whole width, with everything lit
    show(r, "replace")
    setView(`Everything ${name} sets in motion${r.cut ? ", nearest first. +3 means three more calls" : ""}`)
  }), [attempt, repo, show, light])

  const reset = useCallback(async () => {
    setBusy(true); setError(null); setPanel(null); setPicking(null); pick.current = null; chosen.current = null
    lit.current = { ids: new Set(), keys: new Set(), focus: null }
    try {
      const s = await get<GraphStart>(at(repo, "graph", window.innerWidth < 640 ? { starts: 4, cap: 18 } : { starts: 7, cap: 42 }))
      setTotal(s.total); setView("Starting points and what they call")
      show(s, "replace")
    } catch (e) { setError(e as ApiError) }
    setBusy(false)
  }, [repo, show])

  // The engine is rebuilt only when switching between 3D and 2D; the functions on screen stay.
  const on = useRef({ select, expand, path })
  on.current = { select, expand, path }
  useEffect(() => {
    let dead = false
    let made: Engine | null = null, later: ReturnType<typeof setTimeout> | undefined
    createEngine(box.current!, {
      mode, look: look(),
      rank: (n) => (lit.current.ids.size ? (lit.current.focus === n.id ? 900 : lit.current.ids.has(n.id) ? 100 : -1) : n.entry ? 10 + Math.min(n.calls, 9) : Math.min(n.callers, 9) / 10),
      onHover: (n) => { setHover(n); if (pick.current === null) light(n ? n.id : chosen.current) },
      onClick: (n) => { if (pick.current !== null) void on.current.path(pick.current, n.id); else { light(n.id); clearTimeout(later); later = setTimeout(() => on.current.select(n.id), 280) } }, // opening the panel moves the graph, so wait for a second click
      onDouble: (n) => { clearTimeout(later); void on.current.expand(n.id, "out") },
      onLink: (l) => { on.current.select(l.from, l.lines[0], `${nodes.current.get(l.from)?.name} ${l.kind === "call" ? "calls" : l.kind === "callback" ? "hands over" : "may run"} ${nodes.current.get(l.to)?.name}`) },
      onBackground: () => { chosen.current = null; setPanel(null); light(null) },
    }).then((e) => {
      if (dead) return e.destroy()
      made = engine.current = e
      if (nodes.current.size) {
        for (const n of nodes.current.values()) { delete n.x; delete n.y; delete n.z; delete n.fx; delete n.fy; delete n.fz; delete n.moved }
        const fresh = [...links.current.values()].map((l) => ({ ...l, source: l.from, target: l.to }))
        links.current = new Map(fresh.map((l) => [key(l), l]))
        e.set([...nodes.current.values()], fresh)
        e.frame(chosen.current === null ? undefined : [...lit.current.ids])
      }
    }, (e) => { console.error(e); if (!dead && mode === "3d") { toast("3D could not start here, so this is the 2D view."); setMode("2d") } })
    return () => { dead = true; clearTimeout(later); engine.current = null; made?.destroy() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, repo])
  useEffect(() => { engine.current?.restyle(look()) }, [look])
  useEffect(() => { void reset() }, [repo]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const p = params.get("at")
    if (!p || busy) return
    const i = p.lastIndexOf(":")
    setParams({}, { replace: true })
    void get<GNode>(at(repo, "graph/at", { path: p.slice(0, i), line: Number(p.slice(i + 1)) })).then((n) => goTo(n.id), (e) => toast.error(e.message))
  }, [params, busy, repo, goTo, setParams])

  const names = useMemo(() => labels(modules.map(([m]) => m)), [modules])
  const swap = () => { const m = mode === "3d" ? "2d" : "3d"; localStorage.setItem("graph-mode", m); setMode(m) }
  const arrive = (id: number) => (picking !== null ? path(picking, id) : goTo(id))
  return (
    <main className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
      <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden" data-graph={mode}>
        <div ref={box} className="absolute inset-0 touch-none" role="application" aria-label="Call graph. Use search to reach a function by keyboard." />
        {error && <div className="absolute inset-0 grid place-items-center p-4"><div className="max-w-md"><Problem title="Could not load the graph" retry={() => void reset()}>{error.message}</Problem></div></div>}
        <div className="pointer-events-none absolute inset-x-0 top-0 flex flex-wrap items-start gap-2 p-3 [&>*]:pointer-events-auto">
          <Finder repo={repo} go={arrive} />
          <Starts repo={repo} count={total?.entries} go={(id, name) => void trace(id, name)} />
          <Button variant="outline" className="bg-background" onClick={() => void reset()}><RotateCcw /> Reset</Button>
        </div>
        {picking !== null && (
          <div role="status" className="absolute inset-x-3 top-16 mx-auto flex w-fit max-w-[calc(100%-1.5rem)] items-center gap-3 rounded-lg border bg-background px-3 py-2 text-sm shadow-sm">
            Choose the other function: click it, or search for it. <Button size="icon-sm" variant="ghost" aria-label="Cancel" onClick={() => { setPicking(null); pick.current = null }}><X /></Button>
          </div>
        )}
        <div className="absolute right-3 bottom-3 flex flex-col gap-1">
          <Button size="icon" variant="outline" className="bg-background" aria-label="Zoom in" onClick={() => engine.current?.zoom(1.4)}><Plus /></Button>
          <Button size="icon" variant="outline" className="bg-background" aria-label="Zoom out" onClick={() => engine.current?.zoom(1 / 1.4)}><Minus /></Button>
          <Button size="icon" variant="outline" className="bg-background" aria-label="Fit to screen" onClick={() => engine.current?.fit()}><Maximize /></Button>
          <Button size="icon" variant="outline" className="bg-background" disabled={!gl} aria-label={mode === "3d" ? "Switch to 2D" : gl ? "Switch to 3D" : "3D needs WebGL, which this browser does not offer"} title={gl ? undefined : "3D needs WebGL, which this browser does not offer"} onClick={swap}>{mode === "3d" ? <Square /> : <Cube />}</Button>
        </div>
        <div className="pointer-events-none absolute bottom-3 left-3 max-w-[calc(100%-5rem)] space-y-1.5 text-xs text-muted-foreground">
          <p className="flex items-center gap-2 text-foreground">{busy && <Spinner className="size-3" />}<span className="line-clamp-2">{hover ? <>{hover.name}<span className="text-muted-foreground"> · {shorten(hover.file)}:{hover.line} · calls {hover.calls}, called by {hover.callers}</span></> : view}</span></p>
          <ul className="flex flex-wrap gap-x-3 gap-y-0.5 max-sm:hidden">
            {modules.filter(([m]) => colour.current.has(m)).slice(0, 8).map(([m]) => <li key={m} className="flex max-w-56 items-center gap-1.5" title={m}><span className="size-2 shrink-0 rounded-full" style={{ background: (dark ? DARK : LIGHT)[colour.current.get(m)!] }} /><span className="truncate">{names.get(m)}</span></li>)}
            {modules.length > 8 && <li className="flex items-center gap-1.5"><span className="size-2 rounded-full bg-neutral-500" />{modules.length - 8} more</li>}
          </ul>
          <p className="max-sm:hidden">{total && `${nodes.current.size} of ${total.functions.toLocaleString()} functions. `}Arrows point to what is called, +3 means three more calls. <span className="text-amber-700 dark:text-amber-600">Orange</span>: possible match. <span className="text-violet-600 dark:text-violet-400">Violet</span>: handed over or may run. Double-click to show the next calls.</p>
        </div>
      </div>
      {panel && <Detail key={panel.id} repo={repo} panel={panel} close={() => { setPanel(null); chosen.current = null; light(null) }} go={(id) => void goTo(id, panel.id)} expand={(w) => void expand(panel.id, w)} trace={(n) => void trace(panel.id, n)} startPath={() => { setPicking(panel.id); pick.current = panel.id }} line={(l) => setPanel({ ...panel, line: l })} />}
    </main>
  )
}

function Finder({ repo, go }: { repo: string; go: (id: number) => void }) {
  const [q, setQ] = useState("")
  const [hits, setHits] = useState<GNode[] | null>(null)
  const [on, setOn] = useState(0)
  useEffect(() => {
    if (!q.trim()) return setHits(null)
    const c = new AbortController()
    const t = setTimeout(() => get<GNode[]>(at(repo, "graph/search", { q }), c.signal).then((h) => { setHits(h); setOn(0) }, () => {}), 120)
    return () => { clearTimeout(t); c.abort() }
  }, [q, repo])
  const take = (n: GNode) => { setQ(""); setHits(null); go(n.id) }
  return (
    <div className="relative w-64 max-w-full" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setHits(null) }}>
      <InputGroup className="bg-background dark:bg-background">
        <InputGroupAddon><Search /></InputGroupAddon>
        <InputGroupInput type="search" id="find" role="combobox" aria-expanded={!!hits} aria-controls="found" aria-label="Find a function" placeholder="Find a function" value={q} onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => { if (!hits?.length) return; if (e.key === "ArrowDown") { e.preventDefault(); setOn((on + 1) % hits.length) } else if (e.key === "ArrowUp") { e.preventDefault(); setOn((on + hits.length - 1) % hits.length) } else if (e.key === "Enter") { e.preventDefault(); take(hits[on]) } else if (e.key === "Escape") setHits(null) }} />
      </InputGroup>
      {hits && (
        <ul id="found" role="listbox" className="absolute z-20 mt-1 max-h-80 w-full min-w-72 overflow-y-auto rounded-md border bg-popover p-1 shadow-md">
          {hits.map((h, i) => <li key={h.id} role="option" aria-selected={i === on}><button type="button" className={cn("w-full rounded px-2 py-1.5 text-left text-sm", i === on && "bg-accent")} onMouseEnter={() => setOn(i)} onClick={() => take(h)}><span className="block [overflow-wrap:anywhere]">{h.name}</span><span className="block truncate text-xs text-muted-foreground">{shorten(h.file)}:{h.line}</span></button></li>)}
          {!hits.length && <li className="px-2 py-1.5 text-sm text-muted-foreground">No function matches.</li>}
        </ul>
      )}
    </div>
  )
}

function Starts({ repo, count, go }: { repo: string; count?: number; go: (id: number, name: string) => void }) {
  const [open, setOpen] = useState(false)
  const [groups, setGroups] = useState<EntryGroup[] | null>(null)
  const [q, setQ] = useState("")
  useEffect(() => { if (open && !groups) get<EntryGroup[]>(at(repo, "graph/entries")).then(setGroups, () => setGroups([])) }, [open, groups, repo])
  const words = q.trim().toLowerCase()
  const rows = (groups ?? []).map((g) => ({ ...g, items: g.items.filter((i) => !words || (i.name + " " + g.module + " " + i.why).toLowerCase().includes(words)) })).filter((g) => g.items.length)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild><Button variant="outline" className="bg-background"><ListTree /> Starting points{count !== undefined && <span className="text-muted-foreground">{count.toLocaleString()}</span>}</Button></PopoverTrigger>
      <PopoverContent align="start" className="w-88 max-w-[calc(100vw-1.5rem)] gap-0 p-0">
        <div className="border-b p-2"><InputGroup><InputGroupAddon><Search /></InputGroupAddon><InputGroupInput type="search" aria-label="Filter starting points" placeholder="Filter" value={q} onChange={(e) => setQ(e.target.value)} /></InputGroup></div>
        <div className="max-h-96 overflow-y-auto p-1">
          {!groups && <div className="space-y-2 p-2"><Skeleton className="h-6" /><Skeleton className="h-6" /></div>}
          {groups && !rows.length && <p className="p-2 text-sm text-muted-foreground">Nothing matches.</p>}
          {rows.slice(0, 60).map((g) => (
            <section key={g.module}>
              <h3 className="truncate px-2 pt-2 pb-1 text-xs text-muted-foreground" title={g.module}>{shorten(g.module, 44)}</h3>
              {g.items.slice(0, words ? 40 : 5).map((i) => <button key={i.id} type="button" className="w-full rounded px-2 py-1.5 text-left text-sm hover:bg-accent" onClick={() => { setOpen(false); go(i.id, i.name) }}><span className="block [overflow-wrap:anywhere]">{i.name}</span><span className="block text-xs text-muted-foreground">{i.why}</span></button>)}
              {!words && g.total > 5 && <p className="px-2 py-1 text-xs text-muted-foreground">{g.total - 5} more: type to filter</p>}
            </section>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  )
}

function Detail({ repo, panel, close, go, expand, trace, startPath, line }: { repo: string; panel: Panel; close: () => void; go: (id: number) => void; expand: (way: "out" | "in") => void; trace: (name: string) => void; startPath: () => void; line: (l: number) => void }) {
  const { data: d, error, retry } = useLoad((s) => get<FnDetail>(at(repo, `graph/node/${panel.id}`), s), [repo, panel.id])
  return (
    <aside aria-label="Function" className="flex h-[52svh] shrink-0 flex-col border-t bg-background lg:h-auto lg:w-[30rem] lg:border-t-0 lg:border-l xl:w-[36rem]">
      <header className="flex items-start gap-2 p-4 pb-2">
        <div className="min-w-0 flex-1">
          <h2 className="font-semibold [overflow-wrap:anywhere]">{d?.name ?? <Skeleton className="h-5 w-40" />}</h2>
          {d && <p className="truncate font-mono text-xs text-muted-foreground" title={`${d.file}:${d.line}`}>{shorten(d.file, 52)}:{d.line}</p>}
        </div>
        <Button size="icon-sm" variant="ghost" aria-label="Close" onClick={close}><X /></Button>
      </header>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4 pt-1">
        {error ? <Problem title="Could not open this function" retry={retry}>{error.message}</Problem> : !d ? <Skeleton className="h-64" /> : (
          <>
            {(d.doc || d.entry) && <p className="text-sm">{d.entry && <Badge variant="secondary" className="mr-2">{d.entry}</Badge>}{d.doc}</p>}
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={() => trace(d.name)}><Waypoints /> Trace from here</Button>
              <Button size="sm" variant="outline" onClick={startPath}><Route /> Path to</Button>
              {d.callers > 0 && <Button size="sm" variant="outline" onClick={() => expand("in")}>Show callers</Button>}
              {d.calls > 0 && <Button size="sm" variant="outline" onClick={() => expand("out")}>Show calls</Button>}
            </div>
            {panel.note && <p className="text-sm [overflow-wrap:anywhere]">{panel.note}{panel.line ? `, line ${panel.line}` : ""}.</p>}
            {d.code !== null ? <CallCode code={d.code} path={d.file} start={d.line} calls={d.callees} mark={panel.line} onCall={go} /> : <Problem title="Source unavailable">{d.problem}</Problem>}
            <Calls title="Calls" rows={d.callees} go={go} at={line} />
            <Calls title="Called by" rows={d.from} go={go} />
          </>
        )}
      </div>
    </aside>
  )
}

function Calls({ title, rows, go, at: show }: { title: string; rows: Call[]; go: (id: number) => void; at?: (line: number) => void }) {
  return (
    <section className="space-y-1.5">
      <h3 className="text-sm font-medium">{title} <span className="text-muted-foreground">{rows.length}</span></h3>
      {!rows.length && <p className="text-sm text-muted-foreground">{title === "Calls" ? "Nothing in this codebase." : "Nothing found in this codebase."}</p>}
      <ul className="space-y-1.5">
        {rows.map((r) => (
          <li key={r.id} className="text-sm">
            <span className="flex flex-wrap items-baseline gap-x-2">
              <button type="button" className="text-left underline-offset-4 [overflow-wrap:anywhere] hover:underline" onClick={() => go(r.id)}>{r.name}</button>
              {r.kind === "callback" && <span className="text-xs text-muted-foreground">handed over</span>}
              {r.kind === "implementation" && <span className="text-xs text-muted-foreground">implementation</span>}
              {r.guess && <Badge variant="outline">possible match</Badge>}
              {r.test && <Badge variant="secondary">test</Badge>}
            </span>
            <span className="text-xs text-muted-foreground">{show && r.kind !== "implementation" ? r.lines.slice(0, 6).map((l, i) => <button key={l} type="button" className="hover:text-foreground hover:underline" onClick={() => show(l)}>{i ? `, ${l}` : `line ${l}`}</button>) : <span title={r.file}>{shorten(r.file)}:{r.lines[0] ?? r.line}</span>}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}

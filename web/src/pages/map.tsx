import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import dagre from "@dagrejs/dagre"
import { Background, Controls, type Edge, Handle, MarkerType, type Node, type NodeProps, Position, ReactFlow, type ReactFlowInstance } from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import { Folder, Search } from "lucide-react"
import { useTheme } from "next-themes"
import { useSearchParams } from "react-router-dom"

import { Problem } from "@/components/common"
import { Location, SymbolLink, useInspect } from "@/components/inspector"
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from "@/components/ui/breadcrumb"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { Skeleton } from "@/components/ui/skeleton"
import { type Arch, type Component, type Graph, type Link, at, get } from "@/lib/api"
import { labels } from "@/lib/path"
import { useLoad } from "@/lib/state"
import { cn } from "@/lib/utils"

/** More boxes than this cannot be read at once, so they are grouped by folder. */
const MAX = 16

type Item = { id: string; label: string; files: number; lines: number; parts: string[]; group: boolean }

/** Folder groups, splitting the biggest first for as long as the result stays readable. */
function collapse(components: Component[]): Item[] {
  type Group = { dir: string; parts: Component[] }
  const split = (g: Group): Group[] => {
    const depth = g.dir ? g.dir.split("/").length : 0
    const by = new Map<string, Component[]>()
    for (const c of g.parts) {
      const key = c.name.split("/").slice(0, depth + 1).join("/")
      by.set(key, [...(by.get(key) ?? []), c])
    }
    const out = [...by].map(([dir, parts]) => ({ dir, parts }))
    return out.length === 1 && out[0].parts.length > 1 && out[0].dir !== g.dir ? split(out[0]) : out
  }
  let groups = split({ dir: "", parts: components })
  for (;;) {
    const big = groups.filter((g) => g.parts.length > 1).sort((a, b) => b.parts.length - a.parts.length)
    const next = big.map((g) => [...groups.filter((x) => x !== g), ...split(g)]).find((n) => n.length <= MAX && n.length > groups.length)
    if (!next) break
    groups = next
  }
  return toItems(groups.map((g) => (g.parts.length === 1 ? { dir: g.parts[0].name, parts: g.parts } : g)))
}
function toItems(groups: { dir: string; parts: Component[] }[]): Item[] {
  const name = labels(groups.map((g) => g.dir))
  return groups.map((g) => ({ id: g.dir, label: name.get(g.dir)!, files: g.parts.reduce((a, c) => a + c.files, 0), lines: g.parts.reduce((a, c) => a + c.lines, 0), parts: g.parts.map((c) => c.name), group: g.parts.length > 1 }))
}

function view(graph: Graph): { kind: "graph" | "list"; items: Item[]; links: Link[] } {
  const single = () => toItems(graph.components.map((c) => ({ dir: c.name, parts: [c] })))
  if (graph.components.length <= MAX) return { kind: "graph", items: single(), links: graph.links }
  const linked = new Set(graph.links.flatMap((e) => [e.from, e.to]))
  if (linked.size < graph.components.length / 2) return { kind: "list", items: single(), links: graph.links }
  const items = collapse(graph.components)
  if (items.length > MAX) return { kind: "list", items: single(), links: graph.links }
  const home = new Map(items.flatMap((i) => i.parts.map((p) => [p, i.id] as const)))
  const sum = new Map<string, Link>()
  for (const e of graph.links) {
    const from = home.get(e.from)!, to = home.get(e.to)!
    if (from === to) continue
    const old = sum.get(from + ">" + to)
    sum.set(from + ">" + to, { from, to, weight: (old?.weight ?? 0) + e.weight, back: (old?.back ?? true) && e.back, evidence: [...(old?.evidence ?? []), ...e.evidence].slice(0, 4) })
  }
  return { kind: "graph", items, links: [...sum.values()] }
}

const plural = (n: number, one: string) => `${n.toLocaleString()} ${n === 1 ? one : one + "s"}`

export default function MapPage({ repo }: { repo: string }) {
  const { data: arch, error, retry } = useLoad((s) => get<Arch>(at(repo, "architecture"), s), [repo])
  const [params, setParams] = useSearchParams()
  const part = params.get("part") // one component, opened from the inside
  const outer = params.get("in") // a folder group of the whole map
  const sub = params.get("sub") // a folder group inside that component
  const dir = part ? sub : outer
  const inner = useLoad((s) => (part ? get<Graph>(at(repo, "inside", { name: part }), s) : Promise.resolve(null)), [repo, part])
  const graph = useMemo<Graph | null>(() => {
    const all = part ? inner.data : arch
    if (!all || !dir) return all ?? null
    const components = all.components.filter((c) => c.name === dir || c.name.startsWith(dir + "/"))
    const names = new Set(components.map((c) => c.name))
    return { components, links: all.links.filter((e) => names.has(e.from) && names.has(e.to)) }
  }, [arch, inner.data, part, dir])
  const shown = useMemo(() => graph && view(graph), [graph])
  if (error) return <main className="p-4"><Problem title="Could not load the map" retry={retry}>{error.message}</Problem></main>
  const go = (to: Record<string, string>) => setParams(to)
  const trail = [outer && { name: outer, to: { in: outer } }, part && { name: part, to: { ...(outer && { in: outer }), part } }, part && sub && { name: sub, to: {} }].filter(Boolean) as { name: string; to: Record<string, string> }[]
  return (
    <main className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:overflow-hidden">
      <div className={cn("flex min-w-0 flex-col lg:min-h-0 lg:flex-1", shown?.kind !== "list" && "h-[65svh] shrink-0 lg:h-auto lg:shrink")}>
        {trail.length > 0 && (
          <Breadcrumb className="border-b px-4 py-2">
            <BreadcrumbList className="flex-nowrap">
              <BreadcrumbItem><BreadcrumbLink asChild><button type="button" onClick={() => go({})}>{repo}</button></BreadcrumbLink></BreadcrumbItem>
              {trail.map((t, i) => (
                <Fragment key={t.name}>
                  <BreadcrumbSeparator />
                  <BreadcrumbItem className="min-w-0">
                    {i === trail.length - 1 ? <BreadcrumbPage className="truncate" title={t.name}>{t.name}</BreadcrumbPage> : <BreadcrumbLink asChild><button type="button" className="truncate" onClick={() => go(t.to)}>{t.name}</button></BreadcrumbLink>}
                  </BreadcrumbItem>
                </Fragment>
              ))}
            </BreadcrumbList>
          </Breadcrumb>
        )}
        {part && inner.error ? <div className="p-4"><Problem title="Could not open this part" retry={inner.retry}>{inner.error.message}</Problem></div>
          : !shown || !graph ? <div className="flex-1 p-4"><Skeleton className="h-full min-h-64" /></div>
          : shown.kind === "list" ? <PartList key={dir ?? part} graph={graph} items={shown.items} enter={part ? undefined : (n) => go({ ...(dir && { in: dir }), part: n })} />
          : <Diagram key={(dir ?? "") + "|" + (part ?? "")} graph={graph} items={shown.items} links={shown.links} openGroup={(d) => go(part ? { ...(outer && { in: outer }), part, sub: d } : { in: d })} enter={part ? undefined : (n) => go({ ...(dir && { in: dir }), part: n })} />}
      </div>
      {arch ? (
        <aside className="space-y-8 border-t p-4 lg:w-80 lg:shrink-0 lg:overflow-y-auto lg:border-t-0 lg:border-l">
          <List title="Most used" rows={arch.key_symbols.slice(0, 10)} note={(k) => (k.used_by_files ? `${k.kind}, used in ${k.used_by_files} other ${k.used_by_files === 1 ? "file" : "files"}` : `${k.kind}, used within its own file`)} />
          <List title="Entry points" rows={arch.entry_points.slice(0, 10)} note={(e) => e.why} />
          <List title="Widest reach" rows={arch.surface.slice(0, 6)} note={(e) => `leads to ${e.reaches} symbols`} />
          {arch.external.length > 0 && <section className="space-y-2"><h2 className="text-sm font-medium">External packages</h2><p className="text-sm [overflow-wrap:anywhere] text-muted-foreground">{arch.external.slice(0, 20).map((x) => x.name).join(", ")}</p></section>}
        </aside>
      ) : <aside className="w-80 p-4 max-lg:hidden"><Skeleton className="h-full" /></aside>}
    </main>
  )
}

function List<T extends { id: string; name: string; at: string }>({ title, rows, note }: { title: string; rows: T[]; note: (r: T) => string }) {
  if (!rows.length) return null
  return (
    <section className="space-y-2">
      <h2 className="text-sm font-medium">{title}</h2>
      <ul className="space-y-3">{rows.map((r) => <li key={r.id} className="min-w-0"><SymbolLink id={r.id} name={r.name} /><div className="text-xs [overflow-wrap:anywhere] text-muted-foreground">{note(r)}</div><Location at={r.at} /></li>)}</ul>
    </section>
  )
}

/** For codebases made of many separate parts, where a diagram would be loose boxes. */
function PartList({ graph, items, enter }: { graph: Graph; items: Item[]; enter?: (name: string) => void }) {
  const inspect = useInspect()
  const [q, setQ] = useState("")
  const links = (id: string) => graph.links.filter((e) => e.from === id || e.to === id).length
  const rows = items.filter((i) => i.id.toLowerCase().includes(q.trim().toLowerCase())).sort((a, b) => b.lines - a.lines)
  const open = (i: Item) => (enter && i.files > 1 ? enter(i.id) : inspect({ kind: "component", name: i.id, arch: graph, enter }))
  return (
    <div className="space-y-4 p-4 lg:min-h-0 lg:flex-1 lg:overflow-y-auto">
      <div className="space-y-1">
        <h1 className="text-lg font-semibold">{items.length} separate parts</h1>
        <p className="text-sm text-muted-foreground">{graph.links.length ? `Only ${plural(graph.links.length, "link")} between them, so they are listed, largest first.` : "They do not depend on each other, so they are listed, largest first."}{enter && " Open one to see its map."}</p>
      </div>
      <InputGroup className="max-w-sm"><InputGroupAddon><Search /></InputGroupAddon><InputGroupInput type="search" aria-label="Filter parts" placeholder="Filter" value={q} onChange={(e) => setQ(e.target.value)} /></InputGroup>
      <ul className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
        {rows.map((i) => (
          <li key={i.id} className="min-w-0">
            <button type="button" title={i.id} onClick={() => open(i)} className="w-full rounded-lg border bg-card px-3 py-2.5 text-left shadow-xs outline-none hover:border-foreground/40 focus-visible:ring-3 focus-visible:ring-ring/50">
              <span className="block truncate text-sm font-medium">{i.label}</span>
              <span className="block truncate text-xs text-muted-foreground">{plural(i.files, "file")}, {i.lines.toLocaleString()} lines{links(i.id) > 0 && `, ${plural(links(i.id), "link")}`}</span>
            </button>
          </li>
        ))}
      </ul>
      {!rows.length && <p className="text-sm text-muted-foreground">Nothing matches “{q}”.</p>}
    </div>
  )
}

const H = 62, GAP = 24, ROW = 72
type Box = Node<{ item: Item; dim: boolean; on: boolean; w: number }, "box">

function BoxNode({ data: { item, dim, on, w } }: NodeProps<Box>) {
  return (
    <div title={item.id} style={{ width: w, height: H }} className={cn("flex cursor-pointer flex-col justify-center rounded-lg border bg-card px-3 text-card-foreground shadow-xs transition-opacity hover:border-foreground/40", dim && "opacity-25", on && "border-foreground")}>
      <Handle type="target" position={Position.Top} className="invisible" />
      <span className="flex items-center gap-1.5 text-sm font-medium">{item.group && <Folder className="size-3.5 shrink-0" />}<span className="truncate">{item.label}</span></span>
      <span className="truncate text-xs text-muted-foreground">{item.group ? `${item.parts.length} parts, ${plural(item.files, "file")}` : `${plural(item.files, "file")}, ${item.lines.toLocaleString()} lines`}</span>
      <Handle type="source" position={Position.Bottom} className="invisible" />
    </div>
  )
}
const nodeTypes = { box: BoxNode }

/** Layered layout whose rows wrap at the available width, so that boxes keep a readable size. */
function layout(items: Item[], links: Link[], width: number) {
  const w = width < 500 ? 164 : 208
  const per = Math.max(2, Math.floor((width - 32 + GAP) / (w + GAP)))
  const g = new dagre.graphlib.Graph()
  g.setGraph({ rankdir: "TB", nodesep: GAP, ranksep: ROW })
  g.setDefaultEdgeLabel(() => ({}))
  for (const i of items) g.setNode(i.id, { width: w, height: H })
  for (const e of links) if (!e.back) g.setEdge(e.from, e.to, { weight: Math.ceil(Math.sqrt(e.weight)) })
  dagre.layout(g)
  const linked = new Set(links.flatMap((e) => [e.from, e.to]))
  const ranks = new Map<number, string[]>()
  for (const i of items) {
    const y = linked.has(i.id) ? Math.round(g.node(i.id).y) : Infinity // unlinked parts go last
    ranks.set(y, [...(ranks.get(y) ?? []), i.id])
  }
  const rows: { ids: string[]; cont: boolean }[] = []
  for (const [, ids] of [...ranks].sort((a, b) => a[0] - b[0])) {
    ids.sort((a, b) => g.node(a).x - g.node(b).x)
    const n = Math.ceil(ids.length / per), size = Math.ceil(ids.length / n)
    for (let k = 0; k < n; k++) rows.push({ ids: ids.slice(k * size, (k + 1) * size), cont: k > 0 })
  }
  const full = Math.max(...rows.map((r) => r.ids.length)) * (w + GAP) - GAP
  const pos = new Map<string, { x: number; y: number }>()
  let y = 0
  rows.forEach((r, k) => {
    if (k) y += H + (r.cont ? GAP : ROW)
    const x0 = (full - (r.ids.length * (w + GAP) - GAP)) / 2
    r.ids.forEach((id, i) => pos.set(id, { x: x0 + i * (w + GAP), y }))
  })
  return { pos, w, full, tall: y + H }
}

function Diagram({ graph, items, links, openGroup, enter }: { graph: Graph; items: Item[]; links: Link[]; openGroup: (dir: string) => void; enter?: (name: string) => void }) {
  const inspect = useInspect()
  const { resolvedTheme } = useTheme()
  const [focus, setFocus] = useState<string | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const flow = useRef<ReactFlowInstance<Box, Edge> | null>(null)
  const [size, setSize] = useState<{ w: number; h: number } | null>(null)
  useLayoutEffect(() => {
    const o = new ResizeObserver(([e]) => setSize((s) => (s && Math.abs(s.w - e.contentRect.width) < 2 && Math.abs(s.h - e.contentRect.height) < 2 ? s : { w: e.contentRect.width, h: e.contentRect.height })))
    o.observe(box.current!)
    return () => o.disconnect()
  }, [])
  const plan = useMemo(() => size && layout(items, links, size.w), [items, links, size])
  // Whole map centred when it fits at a readable size; otherwise full width from the top, and it scrolls.
  const viewport = useMemo(() => {
    if (!plan || !size) return null
    const TOP = 44
    const wide = Math.min(1, (size.w - 32) / plan.full)
    const zoom = Math.min(wide, Math.max(0.75, (size.h - TOP - 16) / plan.tall))
    return { x: (size.w - plan.full * zoom) / 2, y: Math.max(TOP, (size.h - plan.tall * zoom) / 2), zoom }
  }, [plan, size])
  useEffect(() => { if (viewport) void flow.current?.setViewport(viewport) }, [viewport])

  const near = new Set(focus ? [focus, ...links.flatMap((e) => (e.from === focus ? [e.to] : e.to === focus ? [e.from] : []))] : [])
  const nodes: Box[] = plan ? items.map((i) => ({ id: i.id, type: "box", position: plan.pos.get(i.id)!, width: plan.w, height: H, ariaLabel: `${i.id}. ${i.group ? "Open this group" : "Show details"}.`, data: { item: i, w: plan.w, dim: !!focus && !near.has(i.id), on: focus === i.id } })) : []
  const max = Math.max(1, ...links.map((e) => e.weight))
  const edges: Edge[] = links.map((e) => {
    const on = !focus || e.from === focus || e.to === focus
    return { id: e.from + ">" + e.to, source: e.from, target: e.to, focusable: false, style: { stroke: "var(--muted-foreground)", strokeWidth: 1 + 2.5 * Math.sqrt(e.weight / max), strokeDasharray: e.back ? "5 4" : undefined, opacity: on ? (focus ? 1 : 0.5) : 0.06 }, markerEnd: { type: MarkerType.ArrowClosed, color: "var(--muted-foreground)" } }
  })
  const open = (id: string) => {
    const i = items.find((x) => x.id === id)!
    if (i.group) return openGroup(i.id)
    setFocus(id)
    inspect({ kind: "component", name: id, arch: graph, enter })
  }
  const groups = items.some((i) => i.group)
  return (
    <div ref={box} className="relative min-h-0 flex-1" onKeyDown={(e) => { const id = (e.target as HTMLElement).closest<HTMLElement>(".react-flow__node")?.dataset.id; if (id && e.key === "Enter") open(id) }}>
      {plan && viewport && (
        <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} style={{ colorScheme: resolvedTheme === "dark" ? "dark" : "light" }} defaultViewport={viewport} onInit={(f) => { flow.current = f }} minZoom={0.2} maxZoom={2} panOnScroll nodesDraggable={false} nodesConnectable={false} proOptions={{ hideAttribution: true }} onNodeClick={(_, n) => open(n.id)} onPaneClick={() => setFocus(null)}>
          <Background />
          <Controls showInteractive={false} />
        </ReactFlow>
      )}
      <p className="pointer-events-none absolute inset-x-0 top-0 bg-background/80 px-4 py-2 text-xs text-muted-foreground">{links.length ? "Arrows point to what a part depends on." : "These parts do not depend on each other."}{groups && " Open a folder to see its parts."}{links.some((e) => e.back) && " Dashed arrows run against the layering."}</p>
    </div>
  )
}

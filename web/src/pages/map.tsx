import { useMemo, useState } from "react"
import dagre from "@dagrejs/dagre"
import { Background, Controls, type Edge, Handle, MarkerType, type Node, type NodeProps, Position, ReactFlow } from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import { useTheme } from "next-themes"

import { Problem } from "@/components/common"
import { Location, SymbolLink, useInspect } from "@/components/inspector"
import { Skeleton } from "@/components/ui/skeleton"
import { type Arch, type Component, at, get } from "@/lib/api"
import { useLoad } from "@/lib/state"
import { cn } from "@/lib/utils"

const W = 210, H = 62
type Box = Node<{ c: Component; label: string; dim: boolean; on: boolean }, "box">

/** The shortest path ending that tells the components apart. */
function labels(names: string[]) {
  const out: Record<string, string> = {}
  for (const n of names) {
    const parts = n.split("/")
    let k = 1
    while (k < parts.length && names.some((m) => m !== n && m.split("/").slice(-k).join("/") === parts.slice(-k).join("/"))) k++
    out[n] = parts.slice(-k).join("/")
  }
  return out
}

function BoxNode({ data: { c, label, dim, on } }: NodeProps<Box>) {
  return (
    <div title={c.name} style={{ width: W, height: H }} className={cn("flex cursor-pointer flex-col justify-center rounded-lg border bg-card px-3 text-card-foreground shadow-xs transition-opacity hover:border-foreground/40", dim && "opacity-25", on && "border-foreground")}>
      <Handle type="target" position={Position.Top} className="invisible" />
      <span className="truncate text-sm font-medium">{label}</span>
      <span className="text-xs text-muted-foreground">{c.files} {c.files === 1 ? "file" : "files"}, {c.lines.toLocaleString()} lines</span>
      <Handle type="source" position={Position.Bottom} className="invisible" />
    </div>
  )
}
const nodeTypes = { box: BoxNode }

export default function MapPage({ repo }: { repo: string }) {
  const { data: arch, error, retry } = useLoad((s) => get<Arch>(at(repo, "architecture"), s), [repo])
  if (error) return <main className="p-4"><Problem title="Could not load the map" retry={retry}>{error.message}</Problem></main>
  if (!arch) return <main className="grid flex-1 gap-4 p-4 lg:grid-cols-[1fr_20rem]"><Skeleton className="min-h-64" /><Skeleton /></main>
  return (
    <main className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:overflow-hidden">
      <Graph arch={arch} />
      <aside className="space-y-8 border-t p-4 lg:w-80 lg:shrink-0 lg:overflow-y-auto lg:border-t-0 lg:border-l">
        <List title="Most used" rows={arch.key_symbols.slice(0, 10)} note={(k) => k.used_by_files ? `${k.kind}, used in ${k.used_by_files} other ${k.used_by_files === 1 ? "file" : "files"}` : `${k.kind}, used within its own file`} />
        <List title="Entry points" rows={arch.entry_points.slice(0, 10)} note={(e) => e.why} />
        <List title="Widest reach" rows={arch.surface.slice(0, 6)} note={(e) => `leads to ${e.reaches} symbols`} />
        {arch.external.length > 0 && <section className="space-y-2"><h2 className="text-sm font-medium">External packages</h2><p className="text-sm [overflow-wrap:anywhere] text-muted-foreground">{arch.external.slice(0, 20).map((x) => x.name).join(", ")}</p></section>}
      </aside>
    </main>
  )
}

function List<T extends { id: string; name: string; at: string }>({ title, rows, note }: { title: string; rows: T[]; note: (r: T) => string }) {
  if (!rows.length) return null
  return (
    <section className="space-y-2">
      <h2 className="text-sm font-medium">{title}</h2>
      <ul className="space-y-2">{rows.map((r) => <li key={r.id}><SymbolLink id={r.id} name={r.name} /><div className="text-xs [overflow-wrap:anywhere] text-muted-foreground">{note(r)}</div><Location at={r.at} /></li>)}</ul>
    </section>
  )
}

function Graph({ arch }: { arch: Arch }) {
  const inspect = useInspect()
  const { resolvedTheme } = useTheme()
  const [focus, setFocus] = useState<string | null>(null)
  const pos = useMemo(() => {
    const g = new dagre.graphlib.Graph()
    g.setGraph({ rankdir: "TB", nodesep: 28, ranksep: 70 })
    g.setDefaultEdgeLabel(() => ({}))
    for (const c of arch.components) g.setNode(c.name, { width: W, height: H })
    for (const e of arch.links) if (!e.back) g.setEdge(e.from, e.to, { weight: Math.ceil(Math.sqrt(e.weight)) })
    dagre.layout(g)
    // components without links would otherwise form one very long row
    const alone = arch.components.filter((c) => !arch.links.some((e) => e.from === c.name || e.to === c.name))
    const linked = arch.components.filter((c) => !alone.includes(c)).map((c) => g.node(c.name))
    const left = linked.length ? Math.min(...linked.map((n) => n.x)) : 0
    const bottom = linked.length ? Math.max(...linked.map((n) => n.y)) + H + 60 : 0
    const cols = Math.max(3, Math.ceil(Math.sqrt(alone.length)))
    return Object.fromEntries(arch.components.map((c) => {
      const i = alone.indexOf(c)
      const n = g.node(c.name)
      return [c.name, i < 0 ? { x: n.x, y: n.y } : { x: left + (i % cols) * (W + 28), y: bottom + Math.floor(i / cols) * (H + 24) }]
    }))
  }, [arch])
  const near = new Set(focus ? [focus, ...arch.links.flatMap((e) => (e.from === focus ? [e.to] : e.to === focus ? [e.from] : []))] : [])
  const name = useMemo(() => labels(arch.components.map((c) => c.name)), [arch])
  const nodes: Box[] = arch.components.map((c) => ({ id: c.name, type: "box", position: pos[c.name], data: { c, label: name[c.name], dim: !!focus && !near.has(c.name), on: focus === c.name }, width: W, height: H, ariaLabel: `${c.name}. Show details.` }))
  const max = Math.max(1, ...arch.links.map((e) => e.weight))
  const edges: Edge[] = arch.links.map((e) => {
    const on = !focus || e.from === focus || e.to === focus
    return { id: e.from + ">" + e.to, source: e.from, target: e.to, focusable: false, style: { stroke: "var(--muted-foreground)", strokeWidth: 1 + 2.5 * Math.sqrt(e.weight / max), strokeDasharray: e.back ? "5 4" : undefined, opacity: on ? (focus ? 1 : 0.5) : 0.06 }, markerEnd: { type: MarkerType.ArrowClosed, color: "var(--muted-foreground)" } }
  })
  const open = (n: string) => { setFocus(n); inspect({ kind: "component", name: n, arch }) }
  return (
    <div className="relative h-[60vh] shrink-0 lg:h-auto lg:flex-1" onKeyDown={(e) => { const id = (e.target as HTMLElement).closest<HTMLElement>(".react-flow__node")?.dataset.id; if (id && e.key === "Enter") open(id) }}>
      <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} style={{ colorScheme: resolvedTheme === "dark" ? "dark" : "light" }} fitView fitViewOptions={{ padding: 0.1, minZoom: 0.45 }} minZoom={0.1} onlyRenderVisibleElements nodesDraggable={false} nodesConnectable={false} proOptions={{ hideAttribution: true }} onNodeClick={(_, n) => open(n.id)} onPaneClick={() => setFocus(null)}>
        <Background />
        <Controls showInteractive={false} />
      </ReactFlow>
      <p className="pointer-events-none absolute top-3 left-4 text-xs text-muted-foreground">Arrows point to what a part depends on.{arch.links.some((e) => e.back) && " Dashed ones run against the layering."}</p>
    </div>
  )
}

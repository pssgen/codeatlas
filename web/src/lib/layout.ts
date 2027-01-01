import type { VLink, VNode } from "./engine"

/**
 * Places functions so that calls read from left to right: each starting point, then what it calls. Every label has its own room.
 * Clusters are packed into as many columns as fit the screen best. One unit is one pixel at scale 1.
 */
export type Box = { x0: number; y0: number; x1: number; y1: number }
const BASE = 27
const CHAR = 6.9, GAP_X = 44, GAP_Y = 20, BLOCK = 7

export const clip = (s: string, max: number) => (s.length > max ? s.slice(0, Math.ceil(max / 2) - 1) + "…" + s.slice(-(Math.floor(max / 2))) : s)

type Cluster = { ids: number[]; w: number; h: number; module: string }

export function arrange(nodes: VNode[], links: VLink[], view: { w: number; h: number }) {
  // Names keep their size on screen. When the whole has to shrink to fit, they need more room in the layout.
  const s = place(nodes, links, view, 1)
  if (s < 0.97) place(nodes, links, view, Math.min(1.7, 1 / s))
}

function place(nodes: VNode[], links: VLink[], view: { w: number; h: number }, f: number) {
  const narrow = view.w < 480, ROW = BASE * (1 + (f - 1) * 0.8)
  const max = narrow ? 30 : 26
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const out = new Map<number, number[]>(), called = new Set<number>()
  for (const l of links) if (l.from !== l.to && byId.has(l.from) && byId.has(l.to)) { out.set(l.from, [...(out.get(l.from) ?? []), l.to]); called.add(l.to) }
  for (const n of nodes) {
    n.text = clip(n.label ?? n.name, max)
    n.more = Math.max(0, n.calls - (out.get(n.id)?.length ?? 0))
  }
  const width = (n: VNode) => (n.text!.length * CHAR + (n.more ? 12 + String(n.more).length * 6 : 0)) * f + 16

  // a forest: each function hangs under the first shown function that calls it
  const tree = new Set<string>(), kids = new Map<number, number[]>(), seen = new Set<number>(), roots: number[] = []
  const grow = (root: number) => {
    seen.add(root); roots.push(root)
    for (const todo = [root]; todo.length;) {
      const a = todo.shift()!
      const mine = (out.get(a) ?? []).filter((b) => !seen.has(b))
      mine.forEach((b) => seen.add(b))
      kids.set(a, [...new Set(mine)])
      for (const b of mine) tree.add(a + ">" + b)
      todo.push(...mine)
    }
  }
  for (const n of nodes) if (!called.has(n.id) && !seen.has(n.id)) grow(n.id)
  for (const n of nodes) if (!seen.has(n.id)) grow(n.id) // loops have no natural beginning

  for (const l of links) l.side = !tree.has(l.from + ">" + l.to) // extra links are drawn fainter

  const clusters = roots.map((root): Cluster => {
    if (narrow) return outline(root)
    const ids: number[] = [], levels: number[] = []
    const visit = (id: number, d: number) => { ids.push(id); if (kids.get(id)!.length) levels[d] = Math.max(levels[d] ?? 0, d ? width(byId.get(id)!) + 14 : 0); kids.get(id)!.forEach((k) => visit(k, d + 1)) }
    visit(root, 0)
    const branch = kids.get(root)!.length > 0
    const at = [branch ? width(byId.get(root)!) : 8]
    levels.forEach((w, d) => { at[d + 1] = at[d] + Math.max(92, w) })
    let y = 0, right = 0
    const put = (id: number, d: number): number => {
      const n = byId.get(id)!, children = kids.get(id)!
      n.tx = at[d]
      n.side = !children.length ? "right" : d ? "above" : "left"
      right = Math.max(right, at[d] + (n.side === "left" ? 10 : width(n)))
      if (!children.length) { n.ty = y + ROW / 2; y += ROW; return n.ty }
      if (d && children.length === 1) y += ROW * 0.5 // its name stands above it
      const ends = children.filter((k) => !kids.get(k)!.length), ys: number[] = []
      const columns = Math.ceil(ends.length / BLOCK)
      for (const k of children) {
        if (columns < 2 || kids.get(k)!.length) { ys.push(put(k, d + 1)); continue }
        if (k !== ends[0]) continue
        // many plain calls: several short columns instead of one long list
        const rows = Math.ceil(ends.length / columns), top = y
        let x = at[d + 1]
        for (let c = 0; c < columns; c++) {
          const part = ends.slice(c * rows, (c + 1) * rows)
          part.forEach((e, i) => { const m = byId.get(e)!; m.tx = x; m.ty = top + ROW * (i + 0.5); m.side = "right"; ys.push(m.ty) })
          x += Math.max(...part.map((e) => width(byId.get(e)!))) + 14
        }
        right = Math.max(right, x)
        y = top + rows * ROW
      }
      n.ty = ys.reduce((a, v) => a + v, 0) / ys.length
      return n.ty
    }
    put(root, 0)
    return { ids, w: right, h: y, module: byId.get(root)!.module }
  })

  /** On a phone: one function per line, calls indented below their caller. */
  function outline(root: number): Cluster {
    const ids: number[] = []
    let y = 0, w = 0
    const put = (id: number, d: number) => {
      const n = byId.get(id)!
      ids.push(id)
      n.tx = 8 + d * 42; n.ty = y + ROW / 2; n.side = "right"
      y += ROW
      w = Math.max(w, n.tx + width(n))
      kids.get(id)!.forEach((k) => put(k, d + 1))
    }
    put(root, 0)
    return { ids, w, h: y, module: byId.get(root)!.module }
  }

  // neighbours share a module; the first cluster of each module keeps its rank
  const first = new Map<string, number>()
  clusters.forEach((c, i) => { if (!first.has(c.module)) first.set(c.module, i) })
  clusters.sort((a, b) => first.get(a.module)! - first.get(b.module)!)
  const total = clusters.reduce((a, c) => a + c.h + GAP_Y, 0)
  let best: { scale: number; columns: Cluster[][] } | null = null
  for (let k = 1; k <= Math.min(8, clusters.length); k++) {
    const columns: Cluster[][] = [[]]
    let h = 0
    for (const c of clusters) {
      if (h && h + c.h / 2 > total / k && columns.length < k) { columns.push([]); h = 0 }
      columns.at(-1)!.push(c)
      h += c.h + GAP_Y
    }
    const W = columns.reduce((a, col) => a + Math.max(...col.map((c) => c.w)) + GAP_X, -GAP_X), H = Math.max(...columns.map((col) => col.reduce((a, c) => a + c.h + GAP_Y, -GAP_Y)))
    const scale = Math.min(view.w / W, view.h / H)
    if (!best || scale > best.scale * 1.02) best = { scale, columns }
  }
  const tall = Math.max(...(best?.columns ?? [[]]).map((col) => col.reduce((a, c) => a + c.h + GAP_Y, -GAP_Y)))
  const depth = new Map<string, number>()
  let x = 0
  for (const col of best?.columns ?? []) {
    const room = Math.min(GAP_Y * 2.5, (tall - col.reduce((a, c) => a + c.h, 0)) / Math.max(1, col.length - 1))
    let y = (tall - col.reduce((a, c) => a + c.h, 0) - Math.max(GAP_Y, room) * (col.length - 1)) / 2
    for (const c of col) {
      if (!depth.has(c.module)) depth.set(c.module, [0, -60, -120, -30, -90][depth.size % 5])
      c.ids.forEach((id, i) => { const n = byId.get(id)!; n.tx! += x; n.ty! += y; n.tz = depth.get(c.module)! + (i ? ((i % 5) - 2) * 9 : 0) })
      y += c.h + Math.max(GAP_Y, room)
    }
    x += Math.max(...col.map((c) => c.w)) + GAP_X
  }
  return best?.scale ?? 1
}

/** The area some functions cover, labels included. */
export function bounds(nodes: VNode[], scale = 1): Box {
  const b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }
  for (const n of nodes) {
    const w = (n.text!.length * CHAR + (n.more ? 26 : 0)) / scale + 14
    b.x0 = Math.min(b.x0, n.tx! - (n.side === "left" ? w : 10)); b.x1 = Math.max(b.x1, n.tx! + (n.side === "left" ? 10 : w))
    b.y0 = Math.min(b.y0, n.ty! - (n.side === "above" ? 24 : 12)); b.y1 = Math.max(b.y1, n.ty! + 12)
  }
  return b
}

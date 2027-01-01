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

export type Layout = { kind: "flow" | "around" | "map"; focus?: number | null }

export function arrange(all: VNode[], links: VLink[], view: { w: number; h: number }, how: Layout) {
  const nodes = all.filter((n) => !n.rest), rest = all.filter((n) => n.rest)
  {
    const run = (f: number) => (how.kind === "map" ? map(nodes, links, view, f) : how.kind === "around" && how.focus != null && nodes.some((n) => n.id === how.focus) ? around(nodes, links, view, how.focus, f) : place(nodes, links, view, f))
    // Names keep their size on screen. When the whole has to shrink to fit, they need more room in the layout.
    let s = run(1)
    if (how.kind !== "map") { if (s < 0.97) run(Math.min(1.7, 1 / s)) }
    else for (let f = 1, i = 0; i < 5 && s * f < 0.97 && f < 4; i++) { f = Math.min(4, Math.max(f * 1.15, 1 / s)); s = run(f) }
  }
  if (rest.length) aside(rest, nodes)
}

/** What was on screen before stays, faded and smaller, to the left of the new picture. */
function aside(rest: VNode[], nodes: VNode[]) {
  const b = bounds(nodes)
  for (const n of rest) { n.text ??= clip(n.label ?? n.name, 26); n.more = n.kids = 0; n.tx ??= 0; n.ty ??= 0; n.side ??= "right" }
  const xs = rest.map((n) => n.tx!), ys = rest.map((n) => n.ty!)
  const x1 = Math.max(...xs), w = x1 - Math.min(...xs), h = Math.max(...ys) - Math.min(...ys), mid = (Math.max(...ys) + Math.min(...ys)) / 2
  const s = Math.min(0.7, Math.max(260, b.y1 - b.y0) / Math.max(h, 1), 520 / Math.max(w, 1))
  for (const n of rest) { n.tx = b.x0 - 70 - (x1 - n.tx!) * s; n.ty = (b.y0 + b.y1) / 2 + (n.ty! - mid) * s; n.tz = -60 }
}

const links_of = (nodes: VNode[], links: VLink[]) => {
  const byId = new Map(nodes.map((n) => [n.id, n])), out = new Map<number, number[]>(), into = new Map<number, number[]>()
  for (const l of links) if (l.from !== l.to && byId.has(l.from) && byId.has(l.to)) { out.set(l.from, [...(out.get(l.from) ?? []), l.to]); into.set(l.to, [...(into.get(l.to) ?? []), l.from]) }
  return { byId, out, into }
}

/** Calls that only this function leads to here: what its − would hide. The function everything is about stays. */
function own(nodes: VNode[], out: Map<number, number[]>, into: Map<number, number[]>, keep?: number) {
  for (const n of nodes) n.kids = (out.get(n.id) ?? []).filter((b) => b !== keep && into.get(b)!.length === 1).length
}

/** One function in the middle: callers in columns to its left, calls in columns to its right. */
function around(nodes: VNode[], links: VLink[], view: { w: number; h: number }, focus: number, f: number) {
  const narrow = view.w < 480, row = BASE * (1 + (f - 1) * 0.8)
  const { byId, out, into } = links_of(nodes, links)
  for (const n of nodes) { n.text = clip(n.label ?? n.name, narrow ? 28 : 30); n.more = Math.max(0, n.calls - (out.get(n.id)?.length ?? 0)); n.tz = 0 }
  own(nodes, out, into, focus)
  for (const l of links) l.side = l.from !== focus && l.to !== focus
  const level = new Map([[focus, 0]])
  for (const todo = [focus]; todo.length;) {
    const a = todo.shift()!, d = level.get(a)!
    if (d <= 0) for (const b of into.get(a) ?? []) if (!level.has(b)) { level.set(b, d - 1); todo.push(b) }
    if (d >= 0) for (const b of out.get(a) ?? []) if (!level.has(b)) { level.set(b, d + 1); todo.push(b) }
  }
  for (let changed = true; changed;) { // the rest: next to whatever they connect to
    changed = false
    for (const n of nodes) if (!level.has(n.id)) {
      const a = (into.get(n.id) ?? []).find((x) => level.has(x)), b = (out.get(n.id) ?? []).find((x) => level.has(x))
      if (a !== undefined) { level.set(n.id, level.get(a)! + 1 || 1); changed = true } else if (b !== undefined) { level.set(n.id, level.get(b)! - 1 || -1); changed = true } // only the centre stands at 0
    }
  }
  const loose = nodes.filter((n) => !level.has(n.id))
  const width = (n: VNode) => (n.text!.length * CHAR + (n.more ? 18 + String(n.more).length * 6 : n.kids ? 18 : 0)) * f + 16
  if (narrow) {
    const order = nodes.filter((n) => level.has(n.id)).sort((a, b) => level.get(a.id)! - level.get(b.id)!)
    const low = Math.min(...level.values())
    let y = 0, w = 0
    for (const n of [...order, ...loose]) { const d = level.has(n.id) ? Math.min(3, level.get(n.id)! - low) : 1; n.tx = 8 + d * 34; n.ty = y += row; n.side = "right"; w = Math.max(w, n.tx + width(n)) }
    return Math.min(view.w / w, view.h / Math.max(y, 1))
  }
  const cols = new Map<number, VNode[]>()
  for (const n of nodes) if (level.has(n.id)) cols.set(level.get(n.id)!, [...(cols.get(level.get(n.id)!) ?? []), n])
  const fit = Math.max(8, Math.floor(view.h / row))
  const centre = byId.get(focus)!
  centre.tx = 0; centre.ty = 0; 
  let left = 0, right = 0, top = 0
  const column = (d: number, dir: 1 | -1) => {
    const list = cols.get(d)!
    const near = (n: VNode) => { const s = (dir > 0 ? into : out).get(n.id)?.map((x) => byId.get(x)!).filter((x) => level.get(x.id) === d - dir && x.ty !== undefined) ?? []; return s.length ? s.reduce((a, x) => a + x.ty!, 0) / s.length : 0 }
    if (Math.abs(d) > 1) { const k = new Map(list.map((n) => [n, near(n)])); list.sort((a, b) => k.get(a)! - k.get(b)!) }
    const onward = list.some((n) => (dir > 0 ? out : into).get(n.id)?.some((x) => level.get(x) === d + dir))
    const step = onward ? row * 1.35 : row, parts = Math.ceil(list.length / (onward ? Math.ceil(fit / 1.35) : fit)), rows = Math.ceil(list.length / parts)
    for (let c = 0; c < parts; c++) {
      const part = list.slice(c * rows, (c + 1) * rows), wide = Math.max(...part.map(width))
      part.forEach((n, i) => { n.ty = (i - (part.length - 1) / 2) * step; n.side = onward ? "above" : dir > 0 ? "right" : "left"; n.tx = dir > 0 ? right : left })
      top = Math.max(top, (part.length / 2) * step)
      if (dir > 0) right += wide + (c === parts - 1 ? 60 : 16)
      else left -= wide + (c === parts - 1 ? 60 : 16)
    }
  }
  // more callers or calls, more distance: the lines stay apart
  const tall = (d: number) => Math.min(fit, cols.get(d)?.length ?? 0) * row
  centre.side = (cols.get(1)?.length ?? 0) > (cols.get(-1)?.length ?? 0) ? "aboveleft" : "above"
  left = -Math.max(90, tall(-1) * 0.3, centre.side === "aboveleft" ? width(centre) + 24 : 0); right = Math.max(90, tall(1) * 0.3, centre.side === "above" ? width(centre) + 10 : 0)
  const most = Math.max(...cols.keys()), least = Math.min(...cols.keys())
  for (let d = 1; d <= most; d++) column(d, 1)
  for (let d = -1; d >= least; d--) column(d, -1)
  if (loose.length) { // unconnected neighbours, as a small grid below
    const wide = Math.max(...loose.map(width)) + 14, per = Math.max(1, Math.min(4, Math.floor((view.w * 0.9) / wide), Math.ceil(Math.sqrt(loose.length))))
    loose.forEach((n, i) => { n.tx = ((i % per) - (per - 1) / 2) * wide - wide / 2; n.ty = top + row * 2 + Math.floor(i / per) * row; n.side = "right" })
  }
  const b = bounds(nodes)
  return Math.min(view.w / (b.x1 - b.x0), view.h / (b.y1 - b.y0))
}

/** Parts of the codebase as a map: connected parts lie close together, names never overlap. Same input, same picture. */
function map(all: VNode[], links: VLink[], view: { w: number; h: number }, f: number) {
  for (const n of all) { n.text = clip(n.label ?? n.name, 24); n.side = "below"; n.more = n.kids = 0; n.tz = 0; n.grow = 1 + (f - 1) * 0.6 }
  const tied = new Set(links.flatMap((l) => [l.from, l.to])), nodes = all.filter((n) => tied.has(n.id)), alone = all.filter((n) => !tied.has(n.id))
  const at = new Map(nodes.map((n, i) => [n.id, i])), N = nodes.length
  const half = (n: VNode) => Math.max(size(n), (Math.max(n.text!.length, (n.sub ?? "").length * 0.9) * CHAR * 1.07 * f) / 2) + 12
  const r = nodes.map(size), hw = nodes.map(half), hh = r.map((x) => x + 27 * f)
  const aspect = Math.max(0.45, Math.min(2.4, view.w / view.h))
  const order = nodes.map((_, i) => i).sort((a, b) => r[b] - r[a])
  const x = new Array<number>(N).fill(0), y = new Array<number>(N).fill(0)
  order.forEach((i, k) => { const a = k * 2.4, d = 46 * Math.sqrt(k); x[i] = Math.cos(a) * d * aspect; y[i] = Math.sin(a) * d })
  const pull = links.filter((l) => at.has(l.from) && at.has(l.to)).map((l) => [at.get(l.from)!, at.get(l.to)!] as const)
  const ties = new Array<number>(N).fill(0)
  for (const [a, b] of pull) { ties[a]++; ties[b]++ }
  for (let t = 0; t < 400; t++) {
    const k = 1 - t / 400
    for (const [a, b] of pull) {
      const dx = x[b] - x[a], dy = y[b] - y[a], d = Math.hypot(dx, dy) || 1, m = ((d - (r[a] + r[b] + 90)) / d) * 0.12 * k
      // the better connected end moves less, so that hubs end up in the middle
      const wa = ties[b] / (ties[a] + ties[b]), wb = 1 - wa
      x[a] += dx * m * wa; y[a] += dy * m * wa; x[b] -= dx * m * wb; y[b] -= dy * m * wb
    }
    for (let a = 0; a < N; a++) {
      x[a] *= 1 - (0.004 * k) / aspect; y[a] *= 1 - 0.004 * k * aspect
      for (let b = a + 1; b < N; b++) {
        const dx = x[b] - x[a] || 0.1, dy = y[b] - y[a] || 0.1, m = (2600 * k) / (dx * dx + dy * dy + 600)
        x[a] -= dx * m; y[a] -= dy * m; x[b] += dx * m; y[b] += dy * m
      }
    }
    apart()
  }
  // use the shape of the screen
  const span = (v: number[]) => Math.max(...v) - Math.min(...v) || 1
  if (N > 2) { const k = ((span(y) + 90) * aspect) / (span(x) + 160); if (k > 1) for (let i = 0; i < N; i++) x[i] *= Math.min(k, 1.9); else for (let i = 0; i < N; i++) y[i] *= Math.min(1 / k, 1.9) }
  for (let t = 0; t < 200 && apart(); t++);
  function apart() {
    let hit = false
    for (let a = 0; a < N; a++) for (let b = a + 1; b < N; b++) {
      const dx = x[b] - x[a], dy = y[b] - y[a], ox = hw[a] + hw[b] - Math.abs(dx), oy = hh[a] + hh[b] - Math.abs(dy)
      if (ox <= 0 || oy <= 0) continue
      hit = true
      if (ox < oy) { const m = (ox / 2 + 0.5) * Math.sign(dx || 1); x[a] -= m; x[b] += m } else { const m = (oy / 2 + 0.5) * Math.sign(dy || 1); y[a] -= m; y[b] += m }
    }
    return hit
  }
  nodes.forEach((n, i) => { n.tx = x[i]; n.ty = y[i] })
  const scale = () => { const b = bounds(all); return Math.min(view.w / (b.x1 - b.x0), view.h / (b.y1 - b.y0)) }
  if (!alone.length) return scale()
  // parts without connections stand in order beside the map or below it, whichever leaves everything largest
  const b = N ? bounds(nodes) : { x0: 0, y0: 0, x1: 0, y1: 0 }, wide = Math.max(...alone.map(half)) * 2, high = Math.max(...alone.map(size)) * 2 + 40 * f
  const grid = (across: number, side: boolean) => alone.forEach((n, i) => {
    const c = i % across, d = Math.floor(i / across), down = Math.ceil(alone.length / across)
    n.tx = side ? b.x1 + 30 + wide * (c + 0.5) : (b.x0 + b.x1) / 2 + (c - (across - 1) / 2) * wide
    n.ty = side ? (b.y0 + b.y1) / 2 + (d - (down - 1) / 2) * high : b.y1 + 20 + high * (d + 0.5)
  })
  let best = [0, 1, 0]
  for (const side of N ? [true, false] : [false]) for (let k = 1; k <= Math.min(12, alone.length); k++) { grid(k, side); const s = scale(); if (s > best[0] * 1.01) best = [s, k, Number(side)] }
  grid(best[1], !!best[2])
  return best[0]
}

export const size = (n: VNode) => (n.rest ? (n.place ? 7 : 4) : n.place !== undefined ? (9 + Math.min(30, Math.sqrt(n.functions ?? 1) * 1.7)) * (n.grow ?? 1) : n.entry ? 8 : 5 + Math.min(n.callers, 10) / 5)

function place(nodes: VNode[], links: VLink[], view: { w: number; h: number }, f: number) {
  const narrow = view.w < 480, ROW = BASE * (1 + (f - 1) * 0.8)
  const max = narrow ? 30 : 26
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const out = new Map<number, number[]>(), called = new Set<number>()
  for (const l of links) if (l.from !== l.to && byId.has(l.from) && byId.has(l.to)) { out.set(l.from, [...(out.get(l.from) ?? []), l.to]); called.add(l.to) }
  for (const n of nodes) {
    n.text = clip(n.label ?? n.name, max)
    n.more = Math.max(0, n.calls - new Set(out.get(n.id)).size)
  }
  own(nodes, out, links_of(nodes, links).into)
  const width = (n: VNode) => (n.text!.length * CHAR + (n.more ? 18 + String(n.more).length * 6 : n.kids ? 18 : 0)) * f + 16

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
    if (n.side === "below") {
      const r = size(n), w = Math.max(r, (Math.max(n.text!.length, (n.sub ?? "").length * 0.9) * CHAR) / 2 / scale) + 6
      b.x0 = Math.min(b.x0, n.tx! - w); b.x1 = Math.max(b.x1, n.tx! + w); b.y0 = Math.min(b.y0, n.ty! - r - 6); b.y1 = Math.max(b.y1, n.ty! + r + 36 / scale)
      continue
    }
    if (n.side === "aboveleft") { b.x0 = Math.min(b.x0, n.tx! - (n.text!.length * CHAR + 30) / scale); b.x1 = Math.max(b.x1, n.tx! + 10); b.y0 = Math.min(b.y0, n.ty! - 24); b.y1 = Math.max(b.y1, n.ty! + 12); continue }
    const w = (n.text!.length * CHAR + (n.more ? 30 : n.kids ? 20 : 0)) / scale + 14
    b.x0 = Math.min(b.x0, n.tx! - (n.side === "left" ? w : 10)); b.x1 = Math.max(b.x1, n.tx! + (n.side === "left" ? 10 : w))
    b.y0 = Math.min(b.y0, n.ty! - (n.side === "above" ? 24 : 12)); b.y1 = Math.max(b.y1, n.ty! + 12)
  }
  return b
}

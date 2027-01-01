import type { GLink, GNode } from "./api"
import { type Layout, arrange, bounds, size as radius } from "./layout"

/** One interface over the 3D (WebGL) and 2D (canvas) graphs, so the page does not care which is in use. */
export type VNode = GNode & {
  x?: number; y?: number; z?: number; fx?: number; fy?: number; fz?: number; added: number
  label?: string; text?: string; sub?: string; more?: number; kids?: number; tx?: number; ty?: number; tz?: number; side?: "left" | "right" | "above" | "aboveleft" | "below"; moved?: boolean; grow?: number
  rest?: boolean // was on screen before the current picture; faded and out of the way
}
export type VLink = Omit<GLink, "source" | "target"> & { source: VNode | number; target: VNode | number; from: number; to: number; side?: boolean; rest?: boolean }
type Look = { node: (n: VNode) => string; link: (l: VLink) => string; background: string; text: string; faint: string; dim: string }
type Options = {
  mode: "3d" | "2d"; look: Look; mini?: HTMLCanvasElement | null
  inset: (w: number) => { t: number; b: number; l: number; r: number } // room taken by what floats over the graph
  onToggle: (n: VNode, open: boolean) => void // the small + and − beside a function
  onZoomPast: (way: "in" | "out", n: VNode | null) => void // zoomed far beyond the picture: the next level up or down
  onHover: (n: VNode | null) => void; onClick: (n: VNode) => void; onDouble: (n: VNode) => void; onLink: (l: VLink) => void; onBackground: () => void
  rank: (n: VNode) => number // higher is labelled first; below 0 faintly, −1 not at all
}
export type Engine = { set: (nodes: VNode[], links: VLink[], layout: Layout) => void; frame: (ids?: number[]) => void; fit: () => void; restyle: (look?: Look) => void; destroy: () => void; zoom: (factor: number) => void }

export function webgl(): "hardware" | "software" | null {
  try {
    const gl = document.createElement("canvas").getContext("webgl2")
    if (!gl) return null
    const info = gl.getExtension("WEBGL_debug_renderer_info")
    const name = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER))
    gl.getExtension("WEBGL_lose_context")?.loseContext()
    return /swiftshader|software|llvmpipe|basic render/i.test(name) ? "software" : "hardware"
  } catch { return null }
}

const ease = (t: number) => 1 - (1 - t) ** 3

export async function createEngine(el: HTMLElement, o: Options): Promise<Engine> {
  let look = o.look
  const is3d = o.mode === "3d", up = is3d ? -1 : 1 // the y axis points up in 3D and down in 2D
  const host = document.createElement("div")
  host.style.cssText = "position:absolute;inset:0"
  el.appendChild(host)
  // Names are drawn on a flat layer above the scene: always sharp, never overlapping, and cheap without a graphics card.
  const labels = document.createElement("canvas")
  labels.style.cssText = "position:absolute;inset:0;pointer-events:none"
  el.appendChild(labels)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const make = (is3d ? (await import("3d-force-graph")).default : (await import("force-graph")).default) as any
  const g = is3d ? new make(host, { controlType: "orbit", rendererConfig: { antialias: true, alpha: false, powerPreference: "high-performance" } }) : new make(host)
  let nodes: VNode[] = []
  let running = true, dead = false, hovered: VNode | null = null, w = 0, h = 0
  let last: { id: number; t: number } | null = null
  let move: { t0: number; from: Map<number, [number, number, number]> } | null = null
  let aim: number[] | undefined, steered = false // what the view shows; whether the user has taken over

  g.nodeId("id").nodeLabel(() => "").linkLabel(() => "")
    .nodeRelSize(1).nodeVal((n: VNode) => radius(n) ** (is3d ? 3 : 2))
    .nodeColor((n: VNode) => look.node(n)).linkColor((l: VLink) => look.link(l))
    .linkDirectionalArrowLength(is3d ? 13 : 10).linkDirectionalArrowRelPos(1).linkDirectionalArrowColor((l: VLink) => look.link(l))
    .d3Force("charge", null).d3Force("center", null).warmupTicks(0).cooldownTime(900)
    .backgroundColor(look.background)
    .onNodeHover((n: VNode | null) => { hovered = n; host.style.cursor = n ? "pointer" : ""; o.onHover(n); wake() })
    .onLinkHover((l: VLink | null) => { if (!hovered) host.style.cursor = l ? "pointer" : "" })
    .onNodeClick((n: VNode) => {
      const now = performance.now()
      if (last && last.id === n.id && now - last.t < 400) { last = null; o.onDouble(n); return }
      last = { id: n.id, t: now }
      o.onClick(n)
    })
    .onLinkClick((l: VLink) => o.onLink(l)).onBackgroundClick(() => o.onBackground())
    .onNodeDrag(() => wake())
    .onNodeDragEnd((n: VNode) => { n.fx = n.tx = n.x; n.fy = n.y; n.ty = n.y! * up; if (is3d) n.fz = n.tz = n.z; n.moved = true })
    .onEngineStop(() => { running = false; wake() })
  g.d3Force("link").strength(0) // positions come from layout.ts; the simulation only carries them to the screen
  if (is3d) g.showNavInfo(false).nodeResolution(12).nodeOpacity(1).linkOpacity(1).linkWidth((l: VLink) => (l.weight ? 0.8 + Math.log2(1 + l.weight) * 0.45 : 1.1)).linkResolution(4).linkDirectionalArrowResolution(8).linkHoverPrecision(4)
  else g.linkWidth((l: VLink) => (l.weight ? 0.8 + Math.log2(1 + l.weight) * 0.45 : 1.3)).linkHoverPrecision(6).linkLineDash((l: VLink) => (l.guess ? [4, 3] : null)).minZoom(0.1).maxZoom(8)

  // Draw only while something changes. A still graph costs nothing, which matters when the processor does the drawing.
  let until = 0, raf = 0, paused = false, frames = 0, since = 0, slow = 0, ratio = is3d ? Math.min(devicePixelRatio, 1.5) : 1
  const wake = (ms = 1500) => {
    until = Math.max(until, performance.now() + ms)
    if (dead) return
    if (paused) { paused = false; g.resumeAnimation() }
    if (!raf) { since = 0; raf = requestAnimationFrame(loop) }
  }
  function loop(now: number) {
    raf = 0
    if (dead) return
    if (move) {
      const t = Math.min(1, (now - move.t0) / 450), k = ease(Math.max(0, t))
      for (const n of nodes) { const a = move.from.get(n.id)!; n.fx = a[0] + (n.tx! - a[0]) * k; n.fy = a[1] + (n.ty! * up - a[1]) * k; if (is3d) n.fz = a[2] + (n.tz! - a[2]) * k }
      if (t >= 1) move = null
    }
    drawLabels()
    drawMini()
    frames++
    if (!since) { since = now; frames = 0 } else if (now - since > 1000) {
      const fps = (1000 * frames) / (now - since)
      if (is3d && fps < 24 && ++slow >= 2 && ratio > 0.6) { ratio = Math.max(0.6, ratio * 0.75); slow = 0; g.renderer().setPixelRatio(ratio); g.width(w).height(h) }
      since = now
      frames = 0
    }
    if (running || move || now < until) raf = requestAnimationFrame(loop)
    else { paused = true; g.pauseAnimation() }
  }
  const stir = () => wake()
  const steer = () => { steered = true; past() }
  // Zooming far out of a picture leads to the level above, zooming far into a part opens it.
  const scaleNow = () => {
    if (!is3d) return g.zoom() as number
    const c = g.cameraPosition(), t = g.controls().target
    return h / (2 * Math.tan((g.camera().fov * Math.PI) / 360) * Math.max(1, Math.hypot(c.x - t.x, c.y - t.y, c.z - t.z)))
  }
  let fitted = 1, jumped = false
  const past = () => setTimeout(() => {
    if (dead || jumped || !steered || performance.now() < calm) return
    const s = scaleNow() / fitted
    if (s < 0.5) { jumped = true; o.onZoomPast("out", null) }
    else if (s > 2.1 && nodes.some((n) => n.place !== undefined && !n.rest)) {
      const near = nodes.filter((n) => n.place !== undefined && !n.rest).map((n) => { const p = screen(n); return [Math.hypot(p.x - pointer.x, p.y - pointer.y), n] as const }).sort((a, b) => a[0] - b[0])[0]
      if (near) { jumped = true; o.onZoomPast("in", near[1]) }
    }
  }, 260)
  let calm = 0
  const pointer = { x: 0, y: 0 }
  const screen = (n: VNode): { x: number; y: number } => (is3d ? g.graph2ScreenCoords(n.x, n.y, n.z ?? 0) : g.graph2ScreenCoords(n.x, n.y))
  // the + and − are drawn with the names, so their clicks are caught before the graph sees them
  const pillAt = (e: PointerEvent | MouseEvent) => { const r = el.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top; pointer.x = x; pointer.y = y; return pills.find((p) => x > p.x0 - 5 && x < p.x1 + 5 && y > p.y0 - 5 && y < p.y1 + 5) }
  let pressed: number | null = null
  const pill = (e: PointerEvent | MouseEvent) => {
    const p = pillAt(e)
    if (e.type === "pointermove") { if (p && !e.buttons) host.style.cursor = "pointer"; else if (!hovered && host.style.cursor === "pointer" && !p) host.style.cursor = ""; return }
    if (!p) { if (e.type === "pointerdown") pressed = null; return }
    e.stopPropagation(); e.stopImmediatePropagation()
    if (e.type === "pointerdown") pressed = p.node.id
    else if (e.type === "pointerup" && pressed === p.node.id) { pressed = null; o.onToggle(p.node, p.open) }
  }
  for (const e of ["pointerdown", "pointerup", "pointermove", "mousedown", "mouseup", "click"] as const) el.addEventListener(e, pill, { capture: true })
  for (const e of ["pointerdown", "pointermove", "wheel", "touchmove", "keydown"]) el.addEventListener(e, stir, { passive: true })
  const leave = () => { if (hovered) { hovered = null; o.onHover(null); wake() } }
  el.addEventListener("pointerleave", leave)
  el.addEventListener("wheel", steer, { passive: true })
  const held = (e: PointerEvent) => { if (e.buttons && !hovered) steer() }
  el.addEventListener("pointermove", held, { passive: true })

  /** Room for the graph between the toolbar, the legend and the buttons. */
  const inset = () => o.inset(w)
  const room = () => { const i = inset(); return { w: Math.max(120, w - i.l - i.r), h: Math.max(120, h - i.t - i.b) } }

  function look_at(list: VNode[], most: number, ms: number) {
    if (!list.length || !w) return
    const i = inset(), r = room()
    let b = bounds(list), s = most
    for (let k = 0; k < 5; k++) { b = bounds(list, s); s = Math.min(most, r.w / (b.x1 - b.x0), r.h / (b.y1 - b.y0)) } // names do not shrink with the graph
    // the free area is not centred on the canvas
    const cx = (b.x0 + b.x1) / 2 - (i.l - i.r) / 2 / s, cy = ((b.y0 + b.y1) / 2 - (i.t - i.b) / 2 / s) * up
    fitted = s; calm = performance.now() + ms + 300
    wake(ms + 400)
    if (!is3d) { g.centerAt(cx, cy, ms); g.zoom(s, ms); return }
    const cam = g.camera(), far = h / (2 * Math.tan((cam.fov * Math.PI) / 360) * s)
    g.cameraPosition({ x: cx, y: cy, z: far }, { x: cx, y: cy, z: 0 }, ms)
  }
  const main = () => nodes.filter((n) => !n.rest)
  const whole = () => { const b = bounds(main()), r = room(); return Math.min(r.w / (b.x1 - b.x0), r.h / (b.y1 - b.y0)) }
  /** Everything when it stays readable; otherwise the functions that matter now. */
  let soon: ReturnType<typeof setTimeout> | undefined
  function frame(ids?: number[], ms = 500) { // a moment later, when the panel beside the graph has taken its space
    aim = ids
    steered = false
    clearTimeout(soon)
    soon = setTimeout(() => { if (!dead) { resize(); aimAt(aim, ms) } }, 50)
  }
  function aimAt(ids: number[] | undefined, ms: number) {
    if (!nodes.length) return
    const some = ids && new Set(ids)
    const big = nodes.length && nodes.every((n) => n.rest || n.place !== undefined) ? 1.6 : 1.35
    if (!some || whole() >= 0.85) return look_at(main(), big, ms)
    look_at(nodes.filter((n) => some.has(n.id)), 1.1, ms)
  }

  let laid = { w: 1, h: 1, links: [] as VLink[], how: { kind: "flow" } as Layout }
  /** Gives every function its place and lets it glide there. */
  function lay() {
    const r = room()
    laid = { ...laid, ...r }
    const kept = new Map(nodes.filter((n) => n.moved).map((n) => [n.id, [n.tx!, n.ty!, n.tz ?? 0]])) // where the user dragged it
    arrange(nodes, laid.links, r, laid.how)
    for (const n of nodes) { const k = kept.get(n.id); if (k) [n.tx, n.ty, n.tz] = k }
    move = { t0: performance.now() + 30, from: new Map(nodes.map((n) => [n.id, n.x === undefined ? [n.tx!, n.ty! * up, n.tz!] : [n.x, n.y!, n.z ?? 0]])) }
    for (const n of nodes) { const a = move.from.get(n.id)!; n.x = n.fx = a[0]; n.y = n.fy = a[1]; if (is3d) n.z = n.fz = a[2] }
    running = true
    wake(2000)
  }

  function resize(force = false) {
    const r = el.getBoundingClientRect()
    if (!force && Math.abs(r.width - w) < 1 && Math.abs(r.height - h) < 1) return
    w = Math.floor(r.width); h = Math.floor(r.height)
    g.width(w).height(h)
    const d = Math.min(devicePixelRatio, 2)
    labels.width = w * d; labels.height = h * d
    labels.style.width = w + "px"; labels.style.height = h + "px"
    if (nodes.length && !steered) { // the shape of the free space changed, so the picture should too
      const r = room()
      if (Math.abs(r.w / laid.w - 1) > 0.08 || Math.abs(r.h / laid.h - 1) > 0.08) lay()
      frame(aim, 400)
    }
    wake()
  }

  function drawLabels() {
    const c = labels.getContext("2d")!
    const d = labels.width / Math.max(w, 1)
    c.setTransform(d, 0, 0, d, 0, 0)
    c.clearRect(0, 0, w, h)
    c.textBaseline = "middle"; c.lineJoin = "round"
    const cam = is3d ? g.cameraPosition() : null, look3 = is3d ? g.controls().target : null
    const vx = look3 ? look3.x - cam.x : 0, vy = look3 ? look3.y - cam.y : 0, vz = look3 ? look3.z - cam.z : 0
    const per = is3d ? h / (2 * Math.tan((g.camera().fov * Math.PI) / 360)) : 0
    const scale = is3d ? 0 : g.zoom()
    const taken: number[][] = [], found: Pill[] = []
    const list = nodes.map((n) => [o.rank(n) + (n === hovered ? 1000 : 0), n] as const).filter(([r]) => r > -1).sort((a, b) => b[0] - a[0])
    for (const [r, n] of list) {
      if (n.x === undefined || !n.text) continue
      let s = scale
      if (cam) {
        const len = Math.hypot(vx, vy, vz) || 1, along = ((n.x - cam.x) * vx + (n.y! - cam.y) * vy + ((n.z ?? 0) - cam.z) * vz) / len
        if (along <= 1) continue // behind the viewer
        s = per / along
      }
      const p = is3d ? g.graph2ScreenCoords(n.x, n.y, n.z ?? 0) : g.graph2ScreenCoords(n.x, n.y)
      if (p.x < -60 || p.y < -20 || p.x > w + 60 || p.y > h + 20) continue
      const bold = !!n.entry || r >= 900 || n.place !== undefined
      c.font = `${bold ? 600 : 500} 12px "Geist Variable", system-ui, sans-serif`
      const t = n === hovered ? (n.label ?? n.name) : n.text, tw = c.measureText(t).width
      const more = n.rest || n.place !== undefined ? "" : n.more ? `+${n.more}` : n.kids ? "−" : "", mw = more ? 14 + more.length * 6 : 0
      const off = radius(n) * s + 5
      const x0 = n.side === "left" ? p.x - off - tw - mw : n.side === "above" ? p.x - 4 : n.side === "aboveleft" ? p.x - tw - mw + 2 : n.side === "below" ? p.x - tw / 2 : p.x + off, y = n.side === "above" || n.side === "aboveleft" ? p.y - radius(n) * s - 10 : n.side === "below" ? p.y + radius(n) * s + 11 : p.y
      const sub = n.side === "below" && !n.rest ? n.sub : undefined
      const box = [x0 - 2, y - 8, x0 + tw + mw + 2, y + (sub ? 22 : 8)]
      if (r < 1000 && taken.some((b) => b[0] < box[2] && b[2] > box[0] && b[1] < box[3] && b[3] > box[1])) continue
      taken.push(box)
      c.strokeStyle = look.background; c.lineWidth = 4; c.strokeText(t, x0, y)
      c.fillStyle = r < 0 ? look.dim : look.text; c.fillText(t, x0, y)
      if (sub) { c.font = '400 11px "Geist Variable", system-ui, sans-serif'; const sw = c.measureText(sub).width; c.strokeText(sub, p.x - sw / 2, y + 14); c.fillStyle = look.faint; c.fillText(sub, p.x - sw / 2, y + 14) }
      if (more) {
        c.font = '600 10.5px "Geist Variable", system-ui, sans-serif'
        const a = x0 + tw + 5, b = a + mw - 5
        c.beginPath(); c.roundRect(a, y - 7.5, b - a, 15, 7.5); c.fillStyle = look.background; c.fill(); c.lineWidth = 1; c.strokeStyle = look.faint; c.stroke()
        c.fillStyle = look.text; c.textAlign = "center"; c.fillText(more, (a + b) / 2, y + 0.5); c.textAlign = "start"
        found.push({ x0: a, y0: y - 7.5, x1: b, y1: y + 7.5, node: n, open: !!n.more })
      }
    }
    shownLabels = taken
    pills = found
  }
  type Pill = { x0: number; y0: number; x1: number; y1: number; node: VNode; open: boolean }
  let pills: Pill[] = []

  /** The overview map: everything as dots, and a frame around what is in view. */
  let small: { s: number; x: number; y: number } | null = null
  function drawMini() {
    const m = o.mini
    if (!m || !m.clientWidth || !nodes.length || nodes[0].x === undefined) { small = null; return }
    const d = Math.min(devicePixelRatio, 2), mw = m.clientWidth, mh = m.clientHeight
    if (m.width !== mw * d) { m.width = mw * d; m.height = mh * d }
    const c = m.getContext("2d")!
    c.setTransform(d, 0, 0, d, 0, 0); c.clearRect(0, 0, mw, mh)
    const xs = nodes.map((n) => n.x!), ys = nodes.map((n) => n.y! * up)
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys)
    const s = Math.min((mw - 20) / Math.max(x1 - x0, 60), (mh - 20) / Math.max(y1 - y0, 40))
    small = { s, x: mw / 2 - ((x0 + x1) / 2) * s, y: mh / 2 - ((y0 + y1) / 2) * s }
    for (const n of nodes) { c.fillStyle = look.node(n); c.beginPath(); c.arc(n.x! * s + small.x, n.y! * up * s + small.y, n.place !== undefined ? Math.max(1.8, radius(n) * s) : 1.8, 0, 7); c.fill() }
    const k = scaleNow(), t = is3d ? g.controls().target : g.centerAt(), vw = (w / k) * s, vh = (h / k) * s
    c.strokeStyle = look.text; c.lineWidth = 1; c.strokeRect(Math.max(0.5, t.x * s + small.x - vw / 2), Math.max(0.5, t.y * up * s + small.y - vh / 2), Math.min(vw, mw - 1), Math.min(vh, mh - 1))
  }
  const fly = (e: PointerEvent) => {
    if (!small || !e.buttons) return
    const r = o.mini!.getBoundingClientRect(), x = (e.clientX - r.left - small.x) / small.s, y = ((e.clientY - r.top - small.y) / small.s) * up
    steered = true
    wake(700)
    if (!is3d) return void g.centerAt(x, y, 150)
    const c = g.cameraPosition(), t = g.controls().target
    g.cameraPosition({ x: c.x - t.x + x, y: c.y - t.y + y, z: c.z }, { x, y, z: t.z }, 150)
  }
  o.mini?.addEventListener("pointerdown", fly); o.mini?.addEventListener("pointermove", fly)
  let shownLabels: number[][] = []

  resize(true)
  if (is3d) g.renderer().setPixelRatio(ratio)
  // where things are on screen, for tests/graph.mjs
  ;(window as unknown as Record<string, unknown>).__atlasAt = () => nodes.filter((n) => n.x !== undefined).map((n) => { const p = is3d ? g.graph2ScreenCoords(n.x, n.y, n.z ?? 0) : g.graph2ScreenCoords(n.x, n.y); return { id: n.id, name: n.name, calls: n.calls, more: n.more, kids: n.kids, place: n.place, rest: !!n.rest, x: p.x, y: p.y } })
  ;(window as unknown as Record<string, unknown>).__atlasPills = () => pills.map((p) => ({ id: p.node.id, name: p.node.name, open: p.open, x: (p.x0 + p.x1) / 2, y: (p.y0 + p.y1) / 2 }))
  ;(window as unknown as Record<string, unknown>).__atlasLabels = () => shownLabels.length
  const seen = new ResizeObserver(() => resize())
  seen.observe(el)
  return {
    set(next, links, layout) {
      jumped = false
      nodes = next
      laid = { ...laid, links, how: layout }
      lay()
      g.graphData({ nodes: next, links })
    },
    frame, fit: () => frame(undefined),
    zoom(f) {
      wake(700)
      pointer.x = w / 2; pointer.y = h / 2
      steer()
      if (!is3d) return void g.zoom(g.zoom() * f, 250)
      const c = g.cameraPosition(), t = g.controls().target
      g.cameraPosition({ x: t.x + (c.x - t.x) / f, y: t.y + (c.y - t.y) / f, z: t.z + (c.z - t.z) / f }, t, 250)
    },
    restyle(next) {
      if (next) { look = next; g.backgroundColor(look.background) }
      g.nodeColor(g.nodeColor()).linkColor(g.linkColor()).linkDirectionalArrowColor(g.linkDirectionalArrowColor())
      wake()
    },
    destroy() {
      dead = true
      clearTimeout(soon)
      cancelAnimationFrame(raf)
      seen.disconnect()
      for (const e of ["pointerdown", "pointermove", "wheel", "touchmove", "keydown"]) el.removeEventListener(e, stir)
      for (const e of ["pointerdown", "pointerup", "pointermove", "mousedown", "mouseup", "click"] as const) el.removeEventListener(e, pill, { capture: true })
      o.mini?.removeEventListener("pointerdown", fly); o.mini?.removeEventListener("pointermove", fly)
      el.removeEventListener("pointerleave", leave); el.removeEventListener("wheel", steer); el.removeEventListener("pointermove", held)
      g._destructor?.()
      host.remove(); labels.remove()
    },
  }
}

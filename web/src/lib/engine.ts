import type { GLink, GNode } from "./api"
import { arrange, bounds } from "./layout"

/** One interface over the 3D (WebGL) and 2D (canvas) graphs, so the page does not care which is in use. */
export type VNode = GNode & {
  x?: number; y?: number; z?: number; fx?: number; fy?: number; fz?: number; added: number
  label?: string; text?: string; more?: number; tx?: number; ty?: number; tz?: number; side?: "left" | "right" | "above"; moved?: boolean
}
export type VLink = Omit<GLink, "source" | "target"> & { source: VNode | number; target: VNode | number; from: number; to: number; side?: boolean }
type Look = { node: (n: VNode) => string; link: (l: VLink) => string; background: string; text: string; faint: string }
type Options = {
  mode: "3d" | "2d"; look: Look
  onHover: (n: VNode | null) => void; onClick: (n: VNode) => void; onDouble: (n: VNode) => void; onLink: (l: VLink) => void; onBackground: () => void
  rank: (n: VNode) => number // higher is labelled first; below 0 is never labelled
}
export type Engine = { set: (nodes: VNode[], links: VLink[]) => void; frame: (ids?: number[]) => void; fit: () => void; restyle: (look?: Look) => void; destroy: () => void; zoom: (factor: number) => void }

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

const radius = (n: VNode) => (n.entry ? 8 : 5 + Math.min(n.callers, 10) / 5)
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
  if (is3d) g.showNavInfo(false).nodeResolution(12).nodeOpacity(1).linkOpacity(1).linkWidth(1.1).linkResolution(4).linkDirectionalArrowResolution(8).linkHoverPrecision(4)
  else g.linkWidth(1.3).linkHoverPrecision(6).linkLineDash((l: VLink) => (l.guess ? [4, 3] : null)).minZoom(0.1).maxZoom(8)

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
  const steer = () => { steered = true }
  for (const e of ["pointerdown", "pointermove", "wheel", "touchmove", "keydown"]) el.addEventListener(e, stir, { passive: true })
  const leave = () => { if (hovered) { hovered = null; o.onHover(null); wake() } }
  el.addEventListener("pointerleave", leave)
  el.addEventListener("wheel", steer, { passive: true })
  const held = (e: PointerEvent) => { if (e.buttons && !hovered) steer() }
  el.addEventListener("pointermove", held, { passive: true })

  /** Room for the graph between the toolbar, the legend and the buttons. */
  const inset = () => (w < 640 ? { t: 104, b: 44, l: 10, r: 10 } : { t: 62, b: 92, l: 20, r: 62 })
  const room = () => { const i = inset(); return { w: Math.max(120, w - i.l - i.r), h: Math.max(120, h - i.t - i.b) } }

  function look_at(list: VNode[], most: number, ms: number) {
    if (!list.length || !w) return
    const i = inset(), r = room()
    let b = bounds(list), s = most
    for (let k = 0; k < 5; k++) { b = bounds(list, s); s = Math.min(most, r.w / (b.x1 - b.x0), r.h / (b.y1 - b.y0)) } // names do not shrink with the graph
    // the free area is not centred on the canvas
    const cx = (b.x0 + b.x1) / 2 - (i.l - i.r) / 2 / s, cy = ((b.y0 + b.y1) / 2 - (i.t - i.b) / 2 / s) * up
    wake(ms + 400)
    if (!is3d) { g.centerAt(cx, cy, ms); g.zoom(s, ms); return }
    const cam = g.camera(), far = h / (2 * Math.tan((cam.fov * Math.PI) / 360) * s)
    g.cameraPosition({ x: cx, y: cy, z: far }, { x: cx, y: cy, z: 0 }, ms)
  }
  const whole = () => { const b = bounds(nodes), r = room(); return Math.min(r.w / (b.x1 - b.x0), r.h / (b.y1 - b.y0)) }
  /** Everything when it stays readable; otherwise the functions that matter now. */
  function frame(ids?: number[], ms = 500) {
    aim = ids
    steered = false
    if (!nodes.length) return
    const some = ids && new Set(ids)
    if (!some || whole() >= 0.85) return look_at(nodes, 1.35, ms)
    look_at(nodes.filter((n) => some.has(n.id)), 1.1, ms)
  }

  function resize(force = false) {
    const r = el.getBoundingClientRect()
    if (!force && Math.abs(r.width - w) < 1 && Math.abs(r.height - h) < 1) return
    w = Math.floor(r.width); h = Math.floor(r.height)
    g.width(w).height(h)
    const d = Math.min(devicePixelRatio, 2)
    labels.width = w * d; labels.height = h * d
    labels.style.width = w + "px"; labels.style.height = h + "px"
    if (nodes.length && !steered) frame(aim, 250)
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
    const taken: number[][] = []
    const list = nodes.map((n) => [o.rank(n) + (n === hovered ? 1000 : 0), n] as const).filter(([r]) => r >= 0).sort((a, b) => b[0] - a[0])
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
      const bold = !!n.entry || r >= 900
      c.font = `${bold ? 600 : 500} 12px "Geist Variable", system-ui, sans-serif`
      const t = n === hovered ? (n.label ?? n.name) : n.text, tw = c.measureText(t).width
      const more = n.more ? `+${n.more}` : "", mw = more ? 5 + more.length * 6.5 : 0
      const off = radius(n) * s + 5
      const x0 = n.side === "left" ? p.x - off - tw - mw : n.side === "above" ? p.x - 4 : p.x + off, y = n.side === "above" ? p.y - radius(n) * s - 9 : p.y
      const box = [x0 - 2, y - 8, x0 + tw + mw + 2, y + 8]
      if (r < 1000 && taken.some((b) => b[0] < box[2] && b[2] > box[0] && b[1] < box[3] && b[3] > box[1])) continue
      taken.push(box)
      c.strokeStyle = look.background; c.lineWidth = 4; c.strokeText(t, x0, y)
      c.fillStyle = look.text; c.fillText(t, x0, y)
      if (more) { c.font = '500 10.5px "Geist Variable", system-ui, sans-serif'; c.strokeText(more, x0 + tw + 5, y); c.fillStyle = look.faint; c.fillText(more, x0 + tw + 5, y) }
    }
    shownLabels = taken
  }
  let shownLabels: number[][] = []

  resize(true)
  if (is3d) g.renderer().setPixelRatio(ratio)
  // where things are on screen, for tests/graph.mjs
  ;(window as unknown as Record<string, unknown>).__atlasAt = () => nodes.filter((n) => n.x !== undefined).map((n) => { const p = is3d ? g.graph2ScreenCoords(n.x, n.y, n.z ?? 0) : g.graph2ScreenCoords(n.x, n.y); return { id: n.id, name: n.name, calls: n.calls, more: n.more, x: p.x, y: p.y } })
  ;(window as unknown as Record<string, unknown>).__atlasLabels = () => shownLabels.length
  const seen = new ResizeObserver(() => resize())
  seen.observe(el)
  return {
    set(next, links) {
      const before = new Map(next.map((n) => [n.id, n.moved ? [n.tx!, n.ty!, n.tz ?? 0] : null]))
      nodes = next
      arrange(next, links, room())
      for (const n of next) { const kept = before.get(n.id); if (kept) [n.tx, n.ty, n.tz] = kept } // where the user dragged it
      move = { t0: performance.now() + 30, from: new Map(next.map((n) => [n.id, n.x === undefined ? [n.tx!, n.ty! * up, n.tz!] : [n.x, n.y!, n.z ?? 0]])) }
      for (const n of next) { const a = move.from.get(n.id)!; n.x = n.fx = a[0]; n.y = n.fy = a[1]; if (is3d) n.z = n.fz = a[2] }
      running = true
      g.graphData({ nodes: next, links })
      wake(2000)
    },
    frame, fit: () => frame(undefined),
    zoom(f) {
      wake(700)
      steered = true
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
      cancelAnimationFrame(raf)
      seen.disconnect()
      for (const e of ["pointerdown", "pointermove", "wheel", "touchmove", "keydown"]) el.removeEventListener(e, stir)
      el.removeEventListener("pointerleave", leave); el.removeEventListener("wheel", steer); el.removeEventListener("pointermove", held)
      g._destructor?.()
      host.remove(); labels.remove()
    },
  }
}

import type { GLink, GNode } from "./api"

/** One interface over the 3D (WebGL) and 2D (canvas) force graphs, so the page does not care which is in use. */
export type VNode = GNode & { x?: number; y?: number; z?: number; fx?: number; fy?: number; fz?: number; added: number; label?: string }
export type VLink = Omit<GLink, "source" | "target"> & { source: VNode | number; target: VNode | number; from: number; to: number }
type Look = { node: (n: VNode) => string; link: (l: VLink) => string; background: string; text: string; halo: string }
type Options = {
  mode: "3d" | "2d"; look: Look
  onHover: (n: VNode | null) => void; onClick: (n: VNode) => void; onDouble: (n: VNode) => void; onLink: (l: VLink) => void; onBackground: () => void
  rank: (n: VNode) => number // higher is labelled first; below 0 is never labelled
}
export type Engine = { set: (nodes: VNode[], links: VLink[], fit: boolean) => void; focus: (n: VNode) => void; fit: (ms?: number) => void; restyle: (look?: Look) => void; resize: () => void; destroy: () => void; zoom: (factor: number) => void }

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

const size = (n: VNode) => (n.entry ? 5 : 2.5 + Math.min(n.callers, 12) / 4)

export async function createEngine(el: HTMLElement, o: Options): Promise<Engine> {
  let look = o.look
  const is3d = o.mode === "3d"
  const host = document.createElement("div")
  host.style.cssText = "position:absolute;inset:0"
  el.appendChild(host)
  // Names are drawn on a flat layer above the scene: always sharp, never overlapping, and cheap without a graphics card.
  const labels = document.createElement("canvas")
  labels.style.cssText = "position:absolute;inset:0;pointer-events:none"
  el.appendChild(labels)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const make = (is3d ? (await import("3d-force-graph")).default : (await import("force-graph")).default) as any
  const g = is3d ? new make(host, { controlType: "orbit", rendererConfig: { antialias: false, alpha: false, powerPreference: "high-performance" } }) : new make(host)
  let nodes: VNode[] = []
  let running = true, fitNext = false, dead = false, hovered: VNode | null = null, w = 0, h = 0
  let last: { id: number; t: number } | null = null, timer = 0

  g.nodeId("id").nodeLabel(() => "").linkLabel(() => "")
    .nodeVal((n: VNode) => size(n) ** (is3d ? 3 : 2) / (is3d ? 64 : 16)).nodeRelSize(4)
    .nodeColor((n: VNode) => look.node(n)).linkColor((l: VLink) => look.link(l))
    .linkDirectionalArrowLength(is3d ? 4.5 : 5).linkDirectionalArrowRelPos(0.9).linkDirectionalArrowColor((l: VLink) => look.link(l))
    .dagMode("td").dagLevelDistance(is3d ? 42 : 46).onDagError(() => {}) // calls run downwards; loops are allowed
    .d3VelocityDecay(0.35).warmupTicks(40).cooldownTicks(90)
    .backgroundColor(look.background)
    .onNodeHover((n: VNode | null) => { hovered = n; host.style.cursor = n ? "pointer" : ""; o.onHover(n); wake() })
    .onLinkHover((l: VLink | null) => { if (!hovered) host.style.cursor = l ? "pointer" : "" })
    .onNodeClick((n: VNode) => {
      const now = performance.now()
      clearTimeout(timer)
      if (last && last.id === n.id && now - last.t < 400) { last = null; o.onDouble(n); return }
      last = { id: n.id, t: now }
      o.onClick(n)
      timer = window.setTimeout(() => focus(n), 420) // after a possible second click, so the node does not move away from the pointer
    })
    .onLinkClick((l: VLink) => o.onLink(l)).onBackgroundClick(() => o.onBackground())
    .onNodeDrag(() => wake())
    .onNodeDragEnd((n: VNode) => { n.fx = n.x; n.fy = n.y; if (is3d) n.fz = n.z })
    .onEngineStop(() => { running = false; if (fitNext) { fitNext = false; fit(500) } wake() })
  g.d3Force("charge").strength(is3d ? -70 : -90).distanceMax(260)
  g.d3Force("link").distance(is3d ? 38 : 42)
  if (is3d) g.showNavInfo(false).nodeResolution(8).nodeOpacity(1).linkOpacity(0.75).linkHoverPrecision(5).enableNodeDrag(true)
  else g.linkWidth(1.2).linkHoverPrecision(6).linkLineDash((l: VLink) => (l.guess ? [3, 3] : null)).minZoom(0.1).maxZoom(8)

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
    drawLabels()
    frames++
    if (!since) { since = now; frames = 0 } else if (now - since > 1000) {
      const fps = (1000 * frames) / (now - since)
      ;(window as unknown as Record<string, unknown>).__atlasFps = Math.round(fps)
      if (is3d && fps < 24 && ++slow >= 2 && ratio > 0.6) { ratio = Math.max(0.6, ratio * 0.75); slow = 0; g.renderer().setPixelRatio(ratio); resize(true) }
      since = now
      frames = 0
    }
    if (running || now < until) raf = requestAnimationFrame(loop)
    else { paused = true; g.pauseAnimation() }
  }
  const stir = () => wake()
  for (const e of ["pointerdown", "pointermove", "wheel", "touchmove", "keydown"]) el.addEventListener(e, stir, { passive: true })

  const leave = () => { if (hovered) { hovered = null; o.onHover(null); wake() } }
  el.addEventListener("pointerleave", leave)

  function resize(force = false) {
    const r = el.getBoundingClientRect()
    if (!force && Math.abs(r.width - w) < 1 && Math.abs(r.height - h) < 1) return
    w = Math.floor(r.width); h = Math.floor(r.height)
    g.width(w).height(h)
    const d = Math.min(devicePixelRatio, 2)
    labels.width = w * d; labels.height = h * d
    labels.style.width = w + "px"; labels.style.height = h + "px"
    wake()
  }

  function drawLabels() {
    const c = labels.getContext("2d")!
    const d = labels.width / Math.max(w, 1)
    c.setTransform(d, 0, 0, d, 0, 0)
    c.clearRect(0, 0, w, h)
    c.textAlign = "center"; c.textBaseline = "top"; c.lineJoin = "round"
    const cam = is3d ? g.cameraPosition() : null, look3 = is3d ? g.controls().target : null
    const vx = look3 ? look3.x - cam.x : 0, vy = look3 ? look3.y - cam.y : 0, vz = look3 ? look3.z - cam.z : 0
    const taken: number[][] = []
    const list = nodes.map((n) => [o.rank(n) + (n === hovered ? 1000 : 0), n] as const).filter(([r]) => r >= 0).sort((a, b) => b[0] - a[0])
    let shown = 0
    for (const [r, n] of list) {
      if (n.x === undefined || shown > 70) continue
      if (cam && (n.x - cam.x) * vx + (n.y! - cam.y) * vy + ((n.z ?? 0) - cam.z) * vz <= 0) continue // behind the viewer
      const p = is3d ? g.graph2ScreenCoords(n.x, n.y, n.z ?? 0) : g.graph2ScreenCoords(n.x, n.y)
      if (p.x < -40 || p.y < -20 || p.x > w + 40 || p.y > h + 20) continue
      c.font = `${r >= 100 ? 600 : 500} ${r >= 100 ? 13 : 12}px "Geist Variable", system-ui, sans-serif`
      const full = n.label ?? n.name
      const t = full.length > 40 ? full.slice(0, 18) + "…" + full.slice(-20) : full
      const tw = c.measureText(t).width, x0 = p.x - tw / 2 - 3, y0 = p.y + 7
      const box = [x0, y0, x0 + tw + 6, y0 + 16]
      if (r < 1000 && taken.some((b) => b[0] < box[2] && b[2] > box[0] && b[1] < box[3] && b[3] > box[1])) continue
      taken.push(box)
      shown++
      c.strokeStyle = look.halo; c.lineWidth = 4; c.strokeText(t, p.x, y0 + 1)
      c.fillStyle = look.text; c.globalAlpha = r >= 1 ? 1 : 0.75; c.fillText(t, p.x, y0 + 1); c.globalAlpha = 1
    }
  }

  function focus(n: VNode) {
    if (n.x === undefined) return
    wake(1400)
    if (!is3d) { g.centerAt(n.x, n.y, 600); if (g.zoom() < 1.2) g.zoom(1.6, 600); return }
    // keep the viewing direction and come to a comfortable distance
    const c = g.cameraPosition(), t = g.controls().target
    const dx = c.x - t.x, dy = c.y - t.y, dz = c.z - t.z, len = Math.hypot(dx, dy, dz) || 1, dist = Math.min(len, 210)
    g.cameraPosition({ x: n.x + (dx / len) * dist, y: n.y! + (dy / len) * dist, z: (n.z ?? 0) + (dz / len) * dist }, { x: n.x, y: n.y, z: n.z ?? 0 }, 700)
  }
  const fit = (ms = 500) => { wake(ms + 600); g.zoomToFit(ms, Math.min(w, h) < 500 ? 24 : is3d ? 30 : 60) }

  resize(true)
  // where things are on screen, for tests/graph.mjs
  ;(window as unknown as Record<string, unknown>).__atlasAt = () => nodes.filter((n) => n.x !== undefined).map((n) => { const p = is3d ? g.graph2ScreenCoords(n.x, n.y, n.z ?? 0) : g.graph2ScreenCoords(n.x, n.y); return { id: n.id, name: n.name, calls: n.calls, x: p.x, y: p.y } })
  const seen = new ResizeObserver(() => resize())
  seen.observe(el)
  return {
    set(next, links, refit) {
      nodes = next
      running = true
      fitNext = refit
      // wide graphs get taller steps, so that they fill the screen instead of a thin band
      const wide = Math.sqrt(Math.max(next.length, 12) / 12) * Math.min(1.6, Math.max(0.8, h / Math.max(w, 1) + 0.5))
      g.dagLevelDistance((is3d ? 40 : 46) * Math.max(1, wide))
      g.graphData({ nodes: next, links })
      if (refit) setTimeout(() => !dead && fit(0), 60)
      wake(2500)
    },
    focus, fit, resize: () => resize(),
    zoom(f) {
      wake(700)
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
      clearTimeout(timer)
      cancelAnimationFrame(raf)
      seen.disconnect()
      el.removeEventListener("pointerleave", leave)
      for (const e of ["pointerdown", "pointermove", "wheel", "touchmove", "keydown"]) el.removeEventListener(e, stir)
      g._destructor?.()
      host.remove(); labels.remove()
    },
  }
}

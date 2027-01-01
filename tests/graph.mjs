// Drives the call graph in headless Chrome, which like many laptops draws WebGL in software.
//   node tests/graph.mjs <out-dir> <git-url | codebase> [expected-calls.json]
// With a URL it adds the codebase through the page and reports when the graph appeared. Expected calls: [[callerFile, caller, callee, line], …]
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
const [out, what, expected] = process.argv.slice(2), base = process.env.ATLAS_URL || "http://127.0.0.1:8200"
mkdirSync(out, { recursive: true })
const exe = process.env.CHROME || (process.platform === "win32" ? "C:/Program Files/Google/Chrome/Application/chrome.exe" : "google-chrome")
const br = spawn(exe, ["--headless=new", "--remote-debugging-port=9379", "--no-first-run", "--enable-unsafe-swiftshader", ...(process.env.NO_WEBGL ? ["--disable-gpu", "--disable-3d-apis"] : []), "--user-data-dir=" + mkdtempSync(path.join(tmpdir(), "atlas-graph-")), "about:blank"], { stdio: "ignore" })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let t; for (let i = 0; i < 60 && !t; i++) { await sleep(300); t = await fetch("http://127.0.0.1:9379/json").then((r) => r.json()).then((l) => l.find((x) => x.type === "page")).catch(() => null) }
const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise((r) => (ws.onopen = r))
let id = 0; const wait = new Map(), errors = []
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id) wait.get(d.id)(d.result ?? d.error); else if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text) }
const cdp = (method, params = {}) => new Promise((r) => { wait.set(++id, r); ws.send(JSON.stringify({ id, method, params })) })
const js = async (e) => { const r = await cdp("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description); return r.result?.value }
const shot = async (n) => writeFileSync(path.join(out, n + ".png"), Buffer.from((await cdp("Page.captureScreenshot")).data, "base64"))
const until = async (e, label, ms = 30000) => { const s = Date.now(); while (Date.now() - s < ms) { if (await js(e)) return Date.now() - s; await sleep(60) } await shot("failed"); throw Error("timed out: " + label + "\n" + (await js("document.body.innerText.slice(0,500)"))) }
const box = (sel, name) => js(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(sel)})].filter(e=>e.getClientRects().length).find(e=>${name ? `((e.ariaLabel||'')+' '+(e.innerText||'')).includes(${JSON.stringify(name)})` : "true"});if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`)
const mouse = (type, p, o = {}) => cdp("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button: "left", clickCount: 1, ...o })
const click = async (sel, name) => { const p = await box(sel, name); if (!p) throw Error(`nothing to click: ${sel} ${name ?? ""}`); await mouse("mousePressed", p); await mouse("mouseReleased", p) }
const size = async (w, h) => { await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 }); await sleep(400) }
const type = async (sel, s) => { await js(`document.querySelector(${JSON.stringify(sel)}).focus()`); await cdp("Input.insertText", { text: s }) }
const enter = async () => { for (const k of ["keyDown", "keyUp"]) await cdp("Input.dispatchKeyEvent", { type: k, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: k === "keyDown" ? "\r" : undefined }) }
const shown = `/\\d+ of [\\d,]+ functions/.test(document.body.innerText)&&!!document.querySelector('[data-graph] canvas')`
const panelName = "document.querySelector('aside[aria-label=Function] h2')?.innerText"
const fps = async (label) => { // turn the graph with the mouse and count frames
  await js("window.__n=0;window.__go=true;(function f(){window.__n++;window.__go&&requestAnimationFrame(f)})()")
  const c = await box("[data-graph]"); await mouse("mouseMoved", c, { button: "none" }); await mouse("mousePressed", { x: c.x - 250, y: c.y + 120 }); const s = Date.now()
  for (let i = 0; i < 60; i++) { await mouse("mouseMoved", { x: c.x - 250 + i * 6, y: c.y + 120 + Math.sin(i / 8) * 30 }, { buttons: 1 }); await sleep(30) }
  const n = await js("window.__go=false,window.__n"); await mouse("mouseReleased", c); await sleep(300); console.log(`  ${label}: ${((1000 * n) / (Date.now() - s)).toFixed(0)} frames/s while turning`)
}
let code = 0
try {
  for (const d of ["Runtime", "Page"]) await cdp(d + ".enable")
  await size(1400, 900)
  let name = what
  if (what.includes("://")) {
    name = what.split("/").pop()
    await cdp("Page.navigate", { url: base + "/add" }); await until("!!document.querySelector('#url')", "add form"); await type("#url", what); const s = Date.now(); await enter()
    await until(`location.pathname.startsWith('/c/')`, "graph page", 240000); name = decodeURIComponent((await js("location.pathname")).split("/")[2])
    await until(shown, "graph"); console.log(`ok ${what}: graph on screen ${((Date.now() - s) / 1000).toFixed(1)} s after pasting the URL`)
    const j = (await fetch(base + "/api/codebases").then((r) => r.json())).jobs.find((x) => x.repo === name); if (j) console.log("  import:", JSON.stringify({ shown: j.shown, state: j.state, stage: j.stage, pct: j.pct }))
  } else { const s = Date.now(); await cdp("Page.navigate", { url: `${base}/c/${name}/graph` }); await until(shown, "graph"); console.log(`ok ${name}: graph on screen in ${Date.now() - s} ms`) }
  const mode = await js("document.querySelector('[data-graph]').dataset.graph"); console.log("  mode:", mode, "|", await js("document.body.innerText.match(/\\d+ of [\\d,]+ functions/)[0]"))
  if (await js("document.documentElement.scrollHeight>innerHeight+1||document.documentElement.scrollWidth>innerWidth+1")) throw Error("the page scrolls")
  await sleep(4500); await shot(`${name}-${mode}`)
  if (!process.env.NO_FPS) { await fps(mode); await sleep(2500); await js("window.__n=0"); await shot(`${name}-turned`) }

  const api = (p) => fetch(`${base}/api/codebases/${encodeURIComponent(name)}/graph/${p}`).then((r) => r.json())
  // --- the mouse on the graph itself
  const where = async () => { const o = await js("(()=>{const r=document.querySelector('[data-graph]').getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height}})()"); return (await js("window.__atlasAt()")).map((n) => ({ ...n, sx: n.x, sy: n.y, x: n.x + o.x, y: n.y + o.y })).filter((n) => n.sx > 20 && n.sx < o.w - 70 && n.sy > 70 && n.sy < o.h - 90) }
  const lonely = (ns) => ns.map((n) => [Math.min(...ns.filter((m) => m !== n).map((m) => Math.hypot(m.x - n.x, m.y - n.y))), n]).sort((a, b) => b[0] - a[0]).map(([, n]) => n)
  const mice = async (label) => {
    await click("button", "Reset"); await sleep(4200)
    const a = lonely(await where()).find((n) => n.calls > 0)
    await mouse("mouseMoved", a, { button: "none" }); await sleep(250); await mouse("mouseMoved", { x: a.x + 1, y: a.y }, { button: "none" })
    await until(`document.body.innerText.includes(${JSON.stringify(a.name + " · ")})`, "hover names " + a.name, 4000); await shot(`${name}-${label}-hover`)
    await mouse("mousePressed", a); await mouse("mouseReleased", a); await until(`${panelName}===${JSON.stringify(a.name)}`, "click opens " + a.name, 6000)
    await until("!!document.querySelector('aside pre')", "source"); await sleep(1500)
    await click("button", "Reset"); await sleep(4200)
    const now = await where(), by = new Map(now.map((n) => [n.id, n])), gap = (m) => Math.min(...now.map((n) => Math.hypot(n.x - m.x, n.y - m.y)))
    const mid = (l, f = 0.5) => { const p = by.get(l.source), q = by.get(l.target); return { x: p.x + (q.x - p.x) * f, y: p.y + (q.y - p.y) * f } }
    const ls = (await api("../graph?cap=120")).links.filter((l) => l.kind === "call" && by.has(l.source) && by.has(l.target)).map((l) => [gap(mid(l)), l]).sort((x, y) => y[0] - x[0]).slice(0, 6)
    let line = null
    for (const [, l] of ls) for (const f of [0.5, 0.4, 0.6]) {
      if (line) break
      const m = mid(l, f); await mouse("mouseMoved", { x: m.x + 2, y: m.y }, { button: "none" }); await sleep(200); await mouse("mouseMoved", m, { button: "none" }); await sleep(250); await mouse("mousePressed", m); await mouse("mouseReleased", m); await sleep(900)
      line = await js("[...document.querySelectorAll('aside p')].map(e=>e.innerText).find(t=>/ (calls|hands over|may run) .*line \\d+/.test(t))")
      if (!line && (await js("!!document.querySelector('aside[aria-label=Function]')"))) { await click("aside button", "Close"); await sleep(600) }
    }
    if (!line) throw Error("clicking a link shows no call line"); await until("!!document.querySelector('aside pre .bg-amber-500\\\\/20')", "the call line is marked", 4000); await shot(`${name}-${label}-link`)
    await click("button", "Reset"); await sleep(4200)
    const n0 = (await js("window.__atlasAt()")).length, full = await Promise.all(lonely(await where()).slice(0, 25).map(async (n) => ({ n, d: await api("node/" + n.id) })))
    const on = new Set((await js("window.__atlasAt()")).map((n) => n.id)), b = full.find(({ d }) => d.callees.some((c) => !on.has(c.id)))?.n
    if (b) { for (const c of [1, 2]) { await mouse("mousePressed", b, { clickCount: c }); await mouse("mouseReleased", b, { clickCount: c }); await sleep(60) } await until(`window.__atlasAt().length>${n0}`, "double-click shows the next calls", 6000) }
    const more = (await js("window.__atlasAt()")).length - n0; await sleep(2500)
    const c = lonely(await where())[0]; await mouse("mouseMoved", c, { button: "none" }); await sleep(250); await mouse("mousePressed", c); for (let i = 1; i <= 8; i++) { await mouse("mouseMoved", { x: c.x + i * 8, y: c.y + i * 5 }, { buttons: 1 }); await sleep(30) } await mouse("mouseReleased", { x: c.x + 64, y: c.y + 40 }); await sleep(900)
    const d = (await where()).find((n) => n.id === c.id), far = d ? Math.hypot(d.x - c.x, d.y - c.y) : 99
    if (far < 25) throw Error(`dragging ${c.name} moved it only ${far.toFixed(0)} px`)
    console.log(`  ${label} mouse: hover ok, click ok, link "${line}", double-click ${b ? "+" + more : "nothing hidden to add"}, drag ${far.toFixed(0)} px`)
  }

  // --- known calls: right direction, right line, reachable on screen
  let good = 0; const list = expected ? JSON.parse(readFileSync(expected, "utf8")) : []
  for (const [file, caller, callee, line] of list) {
    const a = (await api(`search?q=${encodeURIComponent(caller)}`)).find((n) => n.file === file && n.name === caller); const d = a && (await api("node/" + a.id))
    const c = d?.callees.find((x) => x.name === callee && x.lines.includes(line)), back = d?.from.some((x) => x.name === callee)
    if (c && !back) good++; else console.log("  MISSING", file, caller, "->", callee, line, d ? d.callees.map((x) => x.name + ":" + x.lines).slice(0, 12).join(" ") : "caller not found")
  }
  if (list.length) { console.log(`  known calls: ${good} of ${list.length}`); if (good < list.length) code = 1 }

  // --- find, panel, follow a call in the code, trace, path
  const first = list[0] ?? (await api("../graph?cap=60")).links.filter((l) => l.kind === "call").map((l) => l.source)[0]
  const q = list[0]?.[1] ?? (await api("node/" + first)).name
  if (!process.env.NO_MOUSE) { await mice(mode); if (mode === "3d") { await click("button", "Switch to 2D"); await sleep(1500); await mice("2d"); await click("button", "Switch to 3D"); await sleep(1500) } }
  await type("#find", q); await until("!!document.querySelector('#found button')", "search results"); await enter()
  await until(`${panelName}===${JSON.stringify(q)}&&!!document.querySelector('aside pre')`, "panel for " + q); await sleep(1900); await shot(`${name}-function`)
  const call = await js("(()=>{const b=document.querySelector('aside pre [data-call]');return b?{t:b.title}:null})()")
  if (call) { await click("aside pre [data-call]"); await until(`${panelName}!==${JSON.stringify(q)}&&!!document.querySelector('aside pre')`, "call in the code moves the graph"); console.log("  code link:", q, "->", await js(panelName)); await sleep(1500); await shot(`${name}-called`) }
  const end = await js(panelName)
  await type("#find", q); await until("!!document.querySelector('#found button')", "results"); await enter(); await until(`${panelName}===${JSON.stringify(q)}&&/Trace from here/.test(document.querySelector('aside').innerText)`, "back")
  await click("aside button", "Trace from here"); await until("/sets in motion/.test(document.body.innerText)", "trace"); await sleep(2500); await shot(`${name}-trace`)
  if (call) { await type("#find", q); await until("!!document.querySelector('#found button')", "results"); await enter(); await until(`${panelName}===${JSON.stringify(q)}&&/Path to/.test(document.querySelector('aside').innerText)`, "back"); await click("aside button", "Path to"); await until("/Choose the other function/.test(document.body.innerText)", "path prompt"); await type("#find", end); await until("!!document.querySelector('#found button')", "results"); await enter(); await until("/Path: |other way/.test(document.body.innerText)", "path"); console.log("  " + (await js("document.body.innerText.match(/Path: .*|The calls run the other way.*/)[0]"))); await sleep(2000); await shot(`${name}-path`) }
  await click("button", "Reset"); await until("/Starting points and what they call/.test(document.body.innerText)", "reset")
  if (mode === "3d") { await click("button", "Switch to 2D"); await until("document.querySelector('[data-graph]').dataset.graph==='2d'&&!!document.querySelector('[data-graph] canvas')", "2D"); await sleep(3500); await shot(`${name}-2d`); if (!process.env.NO_FPS) await fps("2d"); await click("button", "Switch to 3D"); await sleep(2500); const m = await js("document.querySelector('[data-graph]').dataset.graph"); if (m !== "3d") throw Error("did not return to 3D: " + (await js("document.querySelector('[data-sonner-toaster]')?.innerText"))) }
  await size(390, 800); await sleep(3000); await shot(`${name}-phone`)
  if (await js("document.documentElement.scrollWidth>innerWidth+1")) throw Error("scrolls sideways on a phone")
  await type("#find", q); await until("!!document.querySelector('#found button')", "results"); await enter(); await until("!!document.querySelector('aside pre')", "panel"); await sleep(1800); await shot(`${name}-phone-function`)
  if (errors.length) throw Error("console errors:\n" + errors.join("\n"))
  console.log(code ? "FAILED" : "graph ok")
} catch (e) { console.error("FAILED", e.message, errors.join("\n")); code = 1 }
cdp("Browser.close"); setTimeout(() => { br.kill(); process.exit(code) }, 400)

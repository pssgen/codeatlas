// Headless Chrome for the interface tests, driven with real mouse and keyboard events.
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

export const base = process.env.ATLAS_URL || "http://127.0.0.1:8200"
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function browser(out, flags = []) {
  if (out) mkdirSync(out, { recursive: true })
  const port = 9300 + Math.floor(Math.random() * 600), profile = mkdtempSync(path.join(tmpdir(), "atlas-ui-"))
  const exe = process.env.CHROME || (process.platform === "win32" ? "C:/Program Files/Google/Chrome/Application/chrome.exe" : "google-chrome")
  const br = spawn(exe, ["--headless=new", `--remote-debugging-port=${port}`, "--no-first-run", "--enable-unsafe-swiftshader", "--window-size=1400,850", "--user-data-dir=" + profile, ...flags, "about:blank"], { stdio: "ignore" })
  let t
  for (let i = 0; i < 100 && !t; i++) { await sleep(300); t = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).then((l) => l.find((x) => x.type === "page")).catch(() => null) }
  const ws = new WebSocket(t.webSocketDebuggerUrl)
  await new Promise((r) => (ws.onopen = r))
  let id = 0
  const wait = new Map(), errors = []
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data)
    if (d.id) wait.get(d.id)(d.result ?? d.error)
    else if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text)
    else if (d.method === "Log.entryAdded" && d.params.entry.level === "error" && d.params.entry.source !== "network") errors.push(d.params.entry.text)
  }
  const b = { errors, profile }
  b.cdp = (method, params = {}) => new Promise((r) => { wait.set(++id, r); ws.send(JSON.stringify({ id, method, params })) })
  b.js = async (e) => { const r = await b.cdp("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description); return r.result?.value }
  b.shot = async (n) => { if (out) writeFileSync(path.join(out, n + ".png"), Buffer.from((await b.cdp("Page.captureScreenshot")).data, "base64")) }
  b.until = async (e, label, ms = 20000) => { for (const s = Date.now(); Date.now() - s < ms; await sleep(40)) if (await b.js(e)) return Date.now() - s; await b.shot("failed"); throw Error("timed out: " + label + "\n" + (await b.js("document.body.innerText.slice(0,700)"))) }
  b.size = async (w, h) => { await b.cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 }); await sleep(350) }
  b.mouse = (type, p, o = {}) => b.cdp("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button: "left", clickCount: 1, ...o })
  b.press = async (p) => { await b.mouse("mouseMoved", p, { button: "none" }); await sleep(120); await b.mouse("mousePressed", p); await b.mouse("mouseReleased", p) }
  const finder = (sel, name) => `[...document.querySelectorAll(${JSON.stringify(sel)})].filter(e=>e.getClientRects().length).find(e=>${name ? `((e.ariaLabel||'')+' '+(e.innerText||'')).includes(${JSON.stringify(name)})` : "true"})`
  b.click = async (sel, name) => {
    await b.until(`!!(${finder(sel, name)})`, `something to click: ${sel} ${name ?? ""}`)
    await b.press(await b.js(`(()=>{const e=${finder(sel, name)};e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+Math.min(r.height/2,300)}})()`))
  }
  const CODE = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, "[": 219, "]": 221, "/": 191, "?": 191, "+": 187, "-": 189 }
  b.key = async (key, o = {}) => { for (const type of ["keyDown", "keyUp"]) await b.cdp("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: CODE[key] ?? key.toUpperCase().charCodeAt(0), text: type !== "keyDown" ? undefined : key === "Enter" ? "\r" : key.length === 1 ? key : undefined, ...o }) }
  b.type = async (sel, s) => { await b.js(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});e.focus();e.select()})()`); await b.cdp("Input.insertText", { text: s }) }
  b.go = async (p) => { await b.cdp("Page.navigate", { url: base + p }); await b.until("document.readyState==='complete'&&!!document.querySelector('header')", p) }
  b.noScroll = async (what) => { if (await b.js("document.documentElement.scrollWidth>innerWidth+1||document.documentElement.scrollHeight>innerHeight+1")) { await b.shot("failed"); throw Error("the page scrolls: " + what) } }

  // --- the graph
  b.settled = async (label = "the graph", ms = 30000) => { await b.until("!!window.__atlasAt&&window.__atlasAt().length>0", label, ms); let last = ""; for (let i = 0; i < 40; i++) { const s = await b.js("JSON.stringify(window.__atlasAt().slice(0,12).map(n=>[n.id,Math.round(n.x),Math.round(n.y)]))"); if (s === last) return; last = s; await sleep(220) } }
  /** What is on the graph, with positions on the page. */
  b.graph = () => b.js("(()=>{const r=document.querySelector('[data-graph]').getBoundingClientRect();return window.__atlasAt().map(n=>({...n,x:n.x+r.x,y:n.y+r.y,in:n.x>0&&n.y>0&&n.x<r.width&&n.y<r.height}))})()")
  b.pills = () => b.js("(()=>{const r=document.querySelector('[data-graph]').getBoundingClientRect();return window.__atlasPills().map(n=>({...n,x:n.x+r.x,y:n.y+r.y}))})()")
  /** Type into the bar and press Enter. */
  b.ask = async (q) => { await b.type("#bar", q); await sleep(30); await b.key("Enter") }
  b.title = () => b.js("document.querySelector('aside h2')?.innerText")
  b.trail = () => b.js("[...document.querySelectorAll('nav[aria-label=\"Steps taken\"] button[title]')].map(e=>e.innerText)")
  b.close = async (code) => { void b.cdp("Browser.close"); await sleep(400); br.kill(); process.exit(code) }
  for (const d of ["Runtime", "Page", "DOM", "Log"]) await b.cdp(d + ".enable")
  return b
}

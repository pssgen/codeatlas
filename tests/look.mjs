// Opening view of the graph, measured and photographed: node tests/look.mjs <out-dir> <codebase> ...
// A view of under 20 functions need not fill the space.
// Checks that names are readable and not cut, functions are spread over the space, and links are long enough to follow.
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
const [out, ...names] = process.argv.slice(2), base = process.env.ATLAS_URL || "http://127.0.0.1:8200"
mkdirSync(out, { recursive: true })
const exe = process.env.CHROME || (process.platform === "win32" ? "C:/Program Files/Google/Chrome/Application/chrome.exe" : "google-chrome")
const br = spawn(exe, ["--headless=new", "--remote-debugging-port=9380", "--no-first-run", "--enable-unsafe-swiftshader", "--user-data-dir=" + mkdtempSync(path.join(tmpdir(), "atlas-look-")), "about:blank"], { stdio: "ignore" })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let t; for (let i = 0; i < 60 && !t; i++) { await sleep(300); t = await fetch("http://127.0.0.1:9380/json").then((r) => r.json()).then((l) => l.find((x) => x.type === "page")).catch(() => null) }
const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise((r) => (ws.onopen = r))
let id = 0; const wait = new Map(), errors = []
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id) wait.get(d.id)(d.result ?? d.error); else if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails.exception?.description) }
const cdp = (method, params = {}) => new Promise((r) => { wait.set(++id, r); ws.send(JSON.stringify({ id, method, params })) })
const js = async (e) => (await cdp("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true })).result?.value
await cdp("Runtime.enable"); await cdp("Page.enable")
let bad = 0
for (const [w, h] of [[1400, 850], [390, 800]]) for (const mode of ["3d", "2d"]) for (const name of names) {
  await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 })
  await cdp("Page.navigate", { url: `${base}/c/${name}/graph` }); await sleep(300)
  if ((await js("localStorage.getItem('graph-mode')")) !== mode) { await js(`localStorage.setItem('graph-mode','${mode}')`); await cdp("Page.reload"); await sleep(300) }
  for (let i = 0; i < 150 && !(await js("!!window.__atlasAt&&window.__atlasAt().length>0")); i++) await sleep(100)
  await sleep(1900)
  const r = await js(`(()=>{const b=document.querySelector('[data-graph]').getBoundingClientRect(),n=window.__atlasAt();const x=n.map(a=>a.x),y=n.map(a=>a.y);let near=1e9;for(const a of n)for(const c of n)if(a!==c)near=Math.min(near,Math.hypot(a.x-c.x,a.y-c.y));
    return {functions:n.length,named:window.__atlasLabels(),width:Math.round(100*(Math.max(...x)-Math.min(...x))/b.width),height:Math.round(100*(Math.max(...y)-Math.min(...y))/b.height),closest:Math.round(near),outside:n.filter(a=>a.x<0||a.y<0||a.x>b.width||a.y>b.height).length,mode:document.querySelector('[data-graph]').dataset.graph}})()`)
  const ok = r.named >= r.functions * 0.95 && !r.outside && r.closest >= 14 && r.mode === mode && (r.width >= 45 || r.height >= 55 || r.functions < 20)
  if (!ok) bad++
  console.log(ok ? "ok  " : "FAIL", name, w, JSON.stringify(r))
  writeFileSync(path.join(out, `${name}-${w}-${mode}.png`), Buffer.from((await cdp("Page.captureScreenshot")).data, "base64"))
}
if (errors.length) { console.log("console errors:", errors.slice(0, 3).join("\n")); bad++ }
cdp("Browser.close"); setTimeout(() => { br.kill(); process.exit(bad ? 1 : 0) }, 400)

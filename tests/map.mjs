// Checks the map's layout at two widths: node tests/map.mjs <out-dir> <path> ...   e.g. /c/mcp/parts   (ATLAS_URL to change the server)
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
const [out, ...paths] = process.argv.slice(2), base = process.env.ATLAS_URL || "http://127.0.0.1:8200"
mkdirSync(out, { recursive: true })
const exe = process.env.CHROME || (process.platform === "win32" ? "C:/Program Files/Google/Chrome/Application/chrome.exe" : "google-chrome")
const br = spawn(exe, ["--headless=new", "--remote-debugging-port=9378", "--no-first-run", "--user-data-dir=" + mkdtempSync(path.join(tmpdir(), "atlas-map-")), "about:blank"], { stdio: "ignore" })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let t; for (let i = 0; i < 60 && !t; i++) { await sleep(300); t = await fetch("http://127.0.0.1:9378/json").then((r) => r.json()).then((l) => l.find((x) => x.type === "page")).catch(() => null) }
const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise((r) => (ws.onopen = r))
let id = 0; const wait = new Map(); ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id) wait.get(d.id)(d.result ?? d.error) }
const cdp = (method, params = {}) => new Promise((r) => { wait.set(++id, r); ws.send(JSON.stringify({ id, method, params })) })
const js = async (e) => (await cdp("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true })).result?.value
let bad = 0
for (const p of paths) for (const w of [1400, 390]) {
  await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: w > 500 ? 900 : 800, deviceScaleFactor: 1, mobile: w < 500 })
  if (!p.startsWith("/")) throw Error(`not a path: ${p} (in Git Bash set MSYS_NO_PATHCONV=1)`)
  await cdp("Page.navigate", { url: "about:blank" }); await sleep(100)
  const t0 = Date.now(); await cdp("Page.navigate", { url: base + p })
  for (let i = 0; i < 200 && !(await js("document.querySelectorAll('.react-flow__node,main li button.w-full').length>0")); i++) await sleep(50)
  const ms = Date.now() - t0; await sleep(700)
  const r = await js(`(()=>{const ns=[...document.querySelectorAll('.react-flow__node')],b=document.querySelector('.react-flow')?.getBoundingClientRect();
    const rs=ns.map(n=>n.getBoundingClientRect());const f=ns[0]?rs[0].width/ns[0].offsetWidth:1;
    return {boxes:ns.length,list:document.querySelectorAll('main li button.w-full').length,cut:b?rs.filter(x=>x.left<b.left-1||x.right>b.right+1||x.top<b.top-1).length:0,
      offCentre:b&&rs.length?Math.round(Math.abs((Math.min(...rs.map(x=>x.left))+Math.max(...rs.map(x=>x.right)))/2-(b.left+b.right)/2)):0,textPx:+(14*f).toFixed(1),sideways:document.documentElement.scrollWidth>innerWidth+1}})()`)
  const ok = !r.cut && r.offCentre <= 3 && r.textPx >= 10 && !r.sideways && r.boxes + r.list > 0
  if (!ok) bad++
  console.log(ok ? "ok  " : "FAIL", p, w, `${ms} ms`, JSON.stringify(r))
  writeFileSync(path.join(out, `${p.replace(/\W+/g, "_").slice(0, 60)}_${w}.png`), Buffer.from((await cdp("Page.captureScreenshot")).data, "base64"))
}
cdp("Browser.close"); setTimeout(() => { br.kill(); process.exit(bad ? 1 : 0) }, 400)

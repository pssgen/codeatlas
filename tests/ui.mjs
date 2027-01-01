// Drives the real app in headless Chrome: node tests/ui.mjs [shots-dir] [git-url]   (needs `atlas serve`)
// ASK='q1|q2' skips that and instead asks those questions in the codebase named by REPO, opening the first reference of each answer.
// Adds a codebase by Git URL, ZIP and local folder, checks map, panel, search, settings, errors, removal, and phone width.
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const [out, url = "https://github.com/pallets/itsdangerous"] = process.argv.slice(2)
const base = process.env.ATLAS_URL || "http://127.0.0.1:8200"
const exe = process.env.CHROME || (process.platform === "win32" ? "C:/Program Files/Google/Chrome/Application/chrome.exe" : "google-chrome")
const tmp = mkdtempSync(path.join(tmpdir(), "atlas-ui-"))
const br = spawn(exe, ["--headless=new", "--remote-debugging-port=9377", "--no-first-run", "--window-size=1400,900", "--user-data-dir=" + tmp + "/profile", "about:blank"], { stdio: "ignore" })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let target
for (let i = 0; i < 60 && !target; i++) { await sleep(300); target = await fetch("http://127.0.0.1:9377/json").then((r) => r.json()).then((l) => l.find((t) => t.type === "page")).catch(() => null) }
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((r) => (ws.onopen = r))
let id = 0
const wait = new Map(), errors = []
ws.onmessage = (m) => {
  const d = JSON.parse(m.data)
  if (d.id) wait.get(d.id)(d.result ?? d.error)
  else if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text)
  else if (d.method === "Log.entryAdded" && d.params.entry.level === "error" && d.params.entry.source !== "network") errors.push(d.params.entry.text)
}
export const cdp = (method, params = {}) => new Promise((r) => { wait.set(++id, r); ws.send(JSON.stringify({ id, method, params })) })
const js = async (e) => { const r = await cdp("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description); return r.result?.value }
const until = async (e, what, ms = 20000) => { for (const t = Date.now(); Date.now() - t < ms; await sleep(50)) if (await js(e)) return Date.now() - t; await shot("failed"); throw Error("timed out: " + what + "\n" + (await js("document.body.innerText.slice(0,600)"))) }
const shot = async (n) => { if (out) { mkdirSync(out, { recursive: true }); writeFileSync(path.join(out, n + ".png"), Buffer.from((await cdp("Page.captureScreenshot")).data, "base64")) } }
const text = (t) => `document.body.innerText.includes(${JSON.stringify(t)})`
const press = async (key, code = key) => { for (const type of ["keyDown", "keyUp"]) await cdp("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode: { Enter: 13, Escape: 27, Tab: 9 }[key] ?? 0, text: key === "Enter" && type === "keyDown" ? "\r" : undefined }) }
// real mouse events, because menus and tabs do not react to synthetic clicks
const click = async (sel, name) => {
  await until(`!!(${find(sel, name)})`, `${sel} ${name ?? ""}`)
  const p = await js(`(()=>{const e=${find(sel, name)};e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`)
  for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, ...p, button: "left", clickCount: 1 })
}
const find = (sel, name) => `[...document.querySelectorAll(${JSON.stringify(sel)})].filter(e=>e.offsetParent!==null||e.getClientRects().length).find(e=>${name ? `(e.innerText||e.ariaLabel||'').trim().includes(${JSON.stringify(name)})||(e.ariaLabel||'').includes(${JSON.stringify(name)})` : "true"})`
const type = async (sel, t) => { await js(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});e.focus();e.select()})()`); await cdp("Input.insertText", { text: t }) }
const setFiles = async (sel, files) => { const { root } = await cdp("DOM.getDocument"); const { nodeId } = await cdp("DOM.querySelector", { nodeId: root.nodeId, selector: sel }); await cdp("DOM.setFileInputFiles", { nodeId, files }) }
const go = async (p) => { await cdp("Page.navigate", { url: base + p }); await until("document.readyState==='complete'&&!!document.querySelector('header')", p) }
const wide = async (w, h = 900) => { await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 }); await sleep(300) }
const noOverflow = async (what) => { if (await js("document.documentElement.scrollWidth>innerWidth+1")) { await shot("failed"); throw Error("scrolls sideways: " + what) } }
const added = [], step = (...a) => console.log("ok", ...a)
const removeOne = async (name) => { await click("button", "Options for " + name); await click('[role=menuitem]', "Remove"); await until(text(`Remove ${name}?`), "confirm"); await click('[role=alertdialog] button', "Remove"); await until(`![...document.querySelectorAll('[data-sidebar=menu-button]')].some(e=>e.innerText.trim()===${JSON.stringify(name)})`, "removed"); await until("!document.querySelector('[role=alertdialog]')", "dialog closed"); await sleep(600) }

// a tiny stored ZIP, so that no archive tool is needed
function zip(files) {
  const crcT = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0 })
  const parts = [], dir = []; let off = 0
  for (const [n, c] of Object.entries(files)) {
    const name = Buffer.from(n), d = Buffer.from(c); let crc = ~0; for (const b of d) crc = crcT[(crc ^ b) & 255] ^ (crc >>> 8); crc = ~crc >>> 0
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50); h.writeUInt16LE(20, 4); h.writeUInt32LE(crc, 14); h.writeUInt32LE(d.length, 18); h.writeUInt32LE(d.length, 22); h.writeUInt16LE(name.length, 26)
    const e = Buffer.alloc(46); e.writeUInt32LE(0x02014b50); h.copy(e, 6, 4, 30); e.writeUInt32LE(off, 42); parts.push(h, name, d); dir.push(e, name); off += 30 + name.length + d.length
  }
  const size = dir.reduce((a, b) => a + b.length, 0), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(dir.length / 2, 8); end.writeUInt16LE(dir.length / 2, 10); end.writeUInt32LE(size, 12); end.writeUInt32LE(off, 16)
  return Buffer.concat([...parts, ...dir, end])
}

let code = 0
try {
  for (const d of ["Runtime", "Page", "DOM", "Log"]) await cdp(d + ".enable")
  if (process.env.ASK) {
    await go(`/c/${process.env.REPO}/ask`)
    let n = 0
    for (const q of process.env.ASK.split("|")) {
      const k = ++n
      await until("!!document.querySelector('textarea')", "question box"); await type("textarea", q); const t = Date.now(); await press("Enter")
      await until(`document.querySelectorAll('article').length>=${k}&&/Relevant code/.test([...document.querySelectorAll('article')].at(-1).innerText)`, "relevant code"); const seen = Date.now() - t; await shot(`ask-${k}-working`)
      await until(`/ s(, saved answer)?$|No answer/m.test([...document.querySelectorAll('article')].at(-1).innerText)&&!document.querySelector('article [role=status]')`, "answer", 400000)
      console.log(`\n# ${q}\n(code after ${(seen / 1000).toFixed(1)} s, answer after ${((Date.now() - t) / 1000).toFixed(0)} s)\n` + (await js("[...document.querySelectorAll('article')].at(-1).innerText")))
      await sleep(300); await shot(`ask-${k}`)
      if (await js("[...document.querySelectorAll('article')].at(-1).querySelector('[data-cite]')?.click()===undefined&&!![...document.querySelectorAll('article')].at(-1).querySelector('[data-cite]')")) { await until("!!document.querySelector('[role=dialog] [data-marked]')", "cited lines"); await sleep(500); await shot(`ask-${k}-ref`); console.log("-> opened:", await js("[...document.querySelectorAll('[role=dialog] [data-marked]')].slice(0,3).map(e=>e.innerText).join(' / ')")); await press("Escape"); await sleep(400) }
    }
    throw 0
  }
  const before = (await fetch(base + "/api/codebases").then((r) => r.json())).codebases.map((c) => c.name)

  // --- Git URL
  await go("/add"); await until("!!document.querySelector('#url')", "form"); await shot("add")
  await type("#url", "not a url"); await press("Enter"); await until(text("does not look like a repository address"), "bad address message"); await shot("add-error")
  await type("#url", url); const t0 = Date.now(); await press("Enter")
  await until(text("Adding codebase"), "progress"); await shot("progress")
  const name = url.split("/").pop(); added.push(name)
  await until(`location.pathname.startsWith('/c/')&&/of [\\d,]+ functions/.test(document.body.innerText)`, "graph after adding", 180000)
  step("git URL to graph in", ((Date.now() - t0) / 1000).toFixed(1) + " s"); await sleep(500); await shot("map")

  // --- parts, panel, source
  await until("!document.querySelector('[role=tab][disabled]')", "everything stored", 120000)
  await click("[role=tab]", "Parts"); await until("document.querySelectorAll('.react-flow__node').length>0", "parts"); await sleep(500); await shot("parts")
  await click(".react-flow__node"); await until(text("Depends on"), "component panel"); await sleep(400); await shot("component")
  await press("Escape"); await sleep(400)
  await click("aside button"); await until("!!document.querySelector('[role=dialog] pre')", "source"); await sleep(400); await shot("symbol"); await press("Escape"); await sleep(400)
  step("component and source panels")

  // --- search
  await click("[role=tab]", "Search"); await until("!!document.querySelector('input[type=search]')", "search"); await type("input[type=search]", "check a signature")
  step("search in", await until("document.querySelectorAll('main li').length>2", "results", 30000), "ms"); await shot("search")
  await type("input[type=search]", "zzqqxx"); await until(text("Nothing matches"), "no results")

  // --- ZIP and folder
  const proj = path.join(tmp, "ui-folder"); mkdirSync(proj); writeFileSync(path.join(proj, "a.py"), "def alpha():\n    return beta()\n\n\ndef beta():\n    return 1\n")
  writeFileSync(path.join(tmp, "ui-zip.zip"), zip({ "p/m.py": "def one():\n    return two()\n\n\ndef two():\n    return 2\n" })); writeFileSync(path.join(tmp, "ui-bad.zip"), "nope")
  await go("/add"); await click("[role=tab]", "Upload"); await until(text("Drop a ZIP"), "upload"); await shot("upload")
  await setFiles("#zip", [path.join(tmp, "ui-bad.zip")]); await until(text("not a readable ZIP"), "bad zip message"); await shot("zip-error")
  await go("/add"); await click("[role=tab]", "Upload"); await setFiles("#zip", [path.join(tmp, "ui-zip.zip")]); added.push("ui-zip")
  await until("location.pathname==='/c/ui-zip'&&/of [\\d,]+ functions/.test(document.body.innerText)", "zip map", 60000); step("ZIP upload")
  await go("/add"); await click("[role=tab]", "Upload"); await setFiles("#dir", [proj]); added.push("ui-folder")
  await until("location.pathname==='/c/ui-folder'&&/of [\\d,]+ functions/.test(document.body.innerText)", "folder upload map", 60000); step("folder upload")
  await go("/add"); await click("[role=tab]", "Local folder"); await click("button", "Browse"); await until("!!document.querySelector('[role=dialog]')&&document.querySelectorAll('[role=dialog] button').length>3", "folder picker"); await shot("browse"); await press("Escape")
  await type("#path", proj); await press("Enter"); added.push("ui-folder-2")
  await until("location.pathname==='/c/ui-folder-2'&&/of [\\d,]+ functions/.test(document.body.innerText)", "local folder map", 60000); step("local folder")

  // --- settings and asking
  await go("/settings"); await until("!!document.querySelector('#provider')", "settings"); await sleep(1500); await shot("settings")
  await click("#provider"); await until("document.querySelectorAll('[role=option]').length>8", "providers"); await shot("providers"); await press("Escape")
  await go(`/c/${name}/ask`); await until(`${text("Ask about")}||${text("Set up a model")}`, "ask"); await sleep(600); await shot("ask"); step("settings and ask pages")

  // --- phone
  await wide(390, 800)
  for (const [p, n] of [["/add", "add"], [`/c/${name}`, "graph"], [`/c/${name}/parts`, "parts"], [`/c/${name}/ask`, "ask"], [`/c/${name}/code`, "code"], ["/settings", "settings"]]) { await go(p); await sleep(900); await noOverflow(p); await shot("phone-" + n) }
  await click("button", "Toggle Sidebar"); await sleep(500); await shot("phone-menu"); await press("Escape"); await wide(1400); step("phone width")

  // --- removal
  await go("/")
  await sleep(800)
  for (const n of added.filter((n) => !before.includes(n) && (n.startsWith("ui-") || !process.env.KEEP))) await removeOne(n)
  await shot("removed"); step("removal")
  if (errors.length) throw Error("console errors:\n" + errors.join("\n"))
  console.log("ui ok")
} catch (e) { if (e !== 0) console.error("FAILED", e.message, errors.join("\n")); code = e === 0 ? 0 : 1 }
cdp("Browser.close")
setTimeout(() => { br.kill(); process.exit(code) }, 500)

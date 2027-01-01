// Drives the real app in headless Chrome: node tests/ui.mjs [shots-dir] [git-url]   (needs `codeatlas serve`)
// Adds a codebase by Git URL, ZIP and local folder, checks settings, errors, removal, and phone width. The graph itself: tests/graph.mjs.
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { base, browser, sleep } from "./browser.mjs"

const [out, url = "https://github.com/pallets/itsdangerous"] = process.argv.slice(2)
const b = await browser(out), { cdp, js, until, shot, click, type, go, errors, profile: tmp } = b, press = b.key
const text = (t) => `document.body.innerText.includes(${JSON.stringify(t)})`
const setFiles = async (sel, files) => { const { root } = await cdp("DOM.getDocument"); const { nodeId } = await cdp("DOM.querySelector", { nodeId: root.nodeId, selector: sel }); await cdp("DOM.setFileInputFiles", { nodeId, files }) }
const noOverflow = async (what) => { if (await js("document.documentElement.scrollWidth>innerWidth+1")) { await shot("failed"); throw Error("scrolls sideways: " + what) } }
const added = [], step = (...a) => console.log("ok", ...a), graph = "window.__atlasAt?.().length>0"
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
  await b.size(1400, 900)
  const before = (await fetch(base + "/api/codebases").then((r) => r.json())).codebases.map((c) => c.name)

  // --- Git URL
  await go("/add"); await until("!!document.querySelector('#url')", "form"); await shot("add")
  await type("#url", "not a url"); await press("Enter"); await until(text("does not look like a repository address"), "bad address message"); await shot("add-error")
  await type("#url", url); const t0 = Date.now(); await press("Enter")
  await until(text("Adding codebase"), "progress"); await shot("progress")
  const name = url.split("/").pop(); added.push(name)
  await until(`location.pathname.startsWith('/c/')&&${graph}`, "graph after adding", 180000)
  step("git URL to graph in", ((Date.now() - t0) / 1000).toFixed(1) + " s"); await sleep(500); await shot("map")

  // --- everything stored, and the old pages lead to the graph
  await until("!/Preparing written answers/.test(document.body.innerText)", "everything stored", 120000)
  await go(`/c/${name}/ask`); await until(`location.pathname==='/c/${name}'&&${graph}`, "old addresses"); step("ready for questions")

  // --- ZIP and folder
  const proj = path.join(tmp, "ui-folder"); mkdirSync(proj); writeFileSync(path.join(proj, "a.py"), "def alpha():\n    return beta()\n\n\ndef beta():\n    return 1\n")
  writeFileSync(path.join(tmp, "ui-zip.zip"), zip({ "p/m.py": "def one():\n    return two()\n\n\ndef two():\n    return 2\n" })); writeFileSync(path.join(tmp, "ui-bad.zip"), "nope")
  await go("/add"); await click("[role=tab]", "Upload"); await until(text("Drop a ZIP"), "upload"); await shot("upload")
  await setFiles("#zip", [path.join(tmp, "ui-bad.zip")]); await until(text("not a readable ZIP"), "bad zip message"); await shot("zip-error")
  await go("/add"); await click("[role=tab]", "Upload"); await setFiles("#zip", [path.join(tmp, "ui-zip.zip")]); added.push("ui-zip")
  await until(`location.pathname==='/c/ui-zip'&&${graph}`, "zip map", 60000); step("ZIP upload")
  await go("/add"); await click("[role=tab]", "Upload"); await setFiles("#dir", [proj]); added.push("ui-folder")
  await until(`location.pathname==='/c/ui-folder'&&${graph}`, "folder upload map", 60000); step("folder upload")
  await go("/add"); await click("[role=tab]", "Local folder"); await click("button", "Browse"); await until("!!document.querySelector('[role=dialog]')&&document.querySelectorAll('[role=dialog] button').length>3", "folder picker"); await shot("browse"); await press("Escape")
  await type("#path", proj); await press("Enter"); added.push("ui-folder-2")
  await until(`location.pathname==='/c/ui-folder-2'&&${graph}`, "local folder map", 60000); step("local folder")

  // --- settings and asking
  await go("/settings"); await until("!!document.querySelector('#provider')", "settings"); await sleep(1500); await shot("settings")
  await click("#provider"); await until("document.querySelectorAll('[role=option]').length>8", "providers"); await shot("providers"); await press("Escape")
  step("settings")

  // --- phone
  await b.size(390, 800)
  for (const [p, n] of [["/add", "add"], [`/c/${name}`, "graph"], ["/settings", "settings"]]) { await go(p); await sleep(900); await noOverflow(p); await shot("phone-" + n) }
  await click("button", "Toggle Sidebar"); await sleep(500); await shot("phone-menu"); await press("Escape"); await b.size(1400, 900); step("phone width")

  // --- removal
  await go("/")
  await sleep(800)
  for (const n of added.filter((n) => !before.includes(n) && (n.startsWith("ui-") || !process.env.KEEP))) await removeOne(n)
  await shot("removed"); step("removal")
  if (errors.length) throw Error("console errors:\n" + errors.join("\n"))
  console.log("ui ok")
} catch (e) { if (e !== 0) console.error("FAILED", e.message, errors.join("\n")); code = e === 0 ? 0 : 1 }
await b.close(code)

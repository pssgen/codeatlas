// Uses the graph like someone who sees the codebase for the first time, in headless Chrome, which draws WebGL in software like many laptops.
//   node tests/graph.mjs <out-dir> <git-url | codebase> [expected-calls.json]        MODE=2d  NO_MODEL=1  NO_FPS=1
// With a URL it adds the codebase through the page and reports when the graph appeared. Expected calls: [[callerFile, caller, callee, line], …]
import { readFileSync } from "node:fs"
import { base, browser, sleep } from "./browser.mjs"
const [out, what, expected] = process.argv.slice(2), mode = process.env.MODE || "3d"
const b = await browser(out), { js, until, click, shot } = b
let code = 0, name = what
const ok = (...a) => console.log("  ok", ...a)
const api = (p, body) => fetch(`${base}/api/codebases/${encodeURIComponent(name)}/graph/${p}`, body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json())
const must = (t, label) => { if (!t) throw Error(label) }
const title = (t, label = "panel " + t) => until(`document.querySelector('aside h2')?.innerText===${JSON.stringify(t)}`, label)
const shown = async () => (await b.graph()).filter((n) => !n.rest)
const trail = async (last) => { const t = await b.trail(); must(t.at(-1) === last, `the trail ends in "${t.at(-1)}", not "${last}"`) }
const settle = async () => { await sleep(700); await b.settled() }
/** A function or part whose place on the page is not covered by something else. */
const free = async (test) => { const ns = (await shown()).filter((n) => n.in && test(n)); for (const n of ns) if (await js(`!!document.elementFromPoint(${n.x},${n.y})?.closest('[data-graph]>[role=application]')`)) return n }
try {
  await b.size(1400, 850)
  await b.go("/settings"); await js(`localStorage.setItem('graph-mode','${mode}')`)
  if (what.includes("://")) {
    await b.go("/add"); await until("!!document.querySelector('#url')", "add form"); await b.type("#url", what); const s = Date.now(); await b.key("Enter")
    await until("location.pathname.startsWith('/c/')", "graph page", 240000); name = decodeURIComponent((await js("location.pathname")).split("/")[2])
    await b.settled(); ok(`graph on screen ${((Date.now() - s) / 1000).toFixed(1)} s after pasting the URL`)
  } else { const s = Date.now(); await b.go(`/c/${name}`); await until("window.__atlasAt?.().length>0", "overview"); ok(`${name}: overview after ${Date.now() - s} ms`) }

  // --- at a glance: parts, counts, a hint
  await settle(); await b.noScroll("overview"); await shot("1-overview")
  const parts = await shown(); must(parts.every((n) => n.place !== undefined) && parts.length > 2, "the overview shows parts"); must(parts.every((n) => n.in), "parts outside the view")
  must(await js("!!document.querySelector('[data-hint]')"), "first-use hint"); must((await js("window.__atlasLabels()")) >= parts.length * 0.95, `only ${await js("window.__atlasLabels()")} of ${parts.length} parts are named`)
  ok(`overview: ${parts.length} parts, all in view`)

  // --- into a part and back with the browser's own button
  const part = await free((n) => n.calls > 0) ?? (await free(() => true))
  await b.press(part); await until("new URLSearchParams(location.search).has('in')", "a part opens"); await settle(); await shot("2-part")
  must((await shown()).length > 1, "the part shows functions or parts"); await js("history.back()"); await until("!new URLSearchParams(location.search).has('in')", "browser back"); await settle(); await trail("Overview"); ok(`opened ${part.name} and went back`)

  // --- find a function by typing part of its name
  const list = expected ? JSON.parse(readFileSync(expected, "utf8")) : []
  const start = (await api("../graph")).nodes, pick = list[0]?.[1] ?? start.find((n) => n.calls > 1 && n.callers > 0 && start.filter((m) => m.name.split(".").at(-1) === n.name.split(".").at(-1)).length === 1 && n.name !== "main")?.name ?? start.find((n) => n.calls > 0).name
  await b.key("/"); must(await js("document.activeElement?.id==='bar'"), "/ goes to the bar"); await b.type("#bar", pick); await until("document.querySelectorAll('#suggestions [role=option]').length>0", "suggestions"); await shot("3-typing")
  await b.key("Enter"); await title(pick); await until("!!document.querySelector('aside pre')", "its code"); await settle(); await shot("4-function")
  must((await shown()).length > 1, "never a lone dot"); must(!(await js("!!document.querySelector('[data-hint]')")), "the hint goes away"); ok(`found ${pick}`)

  // --- who calls it: compared with what the source says
  const target = list[0]?.[2] ?? (await api("query", { q: `what does ${pick} call` })).refs.find((r) => !r.guess && !r.kind).name
  let t0 = Date.now(); await b.ask(`what calls ${target}`); await until(`/^What calls /.test(document.querySelector('aside h2')?.innerText??'')`, "answer"); const ms = Date.now() - t0
  await settle(); await shot("5-callers")
  const lines = await js("[...document.querySelectorAll('aside [data-ref]')].filter(e=>!e.closest('details:not([open])')).map(e=>({name:e.querySelector('span span').innerText,code:[...e.querySelectorAll('code')].map(c=>c.innerText.replace(/^\\d+\\s*/,''))}))")
  const word = target.split(".").filter((x) => !/^(__init__|constructor)$/.test(x)).at(-1); const wrong = lines.filter((l) => l.code.length && !l.code.some((c) => c.includes(word))); must(lines.length && wrong.length === 0, `callers whose line does not contain ${word}: ${JSON.stringify(wrong.slice(0, 3))}`)
  ok(`what calls ${target}: ${lines.length} places in ${ms} ms, each line names ${word}`)
  const lit = await shown(); must(lit.filter((n) => n.in).length === lit.length, "the answer is not fully in view")

  // --- a reference flies to the function and its line
  await click("aside [data-ref]"); await until("!!document.querySelector('aside pre')&&document.querySelector('aside').getAttribute('aria-label')==='Function'", "the function opens"); await until("!!document.querySelector('aside pre .bg-amber-500\\\\/20')", "its line is marked"); const caller = await b.title(); await settle(); await shot("6-caller"); ok(`opened ${caller} at the call`)
  await click("aside button", "Back to the answer"); await until(`/^What calls /.test(document.querySelector('aside h2')?.innerText??'')`, "back to the answer")

  // --- a path
  t0 = Date.now(); await b.ask(`path from ${caller} to ${target}`); await until("/^From /.test(document.querySelector('aside h2')?.innerText??'')", "path"); await settle(); must((await shown()).length >= 2, "the path is drawn"); await shot("7-path"); ok("path: " + (await js("document.querySelector('aside p').innerText")))
  // --- a count, and a follow-up without a name
  await b.ask(`how many functions call ${target}`); await until("!!document.querySelector('[data-figure]')", "count"); const figure = Number((await js("document.querySelector('[data-figure]').innerText")).replace(/\D/g, "")); ok(`how many functions call ${target}: ${figure}`)
  await b.ask("what does it call"); await until("/^What .* calls$/.test(document.querySelector('aside h2')?.innerText??'')", "follow-up with 'it'")
  // --- nothing found still leads on
  const had = (await shown()).length; await b.ask("zzqqxx"); await until("/^Nothing here is called/.test(document.querySelector('aside h2')?.innerText??'')", "a name that does not exist"); await settle(); must((await shown()).length === had, "the graph stays as it was"); await shot("8-nothing")

  // --- two questions in quick succession: the newest wins, however late the older answer is
  const ask0 = `how many functions call ${target}`, ask1 = `what does ${pick} call`
  await js(`(()=>{const f=window.__fetch=window.fetch;window.fetch=async(u,o)=>{const slow=typeof o?.body==='string'&&o.body.includes(${JSON.stringify(ask0)});const r=await f(u,o);if(slow)await new Promise(r=>setTimeout(r,1500));return r}})()`)
  await b.ask(ask0); await sleep(150); await b.ask(ask1); await title(`What ${pick} calls`); await sleep(2200); must((await b.title()) === `What ${pick} calls`, "an older answer replaced the newer one"); await trail(`What ${pick} calls`)
  await b.ask(ask0); await sleep(150); await click("header button", "Overview"); await until("new URLSearchParams(location.search).toString()===''", "overview after a pending question"); await sleep(2000); await trail("Overview"); await js("window.fetch=window.__fetch"); ok("the newest question wins")

  // --- there and back again
  const before = await b.trail(); for (let i = 0; i < 3; i++) { await click("header button", "Back"); await sleep(350) } await settle(); const earlier = await b.title()
  for (let i = 0; i < 3; i++) { await click("header button", "Forward"); await sleep(350) } await settle(); must(JSON.stringify(await b.trail()) === JSON.stringify(before), "forward returns to the same steps"); ok(`back three steps to "${earlier}", and forward again`)

  // --- + and − on the graph
  await b.ask(pick); await title(pick); await settle(); await sleep(400)
  const plus = (await b.pills()).find((p) => p.open)
  if (plus) {
    const n = (await shown()).length; await b.press(plus); await until(`window.__atlasAt().filter(n=>!n.rest).length>${n}`, "+ shows hidden calls"); await settle(); await shot("9-expanded"); const more = (await shown()).length; must((await shown()).every((x) => x.in), "after + something is out of view")
    const minus = (await b.pills()).find((p) => p.id === plus.id && !p.open)
    if (minus) { await b.press(minus); await until(`window.__atlasAt().filter(n=>!n.rest).length<${more}`, "− hides them"); await settle() }
    ok(`+ on ${plus.name} showed ${more - n} more${minus ? ", − hid them" : ""}`)
  }

  // --- the mouse: hover, click, drag
  await b.ask(pick); await title(pick); await settle()
  const a = await free((n) => n.name !== pick); await b.mouse("mouseMoved", a, { button: "none" }); await sleep(200); await b.mouse("mouseMoved", { x: a.x + 1, y: a.y }, { button: "none" }); await until(`document.querySelector('[data-status]').innerText.includes(${JSON.stringify(a.name)})`, "hover names " + a.name, 4000)
  await b.press(a); await title(a.name); await settle()
  const d = await free((n) => n.name !== a.name); await b.mouse("mouseMoved", d, { button: "none" }); await sleep(250); await b.mouse("mousePressed", d); for (let i = 1; i <= 8; i++) { await b.mouse("mouseMoved", { x: d.x + i * 7, y: d.y + i * 4 }, { buttons: 1 }); await sleep(30) } await b.mouse("mouseReleased", { x: d.x + 56, y: d.y + 32 }); await sleep(700)
  const moved = (await b.graph()).find((n) => n.id === d.id); must(Math.hypot(moved.x - d.x, moved.y - d.y) > 20, "dragging moves a function"); ok("hover, click and drag")

  // --- keys: along the calls, out, files
  await b.ask(pick); await title(pick); await settle(); await js("document.activeElement?.blur()"); await b.key("ArrowRight"); await until(`document.querySelector('aside h2')?.innerText!==${JSON.stringify(pick)}`, "→ goes to a call"); await b.key("["); await title(pick, "[ goes back"); await b.key("Escape"); await until("!document.querySelector('aside')", "Esc closes the panel")
  await b.key("o"); await until("window.__atlasAt().some(n=>n.place!==undefined&&!n.rest)", "o opens the overview"); await settle(); await trail("Overview")
  await b.key("l"); await until("document.querySelectorAll('[data-file]').length>1", "files"); await shot("10-files"); const file = await js("[...document.querySelectorAll('[data-file]')].map(e=>e.dataset.file).find(f=>/\\.\\w+$/.test(f))"); if (file) { await click(`[data-file=${JSON.stringify(file)}]`); await until("new URLSearchParams(location.search).has('in')", "file opens"); await settle(); await trail(file.split("/").pop()) } else await b.key("Escape")
  ok("keyboard and file list")

  // --- zooming far out of a part leads to the overview, zooming into a part opens it
  for (let i = 0; i < 16 && !(await js("window.__atlasAt().some(n=>n.place!==undefined&&!n.rest)")); i++) { await click("button", "Zoom out"); await sleep(480) } await until("window.__atlasAt().some(n=>n.place!==undefined&&!n.rest)", "zooming out leads up", 6000); await settle()
  const into = await free((n) => n.place !== undefined), url = await js("location.search"); for (let i = 0; i < 14 && (await js("location.search")) === url; i++) { await b.cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: into.x, y: into.y, deltaX: 0, deltaY: -240 }); await sleep(330) } must((await js("location.search")) !== url, "zooming in opens a part"); await settle(); ok("zoom out to the level above, zoom in to open")

  // --- a link opens the same view again
  await b.go(`/c/${name}?q=${encodeURIComponent("what calls " + target)}`); await until(`/^What calls /.test(document.querySelector('aside h2')?.innerText??'')`, "a link to an answer"); ok("links reopen an answer")

  if (!process.env.NO_MODEL) {
    for (const q of (process.env.ASK ?? `How does ${pick} work?`).split("|")) {
      t0 = Date.now(); await b.ask(q); await until("document.querySelectorAll('aside [data-refs] li').length>0", "matching code", 60000); const found = Date.now() - t0; await settle(); await shot("11-asking")
      await until("!document.querySelector('aside [role=status]')", "the written answer", 420000); await settle(); await shot("12-answer")
      must(await js("document.querySelectorAll('aside [data-ref]').length>0"), "the code the answer came from"); ok(`"${q}": code on the graph after ${found} ms, answer after ${((Date.now() - t0) / 1000).toFixed(0)} s\n     ${(await js("document.querySelector('aside .leading-6')?.innerText"))?.replaceAll("\n", " ")}`)
    }
  }

  // --- known calls: right direction, right line
  let good = 0
  for (const [f, from, callee, line] of list) {
    const s = (await api(`search?q=${encodeURIComponent(from)}`)).find((n) => n.file === f && n.name === from), x = s && (await api("node/" + s.id)), c = x?.callees.find((y) => y.name === callee && y.lines.includes(line))
    if (c && !x.from.some((y) => y.name === callee)) good++; else console.log("  MISSING", f, from, "->", callee, line)
  }
  if (list.length) { ok(`known calls: ${good} of ${list.length}`); if (good < list.length) code = 1 }

  if (!process.env.NO_FPS) {
    await b.ask("starting points"); await settle(); await shot("13-starts")
    await js("window.__n=0;window.__go=true;(function f(){window.__n++;window.__go&&requestAnimationFrame(f)})()"); const c = { x: 560, y: 560 }; await b.mouse("mouseMoved", c, { button: "none" }); await b.mouse("mousePressed", c); const s = Date.now()
    for (let i = 0; i < 60; i++) { await b.mouse("mouseMoved", { x: c.x + i * 5, y: c.y + Math.sin(i / 8) * 30 }, { buttons: 1 }); await sleep(30) }
    const n = await js("window.__go=false,window.__n"); await b.mouse("mouseReleased", c); ok(`${((1000 * n) / (Date.now() - s)).toFixed(0)} frames/s while turning in ${mode}`)
  }

  // --- phone
  await b.size(390, 800); await b.go(`/c/${name}`); await settle(); await shot("20-phone"); must((await shown()).every((n) => n.in), "phone: parts out of view"); await b.noScroll("phone")
  await b.ask(pick); await title(pick); await settle(); await shot("21-phone-function"); must((await shown()).every((n) => n.in), "phone: functions out of view"); await b.ask(`what calls ${target}`); await until(`/^What calls /.test(document.querySelector('aside h2')?.innerText??'')`, "phone answer"); await settle(); await shot("22-phone-answer"); await b.noScroll("phone answer"); await click("header button", "Back"); await title(pick, "phone back"); ok("phone")
  if (b.errors.length) throw Error("console errors:\n" + b.errors.join("\n"))
  console.log(code ? "FAILED" : `graph ok: ${name} ${mode}`)
} catch (e) { await shot("failed"); console.error("FAILED", e.message, b.errors.join("\n")); code = 1 }
await b.close(code)

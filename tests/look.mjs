// The first thing one sees, measured and photographed: node tests/look.mjs <out-dir> <codebase> ...
// For the overview, the starting points and one function: every name readable, nothing cut off, 3D and 2D, desktop and phone.
import { browser, sleep } from "./browser.mjs"
const [out, ...names] = process.argv.slice(2)
const b = await browser(out)
let bad = 0
for (const [w, h] of [[1400, 850], [390, 800]]) for (const mode of ["3d", "2d"]) for (const name of names) {
  await b.size(w, h); await b.go("/settings"); await b.js(`localStorage.setItem('graph-mode','${mode}');localStorage.setItem('graph-hint','1')`)
  for (const [view, url] of [["overview", ""], ["starts", "?q=starting+points"]]) {
    await b.go(`/c/${name}${url}`); await b.settled(); await sleep(900); await b.settled()
    const r = await b.js(`(()=>{const b=document.querySelector('[data-graph]').getBoundingClientRect(),n=window.__atlasAt().filter(a=>!a.rest);const x=n.map(a=>a.x),y=n.map(a=>a.y);let near=1e9;for(const a of n)for(const c of n)if(a!==c)near=Math.min(near,Math.hypot(a.x-c.x,a.y-c.y));
      return {shown:n.length,named:window.__atlasLabels(),width:Math.round(100*(Math.max(...x)-Math.min(...x))/b.width),height:Math.round(100*(Math.max(...y)-Math.min(...y))/b.height),closest:Math.round(near),outside:n.filter(a=>a.x<0||a.y<0||a.x>b.width||a.y>b.height).length,mode:document.querySelector('[data-graph]').dataset.graph}})()`)
    const ok = r.named >= Math.floor(r.shown * 0.92) && !r.outside && (r.closest >= 12 || r.shown < 2) && r.mode === mode && (r.width >= 40 || r.height >= 50 || r.shown < 20)
    if (!ok) bad++
    console.log(ok ? "ok  " : "FAIL", name, view, w, JSON.stringify(r)); await b.shot(`${name}-${view}-${w}-${mode}`)
  }
}
if (b.errors.length) { console.log("console errors:", b.errors.slice(0, 3).join("\n")); bad++ }
await b.close(bad ? 1 : 0)

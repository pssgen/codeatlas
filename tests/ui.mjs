// UI smoke test in headless Chrome: node tests/ui.mjs <repo> [screenshot-dir]   (needs `atlas serve` and an indexed repo)
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
const [repo, out] = process.argv.slice(2)
const exe = process.env.CHROME || (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : 'google-chrome')
const br = spawn(exe, ['--headless=new', '--remote-debugging-port=9377', '--no-first-run', '--window-size=1400,900', '--user-data-dir=' + mkdtempSync(path.join(tmpdir(), 'atlas-ui-')), 'about:blank'], { stdio: 'ignore' })
const sleep = ms => new Promise(r => setTimeout(r, ms))
let target
for (let i = 0; i < 60 && !target; i++) { await sleep(500); target = await fetch('http://127.0.0.1:9377/json').then(r => r.json()).then(l => l.find(t => t.type === 'page')).catch(() => null) }
const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r)
let id = 0; const wait = new Map, errors = []
ws.onmessage = m => { const d = JSON.parse(m.data); if (d.id) wait.get(d.id)(d.result ?? d.error); else if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description) }
const cdp = (method, params = {}) => new Promise(r => { wait.set(++id, r); ws.send(JSON.stringify({ id, method, params })) })
const js = async e => (await cdp('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result?.value
const until = async (e, what, ms = 30000) => { for (const t = Date.now(); Date.now() - t < ms; await sleep(100)) if (await js(e)) return; throw Error('timed out: ' + what) }
const shot = async n => { if (out) { mkdirSync(out, { recursive: true }); writeFileSync(path.join(out, n + '.png'), Buffer.from((await cdp('Page.captureScreenshot')).data, 'base64')) } }
let code = 0
try {
  await cdp('Runtime.enable'); await cdp('Page.enable')
  await cdp('Page.navigate', { url: 'http://127.0.0.1:8200/?repo=' + repo })
  await until(`document.querySelectorAll('.node').length>1 && document.readyState==='complete'`, 'map'); await shot('map')
  await js(`[...document.querySelectorAll('.node')].find(n=>A.components.find(c=>c.name===n.dataset.comp).top.length).dispatchEvent(new MouseEvent('click',{bubbles:true}))`)
  await until(`/Depends on/.test(document.querySelector('#side').innerText)`, 'component panel'); await shot('component')
  await js(`document.querySelector('#side [data-sym]').click()`)
  await until(`document.querySelector('#side pre')`, 'symbol source'); await shot('symbol')
  await js(`document.querySelector('#back').click()`)
  await until(`/Depends on/.test(document.querySelector('#side').innerText)`, 'back')
  await js(`document.querySelector('#llm').value='none';document.querySelector('#q').value='What are the main components?';document.querySelector('#ask').requestSubmit()`)
  await until(`/citations checked/.test(document.querySelector('#side').innerText)`, 'answer', 120000); await shot('answer')
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 800, deviceScaleFactor: 1, mobile: true }); await sleep(600)
  if (await js(`document.documentElement.scrollWidth>innerWidth`)) throw Error('page scrolls sideways on a phone')
  await shot('phone')
  if (errors.length) throw Error(errors.join('\n'))
  console.log('ui ok')
} catch (e) { console.error('FAILED', e.message, errors); await shot('failed'); code = 1 }
cdp('Browser.close'); setTimeout(() => process.exit(code), 500)

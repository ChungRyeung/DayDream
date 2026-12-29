// Local manual M2 comparison. No daemon, PTY, AI, user browser or external requests.
// node migration/m2/contrast.mjs [--smoke]
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, lstatSync, realpathSync, writeFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { cpus, release } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { NativeWire } from '../../daemon/native-pipe.ts'

const require = createRequire(import.meta.url)
const { chromium } = require('playwright-core')
const here = import.meta.dirname, repo = resolve(here, '../..')
const root = process.env.SystemRoot, cwd = join(root, 'System32')
const base = '746d49d157fb0a409df37ff38ba0c9ed191e698c'
const exe = join(repo, 'dist/DayDream-Native-windows-x64.exe')
const smoke = process.argv[2] === '--smoke'
assert(process.platform === 'win32' && process.arch === 'x64')
assert(process.argv.length === 2 || (process.argv.length === 3 && smoke))
const sha = data => createHash('sha256').update(data).digest('hex')
function fingerprint() {
  for (const file of [exe, exe + '.sha256']) {
    const st = lstatSync(file)
    assert(st.isFile() && st.nlink === 1 && realpathSync.native(file) === file)
    assert(st.size <= (file === exe ? 32 * 1024 * 1024 : 128))
  }
  const hash = sha(readFileSync(exe))
  assert.equal(hash, readFileSync(exe + '.sha256', 'ascii').trim().toLowerCase())
  return hash
}
const cols = 54, rows = 11, rounds = 18
const viewport = { width: 1360, height: 840 }
const stream = Array.from({ length: rounds }, (_, i) => {
  const marker = '한글-' + String(i + 1).padStart(2, '0')
  const raw = Buffer.from(('DayDream \x1b[32m' + marker + '\x1b[0m 😀\r\n').repeat(3))
  const cut = raw.indexOf(Buffer.from('한')) + 1
  assert(cut > 0)
  return { marker, halves: [raw.subarray(0, cut), raw.subarray(cut)].map(x => x.toString('base64')) }
})
const raw = Buffer.concat(stream.flatMap(r => r.halves.map(h => Buffer.from(h,'base64'))))
const report = {
  baseline: base, nativeSha256: fingerprint(), protocol: 2,
  machine: { arch: process.arch, windows: release(), cpus: cpus().length, node: process.version,
    playwright: require('playwright-core/package.json').version },
  workload: { viewport, cols, rows, rounds, blocksPerPane: rounds*2, bytesPerPane: raw.length,
    sha256PerPane: sha(raw), nodesPerPane: 2, edgesPerPane: 1, selectionChanges: 'round modulo pane count' },
  scope: [
    'Paired independent processes. One new headless Chrome tree with pinned web canvas and xterm versus one hidden --observe-check child rendering via Q. No daemon or PTY included.',
    'Private bytes are committed allocations, not resident memory. Aggregate Chrome includes the browser, renderers and GPU. No empty-browser subtraction.',
    'Replay times have different completion boundaries: xterm writes + animation frame vs NativeWire pipe + render acknowledgement. Not input latency, FPS, or a like-for-like speed ratio.',
    'Idle samples are short and include background effects. No claim about the whole product, steady-state usage or a visible desktop.'
  ],
  samples: [],
}
const asset = name => execFileSync('git', ['show', base + ':web/' + name],
  { cwd: repo, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
const styles = asset('index.html').toString().match(/<link rel="stylesheet"[^>]*>/g)
const assets = new Map()
const origin = 'http://127.0.0.1:38082'
const policy = "default-src 'none';script-src 'self';style-src 'self' 'unsafe-inline';connect-src 'none';img-src data:"
async function browserPage(browser, graph) {
  const page = await browser.newPage({ viewport, locale: 'ko-KR', serviceWorkers: 'block' })
  const errors = []
  page.on('pageerror', e => errors.push(e.name))
  await page.route('**/*', route => {
    const u = new URL(route.request().url())
    if (u.origin === origin && route.request().method() === 'GET') {
      if (u.pathname === '/') return route.fulfill({
        contentType:'text/html; charset=utf-8', headers:{ 'Content-Security-Policy': policy },
        body:'<!doctype html><html lang="ko"><head><meta charset="utf-8">' + styles.join('') + '</head><body></body></html>',
      })
      const name = u.pathname.slice(1)
      if (/^[a-zA-Z0-9-]+\.(js|css)$/.test(name)) {
        if (!assets.has(name)) assets.set(name, asset(name))
        return route.fulfill({ contentType: name.endsWith('.css') ? 'text/css' : 'text/javascript', body: assets.get(name) })
      }
    }
    errors.push('blocked')
    return route.abort()
  })
  await page.goto(origin)
  await page.evaluate(async ({ graph, stream, cols, rows }) => {
    const { makeNode } = await import('/graph.js')
    const { setupStage } = await import('/canvas-stage.js')
    const { default: { Terminal } } = await import('/xterm-vendor.js')
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
    const check = (v, name) => { if (!v) throw Error(name) }
    document.body.innerHTML =
      '<div style="position:relative;width:480px;height:840px"><div id="cv-surface"><div id="cv-world">' +
      '<svg id="cv-lines"><g id="cv-wires"></g><path id="cv-preview"/></svg><div id="cv-nodes"></div>' +
      '</div><svg id="cv-mini" width="165" height="92"></svg><span id="cv-zoom"></span></div></div>' +
      '<div id="panes" style="position:absolute;left:480px;top:0;display:grid;grid-template-columns:repeat(2,440px);grid-auto-rows:210px"></div>'
    const nodes = graph.nodes.map((n,i) => makeNode(i%2 ? 'Agent' : 'Input', n.id, n.x, n.y))
    const edges = graph.edges.map(e => ({ from: nodes[e.from].id + '.request', to: nodes[e.to].id + '.request' }))
    const state = { graph:{ nodes, edges }, selected:nodes[1].id, analysis:{ errors:[] }, view:{ x:0, y:0, z:1 } }
    const stage = setupStage(document.body, state, {})
    stage.paint()
    stage.fitAll()
    check(document.querySelectorAll('.cv-node').length === nodes.length, 'node count')
    check(document.querySelectorAll('.cv-wire').length === edges.length, 'wire count')
    const terms = edges.map(() => {
      const el = document.createElement('div')
      document.getElementById('panes').append(el)
      const term = new Terminal({ cols, rows, scrollback: 1500, cursorBlink:false, disableStdin:true, fontSize:12 })
      term.open(el)
      return term
    })
    await document.fonts.ready
    await frame()
    window.replay = async () => {
      const start = performance.now()
      for (const [i,r] of stream.entries()) {
        state.selected = nodes[2*(i%terms.length)+1].id
        stage.paint()
        for (const encoded of r.halves) {
          const data = Uint8Array.from(atob(encoded), c => c.charCodeAt(0))
          await Promise.all(terms.map(term => new Promise(resolve => term.write(data,resolve))))
        }
        await frame()
        check(document.querySelector('.cv-node.selected')?.dataset.node === state.selected, 'selection')
        for (const term of terms) {
          const buf = term.buffer.active
          const lines = Array.from({length: rows}, (_, j) => buf.getLine(buf.viewportY+j)?.translateToString(true))
          check(lines.some(line => line?.includes(r.marker)), 'Korean VT marker')
        }
      }
      await frame()
      const screens = [...document.querySelectorAll('.xterm-rows')]
      check(screens.length === terms.length && screens.every(el => el.textContent.includes(stream.at(-1).marker)), 'xterm output')
      return performance.now() - start
    }
  }, { graph, stream, cols, rows })
  return async () => {
    const ms = await page.evaluate(() => window.replay())
    assert.deepEqual(errors, [])
    return ms
  }
}

async function nativeSample(graph, work) {
  assert.equal(fingerprint(), report.nativeSha256)
  const child = spawn(exe, ['--observe-check'], { cwd, windowsHide: true, shell: false,
    env: { SystemRoot:root, WINDIR:root, PATH:cwd }, stdio:['pipe','pipe','ignore'] })
  const exit = new Promise(resolve => {
    child.once('close', resolve)
    child.once('error', () => resolve(-1))
  })
  const guard = setTimeout(() => child.kill(), 30000)
  child.stdin.on('error', () => child.kill())
  const reader = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const lines = reader[Symbol.asyncIterator]()
  const send = p => child.stdin.write(p)
  const check = async (p, expected) => {
    send(p)
    const next = await lines.next()
    assert(!next.done && next.value === expected, 'invalid native acknowledgement')
  }
  try {
    await check('H\t2\n','READY\t2')
    const wire = new NativeWire(), count = graph.edges.length
    send(wire.graph(graph))
    for (let j=0;j<count;j++) send(wire.bind(j, { node:2*j+1, session:'terminal-'+j, call:'call-'+j, cols, rows, through:0 }))
    const result = await work(child.pid, async () => {
      const start = performance.now()
      for (const [i,r] of stream.entries()) {
        const selected = 2*(i % count)+1
        send(wire.select(selected))
        for (const [j,data] of r.halves.entries()) {
          const after = 2*i+j
          for (let slot=0;slot<count;slot++) {
            send(wire.page(slot,{ after, cursor:after+1, data, skipped:false, more:j===0, state:'running' }))
          }
        }
        await check('Q\t'+selected+'\t'+count+'\t'+Buffer.from(r.marker).toString('hex')+'\n',
          'CHECK\t'+count+'\t'+selected)
      }
      return performance.now()-start
    })
    child.stdin.end()
    assert.equal(await exit, 0)
    return result
  } finally {
    clearTimeout(guard)
    reader.close()
    child.stdin.destroy()
    if (child.exitCode === null && !child.killed) child.kill()
    await exit
  }
}

async function counters(cdp, pid) {
  for (let attempt=0; attempt<2; attempt++) {
    const ids = (await cdp.send('SystemInfo.getProcessInfo')).processInfo.map(p => p.id)
    assert(ids.length && !ids.includes(pid) && [...ids,pid].every(id => Number.isSafeInteger(id) && id>0))
    const command = [
      "$ErrorActionPreference='Stop'",
      "$ids=@(" + ids.join(',') + ")",
      "$native=" + pid,
      'function Read-ContrastCounters($group){',
      '  $p=@(Get-Process -Id $group -ErrorAction SilentlyContinue)',
      '  @{ count=$p.Count; privateBytes=($p|Measure-Object PrivateMemorySize64 -Sum).Sum;',
      '     handles=($p|Measure-Object HandleCount -Sum).Sum; cpu=($p|Measure-Object CPU -Sum).Sum }',
      '}',
      '$a=@{web=(Read-ContrastCounters $ids); native=(Read-ContrastCounters @($native))}',
      '$start=[Diagnostics.Stopwatch]::StartNew()',
      'Start-Sleep -Milliseconds 1100',
      '$b=@{web=(Read-ContrastCounters $ids); native=(Read-ContrastCounters @($native))}',
      '@{a=$a; b=$b; elapsed=$start.Elapsed.TotalMilliseconds} | ConvertTo-Json -Depth 4 -Compress',
    ].join('\n')
    const {a,b,elapsed} = JSON.parse(execFileSync(join(cwd,'WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile','-NonInteractive','-Command',command], {windowsHide:true, encoding:'utf8',timeout:9000}))
    const after = (await cdp.send('SystemInfo.getProcessInfo')).processInfo.map(p => p.id)
    if (a.web.count !== ids.length || b.web.count !== ids.length ||
        after.length !== ids.length || !after.every(id => ids.includes(id))) continue
    assert(a.native.count === 1 && b.native.count === 1)
    const result = { idleMs:round(elapsed) }
    for (const key of ['web','native']) {
      const {count,privateBytes,handles,cpu} = b[key]
      assert(privateBytes > 0 && handles > 0 && cpu >= a[key].cpu)
      result[key] = { count, privateBytes, handles, idleCpuMs:round(1000*(cpu-a[key].cpu)) }
    }
    return result
  }
  throw Error('Chrome process set changed')
}

const round = x => Math.round(1000*x)/1000
async function sample(panes, repeat) {
  const graph = {
    runId:'m2-contrast', title:'M2', nodes:[], edges:[],
  }
  for (let j=0;j<panes;j++) {
    for (let k=0;k<2;k++) {
      const id = (k ? 'agent-' : 'input-') + j
      graph.nodes.push({ id, name:id, provider:k?'codex':'', state:'running', x:k*246, y:j*220,
        attempt:k?'attempt-'+j:'', parent:'', model:'' })
    }
    graph.edges.push({ from:2*j, to:2*j+1, label:'request' })
  }
  const browser = await chromium.launch({
    executablePath:join(process.env.ProgramFiles,'Google/Chrome/Application/chrome.exe'),
    headless:true, chromiumSandbox:true, args:['--disable-background-networking','--disable-sync',
      '--disable-component-update','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND'],
  })
  report.machine.chrome = browser.version()
  try {
    const cdp = await browser.newBrowserCDPSession()
    const browserReplay = await browserPage(browser, graph)
    return await nativeSample(graph, async (pid, nativeReplay) => {
      const order = (repeat+panes)%2 === 1 ? ['web','native'] : ['native','web']
      const ms = {}
      for (const key of order) ms[key] = round(await (key === 'web' ? browserReplay() : nativeReplay()))
      await wait(500)
      const row = await counters(cdp,pid)
      row.web.replayMs = ms.web
      row.native.replayMs = ms.native
      return { repeat, panes, order, ...row }
    })
  } finally {
    await browser.close()
  }
}

const plan = smoke ? [[8]] : [[1,4,8],[8,1,4],[4,8,1]]
for (const [i,counts] of plan.entries()) for (const panes of counts) {
  const sampleRow = await sample(panes,i+1)
  report.samples.push(sampleRow)
  console.log(JSON.stringify(sampleRow))
}
if (!smoke) {
  const path = join(here, 'contrast-samples.json')
  const out = existsSync(path) ? join(here,'contrast-samples-'+Date.now()+'.json') : path
  writeFileSync(out, JSON.stringify(report,null,2)+'\n', {flag:'wx'})
}

// Local v1.0.0 rendering baseline. All responses are served from a pinned Git tree in memory.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { cpus, release } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'

const require = createRequire(import.meta.url)
const { chromium } = require('playwright-core')
const here = fileURLToPath(new URL('.', import.meta.url))
const baseline = '746d49d157fb0a409df37ff38ba0c9ed191e698c'
const policy = "default-src 'none';script-src 'self';style-src 'self' 'unsafe-inline';connect-src 'none';img-src data:"
const origin = 'http://127.0.0.1:38081'
const args = process.argv.slice(2)
const smoke = args.includes('--smoke')
const fullIdle = args.includes('--idle-5m')
assert(args.length === 0 || (args.length === 1 && (smoke || fullIdle)), 'Use --smoke, --idle-5m or no arguments')
const plan = smoke ? [[1]] : fullIdle ? [[0]] : [[0,1,4,8], [8,4,1,0], [1,8,0,4]]
const settings = {
  viewport: { width: 1920, height: 1080 }, warmupMs: fullIdle ? 60000 : 1000, idleMs: fullIdle ? 300000 : 2000,
  history: 1000, nodes: 100, wires: 50, rounds: 40, linesPerRound: 4, terminal: '70x17',
}
const asset = name => execFileSync('git', ['show', baseline + ':web/' + name], {
  cwd: here, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
})
const content = new Map([['/scenario.js', readFileSync(join(here, 'scenario.js'))]])
const allowed = new Set(execFileSync('git', ['ls-tree', '-r', '--name-only', baseline, 'web'], {
  cwd: join(here, '../../..'), encoding: 'utf8', windowsHide: true,
}).trim().split(/\r?\n/).filter(n => /^web\/[A-Za-z0-9._-]+\.(?:css|js)$/.test(n)).map(n => n.slice('web/'.length)))
assert(allowed.has('graph.js') && allowed.has('xterm-vendor.js'), 'v1.0 web assets not found')
const css = asset('index.html').toString().match(/<link rel="stylesheet"[^>]*>/g)
const round = n => Math.round(n * 1000) / 1000
const pct = (xs, p) => round(xs.toSorted((a,b) => a-b)[Math.ceil(xs.length * p) - 1])
const cores = cpus().length
const report = {
  baseline, mode: smoke ? 'smoke' : fullIdle ? 'idle-5m' : 'short', settings,
  machine: { platform: process.platform, release: release(), arch: process.arch, logicalCpus: cores,
    node: process.version, playwright: require('playwright-core/package.json').version },
  scope: 'Fresh headless Chrome per sample. Components only. No native PTY, AI, API server or app daemon.',
  samples: [],
}

// Limit queries to the process group returned by this temporary Chrome. Save neither PIDs nor paths.
async function memory(cdp, retries = 1) {
  const { processInfo } = await cdp.send('SystemInfo.getProcessInfo')
  const ids = processInfo.map(x => x.id)
  assert(ids.length && ids.every(id => Number.isSafeInteger(id) && id > 0))
  const command = `
    $ErrorActionPreference='Stop'
    $ids=@(${ids.join(',')})
    $output=@{expected=$ids.Count;count=0;privateBytes=$null;privateWorkingSetBytes=$null;handles=$null}
    $p=@(Get-Process -Id $ids -ErrorAction SilentlyContinue)
    $output.count=$p.Count
    if($p.Count -eq $ids.Count){
      $output.privateBytes=($p|Measure-Object -Property PrivateMemorySize64 -Sum).Sum
      $output.handles=($p|Measure-Object -Property HandleCount -Sum).Sum
      try{
        $query=($ids|ForEach-Object { "IDProcess=$_" }) -join ' OR '
        $rows=@(Get-CimInstance -ClassName Win32_PerfRawData_PerfProc_Process -Filter $query -OperationTimeoutSec 3)
        if($rows.Count -eq $ids.Count -and !($rows|Where-Object {$null -eq $_.WorkingSetPrivate})){
          $output.privateWorkingSetBytes=($rows|Measure-Object -Property WorkingSetPrivate -Sum).Sum
        }
      }catch{}
    }
    $output | ConvertTo-Json -Compress`
  const executable = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const result = JSON.parse(execFileSync(executable, ['-NoProfile','-NonInteractive','-Command',command],
    { encoding:'utf8', windowsHide:true, timeout:15000 }))
  // The first spare renderer can exit while Windows counters are loading.
  if (retries && result.expected !== result.count) return memory(cdp,retries-1)
  return result
}

async function cpu(cdp) {
  const { processInfo } = await cdp.send('SystemInfo.getProcessInfo')
  return { when: performance.now(), values: new Map(processInfo.map(x => [x.id, x.cpuTime])) }
}
function interval(a,b) {
  const ms = b.when - a.when
  let cpuSeconds = 0
  for (const [id,value] of b.values) cpuSeconds += value - a.values.get(id)
  const valid = b.values.size === a.values.size && Number.isFinite(cpuSeconds) && cpuSeconds >= 0
  return { ms:round(ms), cpuSystemPct: valid ? round(cpuSeconds * 100000 / (ms * cores)) : null }
}

async function sample(panes) {
  const browser = await chromium.launch({
    executablePath: process.env.DD_CHROME || join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
    headless:true, chromiumSandbox:true,
    args:['--disable-background-networking','--disable-sync','--disable-component-update','--no-first-run',
      '--host-resolver-rules=MAP * ~NOTFOUND'],
  })
  report.machine.chrome = browser.version()
  try {
    const cdp = await browser.newBrowserCDPSession()
    const page = await browser.newPage({ viewport:settings.viewport, locale:'ko-KR', serviceWorkers:'block' })
    const denied = [], errors = []
    page.on('pageerror', e => errors.push(e.message))
    if (smoke) {
      page.on('requestfailed', req => console.warn(new URL(req.url()).pathname, req.failure()?.errorText))
      page.on('console', msg => { if (msg.type() === 'error') console.warn(msg.text().slice(0,256)) })
    }
    await page.route('**/*', route => {
      const u = new URL(route.request().url())
      if (u.origin === origin && route.request().method() === 'GET') {
        if (u.pathname === '/') return route.fulfill({
          contentType:'text/html; charset=utf-8', headers:{'Content-Security-Policy':policy},
          body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body></body></html>',
        })
        if (allowed.has(u.pathname.slice(1)) && !content.has(u.pathname))
          content.set(u.pathname, asset(u.pathname.slice(1)))
        if (content.has(u.pathname)) return route.fulfill({
          contentType:u.pathname.endsWith('.css') ? 'text/css' : 'text/javascript', body:content.get(u.pathname),
        })
      }
      denied.push(u.pathname)
      return route.abort()
    })
    await page.goto(origin + '/')
    await delay(1200)
    const blank = await memory(cdp)
    // Load the release styles and JS before recording mount, so Git reads are not timed.
    await page.evaluate(css => {
      for (const row of css) document.head.insertAdjacentHTML('beforeend',row)
    }, css)
    await page.waitForFunction(count => document.styleSheets.length === count, css.length)
    const mountMs = await page.evaluate(async count => {
      const { mount } = await import('/scenario.js')
      window.fixture = await mount(count)
      return window.fixture.mountMs
    }, panes)
    await delay(settings.warmupMs)
    const loaded = await memory(cdp)
    const start = await cpu(cdp)
    await delay(settings.idleMs)
    const mid = await cpu(cdp)
    const { bytes, replayMs, latenciesMs, frameIntervalsMs } = await page.evaluate(() => window.fixture.replay())
    const end = await cpu(cdp)
    const finish = await memory(cdp)
    assert.deepEqual(denied, [])
    assert.deepEqual(errors, [])
    return { panes, blank, loaded, finish, idle:interval(start,mid), active:interval(mid,end),
      mountMs: round(mountMs), bytes, replayMs:round(replayMs), frameP95ms:pct(frameIntervalsMs,.95),
      updateToRafP95ms:pct(latenciesMs,.95), intervalsMs:frameIntervalsMs.map(round),
      updatesMs:latenciesMs.map(round) }
  } finally {
    await browser.close()
  }
}

for (const [index, counts] of plan.entries()) {
  for (const count of counts) {
    const row = { repeat:index + 1, ...await sample(count) }
    report.samples.push(row)
    console.log(JSON.stringify({repeat:row.repeat,panes:count,mount:row.mountMs,replay:row.replayMs,
      idle:row.idle,active:row.active,frameP95ms:row.frameP95ms,loaded:row.loaded}))
  }
}
if (!smoke) {
  const stem = fullIdle ? 'idle-5m' : 'samples'
  const name = stem + (existsSync(join(here,stem+'.json')) ? '-' + Date.now() : '') + '.json'
  writeFileSync(join(here,name), JSON.stringify(report,null,2)+'\n', {flag:'wx'})
  console.log(name)
}

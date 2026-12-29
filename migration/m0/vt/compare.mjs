// Offline differential replay. The bundled browser xterm parser works without .open().
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const cwd = fileURLToPath(new URL('../../../', import.meta.url))
const options = process.argv.slice(2)
assert(options.length === 0 || (options.length === 1 && ['--record', '--compare-recorded'].includes(options[0])),
  'Expected --record, --compare-recorded or no arguments')
const recordFile = new URL('compatible.json', import.meta.url)
const vendor = new URL('../../../web/xterm-vendor.js', import.meta.url)
const sha256 = createHash('sha256').update(readFileSync(vendor)).digest('hex')
assert.equal(sha256, '8d206ac64727ed6081ea355724b41d6bb0bb1b65dd28c1dbdf4fbf666298790c', 'xterm baseline changed')
globalThis.self = globalThis // UMD browser entry point
const { default: { Terminal } } = await import(vendor.href)
const cols = 70, rows = 17, scrollback = 1500
const settings = { cols, rows, scrollback, disableStdin: true, allowProposedApi: true }
const scenario = readFileSync(new URL('../browser/scenario.js', import.meta.url), 'utf8')
const payload = i => ('\x1b[32mM0 #' + i + '\x1b[0m 한글 😀 review\r\n').repeat(4)
assert(scenario.includes(payload.toString().split(' => ')[1]), 'update M0 payload from browser/scenario.js')
assert(scenario.includes('cols: 70, rows: 17, scrollback: 1500'))
assert(scenario.includes('for (let i = 1; i <= 40; i++)'))
assert(scenario.includes("'M0 pane ' + i + '\\r\\n'"))
const cases = {
  m0: [
    ['mount', 'M0 pane 0\r\n'],
    ...Array.from({length: 40}, (_, i) => ['round ' + (i + 1), payload(i + 1), i + 1]),
  ],
  modes: [
    ['erase', 'pending\rOK\x1b[K'],
    ['alternate', '\x1b[?1049h\x1b[H\x1b[2JALT\x1b[?2004h'],
    ['hangul', '\r\n\x1b[32m한글\x1b[0m'],
    ['emoji', '😀!'],
    ['restore', '\x1b[?2004l\x1b[?1049l'],
  ],
  margin: [
    ['near right edge', '\x1b[1;69H😀ab'],
  ],
}

function fragments(seed) {
  let x = seed
  return data => {
    if (seed === 'whole') return [data]
    const pieces = []
    for (let pos = 0; pos < data.length;) {
      x ^= x << 13
      x ^= x >>> 17
      x ^= x << 5
      const len = seed === 'bytes' ? 1 : 1 + (x >>> 0) % 23
      pieces.push(data.subarray(pos, pos + len))
      pos += len
    }
    return pieces
  }
}

function snapshot(term) {
  const b = term.buffer.active
  const screen = {
    x: b.cursorX, y: b.cursorY, history: b.baseY, alternate: b.type === 'alternate',
    paste: term.modes.bracketedPasteMode, text: [], green: [], hangul: [], emoji: [],
  }
  for (let row = 0; row < rows; row++) {
    const line = b.getLine(b.baseY + row)
    let green = '', hangul = '', emoji = ''
    for (let col = 0; col < cols; col++) {
      const cell = line.getCell(col)
      if (cell.isFgPalette() && cell.getFgColor() === 2) green += col + ','
      if (['한','글'].includes(cell.getChars())) hangul += cell.getWidth()
      if (cell.getChars() === '😀') emoji += cell.getWidth()
    }
    screen.text.push(line.translateToString(true))
    screen.green.push(green)
    screen.hangul.push(hangul)
    screen.emoji.push(emoji)
  }
  return screen
}

function readSnapshot(lines) {
  const [x,y,history,alternate,paste] = lines.next().value.split('\t')
  const screen = {
    x: Number(x), y: Number(y), history: Number(history),
    alternate: alternate === 'true', paste: paste === 'true', text: [], green: [], hangul: [], emoji: [],
  }
  for (let row = 0; row < rows; row++) {
    const fields = lines.next().value.split('\t')
    assert.equal(fields.length, 4)
    for (const [i, key] of ['text', 'green', 'hangul', 'emoji'].entries()) screen[key].push(fields[i])
  }
  return screen
}

const variants = ['whole', 'bytes', 0x5eed1234, 0xdec0de01]
const commands = [], observed = [], writes = []
let unicode
for (const seed of variants) {
  const split = fragments(seed)
  const counts = { seed, writes: 0, bytes: 0 }
  const screens = []
  for (const steps of Object.values(cases)) {
    const term = new Terminal(settings)
    unicode = term.unicode.activeVersion
    commands.push('reset')
    try {
      for (const [,text,step] of steps) {
        const data = Buffer.from(text)
        const pieces = split(data)
        counts.writes += pieces.length
        counts.bytes += data.length
        await new Promise(resolve => {
          for (const [i, piece] of pieces.entries()) {
            commands.push(piece.toString('hex'))
            term.write(piece, i === pieces.length - 1 ? resolve : undefined)
          }
        })
        commands.push('?' + (step ?? ''))
        screens.push(snapshot(term))
      }
    } finally {
      term.dispose()
    }
  }
  writes.push(counts)
  observed.push(screens)
}

const output = execFileSync('cargo', [
  'run', '--locked', '--offline', '--quiet', '--manifest-path', 'native/Cargo.toml',
  '-p', 'dd-terminal', '--example', 'm0_parity',
], {
  cwd, encoding: 'utf8', windowsHide: true, input: commands.join('\n') + '\n', maxBuffer: 4 * 1024 * 1024,
})
const lines = output.replace(/\r?\n$/, '').split(/\r?\n/).values()
const native = observed.map(screens => screens.map(() => readSnapshot(lines)))
assert(lines.next().done)
for (let i = 1; i < variants.length; i++) {
  assert.deepEqual(observed[i], observed[0], 'xterm split invariance ' + variants[i])
  assert.deepEqual(native[i], native[0], 'dd-terminal split invariance ' + variants[i])
}

const results = {}
let index = 0
for (const [name, steps] of Object.entries(cases)) {
  const mismatches = {}
  let exact = 0
  for (const [step] of steps) {
    const js = observed[0][index], rust = native[0][index]
    let match = true
    for (const key of Object.keys(js)) {
      if (JSON.stringify(js[key]) === JSON.stringify(rust[key])) continue
      match = false
      const row = Array.isArray(js[key]) ? js[key].findIndex((v, i) => v !== rust[key][i]) : undefined
      const diff = mismatches[key] ??= {
        count: 0,
        first: row == null
          ? { step, xterm: js[key], rust: rust[key] }
          : { step, row, xterm: js[key][row], rust: rust[key][row] },
      }
      diff.count++
    }
    if (match) exact++
    index++
  }
  results[name] = { checkpoints: steps.length, exact, mismatches }
}
const digest = screens => createHash('sha256').update(JSON.stringify(screens)).digest('hex')
const measurements = {
  xtermSha256: sha256, unicode, cols, rows, scrollback,
  variants: writes, checkpointsPerVariant: index, compared: index * variants.length,
  splitInvariance: { xterm: true, rust: true },
  screenSha256: { xterm: digest(observed[0]), rust: digest(native[0]) },
  marginRows: { xterm: observed[0].at(-1).text.slice(0, 2), rust: native[0].at(-1).text.slice(0, 2) },
  results,
}
const report = {
  runtime: { node: process.version, cargo: execFileSync('cargo', ['--version'], { encoding: 'utf8', windowsHide: true }).trim() },
  ...measurements,
}
const json = JSON.stringify(report, null, 2) + '\n'
process.stdout.write(json)
if (options.includes('--compare-recorded')) {
  const { runtime, ...expected } = JSON.parse(readFileSync(recordFile, 'utf8'))
  assert.deepEqual(measurements, expected, 'parser output or input varied from recorded M0 measurements')
  console.error('Recorded observations reproduced. This comparison includes known differences.')
} else {
  if (options.includes('--record')) writeFileSync(recordFile, json)
  if (Object.values(results).some(test => test.exact !== test.checkpoints)) {
    console.error('xterm and dd-terminal diverged. See results.*.mismatches above.')
    process.exitCode = 1
  }
}

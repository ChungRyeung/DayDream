// Browser-only synthetic input. This script never opens an API or a PTY.
import { makeNode } from '/graph.js'
import { setupStage } from '/canvas-stage.js'
import { mergeSnapshot } from '/run-events.js'
import XTerm from '/xterm-vendor.js'

const { Terminal } = XTerm
const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve))
const verify = (test, name) => { if (!test) throw Error(name) }
const write = (term, data) => new Promise(resolve => term.write(data, resolve))
const utf8 = new TextEncoder()

export async function mount(panes) {
  const t0 = performance.now()
  document.body.innerHTML = `
    <div style="position:relative;width:640px;height:100vh">
      <div id="cv-surface"><div id="cv-world">
        <svg id="cv-lines"><g id="cv-wires"></g><path id="cv-preview"/></svg>
        <div id="cv-nodes"></div>
      </div><svg id="cv-mini" width="165" height="92"></svg><span id="cv-zoom"></span></div>
    </div>
    <div id="panes" style="position:absolute;left:640px;top:0;display:grid;grid-template-columns:repeat(2,640px);grid-auto-rows:270px"></div>`
  // A rendering stress fixture, not a runnable 100-node workflow.
  const graph = { nodes: [], edges: [] }
  for (let i = 0; i < 50; i++) {
    const x = (i % 5) * 490, y = Math.floor(i / 5) * 270
    graph.nodes.push(makeNode('Input', 'in' + i, x, y), makeNode('Agent', 'a' + i, x + 245, y))
    graph.edges.push({ from: 'in' + i + '.request', to: 'a' + i + '.request' })
  }
  const state = { graph, selected: 'a0', analysis: { errors: [] }, view: { x: 0, y: 0, z: 1 } }
  const stage = setupStage(document.body, state, {})
  stage.paint()
  stage.fitAll()
  verify(document.querySelectorAll('.cv-node').length === 100, 'node count')
  verify(document.querySelectorAll('.cv-wire').length === 50, 'wire count')

  let history = mergeSnapshot(null, {
    epoch: 'fixture', cursor: 0,
    runs: Array.from({ length: 1000 }, (_, i) => ({ id: 'r' + i, state: 'completed', allowedActions: [] })),
  })
  const terms = Array.from({ length: panes }, () => {
    const elem = document.createElement('div')
    document.getElementById('panes').append(elem)
    const term = new Terminal({
      cols: 70, rows: 17, scrollback: 1500, cursorBlink: true, disableStdin: true,
      fontFamily: 'Consolas, "Cascadia Mono", monospace', fontSize: 13, lineHeight: 1.14,
    })
    term.open(elem)
    return term
  })
  await Promise.all(terms.map((term, i) => write(term, 'M0 pane ' + i + '\r\n')))
  await document.fonts.ready
  await nextFrame()
  await nextFrame()
  verify(document.querySelectorAll('.xterm-rows').length === panes, 'terminal count')
  const mountMs = performance.now() - t0

  async function replay() {
    const latenciesMs = []
    const frameIntervalsMs = []
    let bytes = 0
    const start = performance.now()
    let frame = await nextFrame()
    for (let i = 1; i <= 40; i++) {
      const t = performance.now()
      const payload = utf8.encode(('\x1b[32mM0 #' + i + '\x1b[0m 한글 😀 review\r\n').repeat(4))
      bytes += payload.length * terms.length
      const writes = terms.map(term => write(term, payload))
      history = mergeSnapshot(history, {
        base: i - 1, cursor: i, epoch: 'fixture', at: i * 1000, created: [],
        changes: [{ ...history.runs[i], latestCursor: i }],
      })
      if (i % 10 === 0) {
        state.selected = 'a' + (i / 10)
        stage.paint()
      } else {
        state.view.x += i % 2 === 0 ? -2 : 2
        stage.transform()
      }
      await Promise.all(writes)
      const now = await nextFrame()
      latenciesMs.push(performance.now() - t)
      frameIntervalsMs.push(now - frame)
      frame = now
    }
    await nextFrame()
    await nextFrame()
    const replayMs = performance.now() - start
    verify(history.runs.length === 1000 && history.runs[40].latestCursor === 40, 'history merge')
    verify(document.querySelector('.cv-node.selected')?.dataset.node === 'a4', 'selection')
    const screens = [...document.querySelectorAll('.xterm-rows')]
    verify(screens.length === panes && screens.every(x => x.textContent.includes('#40') &&
      x.textContent.includes('한글') && x.textContent.includes('😀')), 'terminal output')
    return { bytes, replayMs, latenciesMs, frameIntervalsMs }
  }
  return { mountMs, replay }
}

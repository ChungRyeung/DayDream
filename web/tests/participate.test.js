import assert from 'node:assert/strict'
import test from 'node:test'
import { activity, participationModel, selectedProposal } from '../participate.js'
import { template } from '../graph.js'
const graph = template('three-providers', { dir: 'C:/sample' })
const roles = Object.fromEntries(
  graph.nodes
    .filter((n) => n.kind === 'Agent')
    .map((n) => [
      n.id,
      {
        id: n.id,
        nodeRole: n.config.role,
        provider: n.config.provider,
        model: n.config.model,
        state: 'queued',
      },
    ]),
)
const run = { id: 'one', state: 'running', team: { roles }, input: { graph } }
const live = {
  runId: 'one',
  controllable: true,
  editable: ['spec', 'review'],
  events: [],
  console: {
    armed: ['spec'],
    turns: [
      {
        call: 't1',
        role: 'fix',
        interactive: true,
        provider: 'codex',
        lines: [{ at: new Date().toISOString(), text: '<img src=x onerror=alert()> "test"' }],
      },
    ],
  },
}
test('only real workflow roles use an active console and a queued selection', () => {
  const m = participationModel(run, live)
  assert.deepEqual(
    m.map((x) => x.role.id),
    ['plan', 'fix', 'spec', 'review'],
  )
  assert.deepEqual(
    m.filter((x) => x.queued).map((x) => x.role.id),
    ['spec', 'review'],
  )
  assert.deepEqual(
    m.filter((x) => x.armed).map((x) => x.role.id),
    ['spec'],
  )
  const code = m.find((x) => x.role.id === 'fix')
  assert.equal(code.turn.call, 't1')
  assert.ok(activity(code).includes('&lt;img'))
  assert.ok(!activity(code).includes('<img'))
})
test('stale progress and schedules cannot bind a different execution or single run', () => {
  const m = participationModel({ ...run, id: 'two' }, live)
  assert.ok(m.every((x) => !x.turn && !x.armed && !x.queued))
  assert.deepEqual(participationModel({ id: 'one' }, live), [])
  assert.deepEqual(participationModel(null, null), [])
})
test('a different attempt of the same role cannot expose a previous console or its output',()=>{
  const newer=structuredClone(run)
  newer.team.roles.fix.attemptId='new'
  const older=structuredClone(live)
  older.console.turns[0].attempt='old'
  older.events=[{attempt:'old',role:'fix',text:'old reply',from:['fix'],at:new Date().toISOString()}]
  const fix=participationModel(newer,older).find(x=>x.role.id==='fix')
  assert.equal(fix.turn,undefined)
  assert.deepEqual(fix.events,[])
})
test('a manual selection with a single complete answer can exclude markup without guessing between proposals',()=>{
  const p=JSON.stringify({summary:'answer',edits:[]})
  assert.equal(selectedProposal('answer\n'+p+'\nend'),p)
  assert.equal(selectedProposal(p+p),p+p)
  assert.equal(selectedProposal('{"edits":[]}'),'{"edits":[]}')
})
test('the managed progress area never trusts a provider or file label as markup', () => {
  const [plan] = participationModel(run, {
    ...live,
    console: { armed: [], turns: [], recent: { plan: [{ kind: 'start', text: '<script>local</script>' }] } },
    events: [{ role: 'plan', kind: 'reply', from: ['plan'], to: 'host', files: [], text: '<b>reply</b>' }],
  })
  assert.doesNotMatch(activity(plan), /<script>|<b>reply/)
  assert.match(activity(plan), /&lt;b&gt;reply/)
})

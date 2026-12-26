import test from 'node:test'
import assert from 'node:assert/strict'
import { sharedUsage } from '../../daemon/remote-view.ts'
import { selectLanguage } from '../mobile/language.js'
import * as ui from '../mobile/view.js'

const run = {
  id: 'r',
  title: '실행 취소',
  summary: '실행 중',
  state: 'running',
  recipe: 'canvas',
  project: '<private>',
  roles: [
    { id: 'plan', state: 'succeeded', tokens: 240, provider: 'ollama' },
    { id: 'fix', state: 'running', parents: ['plan', 'unshared'], provider: 'codex', model: '<m>' },
  ],
  check: { status: 'unverified' },
  usage: { count: 2, known: 1, tokens: 240 },
  allowedActions: [],
}
test('only current shared reports contribute to mobile usage and missing is distinct from zero', () => {
  const u = {
    input_tokens: 100,
    output_tokens: 10,
    cached_input_tokens: 60,
    cache_write_tokens: 4,
    account: 'private',
  }
  const r = {
    usage: u,
    team: {
      roles: {
        fix: { usage: u, provider: 'codex' },
        spec: { usage: u, provider: 'claude' },
        review: { usage: u, sourceAttempt: 'old' },
        ignored: { usage: u, state: 'skipped' },
        running: { usage: { input_tokens: 12 } },
      },
    },
  }
  assert.deepEqual(sharedUsage(r), { count: 3, known: 2, tokens: 284 })
  assert.equal(sharedUsage({ usage: { input_tokens: 0, output_tokens: 0 } }).tokens, 0)
  assert.equal(sharedUsage({ usage: { input_tokens: -10, output_tokens: 20 } }).tokens, undefined)
  assert.equal(sharedUsage({ usage: { input_tokens: 13, output_tokens: '7' } }).tokens, undefined)
  assert.equal(
    sharedUsage({ team: { roles: { old: { sourceAttempt: 'old', usage: u } } } }).tokens,
    undefined,
  )
})
test('navigation for a visible parent and child never injects hidden roles or new actions', () => {
  const detail = ui.detail(run)
  assert.match(detail, /스웜 · 1\/2/)
  assert.match(detail, /계획 → <b>구현/)
  assert.match(detail, /data-jump="member-1"/)
  assert.match(detail, /id="member-1"/)
  assert.doesNotMatch(detail, /unshared|<m>|<private>|data-act=/)
  assert.equal(ui.actions(run), '')
  assert.match(ui.home({ runs: [run] }), /일부 보고/)
})
test('English applies to controls and not user input, model output or patch content', () => {
  selectLanguage('en')
  try {
    assert.match(ui.nav('home'), /Workflows/)
    assert.match(ui.welcome(), /Connect your PC/)
    const r = {
      ...run,
      review: { generation: 4, changed: ['한글.txt'] },
      generation: 4,
      patch: '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-이전\n+++실행 취소',
    }
    const detail = ui.detail(r)
    assert.match(detail, /Swarm/)
    assert.match(detail, /실행 취소/)
    assert.match(detail, /실행 중/)
    assert.match(detail, /한글\.txt/)
    assert.match(detail, /data-jump="review"/)
    assert.match(detail, /id="review"/)
    assert.deepEqual(ui.diffStats(r.patch), { added: 1, removed: 1 })
    assert.equal(ui.actions(r), '')
    assert.match(ui.sheet('approve', r), /Back up and apply/)
    assert.match(ui.sheet('approve', r), /name="consent" required/)
    assert.match(ui.detail({ ...r, tool: { stage: 'execution', command: ['node'] } }), /Run checks/)
  } finally {
    selectLanguage('ko')
  }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { aside } from '../views.js'
import { inspector, diff } from '../inspector.js'
import { pendingCard, intent } from '../pc-outbox.js'

test('V23/V21 · keyboard focus, six labeled tabs, grayscale signs and an unambiguous PC inbox', async () => {
  const run = {
    id: 'run-x',
    input: { goal: 'source', files: [], recipe: 'single', dir: 'folder' },
    route: { provider: 'codex' },
    state: 'waiting_approval',
    allowedActions: [],
    createdAt: new Date(0).toISOString(),
  }
  const s = {
    runs: [run],
    run,
    query: '',
    filter: 'inbox',
    role: 'single',
    tab: 0,
    detail: {},
    drafts: new Map(),
    pending: [{}],
    questions: [
      { name: 'linked', runId: run.id },
      { name: 'Q <tag>', createdAt: run.createdAt, id: 'q1', botId: 'bot1' },
    ],
  }
  const list = aside(s)
  assert.equal(list.match(/data-bot-id=/g)?.length, 1)
  assert.match(list, /Q &lt;tag&gt;/)
  assert.doesNotMatch(list, /linked/)
  assert.match(list, /미확인 요청 1건/)
  const html = inspector(s)
  assert.equal(html.match(/role="tab"/g)?.length, 6)
  assert.equal(html.match(/aria-selected="true"/g)?.length, 1)
  assert.match(html, /aria-labelledby="tab-0"/)
  const output = diff('diff --git a/a.mjs b/a.mjs\n--- a/a.mjs\n+++ b/a.mjs\n@@ -1 +1 @@\n-before\n+after\n')
  assert.match(output, /class="mark">-</)
  assert.match(output, /class="mark">\+</)
  const record = await intent('key', '/runs', '{"private":"text"}')
  const card = pendingCard({ ...record, at: run.createdAt, status: 'unknown' })
  assert.match(card, /미확인/)
  assert.doesNotMatch(card, /private|text|재시도/)
})

test('V90 · PC receipt distinguishes an edited input from a failed or ongoing test', async () => {
  const { receiptDetails } = await import('../actions.js')
  const { waiting } = await import('../ui.js')
  const info = {
    id: 'case',
    state: 'applied',
    postTest: 'unverified',
    postEvidence: { input: 'changed', at: new Date().toISOString(), reason: 'DISK_CHANGED' },
  }
  assert.match(receiptDetails(info), /변경 감지/)
  assert.equal(waiting(info), true)
  assert.equal(waiting({ ...info, state: 'undone' }), false)
  assert.equal(waiting({ ...info, postTest: 'running' }), false)
  assert.equal(waiting({ ...info, postTest: 'passed' }), false)
})

test('five providers give separate actionable sign-in, server and model hints', async () => {
  const { errorText } = await import('../ui.js')
  for (const [id, expected] of Object.entries({
    CODEX_CHATGPT_LOGIN_REQUIRED: 'ChatGPT',
    CLAUDE_LOGIN_REQUIRED: 'claude auth login',
    GEMINI_LOGIN_REQUIRED: 'Google',
    LOCAL_CLOUD_ENABLED: 'OLLAMA_NO_CLOUD',
    LOCAL_LINK_UNVERIFIED: 'LM Link',
    LOCAL_LOADED_MODEL_REQUIRED: '인스턴스',
    LOCAL_SERVER_OFFLINE: '1234',
  })) {
    assert.ok(errorText(id).includes(expected))
    assert.ok(errorText(id).includes(id))
  }
})

test('Provider terms follow the selected routes, distinguish Qwen research and warn about recurring use', async () => {
  const { providerNotices, errorText } = await import('../ui.js')
  const { connectionMessage } = await import('../launch.js')
  const q = { provider: 'ollama', model: 'qwen2.5:3b' }
  assert.match(providerNotices([q]), /연구·평가/)
  assert.doesNotMatch(providerNotices([q]), /Claude|Google|전달될/)
  assert.doesNotMatch(providerNotices([{ ...q, model: 'qwen2.5:32b' }]), /Research/)
  assert.match(providerNotices([q, { provider: 'claude' }], true), /타인의 요청/)
  assert.match(providerNotices([{ provider: 'claude' }, { provider: 'codex' }]), /이전 모델/)
  assert.match(connectionMessage('GEMINI_LOGIN_REQUIRED'), /종료/)
  assert.match(errorText('GEMINI_CONSUMER_SUNSET'), /세 AI 협업/)
})

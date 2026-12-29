import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runInput, view } from '../../shared/contracts.ts'
import {
  fresh,
  normalize,
  detected,
  buildInput,
  compose,
  launchPane,
  launchPreview,
  probeRoles,
} from '../launch.js'
import { rail, aside, focus } from '../views.js'
import { inspector, diff } from '../inspector.js'
import { recipes, providers, tasks } from '../ui.js'

const patch =
  'diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -2,1 +2,1 @@\n-old\n+new\n@@ -10,0 +11,1 @@\n+<script>alert(1)</script>\n'
const profiles = Object.keys(providers).map((provider) => {
  const localOnlyVerified = ['ollama', 'lmstudio'].includes(provider)
  return {
    provider,
    available: true,
    localOnlyVerified,
    models: localOnlyVerified ? ['model-1'] : [],
    verifiedModels: localOnlyVerified ? ['model-1'] : [],
    reasons: [],
  }
})
function draft(recipe, localOnly = false) {
  const d = {
    ...fresh(),
    recipe,
    localOnly,
    dir: 'C:\\work',
    files: 'file.ts',
    tests: 'file.test.mjs',
    goal: '<script>alert(1)</script>',
  }
  normalize(d)
  detected(d, { profiles })
  normalize(d)
  return d
}
const inputFor = (d) => runInput.parse(buildInput(d, { root: d.dir, baseHash: 'b'.repeat(64) }))
test('V20 · focus defaults to Gemma, Codex, Claude, Codex and never replaces missing credentials or model', async () => {
  const d = { ...fresh(), dir: 'C:\\work', files: 'file.ts', tests: 'file.test.mjs', goal: 'test' }
  normalize(d)
  const initial = inputFor(d)
  assert.deepEqual(
    Object.entries(initial.team.roles).map(([key, r]) => [key, r.provider, r.model]),
    [
      ['plan', 'ollama', 'gemma4:12b'],
      ['code', 'codex', undefined],
      ['test', 'claude', undefined],
      ['review', 'codex', undefined],
    ],
  )
  assert.equal(initial.team.roles.review.required, true)
  const requests = []
  const details = await probeRoles(d, async (path, body) => {
    assert.equal(path, '/providers/probe')
    requests.push(body)
    return {
      profiles: [
        {
          provider: body.provider,
          available: body.provider !== 'claude',
          models: ['qwen2.5:3b'],
          reasons: body.provider === 'claude' ? ['CLAUDE_LOGIN_REQUIRED'] : [],
        },
        { provider: 'openai-api' },
      ],
    }
  })
  assert.deepEqual(
    requests.map((x) => x.provider),
    ['ollama', 'codex', 'claude'],
  )
  assert.equal(requests.filter((x) => x.skills).length, 1)
  assert.equal(details.profiles.length, 3)
  detected(d, details)
  normalize(d)
  assert.deepEqual(inputFor(d), initial)
  assert.match(launchPane(d, false), /CLAUDE_LOGIN_REQUIRED/)
  assert.match(launchPane(d, false), /value="gemma4:12b" selected disabled/)
  d.roles.test = { ...d.roles.test, provider: 'ollama', model: 'other-model', touched: true }
  detected(d, { profiles })
  normalize(d)
  assert.equal(inputFor(d).team.roles.test.model, 'other-model')
  d.localOnly = true
  normalize(d)
  for (const r of Object.values(inputFor(d).team.roles)) assert.equal(r.provider, 'ollama')
})
test('current model survives a new probe and the selector cannot display a different model', () => {
  const d = draft('single')
  const one = d.roles.single
  Object.assign(one, { provider: 'ollama', model: 'stale-old', touched: true })
  const before = structuredClone(one)
  detected(d, { profiles })
  assert.deepEqual(d.roles.single, before)
  assert.match(launchPane(d, false), /value="stale-old" selected disabled/)
  assert.match(launchPane(d, false), /UNSUPPORTED_MODEL/)
  one.model = ''
  detected(d, { profiles })
  assert.equal(d.roles.single.model, '')
  assert.throws(() => inputFor(d), /MODEL_REQUIRED/)
  one.model = 'model-1'
  assert.equal(inputFor(d).model, 'model-1')
  assert.match(launchPane(d, false), /value="model-1" selected/)
})
const rendered = (html) => assert.doesNotMatch(html, /<script|<img|undefined|NaN/)
function state(input) {
  const roles = Object.fromEntries(
    Object.entries(input.team?.roles || {}).map(([id, x]) => [
      id,
      {
        ...x,
        id,
        attemptId: 'attempt-' + id,
        patch,
        patchHash: 'patch-' + id,
        state: 'completed',
        summary: '<img src=1>',
      },
    ]),
  )
  const team = input.team && {
    ...input.team,
    roles,
    candidates: [],
    calls: 1,
    usage: { input: 1, output: 1, cached: 0, unknown: 0 },
    waitMs: 0,
  }
  const run = view({
    id: 'example',
    input,
    team,
    check: { status: 'passed' },
    state: 'proposal_ready',
    phase: 'done',
  })
  return {
    runs: [run],
    run,
    filter: 'all',
    query: '',
    drafts: new Map(),
    diffMode: 'role',
    detail: {},
    mode: 0,
    tab: 0,
  }
}

test('all recipe drafts produce strict API payloads and render all tabs and modes without embedding model HTML', () => {
  for (const recipe of Object.keys(recipes))
    for (const localOnly of [true, false]) {
      const d = draft(recipe, localOnly)
      const input = inputFor(d)
      if (localOnly)
        for (const role of Object.values(input.team?.roles ?? { single: input }))
          assert.match(role.provider, /^(ollama|lmstudio)$/)
      if (recipe === 'local-to-review') assert.equal(input.scope, 'read_only')
      const s = state(input)
      for (const html of [
        compose(d),
        launchPane(d, false),
        launchPane(d, true),
        launchPreview(input, {}, {}),
        rail(s),
        aside(s),
      ])
        rendered(html)
      for (const role of Object.keys(tasks(s.run))) {
        s.role = role
        for (const mode of [0, 1, 2]) {
          s.mode = mode
          rendered(focus(s))
        }
        for (const tab of [0, 1, 2, 3, 4, 5]) {
          s.tab = tab
          const html = inspector(s)
          rendered(html)
          assert.equal(html.match(/role="tab"/g).length, 6)
          assert.match(html, new RegExp('aria-labelledby="tab-' + tab + '"'))
        }
      }
    }
})
test('line annotations have the correct side and hunk offset and stale annotations never attach to a new attempt', () => {
  const code = diff(patch, true, [])
  assert.match(code, /data-line="2" data-side="old" data-path="file.ts"/)
  assert.match(code, /data-line="2" data-side="new" data-path="file.ts"/)
  assert.match(code, /data-line="11" data-side="new" data-path="file.ts"/)
  assert.doesNotMatch(diff(patch), /data-act="comment"/)
  const s = state(inputFor(draft('best-of-n')))
  const current = {
    role: 'A',
    attemptId: 'attempt-A',
    patchHash: 'patch-A',
    path: 'file.ts',
    side: 'new',
    line: 2,
    text: 'current',
  }
  s.run.team.comments = [current, { ...current, attemptId: 'old', text: 'prior' }]
  s.role = 'A'
  const html = inspector(s)
  assert.equal(html.match(/class="line-note"/g).length, 1)
  assert.match(html, /prior/)
  s.role = 'B'
  assert.doesNotMatch(inspector(s), /class="line-note"|prior/)
})
test('only successful candidates can be selected and permission to send for review is distinct from test authorization', () => {
  const s = state(inputFor(draft('best-of-n')))
  s.role = 'A'
  s.run.team.candidates = [
    { id: 'A', state: 'failed' },
    { id: 'B', state: 'passed' },
  ]
  s.run = view({ ...s.run, state: 'waiting_selection' })
  assert.doesNotMatch(focus(s), /data-act="prepare" data-role="A"/)
  assert.match(focus(s), /data-act="prepare" data-role="B"/)
  const tool = {
    id: 'test', fingerprint: 'scope', stage: 'review',
    command: ['Send final files for review', 'claude'],
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  }
  s.run = view({ ...s.run, state: 'waiting_tool_approval', tool })
  assert.match(focus(s), /최종본 전달 검토/)
  assert.doesNotMatch(focus(s), /검사 내용 검토/)
  s.run = view({ ...s.run, tool: { ...tool, stage: 'candidate', command: ['node', '--test', 'file.test.mjs'] } })
  assert.match(focus(s), /검사 내용 검토/)
  assert.doesNotMatch(focus(s), /최종본 전달 검토/)
  for (const expiresAt of [undefined, new Date(0).toISOString()]) {
    s.run = view({ ...s.run, tool: { ...tool, expiresAt } })
    assert.ok(!s.run.allowedActions.includes('decide'))
    assert.doesNotMatch(focus(s), /data-act="decide"/)
  }
})

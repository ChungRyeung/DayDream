import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { resolveRoute, dispatch, diagnostics } from '../daemon/providers.ts'
import type { ProviderRequest } from '../daemon/provider-types.ts'
import { paidProviders, runInput, type RunInput } from '../shared/contracts.ts'
import {
  requireLocalGraph,
  researchModel,
  requiresLocalInference,
  requireVerifiedLocal,
  withLocalInference,
} from '../daemon/provider-policy.ts'
import { template } from '../web/graph.js'

const model = 'gemma4:12b'
const project = {
  dir: fileURLToPath(new URL('../templates/금액 계산/', import.meta.url)),
  goal: 'Test',
  files: ['total.mjs'],
  tests: ['total.test.mjs'],
}
const base: RunInput = {
  ...project,
  recipe: 'single',
  allowSend: true,
  expectedHash: 'a'.repeat(64),
  base: 'current',
  scope: 'proposal_only',
  provider: 'ollama',
  model,
}
const request: ProviderRequest = {
  cwd: project.dir,
  instruction: 'nothing',
  signal: new AbortController().signal,
  onSession: () => assert.fail(),
  files: [],
}
test('Inference origin is server-issued, request scoped and cannot leak to another PC run', async () => {
  assert.ok(runInput.safeParse(base).success)
  for (const value of [true, false])
    assert.equal(runInput.safeParse({ ...base, localInference: value }).success, false)
  await Promise.all([
    withLocalInference(async () => {
      await Promise.resolve()
      assert.ok(requiresLocalInference())
      for (const provider of ['codex', 'claude', 'gemini', ...paidProviders, 'manual'] as const) {
        await assert.rejects(resolveRoute({ ...base, provider }, true), /LOCAL_INFERENCE_REQUIRED/)
        await assert.rejects(diagnostics(provider), /LOCAL_INFERENCE_REQUIRED/)
      }
      const { profile, route } = await resolveRoute(base, true)
      assert.equal(route.localOnly, false)
      assert.throws(
        () => requireVerifiedLocal({ ...profile, verifiedModels: [] }, model),
        /LOCAL_ONLY_UNVERIFIED/,
      )
      assert.throws(
        () => requireVerifiedLocal({ ...profile, localOnlyVerified: false }, model),
        /LOCAL_ONLY_UNVERIFIED/,
      )
      assert.doesNotThrow(() => requireVerifiedLocal(profile, model))
    }),
    (async () => {
      await Promise.resolve()
      assert.equal(requiresLocalInference(), false)
      for (const provider of ['claude', 'codex'] as const) {
        const { profile } = await resolveRoute({ ...base, provider, model: undefined }, true)
        assert.equal(profile.provider, provider)
        for (const task of ['bot-chat', 'bot-memory'] as const)
          await assert.rejects(dispatch(profile, { ...request, task }), /LOCAL_INFERENCE_REQUIRED/)
        await assert.rejects(
          withLocalInference(() => dispatch(profile, request)),
          /LOCAL_INFERENCE_REQUIRED/,
        )
      }
    })(),
  ])
  assert.equal(requiresLocalInference(), false)
})
test('Persisted local inference and automation markers deny every non-local route after async context ends', async () => {
  for (const marker of [
    { localInference: true as const },
    { automation: { id: 'a', revision: 1, eventId: 'e', scheduledAt: '', source: 'cron' } },
  ]) {
    await assert.rejects(
      resolveRoute({ ...base, ...marker, provider: 'codex', model: undefined }, true),
      /LOCAL_INFERENCE_REQUIRED/,
    )
  }
  assert.equal(researchModel('qwen2.5:32b'), false)
  for (const variant of ['qwen2.5:3b', 'library/qwen2.5:3b-instruct-q4', 'Qwen/Qwen2.5-3B-Instruct']) {
    await assert.rejects(resolveRoute({ ...base, model: variant }, true), /RESEARCH_MODEL_RESTRICTED/)
  }
})
test('Shared flow checks every flattened role, including optional reviewers and inactive paths', () => {
  const g = template('gemma-team', project)
  assert.equal(g.localOnly, false)
  assert.doesNotThrow(() => requireLocalGraph(g))
  const r = g.nodes.find((n) => n.id === 'review')!
  Object.assign(r.config, { provider: 'claude', model: undefined, required: false })
  assert.throws(() => requireLocalGraph(g), /LOCAL_INFERENCE_REQUIRED/)
})
test('Claude subscription does not process the running application source, including a nested work directory', async () => {
  for (const file of ['native/host/src/lib.rs', 'migration/native/package.py', 'DayDream-Web.cmd'])
    await assert.rejects(
      resolveRoute({ ...base, provider:'claude', dir:fileURLToPath(new URL('../',import.meta.url)), files:[file] }, true),
      /CLAUDE_PRODUCT_SCOPE/,
    )
  await assert.rejects(
    resolveRoute(
      {
        ...base,
        provider: 'claude',
        dir: fileURLToPath(new URL('../', import.meta.url)),
        files: ['daydream.cmd'],
      },
      true,
    ),
    /CLAUDE_PRODUCT_SCOPE/,
  )
  await assert.rejects(
    resolveRoute(
      {
        ...base,
        provider: 'claude',
        dir: fileURLToPath(new URL('../daemon/', import.meta.url)),
        files: ['providers.ts'],
      },
      true,
    ),
    /CLAUDE_PRODUCT_SCOPE/,
  )
  await assert.rejects(
    resolveRoute(
      {
        ...base,
        provider: 'claude',
        dir: fileURLToPath(new URL('../', import.meta.url)),
        tests: ['test/provider-policy.test.ts'],
      },
      true,
    ),
    /CLAUDE_PRODUCT_SCOPE/,
  )
})

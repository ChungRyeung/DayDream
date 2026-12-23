import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, link, writeFile, readdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir, homedir } from 'node:os'
import { scanResources, resolveResources, invokeHook } from '../daemon/resources.ts'

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ac-resources-'))
  const dir = join(root, '프로젝트')
  const user = join(root, '사용자')
  const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
  const vars = [homeKey, 'ProgramFiles', 'ProgramData']
  const saved = vars.map((key) => process.env[key])
  for (const key of vars) process.env[key] = user
  t.after(async () => {
    vars.forEach((key, i) => {
      if (saved[i] === undefined) delete process.env[key]
      else process.env[key] = saved[i]
    })
    await rm(root, { recursive: true, force: true })
  })
  assert.equal(homedir(), user)
  await mkdir(dir)
  await mkdir(user)
  async function put(path: string, body: string | object, base = dir) {
    await mkdir(dirname(join(base, path)), { recursive: true })
    await writeFile(join(base, path), typeof body === 'string' ? body : JSON.stringify(body))
  }
  const hook = async (code: string) => {
    await put('.agents/hooks.json', {
      hooks: [{ name: 'gate', event: 'beforeModel', script: 'hooks/gate.mjs' }],
    })
    await put('.agents/hooks/gate.mjs', code)
    const { hooks } = await resolveResources(dir, 'ollama', [], ['gate'])
    return hooks[0]
  }
  return { dir, user, put, hook }
}
const definition = (name: string, body: string, fields = '') =>
  '---\nname: ' + name + '\ndescription: 테스트\n' + fields + '---\n' + body

test('V15: duplicate names require stable source IDs, references are pinned and no skill is auto-selected', async (t) => {
  const { dir, user, put } = await fixture(t)
  await put(
    '.agents/skills/code/SKILL.md',
    definition(
      'review',
      '[guide](references/guide.md) `scripts/check.js`',
      'version: 1.2\nallowed-tools: Read, Edit\nmcp: git\nmodels: [sonnet, haiku]\npermissions: read\n',
    ),
  )
  await put('.agents/skills/code/references/guide.md', '첫 번째 지침')
  await put('.agents/skills/code/scripts/check.js', 'never run or send this')
  await put('.claude/skills/check/SKILL.md', definition('review', 'other'), user)
  await put('.codex/skills/.system/installer/SKILL.md', definition('install', 'installer'), user)
  await put('.gemini/skills/chat/SKILL.md', definition('chat', 'chat', 'providers: [gemini]\n'))
  const { skills, warnings } = await scanResources(dir, 'claude')
  assert.deepEqual(warnings, [])
  assert.equal(skills.length, 4)
  assert.equal(skills.filter((x) => x.duplicate).length, 2)
  const skill = skills.find((x) => x.source === './.agents/skills/code/SKILL.md')!
  assert.equal(skill.version, '1.2')
  assert.deepEqual(skill.tools, ['Read', 'Edit'])
  assert.deepEqual(skill.models, ['sonnet', 'haiku'])
  assert.equal(skill.compatibility, 'unverified')
  assert.equal(skills.find((x) => x.name === 'chat')?.compatibility, 'blocked')
  assert.equal((await resolveResources(dir, 'claude', [], [])).instructions, '')
  await assert.rejects(resolveResources(dir, 'claude', ['review'], []), /SKILL_AMBIGUOUS/)
  await assert.rejects(resolveResources(dir, 'claude', ['chat'], []), /SKILL_UNAVAILABLE/)
  const first = await resolveResources(dir, 'claude', [skill.id], [])
  assert.match(first.instructions, /첫 번째/)
  assert.doesNotMatch(first.instructions, /never run or send this|other/)
  await put('.agents/skills/code/references/guide.md', '다음 지침')
  const next = await resolveResources(dir, 'claude', [skill.id], [])
  assert.notEqual(next.fingerprint, first.fingerprint)
  assert.match(next.instructions, /다음/)
  assert.match(first.instructions, /첫 번째/)
  assert.deepEqual(await readdir(dir), ['.agents', '.gemini'])
})

test('P2-3: nested links, secrets, invalid scope, incomplete and conflicting metadata block selection', async (t) => {
  const { dir, user, put } = await fixture(t)
  const root = '.agents/skills/'
  await put(root + 'escape/SKILL.md', definition('escape', '[data](../other/note.md)'))
  await put(root + 'env/SKILL.md', definition('env', '[env](.env)'))
  await put(root + 'bad/SKILL.md', '---\nname: bad\n---\nBad')
  await put(root + 'conflict/SKILL.md', definition('conflict', 'body', 'name: conflict2\n'))
  await put(root + 'unsafe/SKILL.md', definition('secret', 'password=abcdef0123456789'))
  await put('outside/SKILL.md', definition('outside', 'must stay private'), user)
  const result = await scanResources(dir)
  assert.equal(result.skills.length, 5)
  assert(result.skills.every((x) => x.compatibility === 'blocked' && x.issues.length > 0))
  assert.doesNotMatch(JSON.stringify(result), /abcdef0123456789|must stay private/)
  for (const x of result.skills)
    await assert.rejects(resolveResources(dir, 'codex', [x.id], []), /SKILL_UNAVAILABLE/)
})

test('P2-3: never read a hard-linked skill definition', async (t) => {
  const { dir, user, put } = await fixture(t)
  await put('outside/SKILL.md', definition('outside', 'must stay private'), user)
  await mkdir(join(dir, '.agents/skills/hard'), { recursive: true })
  try {
    await link(join(user, 'outside/SKILL.md'), join(dir, '.agents/skills/hard/SKILL.md'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return t.skip('Sandbox cannot create hard links')
    throw error
  }
  const result = await scanResources(dir)
  assert.equal(result.skills[0].compatibility, 'blocked')
  assert.doesNotMatch(JSON.stringify(result), /must stay private/)
})

test('managed hooks and cached plugin versions are reported without claiming activation', async (t) => {
  const { dir, user, put } = await fixture(t)
  await put('.codex/plugins/cache/store/plugin/v1/skills/a/SKILL.md', definition('a', 'one'), user)
  await put(
    'ClaudeCode/managed-settings.json',
    { hooks: { SessionStart: [{ hooks: [{ command: 'echo hidden' }] }] } },
    user,
  )
  const result = await scanResources(dir, 'codex')
  assert.equal(result.skills[0].compatibility, 'unverified')
  if (process.platform === 'win32') {
    assert.equal(result.hooks[0].scope, 'managed')
    assert.equal(result.hooks[0].policy, 'native_unverified')
  }
})

test('P2-3: never read through a directory junction inside the skill tree', async (t) => {
  const { dir, user, put } = await fixture(t)
  await put('outside/SKILL.md', definition('outside', 'must stay private'), user)
  await mkdir(join(dir, '.agents/skills'), { recursive: true })
  try {
    await symlink(join(user, 'outside'), join(dir, '.agents/skills/outside'), 'junction')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return t.skip('Sandbox cannot create junctions')
    throw error
  }
  const result = await scanResources(dir)
  assert.equal(result.skills[0].compatibility, 'blocked')
  assert.doesNotMatch(JSON.stringify(result), /must stay private/)
})

test('V15: CLI and Git hook definitions stay unobserved and never execute or expose raw config', async (t) => {
  const { dir, user, put } = await fixture(t)
  await put('.claude/settings.json', {
    env: { token: 'private-12345' },
    hooks: {
      PreToolUse: [
        {
          matcher: 'Read',
          hooks: [
            { command: 'node', args: ['./scripts/check.js', 'private-12345'] },
            { command: 'echo private-12345' },
          ],
        },
      ],
    },
  })
  await put(
    '.gemini/settings.json',
    { hooks: { BeforeTool: [{ hooks: [{ name: 'user-check', command: 'bash scripts/check.sh' }] }] } },
    user,
  )
  await put('.codex/hooks.json', {
    hooks: { SessionStart: [{ hooks: [{ command: 'node scripts/check.js' }] }] },
  })
  await put('.codex/config.toml', '[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ncommand = "node scripts/check.js"\n')
  await put('.git/hooks/pre-commit', 'exit 1')
  await put('scripts/check.js', 'throw Error("private-12345")')
  await put('scripts/check.sh', 'exit 1')
  const result = await scanResources(dir, 'codex')
  assert.deepEqual(result.warnings, [])
  assert.equal(result.hooks.length, 6)
  assert(result.hooks.every((h) => !h.executable && h.status === 'unobserved'))
  const claude = result.hooks.filter((h) => h.provider === 'claude')
  assert.equal(claude[0].references[0].path, 'scripts/check.js')
  assert.equal(claude[1].order, 2)
  assert.equal(claude[1].issues[0], 'HOOK_TARGET_UNVERIFIED')
  assert.doesNotMatch(JSON.stringify(result), /private-12345/)
  await assert.rejects(resolveResources(dir, 'codex', [], [claude[0].id]), /HOOK_NOT_EXECUTABLE/)
  await assert.rejects(invokeHook(dir, claude[0], new AbortController().signal), /HOOK_NOT_EXECUTABLE/)
  await put('scripts/check.js', 'changed')
  const changed = (await scanResources(dir, 'codex')).hooks.find((x) => x.id === claude[0].id)!
  assert.notEqual(changed.fingerprint, claude[0].fingerprint)
})

test('P2-6/V76: a changed script or sibling invalidates a selected hook before invocation', async (t) => {
  const { dir, put, hook } = await fixture(t)
  const old = await hook('export default () => true')
  assert.equal(old.status, 'requires_approval')
  const signal = new AbortController().signal
  await put('.agents/hooks/gate.mjs', 'export default () => false')
  await assert.rejects(invokeHook(dir, old, signal), /HOOK_CHANGED/)
  const current = (await resolveResources(dir, 'ollama', [], ['gate'])).hooks[0]
  assert.notEqual(old.fingerprint, current.fingerprint)
  await put('.agents/hooks/more.mjs', 'export default () => true')
  await assert.rejects(invokeHook(dir, current, signal), /HOOK_CHANGED/)
  const next = (await resolveResources(dir, 'ollama', [], ['gate'])).hooks[0]
  await assert.rejects(invokeHook(dir, { ...next, target: 'claude' }, signal), /HOOK_CHANGED/)
  await assert.rejects(invokeHook(dir, next, AbortSignal.abort()), /abort/i)
})

test('host checks accept metadata only and fail closed for missing exports and out-of-scope files', async (t) => {
  const { dir, put } = await fixture(t)
  await put('.agents/hooks.json', {
    hooks: [
      { name: 'plain', event: 'beforeModel', script: 'hooks/plain.mjs' },
      { name: 'escape', event: 'beforeModel', script: '../other.mjs' },
      { name: 'secret', event: 'beforeModel', script: 'hooks/contains-key.mjs' },
      { name: 'bad-event', event: 'write', script: 'hooks/plain.mjs' },
    ],
  })
  await put('.agents/hooks/plain.mjs', 'process.exit()')
  await put('.agents/hooks/contains-key.mjs', 'export default () => "api_key=012345678901"')
  const result = await scanResources(dir)
  assert.equal(result.hooks.length, 4)
  assert(result.hooks.every((h) => !h.executable && h.issues.length > 0))
  assert.doesNotMatch(JSON.stringify(result), /012345678901/)
})

test(
  'managed host runner enforces the current approved code, no Node APIs, and a boolean result',
  { skip: process.platform !== 'win32' || process.arch !== 'x64' },
  async (t) => {
    const { dir, hook } = await fixture(t)
    const signal = new AbortController().signal
    const gate = await hook(
      "export default ({ event, name, provider }) => event==='beforeModel' && name==='gate' && provider==='ollama' && typeof process==='undefined' && typeof require==='undefined' && typeof fetch==='undefined'",
    )
    await assert.rejects(
      invokeHook(dir, gate, signal, () => {
        throw new Error('HOOK_REVOKED')
      }),
      /HOOK_REVOKED/,
    )
    assert.equal(
      (await invokeHook(dir, { ...gate, preview: 'export default () => false' }, signal)).status,
      'executed',
    )
    assert.equal((await invokeHook(dir, await hook('export default () => false'), signal)).status, 'blocked')
    assert.equal(
      (await invokeHook(dir, await hook('export default () => process.env'), signal)).status,
      'failed',
    )
    assert.equal((await invokeHook(dir, await hook('export default () => "yes"'), signal)).status, 'failed')
  },
)

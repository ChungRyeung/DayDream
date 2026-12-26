import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { latestVersion, registerUpdates, updateStatus } from '../daemon/updates.ts'

const release = {
  tag_name: 'v0.24.1',
  draft: false,
  prerelease: false,
  html_url: 'https://example.invalid',
  body: 'untrusted text',
}

test('update notices compare numeric versions and reject prerelease tags', () => {
  assert.deepEqual(updateStatus(release, '0.9.10'), {
    installed: '0.9.10',
    latest: '0.24.1',
    status: 'available',
  })
  assert.equal(updateStatus(release, '0.24.1').status, 'current')
  assert.equal(updateStatus(release, '1.0.0').status, 'ahead')
  assert.throws(() => updateStatus({ ...release, prerelease: true }))
  assert.throws(() => updateStatus({ ...release, draft: true }))
  for (const tag_name of ['v1.0.0-beta', 'v1../2', 'v001.2.3', '0.4.5', 'v0.1.2<a>'])
    assert.throws(() => updateStatus({ ...release, tag_name }))
})

test('update checks disclose no workspace data and consume only the fixed GitHub version', async () => {
  const result = await latestVersion(async (url, options) => {
    assert.equal(url, 'https://api.github.com/repos/ChungRyeung/DayDream/releases/latest')
    assert.equal(options?.redirect, 'error')
    assert.equal(options?.credentials, 'omit')
    assert.equal(options?.body, undefined)
    assert.deepEqual(Object.keys(options!.headers!).sort(), ['accept', 'user-agent'])
    return Response.json(release)
  })
  assert.deepEqual(Object.keys(result).sort(), ['installed', 'latest', 'status'])
  await assert.rejects(
    latestVersion(async () => new Response('a'.repeat(530_000))),
    /TOO_LARGE/,
  )
  await assert.rejects(
    latestVersion(async () => new Response('', { status: 403 })),
    /UNAVAILABLE/,
  )
})

test('update endpoint requires foreground consent, no local-only requests, and reuses recent results', async () => {
  const fastify = createRequire(new URL('../daemon/package.json', import.meta.url))('fastify')
  const app = fastify()
  let calls = 0
  registerUpdates(app, async () => {
    calls++
    return updateStatus(release)
  })
  const url = '/api/updates/check',
    headers = { origin: 'http://127.0.0.1:8765', 'sec-fetch-site': 'same-origin' }
  const payload = { consent: 'github-latest-once', localOnly: false }
  try {
    assert.equal((await app.inject({ url, method: 'POST', payload })).statusCode, 403)
    for (const bad of [{}, { ...payload, localOnly: true }, { ...payload, provider: 'x' }])
      assert.equal((await app.inject({ url, method: 'POST', headers, payload: bad })).statusCode, 400)
    assert.equal(calls, 0)
    assert.equal((await app.inject({ url, method: 'POST', headers, payload })).json().cached, false)
    assert.equal((await app.inject({ url, method: 'POST', headers, payload })).json().cached, true)
    assert.equal(calls, 1)
  } finally {
    await app.close()
  }
})

test('installer requires an explicit decision, scopes removal and supports Windows PowerShell', () => {
  const source = readFileSync(new URL('../tools/installer.ps1', import.meta.url), 'utf8')
  assert.equal(source.charCodeAt(0), 0xfeff)
  const allow = source.indexOf("-cne 'INSTALL'")
  assert.ok(allow > source.indexOf('if ($CheckOnly) { exit 0 }'))
  assert.ok(source.indexOf('[IO.Directory]::CreateDirectory($parent)') > allow)
  assert.match(source, /File\]::Copy\(.+,\$false\)/)
  assert.match(source, /SendToRecycleBin/)
  assert.match(source, /-cne 'REMOVE'/)
  assert.doesNotMatch(source, /Remove-Item.*-Recurse/i)
  if (process.platform === 'win32') {
    const parsed = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$parseErrors=$null; $tokens=$null; [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path tools/installer.ps1).Path,[ref]$tokens,[ref]$parseErrors)|Out-Null; exit $parseErrors.Count',
      ],
      { cwd: new URL('../', import.meta.url), windowsHide: true, timeout: 10000 },
    )
    assert.equal(parsed.status, 0)
  }
})

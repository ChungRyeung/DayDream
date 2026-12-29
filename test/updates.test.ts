import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { latestVersion, registerUpdates, updateStatus } from '../daemon/updates.ts'
import { withLocalInference } from '../daemon/provider-policy.ts'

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
    assert.equal(url, 'https://api.github.com/repos/ChungRyeung/DayDream/releases/tags/v1.0.0')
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
    const local = await withLocalInference(
      async () => await app.inject({ url, method: 'POST', headers, payload }),
    )
    assert.equal(local.statusCode, 403)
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
  const consent = source.indexOf("-cne 'REMOVE'")
  const deletion = source.indexOf('::DeleteDirectory(')
  for (const guard of ['Test-DayDreamUnchanged $install $description', 'Test-DayDreamStopped']) {
    assert.ok(source.slice(source.indexOf('if ($Uninstall) {'), consent).includes(guard))
    assert.ok(source.slice(consent, deletion).includes(guard))
  }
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

test(
  'Windows uninstall guard detects changed code, extra folders and profiles without invoking setup or removal',
  {
    skip: process.platform !== 'win32',
  },
  (t) => {
    const fixture = mkdtempSync(join(tmpdir(), 'daydream-inventory-'))
    t.after(() => rmSync(fixture, { recursive: true, force: true }))
    const manifest = JSON.parse(readFileSync(new URL('../tools/release-files.json', import.meta.url), 'utf8'))
    for (const name of manifest) {
      const path = join(fixture, name)
      assert.ok(path.startsWith(fixture + sep))
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, 'fixture', { flag: 'wx' })
    }
    writeFileSync(join(fixture, 'tools', 'release-files.json'), JSON.stringify(manifest))
    writeFileSync(join(fixture, 'tools', '한글 file.txt'), 'before')
    // Load only named function definitions from the installer. No main block,
    // shell shortcuts, real profile, installer or recycle bin is invoked.
    const script = String.raw`
    $ErrorActionPreference='Stop'
    $errors=$null
    $tokens=$null
    $root=[Management.Automation.Language.Parser]::ParseFile((Resolve-Path tools/installer.ps1).Path,[ref]$tokens,[ref]$errors)
    if ($errors.Count) { throw 'Parse failure' }
    foreach ($statement in $root.EndBlock.Statements) {
        if ($statement -is [Management.Automation.Language.FunctionDefinitionAst] -and
            $statement.Name -in @('Read-DayDreamJson','Test-DayDreamDirectory','Get-DayDreamInventory','Save-DayDreamInventory','Test-DayDreamUnchanged')) {
            . ([scriptblock]::Create($statement.Extent.Text))
        }
    }
    function Assert-DayDreamRefusal([string]$reason) {
        try { Test-DayDreamUnchanged $base 'fixture' }
        catch { if ($_.Exception.Message.Contains($reason)) { return }; throw }
        throw 'Unrecorded content accepted'
    }
    $base=$env:DAYDREAM_TEST_INVENTORY
    $setup=[Management.Automation.Language.Parser]::ParseFile((Resolve-Path tools/setup.ps1).Path,[ref]$tokens,[ref]$errors)
    if ($errors.Count) { throw 'Setup parse failure' }
    foreach ($statement in $setup.EndBlock.Statements) {
        if ($statement -is [Management.Automation.Language.FunctionDefinitionAst] -and $statement.Name -eq 'Test-DayDreamRuntimeFiles') {
            . ([scriptblock]::Create($statement.Extent.Text))
        }
    }
    Test-DayDreamRuntimeFiles $base
    $list=Join-Path $base 'tools/release-files.json'
    $paths=Read-DayDreamJson $list
    [IO.File]::WriteAllText($list,(ConvertTo-Json -InputObject ($paths+@('web/missing-runtime.js'))))
    try { Test-DayDreamRuntimeFiles $base; throw 'Accepted a package with missing runtime modules' }
    catch { if (-not $_.Exception.Message.Contains('missing-runtime.js')) { throw } }
    [IO.File]::WriteAllText($list,(ConvertTo-Json -InputObject $paths))
    $original=Get-DayDreamInventory $base
    [IO.Directory]::CreateDirectory((Join-Path $base 'node_modules')) | Out-Null
    [IO.Directory]::CreateDirectory((Join-Path $base 'tools/ac-jobwrap-bin')) | Out-Null
    $file=Join-Path $base 'node_modules/example.js'
    [IO.File]::WriteAllText($file,'example')
    Save-DayDreamInventory $base 'fixture' $original
    Test-DayDreamUnchanged $base 'fixture'
    [IO.File]::WriteAllText((Join-Path $base 'tools/ac-jobwrap-bin/local-12345678-1234-1234-1234-123456789abc.exe'),'helper fixture')
    Test-DayDreamUnchanged $base 'fixture'
    [IO.File]::WriteAllText($file,'changed')
    Assert-DayDreamRefusal 'node_modules/example.js'
    [IO.File]::WriteAllText($file,'example')
    $file=(Get-ChildItem -LiteralPath (Join-Path $base 'tools') -Filter '* file.txt').FullName
    [IO.File]::WriteAllText($file,'after!')
    Assert-DayDreamRefusal 'file.txt'
    [IO.File]::WriteAllText($file,'before')
    [IO.Directory]::CreateDirectory((Join-Path $base 'my project')) | Out-Null
    Assert-DayDreamRefusal 'my project'
    [IO.File]::WriteAllText((Join-Path $base 'my project/.ac-owner'),'fixture')
    Assert-DayDreamRefusal 'User data detected'
  `
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      cwd: new URL('../', import.meta.url),
      windowsHide: true,
      timeout: 30000,
      encoding: 'utf8',
      env: { ...process.env, DAYDREAM_TEST_INVENTORY: fixture },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(join(fixture, 'my project', '.ac-owner'), 'utf8'), 'fixture')
    assert.ok(!readFileSync(join(fixture, '.daydream-installed'), 'utf8').includes('daydream-inventory-'))
  },
)

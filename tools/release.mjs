// Explicit source manifest. No git credentials, installs, network calls or automatic publishing.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, lstatSync, realpathSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve, relative, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)))
const arg = process.argv.slice(2)
const candidate = arg.length===1 && arg[0]==='--candidate'
assert.ok(
  !arg.length || candidate || (arg.length === 2 && arg[0] === '--source' && arg[1].trim()),
  'Usage: node tools/release.mjs [--source NEW_DIRECTORY | --candidate]',
)
function read(name) {
  const path = join(root, name)
  const stat = lstatSync(path)
  assert.ok(
    stat.isFile() &&
      stat.nlink === 1 &&
      relative(root, realpathSync.native(path)).split('\\').join('/') === name,
    'Unexpected file or link: ' + name,
  )
  assert.ok(stat.size <= 8 * 1024 * 1024, 'Unexpectedly large source: ' + name)
  return readFileSync(path)
}
const names = JSON.parse(read('tools/release-files.json'))
const unique = new Set(names.map((n) => n.toLowerCase()))
assert.equal(unique.size, names.length, 'Duplicate filename')
const files = new Map()
for (const name of names) {
  assert.match(name, /^[a-zA-Z0-9._/가-힣 -]+$/)
  assert.ok(
    !isAbsolute(name) &&
      name
        .split('/')
        .every(
          (part) =>
            part &&
            !/^(?:\.{1,2}|\.git|\.tmp|dist|evidence|node_modules|ac-jobwrap-bin|\.env.*|\.ac|profile\.v\d+)$/i.test(
              part,
            ) &&
            !/[. ]$/.test(part),
        ),
    name,
  )
  assert.ok(
    !/^test\/fixtures\/.+\/|\.(?:sqlite.*|exe|dll|pfx|pem|key|token|log|lnk|db|zip)$/i.test(name),
    name,
  )
  const bytes = read(name)
  if (!/\.(?:png|ico)$/i.test(name)) {
    const source = bytes.toString('utf8')
    assert.ok(
      !source.includes('\0') &&
        // Standalone PEM header strings are fixtures used by the redaction tests.
        !/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^-]{0,150}[A-Za-z0-9+/]{32,}|(?:gh[pousr]_|github_pat_)\w{30,}|sk-(?:proj-)?[a-zA-Z0-9_-]{40,}/.test(
          source,
        ),
      'Inspect possible sensitive data in ' + name,
    )
  }
  files.set(name, bytes)
}
function text(name) {
  assert.ok(files.has(name), 'Missing required file: ' + name)
  return files.get(name).toString('utf8')
}
const pkg = JSON.parse(text('package.json'))
assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
assert.equal(pkg.name, 'daydream')
assert.match(text('LICENSE'), /^DayDream 개인 비상업적 이용 라이선스 1\.0/)
for (const prefix of ['', 'cli/', 'shared/', 'daemon/', 'web/']) {
  const app = JSON.parse(text(prefix + 'package.json'))
  assert.equal(app.version, pkg.version)
  assert.equal(app.private, true)
  assert.equal(app.license, 'SEE LICENSE IN ' + (prefix ? '../' : '') + 'LICENSE')
}
for (const name of [
  'setup.cmd',
  'daydream.cmd',
  'THIRD_PARTY_NOTICES.md',
  'third_party/playwright-LICENSE.txt',
  'third_party/playwright-NOTICE.txt',
  'web/daydream.svg',
  'web/daydream.ico',
  'web/mobile/icon-192.png',
  'web/mobile/icon-512.png',
  'web/index.html',
  'web/mobile/index.html',
  'cli/main.ts',
  'daemon/main.ts',
  'tools/release-files.json',
  'tools/selection.mjs',
])
  assert.ok(files.has(name), name)
// Keep an explicit, reviewed manifest even for lazy features. Check links
// against the exported files, never the developer's larger working tree.
function requireSource(name, specifier) {
  const target = relative(
    root,
    resolve(root, dirname(name), decodeURIComponent(specifier.split(/[?#]/)[0])),
  ).replaceAll('\\', '/')
  assert.ok(files.has(target), 'Missing dependency in ' + name + ' to ' + specifier)
}
for (const name of names.filter((n) => /^(?:daemon|shared|cli|web)\/(?!tests\/).+\.(?:[cm]?js|ts)$/.test(n))) {
  const source = text(name)
  // Static imports, re-exports, literal import() and file-backed helpers.
  for (const [, specifier] of source.matchAll(
    /\b(?:from|import(?:\s*\()?|new\s+URL\s*\()\s*["'](\.{1,2}\/[^'"\r\n]+\.(?:[cm]?js|ts|json|cs))["']/g,
  )) requireSource(name, specifier)
}
for (const name of ['web/index.html','web/mobile/index.html']) {
  for (const [, asset] of text(name).matchAll(/\b(?:src|href)=["']([^'"]+)["']/g)) {
    if (asset.startsWith('#') || /^(?:https?:|data:|\/\/)/.test(asset)) continue
    requireSource(name, asset.replace(/^\//,''))
  }
}
for (const name of names.filter((name) => /\.md$/.test(name))) {
  for (const [, url] of text(name).matchAll(/\]\(([^()\n]+)\)/g)) {
    if (/^(?:https?:|#|mailto:)/.test(url)) continue
    const link = relative(
      root,
      resolve(root, dirname(name), decodeURIComponent(url.split('#')[0])),
    ).replaceAll('\\', '/')
    assert.ok(files.has(link), 'Broken link in ' + name + ' to ' + url)
  }
}
function exportFiles(folder) {
  for (const [name, bytes] of files) {
    const path = join(folder, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes, { flag: 'wx' })
  }
}
if (arg[0] === '--source') {
  const folder = resolve(arg[1])
  mkdirSync(folder)
  exportFiles(folder)
  console.log('Exported ' + files.size + ' reviewed files to ' + folder)
} else {
  assert.equal(process.platform, 'win32', 'Windows x64 is required for packaging')
  const dist = join(root, 'dist')
  mkdirSync(dist, { recursive: true })
  assert.equal(realpathSync.native(dist), dist, 'Distribution folder must not be a link')
  // Keep a development bundle distinct from the public release for the same
  // package version. No author, machine, checkout location or timestamps.
  const inventory = [...files].map(([path,bytes])=>({
    path, size:bytes.length, sha256:createHash('sha256').update(bytes).digest('hex'),
  }))
  const sourceDigest = createHash('sha256').update(JSON.stringify(inventory)).digest('hex')
  const suffix = candidate ? '-candidate-' + sourceDigest.slice(0,16) : ''
  const stem = 'DayDream-' + pkg.version + suffix + '-web-windows-x64.zip'
  const folder = mkdtempSync(join(tmpdir(), 'daydream-release-'))
  try {
    const stage = join(folder, 'source')
    const zip = join(folder, stem)
    exportFiles(stage)
    const ps = spawnSync(
      join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `
      $ErrorActionPreference='Stop'
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      $archive=[IO.Compression.ZipFile]::Open($env:DD_ARCHIVE,'Create')
      try {
        foreach ($file in (Get-Content -LiteralPath (Join-Path $env:DD_STAGE 'tools/release-files.json') -Encoding UTF8 -Raw | ConvertFrom-Json)) {
          $entry=$archive.CreateEntry($file)
          $entry.LastWriteTime=[DateTimeOffset]::new(2000,1,1,0,0,0,[TimeSpan]::Zero)
          $stream=$entry.Open()
          try {
            $content=[IO.File]::ReadAllBytes((Join-Path $env:DD_STAGE $file))
            $stream.Write($content,0,$content.Length)
          } finally { $stream.Dispose() }
        }
      } finally { $archive.Dispose() }
    `,
      ],
      { env: { ...process.env, DD_STAGE: stage, DD_ARCHIVE: zip }, stdio: 'inherit' },
    )
    if (ps.error) throw ps.error
    assert.equal(ps.status, 0, 'ZIP creation failed')
    const bytes = readFileSync(zip)
    const digest = createHash('sha256').update(bytes).digest('hex')
    const save = (name, body) => {
      const path = join(dist, name)
      try {
        writeFileSync(path, body, { flag: 'wx' })
      } catch (e) {
        if (e.code !== 'EEXIST') throw e
        assert.ok(
          read('dist/' + name).equals(Buffer.from(body)),
          'Existing package differs. Move it or change version: ' + name,
        )
      }
    }
    save(stem, bytes)
    save(stem + '.sha256', digest + '  ' + stem + '\n')
    if(candidate) {
      save(stem+'.manifest.json', JSON.stringify({
        format:1, channel:'candidate', version:pkg.version, acceptance:'pending',
        archive:stem, sha256:digest, sourceDigest, files:inventory,
      },null,2)+'\n')
    }
    console.log(stem, files.size + ' files', digest)
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
  }
}

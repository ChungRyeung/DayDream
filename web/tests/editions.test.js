import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { template } from '../graph.js'
import { version } from '../../shared/contracts.ts'

const read = (name) => readFileSync(new URL('../../' + name, import.meta.url), 'utf8')
const json = (name) => JSON.parse(read(name))

test('Web, mobile shell, Windows and Linux ship the same release version', () => {
  for (const prefix of ['', 'web/', 'shared/', 'cli/', 'daemon/'])
    assert.equal(json(prefix + 'package.json').version, version, prefix)
  for (const crate of ['client', 'control', 'host']) {
    const manifest = read('native/' + crate + '/Cargo.toml').split('[package]')[1].split('[')[0]
    assert.equal(manifest.match(/^version\s*=\s*"([^"]+)"/m)?.[1], version, crate)
  }
  const shell = json('shared/mobile-assets.json').version
  assert.equal(shell.split('-mobile-')[0], version)
  for (const file of ['app.js', 'sw.js'])
    assert.ok(read('web/mobile/' + file).includes("const mobileVersion = '" + shell + "'"), file)
  assert.ok(read('native/desktop/src/standalone/updates.rs').includes('None => "' + version + '"'))
  assert.ok(read('DayDream-Native.cmd').includes('DayDream-' + version + '-native-windows-x64'))
})

test('every bundled Web workflow has the same nodes, options and edges on both native desktops', () => {
  const root = 'native/desktop/src/standalone/graph/'
  const bank = json(root + 'web-presets.json')
  const presets = read(root + 'presets.rs')
  const names = [...presets.matchAll(/"web\/([a-z-]+)"/g)].map((m) => m[1])
  assert.deepEqual(names.sort(), Object.keys(bank).sort())
  assert.equal(names.length, 15)
  for (const name of names) {
    const expected = template(name, { dir: 'C:/Example' })
    assert.deepEqual(bank[name], expected, name)
  }
})

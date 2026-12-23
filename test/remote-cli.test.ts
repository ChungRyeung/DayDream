import assert from 'node:assert/strict'
import { test } from 'node:test'
import { stripVTControlCharacters } from 'node:util'
import { spawnSync } from 'node:child_process'
import { runCli } from '../cli/main.ts'
import { enableRemote, pair, qrText, remoteOptions, rotate } from '../cli/remote.ts'

function fixture(answer = '012345', state = 'awaiting_pc') {
  const entries: [string, object?][] = []
  const output: string[] = []
  let reads = 0
  const name = '\x1b[2J휴대폰\n\u202e'
  const getClient = async () => ({
    api: async <T>(path: string, body?: object) => {
      entries.push([path, body])
      const request = { id: 'link', expiresAt: new Date(Date.now() + 300000).toISOString() }
      if (path === '/pairing') return { ...request, status: 'pending', matrix: [[true]] } as T
      if (path === '/devices')
        return {
          pairing: { ...request, name, status: reads++ ? state : 'pending', code: '012345' },
        } as T
      return { ok: true } as T
    },
    send: async <T>(): Promise<T> => assert.fail('pairing must not use the command journal'),
  })
  const tty = {
    interactive: true,
    write: (value: string) => {
      output.push(value)
    },
    wait: async () => {},
    prompt: async (value: string) => {
      output.push(value)
      return answer
    },
  }
  return { getClient, entries, output, tty }
}

test('PC pairing and token rotation require a real terminal before any requests', async () => {
  const { getClient, tty, entries, output } = fixture()
  tty.interactive = false
  await assert.rejects(pair(getClient, tty), /PAIR_TTY_REQUIRED/)
  await assert.rejects(rotate(getClient, tty), /PAIR_TTY_REQUIRED/)
  for (const args of [
    ['pair', '--json'],
    ['pair', '--allow-once'],
    ['token'],
    ['token', 'rotate', '--send'],
    ['pair', '--remote-origin', 'https://pc.example'],
  ])
    await assert.rejects(runCli(args, getClient), /INVALID_COMMAND/)
  assert.deepEqual(entries, [])
  assert.deepEqual(output, [])
  const child = spawnSync(process.execPath, ['cli/main.ts', 'pair'], {
    encoding: 'utf8',
    cwd: new URL('../', import.meta.url),
  })
  assert.notEqual(child.status, 0)
  assert.equal(child.stdout, '')
  assert.match(child.stderr, /PAIR_TTY_REQUIRED/)
  assert.doesNotMatch(child.stderr, /pair=|[▀▄█]|\b\d{6}\b/)
})

test('ac pair compares six digits including a leading zero, sanitizes prompt and denies a mismatch', async () => {
  const { getClient, tty, entries, output } = fixture()
  await pair(getClient, tty)
  assert.deepEqual(entries, [
    ['/pairing', {}],
    ['/devices', undefined],
    ['/devices', undefined],
    ['/pairing/link/approve', { code: '012345' }],
  ])
  assert.match(output[0], /▀/)
  const prompt = output.find((text) => text.includes('012345'))!
  assert.match(prompt, /휴대폰/)
  assert.doesNotMatch(prompt, /\x1b|\u202e|휴대폰\n\n/)
  assert.doesNotMatch(output.join(''), /pair=/)
  for (const value of ['', '12345', 'y']) {
    const no = fixture(value)
    await pair(no.getClient, no.tty)
    assert.deepEqual(no.entries.at(-1), ['/pairing/link/deny', {}])
  }
})

test('obsolete or already approved pairing does not produce another decision', async () => {
  for (const state of ['approved', 'expired', 'denied', 'complete']) {
    const f = fixture('012345', state)
    await assert.rejects(pair(f.getClient, f.tty), /PAIRING_EXPIRED/)
    assert.equal(f.entries.length, 3)
    assert.doesNotMatch(f.output.join(''), /012345/)
  }
  const f = fixture()
  await assert.rejects(pair(f.getClient, { ...f.tty, columns: 8 }), /PAIR_WIDER_TERMINAL_REQUIRED/)
  assert.deepEqual(f.entries.at(-1), ['/pairing/link/deny', {}])
  assert.deepEqual(f.output, [])
})

test('QR text keeps four blank modules on every side without serializing the source URL', () => {
  const qr = stripVTControlCharacters(
    qrText([
      [true, false, true],
      [true, true, false],
      [false, false, true],
    ]),
  )
  const rows = qr.split('\n')
  assert.equal(rows.length, 6)
  assert.equal(rows[2], '    █▄▀    ')
  assert.equal(rows[3], '      ▀    ')
  for (const i of [0, 1, 4, 5]) assert.equal(rows[i], ' '.repeat(11))
})

test('ac token rotate defaults to no and never creates a pairing', async () => {
  for (const value of ['', 'n', 'Y']) {
    const f = fixture(value)
    await rotate(f.getClient, f.tty)
    assert.deepEqual(f.entries, value === 'Y' ? [['/tokens/rotate', {}]] : [])
  }
})

test('remote startup is opt-in, validates origin/port and respects an existing daemon configuration', async () => {
  assert.equal(remoteOptions(), undefined)
  const remote = remoteOptions('https://PC.EXAMPLE/')!
  assert.deepEqual(remote, { origin: 'https://pc.example', port: 8766 })
  assert.equal(remoteOptions('https://pc.example:9443', '9001')!.port, 9001)
  for (const origin of [
    '',
    'http://pc.example',
    'https://user@host',
    'https://pc.example/console',
    'https://pc.example?secret=1',
    'https://pc.example#frag',
  ])
    assert.throws(() => remoteOptions(origin), /REMOTE_ORIGIN_INVALID/)
  for (const port of ['8765', '8767', '999', '65536', '8000.1'])
    assert.throws(() => remoteOptions('https://pc.example', port), /REMOTE_PORT_INVALID/)
  const sends: object[] = []
  let enabled = false
  const api = async <T>(path: string, body?: object) => {
    assert.equal(path, '/remote')
    if (body) {
      sends.push(body)
      enabled = true
    }
    return { ...remote, enabled } as T
  }
  await enableRemote(api, remote)
  await enableRemote(api, remote)
  await assert.rejects(enableRemote(api, { ...remote, port: 9900 }), /REMOTE_ALREADY_ENABLED/)
  assert.deepEqual(sends, [{ enabled: true, ...remote }])
})

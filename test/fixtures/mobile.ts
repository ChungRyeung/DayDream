import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Engine } from '../../daemon/engine.ts'
import { createServer } from '../../daemon/server.ts'
import { Store } from '../../daemon/store.ts'
import { template } from '../../web/graph.js'

export const original = 'export const total = (price, count, delivery) => (price + delivery) * count\n'
export const fixed = 'export const total = (price, count, delivery) => price * count + delivery\n'
export const model = 'qwen2.5-coder:7b'
const suite =
  "import {total} from './total.mjs'\nimport test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('delivery',()=>assert.equal(total(100,3,20),320))\n"
export async function mobileFixture(extra = false) {
  const tmp = await mkdtemp(join(import.meta.dirname, 'remote-'))
  const [dir, home, registry] = ['주문 관리', 'state', 'owner'].map((s) => join(tmp, s))
  for (const path of [dir, home, registry]) await mkdir(path)
  const files = extra ? ['total.mjs', 'rss.ts', 'cost.mjs'] : ['total.mjs']
  for (const file of files) await writeFile(join(dir, file), original)
  await writeFile(join(dir, 'total.test.mjs'), suite)
  const store = new Store(home)
  const engine = new Engine(
    store,
    home,
    async (req) => {
      if (req.task === 'plan')
        return { summary: '수량이 여러 개인 주문에서 배송비 계산을 확인합니다.', edits: [] }
      if (req.task === 'review')
        return {
          summary: '배송비는 한 번만 더합니다. 수량이 3인 주문의 검사를 통과했습니다.',
          edits: [],
          verdict: 'approved',
          targetHash: req.targetHash,
          reviewedPaths: req.files.map((f) => f.path),
          findings: [],
        }
      return {
        summary: '상품 금액에 수량을 곱한 뒤 배송비를 더하도록 수정했습니다.',
        edits: files.map((path) => ({ path, content: fixed })),
      }
    },
    registry,
  )
  const pc = createServer(engine, 'local-test', () => assert.fail())
  const api = async (path: string, payload?: object, status = 200) => {
    const res = await pc.inject({
      method: payload ? 'POST' : 'GET',
      url: '/api/' + path,
      payload,
      headers: { host: '127.0.0.1:8765', 'x-canvas': 'local-test', 'idempotency-key': randomUUID() },
    })
    assert.equal(res.statusCode, status, path + ' ' + res.json().error)
    return res.json()
  }
  const make = (name = 'plan-and-code') => {
    const g = template(name, {
      dir,
      files,
      tests: ['total.test.mjs'],
      goal: '여러 상품을 주문할 때 배송비가 한 번만 더해지도록 수정해 주세요.',
    })
    g.localOnly = false
    for (const n of g.nodes)
      if (n.kind === 'Agent') {
        n.config.provider = 'ollama'
        n.config.model = model
      }
    g.name = name === 'branch' ? '검토 항목 선택' : '주문 배송비 수정'
    return g
  }
  const saved = await api('flows', { graph: make() })
  const publish = (shared = true) => api('remote/flow', { id: saved.id, version: saved.version, shared })
  async function close() {
    await engine.stop()
    await pc.close()
    engine.close()
    store.close()
    await rm(tmp, { recursive: true, force: true })
  }
  return { pc, store, engine, dir, files, saved, api, make, publish, close }
}

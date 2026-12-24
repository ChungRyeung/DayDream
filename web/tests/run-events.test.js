import assert from 'node:assert/strict'
import { test } from 'node:test'
import { recentEvents, watchChanges } from '../run-events.js'

test('PC detail resumes contiguous per-run events and restarts at the newest window on a gap', async () => {
  const run = { id: 'work', latestCursor: 209 }
  const rows = Array.from({ length: 200 }, (_, i) => ({ runId: run.id, seq: i + 10 }))
  const get = async (path) => {
    assert.equal(path, '/runs/work/events?after=208')
    return rows.slice(-1)
  }
  assert.deepEqual(await recentEvents(get, run, rows.slice(0, -1)), rows)
  assert.deepEqual(
    await recentEvents(
      async (path) => {
        assert.equal(path, '/runs/work/events?after=9')
        return rows
      },
      run,
      rows.slice(1),
    ),
    rows,
  )
  await assert.rejects(
    recentEvents(async () => rows.slice(1), run),
    /STALE_CURSOR/,
  )
})

test('PC SSE sends X-Canvas, tolerates chunk splits and global skips, rejects replayed IDs', async (t) => {
  const changes = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, '/api/events?after=3')
    assert.equal(init.headers['X-Canvas'], 'only-in-header')
    return new Response(
      new ReadableStream({
        start(controller) {
          for (const chunk of [
            ': ping\n\nid: 6\nda',
            'ta: {"globalId":6}\n\nid: 6\ndata: {"globalId":6}\n\n',
          ])
            controller.enqueue(new TextEncoder().encode(chunk))
          controller.close()
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    )
  })
  await assert.rejects(
    watchChanges('only-in-header', 3, (id) => changes.push(id)),
    /STALE_CURSOR/,
  )
  assert.deepEqual(changes, [6])
})

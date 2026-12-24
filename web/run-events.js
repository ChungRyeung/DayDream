// Only merge a contiguous run sequence. Global IDs can legitimately skip.
export async function recentEvents(get, run, retained = []) {
  const end = run.latestCursor
  const floor = Math.max(0, end - 200)
  const rows = retained.filter((e) => e.runId === run.id && e.seq > floor && e.seq <= end)
  if (!rows.every((e, i) => e.seq === floor + i + 1)) rows.length = 0
  if (floor + rows.length < end) {
    const page = await get('/runs/' + run.id + '/events?after=' + (floor + rows.length))
    for (const e of page) {
      if (e.seq > end) break
      if (e.runId !== run.id || e.seq !== floor + rows.length + 1) throw Error('STALE_CURSOR')
      rows.push(e)
    }
    if (floor + rows.length !== end) throw Error('STALE_CURSOR')
  }
  return rows
}

export async function watchChanges(token, after, changed, signal) {
  const res = await fetch('/api/events?after=' + after, {
    headers: { 'X-Canvas': token, Accept: 'text/event-stream' },
    cache: 'no-store',
    redirect: 'error',
    signal,
  })
  if (!res.ok || !res.body || !res.headers.get('content-type')?.startsWith('text/event-stream'))
    throw Error('STALE_CURSOR')
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) return
      buffer += value
      let boundary
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        if (frame.startsWith(':')) continue
        const [id, data] = frame.split('\n')
        const row = JSON.parse(data.slice(6))
        if (!Number.isSafeInteger(row.globalId) || row.globalId <= after || id !== 'id: ' + row.globalId)
          throw Error('STALE_CURSOR')
        after = row.globalId
        changed(after)
      }
      if (buffer.length > 65536) throw Error('STALE_CURSOR')
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

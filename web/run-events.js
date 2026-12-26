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

// A modal deliberately suspends list updates to preserve the user's draft.
// Lock its original decision even if no event arrives while the user reads.
export function lockExpiredDecision(modal, now = Date.now()) {
  if (!modal.open || !modal.dataset.expires || Date.parse(modal.dataset.expires) > now) return false
  for (const control of modal.querySelectorAll('[data-act=submit],[data-act=deny-tool]'))
    control.disabled = true
  const message = modal.querySelector('#failure')
  if (message && !message.textContent)
    message.textContent = modal.ownerDocument.documentElement.lang === 'en'
      ? 'This request expired. Close it and check the latest run status.'
      : '요청 기한이 지났습니다. 창을 닫고 최신 실행 상태를 확인하세요.'
  return true
}

// Views also depend on expiring review/rejection deadlines. The PC daemon
// reports its clock even on an otherwise idle poll. Only expire capabilities
// here, never grant them based on the browser's clock.
function expire(row, at) {
  const action = row.state === 'waiting_approval' ? 'approve' : row.state === 'reject_pending' ? 'withdraw' :
    row.state==='waiting_tool_approval'?'decide':row.state==='waiting_hook_approval'?'hook_decision':''
  if (!action || !row.allowedActions.includes(action)) return row
  const until = action === 'approve' ? row.review?.expiresAt : action==='decide'?row.tool?.expiresAt:
    action==='hook_decision'?row.hookRequest?.expiresAt:row.rejection?.deadline
  if (Date.parse(until) > at) return row
  return { ...row, allowedActions: row.allowedActions.filter((a) => a !== action) }
}

export function mergeSnapshot(previous, page) {
  if (!Number.isSafeInteger(page?.cursor) || page.cursor < 0) return
  if (Array.isArray(page.runs))
    return { runs: page.runs, cursor: page.cursor, snapshotEpoch: page.epoch }
  if (!previous?.snapshotEpoch || page.epoch !== previous.snapshotEpoch ||
      page.base !== previous.cursor || page.cursor < page.base || !Number.isFinite(page.at) ||
      !Array.isArray(page.changes) || !Array.isArray(page.created) ||
      (page.changes.length === 0) !== (page.cursor === page.base)) return
  const changes = new Map(page.changes.map((r) => [r.id, r]))
  const created = new Set(page.created)
  if (changes.size !== page.changes.length || created.size !== page.created.length) return
  const added = []
  for (const id of created) {
    const row = changes.get(id)
    if (!row) return
    added.push(expire(row, page.at))
    changes.delete(id)
  }
  let runs
  for (let i = 0; i < previous.runs.length; i++) {
    const old = previous.runs[i]
    const update = changes.get(old.id)
    if (created.has(old.id) || (update && update.stateVersion < old.stateVersion)) return
    changes.delete(old.id)
    const next = expire(update || old, page.at)
    if (next !== old) {
      runs ??= previous.runs.slice()
      runs[i] = next
    }
  }
  if (changes.size) return
  runs ??= previous.runs
  return { runs: added.length ? added.concat(runs) : runs, cursor: page.cursor, snapshotEpoch: page.epoch }
}

export async function readSnapshot(get, previous) {
  const path = '/runs/snapshot'
  if (previous?.snapshotEpoch) {
    const page = await get(path + '?since=' + previous.cursor + '&epoch=' + encodeURIComponent(previous.snapshotEpoch))
    const result = mergeSnapshot(previous, page)
    if (result) return result
  }
  const result = mergeSnapshot(null, await get(path))
  if (!result) throw Error('STALE_CURSOR')
  return result
}

export async function watchChanges(token, after, changed, signal, idleMs = 24000) {
  const idle = new AbortController()
  let timer
  function reset() {
    clearTimeout(timer)
    timer = setTimeout(() => idle.abort(), idleMs)
  }
  reset()
  try {
    await streamChanges(token, after, changed, signal ? AbortSignal.any([signal, idle.signal]) : idle.signal, reset)
  } finally {
    clearTimeout(timer)
  }
}

async function streamChanges(token, after, changed, signal, reset) {
  const res = await fetch('/api/events?after=' + after, {
    headers: { 'X-Canvas': token, Accept: 'text/event-stream' },
    cache: 'no-store',
    redirect: 'error',
    signal,
  })
  if (res.status === 401) throw Error('LOCAL_AUTH_REQUIRED')
  if (!res.ok || !res.body || !res.headers.get('content-type')?.startsWith('text/event-stream'))
    throw Error('STALE_CURSOR')
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) return
      reset()
      buffer += value
      let boundary
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        if (boundary > 65536) throw Error('STALE_CURSOR')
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

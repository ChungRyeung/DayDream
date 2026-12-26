import { maybeSecret } from './graph.js'
import { e } from './ui.js'

// Strictly a local preview. The daemon still parses and authorizes the complete
// answer against its original request when the operator explicitly accepts it.
export function proposalSummary(raw, plan = false) {
  if (!raw || raw.length > 1024 * 1024 || maybeSecret.test(raw)) return null
  let obj
  try {
    obj = JSON.parse(raw)
  } catch {
    return null
  }
  const safe = (v) =>
    typeof v === 'string' && v.isWellFormed() && !/[\u0000\u001b\u202a-\u202e\u2066-\u2069]/.test(v)
  if (!safe(obj?.summary) || !/^\s*\{/.test(raw)) return null
  if (plan) return Object.keys(obj).length === 1 && obj.summary.trim() ? { ...obj, edits: [] } : null
  if (
    !safe(obj.question) ||
    !Array.isArray(obj.edits) ||
    obj.edits.length > 32 ||
    (!obj.edits.length && !obj.question.trim()) ||
    (obj.edits.length && obj.question.trim()) ||
    Object.keys(obj).some((k) => !['question', 'summary', 'edits'].includes(k))
  )
    return null
  const paths = new Set()
  for (const edit of obj.edits) {
    if (
      !safe(edit?.path) ||
      !edit.path.trim() ||
      /[\r\n]/.test(edit.path) ||
      Object.keys(edit).length !== 2 ||
      !(safe(edit.content) || safe(edit.append))
    )
      return null
    const path = edit.path.toLowerCase().normalize().replaceAll('\\', '/')
    if (paths.has(path)) return null
    paths.add(path)
  }
  return obj
}

// Called on demand, after pressing "accept result". Only consider complete
// logical lines currently visible on the terminal at the newest viewport.
// No scrollback, prompt substring search, polling, clipboard access or storage.
export function visibleProposal(term, plan = false) {
  try {
    const buffer = term.buffer.active
    if (buffer.viewportY !== buffer.baseY || term.rows > 200) return ''
    let result = '',
      line = null
    const bottom = Math.min(buffer.length, buffer.viewportY + term.rows)
    for (let i = buffer.viewportY; i < bottom; i++) {
      const entry = buffer.getLine(i)
      if (!entry) return ''
      if (!entry.isWrapped) line = ''
      if (line === null) continue
      const wrapped = buffer.getLine(i + 1)?.isWrapped
      line += entry.translateToString(!wrapped)
      if (line.length > 128 * 1024) return ''
      if (wrapped) continue
      const json = line.trim()
      if (json.startsWith('{') && json.endsWith('}') && proposalSummary(json, plan)) {
        if (result) return ''
        result = json
      }
    }
    return result
  } catch {
    return ''
  }
}

export function proposalPreview(raw, plan = false) {
  const p = proposalSummary(raw, plan)
  if (!p) return ''
  const files = p.edits
    .map((edit) => {
      const text = edit.content ?? edit.append
      const lines = text.split(/\r?\n/).length
      return `<details><summary>${e(edit.path)} · ${edit.append != null ? '추가' : '전체 파일'} · ${lines}줄</summary>
      <pre>${e(text.slice(0, 8000))}${text.length > 8000 ? '\n… 나머지는 위의 원문에서 확인하세요.' : ''}</pre></details>`
    })
    .join('')
  return `<strong>${plan ? '계획' : p.question ? '질문' : '변경안 ' + p.edits.length + '개'} 미리보기</strong>
    <p>${e((p.question || p.summary).slice(0, 600))}</p>${files}`
}

import { hashBody, sha } from '../shared/local.ts'
import type { Journal } from './journal.ts'

// Only immutable approval inputs go into a backup. Progress, later attempts
// and the result of a partial Undo must never change its expected contents.
export function backupEntry(o: Journal['operations'][number]) {
  return {
    group: o.group,
    ...o.before,
    present: o.before.content !== null,
    hash: o.before.content === null ? null : sha(o.before.content),
    after: {
      present: o.content !== null,
      hash: o.content === null ? null : sha(o.content),
      attributes: o.attributes,
    },
  }
}

export function matchesCodeBackup(r: Journal, data: string) {
  try {
    const parsed = JSON.parse(data)
    if (parsed.receiptId !== r.id || parsed.reviewHash !== r.reviewHash ||
        !Array.isArray(parsed.files) || parsed.files.length !== r.operations.length) return false
    if (parsed.format === 2)
      return parsed.repository === r.repository &&
        hashBody(parsed.groups) === hashBody(r.groups.map(({ id, paths }) => ({ id, paths }))) &&
        hashBody(parsed.files) === hashBody(r.operations.map(backupEntry))
    return parsed.format === 1 && r.operations.every(({before},i) => {
      const saved = parsed.files[i]
      return before.path === saved.path && before.identity === saved.identity && before.content === saved.content
    })
  } catch { return false }
}

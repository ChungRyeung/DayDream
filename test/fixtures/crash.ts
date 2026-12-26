import { Store } from '../../daemon/store.ts'
import { Writer } from '../../daemon/journal.ts'
import { Ownership } from '../../daemon/ownership.ts'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

const [home, registry, id, phase, action, key = randomUUID()] = process.argv.slice(2)
if (!home.startsWith(join(import.meta.dirname, '..', 'ac-journal-'))) throw new Error('fixture required')
const db = new Store(home)
const writer = new Writer(db, new Ownership(db, registry))
const run = db.get(id)
writer.boundary = (point) => {
  if (point === phase) process.exit(77)
}
if (action === 'undo') {
  const r = writer.receipt(run.receiptId!)
  await writer.restore(key, r.id, 'undo', { version: r.version })
} else {
  const review = run.review!
  await writer.apply(key, id, {
    stateVersion: run.stateVersion,
    generation: review.generation,
    reviewHash: review.reviewHash,
    postTest: phase === 'applied',
  })
}

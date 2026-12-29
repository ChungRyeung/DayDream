import { parseArgs } from 'node:util'
import { home } from '../shared/local.ts'
import { secureHome } from '../daemon/profile.ts'
import { transferProfile } from '../daemon/transition.ts'
import { requireM7Profile } from '../daemon/rust-host.ts'

const { values } = parseArgs({ options: { confirm: { type: 'string' } } })
try {
  requireM7Profile(home)
  secureHome(home)
  console.log(JSON.stringify(transferProfile(home, values.confirm), null, 2))
} catch (e) {
  console.error((e as NodeJS.ErrnoException).code ?? (e as Error).message)
  process.exitCode = 1
}

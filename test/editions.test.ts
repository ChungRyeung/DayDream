import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { test } from 'node:test'
import assert from 'node:assert/strict'
for (const edition of ['core', 'focus', 'canvas', 'desktop', 'full']) {
  test(
    'V61 clean ' + edition + ' daemon, optional imports fenced, preview to apply and restore',
    async () => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [join(import.meta.dirname, 'fixtures', 'edition.ts')],
        {
          windowsHide: true,
          timeout: 60000,
          env: {
            ...process.env,
            AC_EDITION: edition,
            AC_DIRECT_API: '0',
            AC_BOT_WEBHOOK: '0',
            AC_REMOTE_ORIGIN: '',
          },
        },
      )
      const result = JSON.parse(stdout)
      assert.equal(result.edition, edition)
      assert.ok(result.restored && result.applied && result.isolated)
    },
  )
}

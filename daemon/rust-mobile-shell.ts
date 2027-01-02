// Shared by the Windows packager and phone listener. Only the listed
// leaf files are public. Desktop and terminal bundles remain PC-only.
import {readFileSync} from 'node:fs'
import {z} from '../shared/flow.ts'

const manifest=z.strictObject({
  version:z.string().regex(/^\d+\.\d+\.\d+-mobile-\d+$/),
  assets:z.array(z.string().regex(/^[a-z0-9-]+\.(?:js|css|html|png|webmanifest)$/)).min(1).max(48)
}).parse(JSON.parse(readFileSync(new URL('../shared/mobile-assets.json',import.meta.url),'utf8')))
if(new Set(manifest.assets).size!==manifest.assets.length||
  !['index.html','boot.js','app.js','sw.js'].every(name=>manifest.assets.includes(name)))throw Error('INVALID_MOBILE_ASSETS')
export const mobileAssets=Object.freeze(manifest.assets)
export const mobileVersion=manifest.version

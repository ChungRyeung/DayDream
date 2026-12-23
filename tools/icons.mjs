// Optional design utility. Release builds ship the exported files and need no browser.
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const { chromium } = createRequire(import.meta.url)('playwright-core')
const file = (name) => new URL('../web/' + name, import.meta.url)
const svg = await readFile(file('daydream.svg'), 'utf8')
const executablePath = [
  join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
].find(existsSync)
if (!executablePath) throw new Error('Chrome or Edge is required for SVG export')
const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ['--disable-background-networking'],
})
try {
  const page = await browser.newPage()
  await page.route('**/*', (route) => route.abort())
  async function raster(size, maskable = false) {
    // Android crops maskable art. Keep the silhouette within the central safe circle.
    const art = maskable
      ? svg
          .replace('rx="120"', 'rx="0"')
          .replace('id="symbol"', 'transform="translate(256 256) scale(.86) translate(-256 -256)"')
      : svg
    const data = await page.evaluate(
      async ({ size, art }) => {
        const img = new Image()
        img.src = 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(art)
        await img.decode()
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = size
        canvas.getContext('2d').drawImage(img, 0, 0, size, size)
        return canvas.toDataURL('image/png').split(',')[1]
      },
      { size, art },
    )
    return Buffer.from(data, 'base64')
  }
  await writeFile(file('mobile/icon-192.png'), await raster(192))
  await writeFile(file('mobile/icon-512.png'), await raster(512, true))
  const sizes = [16, 24, 32, 48, 64, 128, 256]
  const frames = await Promise.all(sizes.map((size) => raster(size)))
  const header = Buffer.alloc(6 + 16 * frames.length)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(frames.length, 4)
  let cursor = header.length
  for (const [i, bytes] of frames.entries()) {
    const offset = 6 + i * 16
    header[offset] = header[offset + 1] = sizes[i] & 255
    header.writeUInt16LE(1, offset + 4)
    header.writeUInt16LE(32, offset + 6)
    header.writeUInt32LE(bytes.length, offset + 8)
    header.writeUInt32LE(cursor, offset + 12)
    cursor += bytes.length
  }
  await writeFile(file('daydream.ico'), Buffer.concat([header, ...frames]))
} finally {
  await browser.close()
}

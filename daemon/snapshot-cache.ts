// Only the detached repository built by the host from approved blobs can
// enter the cache. Never clone, link, unpack or run git against a cache path.
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, rename, statfs, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { sha } from '../shared/local.ts'

const slots = 8
const limit = 1024 * 1024
const magic = 'Agent Canvas disposable Git snapshot v1\n'
// Trust is process-local. A previous daemon's cache cannot authorize a hit.
const trusted = new Map<string, { key: string; digest: string }>()
const writing = new Set<string>()
// Deduplicate cold builds for the same selection across simultaneous branches.
// Waiters still re-read the trusted image and hydrate their own detached tree.
const building = new Map<string, Promise<Outcome>>()

type Outcome = { detachedHead: string; cache: 'hit' | 'miss' | 'bypass'; cacheBytes: number }
type Image = { head: string; index: string; objects: [string, string][] }

function requireSafe(ok: unknown): asserts ok {
  if (!ok) throw new Error('CACHE_UNSAFE')
}
async function readSingle(path: string) {
  const info = await lstat(path, { bigint: true })
  requireSafe(info.isFile() && info.nlink === 1n && info.size <= BigInt(limit))
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stamp = (s: typeof info) => [s.dev, s.ino, s.nlink, s.size, s.mtimeNs, s.ctimeNs].join(':')
    requireSafe(stamp(info) === stamp(await handle.stat({ bigint: true })))
    const buffer = Buffer.alloc(Number(info.size) + 1)
    const { bytesRead } = await handle.read(buffer)
    requireSafe(bytesRead === Number(info.size) && stamp(info) === stamp(await lstat(path, { bigint: true })))
    return buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}
// Shared state of the disposable mirror must remain unchanged across the
// temporary checkout. No alternates, pre-existing registrations or links.
export async function mirrorStamp(git: string, registered = false) {
  const inventory: string[] = []
  let bytes = 0
  async function visit(dir: string, prefix: string) {
    const st = await lstat(dir, { bigint: true })
    requireSafe(st.isDirectory() && !st.isSymbolicLink())
    inventory.push([prefix, st.dev, st.ino, st.birthtimeNs].join(':'))
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const name = prefix + entry.name
      requireSafe(inventory.length < 1024 && name.length < 512)
      if (name === 'worktrees') {
        requireSafe(registered && entry.isDirectory())
        continue
      }
      requireSafe(!['commondir', 'objects/info/alternates', 'objects/info/http-alternates'].includes(name))
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await visit(path, name + '/')
      else {
        requireSafe(entry.isFile())
        const data = await readSingle(path)
        bytes += data.length
        requireSafe(bytes < limit * 2)
        inventory.push(name + ':' + sha(data))
      }
    }
  }
  await visit(git, '')
  return { hash: sha(JSON.stringify(inventory.sort())), bytes }
}
async function pack(dir: string, head: string) {
  const git = join(dir, '.git')
  const objects = join(git, 'objects')
  requireSafe((await lstat(git)).isDirectory() && (await lstat(objects)).isDirectory())
  const index = await readSingle(join(git, 'index'))
  const image: Image = { head, index: index.toString('base64'), objects: [] }
  let bytes = index.length
  for (const prefix of await readdir(objects, { withFileTypes: true })) {
    if (prefix.name === 'info' || prefix.name === 'pack') continue
    requireSafe(prefix.isDirectory() && /^[0-9a-f]{2}$/.test(prefix.name))
    const bucket = join(objects, prefix.name)
    for (const name of await readdir(bucket)) {
      requireSafe(/^[0-9a-f]{38}$/.test(name) && image.objects.length < 512)
      const data = await readSingle(join(bucket, name))
      bytes += data.length
      requireSafe(bytes < limit)
      image.objects.push([prefix.name + name, data.toString('base64')])
    }
  }
  requireSafe(image.objects.some(([oid]) => oid === head))
  const out = Buffer.from(magic + JSON.stringify(image))
  requireSafe(out.length <= limit)
  return out
}
async function hydrate(dir: string, image: Image) {
  // The raw tree and index are immutable inputs. Materialize separate files
  // for every attempt and reconstruct a fixed, local-only Git configuration.
  const git = join(dir, '.git')
  await mkdir(git, { mode: 0o700 })
  for (const name of ['objects', 'refs', 'refs/heads', 'refs/tags'])
    await mkdir(join(git, name), { mode: 0o700 })
  const put = (path: string, data: string | Buffer) =>
    writeFile(join(git, path), data, { flag: 'wx', mode: 0o600 })
  await put(
    'config',
    '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tfilemode = false\n\thooksPath = ' +
      (process.platform === 'win32' ? 'NUL' : '/dev/null') +
      '\n[protocol]\n\tallow = never\n',
  )
  await put('HEAD', image.head + '\n')
  await put('index', Buffer.from(image.index, 'base64'))
  const buckets = new Set<string>()
  for (const [oid, data] of image.objects) {
    const bucket = 'objects/' + oid.slice(0, 2)
    if (!buckets.has(bucket)) {
      await mkdir(join(git, bucket), { mode: 0o700 })
      buckets.add(bucket)
    }
    await put(bucket + '/' + oid.slice(2), Buffer.from(data, 'base64'))
  }
}

// checkDir must reject every link in the ancestry. The source selection hash
// covers the root identity, selected bytes, ref and index state, and plan.
export async function cachedDetached(
  root: string,
  key: string,
  dir: string,
  init: () => Promise<string>,
  checkDir: (path: string) => Promise<string>,
): Promise<Outcome> {
  const id=join(root,key)
  const pending=building.get(id)
  if(pending) {
    await pending.catch(()=>undefined)
    return materialize(root,key,dir,init,checkDir)
  }
  const current=materialize(root,key,dir,init,checkDir)
  building.set(id,current)
  try {return await current}
  finally {if(building.get(id)===current) building.delete(id)}
}
async function materialize(
  root: string,
  key: string,
  dir: string,
  init: () => Promise<string>,
  checkDir: (path: string) => Promise<string>,
): Promise<Outcome> {
  const direct = async (): Promise<Outcome> => ({
    detachedHead: await init(),
    cache: 'bypass',
    cacheBytes: 0,
  })
  const slot = join(root, 'ac-detached-' + (parseInt(key.slice(0, 2), 16) % slots) + '.cache')
  let found: Buffer | undefined
  try {
    await checkDir(dirname(root))
    try {
      await mkdir(root, { mode: 0o700 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    await checkDir(root)
    const { bsize, bavail } = await statfs(root)
    requireSafe(bsize * bavail > limit * 16)
    try {
      found = await readSingle(slot)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const known = trusted.get(slot)
    if (found) requireSafe(found.subarray(0, magic.length).toString() === magic)
    if (known) requireSafe(found && sha(found) === known.digest)
  } catch {
    return direct()
  }
  if (found && trusted.get(slot)?.key === key) {
    const image = JSON.parse(found.toString().slice(magic.length)) as Image
    await hydrate(dir, image)
    return { detachedHead: image.head, cache: 'hit', cacheBytes: found.length }
  }
  // Readers above hydrate from their own verified buffers. Only cache
  // publication needs a lock, never the actual candidate or the source.
  if (writing.has(slot)) return direct()
  writing.add(slot)
  try {
    const detachedHead = await init()
    try {
      const data = await pack(dir, detachedHead)
      await checkDir(root)
      const temp = slot + '.tmp'
      const handle = await open(temp, 'wx', 0o600)
      try {
        try {
          await handle.writeFile(data)
        } finally {
          await handle.close()
        }
        await rename(temp, slot)
      } catch (error) {
        await unlink(temp).catch(() => {})
        throw error
      }
      if (trusted.size >= slots && !trusted.has(slot)) trusted.delete(trusted.keys().next().value!)
      trusted.set(slot, { key, digest: sha(data) })
      return { detachedHead, cache: 'miss', cacheBytes: data.length }
    } catch {
      // The fresh repository remains usable on a read-only or full drive.
      return { detachedHead, cache: 'bypass', cacheBytes: 0 }
    }
  } finally {
    writing.delete(slot)
  }
}

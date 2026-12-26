import { lstatSync, watch, type FSWatcher } from 'node:fs'
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path'
import { approvedPath } from './workspace.ts'

const key = (s: string) => s.normalize('NFC').toLowerCase()

// A watch is an early warning, never an authorization to write. Only the
// subsequent identity and byte comparison can validate a final review.
export function monitor(root: string, paths: string[], onFileSignal?: () => void) {
  let changed = false
  const watchers: FSWatcher[] = []
  const flag = () => {
    changed = true
    onFileSignal?.()
  }
  function listen(dir: string, recursive: boolean, match: (event: string, name: string) => boolean) {
    const watcher = watch(dir, { persistent: false, recursive }, (event, name) => {
      if (!name || match(event, key(name))) flag()
    })
    watchers.push(watcher)
    watcher.on('error', flag)
  }
  try {
    if (!isAbsolute(root)) throw new Error('UNSAFE_PATH')
    root = resolve(root)
    const volume = parse(root).root
    if (volume === root || root.startsWith('\\\\')) throw new Error('UNSAFE_PATH')
    let at = volume
    for (const part of root.slice(volume.length).split(sep)) {
      at = join(at, part)
      if (!lstatSync(at).isDirectory()) throw new Error('UNSAFE_PATH')
    }
    // Watch each parent once. A parent rename also invalidates descendants,
    // but a directory mtime change from an unrelated file is irrelevant.
    const dirs = new Map<string, { files: Set<string>; parents: Set<string> }>()
    for (const path of paths) {
      const names = approvedPath(path).split('/')
      let parent = root
      for (const [index, name] of names.entries()) {
        let set = dirs.get(parent)
        if (!set) {
          set = { files: new Set(), parents: new Set() }
          dirs.set(parent, set)
        }
        if (index === names.length - 1) set.files.add(key(name))
        else {
          set.parents.add(key(name))
          parent = join(parent, name)
          if (!lstatSync(parent).isDirectory()) throw new Error('UNSAFE_PATH')
        }
      }
    }
    for (const [dir, set] of dirs) {
      listen(
        dir,
        false,
        (event, name) =>
          set.files.has(name) || (event === 'rename' && (name === '.git' || set.parents.has(name))),
      )
    }
    for (let dir = root; ; dir = dirname(dir)) {
      // A post-Apply listener observes only the approved destinations.
      // Git ref changes matter to the full pre-Apply review, not this notice.
      if (onFileSignal) break
      const git = join(dir, '.git')
      const meta = lstatSync(git, { throwIfNoEntry: false })
      if (meta) {
        if (!meta.isDirectory()) throw new Error('UNSUPPORTED_WORKTREE')
        const refs = join(git, 'refs')
        const present = lstatSync(refs, { throwIfNoEntry: false, bigint: true })
        listen(git, false, (event, name) => {
          if (name !== 'refs') return ['head', 'index', 'packed-refs'].includes(name)
          // Windows can deliver a delayed directory timestamp change when
          // the refs watcher opens. Its children are watched separately.
          if (event === 'rename' || !present || !present.ino) return true
          try {
            const current = lstatSync(refs, { bigint: true })
            return !current.isDirectory() || current.dev !== present.dev || current.ino !== present.ino
          } catch {
            return true
          }
        })
        if (present) {
          if (!present.isDirectory()) throw new Error('UNSAFE_PATH')
          listen(refs, true, () => true)
        }
        break
      }
      if (dirname(dir) === dir) break
    }
  } catch {
    flag()
  }
  return {
    stop() {
      for (const watcher of watchers.splice(0)) watcher.close()
      return changed
    },
  }
}

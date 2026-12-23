import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  approvedPath,
  checkedDirectory,
  changedPaths,
  diffTrees,
  gitPlumbing,
  textFile,
  type TextFile,
} from './workspace.ts'

export { repositoryIdentity } from './workspace.ts'

function asMap(tree: TextFile[]) {
  const result = new Map<string, string>()
  for (const { path, content } of tree) {
    if (approvedPath(path) !== path || result.has(path)) throw new Error('UNSAFE_PATH')
    result.set(path, textFile(path, content).content)
  }
  return result
}

function format(text: string) {
  const bom = text.startsWith('\uFEFF')
  const raw = bom ? text.slice(1) : text
  if (/\r(?!\n)/.test(raw) || (raw.includes('\r\n') && /(^|[^\r])\n/.test(raw)))
    throw new Error('MERGE_CONFLICT')
  const body = raw.replaceAll('\r\n', '\n').replace(/\n$/, '')
  return { body, bom, eol: raw.includes('\r\n') ? '\r\n' : '\n', end: raw.endsWith('\n') }
}

// Git treats adjacent changed lines as one hunk. Merge these independently
// only when all positions still correspond and no old line has moved.
function samePositions(base: string, ours: string, candidate: string) {
  const [a, b, c] = [base, ours, candidate].map((text) => text.split('\n'))
  if (a.length !== b.length || b.length !== c.length) return
  const old = new Set(a)
  const merged: string[] = []
  for (let i = 0; i < a.length; i++) {
    if ((a[i] !== b[i] && old.has(b[i])) || (a[i] !== c[i] && old.has(c[i]))) return
    if (b[i] !== c[i] && a[i] !== b[i] && a[i] !== c[i]) return
    merged.push(a[i] === b[i] ? c[i] : b[i])
  }
  return merged.join('\n')
}

async function mergeText(base: string, ours: string, candidate: string, dir: string) {
  const a = format(base),
    b = format(ours),
    c = format(candidate)
  let body: string | undefined
  if (a.body === c.body || b.body === c.body) return ours
  if (a.body === b.body) body = c.body
  else body = samePositions(a.body, b.body, c.body)
  if (body === undefined) {
    await mkdir(dir)
    for (const [name, text] of [
      ['base', a],
      ['ours', b],
      ['candidate', c],
    ] as const)
      await writeFile(join(dir, name), text.body + '\n', { flag: 'wx' })
    const result = await gitPlumbing(dir, ['merge-file', '--stdout', 'ours', 'base', 'candidate'])
    body = result.toString().replace(/\n$/, '')
  }
  if (!body && !candidate) return ''
  // Git blobs may be LF even when the user's working copy is CRLF. Preserve
  // the live file's BOM, line ending and trailing newline when editing text.
  const shape = ours.length ? b : c
  return (shape.bom ? '\uFEFF' : '') + body.replaceAll('\n', shape.eol) + (shape.end ? shape.eol : '')
}

export async function mergeTrees(base: TextFile[], ours: TextFile[], candidate: TextFile[], scratch: string) {
  const [a, b, c] = [base, ours, candidate].map(asMap)
  const paths = [...new Set([...a.keys(), ...b.keys(), ...c.keys()])].sort()
  const keys = paths.map((path) => path.normalize('NFC').toLowerCase())
  if (new Set(keys).size !== paths.length || paths.length > 32) throw new Error('UNSAFE_PATH')
  await checkedDirectory(dirname(scratch))
  await mkdir(scratch, { mode: 0o700 })
  const files: TextFile[] = []
  for (const [i, path] of paths.entries()) {
    const original = a.get(path),
      local = b.get(path),
      proposed = c.get(path)
    let next: string | undefined
    if (original === proposed || local === proposed) next = local
    else if (original === undefined || proposed === undefined || local === undefined) {
      if (original !== local) throw new Error('MERGE_CONFLICT')
      next = proposed
    } else next = await mergeText(original, local, proposed, join(scratch, String(i)))
    if (next !== undefined) files.push(textFile(path, next))
  }
  if (files.reduce((n, f) => n + Buffer.byteLength(f.content), 0) > 256 * 1024)
    throw new Error('SELECTION_TOO_LARGE')
  const changed = changedPaths(ours, files)
  const patch = changed.length ? await diffTrees(ours, files, join(scratch, 'diff')) : ''
  if (changed.length && !patch) throw new Error('DIFF_FAILED')
  return { files, patch, changed }
}

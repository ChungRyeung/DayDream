import { protectedWorkRoot } from './attempt-space.ts'
import { registryPath } from './ownership.ts'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { id, looksSecret, Problem } from '../shared/contracts.ts'
import { z } from '../shared/flow.ts'
import { hashBody } from '../shared/local.ts'
import { approvedPath, textFile } from './workspace.ts'
import type { Engine } from './engine.ts'
import type { Store } from './store.ts'

const current = 'bot-files'
const day = (botId: string) => 'bot-day-' + botId
const diary = (botId: string, date: string) => 'bot-day-history-' + botId + '/' + date
type Day = { date: string; text: string; version?: number }
type DayEvent = { line: string; at: string } | { restore: number; at: string }
const logLimit = 1024 * 1024
const releases = (botId: string) => 'bot-revision-' + botId
const fold = (name: string) => name.normalize('NFKC').toLowerCase()
const sensitiveName =
  /(?:^|[._\- ])(?:api[-_]?keys?|auth(?:entication)?|oauth|access[-_]?tokens?|auth[-_]?tokens?|passwords?|passwd|tokens?|secrets?|credentials?|logins?|cookies?|identities|accounts?|session[s]?|wallets?|keyrings?|keystores?|ssh|private[-_]?keys?|\.?env)(?:[._\- ]|$)/i
const unsafeText = /[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/
const credentialField =
  /(?:^|[^a-z0-9])(?:authorization|password|passwd|credentials?|client[-_ ]?secret|(?:api|private|access)[-_ ]?key(?:[-_ ]?id)?|(?:access|refresh|auth|session|bot|id)[-_ ]?token|token|secret|cookie|비밀번호|인증키|토큰)["']?\s*[:=]/i
function safeText(value: string) {
  if (!value.isWellFormed() || unsafeText.test(value) || looksSecret(value) || credentialField.test(value))
    return false
  return !/(?:-----BEGIN .*?PRIVATE KEY-----|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{35}|\bxox[baprs]-[\w-]{8,}|\beyJ[\w-]{8,}\.[\w-]{5,}\.[\w-]{6,}|\b\w+:\/\/[^/\s]+:[^/\s]+@|\bBearer\s+\S+|[?&](?:key|token|signature|sig)=[^&\s]+)/i.test(
    value,
  )
}
const label = z.string().trim().min(1).max(512).refine(safeText)
export const botRole = z
  .string()
  .min(1)
  .max(4096)
  .refine((v) => safeText(v) && !!v.trim())
export const botMemory = z.string().max(8192).refine(safeText)
export const botSkill = z.strictObject({
  name: label.max(64).refine((n) => !/[\r\n]/.test(n)),
  text: botRole,
  enabled: z.boolean(),
  source: label.optional(),
})
const skillList = z
  .array(botSkill)
  .max(12)
  .refine((a) => new Set(a.map((s) => fold(s.name))).size === a.length)
const draft = z.strictObject({
  name: label,
  text: z.string().min(1).max(16384).refine(safeText),
  enabled: z.literal(false),
  source: label,
})
const createInput = z.strictObject({
  role: botRole,
  memory: botMemory.optional(),
  skills: skillList.optional(),
  drafts: z.array(draft).max(24).optional(),
  source: label.optional(),
})
const editInput = z.strictObject({
  role: botRole.optional(),
  memory: botMemory.optional(),
  skills: skillList.optional(),
  source: label,
  reason: label,
  conversationIds: z.array(id).max(12).optional(),
})
export type BotSkill = z.infer<typeof botSkill>
export type BotDraft = z.infer<typeof draft>
type Files = { role: string; memory: string; skills: BotSkill[]; drafts: BotDraft[]; version: number }
type Revision = {
  conversationIds?: string[]
  version: number
  at: string
  memory: string
  source: string
  reason: string
  diff: string
}
type External = Pick<Files, 'role' | 'memory' | 'skills'> & { digest: string }
export type BotFileView = Files & {
  folder: string
  history: Revision[]
  conflicts: string[]
  external?: External
  logs: { date: string; text: string; version: number }[]
  earlierDates: string[]
}

function requireSafe(test: unknown, code = 'BOT_FILE_UNSAFE'): asserts test {
  if (!test) throw new Problem(409, code)
}
function directory(input: string) {
  requireSafe(isAbsolute(input) && !/^[/\\]{2}/.test(input))
  const full = resolve(input),
    drive = parse(full).root
  requireSafe(full !== drive)
  let path = drive
  for (const part of full.slice(drive.length).split(sep)) {
    requireSafe(!/[<>:"|?*\x00-\x1f]|[. ]$|~\d+(?:\.|$)/.test(part))
    path = join(path, part)
    requireSafe(lstatSync(path, { throwIfNoEntry: false })?.isDirectory())
  }
  requireSafe(!relative(full, realpathSync.native(full)))
  return full
}
function stamp(s: BigIntStats) {
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.nlink].join(':')
}
// A second edit in the same transaction can move the previous file back
// during rollback. A rename updates ctime, not the original file identity.
function fileStamp(path: string) {
  const s = lstatSync(path, { bigint: true })
  requireSafe(s.isFile() && s.nlink === 1n)
  return [s.dev, s.ino, s.birthtimeNs, s.size, s.mtimeNs].join(':')
}
// Only explicit names are opened. Check parents and file identity on both sides of the read.
function readText(path: string, limit = 128 * 1024) {
  const dir = directory(dirname(path))
  const parent = stamp(lstatSync(dir, { bigint: true }))
  const s = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!s) return
  requireSafe(s.isFile() && s.nlink === 1n && s.size <= limit && !relative(path, realpathSync.native(path)))
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    requireSafe(stamp(s) === stamp(fstatSync(fd, { bigint: true })))
    const bytes = Buffer.alloc(Number(s.size) + 1)
    requireSafe(readSync(fd, bytes) === Number(s.size))
    requireSafe(
      stamp(s) === stamp(lstatSync(path, { bigint: true })) &&
        parent === stamp(lstatSync(dir, { bigint: true })),
    )
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, -1))
  } finally {
    closeSync(fd)
  }
}
function writeNew(file: string, text: string) {
  directory(dirname(file))
  writeFileSync(file, text, { flag: 'wx', flush: true, mode: 0o600 })
}
function skillPath(name: string) {
  // Names are display data only and may be device names on Windows.
  return 'skills/' + hashBody(fold(name)).slice(0, 32) + '.md'
}
function contents(data: Files) {
  const files = new Map([
    ['SOUL.md', data.role],
    ['MEMORY.md', data.memory],
  ])
  for (const s of data.skills) files.set(skillPath(s.name), s.text)
  return files
}
function difference(oldValue: string, nextValue: string) {
  if (oldValue === nextValue) return ''
  const before = oldValue ? oldValue.split('\n') : [],
    after = nextValue ? nextValue.split('\n') : []
  let start = 0,
    end = 0
  const n = Math.min(before.length, after.length)
  while (start < n && before[start] === after[start]) start++
  while (end < n - start && before.at(-1 - end) === after.at(-1 - end)) end++
  return [
    '@@ ' + (start + 1) + ' @@',
    ...before.slice(start, before.length - end).map((s) => '- ' + s),
    ...after.slice(start, after.length - end).map((s) => '+ ' + s),
  ].join('\n')
}
function inspect(folder: string, files: Files) {
  const conflicts: string[] = []
  const skills = structuredClone(files.skills)
  let role = files.role,
    memory = files.memory,
    safe = true
  for (const [rel, prior] of contents(files)) {
    try {
      const value = readText(join(folder, rel))
      if (value === prior) continue
      if (rel === 'SOUL.md') role = botRole.parse(value)
      else if (rel === 'MEMORY.md') memory = botMemory.parse(value)
      else {
        const skill = skills.find((s) => skillPath(s.name) === rel)!
        skill.text = botRole.parse(value)
        skill.enabled = false
        skill.source = rel
      }
    } catch {
      safe = false
    }
    conflicts.push(rel)
  }
  let external: External | undefined
  if (conflicts.length && safe)
    external = { role, memory, skills, digest: hashBody([folder, files.version, role, memory, skills]) }
  return { conflicts, external }
}

// Existing data is moved aside before exclusive creation. If an editor wins
// the race, never replace its file. Any unresolved copy stays quarantined.
function replace(
  store: Store,
  folder: string,
  old: Map<string, string>,
  fresh: Map<string, string>,
  commit: () => void,
  conflict = 'BOT_FILE_CONFLICT',
  limit?: number,
): void {
  if (!store.db.isTransaction)
    return store.tx(() => replace(store, folder, old, fresh, commit, conflict, limit))
  type Change = {
    file: string
    backup?: string
    priorStamp?: string
    written?: string
    writtenStamp?: string
  }
  const changes: Change[] = []
  const paths = new Set([...old.keys(), ...fresh.keys()])
  // Hold previous files through receipt and metadata persistence. The outer
  // request may fail after this write returned (including a SQLITE_FULL).
  store.onRollback(() => {
    for (const c of changes.reverse()) {
      try {
        if (c.writtenStamp && readText(c.file, limit) === c.written && fileStamp(c.file) === c.writtenStamp)
          renameSync(c.file, join(folder, '.uncommitted-' + randomUUID()))
        if (
          c.backup &&
          c.priorStamp &&
          readText(c.file, limit) === undefined &&
          stamp(lstatSync(c.backup, { bigint: true })) === c.priorStamp
        )
          renameSync(c.backup, c.file)
      } catch {
        /* Conflicting files remain for manual reconciliation. */
      }
    }
  })
  store.onCommit(() => {
    for (const c of changes) {
      if (!c.backup || !c.priorStamp) continue
      try {
        directory(folder)
        if (stamp(lstatSync(c.backup, { bigint: true })) === c.priorStamp) unlinkSync(c.backup)
      } catch {
        /* The editor may own or hold the file now. */
      }
    }
  })
  for (const rel of paths) {
    const before = old.get(rel),
      after = fresh.get(rel)
    if (before === after) continue
    const file = join(folder, rel)
    requireSafe(readText(file, limit) === before, conflict)
    const op: Change = { file }
    changes.push(op)
    if (before !== undefined) {
      const backup = join(folder, '.previous-' + randomUUID())
      renameSync(file, backup)
      op.backup = backup
      op.priorStamp = stamp(lstatSync(backup, { bigint: true }))
      requireSafe(readText(backup, limit) === before, conflict)
    }
    if (after !== undefined) {
      writeNew(file, after)
      op.written = after
      op.writtenStamp = fileStamp(file)
    }
  }
  for (const rel of paths) requireSafe(readText(join(folder, rel), limit) === fresh.get(rel), conflict)
  commit()
}

type ImportKind = 'role' | 'memory' | 'skill' | 'automation'
type ImportItem = {
  id: string
  kind: ImportKind
  name: string
  source: string
  text: string
  removed: number
  duplicate: boolean
}
type ImportPreview = { items: ImportItem[]; excluded: { source: string; reason: string }[]; digest: string }
const includeFolder = /^(?:workspace(?:-[\w-]+)?|skills|memories|memory|automations?|cron|jobs|rules)$/i
const collection = /^(?:skills|memories|memory|automations?|cron|jobs|rules)$/i
function classify(rel: string): ImportKind | undefined {
  const file = rel.split('/').at(-1)!
  if (!/\.(?:md|txt|json|ya?ml)$/i.test(file)) return
  if (
    /(?:^|\/)(?:automations?|cron|jobs|rules)\//i.test(rel) ||
    /^(?:automations?|jobs|cron|rules)\./i.test(file)
  )
    return 'automation'
  if (!/\.(?:md|txt)$/i.test(file)) return
  if (/(?:^|\/)skills\//i.test(rel))
    return /^(?:.*\/)?skills\/[^/]+\.(?:md|txt)$/i.test(rel) || /^skill\.md$/i.test(file)
      ? 'skill'
      : undefined
  if (/^skill\.md$/i.test(file)) return 'skill'
  if (/^(?:soul|role|agents?|identity|instructions?)\./i.test(file)) return 'role'
  if (/(?:^|\/)memor(?:y|ies)\//i.test(rel) || /^(?:memory|memories|user|notes?)\./i.test(file))
    return 'memory'
}
function reviewText(value: string) {
  let removed = 0,
    privateBlock = false,
    continuation = false
  const text = value
    .replace(/^\uFEFF/, '')
    .split(/\r\n?|\n/)
    .filter((line) => {
      if (/-----BEGIN .*?PRIVATE KEY-----/i.test(line)) privateBlock = true
      const hide = continuation || privateBlock || !safeText(line)
      // An assignment that starts a JSON or YAML block has no safe end
      // marker in arbitrary prose. Do not copy an unlabelled secret tail.
      if (credentialField.test(line) && /[:=]\s*(?:[|>+-]+|[\[{])?\s*$/.test(line)) continuation = true
      if (/-----END .*?PRIVATE KEY-----/i.test(line)) privateBlock = false
      if (hide) removed++
      return !hide
    })
    .join('\n')
    .trim()
  return { text, removed }
}
function enumerate(root: string) {
  const items: ImportItem[] = [],
    excluded: ImportPreview['excluded'] = []
  let remaining = 256,
    total = 0
  function visit(dir: string, prefix = '', depth = 0) {
    directory(dir)
    const names = readdirSync(dir).sort()
    requireSafe((remaining -= names.length) >= 0, 'BOT_IMPORT_LIMIT')
    for (const name of names) {
      const rel = prefix + name
      const omit = (reason: string) =>
        excluded.push({ source: safeText(rel) ? rel : '[비공개 파일명]', reason })
      if (sensitiveName.test(name) || name.startsWith('.') || !safeText(name) || rel.length > 384) {
        omit('보호된 이름')
        continue
      }
      try {
        approvedPath(rel)
      } catch {
        omit('지원하지 않는 경로')
        continue
      }
      const file = join(dir, name)
      let meta
      try {
        meta = lstatSync(file)
      } catch {
        omit('읽을 수 없음')
        continue
      }
      if (meta.isDirectory()) {
        const parts = rel.split('/')
        if (
          depth < 5 &&
          (includeFolder.test(name) ||
            (parts.some((s) => collection.test(s)) && /^[\p{L}\p{N}_ .-]+$/u.test(name)))
        )
          visit(file, rel + '/', depth + 1)
        else omit('대상 폴더 아님')
        continue
      }
      if (!meta.isFile() || meta.nlink !== 1) {
        omit('링크 또는 특수 파일')
        continue
      }
      const kind = classify(rel)
      if (!kind) {
        omit('대상 파일 아님')
        continue
      }
      if (meta.size > 128 * 1024) {
        omit('파일 크기 초과')
        continue
      }
      requireSafe((total += meta.size) <= 1024 * 1024, 'BOT_IMPORT_LIMIT')
      try {
        const bytes = readText(file)
        if (bytes === undefined) throw new Error()
        const { text, removed } = reviewText(bytes)
        if (!text) {
          omit('빈 내용 또는 민감한 내용')
          continue
        }
        if (text.length > (kind === 'memory' ? 8192 : kind === 'automation' ? 16384 : 4096)) {
          omit('본문 길이 초과')
          continue
        }
        textFile(rel, text)
        const parent = rel.split('/').at(-2)
        const fallback =
          kind === 'skill' && /^skill\.md$/i.test(name) && parent ? parent : name.replace(/\.[^.]+$/, '')
        const title =
          (kind === 'skill' && /^---\s*\n/.test(text)
            ? text.match(/^name:\s*['"]?([^'"\r\n]{1,64})['"]?\s*$/im)?.[1]
            : undefined) ?? fallback
        if (!title.trim() || title.length > 64 || !safeText(title)) {
          omit('이름 확인 필요')
          continue
        }
        items.push({
          id: hashBody([rel, kind]),
          kind,
          name: title.trim(),
          source: rel,
          text,
          removed,
          duplicate: false,
        })
      } catch {
        omit('안전한 UTF-8 자료가 아님')
      }
    }
  }
  visit(root)
  for (const item of items)
    item.duplicate = items.some((t) => t !== item && t.kind === item.kind && fold(t.name) === fold(item.name))
  return { items, excluded, digest: hashBody([root, items, excluded]) }
}

export class BotFiles {
  private engine: Engine
  constructor(engine: Engine) {
    this.engine = engine
  }
  private folder(botId: string) {
    return join(this.engine.home, 'bots', id.parse(botId))
  }
  private revision(
    botId: string,
    files: Files,
    old: string,
    source: string,
    reason: string,
    conversationIds?: string[],
  ) {
    const store = this.engine.store
    const write = () => {
      store.save(releases(botId), String(files.version), {
        version: files.version,
        memory: files.memory,
        at: new Date().toISOString(),
        source,
        reason,
        diff: difference(old, files.memory),
        conversationIds,
      } satisfies Revision)
      store.save(current, botId, files)
    }
    if (store.db.isTransaction) write()
    else store.tx(write)
  }
  create(botId: string, input: z.input<typeof createInput>): BotFileView {
    const { role, memory = '', skills = [], drafts = [], source = 'PC' } = createInput.parse(input)
    const folder = this.folder(botId),
      parent = dirname(folder)
    const files: Files = { role, memory, skills, drafts, version: 1 }
    directory(this.engine.home)
    if (!lstatSync(parent, { throwIfNoEntry: false })) mkdirSync(parent, { mode: 0o700 })
    directory(parent)
    requireSafe(
      !this.engine.store.find(current, botId) && !lstatSync(folder, { throwIfNoEntry: false }),
      'BOT_ALREADY_EXISTS',
    )
    // No incomplete ID is registered. An interrupted staging tree has a
    // non-ID name and is never discovered or automatically activated.
    const stage = join(parent, '.staging-' + randomUUID())
    mkdirSync(stage, { mode: 0o700 })
    for (const name of ['memory', 'skills']) mkdirSync(join(stage, name), { mode: 0o700 })
    for (const [rel, text] of contents(files)) writeNew(join(stage, rel), text)
    const store = this.engine.store
    const publish = () => {
      const own = lstatSync(stage, { bigint: true })
      requireSafe(own.isDirectory())
      // The caller may still fail while registering metadata or its receipt.
      // Quarantine only this exact staged directory, never its replacement.
      store.onRollback(() => {
        directory(parent)
        const actual = lstatSync(folder, { bigint: true, throwIfNoEntry: false })
        if (
          !actual?.isDirectory() ||
          !own.ino ||
          own.dev !== actual.dev ||
          own.ino !== actual.ino ||
          own.birthtimeNs !== actual.birthtimeNs
        )
          return
        renameSync(folder, join(parent, '.quarantine-' + randomUUID()))
      })
      renameSync(stage, folder)
      this.revision(botId, files, '', source, '봇 생성')
      return this.read(botId)
    }
    return store.db.isTransaction ? publish() : store.tx(publish)
  }
  read(botId: string): BotFileView {
    const folder = this.folder(botId)
    const store = this.engine.store,
      files = store.read<Files>(current, botId)
    const history = Array.from({ length: Math.min(files.version, 50) }, (_, i) =>
      store.read<Revision>(releases(botId), String(files.version - i)),
    )
    const dates = store.keys(day(botId)).sort().reverse()
    const logs = dates.slice(0, 14).map((date) => ({ version: 1, ...store.read<Day>(day(botId), date) }))
    return { ...files, folder, history, logs, earlierDates: dates.slice(14), ...inspect(folder, files) }
  }
  archived(botId: string, key: { version: number } | { date: string }) {
    // Retrieve one snapshot from the PC store, never a caller-supplied filesystem path.
    const s = this.engine.store
    const files = s.read<Files>(current, id.parse(botId))
    if ('date' in key) {
      const row = s.find<Day>(day(botId), key.date)
      requireSafe(row?.date === key.date, 'BOT_FILES_STALE')
      return { version: 1, ...row }
    }
    requireSafe(key.version <= files.version, 'BOT_FILES_STALE')
    return s.read<Revision>(releases(botId), String(key.version))
  }
  load(botId: string): BotFileView {
    const view = this.read(botId)
    requireSafe(!view.conflicts.length, 'BOT_FILE_CONFLICT')
    return view
  }
  compareMemory(botId:string,baseVersion:number,currentVersion:number,edited?:string) {
    const prior=this.load(botId)
    requireSafe(prior.version===currentVersion && baseVersion<=currentVersion,'BOT_FILES_STALE')
    const original=this.engine.store.read<Revision>(releases(botId),String(baseVersion))
    requireSafe(original.version===baseVersion,'BOT_FILES_STALE')
    return {base:original.memory,current:prior.memory,
      diff:edited===undefined ? undefined : difference(prior.memory,botMemory.parse(edited))}
  }
  edit(botId: string, version: number, input: z.input<typeof editInput>): BotFileView {
    const { role, memory, skills, source, reason, conversationIds } = editInput.parse(input)
    const prior = this.load(botId)
    requireSafe(prior.version === version, 'BOT_FILES_STALE')
    const next: Files = {
      role: role ?? prior.role,
      memory: memory ?? prior.memory,
      skills: skills ?? prior.skills,
      drafts: prior.drafts,
      version: version + 1,
    }
    replace(this.engine.store, prior.folder, contents(prior), contents(next), () =>
      this.revision(botId, next, prior.memory, source, reason, conversationIds),
    )
    return this.read(botId)
  }
  adopt(botId: string, version: number, digest: string): BotFileView {
    const prior = this.read(botId)
    requireSafe(version === prior.version, 'BOT_FILES_STALE')
    const external = prior.external
    requireSafe(external && digest === external.digest, 'BOT_FILE_CONFLICT')
    const { role, memory, skills } = external
    const next: Files = { role, memory, skills, drafts: prior.drafts, version: version + 1 }
    requireSafe(!inspect(prior.folder, next).conflicts.length, 'BOT_FILE_CONFLICT')
    this.revision(botId, next, prior.memory, 'PC', '외부 편집 검토 후 반영')
    return this.read(botId)
  }
  restore(botId: string, version: number, targetVersion: number) {
    requireSafe(
      Number.isSafeInteger(targetVersion) && targetVersion >= 1 && targetVersion < version,
      'BOT_FILES_STALE',
    )
    const target = this.engine.store.read<Revision>(releases(id.parse(botId)), String(targetVersion))
    return this.edit(botId, version, {
      memory: target.memory,
      source: 'MEMORY.md v' + targetVersion,
      reason: '이전 기억 복원',
    })
  }
  appendLog(botId: string, text: string, at = Date.now()) {
    const folder = this.folder(botId)
    this.engine.store.read<Files>(current, botId)
    const stamp = new Date(at + 9 * 3600_000).toISOString()
    const date = stamp.slice(0, 10),
      filename = date + '.md'
    const prior = this.engine.store.find<Day>(day(botId), date)
    const entry = reviewText(text).text || '[민감한 내용 제외]'
    const line = '- ' + stamp.slice(11, 19) + ' ' + entry.replaceAll('\n', '\n  ') + '\n'
    const full = (prior?.text ?? '') + line
    this.writeLog(botId, folder, date, filename, prior, full, { line, at: new Date(at).toISOString() })
  }
  private writeLog(
    botId: string,
    folder: string,
    date: string,
    filename: string,
    prior: Day | undefined,
    full: string,
    event: DayEvent,
  ) {
    requireSafe(Buffer.byteLength(full) <= logLimit, 'BOT_LOG_LIMIT')
    const s = this.engine.store
    const history = diary(botId, date)
    const version = (prior?.version ?? (prior ? 1 : 0)) + 1
    replace(
      s,
      join(folder, 'memory'),
      new Map(prior ? [[filename, prior.text]] : []),
      new Map([[filename, full]]),
      () => {
        // Pre-upgrade logs become one baseline without fabricating per-line history.
        if (prior && !prior.version) s.save(history, '1', { line: prior.text, at: '' })
        s.save(history, String(version), event)
        s.save(day(botId), date, { date, text: full, version })
      },
      'BOT_LOG_CONFLICT',
      logLimit,
    )
  }
  previewLog(botId: string, date: string, version: number, targetVersion: number) {
    const folder = this.folder(botId)
    requireSafe(/^\d{4}-\d{2}-\d{2}$/.test(date), 'BOT_LOG_CONFLICT')
    const s = this.engine.store
    const current = s.read<Day>(day(botId), date)
    requireSafe(
      current.date === date &&
        current.version === version &&
        Number.isSafeInteger(targetVersion) &&
        targetVersion > 0 &&
        targetVersion < version,
      'BOT_FILES_STALE',
    )
    requireSafe(readText(join(folder, 'memory', date + '.md'), logLimit) === current.text, 'BOT_LOG_CONFLICT')
    const chunks: string[] = []
    let size = 0,
      at = ''
    for (let v = targetVersion; v > 0; ) {
      const row: DayEvent = s.read<DayEvent>(diary(botId, date), String(v))
      if (v === targetVersion) at = row.at
      if ('restore' in row) {
        requireSafe(
          Number.isSafeInteger(row.restore) && row.restore > 0 && row.restore < v,
          'BOT_LOG_CONFLICT',
        )
        v = row.restore
      } else {
        size += Buffer.byteLength(row.line)
        requireSafe(size <= logLimit, 'BOT_LOG_LIMIT')
        chunks.push(row.line)
        v--
      }
    }
    const text = chunks.reverse().join('')
    return {
      date,
      version,
      targetVersion,
      at,
      text,
      diff: difference(current.text, text),
      digest: hashBody([botId, date, version, targetVersion, current.text, text]),
    }
  }
  restoreLog(botId: string, date: string, version: number, targetVersion: number, digest: string) {
    const view = this.previewLog(botId, date, version, targetVersion)
    requireSafe(view.digest === digest && view.diff, 'BOT_FILES_STALE')
    this.writeLog(
      botId,
      this.folder(botId),
      date,
      date + '.md',
      this.engine.store.read<Day>(day(botId), date),
      view.text,
      { restore: targetVersion, at: new Date().toISOString() },
    )
  }
  previewImport(input: string): ImportPreview {
    const root = directory(input)
    requireSafe(!protectedWorkRoot(root),'BOT_IMPORT_PRIVATE')
    for(const base of [registryPath,this.engine.home]){
      for(const diff of [relative(base,root),relative(root,base)])
        requireSafe(diff==='..'||diff.startsWith('..'+sep)||isAbsolute(diff),'BOT_IMPORT_PRIVATE')
    }
    const source = relative(this.engine.home, root)
    requireSafe(source.startsWith('..' + sep) || isAbsolute(source), 'BOT_IMPORT_PRIVATE')
    for (const part of root.slice(parse(root).root.length).split(sep)) {
      requireSafe(!sensitiveName.test(part), 'BOT_IMPORT_PRIVATE')
      try {
        approvedPath(part)
      } catch {
        throw new Problem(409, 'BOT_IMPORT_PRIVATE')
      }
    }
    return enumerate(root)
  }
  selectImport(input: string, digest: string, selected: string[]) {
    const preview = this.previewImport(input)
    requireSafe(preview.digest === digest, 'BOT_IMPORT_CHANGED')
    const picks = new Set(selected)
    const rows = preview.items.filter((i) => picks.has(i.id))
    requireSafe(
      rows.length > 0 && rows.length === selected.length && picks.size === selected.length,
      'BOT_IMPORT_SELECTION',
    )
    const ofKind = (kind: ImportKind) => rows.filter((i) => i.kind === kind)
    const joinText = (kind: ImportKind) =>
      ofKind(kind)
        .map((i) => i.text)
        .join('\n\n')
    const skills = ofKind('skill').map(({ name, source, text }) => ({
      name,
      source,
      text,
      enabled: false as const,
    }))
    const drafts = ofKind('automation').map(({ name, source, text }) => ({
      name,
      source,
      text,
      enabled: false as const,
    }))
    const role = joinText('role') || '개인 업무를 검토하고 필요한 확인을 요청하세요.'
    const memory = joinText('memory')
    const source =
      '가져오기 · ' +
      rows
        .map((i) => i.source)
        .join(', ')
        .slice(0, 480)
    createInput.parse({ role, memory, skills, drafts, source })
    return { role, memory, skills, drafts, source }
  }
}

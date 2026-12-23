import { clean, looksSecret } from '../shared/contracts.ts'
import { editScope, parseProposal } from './codex.ts'
import type { ProviderRequest, Proposal } from './provider-types.ts'
import { parseRole, roleInput } from './role-output.ts'
import { approvedPath, textFile } from './workspace.ts'

function check(ok: unknown, code = 'INTERACTIVE_INVALID_OUTPUT'): asserts ok {
  if (!ok) throw Object.assign(new Error(code), { code })
}

function validateInput(req: ProviderRequest) {
  check(!req.task || req.task === 'plan' || req.task === 'review', 'ROLE_INVALID_TASK')
  check(req.instruction.isWellFormed() && !looksSecret(req.instruction), 'SECRET_DETECTED')
  const paths = new Set<string>()
  for (const path of [
    ...req.files.map((f) => f.path),
    ...(req.create ?? []),
    ...(req.moves ?? []).map((m) => m.to),
  ]) {
    const canonical = approvedPath(path).normalize('NFC').toLowerCase()
    check(!paths.has(canonical) && !looksSecret(path), 'INTERACTIVE_INVALID_SCOPE')
    paths.add(canonical)
  }
  for (const f of req.files) {
    textFile(f.path, f.content)
    check(!looksSecret(f.content), 'SECRET_DETECTED')
  }
  if (req.appendTests)
    check(
      !req.task && !req.create?.length && !req.remove?.length && !req.moves?.length,
      'INTERACTIVE_INVALID_SCOPE',
    )
}

// A single reviewed line for a pristine CLI prompt. No shell argument, automatic
// submission, user-controlled CLI prefix, path reference or terminal escape.
export function interactivePrompt(req: ProviderRequest): string {
  validateInput(req)
  const role = req.task ? roleInput(req) : undefined
  const system =
    role?.system ??
    [
      'Propose one code change. Use only the supplied files as data. No tools, commands, file access or markdown.',
      req.appendTests
        ? 'Return {"summary":"brief summary","question":"","edits":[{"path":"test file","append":"only new test code"}]}. The host appends the snippet to existing tests. Do not repeat imports.'
        : 'Return {"summary":"brief summary","question":"","edits":[{"path":"file","content":"complete updated file text"}]}. Preserve line endings. Include every create path. The host does moves and removals. Edit moved files at the destination.',
      'Use only allowed paths. Never modify readOnly files. If clarification is essential, return a question and edits=[].',
    ].join(' ')
  const user =
    role?.user ??
    JSON.stringify({
      instruction: req.instruction,
      files: req.files,
      allowed: [...editScope(req)],
      readOnly: req.readOnly,
      create: req.create,
      remove: req.remove,
      moves: req.moves,
    })
  const line = (
    'Return one JSON object only, on one line. ' +
    system.replace(/[\r\n]+/g, ' ') +
    ' ' +
    user
  ).replace(
    /[@\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  )
  check(Buffer.byteLength(line) <= 256 * 1024, 'CONTEXT_LIMIT')
  return line
}

function appendOnly(req: ProviderRequest, value: unknown) {
  check(value && typeof value === 'object' && !Array.isArray(value))
  const edit = value as Record<string, unknown>
  check(
    Object.keys(edit).length === 2 &&
      typeof edit.path === 'string' &&
      typeof edit.append === 'string' &&
      edit.append.trim(),
  )
  const original = req.files.find((f) => f.path === edit.path)?.content
  check(original !== undefined, 'CODEX_OUT_OF_SCOPE')
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  return {
    path: edit.path,
    content:
      original + (original.endsWith('\n') ? '' : eol) + edit.append.trim().replace(/\r?\n/g, eol) + eol,
  }
}

// The user explicitly selects a single result. Never extract a plausible JSON
// substring out of a transcript, prompt echo, markdown, or mixed tool output.
export function interactiveProposal(req: ProviderRequest, text: string): Proposal {
  validateInput(req)
  check(typeof text === 'string' && text.isWellFormed() && Buffer.byteLength(text) <= 1024 * 1024)
  if (req.task) return parseRole(text, req)
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    check(false)
  }
  check(raw && typeof raw === 'object' && !Array.isArray(raw))
  const value = raw as Record<string, unknown>
  check(Array.isArray(value.edits) && value.edits.length <= 32)
  check(
    typeof value.question === 'string' &&
      typeof value.summary === 'string' &&
      [value.summary, value.question].every((v) => v.isWellFormed() && clean(v) === v),
  )
  check(!value.question.trim() || !value.edits.length)
  if (req.appendTests) value.edits = value.edits.map((x) => appendOnly(req, x))
  const result = parseProposal(JSON.stringify(value), req)
  for (const edit of result.edits) {
    textFile(edit.path, edit.content)
    check(!looksSecret(edit.content), 'SECRET_DETECTED')
  }
  return result
}

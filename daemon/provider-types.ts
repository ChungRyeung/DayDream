import type { TextFile, Operations } from './workspace.ts'

export type Provider =
  | 'openai-api'
  | 'codex'
  | 'claude'
  | 'gemini'
  | 'ollama'
  | 'lmstudio'
  | 'antigravity'
  | 'manual'
export type Profile = {
  provider: Provider
  profileId: string
  version: string | null
  available: boolean
  auth: string
  reasons: string[]
  models: string[]
  executable?: string | null
  local: boolean
  localOnlyVerified?: boolean
  fingerprint?: string
  mode?: string
  [key: string]: unknown
}
export type ProviderProgress = {
  kind: 'start' | 'status' | 'output' | 'end'
  text: string
  pid?: number
}
export type ProviderRequest = Operations & {
  /** Omitted for a normal edit. Planning, review and bot text responses have no writable paths. */
  task?: 'plan' | 'review' | 'bot-chat' | 'bot-memory'
  targetHash?: string
  /** Paths included in files solely as references. */
  readOnly?: string[]
  appendTests?: boolean
  cwd: string
  model?: string
  instruction: string
  files: TextFile[]
  signal: AbortSignal
  localOnly?: boolean
  onReply?: (usage: unknown, model: string) => void
  onProgress?: (event: ProviderProgress) => void
  beforeSend?: () => Promise<void>
  onSession: (id: string) => void
}
export type Verdict = 'approved' | 'changes_requested' | 'blocked' | 'unverified'
export type Finding = {
  path?: string
  line?: number
  severity: string
  evidence: string
  owner: string
  request: string
}
export type Proposal = {
  edits: TextFile[]
  summary: string
  question?: string
  usage?: unknown
  actualModel?: string
  targetHash?: string
  verdict?: Verdict
  findings?: Finding[]
  reviewedPaths?: string[]
}

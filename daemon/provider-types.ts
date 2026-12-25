import type { TextFile, Operations } from './workspace.ts'

export type Provider =
  | import('../shared/contracts.ts').PaidProvider
  | 'codex'
  | 'claude'
  | 'gemini'
  | 'ollama'
  | 'lmstudio'
  | 'isolated'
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
  modelSource?: 'codex-cli' | 'codex-bundled' | 'claude-candidates' | 'api-config'
  modelLabels?: Record<string, string>
  efforts?: Record<string, string[]>
  executable?: string | null
  local: boolean
  localOnlyVerified?: boolean
  fingerprint?: string
  nativeSession?: boolean
  nativeStamp?: string
  mode?: string
  [key: string]: unknown
}
export type ProviderProgress = {
  kind: 'start' | 'status' | 'output' | 'end'
  text: string
  pid?: number
}
export type ProviderRequest = Operations & {
  onLocalMemory?:(phase:string)=>void
  onLocalTurn?: (event: import('./local-trace.ts').LocalEvent) => void
  localFlow?: {
    remaining: number
    allowCheck: boolean
    reads?: string[]
    toolResult?: unknown
    inspect?: boolean
    report?: import('./tool-output.ts').DraftReport
    draft?: boolean
  }
  requestExcerpt?:(args:unknown,tool?:string)=>Promise<string|undefined>
  native?: ReturnType<typeof import('./native-session.ts').nativeSession> & { workflow?: boolean; questionThread?:true }
  beforeSteer?: (text: string) => Promise<void>
  /** Omitted for a normal edit. Planning, review and bot text responses have no writable paths. */
  task?: 'plan' | 'review' | 'bot-chat' | 'bot-memory'
  /** Host-validated plan node with a fixed set of child recipients. */
  orchestrator?: true
  targetHash?: string
  /** Paths included in files solely as references. */
  readOnly?: string[]
  appendTests?: boolean
  cwd: string
  model?: string
  effort?: import('../shared/contracts.ts').Role['effort']
  outputTokens?: number
  instruction: string
  files: TextFile[]
  signal: AbortSignal
  localOnly?: boolean
  onReply?: (usage: unknown, model: string) => void
  onMeter?: (observation: import('./usage-report.ts').MeterSample) => void
  onProgress?: (event: ProviderProgress) => void
  beforeSend?: (phase?: 'stage') => Promise<void>
  onTerminalSubmit?: () => void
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
  localChain?:{action:'git'|'syntax'|'check'|'read';after:number[];row?:string}[]
  botGuidance?: { blocked: string; options: { answer: string; impact: string }[] }
  localInspect?:'git'|'syntax'
  localRejected?:{path:string;reason:string;first:number}[]
  localCheckRequested?:true
  localKeepDraft?:true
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

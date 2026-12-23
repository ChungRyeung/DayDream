import type { Fragment } from './fragments.js'
export type Kind =
  | 'Condition'
  | 'Retry'
  | 'Human'
  | 'Settings'
  | 'Input'
  | 'Agent'
  | 'Workspace'
  | 'Check'
  | 'Approval'
  | 'Apply'
export type AgentKind = 'plan' | 'code' | 'test' | 'review'
export type Provider = 'codex' | 'claude' | 'gemini' | 'ollama' | 'lmstudio'
export type Config = {
  goal?: string
  targets?: string[]
  dir?: string
  files?: string[]
  tests?: string[]
  base?: 'current' | 'selected' | 'commit'
  question?: string
  choices?: string[]
  context?: string
  memoryIds?: string[]
  op?: 'equals' | 'contains' | 'not_contains' | 'nonempty' | 'passed' | 'failed'
  value?: string
  join?: 'all_succeeded' | 'first_succeeded' | 'all_settled'
  redGreen?: boolean
  testId?: string
  assertion?: string
  expected?: string
  limit?: number
  timeoutSec?: number
  role?: AgentKind | 'auto'
  provider?: Provider
  model?: string
  readOnly?: boolean
  skills?: string[]
  hooks?: string[]
  instruction?: string
  required?: boolean
  paths?: string[]
  mode?: 'integrate' | 'compete'
  minSuccess?: number
  requireTest?: boolean
  postTest?: boolean
}
export type Node = { id: string; kind: Kind; label: string; x: number; y: number; config: Config }
export type Edge = { from: string; to: string }
export type Graph = {
  schema: 1
  name: string
  scope: 'applicable' | 'proposal_only' | 'read_only'
  localOnly: boolean
  maxCalls: number
  timeoutSec: number
  maxParallel: number
  nodes: Node[]
  edges: Edge[]
  fragments?: Fragment[]
}
export type Port = {
  name: string
  label: string
  type: string
  accepts: string[]
  many: boolean
  required: boolean
  line: 'data' | 'setting' | 'control'
}
export type GraphIssue = { code: string; node?: string; port?: string; message: string }
export type Analysis = {
  allowed: boolean
  errors: GraphIssue[]
  layers: string[][]
  calls: number
  workspaces: number
  checks: number
  internal: string[]
}
export type Semantic = Omit<Graph, 'name' | 'nodes'> & { nodes: Pick<Node, 'id' | 'kind' | 'config'>[] }
export const advancedKinds: Kind[]
export function validAssertion(assertion?: string, expected?: string): boolean
export function conditionResult(op: string, actual: string, value?: string): boolean
export const kinds: Kind[]
export function defaultInstruction(role: AgentKind | 'coverage'): string
export const defaultOllamaModel: 'gemma4:12b'
export const defaultTemplate: 'three-providers'
export function makeNode(kind: Kind, id: string, x?: number, y?: number, config?: Config): Node
export function ports(node: Node): { inputs: Port[]; outputs: Port[] }
export function compatible(output: Port | undefined, input: Port | undefined): boolean
export function template(name?: string, defaults?: Pick<Config, 'dir' | 'files' | 'tests' | 'goal'>): Graph
export function validateShape(graph: unknown): graph is Graph
export function analyze(graph: unknown): Analysis
export function semantic(graph: Graph): Semantic
export function affected(before: Graph, after: Graph): string[]

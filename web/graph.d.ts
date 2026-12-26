import type { Fragment } from './fragments.js'
export type Kind =
  | 'Merge'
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
export type Provider = 'codex' | 'claude' | 'gemini' | 'ollama' | 'lmstudio' | 'isolated' | import('../shared/contracts.ts').PaidProvider
export type Config = {
  autoDefault?:'project'|'recipe'
  autoTargets?:string[]
  goal?: string
  targets?: string[]
  dir?: string
  files?: string[]
  create?: string[]
  remove?: string[]
  moves?: string[]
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
  testModule?: string
  proofRows?: string
  newTest?: boolean
  expected?: string
  limit?: number
  timeoutSec?: number
  role?: AgentKind | 'auto'
  orchestrator?: true
  provider?: Provider
  model?: string
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  outputTokens?: number
  localSteps?: number
  localCheck?: true
  localDetail?: true
  duringRun?: boolean
  advisor?: 'off'|'antigravity'|'gemini'|'panel'
  research?: boolean
  readOnly?: boolean
  skills?: string[]
  hooks?: string[]
  instruction?: string
  required?: boolean
  paths?: string[]
  readPaths?: string[]
  sendPaths?: string[]
  groupId?: string
  groupAttempts?: number
  settingsLayer?: 'project'|'recipe'|'linked'
  settingPin?:{id:string;version:number;digest:string}
  modelDefault?:string
  optionalHooks?:boolean
  skillsMode?:'inherit'|'replace'|'empty'|'default'
  hooksMode?:'inherit'|'replace'|'empty'|'default'
  contextMode?:'inherit'|'replace'|'empty'|'default'
  memoryIdsMode?:'inherit'|'replace'|'empty'|'default'
  modelMode?:'inherit'|'replace'|'empty'
  inheritance?: 'inherit'|'replace'|'empty'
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
  stopAt?: string
  localOnly: boolean
  maxCalls: number
  timeoutSec: number
  maxParallel: number
  costPlan?: import('./cost-policy.js').CostPlan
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
export function testRunner(path: string): 'node' | 'pytest' | 'vitest' | undefined
export function validAssertion(assertion?: string, expected?: string): boolean
export function candidateGroups(graph:Graph):{id:string;label:string;ids:string[];attempts:number}[]
export function proofsForCandidate(graph:Graph,candidate:string):(Config & {owner:string})[]
export function proofContracts(graph:Graph):Map<string,unknown[]>
export function proofSnippet(path:string, config:Config):string|undefined
export function proofBlock(path:string, claims:Config[]):string|undefined
export function conditionResult(op: string, actual: string, value?: string): boolean
export const kinds: Kind[]
export function defaultInstruction(role: AgentKind | 'coverage'): string
export const defaultOllamaModel: 'gemma4:12b'
export const defaultTemplate: 'three-providers'
export function makeNode(kind: Kind, id: string, x?: number, y?: number, config?: Config): Node
export function ports(node: Node): { inputs: Port[]; outputs: Port[] }
export function deliveredPaths(c:Config,workspace:Config):string[]
export function patchReferences(graph:Graph,id:string):string[]
export function workspaceCode(workspace?:Config):string[]
export function workspaceTests(workspace?:{tests?:string[];create?:string[]}):string[]
export function settingsMode(config:Config,field:'skills'|'hooks'|'memoryIds'|'context'):'inherit'|'replace'|'empty'
export type SettingField='skills'|'hooks'|'memoryIds'|'context'
export function effectiveSettings(graph:Graph,n:Node):{
  sources:Node[];inherit:'inherit'|'replace'|'empty'
  mode:(field:SettingField)=>ReturnType<typeof settingsMode>
  contributors:(field:SettingField)=>Node[]
  shared:(field:Exclude<SettingField,'context'>)=>string[]
  sourceModel?:Node;fieldsFrom:(source:Node)=>string[]
}
export function workspaceOps(workspace?:Config):{create:string[];remove:string[];moves:{from:string;to:string}[]}
export function compatible(output: Port | undefined, input: Port | undefined): boolean
export function template(name?: string, defaults?: Pick<Config, 'dir' | 'files' | 'tests' | 'goal'>): Graph
export function validateShape(graph: unknown): graph is Graph
export function analyze(graph: unknown): Analysis
export function semantic(graph: Graph): Semantic
export function affected(before: Graph, after: Graph): string[]

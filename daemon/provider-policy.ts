import { AsyncLocalStorage } from 'node:async_hooks'
import { relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Problem, type RunInput } from '../shared/contracts.ts'
import type { Graph } from '../web/graph.js'
import type { Profile } from './provider-types.ts'

// Runtime provenance is issued by the daemon, never read from request JSON.
// localOnly additionally forbids sharing. localInference only constrains models.
const restricted = new AsyncLocalStorage<true>()
export function withLocalInference<T>(fn: () => T): T {
  return restricted.run(true, fn)
}
export function requiresLocalInference(input?: Pick<RunInput, 'localInference' | 'automation'>) {
  return restricted.getStore() === true || !!input?.localInference || !!input?.automation
}
export function researchModel(model?: string) {
  // Match the known 3B weights, including quantized tags, but never 32B.
  return /(?:^|[\\/])qwen(?:2\.5|2_5|2-5)[:-]3b(?:$|[-:._])/i.test(model?.trim() ?? '')
}
const appRoot = fileURLToPath(new URL('../', import.meta.url))
// This app's own code is an identifiable conflict. Do not try to classify
// arbitrary third-party projects with a prompt keyword filter.
export function guardClaudeWorkspace(
  input: Pick<RunInput, 'dir' | 'files' | 'tests' | 'create' | 'remove' | 'moves'>,
) {
  const files = [
    ...input.files,
    ...input.tests,
    ...(input.create ?? []),
    ...(input.remove ?? []),
    ...(input.moves ?? []).flatMap((m) => [m.from, m.to]),
  ]
  if (
    files.some((file) =>
      /^(?:(?:cli|daemon|web|shared|native|migration|tools|test)\/|package\.json$|(?:ac|daydream(?:-[a-z0-9]+)?|live|setup|install-daydream)\.cmd$)/i.test(
        relative(appRoot, resolve(input.dir, file)).split(sep).join('/'),
      ),
    )
  )
    throw new Problem(403, 'CLAUDE_PRODUCT_SCOPE')
}
export function isAllowedLocalModel(provider?: string, model?: string) {
  return (provider === 'ollama' || provider === 'lmstudio') && !!model?.trim() && !researchModel(model)
}
export function requireLocalModel(provider?: string, model?: string) {
  if (researchModel(model)) throw new Problem(403, 'RESEARCH_MODEL_RESTRICTED')
  if (!isAllowedLocalModel(provider, model)) throw new Problem(403, 'LOCAL_INFERENCE_REQUIRED')
}
export function requireLocalGraph(graph: Graph) {
  if(graph.stopAt)throw new Problem(403,'OUTPUT_PC_REQUIRED')
  if(graph.nodes.some(n=>n.kind==='Workspace'&&
    (n.config.create?.length||n.config.remove?.length||n.config.moves?.length)))
    throw new Problem(403,'FILE_OPERATIONS_PC_REQUIRED')
  // Subflow insertion expands members into graph.nodes. Check all members,
  // including skipped branches and advisory or reusable reviews.
  for (const n of graph.nodes) if (n.kind === 'Agent') requireLocalModel(n.config.provider, n.config.model)
}
export function requireLocalInput(input: RunInput) {
  if (input.graph) return requireLocalGraph(input.graph)
  if (input.team) {
    for (const r of Object.values(input.team.roles)) requireLocalModel(r.provider, r.model)
    return
  }
  requireLocalModel(input.provider, input.model)
}
export function requireVerifiedLocal(profile: Profile, model?: string) {
  requireLocalModel(profile.provider, model)
  if (
    !profile.local ||
    !profile.localOnlyVerified ||
    !Array.isArray(profile.verifiedModels) ||
    !profile.verifiedModels.includes(model)
  )
    throw new Problem(403, 'LOCAL_ONLY_UNVERIFIED')
}

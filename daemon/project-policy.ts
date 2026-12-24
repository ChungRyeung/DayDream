import { attemptForSlot } from './attempt-space.ts'
import { relative, resolve, sep } from 'node:path'
import { active, Problem, type RunInput, type Run } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import type { Store } from './store.ts'

export type ProjectPolicy = {
  root:string
  identity:string
  revision:number
  at:string
  enabled:boolean
  base:'commit'|'current'|'selected'
  files:string[]
  tests:string[]
  disk:string[]
  absent:{path:string;to?:string}[]
  refs:{path:string;hash:string;bytes:number}[]
  sharedRoot?:string
  sharedIdentity?:string
  stageRefs:boolean
  operations:string[]
  writePaths?:string[]
  sendPaths?:string[]
  allowSubset?:boolean
  runner?:'none'|'node'|'pytest'|'vitest'
  packages?:'none'|'selected'
  writable:boolean
  localOnly:boolean
  configs:{path:string;hash:string}[]
  command:string[]
  environment:string
  worktree:'default'|'independent'|'private'
}
type Pin = {root:string; hash:string; revision:number; baseHash:string}
const canonical = (path:string) => {
  const result = resolve(path)
  return process.platform==='win32'?result.toLowerCase():result
}
export const projectId = (path:string) => hashBody(canonical(path))
const policies = 'project-policy'
const versions = 'project-revisions'
const attempts = 'attempt-project-policy'
// A daemon owns one profile. No permissions are loaded from a repository.
let pc:Store|undefined
export function bindProjects(store:Store) {
  pc=store
  return ()=>{ if(pc===store)pc=undefined }
}
export function projectFor(root:string,store=pc) {
  return store?.find<ProjectPolicy>(policies,projectId(root))
}
export function projectRevision(store:Store,root:string,revision:number) {
  return store.read<ProjectPolicy>(versions,projectId(root)+'/'+revision)
}
export function saveProject(store:Store,policy:ProjectPolicy,request?:{key:string;body:unknown;fingerprint:string}) {
  const key=projectId(policy.root)
  const save=()=>{
    const prior=projectFor(policy.root,store)
    if((prior?.revision??0)+1!==policy.revision)throw new Problem(409,'PROJECT_REVISION_CHANGED')
    if(store.list().some(run=>canonical(run.input.dir)===canonical(policy.root)&&
      (active.includes(run.state)||run.state==='applying')))
      throw new Problem(409,'PROJECT_BUSY')
    store.save(versions,key+'/'+policy.revision,policy)
    store.save(policies,key,policy)
  }
  if(!request)return store.tx(save)
  return store.claim(request.key,'project-policy',key,request.body,()=>{
    save()
    return {id:'',actionResult:{profile:policy,fingerprint:request.fingerprint,stored:true}}
  }).receipt.result
}
export function samePaths(a:string[],b:string[]) {
  const norm=(ps:string[])=>ps.map(p=>p.replaceAll('\\','/')).sort()
  return hashBody(norm(a))===hashBody(norm(b))
}
export function assertProjectRequest(input:RunInput,store=pc) {
  const policy=projectFor(input.dir,store)
  if(!policy?.enabled)return
  const files=input.files.map(p=>p.replaceAll('\\','/'))
  const targets=[...(input.create??[]),...(input.moves??[]).map(m=>m.to)]
  if(policy.base!==input.base||(policy.allowSubset?files.some(p=>!policy.files.includes(p)):!samePaths(input.files,policy.files))||!samePaths(input.tests,policy.tests)||
      (!policy.writable&&input.scope==='applicable')||(policy.localOnly&&!input.localOnly)||
      targets.some(p=>!policy.operations.includes(p.replaceAll('\\','/'))))
    throw new Problem(403,'PROJECT_POLICY_MISMATCH')
  assertWritable(policy,[...targets,...(input.remove??[]),...(input.moves??[]).map(m=>m.from)])
  // Assume every participant may see derived results. A non-local team
  // therefore needs explicit permission for all selected code and tests.
  // A single model does not receive host-only tests.
  const disclosed=[...files,...targets,...(input.recipe==='single'?[]:input.tests)]
  if(policy.sendPaths && !input.localOnly && disclosed.some(p=>!policy.sendPaths!.includes(p.replaceAll('\\','/'))))
    throw new Problem(403,'PROJECT_TRANSFER_DENIED')
}
function assertWritable(policy:ProjectPolicy,paths:string[]) {
  if(policy.writePaths && paths.some(p=>!policy.writePaths!.includes(p.replaceAll('\\','/'))))
    throw new Problem(403,'PROJECT_WRITE_DENIED')
}
export function assertProjectEdits(cwd:string,paths:string[]) {
  if(!pc)return
  const policy=policyForSlot(pc,cwd)
  if(policy)assertWritable(policy,paths)
}
export function pinAttempt(policy:ProjectPolicy|undefined,attemptId:string,baseHash:string) {
  if(!policy)return
  if(!pc||hashBody(projectFor(policy.root,pc)??null)!==hashBody(policy))
    throw new Problem(409,'PROJECT_REVISION_CHANGED')
  const pin:Pin={root:policy.root,revision:policy.revision,hash:hashBody(policy),baseHash}
  pc.save(attempts,attemptId,pin)
}
function readPin(store:Store,attempt:string) {
  const pin=store.find<Pin>(attempts,attempt)
  if(!pin)return
  const policy=projectFor(pin.root,store)
  if(!policy||policy.revision!==pin.revision||hashBody(policy)!==pin.hash)
    throw new Problem(409,'PROJECT_REVISION_CHANGED')
  return {pin,policy}
}
export function policyForSlot(store:Store,cwd:string) {
  const attempt=attemptForSlot(store,cwd)
  if(!attempt)return
  const p=readPin(store,attempt)?.policy
  return p?.enabled?p:undefined
}
export function assertProjectAttempt(store:Store,r:Run) {
  const current=projectFor(r.input.dir,store)
  const prior=readPin(store,r.attemptId)
  if(!current && !prior)return
  if(!prior||!current||prior.pin.baseHash!==r.input.expectedHash||relative(prior.pin.root,r.input.dir))
    throw new Problem(409,'PROJECT_REVISION_CHANGED')
  assertProjectRequest(r.input,store)
  if(current.enabled)assertWritable(current,r.changed??[])
}

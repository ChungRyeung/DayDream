// Project notes are private PC records. They are not canvas nodes, an execution
// queue or credentials. No board write calls a model, mutates a run or edits Git.
import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from '../shared/flow.ts'
import { active, clean, id, looksSecret, Problem, type Run } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import { botKind, itemKind, projectPin, projectRoot, type Bot, type Item } from './bot-state.ts'
import { projectFor, projectId } from './project-policy.ts'
import type { Engine } from './engine.ts'
import type { Store } from './store.ts'
import { checkDisk, policy, readPrepared } from './review.ts'
import { preview } from './workspace.ts'

const boardKind = 'pc-project-board-v1'
const text = (length: number) => z.string().trim().max(length).refine(
  s => s.isWellFormed() && clean(s) === s && !looksSecret(s),
)
const role = z.string().regex(/^[\w-]{1,64}$/)
const project = z.strictObject({ dir: z.string().min(1).max(2048) })
const binding = z.strictObject({ runId: id, roleId: role.optional(), attempt: id.optional() })
const requires = z.strictObject({
  id, gate: z.enum(['decision', 'checked', 'reviewed', 'applied']),
  runId: id.optional(), candidate: text(120).optional(),
})
const contents = z.strictObject({
  id: id.optional(),
  kind: z.enum(['topic', 'ticket']),
  title: text(96).refine(s => !!s && !/[\n\t]/.test(s)),
  stage: z.enum(['open', 'research', 'doing', 'confirm', 'done', 'dropped']).default('open'),
  owner: text(80).default(''),
  body: text(1800).default(''),
  decision: text(1200).default(''),
  reason: text(900).default(''),
  criteria: text(1000).default(''),
  question: text(400).default(''),
  answer: text(800).default(''),
  links: z.array(binding).max(32).default([]),
  taskId: id.optional(),
  depends: z.array(requires).max(12).default([]),
  references: z.array(id).max(24).default([]),
  localOnly: z.boolean().default(false),
})
const revision = z.number().int().nonnegative()
const update = project.extend({ revision, card: contents })
const remove = project.extend({ revision, cardId: id })
const target = project.extend({ cardId: id, stamp: z.string().regex(/^[0-9a-f]{64}$/) })
const attach = target.extend({ runId: id, roleId: role.optional() })
type Link = z.infer<typeof binding>
type Dependency = z.infer<typeof requires>
type Card = z.infer<typeof contents> & {
  id: string
  version: number
  updated: string
  history: { at:string; title:string; stage:string; decision:string; reason:string; answer:string }[]
}
type Board = { revision:number; cards:Card[] }
type Question = { questionId:string; text:string; runId:string; roleId?:string; expiresAt?:string }

function requireBoard(ok: unknown, error = 'BOARD_STALE'): asserts ok {
  if (!ok) throw new Problem(409, error)
}
function safe(s: string | undefined) {
  return !s || looksSecret(s) ? '' : clean(s).slice(0, 400)
}
function questions(r: Run) {
  const result: Question[] = []
  function push(questionId?:string, body?:string, expiresAt?:string, roleId?:string) {
    if (!questionId || (expiresAt && Date.parse(expiresAt) <= Date.now()) ||
        result.some(x => x.questionId === questionId)) return
    result.push({ runId:r.id, roleId, questionId, text:safe(body) || '실행에서 질문 확인', expiresAt })
  }
  if (active.includes(r.state) || ['stopped','proposal_ready'].includes(r.state)) {
    for (const agent of Object.values(r.team?.roles ?? {}))
      if (agent.state === 'question') push(agent.questionId,agent.question,agent.questionExpiresAt,agent.id)
    for (const [node, q] of Object.entries(r.team?.human ?? {}))
      if (!q.answer) push(q.questionId, r.input.graph?.nodes.find(n=>n.id===node)?.config.question, q.expiresAt, node)
    push(r.questionId,r.question,r.questionExpiresAt)
  }
  return result
}

function summary(r:Run) {
  const applied = r.state==='applied' && r.receiptState==='applied' && !!r.receiptId
  const finalVotes = r.team?.reviews.filter(v => v.scope === 'final' || v.scope.endsWith('.final')) ?? []
  const reviewed = !!(applied || (r.state==='waiting_approval' && r.review &&
    Date.parse(r.review.expiresAt) > Date.now() && r.review.policyHash === policy())) &&
    !!r.review?.verdictHash && r.review.check.status === 'passed' &&
    finalVotes.length > 0 && finalVotes.every(v=>{
      const source = r.team?.roles[v.roleId]
      return v.verdict==='approved' && source?.attemptId===v.attemptId && source.targetHash===v.targetHash
    })
  const selectable = applied || ['waiting_selection','proposal_ready','waiting_approval'].includes(r.state)
  const candidates = (r.team?.candidates ?? []).map(c=>({
    id:c.id, hash:c.patchHash, passed:selectable && c.state==='passed' && c.check.status==='passed' &&
      (!r.team?.selected || r.team.selected===c.id),
  }))
  return {
    id:r.id, title:safe(r.input.goal).slice(0,100), state:r.state, at:r.createdAt,
    parentId:r.input.rerun?.parentId ?? r.parentId,
    localOnly: !!(r.input.localOnly || r.route?.localOnly || r.input.localInference ||
      r.input.automation || r.input.graph?.localOnly),
    roles: Object.values(r.team?.roles ?? {}).map(x=>({
      id:x.id, title:r.input.graph?.nodes.find(n=>n.id===x.id)?.label ?? x.id,
      attempt:x.attemptId, state:x.state,
    })),
    questions:questions(r), checked:selectable && (r.review?.check ?? r.check).status==='passed',
    reviewed, applied, candidates,
    evidence: hashBody([r.input.expectedHash,r.candidateHash,r.team?.selectionHash,r.review?.reviewHash,
      r.receiptId,r.receiptState,r.generation]),
  }
}
type Summary = ReturnType<typeof summary>

// A role assignment does not reserve paths. Only warn about overlapping
// potential writes. The existing apply/Undo journal owns actual write leases.
function conflicts(runs:Run[]) {
  const files=new Map<string, {path:string; runIds:Set<string>}>()
  for(const r of runs) {
    if(r.input.scope==='read_only' || !(active.includes(r.state) ||
      ['waiting_approval','waiting_selection','applying','recovery_required'].includes(r.state)))continue
    const writers=Object.values(r.team?.roles ?? {}).filter(a=>a.nodeRole==='code'||a.nodeRole==='test')
    const selected=writers.length && writers.every(a=>a.writePaths)
      ? writers.flatMap(a=>a.writePaths!)
      : r.input.files
    for(const path of [...selected,...(r.input.create??[]),...(r.input.remove??[]),
      ...(r.input.moves??[]).flatMap(m=>[m.from,m.to])]) {
      if(!safe(path))continue
      const key=path.replaceAll('\\','/').toLowerCase()
      if(!files.has(key))files.set(key,{path,runIds:new Set()})
      files.get(key)!.runIds.add(r.id)
    }
  }
  return [...files.values()].filter(row=>row.runIds.size>1).map(row=>({path:row.path,runIds:[...row.runIds]}))
}

function roleLink(run: Run, link:Link):Link {
  if (!link.roleId) return {runId:run.id}
  const roleId=link.roleId
  const agent=Object.values(run.team?.roles ?? {}).find(x=>x.id===roleId)
  requireBoard(agent || run.input.graph?.nodes.some(n=>n.id===roleId),'BOARD_LINK_INVALID')
  const attempt=link.attempt ?? agent?.attemptId
  requireBoard(!attempt || agent?.attemptId===attempt ||
    run.team?.attempts.some(a=>a.id===roleId && a.attemptId===attempt),'BOARD_LINK_INVALID')
  return {runId:run.id,roleId,attempt}
}

function gateMet(d:Dependency,r:Summary|undefined) {
  if (!r) return false
  if (d.gate==='checked') return d.candidate ? r.candidates.some(x=>x.id===d.candidate && x.passed) : r.checked
  return d.gate==='applied' ? r.applied : d.gate==='reviewed' && r.reviewed
}

function validateCards(cards: Card[]) {
  const all=new Map(cards.map(c=>[c.id,c]))
  const done=new Set<string>(), stack=new Set<string>()
  function visit(c:Card) {
    if (done.has(c.id)) return
    requireBoard(!stack.has(c.id),'BOARD_CYCLE')
    stack.add(c.id)
    for(const ref of c.references) requireBoard(c.id!==ref && all.has(ref),'BOARD_REFERENCE')
    for(const d of c.depends) {
      const prev = all.get(d.id)
      requireBoard(prev,'BOARD_REFERENCE')
      requireBoard(d.gate==='decision' ? !d.runId && !d.candidate :
        !!d.runId && prev.links.some(l=>l.runId===d.runId) && (!d.candidate || d.gate==='checked'),'BOARD_REFERENCE')
      visit(prev)
    }
    stack.delete(c.id)
    done.add(c.id)
  }
  cards.forEach(visit)
}

function load(store:Store,root:string,pin:string) {
  const board:Board=store.find<Board>(boardKind,pin) ?? {revision:0,cards:[]}
  const project=projectId(root)
  const restricted=!!projectFor(root,store)?.localOnly
  const runs=store.list().filter(r=>r.sessionState!=='deleted' && projectId(r.input.dir)===project)
  const byRun=new Map(runs.map(r=>[r.id,r]))
  const summaries=runs.map(summary)
  const results=new Map(summaries.map(s=>[s.id,s]))
  const questions=summaries.flatMap(s=>s.questions)
  const bots=new Map(store.keys(botKind).map(k=>store.read<Bot>(botKind,k))
    .filter(b=>b.project===pin && projectId(b.dir)===project).map(b=>[b.id,b]))
  const tasks=store.keys(itemKind).flatMap(key=>{
    const i=store.read<Item>(itemKind,key), b=bots.get(i.botId)
    if (i.type!=='task'|| !b || i.generation!==b.generation) return []
    return [{id:i.id, title:safe(i.title), bot:safe(b.name), criteria:safe(i.criteria), status:i.status,
      runId:i.runId && byRun.has(i.runId)?i.runId:undefined, version:i.version}]
  })
  const all=new Map(board.cards.map(c=>[c.id,c]))
  const cache=new Map<string,{stamp:string;ready:boolean;blocks:string[];localOnly:boolean}>()
  function describe(c:Card) {
    const prior=cache.get(c.id)
    if(prior)return prior
    const blocks:string[]=[]
    const evidence:unknown[]=[pin,c.id,c.version]
    let localOnly=restricted || c.localOnly || !!c.taskId
    if (c.stage==='dropped')blocks.push('폐기한 항목')
    if (c.question && !c.answer) blocks.push('카드 질문에 답변 필요')
    if (c.taskId) {
      const task=tasks.find(t=>t.id===c.taskId)
      evidence.push(task?.version)
      if(!task)blocks.push('봇 업무 연결 확인 필요')
      else if(task.status==='needs_response')blocks.push('봇의 질문에 답변 필요')
    }
    for (const link of c.links) {
      const r=results.get(link.runId)
      if(!r) {blocks.push('실행 연결 확인 필요'); localOnly=true;continue}
      localOnly ||= r.localOnly
      const open=r.questions.filter(q=>!link.roleId || q.roleId===link.roleId)
      if(open.length)blocks.push(r.title.slice(0,32)+' · 미답변 '+open.length+'건')
      evidence.push([r.id,r.evidence,open.map(q=>q.questionId)])
    }
    for (const d of c.depends) {
      const prev=all.get(d.id)!
      const upstream=describe(prev)
      localOnly ||= upstream.localOnly
      const r=d.runId && results.get(d.runId)
      const met=upstream.ready && (d.gate==='decision' ?
        prev.stage==='done' && !!prev.decision : gateMet(d,r||undefined))
      evidence.push([d,upstream.stamp,met,r && r.candidates])
      if(!met)blocks.push(prev.title+' · '+({decision:'결정 확정',checked:'검사 통과',
        reviewed:'최종본 리뷰 통과',applied:'원본 적용'}[d.gate])+' 필요')
    }
    const result={blocks:[...new Set(blocks)],ready:blocks.length===0,
      stamp:hashBody([evidence,blocks,localOnly]),localOnly}
    cache.set(c.id,result)
    return result
  }
  const cards=board.cards.map(c=>({...c,...describe(c)}))
  return {board,byRun,view:{revision:board.revision,cards,runs:summaries,tasks,questions,overlaps:conflicts(runs)}}
}

// Recheck the pinned artifacts on demand. Checking file contents on every UI
// refresh would read unrelated work while someone is just writing a note.
async function verifySources(engine:Engine, c:Card, data:ReturnType<typeof load>) {
  const seen=new Set<string>(), checked=new Set<string>()
  async function visit(current:Card) {
    if(seen.has(current.id))return
    seen.add(current.id)
    for (const d of current.depends) {
      const next=data.board.cards.find(t=>t.id===d.id)!
      await visit(next)
      if(!d.runId || checked.has(d.runId))continue
      const r=data.byRun.get(d.runId)!
      checked.add(d.runId)
      try {
        if(r.state==='applied' && r.receiptId){
          const {receipt,actual}=await engine.writer.observe(r.receiptId)
          requireBoard(receipt.runId===r.id && receipt.state==='applied' &&
            receipt.reviewHash===r.review?.reviewHash && actual.every(file=>file.matches))
        }else if(r.state==='waiting_approval'){
          const p=readPrepared(engine.store,r)
          await checkDisk(p.root,p.ours,p.repository)
        }else{
          const {dir,base,files,tests,create,remove,moves}=r.input
          requireBoard((await preview({dir,base,files:[...files,...tests],create,remove,moves})).baseHash
            ===r.input.expectedHash)
        }
      }catch{throw new Problem(409,'BOARD_EVIDENCE_CHANGED')}
    }
  }
  await visit(c)
}

// Called by the PC run endpoint immediately before submission. A draft can be
// stale even when the user hasn't edited the card (Undo or a pending question).
export function validateTicket(store:Store,input:z.infer<typeof target>,localOnly:boolean) {
  const {dir,cardId,stamp}=target.parse(input)
  const card=load(store,dir,projectPin(dir)).view.cards.find(c=>c.id===cardId)
  requireBoard(card && card.stamp===stamp)
  requireBoard(card.ready && card.stage!=='done','BOARD_BLOCKED')
  requireBoard(!card.localOnly || localOnly,'LOCAL_ONLY')
}

export async function verifyTicket(engine:Engine,input:z.infer<typeof target>,localOnly:boolean) {
  const {dir,cardId,stamp}=target.parse(input)
  const root=await projectRoot(engine.home,dir)
  const data=load(engine.store,root,projectPin(root))
  const card=data.view.cards.find(c=>c.id===cardId)
  requireBoard(card && card.stamp===stamp)
  requireBoard(card.ready && card.stage!=='done','BOARD_BLOCKED')
  requireBoard(!card.localOnly || localOnly,'LOCAL_ONLY')
  await verifySources(engine,card,data)
  validateTicket(engine.store,{dir:root,cardId,stamp},localOnly)
  return card
}

// launchCanvas invokes this inside its existing Store.claim, after create().
// A dropped HTTP response therefore cannot leave a started run unlinked.
export function linkTicket(store:Store,input:z.infer<typeof attach>) {
  requireBoard(store.db.isTransaction,'TRANSACTION_REQUIRED')
  const {dir,cardId,stamp,runId,roleId}=attach.parse(input)
  const pin=projectPin(dir)
  const {board,byRun,view}=load(store,dir,pin)
  const card=board.cards.find(c=>c.id===cardId)
  const current=view.cards.find(c=>c.id===cardId)
  const run=byRun.get(runId)
  requireBoard(card && current?.stamp===stamp && current.ready && current.stage!=='done')
  requireBoard(run && (!current.localOnly || run.input.localOnly || run.input.graph?.localOnly),'BOARD_LINK_INVALID')
  requireBoard(card.links.length<32,'BOARD_LIMIT')
  const link=roleLink(run,{runId,roleId})
  if(card.links.some(l=>l.runId===runId && l.roleId===roleId && l.attempt===link.attempt))return
  card.links.push(link)
  card.updated=new Date().toISOString()
  card.version++
  board.revision++
  store.save(boardKind,pin,board)
}

export function registerProjectBoard(app:FastifyInstance,engine:Engine) {
  const store=engine.store
  async function scope(dir:string) {
    const root=await projectRoot(engine.home,dir)
    requireBoard(!looksSecret(root),'SECRET_DETECTED')
    return {root,pin:projectPin(root)}
  }
  app.post('/api/project-board/view',async req=>{
    const {root,pin}=await scope(project.parse(req.body).dir)
    return load(store,root,pin).view
  })
  app.post('/api/project-board/draft',async req=>{
    const b=target.parse(req.body)
    const {root}=await scope(b.dir)
    const card=await verifyTicket(engine,{...b,dir:root},true)
    const text=[card.body,card.decision&&'결정 사항\n'+card.decision,card.criteria&&'완료 조건\n'+card.criteria]
      .filter(Boolean).join('\n\n')
    return {dir:root,goal:[card.title,text].filter(Boolean).join('\n\n'),text,
      ticketId:card.id,stamp:card.stamp,localOnly:card.localOnly}
  })
  for(const action of ['save','remove','link'] as const) {
    app.post('/api/project-board/'+action,async req=>{
      const b=(action==='save'?update:action==='remove'?remove:attach).parse(req.body)
      const {root,pin}=await scope(b.dir)
      const key=id.parse(req.headers['idempotency-key'])
      const claim=store.claim(key,'pc-board-'+action,pin,b,()=>{
        requireBoard(projectPin(root)===pin)
        if('runId' in b) {
          linkTicket(store,{...b,dir:root})
          return {id:'',actionResult:{cardId:b.cardId,revision:store.read<Board>(boardKind,pin).revision}}
        }
        const {board,byRun,view}=load(store,root,pin)
        const cardId=('card' in b?b.card.id:b.cardId) ?? randomUUID()
        const prior=board.cards.find(c=>c.id===cardId)
        const decorated=view.cards.find(c=>c.id===cardId)
        requireBoard(board.revision===b.revision)
        const rest=board.cards.filter(c=>c.id!==cardId)
        if (!('card' in b)) {
          requireBoard(prior)
          board.cards=rest
        } else {
          const updated=new Date().toISOString()
          requireBoard(!b.card.id || prior)
          requireBoard(rest.length<200,'BOARD_LIMIT')
          if(b.card.taskId) requireBoard(view.tasks.some(t=>t.id===b.card.taskId),'BOARD_LINK_INVALID')
          const links=b.card.links.map(link=>{
            const run=byRun.get(link.runId)
            requireBoard(run,'BOARD_LINK_INVALID')
            const old=prior?.links.find(x=>x.runId===link.runId && x.roleId===link.roleId && x.attempt===link.attempt)
            return old ?? roleLink(run,link)
          })
          requireBoard(new Set(links.map(l=>[l.runId,l.roleId,l.attempt].join('/'))).size===links.length,
            'BOARD_LINK_INVALID')
          const history=prior?[{at:prior.updated,title:prior.title,stage:prior.stage,decision:prior.decision,
            reason:prior.reason,answer:prior.answer},...prior.history].slice(0,32):[]
          const card={...b.card,id:cardId,links,version:(prior?.version??0)+1,updated,history,
            localOnly:!!(decorated?.localOnly || b.card.localOnly || b.card.taskId ||
              links.some(l=>view.runs.find(r=>r.id===l.runId)?.localOnly))}
          requireBoard(card.stage!=='done'|| !!card.decision,'BOARD_DECISION_REQUIRED')
          board.cards=[card,...rest]
        }
        validateCards(board.cards)
        board.revision++
        store.save(boardKind,pin,board)
        const changed=load(store,root,pin).view.cards.find(c=>c.id===cardId)
        if(changed?.stage==='done' && prior?.stage!=='done')requireBoard(changed.ready,'BOARD_BLOCKED')
        return {id:'',actionResult:{cardId,revision:board.revision}}
      })
      return { ...load(store,root,pin).view, changed:claim.receipt.result }
    })
  }
}

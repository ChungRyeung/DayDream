import { makeNode, template, defaultInstruction } from './graph.js'
import { split, isPaid } from './ui.js'
import { changeScope } from './canvas-model.js'
import { canonicalCost, matchesAgents } from './cost-policy.js'

// Copy editable fields only. Never import grants, route tokens, history or hashes.
export function draftGraph(d) {
  const single=d.recipe==='single'
  const graph=template(single?'plan-and-code':d.recipe,{
    dir:d.dir,goal:d.goal,files:split(d.files),tests:split(d.tests)
  })
  const node=id=>graph.nodes.find(n=>n.id===id)
  const edge=(from,to)=>graph.edges.push({from,to})
  const drop=id=>{
    graph.nodes=graph.nodes.filter(n=>n.id!==id)
    graph.edges=graph.edges.filter(e=>![e.to,e.from].some(ref=>ref.startsWith(id+'.')))
  }
  Object.assign(graph,{
    localOnly:!!d.localOnly,maxCalls:Number(d.maxCalls),timeoutSec:Number(d.timeoutSec)
  })
  node('workspace').config.base=d.base
  if(single){
    graph.name='단일 구현'
    if(isPaid(d.roles.single.provider)||d.roles.single.provider==='manual'||d.roles.single.nativeCodex||
      d.checkpoint||d.restorePoint||d.lineEdit||d.localSteps||d.costPlan)
      throw Error('단일 실행 전용 권한·파일 작업·비용 계획은 집중 화면에서 검토하세요. 기존 초안을 유지합니다.')
  }
  // Regular composer drafts may still contain fields from a previous single run.
  if(single||d.fromFixedTeam){
    for(const [field,key] of [['create','newPaths'],['remove','removePaths'],['moves','renamePaths']]){
      const paths=String(d[key]||'').split(/\r?\n/).map(p=>p.trim()).filter(Boolean)
      if(paths.length)node('workspace').config[field]=paths
    }
  }
  if(d.recipe==='best-of-n'){
    node('check').config.minSuccess=Number(d.minSuccess)
    if(d.roles.plan?.active){
      graph.nodes.push(makeNode('Agent','plan',30,725,{role:'plan',instruction:defaultInstruction('plan')}))
      edge('input.request','plan.request')
      edge('workspace.workspace','plan.workspace')
      for(const e of graph.edges)if(['A.request','B.request'].includes(e.to)){
        e.from='plan.plan'
        e.to=e.to.replace('.request','.plan')
      }
    }
  }
  if(!single && ['fix-and-test','best-of-n'].includes(d.recipe) && d.roles.coverage?.active){
    graph.nodes.push(makeNode('Agent','coverage',node('review').x,830,{role:'review',instruction:defaultInstruction('coverage')}))
    edge('check.final','coverage.target')
    edge('coverage.findings','approval.reviews')
  }
  for(const n of [...graph.nodes]){
    if(n.kind!=='Agent')continue
    const key=({fix:single?'single':'code',spec:'test'})[n.id]||n.id
    const r=single && key!=='single'?null:d.roles[key]
    if(!r?.active){
      if(n.id==='plan')for(const e of graph.edges)if(e.from==='plan.plan'){
        e.from='input.request'
        e.to=e.to.replace('.plan','.request')
      }
      drop(n.id)
      continue
    }
    const c=n.config
    Object.assign(c,{provider:r.provider,model:r.model?.trim()||'',modelMode:'replace'})
    for(const name of ['skills','hooks','paths','readPaths','sendPaths']){
      const items=split(r[name])
      if(items.length)c[name]=items
    }
    if(c.role==='review')c.required=!!r.required
    if(r.effort)c.effort=r.effort
    if(r.outputTokens)c.outputTokens=Number(r.outputTokens)
    if(r.localSteps){
      c.localSteps=Number(r.localSteps)
      if(r.localCheck)c.localCheck=true
      if(r.localCheck && r.localDetail)c.localDetail=true
    }
  }
  changeScope(graph,d.recipe==='local-to-review'?'read_only':d.scope)
  if(d.fromFixedTeam&&d.costPlan){
    const plan=canonicalCost(d.costPlan)
    for(const row of plan.rates)row.id=({code:'fix',test:'spec'})[row.id]||row.id
    if(!matchesAgents(plan,graph.nodes))throw Error('COST_PLAN_CHANGED')
    graph.costPlan=canonicalCost(plan)
  }
  return graph
}

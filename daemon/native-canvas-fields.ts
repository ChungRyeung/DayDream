// Reuse the same editor operations that the PC canvas uses. The module paths
// are fixed at build time. No DOM, source evaluation or plugin paths are used.
import { createRequire } from 'node:module'
import { compatible, ports, type Graph, type Node, type Kind, type Config } from '../web/graph.js'
import { button, deny, type Field, type Values } from './native-panel.ts'
import { costDecision } from './rust-domain.ts'
import { paidProviders } from '../shared/contracts.ts'
import { directEnabled } from './direct-api.ts'
const load=createRequire(import.meta.url)
export const {projectOutput}:{projectOutput:(source:Graph,id:string)=>Graph}=load('../web/graph.js')
export const model:{
  kindsKO:Record<Kind,string>;rolesKO:Record<string,string>;opKO:Record<string,string>
  joinsKO:Record<string,string>;scopeKO:Record<string,string>;repairKO:Record<string,string>
  arrange(g:Graph):void
  duplicateNodes(g:Graph,ids:string[]):string[]|null
  insert(g:Graph,kind:Kind,point:{x:number;y:number}):Node
  connect(g:Graph,from:string,to:string):void
  removeNode(g:Graph,id:string):void
  changeScope(g:Graph,scope:Graph['scope'],previous?:Graph):void
  changeWorkspace(g:Graph,n:Node,dir:string):boolean
  switchMode(g:Graph,n:Node,mode:string):void
}=load('../web/canvas-model.js')
export const swarm:{
  swarmTemplate(config:Config,nested:boolean):Graph
  attachChild(g:Graph,parent:string,config:Config&{childId?:string}):string
  reparent(g:Graph,child:string,parent:string):string
}=load('../web/swarm-builder.js')
export const delegate:{
  leadPlan(g:Graph,id:string):Graph
  distribute(g:Graph,id:string,groups:number[],reserved:number,research?:string):{graph:Graph;roles:{id:string}[]}
}=load('../web/delegate.js')
export const b=(id:string,label:string,confirm?:string)=>button('canvas.'+id,label,confirm)
export const back=b('home','캔버스로')
export const f=(key:string,label:string,value:string|number='',multiline=false):Field=>({key,label,value:String(value),multiline})
export type Menu=[string,string][]
export const choice=(key:string,label:string,items:Menu,value?:string):Field=>{
  if(!items.length||items.length>500)deny('NATIVE_OPTIONS_LIMIT')
  const choices=items.map(([value,label])=>({value,label}))
  return {key,label,choices,value:choices.find(o=>o.value===value)?.value??choices[0].value}
}
export const yn=(key:string,label:string,on?:boolean)=>choice(key,label,[['no','아니요'],['yes','예']],on?'yes':'no')
export const group=(key:string,label:string,items?:string[])=>f(key,label,items?.join('\n'),true)
export const lines=(s:string)=>s.split('\n').map(l=>l.trim()).filter(Boolean)
export const providers=(local:boolean):Menu=>[
  ['ollama','Ollama'],['lmstudio','LM Studio'],['isolated','격리 환경'],
  ...(!local? [['codex','Codex'],['claude','Claude Code'],['gemini','Gemini CLI']]:[] as string[][]),
  ...(!local&&process.env.DAYDREAM_CANVAS_API==='1'?paidProviders.filter(p=>directEnabled(p)).map(p=>[p,p+' · 유료 1회 승인']):[]),
] as Menu
export const nodeMenu=(nodes:Node[]):Menu=>nodes.map(n=>[n.id,n.label+' · '+n.id])
export const owner=(endpoint:string)=>endpoint.split('.')[0]
export const inputPort=(g:Graph,endpoint:string)=>{
  const node=g.nodes.find(n=>n.id===owner(endpoint))
  return node&&ports(node).inputs.find(p=>p.name===endpoint.split('.')[1])
}
export function outputPort(g:Graph,endpoint:string){
  const node=g.nodes.find(n=>n.id===owner(endpoint))
  return node&&ports(node).outputs.find(p=>p.name===endpoint.split('.')[1])
}
export function brief(n:Node){
  const {inputs,outputs}=ports(n)
  const names=(p:typeof inputs)=>p.map(v=>v.label+' ('+v.name+' · '+v.accepts.join('/')+')'+(v.required?' *':'')).join('\n')||'없음'
  return [n.label+' · '+n.id+' · '+model.kindsKO[n.kind], '입력   * 필수\n'+names(inputs),'출력\n'+names(outputs)].join('\n\n')
}
export function editFields(g:Graph,n:Node):Field[]{
  const c=n.config
  const fields=[f('label','이름',n.label)]
  switch(n.kind){
    case 'Workspace':
      fields.push({...f('dir','작업 폴더',c.dir),browse:'folder'},
        choice('base','기준',[['current','현재 파일'],['commit','Git HEAD'],['selected','선택한 저장본']],c.base),
        group('files','대상 파일',c.files),group('tests','기존 검사 파일',c.tests),
        group('create','새 파일',c.create),group('remove','삭제',c.remove),group('moves','이동 (전 → 후)',c.moves))
      break
    case 'Input':fields.push(f('goal','요청',c.goal,true),group('targets','검사 대상',c.targets));break
    case 'Human':
      fields.push(f('question','질문',c.question,true),group('choices','선택지',c.choices),yn('duringRun','실행 중 질문',c.duringRun),
        choice('advisor','자문',[['off','끄기'],['gemini','Gemini'],['antigravity','Antigravity'],['panel','복수 자문']],c.advisor))
      break
    case 'Condition':
      fields.push(choice('op','판정',Object.entries(model.opKO),c.op),f('value','비교값',c.value,true));break
    case 'Retry':
      fields.push(f('limit','반복 한도 (0~3)',c.limit),f('timeoutSec','제한 초',c.timeoutSec),
        choice('role','수정 담당',Object.entries(model.repairKO),c.role));break
    case 'Apply':fields.push(yn('postTest','적용 후 검사',c.postTest));break
    case 'Check':
      fields.push(choice('mode','검사 방식',[['integrate','통합'],['compete','후보 비교']],c.mode),
        f('minSuccess','최소 통과',c.minSuccess),yn('requireTest','테스트 필수',c.requireTest),
        choice('join','기다리는 범위',[['','기본'],...Object.entries(model.joinsKO)],c.join));break
    case 'Settings':
      fields.push(f('context','지시와 문맥',c.context,true),group('skills','스킬',c.skills),group('hooks','훅',c.hooks),
        group('memoryIds','기억 ID',c.memoryIds),f('modelDefault','기본 제공자=모델',c.modelDefault),yn('optionalHooks','훅 선택 허용',c.optionalHooks));break
    case 'Agent':{
      const list=providers(g.localOnly)
      if(c.provider&&!list.some(([id])=>id===c.provider))list.push([c.provider,c.provider+' · 실행 제약 확인'])
      fields.push(choice('role','역할',Object.entries(model.rolesKO),c.role),choice('provider','제공자',list,c.provider),
        f('model','모델 ID',c.model),f('instruction','역할 지시',c.instruction,true),yn('required','필수 역할',c.required),
        group('paths','쓰기 경로',c.paths),group('readPaths','읽기 경로',c.readPaths),group('sendPaths','전송 경로',c.sendPaths),
        yn('orchestrator','스웜 리더',c.orchestrator))
    }
  }
  return fields
}
export function applyFields(g:Graph,n:Node,v:Values,raw=false){
  let next:Config
  if(raw){
    const data=JSON.parse(v.json)
    if(!data||Array.isArray(data)||typeof data!=='object')deny('INVALID_CONFIG')
    next=data
  }else{
    n.label=v.label.trim()||n.id
    next=structuredClone(n.config)
    for(const {key} of editFields(g,n)){
      if(key==='label')continue
      const value=v[key]
      const field=key as keyof Config
      if(['files','tests','targets','create','remove','moves','choices','skills','hooks','memoryIds','paths','readPaths','sendPaths'].includes(key)){
        if(!value&&!Object.hasOwn(next,key))continue
        Object.assign(next,{[field]:lines(value)})
      }else if(['limit','timeoutSec','minSuccess'].includes(key)){
        if(!/^\d+$/.test(value))deny('INVALID_CONFIG')
        Object.assign(next,{[field]:Number(value)})
      }else if(['postTest','required','requireTest','duringRun','optionalHooks','orchestrator'].includes(key)){
        if(key==='orchestrator'&&value==='no')delete next.orchestrator
        else if(value==='yes'||Object.hasOwn(next,key))Object.assign(next,{[field]:value==='yes'})
      }else if(!value&&['model','modelDefault','join'].includes(key))delete next[field]
      else if(value||Object.hasOwn(next,key))Object.assign(next,{[field]:value})
    }
    if(n.kind==='Agent'&&n.config.provider!==next.provider){
      if(next.model===n.config.model)delete next.model
      for(const key of ['outputTokens','localSteps','localCheck','localDetail','effort','modelMode'] as const)delete next[key]
    }
    if(n.kind==='Check'&&n.config.mode!==next.mode){
      model.switchMode(g,n,next.mode!)
      next=n.config
    }
  }
  // Rebinding a workspace invalidates all project-local grants. Never bring
  // the old create/remove/move list across, including through JSON editing.
  if(n.kind==='Workspace'&&n.config.dir&&next.dir!==n.config.dir){
    model.changeWorkspace(g,n,next.dir??'')
    delete next.moves;delete next.create;delete next.remove
  }
  n.config=next
  if(n.kind==='Agent')g.edges=g.edges.filter(edge=>
    (owner(edge.from)!==n.id&&owner(edge.to)!==n.id)||compatible(outputPort(g,edge.from),inputPort(g,edge.to)))
}

export async function prices(g:Graph){
  const agents=g.nodes.filter(n=>n.kind==='Agent')
  const rates=agents.map(n=>{
    const r=g.costPlan?.rates.find(r=>r.id===n.id)
    return [n.id,r?.input??10000,r?.output??2000,r?r.inputRate/1000:'',r?r.outputRate/1000:''].join(',')
  })
  const quote=g.costPlan&&await costDecision(g.costPlan,g.nodes)
  const cost=quote?.valid?quote.forecasts.reduce((sum,n)=>sum+n,0):undefined
  return {title:'역할별 비용 계획',text:[
    '모델 ID가 지정된 역할별로 한 줄씩 입력합니다. 유료 API는 양쪽 단가와 출력 상한 256~4096토큰이 필요합니다.',
    '역할 ID, 예상 입력 토큰, 예상 출력 토큰, 입력 단가, 출력 단가',
    '단가는 백만 토큰당 USD입니다. 소수 셋째 자리까지 입력하세요.',
    cost!==undefined?'현재 호출당 합계  $'+cost/1e9:'',
    ...agents.map(n=>n.id+'  '+n.config.provider+' / '+(n.config.model||'ID 미지정')),
  ].join('\n'),fields:[f('limit','총 한도 USD',g.costPlan?g.costPlan.limit/1e9:''),group('rates','예상량과 단가',rates)],
    actions:[b('setPrices','비용 계획 반영'),...(g.costPlan?[b('clearPrices','비용 계획 해제','작업 초안에서 비용 제한을 해제할까요?')]:[]),back]}
}
export async function budget(g:Graph,v:Values){
  function scaled(s:string,places:number){
    if(!new RegExp('^\\d+(?:\\.\\d{1,'+places+'})?$').test(s))deny('INVALID_COST')
    return Math.round(Number(s)*10**places)
  }
  const rates=lines(v.rates).map(row=>{
    const [id,input,output,inPrice,outPrice,...rest]=row.split(',').map(s=>s.trim())
    const c=g.nodes.find(n=>n.id===id&&n.kind==='Agent')?.config
    if(rest.length||!c?.provider||!c?.model)deny('INVALID_COST')
    return {id,provider:c.provider,model:c.model,input:Number(input),output:Number(output),
      inputRate:scaled(inPrice,3),outputRate:scaled(outPrice,3)}
  })
  const plan={rates,limit:scaled(v.limit,9)}
  if(!(await costDecision(plan,g.nodes)).matches)deny('INVALID_COST')
  g.costPlan=plan
}

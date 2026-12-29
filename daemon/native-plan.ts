// The native form never receives a runnable request or an approval key.
// Drafts live in one PC window; confirmation reuses the real canvas planner.
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import {m6,m7,m9,milestone} from './rust-host.ts'
import { clean, id, isPaid, looksSecret, Problem, type Run } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import { forecast, type Rate } from '../web/cost-policy.js'
import { directEnabled, directProfile } from './direct-api.ts'
import type { paymentPreview } from './canvas-consent.ts'
import { unavailableApi, type NativeApi } from './native-api.ts'
import { flowInput, flowRun, graphSchema, type FlowInput } from '../shared/flow.ts'
import { analyze, defaultOllamaModel, template, testRunner, type Graph, type Node } from '../web/graph.js'
import { features } from './edition.ts'
import type { Engine } from './engine.ts'
import { getFlow, type FlowMeta } from './flow-library.ts'
import { launchCanvas, planCanvas, type CanvasPlan } from './flow-plan.ts'
import type { Button, Field, Panel } from './native-panel.ts'
import { indexProject } from './project-index.ts'
import { requiresLocalInference } from './provider-policy.ts'
import { diagnostics, isLocal } from './providers.ts'
import { scanResources } from './resources.ts'
import { ensure, errorCode } from './team-plan.ts'
import { withPcCanvasRoles } from './workflow-tty.ts'

type Values = Record<string,string>
type Choice = { value: string; label: string }
const choices = (rows: string[][]):Choice[] => rows.map(([value,label]) => ({value,label}))
const templates = choices([
  ['three-providers','세 AI 협업 · 계획 → 구현 → 테스트 → 리뷰'],
  ['plan-and-code','계획 + 구현 · 기존 테스트 사용'],
  ['fix-and-test','구현과 테스트 병렬 작성'],
  ['codex-ollama','Codex + Ollama 협업'],
  ['local-to-review','읽기 전용 · 로컬 리뷰'],
])
const providers = choices([['codex','Codex'],['claude','Claude Code'],['ollama','Ollama'],['gemini','Gemini CLI'],['lmstudio','LM Studio']])
const field = (key:string,label:string,value='',options:Partial<Field>={}):Field => ({key,label,value,...options})
const button = (id:string,label:string,confirm?:string):Button => ({id:'plan.'+id,label,...(confirm?{confirm}:{})})
const lines = (s='') => s.split(/\r?\n/).map(x=>x.trim()).filter(Boolean)
const paths = (s:string) => lines(s).map(x=>x.replaceAll('\\','/'))
const show = (list?:string[]) => list?.length ? list.join(' · ') : '없음'
const initial = ():Values => ({dir:'',goal:'',files:'',tests:'',recipe:'three-providers',local:'no',base:'current',calls:'12',seconds:'480',parallel:'4'})
const entry = button('back','폴더와 파일')
const preview = button('preview','전송 계획 확인')
const configure = button('roles','역할과 모델')
const saved = button('saved','저장본 열기')
const ttyModes = choices([['auto','자동 실행'],['direct','직접 CLI 참여']])
const actors = (g:Graph) => g.nodes.filter(n=>n.kind==='Agent')
const questionNodes = (g:Graph) => g.nodes.filter(n=>n.kind==='Human' && !n.config.duringRun)
const size = (s:string) => Buffer.byteLength(s,'utf8')
const usd=(value:number)=>'$'+(value/1e9).toFixed(9)
const price=(r:Rate)=>[
  r.id+' · '+r.provider+' / '+r.model+' · '+usd(forecast(r)),
  '예상 입력 '+r.input+' · '+(isPaid(r.provider)?'출력 상한 ':'예상 출력 ')+r.output+' 토큰',
  '100만 토큰당 입력 $'+(r.inputRate/1000)+' · 출력 $'+(r.outputRate/1000),
].join('\n')
const paidNote='입력한 단가와 예상량에 따른 예산입니다. 실제 청구액은 더 클 수 있고 전송 후 중단해도 과금될 수 있습니다.'
type Disclosure=ReturnType<typeof paymentPreview>
type Charge={
  runId:string;stateVersion:number;toolId:string;fingerprint:string;binding:string;expires:number
  digest:string;pages:string[];page:number;label:string;rights:string
}
const runButton={id:'run',label:'실행으로'}
function splitReview(text:string){
  const pages:string[]=[]
  for(let offset=0;offset<text.length;){
    let end=Math.min(offset+42000,text.length)
    if(end<text.length&&/[\ud800-\udbff]/.test(text[end-1]))end--
    pages.push(text.slice(offset,end))
    offset=end
  }
  return pages
}

function summary(plan:CanvasPlan, direct:string[]) {
  const s=plan.summary, g=plan.input.graph!, ops=s.operations
  const rows=[
    g.name+'   ·   '+s.scope+(s.localOnly?'   ·   로컬 전용':'   ·   원격 제공자 사용 가능'),
    s.dir+'   ·   '+plan.input.base,
    '요청  '+s.goal,
    '허용 파일  '+show(plan.input.files),
    '검사  '+show(plan.input.tests.map(path=>path+' ('+testRunner(path)+')')),
    '생성  '+show(ops.create)+'   /   삭제  '+show(ops.remove)+'   /   이동  '+show(ops.moves.map(m=>m.from+' → '+m.to)),
    '호출 예정 '+s.plannedCalls+' / 한도 '+s.maxCalls+'   ·   동시 '+s.maxParallel+'   ·   제한 '+s.timeoutSec+'초',
    '검토와 적용  '+(g.scope==='applicable'?'선택한 변경만 별도 승인 · 적용 후 검사 '+
      (g.nodes.find(n=>n.kind==='Apply')?.config.postTest?'사용':'사용 안 함'):'원본 변경 없음'),
    '실행 순서  '+s.layers.map(layer=>layer.join(' + ')).join(' → '),
    '직접 CLI  '+show(direct)+'   ·   직접 참여 역할은 연결과 수동 제출을 기다립니다.',
    ...(g.costPlan?['실행 비용 한도  '+usd(g.costPlan.limit),
      ...g.costPlan.rates.map(price),paidNote]:[]),
    ...(s.roles.some(r=>isPaid(r.provider))?[
      '유료 API는 이 계획에 동의한 뒤에도 매 호출마다 실제 본문과 요금을 별도로 승인해야 전송됩니다.',
    ]:[]),
    ...(plan.input.rerun?[
      '기준 실행  '+plan.input.rerun.parentId+'   ·   '+(plan.input.rerun.intent==='replace'?'대체 실행 · 시작 시 기존 검토를 닫습니다.':'독립 비교 · 기존 검토 유지'),
      '선택한 노드  '+show(plan.input.rerun.from),
      '다시 요청  '+show(s.rerun)+'   /   재사용  '+show(s.reuse),
      '검사 근거 재사용  '+show(s.reusedCandidateIds),
    ]:[]),
    s.transfer,
    ...Object.entries(s.answers??{}).map(([id,answer])=>id+' 응답  '+answer),
  ]
  for(const r of s.roles){
    const choice=plan.choices[r.id]
    rows.push('', '['+r.id+'] '+r.nodeRole+'   ·   '+r.provider+' / '+(r.model??'기본 모델')+
      '   ·   '+(isLocal(r.provider)?'로컬':'외부 전송')+'   ·   '+(direct.includes(r.id)?'직접 CLI':'자동')+
      (r.required?'   ·   필수':'   ·   선택'))
    if(r.reason){rows.push('호출 제외  '+r.reason);continue}
    rows.push('수신 경로  '+show(r.files),'쓰기 후보  '+show(r.writePaths),
      '승인된 프로필  '+(r.profile??'기본')+'   ·   버전 '+(r.version??'확인 불가'),
      '연결  '+show(g.edges.filter(e=>e.to.startsWith(r.id+'.')).map(e=>e.from+' → '+e.to)),
      '스킬  '+show(r.skills),'훅  '+show(r.hookDetails.map(h=>h.name+' / '+h.event+' / '+h.policy+' / '+h.source)),
      '지시  '+(r.instruction||'기본'),'컨텍스트  '+(r.context||'없음'))
    for(const m of r.memories)rows.push('기억  '+m.id+'   '+m.text)
    if(choice?.resources.instructions)rows.push('스킬 본문 (자료)  '+JSON.stringify(choice.resources.instructions))
  }
  rows.push('','기준  '+s.baseHash,'승인할 계획  '+s.planHash)
  return rows.join('\n')
}

export class NativePlan {
  private engine: Engine
  private api:NativeApi
  private charge?:Charge
  private base=initial()
  private graph?:Graph
  private source?:{flowId:string;version:number}
  private rerun?:FlowInput['rerun']
  private questionPage=0
  private editor=false
  private interactive=new Set<string>()
  private active?:Node
  private allowed?:Panel
  private pending?:{body:FlowInput;hash:string;roles:string[];key:string;expires:number;pages:string[];page:number}
  private revision=0
  private busy=false
  private fileRows:string[]=[]
  private search={filter:'',scope:''}
  constructor(engine:Engine,api:NativeApi=unavailableApi){this.engine=engine;this.api=api}

  fromProject(dir:string,files:string[]):Panel{
    ensure(!this.busy,'NATIVE_BUSY')
    this.cancel()
    this.forked=false
    this.source=undefined
    this.active=undefined
    this.graph=undefined
    this.answers=Object.create(null)
    this.interactive.clear()
    this.search={filter:'',scope:''}
    const rows=[...new Set(files)]
    this.base={...initial(),dir,files:rows.filter(f=>!testRunner(f)).join('\n'),tests:rows.filter(f=>testRunner(f)).join('\n')}
    return this.allowed=this.home()
  }

  // The editor owns only a draft. All execution, including comparison
  // reruns, goes through the same disclosure and one-use launch contract.
  fromGraph(graph:Graph,rerun?:FlowInput['rerun'],source?:{flowId:string;version:number}):Panel{
    ensure(!this.busy,'NATIVE_BUSY')
    this.cancel()
    this.graph=structuredClone(graphSchema.parse(graph))
    this.source=source?{...source}:undefined
    this.rerun=structuredClone(rerun)
    this.forked=!source
    this.editor=true
    this.active=undefined
    this.interactive.clear()
    this.answers=Object.create(null)
    return this.allowed=this.roles(rerun?'부분 재실행 · '+(rerun.intent==='replace'?'기존 검토 대체':'독립 비교')+' · '+show(rerun.from):'캔버스 초안 · 실행용 사본')
  }

  cancel(){
    this.revision++
    this.charge=undefined
    this.rerun=undefined
    this.questionPage=0
    this.editor=false
    this.pending=undefined
    this.allowed=undefined
  }
  private home(text=''):Panel{
    const b=this.base
    return {title:'새 워크플로우 · 작업 범위',text:text||[
      ...(m9?['작업 사본에서 실행하고 검토한 변경만 승인 후 원본 프로젝트에 적용합니다.']:
        m6?[m7?milestone+'  ·  아래 폴더 안의 프로젝트 사본에 승인한 변경을 적용합니다.':'M6  ·  다음 폴더 안의 프로젝트 사본을 선택하세요. 원본 적용은 잠겨 있습니다.',process.env.DAYDREAM_M6_ROOT??'']:[]),
      '폴더를 선택하고 파일과 테스트를 프로젝트 상대 경로로 한 줄에 하나씩 지정하세요.',
      '파일 찾기로 목록에서 추가할 수 있습니다. 작성 워크플로우에는 기존 테스트가 필요합니다.',
      '역할과 모델에서 AI, 직접 CLI 참여, 스킬·훅 및 컨텍스트를 선택합니다. 최종 확인 전에는 모델을 호출하지 않습니다.',
      '템플릿·폴더·로컬 제한을 바꾸면 역할별 설정과 직접 참여 선택을 초기화합니다.',
    ].join('\n'),fields:[
      field('dir','작업 폴더',b.dir,{browse:'folder'}),field('recipe','템플릿',b.recipe,{choices:templates}),
      field('goal','요청',b.goal,{multiline:true}),field('files','허용 파일',b.files,{multiline:true}),
      field('tests','기존 테스트',b.tests,{multiline:true}),
      field('local','전송 범위',b.local,{choices:choices([['no','역할별 제공자'],['yes','로컬 모델만']])}),
      field('base','기준',b.base,{choices:choices([['current','현재 파일'],['commit','Git HEAD'],['selected','선택한 저장본']])}),
      field('calls','최대 호출 (1~40)',b.calls),field('seconds','제한 초 (1~600)',b.seconds),
      field('parallel','동시 실행 (1~8)',b.parallel),
    ],actions:[button('files','파일 찾기'),configure,preview,saved]}
  }
  private async files():Promise<Panel>{
    const {index,truncated}=await indexProject(this.engine.home,{dir:this.base.dir,scope:this.search.scope})
    const all=index.rows.filter(r=>r.path.toLowerCase().includes(this.search.filter.toLowerCase()))
    const list:Choice[]=[]
    let bytes=0
    for(const {path} of all){
      if(list.length===300 || (bytes+=size(path)+48)>60000)break
      list.push({value:String(list.length),label:path})
    }
    this.fileRows=list.map(r=>r.label)
    return {title:'허용 파일 찾기',text:index.root+'\n이름만 검색합니다. 테스트 파일은 이름에 따라 자동 분류합니다.\n'+
      list.length+' / '+all.length+'개'+(truncated||list.length<all.length?' · 일부 결과만 표시합니다. 범위를 좁히세요.':''),
      fields:[field('scope','하위 폴더',this.search.scope),field('filter','이름 필터',this.search.filter),
        ...(list.length?[field('file','추가할 경로','0',{choices:list})]:[]),
        field('files','허용 파일',this.base.files,{multiline:true}),field('tests','기존 테스트',this.base.tests,{multiline:true})],
      actions:[button('search','검색'),...(list.length?[button('add','선택 추가')]:[]),entry]}
  }
  private graphFromDraft(){
    const b=this.base, dir=b.dir.trim()
    ensure(isAbsolute(dir),'PATH_UNAVAILABLE')
    const g=template(b.recipe,{dir,goal:b.goal.trim(),files:paths(b.files),tests:paths(b.tests)})
    const workspace=g.nodes.find(n=>n.kind==='Workspace')!
    workspace.config.base=b.base as Graph['nodes'][number]['config']['base']
    g.maxCalls=Number(b.calls);g.timeoutSec=Number(b.seconds);g.maxParallel=Number(b.parallel)
    g.localOnly ||= b.local==='yes'
    for(const n of actors(g)){
      const old=this.graph?.nodes.find(p=>p.id===n.id)
      if(old)n.config=structuredClone(old.config)
      else if(g.localOnly)Object.assign(n.config,{provider:'ollama',model:defaultOllamaModel})
    }
    this.graph=g
  }
  private library():Panel{
    const store=this.engine.store
    const list=store.keys('flow-head').map(id=>store.read<FlowMeta>('flow-head',id))
      .sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)).slice(0,100)
      .map(f=>({value:f.id,label:f.name+' · v'+f.version+' · '+f.id.slice(0,8)}))
    return {title:'저장한 워크플로우',text:list.length?'최근 100개 저장본 중 하나를 선택하세요. 직접 참여 여부는 이번 실행에만 적용됩니다.':'저장된 워크플로우가 없습니다.',
      fields:list.length?[field('flow','저장본',list[0].value,{choices:list})]:[],
      actions:[...(list.length?[button('load','저장본 선택')]:[]),entry]}
  }
  private roles(text=''):Panel{
    const g=this.graph!, list=actors(g)
    const description=list.map(n=>n.label+' · '+n.id+'   /   '+n.config.provider+' · '+(n.config.model||'기본')+
      (this.interactive.has(n.id)?' · 직접 CLI':' · 자동')).join('\n')
    const fields:Field[]=list.length?[field('role','역할 선택',this.active?.id??list[0].id,{
      choices:list.map(n=>({value:n.id,label:n.label+' · '+n.id}))})]:[]
    const questions=questionNodes(g)
    const visible=questions.slice(this.questionPage*9,this.questionPage*9+9)
    visible.forEach((n,i)=>{
      const options=n.config.choices??[]
      fields.push(field('q'+i,'질문 '+(i+1)+' · '+n.id,this.answers[n.id]??'',
        options.length?{choices:[{value:'',label:'선택하세요'},...options.map(value=>({value,label:value}))]}:{}))
    })
    return {title:g.name+(this.source?' · 저장본 v'+this.source.version:' · 역할 구성'),
      text:[text,g.nodes.find(n=>n.kind==='Workspace')?.config.dir,g.localOnly?'로컬 전용':'역할별 전송',description,
        ...visible.map((n,i)=>'질문 '+(i+1)+' · '+(n.config.question??n.id)),
        '직접 CLI 참여는 Codex, Claude Code, 검증된 Ollama 모델만 지원합니다.',
        this.source?'저장본의 AI를 바꾸려면 이번 실행용 사본으로 전환하세요.':'역할을 선택하고 설정에서 모델·지시·직접 참여를 변경하세요.'].filter(Boolean).join('\n'),
      fields,actions:[...(list.length?[button('edit','역할 설정')]:[]),preview,
        ...(this.questionPage?[button('previousQuestions','이전 질문')]:[]),
        ...(questions.length>(this.questionPage+1)*9?[button('nextQuestions','다음 질문')]:[]),
        ...(this.source?[button('fork','사본으로 전환')]:[]),
        ...(this.editor?[{id:'canvas.home',label:'편집기로 돌아가기'}]:[entry,saved])]}
  }
  private answers:Values=Object.create(null)
  private mode='auto'
  private roleForm(text='',models:string[]=[]):Panel{
    const n=this.active!, c=n.config, locked=!!this.source
    const available=providers.filter(p=>!this.graph!.localOnly||['ollama','lmstudio'].includes(p.value))
    const choices=!c.provider||available.some(p=>p.value===c.provider)?available:[...available,{value:c.provider,label:c.provider}]
    const menu=models.filter(m=>m&&size(m)<=256&&!looksSecret(m)).slice(0,120)
    const fields=[field('mode','참여 방식',this.mode,{choices:ttyModes})]
    if(!locked)fields.push(
      field('provider','제공자',c.provider??choices[0].value,{choices}),field('model','모델 ID',c.model),
      ...(menu.length?[field('found','조회된 모델','',{choices:[{value:'',label:'ID 입력값 유지'},...menu.map(value=>({value,label:value}))]})]:[]),
      field('skills','스킬 이름 또는 ID',(c.skills??[]).join('\n'),{multiline:true}),
      field('hooks','훅 이름 또는 ID',(c.hooks??[]).join('\n'),{multiline:true}),
      field('context','추가 컨텍스트',c.context,{multiline:true}),
      field('instruction','역할 지시',c.instruction,{multiline:true}))
    return {title:n.label+' · '+n.id,text:[c.provider+' / '+(c.model||'제공자 기본값'),
      locked?'저장본에서는 참여 방식만 바꿀 수 있습니다.':'모델 ID를 지정하거나 연결 확인 후 목록에서 선택하세요. 스킬과 훅은 한 줄에 하나씩 입력합니다.',
      '로컬 모델은 ID가 필요합니다. 설정을 바꿔도 로그인, 설치, 모델 다운로드를 실행하지 않습니다.',text].join('\n'),
      fields,actions:[button('probe','연결·자원 확인'),button('assign','역할에 반영'),button('discard','취소')]}
  }
  private applyRole(v:Values){
    const n=this.active!, c=n.config
    if(!this.source){
      const provider=v.provider as typeof c.provider
      const changed=provider!==c.provider
      let model=v.found||v.model.trim()
      if(changed){
        if(model===c.model||v.found)model=provider==='ollama'?defaultOllamaModel:''
        delete c.effort;delete c.outputTokens;delete c.localSteps;delete c.localCheck;delete c.localDetail
      }
      if(changed||model!==(c.model??''))delete c.modelMode
      if(model)c.model=model
      else delete c.model
      Object.assign(c,{provider,skills:lines(v.skills),hooks:lines(v.hooks),instruction:v.instruction,context:v.context})
    }
    if(v.mode==='direct'){
      ensure(['ollama','codex','claude'].includes(c.provider!)&&!c.outputTokens&&!c.localSteps,'TTY_SELECTION_INVALID')
    }
    this.mode=v.mode
  }
  private async probe():Promise<Panel>{
    const g=this.graph!, c=this.active!.config
    const dir=g.nodes.find(n=>n.kind==='Workspace')?.config.dir
    ensure(dir&&c.provider,'DIRECT_SCOPE_DENIED')
    if(isPaid(c.provider)){
      ensure(!g.localOnly&&directEnabled(c.provider)&&process.env.DAYDREAM_CANVAS_API==='1','DIRECT_SCOPE_DENIED',403)
      const profile=directProfile(c.provider)
      return this.roleForm('PC에 설정된 유료 API 모델입니다. 실제 호출 전에 별도 동의가 필요합니다.\n'+
        (profile.available?'구성 확인 · 인증과 과금은 조회하지 않았습니다.':show(profile.reasons)),profile.models)
    }
    ensure(!g.localOnly||isLocal(c.provider),'LOCAL_ONLY_REQUIRED')
    const [profile]=await diagnostics(c.provider,g.localOnly)
    const scan=await scanResources(dir,c.provider,this.engine.store)
    const rows=[profile.available?'사용 가능 · '+profile.auth:'사용 불가 · '+show(profile.reasons),
      '스킬 '+scan.skills.length,...scan.skills.map(x=>x.name+' / '+x.id+' / '+x.compatibility),
      '훅 '+scan.hooks.length,...scan.hooks.map(x=>x.name+' / '+x.id+' / '+x.policy),...scan.warnings]
    return this.roleForm(rows.join('\n').slice(0,34000),profile.models)
  }
  private async snapshot(body:FlowInput,roles:string[]){
    ensure(!this.engine.stopped && !this.engine.store.recoveryOnly && features.canvas && features.teams &&
      !requiresLocalInference(),'NATIVE_VIEW_DENIED',403)
    for(const n of actors(body.graph)){
      const p=n.config.provider
      if(isPaid(p))ensure(features.pc&&this.api!==unavailableApi&&directEnabled(p)&&
        process.env.DAYDREAM_CANVAS_API==='1'&&!body.graph.localOnly&&!roles.includes(n.id),'DIRECT_SCOPE_DENIED',403)
    }
    const plan=await planCanvas(this.engine,body)
    ensure(!roles.some(role=>plan.summary.reuse.includes(role)),'TTY_REUSED_ROLE')
    if(body.flowId)ensure(getFlow(this.engine.store,body.flowId).version===body.version,'FLOW_VERSION_CHANGED')
    if(plan.input.scope==='applicable')this.engine.writer.registry.check(plan.input.dir)
    const extra=plan.summary.roles.filter(r=>r.nodeRole==='review'&&roles.includes(r.id)).length
    ensure(plan.summary.plannedCalls+extra<=plan.summary.maxCalls,'BUDGET_EXHAUSTED')
    withPcCanvasRoles(plan,roles,()=>{})
    return plan
  }
  private async review(rev:number):Promise<Panel>{
    const g=this.graph!, report=analyze(g)
    if(report.errors.length)return this.roles(report.errors.map(e=>(e.node??'설정')+' · '+e.message).join('\n'))
    const body=structuredClone(flowInput.parse({graph:g,...this.source,...(this.rerun?{rerun:this.rerun}:{}),answers:{...this.answers}}))
    const roles=[...this.interactive].sort()
    const plan=await this.snapshot(body,roles)
    ensure(rev===this.revision,'NATIVE_FORM_EXPIRED')
    const text=summary(plan,roles)
    // Never silently truncate a large skill body or grant consent for an unseen page.
    const pages=splitReview(text)
    this.pending={body,hash:plan.summary.planHash,roles,key:randomUUID(),expires:Date.now()+5*60000,pages,page:0}
    return this.consent(0)
  }
  private consent(delta:number):Panel {
    const p=this.pending
    ensure(p&&p.expires>Date.now()&&p.pages[p.page+delta],'NATIVE_FORM_EXPIRED')
    p.page+=delta
    const more=p.page+1<p.pages.length
    return {title:'전송 전 최종 검토 · '+(p.page+1)+' / '+p.pages.length+' · 5분간 유효',text:p.pages[p.page],
      actions:[...(p.page?[button('prev','이전 내용')]:[]),more?button('next','다음 내용'):
        button('start','전송 동의 후 실행',(p.body.rerun?.intent==='replace'?'기존 실행의 검토를 닫고 대체합니다.\n':'')+
          '표시한 폴더, 파일, 컨텍스트와 각 역할의 제공자에게 전송하는 범위를 확인했습니까?\n'+
          '이 계획을 실행합니다. 코드 적용은 별도 승인이 필요합니다.\n계획 '+p.hash.slice(0,16)),
        button('return','역할로 돌아가기'),this.editor?{id:'canvas.home',label:'편집기로 돌아가기'}:entry]}
  }
  private async launch(rev:number){
    const pending=this.pending
    this.pending=undefined
    ensure(pending&&pending.expires>Date.now()&&pending.page+1===pending.pages.length,'NATIVE_FORM_EXPIRED')
    const {body,hash,roles,key}=pending
    const plan=await this.snapshot(body,roles)
    ensure(this.revision===rev&&pending.expires>Date.now(),'NATIVE_FORM_EXPIRED')
    ensure(plan.summary.planHash===hash,'PLAN_CHANGED')
    const input=flowRun.parse({...body,planHash:hash,allowSend:true})
    const run=withPcCanvasRoles(plan,roles,()=>launchCanvas(this.engine,key,input,plan))
    return {runId:run.id,title:'실행 시작',text:run.id,actions:[]}
  }
  // A workflow plan never authorizes a paid request. Bind the transient
  // review to the daemon's current tool and attempt. Keep its token off
  // the UI wire and read the disclosure again immediately before approval.
  private activeCharge(c:Charge){
    const r=this.engine.store.get(c.runId)
    const t=r.tool
    ensure(features.pc&&!this.engine.stopped&&!this.engine.store.recoveryOnly&&
      !requiresLocalInference(r.input)&&!r.input.localOnly&&!r.input.automation&&
      r.input.recipe==='canvas'&&r.input.graph&&!r.input.graph.localOnly&&
      r.state==='waiting_tool_approval'&&!r.paused&&r.stateVersion===c.stateVersion&&
      t&&t.command[0]==='paid.node'&&t.id===c.toolId&&t.binding===c.binding&&
      t.fingerprint===c.fingerprint&&Date.parse(t.expiresAt)===c.expires&&c.expires>Date.now(),'STALE_DECISION')
    return {r,t}
  }
  private async disclosure(c:Charge){
    this.activeCharge(c)
    const p=await this.api<Disclosure>('/tool-requests/'+c.toolId+'/paid-preview',undefined,'GET','studio')
    const {r,t}=this.activeCharge(c)
    const plan=r.input.graph!.costPlan
    const rate=plan?.rates.find(v=>v.id===p.role)
    const ledger=r.team?.costLedger
    const role=r.team?.roles[p.role]
    ensure(isPaid(p.provider)&&directEnabled(p.provider)&&process.env.DAYDREAM_CANVAS_API==='1'&&
      p.runId===r.id&&id.safeParse(p.token).success&&p.provider===t.command[1]&&p.model===t.command[2]&&
      p.role===t.command[3]&&role&&role.provider===p.provider&&role.model===p.model&&role.attemptId===p.attempt,
      'DIRECT_SCOPE_DENIED',403)
    ensure(rate&&rate.provider===p.provider&&rate.model===p.model&&hashBody(rate)===hashBody(p.rate)&&
      p.estimate===forecast(rate)&&p.limit===plan?.limit&&ledger&&ledger.limit===p.limit&&!ledger.hold&&
      ledger.spent+ledger.reserved<=p.limit&&ledger.entries.some(e=>e.state==='reserved'&&e.role===p.role&&
        e.attempt===p.attempt&&e.reservation===p.estimate),'COST_PLAN_CHANGED')
    return {p,t,ledger}
  }
  async payment(r:Run):Promise<Panel>{
    ensure(!this.busy,'NATIVE_BUSY')
    this.cancel()
    const rev=this.revision,t=r.tool
    ensure(t&&id.safeParse(t.id).success&&t.binding,'STALE_DECISION')
    const c:Charge={runId:r.id,stateVersion:r.stateVersion,toolId:t.id,binding:t.binding,fingerprint:t.fingerprint,
      expires:Date.parse(t.expiresAt),digest:'',pages:[],page:0,label:'',rights:''}
    this.busy=true
    try{
      const {p,ledger}=await this.disclosure(c)
      ensure(this.revision===rev,'NATIVE_FORM_EXPIRED')
      c.digest=hashBody(p)
      c.label=p.role+' · '+p.provider+' / '+p.model+' · 예상 '+usd(p.estimate)
      c.rights='API 키와 자료를 사용할 권한이 있고 표시된 대상 및 연결에 따른 전달을 허용합니다. 모델 학습·증류나 경쟁 모델 개발에 사용하지 않습니다.'+
        (p.provider==='gemini-api'?' Gemini API 전문·업무 목적의 사용 자격이 있습니다.':
          p.provider==='xai-api'?' xAI API의 유효한 이용 계약을 확인했습니다.':'')
      // JSON escaping preserves the exact content without letting a document
      // control text direction in the surrounding confirmation.
      const body=JSON.stringify(p.body,null,2).replace(/\p{Bidi_Control}/gu,ch=>'\\u'+ch.charCodeAt(0).toString(16).padStart(4,'0'))
      c.pages=splitReview([
        '실행  '+r.id+' · 회차 '+p.attempt,'전송 주소  '+p.endpoint,'만료  '+t.expiresAt,
        '권한  '+t.permission,'인자 지문  '+t.argsHash,'정책 지문  '+t.policyVersion,
        price(p.rate),'전체 한도 '+usd(p.limit)+' · 사용 '+usd(ledger.spent)+' · 예약 '+usd(ledger.reserved),
        paidNote,'결과를 전달받을 수 있는 다른 역할  '+show(p.recipients),
        '실제 전송 본문 · 인증 헤더 제외',body,
      ].join('\n'))
      this.charge=c
      return this.allowed=this.payPage(0)
    }finally{this.busy=false}
  }
  private payPage(offset:number):Panel{
    const c=this.charge
    ensure(c&&c.pages[c.page+offset],'NATIVE_FORM_EXPIRED')
    this.activeCharge(c)
    c.page+=offset
    const last=c.page+1===c.pages.length
    const opt=choices([['no','동의하지 않음'],['yes','동의함']])
    return {title:'유료 API · '+(c.page+1)+' / '+c.pages.length,text:[
      c.label,c.pages[c.page],...(last?['자료와 전달 권한  '+c.rights,
        '별도 과금  구독과 별도로 비용이 발생하는 위 본문 1회 전송에 동의합니다.',paidNote]:[]),
    ].join('\n\n'),fields:last?[field('rights','자료와 전달 권한','no',{choices:opt}),field('billing','별도 과금','no',{choices:opt})]:[],
      actions:[...(c.page?[button('payPrev','이전 내용')]:[]),last?
        button('payConfirm','동의 후 1회 전송',c.label+'\n'+c.rights+'\n표시된 본문을 별도 과금으로 한 번 전송할까요?'):
        button('payNext','다음 내용'),button('payDeny','전송 거절','이 유료 API 호출을 거절할까요?'),runButton]}
  }
  private async payDecision(allow:boolean,v:Values,rev:number):Promise<Panel>{
    const c=this.charge
    ensure(c,'NATIVE_FORM_EXPIRED')
    this.charge=undefined
    this.activeCharge(c)
    let accepted={}
    if(allow){
      ensure(c.page+1===c.pages.length&&v.rights==='yes'&&v.billing==='yes','DIRECT_CONSENT_REQUIRED')
      const {p}=await this.disclosure(c)
      ensure(this.revision===rev&&hashBody(p)===c.digest,'STALE_DECISION')
      this.activeCharge(c)
      accepted={acceptedChanges:c.binding,paidConsent:{token:p.token,rights:true,billing:true}}
    }
    await this.api('/tool-requests/'+c.toolId+'/decision',{stateVersion:c.stateVersion,fingerprint:c.fingerprint,
      decision:allow?'allow_once':'deny',...accepted},'POST','studio')
    return {title:allow?'1회 전송 승인':'전송 거절',text:c.label,actions:[],runId:c.runId}
  }
  private async step(a:string,v:Values,rev:number):Promise<Panel>{
    if(a==='payNext'||a==='payPrev')return this.payPage(a==='payNext'?1:-1)
    if(a==='payConfirm'||a==='payDeny')return this.payDecision(a==='payConfirm',v,rev)
    const old=this.allowed!.fields??[]
    if(old.some(f=>f.key==='dir')){
      if(v.recipe!==this.base.recipe||v.local!==this.base.local||v.dir!==this.base.dir){
        this.graph=undefined;this.active=undefined;this.interactive.clear();this.search={filter:'',scope:''}
      }
      this.base=v
      if(a==='files')return this.files()
      if(a!=='saved')this.graphFromDraft()
    } else if(old.some(f=>f.key==='filter')){
      this.base.files=v.files;this.base.tests=v.tests
      this.search={filter:v.filter.trim(),scope:v.scope.trim()}
      if(a==='add'){
        const path=this.fileRows[Number(v.file)]
        ensure(path,'INVALID_SELECTION')
        const key=testRunner(path)?'tests':'files'
        this.base[key]=[...new Set([...paths(this.base[key]),path])].join('\n')
      }
      if(a!=='back')return this.files()
    } else if(old.some(f=>f.key==='q0')){
      questionNodes(this.graph!).slice(this.questionPage*9,this.questionPage*9+9).forEach((n,i)=>{this.answers[n.id]=v['q'+i].trim()})
    }
    switch(a){
      case 'previousQuestions':this.questionPage--;return this.roles()
      case 'nextQuestions':this.questionPage++;return this.roles()
      case 'back':
        this.questionPage=0
        if(this.source||this.forked){this.graph=undefined;this.interactive.clear()}
        this.source=undefined;this.forked=false;this.active=undefined;this.answers=Object.create(null)
        return this.home()
      case 'saved':return this.library()
      case 'load':{
        this.questionPage=0
        const f=getFlow(this.engine.store,v.flow)
        this.source={flowId:f.id,version:f.version}
        this.graph=f.graph;this.interactive.clear();this.active=undefined;this.answers=Object.create(null)
        return this.roles()
      }
      case 'fork':
        this.source=undefined;this.forked=true
        return this.roles('이번 실행에만 변경합니다. 기존 저장본은 그대로 유지합니다.')
      case 'return':case 'roles':case 'discard':return this.roles()
      case 'edit':
        this.active=structuredClone(actors(this.graph!).find(n=>n.id===v.role))
        ensure(this.active,'ROLE_REQUIRED')
        this.mode=this.interactive.has(v.role)?'direct':'auto'
        return this.roleForm()
      case 'probe':case 'assign':
        this.applyRole(v)
        if(a==='probe')return this.probe()
        this.graph!.nodes.find(n=>n.id===this.active!.id)!.config=this.active!.config
        if(v.mode==='direct')this.interactive.add(this.active!.id)
        else this.interactive.delete(this.active!.id)
        return this.roles()
      case 'preview':return this.review(rev)
      case 'next':case 'prev':return this.consent(a==='next'?1:-1)
      case 'start':return this.launch(rev)
      default:throw new Problem(409,'NATIVE_FORM_EXPIRED')
    }
  }
  private forked=false

  async panel(action:string,values:Values):Promise<Panel>{
    ensure(!this.busy,'NATIVE_BUSY')
    if(action==='plan'){
      this.cancel()
      this.forked=false;this.source=undefined;this.active=undefined;this.graph=undefined
      this.answers=Object.create(null);this.interactive.clear()
      return this.allowed=this.home()
    }
    const p=this.allowed
    ensure(p?.actions.some(b=>b.id===action),'NATIVE_FORM_EXPIRED')
    const fields=p!.fields??[]
    ensure(Object.keys(values).every(k=>fields.some(f=>f.key===k)),'INVALID_INPUT')
    const input:Values=Object.create(null)
    for(const f of fields){
      const value=(values[f.key]??f.value).replaceAll('\r\n','\n')
      ensure(value.isWellFormed()&&clean(value)===value&&!looksSecret(value)&&size(value)<=60000,'INVALID_INPUT')
      ensure(!f.choices||f.choices.some(o=>o.value===value),'INVALID_SELECTION')
      input[f.key]=value
    }
    const rev=++this.revision, a=action.slice(5)
    if(!['start','next','prev'].includes(a))this.pending=undefined
    this.busy=true
    try{
      const response=await this.step(a,input,rev)
      ensure(this.revision===rev,'NATIVE_FORM_EXPIRED')
      this.allowed=response.runId?undefined:response
      return response
    }catch(error){
      if(rev!==this.revision)throw error
      const code=error instanceof Error&&error.name==='ZodError'?'INVALID_INPUT':errorCode(error)
      if(a.startsWith('pay')){
        this.charge=undefined
        return this.allowed={title:'유료 요청 다시 확인',text:code+'\n'+
          (code==='DIRECT_CONSENT_REQUIRED'?'자료와 전달 권한, 별도 과금에 각각 동의해야 합니다.':'요청을 자동으로 다시 보내지 않습니다.')+
          '\n실행에서 현재 회차와 전송 상태를 확인하세요.',actions:[runButton]}
      }
      const hints:Record<string,string>={
        PLAN_CHANGED:'파일이나 모델 설정이 바뀌었습니다. 변경된 전송 범위를 다시 확인하세요.',
        FLOW_VERSION_CHANGED:'저장본 열기에서 최신 버전을 다시 선택하세요.',
        TTY_REUSED_ROLE:'재사용하는 역할에는 직접 연결할 수 없습니다. 자동 실행으로 두거나 해당 역할을 다시 실행할 노드에 포함하세요.',
        TTY_SELECTION_INVALID:'직접 참여는 출력 토큰 제한과 로컬 추가 호출을 끈 Codex, Claude Code 또는 Ollama 역할을 선택하세요.',
        BUDGET_EXHAUSTED:'직접 리뷰 뒤에는 독립 검토가 필요합니다. 최대 호출 수를 늘리거나 역할을 줄이세요.',
        LOCAL_ONLY_UNVERIFIED:'검증된 로컬 모델을 선택하세요. 외부 제공자로 자동 전환하지 않습니다.',
        DIRECT_SCOPE_DENIED:'PC의 유료 API 설정과 비용 계획을 확인하세요. 자동화·원격·로컬 전용과 직접 CLI에는 사용할 수 없습니다.',
      }
      const reason='진행할 수 없습니다 · '+code+'\n'+(hints[code]??'폴더와 파일을 확인하거나 역할 설정 → 연결·자원 확인에서 제공자와 모델을 다시 선택하세요.')
      const correction=['start','next','prev'].includes(a)||(a==='preview'&&this.graph&&actors(this.graph).length>0)?this.roles(reason):
        {...p!,text:reason,fields:fields.map(f=>({...f,value:input[f.key]}))}
      return this.allowed=correction
    }finally{this.busy=false}
  }
}

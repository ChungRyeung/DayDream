// One in-memory draft per workbench. Local editing never changes a running
// workflow. Persistence, reusable fragments and executions go through the PC.
import {active,clean,looksSecret,Problem,type Run} from '../shared/contracts.ts'
import {graphSchema} from '../shared/flow.ts'
import {analyze,compatible,ports,template,advancedKinds,kinds,type Graph,type Kind,type Node} from '../web/graph.js'
import {fragmentLabel} from '../web/fragments.js'
import {hashBody} from '../shared/local.ts'
import {graphReport} from './rust-graph.ts'
import type {Engine} from './engine.ts'
import type {NativeApi} from './native-api.ts'
import {deny,type Values,type Panel} from './native-panel.ts'
import {library,saveMenu,type CanvasFile,type Saved} from './native-canvas-library.ts'
import {b,back,f,yn,lines,group,choice,model,swarm,nodeMenu,brief,owner,editFields,applyFields,prices,budget,projectOutput,type Menu} from './native-canvas-fields.ts'
import {teams} from './native-canvas-teams.ts'
import type { StarterProject } from './native-launch.ts'
import {lstatSync,realpathSync,readFileSync} from 'node:fs'
import {join,relative,isAbsolute} from 'node:path'

const templates=['three-providers','fix-and-test','plan-and-code','codex-ollama','gemma-team','local-to-review','best-of-n',
  'branch','retry','repair-team','group-race','merge-plans','merge-reviews','four-providers','five-providers','empty']
const defaults={dir:'',goal:'',files:[],tests:[]}
const allKinds=[...kinds,...advancedKinds]
const link=(n:Node)=>n.id+'.'
const asMenu=(g:Graph)=>nodeMenu(g.nodes)
const list=(ids:string[])=>ids.join(' · ')||'없음'
const validate=(g:Graph)=>{
  if(!graphSchema.safeParse(g).success||new Set(g.nodes.map(n=>n.id)).size!==g.nodes.length||
    Buffer.byteLength(JSON.stringify(g))>960000)deny('INVALID_GRAPH')
}
type Pointer={kind:string;index:number;x:number;y:number;other:number}

export class NativeCanvas {
  private engine:Engine
  private api:NativeApi
  private file:CanvasFile
  private undo:CanvasFile[]=[]
  private redo:CanvasFile[]=[]
  private sizes=new WeakMap<Graph,number>()
  private info?:{pages:string[];page:number;title:string}
  constructor(engine:Engine,api:NativeApi){
    this.engine=engine
    this.api=api
    const graph=template('three-providers',defaults)
    this.file={graph,selected:['input'],dirty:false}
  }
  fromStandalone({dir,draft}:StarterProject):Panel{
    // The launcher supplies a numeric local draft ID, never a filename or
    // an authenticated run. A draft has no approval, graph version or CLI.
    let message='선택한 프로젝트  '+dir
    if(draft){
      try{
        const local=process.env.LOCALAPPDATA
        if(!local||!isAbsolute(local)||!/^\d{1,30}$/.test(draft))throw Error()
        const root=join(local,'DayDream-Drafts')
        const path=join(root,draft+'.json')
        const info=lstatSync(path)
        if(!lstatSync(root).isDirectory()||!info.isFile()||info.isSymbolicLink()||
          info.size>524288||info.nlink!==1||relative(realpathSync.native(path),path))throw Error()
        const graph=graphSchema.parse(JSON.parse(readFileSync(path,'utf8')))
        const workspaces=graph.nodes.filter(n=>n.kind==='Workspace')
        if(workspaces.length!==1||!workspaces[0].config.dir||
           !isAbsolute(workspaces[0].config.dir)||relative(dir,workspaces[0].config.dir))throw Error()
        validate(graph)
        this.file={graph,dirty:true,selected:[workspaces[0].id]}
        return this.home(message+'\n로컬 초안을 불러왔습니다. 저장하거나 실행하기 전에 폴더, 파일과 역할을 확인하세요.')
      }catch{
        message+='\n초안의 파일이나 작업 폴더가 일치하지 않아 기본 구성으로 열었습니다.'
      }
    }
    const graph=template('three-providers',{...defaults,dir})
    this.file={graph,dirty:true,selected:[graph.nodes.find(n=>n.kind==='Workspace')!.id]}
    return this.home(message)
  }
  view(){
    const {graph,selected}=this.file
    return graph.nodes.length?{graph,selected:[...selected]}:undefined
  }
  applySettingDraft(g:Graph,expected:Graph){
    if(this.file.graph!==expected)deny('STALE_GRAPH')
    return {...this.replace(structuredClone(g),'설정을 초안에 반영했습니다. 저장 전에는 실행과 저장본이 유지됩니다.'),canvasDraft:true}
  }
  private load=(g:Graph,source?:Saved,origin?:string)=>{
    validate(g)
    const graph=structuredClone(g)
    this.file={graph,source,origin,selected:graph.nodes.slice(0,1).map(n=>n.id),dirty:false}
    this.undo=[];this.redo=[]
    return this.home(source?'저장본 v'+source.version+' · '+source.flowId:'')
  }
  private replace=(graph:Graph,message='',ids=this.file.selected)=>{
    validate(graph)
    if(hashBody(graph)!==hashBody(this.file.graph)){
      this.undo.push(this.file)
      // Cap both count and aggregate memory for large, text-heavy graphs.
      let remaining=5_000_000
      for(let i=this.undo.length-1;i>=0;i--){
        const draft=this.undo[i].graph
        const size=this.sizes.get(draft)??Buffer.byteLength(JSON.stringify(draft))
        this.sizes.set(draft,size)
        remaining-=size
        if(remaining<0||this.undo.length-i>60){this.undo.splice(0,i+1);break}
      }
      this.redo=[]
      this.file={...this.file,graph,dirty:true}
    }
    this.file.selected=ids.filter(id=>graph.nodes.some(n=>n.id===id))
    return this.home(message)
  }
  private report=(title:string,text:string):Panel=>{
    const pages:string[]=[]
    for(let start=0;start<text.length;){
      let end=Math.min(start+30000,text.length)
      if(/[\uD800-\uDBFF]/.test(text.charAt(end-1)))end--
      if(end===start)end++
      pages.push(text.slice(start,end));start=end
    }
    this.info={title,pages:pages.length?pages:['없음'],page:0}
    return this.page(0)
  }
  private page(offset:number):Panel{
    const r=this.info
    if(!r||!r.pages[r.page+offset])deny()
    r.page+=offset
    return {title:r.title+' · '+(r.page+1)+' / '+r.pages.length,text:r.pages[r.page],
      actions:[...(r.page?[b('prev','이전 쪽')]:[]),...(r.page+1<r.pages.length?[b('next','다음 쪽')]:[]),back]}
  }
  private node(id=this.file.selected[0]){
    const n=this.file.graph.nodes.find(n=>n.id===id)
    if(!n)deny('NODE_REQUIRED')
    return n
  }
  private home(message=''):Panel{
    const {graph:g,selected,dirty,source}=this.file
    const n=g.nodes.find(n=>n.id===selected[0])
    const report=analyze(g)
    const info=report.errors.slice(0,5).map(e=>(e.node?e.node+' · ':'')+e.message)
    return {title:'캔버스 · '+g.name+(source?' v'+source.version:'')+(dirty?'  *':''),
      text:[message,'노드 '+g.nodes.length+'  ·  연결 '+g.edges.length+'  ·  '+model.scopeKO[g.scope],
        '선택 '+selected.length+'개  '+list(selected),n?brief(n):'노드를 추가하거나 선택하세요.',
        report.allowed?'구조 검사 통과 · '+report.calls+'회 예정':'확인할 내용 '+report.errors.length+'건\n'+info.join('\n'),
        'Ctrl+클릭으로 다중 선택합니다. 노드 선택과 연결은 아래 메뉴에서도 가능합니다.'].filter(Boolean).join('\n\n'),
      actions:[...(n?[b('edit','노드 설정')]:[]),b('add','노드 추가'),...(g.nodes.length?[b('wire','포트 연결'),b('select','선택·정렬')]:[]),
        b('options','작업 설정'),b('team','스웜·위임'),b('library','보관함'),b('run','검사·실행')]}
  }
  private wire(from?:Node,to?:Node):Panel{
    const g=this.file.graph
    const sources=g.nodes.filter(n=>ports(n).outputs.length)
    const targets=g.nodes.filter(n=>ports(n).inputs.length)
    const e=g.edges
    const n=from??g.nodes.find(x=>x.id===this.file.selected[0])
    const possible=sources.length&&targets.length
    return {title:'포트 연결 · 출발 → 도착',text:[
      n?brief(n):'노드를 고른 뒤 연결할 포트를 지정하세요.',
      possible?'입력 형식과 비어 있는 포트를 대조합니다.':'출력 노드와 입력 노드가 모두 필요합니다.',
      ...e.map((w,i)=>(i+1)+'. '+w.from+' → '+w.to)].join('\n'),
      fields:[...(possible?[choice('source','출발 노드',nodeMenu(sources),n?.id),
        choice('target','도착 노드',nodeMenu(targets),to?.id??this.file.selected[1]??targets.find(t=>t!==n)?.id)]:[]),
        ...(e.length?[choice('edge','연결 해제 대상',e.map((w,i)=>[String(i),w.from+' → '+w.to]))]:[])],
      actions:[...(possible?[b('ports','호환 포트 선택')]:[]),...(e.length?[b('unlink','선택 연결 해제')]:[]),back]}
  }
  private ports(from:Node,to:Node):Panel{
    const pairs:Menu=[]
    const {edges}=this.file.graph
    for(const out of ports(from).outputs)for(const input of ports(to).inputs){
      const src=link(from)+out.name,dest=link(to)+input.name
      if(from!==to&&compatible(out,input)&&!edges.some(e=>e.to===dest&&(!input.many||e.from===src))){
        pairs.push([src+'>'+dest,out.label+' ('+out.type+') → '+input.label])
      }
    }
    return {title:from.label+' → '+to.label,text:[pairs.length?'형식이 일치하는 포트만 선택할 수 있습니다.':'비어 있는 호환 입력이 없습니다.',brief(from),brief(to)].join('\n\n'),
      fields:pairs.length?[choice('pair','연결할 포트',pairs)]:[],
      actions:[...(pairs.length?[b('connect','연결')]:[]),b('wire','노드 다시 선택'),back]}
  }
  private selection():Panel{
    const {graph:g,selected}=this.file
    return {title:'노드 선택 · 비교와 배치',text:['선택  '+list(selected),'배치와 복제 작업은 초안에만 반영됩니다. Ctrl+Z와 Ctrl+Y로 취소하고 복구할 수 있습니다.',
      ...g.nodes.map(n=>[selected.includes(n.id)?'●':'○',n.id,n.label,n.config.provider].filter(Boolean).join('  '))].join('\n'),
      fields:[choice('node','선택 대상',asMenu(g),selected[0])],actions:[
        b('pick','단독 선택'),b('toggle','선택 추가·제외'),b('all','전체 선택'),b('align','배치·정렬'),
        b('clone','선택 복제'),b('delete','선택 삭제','선택한 노드와 연결을 지울까요?\n'+list(selected)),b('diff','선택 비교'),back]}
  }
  private edit(n:Node):Panel{
    const g=this.file.graph
    if(fragmentLabel(g,n.id))return {title:'고정된 하위 흐름',text:'고정을 해제한 뒤 편집하세요.\n\n'+brief(n),actions:[b('detach','고정 해제'),back]}
    const note=n.kind==='Workspace'?'상대 경로를 한 줄에 하나씩 입력하세요. 폴더 변경 시 기존 파일 작업, 스킬·훅·기억 연결이 초기화됩니다.':
      n.kind==='Agent'?'역할 변경 시 맞지 않는 포트 연결이 사라집니다. 스킬·훅·컨텍스트는 실행 전에도 지정할 수 있습니다.':
      n.kind==='Check'?'통합·비교 방식 전환 시 테스트 담당과 검사 설정이 변경될 수 있습니다.':''
    return {title:'노드 설정 · '+n.id,text:[note,brief(n)].filter(Boolean).join('\n\n'),fields:editFields(g,n),
      actions:[b('update','반영'),b('advanced','고급 설정'),b('wire','포트 연결'),back]}
  }
  private async runs():Promise<Panel>{
    const {graph:g,origin,selected}=this.file
    const r=await graphReport(g)
    const output=selected.length===1&&['Agent','Merge','Check','Apply'].includes(this.node().kind)
    const previous=origin?this.engine.store.get(origin):undefined
    const repeat=previous&&!active.includes(previous.state)&&!previous.collected&&!previous.supersededBy&&!previous.input.automation&&selected.length
    return {title:'검사와 실행 · '+g.name,text:[
      r.allowed?'구조 검사 통과':'실행 전 수정이 필요합니다.',...r.errors.map(e=>[e.node,e.port,e.message].filter(Boolean).join(' · ')),
      '예정 호출 '+r.calls+' / '+g.maxCalls+'  ·  병렬 '+g.maxParallel+'  ·  제한 '+g.timeoutSec+'초',
      '순서  '+r.layers.map(row=>row.join(' + ')).join(' → '),
      ...(output?['선택 출력은 '+selected[0]+' 및 선행 역할만 실행합니다. 적용 노드를 고르지 않으면 원본 변경 권한이 없습니다.']:[]),
      previous?'기준 실행  '+previous.id+' · '+previous.state:'보관함에서 현재 실행을 복사하면 재실행할 수 있습니다.',
      '다시 계산할 시작점  '+list(selected),'독립 비교는 이전 검토를 유지합니다. 대체 실행은 시작하는 시점에 이전 검토를 닫습니다. 실제 재사용 범위는 최종 전송 계획에 표시됩니다.',
    ].join('\n'),actions:[...(r.allowed?[b('full','전체 실행 준비'),
      ...(repeat?[b('compare','독립 비교 준비'),...(!previous.receiptId?[b('replace','대체 실행 준비')]:[])]:[])]:[]),
      ...(output?[b('output','선택 출력 준비')]:[]),...(g.stopAt?[b('release','출력 제한 풀기')]:[]),
      b('validate','서버 검사'),b('options','작업 설정'),back]}
  }
  private transform(kind:string,x=0,y=0):Panel{
    const {selected}=this.file
    if(kind==='undo'||kind==='redo'){
      const [pop,push]=kind==='undo'?[this.undo,this.redo]:[this.redo,this.undo]
      const last=pop.pop()
      if(last){push.push(this.file);this.file=last}
      return this.home()
    }
    const g=structuredClone(this.file.graph)
    if(kind==='align'||kind==='arrange')model.arrange(g)
    else if(kind==='all'||kind==='clear')this.file.selected=kind==='all'?g.nodes.map(n=>n.id):[]
    else if(!selected.length)deny('NODE_REQUIRED')
    else if(kind==='clone'){
      const ids=model.duplicateNodes(g,selected)
      if(!ids?.length)deny('GRAPH_LIMIT')
      return this.replace(g,'복제한 노드끼리의 연결만 유지했습니다.',ids)
    }else if(kind==='delete'){
      for(const id of selected){
        if(fragmentLabel(g,id))deny('PINNED_NODE')
        model.removeNode(g,id)
      }
      if(g.stopAt&&selected.includes(g.stopAt))delete g.stopAt
      return this.replace(g,'',g.nodes.slice(0,1).map(n=>n.id))
    }else{
      const first=this.node()
      for(const n of g.nodes.filter(n=>selected.includes(n.id))){
        if(kind==='move'){n.x+=x;n.y+=y}
        else if(kind==='left')n.x=first.x
        else if(kind==='top')n.y=first.y
        else deny()
      }
    }
    return kind==='all'||kind==='clear'?this.home():this.replace(g)
  }
  private pick(id:string,toggle:boolean){
    this.node(id)
    const ids=this.file.selected
    this.file.selected=toggle?(ids.includes(id)?ids.filter(i=>i!==id):[...ids,id]):[id]
    return this.home()
  }
  private failure(e:unknown):Panel{
    const message=e instanceof Problem?e.message:e instanceof SyntaxError?'JSON 형식을 확인하세요.':
      e instanceof Error&&/^[가-힣]/.test(e.message)&&!looksSecret(e.message)?clean(e.message).slice(0,200):'설정과 연결 범위를 확인하세요.'
    return {title:'캔버스 작업 확인',text:message+'\n초안과 저장 상태를 확인하세요. 요청은 자동 재전송되지 않습니다.',actions:[back,b('library','보관함')]}
  }
  async gesture({kind,index,x,y,other}:Pointer):Promise<Panel>{
    try{
      const node=(i:number)=>this.file.graph.nodes[i]??deny('NODE_REQUIRED')
      if(kind==='pick'||kind==='toggle')return this.pick(node(index).id,kind==='toggle')
      if(kind==='connect')return this.ports(node(index),node(other))
      if(kind==='edit'){this.pick(node(index).id,false);return this.edit(node(index))}
      if(kind==='save')return saveMenu(this.file)
      if(kind==='add')return this.add(x,y)
      if(kind==='move'&&!this.file.selected.includes(node(index).id))this.pick(node(index).id,false)
      return this.transform(kind,x,y)
    }catch(e){return this.failure(e)}
  }
  private add(x=0,y=0):Panel{
    const pos=this.file.graph.nodes.find(n=>n.id===this.file.selected[0])
    return {title:'노드 추가',text:'새 노드를 추가한 뒤 이름과 역할을 지정하고 포트를 연결하세요.',
      fields:[choice('kind','노드 종류',allKinds.map(k=>[k,model.kindsKO[k]+' · '+k]),'Agent'),
        f('x','가로 위치',x||((pos?.x??0)+256)),f('y','세로 위치',y||((pos?.y??0)+175))],actions:[b('insertNode','추가'),back]}
  }
  async panel(action:string,v:Values,current?:Run):Promise<Panel>{
    try{return await this.dispatch(action,v,current)}catch(e){return this.failure(e)}
  }
  private async dispatch(action:string,v:Values,current?:Run):Promise<Panel>{
    if(!action.startsWith('canvas.'))deny()
    const a=action.slice(7)
    const {graph:g,selected:ids,source,origin,dirty}=this.file
    if(a==='home')return this.home()
    if(a==='current'){
      if(!current?.input.graph||current.input.automation||current.input.localInference)deny('NATIVE_NO_RUN')
      return this.load(current.input.graph,undefined,current.id)
    }
    if(a==='next'||a==='prev')return this.page(a==='next'?1:-1)
    if(a==='run')return this.runs()
    if(a==='output'){
      if(ids.length!==1)deny('NODE_REQUIRED')
      const planGraph=projectOutput(g,ids[0])
      validate(planGraph)
      const r=await graphReport(planGraph)
      if(!r.allowed)return this.report('선택 출력 검사',r.errors.map(e=>(e.node??'설정')+' · '+e.message).join('\n'))
      return {title:'선택 출력 준비',text:g.name,actions:[back],planGraph}
    }
    if(['full','compare','replace'].includes(a)){
      if(!(await graphReport(g)).allowed)deny('INVALID_GRAPH')
      const r=origin?this.engine.store.get(origin):undefined
      if(a!=='full'&&(!r||active.includes(r.state)||r.supersededBy||r.collected||!ids.length))deny('STALE_RUN')
      return {title:'실행 준비',text:g.name,actions:[back],planGraph:structuredClone(g),planSource:dirty?undefined:source,
        planRerun:r&&(a==='compare'||a==='replace')?{parentId:r.id,stateVersion:r.stateVersion,from:[...ids],intent:a}:undefined}
    }
    if(a==='validate')return this.report('서버 구조 검사',JSON.stringify(await this.api('/flows/validate',{graph:g}),null,2))
    if(a==='edit')return this.edit(this.node())
    if(a==='add')return this.add()
    if(a==='wire')return this.wire()
    if(a==='ports')return this.ports(this.node(v.source),this.node(v.target))
    if(a==='select')return this.selection()
    if(a==='pick'||a==='toggle')return this.pick(v.node,a==='toggle')
    if(a==='align')return {title:'배치와 정렬',text:'선택한 첫 노드에 맞추거나 전체 흐름을 자동 배치합니다.',
      actions:[b('arrange','전체 자동 배치'),b('left','왼쪽 맞춤'),b('top','위쪽 맞춤'),b('undo','실행 취소'),b('redo','다시 실행'),back]}
    if(['all','arrange','left','top','clone','delete','undo','redo'].includes(a))return this.transform(a)
    if(a==='diff')return this.report('선택한 노드 비교',ids.map(id=>[brief(this.node(id)),JSON.stringify(this.node(id).config,null,2),
      ...g.edges.filter(w=>[owner(w.from),owner(w.to)].includes(id)).map(w=>w.from+' → '+w.to)].join('\n')).join('\n\n─────\n\n'))
    if(a==='advanced')return {title:'고급 설정 · '+this.node().id,text:'선택한 노드의 설정 JSON만 편집합니다. 설정 형식, 권한과 포트는 다시 검증됩니다.',
      fields:[f('json','노드 설정',JSON.stringify(this.node().config,null,2),true)],actions:[b('updateRaw','설정 반영'),back]}
    if(a==='options')return {title:'작업 설정',text:'폴더와 파일은 작업 폴더 노드에서 지정합니다. 적용 범위를 바꾸면 승인 배선도 변경됩니다.',
      fields:[f('name','이름',g.name),choice('scope','범위',Object.entries(model.scopeKO),g.scope),yn('local','로컬 전용',g.localOnly),
        f('calls','호출 한도',g.maxCalls),f('seconds','제한 초',g.timeoutSec),f('parallel','병렬 수',g.maxParallel)],
      actions:[b('setOptions','작업 설정 반영'),b('prices','비용 계획'),b('new','새 캔버스'),back]}
    if(a==='prices')return prices(g)
    if(a==='new')return {title:'템플릿으로 시작',text:'기존 초안이 교체됩니다. 새 흐름에서는 역할과 모델을 확인한 뒤 전송에 동의하세요.',
      fields:[choice('template','시작 구성',[...templates.map((k):[string,string]=>[k,template(k).name]),['swarm','스웜 · 단일 리더'],['nested','스웜 · 팀별 배정']]),
        {...f('dir','작업 폴더'),browse:'folder'},f('goal','요청','',true),group('files','대상 파일'),group('tests','기존 검사 파일')],
      actions:[b('create','새 초안 만들기','저장하지 않은 초안을 교체할까요?'),back]}
    if(a==='create'){
      const config={dir:v.dir.trim(),goal:v.goal,files:lines(v.files),tests:lines(v.tests)}
      return this.load(['swarm','nested'].includes(v.template)?swarm.swarmTemplate(config,v.template==='nested'):template(v.template,config))
    }
    const copy=structuredClone(g)
    switch(a){
      case 'release':delete copy.stopAt;break
      case 'insertNode':{
        if(!allKinds.includes(v.kind as Kind))deny()
        const n=model.insert(copy,v.kind as Kind,{x:Number(v.x),y:Number(v.y)})
        this.replace(copy,'',[n.id])
        return this.edit(n)
      }
      case 'connect':{
        const [from,to]=v.pair.split('>')
        model.connect(copy,from,to)
        return this.replace(copy,from+' → '+to,[owner(to)])
      }
      case 'unlink':{
        if(!/^\d+$/.test(v.edge)||!copy.edges[Number(v.edge)])deny()
        copy.edges.splice(Number(v.edge),1)
        break
      }
      case 'setOptions':
        model.changeScope(copy,v.scope as Graph['scope'],this.undo.at(-1)?.graph)
        Object.assign(copy,{name:v.name.trim(),localOnly:v.local==='yes',maxCalls:Number(v.calls),timeoutSec:Number(v.seconds),maxParallel:Number(v.parallel)})
        break
      case 'setPrices':await budget(copy,v);break
      case 'clearPrices':delete copy.costPlan;break
      case 'updateRaw':case 'update':{
        const n=copy.nodes.find(n=>n.id===ids[0])
        if(!n||fragmentLabel(copy,n.id))deny('PINNED_NODE')
        applyFields(copy,n,v,a==='updateRaw')
        break
      }
      default:{
        const ctx={file:this.file,api:this.api,load:this.load,replace:this.replace,report:this.report}
        if(a.startsWith('team'))return teams(ctx,a,v)
        return library(ctx,a,v,current)
      }
    }
    return this.replace(copy)
  }
}

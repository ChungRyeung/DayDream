// One privileged local window. Only the daemon creates an instance. Forms
// refer to this instance's snapshots, never to an ID supplied as a command.
import { Problem, type Run } from '../shared/contracts.ts'
import { type Engine } from './engine.ts'
import type { NativeTerminal } from './native-terminal.ts'
import { actionOf, button, deny, formFrame, integer, unpack, type Panel, type Values } from './native-panel.ts'
import { NativeStream,type Output } from './native-stream.ts'
import { NativePlan } from './native-plan.ts'
import type { StarterProject } from './native-launch.ts'
import { NativeReview, reviewPages } from './native-review.ts'
import { NativeDesktop, desktopAction } from './native-desktop.ts'
import { resources } from './resource-policy.ts'
import { unavailableApi, type NativeApi } from './native-api.ts'
import { dimensions } from './native-studio.ts'
import { capture, overview, control, controlMenu, type Snapshot } from './native-interact.ts'
import { keyboard, consolePanel, consoleMenu } from './native-input.ts'

function supported(r:Run){
  return !r.collected&&!r.supersededBy&&!r.input.automation&&!r.input.localInference&&
    (!r.sessionState||r.sessionState==='open')
}
export class Workbench {
  private engine:Engine
  private term:NativeTerminal
  private plan:NativePlan
  private review:NativeReview
  private stream:NativeStream
  private desk:NativeDesktop
  private solo=false
  private reading?:{pages:string[];panel:Panel;mode:string}
  private current?:{id:string;attempt:string;role:string}
  private snapshot?:Snapshot
  private panel?:Panel
  private mode=''
  private rev=0
  private operation=0
  private direct?:ReturnType<typeof keyboard>
  private closing=false
  private inFlight=false
  private lastCheck=0
  private nextPoll=0
  private studioHeartbeat=0
  private sampleAt=0
  private sampling=false
  private updateView=''
  constructor(engine:Engine,terminal:NativeTerminal,out:Output,api:NativeApi=unavailableApi){
    this.engine=engine
    this.term=terminal
    this.plan=new NativePlan(engine,api)
    this.review=new NativeReview(engine)
    this.stream=new NativeStream(out)
    this.desk=new NativeDesktop(engine,terminal,api)
  }
  private show(p:Panel,mode:string){
    if(this.closing)return
    const frame=formFrame(++this.rev,p)
    this.panel=p
    this.mode=mode
    if(mode==='resource.home')this.sampleAt=0
    this.operation=0
    this.direct=mode==='studio.direct'?this.desk.studio.key:
      mode==='tty.direct'&&this.snapshot?.session?keyboard(this.snapshot.session,this.term):undefined
    const visual=this.desk.visual(this.rev,p,mode)
    this.stream.out.send(frame)
    if(visual)this.stream.out.send(visual)
  }
  start(project?:StarterProject){
    if(typeof this.engine.store.find==='function')this.stream.out.send(this.desk.prefs())
    if(project){
      this.plan.fromProject(project.dir,[])
      this.show(this.desk.canvas.fromStandalone(project),'canvas.home')
      return
    }
    this.list()
  }
  private list(page=0){
    const all=this.engine.store.list().filter(supported)
    const total=Math.max(1,Math.ceil(all.length/100))
    const index=Math.max(0,Math.min(page,total-1))
    const rows=all.slice(index*100,index*100+100)
    const choices=rows.map(r=>({value:r.id,label:[r.createdAt.slice(0,16).replace('T',' '),r.id.slice(0,8),r.state,
      r.input.goal.replace(/\s+/g,' ').slice(0,55)].join(' · ')}))
    this.show({title:'워크플로우  ·  '+all.length+'건',text:
      '새 작업에서 작업 폴더와 허용 파일을 지정하세요.\n계획을 확인하고 실행한 뒤 왼쪽에서 역할을 선택합니다.\n\n'+
      '진행 중인 작업과 이전 변경 검토 · Undo는 목록에서 엽니다.\n창을 닫아도 실행은 계속됩니다. 입력 중인 CLI는 잠시 보관됩니다.\n\n'+
      rows.map(r=>r.id.slice(0,8)+'  '+r.state+'  '+r.input.dir.slice(0,180)).join('\n'),
      fields:rows.length?[{key:'run',label:'실행  '+(index+1)+' / '+total,choices,value:choices.find(c=>c.value===this.current?.id)?.value??choices[0].value}]:[],
      actions:[button('plan','새 작업'),...(rows.length?[button('open','선택한 실행 열기')]:[]),
        ...(index?[button('list.'+(index-1),'이전 목록')]:[]),...(index+1<total?[button('list.'+(index+1),'다음 목록')]:[]),
        button('list','새로고침'),button('canvas.home','편집 캔버스'),button('desk.home','작업실'),button('desk.palette','검색 · Ctrl+K')]},'list')
  }
  private run(){
    const c=this.current
    if(!c)deny('NATIVE_NO_RUN')
    const run=this.engine.store.get(c.id)
    if(c.attempt!==run.attemptId||!supported(run))deny('STALE_RUN')
    return run
  }
  private open(id:string,selected?:string){
    const r=this.engine.store.get(id)
    if(!supported(r)){
      this.show({title:'이전 실행 · 읽기 전용',text:[r.id,r.state,r.input.dir,r.input.goal,r.supersededBy?'대체 실행  '+r.supersededBy:''].join('\n'),
        actions:[button('list','실행 목록'),button('manage.session','세션 관리'),button('desk.web','웹 버전으로 복귀')]},'history')
      return
    }
    if(this.current?.id!==id||this.current?.attempt!==r.attemptId){
      if(this.current)for(const s of this.term.sessions(this.current.id))this.term.park(s)
      const agents=Object.values(r.team?.roles??{})
      const tty=this.engine.slots.get(id)?.team?.live.tty
      // The store canonicalizes role keys alphabetically. Use the workflow
      // order for queued work and prefer a turn that needs the operator.
      const ordered=r.input.graph?.nodes.filter(n=>n.kind==='Agent').map(n=>n.id)??agents.map(a=>a.id)
      const role=tty?.snapshot(true).turns.find(t=>t.interactive)?.role??
        agents.find(a=>a.state==='question')?.id??agents.find(a=>a.state==='running')?.id??
        ordered.find(id=>agents.some(a=>a.id===id&&tty?.planned(a)))??
        ordered[0]??agents[0]?.id??r.input.graph?.nodes[0]?.id??'single'
      this.current={id,attempt:r.attemptId,role}
      this.stream.reset()
    }
    if(selected&&(r.team?.roles[selected]||r.input.graph?.nodes.some(n=>n.id===selected))){
      this.current.role=selected
      const index=this.stream.nodeIds.indexOf(selected)
      if(index>=0)this.stream.out.send(this.stream.wire.select(index))
    }
    this.refresh('run')
    this.tick(true)
  }
  private refresh(mode:string){
    const s=capture(this.engine,this.run(),this.current!.role,this.term)
    this.snapshot=s
    if(mode==='run')this.show(overview(s),mode)
    return s
  }
  tick(force=false){
    if(this.closing||this.stream.out.busy())return
    const now=Date.now()
    if(this.mode==='resource.home'&&!this.sampling&&now>=this.sampleAt){
      const rev=this.rev
      this.sampleAt=now+2000
      this.sampling=true
      void this.desk.monitor.frame(rev).then(frame=>{
        if(!this.closing&&this.rev===rev&&!this.stream.out.busy())this.stream.out.send(frame)
      }).catch(()=>{}).finally(()=>{this.sampling=false})
    }
    if(this.solo){
      const studio=this.desk.studio
      this.stream.independent(studio.role,studio.sessions())
      if(!this.inFlight&&(this.mode==='studio.direct'||this.panel?.actions.some(b=>b.id==='studio.select'))&&studio.needsRefresh())
        this.show(studio.home(),'studio.home')
      if(this.current)this.term.sessions(this.current.id)
      return
    }
    if(this.studioHeartbeat&&now>=this.studioHeartbeat){
      this.studioHeartbeat=this.desk.studio.sessions().length?now+30000:0
    }
    if(!this.current)return
    if(!force&&now<this.nextPoll)return
    const r=this.run()
    const sessions=this.term.sessions(r.id)
    const slot=this.engine.slots.get(r.id)
    // Completed runs can contain large diffs. Don't deserialize them at
    // the terminal refresh rate. Operator actions always re-read the run.
    this.nextPoll=now+(sessions.length?0:slot?240:1500)
    const stamp=[r.id,this.current.role,this.mode,r.stateVersion,slot?.team?.live.revision,
      slot?.team?.live.tty.version,...sessions.map(s=>s.session+'.'+s.generation)].join('/')
    const waits=resources(this.engine.store).reasons(r.id)
    const reason=waits.get(this.current.role)
    this.stream.display(r,this.current.role,sessions,reason?this.current.role+' 대기  ·  '+reason:
      [r.state,r.phase,this.current.role,'CLI '+sessions.length,waits.size?'대기 '+waits.size:''].filter(Boolean).join('  ·  '),waits)
    if(force||this.inFlight||now-this.lastCheck<500)return
    this.lastCheck=now
    if(this.mode.startsWith('focus.')&&!this.panel?.fields?.length){
      const data=this.desk.focus.live(r,this.current.role)
      if(data&&data.text!==this.panel?.text)this.show(data,this.mode)
    }else if(this.mode==='tty.direct'&&this.snapshot?.session){
      const target=this.snapshot.session
      if(!sessions.some(s=>s.session===target.session&&s.generation===target.generation))this.fail(new Problem(409,'TERMINAL_STALE'))
    }else if(this.mode==='cli'||(this.mode==='run'||this.mode==='control')&&this.updateView!==stamp){
      // Only read-only menus refresh automatically. Never replace a draft,
      // a permission page or a user review with a later approval target.
      this.updateView=stamp
      const next=capture(this.engine,r,this.current.role,this.term)
      const data=this.mode==='cli'?consoleMenu(this.term,next):
        this.mode==='control'?controlMenu(this.engine,next):overview(next)
      if(this.panel?.text!==data.text||this.panel.title!==data.title||
        JSON.stringify(this.panel.actions)!==JSON.stringify(data.actions))this.show(data,this.mode)
      this.snapshot=next
    }
  }
  unavailable(){
    if(!this.current)return
    this.current=undefined
    this.snapshot=undefined
    this.stream.reset()
    if(this.mode==='plan'||this.mode==='list'||this.mode.startsWith('canvas.'))return
    this.fail(new Problem(409,'STALE_RUN'))
  }
  private read(i:number){
    const d=this.reading
    if(!d||!d.pages[i])deny()
    const title=d.panel.title+'  ·  '+(i+1)+' / '+d.pages.length
    if(i===d.pages.length-1)return this.show({...d.panel,title,text:d.pages[i]},d.mode)
    this.show({title,text:d.pages[i],actions:[button('read.'+(i+1),'다음 페이지'),
      ...(i?[button('read.'+(i-1),'이전 페이지')]:[]),button('desk.home','작업실')]},'read')
  }
  private result(p:Panel,a:string){
    if(this.closing)return
    if(p.canvasDraft)a='canvas.home'
    if(p.openRun||p.runId)return this.open((p.openRun??p.runId)!,p.selectRole)
    if(p.planFolder)return this.show(this.plan.fromProject(p.planFolder,p.planFiles??[]),'plan')
    if(p.planGraph)return this.show(this.plan.fromGraph(p.planGraph,p.planRerun,p.planSource),'plan')
    if(a==='desk.save'||a==='desk.reset'||a==='desk.load')this.stream.out.send(this.desk.prefs())
    if(p.text.length>30000){
      this.reading={pages:reviewPages(p.text),panel:p,mode:a}
      return this.read(0)
    }
    this.show(p,a)
  }
  private async dispatch(a:string,v:Values):Promise<void>{
    if(a.startsWith('read.'))return this.read(integer(a.slice(5)))
    this.reading=undefined
    if(a==='desk.jump')return this.dispatch(v.target,{})
    if(a==='desk.found')return this.dispatch('open',{run:v.found})
    this.desk.reset(a)
    if(this.solo!==a.startsWith('studio.')){
      if(this.solo)this.studioHeartbeat=Date.now()+30000
      this.solo=!this.solo
      this.stream.reset()
    }
    if(!a.startsWith('plan.'))this.plan.cancel()
    if(!a.startsWith('review.'))this.review.reset()
    if(desktopAction(a)){
      const p=await this.desk.panel(a,v,this.current?this.run():undefined,this.current?.role)
      return this.result(p,a)
    }
    if(a==='list'||a.startsWith('list.'))return this.list(a==='list'?0:integer(a.slice(5)))
    if(a==='open')return this.open(v.run)
    if(a==='plan.payment'){
      const r=this.run()
      if(this.snapshot?.r.id!==r.id||this.snapshot.r.stateVersion!==r.stateVersion||
         this.current?.role!==this.snapshot.role||r.tool?.command[0]!=='paid.node')deny('STALE_DECISION')
      return this.show(await this.plan.payment(r),'plan')
    }
    if(a==='plan'||a.startsWith('plan.')){
      const p=await this.plan.panel(a,v)
      if(this.closing)return
      if(p.runId)return this.open(p.runId)
      return this.show(p,'plan')
    }
    if(!this.current)deny('NATIVE_NO_RUN')
    const r=this.run()
    if(a==='run'){this.refresh('run');return}
    if(a==='review'||a.startsWith('review.')){
      const p=await this.review.panel(r.id,a,v)
      if(!this.closing)this.show(p,'review')
      return
    }
    const s=a==='control'||a==='cli'?this.refresh(a):this.snapshot
    if(!s||s.r.attemptId!==r.attemptId||s.r.id!==r.id||s.role!==this.current.role)deny()
    const cli=a==='cli'||a.startsWith('tty.')
    if(a==='tty.size'){
      if(!s.session)deny('TERMINAL_STALE')
      this.term.resize(s.session,integer(v.cols),integer(v.rows))
      return this.dispatch('cli',{})
    }
    const p=await (cli?consolePanel(this.engine,this.term,s,a,v):control(this.engine,s,a,v))
    if(this.closing)return
    if(a==='tty.transfer'&&s.session&&p){
      p.fields=dimensions(s.session)
      p.actions.push(button('tty.size','크기 변경'))
    }
    if(p)this.show(p,a)
    else await this.dispatch(cli?'cli':'control',{})
  }
  private fail(error:unknown){
    if(this.solo){this.solo=false;this.stream.reset()}
    const code=error instanceof Problem?error.message:error instanceof Error&&error.name==='ZodError'?'INVALID_INPUT':'NATIVE_ACTION_FAILED'
    const note:Record<string,string>={
      NATIVE_FORM_EXPIRED:'화면이 변경됐습니다. 대상을 다시 선택하세요.',
      NATIVE_PANEL_LIMIT:'화면에 담을 수 있는 항목 수를 넘었습니다. 범위를 줄이거나 웹에서 열어 주세요.',
      DIRECT_CONSENT_REQUIRED:'자료 전달 권한과 별도 과금 동의를 각각 확인하세요. 결제 요청은 보내지 않았습니다.',
      STALE_DECISION:'현재 승인 요청이 바뀌었습니다. 작업 개입에서 다시 확인하세요.',
      OVERLAPPING_WORKSPACE:'작업 폴더가 앱 또는 프로필과 겹칩니다. 별도 프로젝트 폴더를 선택하세요.',
      SELECT_ROLE_FIRST:'드롭다운에서 선택 후 역할 선택을 누르세요.',
      BINARY_FORMAT_DENIED:'원본과 대상의 확장자, 실제 파일 형식과 허용 범위를 확인하세요.',
      NATIVE_NO_RUN:'먼저 실행을 열거나 새 작업을 시작하세요.',
      M6_PROJECT_REQUIRED:'현재 실행기의 전용 projects 폴더 아래에 준비한 프로젝트 사본을 선택하세요.',
      M9_PROJECT_REQUIRED:'프로필과 소유권 폴더를 포함하지 않는 로컬 프로젝트의 실경로를 선택하세요.',
      M6_ORIGINAL_DISABLED:'M6 격리 실행에서는 원본에 변경을 적용할 수 없습니다.',
      M7_PROFILE_PRESERVE:'프로필과 소유권을 확인할 수 없습니다. 프로필과 백업, WAL·SHM 및 ownership을 함께 보존하세요.',
      M7_STORAGE_UNKNOWN:'저장 결과가 불확실합니다. 다시 실행하지 말고 종료 후 복구 화면에서 영수증을 확인하세요.',
      M6_ADMISSION_FAILED:'Rust 실행 엔진에서 슬롯을 확인하지 못해 실행을 중단했습니다.',
      JOB_UNKNOWN:'자식 프로세스 종료를 확인하지 못했습니다. 작업 상태를 확인하기 전에는 다시 실행하지 마세요.',
      RESOURCE_SESSION_LIMIT:'CLI 세션 한도에 도달했습니다. 기존 세션을 종료하거나 자원 정책에서 한도를 조정한 뒤 다시 연결하세요.',
      STALE_RESOURCE_POLICY:'저장된 자원 설정이 달라졌습니다. 자원 현황에서 다시 설정하세요.',
      TERMINAL_STALE:'CLI 입력권 또는 세션이 변경됐습니다. 연결을 확인하고 직접 다시 입력하세요.',
      TTY_IN_USE:'다른 화면이 입력 중입니다. 입력권을 먼저 넘겨 주세요.',
      STALE_RUN:'실행 상태가 바뀌었습니다. 목록에서 다시 선택하세요.',
      INVALID_INPUT:'입력값을 확인하세요. 경로·선택 파일·검사와 필수 항목을 점검하세요.',
    }
    this.show({title:'작업을 확인하세요',text:(note[code]??'실행 상태와 권한을 확인하세요. 불확실한 요청은 다시 전송하기 전에 결과를 확인하세요.')+'\n\n'+code,
      actions:[button('list','실행 목록'),...(this.current?[button('run','실행 현황'),button('cli','참여 CLI'),button('review','검토·영수증')]:[]),button('desk.web','웹으로 복귀')]},'error')
  }
  async receive(packet:string){
    if(this.closing||this.inFlight||this.engine.stopped||this.engine.store.recoveryOnly)deny()
    const [tag,version,...fields]=packet.split('\t')
    if(!['ACT','KEY','PICK','EDIT'].includes(tag)||!this.panel)deny()
    const rev=integer(version)
    this.inFlight=true
    try{
      if(tag==='PICK'){
        if(rev<this.stream.generation)return
        if(rev!==this.stream.generation||fields.length!==1)deny()
        const i=integer(fields[0]),role=this.stream.nodeIds[i]
        if(!role)deny()
        if(this.solo){
          this.stream.out.send(this.stream.wire.select(i))
          return this.show(this.desk.studio.choose(role),'studio.home')
        }
        if(!this.current)deny()
        this.current.role=role
        this.stream.out.send(this.stream.wire.select(i))
        if(this.mode.startsWith('focus.'))return await this.dispatch('focus.home',{})
        if(!desktopAction(this.mode)&&!['review','plan','list','read'].includes(this.mode)){
          const cli=this.mode.startsWith('tty.')||this.mode==='cli'
          const control=this.mode.startsWith('op.')||this.mode==='control'
          await this.dispatch(cli?'cli':control?'control':'run',{})
        }
        return
      }
      if(rev!==this.rev){
        if(tag==='KEY')return
        // A read-only overview can refresh while a button is being clicked.
        if(rev<this.rev&&['run','control','cli','focus.home','focus.tabs'].includes(this.mode)&&fields.length===1&&/^n(?:\d|1[0-4])$/.test(fields[0])){
          await this.dispatch(actionOf(this.panel,fields).action,{})
          return
        }
        deny()
      }
      if(tag==='EDIT'){
        const [kind,i,x,y,j]=fields
        if(!this.mode.startsWith('canvas.')||fields.length!==5||
          !['pick','toggle','move','connect','edit','all','clear','clone','delete','undo','redo','save','add','left','top'].includes(kind)||
          ![x,y].every(n=>/^-?\d{1,6}$/.test(n)))deny()
        this.result(await this.desk.canvas.gesture({kind,index:integer(i),x:Number(x),y:Number(y),other:integer(j)}),'canvas.home')
      }else if(tag==='KEY'){
        if(!this.direct||fields.length!==2||integer(fields[0])!==this.operation+1)deny('TERMINAL_STALE')
        await this.direct(unpack(fields[1],32768))
        this.stream.out.send('ACK\t'+rev+'\t'+(++this.operation)+'\n')
      }else{
        const {action,values}=actionOf(this.panel,fields)
        await this.dispatch(action,values)
        this.tick(true)
      }
    }catch(e){
      if(!this.closing)this.fail(e)
    }finally{this.inFlight=false}
  }
  dispose(){
    this.closing=true
    this.plan.cancel()
    this.review.reset()
    this.desk.focus.dispose()
    this.desk.reset('')
    this.term.dispose()
  }
}

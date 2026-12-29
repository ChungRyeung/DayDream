import {ports} from '../web/graph.js'
import type {Run} from '../shared/contracts.ts'
import {openPcTicket} from '../cli/ui.ts'
import type {Engine} from './engine.ts'
import type {NativeApi} from './native-api.ts'
import type {NativeTerminal} from './native-terminal.ts'
import {button as b,deny,pack,type Panel,type Values} from './native-panel.ts'
import {NativeCanvas} from './native-canvas.ts'
import {NativeFocus} from './native-focus.ts'
import {NativeManage} from './native-manage.ts'
import {NativeFiles} from './native-files.ts'
import {NativeConnections} from './native-connections.ts'
import {NativeStudio} from './native-studio.ts'
import {NativeResources} from './native-resources.ts'
import {m6,m7,m8,m9,milestone} from './rust-host.ts'
import {automationNote} from './native-cutover.ts'

export type Layout={width:number;split:number;zoom:number;en:boolean;contrast:boolean}
const settings:Layout={width:39,split:41,zoom:100,en:false,contrast:false}
const back=b('desk.home','작업실')
const web=b('desk.web','웹 버전으로 복귀')
const compact=(value:string)=>pack(Array.from(value.replace(/[\p{Cc}\p{Bidi_Control}]/gu,' ')).slice(0,95).join(''))
const modes=['desk.','canvas.','focus.','usage.','manage.','studio.','files.','resource.']
const commands=[
  ['canvas.home','캔버스 · Editor'],['plan','새 작업 · New job'],['focus.home','집중 · Focus'],
  ['cli','참여 CLI · Live CLI'],['studio.home','독립 CLI · Solo CLI'],['control','작업 개입 · Control'],
  ['review','승인 · Review / Undo'],['files.home','파일 작업 · Files'],['desk.trees','비공개 작업본 · Worktrees'],
  ['manage.project','프로젝트 · Git'],['manage.session','세션 · Sessions'],['manage.memory','기억 · Memory'],
  ['manage.settings','모델과 설정 · Settings'],['manage.resources','스킬 · Hooks'],['usage.home','사용량 · Usage'],
  ['usage.planning','예산 · Budget'],['manage.bots','개인 봇 · Bots'],['manage.automation','자동화 · Automation'],
  ['resource.home','시스템 자원 · CPU · GPU · Resources'],
  ['manage.remote','기기 · Devices'],['desk.layout','배치 · Layout'],['desk.web','웹으로 복귀 · Web'],
]
const palette=b('desk.palette','명령 · Ctrl+K')
type Named={name:string;layout:Layout}
export const desktopAction=(a:string)=>modes.some(m=>a.startsWith(m))

export class NativeDesktop {
  canvas:NativeCanvas
  focus:NativeFocus
  manage:NativeManage
  studio:NativeStudio
  monitor:NativeResources
  files:NativeFiles
  private connections:NativeConnections
  private term:NativeTerminal
  private engine:Engine
  private api:NativeApi
  private handoff?:{id?:string;until:number;rows:string[]}
  private tree?:{id:string;fingerprint:string}
  constructor(engine:Engine,term:NativeTerminal,api:NativeApi){
    this.engine=engine;this.term=term;this.api=api
    this.canvas=new NativeCanvas(engine,api)
    this.monitor=new NativeResources(engine)
    this.focus=new NativeFocus(engine,api)
    this.manage=new NativeManage(engine,api,this.canvas)
    this.studio=new NativeStudio(term,api)
    this.files=new NativeFiles(api)
    this.connections=new NativeConnections(api)
  }
  layout(){
    const data=this.engine.store.find<Layout>('native-layout','desktop')
    return data&&valid(data)?data:settings
  }
  prefs(){
    const {width,split,zoom,en,contrast}=this.layout()
    return ['LAYOUT',width,split,zoom,+en,+contrast].join('\t')+'\n'
  }
  reset(a:string){
    this.connections.reset(a)
    if(!a.startsWith('resource.'))this.monitor.leave()
    if(a!=='desk.release')this.tree=undefined
    if(!a.startsWith('manage.'))this.manage.reset()
    if(!a.startsWith('files.'))this.files.cancel()
  }
  async panel(a:string,v:Values,r?:Run,role?:string):Promise<Panel>{
    if(m8&&(a==='desk.connect'||a==='desk.share'))return this.connections.panel(a,r,role)
    if(a.startsWith('canvas.'))return this.canvas.panel(a,v,r)
    if(a.startsWith('resource.'))return this.monitor.panel(a,v)
    if(a.startsWith('focus.')||a.startsWith('usage.'))return this.focus.panel(a,v,r,role)
    if(a.startsWith('manage.'))return this.manage.panel(a,v,r)
    if(a.startsWith('studio.'))return this.studio.panel(a,v)
    if(a.startsWith('files.'))return this.files.panel(a,v,r)
    if(m7&&a==='desk.write'){
      const receipt=r?.receiptId?this.engine.writer.receipt(r.receiptId):undefined
      if(receipt&&receipt.runId!==r?.id)deny('RECEIPT_MISMATCH')
      const inventory=this.engine.store.inventory
      const last=receipt?.fileProgress?.at(-1)
      return {title:milestone+'  ·  승인 및 복구',text:[
        r?r.input.dir+'\n실행  '+r.id+'  ·  '+r.state:'현재 선택된 실행이 없습니다.',
        receipt?['영수증  '+receipt.id+'  ·  '+receipt.state,
          '진행  '+receipt.completed+' / '+receipt.total+'  ·  '+receipt.direction,
          '백업  '+(receipt.backupExpiredAt?'만료':receipt.backupHash?'검증 기록 있음':'미확인'),
          last&&[last.path,last.status,last.reason].filter(Boolean).join('  ·  '),
          receipt.problem,receipt.state==='partial'&&'복구 검토에서 디스크 상태를 먼저 확인하세요.'
        ].filter(Boolean).join('\n'):'변경 검토에서 최종 파일 목록과 검사 결과를 확인한 후 직접 승인하세요.',
        inventory?'시작 시 저장소 확인  ·  v'+inventory.schema+'  ·  요청 '+inventory.requests+
          '  ·  영수증 '+inventory.receipts+'  ·  감사 이벤트 '+inventory.events:'새 격리 프로필',
        '데몬을 시작할 수 없으면 종료 상태에서 '+(m9?'DayDream.exe cli native-recovery':'DayDream-'+milestone+'.cmd recovery')+'를 사용하세요.'
      ].join('\n\n'),actions:[
        ...(r?[b('review',receipt?'영수증 · 복구 · Undo':'변경 검토 · 승인'),b('run','실행 현황'),b('cli','참여 CLI')]:[]),
        b('files.home','파일 · 복구'),b('files.backups','백업 목록'),b('files.writes','진행 중인 쓰기'),b('desk.write','새로고침'),back
      ]}
    }
    if(a==='desk.home')return {title:'DayDream  ·  '+milestone+(m6?' Rust':''),text:[
      ...(m9?['실제 프로젝트  ·  승인한 변경은 백업 후 작업 폴더에 적용됩니다.',automationNote]:
        m6?[m7?'격리 프로젝트  ·  검토 후 승인, 백업, 적용 및 Undo 가능':'격리 실행  ·  원본 적용과 Undo는 잠겨 있습니다.','프로젝트 사본의 상위 폴더  '+process.env.DAYDREAM_M6_ROOT,'']:[]),
      r?'현재 실행  '+r.id+'\n'+r.input.dir:'실행 목록에서 워크플로우를 선택하거나 새 작업을 시작하세요.',
      ...(m7&&r?.receiptId?['영수증  '+r.receiptId+'  ·  '+r.receiptState]:[]),
      '편집 캔버스는 별도 초안입니다. 실행 중인 역할과 CLI는 현황에서 다시 볼 수 있습니다.',
      'F6  영역 이동   F7  확대   F8  노드 목록   F9  스웜\nF10  작업 패널   F11  터미널 분리   F12  위에 고정',
      'Alt + 1~7   작업실 · 편집 · 독립 CLI · 사용량 · 집중 · 예산 · 시스템 자원',
      'Ctrl+K   실행 검색 · 질문 · 명령 · 버전 확인\nUse Layout to change navigation language, type size and pane widths.'
    ].join('\n\n'),actions:[b('manage.project','프로젝트 · Git'),b('canvas.home','편집 초안'),
      ...(r?.input.graph?[b('canvas.current','실행 복사','실행 그래프를 편집기에 복사합니다. 열린 초안을 교체할까요?')]:[]),
      m8?b('desk.connect','모바일 · 자동화'):b('manage.session','세션 · 이어쓰기'),m7?b('desk.write','승인 · 파일 · 복구'):b('files.home','파일 · 복구'),palette,b('desk.layout','배치 / Layout'),web]}
    if(a==='desk.palette'||a==='desk.search'||a==='desk.inbox'){
      const query=(v.query??'').trim().toLowerCase()
      const inbox=a==='desk.inbox'
      const items=inbox?await this.api<{runId?:string;name:string;deadline?:string}[]>('/ui/questions').catch(()=>undefined):[]
      const pool=this.engine.store.list().filter(row=>{
        if(inbox)return row.state.startsWith('waiting_')||Object.values(row.team?.roles??{}).some(role=>role.state==='question')
        return !query||[row.id,row.input.dir,row.input.goal,row.state].some(s=>s.toLowerCase().includes(query))
      })
      const jobs=pool.slice(0,300).map(row=>({value:row.id,label:[row.id.slice(0,8),row.state,row.input.goal.replace(/\s+/g,' ').slice(0,56)].join(' · ')}))
      const relevant=commands.filter(([id,label])=>!query||[id,label].join(' ').toLowerCase().includes(query))
      const options=(relevant.length?relevant:commands).map(([value,label])=>({value,label}))
      return {title:inbox?'받은 요청 · Inbox':'명령 및 실행 검색 · Ctrl+K',text:[
        '검색어를 입력한 뒤 검색을 누르세요. 실행 ID와 목표, 경로, 상태, 명령을 찾습니다.',
        '실행 '+pool.length+'건'+(pool.length>300?' · 최근 300건부터 표시':''),
        ...(items?.map(q=>'봇 질문  '+q.name+'  '+(q.runId??'')+'  '+(q.deadline??''))??['봇 질문을 조회할 수 없습니다.']),
        '터미널 입력 중에는 F6으로 빠져나온 뒤 Ctrl+K를 누르세요.'
      ].join('\n'),fields:[{key:'query',label:'검색어 / Search',value:query},
        {key:'target',label:'명령 / Command',choices:options,value:options[0].value},
        ...(jobs.length?[{key:'found',label:'실행 / Run',choices:jobs,value:jobs[0].value}]:[])],
        actions:[b('desk.search','검색'),b('desk.jump','명령 열기'),...(jobs.length?[b('desk.found','실행 열기')]:[]),
          b('desk.inbox','받은 요청'),b('manage.bots','봇 질문 확인'),b('desk.about','버전 / About'),back]}
    }
    if(a==='desk.about'||a==='desk.check'){
      const restricted=r?.input.localOnly||r?.input.localInference||this.canvas.view()?.graph.localOnly
      if(a==='desk.check'&&restricted)deny('LOCAL_ONLY')
      const result=a==='desk.check'?await this.api('/updates/check',{consent:'github-latest-once',localOnly:false},'POST','studio'):undefined
      const health=await this.api<{version:string;features:string[]}>('/health')
      return {title:'DayDream · '+milestone+' Windows x64',text:['데몬  '+health.version,health.features.join(' · '),
        restricted?'로컬 전용 모드에서는 업데이트를 조회하지 않습니다.':'최신 버전은 요청 시에만 GitHub에서 조회합니다. 설치와 교체는 수행하지 않습니다.',
        result?JSON.stringify(result,null,2):''].join('\n\n'),
        actions:[...(!restricted?[b('desk.check','최신 버전 확인','GitHub에 최신 릴리스 정보를 한 번 요청할까요?')]:[]),palette,back]}
    }
    if(a==='desk.trees'){
      const rows=await this.api<{runId:string;stage:string}[]>('/worktrees')
      const choices=rows.slice(0,300).map(row=>({label:row.stage+' · '+row.runId,value:row.runId}))
      return {title:'중단된 비공개 Git 작업본',text:rows.length?JSON.stringify(rows,null,2):'보관 중인 작업본이 없습니다.',
        fields:choices.length?[{key:'tree',label:'작업본',choices,value:choices[0].value}]:[],
        actions:[...(choices.length?[b('desk.tree','해제 미리보기')]:[]),palette,back]}
    }
    if(a==='desk.tree'){
      const plan=await this.api<{fingerprint:string}>('/worktrees/'+v.tree+'/release',{})
      if(!/^[a-f0-9]{64}$/.test(plan.fingerprint))deny()
      this.tree={id:v.tree,fingerprint:plan.fingerprint}
      return {title:'작업본 해제 검토',text:JSON.stringify(plan,null,2),
        actions:[b('desk.release','작업본 해제','검토한 작업본을 해제할까요? 이 작업은 취소할 수 없습니다.'),palette]}
    }
    if(a==='desk.release'&&this.tree){
      const {id,fingerprint}=this.tree;this.tree=undefined
      const result=await this.api('/worktrees/'+id+'/release',{confirm:fingerprint})
      return {title:'작업본 처리 결과',text:JSON.stringify(result,null,2),actions:[palette,back]}
    }
    if(['desk.names','desk.store','desk.load','desk.drop'].includes(a)){
      const store=this.engine.store
      const rows=store.find<Named[]>('native-layout','presets')??[]
      const i=rows.findIndex(x=>x.name===v.saved)
      if(a==='desk.store'){
        const name=v.name.trim()
        if(!name||name.length>48||/[\p{Cc}\p{Bidi_Control}]/u.test(name)||rows.some(x=>x.name===name)||rows.length>=9)deny('INVALID_INPUT')
        rows.push({name,layout:this.layout()})
      }
      if(a==='desk.load'||a==='desk.drop'){
        if(i<0||!valid(rows[i].layout))deny()
        if(a==='desk.drop')rows.splice(i,1)
        else store.save('native-layout','desktop',rows[i].layout)
      }
      if(a==='desk.drop'||a==='desk.store')store.save('native-layout','presets',rows)
      const choices=rows.map(x=>({value:x.name,label:x.name}))
      return {title:'배치 보관함 · '+rows.length+' / 9',text:'저장을 마친 현재 배치를 새 이름으로 보관합니다. 기존 배치는 삭제한 뒤 같은 이름으로 다시 저장할 수 있습니다.\n\n'+JSON.stringify(this.layout(),null,2),
        fields:[{key:'name',label:'새 이름',value:''},...(rows.length?[{key:'saved',label:'저장한 배치',choices,value:rows[Math.max(0,Math.min(i,rows.length-1))].name}]:[])],
        actions:[...(rows.length<9?[b('desk.store','이름으로 저장')]:[]),...(rows.length?[b('desk.load','불러오기'),b('desk.drop','삭제','해당 배치만 삭제할까요?')]:[]),b('desk.layout','배치 / Layout'),back]}
    }
    if(a==='desk.layout'||a==='desk.save'||a==='desk.reset'){
      if(a!=='desk.layout'){
        const data=a==='desk.reset'?settings:{width:Number(v.width),split:Number(v.split),zoom:Number(v.zoom),
          en:v.lang==='en',contrast:v.contrast==='yes'}
        if(!valid(data))deny('INVALID_INPUT')
        this.engine.store.save('native-layout','desktop',data)
      }
      const d=this.layout()
      return {title:'레이아웃 · Layout',text:'Alt+1 Home   2 Editor   3 CLI   4 Usage   5 Focus   6 Budget\nF6 Focus   F7 Solo   F8 Nodes   F9 Swarm   F10 Inspector   F11 Float   F12 Pin\n\n새 작업 → 역할과 모델 → 전송 계획 확인 → 실행\nNew job → Roles → Review transfers → Run\n\nEdit · Drag to move. Drag from the right port to another node. Ctrl+click to select several. F fits all. Double click to edit. Use the wheel to zoom.\n\n확대 비율은 터미널에 적용됩니다. F2는 왼쪽 화면의 표시 언어를 임시 전환합니다.',
        fields:[{key:'lang',label:'메뉴 / Menu',value:d.en?'en':'ko',choices:[{label:'한국어',value:'ko'},{label:'English',value:'en'}]},
          {key:'width',label:'Panel % 32–56',value:String(d.width)},{key:'split',label:'Split % 28–67',value:String(d.split)},
          {key:'zoom',label:'Zoom % 100–200',value:String(d.zoom)},{key:'contrast',label:'High contrast',value:d.contrast?'yes':'no',
            choices:[{label:'On',value:'yes'},{label:'Off',value:'no'}]}],
        actions:[b('desk.save','저장 / Save'),b('desk.names','배치 보관함'),b('desk.reset','기본 / Reset'),back]}
    }
    if(a==='desk.web'){
      const owned=r?this.term.sessions(r.id):[]
      return {title:'웹 버전으로 복귀',text:'현재 데몬과 실행·영수증을 유지합니다. 참여 CLI는 5분간 보관하고 각 인계 코드를 표시합니다. 웹에서 같은 실행과 역할의 네이티브에서 받기를 선택하세요. 독립 CLI는 보관 후 네이티브에서 다시 열 수 있습니다.\n\n'+
        (r?.id??'선택된 실행 없음')+'\n'+owned.map(t=>t.role).join(' · '),
        actions:[b('desk.go','웹 열기','참여 CLI 입력권을 넘기고 같은 PC의 웹 화면을 열까요?'),back]}
    }
    if(a==='desk.go'){
      const rows=this.handoff&&this.handoff.id===r?.id&&this.handoff.until>Date.now()?this.handoff.rows:[]
      this.handoff={id:r?.id,until:Date.now()+300000,rows}
      let error=''
      try{
        if(r)for(const h of this.term.sessions(r.id)){
          const code=this.term.park(h,'web')
          rows.push(h.role+'  ·  '+code.code+'  ·  '+new Date(code.expires).toLocaleTimeString())
        }
        for(const s of this.studio.sessions()){
          if(s.state==='running')this.term.park(s)
          else if(s.state==='starting')deny('TERMINAL_BUSY')
        }
        const {url}=await this.api<{url:string}>('/ui',{})
        await openPcTicket(url,r?.id)
      }catch{error='창 전환을 완료하지 못했습니다. 세션을 확인하고 DayDream-Web.cmd를 여세요.'}
      return {title:'PC Studio',text:(error||'웹에서 실행을 확인한 뒤 작업실을 닫아도 됩니다.')+'\n'+(r?.id??'')+
        '\n\n'+(rows.length?'참여 CLI 일회용 인계 코드 · 다른 사람과 공유하지 마세요.\n'+rows.join('\n'):''),
        actions:[web,back]}
    }
    deny()
  }
  visual(rev:number,p:Panel,mode:string){
    const f:(string|number)[]=['VIS',rev]
    if(p.qr){
      const n=p.qr.length
      if(!n||n>200||p.qr.some(row=>row.length!==n))deny()
      f.push('qr',n,p.qr.flat().map(x=>x?'1':'0').join(''))
    }else if(p.chart){
      const c=p.chart
      if(!c.rows.length||c.rows.length>64||!c.labels.length||c.labels.length>200) return ''
      f.push(c.kind,compact(c.title),c.labels.length,c.rows.length,...c.labels.map(compact))
      for(const row of c.rows){
        f.push(compact(row.label))
        for(let i=0;i<c.labels.length;i++){
          const v=row.values[i];f.push(!Number.isFinite(v)||v<0?-1:Math.min(100,Math.round(v)))
        }
      }
    }else if(mode.startsWith('canvas.')){
      const d=this.canvas.view()
      if(!d)return ['VIS',rev,'board',pack('Canvas'),0,0].join('\t')+'\n'
      const {nodes,edges,name}=d.graph
      const ids=new Map(nodes.map((n,i)=>[n.id,i]))
      const links=edges.flatMap(e=>{
        const i=ids.get(e.from.split('.')[0]),j=ids.get(e.to.split('.')[0])
        return i===undefined||j===undefined?[]:[[i,j]]
      })
      f.push('board',compact(name),nodes.length,links.length)
      for(const n of nodes){
        const {inputs,outputs}=ports(n)
        f.push(Math.round(n.x),Math.round(n.y),Number(d.selected.includes(n.id)),compact(n.label),compact(n.kind+' · '+(n.config.provider??n.id)),
          compact(inputs.map(t=>t.type).join('/')),compact(outputs.map(t=>t.type).join('/')))
      }
      for(const link of links)f.push(...link)
    }else return ''
    return f.join('\t')+'\n'
  }
}
function valid(d:Layout){
  return [d.split,d.width,d.zoom].every(Number.isInteger)&&d.split>=28&&d.split<=67&&d.width>=32&&d.width<=56&&
    d.zoom>=100&&d.zoom<=200&&typeof d.en==='boolean'&&typeof d.contrast==='boolean'
}

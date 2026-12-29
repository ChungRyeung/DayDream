import type {Engine} from './engine.ts'
import {button as b,deny,pack,type Panel,type Values} from './native-panel.ts'
import {bounds,keys,presets,resources,titles,type Mode,type Limits} from './resource-policy.ts'
import {ruleStats} from './rust-rules.ts'
import {hostStats,m6,m7,m9,milestone,quarantined} from './rust-host.ts'

const home=b('resource.home','자원 현황')
const queue=b('resource.queue','역할 · 대기열')
const modes=b('resource.mode','정책 설정')
const back=b('desk.home','작업실')
const value=(x:number|null,unit:string)=>x==null?'확인 불가':x.toLocaleString('ko-KR')+unit
const mb=(x:number|null)=>value(x,' MiB')
const pct=(x:number|null)=>value(x,'%')
const clean=(s:string)=>pack(Array.from(s.replace(/[\p{Cc}\p{Bidi_Control}]/gu,' ')).slice(0,130).join(''))
const summary=(limits:Limits)=>keys.map(k=>bounds[k][0]+'  '+(limits[k]||'제한 없음')).join('\n')
const tools=b('resource.rules','규칙 비교')
const guide='한도는 새 작업에만 적용합니다. 진행 중인 CLI·모델·검사를 강제로 종료하지 않습니다. 프로젝트 잠금과 기존 제공자 제한은 계속 적용됩니다.'
const metrics='CPU와 GPU는 PC 전체이며 GPU는 가장 바쁜 엔진 기준입니다. 앱 전용 메모리는 데몬·규칙·작업실의 전용 커밋입니다. 참여·독립 CLI 메모리는 별도 집계합니다. VRAM은 대표 어댑터의 전용 사용량과 추정 여유입니다. 모델별 사용량은 알 수 없습니다.'
export class NativeResources{
  private page=0
  private policy:ReturnType<typeof resources>
  private draft?:{revision:number;mode:Mode;limits:Limits}
  constructor(engine:Engine){this.policy=resources(engine.store)}
  leave(){this.draft=undefined}
  async frame(rev:number){
    const m=await this.policy.measure(true)
    const {settings:s,active,waiting}=this.policy.snapshot()
    const count=(name:string)=>active.filter(t=>t.kind===name).length
    const progress=(a:number|null,b=100)=>a===null||!b?-1:Math.min(100,Math.round(a*100/b))
    const cards:[string,string,string,number][]=[
      ['시스템 CPU',pct(m.cpu),'DayDream   '+pct(m.appCpu),progress(m.cpu)],
      ['앱 전용 메모리',mb(m.appMiB),'PC 가용   '+mb(m.availableMiB),progress(m.appMiB,s.limits.private)],
      ['GPU 엔진',pct(m.gpu),'로컬 역할   '+active.filter(t=>t.kind==='agent'&&t.local).length+' / '+s.limits.local,progress(m.gpu)],
      ['전용 VRAM',mb(m.vramMiB),'여유   '+mb(m.vramFreeMiB),progress(m.vramMiB,m.vramMiB!=null&&m.vramFreeMiB!=null?m.vramMiB+m.vramFreeMiB:0)],
      ['CLI 세션',count('session')+' / '+s.limits.sessions,'전용   '+mb(m.cliMiB),progress(count('session'),s.limits.sessions)],
      ['역할 슬롯',count('agent')+' / '+s.limits.agents,'검사   '+count('check')+' / '+s.limits.checks+'    대기   '+waiting.length,progress(count('agent'),s.limits.agents)]
    ]
    const rows=[...waiting,...active].slice(0,16)
    const stats=hostStats()
    const badge=m6?(stats.stopped?'실행 잠금':`${milestone} · 실행 ${stats.running} · 프로세스 ${stats.attached} · `):''
    const fields:(string|number)[]=['VIS',rev,'resources',clean(stats.stopped?badge:badge+titles[s.mode]+'   ·   '+new Date().toLocaleTimeString('ko-KR'))]
    for(const [label,note,info,ratio] of cards)fields.push(clean(label),clean(note),clean(info),ratio)
    fields.push(rows.length)
    for(const t of rows)fields.push(+('ready'!==t.why),clean((t.run.slice(0,8)||'독립')+'   '+t.role),
      clean((t.kind==='session'?'CLI  ':t.kind==='check'?'검사  ':'')+t.provider+'  '+(t.model??'')),clean(t.condition))
    return fields.join('\t')+'\n'
  }
  panel(a:string,v:Values):Panel{
    const policy=this.policy,{settings:s,native,active,waiting}=policy.snapshot()
    if(a==='resource.home')return {title:'시스템 자원  ·  '+titles[s.mode],text:[
      ...(m6?[quarantined()?'종료 미확인, 신규 작업 잠금':m7?milestone+'  ·  Rust 실행 엔진  ·  '+(m9?'원본':'격리 사본')+' 승인 및 복구':'M6  ·  Rust 실행 엔진  ·  원본 적용 잠금']:[]),
      'Alt+7  ·  약 2초마다 갱신합니다. 역할 · 대기열에서 실행과 참여 CLI로 이동할 수 있습니다.',
      guide,metrics,'알 수 없는 값은 추정해 차단하지 않습니다. 정책 수치는 각 역할의 예산이나 원본 변경 권한을 늘리지 않습니다.',
      summary(s.limits)
    ].join('\n\n'),actions:[queue,modes,tools,b('usage.home','사용량 · 비용'),b('run','현재 실행'),b('cli','참여 CLI'),b('studio.home','독립 CLI'),back]}
    if(a==='resource.rules'){
      const stats=ruleStats()
      return {title:'공통 규칙 · 실행 중 누적',text:['슬롯 판단  '+(native===undefined?'아직 요청 없음':native?'Rust 일치':'기존 판단 유지'),
        '일치 / 차이 / 사용 불가   ·   다른 결과와 실패 시 기존 규칙을 유지합니다. 모델 호출과 승인·변경은 재전송하지 않습니다.',
        ...stats.map(t=>t.name+'    '+t.matched+' / '+t.different+' / '+t.fallback)].join('\n\n'),actions:[tools,home,back]}
    }
    if(a==='resource.queue'||a==='resource.prev'||a==='resource.next'){
      const rows=[...waiting,...active]
      const count=Math.max(1,Math.ceil(rows.length/40))
      this.page=Math.min(count-1,Math.max(0,a==='resource.queue'?0:this.page+(a==='resource.next'?1:-1)))
      const part=rows.slice(this.page*40,(this.page+1)*40)
      const choices=part.map(t=>({label:[t.run.slice(0,8)||'독립',t.role,t.provider,t.kind,t.condition].join('  ·  '),value:String(t.id)}))
      return {title:'역할과 대기열  ·  '+waiting.length+'건 대기'+(count>1?'   '+(this.page+1)+' / '+count:''),text:part.length?part.map(t=>[
        t.run.slice(0,8)||'독립',t.role,t.kind,t.provider,t.model,t.condition,Math.floor((Date.now()-t.since)/1000)+'초'].filter(Boolean).join('  ·  ')).join('\n\n'):'실행 중이거나 정책을 기다리는 작업이 없습니다.',
        fields:choices.length?[{key:'id',label:'작업',choices,value:choices[0].value}]:[],
        actions:[...(choices.length?[b('resource.follow','실행과 역할 열기')]:[]),
          ...(this.page?[b('resource.prev','이전')]:[]),...(this.page+1<count?[b('resource.next','다음')]:[]),
          queue,modes,home,b('studio.home','독립 CLI')]}
    }
    if(a==='resource.follow'){
      const t=[...waiting,...active].find(row=>String(row.id)===v.id)
      if(!t)return {title:'대상 작업이 종료됐습니다',text:'목록을 새로 고치세요.',actions:[queue,home]}
      if(t.run.startsWith('bot:'))return {title:'개인 봇',text:t.run.slice(4)+'  ·  '+t.condition,actions:[b('manage.bots','개인 봇 열기'),queue,home]}
      if(!t.run)return {title:t.role,text:t.kind==='session'?'독립 CLI에서 이 역할을 선택하세요.':'독립 검사 슬롯입니다.',actions:[b('studio.home','독립 CLI'),queue,home]}
      return {title:'실행 선택',text:'',actions:[],openRun:t.run,selectRole:t.role}
    }
    if(a==='resource.mode'){
      this.draft=s
      return {title:'자원 정책   ·   '+titles[s.mode],text:guide+'\n\n현재 한도\n'+summary(s.limits),
        fields:[{key:'mode',label:'모드',value:s.mode,choices:Object.entries(titles).map(([value,label])=>({value,label}))}],
        actions:[b('resource.prepare','한도 확인'),home]}
    }
    const d=this.draft
    if(!d||s.revision!==d.revision)deny('STALE_RESOURCE_POLICY')
    if(a==='resource.prepare'){
      if(!Object.hasOwn(titles,v.mode))deny()
      d.mode=v.mode as Mode
      if(d.mode!=='custom')d.limits={...presets[d.mode]}
    }
    if(a==='resource.slots'||a==='resource.pressure'){
      for(const k of a==='resource.slots'?keys.slice(0,6):keys.slice(6)){
        const n=Number(v[k])
        if(!/^\d+$/.test(v[k])||n<bounds[k][1]||n>bounds[k][2])deny('INVALID_INPUT')
        d.limits[k]=n
      }
    }
    if(d.mode==='custom'&&['resource.prepare','resource.slots'].includes(a)){
      const first=a==='resource.prepare'
      return {title:'직접 지정  ·  '+(first?'동시 작업  1/2':'시스템 한도  2/2'),
        text:first?'제공자별 한도는 각 제공자에 따로 적용됩니다. CLI 세션에는 보관 중인 창도 포함합니다.':
        '0은 해당 한도를 사용하지 않습니다. CPU·GPU·앱 전용 메모리가 설정값 이상이거나 가용 RAM·여유 VRAM이 설정값보다 작으면 새 작업을 보류합니다. GPU·VRAM은 로컬 역할에 적용합니다. 측정 불가 항목은 건너뜁니다.',
        fields:(first?keys.slice(0,6):keys.slice(6)).map(k=>({key:k,label:bounds[k][0]+' ('+bounds[k][1]+'–'+bounds[k][2]+')',value:String(d.limits[k])})),
        actions:[first?b('resource.slots','다음'):b('resource.pressure','변경 검토'),modes,home]}
    }
    if(a==='resource.apply'){
      policy.configure(d.revision,d.mode,d.limits)
      this.leave()
      return {title:titles[d.mode]+' 정책 저장 완료',text:guide+'\n\n'+summary(d.limits),actions:[home,queue,modes]}
    }
    return {title:'정책 검토  ·  '+titles[d.mode],text:guide+'\n\n'+summary(d.limits),actions:[
      b('resource.apply','저장 · 적용','이 PC의 새 작업에 설정을 반영하고 대기열을 다시 판단할까요?'),modes,home]}
  }
}

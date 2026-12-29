// The browser and workbench operate on the same redacted dashboard projection.
// Load only pure functions; none of the DOM mount or account polling code runs.
import {createRequire} from 'node:module'
import {type Run} from '../shared/contracts.ts'
import type {Engine} from './engine.ts'
import type {NativeApi} from './native-api.ts'
import {button,deny,type Chart,type Panel,type Values} from './native-panel.ts'
import {LocalActions,desk,field,fmt,idx,lines,open,pick,shorten,usage} from './native-focus-common.ts'
import {type dashboardUsage,type Quota} from './usage-report.ts'
import {callLabel,activitySummary} from '../web/usage-activity.js'
import {activity} from './rust-domain.ts'

type Report=ReturnType<typeof dashboardUsage>
type Row=Report['runs'][number]['rows'][number]&{runId:string}
type Metric='tokens'|'calls'|'cached'|'output'|'cost'
type Stats={calls:number;known:number;tokens?:number;input?:number;output?:number;cached?:number;written?:number;
  hit?:number;cost?:number;reported:number;reportedCalls:number;priced:number;estimate:number;covered:number;reserved:number}
type Connection={provider:string;at:number;status:string;limits?:Quota[];models?:number;gemma?:string}
type Connections=Record<string,Connection>
type Span={start:number;end:number}
const require=createRequire(import.meta.url)
const math:{
  flatten:(r:Report)=>Row[]
  stats:(rows:Row[])=>Stats
  dayKey:(at:number)=>string
  daysEnding:(at:number,n:number)=>string[]
  timeLabel:(at:number)=>string
  modelId:(row:Row)=>string
  money:(value?:number)=>string
  short:(value?:number)=>string|number
  range:(asOf:number,p:string,a?:string,b?:string)=>Span|null
  within:(rows:Row[],r:Span)=>Row[]
  rowValue:(r:Row,k:Metric)=>number|undefined
  quotaReading:(provider:string,minutes:number,rows:Row[],s:{connections:Connections;asOf:number;observations:Connection[]})=>
    Quota&{state:string;source?:string;at?:number}
}=require('../web/usage-math.js')
const {stats,dayKey,daysEnding,timeLabel,modelId,money,short,within,rowValue}=math
const {paceSeries}:{paceSeries:(rows:(Row|Connection)[],min:number,now:number)=>
  {provider:string;points:{elapsed:number;value:number}[]}[]}=require('../web/usage-pace.js')
const planning:{
  modelPerformance:(rows:Row[])=>{provider:string;model?:string;calls:number;success?:number;duration?:number;avgCost?:number}[]
  estimateRoles:(graph:Run['input']['graph'],runs:Run[])=>{id:string;samples:number;provider:string;tokens?:number;price?:number}[]
  calendarTotals:(rows:Row[],now:number,runs:Run[])=>{summary:{name:string;day:Stats;week:Stats;month:Stats}[]}
  quotaSignals:(rows:(Row|Connection)[],accounts:Connections,now:number)=>{provider:string;minutes:number;state:string;eta?:number;pressure:boolean}[]
}=require('../web/usage-planning.js')
const metrics:Record<Metric,string>={tokens:'총 토큰',calls:'호출 수',cached:'캐시 읽기',output:'출력',cost:'비용 ($)'}
const periods:[string,string][]=[['3','3시간'],['24','24시간'],['168','7일'],['840','35일'],['custom','직접 지정']]
const providers=['codex','claude','ollama']
const tabNames:Record<string,string>={pace:'진행률',timeline:'타임라인',matrix:'토큰 매트릭스',heat:'35일 히트맵',telemetry:'텔레메트리',planning:'분석·배정'}
const tab=(name:string)=>button('usage.'+name,tabNames[name])
const time=(at?:number)=>at?new Date(at).toLocaleString('ko-KR'):'—'
const pct=(n?:number)=>n==null?'—':(100*n).toFixed(1)+'%'
const model=(r:Row)=>r.provider+' / '+(r.model||'모델 미보고')
const hour=(n:number)=>String(n).padStart(2,'0')
const value=(n:number|undefined,k:Metric)=>k==='cost'?money(n):String(short(n))
const sum=(s:Stats)=>s.calls+'회 · '+short(s.tokens)+' 토큰 · '+money(s.cost)
const summary=(s:Stats)=>lines(sum(s)+'   /   토큰 보고 '+s.known+'건 · 캐시 적중 '+pct(s.hit),
  '입력 '+short(s.input)+'   출력 '+short(s.output)+'   캐시 읽기 '+short(s.cached)+'   쓰기 '+short(s.written),
  '보고액 '+money(s.reportedCalls?s.reported:undefined)+'   추정액 '+money(s.priced?s.estimate:undefined)+'   가격 미확인 '+(s.calls-s.covered)+'건',
  s.reserved>0&&'미정산 예약 '+money(s.reserved/1e9)+' · 합계에서 제외')
const fresh=()=>({provider:'',model:'',role:'',scope:'all',period:'168',metric:'tokens' as Metric,from:'',to:'',purpose:''})
function groups(rows:Row[],key:(r:Row)=>string){
  const items=new Map<string,Row[]>()
  for(const r of rows){
    const k=key(r),list=items.get(k)??[]
    list.push(r);items.set(k,list)
  }
  return [...items.entries()].map(([key,rows])=>({key,rows,s:stats(rows)}))
}
function normal(values:(number|undefined)[],max:number){
  return values.map(n=>n==null?-1:!max?0:Math.round(100*n/max))
}
function max(values:(number|undefined)[]){return values.reduce<number>((v,n)=>Math.max(v,n??0),0)}

export class NativeUsage extends LocalActions{
  private engine:Engine
  private api:NativeApi
  private filters=fresh()
  private connections:Connections=Object.create(null)
  private observations:Connection[]=[]
  private current?:Run
  private window=300
  constructor(engine:Engine,api:NativeApi){super('usage');this.engine=engine;this.api=api}
  clear(){this.reset();this.observations=[];this.connections=Object.create(null)}
  async panel(a:string,v:Values,r?:Run):Promise<Panel>{
    this.current=r
    if(a==='usage.home'||Object.hasOwn(tabNames,a.slice(6))){
      this.reset()
      return this.draw(a==='usage.home'?'pace':a.slice(6))
    }
    return this.invoke(a,v)
  }
  private configure(view:string,rows:Row[],at:number):Panel {
    const f=this.filters
    const options=(fn:(row:Row)=>string,label=fn):[string,string][]=>[['','전체'],
      ...groups(rows,fn).filter(x=>x.key).map(x=>[x.key,label(x.rows[0])] as [string,string])]
    return {title:'사용량 범위와 지표',text:'시작일과 종료일은 YYYY-MM-DD로 입력하세요. PC의 현지 시각을 사용합니다. 히트맵은 오늘을 포함한 35일을 표시합니다. 진행률의 계정 한도는 모델과 무관합니다.',
      fields:[
        pick('scope','집계 범위',this.current?[['all','전체'],['project','현재 프로젝트'],['run','현재 실행']]:[['all','전체']],f.scope),
        pick('period','기간',periods,f.period),field('from','시작일',f.from||daysEnding(at,7)[0]),field('to','종료일',f.to||dayKey(at)),
        pick('provider','제공자',options(r=>r.provider),f.provider),pick('model','모델',options(modelId,model),f.model),
        pick('role','역할',options(r=>r.role),f.role),
        pick('purpose','종류',[['','전체'],['consult','자문'],['retry','재호출'],['followup','후속 호출'],['role','역할 호출']],f.purpose),
        pick('metric','지표',Object.entries(metrics),f.metric)],
      actions:[this.action('filter','필터 적용',v=>{
        const span=math.range(at,v.period,v.from,v.to)
        if(!span||span.end-span.start>366*86400000+3600000||
          (v.period==='custom'&&[v.from,v.to].some(d=>!/^\d{4}-\d{2}-\d{2}$/.test(d)||dayKey(Date.parse(d+'T00:00:00'))!==d)))deny('INVALID_INPUT')
        this.filters={...f,...v};return this.draw(view)
      }),this.action('reset','초기화',()=>{this.filters=fresh();return this.draw(view)}),tab(view)]}
  }
  private async draw(view:string):Promise<Panel>{
    const report=await this.api<Report>('/usage/dashboard')
    const now=report.asOf,all=math.flatten(report),f=this.filters,current=this.current
    if(!current)f.scope='all'
    const project=f.scope==='project'?new Set(this.engine.store.list().filter(r=>r.input.dir.toLowerCase()===current!.input.dir.toLowerCase()).map(r=>r.id)):null
    const rows=all.filter(r=>(!project||project.has(r.runId))&&(f.scope!=='run'||r.runId===current!.id)&&
      (!f.provider||f.provider===r.provider)&&(!f.model||f.model===modelId(r))&&(!f.role||f.role===r.role)&&
      (!f.purpose||(f.purpose==='retry'?r.retried:f.purpose==='followup'?r.continuation:f.purpose===r.kind)))
    const days=daysEnding(now,35)
    const span=view==='heat'?math.range(now,'custom',days[0],days[34]):math.range(now,f.period,f.from,f.to)
    if(!span)deny('INVALID_INPUT')
    const selected=within(rows,span),k=f.metric
    const counts=await activity(selected)
    const info=lines(timeLabel(span.start)+' – '+timeLabel(span.end-1)+'   '+[f.scope,f.provider,f.role,f.purpose,metrics[k]].filter(Boolean).join(' · '),
      summary(stats(selected)),activitySummary(counts),report.truncated&&'최근 기록 일부만 표시',report.runs.some(r=>r.missing>0)&&'일부 실행에 미보고 호출이 있습니다.',
      !selected.length&&'해당 범위에 기록된 호출이 없습니다.','—  미보고 값은 0으로 환산하지 않습니다.')
    const filters=this.action('settings','범위·필터',()=>this.configure(view,all,now))
    const details=this.action('calls','호출·회차',()=>this.calls(selected,view))
    const others=Object.keys(tabNames).filter(name=>name!==view).map(tab)
    let chart:Chart|undefined,text='',actions=[...others,filters,details,desk]
    const fields=[]
    if(view==='pace'){
      const t=Math.max(now,Date.now()),mins=this.window
      const accounts=[...new Set([...providers,...all.filter(r=>r.limits?.length).map(r=>r.provider)])].filter(p=>!f.provider||f.provider===p)
      const labels=Array.from({length:21},(_,i)=>(i*5)+'%')
      const series=paceSeries([...all,...this.observations],mins,t).filter(s=>accounts.includes(s.provider))
      if(series.length)chart={kind:'line',title:(mins===300?'5시간':'7일')+' · 경과율 대비 사용률',labels,rows:series.slice(0,24).map(s=>{
        const values=labels.map(()=>-1)
        for(const p of s.points)values[Math.max(0,Math.min(20,Math.round(p.elapsed/5)))]=Math.round(p.value)
        return {label:s.provider,values}
      })}
      text=accounts.map(provider=>{
        const c=this.connections[provider],list=all.filter(x=>x.provider===provider)
        return lines(provider+'   '+(c?c.status+' · '+time(c.at):'계정 미조회'),
          provider==='ollama'?'로컬 실행 · 구독 한도 없음'+(c?.models==null?'':' · 모델 '+c.models+'개 '+(c.gemma??'')):
          [300,10080].map(minutes=>{
            const q=math.quotaReading(provider,minutes,list,{connections:this.connections,observations:this.observations,asOf:t})
            return (minutes===300?'5시간':'주간')+'   '+(q.percent!=null?q.percent+'%':q.reached?'한도 도달':'—')+
              '   '+q.state+' · '+(q.source??'미보고')+'   초기화 '+time(q.reset)
          }).join('\n'))
      }).join('\n\n')
      fields.push(pick('account','한도 조회',providers.map(p=>[p,p])))
      actions=[this.action('probe','계정 조회',async v=>{
        if(!providers.includes(v.account))deny()
        const p=v.account
        const {at,status,limits,models,gemma}=await this.api<Connection>('/usage/connections/'+p,{},'POST','studio')
        const account={provider:p,at,status,limits,models,gemma}
        this.connections[p]=account
        if(status==='connected'&&limits?.length&&!this.observations.some(c=>c.at===at&&c.provider===p))
          this.observations=[...this.observations.slice(-127),account]
        this.filters.provider=''
        return this.draw(view)
      },'선택한 제공자의 기존 연결로 한도와 로컬 모델 정보를 조회할까요?'),
        this.action('period',mins===300?'주간 그래프':'5시간 그래프',()=>{this.window=mins===300?10080:300;return this.draw(view)}),...others,filters]
    }else if(view==='heat'){
      const byHour=new Map(groups(selected,r=>dayKey(r.at)+'/'+new Date(r.at).getHours()).map(g=>[g.key,g.s[k]]))
      const peak=max([...byHour.values()])
      chart={kind:'heat',title:'35일 · '+metrics[k]+' · 최대 '+value(peak,k),labels:days.map(d=>d.slice(5)),
        rows:Array.from({length:24},(_,i)=>({label:hour(i),values:normal(days.map(d=>byHour.get(d+'/'+i)),peak)}))}
      fields.push(pick('date','날짜',days.map(d=>[d,d]),days[34]),pick('hour','시간',[['','하루 전체'],...chart.rows.map((r,i)=>[String(i),r.label+':00'] as [string,string])]))
      text=days.map(d=>d+'   '+sum(stats(selected.filter(r=>dayKey(r.at)===d)))).join('\n')
      actions=[this.action('slice','시간대 열기',v=>this.calls(selected.filter(r=>dayKey(r.at)===v.date&&(v.hour===''||new Date(r.at).getHours()===Number(v.hour))),view)),...others,filters,details]
    }else if(view==='planning'){
      const runs=this.engine.store.list()
      const budget=current?.team?.costLedger??current?.costLedger
      text=lines('프로젝트별 오늘 / 이번 주 / 이번 달',
        ...planning.calendarTotals(rows,now,runs).summary.map(g=>g.name+'\n'+[g.day,g.week,g.month].map(sum).join(' / ')),
        '\n모델별 완료율 · 평균 시간 · 평균 비용',
        ...planning.modelPerformance(selected).map(g=>[g.provider,g.model,pct(g.success),g.duration==null?'—':Math.round(g.duration)+'ms',money(g.avgCost)].join(' · ')),
        '\n한도 소진 예상 · 최근 관측만 사용',
        ...planning.quotaSignals([...all,...this.observations],this.connections,Math.max(now,Date.now())).map(q=>q.provider+' '+q.minutes+'분 · '+q.state+' · '+time(q.eta)+(q.pressure?' · 여유 확인':'')),
        budget&&'\n현재 실행 예산 '+money(budget.limit/1e9)+' · 사용 '+money(budget.spent/1e9)+' · 예약 '+money(budget.reserved/1e9),
        current?.input.graph&&'\n동일 프로젝트의 완료 이력으로 본 예상 배정량\n'+planning.estimateRoles(current.input.graph,runs).map(e=>
          e.id+' · '+e.provider+' · 표본 '+e.samples+' · '+short(e.tokens)+' 토큰 · '+money(e.price)).join('\n'))
      if(current?.input.graph)actions[7]=button('canvas.current','배정 편집')
    }else{
      const rows=groups(selected,view==='matrix'?r=>model(r)+' / '+r.role:view==='timeline'?r=>r.role:r=>model(r)).sort((a,b)=>(b.s[k]??-1)-(a.s[k]??-1))
      text=rows.map(g=>g.key+'\n'+summary(g.s)).join('\n\n')
      if(view==='timeline'){
        const step=(span.end-span.start)/24
        chart={kind:'bars',title:'호출 기간 · 진행 중은 현재 시각까지',labels:Array.from({length:24},(_,i)=>timeLabel(span.start+i*step)),
          rows:selected.slice(0,24).map(r=>({label:r.role+' #'+r.number,values:Array.from({length:24},(_,i)=>{
            const start=span.start+i*step
            return r.at<start+step&&(r.endedAt??(r.state==='pending'?now:r.at))>=start?100:-1
          })}))}
        text=selected.slice(0,300).map(r=>timeLabel(r.at)+' → '+(r.endedAt?timeLabel(r.endedAt):r.state==='pending'?'진행 중':'—')+'   '+r.role+' · '+model(r)+'   '+value(rowValue(r,k),k)).join('\n')
      }else if(rows.length){
        const top=rows.slice(0,24),peak=max(top.map(g=>g.s[k]))
        chart={kind:'bars',title:metrics[k]+' · 최대 '+value(peak,k),labels:[metrics[k]],rows:top.map(g=>({label:g.key,values:normal([g.s[k]],peak)}))}
      }
      if(!chart?.rows.length)chart=undefined
    }
    return {title:'사용량 · '+tabNames[view],text:info+'\n\n'+text,fields,actions,chart}
  }
  private calls(rows:Row[],view:string,page=0):Panel{
    const list=rows.slice(page*100,page*100+100)
    const title=(r:Row)=>timeLabel(r.at)+' · '+shorten(r.runId)+' · '+r.role+' #'+r.number+' · '+model(r)
    return {title:'호출과 회차 · '+rows.length+'건',text:list.map(r=>title(r)+'\n'+sum(stats([r]))+'   '+callLabel(r)+'   '+r.state).join('\n\n')||'기록된 호출이 없습니다.',
      fields:list.length?[pick('slot','호출 선택',list.map((r,i)=>[String(i),title(r)]))]:[],
      actions:[...(list.length?[this.action('detail','회차 상세',v=>{
        const row=idx(list,v.slot),r=this.engine.store.get(row.runId)
        if(r.collected||r.sessionState==='deleted')deny('STALE_RUN')
        const actor=[...Object.values(r.team?.roles??{}),...r.team?.attempts??[]].find(a=>a.id===row.role&&a.attemptId===row.attempt)
        const current=r.team?.roles[row.role]?.attemptId===row.attempt
        return {title:'호출 #'+row.number+' · '+row.role,text:lines(r.id,row.attempt,time(row.at),model(row),callLabel(row),summary(stats([row])),actor?.summary,actor?.patch,fmt(row)),
          actions:[this.action('open','실행으로 이동',()=>open(r.id,current?row.role:undefined)),this.action('back','호출 목록',()=>this.calls(rows,view,page)),usage]}
      })]:[]),...(page?[this.action('prev','이전 목록',()=>this.calls(rows,view,page-1))]:[]),
      ...((page+1)*100<rows.length?[this.action('next','다음 목록',()=>this.calls(rows,view,page+1))]:[]),tab(view)]}
  }
}

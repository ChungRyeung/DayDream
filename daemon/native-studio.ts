import {randomUUID} from 'node:crypto'
import type {NativeApi} from './native-api.ts'
import {button,deny,type Panel,type Values,type Field} from './native-panel.ts'
import type {NativeTerminal,NativeConsole} from './native-terminal.ts'
import {claudePermission, keyboard} from './native-input.ts'

const roles=['plan','code','test','review']
const names=['Ollama · 계획','Codex · 구현','Claude Code · 테스트','Codex · 리뷰']
const back=button('studio.home','독립 CLI')
export const dimensions=(s?:NativeConsole):Field[]=>[
  {key:'cols',label:'가로 칸 (20~420)',value:String(s?.cols??100)},
  {key:'rows',label:'세로 줄 (6~190)',value:String(s?.rows??28)}]
type History={ref:string;created:number;expires:number;source?:string;busy:boolean}
export class NativeStudio{
  private api:NativeApi
  private term:NativeTerminal
  private owner=randomUUID()
  private menu?:NativeConsole
  private resume?:NativeConsole
  private history?:History
  private historyKind=false
  role='plan'
  key?:ReturnType<typeof keyboard>
  constructor(term:NativeTerminal,api:NativeApi){this.term=term;this.api=api}
  sessions(){return this.term.independent().filter(s=>!s.parked).map(s=>s.link)}
  choose(role:string){
    if(!roles.includes(role))deny()
    this.role=role
    return this.home()
  }
  home():Panel{
    const list=this.term.independent()
    const current=list.find(s=>!s.parked&&s.link.role===this.role)
    const s=this.menu=current?.link
    this.key=undefined
    const parked=list.filter(s=>s.parked&&s.link.role===this.role)
    this.resume=parked[0]?.link
    const actions=[button('studio.select','역할 선택')]
    if(s){
      if(s.state==='running')actions.push(button('studio.direct','직접 입력'),button('studio.size','크기 변경'),
        button('studio.park','보관','이 터미널을 최대 30분 보관할까요?'))
      actions.push(button('studio.close','종료','독립 터미널을 종료할까요? 저장하지 않은 내용은 사라질 수 있습니다.'))
    }else{
      actions.push(button('studio.launch','CLI 열기',this.role==='test'?claudePermission:names[roles.indexOf(this.role)]+'의 독립 CLI를 시작할까요?'))
      if(parked.length)actions.push(button('studio.resume','이어받기','보관한 같은 터미널에 다시 연결할까요?'))
      if(this.role==='test')actions.push(button('studio.record','기록 허용 후 열기',claudePermission+'\nClaude 대화 재개용 참조를 저장하고 시작할까요?'))
    }
    actions.push(button('studio.history','대화 기록'),button('run','현재 실행'),button('desk.home','작업실'))
    return {title:'독립 CLI · '+names[roles.indexOf(this.role)],text:[
      '역할을 고른 뒤 역할 선택을 누르거나 왼쪽 카드를 클릭하세요.',
      '독립 세션은 실행 결과를 제출하거나 원본 적용을 승인할 수 없습니다. 워크플로우로 돌아가려면 현황 또는 참여 CLI를 선택하세요.',
      'F11 · 선택 창 분리 / 복귀     F12 · 위에 고정',
      ...list.map(x=>[x.link.role,x.parked?'보관':x.link.state,x.link.session.slice(0,8),x.reason,x.until&&new Date(x.until).toLocaleString()].filter(Boolean).join(' · '))
    ].join('\n\n'),fields:[{key:'role',label:'선택할 역할',value:this.role,choices:roles.map((value,i)=>({value,label:names[i]}))},...dimensions(s),
      ...(parked.length?[{key:'resume',label:'보관 세션',value:parked[0].link.session,choices:parked.map(x=>({value:x.link.session,label:x.link.session.slice(0,8)+' · '+new Date(x.until!).toLocaleTimeString()}))}]:[])],actions}
  }
  needsRefresh(){
    if(!this.menu)return false
    const current=this.sessions().find(x=>x.session===this.menu?.session)
    return !current||current.state!==this.menu.state
  }
  async panel(a:string,v:Values):Promise<Panel>{
    const s=this.menu
    if(a==='studio.home')return this.home()
    if(a==='studio.select')return this.choose(v.role)
    if(v.role&&v.role!==this.role)deny('SELECT_ROLE_FIRST')
    if(a==='studio.history'||a==='studio.roleHistory'){
      this.historyKind=a==='studio.roleHistory'
      const rows=await this.api<History[]>('/studio/history',{owner:this.owner,...(this.historyKind?{manage:true}:{})},'POST','studio')
      this.history=undefined
      const list=rows.filter(x=>!x.busy).slice(0,200)
      return {title:'Claude Code · '+(this.historyKind?'참여':'독립')+' 대화 기록',text:'대화 재개 참조입니다. 이미 연결된 세션은 변경할 수 없습니다.\n'+rows.map(x=>[new Date(x.created).toLocaleString(),x.busy?'사용 중':'',x.source].join(' ')).join('\n'),
        fields:list.length?[{key:'ref',label:'기록',value:list[0].ref,choices:list.map(x=>({value:x.ref,label:new Date(x.created).toLocaleString()+' · '+x.ref.slice(0,8)}))}]:[],
        actions:[...(list.length?[...(!this.historyKind?[button('studio.recall','이어서 열기',claudePermission+'\nClaude 대화를 재개할까요?')]:[]),button('studio.forget','기록 삭제','선택한 기록의 재개 연결을 지울까요?')]:[]),
          button(this.historyKind?'studio.history':'studio.roleHistory',this.historyKind?'독립 기록':'참여 기록'),back]}
    }
    if(a==='studio.forget')await this.api('/studio/history-forget',{owner:this.owner,ref:v.ref,workflow:this.historyKind,consent:true},'POST','studio')
    else if(a==='studio.recall'&&!this.historyKind){
      this.term.openIndependent('test',100,28,{mode:'resume',ref:v.ref,consent:true},undefined,true)
      this.role='test'
    }else if(['studio.launch','studio.record','studio.resume'].includes(a)){
      const saved=a==='studio.resume'?this.term.independent().find(x=>x.parked&&x.link.session===v.resume)?.link:undefined
      if(a==='studio.resume'&&!saved)deny()
      this.term.openIndependent(this.role,Number(v.cols),Number(v.rows),a==='studio.record'?{mode:'new',consent:true}:undefined,saved,
        this.role==='test'&&!saved?true:undefined)
    }else if(!s)deny()
    else if(a==='studio.close')await this.term.endIndependent(s)
    else if(a==='studio.park')this.term.park(s)
    else if(a==='studio.size')this.term.resize(s,Number(v.cols),Number(v.rows))
    else if(a==='studio.direct'){
      this.key=keyboard(s,this.term)
      return {title:'직접 입력  ·  '+this.role,text:'독립 CLI에 즉시 전달합니다. 로그인 정보는 입력하지 마세요. F6으로 캔버스에 돌아갑니다.',
        fields:[{key:'$terminal',value:'',label:'실시간 키 입력'}],
        actions:[button('studio.enter','Enter 보내기'),button('studio.tab','Tab 보내기'),button('studio.break','Ctrl+C','이 독립 CLI에 중단 키를 보낼까요?'),back]}
    }else if(this.key&&['studio.enter','studio.tab','studio.break'].includes(a)){
      await this.key(a==='studio.enter'?'\r':a==='studio.tab'?'\t':'\x03')
      return this.home()
    }
    else deny()
    return this.home()
  }
}

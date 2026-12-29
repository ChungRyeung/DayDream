// Owner-launched, offline window. Never create an Engine or contact the
// daemon. Every decision below is pinned to the preview by recoveryOnly.
import {clean,id,Problem} from '../shared/contracts.ts'
import {recoveryOnly} from './recovery-only.ts'
import {actionOf,button,deny,formFrame,integer,pack,type Panel} from './native-panel.ts'
import type {Output} from './native-stream.ts'
import {launchWindow} from './native-window.ts'

type Reader=(receipt?:string,keep?:boolean,confirm?:string)=>Promise<unknown>
type Report={
  confirm?:string;reason?:string;advice?:string;action?:string;version?:number;reader?:number;ownershipConfirmed?:boolean
  unresolved?:string[];inventory?:{id:string;state:string;kind:string;version:number}[];pending?:string[]
}
type Decision={receipt?:string;keep:boolean;confirm:string}
const inspect=button('inspect','DB 다시 확인')
const home=button('home','처음으로')
const receiptId=(s:string)=>id.safeParse(s.replace(/^(?:batch|file)-/,'')).success
const stringify=(x:unknown)=>clean(JSON.stringify(x,(key,value)=>['confirm','content','bytes','patch'].includes(key)?undefined:value,2))
const explain:Record<string,string>={
  'recover-children-first':'묶음에 미완료 자식 영수증이 있습니다. 먼저 해당 코드 또는 파일 영수증을 복구하세요.',
  'review-on-pc-or-use-keep-current':'묶음이 이미 중지되었습니다. PC 작업실에서 재개하거나 현재 상태를 유지하고 종료하세요.',
  'pause-group':'중단된 요청을 정리하고 묶음을 일시 정지합니다. 완료된 작업을 자동으로 다시 실행하지 않습니다.',
  'close-group':'현재 파일 상태를 유지하고 묶음을 종료합니다. 완료된 작업을 되돌리지 않습니다.',
}
const labels:Record<string,string>={
  M7_PROFILE_PRESERVE:'버전이나 기록이 일치하지 않습니다. 프로필과 WAL·SHM, 백업, ownership 폴더를 함께 보존하고 호환 버전에서 확인하세요.',
  M7_STORAGE_UNKNOWN:'저장 결과가 불확실합니다. 요청을 반복하지 말고 기존 저장 프로세스 종료 후 영수증을 확인하세요.',
  STALE_CONFIRMATION:'영수증이 변경되어 확인이 만료되었습니다.',
  STALE_OBSERVATION:'디스크가 변경되어 복구를 중단했습니다.',
  OWNERSHIP_UNCONFIRMED:'프로필 또는 저장소의 소유권을 확인할 수 없습니다.',
  TRANSFER_STALE:'전환 정보가 변경되었습니다. DB를 다시 확인하세요.',
  DATABASE_MISSING:'활성 DB가 없습니다. 기존 프로필 경로를 확인하세요.',
  DATABASE_LOCKED:'실행 중인 데몬과 다른 작업실을 종료한 뒤 다시 확인하세요.',
}

export class NativeRecovery {
  private out:Output
  private read:Reader
  private rev=0
  private panel?:Panel
  private decision?:Decision
  private receipts=new Set<string>()
  private disposed=false
  private active=false
  constructor(out:Output,read:Reader=recoveryOnly){this.out=out;this.read=read}
  start(){
    this.out.send('STATE\t'+pack('오프라인 복구 전용 · 상단 메뉴를 선택하면 복구 홈으로 돌아갑니다.')+'\n')
    this.show({title:'DayDream · 오프라인 복구',text:[
      '이 창은 데몬이나 모델을 시작하지 않습니다. PC의 현재 프로필만 엽니다.',
      '다른 작업실을 닫고 데몬을 종료한 뒤 DB를 확인하세요.',
      '중단된 DB 전환이 있으면 먼저 활성 DB를 검토하세요. 코드, 파일, 묶음은 영수증별로 처리합니다.',
      '복구와 현재 상태 유지에는 각각 별도의 미리보기와 최종 확인이 필요합니다.',
    ].join('\n\n'),actions:[button('inspect','DB 확인')]})
  }
  private show(p:Panel,d?:Decision){
    if(this.disposed)return
    if(Buffer.byteLength(p.text)>970000)deny('NATIVE_PANEL_LIMIT')
    const frame=formFrame(this.rev+1,p)
    this.rev++
    this.panel=p
    this.decision=d
    this.receipts.clear()
    this.out.send(frame)
  }
  private report(x:Report){
    const canRead=x.ownershipConfirmed&&!x.reason
    const list=(x.unresolved??[]).filter(receiptId)
    const entries=new Map(x.inventory?.map(e=>[e.id,e]))
    const describe=(key:string)=>{
      const r=entries.get(key)
      return [key,r?.kind,r?.state].filter(Boolean).join(' · ')
    }
    const transition=canRead&&x.confirm&&x.pending?.length===1?x.confirm:undefined
    const text=[
      '판독기 '+(x.reader??'—')+' · DB '+(x.version??'—')+' · 소유권 '+(canRead?'확인':'미확인'),
      x.reason,x.advice,'전체 영수증 '+entries.size+' · 미완료 '+list.length,
      transition?'중단된 전환을 정리할 때 기존 활성 DB를 유지합니다. 원본을 교체하지 않습니다.':'',
      stringify({...x,inventory:undefined,recovery:undefined,unresolved:undefined}),
      ...list.map(describe),
    ].filter(Boolean).join('\n')
    if(transition)return this.preview(x,{keep:true,confirm:transition},text)
    if(!canRead||!list.length)return this.show({title:'오프라인 DB 진단',text,actions:[inspect,home]})
    this.show({title:'복구 대상 선택',text:text+'\n\n묶음은 자식 영수증부터 처리하세요.',
      fields:[{key:'receipt',label:'미완료 영수증',value:list[0],
        choices:list.length<=500?list.map(value=>({value,label:describe(value)})):undefined}],
      actions:[button('recover','복구 미리보기'),button('keep','현재 유지 미리보기'),inspect,home]})
    this.receipts=new Set(list)
  }
  private preview(x:Report,d:Decision,details=stringify(x)){
    if(!/^[a-f0-9]{64}$/.test(d.confirm))deny()
    const label=!d.receipt?'DB 전환 종료':d.keep?'현재 상태 유지':x.action==='pause-group'?'묶음 일시 정지':'영수증 복구'
    const note=explain[x.action??'']??(!d.receipt?'현재 활성 DB를 유지하고 중단된 전환을 종료합니다.':
      d.keep?'현재 파일을 그대로 두고 해당 영수증의 복구를 종료합니다.':'기록된 변경을 복구합니다. 상태가 다른 파일은 자동으로 덮어쓰지 않습니다.')
    this.show({title:label+' · 최종 검토',text:[d.receipt,note,details].filter(Boolean).join('\n\n'),
      actions:[button('apply',label,note+'\n\n검토한 내용으로 진행할까요?'),inspect,home]},d)
  }
  async receive(line:string){
    if(this.active||this.disposed||!this.panel)return
    this.active=true
    try{
      const [kind,revision,...fields]=line.split('\t')
      if(kind!=='ACT'||integer(revision)!==this.rev)deny('NATIVE_FORM_EXPIRED')
      const {action,values,nav}=actionOf(this.panel,fields)
      const choice=this.decision
      this.decision=undefined
      if(nav||action==='home')return this.start()
      if(action==='inspect')return this.report(await this.read() as Report)
      if(action==='apply'){
        if(!choice)deny()
        const {receipt,keep,confirm}=choice
        const result=await this.read(receipt,keep,confirm)
        return this.show({title:'처리 결과',text:'아래 상태를 확인하고 남은 영수증을 다시 조회하세요.\n'+stringify(result),actions:[inspect,home]})
      }
      if(!['recover','keep'].includes(action)||!this.receipts.has(values.receipt))deny()
      const receipt=values.receipt,keep=action==='keep'
      const result=await this.read(receipt,keep) as Report
      if(!result.confirm)return this.show({title:'추가 조치 필요',text:(explain[result.action??'']??'')+'\n'+stringify(result),actions:[inspect,home]})
      this.preview(result,{receipt,keep,confirm:result.confirm})
    }catch(e){
      const code=e instanceof Problem?e.message:e instanceof Error&&/database is (?:locked|busy)/i.test(e.message)?'DATABASE_LOCKED':'RECOVERY_UNAVAILABLE'
      this.show({title:'복구 상태 확인 필요',text:[code,labels[code],'DB를 다시 확인한 뒤 진행하세요. 자동으로 재시도하지 않습니다.'].filter(Boolean).join('\n'),actions:[inspect,home]})
    }finally{this.active=false}
  }
  dispose(){this.disposed=true;this.receipts.clear();this.decision=undefined;this.panel=undefined}
}

export function launchRecovery(){return launchWindow(out=>new NativeRecovery(out))}

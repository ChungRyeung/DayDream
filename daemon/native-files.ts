import type { Run } from '../shared/contracts.ts'
import type { NativeApi } from './native-api.ts'
import { button as b,deny,type Field,type Values,type Panel } from './native-panel.ts'
type Entry={id:string;root:string;state:string;canResume?:boolean;locked?:boolean;backupExpiredAt?:string}
type Backup={receipt:string;run:string;status:string;stamp:string;actions:string[]}
type Out={key:string;path:string;hash:string;unreceived?:boolean}
type Item={kind:string;from:string;to?:string}
const json=(v:unknown)=>JSON.stringify(v,null,2)
const home=b('files.home','파일·복구')
const back=b('desk.home','작업실')
const select=(key:string,label:string,items:string[]):Field=>({key,label,value:items[0],choices:items.map(value=>({label:value,value}))})
const input=(key:string,label:string,value=''):Field=>({key,label,value})
const folder=(key:string,label:string,value=''):Field=>({...input(key,label,value),browse:'folder'})
const choose=(ids:string[],labels:string[]):Field[]=>ids.length?[{key:'id',label:'대상',value:ids[0],choices:ids.map((value,i)=>({value,label:labels[i]}))}]:[]
export class NativeFiles{
  private api:NativeApi
  private list:Entry[]=[]
  private backups:Backup[]=[]
  private out:Out[]=[]
  private root=''
  private batch:Item[]=[]
  private confirm?:()=>Promise<unknown>
  constructor(api:NativeApi){this.api=api}
  cancel(){this.confirm=undefined}
  private confirmView(title:string,details:unknown,mutation:()=>Promise<unknown>):Panel{
    this.confirm=mutation
    return {title,text:json(details),actions:[b('files.accept','검토한 내용 실행',title+'\n화면에서 확인한 대상과 범위로 실행할까요?'),home]}
  }
  private build(r?:Run):Panel{
    const root=this.root||r?.input.dir||''
    return {title:'파일 작업 · '+this.batch.length+' / 8',text:'파일은 작업 폴더 기준 상대 경로입니다. binary는 지정한 파일의 내용으로 대상을 만들거나 교체합니다. move는 이동, remove는 삭제입니다. 한 건씩 묶음에 추가하세요.\n\n'+
      (this.batch.length?json(this.batch):'단일 작업은 바로 미리볼 수 있습니다.'),
      fields:[folder('root','작업 폴더',root),select('kind','작업',['move','binary','remove']),
        input('from','원본 경로'),input('to','대상 경로')],
      actions:[b('files.add','묶음에 추가'),...(!this.batch.length?[b('files.one','단일 미리보기')]:[
        b('files.batch','묶음 미리보기'),...(r?.state==='waiting_approval'&&r.input.dir===root?[b('files.code','코드 포함 검토')]:[]),b('files.pop','마지막 항목 빼기')]),home]}
  }
  async panel(a:string,v:Values,r?:Run):Promise<Panel>{
    const api=this.api,previous=this.confirm
    this.cancel()
    if(a==='files.accept'){
      if(!previous)deny()
      return {title:'요청 처리 결과',text:json(await previous()),actions:[b('files.records','파일 영수증'),b('files.groups','묶음 이력'),home]}
    }
    if(a==='files.home')return {title:'파일 · 백업 · 복구',text:'파일마다 범위와 원본 상태를 확인하고 실제 적용 전 지문을 다시 대조합니다. 코드의 부분 Undo와 중단 복구는 변경 검토에서 진행합니다.\n\n데몬을 시작할 수 없을 때는 데몬을 종료한 상태에서 DayDream-Recovery.cmd를 여세요.',
      actions:[b('files.new','새 파일 작업'),b('files.records','파일 영수증'),b('files.groups','묶음 이력'),b('files.backups','백업 정책'),b('files.writes','쓰기 중단'),b('files.out','전송함'),b('files.lifecycle','보관·내보내기'),back]}
    if(a==='files.new'){this.batch=[];this.root='';return this.build(r)}
    if(a==='files.pop'){this.batch.pop();return this.build(r)}
    if(['files.add','files.one','files.batch','files.code'].includes(a)){
      if(!v.root.trim()||this.batch.length&&v.root!==this.root)deny('SCOPE_CHANGED')
      this.root=v.root
      const row={kind:v.kind,from:v.from,...(v.kind==='remove'?{}:{to:v.to})}
      if(a==='files.add'){
        if(this.batch.length>=8||!v.from||v.kind!=='remove'&&!v.to)deny('INVALID_INPUT')
        this.batch.push(row);return this.build(r)
      }
      if(a==='files.code'&&(!r||r.input.dir!==this.root||r.state!=='waiting_approval'))deny()
      const solo=a==='files.one'
      if(!solo&&(v.from||v.to))deny('FILE_NOT_ADDED')
      const data=solo?{root:this.root,...row}:{root:this.root,files:this.batch,run:a==='files.code'?r?.id:undefined}
      return this.preview(solo?'files':'file-groups',data)
    }
    if(a==='files.records'||a==='files.groups'){
      const group=a==='files.groups'
      const rows=this.list=(await api<Entry[]>(group?'/file-groups':'/files')).slice(0,300)
      return {title:group?'파일 묶음':'파일 영수증',text:rows.length?json(rows):'기록이 없습니다.',
        fields:choose(rows.map(x=>x.id),rows.map(x=>x.state+' · '+x.id.slice(-8)+' · '+x.root)),
        actions:[...(rows.length?[b(group?'files.gdetail':'files.detail','대상 열기')]:[]),home]}
    }
    if(a==='files.gdetail'||a==='files.detail'){
      const x=this.list.find(i=>i.id===v.id)
      if(!x)deny()
      this.list=[x]
      const group=a==='files.gdetail'
      const ops=group?[...(x.canResume?['resume']:[]),...(x.locked?['stop']:[]),'undo']:
        x.state==='applied'&&!x.backupExpiredAt?['undo']:['partial','interrupted','writing','preparing'].includes(x.state)?['recover','keep']:[]
      return {title:'영수증 상세',text:json(group?x:await api('/files/'+x.id)),actions:[...ops.map(op=>b((group?'files.group.':'files.file.')+op,
        ({resume:'재개 검토',stop:'묶음 종료 검토',undo:'Undo 검토',recover:'복구 검토',keep:'현 상태 유지 검토'} as Record<string,string>)[op])),home]}
    }
    if(a.startsWith('files.file.'))return this.preview('files',{id:this.list[0].id,kind:a.slice(11)})
    if(a.startsWith('files.group.')){
      const op=a.slice(12),id=this.list[0].id
      if(!['undo','resume','stop'].includes(op))deny()
      const plan=await api<{fingerprint:string}>('/file-groups/'+op+'-preview',{id})
      return this.confirmView('묶음 '+op+' · '+id,plan,()=>api('/file-groups/'+op,{id,confirm:plan.fingerprint}))
    }
    if(a==='files.backups'){
      const data=await api<{rows:Backup[];policy:Record<string,number>}>('/backups')
      const rows=this.backups=data.rows.slice(0,300),p=data.policy
      return {title:'백업 정책 · 보관과 만료',text:json(data),fields:[...choose(rows.map(x=>x.receipt),rows.map(x=>x.status+' · '+x.receipt)),
        ...['days','warning','capacityMiB'].map((k,i)=>input(k,['보관 일수','사전 경고 일수','용량 MiB'][i],String(p[k]))),{...input('rev','정책 버전',String(p.revision)),readonly:true}],
        actions:[...(rows.length?[b('files.policy','선택한 백업')]:[]),b('files.rule','정책 검토'),home]}
    }
    if(a==='files.rule'){
      const rule={days:Number(v.days),warning:Number(v.warning),capacityMiB:Number(v.capacityMiB),revision:Number(v.rev)}
      return this.confirmView('백업 보관 규칙 변경',rule,()=>api('/backups/rule',rule))
    }
    if(a==='files.policy'){
      const row=this.backups.find(x=>x.receipt===v.id)
      if(!row)deny()
      this.backups=[row]
      return {title:'백업 상태',text:json(row)+'\n만료 또는 삭제하려면 영수증 전체 ID를 직접 입력하세요. 만료 시 Undo를 사용할 수 없습니다.',
        fields:[input('confirm','영수증 ID')],actions:[...row.actions.map(k=>b('files.policy.'+k,
          ({schedule:'만료 예약',cancel:'예약 취소',retire:'만료',cleanup:'백업 정리'} as Record<string,string>)[k]??k)),home]}
    }
    if(a.startsWith('files.policy.')){
      const {receipt,stamp,actions}=this.backups[0],action=a.slice(13)
      if(!actions.includes(action))deny()
      const data={receipt,action,stamp,confirmation:v.confirm||undefined}
      return this.confirmView('백업 변경 · '+action,data,()=>api('/backups/change',data))
    }
    if(a==='files.writes'){
      const rows=await api<{id:string;action:string}[]>('/writes')
      return {title:'진행 중인 쓰기',text:json(rows),fields:choose(rows.map(x=>x.id),rows.map(x=>x.action+' '+x.id)),actions:[...(rows.length?[b('files.stop','중단 검토')]:[]),b('files.writes','새로고침'),home]}
    }
    if(a==='files.stop')return this.confirmView('진행 중인 쓰기 중단',v.id,()=>api('/writes/'+v.id+'/stop',{}))
    if(a==='files.out'){
      const rows=this.out=(await api<Out[]>('/ui/outbox')).slice(0,300)
      return {title:'미확인 전송과 요청 영수증',text:'재전송은 원본 입력을 보유한 화면에서만 가능합니다.\n'+json(rows),
        fields:[...choose(rows.map(x=>x.key),rows.map(x=>x.path+' · '+x.key.slice(0,8))),input('key','직접 조회할 키')],
        actions:[b('files.receipt','결과 조회'),...(rows.length?[b('files.ack','목록에서 정리')]:[]),b('desk.web','웹에서 확인'),home]}
    }
    if(a==='files.receipt'){
      const key=v.key||v.id
      if(!key||!/^[a-f0-9-]{36}$/.test(key))deny()
      return {title:'요청 결과',text:json(await api('/requests/'+key)),actions:[b('files.out','전송함'),home]}
    }
    if(a==='files.ack'){
      const item=this.out.find(x=>x.key===v.id)
      if(!item)deny()
      return this.confirmView('재전송 없이 목록에서 제거',item,()=>api('/ui/outbox/ack',{key:item.key,hash:item.hash}))
    }
    if(a==='files.lifecycle')return {title:'보관과 내보내기',text:(r?.id??'실행 없음')+'\n'+json(await api('/lifecycle')),
      fields:[input('days','정리 기준 일수','30'),select('kind','내보낼 자료',['patch','report','backup']),input('dest','저장 파일 절대 경로')],
      actions:[b('files.gc','정리 미리보기'),...(r?.patchHash?[b('files.export','내보내기 검토')]:[]),home]}
    if(a==='files.gc'){
      if(!/^\d{1,4}$/.test(v.days))deny('INVALID_DAYS')
      const p=await api<{previewHash:string}>('/gc/preview?days='+v.days)
      return this.confirmView('만료 작업 정리',p,()=>api('/gc',{days:Number(v.days),previewHash:p.previewHash}))
    }
    if(a==='files.export'&&r?.patchHash){
      const receipt=v.kind==='backup'&&r.receiptId?await api<{backupHash:string}>('/receipts/'+r.receiptId):undefined
      const data={kind:v.kind,destination:v.dest,patchHash:r.patchHash,stateVersion:r.stateVersion,
        ...(receipt?{receiptId:r.receiptId,backupHash:receipt.backupHash}:{})}
      return this.confirmView('내보내기',data,()=>api('/runs/'+r.id+'/exports',data))
    }
    deny()
  }
  private async preview(area:'files'|'file-groups',input:object){
    const preview=await this.api<{fingerprint:string}>('/'+area+'/preview',input)
    return this.confirmView('원본 변경 검토',preview,()=>this.api('/'+area+'/apply',{input,confirm:preview.fingerprint}))
  }
}

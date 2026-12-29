import { port as pcPort } from '../shared/contracts.ts'
import {automationNote} from './native-cutover.ts'
import { page,select,pick,flag,field,back,pc,info,confirmPage,describe,options,need,requireValue,type Context,type Screen } from './native-manage-ui.ts'

type Shared={id:string;name:string;title:string;version?:number;shared:boolean;project:string;models?:string[]}
type Status={enabled:boolean;origin:string;port:number;flows:Shared[];runs:Shared[]}
type Devices={devices:{id:string;name:string;status:string;expiresAt:string}[];pairing?:{id:string;name:string;code:string;expiresAt:string;status:string}}
const devices='/devices'
export async function remote(c:Context):Promise<Screen>{
  const {api}=c,home='manage.remote'
  const state=await api<Status>('/remote')
  const owner=await api<Devices>(devices)
  const active=owner.devices.filter(d=>d.status==='active')
  const p=owner.pairing
  const share=(kind:'flow'|'run'):Screen=>{
    const list=kind==='flow'?state.flows:state.runs
    return page(kind==='flow'?'저장 흐름 공유':'실행 공유','등록 기기에 해당 항목을 공개합니다. 허용 범위를 먼저 확인하세요.\n'+
      list.map(x=>(x.shared?'공유':'비공개')+' · '+(x.name??x.title)+' · '+x.id+' · '+x.project).join('\n'),
      pick(list,x=>(x.shared?'● ':'○ ')+(x.name??x.title)+' · '+(x.version?'v'+x.version:x.id.slice(0,8))),[
        ...options(!!list.length,['공유 범위 확인',v=>{
          const row=list[Number(v.index)],shared=!row.shared
          const body={id:row.id,shared,...(kind==='flow'?{version:row.version}:{})}
          return confirmPage('기기별 공유 범위',describe(row),shared?'공개':'공개 해제',async()=>{
            await api('/remote/'+kind,body)
            return remote(c)
          },()=>share(kind),shared?'등록한 휴대폰에 이 항목을 공개할까요?':'공개 범위를 회수할까요?')
        }]),['기기 관리',home],back])
  }
  if(!state.enabled){
    return page('원격 연결 설정','PC와 휴대폰이 접근할 수 있는 HTTPS Serve 주소를 입력하세요. 내부 포트는 Serve에서만 연결하고 PC용 '+pcPort+' 포트는 공개하지 마세요.',
      [field('origin','HTTPS 주소',state.origin),field('port','내부 포트',String(state.port||8766))],[
        ['설정 확인',v=>{
          const body={enabled:true,origin:requireValue(v.origin),port:Number(v.port)}
          return confirmPage('휴대폰 연결 켜기',describe(body),'연결 켜기',async()=>{await api('/remote',body);return remote(c)},home)
        }],['등록 기기',()=>manageDevices()],['새로고침',home],pc,back])
  }
  function manageDevices():Screen{
    return page('기기 등록과 회수',describe(owner.devices),pick(active,d=>d.name+' · '+d.id.slice(0,8)),[
      ...options(!!active.length,['선택 기기 해제',v=>{
        const d=active[Number(v.index)]
        return confirmPage('기기 해제',describe(d),'해제',async()=>{await api('/devices/'+encodeURIComponent(d.id)+'/revoke',{});return remote(c)},home)
      }]),
      ['전체 회수',async()=>{await api('/tokens/rotate',{});return remote(c)},'모든 기기 인증과 등록 요청을 무효화할까요?'],
      ['감사 기록',async()=>info('모바일 요청 이력',await api('/remote/audit'),home)],['연결 상태',home],back])
  }
  const pending=p&&['pending','awaiting_pc','approved'].includes(p.status)
  return page('휴대폰 · 원격 제어',[state.origin+' · '+state.port,'등록 기기 '+active.length+'대 · 공유 흐름 '+state.flows.filter(x=>x.shared).length+'개',
    p?'요청 '+p.status+' · '+(p.name||'')+' · '+p.expiresAt:'',
    p?.status==='awaiting_pc'?'휴대폰 확인 번호와 대조하세요. 서로 다르면 거부하세요.\n\n'+p.code:''].join('\n'),
    p?.status==='awaiting_pc'?[field('code','휴대폰 번호 6자리')]:[],[
      ...options(p?.status==='awaiting_pc',['연결 승인',async v=>{
        need(/^\d{6}$/.test(v.code)&&v.code===p!.code,'PAIR_MISMATCH')
        await api('/pairing/'+encodeURIComponent(p!.id)+'/approve',{code:v.code})
        return remote(c)
      },'기기 이름과 여섯 자리가 같고 이 기기에 공유 항목의 제어를 허용하시나요?']),
      ...options(!!pending,['등록 거부',async()=>{await api('/pairing/'+encodeURIComponent(p!.id)+'/deny',{});return remote(c)},'현재 등록 요청을 폐기할까요?']),
      ...options(!pending||p?.status==='pending',['일회용 QR',async()=>{
        const q=await api<{matrix:boolean[][];expiresAt:string;id:string}>('/pairing',{})
        return {...page('휴대폰으로 QR 스캔','화면 공유를 끄세요. 휴대폰에서 등록 요청을 보낸 뒤 상태를 확인하세요.\n만료 '+q.expiresAt,[],[
          ['등록 상태 확인',home],['등록 취소',async()=>{await api('/pairing/'+encodeURIComponent(q.id)+'/deny',{});return remote(c)},'현재 QR을 폐기할까요?']]),qr:q.matrix}
      },'화면 공유를 끈 뒤 새 일회용 QR을 발급할까요? 이전 요청은 만료됩니다.']),
      ['등록 기기',manageDevices],['흐름 공유',()=>share('flow')],['실행 공유',()=>share('run')],
      ['연결 끄기',async()=>{await api('/remote',{enabled:false});return remote(c)},'휴대폰 연결을 종료할까요?'],
      ['다시 조회',home],back])
}

type Trigger={flowId:string;version:number;kind:string;dailyLimit:number;timeZone:string;minutes?:number;cron?:string;precheck:string}
type Rule={name:string;id:string;enabled:boolean;revision:number;config:Trigger;lastRun?:string;reason?:string;nextAt?:string}
export async function automation(c:Context):Promise<Screen>{
  const {api}=c,home='manage.automation'
  const {automations:rows}=await api<{automations:Rule[]}>('/automations')
  async function preview(config:Trigger){
    const plan=await api<{consentHash:string;unknown?:unknown}>('/automations/preview',config)
    return confirmPage('자동 실행 사전 검토',describe(plan)+'\n\n저장한 버전과 허용 범위에 한해 자동 실행됩니다. 미확인 이전 요청이 있으면 중복 실행 여부를 확인하세요.',
      '규칙 켜기',async()=>info('활성화한 규칙',await api('/automations',{config,consentHash:plan.consentHash,allowFutureSend:true,
        ...(plan.unknown?{acknowledgeUnknown:true}:{})}),home),home,'이 흐름의 일정과 미래의 전송 범위에 동의하나요?')
  }
  return page('캔버스 자동화',[automationNote,rows.map(r=>(r.enabled?(automationNote?'대기':'켜짐'):'중지')+' · '+r.name+' · '+(r.reason??r.nextAt??r.id)).join('\n')||'등록된 일정이 없습니다. 저장한 로컬 워크플로우를 선택하세요.'].filter(Boolean).join('\n\n'),
    pick(rows,r=>r.name+' · '+r.id.slice(0,8)),[
      ['규칙 만들기',async()=>{
        const {flows}=await api<{flows:{id:string;name:string;version:number}[]}>('/flows')
        if(!flows.length)return info('워크플로우 없음','먼저 캔버스에 실행할 흐름을 저장하세요.',home,[['캔버스','canvas.home']])
        return page('새 자동화','파일 감시와 주기 점검은 변경 감지 후 실행합니다. 예약식은 분·시·일·월·요일 다섯 칸을 입력하세요.',
          [...pick(flows,f=>f.name+' · v'+f.version),select('kind','트리거',[['interval','주기'],['cron','예약식'],['file','파일 변경'],['checkup','주기 점검']]),
            field('minutes','주기(분)','60'),field('cron','예약식','0 9 * * 1-5'),field('zone','시간대','Asia/Seoul'),
            field('limit','하루 한도','4'),flag('always','변경 없이 실행')],[
            ['사전 점검',v=>{
              const flow=flows[Number(v.index)],kind=v.kind
              return preview({flowId:flow.id,version:flow.version,kind,dailyLimit:Number(v.limit),timeZone:v.zone,
                precheck:['file','checkup'].includes(kind)||v.always!=='yes'?'changed':'always',
                ...(['interval','checkup'].includes(kind)?{minutes:Number(v.minutes)}:kind==='cron'?{cron:v.cron}:{})})
            }],['취소',home]])
      }],
      ...options(!!rows.length,['규칙·실행 이력',v=>{
        const row=rows[Number(v.index)],url='/automations/'+encodeURIComponent(row.id)
        return info(row.name,row,home,row.enabled?[
          ['즉시 실행',async()=>info('자동 실행 요청',await api(url+'/now',{revision:row.revision}),home),'등록한 범위에서 즉시 실행할까요?'],
          ['중지',async()=>{await api(url+'/pause',{revision:row.revision});return automation(c)},'선택한 자동화를 중지할까요?']
        ]:[['재개 검토',()=>preview(row.config)]])
      }],['전체 중지',async()=>info('중지 결과',await api('/automations/pause-all',{scope:'canvas'}),home),'모든 캔버스 자동화를 중지할까요?']),
      ['봇 규칙','manage.bots'],['새로고침',home],back])
}

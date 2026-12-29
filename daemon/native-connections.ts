import type {Run} from '../shared/contracts.ts'
import {milestone} from './rust-host.ts'
import {automationEnabled,automationNote} from './native-cutover.ts'
import type {NativeApi} from './native-api.ts'
import {button as b,deny,type Panel} from './native-panel.ts'

type Channel={
  enabled:boolean; origin:string; mobileVersion:string; shareEpoch:string
  flows:{shared:boolean}[]
  runs:{id:string;shared:boolean}[]
}
type Rule={enabled:boolean;nextAt?:string;lastRun?:string;name:string;reason?:string}
type Share={id:string;attempt:string;epoch:string;shared:boolean;until:number}

// Navigation carries only the selected local execution. CLI output and
// terminal input are never part of a mobile share or an automation grant.
export class NativeConnections{
  private intent?:Share
  private api:NativeApi
  constructor(api:NativeApi){this.api=api}
  reset(action:string){if(action!=='desk.share')this.intent=undefined}
  async panel(action:string,run?:Run,role?:string):Promise<Panel>{
    const api=this.api
    if(action==='desk.share'){
      const intent=this.intent
      this.intent=undefined
      if(!run||!intent||intent.id!==run.id||intent.attempt!==run.attemptId||intent.until<=Date.now())deny()
      await api('/remote/run',{id:run.id,shared:intent.shared,shareEpoch:intent.epoch})
    }
    const [remote,devices,registry,bots,pending]=await Promise.all([
      api<Channel>('/remote'),
      api<{devices:{status:string}[]}>('/devices'),
      api<{automations:Rule[]}>('/automations'),
      api<{bots:unknown[]}>('/bots'),
      api<{runId?:string}[]>('/ui/outbox')
    ])
    const share=remote.runs.find(x=>x.id===run?.id)
    const active=devices.devices.filter(x=>x.status==='active').length
    const enabled=registry.automations.filter(x=>x.enabled)
    const next=enabled.filter(x=>x.nextAt).sort((a,b)=>Date.parse(a.nextAt!)-Date.parse(b.nextAt!))[0]
    const source=run&&registry.automations.find(x=>x.lastRun===run.id)
    const actions=[b('manage.remote','기기 · 공유 범위'),b('manage.automation','자동화 · 이력'),
      b('manage.bots','개인 봇'),b('files.out','PC 미확인 요청'),b('manage.session','세션 · 이어쓰기')]
    if(run&&share&&(remote.enabled||share.shared)){
      this.intent={id:run.id,attempt:run.attemptId,epoch:remote.shareEpoch,shared:!share.shared,until:Date.now()+60000}
      actions.unshift(b('desk.share',share.shared?'현재 실행 공유 해제':'현재 실행 공유',
        share.shared?'이 실행의 기기 접근 권한을 회수할까요?':'등록 기기에 이 실행의 질문과 코드 검토, 허용된 승인 및 Undo 권한을 공개할까요?'))
    }
    if(run)actions.push(b('cli','참여 CLI'))
    actions.push(b('desk.home','작업실'))
    return {title:milestone+'  ·  모바일 · 자동화',text:[
      remote.enabled?'원격 연결 켜짐  ·  '+remote.origin:'원격 연결 꺼짐  ·  기기에서 HTTPS 주소를 설정하세요.',
      '활성 기기 '+active+'  ·  공유 흐름 '+remote.flows.filter(x=>x.shared).length+'  ·  '+remote.mobileVersion,
      run?'선택한 실행  '+run.id+'  ·  '+(share?.shared?'공유 중':share?'비공개':'공유 제한')+
        (role?'\n캔버스 역할  '+role:'')+(run.receiptId?'\n영수증  '+run.receiptId+'  ·  '+run.receiptState:''):
        '실행을 선택하면 현재 공유 상태와 영수증을 확인할 수 있습니다.',
      '참여 CLI 직접 입력과 원본 폴더 설정은 PC 전용입니다.',
      automationNote,
      (automationEnabled?'활성 자동화 ':'예약 대기 ')+enabled.length+' / '+registry.automations.length+'  ·  개인 봇 '+bots.bots.length,
      automationEnabled&&next&&'다음 예약  '+next.name+'  ·  '+new Date(next.nextAt!).toLocaleString('ko-KR'),
      source&&'최근 실행한 규칙  '+source.name,
      'PC 미확인 요청 '+pending.length+'  ·  휴대폰의 미확인 접수는 해당 기기에서 확인하세요.'
    ].filter(Boolean).join('\n\n'),actions}
  }
}

import type { Engine } from './engine.ts'
import type { NativeTerminal, NativeConsole } from './native-terminal.ts'
import { button,deny,type Panel,type Values } from './native-panel.ts'
import { roleLabel,type Snapshot } from './native-interact.ts'

const cli=button('cli','참여 CLI')
const op=button('control','작업 개입')
export const claudePermission='본인 계정과 이 환경에서 Claude Code를 실행할 권한이 있습니까? 제품 내 실행에 필요한 Anthropic 약관을 확인한 경우에만 시작하세요. 직접 입력한 내용이 전송될 수 있습니다.'
export function keyboard(session:NativeConsole,term:NativeTerminal){
  let seq=session.input
  return async (value:string)=>{
    const previous=seq
    await term.input(session,previous+1,value)
    seq=previous+1
  }
}
export function consoleMenu(term:NativeTerminal,s:Snapshot):Panel{
  const {role,session:h,turn,target}=s
  const label=roleLabel(s)
  if(!target||!turn?.interactive){
    const current=s.live?.console.armed.includes(role)
    const reason=current?'직접 참여 예약 · 역할이 시작되면 연결할 수 있습니다.':
      turn?'자동 실행 중 · 작업 개입에서 지원하는 경우 직접 참여로 재호출하세요.':
      '현재 연결할 호출이 없습니다. 캔버스에서 진행 중인 역할을 선택하세요.'
    return {title:'참여 CLI',text:label+'\n\n'+reason,actions:[op,button('cli','새로고침')]}
  }
  const status=term.status(target)
  if(!h){
    const busy=status==='busy'
    const resume=status==='parked'
    return {title:'참여 CLI · '+role,text:label+'\n\n'+(busy?
      '이미 다른 화면에서 사용 중입니다. 해당 화면에서 입력권을 네이티브로 넘긴 뒤 새로고침하세요.':
      resume?'보관된 터미널이 있습니다. 이전 출력부터 다시 연결할 수 있습니다.':
      '이 역할의 실제 CLI를 실행합니다. 로그인·비밀 입력은 피하고, 터미널이 준비되면 작업 내용을 직접 확인하세요.'),
      actions:[...(busy?[]:[resume?button('tty.resume','이어받기','이 터미널의 입력권을 가져올까요?'):
        button('tty.attach','CLI 연결',(turn.provider==='claude'?claudePermission:'이 역할의 CLI를 열까요?')+'\n'+label)]),button('cli','새로고침'),op]}
  }
  return {title:'참여 CLI · '+role,text:label+'\n\n'+(h.submitted?
    '제출됨 · 응답을 확인하고 필요한 내용만 채택하세요.':h.placed?
    '작업이 입력되었습니다. 화면을 확인한 다음 Enter로 직접 제출하세요.':
    '먼저 작업 내용을 확인하고 CLI에 배치하세요. 배치해도 Enter는 전송되지 않습니다.')+
    '\n\n직접 입력을 열면 키와 한글이 해당 터미널로 전송됩니다. 입력권은 현재 창 한 곳에 있습니다.',
    actions:[...(!h.placed?[button('tty.preview','작업 미리보기')]:[]),
      button('tty.direct','직접 입력'),button('tty.line','한 줄 입력'),
      ...(h.submitted?[button('tty.result',turn.review?'리뷰 의견':'결과 채택')]:[]),
      button('tty.transfer','입력권 관리'),op,button('cli','새로고침')]}
}

export async function consolePanel(engine:Engine,term:NativeTerminal,s:Snapshot,a:string,v:Values):Promise<Panel|undefined>{
  const {role,session:h,turn,target,r}=s
  const label=roleLabel(s)
  if(a==='cli')return consoleMenu(term,s)
  if(!target||engine.store.get(r.id).attemptId!==r.attemptId)deny('STALE_RUN')
  if(a==='tty.attach'||a==='tty.resume'){
    if(a==='tty.attach')await term.attach(target,100,28,turn?.provider==='claude'?true:undefined)
    else await term.resume(target)
    return
  }
  if(!h)deny('TERMINAL_STALE')
  if(a==='tty.preview'){
    const prompt=term.preview(h)
    if(Buffer.byteLength(prompt)>640000)deny('NATIVE_PANEL_LIMIT')
    return {title:'전송 전 작업 확인',text:label+'\n\n'+prompt,
      actions:[button('tty.place','CLI에 배치','현재 CLI가 프롬프트 입력 상태인지 확인하세요.\n작업 자료를 입력할까요? Enter는 따로 누릅니다.\n'+label),cli]}
  }
  if(a==='tty.place'){await term.place(h);return}
  if(a==='tty.direct'){
    return {title:'직접 입력 · '+role,text:label+
      '\n\n아래 칸을 클릭하고 입력하세요. 각 글자는 즉시 실제 CLI로 전달되며 입력 칸에서 지워집니다. 방향키·Backspace·Enter·Esc·Ctrl+C도 CLI로 전달됩니다.\n\nF6으로 입력을 끝내고 캔버스로 이동합니다. 여러 줄 붙여넣기는 차단됩니다. 비밀번호나 인증 정보는 입력하지 마세요.',
      fields:[{key:'$terminal',label:'실시간 키 입력',value:''}],
      actions:[button('tty.enter','Enter 보내기'),button('tty.tab','Tab 보내기'),button('tty.break','Ctrl+C','해당 CLI에 Ctrl+C를 보낼까요?'),cli]}
  }
  if(a==='tty.line'){
    return {title:'한 줄 입력 · '+role,text:label+'\n\n내용과 Enter는 별도로 보냅니다. 한 줄은 최대 8,192자입니다.',
      fields:[{key:'text',label:'보낼 내용',value:''}],
      actions:[button('tty.send','내용 보내기'),button('tty.enter','Enter 보내기'),cli]}
  }
  if(a==='tty.result'){
    return {title:turn?.review?'독립 리뷰 재요청':'결과 채택',text:label+'\n\n'+(turn?.review?
      '의견을 전달해 독립 리뷰를 새로 요청합니다. 직접 입력한 판정만으로 리뷰를 통과할 수 없습니다.':
      'CLI 응답에서 제안 JSON만 남겨 확인하세요. 화면 가져오기는 선택한 패널의 현재 VT 화면을 복사합니다. 긴 결과는 이력에서 범위를 확인하세요.'),
      fields:[{key:'proposal',label:turn?.review?'리뷰 의견':'채택할 결과',value:'',multiline:true}],
      actions:[button('tty.adopt',turn?.review?'리뷰 재요청':'채택',turn?.review?'의견과 함께 독립 리뷰를 요청할까요?':'이 내용을 역할의 결과로 제출할까요? 원본 적용에는 별도 승인이 필요합니다.'),cli]}
  }
  if(a==='tty.adopt'){
    await term.adopt(h,v.proposal)
    return {title:'결과 전달 완료',text:label+'\n\n워크플로우가 유효한 결과를 이어서 처리합니다.',actions:[button('run','실행 현황')]}
  }
  if(a==='tty.transfer')return {title:'터미널 입력권',text:label+'\n\n보관하면 연결을 유지하며 입력을 중단합니다. 웹 전환에는 일회용 코드가 필요합니다.',
    actions:[button('tty.park','보관'),button('tty.web','웹으로 인계','웹 Studio에서만 이어받도록 전환할까요?'),
      button('tty.close','CLI 종료','해당 참여 터미널을 종료할까요? 제출되지 않은 내용이 사라질 수 있습니다.'),cli]}
  if(a==='tty.web'){
    const result=term.park(h,'web')
    return {title:'PC Studio로 인계',text:'같은 역할에서 네이티브 인계 메뉴를 열고 아래 일회용 코드를 입력하세요.\n\n'+result.code+
      '\n\n만료  '+new Date(result.expires).toLocaleString()+'\n코드를 공유하지 마세요.',actions:[button('run','실행 현황')]}
  }
  if(a==='tty.park')term.park(h)
  else if(a==='tty.close')await term.close(h)
  else if(['tty.enter','tty.tab','tty.break','tty.send'].includes(a)){
    const now=term.sessions(r.id).find(x=>x.session===h.session&&x.generation===h.generation)
    if(!now)deny('TERMINAL_STALE')
    const data=a==='tty.enter'?'\r':a==='tty.tab'?'\t':a==='tty.break'?'\x03':v.text
    if(a==='tty.send'&&(!data||/[\x00-\x1f\x7f-\x9f]/.test(data)))deny('TTY_INPUT_INVALID')
    await term.input(h,now.input+1,data)
  }else deny()
}

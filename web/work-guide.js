import {e,icon,providers,errorText} from './ui.js'
import {modelSelection,connectionMessage} from './launch.js'

function assignments(canvas){
  return (canvas?.graph.nodes||[]).filter(n=>n.kind==='Agent').map(n=>{
    const profile=canvas.profiles?.find(p=>p.provider===n.config.provider)
    const {issue}=modelSelection(n.config,profile,canvas.graph.localOnly)
    return {node:n,issue:issue||(!profile?'PROFILE_UNAVAILABLE':undefined)}
  })
}

export function guideSteps(run,canvas,draft,live,folder){
  const work=canvas?.graph.nodes.find(n=>n.kind==='Workspace')
  const roles=canvas?.graph.nodes.filter(n=>n.kind==='Agent')??[]
  const turns=(!live?.runId||live.runId===run?.id)?live?.console?.turns?.filter(t=>t.interactive):[]
  const turn=turns?.find(t=>t.role===canvas?.selected)??turns?.[0]
  const ready=!!(work?.config.files?.length||work?.config.create?.length)
  if(run){
    const r=run
    const issues=Object.values(r.team?.roles||{}).filter(a=>a.questionId&&a.state==='question')
    const decision=!!r.receiptId||['waiting_hook_approval','waiting_tool_approval','waiting_approval','waiting_selection','review_blocked','recovery_required'].includes(r.state)
    const s=[]
    if(r.phase==='interrupted'||r.state==='unknown'||r.state==='failed')
      s.push(['진행·복구 상태 확인','연결과 접수, 결과 기록을 먼저 대조하세요. 새 호출은 추가 사용량이 발생할 수 있습니다.','history'])
    if(issues.length)s.push(['대기 질문 확인',issues.length+'개 역할의 질문이 있습니다. 답변과 전달 범위를 확인하세요.','split',false,issues[0].id])
    if(decision||!r.team)s.push([r.receiptId?'적용 영수증·Undo':'검사·후보·원본 검토','검사 허용과 최종 코드 적용은 각각 직접 결정합니다.','result'])
    if(r.team){
      s.push(['참여 CLI와 노드 함께 보기','실행에 배정된 역할을 선택해 터미널과 협업 기록을 함께 확인하세요.','split',!!canvas?.docked,turn?.role])
      if(turn){
        s.push(['공식 CLI 연결','공식 도구의 입력창인지 확인하세요.','attach',turn.attached,turn.role])
        s.push(['작업 넣기','입력할 파일과 지시를 검토하고 터미널에서 직접 Enter를 누르세요.','place',turn.placed,turn.role])
        s.push([turn.submitted?'결과 채택':'직접 Enter 후 응답 확인','유효한 응답만 선택해 채택하세요. 리뷰 의견은 독립 검토를 거칩니다.',turn.submitted?'adopt':'split',false,turn.role])
      }else if(!decision)s.push(['역할과 호출 상태 확인','자동 실행의 진행 기록과 직접 참여할 수 있는 차례를 구분합니다.','history'])
    }
    s.push(['작업 결정 남기기','다음 실행에도 필요한 근거와 미해결 질문을 보관하세요.','board'])
    s.push(['비용과 한도 확인','보고된 사용량과 미확정 비용을 구분해 보세요.','usage'])
    return s
  }
  if(!canvas)return [
    ['작업 폴더 입력','PC에서 사용할 폴더의 전체 경로를 입력하세요.','dir',!!folder],
    ['목표 작성','바꿀 동작과 기대 결과를 적으세요.','goal',!!draft.goal?.trim()],
    ['캔버스 초안 열기','선택한 작업을 가져와 파일과 담당 모델을 지정하세요.','canvas'],
  ]
  const assigned=assignments(canvas)
  const problem=assigned.find(x=>x.issue)
  const available=assigned.length>0&&!problem
  return [
    ['작업 폴더와 대상 확인','작업 폴더 노드에서 코드와 검사 파일을 지정합니다.','workspace',!!folder&&ready,work?.id],
    ...(folder?[['폴더 유형 확인','현재 폴더에서 사용할 수 있는 Git 기준을 확인합니다.','inspect',false]]:[]),
    ...(work&&folder?[['파일 찾기','선택한 자료만 이번 흐름에 담습니다.','project-index',ready,work.id]]:[]),
    ['배정한 모델 연결 확인','실행 경로와 로그인 상태, 로컬 서버 및 모델을 다시 확인합니다. 모델에 코드를 전송하지 않습니다.','probe',available],
    ['스킬·훅과 전송 범위','설정 또는 담당 노드에서 상속 상태와 추가 지시를 확인하세요.','role',false,problem?.node.id??roles[0]?.id],
    ['실행 전 검토','직접 제어할 역할은 참여 CLI로 예약하세요. 전송 범위와 비용을 확인한 뒤 직접 실행합니다.','preview'],
  ]
}

export function mountGuide(root,ctx){
  let closed=false,last='',inspected,mark
  const clear=()=>mark?.classList.remove('dd-guide-highlight')
  function draw(){
    if(closed)return
    const r=ctx.current(),canvas=ctx.canvas(),dir=ctx.dir()
    const steps=guideSteps(r,canvas,ctx.launch(),ctx.live(),dir)
    const next=steps.findIndex(x=>!x[3]&&x[2]!=='inspect'&&x[2]!=='role')
    const project=inspected?`<article class="card"><b>${inspected.gitRoot?'Git 프로젝트':'일반 폴더'}</b><p>${inspected.head?'현재 파일과 커밋 기준을 선택할 수 있습니다.':'현재 파일 기준을 사용합니다.'}</p>${inspected.privateWorktree?'<small>비공개 작업본 준비 사용 가능</small>':''}</article>`:''
    const status=canvas?.profiles?.length?assignments(canvas).map(({node,issue})=>
      `<button type="button" data-guide="role" data-target="${e(node.id)}" class="${issue?'ask':'ok'}">
      ${e(node.label||node.id)} · ${e(providers[node.config.provider]||node.config.provider)} · ${issue?e(connectionMessage(issue)):'연결 가능'}</button>`).join(''):''
    const html=`<h3>${r?'실행 중 살펴보기':canvas?'첫 워크플로우 준비':'첫 작업 준비'}</h3>
      <p class="note">${r?'현재 실행에서 가능한 작업만 표시합니다.':'완료한 설정은 다시 확인할 수 있습니다. 설치와 로그인은 자동으로 진행하지 않습니다.'}</p>
      ${steps.map(([title,detail,act,done,id],i)=>`<article class="dd-next ${next===i?'now':''}">
        <button data-guide="${act}" data-target="${e(id||'')}" type="button">
        <span>${done?icon('tick',14):i+1}</span>${e(title)}</button><p>${e(detail)}</p>
        ${act==='inspect'?project:act==='probe'?status:''}</article>`).join('')}`
    if(last!==html)root.innerHTML=last=html
  }
  function point(el){
    if(!el)return ctx.toast('현재 사용할 수 있는 조작을 확인하세요.')
    clear()
    if(innerWidth<1250)ctx.close()
    el.scrollIntoView({block:'center',inline:'nearest'})
    el.focus({preventScroll:true})
    el.classList.add('dd-guide-highlight')
    mark=el
    setTimeout(()=>el.classList.remove('dd-guide-highlight'),5000)
  }
  async function act(button){
    const {guide:id,target}=button.dataset
    if(['board','history','usage'].includes(id))return ctx.open(id)
    if(['dir','goal'].includes(id)){
      ctx.focus()
      return point(document.getElementById(id))
    }
    if(id==='inspect'){
      inspected=await ctx.post('/project',{dir:ctx.dir()})
      return draw()
    }
    if(['workspace','role','project-index'].includes(id)){
      if(!target)return ctx.toast('새 흐름에서 작업 폴더와 에이전트가 있는 템플릿을 선택하세요.')
      ctx.selectNode(target)
      if(id!=='project-index')return point(document.querySelector('#cv-detail input,#cv-detail select,#cv-detail textarea'))
    }
    if(['attach','place','adopt'].includes(id)){
      await ctx.step('split',target)
      const card=[...document.querySelectorAll('[data-part-role]')].find(el=>el.dataset.partRole===target)
      return point(card?.querySelector('[data-part-action="'+id+'"]:not(:disabled)')??card?.querySelector('[data-part-action="rejoin"]'))
    }
    if(id==='canvas'&&!ctx.hasCanvas())return ctx.toast('현재 설치 구성에서는 캔버스를 사용할 수 없습니다.')
    await ctx.step(id,target)
    if(innerWidth<1250&&['canvas','split','result'].includes(id))ctx.close()
    else draw()
  }
  root.addEventListener('click',ev=>{
    const b=ev.target.closest('[data-guide]')
    if(b&&!b.disabled){
      b.disabled=true
      void act(b).catch(err=>ctx.toast(errorText(err.message))).finally(()=>b.disabled=false)
    }
  })
  draw()
  return Object.assign(()=>{closed=true;clear()},{sync:draw})
}

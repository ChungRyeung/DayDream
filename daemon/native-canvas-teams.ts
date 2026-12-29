import type { Graph } from '../web/graph.js'
import { fragmentLabel } from '../web/fragments.js'
import { isPaid } from '../shared/contracts.ts'
import { deny,type Panel,type Values } from './native-panel.ts'
import type { CanvasFile } from './native-canvas-library.ts'
import { b,back,f,group,choice,lines,nodeMenu,providers,swarm,delegate,owner } from './native-canvas-fields.ts'

export function teams(ctx:{file:CanvasFile;replace:(g:Graph,message?:string,ids?:string[])=>Panel},a:string,v:Values):Panel{
  const {graph:g,selected}=ctx.file
  const actors=g.nodes.filter(n=>n.kind==='Agent')
  const leaders=actors.filter(n=>n.config.role==='plan'&&!n.config.research)
  const writers=actors.filter(n=>n.config.role==='code')
  const assigned=actors.filter(n=>selected.includes(n.id)&&['code','test'].includes(n.config.role??''))
  const members=actors.filter(n=>n.config.role!=='review'&&!n.config.research)
  const local=actors.filter(n=>n.config.model&&['ollama','lmstudio'].includes(n.config.provider??''))
  const parent=(id:string)=>g.edges.find(w=>w.to===id+'.plan')?.from.split('.')[0]
  const team=b('team','스웜으로')
  const leads=nodeMenu(leaders)
  const lead=choice('parent','상위 역할',[['','요청에서 직접'],...leads],selected.find(id=>leaders.some(l=>l.id===id))??leads[0]?.[0])
  if(a==='team')return {title:'스웜 · 역할 위임',text:[
    '상위 계획으로부터 지시를 받은 역할을 연결합니다. 분담을 적용한 뒤 작업 폴더와 전송 범위를 다시 검토하세요.',
    ...members.map(n=>[parent(n.id)??'요청','→',n.id,n.config.provider,n.config.model,(n.config.paths??[]).join(', ')].filter(Boolean).join('  ')),
    !leaders.length?'계획 역할을 먼저 추가하거나 스웜 템플릿을 사용하세요.':'',
  ].join('\n'),fields:[lead,...(members.length?[choice('child','기존 하위 역할',nodeMenu(members),selected[0])]:[]),
    ...(writers.length?[choice('writer','분담할 구현 역할',nodeMenu(writers),selected[0])]:[])],
    actions:[...(leaders.length?[b('team.child','하위 역할 추가')]:[]),
      ...(members.length?[b('team.move','상위 역할 변경')]:[]),...(writers.length?[b('team.split','파일 분담')]:[]),
      ...(assigned.length?[b('team.group','선택 후보 그룹')]:[]),b('new','스웜 템플릿'),back]}
  const copy=structuredClone(g)
  if(a==='team.group')return {title:'경쟁 후보 그룹',text:[
    '선택한 구현·테스트 역할에 같은 그룹 ID를 설정합니다. 단독 후보로 되돌리려면 ID를 비우세요.',
    '영문자로 시작하는 32자 이내의 영문·숫자·밑줄·하이픈을 사용하세요. 검사 노드는 후보 비교 모드로 지정합니다.',
    ...assigned.map(n=>n.id+' · '+(n.config.groupId||'단독')),
  ].join('\n'),fields:[f('group','그룹 ID',assigned[0]?.config.groupId),f('attempts','재시도 (0~3)',assigned[0]?.config.groupAttempts??3)],
    actions:[b('team.bind','그룹 반영'),team,back]}
  if(a==='team.bind'){
    const group=v.group.trim()
    if(!assigned.length||group&&!/^[0-3]$/.test(v.attempts))deny('INVALID_CONFIG')
    for(const n of copy.nodes.filter(n=>assigned.some(m=>m.id===n.id))){
      if(fragmentLabel(g,n.id))deny('PINNED_NODE')
      if(group){n.config.groupId=group;n.config.groupAttempts=Number(v.attempts)}
      else{delete n.config.groupId;delete n.config.groupAttempts}
    }
    return ctx.replace(copy,'후보 그룹을 변경했습니다.')
  }
  if(a==='team.move'){
    const id=swarm.reparent(copy,v.child,v.parent)
    return ctx.replace(copy,'상위 역할을 재지정했습니다.',[id])
  }
  if(a==='team.child'){
    const agent=leaders.find(n=>n.id===v.parent)
    if(!agent)deny('LEADER_REQUIRED')
    const branches=members.filter(n=>parent(n.id)===agent.id)
    return {title:'하위 역할 추가 · '+agent.label,text:[
      '하위 계획은 직속 역할 앞에 배치합니다. 구현 또는 테스트는 기존 역할과 겹치지 않도록 담당 경로를 나눕니다.',
      '허용 파일',...(copy.nodes.find(n=>n.kind==='Workspace')?.config.files??[]),
      '기존 테스트',...(copy.nodes.find(n=>n.kind==='Workspace')?.config.tests??[]),
    ].join('\n'),fields:[choice('parent','상위 역할',nodeMenu([agent])),
      choice('role','역할',[['plan','하위 계획'],['code','구현'],['test','테스트']]),
      choice('provider','제공자',providers(g.localOnly).filter(([k])=>k!=='isolated'&&!isPaid(k)),agent.config.provider),
      f('model','모델 ID'),group('paths','담당 경로'),f('instruction','지시','',true),
      ...(branches.length?[choice('child','계획의 직속 역할',nodeMenu(branches),v.child)]:[])],
      actions:[b('team.attach','추가'),team,back]}
  }
  if(a==='team.attach'){
    const id=swarm.attachChild(copy,v.parent,{role:v.role as 'code'|'test'|'plan',
      provider:v.provider as 'ollama'|'lmstudio'|'gemini'|'codex'|'claude',model:v.model,
      paths:lines(v.paths),instruction:v.instruction,...(v.role==='plan'?{childId:v.child}:{})})
    return ctx.replace(copy,'새 하위 역할을 추가했습니다.',[id])
  }
  const writer=writers.find(n=>n.id===v.writer)
  if(!writer)deny('WRITER_REQUIRED')
  if(a==='team.split'){
    const files=writer.config.paths?.length?writer.config.paths:g.nodes.find(n=>n.kind==='Workspace')?.config.files??[]
    return {title:'파일 분담 · '+writer.label,text:[
      '아래 파일 순서대로 업무 번호를 쉼표로 구분하세요. 같은 번호는 한 역할이 맡습니다. 번호는 1~12입니다.',
      ...files.map((file,i)=>(i+1)+'. '+file),
      '분담 제안은 읽기 전용 별도 실행을 준비합니다. 결과의 번호를 검토하고 편집기로 돌아와 직접 입력하세요.',
    ].join('\n'),fields:[choice('writer','구현 역할',nodeMenu([writer])),
      f('groups','업무 번호',files.map((_,i)=>Math.min(12,i+1)).join(',')),
      choice('research','읽기 전용 조사',[['','없음'],...nodeMenu(local)])],
      actions:[b('team.distribute','분담 반영'),b('team.suggest','분담 제안 준비'),team,back]}
  }
  if(a==='team.distribute'){
    const groups=v.groups.trim().split(/[\s,]+/).map(Number)
    const r=delegate.distribute(copy,writer.id,groups,0,v.research||undefined)
    return ctx.replace(r.graph,'구현 업무 '+r.roles.length+'개로 나누었습니다.',r.roles.map(r=>r.id))
  }
  if(a==='team.suggest')return {title:'분담 제안 준비',text:writer.label,planGraph:delegate.leadPlan(copy,writer.id),actions:[back]}
  return deny()
}

// One controller per authenticated native window. Only registered buttons
// can invoke one-shot closures over the exact evidence shown to the operator.
import {randomUUID} from 'node:crypto'
import {m6,m7,m9,milestone} from './rust-host.ts'
import {clean, prepareInput, Problem, view, type Check, type ReceiptView, type Run} from '../shared/contracts.ts'
import {hashBody, sha} from '../shared/local.ts'
import {codeOf, type Engine} from './engine.ts'
import {reviewActions} from './review-actions.ts'
import {rejectionActions} from './pc-controls.ts'
import {readPrepared} from './review.ts'
import {lockMessage,currentSelection,selectionMessage} from './rust-domain.ts'
import type {Panel, Field, Button, Values} from './native-panel.ts'

type Action = Button & { invoke: (values: Values) => Panel | Promise<Panel> }
type Reviewed = Awaited<ReturnType<ReturnType<typeof reviewActions>['final']>>
type Observed = Awaited<ReturnType<Engine['writer']['observe']>>
const action = (name: string, label: string, invoke: Action['invoke'], confirm?: string): Action =>
  ({id: 'review.' + name, label, invoke, ...(confirm ? {confirm} : {})})
const choose = (key: string, label: string, value: string, options: [string,string][]): Field =>
  ({key,label,value,choices: options.map(([value,label])=>({value,label}))})
const yesNo = (key: string, label: string, value = false) =>
  choose(key,label,value ? 'yes' : 'no',[['no','아니요'],['yes','예']])
const stale = (): never => { throw new Problem(409,'STALE_APPROVAL') }
const lines = (...items: (string|undefined|false)[]) => items.filter(Boolean).join('\n')
const list = (paths?: string[]) => paths?.length ? paths.join(', ') : '없음'

function checks(label: string, check: Check) {
  return lines(
    label+'  ·  '+check.status+'  '+(check.reason ?? ''),
    ...(check.redGreen??[]).map(t => '  '+t.step+'  '+t.status+'  '+(t.reason??'')),
    ...[check.base,check.candidate].flatMap((rows,i)=> (rows ?? []).map(t =>
      '  '+(i ? '변경 후' : '변경 전')+'  '+t.status+'  '+t.id+'  '+(t.cause ?? ''))),
    '  개선  '+list(check.fixed)+'    회귀  '+list(check.regressions),
  )
}

function evidence(r: Run) {
  const reviews = r.team?.reviews ?? []
  return lines(
    '작업 폴더  '+r.input.dir, '실행  '+r.id+'   v'+r.stateVersion+'   회차  '+r.attemptId,
    '상태  '+r.state+'  ·  '+r.phase+'  ·  '+r.input.scope, r.reason && '보류 사유  '+r.reason,
    r.state==='waiting_tool_approval' && '검사 또는 전송 허가 대기 중입니다. 개입 화면에서 범위를 확인하세요.',
    r.collected && '이 작업의 자료가 정리되었습니다.',
    r.input.scope!=='applicable' && '이 실행에서는 원본에 적용할 수 없습니다.',
    '테스트  '+list(r.input.tests)+'    목표  '+list(r.input.targets),
    r.team && '선택 후보  '+(r.team.selected ?? '미선택')+'    최소 통과 수  '+r.team.minSuccess,
    ...(r.team?.candidates??[]).map(c=>'  '+[c.id,c.state,c.reason,c.patchHash].filter(Boolean).join('  ')),
    checks('후보 검사',r.check),
    '검토 결과  '+reviews.length+'건',
    ...reviews.map(v=>lines(
      '  '+[v.required ? '필수' : '선택',v.roleId,v.verdict,v.reason].filter(Boolean).join('  '),
      '  '+v.summary+'  ·  '+v.scope+'  ·  '+v.targetHash,
      ...v.findings.map(x=>'    '+JSON.stringify(x)),
    )),
    ...Object.values(r.team?.roles ?? {}).filter(role=>
      (role.nodeRole==='review' || role.id==='review') &&
      !reviews.some(v=>v.roleId===role.id && v.attemptId===role.attemptId))
      .map(role=>'  '+[role.required===false ? '선택' : '필수',role.id,role.state,role.reason ?? '판정 없음'].join('  ')),
    r.rejection?.status==='pending' && '반려 철회 기한  '+r.rejection.deadline,
  )
}

function receiptText(info: ReceiptView) {
  return lines(
    '영수증  '+info.id+'   v'+info.version+'   '+info.state,
    '작업  '+info.direction+'  '+info.completed+'/'+info.total+'   회차 '+info.round+'   '+info.lastProgress,
    '승인 세대  '+info.approvalGeneration+'    지문  '+info.reviewHash,
    '백업  '+(info.backupHash ?? '미확인'), info.backupExpiredAt && '백업 만료  '+info.backupExpiredAt,
    info.postTest && '적용 후 검사  '+[info.postTest,info.postEvidence?.input,info.postEvidence?.reason].filter(Boolean).join('  '),
    info.problem && '처리 사유  '+info.problem, info.writeStop && '중단 사유  '+info.writeStop.reason,
    info.state==='partial' && '복구 대기 · 원본을 추가 편집하지 말고 복구 검토에서 현재 파일 상태를 대조하세요.',
    info.state==='failed_rolled_back' && '적용 중 오류가 발생하여 변경한 파일을 백업으로 되돌렸습니다.',
    info.state==='aborted_before_write' && '원본을 교체하기 전에 적용이 중단되었습니다.',
    info.state==='recovered_with_changes' && '현재 파일을 유지하고 잠금을 해제했습니다. 이 영수증으로 Undo할 수 없습니다.',
    info.state==='undone' && '백업 시점의 파일로 복원이 끝났습니다.',
    '미완료  '+list(info.pendingPaths)+'    미확인  '+list(info.uncertainPaths),
    ...info.groups.map((g,i)=>'  '+(i+1)+'. '+(g.restored ? '복원됨' : '변경 묶음')+'  '+list(g.paths)),
    ...(info.fileProgress??[]).map(p=>'  '+[p.direction,p.path,p.status,p.reason].filter(Boolean).join('  ')),
  )
}

// Bound UTF-8 and UTF-16 length after newline expansion. Consecutive chunks
// preserve long single-line diffs without dropping a Unicode code point.
export function reviewPages(text: string) {
  const pages: string[] = []
  let rest = clean(text.replaceAll('\r\n','\n')).replaceAll('\r','␍')
  while (rest.length > 30_000) {
    let cut = rest.lastIndexOf('\n',29_999)+1
    if (cut < 15_000) cut = 30_000
    if (/[\uD800-\uDBFF]/.test(rest.charAt(cut-1))) cut--
    pages.push(rest.slice(0,cut))
    rest=rest.slice(cut)
  }
  pages.push(rest)
  return pages
}

function groupIds(value: string | undefined, groups: {id:string; restored?:boolean}[]) {
  if (!value?.trim()) return undefined
  const indexes = value.trim().split(/[ ,\n]+/)
  const ids = indexes.map(n=>{
    const group=groups[Number(n)-1]
    if (!/^[1-9]\d*$/.test(n) || !group || group.restored) throw new Problem(409,'INVALID_GROUP')
    return group.id
  })
  if (new Set(ids).size!==ids.length) throw new Problem(409,'INVALID_GROUP')
  return ids
}

function bind(run: Run) {
  return hashBody([run.id,run.attemptId,run.stateVersion,run.state,run.receiptId,
    run.patchHash,run.review?.reviewHash,run.generation,run.team?.selected,run.rejection?.id])
}

export class NativeReview {
  private readonly engine: Engine
  private readonly services: ReturnType<typeof reviewActions>
  private screen?: { binding: string; actions: Action[]; fields: Field[] }
  private pending = false
  private epoch = 0

  constructor(engine: Engine) {
    this.engine=engine
    this.services=reviewActions(engine)
  }
  reset() {
    this.screen=undefined
    this.epoch++
  }
  async panel(runId: string, name: string, values: Values): Promise<Panel> {
    if (this.pending) throw new Problem(409,'REQUEST_PENDING')
    const previous=this.screen, epoch=this.epoch
    this.screen=undefined
    this.pending=true
    try {
      const run=this.engine.store.get(runId)
      if (name==='review' || name==='review.refresh') return await this.summary(run)
      const button=previous?.actions.find(b=>b.id===name)
      if (!previous || !button || previous.binding!==bind(run)) return stale()
      const data:Values={}
      for(const field of previous.fields) {
        const value=values[field.key]??field.value
        if(field.choices && !field.choices.some(c=>c.value===value))
          throw new Problem(400,'INVALID_INPUT')
        data[field.key]=value
      }
      const result=await button.invoke(data)
      if (epoch!==this.epoch) return stale()
      return result
    } finally {
      if (epoch!==this.epoch) this.screen=undefined
      this.pending=false
    }
  }

  private display(run: Run, title: string, text: string, actions: Action[], fields: Field[] = []) {
    const pages=reviewPages(text)
    const show=(page: number): Panel => {
      const last=page===pages.length-1
      const buttons: Action[]=[]
      if(page) buttons.push(action('prev','이전 쪽',()=>show(page-1)))
      if(!last) buttons.push(action('next','다음 쪽',()=>show(page+1)))
      else buttons.push(...actions)
      buttons.push(action('refresh','다시 조회',()=>this.summary(run)))
      this.screen={binding:bind(run),actions:buttons,fields:last ? fields : []}
      return {runId:run.id,title:title+(pages.length===1?'':'  '+(page+1)+'/'+pages.length),text:pages[page],
        fields:this.screen.fields,actions:buttons.map(({invoke:_,...button})=>button)}
    }
    return show(0)
  }

  private async final(r: Run) {
    const final=await this.services.final(r.id)
    const prepared=readPrepared(this.engine.store,r)
    const plain=final.patch.replaceAll('\r','')
    // The approval binds the merged diff, not just the initial proposal.
    if (final.stateVersion!==r.stateVersion || !final.patch ||
        hashBody([r.input,prepared.repository,r.attemptId,final.changed,sha(final.patch)])!==final.selectionHash ||
        hashBody([r.id,final.generation,final.selectionHash,final.evidenceHash,final.oursHash,final.finalHash,
          final.policyHash,final.expiresAt])!==final.reviewHash ||
        clean(plain)!==plain) throw new Problem(409,'DAMAGED_REVIEW')
    return final
  }

  private async summary(run: Run, message=''): Promise<Panel> {
    const allowed=view(run).allowedActions
    const actions: Action[]=[], fields: Field[]=[]
    if (run.receiptId) {
      const receipt=this.engine.writer.receipt(run.receiptId)
      if(receipt.runId!==run.id) throw new Problem(409,'RECEIPT_MISMATCH')
      if(allowed.includes('undo') && !receipt.backupExpiredAt) {
        fields.push({key:'groups',label:'Undo 묶음 번호',value:''})
        actions.push(action('undoPreview','Undo 검토',v=>this.undo(run,receipt,v.groups)))
      }
      if(allowed.includes('recover') && receipt.state==='partial')
        actions.push(action('inspect','복구 검토',()=>this.inspect(run,receipt)))
      if (run.review && !run.collected) actions.push(action('history','이전 변경 보기',async()=>{
        const final=await this.final(run)
        return this.display(run,'영수증에 연결된 변경 기록',
          lines(evidence(run),checks('최종 검사',final.check),'승인된 변경 지문  '+final.reviewHash,final.patch),[])
      }))
      return this.display(run,'적용 영수증과 복원',lines(message,'작업 폴더  '+run.input.dir,
        '실행  '+run.id,fields.length?'Undo할 묶음 번호를 쉼표로 구분하세요. 공란은 남은 전체입니다.':'',receiptText(receipt)),actions,fields)
    }
    if (allowed.includes('withdraw') && run.rejection) {
      const decisionId=run.rejection.id
      actions.push(action('withdraw','반려 철회',()=>this.execute(run.id,key=>
        rejectionActions(this.engine).withdraw(key,run.id,{stateVersion:run.stateVersion,decisionId}))))
      return this.display(run,'반려 대기',lines(message,'작업 폴더  '+run.input.dir,
        '실행  '+run.id,'반려 철회 기한  '+run.rejection.deadline),actions)
    }
    const text = [message,evidence(run)]
    if (run.review && !run.collected) {
      try {
        const final = await this.final(run)
        text.push(checks('최종 검사',final.check),
          '검사 출처  '+list(final.sources),'변경 파일  '+list(final.changed),
          '최종 지문  '+final.reviewHash+'   승인 세대 '+final.generation+'   만료 '+final.expiresAt,
          '기존 실패  '+list(final.existing),
          final.oursDiffersFromBase?'작업 중 원본이 바뀌어 병합했습니다. 병합 후 변경을 확인하세요.':'',
          final.staleReason ? '승인 불가  '+final.staleReason+'  ·  최종본을 다시 준비하세요.':'',
          '──── 원본 대비 최종 변경 전체 ────',final.patch)
        if(m7)text.push(milestone+'  ·  승인하면 '+(m9?'원본 프로젝트':'이 프로젝트 사본')+'에 백업 후 적용합니다. 영수증에서 복구 및 Undo를 선택할 수 있습니다.')
        if(m6&&!m7)text.push('M6 격리 실행 · 변경 검토까지 가능합니다. 원본 적용은 M7까지 잠겨 있습니다.')
        else if(allowed.includes('approve') && !final.staleReason && !this.engine.store.pending(run.id)) {
          fields.push(yesNo('postTest','적용 후 사본 검사',run.input.graph?.nodes.find(n=>n.kind==='Apply')?.config.postTest))
          if(final.existing.length) fields.push(yesNo('existing','기존 실패 유지 동의'))
          actions.push(action('approve','승인 조건 확인',v=>this.approval(run,final,v)))
        } else if(this.engine.store.pending(run.id)) text.push('대기 중인 후속 작업이 있어 적용할 수 없습니다.')
      } catch (error) {
        text.push('최종본 확인 실패  '+codeOf(error)+'  ·  원본과 작업 범위를 확인한 후 다시 준비하세요.')
      }
    } else if (run.patchHash && !run.collected) text.push('──── 제안 변경 전체 ────',this.engine.store.patch(run.id))
    const candidates=run.team?.candidates ?? []
    if(candidates.length && !run.receiptId && !run.collected) {
      const chosen=run.team?.winner ?? run.team?.selected ?? candidates.find(c=>c.state==='passed')?.id ?? candidates[0].id
      fields.push(choose('candidate','후보 검토·준비 대상',chosen,candidates.map(c=>[c.id,c.id+' · '+c.state])))
      actions.push(action('candidate','후보 상세',v=>this.candidate(run,v.candidate)))
    } else if (!run.team && allowed.includes('prepare') && run.patchHash && !run.collected)
      actions.push(action('preview','최종본 재준비',()=>this.preview(run)))
    if(allowed.includes('reject'))
      actions.push(action('reject','반려',()=>this.execute(run.id,key=>rejectionActions(this.engine).reject(key,run.id,
        {stateVersion:run.stateVersion,generation:run.generation??0})), '이 실행을 반려할까요? 10초 내에 철회할 수 있습니다.'))
    return this.display(run,'코드 변경 검토',lines(...text),actions,fields)
  }

  private async candidate(run: Run, id: string): Promise<Panel> {
    const team=run.team
    const c=team?.candidates.find(c=>c.id===id)
    if(!team || !c) return stale()
    const allowed=view(run).allowedActions
    const reason=await lockMessage(run,c,allowed)
    const can=!reason && allowed.includes('prepare')
    const text=lines(
      '후보  '+id+'   '+c.state+'   회차  '+c.attemptId, c.reason,
      '지문  '+c.patchHash, checks('후보 검사',c.check),
      ...c.groups.map((g,i)=>[String(i+1)+'.',list(g.paths),g.required?'필수':'선택',g.reason].filter(Boolean).join('  ')),
      !can && (reason||'현재 준비할 수 없는 후보입니다. 검사 결과와 최소 통과 수, 고정된 승자를 확인하세요.'),
      '──── 후보 차이 · 최종 병합 전 ────', c.patch || '저장된 변경 없음')
    const fields: Field[]=can ? [{key:'groups',label:'묶음 번호',value:''}] : []
    return this.display(run,'후보 '+id,can?'묶음 번호를 1,2처럼 입력하세요. 공란은 전체입니다.\n'+text:text,can?[action('preview','선택 범위 확인',v=>
      this.preview(run,id,groupIds(v.groups,c.groups)))]:[],fields)
  }

  private async preview(run: Run, candidate?: string, groupIds?: string[]): Promise<Panel> {
    const body=prepareInput.parse({stateVersion:run.stateVersion,candidate,groupIds,
      allGroups:candidate && !groupIds ? true : undefined})
    const p=await this.services.preview(run.id,body)
    const reason='blocker' in p?await selectionMessage(p):''
    if(candidate&&'blocker' in p&&p.selectionAllowed){
      const c=run.team?.candidates.find(x=>x.id===candidate)
      if(!c||!await currentSelection(p,run.stateVersion,c,groupIds??c.groups.map(g=>g.id)))return stale()
    }
    const text=lines('작업 폴더  '+run.input.dir, '후보  '+(candidate??'단일 작업')+'   '+p.candidatePatchHash,
      '포함  '+list(p.includedPaths),'제외  '+list(p.excludedPaths),'필수  '+list(p.requiredPaths),
      !p.selectionAllowed && '누락된 필수 경로  '+list(p.missingPaths),
      reason,'blocker' in p && p.blocker,
      '준비 단계에서 기존 검사와 리뷰가 다시 실행될 수 있습니다. 원본은 별도 승인 후 변경됩니다.')
    const prepare=action('prepare','최종본 준비',v=>this.execute(run.id,key=>
      this.services.prepare(run.id,{...body,full:v.full==='yes'},key)),
      '표시된 범위로 최종 병합, 검사 및 리뷰를 준비할까요? 기존 실행의 제공자와 사용량 한도가 적용됩니다.')
    return this.display(run,'준비할 변경 검토',text,p.selectionAllowed?[prepare]:[],
      p.selectionAllowed?[yesNo('full','검사 캐시 없이 실행')]:[])
  }

  private async approval(run: Run, final: Reviewed, v: Values): Promise<Panel> {
    if (run.team && run.team.selected!==v.candidate) throw new Problem(409,'CANDIDATE_REVIEW_REQUIRED')
    if (final.existing.length && v.existing!=='yes') throw new Problem(409,'EXISTING_FAILURE_CONFIRMATION_REQUIRED')
    const current=await this.final(run)
    if(current.staleReason || hashBody(current)!==hashBody(final)) return stale()
    const body={stateVersion:final.stateVersion,generation:final.generation,reviewHash:final.reviewHash,
      postTest:v.postTest==='yes',acceptExisting:final.acceptExisting}
    const text=lines('원본 변경 승인 직전입니다. 취소하려면 다시 조회하세요.',
      '폴더  '+run.input.dir,'실행  '+run.id+'  v'+run.stateVersion,'대상  '+list(final.changed),
      '승인 근거  최종 검사 '+final.check.status+'  ·  필수 리뷰 '+(run.team?.reviews.filter(x=>x.required).length??0)+'건',
      '유지할 기존 실패  '+list(final.existing),'적용 후 검사  '+(body.postTest?'격리 사본에서 실행':'생략'),
      '승인 세대  '+final.generation+'  ·  만료 '+final.expiresAt,'최종 지문  '+final.reviewHash,
      '백업을 확인한 뒤 파일을 교체합니다. 사후 검사 실패 시 결과를 확인하고 직접 Undo할 수 있습니다.')
    const epoch=this.epoch
    return this.display(run,'승인 및 적용 확인',text,[action('apply','승인 및 적용',async()=>{
      // The user may leave the confirmation dialog open while an editor
      // updates the files. Recheck before reserving a write. The journal still
      // rechecks under lock and rolls back only its own confirmed changes.
      const latest=await this.final(run)
      if(epoch!==this.epoch || latest.staleReason || hashBody(latest)!==hashBody(final)) return stale()
      return this.execute(run.id,key=>this.services.apply(run.id,body,key))
    },run.input.dir+'\n검토한 파일 '+final.changed.length+'개를 백업하고 원본에 적용할까요?\n최종 지문 '+final.reviewHash)])
  }

  private undo(run: Run, receipt: ReceiptView, requested?: string): Panel {
    const groups=groupIds(requested,receipt.groups)
    const files=receipt.groups.filter(g=>!g.restored && (!groups || groups.includes(g.id))).flatMap(g=>g.paths)
    if(!files.length) throw new Problem(409,'UNDO_NOT_AVAILABLE')
    const text=lines('작업 폴더  '+run.input.dir,'복원할 파일  '+list(files),
      '선택한 파일을 적용 직전으로 복원합니다. 이후 직접 수정한 파일은 충돌 검사를 거칩니다.',
      receiptText(receipt))
    return this.display(run,'Undo 범위 확인',text,[action('undo','백업으로 복원',
      ()=>this.execute(run.id,key=>this.services.restore(receipt.id,'undo',{version:receipt.version,groups},key)),
      '선택한 '+files.length+'개 파일을 적용 직전 상태로 되돌릴까요?\n'+run.input.dir)])
  }

  private async inspect(run: Run, receipt: ReceiptView): Promise<Panel> {
    const info=await this.engine.writer.observe(receipt.id)
    if(info.receipt.version!==receipt.version || info.receipt.runId!==run.id) throw new Problem(409,'STALE_RECEIPT')
    const text=lines(receiptText(receipt),
      ...info.actual.map(f=>lines('경로  '+f.path+'  ·  '+(!receipt.selected.includes(f.group)?'이번 대상 외':
        f.matches?'기록 일치':f.plannedEffect?'계획 결과와 일치':'외부 변경 또는 미확인'),
        '기록  '+f.expectedIdentity+'    실제  '+f.identity,
        !f.matches && (f.content??'내용 미표시 · 파일을 직접 확인하세요.'))),
      '관찰 지문  '+info.observation,
      '교체가 확인된 대상만 복구합니다. 충돌하는 파일은 잠금과 백업을 유지합니다.')
    return this.display(run,'중단된 변경 복구',text,[
      action('recover','복구 시도',()=>this.restore(run,info,'recover'),
        '기록한 백업에서 확인된 파일만 복원할까요?\n'+run.input.dir),
      action('keepPreview','현 상태 유지 검토',()=>this.display(run,'복구 종료 확인',lines(
        '복원하지 않고 현재 파일을 유지합니다. 미확인 변경도 남으며 이 영수증으로 Undo할 수 없습니다.',
        '확인 지문  '+info.observation.slice(0,8),receiptText(receipt)),[
        action('keep','유지하고 잠금 해제',v=>{
          if(v.token.trim()!==info.observation.slice(0,8)) throw new Problem(409,'STALE_OBSERVATION')
          return this.restore(run,info,'confirm-kept')
        },'현재 상태를 유지하고 이 영수증의 복구 잠금을 해제할까요?')
      ],[{key:'token',label:'위 확인 지문 8자 입력',value:''}]))
    ])
  }

  private restore(run: Run, info: Observed, action: 'recover'|'confirm-kept') {
    return this.execute(run.id,key=>this.services.restore(info.receipt.id,action,
      {version:info.receipt.version,observation:info.observation},key))
  }

  private async execute(id: string, write: (key: string)=>unknown): Promise<Panel> {
    const key=randomUUID()
    const {store}=this.engine
    try {
      await write(key)
    } catch(error) {
      // Once a claim exists, never submit a second mutation to recover a reply.
      if(!store.receipt(key)) throw error
      return this.summary(store.get(id), '요청 결과 확인 필요  '+codeOf(error)+'  ·  재전송 없이 다시 조회하세요.\n요청  '+key)
    }
    return this.summary(store.get(id),'요청  '+key+'  ·  '+(store.receipt(key)?.status??'상태 확인 필요'))
  }
}

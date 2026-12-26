import { isPaid,toolAccess } from '../shared/contracts.ts'
import { replyBody } from '../web/canvas-reply.js'
import { candidateLock, selectionBlocker, selectionMatches, type GroupPreview } from '../web/candidate-gate.js'
import { flowRun } from '../shared/flow.ts'
import type { CanvasPlan } from '../daemon/flow-plan.ts'
import { id, looksSecret, type Review, type ReceiptView } from '../shared/contracts.ts'
import type { connect } from './client.ts'
import {
  botEntries,
  candidateKeys,
  canIsolate,
  canvasQuestion,
  canvasQuestions,
  candidates,
  roleColumns,
  selected,
  supports,
  testLine,
  type Choice,
  type Hooks,
  type State,
  type Draft,
  type RunView,
} from './tui-view.ts'
import { readLease, type Editor } from './manual.ts'
import { answerBody, sharedConsent, audience } from './team-control.ts'
export type Client = Awaited<ReturnType<typeof connect>>
export type External = (r: RunView, kind: Editor|'isolated-shell'|'isolated-agent') => Promise<void>
const json = (value: unknown) => JSON.stringify(value, null, 2)
function check(value: unknown, reason = '현재 상태에서 허용되지 않는 작업입니다.'): asserts value {
  if (!value) throw Error(reason)
}
function numberedGroups<T extends { id: string }>(groups: T[], text: string) {
  if (text === '*') return groups
  check(/^[1-9]\d*(?:\s*,\s*[1-9]\d*)*$/.test(text), '묶음 번호를 쉼표로 구분하세요.')
  const numbers = text.split(',').map(Number)
  check(numbers.length === new Set(numbers).size && numbers.every(i => i <= groups.length),
    '중복됐거나 목록에 없는 묶음 번호입니다.')
  return groups.filter((_, index) => numbers.includes(index + 1))
}
type Final = Review & {
  root: string
  patch: string
  state: string
  stateVersion: number
  staleReason?: string
}
export async function action(
  s: State,
  key: string,
  client: Client,
  external: External,
): Promise<Choice | Draft | undefined> {
  const api = client.api,
    entry = selected(s)
  if (!entry) return
  const bot=s.bot, selectedBot=bot&&botEntries(bot)[s.column]
  const liveState=s.live
  const watchFor=(target:string,body:object):Choice['watch']=>{
    if(bot&&selectedBot){
      const common={botId:bot.id,generation:bot.generation}
      if(selectedBot.kind==='rule'){
        const rule=selectedBot.rule
        return {...common,ruleId:rule.id,version:rule.version,enabled:rule.enabled}
      }
      const item=selectedBot.item
      return {...common,itemId:item.id,version:item.version,decisionId:item.question?.decisionId,
        deadline:item.question?.deadline}
    }
    const r=entry.run
    if(!r)return
    const op=target.split('/').at(-1)!
    const action=({decision:'decide',hooks:'hook_decision',apply:'approve'} as Record<string,string>)[op]??
      (['reject','withdraw','prepare','cancel','proceed','takeover','resume','handoff','retry','recover','undo'].includes(op)?op:undefined)
    const fields=body as {version?:number;revision?:number;questionId?:string;reply?:{questionId:string}}
    const question=fields.questionId??fields.reply?.questionId
    const deadline=op==='decision'?r.tool?.expiresAt:op==='hooks'?r.hookRequest?.expiresAt:
      op==='apply'?r.review?.expiresAt:op==='withdraw'?r.rejection?.deadline:
      question?(liveState?.questions?.find(q=>q.questionId===question)?.expiresAt??
        Object.values(r.team?.roles??{}).find(x=>x.questionId===question)?.questionExpiresAt??
        (r.questionId===question?r.questionExpiresAt:undefined)):undefined
    return {runId:r.id,version:r.stateVersion,action,deadline,
      ...(op==='undo'||op==='recover'?{receiptId:r.receiptId,receiptVersion:fields.version}:{}),
      ...(op==='live'?{revision:fields.revision}:{})}
  }
  const prompt = (
    title: string,
    detail: string,
    confirm: string,
    target: string,
    body: object,
    additional?: string,
  ): Choice => ({
    title,
    detail,
    confirm,
    additional,
    watch:watchFor(target,body),
    async commit() {
      s.request = undefined
      const result = await client.send<{ state?: string; problem?: string; id?: string; postTest?: string }>(
        target,
        body,
        (k) => (s.request = k),
      )
      s.message = [
        result.state ?? '접수됨',
        result.problem,
        result.postTest && '사후 검사 ' + result.postTest,
        s.request,
      ]
        .filter(Boolean)
        .join(' · ')
      if (result.id && (target.endsWith('/messages') || target.endsWith('/retry') || target === '/flows/run')) {
        s.id = result.id
        s.panel = s.column = s.scroll = 0
      }
    },
  })
  const draft = (question: string, submit: Draft['submit'], maxLength = 2048): Draft => ({
    title: '질문에 답하기',
    question,
    text: '',
    maxLength,
    submit,
  })
  if (s.bot) {
    if (!supports(s, 'personal_bots')) return
    const b = s.bot,
      active = botEntries(b)[s.column]
    if (!active) return
    if (active.kind === 'rule') {
      const r = active.rule
      if (key !== 't' || !supports(s, 'bot_automations')) return
      check(!b.paused || r.enabled, 'PC에서 봇을 먼저 재개하세요.')
      return prompt(
        '봇 자동화',
        b.name + '\n' + r.name + '\n' + json(r.config),
        r.enabled ? '이 규칙을 끌까요?' : '이후 회차의 모델 전송과 실행을 허용할까요?',
        '/bot-automations/' + r.id + '/toggle',
        { version: r.version, enabled: !r.enabled },
      )
    }
    const i = active.item,
      q = i.question,
      url = '/bots/' + b.id
    if (key === 'g' && i.runId) {
      s.id = i.runId
      s.column = s.scroll = s.panel = 0
      return
    }
    if (!q || b.paused) return
    const target = { itemId: i.id, version: i.version }
    const ref = b.name + ' · ' + i.title + '\n' + q.text
    if (key === 'u' && q.decisionId)
      return prompt('봇 답변 철회', ref + '\n' + i.answer, '답변을 철회할까요?', url + '/retract', {
        ...target,
        decisionId: q.decisionId,
      })
    if (key !== 'e' || q.decisionId) return
    return draft(
      [
        ref,
        ...q.choices.map((x, n) => n + 1 + '. ' + x),
        q.choiceOnly ? '번호를 입력하세요.' : '번호 또는 직접 답변을 입력하세요.',
      ].join('\n'),
      async (text) => {
        const choice = /^\d+$/.test(text) ? q.choices[Number(text) - 1] : undefined
        check(!q.choiceOnly || choice, '선택지 번호를 확인하세요.')
        const answer = choice ?? text
        return prompt('봇 답변', ref + '\n' + answer, '10초 후 후속 동작을 시작할까요?', url + '/reply', {
          ...target,
          answer,
        })
      },
    )
  }
  const r = entry.run
  if (!r) return
  check(!s.historyAttempt,'이전 회차는 읽기 전용입니다. Esc로 현재 회차에 복귀하세요.')
  const can = (name: string) => r.allowedActions.includes(name)
  const stateVersion = r.stateVersion,
    base = '/runs/' + id.parse(r.id)
  const about = [r.input.dir, r.input.goal, r.id].join('\n')
  const live = s.live
  if(r.team && live?.controllable && live.runId===r.id) {
    const url=base+'/live'
    if(key==='p'){
      const held=live.paused||live.pausing
      return prompt('팀 제어',about,held?'다음 배정을 재개할까요?':'진행 중인 작업을 마치고 정지할까요?',url,
        {revision:live.revision,action:held?'resume':'pause'})
    }
    const qs=live.questions??[]
    const change=live.checkRevision
    if (key==='e' && change && change.stateVersion===stateVersion) {
      const lines=change.options.map((o,i)=>(i+1)+'. '+(o.roots.join(', ')||'전체')+
        ' → '+o.ids.join(', ')+' · 유지 '+(o.preserve.join(', ')||'없음'))
      return {...draft([...lines,'범위 번호와 새 지시를 한 줄에 입력하세요. 예) 1 기존 API 유지'].join('\n'),
        async value=>{
          const match=/^([1-9]\d*)\s+([\s\S]+)$/.exec(value)
          const choice=match && change.options[Number(match[1])-1]
          check(match && choice,'범위 번호와 새 지시를 확인하세요.')
          const text=answerText(match[2],1536)
          return prompt('검사 중 지시 변경',[about,text,...choice.recipients,
            '유지 · '+(choice.preserve.join(', ')||'없음'),'재검사 · '+choice.invalidate.join(', '),
            '기본 호출 '+choice.calls+'회 · 기존 예산 한도 유지'].join('\n'),
            '기존 검사와 승인을 만료하고 변경한 역할을 다시 배정할까요?',url,
            {revision:live.revision,stateVersion,action:'reviseCheck',audience:choice.digest,text})
        }),title:'검사 중 지시 변경'}
    }
    const q=qs.find(x=>x.questionId===s.liveQuestion)
    if(q && key===']'){
      s.liveQuestion=qs[(qs.indexOf(q)+1)%qs.length].questionId
      s.panel=s.column=0
      return
    }
    if(q && ['v','s','e'].includes(key)){
      const info=[about,q.role,q.question,q.expiresAt].join('\n')
      if(key==='v') return prompt('역할 질문',info,'이 질문을 보류할까요?',url,answerBody(live,q,'defer'))
      const shared=key==='s'
      check(!shared||live.sharedAllowed,'공통 답변이 제한된 실행입니다.')
      const to=shared?'\n'+audience(r)+'\n대상 '+live.sharedRecipients?.join(', '):''
      return draft(info+to,async text=>prompt(shared?'공통 답변':'개별 답변',info+to+'\n'+text,
        shared?sharedConsent:'이 역할에 답변하고 다시 요청할까요?',url,
        answerBody(live,q,shared?'shared':'answer',text)))
    }
  }
  const request = (title: string, confirm: string, name: string, detail = about) =>
    prompt(title, detail, confirm, base + '/' + name, { stateVersion })
  if (key === 'g' && r.team && can('prepare')) {
    check(!roleColumns(s,r),'Tab으로 후보 화면을 연 뒤 후보를 선택하세요.')
    const c = candidates(r)[s.column]
    check(c && !candidateLock(r,c), candidateLock(r,c))
    const groups = c.groups
    check(groups.length, '선택할 변경 묶음이 없습니다.')
    return {
      title: '후보 ' + c.id + ' · 변경 묶음 선택',
      text: '',
      question: [about, testLine(c.check),
        ...groups.map((g,i) => [String(i+1)+'.', g.required?'필수':'',
          g.paths.join(' · '), g.reason, ...(g.requires??[]).map(edge=>edge.reason)].filter(Boolean).join(' ')),
        '필수 묶음을 포함해 번호를 입력하세요. 예) 1,3 또는 * 전체',
      ].join('\n'),
      async submit(text) {
        const groupIds = numberedGroups(groups, text).map(g=>g.id)
        const body = {stateVersion, candidate:c.id, groupIds, full:true}
        const preview = await api<GroupPreview>(base+'/prepare/preview',body)
        check(selectionMatches(preview,stateVersion,c,groupIds),'후보가 바뀌었습니다. 목록을 다시 여세요.')
        const blocker = selectionBlocker(preview)
        if (blocker) {
          const missing = groups.flatMap((g,i)=>preview.missingGroupIds.includes(g.id)?[i+1]:[])
          throw Error((missing.length ? '필수 번호 '+missing.join(', ')+' · ' : '')+blocker)
        }
        return prompt('후보 '+c.id+' · 선택 범위 검토',
          [about,'후보 지문 '+preview.candidatePatchHash,
            '포함 · '+preview.includedPaths.join(' · '),
            '제외 · '+(preview.excludedPaths.join(' · ')||'없음'),
            '필수 · '+(preview.requiredPaths.join(' · ')||'없음'),
            ...preview.groups.flatMap(g=>g.requiredBy.map(edge=>edge.reason)),
            '참고 · 선택 전 후보 전체 변경',c.patch].join('\n'),
          '선택한 묶음으로 다시 검사하고 최종본을 준비할까요?',base+'/prepare',body)
      },
    }
  }
  if (key==='l' && r.team && (can('prepare') || can('approve'))) {
    const rows=candidates(r)
    return {
      title:'경쟁 후보 번호 선택',
      text:'',
      question:[...rows.map((c,i)=>[String(i+1)+'.',c.id,c.state,
        candidateLock(r,c) ? '잠금 · '+candidateLock(r,c) : '',testLine(c.check)].filter(Boolean).join(' · ')),
        '후보 번호를 입력하고 Enter로 검토하세요.'].join('\n'),
      async submit(text) {
        const index=Number(text)-1
        check(/^[1-9]\d*$/.test(text) && rows[index],'후보 번호를 확인하세요.')
        const now=selected(s)?.run
        check(now && now.id===r.id && now.stateVersion===stateVersion &&
          candidates(now)[index]?.attemptId===rows[index].attemptId,'후보가 바뀌었습니다. 다시 선택하세요.')
        s.column=index
        s.roleMode=false
        const result=await action(s,'enter',client,external)
        check(result && 'commit' in result)
        return result
      },
    }
  }
  if (key === 'a' || key === 'b' || (key==='enter' && r.team && (can('prepare') || can('approve')))) {
    check(key!=='enter'||!roleColumns(s,r),'Tab으로 후보 화면을 연 뒤 후보를 선택하세요.')
    const cs = candidates(r),
      index = key==='enter'?s.column:candidateKeys(r).indexOf(key),
      c = cs[index]
    check(
      !r.team ? !index : c && !candidateLock(r,c),
      '검증 통과 후보만 선택할 수 있습니다.',
    )
    s.column = index
    s.roleMode=false
    const title = c ? '후보 ' + c.id + ' · '+(index+1)+'/'+cs.length : '단독 실행'
    if (!can('approve') || (c && c.id !== r.team?.selected)) {
      check(can('prepare'))
      return prompt(
        title + ' · 최종본 준비',
        [about, testLine(c?.check ?? r.check),
          ...(c ? ['전체 묶음 준비 · 일부만 준비하려면 취소 후 Ctrl+B g',
            ...c.groups.map(g => (g.required?'필수 · ':'포함 · ')+g.paths.join(' · '))] : []), c?.patch].join('\n'),
        '다시 검사하고 최종본을 준비할까요? 적용은 별도입니다.',
        base + '/prepare',
        { stateVersion, full: true, ...(c ? { candidate: c.id, allGroups: true } : {}) },
      )
    }
    const f = await api<Final>(base + '/final')
    check(
      f.state === 'waiting_approval' &&
        !f.staleReason &&
        f.stateVersion === stateVersion &&
        r.review?.reviewHash === f.reviewHash &&
        r.review.generation === f.generation &&
        Date.parse(f.expiresAt) > Date.now(),
      '최종본이 바뀌었거나 만료됐습니다. 다시 준비하세요.',
    )
    const postTest = r.input.graph?.nodes.find((n) => n.kind === 'Apply')?.config.postTest ?? false
    const detail = [
      f.root,
      title + ' · ' + testLine(f.check),
      f.changed.length + '개 파일 · ' + (postTest ? '사후 검사 켜짐' : '사후 검사 꺼짐'),
      '승인 지문 ' + f.reviewHash,
      '승인 세대 ' + f.generation,
      ...(c && r.team?.selectedGroups ? c.groups.map(g =>
        (r.team!.selectedGroups!.includes(g.id)?'선택 · ':'제외 · ')+g.paths.join(' · ')) : []),
      ...(r.team?.reviews??[]).map(x=>[x.roleId,x.scope,x.verdict,x.reason,x.summary].filter(Boolean).join(' · ')),
      f.oursDiffersFromBase ? '기준 이후 저장한 변경과 병합한 최종본' : '기준과 저장본 일치',
      '만료 ' + f.expiresAt,
      ...f.existing.map((x) => '기존 실패 · ' + x),
      ...f.changed,
      f.patch,
    ].join('\n')
    return prompt(
      title + ' · 원본 변경',
      detail,
      '검토한 최종본을 원본에 적용할까요?',
      base + '/apply',
      {
        stateVersion,
        generation: f.generation,
        reviewHash: f.reviewHash,
        postTest,
        acceptExisting: f.acceptExisting,
      },
      f.existing.length ? '기존 실패 ' + f.existing.length + '건을 유지한 채 적용할까요?' : undefined,
    )
  }
  if (key === 'x' && can('reject'))
    return prompt('반려', about, '반려할까요? 10초 안에 철회할 수 있습니다.', base + '/reject', {
      stateVersion,
      generation: r.generation ?? 0,
    })
  if (key === 'u' && can('withdraw') && r.rejection)
    return prompt(
      '반려 철회',
      about + '\n기한 ' + r.rejection.deadline,
      '반려를 철회할까요?',
      base + '/withdraw',
      { stateVersion, decisionId: r.rejection.id },
    )
  if (((key === 'z' && can('undo')) || (key === 'r' && can('recover'))) && r.receiptId) {
    const url = '/receipts/' + id.parse(r.receiptId)
    if (key === 'z') {
      const receipt = await api<ReceiptView>(url)
      check(
        receipt.runId === r.id &&
          receipt.id === r.receiptId &&
          ['applied', 'partially_undone'].includes(receipt.state),
      )
      return {
        title: 'Undo · 영수증과 복원 범위 선택',
        text: '',
        question: [
          about,
          '영수증 ' + receipt.id,
          '남은 전체 복원은 ID 끝 6자리, 일부는 그 뒤에 공백과 번호를 입력하세요.',
          '예) '+receipt.id.slice(-6)+' 1,3',
          ...receipt.groups.filter(g=>!g.restored).map((g,i)=>String(i+1)+'. '+g.paths.join(' · ')),
        ].join('\n'),
        async submit(value: string) {
          const [code,...rest] = value.split(/\s+/)
          check(code === receipt.id.slice(-6) || code === receipt.id, '영수증이 일치하지 않습니다.')
          const pending = receipt.groups.filter(g=>!g.restored)
          const chosen = rest.length ? numberedGroups(pending,rest.join(' ')) : pending
          check(chosen.length && !receipt.backupExpiredAt, '복원할 묶음이 없거나 백업이 만료됐습니다.')
          return prompt(
            'Undo · 원본 복원',
            [about,...pending.map(g=>(chosen.includes(g)?'복원 · ':'유지 · ')+g.paths.join(' · ')),json(receipt)].join('\n'),
            chosen.length === pending.length ? '남은 변경 전체를 백업 시점으로 되돌릴까요?' :
              '선택한 '+chosen.length+'개 묶음만 되돌릴까요?',
            url + '/undo',
            { version: receipt.version, ...(rest.length?{groups:chosen.map(g=>g.id)}:{}) },
          )
        },
      }
    }
    const report = await api<{ receipt: ReceiptView; observation: string }>(url + '/inspect')
    check(report.receipt.runId === r.id && report.receipt.id === r.receiptId)
    return prompt(
      '미완료 기록 복구',
      about + '\n' + json(report),
      '확인한 항목을 복구할까요?',
      url + '/recover',
      { version: report.receipt.version, observation: report.observation },
    )
  }
  if (key === 'c' && can('cancel')) return request('실행 취소', '현재 실행을 취소할까요?', 'cancel')
  if (key === 'f' && can('proceed'))
    return request('후보 합류', '남은 후보를 중지하고 검증된 결과로 계속할까요?', 'proceed')
  if (key === 'p' && supports(s, 'sessions') && !r.team) {
    if (r.state === 'paused') return request('재개', '실행을 재개할까요?', 'resume')
    if (r.state === 'running' && !r.paused)
      return request('일시 정지', '현재 동작이 끝나면 정지할까요?', 'pause')
  }
  if (['4','5','6'].includes(key)){
    if(!supports(s,'hooks')||!can('hooks'))return
    const h=await api<Hooks>(base+'/hooks')
    check(h.stateVersion===stateVersion)
    if(key==='6'){
      if(!h.trust?.trusted)return
      return prompt('승인 회수',about+'\n'+json(h.trust),'저장된 훅 승인을 회수할까요?',base+'/hooks/revoke',{stateVersion})
    }
    if(!can('hook_decision')||!r.hookRequest)return
    if(key==='4' && (!h.canTrust || r.input.automation))return
    if(key==='5' && !h.canDisable)return
    if(h.drift){
      if(key!=='5'||!h.drift.canDisable)return
      check(h.request?.fingerprint===r.hookRequest.fingerprint)
      return prompt('선택 훅 변경',about+'\n'+json(h.drift),'바뀐 선택 훅만 이번 실행에서 제외할까요?',
        base+'/hooks',{stateVersion,fingerprint:r.hookRequest.fingerprint,decision:'disable'})
    }
    check(h.request?.fingerprint===r.hookRequest.fingerprint&&!h.selected.some(x=>x.changed))
    return prompt('호스트 훅',about+'\n'+json(h),key==='4'?'현재 조건의 훅 실행 승인을 저장할까요?':'이번에는 호스트 훅 없이 진행할까요?',
      base+'/hooks',{stateVersion,fingerprint:r.hookRequest.fingerprint,decision:key==='4'?'trust':'disable'})
  }
  if (['d', 'n'].includes(key)) {
    const allow = key === 'd'
    if (supports(s, 'hooks') && can('hook_decision') && r.hookRequest) {
      const hooks = await api<Hooks>(base + '/hooks')
      check(hooks.stateVersion === stateVersion && hooks.request?.fingerprint === r.hookRequest.fingerprint)
      return prompt(
        '호스트 훅 확인',
        about + '\n' + json(hooks),
        allow ? hooks.drift?'이전 고정본으로 이번 실행만 계속할까요?':'선택된 훅을 이번에만 실행할까요?' : '훅 실행을 거절하고 취소할까요?',
        base + '/hooks',
        { stateVersion, fingerprint: r.hookRequest.fingerprint, decision: allow ? 'allow_once' : 'cancel' },
      )
    }
    if (can('decide') && r.tool) {
      const t = r.tool,
        review = t.stage === 'review'&&t.command[0]!=='paid.node'
      const access=toolAccess(r,'cli')
      check(access.deny,'종료·만료 또는 일시정지된 요청입니다.')
      check(!allow||access.allow,'유료 API 본문과 비용은 PC에서 확인하고 승인하세요. n 키로 거절할 수 있습니다.')
      const patch =
        t.reviewPatch ?? (allow && t.sensitive ? (await api<{ patch: string }>(base + '/diff')).patch : '')
      const recipients = (t.recipients??[]).map(a=>[a.role,a.nodeRole,a.provider,a.model||'기본 모델',a.target,a.scope,a.attemptId].filter(Boolean).join(' · '))
      const title = !access.allow?'유료 API 전송 거절':review ? '추가 리뷰 전송' : '검사 실행'
      return prompt(
        title,
        [
          about,
          ...(review
            ? [
                '저장본 변경을 포함한 검토 자료를 역할별 범위에 따라 전달합니다.',
                ...recipients,
              ]
            : [access.allow?'신뢰하는 프로젝트의 코드만 허용하세요.':'승인은 PC에서만 가능합니다.', t.command.join(' ')]),
          t.permission,...(t.cwd??[]).map(cwd=>'실행 사본 '+cwd),
          t.argsHash?'인자 지문 '+t.argsHash:'',t.policyVersion?'정책 지문 '+t.policyVersion:'',
          '허용 지문 '+t.fingerprint,
          '만료 '+t.expiresAt,
          patch,
        ].join('\n'),
        allow ? title + '을 한 번 허용할까요?' : '이번 요청을 거절할까요?',
        '/tool-requests/' + id.parse(t.id) + '/decision',
        {
          stateVersion,
          fingerprint: t.fingerprint,
          decision: allow ? 'allow_once' : 'deny',
          acceptedChanges: allow && t.sensitive ? t.binding : undefined,
        },
        allow && t.sensitive ? review?'위 담당자와 자료 범위를 확인하고 전송에 동의하나요?':'변경된 검사 또는 설정을 검토하고 신뢰하나요?' : undefined,
      )
    }
  }
  if (supports(s, 'manual_handoff') && key === 'h' && can('takeover'))
    return request('직접 편집 요청', '모델의 현재 응답이 끝나면 PC 전용 편집 사본을 준비할까요?', 'takeover')
  if ((key==='i'||key==='m') && canIsolate(s,r)) {
    const lease=await readLease(api,r)
    const shell=key==='i'
    return {
      title:shell?'격리 셸':'격리 에이전트',
      watch:watchFor('handoff',{}),
      detail:[about,'대상 편집 사본',lease.folder,...lease.files,
        '로컬 이미지에서 한 번 처리합니다. 실행과 사본 저장은 각각 직접 확인합니다.'].join('\n'),
      confirm:'터미널로 전환해 직접 지시를 입력할까요?',
      async commit(){
        s.request=undefined
        await external(r,shell?'isolated-shell':'isolated-agent')
        s.message='격리 작업에서 돌아왔습니다. 편집 사본 수집은 Ctrl+B 후 h를 누르세요.'
      },
    }
  }
  if (supports(s, 'manual_handoff') && can('handoff') && ['enter', 'o', 'h'].includes(key)) {
    const lease = await readLease(api, r)
    const detail = '수동 편집 사본 · 지정된 파일만 편집하세요.\n' + json(lease)
    if (key === 'h') return request('편집 인계', '편집을 끝내고 저장한 사본을 수집할까요?', 'handoff', detail)
    const kind = key === 'enter' ? 'shell' : 'code'
    return {
      title: '직접 편집',
      watch:watchFor('handoff',{}),
      detail,
      confirm: kind === 'shell' ? '이 폴더에서 셸을 열까요?' : '이 폴더를 VS Code로 열까요?',
      commit: () => external(r, kind),
    }
  }
  if ((key === 'e' || key === ']') && r.input.graph) {
    const role = canvasQuestion(s, r)
    check(role, '이 질문은 PC 웹 캔버스에서 검토하고 부분 재실행하세요.')
    if (key === ']') {
      const questions = canvasQuestions(s, r)
      s.canvasQuestion = questions[(questions.indexOf(role) + 1) % questions.length].questionId
      s.panel = s.scroll = 0
      return
    }
    const recipient = [role.id, role.provider, role.model || '기본 모델', role.questionExpiresAt].join(' · ')
    return draft([recipient, role.question, '이 역할에만 답변을 전달하고 후속 단계를 다시 실행합니다.'].join('\n'), async memo => {
      const body = replyBody(r, role.id, answerText(memo, 4096))
      const plan = await api<CanvasPlan['summary']>('/flows/plan', body)
      check(plan.graphHash === r.graphHash && plan.rerun.includes(role.id) &&
        plan.roles.some(x => x.id === role.id && x.provider === role.provider && !x.reason) &&
        !plan.roles.some(x => isPaid(x.provider)), '전송 대상이 달라졌습니다. PC 웹 캔버스에서 다시 검토하세요.')
      const submission = flowRun.parse({ ...body, planHash: plan.planHash, allowSend: true })
      return prompt(
        '캔버스 답변과 부분 재실행 검토',
        [about, '수신자 · ' + recipient, role.question, '답변 · ' + body.reply.memo,
          '다시 실행 · ' + plan.rerun.join(', '), '이전 실행의 승인 권한이 종료됩니다.',
          plan.transfer, json(plan)].join('\n'),
        '답변과 자료를 전송하고 새 실행을 시작할까요?',
        '/flows/run', submission,
      )
    }, 4096)
  }
  if (key === 'e') {
    if (supports(s,'sessions') && can('revise_turn') && r.hostSessionId)
      return draft('검사·준비 작업을 닫고 새 실행에서 반영할 지시', async goal => {
        const url = '/sessions/' + id.parse(r.hostSessionId)
        const body = { parentId:r.id, stateVersion, reviseVersion:r.instructionVersion ?? r.turn ?? 1, goal, allowSend:true }
        const preview = await api<{context:{planHash:string}}>(url+'/preview',body)
        return prompt('지시 변경 검토', about+'\n'+json(preview),
          '기존 검사와 승인을 만료하고 새 지시로 다시 작업할까요?', url+'/messages',
          {...body,planHash:preview.context.planHash})
      })
    if (
      supports(s, 'sessions') &&
      r.questionId &&
      r.hostSessionId &&
      r.question &&
      !isPaid(r.route?.provider)
    )
      return draft(r.question, async (goal) => {
        const url = '/sessions/' + id.parse(r.hostSessionId)
        const body = { parentId: r.id, stateVersion, goal, allowSend: true, questionId: r.questionId }
        const preview = await api<{ context: { planHash: string } }>(url + '/preview', body)
        return prompt(
          '질문 답변',
          about + '\n' + json(preview),
          '선택한 모델로 답변과 자료를 전송할까요?',
          url + '/messages',
          { ...body, planHash: preview.context.planHash },
        )
      })
    const role = Object.values(r.team?.roles ?? {}).find((x) => x.questionId)
    if (supports(s, 'role_retry') && role && can('retry') && !r.input.graph)
      return draft(role.id + ' · ' + role.question, async (memo) => {
        const body = { stateVersion, role: role.id, answerId: role.questionId, memo }
        const preview = await api<{ planHash: string }>(base + '/retry/preview', body)
        return prompt(
          '역할 질문 답변',
          about + '\n' + json(preview),
          '답변을 전송하고 해당 역할을 재시도할까요?',
          base + '/retry',
          { ...body, planHash: preview.planHash },
        )
      })
  }
}
export function answerText(s: string, maxLength = 2048) {
  const value = s.trim()
  check(value && value.length <= maxLength && !looksSecret(value), '1~' + maxLength + '자, 비밀값이 없는 입력만 허용합니다.')
  return value
}

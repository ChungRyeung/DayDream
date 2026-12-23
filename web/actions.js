import {
  e,
  checked,
  opt,
  split,
  json,
  fold,
  roleName,
  errorText,
  tasks,
  pathInfo,
  clock,
  kv,
  providers,
  button,
  chip,
} from './ui.js'
import { fresh, choices } from './launch.js'
import { checkInfo, candidates } from './views.js'
import { diff } from './inspector.js'

export function receiptDetails(info) {
  const p = info.postEvidence
  const status = {
    running: '실행 중',
    passed: '통과',
    failed: '실패',
    interrupted: '중단',
    unverified: '미검증',
  }
  const input = { unchanged: '검사 사본과 일치', changed: '변경 감지', unconfirmed: '일치 여부 미확인' }
  return (
    kv('영수증 ID', info.id, true) +
    kv('파일 처리 상태', info.state) +
    kv('적용 후 검사', info.postTest ? (status[info.postTest] ?? info.postTest) : '결과 없음') +
    (p
      ? kv('검사 위치', '격리 사본') +
        kv('검사 당시 원본', input[p.input] ?? '확인 필요') +
        kv('기록 시각', clock(p.at)) +
        (p.reason ? kv('이유', errorText(p.reason)) : '') +
        (p.hash ? kv('검사 입력 지문', p.hash, true) : '')
      : '') +
    fold('영수증 전체 기록', json(info))
  )
}

const box = () => document.getElementById('modal')
const field = (id) => box().querySelector('#' + id)
const selection = (name) =>
  [...box().querySelectorAll('input[name="' + name + '"]:checked')].map((el) => el.value)
const consent = (id, text, on = false) =>
  `<label class="inline consent"><input type="checkbox" id="${id}"${checked(on)}>${e(text)}</label>`
const requireChecked = (id) => {
  if (field(id) && !field(id).checked) throw Error('내용을 검토한 뒤 확인란을 선택하세요.')
}
const memo = (text = '', limit = 2048) =>
  `<textarea id="memo" aria-label="내용" autofocus rows="4" maxlength="${limit}">${e(text)}</textarea>`
const groupList = (groups, initial = []) =>
  groups
    .map(
      (g) =>
        `<label class="inline group-line"><input type="checkbox" name="group" value="${e(g.id)}"${checked(g.required || !initial.length || initial.includes(g.id))}${g.required ? ' disabled' : ''}><span>${e(g.paths.join(' · '))}${g.required ? ' (의존성 필수)' : ''}</span></label>`,
    )
    .join('')
const chosenGroups = () => {
  const ids = selection('group')
  if (!ids.length) throw Error('한 묶음 이상 선택하세요.')
  return ids
}
export async function roleSkills(d, key, { dialog, post, paint }) {
  const role = d.roles[key]
  if (!d.dir.trim()) throw Error('먼저 작업 폴더를 입력하세요.')
  const { resources } = await post('/providers/probe', {
    dir: d.dir.trim(),
    provider: role.provider,
    skills: true,
    localOnly: d.localOnly,
  })
  const inventory = (kind, title) => {
    const items = resources[kind]
    return `<h3>${title} · ${items.length}개</h3>${items
      .map((item) => {
        const blocked = item.compatibility === 'blocked' || (kind === 'hooks' && !item.executable)
        return `<div class="card"><label class="inline"><input type="checkbox" name="${kind}" value="${e(item.id)}"${blocked ? ' disabled' : checked(split(role[kind]).includes(item.id))}><b>${e(item.name)}</b></label><p class="note">${e(item.source)} · ${e(item.compatibility || item.status)}${blocked ? ' · 선택 불가' : ''}</p>${fold('세부 정보', json(item))}</div>`
      })
      .join('')}`
  }
  dialog(
    (role.title || roleName(key)) + ' · ' + providers[role.provider],
    `<p>선택한 지시문은 실행할 때 모델에 전달됩니다.</p>${inventory('skills', '스킬')}${key === 'single' ? inventory('hooks', '호스트 훅') : ''}${resources.warnings?.length ? fold('확인 필요', json(resources.warnings)) : ''}`,
    '선택 저장',
    () => {
      for (const name of ['skills', 'hooks']) role[name] = selection(name).join(',')
      role.touched = true
      box().close()
      paint()
    },
  )
}
export async function runAction(s, el, { select, paint, dialog, get, post, mutate, toast }) {
  const { act, id, role, path, line, side } = el.dataset
  const r = s.run
  const root = '/runs/' + r.id
  const version = { stateVersion: r.stateVersion }
  const key = role || s.role
  const x = tasks(r)[key]
  const session = '/sessions/' + r.hostSessionId
  const receipt = '/receipts/' + r.receiptId
  const draft = r.id + '/' + key
  const send = (action, params = {}, message) =>
    mutate(root + '/' + action, { ...version, ...params }, message)
  const ask = (title, text, fn, css = 'primary') =>
    dialog(title, `<p>${e(text)}</p>${chip('folder', r.input.dir)}`, title, fn, css)
  switch (act) {
    case 'answer':
      document.getElementById('follow')?.focus()
      return
    case 'cancel':
      return ask(
        '실행 중지',
        '이 실행의 진행 중인 작업과 대기 중인 요청을 중지합니다.',
        () => send('cancel'),
        'danger',
      )
    case 'proceed':
      return ask('성공한 후보로 진행', '완료되지 않은 역할의 결과는 이번 선택에서 제외합니다.', () =>
        send('proceed'),
      )
    case 'resume':
    case 'pause':
      return send(act)
    case 'reject':
      return ask(
        '반려',
        '승인 절차를 중단합니다. 반려 후 잠시 동안 철회할 수 있습니다.',
        () => send('reject', { generation: r.generation ?? 0 }),
        'danger',
      )
    case 'withdraw':
      return send('withdraw', { decisionId: r.rejection.id }, '반려를 철회했습니다.')
    case 'takeover':
      return ask(
        '직접 편집 요청',
        '지금 실행 중인 모델의 응답이 끝나면 PC에서 수정할 별도 사본을 준비합니다. 수집을 마칠 때까지 검사와 다음 호출은 시작하지 않습니다.',
        () => send('takeover', {}, '직접 편집을 요청했습니다.'),
      )
    case 'handoff': {
      const info = await get(root + '/open')
      dialog(
        '직접 편집',
        `<p>이 폴더의 파일을 수정하고 저장한 뒤 제출하세요.</p>${pathInfo('편집할 폴더', info.folder)}${json(info.files)}`,
        '편집본 제출',
        () => send('handoff'),
      )
      return
    }
    case 'hooks': {
      const data = await get(root + '/hooks')
      dialog(
        '호스트 훅 검토',
        `<p>이 PC에서 아래 명령이 실행됩니다. 신뢰하는 프로젝트의 지시만 허용하세요.</p>${json(data.selected)}${kv('만료', clock(r.hookRequest.expiresAt))}
   <label>처리 방식<select id="decision">${r.input.graph ? '' : '<option value="disable">훅 없이 진행</option>'}<option value="allow_once">이번 한 번만 실행</option>${r.input.graph ? '' : '<option value="trust">같은 조건에서 실행 허용</option>'}<option value="cancel">작업 취소</option></select></label>`,
        '결정 제출',
        () => send('hooks', { fingerprint: r.hookRequest.fingerprint, decision: field('decision').value }),
      )
      return
    }
    case 'revoke':
      return ask('훅 승인 회수', '다음 실행부터 이 훅의 승인을 다시 묻습니다.', () => send('hooks/revoke'))
    case 'decide': {
      const t = r.tool,
        review = t.stage === 'review'
      const decide = (decision) =>
        mutate('/tool-requests/' + t.id + '/decision', {
          ...version,
          decision,
          fingerprint: t.fingerprint,
          acceptedChanges: decision === 'allow_once' && t.sensitive ? t.binding : undefined,
        })
      dialog(
        review ? '리뷰 담당에게 최종본 전달' : '검사 실행 검토',
        `<p>${review ? '저장본에 있던 변경까지 아래 리뷰 담당에게 보냅니다.' : '이 PC에서 테스트 코드가 실행됩니다. 신뢰하는 프로젝트만 허용하세요.'}</p>
    ${kv(
      review ? '수신자' : '실행 명령',
      review
        ? t.command
            .slice(1)
            .map((name) => providers[name] || name)
            .join(' · ')
        : t.command.join(' '),
      true,
    )}${kv('만료', clock(t.expiresAt))}${kv('허용 지문', t.fingerprint, true)}
    ${t.stage === 'candidate' && r.input.graph?.nodes.some((n) => n.kind === 'Check' && n.config.redGreen) ? '<p class="note">이번 허용은 기준본, 테스트 추가본, 구현 통합본, 전체 회귀를 최대 네 번 검사합니다. 자동 수정 뒤에는 다시 묻습니다.</p>' : ''}
    ${t.reviewPatch ? diff(t.reviewPatch) : ''}
    ${t.sensitive ? consent('sensitive', review ? '선행 변경을 검토했고 위 담당자에게 전송하는 데 동의합니다.' : '테스트 또는 설정 변경을 확인했습니다.') : ''}
    ${button('deny-tool', '거부하고 중단', '', 'danger')}`,
        review ? '한 번 전송' : '한 번 허용',
        () => {
          requireChecked('sensitive')
          return decide('allow_once')
        },
      )
      return
    }
    case 'deny-tool': {
      const t = r.tool
      return mutate('/tool-requests/' + t.id + '/decision', {
        ...version,
        decision: 'deny',
        fingerprint: t.fingerprint,
      })
    }
    case 'prepare': {
      const choices = candidates(r).filter(
        (c) => c.state === 'passed' && (!r.team?.winner || r.team.winner === c.id),
      )
      const pick =
        choices.find((c) => c.id === (role || r.team?.selected)) ||
        (!role && choices.length === 1 ? choices[0] : null)
      if (r.team && !pick) {
        if (!choices.length) throw Error('검사를 통과한 후보가 없습니다.')
        dialog(
          '후보 선택',
          choices
            .map((c) => button('prepare', roleName(c.id), 'code', 'wide', `data-role="${e(c.id)}"`))
            .join(''),
        )
        return
      }
      const initial = r.team?.selected === pick?.id ? r.team?.selectedGroups : []
      dialog(
        pick ? roleName(pick.id) + ' · 변경 묶음' : '최종본 다시 준비',
        `<p>선택한 변경을 기준으로 다시 검증합니다. 이 단계에서 원본 파일은 바뀌지 않습니다.</p>
    ${pick ? '<p class="note">선택을 해제한 파일은 제외됩니다. 필수로 표시된 묶음은 제외할 수 없습니다.</p>' + groupList(pick.groups, initial) + fold('묶음 ID와 경로', json(pick.groups)) + fold('후보 전체 변경', diff(pick.patch)) : ''}${consent('full', '캐시 없이 전체 검사')}`,
        '검증 시작',
        () =>
          send('prepare', {
            full: field('full').checked,
            candidate: pick?.id,
            groupIds: pick ? chosenGroups() : undefined,
          }),
      )
      return
    }
    case 'approve': {
      const final = await get(root + '/final')
      if (final.stateVersion !== r.stateVersion || final.reviewHash !== r.review?.reviewHash)
        throw Error('STALE_APPROVAL')
      const selected = candidates(r).find((c) => c.id === r.team?.selected)
      const selectedPatch = r.patchHash ? await get(root + '/diff') : null
      if (selectedPatch && selectedPatch.patchHash !== r.patchHash) throw Error('STALE_APPROVAL')
      const warning = final.staleReason
        ? `<p class="bad">승인할 수 없습니다. 다시 준비하세요. ${e(final.staleReason)}</p>`
        : ''
      dialog(
        '최종본 검토 및 승인',
        `${warning}${pathInfo('반영할 원본', final.root)}
   ${kv('브랜치', r.workspace?.branch || '브랜치 없음')}${kv('기준', r.input.base + ' · ' + r.input.expectedHash, true)}
   ${selected ? kv('후보', roleName(selected.id)) + kv('후보 검사', clock(selected.checkedAt)) : ''}
   ${selectedPatch ? fold('선택 결과와 기준의 차이', diff(selectedPatch.patch)) : ''}
   ${r.team?.reviews?.length ? fold('리뷰 판정과 근거', json(r.team.reviews)) : ''}
   <h3>현재 원본과 최종본의 차이</h3>
   ${kv('승인 세대', final.generation)}${kv('승인 만료', clock(final.expiresAt))}${kv('승인 지문', final.reviewHash, true)}
   ${kv('반영 파일', final.changed.join(' · '))}${final.oursDiffersFromBase ? '<p class="ask">기준 이후의 변경과 합쳐졌습니다.</p>' : ''}
   ${checkInfo(final.check)}${diff(final.patch)}${final.existing.length ? json(final.existing) + consent('existing', '기존 실패를 확인했으며 이를 포함해 반영합니다.') : ''}
   ${consent('post-test', '반영한 뒤 테스트 다시 실행', r.input.graph?.nodes?.find((n) => n.kind === 'Apply')?.config.postTest)}${consent('apply', '위 변경을 확인했고 원본 반영에 동의합니다.')}`,
        final.staleReason ? null : '백업 후 ' + final.changed.length + '개 파일에 적용',
        () => {
          requireChecked('existing')
          requireChecked('apply')
          return send('apply', {
            generation: final.generation,
            reviewHash: final.reviewHash,
            postTest: field('post-test').checked,
            acceptExisting: final.acceptExisting,
          })
        },
      )
      return
    }
    case 'undo':
    case 'receipt': {
      const info = await get(receipt)
      if (act === 'receipt') return dialog('적용 영수증', receiptDetails(info))
      dialog(
        '코드 되돌리기',
        `<p>선택한 변경 묶음을 적용 직전 상태로 복원합니다.</p>${groupList(info.groups.filter((g) => !g.restored))}${fold('영수증', json(info))}`,
        '선택한 변경 되돌리기',
        () => mutate(receipt + '/undo', { version: info.version, groups: chosenGroups() }),
        'danger',
      )
      return
    }
    case 'recover': {
      const info = await get(receipt + '/inspect')
      dialog(
        '복구 검토',
        `<p>복구할 원본 상태를 확인하세요. 백업을 기준으로 복구를 시도합니다.</p>${json(info.actual)}${fold('영수증', json(info.receipt))}${consent('recover', '관찰한 파일과 대상 경로를 확인했습니다.')}`,
        '복구 시도',
        () => {
          requireChecked('recover')
          return mutate(receipt + '/recover', {
            version: info.receipt.version,
            observation: info.observation,
          })
        },
        'danger',
      )
      return
    }
    case 'comment': {
      dialog(
        roleName(key) + ' · 줄 메모',
        `${kv(path, (side === 'old' ? '이전 ' : '변경 ') + line + '번 줄')}${memo()}<p class="muted">지금은 기록에만 저장합니다. 같은 역할을 다시 실행할 때 전송됩니다.</p>`,
        '메모 저장',
        () => {
          const text = field('memo').value.trim()
          if (!text) throw Error('메모 내용을 입력하세요.')
          return send(
            'comments',
            {
              role: key,
              attemptId: x.attemptId,
              patchHash: x.patchHash,
              path,
              side,
              line: Number(line),
              text,
            },
            '메모를 저장했습니다.',
          )
        },
      )
      return
    }
    case 'retry': {
      const list = choices(r.input, key)
      dialog(
        roleName(key) + ' 재실행',
        `${x.question ? `<p class="ask">${e(x.question)}</p>${kv('답변 기한', clock(x.questionExpiresAt))}` : ''}
   <label>${x.question ? '질문에 답하기' : '추가 지시 (선택)'}${memo(s.drafts.get(draft), 4096)}</label>
   <div class="pair"><label>제공자<select id="new-provider">${list.map((p) => opt(p, providers[p], x.provider)).join('')}</select></label>
    <label>모델<input id="new-model" placeholder="기본 모델" value="${e(x.model)}"></label></div>
    <label>스킬 ID (쉼표 구분)<input id="new-skills" value="${e((x.skills || []).join(', '))}"></label>
    <p class="note">이전 시도는 보존됩니다. 리뷰와 영향을 받는 후속 역할도 다시 실행될 수 있습니다.</p>`,
        '전송 전 검토',
        async () => {
          const assignment = {
            provider: field('new-provider').value,
            model: field('new-model').value.trim() || undefined,
            skills: split(field('new-skills').value),
          }
          const body = {
            ...version,
            role: key,
            answerId: x.questionId,
            memo: field('memo').value.trim() || undefined,
            assignment,
          }
          if (x.questionId && !body.memo) throw Error('질문에 대한 답을 입력하세요.')
          if (['ollama', 'lmstudio'].includes(assignment.provider) && !assignment.model)
            throw Error('MODEL_REQUIRED')
          const plan = await post(root + '/retry/preview', body)
          if (!plan.planHash) throw Error('PLAN_CHANGED')
          dialog(
            '재실행 전송 범위',
            `<p>${e(plan.transfer)}</p>${kv('추가 지시', body.memo)}${kv('줄 메모', plan.lineComments?.length || 0)}
     ${(plan.roles || []).map((v) => kv(roleName(v.id), [providers[v.provider], v.model, v.reuse ? '이전 결과 재사용' : v.reason || '다시 실행'].filter(Boolean).join(' · '))).join('')}
     ${fold('계획과 전달 자료', json(plan), true)}`,
            '확인하고 재실행',
            async () => {
              await mutate(
                root + '/retry',
                { ...body, planHash: plan.planHash },
                '새 실행을 시작했습니다.',
                true,
              )
              s.drafts.delete(draft)
            },
          )
        },
      )
      field('new-provider').addEventListener('change', () => {
        field('new-model').value = ''
        field('new-skills').value = ''
      })
      return
    }
    case 'message':
    case 'next-turn': {
      const goal = s.drafts.get(draft)?.trim()
      if (!goal) throw Error('전달할 내용을 입력하세요.')
      const next = act === 'next-turn'
      const body = { ...version, parentId: r.id, allowSend: true, goal, questionId: r.questionId, next }
      const plan = next ? null : await post(session + '/preview', body)
      dialog(
        next ? '다음 턴 예약' : '전송 전 검토',
        `${kv('수신자', providers[x.provider])}<p>${e(goal)}</p>${plan ? fold('전송 계획과 자료', json(plan), true) : '<p>현재 작업이 완료된 뒤 결과를 포함해 같은 세션으로 전송합니다.</p>'}`,
        next ? '예약' : '확인하고 전송',
        async () => {
          await mutate(
            session + '/messages',
            { ...body, planHash: plan?.context?.planHash },
            next ? '다음 턴을 예약했습니다.' : '후속 실행을 시작했습니다.',
            !next,
          )
          s.drafts.delete(draft)
          paint()
        },
      )
      return
    }
    case 'pin':
    case 'exclude':
    case 'forget':
    case 'reset': {
      const revision = s.detail.context.memory.revision
      const prompt = {
        pin: '고정할 규칙',
        exclude: '자료 제외',
        forget: '이 기억을 삭제할까요?',
        reset: '세션 기억을 모두 비울까요?',
      }[act]
      dialog(
        prompt,
        act === 'pin'
          ? memo() +
              '<label>유효 시간 (1~8760시간, 비우면 만료 없음)<input id="pin-hours" type="number" min="1" max="8760" step="1"></label>'
          : act === 'exclude'
            ? `<label>다음 턴에서 제외할 자료<select autofocus id="memo">${opt('history', '이전 대화와 요약')}${(s.detail.context.context.files ?? []).map((f) => opt(f.path, '파일 · ' + f.path)).join('')}${(s.detail.context.context.skills ?? []).map((i) => opt(i.id, '스킬 · ' + i.name + ' · ' + i.source)).join('')}${(s.detail.context.context.references ?? []).map((id) => opt(id, '이전 턴 · ' + id)).join('')}</select></label><p>해당 자료가 섞인 요약과 이전 수정안도 다음 전송에서 제외합니다. 이미 보낸 내용은 회수되지 않습니다.</p>`
            : '<p>이후 실행부터 적용됩니다.</p>',
        '확인',
        () =>
          mutate(session + '/context', {
            revision,
            action: act,
            item: id,
            text: field('memo')?.value.trim(),
            hours: act === 'pin' && field('pin-hours').value ? Number(field('pin-hours').value) : undefined,
          }),
      )
      return
    }
    case 'scan': {
      const info = await post('/providers/probe', {
        dir: r.input.dir,
        provider: x.provider,
        localOnly: r.input.localOnly,
        skills: true,
      })
      dialog('현재 설치 정보', json(info.resources))
      return
    }
    case 'fork': {
      const input = r.input
      s.d = {
        ...fresh(),
        recipe: 'single',
        dir: input.dir,
        files: input.files.join('\n'),
        tests: input.tests.join('\n'),
        base: input.base,
        localOnly: !!input.localOnly,
        checkpoint: r.id,
      }
      select()
      paint()
      toast('체크포인트에서 분기할 새 작업을 입력하세요.')
      return
    }
  }
}

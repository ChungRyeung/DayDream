import { fresh, normalize } from './launch.js'
import { badge, clock, compact, e, errorText, isPaid, kv, opt, paidHosts, providers } from './ui.js'

// Only human-reviewed, plain text instructions can enter a detached draft.
// This local rejection screen is additive to the existing server-side checks.
function sensitive(value) {
  if (typeof value !== 'string' || !value.isWellFormed() || value.length > 8192) return true
  const text = value.normalize('NFKC')
  return (
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(text) ||
    /-----BEGIN |\b(?:bearer|basic)\s+\S+|\b(?:sk-|gh[pousr]_|github_pat_|xai-|AIza|xox[baprs]-|AKIA|ASIA)[\w-]{8,}/i.test(text) ||
    /(?:api[_ -]?key|password|passwd|token|authorization|secret|cookie|credential|비밀번호|인증키|토큰)["'\s]*[:=]/i.test(text) ||
    /(?:[A-Za-z0-9_-]{12,}\.){2}[A-Za-z0-9_-]{8,}|[A-Za-z0-9_+/=-]{36,}/.test(text) ||
    /(?:[A-Z]:[\\/]|\\\\[^\\\s]+\\|\/(?:users|home)\/|\bhttps?:\/\/|[^\s@]+@[^\s@]+\.[^\s@]+)/i.test(text)
  )
}

export function apiDraft(app, node, current, remember) {
  const { dialog, post, modal, previewDraft } = app
  const field = (id) => modal.querySelector('#api-draft-' + id)
  const instruction = node.config.instruction?.trim()
  if (!instruction) throw Error('선택한 에이전트의 추가 지시를 먼저 작성하세요.')
  if (sensitive(instruction))
    throw Error('주소·연락처·인증 정보 또는 긴 식별자가 포함된 지시는 옮길 수 없습니다.')
  dialog(
    '선택한 지시로 API 단일 실행 준비',
    kv('선택한 노드', node.id) +
      `<p class="prose">${e(instruction)}</p>
       <p>위 지시만 별도 초안에 넣습니다. 작업 폴더, 파일, 공통 목표, 기억, 스킬, 훅, 이전 응답은 가져오지 않습니다.</p>
       <label>등록한 API 선택<select id="api-draft-provider" autocomplete="off">
         <option value="">제공자를 선택하세요</option>
         ${Object.keys(paidHosts).map((p) => opt(p, providers[p], '')).join('')}
       </select></label>
       <p class="note">기존 PC 연결에서 모델 목록을 읽습니다. 이 단계에서는 요금이 발생하지 않습니다.</p>
       <label class="inline"><input id="api-draft-review" type="checkbox" autocomplete="off">
         지시에 개인정보와 외부 전송이 금지된 내용이 없음을 확인했습니다.</label>`,
    '단일 실행 초안 열기',
    async () => {
      current()
      const provider = field('provider').value
      if (!isPaid(provider)) throw Error('별도 과금 API를 선택하세요.')
      if (!field('review').checked) throw Error('지시 내용을 확인하세요.')
      const { profiles } = await post('/providers/probe', { provider, localOnly: false })
      current()
      const profile = profiles.find((p) => p.provider === provider && p.mode === 'paid_single')
      if (!profile?.available || profile.modelSource !== 'api-config' || !profile.models?.length)
        throw Error(errorText(profile?.reasons?.[0] || 'DIRECT_API_DISABLED') + ' PC의 연결 상태에서 설정하세요.')
      dialog(
        'API 단일 실행 초안 · 제안만 받기',
        kv('수신자', providers[provider] + ' · ' + paidHosts[provider]) +
          `<label>등록한 모델<select id="api-draft-model" autocomplete="off">
             <option value="">모델을 선택하세요</option>
             ${profile.models.map((m) => opt(m, m, '')).join('')}
           </select></label>
           <label>작업 지시<textarea id="api-draft-goal" rows="5" maxlength="8192" autocomplete="off" spellcheck="false">${e(instruction)}</textarea></label>
           <p class="note">초안에서 지시를 바꿔도 캔버스에는 반영되지 않습니다. 이번 요청에 허용할 파일을 직접 지정하세요.</p>
           <label>작업 폴더<input id="api-draft-dir" placeholder="D:\\Projects\\my-app" autocomplete="off" spellcheck="false"></label>
           <label>코드 파일<textarea id="api-draft-files" rows="3" placeholder="폴더 안의 상대 경로를 한 줄에 하나씩 입력" autocomplete="off" spellcheck="false"></textarea></label>
           <p class="note">다음 화면에서 전송할 파일과 비용 안내를 확인하고 별도 과금에 동의해야 실행됩니다.</p>`,
        '전송 전 검토',
        () => {
          current()
          const model = field('model').value
          if (!model || !profile.models.includes(model)) throw Error('등록된 모델을 선택하세요.')
          const goal = field('goal').value.trim()
          if (sensitive(goal)) throw Error('주소·연락처·인증 정보 또는 긴 식별자를 지시에서 제거하세요.')
          const draft = Object.assign(fresh(), {
            recipe: 'single',
            dir: field('dir').value.trim(),
            files: field('files').value.trim(),
            goal,
            profiles: [{ provider, available: true, models: [model] }],
          })
          normalize(draft)
          Object.assign(draft.roles.single, { provider, model })
          return previewDraft(draft, {
            guard(body) {
              current()
              if (body.recipe !== 'single' || body.scope !== 'proposal_only' ||
                  body.provider !== provider || body.model !== model || !isPaid(provider) ||
                  body.team || body.graph || body.localOnly || body.nativeCodex || body.checkpoint ||
                  body.skills?.length || body.hooks?.length || body.tests?.length || body.goal !== goal)
                throw Error('DIRECT_SCOPE_DENIED')
            },
            remember: (id) => remember({ id, provider, model }),
          })
        },
      )
    },
  )
}

export async function apiReference(app, ref, current, openRun) {
  if (!ref || !isPaid(ref.provider)) throw Error('현재 초안에 연결된 단일 실행이 없습니다.')
  const run = await app.get('/runs/' + encodeURIComponent(ref.id))
  current()
  if (
    run.id !== ref.id || run.input?.recipe !== 'single' || run.input.scope !== 'proposal_only' ||
    run.input.provider !== ref.provider || run.input.model !== ref.model || run.team
  ) throw Error('PLAN_CHANGED')
  const ready = run.delivery === 'completed' && !!run.summary
  const text = ready && !sensitive(run.summary)
    ? run.summary
    : ready ? '요약에 민감할 수 있는 내용이 있어 표시하지 않습니다.' : '현재 표시할 요약이 없습니다.'
  app.dialog(
    '별도 API 실행 참고',
    `<div class="row"><b>${e(providers[ref.provider])}</b>${badge(run.state)}</div>
     <p class="note">${e(ref.model)} · ${clock(run.createdAt)} · ${compact(run.id)}</p>
     <p class="prose">${e(text)}</p>
     <p class="note">참고용 응답입니다. 노드 지시나 배선에 자동으로 들어가지 않습니다. 필요한 내용만 직접 작성하세요.</p>`,
    '집중 화면에서 보기',
    async () => {
      current()
      await openRun(run.id)
    },
  )
}

import { branchPreview } from './canvas-advanced.js'
import { e, icon, providers, roleName } from './ui.js'

const supported = new Set(['codex', 'claude', 'ollama'])
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(id)
const validStamp = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
const selectionError = '참여 CLI의 대상과 실행 계획을 다시 확인하세요.'

// Each confirmation captures its own immutable allow-list. The choices are
// deliberately absent from the draft, saved graph, outbox and reply/retry calls.
function recipients(path, body) {
  const allowed = new Map()
  if (!body || body.reply || body.automation || body.botId || body.localInference) return allowed
  const flow = path === '/flows/run'
  const localOnly = body.localOnly || body.graph?.localOnly
  function add(id, config, name) {
    if (
      !validId(id) ||
      !supported.has(config?.provider) ||
      config.outputTokens != null ||
      config.localSteps != null ||
      (localOnly && config.provider !== 'ollama')
    )
      return
    const steer = config.provider === 'codex' && !!config.model &&
      (flow
        ? ['code', 'test', 'plan'].includes(config.role)
        : ['code', 'test', 'plan', 'A', 'B'].includes(id))
    const resume=steer&&!body.rerun&&!config.skills?.length&&!config.hooks?.length&&!config.context&&
      ['code','test','A','B'].includes(flow?config.role:id)
    allowed.set(id, { provider: config.provider, name, steer,resume })
  }
  if (flow && body.graph?.nodes) {
    const { skipped } = branchPreview(body.graph, body.answers)
    for (const node of body.graph.nodes) {
      if (node.kind === 'Agent' && !skipped.has(node.id))
        add(node.id, node.config, node.label || roleName(node.id))
    }
  } else if (path === '/runs' && body.recipe !== 'single' && body.team?.roles) {
    for (const [id, role] of Object.entries(body.team.roles)) add(id, role, roleName(id))
  }
  return allowed
}

function validate(ids, allowed) {
  if (ids.length > 32) throw Error('한 번에 최대 32개 역할만 참여 CLI로 선택할 수 있습니다.')
  if (new Set(ids).size !== ids.length || ids.some((id) => !validId(id) || !allowed.has(id)))
    throw Error(selectionError)
}

export function ttyHeaders(path, body, ids = []) {
  if (!ids.length) return {}
  const allowed = recipients(path, body)
  const manual = [], picks = []
  for (const id of ids) {
    if (validId(id)) manual.push(id)
    else {
      const [mode,role,stamp,source,extra]=String(id).split('/')
      if (!['steer','question','archive'].includes(mode) || !allowed.get(role)?.steer ||
          (mode!=='steer'&&!allowed.get(role)?.resume)||!validStamp(stamp) || extra !== undefined||
          (source!==undefined&&(mode!=='archive'||!validSource(source))))
        throw Error(selectionError)
      picks.push({role,stamp,...(mode==='question'?{questionThread:true}:{}),
        ...(mode==='archive'?{archive:true,...(source?{fromRun:source}:{})}:{})})
    }
  }
  validate([...manual, ...picks.map((p) => p.role)], allowed)
  return {
    ...(manual.length ? { 'X-Canvas-Interactive': JSON.stringify(manual) } : {}),
    ...(picks.length ? { 'X-Canvas-Codex-Steer': JSON.stringify(picks) } : {}),
  }
}

const validSource=v=>/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v)
export function ttyPicker(path, body, plan) {
  const allowed = recipients(path, body)
  const roles = (plan.roles || []).filter(
    ({ id, provider, reason, reuse }) =>
      allowed.has(id) &&
      provider === allowed.get(id).provider &&
      !reason &&
      !reuse &&
      !plan.reuse?.includes(id) &&
      (!Array.isArray(plan.rerun) || plan.rerun.includes(id)),
  )
  const eligible = new Set(roles.map(({ id }) => id))
  const native = new Map(roles
    .filter(({ id, nativeStamp }) => allowed.get(id).steer && validStamp(nativeStamp))
    .map(({ id, nativeStamp }) => [id, nativeStamp]))
  const resumable=new Set(roles.filter(r=>native.has(r.id)&&allowed.get(r.id)?.resume&&
    !r.context&&!r.skills?.length&&!r.hooks?.length&&!r.memories?.length).map(r=>r.id))
  const usesMemory=(plan.roles||[]).some(r=>r.memories?.length||r.memoryIds?.length)
  const steering = native.size
    ? `<p><b>Codex 자동 실행 중 개입</b> · 이번 실행에서 선택한 노드의 첫 호출만</p>
       <div class="tty-choices">${[...native.keys()].map((id) =>
         `<label class="tty-option">
            <input type="checkbox" autocomplete="off" data-steer-role="${e(id)}">
            <span><b>${e(allowed.get(id).name)}</b> <code>${e(id)}</code></span>
            <span>현재 턴에 지시</span>
          </label>`).join('')}</div>
       <p class="note">공식 Codex App Server의 임시 대화에서 실행합니다. 작업 중 추가 지시를 보낼 수 있고 응답이 끝나면 자동으로 이어집니다. 같은 역할에서 직접 조작과 함께 선택할 수 없습니다.</p>
       ${resumable.size?`<p><b>Codex에 대화 저장 후 질문 이어가기</b></p>
         <div class="tty-choices">${[...resumable].map(id=>`<label class="tty-option"><input type="checkbox" autocomplete="off" data-question-role="${e(id)}">
           <span>${e(allowed.get(id).name)} · ${e(id)}</span><span>이 역할의 대화 저장</span></label>`).join('')}</div>
         <p class="note">선택한 역할의 파일과 지시가 Codex에 저장됩니다. 질문이 오면 같은 역할에 답할 때 다시 동의해야 합니다.</p>
         ${usesMemory?'<p>프로젝트 기억이 있는 흐름은 다른 실행으로 대화를 연결할 수 없습니다.</p>':`<details><summary>Codex 역할 대화 저장 · 다른 실행에서 이어가기</summary>
         <p>같은 프로젝트, 자료, 역할과 계정에서 이전 대화 전체를 사용할 수 있습니다. 아래 역할을 선택하면 공식 Codex에 대화가 남고, 정상 응답 뒤 PC에 7일간 연결을 저장합니다. 이전 실행 ID를 비워 두면 새 대화를 시작합니다.</p>
         ${[...resumable].map(id=>`<div data-history-entry><label class="tty-option"><input type="checkbox" autocomplete="off" data-archive-role="${e(id)}"><span>${e(allowed.get(id).name)} · ${e(id)}</span><span>저장과 재개에 동의</span></label>
         <label>이전 실행 ID <input type="text" maxlength="36" data-history-run autocomplete="off" placeholder="선택 사항 · 작업 폴더 탭에서 복사"></label></div>`).join('')}
         <p>한 번 재개를 시도한 연결은 다시 쓰지 않습니다. 독립 리뷰와 자동화, 부분 재실행은 제외합니다. 임시 대화, 질문 전용 저장, 직접 조작과 중복 선택할 수 없습니다. 저장 중 동적 도구는 꺼지며 추가 지시나 질문으로 끝난 호출은 다음 실행에 연결하지 않습니다.</p>
         </details>`}`:''}`
    : ''
  const rows = roles.map(({ id, provider, model }) => {
    const { name } = allowed.get(id)
    return `<label class="tty-option">
      <input type="checkbox" autocomplete="off" data-tty-role="${e(id)}">
      <span><b>${e(name)}</b>${name === id ? '' : ` <code>${e(id)}</code>`}</span>
      <span>${e(providers[provider])}${model ? ' · ' + e(model) : ''}</span>
    </label>`
  })
  return {
    html: rows.length
      ? `<fieldset class="tty-picker">
      <legend>${icon('terminal', 16)} 참여 CLI <small>선택 사항 · 이번 실행만</small></legend>
      <p>선택한 역할은 라이브 스튜디오에서 직접 조작하는 공식 CLI로 실행합니다. 나머지 역할은 기존 방식으로 자동 실행합니다.</p>
      <div class="tty-choices">${rows.join('')}</div>
      <p class="note">본인 계정으로 인증과 권한을 직접 확인하세요. 작업은 Enter로 보내고, 응답을 선택해 채택해야 다음 단계로 넘어갑니다. 대기 한도는 15분이며 분기·반복 기한이 더 이르면 그 기한을 따릅니다.</p>
      <p class="note">리뷰에 참여하면 공식 자동 검토를 한 번 더 실행하므로 추가 호출이 필요합니다. 원본 적용에는 별도 승인이 필요합니다.</p>
      ${steering}
    </fieldset>`
      : '',
    selected(modal) {
      if (!eligible.size) return []
      const ids = [...modal.querySelectorAll('.tty-picker [data-tty-role]:checked')].map(
        (el) => el.dataset.ttyRole,
      )
      validate(ids, eligible)
      if (!native.size) return ids
      const steer = [...modal.querySelectorAll('.tty-picker [data-steer-role]:checked')].map(
        (el) => el.dataset.steerRole,
      )
      validate(steer, native)
      const question=[...modal.querySelectorAll('.tty-picker [data-question-role]:checked')].map(el=>el.dataset.questionRole)
      validate(question,resumable)
      if (steer.some((id) => ids.includes(id)))
        throw Error('같은 역할에서는 참여 CLI와 Codex 자동 실행 중 개입 중 하나만 선택하세요.')
      const archives=[...modal.querySelectorAll('.tty-picker [data-history-entry]')].flatMap(row=>{
        const check=row.querySelector('[data-archive-role]'),val=row.querySelector('[data-history-run]').value.trim()
        if(!check.checked&&!val)return []
        if(!check.checked)throw Error('이전 대화를 이어가려면 해당 역할의 저장과 재개 동의를 선택하세요.')
        if(val&&!validSource(val))throw Error('이전 실행 ID 전체를 입력하세요.')
        return [{id:check.dataset.archiveRole,source:val.toLowerCase()}]
      })
      const saved=archives.map(row=>row.id)
      validate(saved,resumable)
      validate([...ids, ...steer,...question,...saved], eligible)
      return [...ids, ...steer.map((id) => 'steer/' + id + '/' + native.get(id)),
        ...archives.map(({id,source})=>'archive/'+id+'/'+native.get(id)+(source?'/'+source:'')),
        ...question.map(id=>'question/'+id+'/'+native.get(id))]
    },
  }
}

import { branchPreview } from './canvas-advanced.js'
import { e, icon, providers, roleName } from './ui.js'

const supported = new Set(['codex', 'claude', 'ollama'])
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(id)
const selectionError = '참여 CLI의 대상과 실행 계획을 다시 확인하세요.'

// Each confirmation captures its own immutable allow-list. The choices are
// deliberately absent from the draft, saved graph, outbox and reply/retry calls.
function recipients(path, body) {
  const allowed = new Map()
  if (!body || body.reply || body.automation || body.botId || body.localInference) return allowed
  const flow = path === '/flows/run'
  const localOnly = body.localOnly || body.graph?.localOnly
  function add(id, config, name) {
    if (!validId(id) || !supported.has(config?.provider) || (localOnly && config.provider !== 'ollama'))
      return
    allowed.set(id, { provider: config.provider, name })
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
  validate(ids, recipients(path, body))
  return { 'X-Canvas-Interactive': JSON.stringify(ids) }
}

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
    </fieldset>`
      : '',
    selected(modal) {
      if (!eligible.size) return []
      const ids = [...modal.querySelectorAll('.tty-picker [data-tty-role]:checked')].map(
        (el) => el.dataset.ttyRole,
      )
      validate(ids, eligible)
      return ids
    },
  }
}

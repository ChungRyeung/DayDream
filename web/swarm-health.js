import { workspaceCode, workspaceTests, maybeSecret } from './graph.js'
import { tokenCount } from './usage-report.js'
import { e } from './ui.js'

// Count overlap without putting paths or any source text into the compact tree.
// Candidate writers in a competition intentionally work on separate copies.
export function swarmConflicts(graph) {
  const owners = new Map(),
    conflicts = new Map()
  const nodes = graph?.nodes ?? []
  const ws = nodes.find((n) => n.kind === 'Workspace')?.config
  if (nodes.some((n) => n.kind === 'Check' && n.config?.mode === 'compete')) return conflicts
  for (const { id, kind, config: c } of nodes) {
    if (kind !== 'Agent' || !['code', 'test'].includes(c?.role) || c.research) continue
    const paths = c.paths?.length ? c.paths : c.role === 'code' ? workspaceCode(ws) : workspaceTests(ws)
    for (const path of paths) {
      const key = path.replaceAll('\\', '/').normalize().toLowerCase()
      if (!owners.has(key)) owners.set(key, new Set())
      owners.get(key).add(id)
    }
  }
  for (const set of owners.values())
    if (set.size > 1) for (const id of set) conflicts.set(id, (conflicts.get(id) ?? 0) + 1)
  return conflicts
}

export function swarmCost(id, run, live) {
  const role = run?.team?.roles?.[id]
  if (!role || role.sourceAttempt) return
  const m = live?.runId === run.id ? live?.budget?.meters?.[id] : null
  const total=m?.attemptUsage??role.attemptUsage
  if(total)return total.input_tokens!=null&&total.output_tokens!=null?total.input_tokens+total.output_tokens:undefined
  const u = role.usage
  const row = u
    ? {
        input: u.input_tokens,
        output: u.output_tokens,
        cached: u.cached_input_tokens,
        written: u.cache_write_tokens,
        cacheBasis:
          u.cacheBasis ??
          (['claude', 'anthropic-api'].includes(role.provider) ? 'separate-field' : undefined),
      }
    : m
  if (!row) return
  const tokens = tokenCount({ ...row, provider: role.provider })
  return Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : undefined
}

export function localCandidate(run, id) {
  const role = run?.team?.roles?.[id]
  if (!role || role.provider === 'isolated' || run.input?.automation) return
  const choice = Object.entries(run.team.roles).find(
    ([key, other]) =>
      key !== id &&
      other.state === 'completed' &&
      !other.sourceAttempt &&
      local.includes(other.provider) &&
      other.model &&
      validate(other.model) &&
      (other.provider !== role.provider || other.model !== role.model),
  )
  if (choice) return { provider: choice[1].provider, model: choice[1].model }
}
export function swarmFallback(row, run, live) {
  if (!run) return ''
  const stale = live?.runId !== run.id
  const limited = !stale && live?.budget?.meters?.[row.id]?.limited
  if (!limited && row.state !== 'error') return ''
  const role = run.team?.roles?.[row.id]
  if (!role?.provider || role.provider === 'isolated' || run.input?.automation) return '원인 확인'
  const alt = localCandidate(run, row.id)
  return (
    (limited ? '한도 · ' : '') +
    (alt
      ? (alt.provider === 'ollama' ? 'Ollama' : 'LM Studio') + ' 재배정 검토'
      : local.includes(role.provider)
        ? '다른 로컬 모델 검토'
        : '로컬 모델 검토')
  )
}

export function swarmSummary(row, run) {
  const notes = []
  if (run) {
    if (row.size > 1) notes.push('팀 ' + row.complete + '/' + row.size + ' 완료')
    if (row.reported)
      notes.push((row.reported < row.size ? '일부 ' : '') + row.tokens.toLocaleString('ko-KR') + ' 토큰')
    if (row.fallback) notes.push(row.fallback)
  }
  if (row.overlap) notes.push('담당 파일 중복 ' + row.overlap + '개')
  return notes.join(' · ')
}

const key = 'daydream.agent-roster.v1'
const local = ['ollama', 'lmstudio']
const allowed = [...local, 'gemini', 'claude', 'codex']
const validate = (text) =>
  typeof text === 'string' &&
  text.length <= 160 &&
  !maybeSecret.test(text) &&
  /^[\p{L}0-9_ .:@/+()-]*$/u.test(text) &&
  !/^[/.]|@|:\/|sk-|github_pat_|gh[pousr]_/i.test(text)

export function roster(graph) {
  return graph.nodes
    .filter((n) => n.kind === 'Agent')
    .map(({ id, config: c }) => {
      if (
        !validate(id) ||
        !allowed.includes(c.provider) ||
        !validate(c.model ?? '') ||
        !['plan', 'review', 'test', 'code'].includes(c.role)
      )
        throw Error('일반 CLI와 로컬 모델의 팀만 저장할 수 있습니다. 모델 ID를 확인하세요.')
      return { id, role: c.role, provider: c.provider, model: c.model ?? '' }
    })
}

export function applyRoster(g, template) {
  const current = roster(g)
  if (!Array.isArray(template) || current.length !== template.length || !template.length)
    throw Error('같은 역할 구성을 가진 흐름에만 적용할 수 있습니다.')
  const changes = []
  for (const { id, role, provider, model } of current) {
    const matches = template.filter((a) => a?.id === id && a.role === role)
    const next = matches[0]
    if (
      matches.length !== 1 ||
      !allowed.includes(next.provider) ||
      !validate(next.model) ||
      (g.localOnly && !local.includes(next.provider)) ||
      (local.includes(next.provider) && !next.model)
    )
      throw Error('역할 ID, 모델, 로컬 전용 조건을 확인하세요.')
    if (provider === next.provider && model === next.model) continue
    const n = g.nodes.find((item) => item.id === id)
    const c = n.config
    if (
      g.costPlan ||
      g.fragments?.length ||
      c.settingPin ||
      c.research ||
      c.localSteps ||
      c.effort ||
      c.outputTokens ||
      c.memoryIds?.length ||
      c.nativeCodex ||
      c.localCheck ||
      c.localDetail ||
      c.hooks?.length ||
      c.skills?.length ||
      g.edges.some((edge) => edge.to === id + '.settings')
    )
      throw Error('고정 설정, 스킬, 훅, 비용이나 실행 제한이 있는 역할은 노드에서 직접 변경하세요.')
    changes.push([c, next])
  }
  for (const [config, next] of changes)
    Object.assign(config, { provider: next.provider, model: next.model, modelMode: 'replace' })
  return changes.length
}

export function rosterDialog({ initial, modal, dialog, verify, commit, toast }) {
  const current = roster(initial)
  let saved = []
  try {
    const parsed = JSON.parse(localStorage.getItem(key))
    if (Array.isArray(parsed))
      saved = parsed.filter((x) => x?.name && validate(x.name) && Array.isArray(x.roles)).slice(0, 12)
  } catch {}
  const rows = (roles) =>
    roles
      .slice(0, 64)
      .map((a) => `<li>${e(a?.id)} · ${e(a?.provider)} · ${e(a?.model || '기본 모델')}</li>`)
      .join('')
  const body = `<p>이 PC에 역할 ID와 종류, 연결과 모델만 저장합니다. 배선까지 보관하려면 캔버스의 저장을 사용하세요.</p>
    <details><summary>현재 구성 · ${current.length}명</summary><ul>${rows(current)}</ul></details>
    <label>구성 선택<select id="sw-roster"><option value="">현재 구성 저장</option>
    ${saved.map((x, i) => `<option value="${i}">${e(x.name)}</option>`).join('')}</select></label>
    <label id="sw-name">새 이름<input maxlength="40" autocomplete="off" placeholder="예시 · 리뷰 팀"></label>
    <div id="sw-compare"></div><p>초안만 변경합니다. 연결, 전달 자료와 모델을 실행 검토에서 다시 확인하세요.</p>`
  dialog('팀 구성 관리', body, '확인', () => {
    verify()
    const value = modal.querySelector('#sw-roster').value
    if (value === '') {
      const name = modal.querySelector('#sw-name input').value.trim()
      if (!name || !validate(name) || saved.some((x) => x.name === name))
        throw Error('사용하지 않은 짧은 이름을 입력하세요. 인증 정보는 포함하지 마세요.')
      if (saved.length >= 12) throw Error('팀 구성을 먼저 삭제하세요. 최대 12개입니다.')
      localStorage.setItem(key, JSON.stringify([{ name, roles: current }, ...saved]))
      toast('팀 구성을 저장했습니다.')
    } else if (modal.querySelector('#sw-delete')?.checked) {
      saved.splice(Number(value), 1)
      localStorage.setItem(key, JSON.stringify(saved))
      toast('팀 구성을 삭제했습니다.')
    } else {
      let count = 0
      commit((g) => {
        count = applyRoster(g, saved[Number(value)].roles)
      })
      toast(count + '개 역할 변경 · 실행 검토에서 수신자를 확인하세요.')
    }
    modal.close()
  })
  const select = modal.querySelector('#sw-roster')
  select.onchange = () => {
    const selected = select.value === '' ? null : saved[Number(select.value)]
    modal.querySelector('#sw-name').hidden = !!selected
    modal.querySelector('#sw-compare').innerHTML = selected
      ? `<b>확인하면 다음 구성을 초안에 적용합니다</b><ul>${rows(selected.roles)}</ul>
      <label class="inline"><input id="sw-delete" type="checkbox">적용 대신 이 구성 삭제</label>`
      : ''
  }
}

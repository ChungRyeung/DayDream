import { maybeSecret } from './graph.js'
import { e, icon, label, providers, roleName } from './ui.js'
import { rolesKO } from './canvas-model.js'
import {swarmConflicts,swarmCost,swarmFallback,swarmSummary} from './swarm-health.js'
import { roleAttempts } from './attempts.js'

const monograms = {
  codex: 'Co', claude: 'Cl', gemini: 'Ge', ollama: 'Ol', lmstudio: 'LM', antigravity: 'Ag',
  isolated: 'Is', manual: 'Ed', 'openai-api': 'OA', 'anthropic-api': 'An', 'gemini-api': 'GA', 'xai-api': 'xA',
}
const hostLinks = { Merge: '병합', Check: '검사', Condition: '조건', Retry: '재시도' }
const inputNames = { plan: '계획', results: '결과', reference: '참고', target: '검토 대상', when: '실행 조건' }
const symbols = { plan: 'list', code: 'code', review: 'shield', test: 'check' }
const marks = { running: 'play', done: 'tick', error: 'warn', wait: 'timer', skipped: 'minus' }
const crown = '<svg class="swarm-crown" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">' +
  '<path fill="currentColor" d="M1 4.5 5 7l3-5 3 5 4-2.5-1.5 7h-11zM3 12.5h10V14H3z"/></svg>'
const own = (obj, key) => obj && Object.hasOwn(obj, key) ? obj[key] : undefined
const list = value => Array.isArray(value) ? value : []
const secret = value => maybeSecret.test(value) ||
  /(?:sk-|gh[pousr]_|github_pat_|(?:AKIA|ASIA))[\w-]{16,}|AIza[\w-]{32,}|[\w.+-]+@[\w.-]+\.[a-z]{2,}|:\/\/|[a-z]:[\\/]|^[/\\]/i.test(value)
const safeId = id => typeof id === 'string' && /^[A-Za-z][\w-]{0,39}$/.test(id) &&
  !Object.hasOwn(Object.prototype, id) && id !== 'prototype' && !secret(id)
const caption = value => typeof value === 'string' && !secret(value) ? value.trim().replace(/\s+/g, ' ').slice(0, 96) : ''

function status(value) {
  if (['running', 'dispatching', 'preparing', 'checking', 'applying'].includes(value)) return 'running'
  if (['completed', 'approved', 'passed', 'executed', 'succeeded', 'success', 'reused', 'applied', 'proposal_ready', 'report_ready'].includes(value)) return 'done'
  if (['failed', 'error', 'rejected', 'blocked', 'changes_requested', 'timed_out', 'timeout', 'review_blocked'].includes(value)) return 'error'
  if (['skipped', 'disabled', 'cancelled', 'cancelled_late', 'superseded', 'stopped'].includes(value)) return 'skipped'
  if (['queued', 'held', 'pending', 'question', 'paused', 'needs_clarification', 'unverified', 'unknown'].includes(value) ||
      /^waiting_[a-z_]+$/.test(value)) return 'wait'
  return 'draft'
}

// Only allow graph node identifiers into delegated actions. No run/session
// IDs, tasks, commands, files, tool output or operator instructions are used.
function members(graph, run, live) {
  const roles = run?.team?.roles
  const nodes = graph ? list(graph.nodes) : Object.keys(roles || {}).map(id => ({ id, kind: 'Agent' }))
  const map = new Map()
  for (const n of nodes) {
    if (n?.kind !== 'Agent' || !safeId(n.id) || map.has(n.id)) continue
    const id = n.id, role = own(roles, id), config = n.config || {}
    const provider = role?.provider || config.provider
    const model = caption(role?.actualModel || role?.model || config.model)
    const kind = role?.nodeRole || config.role || id
    const name = caption(n.label) || roleName(id)
    const job = own(rolesKO, kind) || roleName(id)
    const step = list(run?.trace).findLast(x => x?.id === id)
    let value = run ? role?.verdict || role?.state || step?.state || 'queued' : 'draft'
    if (role?.sourceAttempt && role.state === 'completed') value = 'reused'
    if (run && live && live.runId === run.id && list(live.waiting).includes(id)) value = 'held'
    if (role?.questionId && !['done', 'error', 'skipped'].includes(status(value))) value = 'question'
    const state = typeof value === 'string' && !secret(value) ? status(value) : 'draft'
    map.set(id, {
      id, name, job, kind, model, state, stateName: state === 'draft' ? (run ? '상태 미확인' : '초안') :
        value === 'error' ? '오류' : label(value),
      lead: kind === 'plan' && config.orchestrator === true,
      provider: own(providers, provider) || '연결 미지정', mark: own(monograms, provider) || 'AI',
      links: new Map(), children: [],
    })
  }
  return map
}

// Keep the closest agent inputs, looking through host-only nodes. A review
// of a combined check must not appear to be assigned by just one author.
function connect(map, graph) {
  const hosts = new Map(), incoming = new Map()
  for (const n of list(graph?.nodes)) {
    if (safeId(n?.id) && own(hostLinks, n.kind)) hosts.set(n.id, hostLinks[n.kind])
  }
  for (const edge of list(graph?.edges)) {
    if (typeof edge?.from !== 'string' || typeof edge.to !== 'string') continue
    const [source, out, extra] = edge.from.split('.'), [dest, port, tail] = edge.to.split('.')
    if (!out || !port || extra != null || tail != null) continue
    if (!map.has(source) && !hosts.has(source)) continue
    if (!map.has(dest) && !hosts.has(dest)) continue
    if (!incoming.has(dest)) incoming.set(dest, [])
    incoming.get(dest).push({ source, out, port })
  }
  for (const row of map.values()) {
    const plans = new Set(), visited = new Set()
    function collect(id, through) {
      if (visited.has(id)) return
      visited.add(id)
      for (const { source, out, port } of incoming.get(id) || []) {
        const agent = map.get(source)
        if (!agent) {
          collect(source, through || hosts.get(source))
          continue
        }
        const planned = !through && out === 'plan' && port === 'plan' && agent.kind === 'plan' &&
          ['plan', 'code', 'test'].includes(row.kind)
        if (planned) plans.add(agent)
        if (planned || !row.links.has(agent))
          row.links.set(agent, through || own(inputNames, port) || '입력')
      }
    }
    collect(row.id)
    row.planned = plans.size === 1
    row.parent = row.planned ? plans.values().next().value :
      row.links.size === 1 ? row.links.keys().next().value : null
  }
  // Invalid draft wiring is editable. Detach every edge in a parent cycle
  // instead of choosing a fictitious root or dropping the whole component.
  for (const row of map.values()) {
    const path = new Set()
    let current = row
    while (current && !path.has(current)) {
      path.add(current)
      current = current.parent
    }
    while (current?.parent) {
      const next = current.parent
      current.parent = null
      current.cycle = true
      current = next
    }
  }
  for (const row of map.values()) row.parent?.children.push(row)
  return [...map.values()].filter(row => !row.parent)
}

function relation(row) {
  const parts = row.cycle ? ['순환 연결'] : []
  const groups = new Map()
  for (const [source, type] of row.links) {
    const label = source === row.parent && row.planned ? (source.lead ? '배정' : '계획') : type
    if (!groups.has(label)) groups.set(label, [])
    groups.get(label).push(source.id)
  }
  for (const [name, ids] of groups) parts.push(name + ' ← ' + ids.join(', '))
  return parts.join(' · ')
}

export function swarmStrip({ graph, run, live, selected = '', expanded = false, collapsed = [], compact = false } = {}) {
  graph ??= run?.input?.graph
  const map = members(graph, run, live)
  if (!map.size) return ''
  const roots = connect(map, graph)
  const overlaps=swarmConflicts(graph)
  const folded = collapsed instanceof Set ? collapsed : new Set(list(collapsed))
  const counts = { running: 0, done: 0, error: 0, wait: 0, skipped: 0, draft: 0 }
  function count(row) {
    counts[row.state]++
    row.size = 1
    row.complete=Number(row.state==='done')
    const measured=swarmCost(row.id,run,live)
    row.reported=Number(measured!==undefined)
    row.tokens=measured??0
    row.overlap=overlaps.get(row.id)??0
    row.fallback=swarmFallback(row,run,live)
    row.chosen = selected === row.id
    for (const child of row.children) {
      count(child)
      row.size += child.size
      row.complete+=child.complete
      row.reported+=child.reported
      row.tokens+=child.tokens
      row.chosen ||= child.chosen
    }
  }
  roots.forEach(count)

  function branch(row, depth) {
    const { id, name, job, mark, state, stateName, children } = row
    const selectedHere = selected === id, relations = relation(row)
    const more = !expanded && depth >= 1 && !folded.has(id)
    const open = !more && !folded.has(id)
    const hiddenPick = !open && row.chosen && !selectedHere
    const rounds=roleAttempts(run,id).length
    const note=[rounds>1?'현재 '+rounds+'회차':'',swarmSummary(row,run)].filter(Boolean).join(' · ')
    const hint = [name, '#' + id, name !== job && job, row.lead && '오케스트레이터', row.provider,
      row.model || '기본 모델', stateName, relations, note, hiddenPick && '선택한 역할 포함'].filter(Boolean).join(' · ')
    const desc = children.length ? row.size - 1 : 0
    const foldLabel = e(name + ' 하위 연결 ' + desc + '개 ' + (open ? '접기' : more ? '전체 보기' : '펼치기'))
    const fold = desc ? `<button type="button" class="swarm-fold" ${more ? 'data-swarm-expand' : 'data-swarm-fold'}="${id}"
      aria-expanded="${open}" title="${foldLabel}" aria-label="${foldLabel}">${open ? '−' : '+'}${desc}</button>` : ''
    const markIcon = own(marks, state) || own(symbols, row.kind) || 'bot'
    const line = row.parent && !row.planned ? ' swarm-via' : ''
    const incoming = row.links.size > (row.parent ? 1 : 0)
    const caption = expanded ? `<span class="swarm-caption"><b>${e(name)}</b>
      <small>#${id} · ${e(job)} · ${stateName}</small>
      <small>${e(row.model || row.provider)}</small>${relations ? `<small>${e(relations)}</small>` : ''}
      ${note?`<small class="swarm-metric${row.overlap||row.fallback?' ask':''}">${e(note)}</small>`:''}
      ${run&&desc?`<progress value="${row.complete}" max="${row.size}" aria-label="하위 팀 완료 역할"></progress>`:''}</span>` : ''
    return `<li class="swarm-branch${line}${desc ? ' swarm-nested' : ''}">
      <div class="swarm-hub">
        <button type="button" data-swarm-select="${id}" class="swarm-member swarm-${state}${hiddenPick ? ' swarm-contains' : ''}"
          title="${e(hint)}" aria-label="${e(hint)}" aria-pressed="${selectedHere}">
          <span class="swarm-core" aria-hidden="true">
            <span class="swarm-mark swarm-mark-${mark}">${mark}</span>
            ${row.lead ? crown : ''}<span class="swarm-state">${icon(markIcon, 11)}</span>
            ${incoming ? `<span class="swarm-link">${icon('link', 10)}${row.links.size}</span>` : ''}
          </span>${caption}
        </button>${fold}
      </div>
      ${open && desc ? `<ul class="swarm-children">${children.map(x => branch(x, depth + 1)).join('')}</ul>` : ''}
    </li>`
  }

  const tally = ['에이전트 ' + map.size, counts.running && '실행 ' + counts.running,
    counts.done && '완료 ' + counts.done, counts.error && '확인 필요 ' + counts.error,
    counts.wait && '대기 ' + counts.wait, counts.skipped && '제외 ' + counts.skipped].filter(Boolean).join(' · ')
  const action = expanded ? '간략히 보기' : '전체 관계 보기'
  const focus=map.get(selected)||roots[0]
  const info=focus.children.length
    ?(focus.lead?'직속 배정':'다음 단계')+'  '+focus.children.map(c=>c.provider+' · '+c.job).join('  /  ')
    :relation(focus)||focus.job
  return `<div class="swarm-strip${compact ? ' swarm-compact' : ''}${expanded ? ' swarm-expanded' : ''}" role="group" aria-label="${tally}">
    <div class="swarm-scroll" tabindex="0" role="region" aria-label="에이전트 연결">
      <ul class="swarm-forest">${roots.map(x => branch(x, 0)).join('')}</ul>
    </div>
    <div class="swarm-summary">
      <strong>${e(focus.provider)} · ${e(focus.name)}<small>${e(focus.stateName)}</small></strong>
      <span title="${e(info)}">${e(info)}</span>
      <small>${focus.lead?'왕관 · 오케스트레이터　':''}${run?'선택하면 참여 CLI 열기':'선택하면 노드 설정 열기'}</small>
    </div>
    <div class="swarm-tools">
      ${run?`<span class="swarm-total" title="완료한 역할 / 전체 역할">${counts.done}/${map.size}</span>
      <progress value="${counts.done}" max="${map.size}" aria-label="전체 완료 역할"></progress>`:''}
      ${overlaps.size?`<span class="swarm-overlap" title="담당 파일이 겹치는 역할 · 분리된 작업인지 확인하세요.">${icon('warn',11)}${overlaps.size}</span>`:''}
      <button type="button" class="swarm-expand" data-swarm-expand aria-expanded="${expanded}"
        aria-label="${tally} · ${action}" title="${tally} · ${action}">
        ${icon(expanded ? 'minus' : 'flow', 14)}${map.size}
      </button>
      ${counts.running ? `<span class="swarm-running" title="실행 중">${icon('play', 10)}${counts.running}</span>` : ''}
      ${counts.error ? `<span class="swarm-error" title="확인 필요">${icon('warn', 11)}${counts.error}</span>` : ''}
    </div>
  </div>`
}

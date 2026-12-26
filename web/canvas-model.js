import {
  ports,
  compatible,
  analyze,
  affected,
  semantic,
  makeNode,
  defaultInstruction,
  defaultOllamaModel,
} from './graph.js'
import { providers, filename } from './ui.js'

export const kindsKO = {
  Merge:'결과 병합',
  Input: '요청',
  Workspace: '작업 폴더',
  Agent: '에이전트',
  Check: '검사',
  Approval: '승인',
  Apply: '적용',
  Condition: '조건 분기',
  Retry: '반복 수정',
  Human: '사용자 질문',
  Settings: '공유 설정',
}
export const rolesKO = { plan: '계획', code: '구현', test: '테스트', review: '리뷰' }
export const symbols = {
  Merge:'layers',
  Input: 'chat',
  Workspace: 'folder',
  Agent: 'spark',
  Check: 'check',
  Approval: 'shield',
  Apply: 'send',
  Condition: 'branch',
  Retry: 'refresh',
  Human: 'chat',
  Settings: 'layers',
}
export const opKO = {
  contains: '포함',
  not_contains: '포함하지 않음',
  equals: '일치',
  nonempty: '내용 있음',
  passed: '검사 통과',
  failed: '검사 실패',
}
export const joinsKO = {
  all_succeeded: '모두 통과',
  all_settled: '모두 종료 후 선택',
  first_succeeded: '첫 검사 통과 선택',
}
export const repairKO = { auto: '오류에 따라 선택', code: '구현 담당', test: '테스트 담당' }
export const scopeKO = { proposal_only: '제안만 받기', applicable: '승인 후 적용', read_only: '읽기 전용' }
export const wireKO = { data: '자료', setting: '설정', control: '실행 조건' }
export const W = 200,
  head = 70,
  row = 30
export const find = (g, id) => g.nodes.find((n) => n.id === id)
export const ofKind = (g, k) => g.nodes.find((x) => x.kind === k)
export const nodeId = (ref) => ref.split('.')[0]
export const title = (n) => n?.label || n?.id || '노드'
export const isLocal = (provider) => ['ollama', 'lmstudio','isolated'].includes(provider)
export const copy = (x) => structuredClone(x)
export function unbindDefault(g, node) {
  const {autoTargets} = node.config
  if (!autoTargets) return removeNode(g, node.id)
  // A manually placed settings version can also be a project/recipe default.
  // Remove only the additional wires made by the default binding.
  g.edges = g.edges.filter(w => w.from !== node.id + '.settings' || !autoTargets.includes(nodeId(w.to)))
  delete node.config.autoDefault
  delete node.config.autoTargets
}
// Bindings are project-scoped. Editing a directory must not select an unrelated
// project skill or hook that happens to have the same name on the next plan.
// The caller commits the graph and the cleared bindings as one undo operation.
export function changeWorkspace(g, workspace, dir) {
  const previous = workspace.config.dir
  workspace.config.dir = dir
  if (previous === dir || !previous) return false
  for(const prev of g.nodes.filter(n=>n.kind==='Settings'&&n.config.autoDefault))unbindDefault(g,prev)
  let removed = false
  for(const k of ['create','remove','moves']){
    if(workspace.config[k]?.length)removed=true
    delete workspace.config[k]
  }
  for (const node of g.nodes) {
    if (!['Agent', 'Settings'].includes(node.kind)) continue
    if(node.kind==='Settings')delete node.config.settingPin
    if(node.kind==='Agent'&&node.config.modelMode==='inherit'){
      delete node.config.modelMode
      delete node.config.model
      for(const key of ['effort','localSteps','localCheck','localDetail'])delete node.config[key]
    }
    for (const key of ['skills', 'hooks', 'memoryIds']) {
      if (node.config[key]?.length) {
        node.config[key] = []
        removed = true
      }
    }
  }
  return removed
}
export function subtitle({ kind, config: c }) {
  switch (kind) {
    case 'Input':
      return c.goal || '작업을 입력하세요'
    case 'Workspace':
      return filename(c.dir) || '폴더를 지정하세요'
    case 'Agent':
      return [providers[c.provider], c.model].filter(Boolean).join(' · ')
    case 'Merge':
      return '요청 · 답변 · 계획 · 검토 의견'
    case 'Condition':
      return [opKO[c.op], c.value].filter(Boolean).join(' · ')
    case 'Retry':
      return c.limit ? [repairKO[c.role], '최대 ' + c.limit + '회'].join(' · ') : '자동 수정 꺼짐'
    case 'Human':
      return c.question || '질문을 입력하세요'
    case 'Settings':
      return (
        c.context ||
        [
          '스킬 ' + (c.skills?.length || 0),
          '훅 ' + (c.hooks?.length || 0),
          '기억 ' + (c.memoryIds?.length || 0),
        ].join(' · ')
      )
    case 'Check':
      if (c.redGreen) return '실패 재현 → 수정 확인'
      if (c.join && c.mode === 'compete') return joinsKO[c.join]
      return c.mode === 'integrate'
        ? c.requireTest
          ? '통합 · 테스트 필수'
          : '패치 통합'
        : '독립 후보 · 최소 ' + c.minSuccess + '개'
    case 'Approval':
      return '최종본 확인 · 사람 승인'
    case 'Apply':
      return c.postTest ? '백업 · 적용 · 사후 검사' : '백업 후 원본에 적용'
  }
}
export function size(n) {
  const p = ports(n)
  return { w: W, h: head + Math.max(p.inputs.length, p.outputs.length) * row + 10 }
}
export function bounds(g) {
  if (!g.nodes.length) return { x: 0, y: 0, w: 500, h: 350 }
  const x = Math.min(...g.nodes.map((n) => n.x)),
    y = Math.min(...g.nodes.map((n) => n.y))
  return {
    x,
    y,
    w: Math.max(...g.nodes.map((n) => n.x + W)) - x,
    h: Math.max(...g.nodes.map((n) => n.y + size(n).h)) - y,
  }
}
export function endpoint(g, ref, side) {
  const n = find(g, nodeId(ref))
  if (!n) return
  const ps = ports(n)[side],
    index = ps.findIndex((p) => n.id + '.' + p.name === ref)
  return {
    x: n.x + (side === 'outputs' ? W : 0),
    y: n.y + (index === -1 ? head / 2 : head + (index + 0.5) * row),
    p: ps[index],
    node: n,
  }
}
// Route long connections through a free horizontal lane when the
// direct curve would be hidden behind an intermediate card.
function detour(a, b, offset, nodes) {
  const between = nodes.filter((n) => n.x > a.x + 18 && n.x + W < b.x - 18)
  if (!between.length) return
  const curve = (u, v, c, d, t) =>
    u * (1 - t) ** 3 + 3 * c * (1 - t) ** 2 * t + 3 * d * t * t * (1 - t) + v * t ** 3
  const blockers = between.map((n) => ({
    x: n.x - 10,
    right: n.x + W + 10,
    top: n.y - 22,
    bottom: n.y + size(n).h + 22,
  }))
  let intersects = false
  for (let i = 1; i < 16 && !intersects; i++) {
    const x = curve(a.x, b.x, a.x + offset, b.x - offset, i / 16)
    const y = curve(a.y, b.y, a.y, b.y, i / 16)
    intersects = blockers.some((r) => r.x < x && r.right > x && r.top < y && r.bottom > y)
  }
  if (!intersects) return
  const mid = (a.y + b.y) / 2
  const lane = blockers
    .flatMap((r) => [r.top, r.bottom])
    .filter((y) => !blockers.some((r) => r.top < y && r.bottom > y))
    .sort((u, v) => Math.abs(u - mid) - Math.abs(v - mid))[0]
  const left = Math.min(...blockers.map((r) => r.x)) - a.x
  const right = b.x - Math.max(...blockers.map((r) => r.right))
  return `M${a.x} ${a.y} C${a.x + left * 0.72} ${a.y},${a.x + left * 0.2} ${lane},${a.x + left} ${lane} H${b.x - right} C${b.x - right * 0.2} ${lane},${b.x - right * 0.72} ${b.y},${b.x} ${b.y}`
}
export function wirePath(a, b, nodes = []) {
  const span = b.x - a.x,
    dy = b.y - a.y
  if (span > 10) {
    const offset = Math.min(220, Math.max(30, span * 0.47))
    if (span > W + 36) {
      const route = detour(a, b, offset, nodes)
      if (route) return route
    }
    return `M${a.x} ${a.y} C${a.x + offset} ${a.y},${b.x - offset} ${b.y},${b.x} ${b.y}`
  }
  const gap = a.node && b.node ? a.node.y - (b.node.y + size(b.node).h) : 0
  const mid = gap > 80 ? a.node.y - 44 : Math.abs(dy) < 120 ? Math.max(a.y, b.y) + 96 : (a.y + b.y) / 2
  return `M${a.x} ${a.y} C${a.x + 62} ${a.y},${a.x + 52} ${mid},${a.x} ${mid} L${b.x} ${mid} C${b.x - 52} ${mid},${b.x - 62} ${b.y},${b.x} ${b.y}`
}
export const clamp = (value, low, high) => Math.min(high, Math.max(low, value))
export function zoomAt(view, anchor, z) {
  const k = clamp(z, 0.16, 2)
  return {
    z: k,
    x: anchor.x - ((anchor.x - view.x) * k) / view.z,
    y: anchor.y - ((anchor.y - view.y) * k) / view.z,
  }
}
export function fit(g, w, h) {
  const b = bounds(g),
    z = clamp(Math.min((w - 58) / b.w, (h - 100) / b.h), 0.16, 1.12)
  return { z, x: (w - b.w * z) / 2 - b.x * z, y: (h - b.h * z) / 2 - b.y * z }
}
export function arrange(g) {
  // A stable, left-to-right layout is also available for incomplete drafts.
  const pending = new Set(g.nodes.map((n) => n.id)),
    levels = []
  while (pending.size) {
    const layer = g.nodes.filter(
      (n) => pending.has(n.id) && !g.edges.some((l) => nodeId(l.to) === n.id &&
        !(n.kind==='Retry'&&l.to.endsWith('.when')) && pending.has(nodeId(l.from))),
    )
    if (!layer.length) layer.push(...g.nodes.filter((n) => pending.has(n.id)))
    for (const n of layer) pending.delete(n.id)
    levels.push(layer)
  }
  const heights = levels.map((layer) => layer.reduce((a, n) => a + size(n).h, 0) + (layer.length - 1) * 68)
  const max = Math.max(...heights, 480)
  levels.forEach((layer, i) => {
    let y = (max - heights[i]) / 2
    for (const n of layer) {
      n.x = 60 + i * (W + 76)
      n.y = Math.round(y)
      y += size(n).h + 68
    }
  })
}
export function unique(g, id) {
  const prefix = id.slice(0, 34)
  if (!find(g, id)) return id
  let i = 2
  while (find(g, prefix + i)) i++
  return prefix + i
}
export function insert(g, kind, point, origin) {
  const seed =
    origin?.id ||
    {
      Agent: 'agent',
      Input: 'input',
      Workspace: 'workspace',
      Check: 'check',
      Approval: 'approval',
      Apply: 'apply',
      Condition: 'condition',
      Retry: 'retry',
      Human: 'human',
      Settings: 'settings',
      Merge:'merge',
    }[kind]
  const id = unique(g, seed)
  const agents = g.nodes.filter((n) => n.kind === 'Agent')
  const useLocal = g.localOnly || (agents.length > 0 && agents.every((n) => isLocal(n.config.provider)))
  const hasLocalDefault = g.nodes.some(n=>n.kind==='Settings'&&n.config.autoDefault&&n.config.modelDefault?.startsWith('ollama='))
  const config =
    kind === 'Agent' && useLocal ? { role: 'code', provider: 'ollama', ...(hasLocalDefault?{}:{model:defaultOllamaModel}) } : {}
  const n = origin
    ? { ...copy(origin), id, label: title(origin).slice(0, 114) + ' 복사' }
    : makeNode(kind, id, 0, 0, config)
  n.x = Math.round(point.x - W / 2)
  n.y = Math.round(point.y - size(n).h / 2)
  while (g.nodes.some((m) => Math.abs(m.x - n.x) < 24 && Math.abs(m.y - n.y) < 24)) {
    n.x += 32
    n.y += 40
  }
  g.nodes.push(n)
  return n
}
// Duplicate a subgraph in the same draft only. Never infer external wires
// (in particular approval, paid recipients or automatic settings bindings).
export function duplicateNodes(g, ids) {
  const chosen = new Set(ids)
  const original = g.nodes.filter(n=>chosen.has(n.id))
  if (!original.length) return []
  const names = new Map(), groups = new Map()
  const occupied = new Set(g.nodes.map(n=>n.config.groupId).filter(Boolean))
  const offset = Math.max(...original.map(n=>n.y + size(n).h)) - Math.min(...original.map(n=>n.y)) + 56
  let dy = offset
  while (original.some(n=>g.nodes.some(m=>Math.abs(m.x-n.x)<W+12 &&
      m.y < n.y+dy+size(n).h+12 && m.y + size(m).h+12 > n.y+dy))) dy += offset
  if (original.some(n=>Math.abs(n.y+dy)>1000000)) return null
  for (const n of original) {
    const clone = copy(n)
    clone.id = unique(g, n.id)
    clone.y += dy
    clone.label = Array.from(title(n)).slice(0,56).join('')+' 복사'
    delete clone.config.autoDefault
    delete clone.config.autoTargets
    if (clone.config.groupId) {
      const key = clone.config.groupId
      if (!groups.has(key)) {
        let i = 2, next
        do { next = key.slice(0,25)+'_'+i++ } while (occupied.has(next))
        groups.set(key,next)
        occupied.add(next)
      }
      clone.config.groupId = groups.get(key)
    }
    names.set(n.id,clone.id)
    g.nodes.push(clone)
  }
  const port = ref => names.get(nodeId(ref))+ref.slice(nodeId(ref).length)
  const internal = g.edges.filter(e=>names.has(nodeId(e.from)) && names.has(nodeId(e.to)))
  g.edges.push(...internal.map(e=>({from:port(e.from),to:port(e.to)})))
  return [...names.values()]
}
export function removeNode(g, id) {
  const n = find(g, id)
  if (n?.kind === 'Workspace' && g.nodes.filter((x) => x.kind === 'Workspace').length === 1)
    changeWorkspace(g, n, '')
  g.nodes = g.nodes.filter((n) => n.id !== id)
  if (g.costPlan) {
    const rates = g.costPlan.rates.filter(rate=>rate.id!==id)
    if (rates.length) g.costPlan.rates = rates
    else if (!g.nodes.some(n=>n.kind==='Agent')) delete g.costPlan
  }
  for (const node of g.nodes) if (node.config.autoTargets)
    node.config.autoTargets = node.config.autoTargets.filter(target => target !== id)
  g.edges = g.edges.filter((l) => nodeId(l.from) !== id && nodeId(l.to) !== id)
}
export function portLabel(g, ref, side) {
  const end = endpoint(g, ref, side)
  return end ? title(end.node) + ' · ' + (end.p?.label || ref) : ref
}
export function connect(g, from, to) {
  const source = endpoint(g, from, 'outputs'),
    target = endpoint(g, to, 'inputs')
  if (!source?.p || !target?.p) throw Error('역할을 다시 확인하세요. 선택한 포트를 찾을 수 없습니다.')
  if (!compatible(source.p, target.p))
    throw Error('형식이 맞지 않습니다. ' + source.p.type + ' → ' + target.p.label)
  if (g.edges.some((l) => l.from === from && l.to === to)) throw Error('이미 연결된 포트입니다.')
  if (!target.p.many && g.edges.some((l) => l.to === to)) throw Error('기존 연결을 먼저 해제하세요.')
  // A new edge is cyclic iff the target reaches the source without it.
  const visited = new Set([target.node.id])
  for (const id of visited)
    for (const edge of g.edges) if (nodeId(edge.from) === id &&
      !(edge.to.endsWith('.when')&&find(g,nodeId(edge.to))?.kind==='Retry')) visited.add(nodeId(edge.to))
  if (visited.has(source.node.id) && !(target.node.kind==='Retry'&&to.endsWith('.when')))
    throw Error('이 연결은 순환을 만듭니다. 선행 노드로 되돌릴 수 없습니다.')
  g.edges.push({ from, to })
  if(source.node.config.autoTargets)
    source.node.config.autoTargets=source.node.config.autoTargets.filter(id=>id!==target.node.id)
}
export function changeScope(g, scope, previous) {
  if (g.scope === scope) return
  delete g.stopAt
  // Reversing a proposal-only toggle must restore the precise review stage,
  // approval wiring and post-test preference. Never promote a manually wired
  // candidate review to a final-file review after the draft has changed.
  if (scope === 'applicable' && g.scope === 'proposal_only' && previous?.scope === 'applicable') {
    const projection = copy(previous)
    changeScope(projection, 'proposal_only')
    if (JSON.stringify(projection) === JSON.stringify(g)) {
      Object.assign(g, copy(previous))
      return
    }
  }
  g.scope = scope
  const check = ofKind(g, 'Check')
  if (scope === 'proposal_only') {
    for (const n of g.nodes.filter((n) => ['Apply', 'Approval'].includes(n.kind))) removeNode(g, n.id)
    if (check)
      for (const l of g.edges) {
        if (l.from === check.id + '.final') l.from = check.id + '.candidate'
        if (l.from === check.id + '.finalChecks') l.from = check.id + '.checks'
      }
  } else if (scope === 'applicable' && check) {
    const approval = ofKind(g, 'Approval') || insert(g, 'Approval', { x: check.x + W * 2, y: check.y + 190 })
    const apply = ofKind(g, 'Apply') || insert(g, 'Apply', { x: approval.x + W * 2, y: approval.y + 130 })
    const add = (from, to, multi = false) => {
      if (!g.edges.some((l) => l.to === to && (!multi || l.from === from))) g.edges.push({ from, to })
    }
    for (const n of [approval, apply]) {
      add(check.id + '.final', n.id + '.final')
      add(check.id + '.finalChecks', n.id + '.checks')
    }
    add(approval.id + '.approval', apply.id + '.approval')
    for (const n of g.nodes.filter((n) => n.config.role === 'review'))
      add(n.id + '.findings', approval.id + '.reviews', true)
  }
}
export function clearRedGreen(c) {
  delete c.redGreen
  delete c.testId
  delete c.assertion
  delete c.expected
  delete c.testModule
  delete c.proofRows
}
export function switchMode(g, check, mode) {
  const c = check.config
  if (c.mode === mode) return
  c.mode = mode
  c.minSuccess = 1
  delete c.join
  if (mode === 'compete') clearRedGreen(c)
  const writers = g.edges
    .filter((l) => l.to === check.id + '.patches')
    .map((l) => find(g, nodeId(l.from)))
    .filter(Boolean)
  if(writers.some(n=>n.config.groupId)){
    if(mode==='compete')c.requireTest=false
    return
  }
  const test =
    mode === 'compete'
      ? writers.find((n) => n.config.role === 'test')
      : writers.find((n) => n.id === 'spec') || writers[1]
  if (mode === 'compete') c.requireTest = false
  else c.requireTest = writers.length > 1
  if (test) {
    const nextRole = mode === 'compete' ? 'code' : 'test'
    if (test.config.instruction === defaultInstruction(test.config.role))
      test.config.instruction = defaultInstruction(nextRole)
    test.config.role = nextRole
    if (['구현', '테스트', '구현 B', '테스트 작성', '후보 B'].includes(test.label))
      test.label = mode === 'compete' ? '구현 B' : '테스트 작성'
    delete test.config.paths
  }
}
export function changes(before, after) {
  const ids = affected(before, after),
    meaning = JSON.stringify(semantic(before)) !== JSON.stringify(semantic(after))
  return { ids, meaning, prior: analyze(before), next: analyze(after) }
}

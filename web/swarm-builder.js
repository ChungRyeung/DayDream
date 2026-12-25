import { analyze, defaultInstruction, deliveredPaths, makeNode, template, workspaceCode, workspaceTests } from './graph.js'
import { arrange, find, isLocal, nodeId, ofKind, size, unique, W } from './canvas-model.js'
import { fragmentLabel } from './fragments.js'

const planInstruction = '연결된 각 담당자에게 작업 범위와 완료 조건을 나누어 주세요. 지정한 역할과 파일 권한을 유지하세요.'
const roles = ['plan', 'code', 'test']
const slash = path => path.replaceAll('\\', '/')
const toChild = (parent, child) => ({ from: parent + '.plan', to: child + '.plan' })
const recipients = (g, id) => g.edges.filter(e => e.from === id + '.plan')
const pinned = (g, n) => n.config.settingPin || fragmentLabel(g, n.id)
function editable(g, id) {
  const n = find(g, id)
  if (n?.kind !== 'Agent' || !roles.includes(n.config.role) || n.config.research)
    throw Error('일반 계획, 구현 또는 테스트 에이전트를 선택하세요.')
  if (pinned(g, n)) throw Error('고정한 하위 워크플로우의 역할은 고정을 풀고 변경하세요.')
  return n
}
function leader(g, id) {
  const n = editable(g, id)
  if (n.config.role !== 'plan') throw Error('상위 담당자는 계획 역할이어야 합니다.')
  if (recipients(g, id).some(e => !e.to.endsWith('.plan')))
    throw Error('계획 출력을 하위 에이전트의 계획 입력에만 연결하세요. 리뷰와 병합 등 다른 연결이 있습니다.')
  n.config.orchestrator = true
  return n
}

// Stage only the fields these operations change. In particular, a failed
// reassignment must not leave a writer with an empty (= unrestricted) list.
function change(graph, apply) {
  const g = { ...graph, nodes: graph.nodes.map(n => ({ ...n, config: { ...n.config } })), edges: [...graph.edges] }
  const id = apply(g)
  const incomplete = ['WORKSPACE_REQUIRED', 'GOAL_REQUIRED', 'FILE_REQUIRED', 'TEST_REQUIRED']
  const problem = analyze(g).errors.find(e => !incomplete.includes(e.code))
  if (problem) {
    if (problem.code === 'UNUSED_PLAN' || problem.code === 'SWARM_INVALID_TARGETS')
      throw Error('상위 계획마다 하위 담당자 1~8명이 필요합니다. 마지막 담당자를 옮기려면 먼저 다른 담당자를 연결하세요.')
    throw Error(problem.message)
  }
  graph.nodes = g.nodes
  graph.edges = g.edges
  return id
}

export function swarmTemplate(defaults = {}, nested = false) {
  if (defaults.localOnly) throw Error('Gemini 협업에는 외부 전송을 허용한 PC 워크플로우가 필요합니다.')
  const g = template('three-providers', defaults)
  g.name = nested ? 'Gemini · 구현과 테스트 팀에 나누어 위임' : 'Gemini · Claude와 Codex에 위임'
  const root = find(g, 'plan')
  root.label = '전체 작업 배정'
  Object.assign(root.config, { provider: 'gemini', orchestrator: true, instruction: planInstruction })
  delete root.config.model
  // Keep the implementation and test branches independent until Check.
  g.edges = g.edges.filter(e => e.to !== 'spec.reference')
  for (const [id, provider, label] of [['fix', 'claude', '구현'], ['spec', 'codex', '테스트']]) {
    const child = find(g, id)
    child.config.provider = provider
    delete child.config.model
    if (!nested) continue
    const lead = makeNode('Agent', id + 'Lead', 0, 0, {
      role: 'plan', provider, orchestrator: true,
      instruction: '상위 계획에서 ' + label + ' 담당자가 수행할 작업과 검증 기준을 구체화하세요.',
    })
    lead.label = label + ' 팀 배정'
    g.nodes.push(lead)
    g.edges = g.edges.filter(e => e.to !== id + '.plan')
    g.edges.push(toChild(root.id, lead.id), toChild(lead.id, id),
      { from: 'workspace.workspace', to: lead.id + '.workspace' })
  }
  arrange(g)
  return g
}

function position(g, parent, child) {
  child.x = parent.x + W + 76
  child.y = parent.y
  for (const n of g.nodes.slice().sort((a, b) => a.y - b.y)) {
    if (Math.abs(n.x - child.x) >= W + 32) continue
    const bottom = n.y + size(n).h + 50
    if (child.y < bottom && child.y + size(child).h + 50 > n.y) child.y = bottom
  }
}

function assignFiles(g, role, paths, workspace, allowed) {
  const all = role === 'test' ? workspaceTests(workspace) : workspaceCode(workspace)
  const owners = g.nodes.filter(n => n.kind === 'Agent' && n.config.role === role)
  const owned = n => n.config.paths?.length ? n.config.paths.map(slash) : all
  const selected = paths.length ? paths.map(slash) :
    all.filter(p => allowed.includes(p) && !owners.some(n => owned(n).includes(p)))
  if (!selected.length) throw Error('새 담당자가 수정할 파일을 고르세요. 파일이 하나뿐이라면 하위 계획 역할을 추가할 수 있습니다.')
  if (new Set(selected).size !== selected.length || selected.some(p => !all.includes(p) || !allowed.includes(p)))
    throw Error('상위 계획의 전송 범위에서 이 역할에 맞는 수정 경로를 중복 없이 선택하세요.')
  for (const n of owners) {
    const rest = owned(n).filter(p => !selected.includes(p))
    if (rest.length === owned(n).length) continue
    editable(g, n.id)
    if (n.config.paths?.length) throw Error('이미 다른 담당자에게 지정한 수정 경로입니다. 기존 배정을 먼저 변경하세요.')
    if (!rest.length) throw Error('기존 담당자에게도 수정할 파일을 하나 이상 남겨 주세요.')
    n.config.paths = rest
  }
  return selected
}

export function attachChild(graph, parentId, { role, provider, model = '', instruction = '', paths = [], childId } = {}) {
  if (graph.costPlan) throw Error('비용 계획에 새 역할이 없습니다. 계획을 해제하고 역할을 추가한 뒤 비용을 다시 설정하세요.')
  if (!roles.includes(role) || !provider) throw Error('하위 담당자의 역할과 제공자를 선택하세요.')
  if (typeof model !== 'string' || typeof instruction !== 'string') throw Error('모델 ID와 지시문은 텍스트로 입력하세요.')
  if (graph.localOnly && !isLocal(provider)) throw Error('로컬 전용 작업에 외부 제공자를 추가할 수 없습니다.')
  if (isLocal(provider) && !model.trim()) throw Error('설치된 로컬 모델 ID를 지정하세요.')
  if (!Array.isArray(paths) || paths.some(p => typeof p !== 'string') || (role === 'plan' && paths.length))
    throw Error('구현과 테스트 담당자만 수정할 파일을 지정할 수 있습니다.')
  return change(graph, g => {
    const parent = leader(g, parentId)
    const workspace = ofKind(g, 'Workspace')
    if (!workspace) throw Error('작업 폴더를 먼저 연결하세요.')
    const scope = deliveredPaths(parent.config, workspace.config)
    const config = { role, provider, ...(model.trim() ? { model: model.trim() } : {}),
      instruction: instruction.trim() || (role === 'plan' ? planInstruction : defaultInstruction(role)) }
    // A child receiving a narrowed plan must not regain the entire workspace.
    if (parent.config.readPaths?.length || parent.config.sendPaths?.length) {
      if (!scope.length) throw Error('상위 계획에서 전달 가능한 파일을 먼저 지정하세요.')
      config.readPaths = [...scope]
      config.sendPaths = [...scope]
    }
    const id = unique(g, role === 'plan' ? 'subplan' : role)
    if (role === 'plan') {
      // Insert the new planner above one existing branch. This works even
      // at the eight-child limit and never leaves an unconsumed plan.
      const branch = recipients(g, parentId).find(e => {
        const n = find(g, nodeId(e.to))
        return childId ? childId === n?.id : n && !pinned(g, n)
      })
      if (!branch) throw Error('하위 계획이 맡을 기존 직속 담당자를 한 명 선택하세요.')
      const current = editable(g, nodeId(branch.to))
      config.orchestrator = true
      g.edges = g.edges.filter(e => e !== branch)
      g.edges.push(toChild(id, current.id))
    } else {
      const check = ofKind(g, 'Check')
      if (graph.scope === 'read_only' || !check || check.config.mode !== 'integrate')
        throw Error('구현과 테스트 역할을 추가하려면 변경안을 통합할 검사 노드가 필요합니다.')
      config.paths = assignFiles(g, role, paths, workspace.config, scope)
      g.edges.push({ from: id + '.patch', to: check.id + '.patches' })
    }
    const child = makeNode('Agent', id, 0, 0, config)
    if (role === 'plan') child.label = '하위 작업 배정'
    position(g, parent, child)
    g.nodes.push(child)
    g.edges.push(toChild(parentId, id), { from: workspace.id + '.workspace', to: id + '.workspace' })
    return id
  })
}

export function reparent(graph, childId, parentId) {
  return change(graph, g => {
    editable(g, childId)
    if (parentId === childId) throw Error('자기 자신을 상위 담당자로 선택할 수 없습니다.')
    const incoming = g.edges.filter(e => e.to === childId + '.request' || e.to === childId + '.plan')
    for (const e of incoming) if (e.from.endsWith('.plan')) editable(g, nodeId(e.from))
    g.edges = g.edges.filter(e => !incoming.includes(e))
    if (parentId === '') {
      const input = ofKind(g, 'Input')
      if (!input) throw Error('작업 요청 노드를 먼저 만드세요.')
      g.edges.push({ from: input.id + '.request', to: childId + '.request' })
    } else {
      leader(g, parentId)
      g.edges.push(toChild(parentId, childId))
    }
    return childId
  })
}

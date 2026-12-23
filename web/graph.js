import { validFragments, fragmentIssues } from './fragments.js'
export const defaultOllamaModel = 'gemma4:12b'
export const defaultTemplate = 'three-providers'
export const advancedKinds = Object.freeze(['Condition', 'Retry', 'Human', 'Settings'])
// This module runs unchanged in the authenticated PC view and the daemon.
// No IO, provider lookup or graph execution is allowed during analysis.
export const kinds = Object.freeze(['Input', 'Workspace', 'Agent', 'Check', 'Approval', 'Apply'])
const agentRoles = ['plan', 'code', 'test', 'review']
const providers = ['codex', 'claude', 'gemini', 'ollama', 'lmstudio']
const scopes = ['applicable', 'proposal_only', 'read_only']
const writers = new Set(['code', 'test'])
const label = {
  Condition: '조건 분기',
  Retry: '자동 수정',
  Human: '사람 질문',
  Settings: '공유 설정',
  Input: '요청',
  Workspace: '작업 폴더',
  Agent: '에이전트',
  Check: '검사',
  Approval: '사람 승인',
  Apply: '적용',
}
const roleLabel = { plan: '계획', code: '구현', test: '테스트', review: '리뷰' }
const idPattern = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/
const endpoint = /^[A-Za-z][A-Za-z0-9_-]{0,39}\.[A-Za-z][A-Za-z0-9_-]{0,39}$/
const forbidden = new Set([...Object.getOwnPropertyNames(Object.prototype), 'prototype', 'synthesis'])
const list = (value) => (Array.isArray(value) ? value : [])
const lexical = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

export function makeNode(kind, id, x = 0, y = 0, config = {}) {
  const presets = {
    Human: { question: '어떤 경로를 실행할까요?', choices: ['기본', '대안'] },
    Condition: { op: 'equals', value: '기본' },
    Retry: { limit: 0, timeoutSec: 300, role: 'auto' },
    Settings: { context: '', skills: [], hooks: [], memoryIds: [] },
    Input: { goal: '', targets: [] },
    Workspace: { dir: '', base: 'current', files: [], tests: [] },
    Agent: {
      role: 'code',
      provider: 'codex',
      skills: [],
      hooks: [],
      instruction: '',
      required: true,
      paths: [],
    },
    Check: { mode: 'integrate', minSuccess: 1, requireTest: false },
    Approval: {},
    Apply: { postTest: true },
  }
  const data = { ...presets[kind], ...structuredClone(config) }
  return {
    id,
    kind,
    label: kind === 'Agent' ? roleLabel[data.role] || label.Agent : label[kind],
    x,
    y,
    config: data,
  }
}

// Port type names encode the issuing authority. A candidate check is not
// interchangeable with a final check, even when their text happens to match.
function port(name, label, type, options = {}) {
  const accepts = Array.isArray(type) ? type : [type]
  const line = ['Workspace', 'Settings', 'RetryPolicy'].includes(type)
    ? 'setting'
    : ['ApprovalRef', 'Branch'].includes(type)
      ? 'control'
      : 'data'
  return {
    name,
    label,
    type: accepts.length === 1 ? accepts[0] : 'ReviewTarget',
    accepts,
    many: false,
    required: false,
    line,
    ...options,
  }
}
const required = { required: true }
const many = { required: true, many: true }
export function ports(node) {
  const inputs = [],
    outputs = []
  switch (node?.kind) {
    case 'Human':
      outputs.push(port('answer', '답변', 'Answer'))
      break
    case 'Settings':
      outputs.push(port('settings', '설정', 'Settings'))
      break
    case 'Condition':
      inputs.push(
        port('source', '판정 자료', ['Request', 'Answer', 'Plan', 'Patch', 'CheckResult'], required),
      )
      outputs.push(port('yes', '참', 'Branch'), port('no', '거짓', 'Branch'))
      break
    case 'Retry':
      outputs.push(port('policy', '반복 한도', 'RetryPolicy'))
      break
    case 'Input':
      outputs.push(port('request', '요청', 'Request'))
      break
    case 'Workspace':
      outputs.push(port('workspace', '작업 폴더', 'Workspace'))
      break
    case 'Agent': {
      const role = node.config?.role
      if (role === 'review') {
        inputs.push(
          port(
            'target',
            '검토 대상',
            ['Request', 'Plan', 'Patch', 'Candidate', 'CheckResult', 'FinalBundle', 'FinalCheckResult'],
            required,
          ),
        )
        inputs.push(port('workspace', '작업 폴더', 'Workspace'))
        outputs.push(port('findings', '검토 판정', 'Findings'))
      } else if (role === 'plan' || writers.has(role)) {
        inputs.push(
          port('request', '요청', 'Request'),
          port('plan', '계획', 'Plan'),
          port('workspace', '작업 폴더', 'Workspace', required),
        )
        if (role === 'plan') outputs.push(port('plan', '계획', 'Plan'))
        else {
          inputs.push(port('reference', '참고 변경', 'Patch'))
          outputs.push(port('patch', '변경안', 'Patch'))
        }
      }
      inputs.push(
        port('when', '실행 조건', 'Branch'),
        port('settings', '설정', 'Settings', { many: true }),
        port('answer', '답변', 'Answer'),
      )
      break
    }
    case 'Check':
      inputs.push(port('patches', '변경안', 'Patch', many), port('retry', '반복 정책', 'RetryPolicy'))
      outputs.push(
        port('candidate', '후보', 'Candidate'),
        port('checks', '후보 검사', 'CheckResult'),
        port('final', '최종본', 'FinalBundle'),
        port('finalChecks', '최종 검사', 'FinalCheckResult'),
      )
      break
    case 'Approval':
      inputs.push(
        port('final', '최종본', 'FinalBundle', required),
        port('checks', '최종 검사', 'FinalCheckResult', required),
        port('reviews', '검토 판정', 'Findings', { many: true }),
      )
      outputs.push(port('approval', '승인', 'ApprovalRef'))
      break
    case 'Apply':
      inputs.push(
        port('final', '최종본', 'FinalBundle', required),
        port('checks', '최종 검사', 'FinalCheckResult', required),
        port('approval', '승인', 'ApprovalRef', required),
      )
      break
  }
  return { inputs, outputs }
}
export function compatible(output, input) {
  return !!(output && input?.accepts?.includes(output.type))
}

export function defaultInstruction(role) {
  switch (role) {
    case 'code':
      return '기존 인터페이스를 유지하고 요청한 동작에 필요한 소스만 수정하세요. 테스트 파일은 변경하지 마세요.'
    case 'test':
      return '기존 테스트를 유지하고 요청한 동작을 검증할 구체적인 입력과 기대값으로 독립적인 회귀 테스트를 추가하세요.'
    case 'review':
      return '검토 대상에서 요청한 동작이 올바른지 확인하세요. 결함이나 회귀 위험이 있다면 재현 조건과 근거를 제시하세요.'
    case 'coverage':
      return '테스트가 요구사항을 충분히 검증하는지 확인하세요. 빠진 경계 조건과 이를 확인할 입력, 기대값을 제시하세요.'
    default:
      return ''
  }
}

// Templates are plain drafts. They carry no executable references, outcomes
// or hidden recipe flags. Editing their ports is equivalent to wiring by hand.
export function template(name = defaultTemplate, defaults = {}) {
  const titles = {
    branch: '답변에 따라 리뷰 선택',
    retry: '실패한 구현 다시 수정',
    empty: '새 워크플로우',
    'three-providers': '세 AI 협업',
    'gemma-team': 'Gemma 로컬 협업',
    'four-providers': '네 AI 협업',
    'five-providers': '다섯 AI 협업',
    'codex-ollama': 'Codex + Ollama 협업',
    'fix-and-test': '구현 + 테스트',
    'best-of-n': '후보 비교',
    'local-to-review': '읽기 전용 리뷰',
    'plan-and-code': '계획 + 구현',
  }
  if (!Object.hasOwn(titles, name)) throw new Error('UNKNOWN_TEMPLATE')
  const {
    dir = '',
    goal = name === 'codex-ollama'
      ? '주문 합계는 단가 × 수량 + 배송비입니다. 배송비는 한 번만 더하세요. 기존 함수와 테스트는 유지하고 total(20, 4, 5)가 85인지 확인하는 회귀 테스트를 추가하세요.'
      : name === 'local-to-review'
        ? '묶음 주문에서 배송비가 한 번만 더해지는지 검토하고 빠진 테스트를 찾아 주세요.'
        : '배송비를 주문당 한 번만 더하도록 고치고 수량이 여러 개인 주문을 검증해 주세요.',
    files = ['total.mjs'],
    tests = ['total.test.mjs'],
  } = defaults
  const mixed = name === 'codex-ollama',
    three = name === 'three-providers',
    gemmaTeam = name === 'gemma-team',
    four = name === 'four-providers',
    five = name === 'five-providers',
    multi = three || four || five,
    sequential = mixed || three || four || gemmaTeam,
    read = name === 'local-to-review',
    compete = name === 'best-of-n',
    combined = name === 'fix-and-test' || multi || mixed || gemmaTeam
  const g = {
    schema: 1,
    name: titles[name],
    scope: read ? 'read_only' : name === 'empty' || gemmaTeam ? 'proposal_only' : 'applicable',
    localOnly: read,
    maxCalls: 12,
    timeoutSec: sequential ? 480 : five ? 300 : 180,
    maxParallel: 4,
    nodes: [],
    edges: [],
  }
  if (name === 'empty') return g
  if (name === 'branch') {
    g.scope = 'read_only'
    g.localOnly = true
    add('Input', 'input', 0, 48, { goal: '주문 합계에서 배송비 계산과 테스트를 검토해 주세요.' })
    add('Workspace', 'workspace', 0, 250, { dir, files, tests })
    add('Human', 'choice', 0, 490, {
      question: '이번 리뷰에서 확인할 항목을 고르세요.',
      choices: ['구현', '테스트'],
    })
    add('Condition', 'route', 1, 460, { op: 'equals', value: '구현' })
    wire('choice.answer', 'route.source')
    for (const [id, side, title] of [
      ['review', 'yes', '구현 리뷰'],
      ['coverage', 'no', '테스트 리뷰'],
    ]) {
      agent(id, 'review', 2, id === 'review' ? 30 : 415, 'input.request', true, title)
      wire('workspace.workspace', id + '.workspace')
      wire('route.' + side, id + '.when')
    }
    return g
  }
  if (name === 'retry') {
    const draft = template('fix-and-test', {
      dir,
      files,
      tests,
      goal: '주문 합계는 단가 × 수량 + 배송비입니다. 구현 담당은 계산식만 고치세요. 테스트 담당은 수량 4개 주문의 회귀 테스트를 추가하세요.',
    })
    draft.name = titles.retry
    draft.nodes.push(makeNode('Retry', 'repair', 706, 790, { role: 'code', limit: 1 }))
    draft.edges.push({ from: 'repair.policy', to: 'check.retry' })
    Object.assign(draft.nodes.find((n) => n.id === 'check').config, {
      redGreen: true,
      testId: 'shipping once',
      assertion: 'assert.equal(total(20, 4, 5), 85)',
      expected: '85',
    })
    return draft
  }
  function add(kind, id, col, y, config = {}, title) {
    const node = makeNode(kind, id, 36 + 335 * col, y, config)
    if (title) node.label = title
    g.nodes.push(node)
  }
  function wire(from, to) {
    g.edges.push({ from, to })
  }
  function agent(id, role, col, y, source, isLocal = true, title) {
    // New drafts only. Loading a saved graph must keep the original model IDs.
    const provider = gemmaTeam
      ? 'ollama'
      : multi
        ? {
            plan: 'ollama',
            fix: 'codex',
            spec: 'claude',
            review: three ? 'codex' : 'gemini',
            coverage: 'lmstudio',
          }[id]
        : isLocal
          ? 'ollama'
          : 'codex'
    add(
      'Agent',
      id,
      col,
      y,
      {
        role,
        instruction: defaultInstruction(id === 'coverage' ? 'coverage' : role),
        provider,
        ...(['ollama', 'lmstudio'].includes(provider)
          ? { model: four || five ? '' : defaultOllamaModel }
          : {}),
      },
      title,
    )
    if (role === 'review') wire(source, id + '.target')
    else {
      wire(source, id + (source === 'input.request' ? '.request' : '.plan'))
      wire('workspace.workspace', id + '.workspace')
    }
  }
  add('Input', 'input', 0, 50, { goal })
  add('Workspace', 'workspace', 0, 400, { dir, files, tests })
  if (!compete) agent('plan', 'plan', 1, 208, 'input.request')
  if (read) {
    agent('review', 'review', 2, 50, 'plan.plan', true, '코드 리뷰')
    agent('coverage', 'review', 2, 400, 'plan.plan', true, '테스트 범위 리뷰')
    wire('workspace.workspace', 'review.workspace')
    wire('workspace.workspace', 'coverage.workspace')
    return g
  }
  const col = compete ? 1 : 2
  if (compete) {
    agent('A', 'code', col, 50, 'input.request', false, '후보 A')
    agent('B', 'code', col, 400, 'input.request', true, '후보 B')
  } else {
    agent('fix', 'code', col, combined ? 50 : 208, 'plan.plan', false)
    if (combined) agent('spec', 'test', col, 400, 'plan.plan')
  }
  add('Check', 'check', col + 1, 205, { mode: compete ? 'compete' : 'integrate', requireTest: combined })
  for (const id of compete ? ['A', 'B'] : combined ? ['fix', 'spec'] : ['fix'])
    wire(id + '.patch', 'check.patches')
  if (sequential) wire('fix.patch', 'spec.reference')
  if (gemmaTeam) {
    // Local inference is independent of the separate device-sharing restriction.
    agent('review', 'review', col + 2, 205, 'check.candidate')
    return g
  }
  agent('review', 'review', col + 2, 452, 'check.final', !mixed, five ? '코드 리뷰' : undefined)
  if (five) agent('coverage', 'review', col + 2, 842, 'check.final', true, '테스트 범위 리뷰')
  add('Approval', 'approval', col + 2, 60)
  add('Apply', 'apply', col + 3, 205)
  for (const id of ['approval', 'apply']) {
    wire('check.final', id + '.final')
    wire('check.finalChecks', id + '.checks')
  }
  wire('review.findings', 'approval.reviews')
  if (five) wire('coverage.findings', 'approval.reviews')
  wire('approval.approval', 'apply.approval')
  if (mixed) {
    if (
      !defaults.goal &&
      files.length === 1 &&
      files[0] === 'total.mjs' &&
      tests.length === 1 &&
      tests[0] === 'total.test.mjs'
    ) {
      const node = (id) => g.nodes.find((n) => n.id === id).config
      node('plan').instruction =
        'One-sentence plan. Shipping is charged once, not multiplied. Preserve all tests and append one test for total(20, 4, 5).'
      node('fix').instruction =
        'Preserve the file layout. Change only the arithmetic expression in total.mjs to implement the requirement. No other changes.'
      node('spec').instruction =
        "Return only the full total.test.mjs file as an edit. Keep all existing lines exactly. Append exactly this JavaScript test on its own line: test('many', () => assert.equal(total(20, 4, 5), 85))"
      node('review').instruction =
        'Review both final files against the request. Check the test math and confirm the regression is covered. Report actual issues only.'
    }
  }
  return g
}

const object = (x) =>
  !!x &&
  typeof x === 'object' &&
  !Array.isArray(x) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(x))
const exact = (obj, keys) =>
  object(obj) && Object.keys(obj).length === keys.length && keys.every((key) => Object.hasOwn(obj, key))
const bounded = (n, max) => Number.isSafeInteger(n) && n >= 1 && n <= max
const text = (s, n) => typeof s === 'string' && s.length <= n && s.isWellFormed()
const strings = (a, n, m) => Array.isArray(a) && a.length <= n && a.every((s) => text(s, m))
const bool = (b) => typeof b === 'boolean'
const coordinate = (n) => Number.isFinite(n) && Math.abs(n) <= 1000000
const fields = {
  Human: { question: (s) => text(s, 1024), choices: (a) => strings(a, 12, 256) },
  Settings: {
    context: (s) => text(s, 4096),
    skills: (a) => strings(a, 16, 2048),
    hooks: (a) => strings(a, 16, 2048),
    memoryIds: (a) => strings(a, 16, 64),
  },
  Condition: {
    op: (s) => ['equals', 'contains', 'not_contains', 'nonempty', 'passed', 'failed'].includes(s),
    value: (s) => text(s, 1024),
  },
  Retry: {
    limit: (n) => n === 0 || bounded(n, 3),
    timeoutSec: (n) => bounded(n, 1800),
    role: (s) => ['auto', 'code', 'test'].includes(s),
  },
  Input: { goal: (s) => text(s, 8192), targets: (a) => strings(a, 128, 300) },
  Workspace: {
    dir: (s) => text(s, 2048),
    base: (s) => ['current', 'selected', 'commit'].includes(s),
    files: (a) => strings(a, 32, 512),
    tests: (a) => strings(a, 8, 512),
  },
  Agent: {
    role: (s) => agentRoles.includes(s),
    provider: (s) => providers.includes(s),
    model: (s) => text(s, 256),
    readOnly: bool,
    skills: (a) => strings(a, 16, 2048),
    hooks: (a) => strings(a, 16, 2048),
    instruction: (s) => text(s, 8192),
    required: bool,
    paths: (a) => strings(a, 32, 512),
  },
  Check: {
    mode: (s) => ['integrate', 'compete'].includes(s),
    minSuccess: (n) => bounded(n, 40),
    requireTest: bool,
    join: (s) => ['all_succeeded', 'all_settled', 'first_succeeded'].includes(s),
    redGreen: bool,
    testId: (s) => text(s, 300),
    assertion: (s) => text(s, 1024),
    expected: (s) => text(s, 256),
  },
  Approval: {},
  Apply: { postTest: bool },
}
function issue(code, message, node, port) {
  return { code, message, ...(node ? { node } : {}), ...(port ? { port } : {}) }
}
function shapeIssue(g) {
  if (
    !exact(g, [
      'schema',
      'name',
      'scope',
      'localOnly',
      'maxCalls',
      'timeoutSec',
      'maxParallel',
      'nodes',
      'edges',
      ...(object(g) && Object.hasOwn(g, 'fragments') ? ['fragments'] : []),
    ]) ||
    (Object.hasOwn(g, 'fragments') && !validFragments(g.fragments)) ||
    g.schema !== 1 ||
    !text(g.name, 120) ||
    !scopes.includes(g.scope) ||
    !bool(g.localOnly) ||
    !Array.isArray(g.nodes) ||
    !Array.isArray(g.edges)
  )
    return issue('GRAPH_SHAPE', '워크플로우 형식과 버전을 확인하세요.')
  if (
    g.nodes.length > 64 ||
    g.edges.length > 256 ||
    !bounded(g.maxCalls, 40) ||
    !bounded(g.timeoutSec, 600) ||
    !bounded(g.maxParallel, 8)
  )
    return issue(
      'GRAPH_LIMIT',
      '노드 64개, 연결 256개, 호출 40회, 시간 600초, 동시 실행 8개 이내로 설정하세요.',
    )
  for (const n of g.nodes) {
    if (
      !exact(n, ['id', 'kind', 'label', 'x', 'y', 'config']) ||
      !text(n.id, 40) ||
      !idPattern.test(n.id) ||
      forbidden.has(n.id) ||
      !text(n.label, 120) ||
      !coordinate(n.x) ||
      !coordinate(n.y)
    )
      return issue('NODE_SHAPE', '노드 ID, 이름과 위치를 확인하세요.')
    if (![...kinds, ...advancedKinds].includes(n.kind))
      return issue('UNSUPPORTED_NODE', '지원하지 않는 노드입니다.', n.id)
    if (!object(n.config)) return issue('INVALID_CONFIG', '노드 설정이 올바르지 않습니다.', n.id)
    for (const [key, value] of Object.entries(n.config)) {
      if (!Object.hasOwn(fields[n.kind], key) || !fields[n.kind][key](value))
        return issue(
          'INVALID_CONFIG',
          '지원하지 않는 설정이거나 값의 형식이 올바르지 않습니다.',
          n.id,
          idPattern.test(key) ? key : undefined,
        )
    }
  }
  if (
    g.edges.some(
      (e) =>
        !exact(e, ['from', 'to']) ||
        !text(e.from, 81) ||
        !text(e.to, 81) ||
        !endpoint.test(e.from) ||
        !endpoint.test(e.to),
    )
  )
    return issue('EDGE_SHAPE', '연결 양쪽에 노드 ID와 포트 이름을 지정하세요.')
}
export function validateShape(g) {
  return !shapeIssue(g)
}

// Sort object keys, nodes and connections independently of insertion order.
// Material arrays retain their order because they enter the model prompt.
export function semantic(graph) {
  const { schema, scope, localOnly, maxCalls, timeoutSec, maxParallel } = graph ?? {}
  const nodes = list(graph?.nodes)
    .map((n) => ({
      id: n?.id,
      kind: n?.kind,
      config: Object.fromEntries(
        Object.entries(n?.config ?? {})
          .sort(([a], [b]) => lexical(a, b))
          .map(([k, v]) => [k, Array.isArray(v) ? [...v] : v]),
      ),
    }))
    .sort((a, b) => lexical(a.id, b.id))
  const edges = list(graph?.edges)
    .map((edge) => ({ from: edge?.from, to: edge?.to }))
    .sort((a, b) => lexical(a.from, b.from) || lexical(a.to, b.to))
  return {
    schema,
    scope,
    localOnly,
    maxCalls,
    timeoutSec,
    maxParallel,
    nodes,
    edges,
    ...(graph?.fragments?.length ? { fragments: graph.fragments } : {}),
  }
}
const nodeOf = (port) => (typeof port === 'string' ? port.split('.')[0] : '')
export function affected(before, after) {
  function map(g) {
    const { nodes, edges, fragments, ...policy } = semantic(g)
    const incoming = new Map(nodes.map((n) => [n.id, []]))
    for (const e of edges) incoming.get(nodeOf(e.to))?.push(e)
    return new Map(
      nodes.map((n) => [
        n.id,
        JSON.stringify([
          policy,
          n,
          incoming.get(n.id),
          (fragments ?? []).filter((p) => Object.values(p.members).includes(n.id)),
        ]),
      ]),
    )
  }
  const old = map(before),
    next = map(after)
  const changed = new Set([...old.keys(), ...next.keys()].filter((id) => old.get(id) !== next.get(id)))
  const outgoing = new Map()
  for (const edge of [...list(before?.edges), ...list(after?.edges)]) {
    const from = nodeOf(edge?.from)
    if (!outgoing.has(from)) outgoing.set(from, [])
    outgoing.get(from).push(nodeOf(edge?.to))
  }
  // Set iteration also visits newly-added descendants, terminating on cycles.
  for (const id of changed) for (const child of outgoing.get(id) ?? []) if (child) changed.add(child)
  return [...changed].sort(lexical)
}

const controls = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/
const unsafeName =
  /[<>:"|?*\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]|[. ]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)|~\d+(?:\.|$)/i
const privateName =
  /^(?:\.git|\.ssh|\.aws|\.azure|\.gnupg|\.kube|\.docker|\.codex|\.claude|\.gemini|\.canvas|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.env(?:\..*)?|id_(?:rsa|dsa|ed25519|ecdsa).*|(?:auth|credentials?|secrets?|service[-_]?account)(?:\..*)?|.*\.(?:pem|pfx|p12|key|jks|kdbx|keystore)|local\.token|canvas\.sqlite.*|\.ac-owner)$/i
export const maybeSecret =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-|gh[pousr]_|github_pat_)[a-zA-Z0-9_-]{16,}|(?:api[_-]?key|password|access[_-]?token|secret)\s*[:=]\s*["']?[a-zA-Z0-9_.-]{8,}|Bearer\s+[a-zA-Z0-9_.-]{16,}/i
const slash = (s) => s.replaceAll('\\', '/')
const safePath = (s) =>
  !!s &&
  slash(s)
    .split('/')
    .every((p) => !!p && !unsafeName.test(p) && !privateName.test(p))
const testPath = /\.(?:test|spec)\.[cm]?[jt]s$/i
const emptyAnalysis = () => ({
  allowed: false,
  errors: [],
  calls: 0,
  workspaces: 0,
  checks: 0,
  layers: [],
  internal: [],
})
const singleLine = (s) => !!s.trim() && !controls.test(s) && !/[\r\n\t]/.test(s)
const unique = (values) => new Set(values).size === values.length

function validateSettings(graph, byKind, add) {
  const input = byKind.Input[0],
    workspace = byKind.Workspace[0]
  const { dir, base, files = [], tests = [] } = workspace?.config ?? {}
  if (maybeSecret.test(graph.name)) add('SECRET_DETECTED', '워크플로우 이름에서 인증 정보를 제거하세요.')
  if (input) {
    const { goal, targets = [] } = input.config
    if (!goal?.trim() || controls.test(goal))
      add('GOAL_REQUIRED', '요청 내용을 입력하세요.', input.id, 'goal')
    if (!targets.every(singleLine) || !unique(targets) || (targets.length && graph.scope === 'read_only'))
      add('INVALID_TARGET', '검사 가능한 작업에서 고유한 목표 테스트 이름을 지정하세요.', input.id, 'targets')
  }
  if (workspace) {
    const id = workspace.id
    if (!dir || !singleLine(dir) || !/^(?:[a-zA-Z]:[\\/]|\/(?!\/)).+/.test(dir))
      add('WORKSPACE_REQUIRED', '프로젝트의 절대 경로를 입력하세요.', id, 'dir')
    if (!base) add('BASE_REQUIRED', '작업 기준을 선택하세요.', id, 'base')
    if (!files.length) add('FILE_REQUIRED', '대상 코드 파일을 하나 이상 선택하세요.', id, 'files')
    if (graph.scope !== 'read_only' && !tests.length)
      add('TEST_REQUIRED', '검사할 테스트 파일을 연결하세요.', id, 'tests')
    const paths = [...files, ...tests]
    if (paths.some((p) => !safePath(p)))
      add('UNSAFE_PATH', '폴더 안의 허용된 상대 파일 경로를 지정하세요.', id, 'files')
    if (paths.length > 32 || !unique(paths.map((p) => slash(p).normalize('NFC').toLowerCase())))
      add('DUPLICATE_OR_EXCESS_PATH', '코드와 테스트를 합해 중복 없이 32개까지 지정하세요.', id, 'files')
    if (files.some((f) => testPath.test(f)))
      add('TEST_ROLE_REQUIRED', '테스트는 테스트 파일 목록에만 지정하세요.', id, 'files')
    if (tests.some((f) => !testPath.test(f)))
      add('NODE_TEST_REQUIRED', 'Node 테스트 파일 이름을 확인하세요.', id, 'tests')
  }
  for (const node of graph.nodes) {
    const { id, kind, config: c } = node
    if (
      maybeSecret.test(node.label) ||
      maybeSecret.test(id) ||
      Object.values(c).some((v) => [].concat(v).some((s) => typeof s === 'string' && maybeSecret.test(s)))
    )
      add('SECRET_DETECTED', '인증 정보로 보이는 내용을 제거하세요.', id)
    if (kind === 'Apply' && !bool(c.postTest))
      add('POST_TEST_REQUIRED', '적용 후 검사 여부를 선택하세요.', id, 'postTest')
    if (kind === 'Check') {
      if (!c.mode || !c.minSuccess || !bool(c.requireTest))
        add('CHECK_POLICY_REQUIRED', '후보 방식과 합류 조건을 지정하세요.', id)
    }
    if (kind !== 'Agent') continue
    const { role, provider, model = '', instruction = '', skills = [], hooks = [], paths = [] } = c
    const local = provider === 'ollama' || provider === 'lmstudio'
    if (writers.has(role) && c.readOnly)
      add(
        'READ_ONLY_AGENT',
        '읽기 전용 연결은 변경안을 만들 수 없습니다. 계획이나 리뷰 역할을 선택하세요.',
        id,
        'patch',
      )
    if (!role) add('ROLE_REQUIRED', '역할을 선택하세요.', id, 'role')
    if (!provider) add('PROVIDER_REQUIRED', '모델 제공자를 선택하세요.', id, 'provider')
    else if (!local && graph.localOnly)
      add('LOCAL_ONLY_REQUIRED', '로컬 전용 실행에 원격 제공자를 사용할 수 없습니다.', id, 'provider')
    if (local && !model.trim()) add('MODEL_REQUIRED', '설치된 로컬 모델 ID를 입력하세요.', id, 'model')
    else if (model && (!singleLine(model) || model !== model.trim() || model.startsWith('-')))
      add('INVALID_MODEL', '모델 ID를 확인하세요.', id, 'model')
    if (controls.test(instruction))
      add('INVALID_INSTRUCTION', '지시문에 허용되지 않는 제어 문자가 있습니다.', id, 'instruction')
    if (![skills, hooks].every((a) => a.every(singleLine) && unique(a)))
      add('INVALID_RESOURCE', '스킬과 훅은 고유한 이름 또는 ID로 선택하세요.', id)
    if (role !== 'review' && c.required === false)
      add('MANDATORY_ROLE', '리뷰만 참고용으로 지정할 수 있습니다.', id, 'required')
    if (paths.length) {
      const allowed = new Set((role === 'test' ? tests : files).map(slash))
      if (!writers.has(role) || !unique(paths.map(slash)) || paths.some((p) => !allowed.has(slash(p))))
        add('OUT_OF_SCOPE', '쓰기 범위는 담당 역할에 허용한 경로 안에서만 좁힐 수 있습니다.', id, 'paths')
    }
  }
}

// Each wire contributes a port binding and a dependency. Parallel wires like
// Check.final and Check.finalChecks represent one node dependency, two proofs.
function connections(graph, byId, add) {
  const incoming = new Map(),
    outgoing = new Map()
  const workspace = graph.nodes.find((n) => n.kind === 'Workspace')?.config
  const reviewPaths = [...(workspace?.files ?? []), ...(workspace?.tests ?? [])].map((p) =>
    slash(p).normalize('NFC').toLowerCase(),
  )
  const parents = new Map([...byId.keys()].map((id) => [id, new Set()]))
  const catalog = new Map([...byId].map(([id, n]) => [id, ports(n)]))
  const applied = graph.scope === 'applicable'
  const compete = graph.nodes.some((n) => n.kind === 'Check' && n.config.mode === 'compete')
  for (const { from, to } of graph.edges) {
    const [src, source] = from.split('.'),
      [dest, target] = to.split('.')
    const output = catalog.get(src)?.outputs.find((p) => p.name === source)
    const input = catalog.get(dest)?.inputs.find((p) => p.name === target)
    if (!output) add('UNKNOWN_OUTPUT', '현재 역할에서 제공하지 않는 출력입니다.', src, source)
    if (!input) add('UNKNOWN_INPUT', '현재 역할에서 받지 않는 입력입니다.', dest, target)
    if (!output || !input) continue
    if (!compatible(output, input)) {
      add(
        'PORT_TYPE_MISMATCH',
        '입력과 출력 자료형이 다릅니다. 발급 주체와 검사 단계를 확인하세요.',
        dest,
        target,
      )
      continue
    }
    if (!applied && ['final', 'finalChecks'].includes(source))
      add('FINAL_REQUIRES_APPLY', '최종본은 승인 후 적용 범위에서만 준비합니다.', src, source)
    if (compete && output.type === 'Patch' && target !== 'patches')
      add('CROSS_GROUP_PATCH', '경쟁 후보의 변경안은 각각 검사한 뒤 선택된 후보를 검토하세요.', dest, target)
    if (!incoming.has(to)) incoming.set(to, new Set())
    const sources = incoming.get(to)
    if (sources.has(from)) {
      add('DUPLICATE_EDGE', '이미 연결된 포트입니다.', dest, target)
      continue
    }
    if (!input.many && sources.size)
      add('DUPLICATE_INPUT', '이 입력에는 한 출력만 연결할 수 있습니다.', dest, target)
    sources.add(from)
    if (!outgoing.has(from)) outgoing.set(from, new Set())
    outgoing.get(from).add(to)
    parents.get(dest).add(src)
  }
  const wired = (id, port) => incoming.has(id + '.' + port)
  for (const [id, node] of byId) {
    const { kind, config } = node
    for (const p of catalog.get(id).inputs) {
      if (p.required && !wired(id, p.name)) add('MISSING_INPUT', p.label + ' 입력을 연결하세요.', id, p.name)
    }
    if (kind !== 'Agent') continue
    const role = config.role
    if (role !== 'review') {
      if (wired(id, 'request') && wired(id, 'plan'))
        add('MULTIPLE_SOURCES', '요청과 계획 중 하나만 연결하세요.', id, 'plan')
      if (!wired(id, 'request') && !wired(id, 'plan'))
        add('MISSING_INPUT', '요청 또는 선행 계획을 연결하세요.', id, 'request')
    }
    if (writers.has(role) && ![...(outgoing.get(id + '.patch') ?? [])].some((x) => x.endsWith('.patches')))
      add('UNBOUND_PATCH', '담당자의 변경안을 검사 노드에 연결하세요.', id, 'patch')
    if (role === 'plan' && graph.scope !== 'read_only' && !outgoing.has(id + '.plan'))
      add('UNUSED_PLAN', '사용할 계획 출력을 연결하거나 남는 계획 노드를 제거하세요.', id, 'plan')
    if (role === 'review' && applied && !outgoing.has(id + '.findings'))
      add('UNBOUND_REVIEW', '검토 판정을 승인 노드에 연결하세요.', id, 'findings')
    if (role === 'review')
      for (const source of incoming.get(id + '.target') ?? []) {
        const [origin, port] = source.split('.')
        const material =
          port === 'request'
            ? 'request.txt'
            : port === 'plan'
              ? origin + '.plan.txt'
              : port === 'patch'
                ? origin + '.patch'
                : null
        if (material && !safePath(material))
          add(
            'INVALID_ARTIFACT_PATH',
            '검토 자료의 파일 이름으로 사용할 수 없는 노드 ID입니다.',
            origin,
            port,
          )
        if (!wired(id, 'workspace')) continue
        if (!['request', 'plan'].includes(port))
          add(
            'REVIEW_SCOPE_MISMATCH',
            '요청이나 계획을 검토할 때만 작업 폴더의 자료를 추가로 받을 수 있습니다.',
            id,
            'workspace',
          )
        else if (reviewPaths.length >= 32 || reviewPaths.includes(material.toLowerCase()))
          add(
            'REVIEW_SCOPE_INVALID',
            '검토 자료와 작업 파일의 이름이 겹치거나 총 32개를 초과합니다.',
            id,
            'workspace',
          )
      }
  }
  return { parents, wired }
}

function topological(parents, add) {
  const layers = []
  while (parents.size) {
    const ready = [...parents]
      .filter(([, sources]) => !sources.size)
      .map(([id]) => id)
      .sort(lexical)
    if (!ready.length) {
      // Following unresolved inputs must revisit a node on an actual cycle.
      let id = parents.keys().next().value
      const seen = new Set()
      while (!seen.has(id)) {
        seen.add(id)
        id = parents.get(id).values().next().value
      }
      add('CYCLE', '이 노드로 되돌아오는 연결을 해제하세요.', id)
      break
    }
    layers.push(ready)
    for (const id of ready) parents.delete(id)
    for (const p of parents.values()) for (const id of ready) p.delete(id)
  }
  return layers
}

// Only a finite list of conditions can be selected. Values are data, never source code.
function advancedValidation(g, kinds, byId, policy, add, result) {
  const incoming = (ref) => g.edges.find((e) => e.to === ref)?.from
  const dest = (id) => g.edges.filter((e) => nodeOf(e.from) === id)
  const testNodes = kinds.Agent.filter((n) => n.config.role === 'test')
  for (const n of kinds.Human) {
    const { question, choices = [] } = n.config
    if (!question?.trim() || controls.test(question) || !choices.every(singleLine) || !unique(choices))
      add('INVALID_QUESTION', '질문과 구분되는 선택지를 확인하세요.', n.id, 'question')
    if (!dest(n.id).length) add('UNUSED_ANSWER', '답변을 조건 또는 담당자에게 연결하세요.', n.id, 'answer')
  }
  for (const n of kinds.Settings) {
    const { skills = [], hooks = [], memoryIds = [], context = '' } = n.config
    if (
      !(skills.length || hooks.length || memoryIds.length || context.trim()) ||
      controls.test(context) ||
      ![skills, hooks, memoryIds].every((a) => a.every(singleLine) && unique(a))
    )
      add('INVALID_SETTINGS', '공유할 설정 또는 기억을 선택하세요.', n.id, 'settings')
    if (!dest(n.id).length) add('UNUSED_SETTINGS', '설정을 받을 담당자를 연결하세요.', n.id, 'settings')
  }
  for (const n of kinds.Condition) {
    const { op, value = '' } = n.config
    const data = incoming(n.id + '.source')
    const checks = data?.endsWith('.checks')
    if (
      !op ||
      Boolean(checks) !== ['passed', 'failed'].includes(op) ||
      (!checks && op !== 'nonempty' && !value.trim()) ||
      controls.test(value)
    )
      add(
        'INVALID_COMPARISON',
        '검사 결과에는 통과·실패를, 텍스트에는 비교할 값을 설정하세요.',
        n.id,
        'source',
      )
    if (!dest(n.id).length) add('UNUSED_BRANCH', '참 또는 거짓을 에이전트의 실행 조건에 연결하세요.', n.id)
    for (const edge of dest(n.id)) {
      const agent = nodeOf(edge.to)
      const target = incoming(agent + '.target')?.split('.')[1]
      if (checks && !['candidate', 'checks', 'final', 'finalChecks'].includes(target))
        add('CHECK_BRANCH_SCOPE', '검사 조건은 후보나 최종 결과 리뷰에만 연결하세요.', agent, 'when')
    }
  }
  const check = kinds.Check[0]
  if (policy) {
    const { join, mode, redGreen, testId, assertion, expected } = policy
    if (
      (join && mode === 'integrate' && join !== 'all_succeeded') ||
      (join === 'first_succeeded' && policy.minSuccess !== 1)
    )
      add('INVALID_JOIN', '통합은 모두 성공, 첫 통과 선택은 최소 성공 1만 허용합니다.', check.id, 'join')
    if (redGreen) {
      if (
        !policy.requireTest ||
        testNodes.length !== 1 ||
        !testId?.trim() ||
        !singleLine(testId) ||
        !validAssertion(assertion, expected)
      )
        add(
          'INVALID_RED_GREEN',
          '필수 테스트 담당 1명과 새 테스트 ID, 구체적인 assert.equal 호출과 기대값을 확인하세요.',
          check.id,
          'assertion',
        )
      result.internal.push('Red → Green · 기준 → 테스트 추가 후 실패 → 구현 후 통과 → 전체 회귀')
    }
  }
  for (const n of kinds.Retry) {
    const { limit, role, timeoutSec } = n.config
    if (
      !role ||
      limit === undefined ||
      !timeoutSec ||
      policy?.mode !== 'integrate' ||
      incoming(check?.id + '.retry') !== n.id + '.policy' ||
      kinds.Retry.length !== 1 ||
      (role === 'test' && !testNodes.length)
    )
      add('INVALID_RETRY', '통합 검사에 반복 정책 하나와 수정 가능한 역할을 연결하세요.', n.id, 'policy')
    if (limit) result.internal.push('검사 실패 시 최대 ' + limit + '회 수정 · 동일 오류와 예산 소진 시 중단')
  }
}
export function validAssertion(assertion, expected) {
  if (
    !assertion ||
    !expected ||
    !/^assert\.(?:strictEqual|equal)\(\s*[a-zA-Z_$][\w$]*\([^()\n;]*\)\s*,\s*[^\n;()]+\)$/.test(
      assertion.trim(),
    )
  )
    return false
  const literal = assertion
    .trim()
    .split(/\)\s*,\s*/)
    .at(-1)
    .slice(0, -1)
    .trim()
  if (literal !== expected.trim()) return false
  try {
    const v = JSON.parse(literal)
    return ['boolean', 'number', 'string'].includes(typeof v) || v === null
  } catch {
    return false
  }
}
export function conditionResult(op, actual, value = '') {
  switch (op) {
    case 'equals':
      return actual === value
    case 'contains':
      return actual.includes(value)
    case 'not_contains':
      return !actual.includes(value)
    case 'nonempty':
      return !!actual.trim()
    case 'passed':
    case 'failed':
      return actual === op
    default:
      throw Error('INVALID_COMPARISON')
  }
}

export function analyze(graph) {
  const result = emptyAnalysis()
  const malformed = shapeIssue(graph)
  if (malformed) {
    result.errors.push(malformed)
    return result
  }
  const add = (...args) => result.errors.push(issue(...args))
  const byId = new Map(),
    byKind = Object.fromEntries([...kinds, ...advancedKinds].map((k) => [k, []]))
  for (const node of graph.nodes) {
    if (byId.has(node.id)) add('DUPLICATE_NODE', '같은 ID의 노드가 있습니다.', node.id)
    byId.set(node.id, node)
    byKind[node.kind].push(node)
  }
  const read = graph.scope === 'read_only',
    applied = graph.scope === 'applicable'
  const expected = {
    Input: 1,
    Workspace: 1,
    Check: read ? 0 : 1,
    Approval: applied ? 1 : 0,
    Apply: applied ? 1 : 0,
  }
  for (const [kind, count] of Object.entries(expected)) {
    const nodes = byKind[kind]
    if (!count && nodes.length)
      add('SCOPE_MISMATCH', '현재 반영 범위에서 ' + label[kind] + ' 노드를 사용할 수 없습니다.', nodes[0].id)
    else if (nodes.length < count) add('MISSING_' + kind.toUpperCase(), label[kind] + ' 노드가 필요합니다.')
    else if (nodes.length > count)
      add('MULTIPLE_' + kind.toUpperCase(), label[kind] + ' 노드는 하나만 사용하세요.', nodes[1].id)
  }
  result.errors.push(...fragmentIssues(graph))
  validateSettings(graph, byKind, add)
  const { parents, wired } = connections(graph, byId, add)
  result.layers = topological(parents, add)
  const agents = byKind.Agent,
    authors = agents.filter((n) => writers.has(n.config.role))
  const tests = authors.filter((n) => n.config.role === 'test')
  const check = byKind.Check[0],
    policy = check?.config
  result.calls = agents.length
  result.workspaces = authors.length
  result.checks = check && authors.length ? (policy.mode === 'compete' ? authors.length : 1) : 0
  if (!agents.length) add('AGENT_REQUIRED', '실행할 에이전트를 연결하세요.')
  if (result.calls > graph.maxCalls) add('BUDGET_EXHAUSTED', '예정된 모델 호출 수가 실행 한도를 초과합니다.')
  if (read && authors.length)
    add('READ_ONLY', '읽기 전용 실행에는 계획과 리뷰 역할만 허용됩니다.', authors[0].id, 'role')
  if (!read && authors.length === tests.length)
    add('CODE_REQUIRED', '구현 역할의 변경안이 필요합니다.', check?.id, 'patches')
  if (check) {
    if (policy.mode === 'compete') {
      if (authors.length < 2 || tests.length || policy.requireTest)
        add(
          'COMPETITION_AUTHORS',
          '경쟁 모드에는 구현 역할 두 개 이상을 연결하고 테스트 작성 의무를 해제하세요.',
          check.id,
          'patches',
        )
      if (policy.minSuccess > authors.length)
        add('INVALID_MINIMUM', '최소 성공 수가 후보 수보다 큽니다.', check.id, 'minSuccess')
    } else {
      if (policy.minSuccess !== 1)
        add('INVALID_MINIMUM', '통합 후보는 최소 성공 수 1을 사용합니다.', check.id, 'minSuccess')
      if (policy.requireTest && !tests.length)
        add('TEST_AUTHOR_REQUIRED', '필수 테스트 작성 역할을 연결하세요.', check.id, 'patches')
    }
  }
  advancedValidation(graph, byKind, byId, policy, add, result)
  for (const n of authors.sort((a, b) => lexical(a.id, b.id)))
    if (wired(n.id, 'request')) result.internal.push('host.plan → ' + n.id + ' · 기본 계획, 모델 호출 0회')
  if (check)
    result.internal.push(
      'workspace.integrate · ' + result.checks + '개 후보',
      'check.node · 후보별 기준본과 변경본 검사',
    )
  if (policy?.mode === 'compete')
    result.internal.push(
      (policy.join ?? 'all_settled') +
        ' · ' +
        (policy.join === 'first_succeeded'
          ? '첫 검사 통과 후보를 고정'
          : policy.join === 'all_succeeded'
            ? '선택된 모든 후보 통과 후 사용자 선택'
            : '검증 성공 ' + policy.minSuccess + '개 이상, 사용자 선택'),
    )
  if (applied)
    result.internal.push(
      'workspace.prepare · 현재 저장본 병합',
      'check.node · 최종본 재검증',
      'human.approval · 사람 확인',
      'workspace.apply · 승인한 결과만 적용',
    )
  result.allowed = !result.errors.length
  return result
}

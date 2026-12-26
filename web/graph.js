import { validFragments, fragmentIssues } from './fragments.js'
import {reviewWave} from './review-merge.js'
import {validCostPlan, matchesAgents, canonicalCost} from './cost-policy.js'
export const defaultOllamaModel = 'gemma4:12b'
export const defaultTemplate = 'three-providers'
export const advancedKinds = Object.freeze(['Condition', 'Retry', 'Human', 'Settings','Merge'])
// This module runs unchanged in the authenticated PC view and the daemon.
// No IO, provider lookup or graph execution is allowed during analysis.
export const kinds = Object.freeze(['Input', 'Workspace', 'Agent', 'Check', 'Approval', 'Apply'])
const agentRoles = ['plan', 'code', 'test', 'review']
const paidProviders = ['openai-api','anthropic-api','gemini-api','xai-api']
const providers = ['codex', 'claude', 'gemini', 'ollama', 'lmstudio','isolated', ...paidProviders]
const scopes = ['applicable', 'proposal_only', 'read_only']
const writers = new Set(['code', 'test'])
const label = {
  Merge:'결과 병합',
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
    Merge:{},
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
    case 'Merge':
      inputs.push(port('items','자료 목록',['Plan','Findings','Request','Answer'],many))
      outputs.push(port('results','병합 결과','ResultSet'))
      break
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
      inputs.push(port('when','실패 분기','Branch'),port('analysis','오류 분석 담당','Plan'),port('replan','재설계 담당','Plan'))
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
          port('results','참고 결과','ResultSet'),
        )
        if (role === 'plan') outputs.push(port('plan', '계획', 'Plan'))
        else {
          inputs.push(port('reference', '참고 변경', 'Patch', { many: true }))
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
    'group-race':'두 팀의 구현과 테스트 비교',
    'merge-plans':'두 계획을 병합해 공동 구현',
    'merge-reviews':'두 리뷰 비교와 종합',
    'repair-team':'실패 분석과 재설계',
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
    mergeReviews = name === 'merge-reviews',
    three = name === 'three-providers' || mergeReviews,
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
  if(name==='group-race'||name==='merge-plans'){
    const race=name==='group-race'
    g.timeoutSec=480
    add('Input','input',0,50,{goal})
    add('Workspace','workspace',0,365,{dir,files,tests})
    agent('plan','plan',1,30,'input.request',true,'Gemma · 구현 계획')
    if(!race){
      agent('risks','plan',1,476,'input.request',true,'Gemma · 위험과 경계 조건')
      g.nodes.at(-1).config.instruction='요청의 예외 조건과 회귀 위험을 분석해 테스트 계획을 세워 주세요.'
      add('Merge','brief',2,200)
      wire('plan.plan','brief.items')
      wire('risks.plan','brief.items')
    }
    add('Check','check',5,345,{mode:race?'compete':'integrate',requireTest:true,...(race?{join:'all_settled'}:{})})
    for(const [group,y] of race?[['blue',50],['green',585]]:[['joint',134]]){
      const code=group+'Code',test=group+'Tests'
      for(const [id,role,col,provider] of [[code,'code',3,group==='green'?'claude':'codex'],[test,'test',4,group==='green'?'codex':'claude']]){
        agent(id,role,col,y,race?'plan.plan':'input.request',false,group+' · '+roleLabel[role])
        Object.assign(g.nodes.at(-1).config,{provider,...(race?{groupId:group,groupAttempts:1}:{})})
        if(!race)wire('brief.results',id+'.results')
        wire(id+'.patch','check.patches')
      }
      wire(code+'.patch',test+'.reference')
    }
    agent('review','review',6,435,'check.final',true,'최종 결과 리뷰')
    add('Approval','approval',6,40)
    add('Apply','apply',7,180)
    for(const dest of ['approval','apply']){
      wire('check.final',dest+'.final')
      wire('check.finalChecks',dest+'.checks')
    }
    wire('review.findings','approval.reviews')
    wire('approval.approval','apply.approval')
    return g
  }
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
  if(name==='repair-team'){
    const draft=template('fix-and-test',{dir,files,tests,goal})
    draft.name=titles[name]
    draft.timeoutSec=480
    draft.maxCalls=16
    draft.localOnly=true
    for(const n of draft.nodes.filter(n=>n.kind==='Agent')) {
      n.config.provider='ollama'
      n.config.model=defaultOllamaModel
    }
    for(const [id,y,label] of [['diagnose',900,'첫 실패 분석'],['redesign',1325,'설계 문제 재계획']]) {
      const n=makeNode('Agent',id,371,y,{role:'plan',provider:'ollama',model:defaultOllamaModel,readOnly:true})
      n.label=label
      draft.nodes.push(n)
      draft.edges.push({from:'input.request',to:id+'.request'},{from:'workspace.workspace',to:id+'.workspace'})
    }
    draft.nodes.push(makeNode('Condition','failure',1041,980,{op:'failed',value:''}),
      makeNode('Retry','repair',706,1000,{limit:2,role:'auto',timeoutSec:600}))
    draft.edges.push({from:'diagnose.plan',to:'repair.analysis'},{from:'redesign.plan',to:'repair.replan'},
      {from:'check.checks',to:'failure.source'},{from:'failure.yes',to:'repair.when'},
      {from:'repair.policy',to:'check.retry'})
    return draft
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
            coverage: mergeReviews ? 'claude' : 'lmstudio',
            digest: 'ollama',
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
  if (five || mergeReviews) agent('coverage', 'review', col + 2, 842, 'check.final', true, '테스트 범위 리뷰')
  add('Approval', 'approval', col + 2, 60)
  add('Apply', 'apply', col + 3, 205)
  for (const id of ['approval', 'apply']) {
    wire('check.final', id + '.final')
    wire('check.finalChecks', id + '.checks')
  }
  wire('review.findings', 'approval.reviews')
  if (five || mergeReviews) wire('coverage.findings', 'approval.reviews')
  if (mergeReviews) {
    add('Merge','opinions',col+3,642,{},'최종 리뷰 모음')
    for (const member of ['review','coverage']) wire(member+'.findings','opinions.items')
    agent('digest','plan',col+4,642,'input.request',true,'리뷰 종합')
    Object.assign(g.nodes.at(-1).config,{readOnly:true,
      instruction:'Summarize the independent reviews in the user language. Keep disagreements and unresolved questions visible. Suggest next steps without approving or editing anything.'})
    wire('opinions.results','digest.results')
  }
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
const overrideMode=v=>['default','inherit','empty','replace'].includes(v)
const coordinate = (n) => Number.isFinite(n) && Math.abs(n) <= 1000000
const fields = {
  Human: { question: (s) => text(s, 1024), choices: (a) => strings(a, 12, 256), duringRun:bool,
    advisor:(x)=>['off','antigravity','gemini','panel'].includes(x) },
  Merge:{},
  Settings: {
    autoDefault:v=>v==='project'||v==='recipe',
    autoTargets:a=>strings(a,64,40)&&unique(a)&&a.every(id=>idPattern.test(id)),
    settingPin:x=>exact(x,['id','version','digest'])&&text(x.id,36)&&bounded(x.version,2147483647)&&text(x.digest,64),
    modelDefault:s=>text(s,160)&&(!s||/^[\w.\-]+=[\w.:/+\-]+$/.test(s)),
    optionalHooks:bool,
    settingsLayer:(s)=>['project','recipe','linked'].includes(s),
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
    create: (a) => strings(a, 32, 512),
    remove: (a) => strings(a, 32, 512),
    moves: (a) => strings(a,16,1032),
  },
  Agent: {
    role: (s) => agentRoles.includes(s),
    orchestrator: v=>v===true,
    research: bool,
    provider: (s) => providers.includes(s),
    model: (s) => text(s, 256),
    effort: (s) => ['low','medium','high','xhigh','max'].includes(s),
    outputTokens: (s) => Number.isInteger(s) && s>=256 && s<=4096,
    localSteps: s=>Number.isInteger(s)&&s>=2&&s<=6,
    localCheck: s=>s===true,
    localDetail: s=>s===true,
    readOnly: bool,
    skills: (a) => strings(a, 16, 2048),
    hooks: (a) => strings(a, 16, 2048),
    instruction: (s) => text(s, 8192),
    required: bool,
    paths: (a) => strings(a, 32, 512),
    readPaths:a=>strings(a,32,512),
    sendPaths:a=>strings(a,32,512),
    groupId:s=>s===''||/^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(s),
    groupAttempts:n=>Number.isInteger(n)&&n>=0&&n<=3,
    inheritance:s=>['inherit','replace','empty'].includes(s),
    skillsMode:overrideMode,contextMode:overrideMode,memoryIdsMode:overrideMode,hooksMode:overrideMode,
    modelMode:v=>['inherit','replace','empty'].includes(v),
    context:s=>text(s,4096),
  },
  Check: {
    mode: (s) => ['integrate', 'compete'].includes(s),
    minSuccess: (n) => bounded(n, 40),
    requireTest: bool,
    join: (s) => ['all_succeeded', 'all_settled', 'first_succeeded'].includes(s),
    redGreen: bool,
    testId: (s) => text(s, 300),
    assertion: (s) => text(s, 1024),
    testModule:s=>text(s,512),
    proofRows:s=>text(s,4096),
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
      ...(object(g) && Object.hasOwn(g,'costPlan')?['costPlan']:[]),
      ...(object(g) && Object.hasOwn(g,'stopAt')?['stopAt']:[]),
    ]) ||
    (Object.hasOwn(g,'stopAt')&&(!text(g.stopAt,40)||!idPattern.test(g.stopAt))) ||
    (Object.hasOwn(g,'costPlan')&&!validCostPlan(g.costPlan)) ||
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
    ...(graph?.stopAt ? {stopAt:graph.stopAt} : {}),
    ...(validCostPlan(graph?.costPlan)?{costPlan:canonicalCost(graph.costPlan)}:{}),
  }
}
const nodeOf = (port) => (typeof port === 'string' ? port.split('.')[0] : '')
// Control wires (including retries), role settings and data are all dependencies.
// Do not traverse outgoing wires or expand siblings of a candidate.
function outputAncestors(graph,id){
  const parents=new Map()
  for(const edge of graph.edges){
    const to=nodeOf(edge.to)
    if(!parents.has(to))parents.set(to,new Set())
    parents.get(to).add(nodeOf(edge.from))
  }
  const ids=new Set([id])
  for(const current of ids)
    for(const prev of parents.get(current)??[])ids.add(prev)
  return ids
}

// Materialize a new execution graph, leaving the draft, published revision and
// previous run untouched. The server analyzes and hashes these exact inputs.
export function projectOutput(source,id){
  const g=structuredClone(source)
  const output=g.nodes.find(n=>n.id===id)
  if(!['Agent','Merge','Check','Approval','Apply'].includes(output?.kind))
    throw Error('실행할 출력 노드를 선택하세요.')
  const ids=outputAncestors(g,id)
  for(const kind of ['Workspace','Input']){
    // A review of a request need not consume files. Its host still needs
    // the workspace's project policy, and every run needs a goal.
    const roots=g.nodes.filter(n=>n.kind===kind)
    if(!roots.some(n=>ids.has(n.id))){
      if(roots.length!==1)throw Error(label[kind]+' 노드를 하나 지정하세요.')
      ids.add(roots[0].id)
    }
  }
  const apply=output.kind==='Apply'
  if(apply&&(source.scope!=='applicable'||source.stopAt||
     g.nodes.some(n=>!ids.has(n.id)&&n.kind==='Agent'&&n.config.role==='review'&&n.config.required!==false)))
    throw Error('승인 후 적용 범위에서 필수 리뷰를 모두 승인 노드에 연결하세요.')
  if(g.fragments)g.fragments=g.fragments.filter(f=>{
    const members=Object.values(f.members)
    if(!members.some(k=>ids.has(k)))return false
    if(!members.every(k=>ids.has(k)))throw Error('고정된 하위 흐름의 일부만 실행할 수 없습니다. 흐름 전체의 출력을 선택하거나 고정을 푸세요.')
    return true
  })
  g.nodes=g.nodes.filter(n=>ids.has(n.id))
  g.edges=g.edges.filter(e=>ids.has(nodeOf(e.to)))
  if(g.costPlan)g.costPlan.rates=g.costPlan.rates.filter(r=>ids.has(r.id))
  if(apply)return g

  g.stopAt=id
  const agents=g.nodes.filter(n=>n.kind==='Agent')
  const checked=g.nodes.some(n=>n.kind==='Check')
  const writing=agents.some(n=>writers.has(n.config.role))
  if((writing||checked)&&source.scope==='read_only')
    throw Error('읽기 전용 흐름에서는 변경안을 생성할 수 없습니다.')
  g.scope=writing||checked?'proposal_only':'read_only'
  if(!checked){
    for(const n of g.nodes.filter(n=>n.kind==='Input'))n.config.targets=[]
    // Preserve permitted reads. New files assigned to omitted writers are
    // neither sent as inputs nor promised as operations on the projected run.
    const authors=agents.filter(n=>['code','test'].includes(n.config.role))
    const owned=p=>authors.some(n=>n.config.role===(testRunner(p)?'test':'code')&&
      (!n.config.paths?.length||n.config.paths.map(slash).includes(p)))
    for(const {config:w} of g.nodes.filter(n=>n.kind==='Workspace')){
      const {create,remove,moves}=workspaceOps(w)
      const discarded=new Set([...create,...moves.map(m=>m.to)].filter(p=>!owned(p)))
      if(w.create)w.create=create.filter(owned)
      if(w.remove)w.remove=remove.filter(owned)
      if(w.moves)w.moves=w.moves.filter((_,i)=>owned(moves[i].from)||owned(moves[i].to))
      for(const {config:c} of agents)for(const key of ['readPaths','sendPaths']){
        if(!c[key]?.length)continue
        const allowed=c[key].filter(p=>!discarded.has(slash(p)))
        if(!allowed.length)throw Error('선택된 역할의 경로 범위에 기존 파일이 없습니다. 읽기·전송 범위를 지정하세요.')
        c[key]=allowed
      }
    }
  }
  return g
}
// Writers receive acceptance criteria even without a wire from the test
// author. Keep the preview and the daemon's reuse decision in lockstep.
export function proofContracts(graph) {
  const check=graph.nodes.find(n=>n.kind==='Check')?.config
  const contracts=new Map()
  if(!check)return contracts
  const {testId,redGreen,assertion,expected,requireTest,proofRows,testModule}=check
  const common=[testId,redGreen,assertion,expected,requireTest,proofRows,testModule]
  const groups=check.mode==='compete'?candidateGroups(graph):undefined
  const proofs=new Map((groups?.map(g=>g.id)??['combined']).map(id=>[
    id,proofsForCandidate(graph,id).map(p=>[
      p.owner,p.paths,p.newTest,p.testId,p.assertion,p.expected,p.testModule,
    ]),
  ]))
  for(const n of graph.nodes){
    if(n.kind!=='Agent'||n.config.role==='review')continue
    const group=groups?groups.find(c=>c.ids.includes(n.id))?.id:'combined'
    contracts.set(n.id,[common,group&&proofs.get(group)])
  }
  return contracts
}
export function affected(before, after) {
  function map(g) {
    const { nodes, edges, fragments, ...policy } = semantic(g)
    const contracts = shapeIssue(g) ? new Map() : proofContracts(g)
    const incoming = new Map(nodes.map((n) => [n.id, []]))
    for (const e of edges) incoming.get(nodeOf(e.to))?.push(e)
    return new Map(
      nodes.map((n) => [
        n.id,
        JSON.stringify([
          policy,
          n,
          contracts.get(n.id),
          incoming.get(n.id),
          ...(n.config.orchestrator?[edges.filter(e=>e.from===n.id+'.plan').map(e=>{
            const child=nodes.find(x=>x.id===nodeOf(e.to))
            return [e.to,child?.config.role,child?.config.paths]
          })]:[]),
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
// Deliberately infer the adapter only from selected paths, never project
// scripts, imports or an AI-supplied command.
export function testRunner(path) {
  const file = slash(path)
  if (/(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/.test(file)) return 'pytest'
  if (!/\.(?:test|spec)\.[cm]?[jt]s$/i.test(file)) return
  return /(?:^|\/)vitest\/|\.vitest\.(?:test|spec)\./i.test(file) ? 'vitest' : 'node'
}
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

// Keep line-oriented input editable. Invalid endpoints remain visible to
// analyze() and must never become an implicit delete or an ignored move.
export function workspaceOps(workspace={}) {
  const create=(workspace.create??[]).map(slash)
  const remove=(workspace.remove??[]).map(slash)
  const moves=(workspace.moves??[]).map(row=>{
    const parts=row.split(/\s*(?:→|->|=>)\s*/).map(slash)
    return parts.length===2 ? {from:parts[0],to:parts[1]} : {from:'',to:''}
  })
  return {create,remove,moves}
}
export function workspaceCode(workspace={}) {
  const {create,moves}=workspaceOps(workspace)
  return [...(workspace.files??[]).map(slash),...create.filter(p=>!testRunner(p)),...moves.map(m=>m.to)]
}
export function workspaceTests(workspace={}) {
  return [...(workspace.tests??[]).map(slash),...(workspace.create??[]).map(slash).filter(testRunner)]
}
// Both delegation and execution must recognize hooks inherited through
// settings. A role's direct hooks require an explicit override to clear.
export function settingsMode(config,field){
  const mode=config[field+'Mode']
  if(mode&&mode!=='default')return mode
  const general=config.inheritance??'inherit'
  return field==='hooks'&&general==='empty'?'replace':general
}
// Shared by the PC planner and draft comparison. Required hooks survive
// clearing the optional settings, even for an entirely empty node override.
export function effectiveSettings(graph,n){
  const rank={project:0,recipe:1,linked:2}
  const sources=graph.edges.filter(e=>e.to===n.id+'.settings')
    .map(e=>e.from.split('.')[0]).sort()
    .map(id=>graph.nodes.find(x=>x.id===id)).filter(s=>s?.kind==='Settings')
    .sort((a,b)=>rank[a.config.settingsLayer??'linked']-rank[b.config.settingsLayer??'linked'])
  const inherit=n.config.inheritance??'inherit'
  const mode=field=>settingsMode(n.config,field)
  const contributors=field=>sources.filter(s=>
    mode(field)==='inherit'||(field==='hooks'&&!s.config.optionalHooks))
  const shared=key=>[...new Set([
    ...contributors(key).flatMap(s=>s.config[key]??[]),
    ...(mode(key)==='empty'?[]:n.config[key]??[]),
  ])]
  const sourceModel=sources.filter(s=>s.config.modelDefault?.startsWith(n.config.provider+'=')).at(-1)
  function fieldsFrom(s){
    const fields=['skills','hooks','memoryIds','context'].filter(k=>contributors(k).includes(s)&&!!s.config[k]?.length)
    if(sourceModel===s&&n.config.modelMode==='inherit')fields.push('model')
    return fields
  }
  return {sources,inherit,mode,contributors,shared,sourceModel,fieldsFrom}
}
export function deliveredPaths(c,workspace){
  const allowed = [...workspaceCode(workspace),...workspaceTests(workspace)].map(slash)
  const local = c.readPaths?.length ? c.readPaths.map(slash) : allowed
  return (c.sendPaths?.length ? c.sendPaths.map(slash) : local).filter(p=>local.includes(p)&&allowed.includes(p))
}
// A patch reference is an explicit data edge. Check.patches and Review.target
// never add an implicit model recipient. Sort like the semantic graph, so a
// reorder of the visual wires cannot reorder a model prompt.
export function patchReferences(graph, id) {
  return graph.edges.filter(edge => edge.to === id + '.reference' && edge.from.endsWith('.patch'))
    .map(edge => nodeOf(edge.from)).sort(lexical)
}
function validateSettings(graph, byKind, add) {
  const input = byKind.Input[0],
    workspace = byKind.Workspace[0]
  const { dir, base, files = [], tests:existingTests = [] } = workspace?.config ?? {}
  const tests=workspaceTests(workspace?.config)
  if (maybeSecret.test(graph.name)) add('SECRET_DETECTED', '워크플로우 이름에서 인증 정보를 제거하세요.')
  if(graph.costPlan&&!matchesAgents(graph.costPlan,graph.nodes))
    add('COST_PLAN_CHANGED','역할 또는 모델이 변경됐습니다. 비용 계획에서 요율을 다시 지정하거나 계획을 해제하세요.')
  if (input) {
    const { goal, targets = [] } = input.config
    if (!goal?.trim() || controls.test(goal))
      add('GOAL_REQUIRED', '요청 내용을 입력하세요.', input.id, 'goal')
    if (!targets.every(singleLine) || !unique(targets) || (targets.length && graph.scope === 'read_only'))
      add('INVALID_TARGET', '검사 가능한 작업에서 고유한 목표 테스트 이름을 지정하세요.', input.id, 'targets')
  }
  if (workspace) {
    const id = workspace.id
    const {create,remove,moves}=workspaceOps(workspace.config)
    const sources=[...remove,...moves.map(m=>m.from)]
    const code=workspaceCode(workspace.config)
    if(create.length||sources.length){
      if(graph.scope==='read_only')add('READ_ONLY','읽기 전용 작업에서는 파일 작업을 지우세요.',id,'create')
      if(!unique(sources)||sources.some(p=>!files.map(slash).includes(p)))
        add('OUT_OF_SCOPE','삭제하거나 이동할 원본은 기존 코드 파일에 한 번만 지정하세요.',id,'remove')
      if(moves.some(m=>!m.from||!m.to))add('INVALID_MOVE','이동은 원본 → 목적지 형식을 사용하세요.',id,'moves')
      const teams=byKind.Check.some(n=>n.config.mode==='compete')?
        candidateGroups(graph).map(g=>g.ids):[byKind.Agent.map(n=>n.id)]
      for(const ids of teams){
        const authors=byKind.Agent.filter(n=>n.config.role==='code'&&ids.includes(n.id))
        const names=n=>n.config.paths?.length?n.config.paths.map(slash):code
        for(const m of moves)if(authors.some(n=>names(n).includes(m.from)!==names(n).includes(m.to)))
          add('MOVE_REQUIRES_BOTH','이동 전후 경로는 한 구현 역할에 함께 배정하세요.',id,'moves')
        if([...sources,...create.filter(p=>!testRunner(p))].some(p=>authors.filter(n=>names(n).includes(p)).length!==1))
          add('FILE_OWNER_REQUIRED','후보마다 생성·삭제·이동할 경로를 정확히 한 구현 역할에 배정하세요.',id,'files')
        for(const path of create.filter(testRunner)){
          const owners=byKind.Agent.filter(n=>n.config.role==='test'&&ids.includes(n.id)&&
            (!n.config.paths?.length||n.config.paths.map(slash).includes(path)))
          if(owners.length!==1||!owners[0].config.paths?.length)
            add('TEST_OWNER_REQUIRED','새 테스트마다 테스트 담당 한 명의 수정할 경로에 해당 파일을 명시하세요.',id,'create')
        }
      }
    }
    if (!dir || !singleLine(dir) || !/^(?:[a-zA-Z]:[\\/]|\/(?!\/)).+/.test(dir))
      add('WORKSPACE_REQUIRED', '프로젝트의 절대 경로를 입력하세요.', id, 'dir')
    if (!base) add('BASE_REQUIRED', '작업 기준을 선택하세요.', id, 'base')
    if (!files.length&&!create.length) add('FILE_REQUIRED', '기존 코드나 생성할 파일을 하나 이상 선택하세요.', id, 'files')
    if(tests.length>8)add('TEST_LIMIT','새 테스트를 포함해 최대 8개까지 지정하세요.',id,'tests')
    if (graph.scope !== 'read_only' && (!graph.stopAt || byKind.Check.length) && !existingTests.length)
      add('TEST_REQUIRED', '검사할 테스트 파일을 연결하세요.', id, 'tests')
    const paths = [...code, ...tests]
    if (paths.some((p) => !safePath(p)))
      add('UNSAFE_PATH', '폴더 안의 허용된 상대 파일 경로를 지정하세요.', id, 'files')
    if (paths.length > 32 || !unique(paths.map((p) => slash(p).normalize('NFC').toLowerCase())))
      add('DUPLICATE_OR_EXCESS_PATH', '코드와 테스트를 합해 중복 없이 32개까지 지정하세요.', id, 'files')
    if (code.some(testRunner))
      add('TEST_ROLE_REQUIRED', '테스트는 테스트 파일 목록에만 지정하세요.', id, 'files')
    if (tests.some((f) => !testRunner(f)))
      add('NODE_TEST_REQUIRED', '*.test.js, test_*.py, *.vitest.test.ts 등 지원하는 파일명을 지정하세요.', id, 'tests')
    if (new Set(tests.map(testRunner)).size > 1)
      add('MIXED_TEST_RUNNERS', '한 실행에서는 한 종류의 검사기만 선택하세요.', id, 'tests')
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
    const local = provider === 'ollama' || provider === 'lmstudio' || provider === 'isolated'
    if (paidProviders.includes(provider)) {
      if (!model || hooks.length || c.research)
        add('DIRECT_SCOPE_DENIED','유료 API에는 모델을 명시하고 훅과 보조 조사를 끄세요.',id,'model')
      const price = graph.costPlan?.rates.find(row=>row.id===id && row.provider===provider && row.model===model)
      if (!price || price.output < 256 || price.output > 4096 || !price.inputRate || !price.outputRate)
        add('DIRECT_COST_REQUIRED','비용 계획에 입력·출력 단가와 노드별 출력 한도 256~4096토큰을 설정하세요.',id,'provider')
    }
    if(provider==='isolated'&&(!graph.localOnly||hooks.length||c.localSteps||c.outputTokens||c.research))
      add('ISOLATED_SCOPE_DENIED','격리 에이전트는 PC 로컬 전용에서 훅·추가 호출·출력 한도·보조 조사 없이 실행하세요.',id,'provider')
    if(c.research && (!local || role!=='plan'||!c.readOnly))
      add('RESEARCH_SCOPE','보조 조사는 읽기 전용 로컬 계획 담당만 허용합니다.',id,'provider')
    if (c.effort && (!['codex','claude'].includes(provider)||!model)) add('UNSUPPORTED_EFFORT','모델을 지정하고 지원하는 추론 강도를 선택하세요.',id,'effort')
    if (c.outputTokens && !local) add('UNSUPPORTED_OUTPUT_LIMIT','출력 토큰 한도는 로컬 모델에서만 지정할 수 있습니다.',id,'outputTokens')
    if((c.localSteps||c.localCheck||c.localDetail)&&(!local||!['code','test'].includes(role)||!c.localSteps||!model||(c.localDetail&&!c.localCheck)))
      add('LOCAL_TOOLS_PC_REQUIRED','PC에서 로컬 코드 또는 테스트 담당 모델과 추가 호출 한도를 지정하세요. 오류 세부 정보는 중간 검사를 켠 경우에만 전달합니다.',id,'localSteps')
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
    if (controls.test(instruction) || controls.test(c.context??'') || maybeSecret.test(c.context??''))
      add('INVALID_INSTRUCTION', '지시문에 허용되지 않는 제어 문자가 있습니다.', id, 'instruction')
    if (![skills, hooks].every((a) => a.every(singleLine) && unique(a)))
      add('INVALID_RESOURCE', '스킬과 훅은 고유한 이름 또는 ID로 선택하세요.', id)
    if (role !== 'review' && c.required === false)
      add('MANDATORY_ROLE', '리뷰만 참고용으로 지정할 수 있습니다.', id, 'required')
    if (c.readPaths?.length || c.sendPaths?.length) {
      const all=[...workspaceCode(workspace?.config),...tests].map(slash)
      const read=c.readPaths?.length?c.readPaths.map(slash):all
      const send=c.sendPaths?.length?c.sendPaths.map(slash):read
      const write=paths.length?paths:role==='test'?tests:role==='code'?workspaceCode(workspace?.config):[]
      if(role==='review'||!unique(read)||!unique(send)||read.some(p=>!all.includes(p))||
        send.some(p=>!read.includes(p))||write.some(p=>!send.includes(slash(p))))
        add('OUT_OF_SCOPE','읽기 범위 안에 전송 경로를, 전송 경로 안에 수정 경로를 지정하세요. 리뷰는 검토 대상 전체를 받습니다.',id,'sendPaths')
    }
    if (paths.length) {
      const allowed = new Set((role === 'test' ? tests : workspaceCode(workspace?.config)).map(slash))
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
    if (!applied && !graph.stopAt && ['final', 'finalChecks'].includes(source))
      add('FINAL_REQUIRES_APPLY', '최종본은 승인 후 적용 범위에서만 준비합니다.', src, source)
    if (['Plan','Patch'].includes(output.type) && byId.get(dest)?.kind==='Agent' && byId.get(dest).config.role!=='review') {
      const input=deliveredPaths(byId.get(dest).config,workspace||{})
      const upstream=byId.get(src).config
      const forwarded=output.type==='Plan'?deliveredPaths(upstream,workspace||{}):
        (upstream.paths?.length?upstream.paths:upstream.role==='test'?workspaceTests(workspace):workspaceCode(workspace))||[]
      if(forwarded.some(p=>!input.includes(slash(p))))add('OUT_OF_SCOPE','앞 노드에서 전달되는 자료가 수신 역할의 전송 범위를 벗어납니다.',dest,target)
    }
    if (compete && output.type === 'Patch' && target !== 'patches' &&
        !(target==='reference'&&byId.get(src).config.groupId&&byId.get(src).config.groupId===byId.get(dest).config.groupId))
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
    // Only the bounded host retry policy may consume a check branch after
    // execution. A normal graph edge must always remain acyclic.
    if (!(byId.get(dest)?.kind==='Retry' && target==='when')) parents.get(dest).add(src)
  }
  const wired = (id, port) => incoming.has(id + '.' + port)
  for (const [id, node] of byId) {
    const { kind, config } = node
    for (const p of catalog.get(id).inputs) {
      if (p.required && !wired(id, p.name)) add('MISSING_INPUT', p.label + ' 입력을 연결하세요.', id, p.name)
    }
    if (kind==='Merge') {
      const inputs=[...(incoming.get(id+'.items')||[])]
      const consumers=[...(outgoing.get(id+'.results')||[])]
      if(inputs.length<2)add('MERGE_WIRING','자료 둘 이상을 연결하세요.',id,'items')
      for(const from of inputs){
        const source=byId.get(from.split('.')[0])
        if(!source)continue
        if(consumers.length && source.config.role==='review'){
          const issuer=[...(incoming.get(source.id+'.target')||[])][0]
          if(!issuer)add('MERGE_STAGE','검토할 자료를 먼저 연결하세요.',id,'items')
          else if(!['request','plan'].includes(issuer.split('.')[1]))for(const to of consumers){
            const recipient=to.split('.')[0]
            if(byId.get(recipient)?.config.role!=='plan'||outgoing.has(recipient+'.plan'))
              add('MERGE_STAGE','변경·검사 리뷰는 출력선을 비워 둔 종합 계획 역할에 전달하세요.',recipient,'results')
          }
        }
        if(source.kind==='Agent')for(const to of consumers){
          const receiver=byId.get(to.split('.')[0])
          if(!receiver)continue
          const send=deliveredPaths(receiver.config,workspace||{})
          if(deliveredPaths(source.config,workspace||{}).some(p=>!send.includes(p)))
            add('OUT_OF_SCOPE','결과에 포함될 수 있는 파일을 받는 역할의 범위와 맞추세요.',receiver.id,'results')
        }
      }
    }
    if (kind !== 'Agent') continue
    const role = config.role
    if(config.orchestrator){
      const targets=[...(outgoing.get(id+'.plan')??[])]
      if(role!=='plan'||config.research||!targets.length||targets.length>8||targets.some(to=>{
        const child=byId.get(nodeOf(to))
        return !to.endsWith('.plan')||child?.kind!=='Agent'||!['plan','code','test'].includes(child.config.role)
      }))add('SWARM_INVALID_TARGETS','오케스트레이터의 계획 출력을 1~8개 하위 에이전트의 계획 입력에만 연결하세요.',id,'plan')
    }
    if (role !== 'review') {
      if (wired(id, 'request') && wired(id, 'plan'))
        add('MULTIPLE_SOURCES', '요청과 계획 중 하나만 연결하세요.', id, 'plan')
      if (!wired(id, 'request') && !wired(id, 'plan'))
        add('MISSING_INPUT', '요청 또는 선행 계획을 연결하세요.', id, 'request')
    }
    if (writers.has(role) && (!graph.stopAt || graph.nodes.some(n=>n.kind==='Check')) &&
      ![...(outgoing.get(id + '.patch') ?? [])].some((x) => x.endsWith('.patches')))
      add('UNBOUND_PATCH', '담당자의 변경안을 검사 노드에 연결하세요.', id, 'patch')
    if (role === 'plan' && graph.scope !== 'read_only' && !outgoing.has(id + '.plan')&&!reviewWave(graph,id))
      add('UNUSED_PLAN', '사용할 계획 출력을 연결하거나 남는 계획 노드를 제거하세요.', id, 'plan')
    if (role === 'review' && applied && ![...(outgoing.get(id + '.findings')||[])].some(x=>x.endsWith('.reviews')))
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
    if(n.config.advisor&&n.config.advisor!=='off'&&(!n.config.duringRun||g.localOnly))
      add('ADVISOR_PC_REQUIRED','외부 자문에는 PC 실행 중 질문과 외부 전송이 허용된 흐름이 필요합니다.',n.id,'question')
    if (!question?.trim() || controls.test(question) || !choices.every(singleLine) || !unique(choices))
      add('INVALID_QUESTION', '질문과 구분되는 선택지를 확인하세요.', n.id, 'question')
    if (!dest(n.id).length) add('UNUSED_ANSWER', '답변을 조건 또는 담당자에게 연결하세요.', n.id, 'answer')
  }
  for (const n of kinds.Settings) {
    const { skills = [], hooks = [], memoryIds = [], context = '' } = n.config
    if (
      !(skills.length || hooks.length || memoryIds.length || context.trim()||n.config.modelDefault) ||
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
      if(byId.get(agent)?.kind==='Retry'){
        if(!checks || !((op==='failed'&&edge.from.endsWith('.yes')) || (op==='passed'&&edge.from.endsWith('.no'))))
          add('RETRY_FAILURE_BRANCH','반복 수정은 후보 검사의 실패 경로에만 연결하세요.',agent,'when')
      } else if (checks && !['candidate', 'checks', 'final', 'finalChecks'].includes(target))
        add('CHECK_BRANCH_SCOPE', '검사 조건은 검토 담당 또는 반복 수정에 연결하세요.', agent, 'when')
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
      const workspace=kinds.Workspace[0]?.config??{}
      if (
        !policy.requireTest ||
        !testNodes.length ||
        (!policy.proofRows?.trim() && (!testId?.trim() || !singleLine(testId) || !validAssertion(assertion, expected)))
      )
        add(
          'INVALID_RED_GREEN',
          '필수 테스트 담당과 새 테스트 ID, 구체적인 assert.equal 호출과 기대값을 확인하세요.',
          check.id,
          'assertion',
        )
      result.internal.push('Red → Green · 기준 → 테스트 추가 후 실패 → 구현 후 통과 → 전체 회귀')
      for(const id of mode==='compete'?candidateGroups(g).map(group=>group.id):['combined']){
        const proofs=proofsForCandidate(g,id)
        const paths=new Set(proofs.map(p=>p.paths?.[0]))
        if(!proofs.length || !unique(proofs.map(p=>p.testId)) || proofs.some(p=>{
          const path=p.paths?.[0]??workspace.tests?.[0]??''
          return !p.testId || p.testId.length>300 || !singleLine(p.testId) ||
            !proofBlock(path,[p]) || (p.newTest && (!(workspace.files??[]).map(slash).includes(p.testModule) ||
            !deliveredPaths(byId.get(p.owner).config,workspace).includes(p.testModule)))
        })||
          (proofs.length>1 && (proofs.some(p=>p.paths?.length!==1)||[...paths].some(path=>
            !proofBlock(path,proofs.filter(p=>p.paths?.[0]===path))))))
          add('INVALID_RED_GREEN','한 경로에는 한 담당자와 여러 사례를 지정할 수 있습니다. 최종 ID, 단언, 모듈 이름과 읽기 범위를 확인하세요. pytest ID는 test_로 시작합니다.',check.id,'proofRows')
        else for(const path of paths)
          result.internal.push('회귀 · '+(path||'기존 테스트')+' · '+
            proofs.filter(p=>p.paths?.[0]===path).map(p=>p.testId).join(', '))
      }
    }
  }
  for (const n of kinds.Retry) {
    const { limit, role, timeoutSec } = n.config
    for(const key of ['analysis','replan']){
      const ref=incoming(n.id+'.'+key)
      if(!ref)continue
      const id=nodeOf(ref), agent=byId.get(id)
      if(!limit || !agent || agent.config.role!=='plan' || !['ollama','lmstudio'].includes(agent.config.provider) ||
        dest(id).length!==1 || !incoming(id+'.request') || ['when','answer','results','plan'].some(k=>incoming(id+'.'+k)))
        add('INVALID_REPAIR_AGENT','반복 횟수를 켜고 요청·작업 폴더와 연결한 전용 로컬 계획 노드를 지정하세요.',n.id,key)
      if(key==='replan' && !incoming(n.id+'.analysis'))
        add('INVALID_REPAIR_AGENT','재설계 전에 오류 분석 담당을 연결하세요.',n.id,key)
      result.internal.push((key==='analysis'?'최초 실패 분석':'설계 문제 재계획')+' · '+id+' · 실패한 후보에서만 실행')
    }
    if (
      !role ||
      limit === undefined ||
      !timeoutSec ||
      !policy ||
      incoming(check?.id + '.retry') !== n.id + '.policy' ||
      kinds.Retry.length !== 1 ||
      (role === 'test' && !testNodes.length)
    )
      add('INVALID_RETRY', '검사에 반복 정책 하나와 수정 가능한 역할을 연결하세요.', n.id, 'policy')
    if (limit) result.internal.push('검사 실패 시 최대 ' + limit + '회 수정 · 동일 오류와 예산 소진 시 중단')
  }
}
// Translate a small, data-only assertion grammar. Neither the browser nor
// the daemon evaluates the expression. The generated bytes are rechecked
// against the proposed append before accepting a red phase.
function proofImport(path,source,name,kind){
  if(!source||!safePath(source)||!safePath(path)||!name||!(/^[\w./-]+$/).test(source)||
    !(/^[\w./-]+$/).test(path)||testRunner(source))return
  if(kind==='pytest'){
    if(!/^(?:[A-Za-z_]\w*\/)*[A-Za-z_]\w*\.py$/.test(source))return
    return 'from '+source.slice(0,-3).replaceAll('/','.')+' import '+name+'\n\n'
  }
  if(!/\.[cm]?[jt]s$/.test(source))return
  const folder=path.split('/').slice(0,-1), parts=source.split('/')
  while(folder.length&&parts.length>1&&folder[0]===parts[0]){folder.shift();parts.shift()}
  const relative=JSON.stringify((folder.length?'../'.repeat(folder.length):'./')+parts.join('/'))
  const common=/\.c[jt]s$/.test(path)
  const header=kind!=='node'?'':common?
    "const test = require('node:test')\nconst assert = require('node:assert/strict')\n":
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\n"
  return header+(common?'const { '+name+' } = require('+relative+')':'import { '+name+' } from '+relative)+'\n\n'
}
export function proofSnippet(path, {testId,assertion,expected,newTest,testModule}) {
  const kind=testRunner(path)
  if(!kind || !testId || !validAssertion(assertion,expected))return
  const py=kind==='pytest'
  const match=assertion.trim().match(/^assert\.(?:strictEqual|deepStrictEqual|equal)\(\s*([A-Za-z_$][\w$]*)\(([^()]*)\)\s*,/)
  if(!match)return
  const header=newTest?proofImport(slash(path),testModule,match[1],kind):''
  if(header===undefined)return
  if(kind==='node')return header+'test('+JSON.stringify(testId)+', () => '+assertion+')'
  const deep=assertion.trim().startsWith('assert.deepStrictEqual')
  if(match[1].includes('$')||
    !(py ? /^test_[A-Za-z0-9_]+$/ : /^[\p{L}\p{N}_][\p{L}\p{N}_ .-]*$/u).test(testId)
    || testId!==testId.trim())return
  try {
    const literal=v=>{
      if(v===null)return py?'None':'null'
      if(typeof v==='boolean'&&py)return v?'True':'False'
      if(Array.isArray(v))return '['+v.map(literal).join(', ')+']'
      if(typeof v==='object')return '{'+Object.entries(v).map(([key,value])=>
        literal(key)+': '+literal(value)).join(', ')+'}'
      if(!['boolean','string','number'].includes(typeof v) ||
        (typeof v==='number'&&(!Number.isFinite(v)||Math.abs(v)>Number.MAX_SAFE_INTEGER||Object.is(v,-0))))
        throw Error('INVALID_LITERAL')
      return JSON.stringify(v).replace(/\u2028/g,'\\u2028').replace(/\u2029/g,'\\u2029')
    }
    const call=match[1]+'('+JSON.parse('['+match[2]+']').map(literal).join(', ')+')'
    const value=literal(JSON.parse(expected))
    if(py)return header+'def '+testId+'():\n    assert '+call+' == '+value+', "DAYDREAM_EQUALITY_FAILED"'
    return header+'test('+JSON.stringify(testId)+', () => expect('+call+', "DAYDREAM_EQUALITY_FAILED").'+
      (deep?'toStrictEqual':'toBe')+'('+value+'))'
  } catch { return }
}
// A file is one append (or one complete creation). Each assertion is a
// separate case so one failure cannot hide unexecuted checks in its group.
export function proofBlock(path,claims){
  if(!path||!claims.length||!unique(claims.map(p=>p.testId)))return
  const imports=new Map(),symbols=new Map(),bodies=[]
  const fresh=!!claims[0].newTest, kind=testRunner(path)
  for(const claim of claims){
    if(fresh!==!!claim.newTest||claim.paths?.length&&!claim.paths.includes(path))return
    const body=proofSnippet(path,{...claim,newTest:false})
    if(!body)return
    bodies.push(body)
    if(!fresh)continue
    const source=claim.testModule
    const name=claim.assertion.trim().match(/^assert\.\w+\(\s*([A-Za-z_$][\w$]*)\(/)?.[1]
    if(!name||!source||['test','assert','expect'].includes(name)||
      (kind==='pytest'&&claims.some(c=>c.testId===name))||
      (symbols.has(name)&&symbols.get(name)!==source))return
    symbols.set(name,source)
    if(!imports.has(source))imports.set(source,new Set())
    imports.get(source).add(name)
  }
  const headers=new Set()
  for(const [source,names] of imports){
    const lines=proofImport(slash(path),source,[...names].join(', '),kind)
    if(!lines)return
    for(const line of lines.trim().split('\n'))headers.add(line)
  }
  return (fresh?[...headers].join('\n')+'\n\n':'')+bodies.join('\n\n')
}
export function validAssertion(assertion, expected) {
  if (
    !assertion ||
    !expected ||
    assertion.length>1024 || expected.length>256 || !singleLine(assertion) || !singleLine(expected) ||
    !/^assert\.(?:strictEqual|deepStrictEqual|equal)\(\s*[a-zA-Z_$][\w$]*\([^()\n;]*\)\s*,\s*[^\n;()]+\)$/.test(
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
    const validate=(_key,value)=>{
      if(_key==='__proto__'||(typeof value==='number'&&!Number.isFinite(value)))throw Error('INVALID_LITERAL')
      return value
    }
    JSON.parse('['+assertion.slice(assertion.indexOf('(',assertion.indexOf('(')+1)+1,assertion.indexOf(')'))+']',validate)
    const v = JSON.parse(literal,validate)
    if(assertion.trim().startsWith('assert.deepStrictEqual('))return v!==null&&typeof v==='object'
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

// Candidate IDs are stable role IDs, independent of display coordinates.
export function candidateGroups(graph) {
  const groups=new Map()
  for(const n of graph.nodes.filter(n=>n.kind==='Agent'&&writers.has(n.config.role))){
    const key=n.config.groupId?'group/'+n.config.groupId:'role/'+n.id
    if(!groups.has(key))groups.set(key,[])
    groups.get(key).push(n)
  }
  return [...groups.values()].map(nodes=>{
    nodes.sort((a,b)=>lexical(a.id,b.id))
    const id=(nodes.find(n=>n.config.role==='code')||nodes[0]).id
    return {id,label:nodes[0].config.groupId||id,ids:nodes.map(n=>n.id),attempts:Math.min(...nodes.map(n=>n.config.groupAttempts??3))}
  })
}
export function proofsForCandidate(graph,candidate){
  const check=graph.nodes.find(n=>n.kind==='Check')?.config
  if(!check?.redGreen)return []
  const ids=check.mode==='compete'?candidateGroups(graph).find(g=>g.id===candidate)?.ids:undefined
  const participants=graph.nodes.filter(n=>n.kind==='Agent'&&n.config.role==='test'&&
    (check.mode!=='compete'||ids?.includes(n.id))).sort((a,b)=>lexical(a.id,b.id))
  const workspace=graph.nodes.find(n=>n.kind==='Workspace')?.config??{}
  const created=new Set((workspace.create??[]).map(slash).filter(testRunner))
  const overrides=new Map()
  for(const row of (check.proofRows??'').split(/\r?\n/).filter(s=>s.trim())){
    const fields=row.split('|').map(s=>s.trim())
    const [raw,testId,assertion,expected,source]=fields,path=slash(raw)
    if(fields.length<4||fields.length>5||!workspaceTests(workspace).includes(path)||
      !testId||!validAssertion(assertion,expected))return []
    const rows=overrides.get(path)??[]
    if(rows.some(r=>r.testId===testId&&r.assertion===assertion))return []
    rows.push({testId,assertion,expected,...(source?{testModule:slash(source)}:{})})
    overrides.set(path,rows)
  }
  const targets=participants.flatMap(n=>{
    const paths=n.config.paths?.map(slash)
    if(paths?.length)return paths.map(path=>({owner:n.id,paths:[path],newTest:created.has(path)}))
    if(overrides.size)return workspaceTests(workspace).filter(path=>overrides.has(path)).map(path=>({owner:n.id,paths:[path],newTest:created.has(path)}))
    return [{owner:n.id}]
  })
  if(!unique(targets.map(t=>t.paths?.[0]))||
     [...overrides.keys()].some(path=>!targets.some(t=>t.paths?.[0]===path)))return []
  return targets.flatMap((target,i)=>{
    const common={...check,...target,testModule:check.testModule&&slash(check.testModule)}
    const rows=overrides.get(target.paths?.[0])
    if(!rows)return [{...common,testId:targets.length>1&&check.testId?check.testId+'_'+(i+1):check.testId}]
    const counts=new Map()
    return rows.map(row=>{
      const index=(counts.get(row.testId)??0)+1
      counts.set(row.testId,index)
      const repeated=rows.some(other=>other!==row&&other.testId===row.testId)
      return {...common,...row,testId:repeated?row.testId+'_'+index:row.testId}
    })
  })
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
  const endpoint=byId.get(graph.stopAt)
  const unchecked=!!graph.stopAt&&!byKind.Check.length
  if(graph.stopAt){
    const upstream=outputAncestors(graph,graph.stopAt)
    if(applied || !endpoint || !['Agent','Merge','Check','Approval'].includes(endpoint.kind) ||
      graph.nodes.some(n=>!upstream.has(n.id)&&!['Workspace','Input'].includes(n.kind)) ||
      (unchecked && !read && !byKind.Agent.some(n=>writers.has(n.config.role))))
      add('INVALID_OUTPUT','선택한 출력과 선행 노드만 포함한 실행 범위를 사용하세요.',graph.stopAt)
    result.internal.push('선택 출력 · '+graph.stopAt+' · 승인·적용 없음')
    if(graph.edges.some(e=>/\.(?:final|finalChecks)$/.test(e.from)))
      result.internal.push('현재 저장본과 병합한 최종본 검사 · 결과만 반환')
  }
  const expected = {
    Input: 1,
    Workspace: 1,
    Check: read || unchecked ? 0 : 1,
    Approval: applied || endpoint?.kind==='Approval' ? 1 : 0,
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
  const groups=candidateGroups(graph)
  result.checks = check && authors.length ? (policy.mode === 'compete' ? groups.length : 1) : 0
  if (!agents.length) add('AGENT_REQUIRED', '실행할 에이전트를 연결하세요.')
  if (result.calls > graph.maxCalls) add('BUDGET_EXHAUSTED', '예정된 모델 호출 수가 실행 한도를 초과합니다.')
  if (read && authors.length)
    add('READ_ONLY', '읽기 전용 실행에는 계획과 리뷰 역할만 허용됩니다.', authors[0].id, 'role')
  if (!read && !unchecked && authors.length === tests.length)
    add('CODE_REQUIRED', '구현 역할의 변경안이 필요합니다.', check?.id, 'patches')
  if (check) {
    if (policy.mode === 'compete') {
      if (groups.length<2 || groups.some(group=>
        !group.ids.some(id=>byId.get(id).config.role==='code') ||
        (policy.requireTest&&!group.ids.some(id=>byId.get(id).config.role==='test'))))
        add(
          'COMPETITION_AUTHORS',
          '구현 담당이 있는 후보 그룹을 두 개 이상 구성하고 테스트가 필수이면 각 그룹에 테스트 담당을 지정하세요.',
          check.id,
          'patches',
        )
      if (policy.minSuccess > groups.length)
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

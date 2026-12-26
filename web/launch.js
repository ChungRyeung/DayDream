import {costPreview} from './budget.js'
import {matchesAgents} from './cost-policy.js'
import {
  isPaid,
  paidHosts,
  e,
  checked,
  opt,
  recipes,
  providers,
  names,
  icon,
  ib,
  button,
  split,
  fold,
  chip,
  json,
  errorText,
  providerNotices,
  compact,
} from './ui.js'
import { defaultOllamaModel, testRunner } from './graph.js'

const spec = {
  'fix-and-test': {
    roles: ['plan', 'code', 'test', 'review', 'coverage'],
    required: ['code', 'test'],
    active: ['plan', 'code', 'test', 'review'],
    about: '구현과 테스트를 병렬로 작성하고 합친 변경을 검증합니다.',
    glyph: 'branch',
  },
  'best-of-n': {
    roles: ['plan', 'A', 'B', 'review', 'coverage'],
    required: ['A', 'B'],
    active: ['A', 'B', 'review'],
    about: '같은 기준에서 두 후보를 독립적으로 검증한 뒤 하나를 선택합니다.',
    glyph: 'split',
  },
  'local-to-review': {
    roles: ['plan', 'review', 'coverage'],
    required: ['plan', 'review', 'coverage'],
    active: ['plan', 'review', 'coverage'],
    about: '로컬 계획을 바탕으로 코드와 테스트를 검토합니다. 파일은 변경하지 않습니다.',
    glyph: 'shield',
  },
  'plan-and-code': {
    roles: ['plan', 'code', 'review'],
    required: ['plan', 'code'],
    active: ['plan', 'code', 'review'],
    about: '로컬 모델로 계획한 뒤 구현 담당에게 전달합니다.',
    glyph: 'flow',
  },
  single: {
    roles: ['single'],
    required: ['single'],
    active: ['single'],
    about: '한 명에게 구현을 맡기고 선택한 로컬 테스트로 검증합니다.',
    glyph: 'code',
  },
}
const enabled = (p, only) => p?.available && (!only || p.localOnlyVerified)
const isTextLocal = (key) => key === 'ollama' || key === 'lmstudio'
const isLocal = (key) => isTextLocal(key) || key === 'isolated'

// Show what the current PC configuration can be used for. This is not an
// entitlement check and cannot enable another route or replace a model ID.
export function connectionScope(p) {
  const en=globalThis.document?.documentElement?.lang==='en'
  const pair=(ko,english)=>en?english:ko
  const id=p.provider
  const note=message=>`<p class="note">${e(message)}</p>`
  if (isPaid(id)) {
    const canvas=p.capabilities?.includes('canvas_owner_approval')
    return note(paidHosts[id]+' · '+pair('등록된 API 설정 · 별도 과금과 호출별 동의','API settings · separate billing and approval per call')) +
      note(canvas ? pair('PC 캔버스의 지원 노드에 한해 1회 승인 가능','Eligible PC canvas nodes support one-time consent')
        : pair('캔버스 API 호출 꺼짐','Canvas API calls disabled'))
  }
  if (id==='manual') return note(pair('사용자 직접 편집만 가능','Owner edits only'))
  if (id==='antigravity') return note(pair('직접 인계 전용 · ACP 연결은 자동 실행 권한을 제공하지 않습니다.',
    'Manual handoff only. ACP connectivity does not grant unattended access.'))
  if (id==='isolated') return note(pair('격리된 PC 로컬 전용 실행','Isolated local-only runs on this PC'))
  if (isTextLocal(id)) {
    const models = p.available && p.localOnlyVerified && Array.isArray(p.verifiedModels)
      ? p.verifiedModels.filter(m=>p.models?.includes(m)) : []
    return models.length ? fold(pair('로컬 추론 대상 모델','Local inference candidates')+' · '+models.length,
      note(pair('봇·예약·모바일은 실행 시 모델과 공유 권한을 다시 확인합니다.',
        'Bots, schedules and phone runs recheck model access and sharing at launch.')) + json(models))
      : note(pair('현재 로컬 추론 전용 경로에 확인된 모델이 없습니다.','No model has been confirmed for local-only inference.'))
  }
  if (!['codex','claude','gemini'].includes(id))return ''
  const methods=[pair('공식 CLI 로그인','Official CLI login')]
  if (id==='gemini') methods.push(pair('조직 자격 필요','Organisation access required'))
  else if(p.available) methods.push(pair('PC 직접 참여 지원 역할','Eligible PC live CLI roles'))
  if (id==='codex' && p.available && p.currentTurnSteering) methods.push(pair('턴 개입 선택 가능','Optional turn steering'))
  methods.push(pair('봇·예약·원격 신규 호출 제외','No new calls from bots, schedules or phones'))
  return note(methods.join(' · '))
}

export function runnerSettings(settings, draft) {
  if(!settings) return ''
  const en=globalThis.document?.documentElement?.lang==='en'
  const label = (ko,english)=>en?english:ko
  const selected=new Set(split(draft.tests || '').map(testRunner).filter(Boolean))
  const presence=value=>value ? label('설정됨','Configured') : label('미설정','Not set')
  const rows = ['pytest','vitest'].map(key=>{
    const image=settings[key+'Image']
    const isolated=settings.docker && image
    const chosen=selected.has(key)
    const missing=chosen && !(draft.localOnly ? isolated : settings[key] || isolated)
    return `<section><b>${key==='pytest'?'pytest':'Vitest 4'}${chosen?label(' · 초안에서 선택',' · In draft'):''}</b>
      <p class="note">PC · ${presence(settings[key])} / Docker · ${presence(settings.docker)} / ${label('이미지','Image')} · ${presence(image)}</p>
      ${missing?`<p class="ask">${label('실행 환경 설정이 필요합니다.','Configure the required runner before starting.')}</p>`:''}</section>`
  })
  return `<article class="card"><b>${label('선택 검사기 설정','Optional test runners')}</b>
    <p class="note">${label('환경 변수 지정 여부만 표시합니다. 설치, 이미지, 플러그인, 실행 권한은 확인하지 않습니다.',
      'Only configuration flags are shown. Installation, image availability, plugins and permissions are unverified.')}</p>
    ${rows.join('')}
    ${selected.size>1?`<p class="ask">${label('한 실행에서는 검사기 한 종류만 선택하세요.','Choose one test runner per run.')}</p>`:''}</article>`
}
const profileMessages = {
  ISOLATION_UNAVAILABLE: 'PC에서 지정한 Docker 경로, 로컬 이미지 ID와 모델 설정을 확인하세요.',
  ISOLATED_SCOPE_DENIED: 'PC 로컬 전용 실행에서 격리 에이전트의 훅과 추가 호출 설정을 해제하세요.',
  OFFLINE_IMAGE_REQUIRED: '자동 볼륨이 없는 지정 Linux 이미지가 PC에 있어야 합니다.',
  CODEX_NOT_FOUND: 'Codex CLI를 찾지 못했습니다.',
  CODEX_CHATGPT_LOGIN_REQUIRED: 'Codex CLI의 ChatGPT 로그인을 확인하세요.',
  CLAUDE_NOT_FOUND: 'Claude Code CLI를 찾지 못했습니다.',
  GEMINI_VERSION_UNCONFIRMED: '현재 Gemini CLI 버전의 인증 방식을 확인하지 못했습니다.',
  LOCAL_ONLY_UNVERIFIED: '로컬 전용 모드에서 사용할 수 있는 모델인지 확인하지 못했습니다.',
  LOCAL_SERVER_OFFLINE: 'PC의 로컬 모델 서버가 응답하지 않습니다.',
  LOCAL_CLOUD_ENABLED: 'Ollama의 클라우드 차단을 확인하지 못했습니다.',
  LOCAL_LINK_UNVERIFIED: 'LM Link의 비활성 상태를 확인하지 못했습니다.',
  LOCAL_NO_MODELS: '서버에 사용할 수 있는 모델이 없습니다.',
  LOCAL_WEIGHTS_UNVERIFIED: '로컬 모델 파일을 확인하지 못했습니다.',
  LOCAL_LOADED_MODEL_REQUIRED: 'LM Studio에 설치된 모델을 먼저 불러오세요.',
  PROFILE_UNAVAILABLE: '이 연결을 사용할 수 없습니다.',
}
export function connectionMessage(key) {
  if (Object.hasOwn(profileMessages, key)) return profileMessages[key] + ' · ' + key
  if (/^(CODEX|CLAUDE|GEMINI)_AUTH_CONFLICT$/.test(key))
    return '기존 로그인과 충돌하는 인증 설정을 확인하세요. · ' + key
  return errorText(key)
}
// Keep the chosen model visible even after a failed probe or a catalog change.
// A connection check must never substitute a different model for an explicit ID.
export function modelSelection(role, profile, only = false) {
  const id = role.model || ''
  const needsId = isLocal(role.provider) || isPaid(role.provider)
  const models = [...new Set(profile?.models ?? [])].filter(
    (m) =>
      !only || (isLocal(role.provider) && profile.localOnlyVerified && profile.verifiedModels?.includes(m)),
  )
  const stale = !!(id && profile && !models.includes(id))
  let issue
  if (only && !isLocal(role.provider)) issue = 'LOCAL_ONLY_REQUIRED'
  else if (profile && !enabled(profile, only))
    issue = profile.reasons?.[0] || (only ? 'LOCAL_ONLY_REQUIRED' : 'PROFILE_UNAVAILABLE')
  else if (needsId && !id.trim()) issue = 'MODEL_REQUIRED'
  else if (stale) issue = 'UNSUPPORTED_MODEL'
  return { id, models, stale, issue, needsId }
}
export function modelOptions({ id, models, stale, needsId }, profile) {
  return (
    opt('', needsId ? '모델 선택' : 'CLI 기본 모델', id) +
    (stale ? opt(id, id + ' · 목록에 없음', id, true) : '') +
    models
      .map((m) => {
        const info = profile?.modelDetails?.find((row) => row.name === m)
        if (info && Number.isSafeInteger(info.context) && Number.isSafeInteger(info.size)) {
          const gib = (info.size / 1024 ** 3).toFixed(1)
          return opt(m, m + ' · ' + gib + ' GiB · 문맥 ' + info.context.toLocaleString('ko-KR'), id)
        }
        const label = profile?.modelLabels?.[m]
        return opt(m, typeof label === 'string' && label !== m ? label + ' · ' + m : m, id)
      })
      .join('')
  )
}
export function catalogNote(profile, count = profile?.models?.length) {
  if (!profile || !count) return ''
  const source =
    {
      'codex-cli': 'Codex CLI 목록 · 계정 권한은 실행 시 확인',
      'codex-bundled': 'Codex 내장 목록 · 최신 목록과 다를 수 있음',
      'claude-candidates': 'Claude Code 버전별 후보 · 계정 권한은 실행 시 확인',
      'api-config': 'PC에 등록한 API 모델 · 별도 과금 · 접근 권한 미확인',
    }[profile.modelSource] || (isLocal(profile.provider) ? '로컬 서버 목록' : 'CLI 목록')
  return `<p class="note">${e(source)} · ${count}개</p>${profile.nativeReason==='CODEX_LIVE_CONFIG'?'<p class="note">개인 설정과 충돌해 Codex 대화 저장과 현재 턴 개입이 꺼졌습니다. 기본 실행은 사용할 수 있습니다.</p>':''}`
}
export function modelHints(provider, profile) {
  if (profile) return []
  if (provider === 'codex') return ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra']
  if (provider === 'claude') return ['opus', 'sonnet', 'haiku']
  return []
}
export function limitFields(c, profile, key) {
  const attrs=(field)=>key?`data-field="${field}" data-role="${e(key)}"`:`data-cvf="${field}"`
  const select=(field,title,items,unit='')=>{
    const current=String(c[field]??'')
    return `<label>${title}<select ${attrs(field)}>${opt('','기본값',current)}${current&&!items.includes(current)?opt(current,current+' · 지원 확인 필요',current,true):''}${items.map(v=>opt(v,v+unit,current)).join('')}</select></label>`
  }
  if(c.provider==='isolated')return '<p class="note">PC에 지정한 오프라인 이미지에서 이 역할만 실행합니다. 외부 네트워크와 호스트 폴더 연결은 차단됩니다. 결과 파일은 별도 적용 승인 대상입니다.</p>'
  if(isTextLocal(c.provider)){
    const tools=['code','test','A','B'].includes(key??c.role)
    const mem=profile?.memoryEstimates?.find(v=>v.name===c.model)
    return (mem?'<p class="note">추론 예약 추정 · RAM '+e(mem.ram)+' MiB / VRAM '+e(mem.vram)+' MiB · 각각 보수적으로 계산</p>':'')+
      select('outputTokens','최대 출력',['256','512','1024','1536','2048','3072','4096'],' 토큰')+
      (tools?`<details ${c.localSteps?'open':''}><summary>로컬 모델 추가 작업</summary>
        ${select('localSteps','시도당 호출 한도',['2','3','4','5','6'],'회')}
        <label class="inline"><input type="checkbox" ${attrs('localCheck')}${checked(c.localCheck)}>2회 이상 선택 시 중간 검사·재수정 허용</label>
        <label class="inline"><input type="checkbox" ${attrs('localDetail')}${checked(c.localDetail)}>검사 건수와 함께 실패 분류·위치도 전달</label>
        <p class="note">기본 1회입니다. 추가 호출은 전체 호출·비용 한도 안에서 이 역할에 전달한 파일만 읽습니다. PC 승인 후 Git 통계·구문 확인은 합쳐서 두 번, 지정한 테스트를 모두 전달한 경우 중간 검사는 별도로 두 번까지 가능합니다. 다른 역할의 초안은 제외합니다.</p>
      </details>`:'')
  }
  if(!['codex','claude'].includes(c.provider))return ''
  const levels=profile?.efforts?.[c.model]??[]
  return levels.length || c.effort ? select('effort','추론 강도',levels):'<p class="note">연결 확인 후 지원 모델을 선택하면 추론 강도를 지정할 수 있습니다.</p>'
}
export function fresh() {
  return {
    dir: '',
    goal: '',
    files: '',
    tests: '',
    base: 'current',
    scope: 'proposal_only',
    recipe: 'fix-and-test',
    roles: {},
    localOnly: false,
    maxCalls: 12,
    timeoutSec: 480,
    minSuccess: 1,
    detected: false,
    profiles: [],
    resources: null,
  }
}
export const plist = (d) =>
  d.profiles.filter(
    (p) =>
      p.provider !== 'antigravity' &&
      (d.recipe === 'single' || (p.provider !== 'manual' && !isPaid(p.provider))),
  )
export function choices(d, key) {
  const all = Object.keys(providers).filter(
    (k) =>
      k !== 'antigravity' &&
      (k !== 'isolated' || (d.localOnly && d.profiles.some(p=>p.provider===k))) &&
      (!d.restorePoint || (k!=='manual' && !isPaid(k))) &&
      (d.recipe === 'single' || k !== 'manual') &&
      (!isPaid(k) ||
        (key === 'single' &&
          d.recipe === 'single' &&
          d.profiles.some((p) => p.provider === k && p.available))),
  )
  return all.filter(
    (k) =>
      !(d.localOnly || (key === 'plan' && ['plan-and-code', 'local-to-review'].includes(d.recipe))) ||
      isLocal(k),
  )
}
export const defaultModelFor = (provider) => (provider === 'ollama' ? defaultOllamaModel : '')
export function modelAdviceRequest(d,key){
  const active=spec[d.recipe].roles.filter(id=>d.roles[id]?.active)
  const current=d.roles[key]
  if (!current || !active.includes(key) || isPaid(current.provider) || current.provider==='manual')
    throw Error('일반 CLI 또는 로컬 역할을 선택하세요.')
  return {
    role:key,current,profiles:d.profiles,
    others:active.filter(id=>id!==key).map(id=>({...d.roles[id],role:id})),
    allowed:choices(d,key),localOnly:d.localOnly,
    resourceBound:!!(split(current.skills).length||split(current.hooks).length),
    goal:d.goal,fileCount:split(d.files).length+split(d.tests).length,
    calls:active.length,maxCalls:d.recipe==='single'?1:Number(d.maxCalls),
  }
}
function defaults(d, key) {
  const preferred =
    { test: 'claude', B: 'claude', plan: 'ollama', review: 'codex', coverage: 'ollama' }[key] || 'codex'
  const provider = d.localOnly ? 'ollama' : preferred
  return {
    provider,
    model: defaultModelFor(provider),
    skills: '',
    hooks: '',
    required: true,
    active: spec[d.recipe].active.includes(key),
  }
}
export function normalize(d) {
  for (const key of spec[d.recipe].roles) {
    const prior = d.roles[key]
    if (
      !prior ||
      (!choices(d, key).includes(prior.provider) &&
        !(isPaid(prior.provider) && key === 'single' && !d.localOnly))
    )
      d.roles[key] = defaults(d, key)
    if (spec[d.recipe].required.includes(key)) {
      d.roles[key].active = true
      d.roles[key].required = true
    }
  }
}
// Probe active assignments without starting unrelated CLIs or looking up a paid profile.
// The separate connection inventory remains explicitly available from the rail.
export async function probeRoles(d, post, all = false) {
  const context = { dir: d.dir.trim() || undefined, skills: true }
  if (all) return post('/providers/probe', { ...context, localOnly: d.localOnly })
  const assigned = spec[d.recipe].roles.map((key) => d.roles[key]).filter((role) => role?.active)
  const requested = [...new Set(assigned.map((r) => r.provider))]
  if (!requested.length) throw Error('ROLE_REQUIRED')
  if (d.localOnly && requested.some((provider) => !isLocal(provider))) throw Error('LOCAL_ONLY_REQUIRED')
  const results = await Promise.all(
    requested.map((provider, i) =>
      post('/providers/probe', { provider, localOnly: d.localOnly, ...(i === 0 ? context : {}) }),
    ),
  )
  return {
    ...results[0],
    profiles: results.flatMap((result, i) => result.profiles.filter((p) => p.provider === requested[i])),
  }
}
export function detected(d, info) {
  d.profiles = info.profiles
  d.resources = info.resources
  d.detected = true
}
function listResources(items) {
  return items?.length
    ? `<datalist id="skills">${items
        .filter((i) => i.compatibility !== 'blocked')
        .map((i) => opt(i.id, i.name + ' · ' + i.source))
        .join('')}</datalist>`
    : ''
}
export function pickProvider(d, key, p, opts = {}) {
  const list = choices(d, key)
  const current = d.profiles.find((x) => x.provider === p.provider)
  const selection = modelSelection(p, current, d.localOnly)
  const attr = `data-role="${e(key)}"${opts.modal ? ' data-retry="true"' : ''}`
  const endpoint = selection.needsId
  const hints = modelHints(p.provider, current)
  const id = 'models-' + key + (opts.modal ? '-retry' : '')
  if (isPaid(p.provider) && !list.includes(p.provider)) list.push(p.provider)
  const sel = list
    .map((k) => {
      const info = d.profiles.find((x) => x.provider === k)
      const blocked = info ? !enabled(info, d.localOnly) : isPaid(k)
      return opt(k, providers[k] + (blocked ? ' · 보류' : ''), p.provider, !!blocked)
    })
    .join('')
  return `<div class="pair">
 <label><span class="sr">${names[key]} 제공자</span><select data-field="provider" ${attr}>${sel}</select></label>
 ${p.provider === 'manual' ? '' : `<label><span class="sr">${names[key]} 모델</span>${selection.models.length ? `<select data-field="model" ${attr}>${modelOptions(selection, current)}</select>` : `<input list="${e(id)}" data-field="model" ${attr} value="${e(p.model)}" placeholder="${endpoint ? '모델 ID 필수' : '기본 모델'}" autocomplete="off">`}</label>`}
 </div>${hints.length ? `<datalist id="${e(id)}">${hints.map((m) => opt(m, m, p.model)).join('')}</datalist><p class="note">입력 후보는 예시입니다. 연결 확인으로 모델 목록을 불러오세요.</p>` : catalogNote(current, selection.models.length)}${selection.issue && current ? `<p class="bad note">${e(connectionMessage(selection.issue))}</p>` : ''}`
}
const scopedFields = key => ['code','test','A','B'].includes(key)
  ? ['readPaths','sendPaths','writePaths'] : key === 'plan' ? ['readPaths','sendPaths'] : []
function roleFiles(key,r,attr) {
  const fields = scopedFields(key)
  if(!fields.length) return ''
  const labels={readPaths:'읽기 허용',sendPaths:'모델에 전송',writePaths:'변경 허용'}
  return `<details><summary>역할별 파일 범위 · ${fields.some(f=>split(r[f]).length)?'직접 지정':'기본'}</summary>
    <p class="note">선택한 상대 경로를 한 줄에 하나씩 입력하세요. 읽기 범위 안에서 전송하고, 전송한 파일 중 담당 파일만 변경합니다. 비우면 읽기는 전체, 전송은 읽기 범위, 변경은 담당 파일 전체입니다. 계획을 받는 역할은 계획에 보낸 파일을 모두 포함해야 합니다.</p>
    ${fields.map(f=>`<label>${labels[f]}<textarea rows="2" data-field="${f}" ${attr} placeholder="선택한 경로">${e(r[f]||'')}</textarea></label>`).join('')}</details>`
}
function roleCard(d, key, index) {
  const r = d.roles[key],
    required = spec[d.recipe].required.includes(key)
  const attr = `data-role="${key}"`
  const tag = `<span class="avatar ${key}">${icon({ plan: 'list', test: 'check', coverage: 'layers', review: 'shield', A: 'code', B: 'code' }[key] || 'code', 16)}</span>`
  return `<article class="role-setup${r.active ? '' : ' inactive'}">
 <div class="row"><label class="inline">${tag}<b>${names[key]}</b></label>
 ${!required ? `<label class="inline muted"><input type="checkbox" data-field="active" ${attr}${checked(r.active)}> 배정</label>` : `<span class="micro">필수</span>`}</div>
 ${
   r.active
     ? pickProvider(d, key, r) +
       roleFiles(key,r,attr) +
       (key!=='single'?limitFields(r,d.profiles.find(p=>p.provider===r.provider),key):
       r.provider==='codex' && r.model && !d.checkpoint && d.profiles.some(p=>p.provider==='codex'&&p.nativeSession)
       ? `<label class="inline"><input type="checkbox" data-field="nativeCodex" ${attr}${checked(r.nativeCodex)}>Codex 대화 저장 및 현재 턴 개입 · 실험 기능</label>
       <p class="note">Codex에 대화와 파일 내용이 남습니다. 같은 계정과 작업 범위로만 이어갈 수 있습니다. 스킬·훅·기억 고정은 사용할 수 없습니다.</p>`:'')+
       `<div class="row wrap">
 ${r.provider !== 'manual' ? button('role-skills','스킬 '+split(r.skills).length+' · 훅 '+split(r.hooks).length, 'layers', 'plain tiny', attr) : ''}
 ${d.profiles.length && r.provider!=='manual' && !isPaid(r.provider) && !r.nativeCodex ? button('model-advice','모델 추천','spark','tiny',attr) : ''}
 ${['review', 'coverage'].includes(key) && !required ? `<label class="inline note"><input type="checkbox" data-field="required" ${attr}${checked(r.required)}> 통과 필수</label>` : ''}
 </div>`
     : ''
 }
 </article>`
}
export function launchPane(d, mobile) {
  const recipe = spec[d.recipe],
    active = recipe.roles.filter((k) => d.roles[k]?.active)
  return `<header class="bar"><div class="inline">${icon('flow')}<h2>역할 배정</h2><span class="counter">${active.length}</span></div>${mobile ? ib('hide-pane', '역할 배정 닫기', 'close') : button('probe', d.detected ? '다시 확인' : '연결 확인', 'refresh', 'tiny')}</header>
 <div class="scroll pane-scroll" data-scroll="setup">
 <div class="row wrap"><label class="inline"><input type="checkbox" data-field="localOnly"${checked(d.localOnly)}> 로컬 전용</label>${mobile ? button('probe', '연결 확인', 'refresh', 'tiny') : `<span class="micro">${d.detected ? '연결 ' + plist(d).filter((p) => enabled(p, d.localOnly)).length + '개 사용 가능' : '연결 미확인'}</span>`}</div>
 <p class="note muted">${d.localOnly ? '클라우드가 차단된 로컬 모델만 사용합니다.' : '배정한 AI의 연결만 확인합니다. 코드를 보내거나 선택한 모델을 바꾸지 않습니다.'}</p>
 ${!d.localOnly ? button('connections', d.recipe === 'single' ? '전체 모델 및 선택형 API 확인' : '모든 CLI와 로컬 모델 확인', 'link', 'tiny') : ''}
 <div class="setup-list">${recipe.roles.map((k, i) => roleCard(d, k, i)).join('')}</div>
 ${listResources(d.resources?.skills)}
 ${
   d.recipe === 'single'
     ? ''
     : `<section class="limits"><h3>실행 한도</h3>
 <div class="pair"><label>최대 호출 수<input type="number" min="1" max="40" data-field="maxCalls" value="${e(d.maxCalls)}"></label><label>호출당 제한 시간(초)<input type="number" min="1" max="600" data-field="timeoutSec" value="${e(d.timeoutSec)}"></label></div>
 <p class="note muted">${d.localOnly ? '로컬 전용으로 외부 API 비용 한도를 0달러로 제한합니다.' : '계정별 비용은 미확인입니다. 호출 수와 시간을 제한할 수 있습니다.'}</p>
 ${d.recipe === 'best-of-n' ? `<label>최소 성공 후보<select data-field="minSuccess">${opt(1, '1개 이상', Number(d.minSuccess))}${opt(2, '2개 모두', Number(d.minSuccess))}</select></label>` : ''}
 </section>`
 }
 ${mobile ? button('hide-pane', '배정 완료', 'tick', 'primary wide') : ''}</div>`
}
export function pricedRoles(d) {
  return {costPlan:d.costPlan,nodes:spec[d.recipe].roles.filter(id=>d.roles[id]?.active)
    .map(id=>({kind:'Agent',id,config:d.roles[id]}))}
}
export function compose(d) {
  const keys = Object.keys(spec)
  const current = spec[d.recipe]
  const namesList = current.roles.filter((k) => d.roles[k]?.active).map((k) => providers[d.roles[k].provider])
  return `<header class="bar"><div class="inline"><span class="small-menu">${ib('list', '실행 목록', 'list')}</span><h1>새 실행</h1></div><div class="inline">${button('studio', '라이브 스튜디오', 'terminal', 'tiny')}${button('sample', '예제 불러오기', 'file', 'tiny')}${ib('pane', '역할 배정 열기 또는 닫기', 'panel')}</div></header>
 <div class="scroll compose" data-scroll="compose">
  <div class="page">
     <div class="lede"><div class="eyebrow">DayDream</div><h2>어떤 작업을 맡길까요?</h2>
       <button type="button" data-desk="guide" class="plain tiny">${icon('list',15)} 첫 실행 안내</button>
       <button type="button" data-desk="board" class="plain tiny">${icon('grid',15)} 프로젝트 결정·업무</button>
      <button type="button" data-usage-dashboard class="tiny">${icon('usage',15)} 사용량 대시보드</button>
     </div>
   ${d.restorePoint ? `<article class="card"><b>선택한 복원 지점 · ${e(d.restoreTitle)}</b><p>저장한 코드 파일과 기준을 유지하세요. 다른 모델을 선택할 수 있습니다. 참고 자료는 전송 전에 표시합니다. 기존 권한·기억·도구 승인은 가져오지 않습니다.</p>${button('detach-point','지점 연결 해제','','tiny')}</article>`:''}
   <section class="draft-block"><h3>작업 방식</h3>
   <div class="row wrap">${button('run-budget','비용 계획','timer','tiny')}
   ${d.costPlan?button('clear-budget','계획 해제','undo','plain tiny'):''}</div>
   ${d.costPlan ? (matchesAgents(d.costPlan,pricedRoles(d).nodes)?costPreview(d):'<p class="ask">모델 또는 역할이 변경됐습니다. 비용 계획을 다시 설정하세요.</p>') : ''}
   ${d.checkpoint && (d.pointOps?.create?.length||d.pointOps?.remove?.length||d.pointOps?.moves?.length)?
     `<article class="card"><b>이전 작업의 파일 연산 유지</b>
       <p>생성·삭제·이동은 기존 선택과 한 묶음으로 이어집니다. 원본에 적용할 때 새 승인이 필요합니다.</p>
       <pre>${e(JSON.stringify(d.pointOps,null,2))}</pre>${d.restorePoint?'':button('detach-point','분기 해제','','tiny')}</article>`:''}
   <div class="recipes">${keys.map((key) => button('recipe', recipes[key], spec[key].glyph, key === d.recipe ? 'chosen' : '', `data-key="${key}" aria-pressed="${key === d.recipe}"`)).join('')}</div><p class="note muted">${current.about}</p></section>
   <section class="draft-block"><div class="row wrap"><label for="dir"><b>작업 폴더</b></label><div class="inline">${button('project-index', '프로젝트 검색', 'folder', 'tiny')}${button('project', '폴더 확인', 'refresh', 'plain tiny')}</div></div>
    <div class="input-glyph">${icon('folder')}<input id="dir" data-field="dir" value="${e(d.dir)}" placeholder="D:\\Projects\\my-app" spellcheck="false" autocomplete="off"></div>
    ${d.project ? `<p class="note muted">${d.project.head ? 'Git · ' + compact(d.project.head) : '현재 저장본 사용'} · ${e(d.project.root)}</p>` : ''}
    <div class="pair split-paths"><label>코드 파일<textarea data-field="files" rows="2" placeholder="src/main.mjs" spellcheck="false">${e(d.files)}</textarea></label><label>테스트 파일${['single', 'local-to-review'].includes(d.recipe) ? ' (선택)' : ''}<textarea data-field="tests" rows="2" placeholder="test/main.test.mjs" spellcheck="false">${e(d.tests)}</textarea></label></div>
    <p class="note muted">폴더 안의 상대 경로를 한 줄에 하나씩 입력하세요. ${d.recipe === 'single' ? '검사 파일은 로컬에서만 사용합니다.' : '선택한 테스트 파일도 담당 AI에 전달됩니다.'}</p>
    <p class="note muted">한 번에 한 종류만 검사합니다. Node는 *.test.js 또는 *.spec.ts 등, pytest는 test_*.py 또는 *_test.py, Vitest는 *.vitest.test.ts 등입니다. pytest와 Vitest는 PC에서 실행기 경로 등록과 실행 승인이 필요합니다.</p>
    ${d.recipe==='single'&&!d.checkpoint&&!isPaid(d.roles.single?.provider)?
      `<details ${d.newPaths||d.renamePaths||d.removePaths?'open':''}>
        <summary>파일 생성·이동·삭제 계획</summary>
        <p class="note">상대 경로를 한 줄에 하나씩 적습니다. 이동 전 파일과 삭제할 파일은 위 코드 목록에도 포함하세요. 생성 및 이동 대상은 비어 있는 새 경로만 지정할 수 있습니다.</p>
        <label>생성<textarea rows="2" data-field="newPaths" placeholder="src/new.ts">${e(d.newPaths||'')}</textarea></label>
        <label>이동<textarea rows="2" data-field="renamePaths" placeholder="src/before.ts => src/after.ts">${e(d.renamePaths||'')}</textarea></label>
        <label>삭제<textarea rows="2" data-field="removePaths" placeholder="src/unused.ts">${e(d.removePaths||'')}</textarea></label>
        <p class="note">모델에 맡긴 편집과 별도로 호스트가 지정한 연산만 처리합니다. 원본 변경에는 별도 검토와 승인이 필요합니다.</p>
      </details>`:''}
    <div class="pair"><label>기준<select data-field="base">${opt('current', '현재 저장본', d.base)}${opt('commit', 'Git HEAD', d.base)}${opt('selected', '선택한 저장본', d.base)}</select></label>
    <label>반영 범위<select data-field="scope"${d.recipe === 'local-to-review' ? ' disabled' : ''}>${d.recipe === 'local-to-review' ? opt('read_only', '읽기 전용', 'read_only') : opt('proposal_only', '제안만 받기', d.scope) + opt('applicable', '검증 및 승인 후 적용', d.scope)}</select></label></div>
   </section>
   <section class="draft-block"><div class="row"><label for="goal"><b>작업 지시</b></label>${button('show-pane', '역할 배정', 'flow', 'plain tiny')}</div>
   ${d.recipe==='single'&&isTextLocal(d.roles.single?.provider)?
     `<details ${d.lineEdit||d.localSteps?'open':''}><summary>로컬 모델 줄 편집과 추가 작업</summary>
       <label class="inline"><input data-field="lineEdit" type="checkbox"${checked(d.lineEdit)}>보이는 줄만 교체하고 원문 지문과 사유 보관</label>
       <label>읽어 올 구간 · 선택<textarea data-field="readLines" rows="2" placeholder="src/main.ts#L12-L30">${e(d.readLines||'')}</textarea></label>
       <p class="note">현재 선택한 파일의 경로와 줄 번호를 한 줄에 하나씩 입력하세요. 구간당 최대 240줄, 총 16구간입니다. 비워 두면 모델의 입력 한도에 맞춰 자동으로 발췌합니다. 생성·이동된 파일은 수정 후 경로를 사용합니다.</p>
       <label>로컬 모델 호출 한도<select data-field="localSteps">${opt('','1회 · 추가 읽기 없음',d.localSteps||'')}${[2,3,4,5,6].map(n=>opt(String(n),'최대 '+n+'회 · 추가 읽기와 줄 편집',String(d.localSteps||''))).join('')}</select></label>
       <label class="inline"><input data-field="localCheck" type="checkbox"${checked(d.localCheck)}>2회 이상 선택 시 중간 검사 요청 허용</label>
       <label class="inline"><input data-field="localDetail" type="checkbox"${checked(d.localDetail)}>중간 검사 실패 분류와 선택한 코드의 위치도 로컬 모델에 전달</label>
       <p class="note">2회 이상이면 선택한 파일에서 여러 줄 범위를 함께 읽을 수 있습니다. Git 변경 통계와 JavaScript 구문 분석은 한 번씩 PC 승인을 요청합니다. 중간 검사도 별도로 승인하며 기본은 결과 건수만 전달합니다.</p>
     </details>`:''}
   <div class="composer"><textarea id="goal" rows="4" data-field="goal" maxlength="8192" placeholder="수정할 부분과 기대하는 결과를 설명하세요.">${e(d.goal)}</textarea>
   <footer class="row wrap"><span class="detail">${chip('link', [...new Set(namesList)].join(' · '))}</span>${button('preview', '전송 전 검토', 'next', 'primary')}</footer></div>
   <div class="disclaimer">${icon('lock', 14)}검토 후 직접 실행하기 전까지 모델을 호출하지 않습니다.</div>
   </section></div></div>`
}
export function plannedOperations(d) {
  if(d.recipe!=='single')return {}
  if(d.checkpoint)return d.pointOps??{}
  if(isPaid(d.roles.single?.provider))return {}
  const values=key=>String(d[key]||'').split(/\r?\n/).map(p=>p.trim()).filter(Boolean)
  const create=values('newPaths'), remove=values('removePaths')
  const moves=values('renamePaths').map(line=>{
    const [from,to,extra]=line.split('=>').map(p=>p.trim())
    if(!from||!to||extra!==undefined)throw Error('이동 항목은 이전 경로 => 새 경로 형태로 작성하세요.')
    return {from,to}
  })
  return {...(create.length?{create}:{}),...(remove.length?{remove}:{}),...(moves.length?{moves}:{})}
}
export function buildInput(d, preview) {
  if(d.recipe==='single'&&isTextLocal(d.roles.single.provider)&&d.localSteps&&d.localCheck&&!split(d.tests).length)
    throw Error('중간 검사를 요청할 수 있도록 검사 전용 파일을 먼저 지정하세요.')
  if(d.costPlan&&!matchesAgents(d.costPlan,pricedRoles(d).nodes))throw Error('COST_PLAN_CHANGED')
  const recipe = d.recipe
  const roles = {}
  for (const key of spec[recipe].roles) {
    const r = d.roles[key]
    if (!r.active) continue
    if (isPaid(r.provider) && !choices(d, key).includes(r.provider)) throw Error('DIRECT_SCOPE_DENIED')
    if ((isLocal(r.provider) || isPaid(r.provider)) && !r.model.trim()) throw Error('MODEL_REQUIRED')
    roles[key] = {
      provider: r.provider,
      ...(key!=='single'&&r.effort?{effort:r.effort}:{}),
      ...(key!=='single'&&r.outputTokens?{outputTokens:Number(r.outputTokens)}:{}),
      ...(key!=='single'&&['A','B','code','test'].includes(key)&&isTextLocal(r.provider)&&r.localSteps?
        {localSteps:Number(r.localSteps),...(r.localCheck?{localCheck:true,...(r.localDetail?{localDetail:true}:{})}:{})}:{}),
      model: r.model.trim() || undefined,
      skills: split(r.skills),
      ...Object.fromEntries(scopedFields(key).map(f=>[f,split(r[f])]).filter(([,paths])=>paths.length)),
      ...(key!=='single'&&split(r.hooks).length?{hooks:split(r.hooks)}:{}),
      ...(['review', 'coverage'].includes(key) ? { required: r.required } : {}),
    }
  }
  const live = recipe==='single' && d.roles.single.nativeCodex
  if(live && (roles.single.provider!=='codex'||!roles.single.model||roles.single.skills.length||split(d.roles.single.hooks).length||d.checkpoint||d.localOnly||!d.profiles.some(p=>p.provider==='codex'&&p.nativeSession))) throw Error('NATIVE_SCOPE_DENIED')
  const team = {
    roles,
    maxCalls: Number(d.maxCalls),
    timeoutSec: Number(d.timeoutSec),
    ...(d.localOnly ? { maxCostUsd: 0 } : {}),
    ...(recipe === 'best-of-n' ? { minSuccess: Number(d.minSuccess) } : {}),
  }
  const scope = recipe === 'local-to-review' ? 'read_only' : d.scope
  return {
    recipe,
    dir: preview.root,
    ...(d.costPlan ? {costPlan:d.costPlan}:{}),
    files: split(d.files),
    tests: split(d.tests),
    base: d.base,
    ...(recipe==='single'&&isTextLocal(roles.single.provider)&&d.localSteps?
      {localSteps:Number(d.localSteps),...(d.localCheck?{localCheck:true,...(d.localDetail?{localDetail:true}:{})}:{})}:{}),
    goal: d.recipe==='single'&&isTextLocal(d.roles.single.provider)&&(d.lineEdit||d.localSteps)?
      ['@lines',...String(d.readLines||'').split(/\r?\n/).map(x=>x.trim()).filter(Boolean).map(x=>'@read '+x),d.goal.trim()].join('\n'):d.goal.trim(),
    scope,
    localOnly: d.localOnly,
    allowSend: true,
    expectedHash: preview.baseHash,
    ...(recipe === 'single'
      ? { ...roles.single, ...(live?{nativeCodex:true}:{}), hooks: split(d.roles.single.hooks), checkpoint: d.checkpoint,
          ...plannedOperations(d),...(d.restorePoint ? {restorePoint:d.restorePoint} : {}) }
      : { team }),
  }
}
export function launchPreview(body, plan, info) {
  const roles = body.team?.roles || { single: body }
  return `<p class="lead">${e(body.goal)}</p>${chip('folder', body.dir)}${chip('branch', body.base + ' · ' + String(body.expectedHash).slice(0, 10))}
 ${isPaid(body.provider) ? `<article class="card"><b class="ask">${e(providers[body.provider])} · ${e(body.model)}</b><p>선택한 파일과 지시를 ${e(paidHosts[body.provider])}으로 한 번 전송합니다. 출력 한도는 4,096토큰이며 실제 비용은 모델과 사용량에 따라 달라집니다. 기존 CLI 로그인과 요금이 분리됩니다.</p><label class="inline"><input id="paid-consent" type="checkbox">이번 요청의 전송과 별도 과금에 동의합니다.</label></article>` : ''}
 ${body.nativeCodex?'<p class="ask">Codex가 이 대화와 전송한 내용을 보관합니다. 이어서 작업할 때 이전 내용도 다시 사용합니다. DayDream의 기록 삭제로 Codex 기록이 삭제되지는 않습니다.</p>':''}
 ${providerNotices(Object.values(roles))}
 ${body.create?.length||body.moves?.length||body.remove?.length?`<article class="card">
   <b class="ask">이번 실행의 파일 연산</b>
   <ul>${(body.create||[]).map(path=>`<li>생성 · ${e(path)}</li>`).join('')}
   ${(body.moves||[]).map(m=>`<li>이동 · ${e(m.from)} → ${e(m.to)}</li>`).join('')}
   ${(body.remove||[]).map(path=>`<li class="bad">삭제 · ${e(path)}</li>`).join('')}</ul>
   <p>모델에 보낼 코드 · ${e((plan.files||[]).map(f=>f.path).join(', ')||'없음')}</p>
   </article>`:''}
 <h3>수신자와 권한</h3>
 ${plan.hostPlan ? fold('호스트 기본 계획 v'+plan.hostPlan.version+' · 모델 호출 0회',json(plan.hostPlan)) : ''}
 ${costPreview(body)}
 ${Object.entries(roles)
   .map(([k, r]) => {
     const target = plan.roles?.find((x) => x.id === k)
     const tools=r.localSteps?`<p class="ask">시도당 최대 ${e(r.localSteps)}회 · 전달 파일 추가 읽기${r.localCheck?' · 매번 승인 후 중간 검사와 재수정':''}${r.localDetail?' · 실패 분류와 위치 전달':''}</p>`:''
     return `<div class="review-route"><b>${names[k] || e(k)}</b> ${e(providers[r.provider])} · ${e(r.model || '기본 모델')}${r.effort?' · 추론 '+e(r.effort):''}${r.outputTokens?' · 출력 최대 '+e(r.outputTokens)+'토큰':''}${r.required === false ? ' · 참고' : ''}${r.skills?.length ? ' · ' + e(r.skills.join(', ')) : ''}${k==='single'?'':tools}
       ${target?.reason ? `<p class="bad">배정 보류 · ${e(errorText(target.reason))}</p>` : ''}
       ${target?.files?.length ? `<p class="note">전송 · ${e(target.files.join(', '))}</p>` : ''}
       ${target?.reuse?'':localScope(target?.localBounds)}
       ${target?.writePaths?.length ? `<p class="note">수정 허용 · ${e(target.writePaths.join(', '))}</p>` : ''}
       ${target?.readOnly?.length ? `<p class="note">읽기 전용 · ${e(target.readOnly.join(', '))}</p>` : ''}</div>`
   })
   .join('')}
 <h3>전송 범위</h3>
 ${body.localSteps?`<p class="ask">이번 실행에서 로컬 호출 최대 ${e(body.localSteps)}회 · 선택한 코드 전체에서 추가 읽기 허용${body.localCheck?' · 매번 승인 후 중간 검사와 결과 건수 전달':''}${body.localDetail?' · 실패 분류와 선택한 코드 위치 포함':''}</p>`:''}
 ${localScope(plan.context?.localView)}
 ${body.restorePoint ? `<article class="card"><b>복원 지점 · 전달할 전체 지시문</b><pre>${e(plan.instruction)}</pre>
    <p>결정·질문·이전 모델의 문구를 이 수신자에게 전달해도 되는지 확인하세요. 선택한 후보의 파일 내용은 아래 전송 계획에서 열 수 있습니다.</p></article>` : ''}
 ${body.team ? `<p class="note">예상 ${e(plan.estimatedCalls ?? '미확인')}회 · 최대 ${e(body.team.maxCalls)}회 · 호출당 ${e(body.team.timeoutSec)}초</p>` : ''}
 <p>${body.team ? '배정한 역할이 선택한 코드와 테스트, 선행 결과를 공유합니다.' : '코드와 선택한 지시문을 전달합니다. 테스트 파일은 로컬 검사 전용입니다.'} ${body.localOnly ? '로컬 전용입니다.' : '클라우드 연결은 계정 사용량을 소모할 수 있습니다.'}</p>
 <pre>${e([...body.files, ...body.tests.map((x) => '[검사] ' + x)].join('\n'))}</pre>
 <p>${body.scope === 'applicable' ? '검증 후 원본 반영은 별도 승인이 필요합니다.' : '이번 작업으로 원본을 변경할 수 없습니다.'}</p>
 ${info.gitChanges?.length ? fold('미커밋 변경 확인', json(info.gitChanges)) : ''}
 ${fold('실제 전송 계획과 지문', json(plan))}`
}
export function localScope(v){
  if(!v)return ''
  const mode=({initial:'기준 파일 범위',full:'전체',requested:'지정한 줄',auto:'자동 발췌',tool:'추가 읽기'})[v.mode]
  return `<article class="card"><b>${e(v.model)} · ${e(mode)}</b>
    ${v.additionalCalls===undefined?'':`<p class="note">이후 최대 ${e(v.additionalCalls)}회${v.checkAllowed?' · 중간 검사 요청 가능':''}</p>`}
    <p class="note">${v.mode==='initial'?'선행 작업 결과에 따라 실제 범위가 달라집니다. 호출 후 컨텍스트에서 확인하세요.':('메시지 '+e(v.promptBytes)+' B · ')} 컨텍스트 ${e(v.context)}토큰 · 출력 상한 ${e(v.outputLimit)}토큰</p>
    <ul>${v.files.map(f=>`<li>${e(f.path)} · ${e(f.ranges.map(w=>'L'+w.from+'–L'+w.to).join(', ')||
      (f.hash==='absent'?'생성 대상':f.lines?'목록만':'빈 파일'))} · ${e(f.bytes)} B</li>`).join('')}</ul></article>`
}

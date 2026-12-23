import {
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
import { defaultOllamaModel } from './graph.js'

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
const isLocal = (key) => key === 'ollama' || key === 'lmstudio'
const profileMessages = {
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
  const needsId = isLocal(role.provider) || role.provider === 'openai-api'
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
export function modelOptions({ id, models, stale, needsId }) {
  return (
    opt('', needsId ? '모델 선택' : 'CLI 기본 모델', id) +
    (stale ? opt(id, id + ' · 목록에 없음', id, true) : '') +
    models.map((m) => opt(m, m, id)).join('')
  )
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
  d.profiles.filter((p) => p.provider !== 'antigravity' && (d.recipe === 'single' || p.provider !== 'manual'))
export function choices(d, key) {
  const all = Object.keys(providers).filter(
    (k) =>
      k !== 'antigravity' &&
      (d.recipe === 'single' || k !== 'manual') &&
      (k !== 'openai-api' ||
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
    if (!prior || !choices(d, key).includes(prior.provider)) d.roles[key] = defaults(d, key)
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
  const sel = list
    .map((k) => {
      const info = d.profiles.find((x) => x.provider === k)
      const blocked = info && !enabled(info, d.localOnly)
      return opt(k, providers[k] + (blocked ? ' · 보류' : ''), p.provider, !!blocked)
    })
    .join('')
  return `<div class="pair">
 <label><span class="sr">${names[key]} 제공자</span><select data-field="provider" ${attr}>${sel}</select></label>
 ${p.provider === 'manual' ? '' : `<label><span class="sr">${names[key]} 모델</span>${selection.models.length ? `<select data-field="model" ${attr}>${modelOptions(selection)}</select>` : `<input data-field="model" ${attr} value="${e(p.model)}" placeholder="${endpoint ? '모델 ID 필수' : '기본 모델'}" autocomplete="off">`}</label>`}
 </div>${selection.issue && current ? `<p class="bad note">${e(connectionMessage(selection.issue))}</p>` : ''}`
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
       `<div class="row wrap">
 ${r.provider !== 'manual' ? button('role-skills', split(r.skills).length ? '스킬 ' + split(r.skills).length + '개' : '스킬 선택', 'layers', 'plain tiny', attr) : ''}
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
export function compose(d) {
  const keys = Object.keys(spec)
  const current = spec[d.recipe]
  const namesList = current.roles.filter((k) => d.roles[k]?.active).map((k) => providers[d.roles[k].provider])
  return `<header class="bar"><div class="inline"><span class="small-menu">${ib('list', '실행 목록', 'list')}</span><h1>새 실행</h1></div><div class="inline">${button('studio','라이브 스튜디오','terminal','tiny')}${button('sample', '예제 불러오기', 'file', 'tiny')}${ib('pane', '역할 배정 열기 또는 닫기', 'panel')}</div></header>
 <div class="scroll compose" data-scroll="compose">
  <div class="page">
   <div class="lede"><div class="eyebrow">DayDream</div><h2>어떤 작업을 맡길까요?</h2></div>
   <section class="draft-block"><h3>작업 방식</h3>
   <div class="recipes">${keys.map((key) => button('recipe', recipes[key], spec[key].glyph, key === d.recipe ? 'chosen' : '', `data-key="${key}" aria-pressed="${key === d.recipe}"`)).join('')}</div><p class="note muted">${current.about}</p></section>
   <section class="draft-block"><div class="row"><label for="dir"><b>작업 폴더</b></label>${button('project', '폴더 확인', 'refresh', 'plain tiny')}</div>
    <div class="input-glyph">${icon('folder')}<input id="dir" data-field="dir" value="${e(d.dir)}" placeholder="D:\\Projects\\my-app" spellcheck="false" autocomplete="off"></div>
    ${d.project ? `<p class="note muted">${d.project.head ? 'Git · ' + compact(d.project.head) : '현재 저장본 사용'} · ${e(d.project.root)}</p>` : ''}
    <div class="pair split-paths"><label>코드 파일<textarea data-field="files" rows="2" placeholder="src/main.mjs" spellcheck="false">${e(d.files)}</textarea></label><label>테스트 파일${['single', 'local-to-review'].includes(d.recipe) ? ' (선택)' : ''}<textarea data-field="tests" rows="2" placeholder="test/main.test.mjs" spellcheck="false">${e(d.tests)}</textarea></label></div>
    <p class="note muted">폴더 안의 상대 경로를 한 줄에 하나씩 입력하세요. ${d.recipe === 'single' ? '검사 파일은 로컬에서만 사용합니다.' : '선택한 테스트 파일도 담당 AI에 전달됩니다.'}</p>
    <div class="pair"><label>기준<select data-field="base">${opt('current', '현재 저장본', d.base)}${opt('commit', 'Git HEAD', d.base)}${opt('selected', '선택한 저장본', d.base)}</select></label>
    <label>반영 범위<select data-field="scope"${d.recipe === 'local-to-review' ? ' disabled' : ''}>${d.recipe === 'local-to-review' ? opt('read_only', '읽기 전용', 'read_only') : opt('proposal_only', '제안만 받기', d.scope) + opt('applicable', '검증 및 승인 후 적용', d.scope)}</select></label></div>
   </section>
   <section class="draft-block"><div class="row"><label for="goal"><b>작업 지시</b></label>${button('show-pane', '역할 배정', 'flow', 'plain tiny')}</div>
   <div class="composer"><textarea id="goal" rows="4" data-field="goal" maxlength="8192" placeholder="수정할 부분과 기대하는 결과를 설명하세요.">${e(d.goal)}</textarea>
   <footer class="row wrap"><span class="detail">${chip('link', [...new Set(namesList)].join(' · '))}</span>${button('preview', '전송 전 검토', 'next', 'primary')}</footer></div>
   <div class="disclaimer">${icon('lock', 14)}검토 후 직접 실행하기 전까지 모델을 호출하지 않습니다.</div>
   </section></div></div>`
}
export function buildInput(d, preview) {
  const recipe = d.recipe
  const roles = {}
  for (const key of spec[recipe].roles) {
    const r = d.roles[key]
    if (!r.active) continue
    if ((isLocal(r.provider) || r.provider === 'openai-api') && !r.model.trim()) throw Error('MODEL_REQUIRED')
    roles[key] = {
      provider: r.provider,
      model: r.model.trim() || undefined,
      skills: split(r.skills),
      ...(['review', 'coverage'].includes(key) ? { required: r.required } : {}),
    }
  }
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
    files: split(d.files),
    tests: split(d.tests),
    base: d.base,
    goal: d.goal.trim(),
    scope,
    localOnly: d.localOnly,
    allowSend: true,
    expectedHash: preview.baseHash,
    ...(recipe === 'single'
      ? { ...roles.single, hooks: split(d.roles.single.hooks), checkpoint: d.checkpoint }
      : { team }),
  }
}
export function launchPreview(body, plan, info) {
  const roles = body.team?.roles || { single: body }
  return `<p class="lead">${e(body.goal)}</p>${chip('folder', body.dir)}${chip('branch', body.base + ' · ' + String(body.expectedHash).slice(0, 10))}
 ${body.provider === 'openai-api' ? '<article class="card"><b class="ask">OpenAI Responses API · 별도 과금</b><p>선택한 파일과 지시를 api.openai.com으로 한 번 전송합니다. 출력 한도는 4,096토큰이며 실제 비용은 모델과 사용량에 따라 달라집니다. 기존 CLI 로그인과 요금이 분리됩니다.</p><label class="inline"><input id="paid-consent" type="checkbox">이번 요청의 전송과 별도 과금에 동의합니다.</label></article>' : ''}
 ${providerNotices(Object.values(roles))}
 <h3>수신자와 권한</h3>
 ${Object.entries(roles)
   .map(([k, r]) => {
     const target = plan.roles?.find((x) => x.id === k)
     return `<div class="review-route"><b>${names[k] || e(k)}</b> ${e(providers[r.provider])} · ${e(r.model || '기본 모델')}${r.required === false ? ' · 참고' : ''}${r.skills?.length ? ' · ' + e(r.skills.join(', ')) : ''}
       ${target?.reason ? `<p class="bad">배정 보류 · ${e(errorText(target.reason))}</p>` : ''}
       ${target?.readOnly?.length ? `<p class="note">읽기 전용 · ${e(target.readOnly.join(', '))}</p>` : ''}</div>`
   })
   .join('')}
 <h3>전송 범위</h3>
 ${body.team ? `<p class="note">예상 ${e(plan.estimatedCalls ?? '미확인')}회 · 최대 ${e(body.team.maxCalls)}회 · 호출당 ${e(body.team.timeoutSec)}초</p>` : ''}
 <p>${body.team ? '배정한 역할이 선택한 코드와 테스트, 선행 결과를 공유합니다.' : '코드와 선택한 지시문을 전달합니다. 테스트 파일은 로컬 검사 전용입니다.'} ${body.localOnly ? '로컬 전용입니다.' : '클라우드 연결은 계정 사용량을 소모할 수 있습니다.'}</p>
 <pre>${e([...body.files, ...body.tests.map((x) => '[검사] ' + x)].join('\n'))}</pre>
 <p>${body.scope === 'applicable' ? '검증 후 원본 반영은 별도 승인이 필요합니다.' : '이번 작업으로 원본을 변경할 수 없습니다.'}</p>
 ${info.gitChanges?.length ? fold('미커밋 변경 확인', json(info.gitChanges)) : ''}
 ${fold('실제 전송 계획과 지문', json(plan))}`
}

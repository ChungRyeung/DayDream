import { isPaid, button, checked, clock, e, fold, icon, kv, providers, size } from './ui.js'
const names = {
  install: '설치',
  update: '업데이트',
  disconnect: '연결 해제',
  link: '연결 설정',
  remove: '제거',
  restore: '복원',
}
const errors = {
  SKILL_ROOT_CHANGED:'스킬 검색 경로나 폴더 식별 정보가 바뀌었습니다. 다시 검색하세요.',
  SKILL_ROOT_TOO_BROAD:'드라이브, 사용자 홈, 프로젝트 전체 대신 스킬 하위 폴더를 지정하세요.',
  SKILL_ROOT_DUPLICATE:'이미 허용한 스킬 검색 폴더입니다.',
  SKILL_ROOT_MISSING:'등록된 검색 경로가 없습니다.',
  SKILL_PROJECT_CHANGED: '작업 폴더를 다시 검색하세요.',
  SKILL_PROVIDER_MISMATCH: '정의가 지원하는 제공자만 선택하세요.',
  SKILL_PROVIDER_DISABLED: '비활성화된 연결을 해제하세요.',
  SKILL_IDENTITY_CHANGED: '원본의 이름이나 경로가 달라졌습니다. 관리본은 유지됩니다.',
  SKILL_ALREADY_MANAGED: '이미 등록된 출처입니다. 해당 항목에서 업데이트하거나 복원하세요.',
  SKILL_HEADER_REQUIRED: 'SKILL.md에 이름, 설명과 본문이 필요합니다.',
  SKILL_HEADER_CONFLICT: 'SKILL.md에 중복된 메타데이터가 있습니다.',
  SKILL_CHANGED: '버전, 원본 또는 사용 역할이 변경되었습니다. 다시 검색하고 검토하세요.',
  SKILL_DEFINITION_MISSING: '선택한 폴더에 SKILL.md가 없습니다.',
  SKILL_REFERENCE_MISSING: '정의에서 참조한 자료가 없습니다.',
  RESOURCE_UNSAFE: '링크 또는 안전하게 읽을 수 없는 파일이 있습니다.',
  RESOURCE_LIMIT: '스킬 크기, 선언 항목 또는 참조 수가 허용 범위를 초과합니다.',
  RESOURCE_SECRET: '민감한 정보가 발견되어 사용할 수 없습니다.',
}
const act = (key, title, glyph = '', css = '', value = '') =>
  button('skills', title, glyph, css, `data-skill="${key}" data-value="${e(value)}"`)
const hint = (value, css = 'muted') => `<p class="note ${css}">${e(value)}</p>`
const model = (k) => providers[k] || k
const code = (s) => `<pre>${e(s)}</pre>`
const list = (values) => (values?.length ? values.join(' · ') : '없음')
const matrixLabels = {
  blocked:'정의 차단', provider_excluded:'제공자 제외', instructions_only:'지침만 · 요구 권한 별도',
  prompt:'지침 전달 가능', unconfirmed:'추가 확인 필요',
}
function matrix(rows) {
  if (!rows?.length) return ''
  return rows.map(r=>`<div class="sk-impact">
    <span>${e(model(r.provider))} ${r.linked?'· 연결됨':''}</span>
    <b>${e(matrixLabels[r.state]||r.state)}</b>
    <small>${e(r.allowedModels.length?'모델 제한 · '+list(r.allowedModels):'모델 지정 제한 없음')}</small>
    </div>`).join('')
}
function compatibility(row) {
  if(!row?.matrix?.length)return ''
  return fold('제공자별 호환성',
    hint('스킬 정의와 연결 설정만 비교합니다. 실제 계정과 모델 접근 권한은 실행 전 따로 확인합니다. 도구·MCP는 자동으로 연결하지 않습니다.')+
    `<label>모델 ID로 좁히기<input name="model-filter" maxlength="256" autocomplete="off" spellcheck="false" placeholder="정확한 모델 ID"></label>
      <div class="sk-matrix">${matrix(row.matrix)}</div>`)
}
function delta(change,previous,next) {
  if(!change)return ''
  const names={tools:'도구',mcp:'MCP',models:'모델',providers:'제공자',permissions:'권한'}
  const fields=change.declarations.flatMap(({field,added,removed})=>[
    added.length?kv(names[field]+' 추가',list(added)):'',
    removed.length?kv(names[field]+' 제외',list(removed)):'',
  ]).join('')
  const refs=change.references.map(r=>kv(({added:'추가',removed:'제외',changed:'변경'})[r.change],
    r.path+(r.change==='removed'?'':r.delivered?' · 본문 전달':' · 지문만'))).join('')
  const {text}=change
  const block=(value,n)=>{
    const lines=value.split(/\r?\n/).slice(text.first-1,text.first-1+Math.min(n,24))
    const raw=lines.join('\n')
    return code(raw.slice(0,2800)+(n>24||raw.length>2800?'\n…':''))
  }
  const body=text ? kv('지침·참조 변경 구간',text.first+'행부터 기존 '+text.before+'행 → 새 '+text.after+'행') +
    (previous && next ?
      fold('변경 구간 발췌',hint('공통 앞뒤를 제외한 범위입니다. 전체 원문은 아래 버전별 상세에서 확인하세요.')+
        '<b>현재</b>'+block(previous.instructions,text.before)+'<b>변경 후</b>'+block(next.instructions,text.after)):'') : ''
  const other=(change.nameChanged?hint('스킬 이름이 바뀌었습니다. 새 정의로 별도 등록하세요.','ask'):'')+
    (change.descriptionChanged?hint('설명이 바뀌었습니다.'):'')
  return kv('정의 버전',change.from+' → '+change.to)+other+
    (fields || hint('추가되거나 제거된 권한·모델 선언이 없습니다.'))+refs+body
}
function peers(row,data) {
  if(!row?.info)return ''
  const normalize=name=>String(name??'').normalize('NFC').toLowerCase()
  const others=[...data.managed.filter(x=>!x.removed),...data.available].filter(x=>
    x.id!==row.id && normalize((x.info??x).name)===normalize(row.info.name))
  if(!others.length)return ''
  return fold('동명 출처 비교 · '+others.length,
    hint('두 출처에서 같은 이름을 사용합니다. 수정과 가져오기는 선택한 ID에만 적용됩니다.')+
    others.map(x=>{
      const info=x.info??x
      return `<article class="sk-ref">${kv('출처',x.source,true)}${kv('ID',x.id,true)}
        ${metadata(info)}${fold('지침 미리보기',code(info.preview))}
        ${act('peer','이 출처 열기','next','tiny',x.id)}</article>`
    }).join(''))
}
const status = (r) =>
  r.removed
    ? '제거됨'
    : !r.links.length
      ? '연결 끊김'
      : r.observation === 'changed'
        ? '원본 변경'
        : r.observation === 'unavailable'
          ? '출처 확인 필요'
          : r.links.length + '개 연결'
function metadata(info) {
  return (
    `<div class="sk-meta">
  ${kv('버전', info.version)}${kv('지원 모델', info.models?.length ? list(info.models) : '지정 없음')}
  ${kv('선언한 제공자',info.providers?.length?list(info.providers.map(model)):'지정 없음')}
  ${kv('요구 도구', list(info.tools))}${kv('MCP', list(info.mcp))}
  ${kv('요구 권한', list(info.permissions))}${kv('정의 지문', info.fingerprint, true)}
  </div>` +
    (info.references?.length
      ? fold(
          '참조 자료 · ' + info.references.length,
          info.references
            .map(
              (r) =>
                `<div class="sk-ref"><b>${e(r.path)}</b> ${hint(size(r.bytes) + ' · ' + (r.includeInPrompt ? '본문 전달' : '지문만 확인'))}<code>${e(r.hash)}</code></div>`,
            )
            .join(''),
        )
      : '')
  )
}
function connections(available, row) {
  return `<fieldset><legend>연결할 제공자</legend>
 ${hint('공통 SKILL.md는 한 번 저장합니다. 추가 지침은 선택한 제공자에만 전달합니다.')}
 ${available
   .map((name) => {
     const linked = row?.links?.find((l) => l.provider === name)
     const outside = row?.info?.providers?.length && !row.info.providers.includes(name)
     const denied = outside && row.observation !== 'changed'
     return `<div class="sk-link">
    <label class="sk-check"><input type="checkbox" name="provider" value="${e(name)}"${checked(!!linked)}${denied ? ' disabled' : ''}>${e(model(name))}
    ${outside ? '<small>기존 정의에서 제외</small>' : isPaid(name) ? '<small class="ask">별도 과금</small>' : ''}</label>
    ${linked ? act('disconnect', '연결 해제', '', 'tiny plain', name) : ''}
    <label class="sk-extra">추가 지침 (선택)<textarea rows="2" name="extra-${e(name)}" maxlength="2048" placeholder="이 연결에서만 적용할 내용">${e(linked?.instruction)}</textarea></label></div>`
   })
   .join('')}</fieldset>`
}
export function selectedLinks(data) {
  const links = data
    .getAll('provider')
    .map((provider) => ({ provider, instruction: String(data.get('extra-' + provider) ?? '').trim() }))
  if (!links.length) throw Error('연결할 제공자를 한 개 이상 선택하세요.')
  return links
}
function inspect(row, available, install) {
  const info = row?.info
  const body = info
    ? `<div class="sk-row"><h3>${e(info.name)}</h3>${row.revision ? `<span class="sk-tag">r${row.revision}</span>` : ''}</div>
 ${hint(info.description)}
 ${row.conflict || info.duplicate ? hint('동명 스킬이 있습니다. 역할과 노드에는 스킬 ID를 지정하세요.', 'ask') : ''}
 ${row.observation === 'changed' ? hint('원본이 달라졌습니다. 업데이트를 검토하기 전까지 저장한 정의를 사용합니다.', 'ask') : ''}
 ${row.observation === 'unavailable' ? hint('원본을 읽지 못했습니다. 저장된 정의는 유지됩니다.', 'ask') : ''}
 ${kv('출처', row.source, true)}
 <div class="sk-key"><code>${e(row.id)}</code>${button('copy', 'ID 복사', 'copy', 'tiny plain', `data-path="${e(row.id)}"`)}</div>
 ${fold('설명과 요구 권한', code(info.preview) + metadata(info), !row.revision)}
 ${compatibility(row)}
 ${row.sourceUpdate?.delta ? fold('원본 변경 내역',
   delta(row.sourceUpdate.delta)+fold('가져온 뒤 제공자별 호환성',matrix(row.sourceUpdate.matrix)),true):''}
 ${info.issues?.length ? hint(info.issues.map((x) => errors[x] ?? x).join(' · '), 'bad') : ''}`
    : `<h3>폴더에서 설치</h3><label>SKILL.md가 있는 폴더<input name="source" required maxlength="2048" placeholder="폴더의 절대 경로" spellcheck="false"></label>`
  const history = row?.history?.filter((h) => !h.removed) ?? []
  return (
    body +
    (row?.removed || info?.compatibility === 'blocked'
      ? ''
      : `
 ${connections(available, row)}
 ${hint('저장된 지침과 텍스트 참조만 전송합니다. 스크립트, 도구, MCP와 추가 권한은 자동 허용되지 않습니다.')}
 <div class="sk-actions">${
   install
     ? act('install', '설치 미리보기', 'next', 'primary')
     : act('link', '연결 검토', 'link') +
       act('update', row.observation==='changed'?'새 원본 가져오기 검토':'업데이트 검토', 'refresh', 'primary') +
       act('remove', '제거', 'trash', 'plain')
 }</div>`) +
    (history.length
      ? fold(
          '복원 지점 · ' + history.length,
          history
            .map(
              (h) => `<div class="sk-row">
 <span>r${h.revision} · ${e(h.version)} · ${e(names[h.action])} ${hint(clock(h.at))}</span>${act('restore', '복원 검토', 'undo', 'tiny', h.revision)}
 </div>`,
            )
            .join(''),
          row.removed,
        )
      : '')
  )
}
function comparison(title, r) {
  if (!r) return ''
  return `<section class="sk-version"><h4>${e(title)} · r${r.revision}</h4>
  ${hint(r.removed ? '제거됨' : r.links.length ? list(r.links.map((l) => model(l.provider))) : '모든 연결 해제', r.removed ? 'ask' : 'ok')}
  ${metadata(r.info)}
  ${fold('공통 지침과 참조 원문', code(r.instructions))}
  ${r.links
    .filter((l) => l.instruction)
    .map((l) => fold(model(l.provider) + ' 전용 지침', code(l.instruction)))
    .join('')}
 </section>`
}
export function review(preview) {
  const p = preview,
    conflict = p.conflicts.length && ['install', 'link', 'update', 'restore'].includes(p.action)
  return `<article class="sk-review">
 <div class="sk-row">${act('back', '이전', 'back', 'tiny plain')}<span class="sk-tag">${e(names[p.action])} 검토</span></div>
 <h3>${e(p.proposed.info.name)}</h3>
 ${kv('작업 폴더', p.dir, true)}
 ${kv('출처', p.proposed.source, true)}
 ${kv('복원 지점', p.restorePoint ? '현재 버전 r' + p.restorePoint : '설치 전 · 관리본 없음')}
 ${kv('새로 선언한 권한', list(p.added))}
 ${p.linkDelta?.length ? fold('제공자별 연결과 권한 변화', p.linkDelta.map(change=>
    `<article class="card plain"><b>${e(model(change.provider))} · ${({connect:'새로 연결',disconnect:'연결 해제',keep:'연결 유지'})[change.state]}</b>
      ${change.instructionChanged ? hint('이 제공자에게 전달할 전용 지침이 바뀝니다.') : ''}
      ${change.added.length ? kv('추가되는 선언',list(change.added)) : ''}
      ${change.removed.length ? kv('빠지는 선언',list(change.removed)) : ''}
      ${!change.added.length && !change.removed.length ? hint('요구 권한 변화 없음') : ''}</article>`
    ).join(''), p.linkDelta.some(c=>c.state!=='keep'||c.instructionChanged||c.added.length)) : ''}
 ${p.delta ? fold('현재 관리본과 비교',delta(p.delta,p.previous,p.proposed),p.action==='update'||p.action==='restore') : ''}
 ${p.proposed.matrix ? fold('이 변경을 적용한 뒤 호환성',matrix(p.proposed.matrix)) : ''}
 ${hint('권한 선언을 확인하세요. 연결해도 도구 실행 권한은 부여되지 않습니다.')}
 <div class="sk-versions">${comparison('현재', p.previous)}${comparison('변경 후', p.proposed)}</div>
 <h4>영향받는 역할과 기본 설정 · ${p.impact.length}</h4>
 ${p.impact.length ? p.impact.map((i) => `<div class="sk-impact"><span>${e(i.kind)} · ${e(i.subject)}</span><b>${e(i.role)}${i.provider?' · '+e(model(i.provider)):''}</b><small>${e(i.state)}</small></div>`).join('') : hint('연결된 실행, 저장한 흐름 또는 기본 설정이 없습니다.')}
 ${hint('실행 중인 모델이 이미 받은 버전은 바뀌지 않습니다. 지문이 달라진 후속 전송은 보류되며 자동화는 다시 승인해야 할 수 있습니다. 봇에 복사한 스킬은 따로 관리합니다.')}
 ${
   conflict
     ? `<div class="sk-alert"><h4>동명 충돌 · ${p.conflicts.length}개</h4>
 ${p.conflicts.map((c) => `<p>${e(c.source)} · <code>${e(c.id)}</code></p>`).join('')}
 <label class="sk-check"><input name="conflict" type="checkbox" required>기존 정의를 보존하고 ID로 구분하겠습니다.</label></div>`
     : ''
 }
 <label class="sk-check"><input name="consent" type="checkbox" required>출처, 변경할 연결과 복원 지점을 확인했습니다.</label>
 <div class="sk-actions">${act('confirm', names[p.action] + ' 확인', 'tick', 'primary')}</div></article>`
}

function choices(data, tab) {
  return tab === 'native' ? data.available : data.managed.filter((r) => r.removed === (tab === 'removed'))
}
function picker(data, tab, selected, search) {
  const matches = choices(data, tab).filter((r) =>
    ((r.info ?? r).name + ' ' + r.source).toLowerCase().includes(search.trim().toLowerCase()),
  )
  return (
    matches
      .map((r) => {
        const info = r.info ?? r
        const detail = r.info
          ? status(r)
          : info.compatibility === 'blocked'
            ? '확인 필요'
            : r.duplicate
              ? '동명'
              : r.provider
        return `<button type="button" data-act="skills" data-skill="pick" data-value="${e(r.id)}" aria-current="${selected === r.id}">
   <b>${e(info.name)}</b><small>${e(info.version)} · ${e(detail)}</small></button>`
      })
      .join('') ||
    hint(
      search
        ? '검색 결과가 없습니다.'
        : tab === 'managed'
          ? '발견한 스킬을 선택하거나 새 폴더에서 설치하세요.'
          : '표시할 스킬이 없습니다.',
    )
  )
}
export function skillPanel({ modal, dialog, post, write, folders, toast }) {
  let root,
    data,
    selected,
    tab,
    draft,
    confirmed,
    search = ''
  const find = (q) => root.querySelector(q)
  function selectedRow() {
    if (!selected) return
    if (tab === 'native') {
      const info = data.available.find((i) => i.id === selected)
      return info && { id: info.id, source: info.source, info, matrix:info.matrix }
    }
    return data.managed.find((i) => i.id === selected)
  }
  function draw(reset = true) {
    if (reset) selected = choices(data, tab)[0]?.id
    const row = selectedRow()
    const tabs = Object.entries({ managed: '관리 중', native: '발견', removed: '제거됨' })
      .map(
        ([key, title]) =>
          `<button type="button" class="tiny plain" data-act="skills" data-skill="tab" data-value="${key}" aria-pressed="${tab === key}">${title} ${choices(data, key).length}</button>`,
      )
      .join('')
    find('#sk-content').innerHTML = `<details id="sk-roots"><summary>추가 스킬 검색 폴더 · ${data.roots?.items.length??0}</summary>
    ${hint('이 프로젝트에서만 바로 아래 하위 폴더의 SKILL.md를 탐색합니다. 도구 실행과 설치 권한은 추가되지 않습니다. 경로를 해제해도 따로 설치한 관리본은 유지합니다.')}
    ${(data.roots?.items??[]).map(item=>`<p><code>${e(item.id)}</code> · ${e(item.path)} ${act('root-remove','검색 해제','','tiny',item.path)}</p>`).join('')}
    <label>검색을 허용할 폴더<input name="root-path" autocomplete="off" placeholder="스킬 모음 폴더의 절대 경로"></label>
    ${act('root-add','등록 검토','plus','tiny')}<div id="sk-root-review"></div></details>
    <div class="sk-grid"><aside><nav aria-label="스킬 상태">${tabs}</nav>
    <label><span class="sr">스킬 검색</span><input name="filter" value="${e(search)}" placeholder="이름 또는 출처 검색"></label>
    <div class="sk-list">${picker(data, tab, selected, search)}</div>
    ${data.warnings.length ? fold('확인 필요 · ' + data.warnings.length, code(data.warnings.join('\n'))) : ''}</aside>
    <div class="sk-body">
      ${
        row || tab === 'new'
          ? inspect(row, data.providers, tab === 'new' || tab === 'native') + peers(row,data)
          : `<div class="sk-start">${icon('layers', 32)}<h3>스킬을 선택하세요</h3>
      ${hint('작업 폴더마다 연결과 버전을 별도로 저장합니다.')}
      ${act('new', '폴더에서 설치', 'plus', 'primary')}</div>`
      }
    </div></div>`
    find('.sk-list [aria-current="true"]')?.scrollIntoView({ block: 'nearest' })
    if (tab === 'new') find('[name="source"]')?.focus()
  }
  async function load(pick) {
    const dir = find('[name="dir"]').value.trim()
    if (!dir) throw Error('먼저 작업 폴더를 입력하세요.')
    const current = await post('/skills/scan', { dir })
    if (find('[name="dir"]').value.trim() !== dir) return
    data = current
    draft = confirmed = undefined
    search = ''
    find('[name="dir"]').value = data.dir
    tab = data.managed.find((r) => r.id === pick)?.removed
      ? 'removed'
      : data.managed.some((r) => !r.removed)
        ? 'managed'
        : 'native'
    selected = pick
    draw(!pick)
  }
  async function open() {
    const paths = [...new Set(folders())]
    dialog(
      '스킬 관리',
      `<form id="skills-panel" autocomplete="off">
    <div class="sk-tools">
      <label><span>작업 폴더</span><input name="dir" value="${e(paths[0])}" list="sk-folders" required placeholder="프로젝트의 절대 경로" spellcheck="false"></label>
      <datalist id="sk-folders">${paths.map((p) => `<option value="${e(p)}"></option>`).join('')}</datalist>
      ${act('scan', '다시 검색', 'refresh')}${act('new', '스킬 설치', 'plus', 'primary')}</div>
    <div id="sk-content">${hint(paths[0] ? '프로젝트와 설치된 스킬을 읽는 중입니다.' : '작업 폴더를 입력한 뒤 다시 검색을 누르세요.')}</div>
   </form>`,
    )
    root = modal.querySelector('#skills-panel')
    root.onsubmit = (event) => event.preventDefault()
    root.oninput = (event) => {
      const field = event.target
      if (field.name==='model-filter') {
        const target=field.value.trim()
        const rows=selectedRow()?.matrix??[]
        const visible=rows.filter(x=>!target || !x.allowedModels.length || x.allowedModels.includes(target))
        find('.sk-matrix').innerHTML=matrix(visible) || hint('모델 선언에 맞는 제공자가 없습니다.','ask')
      }
      if (field.name === 'filter') {
        search = field.value
        find('.sk-list').innerHTML = picker(data, tab, selected, search)
      }
      if (field.name === 'dir') {
        data = draft = confirmed = undefined
        find('#sk-content').innerHTML = hint('작업 폴더를 다시 검색하세요.')
      }
    }
    modal.addEventListener(
      'close',
      () => {
        data = selected = tab = draft = confirmed = root = undefined
        search = ''
      },
      { once: true },
    )
    if (paths[0]) await load()
  }
  async function perform(el) {
    const { skill: action, value } = el.dataset
    if (!action) return open()
    if (action === 'scan') return load()
    if (!data) await load()
    if (!data) return
    if(action==='root-add'||action==='root-remove') {
      const settings={dir:data.dir,action:action==='root-add'?'add':'remove',
        path:action==='root-add'?find('[name="root-path"]').value.trim():value}
      const base=data
      const proposal=await post('/skills/roots',settings)
      if(base!==data||!root)return
      const review=find('#sk-root-review')
      if(!review)return
      review.innerHTML=code(settings.path)+hint(settings.action==='add'?'해당 폴더를 읽기 전용 검색 범위로 추가합니다.':'이 검색 경로에서 새 정의를 불러오지 않습니다.')+
        '<button type="button" class="primary">이 경로로 확정</button>'
      const save=review.querySelector('button')
      save.onclick=async()=>{
        if(base!==data)return
        save.disabled=true
        try{
          await write('/skills/roots',{...settings,confirm:proposal.fingerprint})
          if(base!==data||!root)return
          await load()
          find('#sk-roots').open=true
          toast('스킬 검색 경로를 갱신했습니다.')
        }catch(error){
          save.disabled=false
          toast(errors[error.message]??error.message)
        }
      }
      return
    }
    if (action === 'new') {
      tab = 'new'
      selected = undefined
      draw(false)
      return
    }
    if (action === 'tab') {
      tab = value
      search = ''
      draw()
      return
    }
    if (action === 'peer') {
      tab=data.available.some(item=>item.id===value)?'native':'managed'
      selected=value
      search=''
      draw(false)
      return
    }
    if (action === 'pick') {
      selected = value
      draw(false)
      return
    }
    if (action === 'back') {
      find('.sk-review').remove()
      find('.sk-grid').hidden = false
      draft = confirmed = undefined
      return
    }
    if (action === 'confirm') {
      if (!root.reportValidity() || !confirmed) return
      const endpoint = draft.sourceId
        ? '/skills/' + draft.sourceId + '/link'
        : draft.action === 'link'
          ? '/skills/' + draft.id + '/link'
          : '/skills/confirm'
      const result = await write(endpoint, {
        change: draft,
        consentHash: confirmed.consentHash,
        confirmed: true,
        acceptConflict: !!find('[name="conflict"]')?.checked,
      })
      toast(names[draft.action] + ' 완료 · r' + result.revision)
      await load(result.id)
      return
    }
    const row = selectedRow()
    const change = { dir: data.dir, action }
    if (action === 'install') {
      if (row) change.sourceId = row.id
      else {
        if (!root.reportValidity()) return
        change.source = find('[name="source"]').value.trim()
      }
    } else Object.assign(change, { id: row.id, revision: row.revision })
    if (['install', 'link', 'update'].includes(action)) change.links = selectedLinks(new FormData(root))
    if (action === 'disconnect') change.provider = value
    if (action === 'update' && row.sourceUpdate?.hash) change.sourceHash=row.sourceUpdate.hash
    if (action === 'restore') change.target = Number(value)
    const base = data
    const proposal = await post('/skills/preview', change)
    if (base !== data) return
    draft = change
    confirmed = proposal
    find('.sk-grid').hidden = true
    find('#sk-content').insertAdjacentHTML('beforeend', review(proposal))
    find('.sk-review').querySelector('button')?.focus({ preventScroll: true })
  }
  return async (el) => {
    try {
      await perform(el)
    } catch (error) {
      throw Error(errors[error.message] ?? error.message)
    }
  }
}

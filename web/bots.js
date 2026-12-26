import { e, clock, errorText, opt, providers } from './ui.js'
import * as view from './bot-views.js'
import {roadmap,goalForm} from './bot-roadmap.js'
import { rules, ruleForm, ruleInput, reviewRule } from './bot-rules.js'

const safeId = encodeURIComponent
const read = (form, key) => String(form.get(key) ?? '').trim()
export function identity(data) {
  const provider = data.get('provider')
  const model = read(data, 'model') || undefined
  if (!view.local(provider)) throw Error('LOCAL_INFERENCE_REQUIRED')
  if (!model) throw Error('MODEL_REQUIRED')
  return { name: read(data, 'name'), slug: read(data, 'slug'), dir: read(data, 'dir'), provider, model }
}
export function profileInput(data, skills, b) {
  const localOnly = !!b?.localOnly || data.has('localOnly')
  return {
    ...identity(data),
    localOnly,
    shared: !localOnly && data.has('shared'),
    mode: data.get('mode'),
    role: data.get('role'),
    memory: data.get('memory'),
    skills,
    ...(b ? { version: b.version, filesVersion: b.files.version } : {}),
  }
}
export function taskInput(data, askModel) {
  const task = { title: read(data, 'title'), text: read(data, 'text'), criteria: read(data, 'criteria') }
  if (askModel) return { ...task, askModel: true }
  const choices = read(data, 'choices')
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter(Boolean)
  const question = read(data, 'question') || undefined
  const blocked=read(data,'blocked')
  const impacts=read(data,'impacts').split(/\r?\n/).map(x=>x.trim()).filter(Boolean)
  if((blocked||impacts.length)&&(!question||!blocked||choices.length!==impacts.length||impacts.some(x=>x.length>256)))
    throw Error('질문과 차단 이유를 적고 추천 답변마다 예상 영향을 한 줄씩 256자 안으로 적어 주세요.')
  if (choices.length && !question) throw Error('추천 답변을 사용하려면 질문을 입력하세요.')
  if (choices.length > 8 || choices.some((t) => t.length > 256))
    throw Error('추천 답변은 각각 256자까지 최대 8개입니다.')
  return {
    ...task,
    question,
    choices: choices.length ? choices : undefined,
    ...(blocked?{guidance:{blocked,impacts}}:{}),
    ruleId: data.get('ruleId') || undefined,
  }
}
function syncKind(form) {
  const kind = form.elements.kind.value
  for (const field of form.querySelectorAll('[data-kinds]')) {
    field.hidden = !field.dataset.kinds.split(' ').includes(kind)
    for (const el of field.querySelectorAll('input,select')) el.disabled = field.hidden
  }
}
function skillsFrom(form) {
  const field = (row, name) => row.querySelector('[name="' + name + '"]')
  return Array.from(form.querySelectorAll('.bt-skill'), (row) => ({
    name: field(row, 'skillName').value.trim(),
    text: field(row, 'skillText').value,
    enabled: field(row, 'enabled').checked,
    source: field(row, 'source')?.value,
  }))
}
// Suggest only disjoint edits. Keep overlapping replacements for the owner
// to resolve, without injecting conflict markers into persistent memory.
function memorySuggestion(base, current, proposed) {
  if (base===current || proposed===current) return {text:proposed}
  if (base===proposed) return {text:current}
  const original=base.split('\n')
  const change=value=>{
    const lines=value.split('\n')
    let start=0,end=original.length,stop=lines.length
    while(start<end && start<stop && lines[start]===original[start])start++
    while(start<end && start<stop && lines[stop-1]===original[end-1]){stop--;end--}
    return {start,end,lines:lines.slice(start,stop)}
  }
  const [first,last]=[change(current),change(proposed)].sort((a,b)=>a.start-b.start)
  if(first.end>last.start || first.start===last.start)return {text:current,overlap:true}
  for(const c of [last,first])original.splice(c.start,c.end-c.start,...c.lines)
  const text=original.join('\n')
  return text.length<=8192 ? {text} : {text:current,overlap:true}
}
export function botPanel({ modal, dialog, get, post, write, folders, openRun }) {
  let root,
    bots = [],
    bot,
    page,
    filter,
    edit,
    webhook,
    preview,
    imports,
    installed,
    selection,
    confirm,
    remember
  let revision = 0,
    polling = false
  const find = (q) => root.querySelector(q)
  const path = () => '/bots/' + safeId(bot.id)
  const form = () => find('form')
  const controls = () => form().elements
  const validated = () => {
    if (!form().reportValidity()) return
    return new FormData(form())
  }
  function status(message) {
    const target = modal.querySelector('#bt-feedback')
    if (target) target.textContent = message
  }
  function display(next, body) {
    page = next
    preview = imports = installed = undefined
    const current = ['new', 'import'].includes(page) ? undefined : bot
    root.innerHTML =
      view.sidebar(bots, current?.id, page) +
      `<div class="bt-main">${view.header(current, page)}<div class="bt-body bt-stack">${body}</div></div>`
    find('[aria-current="true"][data-bot="pick"]')?.scrollIntoView({ block: 'nearest' })
    if (find('[name="kind"]')) syncKind(form())
    if (find('[name="provider"]')) syncProvider()
  }
  function show(next) {
    if (!bot && !['new', 'import'].includes(next)) next = 'new'
    if (next === 'home') display(next, view.home(bot, filter))
    if (next === 'goals') display(next,roadmap(bot,filter))
    if (next === 'rules') display(next, rules(bot))
    if (next === 'files') display(next, view.files(bot))
    if (next === 'settings' || next === 'new' || next === 'import')
      display(next, view.profile(next === 'settings' ? bot : null, folders(), next === 'import'))
    if (next === 'task' || next === 'chat') display(next, view.task(bot, next === 'chat'))
  }
  async function load(next, id = bot?.id) {
    const data = await get('/bots')
    bots = data.bots
    webhook = data.webhook
    const target = bots.find((b) => b.id === id) ?? bots.find((b) => b.pending) ?? bots[0]
    bot = target ? await get('/bots/' + safeId(target.id)) : undefined
    remember = bot?.id
    filter = ''
    show(next)
  }
  // Do not replace an answer that is being composed or an open review.
  async function poll() {
    if (
      polling ||
      document.hidden ||
      document.body.hasAttribute('aria-busy') ||
      !bot ||
      !['home', 'rules','goals'].includes(page) ||
      find('[name="answer"]:focus') ||
      [...root.querySelectorAll('[name="answer"]')].some((t) => t.value.trim())
    )
      return
    const mine = revision
    polling = true
    try {
      const [data, current] = await Promise.all([get('/bots'), get(path())])
      if (mine !== revision || !modal.open || find('[name="answer"]:focus')) return
      if (JSON.stringify([bots, bot]) === JSON.stringify([data.bots, current])) return
      const y = find('.bt-body').scrollTop
      const open = new Set([...root.querySelectorAll('details[open]')].map((d) => d.firstChild.textContent))
      bot = current
      bots = data.bots
      webhook = data.webhook
      show(page)
      for (const d of root.querySelectorAll('details')) if (open.has(d.firstChild.textContent)) d.open = true
      find('.bt-body').scrollTop = y
    } catch (err) {
      if (mine === revision && modal.open) status('최신 상태 확인 실패 · ' + errorText(err.message))
    } finally {
      polling = false
    }
  }
  function syncProvider(clear = false) {
    const fields = controls()
    const only = fields.localOnly?.checked
    if (fields.shared) {
      fields.shared.disabled = !!only
      if (only) fields.shared.checked = false
    }
    if (clear) {
      if (fields.model.dataset.provider !== fields.provider.value) fields.model.value = ''
      clearProbe()
    }
    fields.model.dataset.provider = fields.provider.value
  }
  function clearProbe() {
    find('#bt-models').replaceChildren()
    find('#bt-probe').replaceChildren()
    find('#bt-installed')?.replaceChildren()
    installed = undefined
  }
  function input(event) {
    revision++
    const el = event.target
    if (el.name === 'switchBot') {
      const target = [...root.querySelectorAll('[data-bot="pick"]')].find((x) => x.dataset.key === el.value)
      target?.click()
      return
    }
    if (el.name === 'provider' || el.name === 'localOnly') syncProvider(true)
    if (el.name === 'dir') clearProbe()
    if (el.name === 'from') {
      imports = undefined
      find('#bt-import').replaceChildren()
    }
    if (page === 'rule' && !el.closest('#bt-preview')) {
      preview = undefined
      find('#bt-preview').replaceChildren()
      if (el.name === 'minutes') el.dataset.changed = '1'
      if (el.name === 'kind') {
        const minutes = controls().minutes
        if (!edit && !minutes.dataset.changed) minutes.value = el.value === 'event' ? 15 : 240
        syncKind(form())
      }
      if (el.name === 'flowId') {
        const version = controls().version
        version.value = version.max = el.selectedOptions[0].dataset.version
      }
    }
  }
  async function open(target, itemId, version) {
    dialog('개인 봇', '<div id="bot-panel"></div>')
    root = modal.querySelector('#bot-panel')
    modal
      .querySelector('.modal-foot')
      .insertAdjacentHTML('afterbegin', '<span id="bt-feedback" role="status"></span>')
    root.oninput = input
    root.onsubmit = (event) => event.preventDefault()
    const timer = setInterval(poll, 2200)
    modal.addEventListener(
      'close',
      () => {
        clearInterval(timer)
        revision++
        root = bot = confirm = selection = preview = installed = imports = edit = undefined
        bots = []
      },
      { once: true },
    )
    await load('home', target ?? remember)
    if (itemId && root && modal.open) {
      const linked = bot?.id === target && bot.items.find(i => i.id === itemId)
      if (!linked || linked.status !== 'needs_response' || String(linked.version) !== version)
        return status('업무 상태가 바뀌었습니다. 현재 봇과 새 질문을 다시 확인하세요.')
      const card = [...root.querySelectorAll('[data-inbox-item]')].find(x=>x.dataset.inboxItem===itemId)
      card?.focus()
      card?.scrollIntoView({block:'center'})
    }
  }
  async function save(endpoint, body, next = 'home', message = '저장했습니다.') {
    const result = await write(endpoint, body)
    await load(next, endpoint === '/bots' || endpoint === '/bots/import' ? result.id : bot.id)
    status(message)
  }
  function review(title, content, submit, back = page) {
    confirm = submit
    display('confirm', view.form(view.heading(title) + content, 'confirm', title, back, 'tick'))
  }
  function addSkill(skill) {
    if (root.querySelectorAll('.bt-skill').length >= 12) throw Error('스킬은 최대 12개입니다.')
    const list = find('#bt-skills')
    list.insertAdjacentHTML('beforeend', view.skillEditor(skill))
    list.lastElementChild.querySelector('input').focus()
  }
  async function settingsAction(action, key, el) {
    const f = controls()
    switch (action) {
      case 'probe': {
        if (!f.dir.reportValidity() || !f.provider.reportValidity() || !view.local(f.provider.value)) return
        const mine = revision
        const result = await post('/providers/probe', {
          dir: f.dir.value.trim(),
          provider: f.provider.value,
          localOnly: true,
        })
        if (mine !== revision) return
        const profile = result.profiles.find((p) => p.provider === f.provider.value)
        const models = profile?.localOnlyVerified
          ? (profile.verifiedModels ?? []).filter((m) => !profile.researchModels?.includes(m))
          : []
        find('#bt-models').innerHTML = models.map((m) => opt(m, m)).join('')
        const ready = profile?.available && models.includes(f.model.value.trim())
        find('#bt-probe').innerHTML = view.note(
          [
            result.project?.root,
            providers[f.provider.value],
            ready
              ? '모델 파일과 로컬 실행 확인'
              : profile?.researchModels?.includes(f.model.value.trim())
                ? errorText('RESEARCH_MODEL_RESTRICTED')
                : models.length
                  ? '설치된 모델 ID를 목록에서 직접 선택하세요.'
                  : '로컬 모델과 클라우드 연결 차단 설정을 확인하세요.',
            ...(profile?.reasons?.map(errorText) ?? []),
          ]
            .filter(Boolean)
            .join(' · '),
          ready ? 'ok' : 'ask',
        )
        return
      }
      case 'installed': {
        if (!f.dir.reportValidity() || !f.provider.reportValidity() || !view.local(f.provider.value)) return
        const mine = revision
        const data = await post('/bots/skills/preview', {
          dir: f.dir.value.trim(),
          provider: f.provider.value,
        })
        if (mine !== revision) return
        installed = data.skills
        find('#bt-installed').innerHTML = view.skillShelf(installed)
        return
      }
      case 'add-skill':
        return addSkill()
      case 'copy-skill':
        return addSkill({ ...installed[key], enabled: false })
      case 'remove-skill':
        return el.closest('.bt-skill').remove()
      case 'inspect-import': {
        if (!f.from.reportValidity()) return
        const mine = revision
        const dir = f.from.value.trim()
        const p = await post('/bots/import/preview', { dir })
        if (mine !== revision) return
        imports = { ...p, dir }
        find('#bt-import').innerHTML = view.importView(p)
        return
      }
      case 'save-import': {
        const data = validated()
        if (!data) return
        const selected = data.getAll('selected')
        if (!imports || imports.dir !== read(data, 'from') || !selected.length)
          throw Error('가져올 항목을 먼저 검토하고 선택하세요.')
        return save('/bots/import', {
          ...identity(data),
          from: imports.dir,
          digest: imports.digest,
          selected,
        })
      }
      case 'save': {
        const data = validated()
        if (!data) return
        const updating = page === 'settings'
        return save(
          updating ? path() + '/update' : '/bots',
          profileInput(data, skillsFrom(form()), updating ? bot : null),
        )
      }
    }
  }

  async function ruleAction(action, key, el) {
    const r = bot.rules.find((r) => r.id === key)
    const endpoint = '/bot-automations/' + safeId(key)
    switch (action) {
      case 'add-rule':
      case 'edit-rule': {
        const { flows } = await get('/flows')
        edit = r
        return display('rule', ruleForm(bot, flows, r, webhook))
      }
      case 'preview-rule': {
        const data = validated()
        if (!data) return
        const config = ruleInput(data)
        const mine = revision
        const result = await post(path() + '/automations/preview', { config })
        if (mine !== revision) throw Error('입력이 변경되었습니다. 다시 검토하세요.')
        preview = { config, consentHash: result.consentHash }
        find('#bt-preview').innerHTML = reviewRule(bot, config, result)
        find('#bt-preview').scrollIntoView({ block: 'start' })
        return
      }
      case 'save-rule': {
        const data = validated()
        if (!data) return
        const config = ruleInput(data)
        if (!preview || JSON.stringify(config) !== JSON.stringify(preview.config))
          throw Error('입력이 변경되었습니다. 다시 검토하세요.')
        if (!data.has('consent') || (['tests', 'failed_tests','registered'].includes(config.precheck) && !data.has('allowTests')))
          throw Error('자동 실행과 전송 범위를 확인하세요.')
        return save(
          path() + '/automations',
          { ...preview, allowFutureSend: true, ruleId: edit?.id, version: edit?.version },
          'rules',
          '승인한 자동화를 켰습니다.',
        )
      }
      case 'toggle':
        return save(
          endpoint + '/toggle',
          { version: r.version, enabled: !r.enabled },
          'rules',
          r.enabled ? '자동화를 껐습니다.' : '자동화를 켰습니다.',
        )
      case 'run':
        return review(
          '지금 실행',
          view.note(r.name) +
            '<p>현재 조건을 새로 확인합니다. 모델 호출과 승인한 사전 검사가 실행될 수 있습니다.</p>',
          () =>
            save(endpoint + '/run', { version: r.version, botId: bot.id }, 'rules', '실행을 요청했습니다.'),
        )
      case 'replay': {
        const log = r.logs.find((l) => l.id === el.dataset.log && l.replayable)
        if (!log) throw Error('현재 다시 실행할 수 없는 회차입니다.')
        return review(
          '이 이벤트 다시 실행',
          view.note(r.name + ' · ' + clock(log.at) + ' · ' + log.id) +
            (log.event
              ? `<pre>${e([log.event.repo, log.event.id, log.event.url, log.event.body].join('\n'))}</pre>`
              : '') +
            view.check('replay', '원래 회차와 별도로 이 이벤트를 한 번 더 실행합니다.', false, 'required'),
          () =>
            save(
              endpoint + '/replay',
              { botId: bot.id, version: r.version, eventId: log.id, confirmed: true },
              'rules',
              '재실행을 요청했습니다.',
            ),
        )
      }
    }
  }
  return async function action(el) {
    revision++
    const { bot: action, key } = el.dataset
    if (!action) return open(el.dataset.botId, el.dataset.item, el.dataset.version)
    status('')
    const item = bot?.items.find((i) => i.id === key)
    const target = item && { itemId: item.id, version: item.version }
    const files = bot?.files
    const filesVersion = files?.version
    const card = el.closest('.bt-item')
    switch (action) {
      case 'pick':
        return load('home', key)
      case 'refresh':
        return load(['home', 'files', 'rules', 'settings','goals'].includes(page) ? page : 'home')
      case 'new':
      case 'import':
      case 'settings':
      case 'home':
      case 'goals':
      case 'rules':
      case 'files':
      case 'chat':
      case 'task':
        filter = ''
        return show(action)
      case 'goal-filter':
        filter=key
        return show('goals')
      case 'goal-new':
      case 'goal-add':
      case 'goal-assign': {
        const goal=bot.roadmap.goals.find(g=>g.id===key)
        return display('goal-edit',goalForm(bot,goal,goal?.steps.find(s=>s.id===el.dataset.step)))
      }
      case 'goal-save': {
        const data=validated()
        if(!data)return
        const goal=read(data,'goal')||undefined,ruleId=read(data,'ruleId')||undefined
        const step=read(data,'step')||undefined
        if(step&&!data.has('ruleId'))return status('담당을 선택하세요.')
        return save(path()+'/roadmap',{revision:bot.roadmap.revision,generation:bot.generation,action:step?'assign':goal?'add':'new',
          title:read(data,'title')||undefined,goal,step,criteria:read(data,'criteria')||undefined,due:read(data,'due')||undefined,
          ruleId,ruleVersion:bot.rules.find(r=>r.id===ruleId)?.version},'goals')
      }
      case 'goal-up':
      case 'goal-down':
      case 'goal-remove':
      case 'goal-archive':
      case 'goal-restore':
      case 'goal-retry':
      case 'goal-reconfirm':
      case 'goal-dispatch': {
        const goal=bot.roadmap.goals.find(g=>g.id===key)
        const step=goal.steps.find(v=>v.id===el.dataset.step)
        const data={revision:bot.roadmap.revision,generation:bot.generation,action:action.slice(5),goal:key,step:step?.id,ruleVersion:step?.ruleVersion}
        const commit=()=>save(path()+'/roadmap',data,'goals')
        if(action==='goal-reconfirm')
          return review('현재 설정으로 이어가기',view.note(goal.title+' · '+goal.criteria)+
            view.note(bot.name+' · '+bot.provider+' · '+bot.model)+view.note(bot.dir)+
            view.note('기존 이력은 유지됩니다. 버전이 바뀐 규칙은 담당 변경에서 직접 다시 지정하세요.','ask'),commit,'goals')
        if(action==='goal-dispatch'){
          const r=bot.rules.find(r=>r.id===step.ruleId)
          return review('다음 작업 배정',view.note(goal.title+' · '+goal.criteria)+'<b>'+e(step.title)+'</b>'+
            view.note(r?r.name+' · v'+r.version+' · 승인한 흐름과 사전 검사를 실행합니다.':'로컬 봇에 목표와 완료 조건을 전달합니다.')+
            view.note('배정된 업무는 봇의 기존 공유 및 기억 정책을 따릅니다. 새 호출이 발생할 수 있습니다.','ask'),commit,'goals')
        }
        if(action==='goal-remove'||action==='goal-retry')
          return review(action==='goal-remove'?'대기 작업 삭제':'보류한 작업 다시 준비',view.note(step.title),commit,'goals')
        return commit()
      }
      case 'filter':
        filter = filter === key ? '' : key
        return show('home')
      case 'confirm':
        if (form().reportValidity()) return confirm()
        return
      case 'open-run':
        return openRun(key)
      case 'pause':
        return review(
          '봇 중지',
          view.note('새 배정과 후속 동작을 중지합니다. 규칙별 켜짐 상태는 유지됩니다.') +
            view.check('cancelRuns', '진행 중인 연결 실행도 함께 취소') +
            view.note('이미 확정된 파일 작업은 별도로 복구 상태를 확인하세요.'),
          () =>
            save(
              path() + '/pause',
              { version: bot.version, cancelRuns: controls().cancelRuns.checked },
              'home',
              '봇을 중지했습니다.',
            ),
          'home',
        )
      case 'resume':
        return review(
          '봇 재개',
          view.note('기존 활성 규칙만 다음 일정부터 실행합니다. 중지 기간의 회차는 건너뜁니다.'),
          () => save(path() + '/resume', { version: bot.version }, 'home', '봇을 재개했습니다.'),
          'home',
        )
      case 'ask':
      case 'add-item': {
        const data = validated()
        if (!data) return
        return save(path() + '/items', taskInput(data, action === 'ask'))
      }
      case 'choice': {
        const input = card.querySelector('[name="answer"]')
        input.value = item.question.choices[el.dataset.index]
        input.focus()
        return
      }
      case 'reply': {
        const answer = card.querySelector('[name="answer"]').value.trim()
        if (!answer) throw Error('답변을 입력하세요.')
        return save(
          path() + '/reply',
          { ...target, answer },
          'home',
          '답변을 보류 중입니다. 10초 안에 철회할 수 있습니다.',
        )
      }
      case 'retract':
        return save(
          path() + '/retract',
          { ...target, decisionId: item.question.decisionId },
          'home',
          '답변을 철회했습니다.',
        )
      case 'complete':
        return review('완료 처리', view.note(item.proposal
          ? '제안을 저장하지 않고 닫습니다. 이번 제안에 포함된 대화는 다음 정리에서 건너뜁니다.'
          : item.title + ' · 응답함에서 이 업무를 닫습니다.'), () =>
          save(path() + '/complete', target),
        )
      case 'accept': {
        if(files.conflicts?.length) {
          show('files')
          return status('외부 편집을 먼저 검토하고 반영한 뒤 응답함에서 제안을 다시 여세요.')
        }
        const mine=revision
        const endpoint=path()+'/memory/'
        const context={...target,filesVersion}
        const data=await post(endpoint+'preview',context)
        if(mine!==revision)return
        const suggestion=memorySuggestion(data.base,data.current,item.proposal)
        const old=item.filesVersion!==filesVersion || item.reason==='BOT_FILES_STALE'
        const refresh=async(memory,err)=>{
          if(!String(err.message).includes('BOT_FILES_STALE'))throw err
          const turn=revision
          const updated=await get(path())
          if(turn!==revision)return
          const active=updated.items.find(i=>i.id===item.id&&i.version===item.version&&i.proposal)
          if(!active || updated.files.conflicts?.length)throw err
          const latest=updated.files.version
          const compare=await post(endpoint+'preview',{...target,filesVersion:latest})
          if(turn!==revision)return
          const changed=memorySuggestion(data.current,compare.current,memory)
          bot=updated
          context.filesVersion=latest
          Object.assign(data,compare)
          suggestion.overlap=changed.overlap
          editMemory(changed.overlap?memory:changed.text)
          status('검토 중 최신 기억이 바뀌었습니다. 편집 중이던 내용과 새 기억을 다시 비교한 뒤 승인하세요.')
        }
        const editMemory=draft=>review('병합 결과 검토',
          view.note(item.text+' · 원본 대화 '+(item.conversationIds?.length||0)+'건')+
          (old || item.filesVersion!==context.filesVersion ? view.heading('제안 기준 v'+item.filesVersion)+`<pre>${e(data.base)}</pre>` : '')+
          view.heading('최신 기억 v'+context.filesVersion)+`<pre>${e(data.current)}</pre>`+
          view.heading('봇 제안')+`<pre>${e(item.proposal)}</pre>`+
          view.note(suggestion.overlap?'겹치는 부분이 있습니다. 최신 기억과 편집할 내용을 비교하고 직접 반영하세요.':
            '저장할 내용을 편집한 뒤 다음 화면에서 변경을 승인하세요.')+
          `<label>저장할 기억<textarea name="mergeMemory" rows="12" maxlength="8192">${e(draft)}</textarea></label>`,
          async()=>{
            const memory=controls().mergeMemory.value
            if(memory.length>8192)throw Error('기억은 8,192자 이내로 입력하세요.')
            const turn=revision
            let preview
            try { preview=await post(endpoint+'preview',{...context,memory}) }
            catch(err) { return refresh(memory,err) }
            if(turn!==revision)return
            review('검토한 기억 승인 및 저장',
              view.note('최신 v'+context.filesVersion+' 기준 · 원본 대화의 연결과 정리 출처를 보존합니다.')+
              `<pre>${e(preview.diff||'현재 기억과 같습니다.')}</pre>`+
              view.heading('최종 기억')+`<pre>${e(memory)}</pre>`+
              '<label><input type="checkbox" name="approveMemory" required>표시된 내용 전체를 장기 기억으로 저장하는 데 동의합니다.</label>'+
              '<button type="button" data-bot="edit-memory-again">다시 편집</button>',
              ()=>save(endpoint+'accept',{...target,merge:{filesVersion:context.filesVersion,memory,digest:preview.digest,approved:true}},'files')
                .catch(err=>refresh(memory,err)),
              'home')
            find('[data-bot="edit-memory-again"]').onclick=event=>{
              event.stopPropagation()
              editMemory(memory)
            }
          },'home')
        return editMemory(suggestion.text)
      }
      case 'adopt':
        return review(
          '외부 변경 반영',
          view.note(
            '비교한 파일로 역할, 기억과 스킬을 갱신하고 자동화를 끕니다. 스킬과 규칙을 다시 검토하고 활성화하세요.',
          ),
          () => save(path() + '/adopt', { filesVersion, digest: files.external.digest }, 'files'),
        )
      case 'read-day':
      case 'read-version': {
        const daily = action === 'read-day'
        const name = daily ? 'archivedDay' : 'archivedVersion'
        const input = find('[name="' + name + '"]')
        if (!input?.reportValidity()) return
        const mine = revision
        const query = daily ? { date: input.value } : { version: Number(input.value) }
        const record = await post(path() + '/files/record', query)
        if (mine !== revision) return
        files[name] = record
        show('files')
        find('[name="' + name + '"]').scrollIntoView({ block: 'center' })
        return
      }
      case 'undo-log': {
        const field = el.closest('details')?.querySelector('[name="logVersion"]')
        if (!field?.reportValidity()) return
        const record =
          files.archivedDay?.date === key ? files.archivedDay : files.logs.find((l) => l.date === key)
        const mine = revision
        const data = { date: key, version: record.version, targetVersion: Number(field.value) }
        const old = await post(path() + '/logs/preview', data)
        if (mine !== revision) return
        if (!old.diff) return status('현재와 같은 내용입니다.')
        return review(
          '날짜별 기록 복원',
          view.note(
            key +
              ' · v' +
              old.targetVersion +
              '의 기록을 새 버전으로 저장합니다. 대화와 장기 기억은 유지됩니다.',
          ) +
            view.heading('변경 내용') +
            `<pre>${e(old.diff)}</pre>` +
            view.heading('복원할 기록') +
            `<pre>${e(old.text)}</pre>`,
          () => save(path() + '/logs/restore', { ...data, digest: old.digest }, 'files'),
        )
      }
      case 'undo': {
        const history =
          files.archivedVersion?.version === Number(key)
            ? files.archivedVersion
            : files.history.find((h) => h.version === Number(key))
        return review(
          '이 기억으로 복원',
          view.note('v' + key + '의 장기 기억을 새 버전으로 저장합니다.') + `<pre>${e(history.memory)}</pre>`,
          () => save(path() + '/memory/undo', { filesVersion, targetVersion: history.version }, 'files'),
        )
      }
      case 'project': {
        const input = find('[name="selection"]')
        selection = input.value.slice(input.selectionStart, input.selectionEnd)
        if (!selection.trim() || selection.length > 2048 || !files.memory.includes(selection))
          throw Error('복사할 기억을 1~2,048자로 선택하세요.')
        return display('project', view.project(bot, selection))
      }
      case 'copy-project': {
        const data = validated()
        if (!data) return
        const roles = data.getAll('roles')
        if (!roles.length) throw Error('공유할 역할을 하나 이상 선택하세요.')
        return save(
          path() + '/memory/project',
          { filesVersion, text: selection, roles, days: Number(data.get('days')) },
          'files',
          '프로젝트 기억으로 복사했습니다.',
        )
      }
      default:
        if (['rules', 'rule'].includes(page)) return ruleAction(action, key, el)
        return settingsAction(action, key, el)
    }
  }
}

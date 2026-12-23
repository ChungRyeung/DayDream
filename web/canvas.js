import {
  memoryManager,
  questions,
  questionsMarkup,
  readAnswers,
  rerunSelection,
  replyBody,
  mayAnswer,
} from './canvas-advanced.js'
import {
  compatible,
  defaultTemplate,
  defaultOllamaModel,
  defaultInstruction,
  template,
  analyze,
  kinds,
  advancedKinds,
  validateShape,
} from './graph.js'
import {
  find,
  ofKind,
  isLocal,
  size,
  W,
  connect,
  endpoint,
  removeNode,
  switchMode,
  clearRedGreen,
  changeScope,
  changeWorkspace,
  rolesKO,
  copy,
  arrange,
  insert,
} from './canvas-model.js'
import { setupStage } from './canvas-stage.js'
import {
  cb,
  skeleton,
  top,
  toolbar,
  banner,
  palette,
  center,
  foot,
  tabs,
  details,
  modelControls,
  connectionReport,
  nodeIssues,
  library,
  templates,
  preview,
  help,
  changeSummary,
} from './canvas-view.js'
import { roleSkills } from './actions.js'
import { ttyPicker } from './tty-picker.js'
import { e, providers, fold, json, errorText, kv } from './ui.js'

// A connection check may start CLI processes. Probe each assigned provider once,
// and keep unrelated servers and paid profiles out of this workflow's check.
export async function probeAssignments(graph, post, all = false) {
  const active = new Set(graph.nodes.filter((n) => n.kind === 'Agent').map((n) => n.config.provider))
  const requested = ['codex', 'claude', 'gemini', 'ollama', 'lmstudio'].filter(
    (p) => (all || active.has(p)) && (!graph.localOnly || isLocal(p)),
  )
  const results = await Promise.all(
    requested.map((provider) => post('/providers/probe', { provider, localOnly: graph.localOnly })),
  )
  return results.flatMap(({ profiles }, i) => profiles.filter((p) => p.provider === requested[i]))
}

export function canvasEditor(root, app) {
  const { get, post, dialog, modal, toast, mutate } = app
  const $ = (q) => root.querySelector(q)
  root.innerHTML = skeleton()
  const s = {
    graph: null,
    run: null,
    record: null,
    dirty: false,
    selected: '',
    tab: 'node',
    panel: true,
    view: { x: 0, y: 0, z: 1 },
    undo: [],
    redo: [],
    profiles: [],
  }
  const catalog = [...kinds, ...advancedKinds]
  const manageMemory = memoryManager(s, app, commit)
  let defaults, place, lastEntry, previousDraft
  const undoLimit = 60
  const narrow = () => matchMedia('(max-width: 899px)').matches
  const isOpen = () => !root.hidden
  const editable = () => !s.run && isOpen()
  const closeMenu = () => {
    $('#cv-palette').hidden = true
  }
  const active = () => find(s.graph, s.selected)
  const isBusy = () => !!document.body.getAttribute('aria-busy')
  const set = (id, html) => {
    const target = $('#cv-' + id)
    if (target._cv !== html) {
      target.innerHTML = html
      target._cv = html
    }
  }
  const safe =
    (fn) =>
    (...args) => {
      try {
        return fn(...args)
      } catch (ex) {
        toast(errorText(ex.message))
      }
    }
  const ui = {
    select(id) {
      choose(id)
    },
    group(id) {
      if (!editable()) return
      const prior = s.group?.length ? s.group : s.selected && s.selected !== id ? [s.selected] : []
      const next = prior.includes(id) ? prior.filter((x) => x !== id) : [...prior, id]
      choose(next.at(-1) || id)
      s.group = next
      if (!next.length) s.selected = ''
      paint(true)
    },
    clear() {
      s.group = []
      s.pending = null
      s.edge = null
      s.selected = ''
      closeMenu()
      if (narrow()) s.panel = false
      paint()
    },
    chooseEdge(index) {
      s.edge = index
      s.pending = null
      paint()
    },
    move(id, p) {
      commit((g) => Object.assign(find(g, id), p), id)
    },
    connectPins: safe((a, b) =>
      link(a.side === 'outputs' ? a.ref : b.ref, a.side === 'inputs' ? a.ref : b.ref),
    ),
    pin: safe((data) => pin(data)),
    palette: (p) => showPalette(p),
    add: (kind, p) => add(kind, p),
  }
  const stage = setupStage(root, s, ui)
  function showPalette(at) {
    if (!editable()) return
    place = at || stage.atCenter()
    const menu = $('#cv-palette')
    menu.innerHTML = palette()
    menu.hidden = false
    $('#cv-search').focus()
  }
  function paint(keep = false) {
    if (!isOpen() || !s.graph) return
    const before = document.activeElement,
      ref = before && root.contains(before) ? { ...before.dataset } : null
    s.light = app.light()
    s.analysis = analyze(s.graph)
    s.group = s.group?.filter((id) => find(s.graph, id)) || []
    root.classList.toggle('cv-collapsed', !s.panel)
    root.classList.toggle('cv-running', !!s.run)
    set('head', top(s))
    set('toolbar', toolbar(s))
    set('center', center(s))
    set('banner', banner(s))
    set('foot', foot(s))
    set('tabs', tabs(s))
    const body = $('#cv-detail'),
      scroll = body.scrollTop
    set('detail', details(s))
    body.scrollTop = keep ? scroll : 0
    stage.paint()
    if (before && !before.isConnected && !modal.open && ref) {
      const match = before.id
        ? document.getElementById(before.id)
        : Object.keys(ref).length &&
          [...root.querySelectorAll('input,button,select,textarea')].find(
            (el) => el.tagName === before.tagName && JSON.stringify(el.dataset) === JSON.stringify(ref),
          )
      if (match) match.focus({ preventScroll: true })
    }
  }
  function choose(id, reveal = true) {
    if (!find(s.graph, id)) return
    s.selected = id
    s.group = []
    s.edge = null
    s.pending = null
    s.panel = true
    s.tab = 'node'
    closeMenu()
    paint()
    if (reveal) stage.reveal(active())
  }
  function selectedTab(tab) {
    s.tab = tab
    s.panel = true
    closeMenu()
    paint()
  }
  function clearPick() {
    s.pending = null
    s.edge = null
  }
  function changed() {
    s.dirty = JSON.stringify(s.graph) !== JSON.stringify(s.record?.graph ?? s.initial)
  }
  function commit(fn, id, keep = false) {
    if (!editable()) return
    const next = copy(s.graph)
    fn(next)
    if (JSON.stringify(next) === JSON.stringify(s.graph)) return
    if (next.nodes.length > 64 || next.edges.length > 256) {
      toast('노드는 최대 64개, 배선은 최대 256개입니다.')
      return
    }
    s.undo.push(s.graph)
    if (s.undo.length > undoLimit) s.undo.shift()
    s.redo = []
    s.last = s.graph
    s.graph = next
    if (id !== undefined) {
      s.selected = id
      s.tab = 'node'
    }
    clearPick()
    changed()
    closeMenu()
    paint(keep)
  }
  function travel(undo) {
    if (!editable()) return
    const source = undo ? s.undo : s.redo,
      target = undo ? s.redo : s.undo
    if (!source.length) return
    target.push(s.graph)
    s.last = s.graph
    s.graph = source.pop()
    if (s.last.localOnly !== s.graph.localOnly) s.profiles = []
    if (!active()) s.selected = ''
    clearPick()
    changed()
    closeMenu()
    paint()
  }
  function pin({ ref, side }) {
    if (!editable()) return
    if (s.pending?.side === side && s.pending.ref === ref) s.pending = null
    else if (s.pending && s.pending.side !== side) return ui.connectPins(s.pending, { ref, side })
    else s.pending = { ref, side, p: endpoint(s.graph, ref, side).p }
    s.edge = null
    paint(true)
  }
  function link(from, to) {
    if (!from || !to) throw Error('입력과 출력 포트를 선택하세요.')
    commit((g) => connect(g, from, to), undefined, true)
    toast(from + ' → ' + to + ' 연결됨')
  }
  function add(kind, at, origin) {
    if (!editable() || !catalog.includes(kind)) return
    const point = at || stage.atCenter()
    let name
    commit((g) => {
      name = insert(g, kind, point, origin).id
    })
    if (name) choose(name)
  }
  function duplicate() {
    const n = active()
    if (n) add(n.kind, { x: n.x + W / 2 + 50, y: n.y + size(n).h * 1.5 + 28 }, n)
  }
  function remove() {
    if (s.edge != null) commit((g) => g.edges.splice(s.edge, 1))
    else if (active()) commit((g) => removeNode(g, s.selected), '')
  }
  function load(graph, record = null, run = null) {
    if (!validateShape(graph)) throw Error('저장한 워크플로우의 형식을 확인하세요.')
    if (!run) previousDraft = null
    Object.assign(s, {
      graph: copy(graph),
      advanced: graph.nodes.some((n) => advancedKinds.includes(n.kind)),
      rerun: null,
      group: [],
      record,
      run,
      initial: graph,
      dirty: false,
      tab: run ? 'trace' : 'node',
      last: null,
      undo: [],
      redo: [],
      panel: !narrow(),
      selected: '',
      profiles: [],
    })
    clearPick()
    closeMenu()
    root.hidden = false
    document.body.classList.add('cv-open')
    sessionStorage.acCanvas = run ? 'run' : 'edit'
    sessionStorage.acCanvasId = record?.id || ''
    paint()
    stage.fitAll(true)
  }
  async function useTemplate(name) {
    const { dir, files, tests, goal } = name === 'empty' ? {} : await example()
    const g = template(name, {
      dir,
      files,
      tests,
      ...(['local-to-review', 'branch', 'retry', 'codex-ollama'].includes(name) ? {} : { goal }),
    })
    // Keep the template's lanes while shortening its wires on laptop screens.
    for (const n of g.nodes) {
      n.x = Math.round(((n.x - 36) * (W + 66)) / 335)
      if (n.id === 'review' && n.y > 430) n.y += 36
    }
    load(g)
    if (name === 'four-providers') toast('연결 확인 후 계획 노드에서 Ollama 모델을 선택하세요.')
    if (name === 'five-providers')
      toast('연결 확인 후 계획과 테스트 범위 리뷰 노드의 로컬 모델을 선택하세요.')
  }
  const example = async () => defaults ?? (defaults = await get('/ui/defaults'))
  async function open(run) {
    if (run?.input?.graph) {
      if (!s.run && s.graph) previousDraft = { ...s, view: copy(s.view) }
      load(run.input.graph, null, run)
    } else if (previousDraft && s.run) {
      Object.assign(s, previousDraft)
      previousDraft = null
      showDraft()
    } else if (s.graph && !s.run) showDraft()
    else {
      const id = sessionStorage.acCanvasId
      if (id) {
        try {
          const v = await get('/flows/' + id)
          load(v.graph, v)
          return
        } catch {
          toast('지난 흐름을 찾지 못해 예제를 열었습니다.')
        }
      }
      await useTemplate(defaultTemplate)
    }
  }
  function showDraft() {
    root.hidden = false
    document.body.classList.add('cv-open')
    sessionStorage.acCanvas = 'edit'
    sessionStorage.acCanvasId = s.record?.id || ''
    closeMenu()
    paint()
  }
  function exit(id) {
    root.hidden = true
    document.body.classList.remove('cv-open')
    sessionStorage.acCanvas = 'focus'
    app.focus(id)
  }
  function replace(fn) {
    if (
      s.dirty ||
      (s.run && previousDraft?.dirty && JSON.stringify(previousDraft.graph) !== JSON.stringify(s.graph))
    )
      dialog(
        '현재 초안 닫기',
        '<p>저장하지 않은 변경이 사라집니다. 유지하려면 취소 후 먼저 저장하세요.</p>',
        '초안 닫고 계속',
        async () => {
          await fn()
          modal.close()
        },
      )
    else return fn()
  }
  async function save(clone = false) {
    if (!editable()) return
    const draft = s.graph,
      graph = copy(draft)
    if (!validateShape(graph)) throw Error('그래프 형식과 실행 한도를 확인하세요.')
    if (clone) graph.name = graph.name.slice(0, 116) + ' 복사본'
    const value = await post('/flows', {
      graph,
      ...(!clone && s.record ? { id: s.record.id, expectedVersion: s.record.version } : {}),
    })
    s.record = value
    s.initial = value.graph
    if (s.graph === draft) s.graph = value.graph
    changed()
    sessionStorage.acCanvasId = value.id
    if (clone) {
      s.undo = []
      s.redo = []
      s.last = null
    }
    paint(true)
    toast(value.name + ' · v' + value.version + ' 저장됨')
  }
  async function reviewPlan(answers) {
    if (!s.analysis.allowed) {
      selectedTab('plan')
      toast('배선과 필수 입력을 확인하세요.')
      return
    }
    if (s.rerun?.from.some((id) => !find(s.graph, id))) return rerunSelection(s, app, beginRerun)
    if (!answers && questions(s.graph).length) {
      return dialog('실행 전 질문', questionsMarkup(s.graph), '답변하고 실행 검토', () =>
        reviewPlan(readAnswers(modal)),
      )
    }
    const draft = s.graph,
      graph = copy(draft)
    const body = {
      ...(answers ? { answers } : {}),
      ...(s.rerun ? { rerun: s.rerun } : {}),
      graph,
      ...(s.record && !s.dirty ? { flowId: s.record.id, version: s.record.version } : {}),
    }
    const plan = await post('/flows/plan', body)
    if (s.graph !== draft) throw Error('PLAN_CHANGED')
    const picker = ttyPicker('/flows/run', body, plan)
    dialog(
      '워크플로우 실행 검토',
      picker.html + preview(graph, plan, s, answers),
      '확인하고 실행',
      async () => {
        const interactive = picker.selected(modal)
        const run = await mutate(
          '/flows/run',
          { ...body, planHash: plan.planHash, allowSend: true },
          '워크플로우를 시작했습니다.',
          true,
          interactive,
        )
        await open(app.current()?.id === run.id ? app.current() : run)
        if (interactive.length) app.openStudio()
      },
    )
  }
  function beginRerun(rerun) {
    const pick = () => {
      if (s.run) load(s.run.input.graph)
      s.rerun = rerun
      s.tab = 'node'
      choose(rerun.from[0])
    }
    return s.run ? replace(pick) : pick()
  }
  async function probe(all = false) {
    const draft = s.graph
    const ws = ofKind(draft, 'Workspace')
    const profiles = await probeAssignments(draft, post, all)
    if (s.graph !== draft || !isOpen()) throw Error('PLAN_CHANGED')
    s.profiles = profiles
    paint(true)
    dialog('이 PC의 AI 연결', connectionReport(s, all) + (ws ? kv('작업 폴더', ws.config.dir) : ''))
  }
  async function resources() {
    const draft = s.graph,
      n = active(),
      ws = ofKind(s.graph, 'Workspace')
    if (!ws) throw Error('작업 폴더 노드를 먼저 추가하세요.')
    const consumer = s.graph.edges
      .filter((l) => l.from === n.id + '.settings')
      .map((l) => find(s.graph, l.to.split('.')[0]))
      .find((x) => x?.kind === 'Agent')
    const obj = {
      title: n.label || n.id,
      provider: n.config.provider || consumer?.config.provider || (s.graph.localOnly ? 'ollama' : 'codex'),
      skills: n.config.skills?.join(',') || '',
      hooks: n.config.hooks?.join(',') || '',
    }
    await roleSkills({ roles: { single: obj }, dir: ws.config.dir, localOnly: s.graph.localOnly }, 'single', {
      dialog,
      post,
      paint: () => {
        if (s.graph !== draft || !editable()) throw Error('PLAN_CHANGED')
        commit(
          (g) =>
            Object.assign(find(g, n.id).config, {
              skills: obj.skills.split(',').filter(Boolean),
              hooks: obj.hooks.split(',').filter(Boolean),
            }),
          undefined,
          true,
        )
      },
    })
  }

  async function action(el) {
    const { cv, id, tab, index, kind, key, version } = el.dataset
    switch (cv) {
      case 'exit':
        return exit(id)
      case 'panel':
        s.panel = !s.panel
        paint(true)
        return
      case 'templates':
        return dialog('새 워크플로우', templates())
      case 'template':
        return replace(async () => {
          await useTemplate(key)
          modal.close()
        })
      case 'save':
        return save()
      case 'clone':
        return save(true)
      case 'library':
        return dialog('저장한 워크플로우', library((await get('/flows')).flows))
      case 'load':
        return replace(async () => {
          const value = await get('/flows/' + id + (version ? '/versions/' + version : ''))
          load(value.graph, value)
          modal.close()
        })
      case 'versions':
        return dialog(
          '저장한 버전',
          library(
            (await get('/flows/' + s.record.id + '/versions')).versions.map((v) => ({
              ...v,
              id: s.record.id,
            })),
            true,
          ),
        )
      case 'compare': {
        const v = await get('/flows/' + s.record.id + '/versions/' + version)
        return dialog(
          'v' + version + '와 현재 초안 비교',
          changeSummary(v.graph, s.graph) +
            kv('저장한 지문', v.graphHash, true) +
            fold('이전 버전', json(v.graph)) +
            fold('현재 초안', json(s.graph)) +
            cb('versions', '버전 목록', 'history'),
        )
      }
      case 'fork': {
        const source = s.run.input
        const restore = async () => {
          const v =
            source.flowId && source.flowVersion
              ? await get('/flows/' + source.flowId + '/versions/' + source.flowVersion)
              : null
          load(source.graph, v)
        }
        return replace(restore)
      }
      case 'decision':
        selectedTab('trace')
        $('#cv-detail .decision')?.focus()
        return
      case 'automations': {
        const { automationPanel } = await import('./automations.js')
        return automationPanel(app, s, open)
      }
      case 'subflows': {
        const { openSubflows } = await import('./subflows.js')
        return openSubflows({ s, app, commit, stage, load, replace, arrange })
      }
      case 'group-clear':
        return ui.clear()
      case 'memories':
      case 'pin-memory':
      case 'forget-memory':
        return manageMemory(cv, id)
      case 'answer': {
        const parent = s.run
        const role = parent?.team?.roles[id]
        if (!role || !mayAnswer(parent, role)) throw Error('STALE_QUESTION')
        return dialog(
          '담당자 질문에 답하기',
          kv('수신자', id + ' · ' + providers[role.provider] + ' · ' + (role.model || '기본 모델')) +
            '<p class="ask">' +
            e(role.question) +
            '</p><label>답변<textarea id="cv-role-answer" rows="4" maxlength="4096" required></textarea></label>' +
            '<p class="note">답변은 이 담당자에게만 전달합니다. 이전 승인 권한을 닫고 영향을 받는 후속 단계까지 다시 실행합니다.</p>',
          '전송 전 검토',
          async () => {
            const body = replyBody(parent, id, modal.querySelector('#cv-role-answer').value)
            const plan = await post('/flows/plan', body)
            dialog(
              '답변과 후속 실행 검토',
              kv('답변', body.reply.memo) +
                preview(body.graph, plan, { graph: body.graph, rerun: body.rerun }, body.answers),
              '답변하고 실행',
              async () => {
                const run = await mutate(
                  '/flows/run',
                  { ...body, planHash: plan.planHash, allowSend: true },
                  '답변을 접수했습니다.',
                  true,
                )
                await open(app.current()?.id === run.id ? app.current() : run)
              },
            )
          },
        )
      }
      case 'rerun':
        return rerunSelection(s, app, beginRerun, id)
      case 'full-run':
        s.rerun = null
        return paint(true)
      case 'advanced':
        if (!$('.cv-kinds').offsetWidth) {
          showPalette()
          $('.cv-picker').hidden = true
          return
        }
        s.advanced = !s.advanced
        return paint(true)
      case 'palette':
        if ($('#cv-palette').hidden) showPalette()
        else closeMenu()
        return
      case 'hide-palette':
        return closeMenu()
      case 'add':
        return add(kind, el.closest('#cv-palette') ? place : null)
      case 'duplicate':
        return duplicate()
      case 'remove':
        return remove()
      case 'node':
        return choose(id)
      case 'configure-agent':
        modal.close()
        choose(id)
        return ($('#cv-model-choice') || $('[data-cvf="model"]'))?.focus()
      case 'locate':
        if (id) choose(id)
        else showPalette()
        return
      case 'edge':
        ui.chooseEdge(Number(index))
        return
      case 'disconnect':
        return commit((g) => g.edges.splice(Number(index), 1), undefined, true)
      case 'clear':
        clearPick()
        paint(true)
        return
      case 'connect':
        return link($('#cv-from').value, $('#cv-to').value)
      case 'tab':
        return selectedTab(tab)
      case 'undo':
        return travel(true)
      case 'redo':
        return travel(false)
      case 'arrange':
        commit(arrange)
        stage.fitAll()
        return
      case 'fit':
        return stage.fitAll()
      case 'in':
        return stage.zoom(1.2)
      case 'out':
        return stage.zoom(1 / 1.2)
      case 'reset':
        return stage.zoom(1 / s.view.z)
      case 'help':
        return dialog('캔버스 사용법', help)
      case 'preview':
        return reviewPlan()
      case 'validate': {
        const report = await post('/flows/validate', { graph: s.graph })
        dialog(
          '서버 배선 확인',
          `<p>${report.allowed ? '실행할 수 있는 배선입니다.' : '배선을 수정하세요.'}</p>${kv('배선 지문', report.graphHash, true)}${json(report)}`,
        )
        return
      }
      case 'probe':
        return probe()
      case 'probe-all':
        return probe(true)
      case 'resources':
        return resources()
      case 'project': {
        const data = await post('/project', { dir: active().config.dir })
        return dialog('작업 폴더 확인', json(data))
      }
      case 'sample': {
        const ex = await example()
        return commit((g) => {
          Object.assign(activeIn(g).config, { goal: ex.goal, targets: [] })
          const ws = ofKind(g, 'Workspace')
          if (ws) {
            changeDirectory(g, ws, ex.dir)
            Object.assign(ws.config, { files: ex.files, tests: ex.tests, base: 'current' })
          }
        })
      }
    }
  }
  const activeIn = (g) => find(g, s.selected)
  function changeDirectory(g, n, dir) {
    if (changeWorkspace(g, n, dir)) toast('작업 폴더가 변경되어 스킬·훅·프로젝트 기억 연결을 해제했습니다.')
  }
  const panelChanges = (el) => {
    if (el.id === 'cv-active') {
      if (el.value) choose(el.value)
      else ui.clear()
      return
    }
    if (!editable()) return
    if (el.id === 'cv-model-choice') {
      commit((g) => (find(g, s.selected).config.model = el.value), undefined, true)
      return
    }
    const { cvf: field, global } = el.dataset
    if (!field) return
    const value = el.type === 'checkbox' ? el.checked : el.value
    if (!el.matches('select,[type=checkbox]')) return
    commit(
      (g) => {
        if (field === 'scope') return changeScope(g, value, s.undo.at(-1))
        if (field === 'localOnly') s.profiles = []
        const n = activeIn(g),
          c = global ? g : n.config
        if (field === 'mode') return switchMode(g, n, value)
        if (field === 'join' && value !== 'all_settled') c.minSuccess = 1
        if (field === 'redGreen') {
          if (!value) return clearRedGreen(c)
          c.requireTest = true
        }
        if (field === 'requireTest' && !value) clearRedGreen(c)
        if (field === 'op' && ['nonempty', 'passed', 'failed'].includes(value)) c.value = ''
        if (field === 'role' && n.kind === 'Agent') {
          if (n.label === rolesKO[c.role]) n.label = rolesKO[value]
          if (c.instruction === defaultInstruction(c.role)) c.instruction = defaultInstruction(value)
          c.required = true
          delete c.paths
        }
        if (field === 'provider') {
          c.model = value === 'ollama' ? defaultOllamaModel : ''
          c.skills = []
          c.hooks = []
        }
        c[field] = value
      },
      undefined,
      true,
    )
  }
  function live(el) {
    if (el.id === 'cv-search') {
      const text = el.value.trim().toLowerCase()
      for (const group of root.querySelectorAll('.cv-picker')) {
        for (const b of group.querySelectorAll('button'))
          b.hidden = !b.textContent.toLowerCase().includes(text)
        group.hidden = !group.querySelector('button:not([hidden])')
      }
      $('#cv-no-match').hidden = !!$('.cv-picker button:not([hidden])')
      return
    }
    const { cvf: key, global } = el.dataset
    if (!key || !editable() || el.matches('select,[type=checkbox]')) return
    const next = copy(s.graph),
      n = find(next, s.selected)
    const dest = global ? next : key === 'label' ? n : n.config
    const list = ['paths', 'files', 'tests', 'targets', 'choices', 'skills', 'hooks'].includes(key)
    const value =
      el.type === 'number'
        ? Number(el.value)
        : list
          ? el.value
              .split(/\r?\n/)
              .map((x) => x.trim())
              .filter(Boolean)
          : el.value
    if (lastEntry !== el) {
      s.last = s.graph
      s.undo.push(s.graph)
      s.redo = []
      if (s.undo.length > undoLimit) s.undo.shift()
      lastEntry = el
    }
    if (key === 'dir' && n?.kind === 'Workspace') changeDirectory(next, n, value)
    else dest[key] = value
    s.graph = next
    s.analysis = analyze(next)
    const issues = $('#cv-node-issues')
    if (issues) issues.innerHTML = nodeIssues(s)
    if (key === 'model' && n?.kind === 'Agent') {
      const controls = $('#cv-model-controls')
      if (controls) controls.innerHTML = modelControls(s, n)
    }
    changed()
    $('#cv-detail')._cv = null
    $('#cv-head')._cv = null
    set('foot', foot(s))
    set('toolbar', toolbar(s))
    const v = $('.cv-version')
    if (v) v.textContent = (s.record?.version ? 'v' + s.record.version : '초안') + (s.dirty ? ' · 변경' : '')
    stage.paint()
  }
  root.addEventListener('input', (ev) => live(ev.target))
  root.addEventListener('focusout', () => {
    lastEntry = null
  })
  root.addEventListener('change', (ev) => {
    const el = ev.target
    if (el.id === 'cv-from') {
      for (const option of $('#cv-to').options) {
        if (!option.value) continue
        const from = endpoint(s.graph, el.value, 'outputs'),
          to = endpoint(s.graph, option.value, 'inputs')
        option.disabled = !!from && (!compatible(from.p, to.p) || from.node.id === to.node.id)
      }
      return
    }
    safe(panelChanges)(el)
  })
  root.addEventListener('click', (ev) => {
    const el = ev.target.closest('[data-cv]')
    if (el?.dataset.cv === 'port') ui.pin(el.dataset)
    if (el?.dataset.cv === 'node' && el.closest('.cv-node-head')) {
      if (ev.shiftKey && !s.run) ui.group(el.dataset.id)
      else choose(el.dataset.id)
    }
  })
  root.addEventListener('dragstart', (ev) => {
    const kind = ev.target.closest('[draggable]')?.dataset.kind
    if (!editable() || !catalog.includes(kind)) return
    ev.dataTransfer.setData('application/x-agent-canvas', kind)
    ev.dataTransfer.effectAllowed = 'copy'
  })
  function hotkeys(ev) {
    if (document.body.classList.contains('studio-open')) return
    if (!isOpen() || modal.open || ev.isComposing || isBusy() || stage.dragging()) return
    const key = ev.key.toLowerCase(),
      ctrl = ev.ctrlKey || ev.metaKey
    const input = ev.target.matches('input,select,textarea')
    if (key === 'escape') {
      ev.stopImmediatePropagation()
      clearPick()
      closeMenu()
      if (narrow()) s.panel = false
      paint(true)
      $('#cv-surface').focus()
      return
    }
    if (ev.target.id === 'cv-search' && key === 'enter') {
      ev.preventDefault()
      $('.cv-picker:not([hidden]) button:not([hidden])')?.click()
      return
    }
    if (input && !(ctrl && key === 's')) return
    if (ctrl && key === 's') {
      ev.preventDefault()
      $('[data-cv="save"]')?.click()
      return
    }
    const pan = key.startsWith('arrow')
    if (ctrl && !['z', 'y', 'd'].includes(key)) return
    if (ctrl) {
      ev.preventDefault()
      if (key === 'd') duplicate()
      else travel(key === 'z' && !ev.shiftKey)
      return
    }
    if (ev.altKey) return
    if (pan) {
      const move = ev.shiftKey ? 40 : 8
      const dx = key === 'arrowleft' ? -move : key === 'arrowright' ? move : 0
      const dy = key === 'arrowup' ? -move : key === 'arrowdown' ? move : 0
      const n = active()
      if (n && editable() && (ev.target.closest('.cv-node') || ev.target.id === 'cv-surface')) {
        ui.move(n.id, { x: n.x + dx, y: n.y + dy })
        stage.reveal(active())
      } else if (ev.target.id === 'cv-surface') {
        s.view.x -= dx * 3
        s.view.y -= dy * 3
        stage.transform()
      } else return
    } else if (key === 'a') showPalette()
    else if (key === 'delete') remove()
    else if (key === 'f') stage.fitAll()
    else if (['+', '=', '-'].includes(key)) stage.zoom(key === '-' ? 1 / 1.2 : 1.2)
    else return
    ev.preventDefault()
  }
  document.addEventListener('keydown', hotkeys, true)
  window.addEventListener('beforeunload', (ev) => {
    if (s.dirty || (s.run && previousDraft?.dirty)) {
      ev.preventDefault()
      ev.returnValue = true
    }
  })
  let narrowLast = narrow()
  window.addEventListener('resize', () => {
    if (!isOpen() || !s.graph) return
    if (narrowLast !== narrow()) {
      narrowLast = narrow()
      s.panel = !narrowLast
      paint(true)
    }
    stage.fitAll()
  })
  function sync(run) {
    if (!isOpen() || !s.graph || stage.dragging()) return
    if (s.light !== app.light()) paint(true)
    if (
      !s.run ||
      run?.id !== s.run.id ||
      (s.run.stateVersion === run.stateVersion &&
        s.run.latestCursor === run.latestCursor &&
        String(s.run.allowedActions) === String(run.allowedActions))
    )
      return
    s.run = run
    paint(true)
  }
  return {
    isOpen,
    workspace: () => (isOpen() && s.graph ? ofKind(s.graph, 'Workspace')?.config.dir : undefined),
    open,
    action,
    sync,
    hide() {
      root.hidden = true
      document.body.classList.remove('cv-open')
    },
  }
}

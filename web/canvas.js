import { draftGraph } from './draft-graph.js'
import { nativeViewBridge } from './studio.js'
import {needsRulePlan} from './canvas-reply.js'
import {swarmPanel} from './swarm-panel.js'
import {rosterDialog} from './swarm-health.js'
import {swarmTemplate,attachChild,reparent} from './swarm-builder.js'
import {childEditor,manualBrief,applyBrief} from './swarm-controls.js'
import {settingVersions,takeDefault} from './setting-versions.js'
import {defaultsManager,linkDefaults} from './setting-defaults.js'
import {
  memoryManager,
  questions,
  questionsMarkup,
  readAnswers,
  rerunSelection,
  replyBody,
  mayAnswer,
} from './canvas-advanced.js'
import {editBudget,costHistory} from './budget.js'
import {
  compatible,
  defaultTemplate,
  defaultOllamaModel,
  defaultInstruction,
  template,
  analyze,
  projectOutput,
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
  duplicateNodes,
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
import { checkpointBoard } from './context-timeline.js'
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
import { e, providers, paidHosts, fold, json, errorText, kv } from './ui.js'

// A connection check may start CLI processes. Probe each assigned provider once,
// and keep unrelated servers and paid profiles out of this workflow's check.
export async function probeAssignments(graph, post, all = false) {
  const active = new Set(graph.nodes.filter((n) => n.kind === 'Agent').map((n) => n.config.provider))
  const requested = ['codex', 'claude', 'gemini', 'ollama', 'lmstudio',
    ...(graph.localOnly?['isolated']:Object.keys(paidHosts).filter(p=>active.has(p)))].filter(
    (p) => (all || active.has(p)) && (!graph.localOnly || isLocal(p)),
  )
  const results = await Promise.all(
    requested.map((provider) => post('/providers/probe', { provider, localOnly: graph.localOnly })),
  )
  return results.flatMap(({ profiles }, i) => profiles.filter((p) => p.provider === requested[i]))
}

// A fork may have a saved version pointer and a different materialized graph.
// The editor replaces graph objects on edit. Compare each new pair once,
// outside the periodic sync path, without retaining a serialized copy.
export function savedGraphScope(state, owner) {
  let matched
  return () => {
    const { record, graph, run, dirty, selected } = state
    if (run || dirty || !record?.id || !Number.isSafeInteger(record.version) || record.version < 1 ||
        !record.graph || !graph?.nodes?.length) {
      matched = undefined
      return
    }
    if (matched?.record !== record || matched.graph !== graph) {
      matched = { record, graph, same: graph === record.graph || JSON.stringify(graph) === JSON.stringify(record.graph) }
    }
    if (matched.same) return { owner, flowId: record.id, version: record.version, graph, selected }
  }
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
    // Kept out of graph serialization, subflows, shared settings and replay.
    apiRefs: new WeakMap(),
    panel: true,
    view: { x: 0, y: 0, z: 1 },
    undo: [],
    redo: [],
    profiles: [],
  }
  const catalog = [...kinds, ...advancedKinds]
  const manageMemory = memoryManager(s, app, commit)
  let defaults, place, lastEntry, previousDraft, quickTarget
  const undoLimit = 60
  const narrow = () => matchMedia('(max-width: 899px)').matches
  const isOpen = () => !root.hidden
  const editable = () => !s.run && isOpen()
  const settingDefaults=defaultsManager(app,s,editable,commit)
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
    selectMany(ids) {
      if (!editable()) return
      if (!ids.length) return ui.clear()
      s.group = [...new Set(ids)]
      s.selected = s.group.at(-1)
      s.panel = true
      s.tab = 'node'
      clearPick()
      closeMenu()
      paint(true)
      $('#cv-surface').focus({preventScroll:true})
    },
    group(id) {
      if (!editable()) return
      const prior = s.group?.length ? s.group : s.selected && s.selected !== id ? [s.selected] : []
      const next = prior.includes(id) ? prior.filter((x) => x !== id) : [...prior, id]
      choose(next.at(-1) || id)
      s.group = next
      if(next.length>1)s.panel=true
      if (!next.length) s.selected = ''
      paint(true)
    },
    clear() {
      s.group = []
      s.pending = null
      s.edge = null
      s.selected = ''
      if(s.run)sessionStorage.removeItem('ddNode')
      if(s.run)app.pick(s.run.id,'')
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
      const n = find(s.graph,id)
      if (!n || !editable()) return
      const ids = s.group.includes(id) ? s.group : [id]
      if (!s.group.includes(id)) s.group = []
      const dx = p.x - n.x, dy = p.y - n.y
      if (ids.some(key=>{
        const t = find(s.graph,key)
        return !t || Math.abs(t.x+dx)>1000000 || Math.abs(t.y+dy)>1000000
      })) return paint(true)
      commit(g=>{
        for (const node of g.nodes) if (ids.includes(node.id)) {
          node.x += dx
          node.y += dy
        }
      }, id)
    },
    connectPins: safe((a, b) =>
      link(a.side === 'outputs' ? a.ref : b.ref, a.side === 'inputs' ? a.ref : b.ref),
    ),
    pin: safe((data) => pin(data)),
    palette: (p) => showPalette(p),
    add: (kind, p) => add(kind, p),
  }
  const stage = setupStage(root, s, ui)
  const savedScope = savedGraphScope(s, crypto.randomUUID())
  const nativeFlow = nativeViewBridge({
    post, toast,
    scope: () => isOpen() ? savedScope() : undefined,
    select(flowId, node) {
      if (!editable() || s.record?.id !== flowId || stage.dragging() || modal.open || isBusy()) return false
      choose(node, true, false)
    },
    render(state) {
      const button = $('#cv-toolbar [data-cv="native-flow"]')
      if (!button) return
      if (state === 'hidden') {
        button.hidden = true
        return
      }
      const version = String(s.record.version)
      if (!button.hidden && button.dataset.phase === state && button.dataset.version === version) return
      button.dataset.phase = state
      button.dataset.version = version
      button.hidden = false
      button.setAttribute('aria-pressed', String(state === 'active'))
      button.textContent = state === 'active' ? '구조 창 닫기' :
        state === 'opening' ? '구조 창 열기 취소' : '네이티브 구조 · 읽기 전용'
      button.title = '저장된 v' + version + '의 구조와 노드 선택만 동기화합니다. CLI와 워크플로우를 실행하지 않습니다.'
      button.setAttribute('aria-label', button.textContent + ' · ' + button.title)
    },
  })
  function paintToolbar() {
    const control = savedScope() ? cb('native-flow', '네이티브 구조 · 읽기 전용', '', 'tiny', 'hidden') : ''
    set('toolbar', control + toolbar(s))
    nativeFlow.refresh()
  }
  function showPalette(at) {
    if (!editable()) return
    place = at || stage.atCenter()
    const menu = $('#cv-palette')
    menu.innerHTML = palette()
    menu.hidden = false
    $('#cv-search').focus()
  }
  const showSwarm=swarmPanel(id=>{
    choose(id,true)
    if(s.run?.team&&Object.hasOwn(s.run.team.roles,id))app.showParticipant(id)
  })
  function refreshSwarm(){
    showSwarm($('#cv-swarm'),{graph:s.graph,run:s.run,selected:s.selected,live:s.live,compact:s.docked||narrow()})
  }
  function paint(keep = false) {
    if (!isOpen() || !s.graph) return
    const before = document.activeElement,
      ref = before && root.contains(before) ? { ...before.dataset } : null
    s.light = app.light()
    s.historyAttempt=s.run&&app.historyOf?.(s.run.id,s.selected)
    s.analysis = analyze(s.graph)
    s.group = s.group?.filter((id) => find(s.graph, id)) || []
    root.classList.toggle('cv-collapsed', !s.panel)
    root.classList.toggle('cv-running', !!s.run)
    set('head', top(s))
    paintToolbar()
    set('center', center(s))
    set('banner', banner(s))
    set('foot', foot(s))
    set('tabs', tabs(s))
    refreshSwarm()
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
  function choose(id, reveal = true, notify = true) {
    if (!find(s.graph, id)) return
    s.selected = id
    if(s.run)sessionStorage.ddNode=s.run.id+'/'+id
    s.group = []
    s.edge = null
    s.pending = null
    if(!s.docked) s.panel = true
    else if(find(s.graph,id).kind!=='Agent')s.panel=true
    else if(s.autoPanel)s.panel=false
    s.autoPanel=s.docked && find(s.graph,id).kind!=='Agent'
    s.tab = 'node'
    closeMenu()
    paint()
    if (reveal) stage.reveal(active())
    if (notify && s.run) app.pick(s.run.id,id)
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
    lastEntry = null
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
    return true
  }
  function travel(undo) {
    if (!editable()) return
    lastEntry = null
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
  function add(kind, at, origin,advisor) {
    if (!editable() || !catalog.includes(kind)) return
    const point = at || stage.atCenter()
    let name
    commit((g) => {
      const node=insert(g, kind, point, origin)
      if(kind==='Settings'&&origin){
        delete node.config.autoDefault
        delete node.config.autoTargets
      }
      if(kind==='Agent')linkDefaults(g,node)
      name=node.id
      if(advisor){
        node.label=advisor==='antigravity'?'Antigravity ACP 자문':'다중 API 자문'
        node.config={duringRun:true,advisor,question:'어떤 구현 방향을 권장하나요?',choices:[]}
      }
    })
    if (name) choose(name)
  }
  function duplicate() {
    if (!editable()) return
    const n = active()
    if (!n) return
    const ids = s.group?.includes(n.id) ? s.group : [n.id]
    if (s.graph.fragments?.some(pin=>Object.values(pin.members).some(id=>ids.includes(id))))
      return toast('고정된 하위 흐름은 하위 흐름 메뉴에서 복제하세요.')
    if (ids.length>1) {
      let created
      const ok = commit(g=>{created = duplicateNodes(g,ids)})
      if (!created) return toast('복제할 영역이 부족합니다. 노드를 정렬한 뒤 다시 시도하세요.')
      if (ok) {
        ui.selectMany(created)
        stage.reveal(active())
        toast('선택과 내부 배선을 복제했습니다. 외부 연결과 새 역할의 비용 설정을 확인하세요.')
      }
      return
    }
    if (n) add(n.kind, { x: n.x + W / 2 + 50, y: n.y + size(n).h * 1.5 + 28 }, n)
  }
  function remove() {
    if (!editable()) return
    if (s.edge != null) commit((g) => g.edges.splice(s.edge, 1))
    else if (active()) {
      const ids = s.group.includes(s.selected) ? s.group : [s.selected]
      if (ids.includes(s.graph.stopAt)) return toast('선택 출력 제한을 먼저 해제하세요.')
      if (s.graph.fragments?.some(pin=>Object.values(pin.members).some(id=>ids.includes(id))))
        return toast('하위 흐름의 고정을 먼저 해제하세요.')
      commit(g=>ids.forEach(id=>removeNode(g,id)), '')
    }
  }
  function load(graph, record = null, run = null) {
    if (!validateShape(graph)) throw Error('저장한 워크플로우의 형식을 확인하세요.')
    nativeFlow.stop()
    if (!run) {
      imported=''
      if(s.docked)app.leave()
      previousDraft = null
    }
    Object.assign(s, {
      graph: copy(graph),
      workTicket:null,
      advanced: graph.nodes.some((n) => advancedKinds.includes(n.kind)),
      rerun: null,
      rerunOrigin:null,
      group: [],
      record,
      run,
      live:null,
      initial: graph,
      dirty: false,
      tab: run ? 'trace' : 'node',
      last: null,
      undo: [],
      redo: [],
      panel: !s.docked && !narrow(),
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
    if(['swarm-gemini','swarm-nested','swarm-codex'].includes(name)){
      const g=swarmTemplate({dir,files,tests,goal},name==='swarm-nested')
      if(name==='swarm-codex'){
        g.name='Codex · Claude와 Codex에 위임'
        find(g,'plan').config.provider='codex'
      }
      load(g)
      await settingDefaults.auto()
      choose('plan')
      return
    }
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
    await settingDefaults.auto()
    if (name === 'four-providers') toast('연결 확인 후 계획 노드에서 Ollama 모델을 선택하세요.')
    if (name === 'five-providers')
      toast('연결 확인 후 계획과 테스트 범위 리뷰 노드의 로컬 모델을 선택하세요.')
  }
  const example = async () => defaults ?? (defaults = await get('/ui/defaults'))
  let imported=''
  function importDraft(d){
    const graph=draftGraph(d), signature=JSON.stringify(graph)
    if(imported===signature && (previousDraft || (s.graph && !s.run)))return open()
    const apply=()=>{
      load(graph)
      imported=signature
      s.dirty=true
      toast('집중 화면의 작업을 복사했습니다. 역할·권한·비용 계획을 다시 검토하세요.')
    }
    if(previousDraft || (s.graph && !s.run)){
      void open()
      return dialog('집중 화면의 작업 가져오기',
        '<p>작업 폴더와 목표, 선택 파일 및 역할을 새 캔버스 초안으로 복사합니다. 기존 캔버스의 미저장 변경을 유지하려면 취소하세요.</p>',
        '새 초안으로 열기',()=>{modal.close();apply()})
    }
    apply()
  }
  const views=new Map()
  function remember() {
    if(!s.run || !s.graph)return
    views.set(s.run.id,{selected:s.selected,tab:s.tab,view:copy(s.view),scroll:$('#cv-detail').scrollTop})
    if(views.size>60)views.delete(views.keys().next().value)
  }
  async function open(run) {
    remember()
    if (run?.input?.graph) {
      if(s.run?.id===run.id) {
        root.hidden=false
        document.body.classList.add('cv-open')
        sessionStorage.acCanvas='run'
        sync(run)
        return
      }
      if (!s.run && s.graph) previousDraft = { ...s, view: copy(s.view) }
      load(run.input.graph, null, run)
      const saved=views.get(run.id)
      if(saved){
        Object.assign(s,{selected:saved.selected,tab:saved.tab,view:copy(saved.view)})
        paint()
        $('#cv-detail').scrollTop=saved.scroll
      }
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
  function exit(id, tab = 0) {
    nativeFlow.stop()
    if(s.docked)app.leave()
    remember()
    root.hidden = true
    document.body.classList.remove('cv-open')
    sessionStorage.acCanvas = 'focus'
    app.focus(id, tab)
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
    lastEntry = null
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
  async function reviewPlan(answers, handoff=false, target) {
    if(target&&s.rerunOrigin?.ruleVersion)throw Error('공통 지시를 사용할 때는 재실행 검토를 여세요. 별도 실행은 전체 실행 전환 후 선택하세요.')
    const draft=s.graph
    const graph=target?projectOutput(draft,target):copy(draft)
    if(target){
      const plan=analyze(graph)
      if(!plan.allowed)return dialog('선택한 출력의 배선 확인',
        plan.errors.map(x=>'<p>'+e([x.node,x.message].filter(Boolean).join(' · '))+'</p>').join(''))
    }else if (!s.analysis.allowed) {
      selectedTab('plan')
      toast('배선과 필수 입력을 확인하세요.')
      return
    }
    if (!target&&s.rerun?.from.some((id) => !find(s.graph, id))) return rerunSelection(s, app, beginRerun)
    if (!answers && questions(graph).length) {
      return dialog('실행 전 질문', questionsMarkup(graph), '답변하고 실행 검토', () => {
        if(s.graph!==draft)throw Error('PLAN_CHANGED')
        return reviewPlan(readAnswers(modal),false,target)
      })
    }
    if(s.workTicket) {
      if(handoff||target)throw Error('업무 초안은 PC 전체 실행에서만 검토할 수 있습니다.')
      const {cardId,stamp,dir,localOnly}=s.workTicket
      if(dir!==ofKind(graph,'Workspace')?.config.dir || (localOnly&&!graph.localOnly))
        throw Error('등록한 업무의 폴더와 로컬 실행 범위를 유지하세요.')
      await post('/project-board/draft',{dir,cardId,stamp})
      if(s.graph!==draft)throw Error('PLAN_CHANGED')
    }
    const body = {
      ...(s.workTicket?{workTicket:{cardId:s.workTicket.cardId,stamp:s.workTicket.stamp}}:{}),
      ...(answers ? { answers } : {}),
      ...(!target&&s.rerun ? { rerun: s.rerun } : {}),
      graph,
      ...(!target&&s.record && !s.dirty ? { flowId: s.record.id, version: s.record.version } : {}),
    }
    const ws=ofKind(graph,'Workspace')?.config
    const eligible = !body.workTicket && body.flowId && !body.rerun && !graph.localOnly && !graph.stopAt &&
      !ws?.create?.length && !ws?.remove?.length && !ws?.moves?.length &&
      graph.nodes.some(n=>n.kind==='Human' && n.config.duringRun) &&
      !graph.nodes.some(n=>n.config.advisor&&n.config.advisor!=='off') &&
      graph.nodes.every(n=>n.kind!=='Agent'||['ollama','lmstudio'].includes(n.config.provider))
    const plan = await post(handoff ? '/remote/handoff/plan':'/flows/plan', body)
    if (s.graph !== draft) throw Error('PLAN_CHANGED')
    const picker = handoff ? {html:'',selected:()=>[]} : ttyPicker('/flows/run', body, plan)
    const transfer = handoff ?
      '<p class="ask">등록 기기 모두에 이 실행의 코드·질문·검사 결과가 공개됩니다. 휴대폰에서 질문 응답과 허용된 검토·승인을 할 수 있습니다. 로컬 모델로만 실행하고 직접 CLI 개입은 허용하지 않습니다.</p>' :
      eligible ? '<label><input type="checkbox" data-mobile-handoff> PC에서 시작하고 휴대폰에도 공개해 실행 중 질문 받기</label><p>같은 버전을 휴대폰 연결에서 먼저 게시하세요. 선택하면 실제 시작 전에 별도 검토합니다.</p>' : ''
    const omitted=target?draft.nodes.filter(n=>!find(graph,n.id)):[]
    const focus=target?kv('선택 출력',target)+kv('포함 노드',graph.nodes.map(n=>n.id).join(' · '))+
      (omitted.length?kv('실행 제외',omitted.map(n=>n.id).join(' · ')):'')+
      '<p class="note">선행 노드에서 새로 시작합니다. 원래 초안과 이전 실행은 유지됩니다.</p>':''
    dialog(
      target ? '선택한 출력까지 실행 검토' : handoff ? '휴대폰 공유 실행 최종 검토' : '워크플로우 실행 검토',
      (s.workTicket?'<p class="note">프로젝트 업무에 이 실행을 연결합니다. 전송 범위와 비용을 확인하세요.</p>':'') + focus + transfer + picker.html + preview(graph, plan, target?{graph}:s, answers, app.usageRuns?.()),
      handoff ? '공개하고 PC에서 실행' : body.rerun?.intent==='replace'?'기존 검토를 닫고 실행':'확인하고 실행',
      async () => {
        if(s.graph!==draft)throw Error('PLAN_CHANGED')
        const interactive = picker.selected(modal)
        if(!handoff && modal.querySelector('[data-mobile-handoff]')?.checked) {
          if(interactive.length)throw Error('참여 CLI 선택을 해제한 뒤 휴대폰 공유를 선택하세요.')
          return reviewPlan(answers,true)
        }
        if(body.workTicket){
          await post('/project-board/draft',{...body.workTicket,dir:ws.dir})
          if(s.graph!==draft)throw Error('PLAN_CHANGED')
        }
        const run = await mutate(
          handoff?'/remote/handoff/run':'/flows/run',
          { ...body, planHash: plan.planHash, allowSend: true,...(handoff?{handoffEpoch:plan.handoffEpoch}:{}) },
          '워크플로우를 시작했습니다.',
          true,
          interactive,
        )
        if(body.workTicket)s.workTicket=null
        await open(app.current()?.id === run.id ? app.current() : run)
        if (interactive.length) app.openStudio(interactive[0].split('/')[1] || interactive[0])
      },
    )
    picker.bind?.(modal)
  }
  async function rulePlan(run,focus,fixed){
    if(!needsRulePlan(run))throw Error('PLAN_CHANGED')
    const graph=fixed?draftGraph(fixed):copy(run.input.graph)
    const live=await get('/runs/'+run.id+'/live')
    const rules=live.sharedRules
    if(live.runId!==run.id||!rules?.length||rules.length!==run.team.instructionVersion)
      throw Error('공통 지시 기록을 불러올 수 없습니다. 기존 실행을 다시 열어 주세요.')
    const agents=graph.nodes.filter(n=>n.kind==='Agent')
    const source=id=>fixed?({fix:'code',spec:'test'}[id]||id):id
    const targets=rules.map((_,i)=>agents.filter(n=>{
      const scope=live.sharedScopes?.[i]
      return run.team.roles[source(n.id)]&&(!scope||scope.includes(source(n.id)))
    }))
    const original=s.graph
    const html=rules.map((rule,i)=>`<section class="card">
      <label>공통 지시 v${i+1}<textarea rows="3" data-rule-text="${i}" maxlength="4096">${e(rule)}</textarea></label>
      <div class="cv-checklist">${targets[i].map(n=>{
        const r=run.team.roles[source(n.id)]
        return `<label><input type="checkbox" data-rule="${i}" value="${e(n.id)}"> ${e([n.id,r.provider,r.model||'기본 모델'].join(' · '))}</label>`
      }).join('')}</div></section>`).join('')
    dialog('공통 지시와 수신자 재계획',
      '<p>공통 지시가 바뀐 실행입니다. 기존 결과와 승인, 질문 답변을 재사용하지 않고 새 실행을 준비합니다.</p>'+
      '<p class="ask">원래 범위 안에서 선택한 역할에만 지시를 추가합니다. 초안을 저장하거나 공유하면 지시문도 포함됩니다. 모델과 파일 범위는 실행 전에 다시 확인하세요.</p>'+
      (fixed?'<p>고정 팀을 편집 가능한 캔버스로 변환합니다. 예산과 검사 조건을 다시 확인하세요.</p>':'')+html+
      '<label><input type="checkbox" data-rule-confirm>선택하지 않은 지시는 제외하고 새 초안으로 열기</label>',
      '새 초안 만들기',async()=>{
        if(!modal.querySelector('[data-rule-confirm]').checked)throw Error('지시와 수신 범위를 확인하세요.')
        const draft=copy(graph)
        for(const [i,nodes] of targets.entries()){
          const rule=modal.querySelector('[data-rule-text="'+i+'"]').value.trim()
          const picked=new Set([...modal.querySelectorAll('[data-rule="'+i+'"]:checked')].map(el=>el.value))
          for(const n of nodes)if(picked.has(n.id)){
            const c=find(draft,n.id).config
            if(!rule)throw Error('선택한 역할에 전달할 지시를 입력하세요.')
            c.instruction=[c.instruction,rule].filter(Boolean).join('\n')
            if(c.instruction.length>8192)throw Error(n.id+' 지시문이 8,192자를 초과합니다.')
          }
        }
        const current=await get('/runs/'+run.id)
        if(s.graph!==original||current.stateVersion!==run.stateVersion||
          current.team?.instructionHash!==run.team.instructionHash||!needsRulePlan(current))throw Error('PLAN_CHANGED')
        modal.close()
        return replace(()=>{
          load(draft)
          s.dirty=true
          choose(agents.find(n=>source(n.id)===focus)?.id||agents[0]?.id)
          toast('새 초안에서 역할 지시와 배선을 확인한 뒤 실행 검토를 여세요.')
        })
      })
  }
  function beginRerun(rerun, changes) {
    const pick = () => {
      if (s.run) load(s.run.input.graph)
      s.rerun = rerun
      s.rerunOrigin=changes?.base??null
      if(changes?.fields.length)commit(g=>{
        for(const id of changes.fields)find(g,id).config=copy(find(changes.working,id).config)
      })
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
    if (el.dataset.checkpoint && (el.dataset.checkpoint !== s.run?.id || s.run?.id !== app.current()?.id))
      throw Error('실행 기록을 다시 선택하세요.')
    if (el.dataset.revision && el.dataset.revision !== String(app.current()?.stateVersion))
      throw Error('실행 상태가 바뀌었습니다. 최신 기록을 열고 다시 선택하세요.')
    switch (cv) {
      case 'native-flow':
        return nativeFlow.toggle()
      case 'quick': {
        const saved = quickTarget
        quickTarget = null
        modal.close()
        if (!saved || !isOpen() || saved.runId!==s.run?.id || saved.graph!==s.graph ||
            !find(s.graph,saved.id)) throw Error('노드를 다시 선택하세요.')
        if (key==='group') return ui.group(saved.id)
        clearPick()
        if (!s.group?.includes(saved.id) || key==='node' || key==='links') choose(saved.id)
        if (key==='links') return selectedTab('links')
        if (key==='participant' && s.run && Object.hasOwn(s.run.team?.roles??{},saved.id))
          return app.showParticipant(saved.id)
        if (key==='duplicate') return duplicate()
        if (key==='remove') return remove()
        return
      }
      case 'swarm-roster': {
        if(!editable())return
        const initial=s.graph
        return rosterDialog({initial,modal,dialog,commit,toast,verify:()=>{
          if(!editable()||initial!==s.graph)throw Error('초안이 변경됐습니다. 다시 확인하세요.')
        }})
      }
      case 'swarm-add':
      case 'swarm-manual': {
        if(!editable())return
        const parent=active(),initial=s.graph
        if(!parent||parent.config.role!=='plan')throw Error('계획 노드를 먼저 선택하세요.')
        const verify=()=>{
          if(!editable()||initial!==s.graph||active()!==parent)throw Error('계획이 변경됐습니다. 다시 선택하세요.')
        }
        const edit=fn=>{
          verify()
          let added
          commit(g=>{added=fn(g)})
          if(initial===s.graph)throw Error('노드와 호출 한도를 확인하세요.')
          modal.close()
          choose(added)
        }
        if(cv==='swarm-manual'){
          return dialog('Gemini 분담표 직접 가져오기',manualBrief(initial,parent.id),'초안에 반영',()=>{
            const data=modal.querySelector('#sw-brief').value
            edit(g=>applyBrief(g,parent.id,data))
          })
        }
        const input=key=>modal.querySelector('#sw-'+key)
        dialog('하위 에이전트 추가',childEditor(initial,parent,s.profiles),'연결하기',()=>{
          const role=input('role').value
          const paths=[...modal.querySelectorAll('[data-sw-role="'+role+'"] input:checked')].map(el=>el.value)
          edit(g=>attachChild(g,parent.id,{role,paths,provider:input('provider').value,
            childId:input('branch').value,model:input('model').value,instruction:input('instruction').value}))
        })
        const role=input('role'),provider=input('provider')
        role.onchange=()=>modal.querySelectorAll('[data-sw-role]').forEach(row=>row.hidden=row.dataset.swRole!==role.value)
        provider.onchange=()=>{input('model').value=provider.value==='ollama'?defaultOllamaModel:''}
        role.onchange()
        provider.onchange()
        return
      }
      case 'cost-plan': {
        if(s.run){
          const current=app.current()
          return dialog('호출별 비용 내역',costHistory(current?.id===s.run.id?current:s.run))
        }
        const graph=s.graph
        return editBudget(graph,app,plan=>{
          if(!editable()||s.graph!==graph)throw Error('PLAN_CHANGED')
          commit(g=>{if(plan)g.costPlan=plan;else delete g.costPlan},undefined,true)
        })
      }
      case 'exit':
        return exit(id)
      case 'checkpoints':
        if (!s.run?.input?.graph) return
        if (app.current()?.id === s.run.id) s.run = app.current()
        return dialog('노드별 체크포인트', checkpointBoard(s.run))
      case 'attempt-log':
        if(!s.run||!s.run.team?.attempts.some(actor=>actor.id===id&&actor.attemptId===key))
          throw Error('회차 기록을 다시 선택하세요.')
        choose(id,true)
        return app.showAttempt(s.run.id,id,key)
      case 'checkpoint-node':
        if (!s.run || !find(s.graph, id)) throw Error('노드를 다시 선택하세요.')
        modal.close()
        return choose(id)
      case 'checkpoint-context':
        if (app.current()?.id !== s.run?.id || !Object.hasOwn(s.run?.team?.roles ?? {}, id))
          throw Error('실행 기록을 다시 선택하세요.')
        modal.close()
        return exit(id, 3)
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
        if (el.dataset.checkpoint) modal.close()
        const restore = async () => {
          const v =
            source.flowId && source.flowVersion
              ? await get('/flows/' + source.flowId + '/versions/' + source.flowVersion)
              : null
          load(source.graph, v)
          if ((el.dataset.checkpoint||el.dataset.reassign) && id) choose(id)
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
      case 'settings-defaults':return settingDefaults.manage()
      case 'settings-refresh':return settingDefaults.refresh(true)
      case 'settings-versions': {
        const selected=active()
        if(!editable()||selected?.kind!=='Settings')return
        return settingVersions(app,selected,config=>{
          if(editable()&&active()===selected)commit(g=>{find(g,selected.id).config=copy(config)})
        })
      }
      case 'settings-unpin':
        if(editable()&&active()?.kind==='Settings')commit(g=>{
          delete activeIn(g).config.settingPin
          delete activeIn(g).config.autoDefault
          delete activeIn(g).config.autoTargets
        })
        return
      case 'settings-model':
        if(editable()&&active()?.kind==='Agent')commit(g=>{
          const n=activeIn(g)
          n.config.model=takeDefault(g,n)
          n.config.modelMode='inherit'
          delete n.config.effort
          delete n.config.localSteps
          delete n.config.localCheck
          delete n.config.localDetail
        })
        return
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
      case 'gemini-consult': {
        const {consultation}=await import('./consultation.js')
        return consultation(app,s.run,id)
      }
      case 'human-answer': {
        const run=s.run,q=run?.team?.human?.[id]
        if(!q||q.answer||run.state!=='running'||Date.parse(q.expiresAt)<=Date.now())throw Error('STALE_QUESTION')
        return dialog('실행 중 질문',questionsMarkup(run.input.graph,id),'답변하고 계속',async()=>{
          const answer=readAnswers(modal)[id]
          if(!answer||answer.length>1024)throw Error('답변은 1~1,024자로 입력하세요.')
          await mutate('/runs/'+run.id+'/human',{node:id,questionId:q.questionId,answer},'답변을 전달했습니다.',true)
        },'primary',q.expiresAt)
      }
      case 'corrections': {
        const {corrections}=await import('./corrections.js')
        return corrections(s.run,app,async next=>open(app.current()?.id===next.id?app.current():next))
      }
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
                preview(body.graph, plan, { graph: body.graph, rerun: body.rerun }, body.answers, app.usageRuns?.()),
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
      case 'rule-plan':
        return rulePlan(s.run,id)
      case 'rerun':
        return rerunSelection(s, app, beginRerun, id)
      case 'full-run':
        if(s.rerunOrigin?.ruleVersion&&!window.confirm('전체 실행으로 바꾸면 공통 지시와 이전 결과를 가져오지 않습니다. 기존 검토는 유지됩니다. 전환할까요?'))return
        s.rerun = null
        s.rerunOrigin=null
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
      case 'add-acp':
      case 'add-panel':
        return add('Human',null,null,el.dataset.cv==='add-acp'?'antigravity':'panel')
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
      case 'run-to':
        if(editable()&&id)return reviewPlan(undefined,false,id)
        return
      case 'release-output':
        if(editable()&&s.graph.stopAt)return commit(g=>{delete g.stopAt})
        return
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
      case 'api-draft':
      case 'api-reference': {
        const graph = s.graph, node = active()
        const current = () => {
          if (window.self !== window.top || location.protocol !== 'http:' || location.hostname !== '127.0.0.1')
            throw Error('DIRECT_SCOPE_DENIED')
          if (!editable() || graph !== s.graph || active() !== node || node?.kind !== 'Agent' ||
              s.group?.length > 1 || graph.localOnly !== false || graph.scope === 'read_only' ||
              graph.localInference || graph.automation || graph.botId)
            throw Error('온라인 전송을 허용하는 편집 초안에서 에이전트 하나만 선택하세요.')
        }
        current()
        const { apiDraft, apiReference } = await import('./api-draft.js')
        current()
        if (cv === 'api-reference')
          return apiReference(app, s.apiRefs.get(graph)?.get(node.id), current, async (id) => {
            await app.select(id)
            modal.close()
            exit()
          })
        return apiDraft(app, node, current, (ref) => {
          const links = s.apiRefs.get(graph) ?? new Map()
          links.set(node.id, ref)
          s.apiRefs.set(graph, links)
          if (editable() && graph === s.graph) paint(true)
          toast('별도 실행을 시작했습니다. 선택한 노드의 API 결과 참고에서 확인하세요.')
        })
      }
      case 'model-advice': {
        if (!editable() || active()?.kind !=='Agent')return
        const draft=s.graph,n=active(),current=n.config
        if(draft.fragments?.some(f=>Object.values(f.members).includes(n.id)))
          throw Error('고정된 하위 흐름입니다. 고정을 푼 뒤 모델을 변경하세요.')
        const ws=ofKind(draft,'Workspace')?.config
        const {adviseModel}=await import('./model-advice.js')
        const profiles=s.profiles
        return adviseModel({dialog,modal},{
          role:current.role,current,profiles,
          others:draft.nodes.filter(x=>x.kind==='Agent'&&x.id!==n.id).map(x=>x.config),
          allowed:['codex','claude','gemini','ollama','lmstudio'],
          localOnly:draft.localOnly,
          resourceBound:!!(current.skills?.length||current.hooks?.length||current.memoryIds?.length||
            draft.edges.some(e=>e.to===n.id+'.settings')),
          goal:[ofKind(draft,'Input')?.config.goal,current.instruction].filter(Boolean).join('\n'),
          fileCount:(ws?.files?.length||0)+(ws?.tests?.length||0),
          calls:s.analysis.calls,maxCalls:draft.maxCalls,dir:ws?.dir,runs:app.usageRuns?.(),
          costPlan:draft.costPlan,nodeId:n.id,signals:el.quotaSignals,
        },replacement=>{
          if(!editable()||draft!==s.graph||active()!==n||profiles!==s.profiles)throw Error('PLAN_CHANGED')
          commit(g=>{
            const c=find(g,n.id).config
            for(const key of ['localSteps','localCheck','localDetail'])delete c[key]
            Object.assign(c,replacement,{modelMode:'replace'})
          },n.id,true)
          toast('에이전트 모델을 변경했습니다. 전송 범위를 다시 확인하세요.')
        })
      }
      case 'resources':
        return resources()
      case 'project-index': {
        if (!editable() || active()?.kind !== 'Workspace') return
        const draft=s.graph, workspace=active()
        const { pickProjectFiles }=await import('./project-index.js')
        return pickProjectFiles({post,dialog,modal},workspace.config,({files,tests})=>{
          if (!editable() || draft!==s.graph || active()!==workspace)throw Error('PLAN_CHANGED')
          commit(g=>Object.assign(find(g,workspace.id).config,{files,tests}),workspace.id,true)
          toast('작업 폴더에 코드를 담았습니다. 역할별 담당 경로를 확인하세요.')
        })
      }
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
    if (changeWorkspace(g, n, dir)) toast('작업 폴더가 바뀌어 기존 파일 작업과 스킬·훅·프로젝트 기억 연결을 초기화했습니다.')
  }
  const panelChanges = (el) => {
    if (el.id === 'cv-active') {
      if (el.value) choose(el.value)
      else ui.clear()
      return
    }
    if (!editable()) return
    if (el.id === 'cv-model-choice') {
      commit((g) => {
        const c=find(g,s.selected).config
        c.model=el.value
        c.modelMode='replace'
        for(const key of ['effort','localSteps','localCheck','localDetail'])delete c[key]
      }, undefined, true)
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
        if(field==='swarmParent')return reparent(g,n.id,value)
        if(field==='orchestrator'){
          if(value)c.orchestrator=true
          else delete c.orchestrator
          return
        }
        if (field === 'mode') return switchMode(g, n, value)
        if(field==='modelMode'){
          if(value==='inherit')c.model=takeDefault(g,n)
          if(value==='empty')c.model=''
          delete c.effort
        }
        if(field==='provider'||field==='model')c.modelMode='replace'
        if (field === 'join' && value !== 'all_settled') c.minSuccess = 1
        if (field === 'redGreen') {
          if (!value) return clearRedGreen(c)
          c.requireTest = true
        }
        if (field === 'requireTest' && !value) clearRedGreen(c)
        if (field === 'op' && ['nonempty', 'passed', 'failed'].includes(value)) c.value = ''
        if(n?.kind==='Agent'&&(['provider','model','modelMode','role'].includes(field)||(field==='localSteps'&&!value))){
          delete c.localSteps
          delete c.localCheck
          delete c.localDetail
        }
        if(field==='localSteps'){
          if(value)c.localSteps=Number(value)
          return
        }
        if(field==='localCheck'||field==='localDetail'){
          if(value){
            if(!c.localSteps)throw Error('먼저 추가 호출 한도를 지정하세요.')
            if(field==='localDetail'&&!c.localCheck)throw Error('먼저 중간 검사를 허용하세요.')
            c[field]=true
          }else{
            delete c[field]
            if(field==='localCheck')delete c.localDetail
          }
          return
        }
        if (field === 'role' && n.kind === 'Agent') {
          delete c.orchestrator
          if (n.label === rolesKO[c.role]) n.label = rolesKO[value]
          if (c.instruction === defaultInstruction(c.role)) c.instruction = defaultInstruction(value)
          c.required = true
          delete c.paths
          if(value==='review'){delete c.readPaths;delete c.sendPaths}
          if(!['test','code'].includes(value)){delete c.groupId;delete c.groupAttempts}
        }
        if (field === 'provider') {
          delete c.effort
          delete c.outputTokens
          c.model = value === 'ollama' ? defaultOllamaModel : ''
          c.skills = []
          c.hooks = []
        }
        if ((field==='effort'||field==='outputTokens')&&!value) delete c[field]
        else c[field] = field==='outputTokens'?Number(value):value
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
    const list = ['paths', 'readPaths','sendPaths','files', 'tests', 'create','remove','moves','targets', 'choices', 'skills', 'hooks'].includes(key)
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
    if(key==='model'&&n?.kind==='Agent'){
      dest.modelMode='replace'
      for(const field of ['effort','localSteps','localCheck','localDetail'])delete dest[field]
    }
    s.graph = next
    s.analysis = analyze(next)
    const issues = $('#cv-node-issues')
    if (issues) issues.innerHTML = nodeIssues(s)
    if (key === 'model' && n?.kind === 'Agent') {
      delete n.config.effort
      const controls = $('#cv-model-controls')
      if (controls) controls.innerHTML = modelControls(s, n)
    }
    changed()
    $('#cv-detail')._cv = null
    $('#cv-head')._cv = null
    set('foot', foot(s))
    paintToolbar()
    refreshSwarm()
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
    if(editable()&&(el.dataset.cvf==='dir'||el.dataset.cvf==='name'&&el.dataset.global))void settingDefaults.auto()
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
  // Navigate by role without entering the terminal's input stream. A card
  // receives focus first so no keystroke is sent when the user switches panes.
  function navigateRole(ev) {
    if (!isOpen() || !s.graph || !s.run || isBusy() || ev.isComposing || ev.defaultPrevented ||
        ev.ctrlKey || ev.metaKey || ev.altKey || document.querySelector('dialog[open]') ||
        ev.target.closest?.('input,textarea,select,[contenteditable],.xterm,#workbench')) return false
    const card = ev.target.closest?.('#studio [data-part-role]')
    if (!root.contains(ev.target) && !card) return false
    const switchPane = ev.key === 'F6'
    if (!switchPane && !['[',']'].includes(ev.key)) return false
    if (ev.target.closest?.('#cv-detail,#pane,#cv-palette')) return false
    const roles = s.graph.nodes.filter(n=>n.kind==='Agent' && Object.hasOwn(s.run.team?.roles||{},n.id))
    if (!roles.length) return false
    const id = card?.dataset.partRole || ev.target.closest?.('.cv-node')?.dataset.node || s.selected
    const i = roles.findIndex(n=>n.id===id)
    const next = switchPane ? Math.max(i,0) : ev.key===']' ? (i+1)%roles.length :
      i<=0 ? roles.length-1 : i-1
    const target = roles[next].id, originRun = s.run.id
    const toCard = switchPane ? !card : !!card
    ev.preventDefault()
    ev.stopImmediatePropagation()
    choose(target,true)
    if (toCard) app.showParticipant(target)
    requestAnimationFrame(()=>{
      if (!isOpen() || s.run?.id!==originRun || s.selected!==target || document.querySelector('dialog[open]')) return
      const selector = toCard ? '#studio [data-part-role]' : '#cv-nodes .cv-node-head'
      const focus = [...document.querySelectorAll(selector)].find(n=>
        (toCard ? n.dataset.partRole : n.dataset.id)===target && !n.hidden)
      if (!focus || focus.closest('[inert]')) return
      focus.focus({preventScroll:true})
      if (toCard) focus.scrollIntoView({block:'nearest',inline:'nearest'})
      else stage.reveal(active(),true)
    })
    return true
  }
  function quickMenu(ev) {
    if (modal.open || isBusy() || stage.dragging() || !isOpen() || !s.graph) return
    const id = ev.target.closest('[data-node]')?.dataset.node || s.selected
    const n = find(s.graph,id)
    if (!n && !editable()) return
    ev.preventDefault()
    if (!n) return showPalette()
    const grouped = s.group.includes(id)
    const group = grouped && s.group.length>1 ? s.group.length+'개 ' : ''
    const item = (key,label,icon) => cb('quick',label,icon,'wide',`data-key="${key}"`)
    quickTarget = {graph:s.graph,runId:s.run?.id,id}
    dialog((n.label || id)+' · 노드 작업',
      item('node',s.run?'노드 결과':'노드 설정','panel')+item('links','입력과 출력 배선','link')+
      (s.run ? (Object.hasOwn(s.run.team?.roles??{},id)?item('participant','참여 CLI와 질문','terminal'):'') :
        item('group',grouped?'선택에서 제외':'선택에 추가','layers')+
        item('duplicate',group+'복제','copy')+item('remove',group+'삭제','trash')))
  }
  $('#cv-surface').addEventListener('contextmenu',quickMenu)
  function hotkeys(ev) {
    if(navigateRole(ev))return
    if(ev.target.closest?.('#usage-dashboard'))return
    if(ev.target.closest?.('#workbench'))return
    if (document.body.classList.contains('studio-open') && (!s.docked || !root.contains(ev.target))) return
    if (!isOpen() || modal.open || ev.isComposing || isBusy() || stage.dragging()) return
    const key = ev.key.toLowerCase(),
      ctrl = ev.ctrlKey || ev.metaKey
    const input = ev.target.matches('input,select,textarea')
    if (key === 'escape') {
      ev.stopImmediatePropagation()
      clearPick()
      if (s.group.length) {
        s.group = []
        s.selected = ''
      }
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
    if (!ctrl && !ev.altKey && ev.target.closest('#cv-surface')) {
      if ((ev.shiftKey && key==='f10') || key==='contextmenu') return quickMenu(ev)
      if (key==='home' || key==='end') {
        ev.preventDefault()
        const nodes = [...root.querySelectorAll('.cv-node-head')]
        nodes.at(key==='home'?0:-1)?.focus({preventScroll:true})
        return
      }
      if (key===' ' && ev.shiftKey && editable() && ev.target.closest('.cv-node-head')) {
        ev.preventDefault()
        return ui.group(ev.target.closest('[data-node]').dataset.node)
      }
    }
    if (ctrl && key === 's') {
      ev.preventDefault()
      $('[data-cv="save"]')?.click()
      return
    }
    const pan = key.startsWith('arrow')
    if (ctrl && key === 'a' && editable() && ev.target.closest('#cv-surface')) {
      ev.preventDefault()
      ui.selectMany(s.graph.nodes.map(n=>n.id))
      return
    }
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
      const n = find(s.graph,ev.target.closest('.cv-node')?.dataset.node) || active()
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
  window.addEventListener('pagehide', () => nativeFlow.stop())
  window.addEventListener('pageshow', () => { if (isOpen()) nativeFlow.refresh() })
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
      s.panel = !s.docked && !narrowLast
      paint(true)
    }
    stage.fitAll()
  })
  function sync(run) {
    if (!isOpen() || !s.graph || stage.dragging()) return
    if (s.light !== app.light()) paint(true)
    if(s.run&&s.historyAttempt!==app.historyOf?.(s.run.id,s.selected))paint(true)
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
    importDraft,
    previewSwarm:()=>useTemplate('swarm-nested'),
    projectDraft(data) {
      if((previousDraft?.dirty || (!s.run && s.dirty))&&!window.confirm('저장하지 않은 캔버스 초안을 닫고 업무 초안을 여시겠어요?'))return false
      if(data.workspaceFlow){
        const version=data.workspaceFlow
        if(ofKind(version.graph,'Workspace')?.config?.dir!==data.dir)throw Error('작업 폴더가 달라졌습니다.')
        load(version.graph,version)
        return true
      }
      const reuse=s.graph&&ofKind(s.graph,'Workspace')?.config
      const prior=reuse?.dir===data.dir?reuse:undefined
      const graph=template(data.localOnly?'gemma-team':defaultTemplate,{
        dir:data.dir,goal:data.goal||data.text||'',files:data.files??prior?.files??[],tests:data.tests??prior?.tests??[],
      })
      graph.localOnly=!!data.localOnly
      graph.name=(data.goal||'프로젝트 업무').split('\n')[0].slice(0,48)
      load(graph)
      s.workTicket=data.ticketId?{cardId:data.ticketId,stamp:data.stamp,dir:data.dir,localOnly:data.localOnly}:null
      s.dirty=true
      choose(ofKind(graph,'Workspace').id,true)
      paint()
      toast('업무 초안을 열었습니다. 작업 파일, 모델, 전송 범위를 확인하세요.')
      return true
    },
    summary:()=>isOpen()&&s.graph?{graph:s.graph,profiles:s.profiles,selected:s.selected,runId:s.run?.id,docked:s.docked,analysis:s.analysis}:null,
    chooseNode:id=>{if(isOpen()&&s.graph&&find(s.graph,id)){s.panel=true;choose(id,true);paint(true)}},
    runId:()=>isOpen()?s.run?.id:null,
    selection:()=>s.selected,
    lastNode:id=>views.get(id)?.selected || (sessionStorage.ddNode?.startsWith(id+'/')?sessionStorage.ddNode.slice(id.length+1):''),
    center:()=>{if(isOpen() && !stage.dragging() && active())stage.reveal(active())},
    follow(run,role){
      if(!run?.input?.graph)return
      if(!isOpen()||s.run?.id!==run.id) void open(run)
      if(s.run?.id===run.id && role && s.selected!==role) choose(role,true,false)
    },
    events(data){
      if(!s.run || s.run.id!==data?.runId || !s.docked)return
      const key=frame=>JSON.stringify([frame?.revision,frame?.console?.revision,frame?.console?.turns?.map(t=>[t.call,t.placed,t.submitted,t.attached,t.changing])])
      if(key(s.live)===key(data))return
      s.live=data
      refreshSwarm()
      if(!stage.dragging())stage.paint()
    },
    dock(on){
      if(!!s.docked===on)return
      s.docked=on
      if(on){ s.fullPanel=s.panel;s.panel=false }
      else {s.panel=!!s.fullPanel;s.live=null}
      paint(true)
      requestAnimationFrame(()=>{
        if(!isOpen()||!s.graph)return
        if(active())stage.reveal(active())
        else stage.fitAll(true)
      })
    },
    rulePlan,
    replan:(run,fixed)=>replace(()=>{
      previousDraft=null
      load(fixed?draftGraph(fixed):copy(run.input.graph))
      if (run.manualSelection?.requested && run.state==='cancelled') s.dirty=true
      toast('기존 흐름을 새 초안으로 열었습니다. 훅과 전송 범위를 확인한 뒤 새 계획을 작성하세요.')
    }),
    workspace: () => (isOpen() && s.graph ? ofKind(s.graph, 'Workspace')?.config.dir : undefined),
    open,
    action,
    sync,
    hide() {
      nativeFlow.stop()
      remember()
      root.hidden = true
      document.body.classList.remove('cv-open')
    },
  }
}

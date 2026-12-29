import { e, icon, errorText } from './ui.js'

const key = 'daydream.layouts.1'
const panels = ['', 'workspace', 'guide', 'board', 'history', 'usage', 'review']
const clamp = (n, min, max, d) => (Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : d)
export function cleanLayout(data = {}) {
  return {
    ratio: clamp(data?.ratio, 30, 70, 48),
    width: clamp(data?.width, 360, 660, 420),
    pinned: data?.pinned !== false,
    tab: panels.includes(data?.tab) ? data.tab : '',
    mode: ['grid', 'columns', 'rows'].includes(data?.mode) ? data.mode : 'grid',
    compact: data?.compact === true,
    split: data?.split === true,
    reversed: data?.reversed === true,
    inspector: clamp(data?.inspector, 22, 75, 39),
    board: clamp(data?.board, 160, 420, 256),
    detail: clamp(data?.detail, 275, 760, 440),
  }
}
export function presets(raw) {
  let data
  try {
    data = JSON.parse(raw)
  } catch {
    return []
  }
  return Array.isArray(data)
    ? data
        .filter((p) => typeof p?.name === 'string' && p.name.trim())
        .slice(0, 9)
        .map((p) => ({ ...cleanLayout(p), name: p.name.trim().slice(0, 36) }))
    : []
}
export function filterTools(items, input) {
  const words = input.trim().toLowerCase().split(/\s+/)
  return items.filter((item) =>
    words.every((w) => [item.name, item.text, item.shortcut].join(' ').toLowerCase().includes(w)),
  )
}
export function desktopTools(menu, api) {
  const { toast, desk, editor, studio, visibleRun, visibleRole } = api
  const body = document.body,
    $ = (s) => menu.querySelector(s)
  const lang = () => document.documentElement.lang === 'en'
  const t = (kr, en) => (lang() ? en : kr)
  let dimensions = cleanLayout(presets(localStorage.getItem('dd.window'))[0])
  const resize = () => {
    body.classList.toggle('dd-dense', dimensions.compact)
    body.classList.toggle('dd-reversed', dimensions.reversed)
    for (const k of ['board', 'detail', 'inspector']) {
      body.style.setProperty('--dd-' + k, dimensions[k] + (k === 'inspector' ? 'dvh' : 'px'))
      document.querySelector('.dd-' + k + '-handle')?.setAttribute('aria-valuenow', dimensions[k])
    }
    localStorage.setItem('dd.window', JSON.stringify([{ name: 'window', ...dimensions }]))
  }
  resize()
  const snapshot = () =>
    cleanLayout({
      ...dimensions,
      ...desk.layout(),
      split: body.classList.contains('dd-split'),
      ratio: Number(localStorage.ddCanvasWidth) || 48,
      mode: body.dataset.liveLayout || localStorage.ddLiveLayout || 'grid',
    })
  const updateLayout = (data) => {
    const next = cleanLayout({ ...snapshot(), ...data })
    if (desk.applyLayout(next) === false) return
    dimensions = next
    resize()
    localStorage.ddCanvasWidth = next.ratio
    localStorage.ddLiveLayout = next.mode
    body.dataset.liveLayout = next.mode
    window.dispatchEvent(new CustomEvent('daydream:live-layout', { detail: next }))
    const run = visibleRun()
    if (next.split && run?.input.graph && run.team && !body.classList.contains('dd-split'))
      studio.showRole(visibleRole())
    else if (!next.split && body.classList.contains('dd-split')) studio.hide()
    requestAnimationFrame(() => {
      window.dispatchEvent(new Event('resize'))
      editor.center()
    })
  }
  function save() {
    const name = window
      .prompt(t('화면 배치 이름', 'Name this layout'), t('내 작업 화면', 'My layout'))
      ?.trim()
      .slice(0, 36)
    if (!name) return
    const old = presets(localStorage.getItem(key))
    if (
      old.some((v) => v.name === name) &&
      !confirm(t('기존 배치를 덮어쓸까요?', 'Replace existing layout?'))
    )
      return
    if (old.length === 9 && !old.some((v) => v.name === name))
      return toast(t('저장된 배치를 하나 지운 뒤 다시 시도하세요.', 'Delete a saved layout to free a slot.'))
    localStorage.setItem(
      key,
      JSON.stringify([{ ...snapshot(), name }, ...old.filter((v) => v.name !== name)]),
    )
    toast(t('배치를 저장했습니다.', 'Layout saved.'))
  }
  function remove(name) {
    if (confirm(t('이 화면 배치를 삭제할까요?', 'Remove this layout?')))
      localStorage.setItem(
        key,
        JSON.stringify(presets(localStorage.getItem(key)).filter((v) => v.name !== name)),
      )
  }
  const displayPanel = (tab) => desk.applyLayout({ ...desk.layout(), tab })
  const shape = (ratio, mode, tab) => () => updateLayout({ ratio, mode, tab, split: true })
  function actions() {
    const list = []
    const put = (id, glyph, kr, en, run, shortcut = '') =>
      list.push({ id, glyph, name: t(kr, en), text: t(en, kr), run, shortcut })
    put(
      'workspace',
      'folder',
      '작업 공간 · 파일과 Git',
      'Workspace · Files & Git',
      () => displayPanel('workspace'),
      'Alt+1',
    )
    put(
      'canvas',
      'flow',
      '워크플로우 캔버스',
      'Workflow canvas',
      () => {
        studio.hide()
        if (!editor.isOpen()) return api.go('canvas')
      },
      'Alt+2',
    )
    put(
      'studio',
      'terminal',
      '라이브 스튜디오 · CLI 분할',
      'Live studio · Split view',
      () => api.go('studio'),
      'Alt+3',
    )
    put(
      'usage',
      'usage',
      '사용량 대시보드',
      'Usage dashboard',
      () => document.querySelector('#rail [data-usage-dashboard]')?.click(),
      'Alt+4',
    )
    put('focus', 'monitor', '집중 화면', 'Focus view', api.focus, 'Alt+5')
    put(
      'planning',
      'usage',
      '분석 · 모델 배정과 예측',
      'Analysis · Routing and forecasts',
      api.planning,
      'Alt+6',
    )
    put('resources', 'monitor', 'PC 자원 · 작업 대기열', 'PC resources and queue', api.resources, 'Alt+7')
    if (visibleRun()) {
      put('changes', 'code', '현재 역할의 변경 보기', 'Changes for this role', () => api.showDetails(0))
      put('checks', 'check', '기록·검사', 'History and checks', () => api.showDetails(1))
      if (visibleRun().team)
        put('consult', 'chat', '협업 흐름과 동료에게 질문', 'Team and advice', () => studio.showExchange())
    }
    for (const [tab, kr, en] of [
      ['board', '결정·업무', 'Decisions and tasks'],
      ['history', '흐름·복구', 'History and recovery'],
      ['review', '누적 리뷰', 'Combined review'],
      ['guide', '시작 안내', 'Getting started'],
    ])
      put(tab, 'panel', kr, en, () => displayPanel(tab))
    for (const [act, glyph, kr, en] of [
      ['bots', 'bot', '개인 봇 · 자동화', 'Bots and automation'],
      ['skills', 'layers', '스킬 관리', 'Skills'],
      ['remote', 'phone', '휴대폰 연결', 'Phone pairing'],
      ['theme', 'sun', '밝은 테마 · 어두운 테마', 'Toggle color theme'],
    ])
      put(act, glyph, kr, en, () => api.go(act))
    put('dense', 'layers', '화면 밀도 변경', 'Toggle compact view', () => {
      dimensions.compact = !dimensions.compact
      resize()
    })
    put('swap', 'panel', '캔버스와 CLI 위치 맞바꾸기', 'Swap canvas and CLI sides', () =>
      updateLayout({ reversed: !dimensions.reversed, split: true }),
    )
    put('save', 'save', '현재 화면 배치 저장', 'Save layout', save)
    for (const p of presets(localStorage.getItem(key))) {
      put('custom-' + list.length, 'panel', '배치 열기 · ' + p.name, 'Restore · ' + p.name, () =>
        updateLayout(p),
      )
      put('remove-' + list.length, 'close', '배치 삭제 · ' + p.name, 'Remove · ' + p.name, () =>
        remove(p.name),
      )
    }
    put('default', 'refresh', '기본 화면 배치 복원', 'Reset panel layout', () => updateLayout(cleanLayout()))
    put('update', 'download', '버전 및 업데이트', 'Version and updates', () => api.updates())
    put('language', 'globe', 'English · 언어 전환', '한국어 · Switch language', () => api.language())
    const required = {
      canvas: 'canvas',
      bots: 'personal_bots',
      skills: 'skill_management',
      remote: 'mobile_remote',
    }
    return list.filter(({ id }) => !required[id] || api.features.has(required[id]))
  }
  const layouts = [
    ['canvas', '캔버스 중심', 'Canvas', shape(64, 'rows', '')],
    ['team', '팀과 CLI', 'Team', shape(35, 'grid', '')],
    ['review', '리뷰와 기록', 'Review', shape(48, 'columns', 'review')],
  ]
  let results = [],
    position = 0
  function highlight() {
    menu
      .querySelectorAll('[data-option]')
      .forEach((el, i) => el.setAttribute('aria-selected', String(position === i)))
    const row = $('[aria-selected=true]')
    if (row) {
      $('input').setAttribute('aria-activedescendant', row.id)
      row.scrollIntoView({ block: 'nearest' })
    } else $('input').removeAttribute('aria-activedescendant')
  }
  function render() {
    position = 0
    results = filterTools(actions(), $('input').value)
    $('#dd-choices').innerHTML =
      results
        .map(
          (x, i) =>
            `<button type="button" id="dd-opt-${i}" role="option" data-option="${i}" tabindex="-1">${icon(x.glyph)}<span>${e(x.name)}</span>${x.shortcut ? ' <kbd>' + x.shortcut + '</kbd>' : ''}</button>`,
        )
        .join('') || `<p>${t('일치하는 명령이 없습니다.', 'No matching commands.')}</p>`
    highlight()
  }
  async function invoke(fn) {
    if (!fn || !api.available()) return
    menu.close()
    try {
      await fn()
    } catch (err) {
      toast(errorText(err.message))
    }
  }
  function show() {
    if (!api.available()) return
    if (menu.open) return menu.close()
    menu.innerHTML = `<header><h2 id="dd-command-title">${t('명령 팔레트', 'Commands')}</h2><button type="button" data-quit>Esc</button></header>
    <div class="dd-search">${icon('search')}<input type="search" role="combobox" aria-label="${t('명령 검색', 'Search commands')}" aria-expanded="true" aria-controls="dd-choices" autocomplete="off" placeholder="${t('기능, 패널, 저장한 배치 검색', 'Search tools, panels and layouts')}"></div>
    <div class="dd-layouts">${layouts.map(([id, kr, en], i) => `<button type="button" data-shape="${i}"><i class="dd-mini ${id}"></i>${t(kr, en)}</button>`).join('')}<button type="button" data-save>${icon('save')}${t('배치 저장', 'Save layout')}</button></div>
    <div id="dd-choices" role="listbox" aria-label="${t('명령', 'Commands')}"></div>`
    menu.showModal()
    $('input').focus()
    render()
  }
  menu.addEventListener('input', render)
  menu.addEventListener('click', (evt) => {
    const b = evt.target.closest('button')
    if (!b) return
    if (b.hasAttribute('data-quit')) return menu.close()
    if (b.hasAttribute('data-save')) return invoke(save)
    if (b.hasAttribute('data-shape')) return invoke(layouts[Number(b.dataset.shape)]?.[3])
    void invoke(results[Number(b.dataset.option)]?.run)
  })
  document.addEventListener(
    'click',
    (evt) => {
      if (evt.target.closest?.('[data-daydream-menu]')) {
        evt.preventDefault()
        evt.stopPropagation()
        show()
      }
    },
    true,
  )
  window.addEventListener(
    'keydown',
    (ev) => {
      if (
        ev.isComposing ||
        ev.defaultPrevented ||
        ev.target.closest?.('.xterm,.xterm-helper-textarea,[contenteditable=true]')
      )
        return
      if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey && ev.code === 'KeyK') {
        if (api.available()) {
          ev.preventDefault()
          ev.stopPropagation()
          show()
        }
        return
      }
      if (menu.open) {
        ev.stopPropagation()
        if (ev.target !== $('input')) return
        if (['ArrowDown', 'ArrowUp'].includes(ev.key) && results.length) {
          ev.preventDefault()
          position = (position + results.length + (ev.key === 'ArrowDown' ? 1 : -1)) % results.length
          highlight()
        }
        if (ev.key === 'Enter') {
          ev.preventDefault()
          void invoke(results[position]?.run)
        }
        return
      }
      if (
        !ev.altKey ||
        ev.ctrlKey ||
        ev.metaKey ||
        ev.shiftKey ||
        !api.available() ||
        ev.target.closest?.('input,select,textarea')
      )
        return
      const item = actions().find((x) => x.shortcut === 'Alt+' + ev.key)
      if (item) {
        ev.preventDefault()
        ev.stopPropagation()
        void invoke(item.run)
      }
    },
    true,
  )
  setupResizers(body, () => dimensions, resize, t)
}

function setupResizers(body, read, resize, t) {
  for (const [id, ko, en, lo, hi] of [
    ['board', '실행 목록 너비', 'Run list width', 160, 420],
    ['detail', '상세 패널 너비', 'Inspector width', 275, 760],
    ['inspector', '변경 패널 높이', 'Changes panel height', 22, 75],
  ]) {
    const handle = document.createElement('div')
    const vertical = id !== 'inspector'
    handle.className = 'dd-handle dd-' + id + '-handle'
    handle.tabIndex = 0
    handle.setAttribute('role', 'separator')
    handle.setAttribute('aria-orientation', vertical ? 'vertical' : 'horizontal')
    handle.setAttribute('aria-valuemin', lo)
    handle.setAttribute('aria-valuemax', hi)
    handle.setAttribute('aria-label', t(ko, en))
    handle.setAttribute('aria-valuenow', read()[id])
    body.append(handle)
    function adjust(value) {
      read()[id] = clamp(value, lo, hi, cleanLayout()[id])
      handle.setAttribute('aria-valuenow', read()[id])
      resize()
    }
    handle.onpointerdown = (ev) => handle.setPointerCapture(ev.pointerId)
    handle.onpointermove = (ev) => {
      if (!handle.hasPointerCapture(ev.pointerId)) return
      const el = document.getElementById(id === 'board' ? 'side' : id === 'detail' ? 'shell' : 'canvas')
      const box = el.getBoundingClientRect()
      adjust(
        id === 'board'
          ? ev.clientX - box.left
          : vertical
            ? box.right - ev.clientX
            : ((box.bottom - ev.clientY) * 100) / innerHeight,
      )
    }
    handle.ondblclick = () => adjust(cleanLayout()[id])
    handle.onkeydown = (ev) => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp'].includes(ev.key)) return
      ev.preventDefault()
      adjust(
        read()[id] +
          (ev.key === 'ArrowRight' || ev.key === 'ArrowDown' ? 1 : -1) *
            (id === 'board' ? 12 : vertical ? -12 : -2),
      )
    }
  }
}

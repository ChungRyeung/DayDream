import { e, filename, tasks, roleName, providers, label, errorText } from './ui.js'
import { testRunner } from './graph.js'
import { usageBadge } from './usage-report.js'

const button = (key, title, value = '', css = '') =>
  `<button type="button" class="tiny ${css}" data-ws="${key}" data-value="${e(value)}">${e(title)}</button>`
const projectKey = (dir) =>
  String(dir ?? '')
    .replaceAll('\\', '/')
    .replace(/\/+$/, '')
    .toLowerCase()
const same = (a, b) => !!a && projectKey(a) === projectKey(b)
const attrs = (key) => `[data-ws="${key}"]`
const date = (at) => new Date(at).toLocaleString('ko-KR', { dateStyle: 'short', timeStyle: 'short' })
const sourceFor = (graph) => graph?.nodes.find((n) => n.kind === 'Workspace')?.config
const note = (t) => `<p class="note">${e(t)}</p>`
const prettyIssue = (key) =>
  ({
    BRANCH_FILE_MISSING: '선택한 커밋에 이 파일이 없습니다.',
    GIT_SOURCE_CHANGED: 'Git 기준이 바뀌었습니다. 버전 목록을 다시 여세요.',
    FILE_TOO_LARGE: '128 KiB 이하의 파일만 비교할 수 있습니다.',
    DESTINATION_EXISTS: '이미 있는 폴더입니다. 다른 이름을 지정하세요.',
    STALE_HANDOFF: '편집 차례가 바뀌었습니다. 기록을 확인하세요.',
    PROJECT_POLICY_MISMATCH: '등록한 작업 범위를 확인하세요.',
    WORKSPACE_CHANGED: '폴더 또는 파일이 변경되었습니다. 다시 확인하세요.',
    UNSAFE_EDIT: '변경이 없거나 민감한 값이 포함되어 있습니다.',
    UNSUPPORTED_WORKTREE: '공유 Git 작업 트리에서는 원본 저장소의 작업 공간을 먼저 열어 주세요.',
    OUT_OF_SCOPE: '프로젝트에 허용된 파일과 역할만 선택할 수 있습니다.',
  })[key] || errorText(key)

// Deduplicate complete notes, never pieces of code or portions of model output.
export function compactNotes(notes) {
  const before = notes.join('\n\n')
  const after = [...new Set(notes.map((n) => n.trim()).filter(Boolean))].join('\n\n')
  const bytes = (s) => new TextEncoder().encode(s).length
  return { before, after, saved: bytes(before) - bytes(after), original: bytes(before), final: bytes(after) }
}
export function preserveEol(before, next) {
  const old = before.match(/\r\n|\r|\n/g) || []
  const types = new Set(old)
  if (types.size > 1) throw Error('줄바꿈 형식이 여러 가지인 파일은 외부 편집기에서 수정하세요.')
  return next.replace(/\r\n|\r|\n/g, old[0] || '\n')
}
export function gitChoices(data) {
  const groups = [
    ...data.branches.map((b) => ({ ...b, title: 'Branch · ' + b.name })),
    ...data.trees
      .filter((t) => !t.prunable)
      .map((t) => ({ ...t, title: 'Worktree · ' + (t.branch || 'HEAD') + ' · ' + t.dir })),
  ]
  return groups.filter((x) => x.source && !/^0+$/.test(x.commit))
}
export function changePreview(before, next) {
  const prior = before.split(/\r\n|\n|\r/),
    after = next.split(/\r\n|\n|\r/)
  let start = 0,
    end = 0
  while (start < prior.length && prior[start] === after[start]) start++
  while (
    end < Math.min(prior.length, after.length) - start &&
    prior[prior.length - end - 1] === after[after.length - end - 1]
  )
    end++
  return `<h3>수정 전 · ${start + 1}행부터</h3>
    <pre class="ws-minus">${e(prior.slice(start, prior.length - end).join('\n'))}</pre><h3>수정 후</h3>
    <pre class="ws-plus">${e(after.slice(start, after.length - end).join('\n'))}</pre>`
}
export function fileRows(rows, query, limit = 80) {
  const q = query.trim().toLowerCase().split(/\s+/)
  const found = rows.filter((r) => q.every((s) => r.path.toLowerCase().includes(s)))
  return { total: found.length, rows: found.slice(0, limit) }
}
export function mountWorkspace(el, ctx) {
  const dir = ctx.dir()
  const $ = (sel) => el.querySelector(sel)
  const runs = () =>
    ctx.runs().filter((r) => same(r.input?.dir, dir) && !r.collected && r.sessionState !== 'deleted')
  const current = () => (same(dir, ctx.current()?.input?.dir) ? ctx.current() : null)
  const send = (action, body = {}) => ctx.post('/project-workspace/' + action, { dir, ...body })
  const tabs = { home: '프로젝트', files: '파일', git: 'Git', context: '컨텍스트' }
  const selected = new Set()
  let closed = false,
    busy = false,
    view = 'home',
    folders = [],
    list,
    limit = 80,
    editing,
    copy,
    git,
    result,
    editorRun,
    comparison

  const live = () => !closed && el.isConnected && dir === ctx.dir()
  el.innerHTML = `<div class="ws-tools">${Object.entries(tabs)
    .map(([key, title]) => button('tab', title, key))
    .join('')}</div>
    <div class="ws-message" role="status" aria-live="polite"></div><div class="ws-body"></div>`
  const body = $('.ws-body')
  const message = (text, error = false) => {
    const m = $('.ws-message')
    m.classList.toggle('bad', error)
    m.textContent = text
  }
  function dirty() {
    return !!$('[data-ws-dirty]')
  }
  function canLeave() {
    return !dirty() || window.confirm('저장하지 않은 편집 초안을 닫을까요?')
  }
  const warn = (event) => {
    if (dirty()) {
      event.preventDefault()
      event.returnValue = ''
    }
  }
  window.addEventListener('beforeunload', warn)
  const row = (p, buttons) => `<section class="ws-box">${p}<div class="ws-actions">${buttons}</div></section>`
  const runButton = (r) => `<button type="button" data-ws="resume" data-value="${e(r.id)}" class="ws-link">
    <strong>${e(r.input.goal?.slice(0, 72))}</strong><small>${label(r.state)} · ${e(r.id.slice(0, 8))}</small></button>`
  async function home() {
    const data = await ctx.get('/project-workspace/recent')
    if (!live()) return
    folders = data.folders
    const pinned = folders.find((f) => same(f.dir, dir))
    const now = current()
    const history = runs()
    body.innerHTML = `<h3>작업 폴더</h3>
      <form class="ws-new"><label>폴더의 전체 경로<input name="ws-folder" type="text" autocomplete="off" required value="${e(dir)}"></label>
      <div class="ws-actions"><label><input type="checkbox" name="ws-local"> 로컬 전용</label><button type="submit" class="tiny primary">새 캔버스</button></div></form>
      ${
        dir
          ? row(
              `<b>${e(filename(dir))}</b> · 실행 ${history.length}건`,
              button('remember', now ? '현재 실행과 역할 기억' : '폴더 기억') +
                button('team', '팀 구성 지정') +
                (pinned?.flow ? button('flow', '기본 팀 열기 · v' + pinned.version, pinned.id) : '') +
                button('skills', '스킬 관리') +
                button('hooks', '훅과 스킬 확인'),
            )
          : ''
      }
      <div data-ws-tools></div>
      <h3>기억한 폴더 · ${folders.length}</h3>
      ${
        folders
          .map((f) =>
            row(
              `<strong>${e(filename(f.dir))}</strong> · ${date(f.at)}
        <small>${e(f.dir)}</small>`,
              button('folder', '열기', f.id) +
                (f.run ? button('saved', '실행 이어보기', f.id) : '') +
                (f.flow ? button('flow', '팀 v' + f.version, f.id) : '') +
                button('forget', '목록에서 빼기', f.id, 'plain'),
            ),
          )
          .join('') || note('기억한 폴더와 실행 위치는 이 PC의 프로필에 최대 24개까지 저장합니다.')
      }
      <h3>이 폴더의 실행</h3>${history.slice(0, 15).map(runButton).join('') || note('아직 실행한 작업이 없습니다.')}
      ${history.length ? button('history', '전체 기록과 복구') : ''}
      <details><summary>다른 최근 프로젝트</summary>
      ${[
        ...new Map(
          ctx
            .runs()
            .filter((r) => !r.collected && r.sessionState !== 'deleted' && !same(r.input.dir, dir))
            .map((r) => [projectKey(r.input.dir), r.input.dir]),
        ).values(),
      ]
        .slice(0, 16)
        .map((d) => `<div class="ws-box"><small>${e(d)}</small>${button('prior', '새 초안 열기', d)}</div>`)
        .join('')}</details>`
    $('.ws-new').onsubmit = (event) => {
      event.preventDefault()
      invoke('new')
    }
  }
  async function openFolder(path, localOnly = false, extra = {}) {
    const out = await send('remember', { dir: path })
    if (!live()) return
    await ctx.draft({ dir: out.folders[0].dir, goal: '', localOnly, ...extra })
  }
  async function team() {
    const { flows } = await ctx.get('/flows')
    if (!live()) return

    $('[data-ws-tools]').innerHTML = `<label>저장한 워크플로우<select data-ws-team>
      ${flows.map((f) => `<option value="${e(f.id)}">${e(f.name)} · v${f.version}</option>`).join('')}</select></label>
      ${note('이 폴더에 저장한 버전을 지정하세요. 이후 버전은 직접 재지정해야 반영됩니다.')}
      <div class="ws-actions">${flows.length ? button('pin-flow', '버전 고정') : ''}${button('unpin', '해제')}${button('library', '저장 목록')}</div>`
  }
  async function openFlow(folder) {
    const record = await ctx.get('/flows/' + folder.flow + '/versions/' + folder.version)
    const path = sourceFor(record.graph)?.dir
    if (!same(path, folder.dir)) throw Error('OUT_OF_SCOPE')
    if (live()) await ctx.draft({ dir: path, workspaceFlow: record })
  }
  async function resources() {
    const data = await send('resources')
    if (!live()) return
    const tools = data.resources || data
    const section = (name, items = []) =>
      `<h4>${name}</h4>${items.map((item) => row(`<b>${e(item.name || item.id)}</b><small>${e(item.source || item.origin || item.event || '')} · ${e(item.id)}</small>`, '')).join('') || note('발견한 항목이 없습니다.')}`
    $('[data-ws-tools]').innerHTML =
      section('스킬', tools.skills) +
      section('훅', tools.hooks) +
      note('적용할 항목은 에이전트의 스킬·훅 설정에서 선택합니다.')
  }
  async function files() {
    if (!list) list = await ctx.post('/project/index', { dir })
    if (!live()) return
    body.innerHTML = `<h3>파일 탐색기</h3>
      <label>파일명 또는 경로<input data-ws-q type="search" autocomplete="off" placeholder="예: src/ order"></label>
      <div data-ws-count class="note"></div>
      <div class="ws-actions">${button('draft', '선택한 파일로 새 초안', '', 'primary')}${button('reset', '선택 해제')}${button('tab', 'Git 사본', 'git')}</div>
      ${note('파일을 열면 PC에서 직접 편집합니다. 함께 검사할 테스트를 먼저 체크하세요.')}
      <div data-ws-files></div>`
    $('[data-ws-q]').oninput = () => {
      limit = 80
      drawFiles()
    }
    drawFiles()
  }
  function count(total) {
    $('[data-ws-count]').textContent =
      `일치 ${total}개 · 선택 ${selected.size}개${list.truncated ? ' · 일부 목록만 표시' : ''}`
  }
  function drawFiles() {
    const found = fileRows(list.rows, $('[data-ws-q]').value, limit)
    count(found.total)
    $('[data-ws-files]').innerHTML =
      found.rows
        .map(
          (
            r,
          ) => `<div class="ws-file"><input type="checkbox" value="${e(r.path)}" aria-label="${e(r.path)} 선택" ${selected.has(r.path) ? 'checked' : ''}>
      <button class="ws-link" type="button" data-ws="read" data-value="${e(r.path)}">${e(r.path)}<small>${testRunner(r.path) || '파일'} · ${r.bytes.toLocaleString()} B</small></button></div>`,
        )
        .join('') + (found.total > limit ? button('more', '더 보기') : '')
    $('[data-ws-files]').onchange = (ev) => {
      if (ev.target.type !== 'checkbox') return
      if (ev.target.checked) selected.add(ev.target.value)
      else selected.delete(ev.target.value)
      count(found.total)
    }
  }
  async function read(path) {
    const tests = [...selected].filter((p) => p !== path && testRunner(p))
    const data = await send('read', { path, tests })
    if (!live()) return
    editing = data
    comparison = null
    editorRun = null
    body.innerHTML = `<div class="ws-actions">${button('back', '목록')}<b data-no-translate>${e(path)}</b>${list.git ? button('git-versions', 'Git 버전 비교') : ''}</div>
      <div data-ws-versions></div>
      <textarea aria-label="코드 편집" spellcheck="false" class="ws-editor" ${data.writable ? '' : 'readonly'}></textarea>
      ${
        data.writable
          ? note(
              data.input.tests.length
                ? '선택한 테스트 · ' + data.input.tests.join(' · ')
                : '테스트가 없어 제안만 가능합니다. 원본을 바꾸려면 목록에서 테스트를 먼저 선택하세요.',
            )
          : note('등록된 정책에 따라 읽기만 허용합니다.')
      }
      ${data.writable ? button('preview-edit', '변경 검토') : ''}
      <div data-ws-preview></div>`
    const field = $('.ws-editor')
    field.value = data.content
    const initial = field.value
    field.oninput = () => {
      field.toggleAttribute('data-ws-dirty', field.value !== initial)
      $('[data-ws-preview]').replaceChildren()
      result = null
    }
  }
  async function versions() {
    if (editorRun) return
    const data = await send('git')
    if (!live()) return
    comparison = null
    const choices = gitChoices(data),
      out = $('[data-ws-versions]')
    if (!choices.length) {
      out.innerHTML = note('비교할 커밋이 없습니다.')
      return
    }
    out.innerHTML = `<label>브랜치 또는 작업 트리 커밋<select data-ws-version data-no-translate>
      ${choices.map((x) => `<option value="${e(x.source)}">${e(x.title)} · ${e(x.commit.slice(0, 10))}</option>`).join('')}
      </select></label>${note('디스크 원본과 커밋을 비교합니다. 편집 중인 초안과 다른 작업 트리의 미커밋 변경은 제외합니다.')}
      ${button('compare-version', '현재 파일과 비교')}<div data-ws-version-preview></div>`
    $('[data-ws-version]').onchange = () => {
      comparison = null
      $('[data-ws-version-preview]').replaceChildren()
    }
  }
  async function compareVersion(use = false) {
    const field = $('.ws-editor'),
      version = $('[data-ws-version]'),
      source = version.value
    const out = $('[data-ws-version-preview]'),
      before = field.value
    const file = editing,
      prior = comparison
    if (editorRun || !file || !source) return
    if (use) {
      if (!file.writable || !prior || prior.source !== source || field.readOnly) return
      if (dirty() && !window.confirm('편집 중인 초안을 이 커밋의 내용으로 교체할까요?')) return
    }
    comparison = null
    out.replaceChildren()
    const r = await send('compare', {
      path: file.path,
      tests: file.input.tests,
      expected: file.hash,
      expectedHash: file.expectedHash,
      revision: file.revision,
      source,
      confirm: use ? prior.fingerprint : undefined,
    })
    if (!live() || file !== editing || source !== version.value) return
    const next = preserveEol(file.content, r.content)
    if (use) {
      if (!r.writable || prior.fingerprint !== r.fingerprint || field.value !== before)
        throw Error('WORKSPACE_CHANGED')
      field.value = next
      field.oninput()
      previewEdit()
      field.focus()
      return
    }
    if (file.content === next) {
      out.innerHTML = note('변경한 줄이 없습니다.')
      return
    }
    comparison = { source, fingerprint: r.fingerprint }
    out.innerHTML = `<small>Git · ${e(r.commit.slice(0, 12))}</small>${changePreview(file.content, next)}
      ${file.writable && r.writable ? button('use-version', '편집 초안으로 가져오기') : ''}`
  }
  function previewEdit() {
    const next = preserveEol(editing.content, $('.ws-editor').value)
    if (next === editing.content) return message('변경한 줄이 없습니다.')
    const scope = editing.input.tests.length ? 'applicable' : 'proposal_only'
    result = {
      next,
      body: {
        ...editing.input,
        expectedHash: editing.expectedHash,
        recipe: 'single',
        scope,
        goal: 'PC에서 직접 편집 · ' + editing.path,
        provider: 'manual',
        allowSend: true,
      },
    }
    $('[data-ws-preview]').innerHTML = `${changePreview(editing.content, next)}
      ${note('모델 호출 없이 선택한 코드와 테스트로 수동 실행을 만듭니다. 편집 사본만 제출하며 원본 반영에는 별도 검토가 필요합니다.')}
      ${button('submit-edit', scope === 'applicable' ? '사본 제출 후 검사 검토' : '제안으로 제출', '', 'primary')}`
  }
  async function submitEdit() {
    const change = result
    if (!change || !editing?.writable || !live()) return
    const field = $('.ws-editor'),
      file = editing
    field.readOnly = true
    try {
      const plan = await ctx.post('/plan', change.body)
      const planHash = plan.planHash || plan.context?.planHash
      if (!live() || !planHash || change !== result) throw Error('WORKSPACE_CHANGED')
      const run = await ctx.manualStart({ ...change.body, planHash })
      editorRun = run.id
      let state = run
      for (let i = 0; i < 80 && live() && state.state !== 'waiting_handoff'; i++) {
        if (['stopped', 'failed', 'unknown', 'cancelled'].includes(state.state)) break
        await new Promise((r) => setTimeout(r, 250))
        state = await ctx.get('/runs/' + run.id)
      }
      if (!live() || state.state !== 'waiting_handoff') throw Error('STALE_HANDOFF')
      const version = state.stateVersion
      await send('edit', {
        runId: run.id,
        path: file.path,
        expected: file.hash,
        version,
        content: change.next,
      })
      if (!live()) throw Error('STALE_HANDOFF')
      await ctx.post('/runs/' + run.id + '/handoff', { stateVersion: version })
      field.removeAttribute('data-ws-dirty')
      await ctx.refreshRuns()
      if (live()) {
        ctx.close()
        await ctx.jump(run.id)
      }
    } catch (err) {
      if (live()) {
        if (editorRun) {
          $('[data-ws-preview]').innerHTML =
            note('수동 실행이 이미 있습니다. 재제출 전에 이 실행의 편집 사본과 상태를 확인하세요.') +
            button('inspect-edit', '실행 열기', editorRun)
          $(attrs('preview-edit')).disabled = true
        } else field.readOnly = false
      }
      throw err
    }
  }
  async function gitView() {
    const data = await send('git')
    if (!live()) return
    git = data
    if (!git.git) {
      body.innerHTML = note('일반 폴더입니다. 브랜치와 작업 트리는 Git 프로젝트에서 확인할 수 있습니다.')
      return
    }
    body.innerHTML = `<h3>로컬 브랜치 · ${git.branches.length}</h3>
      <select aria-label="사본의 기준 브랜치" data-ws-branch>${git.branches.map((b) => `<option value="${e(b.name)}" ${b.current ? 'selected' : ''}>${b.current ? '현재 · ' : ''}${e(b.name)} · ${b.commit.slice(0, 8)}</option>`).join('')}</select>
      <h3>작업 트리 · ${git.trees.length}</h3>
      ${git.trees
        .map((t) =>
          row(
            `<b>${e(t.branch || '분리된 HEAD')} · ${t.commit.slice(0, 8)}</b>
        <small>${e(t.dir)} ${t.locked ? ' · 잠금' : ''}${t.prunable ? ' · 정리 대상' : ''}</small>`,
            git.branches.some((b) => b.name === t.branch)
              ? button('choose-branch', '이 브랜치 선택', t.branch)
              : '',
          ),
        )
        .join('')}
      ${note('연결된 Git 작업 트리는 목록에서만 조회합니다. 함께 쓰는 Git 관리 폴더에 변경을 남기지 않습니다.')}
      <h3>브랜치에서 독립 작업 폴더 만들기</h3>
      ${
        git.canCopy && git.branches.length
          ? `<label>새 폴더·브랜치 이름<input name="ws-target" maxlength="46" placeholder="order-fix"></label>
        ${note('선택한 브랜치의 커밋에서 파일만 복사해 새 Git 저장소를 시작합니다. 기존 이력·원격·미커밋 변경과 설정은 복사하지 않습니다.')}
        <small>${e([...selected].join(' · ') || '파일 탭에서 먼저 선택하세요.')}</small>
        <div class="ws-actions">${button('tab', '파일 선택', 'files')}${selected.size ? button('copy-preview', '사본 검토') : ''}</div>
        <div data-ws-copy></div>`
          : note('활성 프로젝트 정책이 없는 Git 저장소의 최상위 폴더에서 커밋된 파일을 선택하세요.')
      }`
    for (const field of [$('[data-ws-branch]'), $('[name=ws-target]')])
      if (field)
        field.oninput = () => {
          copy = null
          $('[data-ws-copy]')?.replaceChildren()
        }
  }
  async function previewCopy() {
    const request = {
      branch: $('[data-ws-branch]').value,
      target: $('[name=ws-target]').value,
      paths: [...selected],
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,45}$/.test(request.target))
      return message('이름은 영문·숫자로 시작하고 영문·숫자·하이픈·밑줄을 사용하세요.', true)
    const plan = await send('copy', request)
    if (!live()) return
    copy = { ...request, confirm: plan.fingerprint }
    $('[data-ws-copy]').innerHTML = row(
      `<strong>${e(plan.target)}</strong><small>${e(plan.branch.name)} · ${plan.branch.commit.slice(0, 8)} · ${plan.paths.length}개 · ${plan.bytes.toLocaleString()} B</small>`,
      button('copy', '새 폴더 생성', '', 'primary'),
    )
  }
  let original = []
  function roles() {
    const run = current(),
      box = $('[data-ws-roles]')
    if (!box) return
    const agents = ctx.canvas()?.graph?.nodes.filter((n) => n.kind === 'Agent') || []
    box.innerHTML = run
      ? Object.entries(tasks(run))
          .map(([id, t]) => {
            const caption = run.input.graph?.nodes.find((n) => n.id === id)?.label || roleName(id)
            const count = (t.attemptUsage??t.usage)?.input_tokens ?? (!run.team ? run.usage?.input_tokens : undefined)
            const model = t.actualModel || t.model || run.input.model
            const meter = ctx.live()?.runId === run.id ? ctx.live()?.budget?.meters?.[id] : undefined
            return row(
              `<strong>${e(caption)}</strong> ${usageBadge(run, id, ctx.live())}
       <small>${e(providers[t.provider] || t.provider || run.input.provider)} · ${e(model || '기본 모델')}</small>
       <small>회차 누적 입력 ${(count ?? meter?.input)?.toLocaleString() ?? '미보고'} · 최근 호출 문맥 ${meter?.context?.toLocaleString() ?? '미보고'}</small>`,
              `<button type="button" class="tiny" data-desk="usage" data-desk-role="${e(run.team ? id : '')}">호출 보기</button>` +
                (run.team ? button('locate', '역할 선택', id) : button('context-details', '세션 기록')),
            )
          })
          .join('')
      : agents
          .map((a) =>
            row(
              `<b>${e(a.label || a.id)}</b><small>${e(a.config.provider)} · ${e(a.config.model || '기본 모델')}</small>`,
              button('locate', '노드 설정', a.id),
            ),
          )
          .join('') || note('세션을 이어 보거나 새 캔버스를 열어 역할을 확인하세요.')
  }
  async function context() {
    const [board, pins] = await Promise.all([
      ctx.post('/project-board/view', { dir }),
      ctx.post('/flows/memory/list', { dir }),
    ])
    if (!live()) return
    const byId = (id) => board.cards.find((c) => c.id === id)?.title || '알 수 없음'
    original = board.cards.filter((c) => c.decision && c.stage === 'done' && c.ready && !c.localOnly)
    body.innerHTML = `<h3>역할별 입력과 문맥</h3><div data-ws-roles></div>
      <h3>결정 → 기억 → 허용 역할</h3>
      ${
        board.cards
          .filter((c) => c.decision)
          .map((c) => {
            const related = pins.items.filter((p) => !p.unavailable && p.text === c.decision && !c.localOnly)
            const tasks = board.cards.filter((t) => t.depends.some((dep) => dep.id === c.id))
            return row(
              `<b>${e(c.title)}</b>
          <p>${e(c.decision)}</p>
          ${tasks.length ? `<small>↳ 후속 업무 · ${e(tasks.map((t) => t.title).join(', '))}</small>` : ''}
          ${c.references.length ? `<small>참고 · ${e(c.references.map(byId).join(', '))}</small>` : ''}
          <small>${
            c.localOnly
              ? '로컬 전용'
              : related.length
                ? '같은 내용의 기억 → ' +
                  e(
                    related
                      .flatMap((m) => m.roles)
                      .map(roleName)
                      .join(' · '),
                  )
                : '같은 내용의 기억 없음'
          }</small>`,
              button('board', '결정·업무'),
            )
          })
          .join('') || note('결정·업무에서 결론을 저장하면 같은 내용의 기억과 비교할 수 있습니다.')
      }
      <details><summary>고정한 기억 · ${pins.items.length}</summary>
        ${pins.items.map((p) => row(`<p>${e(p.text)}</p><small>${e(p.source)} · ${date(p.expiresAt)} · ${e(p.roles.map(roleName).join(' · '))}</small>`, '')).join('')}</details>
      <h3>다음 실행에 전달할 결정 요약</h3>${note('전달이 허용된 확정 결론만 골라 중복을 제거하고 직접 다듬으세요. 원문은 남고, 기억을 고정한 뒤에도 담당자 연결이 필요합니다.')}
      ${original.map((c, i) => `<label><input type="checkbox" data-ws-include="${i}"> ${e(c.title)}</label>`).join('')}
      ${original.length ? button('compact', '압축 전후 비교') : button('board', '결정 남기기')}
      <div data-ws-compare></div>`
    roles()
  }
  function compact() {
    const notes = Array.from(
      el.querySelectorAll('[data-ws-include]:checked'),
      (t) => original[Number(t.dataset.wsInclude)].decision,
    )
    if (!notes.length) return message('요약할 결론을 선택하세요.')
    const info = compactNotes(notes)
    const out = $('[data-ws-compare]')
    out.innerHTML = `<details><summary>원본 · ${info.original} B</summary><pre>${e(info.before)}</pre></details>
      <label>공유할 요약<textarea data-ws-summary rows="6"></textarea></label>
      <p data-ws-delta></p>${button('memory', '기억 고정 검토')}`
    const field = $('[data-ws-summary]')
    field.value = info.after
    field.oninput = () => {
      const bytes = new TextEncoder().encode(field.value).length
      field.toggleAttribute('data-ws-dirty', field.value !== info.after)
      $('[data-ws-delta]').textContent =
        `${info.original} B → ${bytes} B · ${field.value.length.toLocaleString()} / 2,048자`
      $(attrs('memory')).disabled = !field.value.trim() || field.value.length > 2048
    }
    field.oninput()
  }
  async function tab(key) {
    if (!canLeave()) return
    view = key
    editing = result = copy = comparison = null
    body.innerHTML = note('불러오는 중…')
    for (const b of el.querySelectorAll(attrs('tab'))) b.setAttribute('aria-pressed', b.dataset.value === key)
    if (!dir && key !== 'home') {
      body.innerHTML = note('작업 폴더를 먼저 지정하세요.') + button('tab', '프로젝트 열기', 'home')
      return
    }
    await { home, files, git: gitView, context }[key]()
  }
  async function invoke(action, value = '') {
    if (busy || !live()) return
    message('')
    busy = true
    el.setAttribute('aria-busy', 'true')
    try {
      const folder = folders.find((f) => f.id === value)
      switch (action) {
        case 'tab':
          await tab(value)
          break
        case 'new':
          await openFolder($('[name=ws-folder]').value.trim(), $('[name=ws-local]').checked)
          break
        case 'remember': {
          const run = current()
          await send('remember', { run: run?.id, role: run?.team ? ctx.role() || '' : undefined })
          if (live()) await home()
          break
        }
        case 'forget':
          await ctx.post('/project-workspace/forget', { id: value })
          if (live()) await home()
          break
        case 'folder':
          await openFolder(folder.dir)
          break
        case 'prior':
          await openFolder(value)
          break
        case 'history':
        case 'board':
          ctx.open(action)
          break
        case 'resume':
          await ctx.jump(value)
          break
        case 'saved':
          await ctx.jump(folder.run, folder.role)
          break
        case 'team':
          await team()
          break
        case 'flow':
          await openFlow(folder)
          break
        case 'pin-flow':
        case 'unpin': {
          const flow = action === 'pin-flow' ? $('[data-ws-team]').value : null
          await send('remember', { flow })
          if (live()) await home()
          break
        }
        case 'library':
        case 'skills':
          await ctx.step(action)
          break
        case 'hooks':
          await resources()
          break
        case 'more':
          limit += 80
          drawFiles()
          break
        case 'reset':
          selected.clear()
          drawFiles()
          break
        case 'read':
          await read(value)
          break
        case 'draft': {
          if (!selected.size) return message('초안에 담을 파일을 선택하세요.')
          const files = [...selected].filter((p) => !testRunner(p))
          const tests = [...selected].filter((p) => testRunner(p))
          if (files.length > 32 || tests.length > 8)
            return message('코드 32개, 테스트 8개까지 선택하세요.', true)
          const strict = ctx.canvas()?.graph?.localOnly || current()?.input.localOnly
          await openFolder(dir, !!strict, { files, tests })
          break
        }
        case 'back':
          if (canLeave()) await files()
          break
        case 'git-versions':
          await versions()
          break
        case 'compare-version':
          await compareVersion()
          break
        case 'use-version':
          await compareVersion(true)
          break
        case 'preview-edit':
          previewEdit()
          break
        case 'submit-edit':
          await submitEdit()
          break
        case 'inspect-edit':
          if (canLeave()) {
            await ctx.refreshRuns()
            if (live()) {
              ctx.close()
              await ctx.jump(value)
            }
          }
          break
        case 'choose-branch': {
          const field = $('[data-ws-branch]')
          field.value = value
          field.oninput()
          field.focus()
          break
        }
        case 'copy-preview':
          await previewCopy()
          break
        case 'copy': {
          if (!copy) break
          const made = await send('copy', copy)
          if (live())
            $('[data-ws-copy]').innerHTML = row(
              `<b>새 폴더</b><small>${e(made.target)}</small>`,
              button('prior', '열기', made.target),
            )
          break
        }
        case 'locate':
          ctx.pick(value)
          ctx.selectNode(value)
          break
        case 'context-details':
          ctx.details(3)
          break
        case 'compact':
          if (canLeave()) compact()
          break
        case 'memory':
          await ctx.memory($('[data-ws-summary]').value.trim())
          break
      }
    } catch (err) {
      if (live()) {
        message(prettyIssue(err.message), true)
        if (!body.querySelector('button')) body.innerHTML = button('tab', '다시 시도', view)
      }
    } finally {
      busy = false
      el.removeAttribute('aria-busy')
    }
  }
  el.onclick = (event) => {
    const b = event.target.closest('button[data-ws]')
    if (b && !b.disabled) void invoke(b.dataset.ws, b.dataset.value)
  }
  const cleanup = () => {
    closed = true
    window.removeEventListener('beforeunload', warn)
  }
  cleanup.sync = () => {
    if (live() && view === 'context' && !busy) roles()
  }
  void invoke('tab', 'home')
  return cleanup
}

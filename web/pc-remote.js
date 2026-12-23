import { button, clock, compact, e, errorText, icon, kv, stamp } from './ui.js'

const action = (key, label, glyph = '', css = 'tiny', attrs = '') =>
  button('remote', label, glyph, css, `data-remote="${key}" ${attrs}`)
const active = (p) => ['pending', 'awaiting_pc', 'approved'].includes(p?.status)
const tabs = { devices: '연결·기기', flow: '워크플로우', run: '개별 실행' }
const count = (items) => items.filter((item) => item.shared).length
const title = (row) => (row.version ? row.name + ' · v' + row.version : row.title)

function setup({ enabled, origin, port }) {
  if (enabled)
    return `<div class="rm-row"><div><h3 class="ok">${icon('shield')} 원격 제어 켜짐</h3><code>${e(origin)}</code> · 내부 포트 ${e(port)}</div>${action('disable', '연결 끄기', 'stop')}</div>`
  return `<section class="card">
    <h3>${icon('phone')} 휴대폰에서 실행하고 검토하기</h3>
    <p>PC와 휴대폰을 같은 Tailscale 네트워크에 연결하고 PC에서 Serve를 설정하세요. PC 화면용 8765는 외부에 연결하지 마세요.</p>
    <div class="rm-fields">
      <label>Serve의 HTTPS 주소<input id="rm-origin" type="url" spellcheck="false" placeholder="https://my-pc.example.ts.net" autocomplete="off" value="${e(origin)}"></label>
      <label>내부 포트<input id="rm-port" type="number" min="1024" max="65535" step="1" value="${e(port || 8766)}"></label>
    </div>
    <div class="rm-row"><code id="rm-command"></code>${action('enable', '원격 제어 켜기', 'shield', 'primary')}</div>
  </section>`
}

function drawQr(canvas, matrix) {
  const size = matrix.length + 8
  const unit = Math.ceil(300 / size)
  canvas.width = canvas.height = size * unit
  const context = canvas.getContext('2d')
  context.fillStyle = '#fff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  context.fillStyle = '#000'
  matrix.forEach((row, y) =>
    row.forEach((dark, x) => {
      if (dark) context.fillRect((x + 4) * unit, (y + 4) * unit, unit, unit)
    }),
  )
}

function pairing(p, hasQr) {
  const status = p?.status
  const until = p ? stamp(p.expiresAt) + ' 만료' : ''
  const end = p ? action('deny', '거부', '', 'tiny danger', `data-id="${e(p.id)}"`) : ''
  if (status === 'awaiting_pc')
    return `<h3 class="ask">기기 연결 요청</h3>
      <strong class="rm-name">${e(p.name)}</strong>
      <div class="rm-code">${e(p.code)}</div>
      <p>휴대폰에도 같은 여섯 자리가 표시되는지 확인하세요. 허용한 기기는 공개된 실행의 코드를 보고 변경을 승인할 수 있습니다.</p>
      <div class="rm-row"><small>${until}</small><div class="actions">${end}${action('approve', '번호가 같아요 · 연결 허용', 'check', 'primary', `data-id="${e(p.id)}"`)}</div></div>`
  if (status === 'approved')
    return `<h3>연결을 허용했습니다</h3><p>같은 휴대폰에서 등록을 마쳐 주세요. ${until}</p>`
  if (status === 'pending')
    return `<div class="rm-pair">${hasQr ? '<canvas role="img" aria-label="휴대폰 연결용 일회성 QR"></canvas>' : ''}
      <div><h3>${hasQr ? '이 QR을 휴대폰으로 스캔하세요' : '다른 창에서 QR을 발급했습니다'}</h3>
       <p>휴대폰에서 연결을 요청하면 두 화면에 확인 번호가 나타납니다.</p>
       <small>${until} · 한 번만 사용 가능</small>
       <div class="actions">${end}${action('issue', 'QR 재발급', 'refresh')}</div>
      </div></div>`
  const heading =
    { denied: '연결을 거부했습니다', complete: '휴대폰이 연결되었습니다', expired: 'QR이 만료되었습니다' }[
      status
    ] || '새 기기 등록'
  return `<div class="rm-row"><h3>${e(heading)}</h3>${action('issue', '일회용 QR 발급', 'plus', 'primary')}</div>
    <p>화면 공유를 끄고 스캔하세요. QR은 5분 동안 유효합니다.</p>`
}

function devices(list) {
  const registered = list.filter((d) => d.status === 'active')
  const past = list.filter((d) => d.status !== 'active')
  const row = (d) => `<div class="rm-row rm-item">
    <div><b class="rm-name">${e(d.name)}</b> <small>· ${compact(d.id)}</small>
    <small>마지막 사용 ${clock(d.lastSeen)} · ${d.revokedAt ? clock(d.revokedAt) + ' 해제' : clock(d.expiresAt) + ' 만료'}</small></div>
    ${d.status === 'active' ? action('revoke', '해제', 'unlink', 'tiny', `data-id="${e(d.id)}"`) : ''}
  </div>`
  return `<div class="rm-row"><h3>등록 기기 · ${registered.length}</h3>${action('rotate', '전체 연결 회수', 'unlink', 'danger tiny')}</div>
    ${registered.map(row).join('') || '<p>등록한 휴대폰이 없습니다.</p>'}
    ${past.length ? `<details><summary>만료·해제된 기기 ${past.length}대</summary>${past.map(row).join('')}</details>` : ''}`
}

function scopeRows(kind, rows, filter) {
  return (
    rows
      .map((row, index) => {
        if (
          ![title(row), row.project, row.id, ...(row.models || [])].join(' ').toLowerCase().includes(filter)
        )
          return ''
        return `<div class="rm-row rm-item">
      <div><b>${e(title(row))}</b> <small>· ${compact(row.id)}</small>
      <small>${e(row.project)}</small><small>${e(row.models?.join(' · '))}</small></div>
      ${action(kind, row.shared ? '공개 해제' : '공개', row.shared ? 'check' : 'plus', row.shared ? 'ok tiny' : 'tiny', `data-index="${index}"`)}
    </div>`
      })
      .join('') ||
    `<p>${filter ? '일치하는 항목이 없습니다.' : kind === 'flow' ? '공개할 버전이 없습니다. Gemma 로컬 협업을 저장하세요.' : '공개할 수 있는 일반 실행이 없습니다.'}</p>`
  )
}

function auditRows(entries) {
  const labels = {
    '/api/pairing/claim': '기기 등록 요청',
    '/api/pairing/:id/complete': '기기 등록 완료 요청',
    '/api/pairing/:id/status': '등록 상태 확인',
    '/api/session': '기기 인증',
    '/api/logout': '로그아웃',
    '/api/flows/run': '워크플로우 시작',
    '/api/runs/:id/:action': '실행 제어',
    '/api/runs/:id': '실행 조회',
    '/api/events': '진행 상황 구독',
    '/api/snapshot': '상태 동기화',
    '/api/requests/:id': '요청 결과 확인',
  }
  return (
    entries
      .map(
        (entry) =>
          `<div class="rm-row rm-item">
      <div><b>${e(labels[entry.route] || '기타 요청')}</b>
      <small>${clock(entry.at)} · ${entry.device ? '기기 ' + compact(entry.device) : '인증 전'}</small></div>
      <code class="${entry.status >= 400 ? 'bad' : 'ok'}">${e(entry.method)} ${e(entry.status)}</code>
    </div>`,
      )
      .join('') || '<p>기록된 원격 요청이 없습니다.</p>'
  )
}

export function remotePanel({ modal, dialog, get, post }) {
  let root,
    state,
    pairingInfo,
    issued,
    pending,
    timer,
    revision = 0
  let tab = 'devices',
    filter = ''
  const $ = (selector) => root.querySelector(selector)
  const visible = () => modal.open && root?.isConnected
  const rows = () => (tab === 'flow' ? state.flows : state.runs)
  const cleanup = () => {
    revision++
    clearTimeout(timer)
    root = state = pairingInfo = issued = pending = null
  }

  function renderDevices({ pairing: p, devices: list }) {
    if (issued?.id !== p?.id || p?.status !== 'pending') issued = null
    pairingInfo = p
    const slot = $('#rm-pair')
    const replace = (node, html) => {
      if (node && node._contents !== html) {
        node._contents = html
        node.innerHTML = html
        return true
      }
    }
    if (slot && replace(slot, pairing(p, !!issued)) && issued)
      drawQr(slot.querySelector('canvas'), issued.matrix)
    const history = $('#rm-devices details')?.open
    replace($('#rm-devices'), devices(list))
    if (history && $('#rm-devices details')) $('#rm-devices details').open = true
  }

  async function poll(n) {
    if (!visible() || n !== revision) return
    try {
      const result = await get('/devices')
      if (!visible() || n !== revision) return
      renderDevices(result)
      $('#rm-alert').textContent = ''
    } catch (err) {
      if (!visible() || n !== revision) return
      $('#rm-alert').textContent = errorText(err.message)
      $('#rm-pair')?.replaceChildren()
      if ($('#rm-pair')) $('#rm-pair')._contents = null
    }
    timer = setTimeout(() => poll(n), active(pairingInfo) ? 1200 : 4000)
  }

  function render() {
    if (!visible()) return
    clearTimeout(timer)
    const n = ++revision
    pending = null
    const totals = { flow: count(state.flows), run: count(state.runs) }
    root.innerHTML = `<div class="rm-row"><div class="rm-tabs">${Object.entries(tabs)
      .map(([key, label]) =>
        action(
          'tab',
          label + (key === 'devices' ? '' : ' · ' + totals[key]),
          '',
          'tiny plain',
          `data-tab="${key}" aria-pressed="${tab === key}"`,
        ),
      )
      .join('')}</div>${action('refresh', '새로고침', 'refresh', 'tiny plain')}</div>
    ${
      tab === 'devices'
        ? `${setup(state)}
      ${state.enabled ? '<section class="card" id="rm-pair" aria-live="polite"></section>' : ''}
      <div id="rm-alert" class="bad" role="alert"></div>
      <div id="rm-devices"></div>
      <div><div class="rm-row">${action('audit', '최근 원격 요청 확인', 'history', 'tiny plain')}</div>
      <div id="rm-audit" hidden></div></div>
      <p>워크플로우 게시와 개별 실행 공개는 위 탭에서 따로 설정합니다. 로컬 전용 작업은 공개할 수 없습니다.</p>`
        : `<p>${tab === 'flow' ? '등록한 휴대폰에서 새 실행을 시작할 때는 모든 역할에 검증된 로컬 모델을 사용합니다. 작업 폴더와 모델을 확인하세요.' : '기존 실행의 검사 결과와 코드 변경을 등록 기기에 공개합니다. 새 구독 모델 호출이 필요한 응답과 재시도는 PC에서만 가능합니다.'} 로컬 전용 작업은 제외됩니다.</p>
        <input type="search" id="rm-filter" placeholder="이름, 폴더, 모델, ID로 찾기" aria-label="공개 대상 검색" value="${e(filter)}">
        <section id="rm-scopes">${scopeRows(tab, rows(), filter.toLowerCase())}</section>`
    }`
    if (tab === 'devices') {
      const port = $('#rm-port')
      if (port) {
        const update = () => {
          const number = port.valueAsNumber
          $('#rm-command').textContent =
            port.validity.valid && Number.isInteger(number) && ![8765, 8767].includes(number)
              ? 'tailscale serve http://127.0.0.1:' + number
              : '원격 전용 포트를 입력하세요.'
        }
        port.oninput = update
        update()
      }
      void poll(n)
    } else {
      $('#rm-filter').oninput = (ev) => {
        filter = ev.target.value
        $('#rm-scopes').innerHTML = scopeRows(tab, rows(), filter.trim().toLowerCase())
      }
    }
  }

  function confirm(title, html, label, fn, css = 'primary') {
    revision++
    clearTimeout(timer)
    pending = fn
    root.innerHTML = `<section class="card"><h3>${e(title)}</h3>${html}<div class="actions">${action('back', '취소')}${action('confirm', label, '', css)}</div></section>`
    $('[data-remote=back]').focus()
  }

  async function refresh() {
    const n = ++revision
    const data = await get('/remote')
    if (visible() && n === revision) {
      state = data
      if (!state.enabled) issued = null
      render()
    }
  }

  return async function handle(el) {
    const { remote, id, index } = el.dataset
    if (!remote) {
      cleanup()
      tab = 'devices'
      filter = ''
      dialog('휴대폰 연결', '<div id="rm-panel"></div>')
      root = modal.querySelector('#rm-panel')
      modal.addEventListener('close', cleanup, { once: true })
      return refresh()
    }
    if (!visible()) return
    const change = async (path, body = {}) => {
      await post(path, body)
      await refresh()
    }
    switch (remote) {
      case 'audit': {
        const area = $('#rm-audit')
        if (area.hidden) {
          const entries = await get('/remote/audit')
          area.innerHTML =
            '<p>이 데몬에서 처리한 변경 요청과 오류를 최근 100건까지 표시합니다.</p>' + auditRows(entries)
        }
        area.hidden = !area.hidden
        el.setAttribute('aria-expanded', String(!area.hidden))
        return
      }
      case 'refresh':
        return refresh()
      case 'tab':
        tab = el.dataset.tab
        filter = ''
        return render()
      case 'back':
        return render()
      case 'confirm':
        return pending?.()
      case 'enable': {
        const origin = $('#rm-origin').value.trim(),
          port = $('#rm-port').valueAsNumber
        if (!/^https:\/\/[^\s\/?#@\\]+\/?$/i.test(origin)) throw Error('REMOTE_ORIGIN_INVALID')
        if (!Number.isInteger(port) || port < 1024 || port > 65535 || [8765, 8767].includes(port))
          throw Error('REMOTE_PORT_INVALID')
        return change('/remote', { enabled: true, origin, port })
      }
      case 'disable':
        return confirm(
          '원격 제어를 끌까요?',
          '<p>등록 기기와 대기 중인 QR을 모두 해제합니다. 공개 범위 설정은 유지됩니다.</p>',
          '연결 끄기',
          () => change('/remote', { enabled: false }),
          'danger',
        )
      case 'issue': {
        const issue = async () => {
          const qr = await post('/pairing', {})
          if (!visible()) return
          issued = qr
          render()
        }
        return active(pairingInfo)
          ? confirm(
              '새 QR을 발급할까요?',
              '<p>다른 창에서 만든 QR과 대기 요청도 폐기합니다.</p>',
              '다시 발급',
              issue,
            )
          : issue()
      }
      case 'approve':
      case 'deny': {
        if (!id || id !== pairingInfo?.id) throw Error('PAIRING_STALE')
        const approve = remote === 'approve'
        if (approve && pairingInfo.status !== 'awaiting_pc') throw Error('PAIRING_STALE')
        return change(
          '/pairing/' + encodeURIComponent(id) + '/' + remote,
          approve ? { code: pairingInfo.code } : {},
        )
      }
      case 'revoke':
        return confirm(
          '이 휴대폰의 연결을 해제할까요?',
          kv('기기 ID', id) + '<p>이 기기는 새 QR로 다시 연결해야 합니다. 대기 중인 QR도 폐기됩니다.</p>',
          '연결 해제',
          () => change('/devices/' + encodeURIComponent(id) + '/revoke'),
          'danger',
        )
      case 'rotate':
        return confirm(
          '모든 휴대폰의 연결을 회수할까요?',
          '<p>기기와 대기 중인 QR을 모두 해제합니다. 다시 연결하려면 새 QR을 발급하세요.</p>',
          '전체 연결 회수',
          () => change('/tokens/rotate'),
          'danger',
        )
      case 'flow':
      case 'run': {
        const row = rows()[Number(index)]
        const body = { id: row.id, shared: !row.shared }
        if (remote === 'flow') body.version = row.version
        const detail =
          kv(tabs[remote], title(row)) +
          kv('ID', row.id, true) +
          kv('작업 폴더', row.project, true) +
          kv('모델', row.models?.join(' · '))
        return confirm(
          row.shared ? '공개를 해제할까요?' : '등록한 휴대폰에 공개할까요?',
          detail +
            (row.shared
              ? '<p>이 항목에서 파생된 원격 실행의 공개도 해제됩니다. 실행은 PC에 남습니다.</p>'
              : '<p class="ask">연결한 모든 기기에서 코드와 검사 결과를 확인하고 변경을 승인할 수 있습니다.</p>' +
                (remote === 'flow'
                  ? '<p>선택한 파일이 나중에 바뀌면 그 시점의 내용이 지정한 모델로 전송됩니다. 원본 적용은 별도로 승인해야 합니다.</p>'
                  : '')),
          row.shared ? '공개 해제' : '공개 확인',
          () => change('/remote/' + remote, body),
        )
      }
    }
  }
}

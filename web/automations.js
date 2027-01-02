import { e, kv, label, fold, errorText, providerName, providerNotices, json, opt } from './ui.js'

const kinds = {
  file: '선택 파일 변경',
  interval: '일정 간격',
  cron: '예약 시각',
  checkup: '읽기 전용 둘러보기',
}
const scopes = { read_only: '읽기 전용', proposal_only: '제안만 받기', applicable: '승인 후 적용' }
const notes = {
  INVALID_TIME_ZONE: '시간대를 확인하세요. 예를 들어 Asia/Seoul을 사용할 수 있습니다.',
  INVALID_CRON: '예약식을 확인하세요. 분, 시, 일, 월, 요일을 숫자로 입력합니다.',
  INVALID_CRON_DATE: '도래할 수 없는 날짜입니다.',
  AUTOMATION_PAUSED: '일시 중지됨',
  AUTOMATION_LIMIT: '활성 규칙은 최대 32개입니다.',
  AUTOMATION_BUSY: '이미 발동 조건을 확인 중입니다.',
  AUTOMATION_DUPLICATE: '현재 버전에 같은 종류의 규칙이 있습니다. 먼저 기존 규칙을 중지하세요.',
  AUTOMATION_OVERLAP: '이전 회차가 실행 중이거나 응답을 기다리고 있습니다.',
  AUTOMATION_VERSION_BUSY: '같은 워크플로우 버전의 다른 캔버스 규칙이 실행 중이거나 결정을 기다립니다.',
  AUTOMATION_STOP_CHANGED: '캔버스 자동화가 일괄 중지됐습니다. 현재 상태를 다시 확인하고 새로 검토하세요.',
  AUTOMATION_ACK_REQUIRED: '미확인 회차를 검토한 후 새 회차 시작 여부를 결정하세요.',
  AUTOMATION_INTERRUPTED: '이전 실행 결과가 불확실해 자동 발동을 중지했습니다. 실행 내역을 확인하세요.',
  AUTOMATION_PLAN_CHANGED: '프로젝트, 모델, 권한 또는 전달할 자료가 달라졌습니다. 새 검토가 필요합니다.',
  AUTOMATION_DAILY_LIMIT: '오늘의 최대 실행 횟수를 채웠습니다.',
  AUTOMATION_INPUT_REQUIRED: '사람의 답변이 필요한 흐름은 직접 실행하세요.',
  AUTOMATION_UNCHANGED: '선택한 파일의 내용이 그대로입니다.',
  WATCH_CURRENT_ONLY: '파일 변경 감시는 현재 저장본 또는 선택 파일 기준에서 가능합니다.',
  CHECKUP_READ_ONLY: '둘러보기에는 읽기 전용 흐름을 사용하세요.',
}
const message = (key) => (Object.hasOwn(notes, key) ? notes[key] : errorText(key))
const btn = (act, text, id = '', style = 'tiny') =>
  `<button type="button" data-auto="${act}" data-id="${e(id)}" class="${style}">${e(text)}</button>`
const when = (at, timeZone) =>
  new Date(at).toLocaleString('ko-KR', {
    timeZone,
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
const schedule = (c) =>
  c.kind === 'file' ? '10초마다 확인' : c.kind === 'cron' ? c.cron : c.minutes + '분마다'
const pre = (c) => (c.precheck === 'changed' ? '내용이 달라진 경우만' : '매회')

export function ruleCard(rule) {
  const { config: c, id, nextAt, enabled, scope, today, name, logs, reason } = rule
  const entry = (o) => `<div class="card">
 <div class="row wrap"><b>${o.source === 'now' ? '직접 발동' : e(kinds[o.source])} · ${o.runId ? label(o.state) : e({ skipped: '건너뜀', pending: '조건 확인 중', failed: '실패', unknown: '결과 미확인' }[o.status])}</b>
 ${o.runId ? btn('run', '실행 열기', o.runId) : ''}</div>
 <small>${e(when(o.at, c.timeZone))} · 규칙 ${e(o.revision)}판${o.repeated ? ' · 같은 결과 ' + e(o.repeated) + '회' : ''}</small>
 ${o.reason ? `<p class="note">${e(message(o.reason))}</p>` : ''}
 ${fold('회차 정보', kv('예정 시각', when(o.scheduledAt, c.timeZone)) + kv('발생 ID', o.eventId, true))}
 </div>`
  return `<section class="card">
 <div class="row wrap"><b>${e(name)} · v${e(c.version)}</b><span class="${enabled ? 'ok' : 'ask'}">${enabled ? '켜짐' : '멈춤'}</span></div>
 <p>${e(kinds[c.kind])} · ${e(schedule(c))} · ${e(pre(c))}</p>
 ${kv('오늘 실행', today + ' / ' + c.dailyLimit + '회')}${kv('범위', scopes[scope])}
 ${nextAt ? kv(c.kind === 'file' ? '다음 확인' : '다음 예정', when(nextAt, c.timeZone) + ' · ' + c.timeZone) : ''}
 ${reason ? `<p class="ask">${e(message(reason))}</p>` : ''}
 <div class="row wrap">${enabled ? (logs[0]?.status === 'pending' ? '' : btn('now', '지금 실행', id)) + btn('pause', '일시 중지', id) : btn('resume', '재검토 후 켜기', id)}</div>
 ${logs.length ? entry(logs[0]) + (logs.length > 1 ? fold('이전 회차 ' + (logs.length - 1) + '건', logs.slice(1).map(entry).join('')) : '') : '<p class="note">아직 발동 내역이 없습니다.</p>'}
 </section>`
}

export function recipients(p) {
  return `<h3>회차별 수신자와 전송 범위</h3>
 ${providerNotices(p.roles, true)}
 ${p.roles
   .map(
     (r) => `<section class="card"><b>${e(r.id)} · ${e(providerName(r))}</b>
 ${kv('입력', r.files.join(' · '))}${r.writePaths.length ? kv('변경 제안', r.writePaths.join(' · ')) : ''}
 ${r.skills?.length ? kv('스킬', r.skills.join(' · ')) : ''}
 ${r.hooks?.length ? kv('훅', r.hooks.join(' · ')) : ''}
 ${r.context ? kv('컨텍스트', r.context) : ''}
 ${r.memories?.length ? fold('포함된 기억', json(r.memories)) : ''}
 ${r.instruction ? kv('추가 지시', r.instruction) : ''}</section>`,
   )
   .join('')}
 ${fold('전송 계획 전체', json(p))}`
}
export function confirmRule(info) {
  const { config: c, name, nextSlots, plan: p } = info
  return `<h3>${e(name)} · v${e(c.version)}</h3>
 ${kv('조건', kinds[c.kind] + ' · ' + schedule(c) + ' · ' + pre(c))}
 ${kv('예정 시간대', c.timeZone)}
 ${kv(c.kind === 'file' ? '다음 확인 3회' : '다음 예정 3회', nextSlots.map((t) => when(t, c.timeZone)).join(' / '))}
 ${kv('실행 한도', '하루 ' + c.dailyLimit + '회 · 동시에 1회 · 회당 모델 최대 ' + p.maxCalls + '회')}
 ${kv('실행 범위', scopes[p.scope])}${kv('작업 폴더', p.dir, true)}
 <p>${e(p.goal)}</p>
 ${recipients(p)}
 ${info.unknown ? `<section class="card">
 <h3>이전 회차 결과 미확인</h3>
 ${info.unknown.at ? kv('기록 시각', when(info.unknown.at, c.timeZone)) : ''}
 ${info.unknown.eventId ? kv('발생 ID', info.unknown.eventId, true) : ''}
 ${info.unknown.runId ? kv('실행 ID', info.unknown.runId, true) + btn('run', '이전 실행 열기', info.unknown.runId) : ''}
 <p class="ask">이전 요청은 자동으로 다시 보내지 않습니다. 다음 일정에서 같은 작업을 반복할 수 있으므로 실행 기록과 작업 폴더를 먼저 확인하세요.</p>
 <label class="inline"><input type="checkbox" autocomplete="off" id="auto-ack-unknown"> 미확인 결과와 중복 가능성을 검토했고 이후 회차를 허용합니다.</label>
 </section>` : ''}
 <p class="ask">검증된 로컬 모델만 사용합니다. 이 규칙을 켜면 선택한 파일의 이후 변경 내용도 매회 새 확인 없이 해당 모델에 전달합니다.</p>
 <p class="note">권한과 모델이 바뀌면 중지합니다. 훅·검사·원본 적용의 승인은 자동 처리되지 않습니다. 실행 중인 데몬이 필요하며 휴면 중 놓친 회차는 최대 한 번만 처리합니다.</p>
 <label class="inline"><input type="checkbox" id="auto-consent"> 위 버전의 반복 호출과 지정한 파일의 향후 전송에 동의합니다.</label>
 <div class="row wrap">${btn('back', '뒤로')}${btn('enable', '동의하고 켜기', '', 'primary')}</div>`
}

function fields(row, c) {
  return `<h3>${e(row.name)} · v${e(row.version)}</h3>
 <p class="note">저장한 버전에 고정합니다. 이후 편집 내용은 이 규칙에 반영되지 않습니다. 모든 분기와 하위 흐름에 로컬 모델만 지정하세요.</p>
 <label>발동 조건<select id="auto-kind">${Object.entries(kinds)
   .map(([k, v]) => opt(k, v, c.kind, k === 'checkup' && row.graph.scope !== 'read_only'))
   .join('')}</select></label>
 <div id="auto-interval"><label>간격 · 분<input id="auto-minutes" type="number" min="1" max="10080" value="${e(c.minutes ?? 60)}"></label></div>
 <div id="auto-cronbox"><label>예약식 · 분 시 일 월 요일<input id="auto-cron" maxlength="128" value="${e(c.cron ?? '0 9 * * 1-5')}"></label>
 <p class="note">평일 오전 9시는 <code>0 9 * * 1-5</code>입니다. 요일 0과 7은 일요일입니다. 숫자, 별표, 쉼표, 범위를 지원합니다.</p></div>
 <p id="auto-desc" class="note"></p>
 <label>시간대<input id="auto-zone" maxlength="64" value="${e(c.timeZone)}"></label>
 <label>하루 최대 실행 횟수 · 1~24회<input type="number" min="1" max="24" id="auto-limit" value="${e(c.dailyLimit)}"></label>
 <label class="inline"><input type="checkbox" id="auto-changed" ${c.precheck === 'changed' ? 'checked' : ''}>선택한 파일의 내용이 변경된 경우만 실행</label>
 <div class="row wrap">${btn('list', '목록')}${btn('preview', '예정 시각과 전송 범위 확인', '', 'primary')}</div>`
}

export async function automationPanel(app, s, open) {
  const { get, post, modal, dialog, mutate } = app
  const record = s.record && !s.dirty && !s.run ? s.record : null
  let rules = [],
    review,
    config = { kind: 'file', timeZone: 'Asia/Seoul', dailyLimit: 4, precheck: 'changed' }
  const $ = (q) => modal.querySelector(q)
  function screen(title, body) {
    dialog(title, body)
    const wrap = $('.modal-body')
    let busy = false
    wrap.addEventListener('click', async (ev) => {
      const control = ev.target.closest('[data-auto]')
      if (!control || busy) return
      busy = true
      control.disabled = true
      $('#failure').textContent = '확인 중…'
      try {
        await act(control.dataset.auto, control.dataset.id)
      } catch (err) {
        if (modal.open) $('#failure').textContent = message(err.message)
        else app.toast(message(err.message))
      } finally {
        busy = false
        control.disabled = false
        if (modal.open && $('#failure').textContent === '확인 중…') $('#failure').textContent = ''
      }
    })
  }
  async function list() {
    const res = await get('/automations')
    rules = res.automations
    screen(
      '자동화 트리거',
      `${res.schedulerActive===false?'<p class="ask">예약·파일 감시·외부 이벤트가 정지되어 있습니다. 데몬 종료 후 DayDream.exe --enable-automation workbench로 시작하세요.</p>':''}
      <div class="row wrap"><b>${res.schedulerActive===false?'재개 대기':'활성'} ${rules.filter((r) => r.enabled).length}개</b>
  <div class="inline">${btn('list', '새로고침')}${record ? btn('add', '현재 버전에 추가', '', 'primary') : ''}</div></div>
  <div class="row wrap">${btn('pause-all', '캔버스 규칙 모두 중지', '', 'danger')}
  <span>조건 확인 중 ${rules.filter(r=>r.logs[0]?.status==='pending').length}개</span></div>
  <p class="note">이 PC의 모든 캔버스 일정·변경 감시를 중지하고 다른 탭의 기존 동의 화면을 만료시킵니다. 개인 봇의 일정과 외부 이벤트는 봇 화면에서 따로 중지하세요.</p>
  <p class="note">자동화는 개인 구독 CLI를 호출하지 않습니다. 모든 에이전트가 로컬 모델을 쓰는 흐름을 저장하세요. 예를 들어 Gemma 로컬 협업을 사용할 수 있습니다.</p>
  <p class="note">${record ? e(record.name) + ' · v' + e(record.version) + '에 규칙을 추가합니다.' : '새 규칙을 추가하려면 캔버스로 돌아가 흐름을 먼저 저장하세요.'} 데몬이 실행 중일 때만 확인합니다. 일시 중지하면 이후 호출은 차단됩니다. 이미 시작된 호출은 실행 화면에서 취소하세요.</p>
  ${rules.map(ruleCard).join('') || '<p class="note">등록한 규칙이 없습니다. 파일 변경 감시나 일정으로 시작할 수 있습니다.</p>'}`,
    )
  }
  function form() {
    screen('트리거 설정', fields(record, config))
    const update = () => {
      const k = $('#auto-kind').value
      const required = k === 'file' || k === 'checkup'
      $('#auto-interval').hidden = k !== 'interval' && k !== 'checkup'
      $('#auto-cronbox').hidden = k !== 'cron'
      $('#auto-changed').disabled = required
      if (required) $('#auto-changed').checked = true
      else $('#auto-changed').checked = k === config.kind && config.precheck === 'changed'
      $('#auto-desc').textContent =
        k === 'file'
          ? '작업 폴더에서 선택한 파일의 내용을 10초마다 대조합니다. 저장 시각만 바뀌면 건너뜁니다.'
          : k === 'checkup'
            ? '읽기 전용 흐름으로 새 내용이 있는 경우에만 실행합니다.'
            : '이전 회차가 진행 중이면 다음 회차를 건너뜁니다.'
    }
    $('#auto-kind').addEventListener('change', update)
    update()
  }
  async function inspect(c) {
    review = await post('/automations/preview', c)
    screen('자동화 실행 검토', confirmRule(review))
  }
  async function updateRule(path, payload, message) {
    // app.mutate closes the modal and refreshes the focus pane. Wait for the
    // close event to clear its old content before opening the refreshed list.
    const closed = Promise.withResolvers()
    modal.addEventListener('close', closed.resolve, { once: true })
    try {
      await mutate(path, payload, message)
      await closed.promise
    } finally {
      modal.removeEventListener('close', closed.resolve)
    }
    return list()
  }
  async function act(action, id) {
    const rule = rules.find((r) => r.id === id)
    switch (action) {
      case 'list':
        return list()
      case 'add':
        return form()
      case 'back':
        return review.config.flowId === record?.id && review.config.version === record?.version
          ? form()
          : list()
      case 'preview': {
        const kind = $('#auto-kind').value
        config = {
          flowId: record.id,
          version: record.version,
          kind,
          timeZone: $('#auto-zone').value.trim(),
          dailyLimit: Number($('#auto-limit').value),
          precheck: $('#auto-changed').checked ? 'changed' : 'always',
          ...(kind === 'cron'
            ? { cron: $('#auto-cron').value.trim() }
            : kind === 'file'
              ? {}
              : { minutes: Number($('#auto-minutes').value) }),
        }
        return inspect(config)
      }
      case 'resume':
        config = rule.config
        return inspect(config)
      case 'pause-all':
        return updateRule('/automations/pause-all', {scope:'canvas'},
          '캔버스 규칙을 모두 중지했습니다. 이미 시작된 호출은 실행 화면에서 취소하세요.')
      case 'enable':
        if (review.unknown && !$('#auto-ack-unknown')?.checked) throw Error('AUTOMATION_ACK_REQUIRED')
        if (!$('#auto-consent').checked) throw Error('반복 실행과 전송 범위를 확인하고 동의하세요.')
        return updateRule(
          '/automations',
          { config: review.config, consentHash: review.consentHash, allowFutureSend: true,
            ...(review.unknown ? {acknowledgeUnknown:true} : {}) },
          '자동화 트리거를 켰습니다.',
        )
      case 'now':
      case 'pause':
        return updateRule(
          '/automations/' + id + '/' + action,
          { revision: rule.revision },
          action === 'now' ? '발동 내역을 확인하세요.' : '자동화를 일시 중지했습니다.',
        )
      case 'run': {
        const run = await get('/runs/' + id)
        modal.close()
        await app.select?.(id)
        return open(app.current()?.id === run.id ? app.current() : run)
      }
    }
  }
  await list()
}

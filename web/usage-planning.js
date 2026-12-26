import { e, roleName, count } from './ui.js'
import {
  HOUR,
  latestLimit,
  dayKey,
  groupBy,
  modelId,
  stats,
  money,
  providerName,
  timeLabel,
  short,
  percent,
  rowValue,
} from './usage-math.js'
import { paceSeries } from './usage-pace.js'

const local = (id) => ['ollama', 'lmstudio'].includes(id)
const kinds = { plan: '계획', code: '구현', test: '테스트', review: '리뷰', coverage: '테스트 리뷰' }
const kind = (r) => ({ A: 'code', B: 'code', fix: 'code', spec: 'test', single: 'code' })[r] || r
const directory = (dir) =>
  String(dir || '')
    .trim()
    .replaceAll('/', '\\')
    .replace(/\\+$/, '')
    .toLowerCase()
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined)
const rowPrice = (row) => rowValue(row, 'cost')
const averagePrice = (rows) => mean(rows.map(rowPrice).filter(Number.isFinite))
const localAlternative = (r) =>
  !local(r.provider) && r.kind === 'role' && r.state !== 'pending' && r.state !== 'unsent'
export function modelPerformance(rows) {
  return [...groupBy(rows, modelId)].map(([key, group]) => {
    const complete = group.filter((r) => r.outcome === 'completed').length
    const failed = group.filter((r) => r.outcome === 'failed').length
    const elapsed = group
      .filter((r) => Number.isFinite(r.endedAt) && r.endedAt >= r.at)
      .map((r) => r.endedAt - r.at)
    const prices = group.filter(localAlternative).map(rowPrice).filter(Number.isFinite)
    return {
      key,
      provider: group[0].provider,
      model: group[0].model,
      calls: group.length,
      complete,
      failed,
      success: complete + failed ? complete / (complete + failed) : undefined,
      duration: mean(elapsed),
      timed: elapsed.length,
      avgCost: averagePrice(group),
      possible: prices.length ? prices.reduce((a, b) => a + b, 0) : undefined,
      ...stats(group),
    }
  })
}

// Only compare observations within one reported reset window. Never invent
// a zero reading or carry a slope across a reset or an account change.
export function exhaustion(series, now) {
  const points = series.points,
    last = points.at(-1)
  if (!last || series.reset <= now || last.at > now || now - last.at > HOUR) return {}
  if (last.value >= 100) return { reached: true }
  const horizon = series.reset - series.start > 24 * HOUR ? 24 * HOUR : 2 * HOUR
  let first = last
  for (let i = points.length - 2; i >= 0; i--) {
    const p = points[i]
    if (p.value > first.value || last.at - p.at > horizon) break
    first = p
  }
  if (last.at - first.at < 5 * 60000 || last.value <= first.value) return {}
  const rate = ((last.value - first.value) * HOUR) / (last.at - first.at)
  const eta = last.at + ((100 - last.value) * HOUR) / rate
  if (eta <= now) return {}
  return { rate, eta: eta < series.reset ? Math.round(eta) : undefined, within: eta >= series.reset }
}

export function quotaSignals(rows, connections, asOf) {
  const live = Object.values(connections || {}).filter((x) => x.status === 'connected')
  const now = Math.max(asOf, ...live.map((x) => x.at || 0))
  const samples = [...rows, ...live]
  return [300, 10080].flatMap((minutes) =>
    paceSeries(samples, minutes, now).map((series) => {
      const last = series.points.at(-1)
      const account=connections?.[series.provider]
      const current=account?.status==='connected'?latestLimit([account],minutes,now):undefined
      // Once an explicit lookup fails or stops reporting this window,
      // retain the last point for comparison but suppress routing advice.
      const state=last.at<now-HOUR?'old':account&&(!current||current.stale||
        current.reset!==series.reset||!Number.isFinite(current.percent))?'unconfirmed':'recent'
      const forecast = state==='recent'?exhaustion(series, now):{}
      return {
        provider: series.provider,
        minutes,
        reset: series.reset,
        observed: last.at,
        fromAccount:current?.at===last.at,
        state,
        value: last.value,
        ...forecast,
        pressure: state==='recent' && (last.value >= 90 || forecast.eta != null),
      }
    }),
  )
}

export function calendarTotals(rows, now, runs) {
  const d = new Date(now),
    day = +new Date(d.getFullYear(), d.getMonth(), d.getDate())
  const week = +new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7))
  const month = +new Date(d.getFullYear(), d.getMonth(), 1)
  const dirs = new Map(
    (runs || [])
      .filter((r) => !r.collected && r.sessionState !== 'deleted' && r.input?.dir)
      .map((r) => [r.id, r.input.dir]),
  )
  const grouped = groupBy(
    rows.filter((r) => r.at <= now && r.at >= Math.min(week, month)),
    (r) => directory(dirs.get(r.runId)),
  )
  const summary = [...grouped].map(([dir, group]) => {
    const name = (dirs.get(group[0].runId) || '').split(/[\\/]/).filter(Boolean).at(-1)
    const sum = (start) => stats(group.filter((r) => r.at >= start))
    return {
      dir,
      name: name || '폴더 기록 없음',
      id: group[0].runId,
      day: sum(day),
      week: sum(week),
      month: sum(month),
    }
  })
  return {
    day,
    week,
    month,
    summary: summary.sort((a, b) => b.month.calls - a.month.calls || b.week.calls - a.week.calls),
  }
}

// Recent *completed* attempts in the same folder and equivalent role give
// a per-role planning baseline. No model request, session or prompt copy.
export function estimateRoles(graph, runs, include) {
  const dir = directory(graph.nodes.find((n) => n.kind === 'Workspace')?.config.dir)
  const byTask = new Map(),
    seen = new Set()
  for (const r of (runs ?? []).slice(0, 100)) {
    if (!dir || r.collected || r.sessionState === 'deleted' || directory(r.input?.dir) !== dir) continue
    for (const a of [...Object.values(r.team?.roles || {}), ...(r.team?.attempts || [])]) {
      if (a.state !== 'completed' || !a.attemptId || a.sourceAttempt || seen.has(a.attemptId)) continue
      const usage=a.attemptUsage??a.usage
      if(usage?.unknown||usage?.pending||usage?.reserved)continue
      const i = usage?.input_tokens,
        o = usage?.output_tokens
      if (!Number.isSafeInteger(i) || !Number.isSafeInteger(o) || i < 0 || o < 0) continue
      seen.add(a.attemptId)
      const key = JSON.stringify([kind(a.nodeRole ?? a.id), a.provider])
      if (!byTask.has(key)) byTask.set(key, [])
      byTask.get(key).push({ i, o, model: a.actualModel || a.model })
    }
  }
  return graph.nodes
    .filter((n) => n.kind === 'Agent' && (!include || include.has(n.id)))
    .map((n) => {
      const c = n.config
      const history = (byTask.get(JSON.stringify([kind(c.role), c.provider])) || []).filter(
        (x) => !c.model || x.model === c.model,
      )
      const rate = graph.costPlan?.rates?.find(
        (r) => r.id === n.id && r.model === c.model && r.provider === c.provider,
      )
      const input = history.length ? Math.round(mean(history.map((x) => x.i))) : rate?.input
      const output = history.length ? Math.round(mean(history.map((x) => x.o))) : rate?.output
      const tokens = input == null || output == null ? undefined : input + output
      const price =
        rate && tokens != null ? (rate.inputRate * input + rate.outputRate * output) / 1e9 : undefined
      return {
        id: n.id,
        role: c.role,
        provider: c.provider,
        model: c.model,
        samples: history.length,
        input,
        output,
        tokens,
        price,
      }
    })
}
const total = (rows, field) => {
  const known = rows.map((r) => r[field]).filter(Number.isFinite)
  return known.length ? known.reduce((a, b) => a + b, 0) : undefined
}
const label = (r) => e(kinds[r.role] || roleName(r.id)) + ' · ' + e(r.id)
const basis = (r) =>
  r.samples ? '완료 ' + r.samples + '건 평균' : r.tokens != null ? '비용 계획' : '이력 부족'
export function usagePreview(graph, runs, plan, routing) {
  const ids = new Set(
    plan.roles
      .filter(
        (r) =>
          !r.reason &&
          !plan.reuse?.includes(r.id) &&
          !routing.skipped.has(r.id) &&
          (!plan.rerun || plan.rerun.includes(r.id)),
      )
      .map((r) => r.id),
  )
  const roles = estimateRoles(graph, runs, ids)
  if (!roles.length) return ''
  const known = roles.filter((r) => r.tokens != null).length
  return `<details class="ud-before"><summary>실행 전 예상 사용량 · ${short(total(roles, 'tokens'))} 토큰 · ${known}/${roles.length}개 역할</summary>
  <p class="note">같은 폴더·역할·연결의 완료 기록 또는 비용 계획을 사용합니다. 모델 기본값은 모델을 섞어 추정합니다. 역할당 한 번 기준이며 반복·추가 질문과 미보고분은 제외합니다.</p>
  ${roles.map((r) => `<p>${label(r)} · ${e(providerName(r.provider))} · ${basis(r)}<br>입력 ${short(r.input)} · 출력 ${short(r.output)} · 설정 단가 예상 ${money(r.price)}</p>`).join('')}</details>`
}

function table(head, rows, caption) {
  return `<div class="ud-scroll"><table class="ud-plan-table" aria-label="${e(caption)}"><thead><tr>${head.map((x) => '<th scope="col">' + x + '</th>').join('')}</tr></thead>
    <tbody>${rows.join('')}</tbody></table></div>`
}
function projectReport(rows, now, runs) {
  const { week, month, summary } = calendarTotals(rows, now, runs)
  const cell = (t) =>
    `<td>${count(t.calls)}건 · ${short(t.tokens)}<br><small>${money(t.cost)} · 금액 확인 ${t.covered}/${t.calls}</small></td>`
  return `<section class="ud-box"><div class="ud-pair"><h3>프로젝트별 일간 · 주간 · 월간</h3><small>PC 현지 시각 · 호출 수 / 토큰 / 비용</small></div>
    ${
      summary.length
        ? table(
            ['작업 폴더 · 최근 실행', '오늘', '월요일부터 ' + dayKey(week), '이번 달 ' + dayKey(month)],
            summary.map(
              (x) =>
                `<tr><th scope="row">${e(x.name)} <small>${e(x.id.slice(0, 8))}</small></th>${cell(x.day) + cell(x.week) + cell(x.month)}</tr>`,
            ),
            '프로젝트별 사용량',
          )
        : '<p class="ud-hint">이번 주와 이번 달의 호출 기록이 없습니다.</p>'
    }</section>`
}

function paceReport(signals) {
  const en=globalThis.document?.documentElement?.lang==='en'
  const text=(ko,english)=>en?english:ko
  const detail = (r) =>
    r.state==='old'?text('오래된 값 · 예측 보류','Old reading · no forecast'):
    r.state==='unconfirmed'?text('계정 한도 미확인','Quota unconfirmed'):
    r.reached ? text('한도 도달','Limit reached') : r.within ? text('먼저 초기화','Reset first') :
      r.eta ? timeLabel(r.eta) + text(' 예상',' estimate') : text('자료 부족','Insufficient data')
  if (!signals.length) return ''
  return `<section class="ud-box"><div class="ud-pair"><h3>한도 소진 전망</h3><small>계정 전체 · 최근 한 시간 이내 관측값 기준</small></div>
  <div class="ud-predictions">${signals
    .map(
      (
        r,
      ) => `<article><b>${e(providerName(r.provider))} · ${r.minutes === 300 ? '5시간' : '주간'} ${+r.value.toFixed(1)}%</b>
      <strong class="${r.pressure ? 'ask' : ''}">${detail(r)}</strong>
      <small>${r.fromAccount?text('계정 조회','Account read'):text('이전 관측','Previous reading')} · ${timeLabel(r.observed)}</small>
      <small>${r.rate ? +r.rate.toFixed(2) + '%p/시간 · ' : ''}초기화 ${timeLabel(r.reset)}</small></article>`,
    )
    .join('')}</div>
  <p class="ud-hint">같은 초기화 구간에서 5분 이상 관측한 사용 속도를 연장한 예상입니다. 실제 남은 시간이나 이용 가능 여부를 보장하지 않습니다.</p></section>`
}
function routeReport(canvas, runs, signals) {
  if (!canvas?.graph || canvas.runId)
    return `<p class="ud-hint">캔버스 초안에서 연결 확인 후 이 화면을 열면 역할별 대체 모델을 비교할 수 있습니다.</p>`
  const roles = estimateRoles(canvas.graph, runs)
  if (!roles.length) return ''
  return `<section class="ud-box"><div class="ud-pair"><h3>캔버스 초안 · 역할별 모델 변경</h3><small>역할마다 1회 가정 · 추천 확인만으로 호출하지 않음</small></div>
    ${table(
      ['역할', '현재 모델', '예상 토큰', '산출 근거', '계정 상태', '초안에만 반영'],
      roles.map((r) => {
        const risk = signals.some((s) => s.provider === r.provider && s.pressure)
        const fixed = canvas.graph.fragments?.some((f) => Object.values(f.members).includes(r.id))
        const eligible =
          canvas.profiles?.length &&
          !fixed &&
          ['codex', 'claude', 'gemini', 'ollama', 'lmstudio'].includes(r.provider)
        return `<tr><th scope="row">${label(r)}</th><td>${e(providerName(r.provider))} · ${e(r.model || '기본값')}</td><td>${short(r.tokens)}</td><td>${basis(r)}</td>
        <td>${risk ? '<b class="ask">소진 주의</b>' : '—'}</td><td>${eligible ? `<button data-ud-advice="${e(r.id)}">${risk ? '대체 모델 추천' : '모델 비교'}</button>` : fixed ? '버전 고정' : canvas.profiles?.length ? '배정 유지' : '먼저 연결 확인'}</td></tr>`
      }),
      '초안 모델 배정',
    )}</section>`
}
export function planningView(rows, selected, s, ctx, signals) {
  const models = modelPerformance(selected).sort((a, b) => b.calls - a.calls)
  const possible = total(models, 'possible')
  return (
    paceReport(signals) +
    routeReport(ctx.canvas?.(), ctx.runs(), signals) +
    `<section class="ud-box"><div class="ud-pair"><h3>모델별 성과 · 선택한 기간</h3><small>외부 역할을 전부 로컬로 바꿀 때의 비용 차이 상한 ${money(possible)}</small></div>
    ${
      models.length
        ? table(
            [
              '연결 · 모델',
              '역할 완료율',
              '완료 / 판정',
              '평균 응답 시간',
              '평균 비용',
              '비용 합계',
              '로컬 전환 상한',
            ],
            models.map(
              (m) => `<tr>
    <th scope="row"><button data-ud-model="${e(m.key)}" data-ud-provider="${e(m.provider)}">${e(providerName(m.provider))} · ${e(m.model || '미보고')}</button></th>
    <td>${percent(m.complete, m.complete + m.failed)}</td><td>${m.complete} / ${m.complete + m.failed}</td><td>${m.timed ? (m.duration / 1000).toFixed(1) + '초 · ' + m.timed + '건' : '—'}</td>
    <td>${money(m.avgCost)}</td><td>${money(m.cost)} <small>${m.covered}/${m.calls}건</small></td><td>${money(m.possible)}</td></tr>`,
            ),
            '모델 성과',
          )
        : '<small>선택한 기간에 호출 기록이 없습니다.</small>'
    }
    <p class="ud-hint">역할 완료율은 완료·실패·시간 초과가 확인된 팀 시도만 셉니다. 코드 품질이나 검사 통과율과 다릅니다. 평균 시간은 종료된 호출, 금액은 보고액과 설정 단가가 있는 호출만 반영합니다. 로컬 전환 상한은 자문을 제외한 외부 역할의 기록 금액이며 정액제 절감 보장이나 장비 비용을 포함하지 않습니다.</p></section>` +
    projectReport(rows, s.asOf, ctx.runs())
  )
}

import { analyze, deliveredPaths, patchReferences } from './graph.js'
import { arrange } from './canvas-model.js'
import { e, kv, size } from './ui.js'

const writers = ['code', 'test']
const name = n => n.label && n.label !== n.id ? n.label + ' · ' + n.id : n.id
const reviewTargets = {
  request: '요청', plan: '계획', patch: '개별 변경', candidate: '통합 또는 선택 후보',
  checks: '후보 검사 결과', final: '최종본', finalChecks: '최종 검사 결과',
}
const receiving = (graph, id) => graph.nodes.find(n => n.id === id)
const join = list => list.join(' · ') || '없음'

export function patchScope(graph, id, run) {
  const node = receiving(graph, id)
  if (!node) return ''
  if (node.kind === 'Check') {
    const sources = graph.edges.filter(x => x.to === id + '.patches').map(x => x.from.split('.')[0])
    return kv(node.config.mode === 'compete' ? '경쟁 후보 배선' : '통합 검사 배선', join(sources))
  }
  if (node.kind !== 'Agent') return ''
  if (node.config.role === 'review') {
    const target = graph.edges.find(x => x.to === id + '.target')?.from
    return target ? kv('리뷰 범위', (reviewTargets[target.split('.')[1]] || '지정 대상') + ' · ' + target) : ''
  }
  if (!writers.includes(node.config.role)) return ''
  const sources = patchReferences(graph, id)
  const recipients = graph.edges.filter(x => x.from === id + '.patch' &&
    (x.to.endsWith('.reference') || x.to.endsWith('.target'))).map(x => x.to.split('.')[0])
  const role = run?.team?.roles?.[id]
  const evidence = role?.referenceDelivery
  let html = kv('참고 변경 배선', sources.length ? join(sources) : '독립 작성 · 참고 변경 없음')
  if (recipients.length) html += kv('직접 참조할 역할', join(recipients))
  if (sources.length > 1) html += '<p class="note">모든 선행 변경을 기다립니다. 참고 변경 지시문 합계는 최대 64 KiB입니다.</p>'
  if (!run || !sources.length) return html
  if (role?.sourceAttempt) return html + kv('이전 결과 재사용', '이 시도에서는 새로 보내지 않음')
  if (!evidence || evidence.attempt !== role?.attemptId) return html + kv('호출 입력', '이번 시도의 전달 기록 없음')
  return html + '<div class="card"><b>호출에 포함한 참고 변경</b>' +
    evidence.sources.map(s => kv(s.id + ' · ' + size(s.bytes), '시도 ' + s.attempt.slice(0, 9) + ' · 변경 ' + s.hash.slice(0, 12))).join('') +
    '<small>DayDream이 준비한 입력입니다. CLI에서 직접 편집한 내용과 제공자의 접수 여부는 별도로 확인하세요.</small></div>'
}

// The partition may add writers, never recipients. Only an explicit checkbox
// change can forward an additional artifact to an existing model.
export function splitRecipients({ graph, roles }) {
  const workspace = graph.nodes.find(n => n.kind === 'Workspace').config
  const parts = new Set(roles.map(r => r.id))
  return graph.nodes.filter(n => n.kind === 'Agent' && writers.includes(n.config.role) && !parts.has(n.id)).map(n => {
    const allowed = deliveredPaths(n.config, workspace)
    const sources = patchReferences(graph, n.id)
    return {
      id: n.id, name: name(n), model: n.config.model || n.config.provider,
      sources: roles.map(r => ({
        id: r.id, paths: r.paths, selected: sources.includes(r.id),
        blocked: !r.paths.every(p => allowed.includes(p.replaceAll('\\', '/'))),
      })),
    }
  })
}

export function routeSplit(proposal, choices) {
  const graph = structuredClone(proposal.graph)
  const valid = splitRecipients(proposal)
  const handled = new Set()
  for (const { id, sources } of choices) {
    const row = valid.find(r => r.id === id)
    if (!row || handled.has(id) || !Array.isArray(sources) || new Set(sources).size !== sources.length)
      throw Error('분담 대상이 바뀌었습니다. 수신자를 다시 선택하세요.')
    handled.add(id)
    const to = id + '.reference'
    graph.edges = graph.edges.filter(edge => edge.to !== to || !row.sources.some(r => edge.from === r.id + '.patch'))
    for (const key of sources) {
      const source = row.sources.find(s => s.id === key)
      if (!source || source.blocked) throw Error('수신 역할에 허용되지 않은 변경안입니다.')
      graph.edges.push({ from: key + '.patch', to })
    }
  }
  const report = analyze(graph)
  if (!report.allowed) throw Error(report.errors[0].message || report.errors[0].code)
  arrange(graph)
  return { ...proposal, graph }
}

export function splitOptions(proposal) {
  const rows = splitRecipients(proposal)
  if (!rows.length) return ''
  return '<h4>참고 변경 전달</h4><p class="note">기존 연결만 유지합니다. 추가로 전달할 변경을 직접 선택하세요. 모두 해제하면 이 분담의 변경안을 받지 않습니다.</p>' +
    rows.map(row => '<fieldset class="card" data-patch-to="' + e(row.id) + '"><legend>' + e(row.name + ' · ' + row.model) + '</legend><div class="cv-checklist">' +
      row.sources.map(s => '<label class="inline"><input type="checkbox" data-patch-source="' + e(s.id) + '"' +
        (s.selected ? ' checked' : '') + (s.blocked ? ' disabled' : '') + '><span>' + e(s.id + ' · ' + s.paths.join(', ')) +
        (s.blocked ? ' · 전송 범위 밖' : '') + '</span></label>').join('') + '</div></fieldset>').join('')
}

export function splitSummary(proposal) {
  const { graph } = proposal
  const rows = splitRecipients(proposal)
  return '<h4>후속 역할에 연결한 자료</h4>' +
    rows.map(r => {
      const selected = r.sources.filter(s => s.selected)
      return kv(r.name + ' · 분담 ' + selected.length + '/' + r.sources.length, join(selected.map(s => s.id)))
    }).join('') +
    graph.nodes.filter(n => n.kind === 'Check' || n.config.role === 'review').map(n =>
      '<div><small>' + e(name(n)) + '</small>' + patchScope(graph, n.id) + '</div>').join('') +
    '<p class="note">검사에 합친 변경이 테스트 작성자에게 자동으로 전달되지는 않습니다. 실행 검토에서 모델과 파일 범위를 확인하세요.</p>'
}

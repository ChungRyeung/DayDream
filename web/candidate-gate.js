import { candidateGroups } from './graph.js'

// One parser defines both the displayed line numbers and the coordinates
// accepted by the daemon, including deletions and later hunks.
export function parseDiff(text) {
  const files = []
  let file, old, next
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      file = { header: line, lines: [] }
      files.push(file)
      old = next = undefined
      continue
    }
    if (!file) continue
    if (old === undefined && (line.startsWith('--- ') || line.startsWith('+++ '))) {
      const side = line[0] === '-' ? 'old' : 'new'
      const path = line.slice(4).split('\t')[0]
      if (path !== '/dev/null') file[side] = path.slice(2)
      continue
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line)
    if (hunk) {
      old = Number(hunk[1])
      next = Number(hunk[2])
      file.lines.push({ text: line })
      continue
    }
    if (old == null || !['+', '-', ' '].includes(line[0])) {
      if (line) file.lines.push({ text: line })
      continue
    }
    const mark = line[0]
    const row = { text: line.slice(1), mark }
    if (mark !== '+') row.old = old++
    if (mark !== '-') row.new = next++
    file.lines.push(row)
  }
  return files
}

export function patchLine(patch, {path,side,line}) {
  if(!patch||!['old','new'].includes(side)||!Number.isSafeInteger(line)||line<1)return
  const hits=parseDiff(patch).flatMap(file=>file[side]===path
    ?file.lines.filter(row=>row.mark&&row[side]===line):[])
  return hits.length===1?hits[0]:undefined
}

export function candidateLineAuthors(run,candidate,target) {
  if(!candidate?.patchHash||!['passed','failed'].includes(candidate.state))return []
  const line=patchLine(candidate.patch,target)
  if(!line)return []
  return candidateAuthors(run,candidate.id).filter(author=>{
    if(author.state!=='completed'||!author.patchHash||
      (author.writePaths&&!author.writePaths.includes(target.path)))return false
    if(candidate.authors&&!candidate.authors.some(a=>a.id===author.id&&
      a.attemptId===author.attemptId&&a.patchHash===author.patchHash))return false
    const own=patchLine(author.patch,target)
    return own?.mark===line.mark&&own.text===line.text
  })
}

// A combined candidate and its authors have different attempt IDs. Match
// the group first, even if a user named an individual node "combined".
export function candidateAuthors(r, candidate) {
  const graph = r.input.graph, roles = r.team?.roles ?? {}
  let ids = [candidate]
  if (graph?.nodes.some(n=>n.kind==='Check' && n.config.mode==='compete')) {
    ids = candidateGroups(graph).find(group=>group.id===candidate)?.ids ?? []
  } else if (graph && candidate==='combined') {
    ids = graph.nodes.filter(n=>n.kind==='Agent' && ['code','test'].includes(n.config.role)).map(n=>n.id)
  } else if (!graph && candidate==='C+T') ids = ['code','test']
  return ids.map(id=>roles[id]).filter(x=>x && x.reason!=='BRANCH_NOT_SELECTED')
}
// Presentation only. The daemon checks the sealed tree and current state on every request.
export function candidateLock(r, c) {
  if (!c || c.state !== 'passed') return '검사 통과 필요'
  if (r.team?.winner && r.team.winner !== c.id) return '첫 통과 후보 ' + r.team.winner + '만 선택 가능'
  if (r.team && r.team.candidates.filter(x => x.state === 'passed').length < r.team.minSuccess)
    return '최소 ' + r.team.minSuccess + '개 후보 통과 필요'
  if (r.collected || r.receiptId) return '종료된 후보'
  if (r.allowedActions && !r.allowedActions.includes('prepare') &&
      !(r.allowedActions.includes('approve') && r.team?.selected === c.id)) return '현재 단계에서 선택 불가'
  return ''
}

export function selectionMatches(preview, version, candidate, ids) {
  return preview?.stateVersion === version && preview.candidate === candidate.id &&
    preview.candidatePatchHash === candidate.patchHash && Array.isArray(preview.groupIds) &&
    preview.groupIds.length === ids.length && new Set(ids).size === ids.length &&
    JSON.stringify([...ids].sort()) === JSON.stringify([...preview.groupIds].sort())
}

export function selectionBlocker(preview) {
  if (preview.missingPaths?.length) return '함께 선택해야 하는 파일 · ' + preview.missingPaths.join(' · ')
  if (preview.blocker === 'CODE_GROUP_REQUIRED') return '테스트 외에 코드 변경을 한 묶음 이상 선택하세요.'
  if (preview.blocker === 'STALE_GROUP' || preview.duplicateGroupIds?.length || preview.unknownGroupIds?.length)
    return '묶음 목록이 바뀌었거나 중복됐습니다. 후보를 다시 여세요.'
  return preview.selectionAllowed && !preview.blocker ? '' : '현재 조합으로 준비할 수 없습니다.'
}

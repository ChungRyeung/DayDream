import { e, kv, button, stamp } from './ui.js'

// Only this live tab has the original bytes. Never persist request bodies
// or interactive session credentials to the outbox or browser storage.
const bodies = new Map()
export function rememberPending(row, serialized) {
  if (bodies.size >= 256) bodies.delete(bodies.keys().next().value)
  bodies.set(row.key, serialized)
}
export function forgetPending(key) {
  if (key) bodies.delete(key)
  else bodies.clear()
}
export async function originalRequest(row) {
  const raw = bodies.get(row.key)
  if (!row.unreceived || !raw || (await intent(row.key,row.path,raw)).hash !== row.hash)
    throw Error('원본 요청의 미접수가 확정되지 않았습니다.')
  return JSON.parse(raw)
}

export async function intent(key, path, serialized) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(serialized))
  return {
    key,
    path,
    hash: Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join(''),
  }
}
export function pendingCard(row, actions = true) {
  const known = row.status !== 'unknown'
  const retry = row.unreceived && bodies.has(row.key)
  const target=row.target
  return `<article class="card">
 <h3 class="${known ? '' : 'ask'}">${known ? '접수 기록 있음' : row.unreceived ? '미접수 확인' : '접수 여부 미확인'}</h3>
 <p>${known ? '접수 상태와 실행 결과는 다를 수 있습니다.' : '이 요청을 자동으로 다시 보내지 않습니다. 실제 작업과 영수증을 대조하세요.'}</p>
 ${kv('대상', row.path)}${kv('요청 시각', stamp(row.at))}${kv('요청 키', row.key, true)}${kv('본문 지문', row.hash, true)}
 ${kv('요청 당시 처리 결과', row.status)}${row.runId ? kv('실행', row.runId, true) : ''}
 ${target?kv(target.file?'파일 영수증':target.group?'묶음 ID':'공유 설정',target.file||target.group||target.setting,true)+
   kv('요청 당시 버전',target.version)+kv('최신 버전',target.latestVersion)+kv('현재 상태',target.latestState):''}
 ${
   actions
     ? `<div class="actions">${row.runId ? button('open-request', '실행 열기', 'next', 'tiny', 'data-id="' + e(row.runId) + '"') : ''}
 ${row.hasOriginal?button('saved-result','당시 결과 열기','','tiny','data-id="'+e(row.key)+'"'):''}
 ${target?.file?button('pc-files','현재 영수증','','tiny','data-file-action="inspect" data-file-id="'+e(target.file)+'"'):''}
 ${target?.group?button('pc-files','현재 묶음 열기','','tiny','data-file-action="list" data-file-id="'+e(target.group)+'"'):''}
 ${retry ? button('retry-request', '원래 요청 다시 보내기', '', 'tiny', 'data-id="' + e(row.key) + '"') : ''}
 ${button('ack-request', '확인 목록에서 정리', '', 'tiny', 'data-id="' + e(row.key) + '"')}</div>`
     : ''
 }</article>`
}

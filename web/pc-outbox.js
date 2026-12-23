import { e, kv, button, stamp } from './ui.js'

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
  return `<article class="card">
 <h3 class="${known ? '' : 'ask'}">${known ? '접수 기록 있음' : '접수 여부 미확인'}</h3>
 <p>${known ? '접수 상태와 실행 결과는 다를 수 있습니다.' : '이 요청을 자동으로 다시 보내지 않습니다. 실제 작업과 영수증을 대조하세요.'}</p>
 ${kv('대상', row.path)}${kv('요청 시각', stamp(row.at))}${kv('요청 키', row.key, true)}${kv('본문 지문', row.hash, true)}
 ${kv('상태', row.status)}${row.runId ? kv('실행', row.runId, true) : ''}
 ${
   actions
     ? `<div class="actions">${row.runId ? button('open-request', '실행 열기', 'next', 'tiny', 'data-id="' + e(row.runId) + '"') : ''}
 ${button('ack-request', '확인 목록에서 정리', '', 'tiny', 'data-id="' + e(row.key) + '"')}</div>`
     : ''
 }</article>`
}

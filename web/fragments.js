const own = (obj, k) => Object.hasOwn(obj, k)
const map = (value) => value && typeof value === 'object' && !Array.isArray(value)
const node = (id) =>
  typeof id === 'string' &&
  /^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/.test(id) &&
  !own(Object.prototype, id) &&
  id !== 'prototype' &&
  id !== 'synthesis'
const validName = (value) =>
  typeof value === 'string' && !!value.trim() && value.length <= 80 && !/[\x00-\x1f\x7f]/.test(value)
export const isMember = (n) => ['Agent', 'Condition', 'Human', 'Settings', 'Retry','Merge'].includes(n?.kind)
export const validFragments = (pins) =>
  Array.isArray(pins) &&
  pins.length <= 32 &&
  pins.every(
    (p) =>
      map(p) &&
      Object.keys(p).length === 5 &&
      typeof p.id === 'string' &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(p.id) &&
      Number.isSafeInteger(p.version) &&
      p.version > 0 &&
      validName(p.name) &&
      typeof p.digest === 'string' &&
      /^[a-f0-9]{64}$/.test(p.digest) &&
      map(p.members) &&
      Object.keys(p.members).length > 0 &&
      Object.keys(p.members).length <= 32 &&
      Object.entries(p.members).every(([a, b]) => node(a) && node(b)),
  )
export function fragmentLabel(graph, id) {
  const pin = graph.fragments?.find((p) => Object.values(p.members).includes(id))
  return pin ? pin.name + ' v' + pin.version : ''
}
export function fragmentIssues(graph) {
  const ids = new Set(),
    used = new Set(),
    result = []
  for (const p of graph.fragments ?? []) {
    if (ids.has(p.id))
      result.push({
        code: 'DUPLICATE_SUBFLOW',
        message: '한 흐름에 같은 하위 흐름을 두 번 배정할 수 없습니다.',
      })
    ids.add(p.id)
    for (const id of Object.values(p.members)) {
      const n = graph.nodes.find((x) => x.id === id)
      if (!isMember(n))
        result.push({
          code: 'SUBFLOW_MEMBER_CHANGED',
          message: p.name + ' v' + p.version + '의 노드가 없습니다. 고정을 풀거나 삭제를 취소하세요.',
          node: id,
        })
      if (used.has(id))
        result.push({ code: 'DUPLICATE_TASK', message: '같은 역할이 두 하위 흐름에 속합니다.', node: id })
      used.add(id)
    }
  }
  return result
}

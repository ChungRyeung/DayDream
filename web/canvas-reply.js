const canRepeat = new Set([
  'stopped',
  'failed',
  'report_ready',
  'waiting_selection',
  'review_blocked',
  'waiting_approval',
  'proposal_ready',
  'rejected',
  'applied',
  'undone',
  'cancelled',
])
const canDraft = r => !r.collected && !r.input?.automation?.botId && canRepeat.has(r.state)
export const mayRerun = (r) => canDraft(r)&&(!r.team?.instructionHash||(!r.input?.automation&&!r.input?.localInference))
export const needsRulePlan = r => !!r?.team?.instructionHash && canDraft(r) && !r.input?.automation && !r.input?.localInference
export const mayAnswer = (r, x) =>
  mayRerun(r) &&
  !r.receiptId &&
  !['rejected', 'cancelled'].includes(r.state) &&
  x?.state === 'question' &&
  !!x.questionId &&
  Date.parse(x.questionExpiresAt) > Date.now()
export function replyBody(r, id, memo) {
  const role = r.team?.roles[id]
  if (!mayAnswer(r, role)) throw Error('STALE_QUESTION')
  if (!memo?.trim()) throw Error('답변을 입력하세요.')
  const { graph, flowId, flowVersion, answers } = r.input
  return {
    graph,
    flowId,
    version: flowVersion,
    answers,
    rerun: { parentId: r.id, from: [id] },
    reply: { role: id, questionId: role.questionId, stateVersion: r.stateVersion, memo: memo.trim() },
  }
}

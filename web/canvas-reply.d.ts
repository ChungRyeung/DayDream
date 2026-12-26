import type { Run, AgentRole } from '../shared/contracts.ts'
import type { FlowInput } from '../shared/flow.ts'

export function mayRerun(run: Run): boolean
export function needsRulePlan(run: Run): boolean
export function mayAnswer(run: Run, role?: AgentRole): boolean
export function replyBody(run: Run, roleId: string, memo: string): FlowInput & Required<Pick<FlowInput, 'reply'|'rerun'>>

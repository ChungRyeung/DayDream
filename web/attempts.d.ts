import type { Run, AgentRole, Event } from '../shared/contracts.ts'

export type TransferEntry = {
  at:string
  kind:string
  text:string
  role:string
  to?:string
  from?:string[]
  attempt?:string
  roleAttempt?:string
  fromAttempts?:{role:string;attempt:string}[]
  files?:string[]
}
export function roleAttempts(run:Run, role:string): AgentRole[]
export function attemptRows(run:Run, actor:AgentRole, events?:Event[], transfers?:TransferEntry[]):
  {at:string;kind:string;route?:string;text:string;files?:string[]}[]

import type { CallActivity, CallPurpose } from '../shared/contracts.ts'
type Dispatch = {
  role:string;attempt:string;runId?:string;kind:string;state:string;awaitingSend?:boolean
  purpose?:CallPurpose;retried?:boolean;continuation?:boolean
}
export function knownPurpose(value:unknown):value is CallPurpose
export function callActivity(rows:Dispatch[]):CallActivity
export function callLabel(row:Partial<Dispatch>):string
export function activitySummary(activity?:CallActivity):string

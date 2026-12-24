import type {Node} from './graph.js'
export type Rate={
  id:string
  provider:string
  model:string
  input:number
  output:number
  inputRate:number
  outputRate:number
}
export type CostPlan={limit:number;rates:Rate[]}
export function validCostPlan(p:unknown):p is CostPlan
export function matchesAgents(plan:CostPlan,nodes:Node[]):boolean
export function forecast(rate:Rate):number
export function canonicalCost(plan:CostPlan):CostPlan

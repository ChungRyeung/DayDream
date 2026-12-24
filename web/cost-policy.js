// Rates are entered in USD per million tokens with up to three decimals.
// A thousandth USD / 1M tokens equals one billionth USD / token. Restrict
// factors so the products for all 64 nodes stay exact as JS safe integers.
const int=(n,max,min=0)=>Number.isSafeInteger(n)&&n>=min&&n<=max
const keys=(o,names)=>o&&typeof o==='object'&&!Array.isArray(o)&&
  Object.keys(o).length===names.length&&names.every(n=>Object.hasOwn(o,n))
export function validCostPlan(p){
  return !!(keys(p,['limit','rates'])&&int(p.limit,100_000_000_000_000,1)&&
    Array.isArray(p.rates)&&p.rates.length>=1&&p.rates.length<=64&&
    p.rates.every(r=>keys(r,['id','provider','model','input','output','inputRate','outputRate'])&&
      typeof r.id==='string'&&r.id.length>0&&r.id.length<=40&&
      ['codex','claude','gemini','ollama','lmstudio','openai-api','anthropic-api','gemini-api','xai-api'].includes(r.provider)&&
      typeof r.model==='string'&&r.model.length<=256&&r.model.trim()===r.model&&!!r.model&&
      int(r.input,2000000,1)&&int(r.output,2000000,1)&&
      int(r.inputRate,1000000)&&int(r.outputRate,1000000))&&
    new Set(p.rates.map(r=>r.id)).size===p.rates.length)
}
export function matchesAgents(plan,nodes){
  const agents=nodes.filter(n=>n.kind==='Agent')
  if(!validCostPlan(plan)||agents.length!==plan.rates.length)return false
  return agents.every(n=>plan.rates.some(r=>r.id===n.id&&r.provider===n.config.provider&&
    r.model===n.config.model))
}
export function forecast(rate){
  return rate.input*rate.inputRate + rate.output*rate.outputRate
}
export function canonicalCost(plan){
  return {limit:plan.limit,rates:plan.rates.map(({id,provider,model,input,output,inputRate,outputRate})=>
    ({id,provider,model,input,output,inputRate,outputRate})).sort((a,b)=>a.id===b.id?0:a.id<b.id?-1:1)}
}

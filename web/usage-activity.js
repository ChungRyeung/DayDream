// All counters originate from individual dispatches. A retry is an attribute
// of a role attempt, never an extra call added to its purpose.
const labels={
  plan:['계획','Plan'],code:['구현','Code'],test:['테스트','Test'],
  review:['리뷰','Review'],synthesis:['종합','Synthesis'],consult:['자문','Consultation'],
}
export const knownPurpose=value=>typeof value==='string'&&Object.hasOwn(labels,value)
const language=()=>globalThis.document?.documentElement?.lang==='en'?1:0
export function callLabel(row){
  const en=language()
  return [knownPurpose(row.purpose)?labels[row.purpose][en]:
    row.kind==='consult'?labels.consult[en]:en?'Unclassified':'목적 미기록',
    row.retried&&(en?'Retry':'재시도'),row.continuation&&(en?'Follow-up':'추가 호출')].filter(Boolean).join(' · ')
}
export function callActivity(rows){
  const purposes={plan:0,code:0,test:0,review:0,synthesis:0,consult:0}
  let retryCalls=0,followups=0,unclassified=0
  const attempts=new Set(),retries=new Set()
  for(const row of rows){
    if(row.awaitingSend||row.state==='unsent')continue
    const purpose=row.kind==='consult'?'consult':row.purpose
    if(!knownPurpose(purpose)){unclassified++;continue}
    purposes[purpose]++
    if(purpose==='consult')continue
    if(row.continuation)followups++
    if(row.retried)retryCalls++
    if(!row.attempt||row.attempt==='unknown')continue
    const key=JSON.stringify([row.runId,row.role,row.attempt])
    attempts.add(key)
    if(row.retried)retries.add(key)
  }
  return {purposes,attempts:attempts.size,retries:retries.size,retryCalls,followups,unclassified}
}
export function activitySummary(a){
  const en=language()
  if(!a)return en?'Call breakdown unavailable':'호출 구분 미기록'
  const breakdown=Object.keys(labels).filter(k=>a.purposes[k]).map(k=>labels[k][en]+' '+a.purposes[k])
  if(a.unclassified)breakdown.push((en?'Unclassified ':'미분류 ')+a.unclassified)
  if(!a.attempts)return breakdown.join(' · ')||(en?'No dispatches':'전송 없음')
  return [...breakdown,
    en?'Role attempts '+a.attempts:'역할 시도 '+a.attempts+'회',
    en?'Retries '+a.retries+' ('+a.retryCalls+' calls)':'재시도 '+a.retries+'회 ('+a.retryCalls+'건 전송)',
    a.followups&&(en?'Follow-ups '+a.followups:'회차 내 추가 호출 '+a.followups+'건'),
  ].filter(Boolean).join(' · ')
}

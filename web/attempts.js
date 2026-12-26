// The run, agent attempt and terminal call are independent identifiers.
// Old records missing a binding cannot be assigned to one of several retries.
export function roleAttempts(run, role) {
  const result=new Map()
  for(const actor of run?.team?.attempts||[])
    if(actor.id===role&&actor.attemptId)result.set(actor.attemptId,actor)
  const current=run?.team?.roles?.[role]
  if(current){
    result.delete(current.attemptId)
    result.set(current.attemptId,current)
  }
  return [...result.values()]
}

export function attemptRows(run, actor, events=[], transfers=[]) {
  const role=actor.id, attempt=actor.attemptId
  if(!role||!attempt)return []
  const unique=roleAttempts(run,role).length===1
  const belongs=id=>id===attempt||(!id&&unique)
  const rows=[]
  for(const item of events){
    if(item.runId!==run.id)continue
    const change=item.roleUpdates?.find(x=>x.role===role&&x.attemptId===attempt)
    if(change)rows.push({at:item.at,kind:'state',text:change.state+' · '+item.phase})
  }
  for(const item of run.trace||[]){
    if(item.id===role&&belongs(item.attemptId))
      rows.push({at:item.at,kind:'node',text:[item.state,item.detail].filter(Boolean).join(' · ')})
  }
  for(const item of run.hookEvents||[]){
    if(item.nodeId===role&&belongs(item.attemptId))
      rows.push({at:item.at,kind:'hook',text:item.id+' · '+item.status+' · '+item.durationMs+' ms'})
  }
  for(const item of transfers){
    const recipient=item.roleAttempt||(item.attempt===run.attemptId?undefined:item.attempt)
    const sender=item.fromAttempts?.find(x=>x.role===role)
    if(item.role===role?!belongs(recipient):!item.from?.includes(role)||!belongs(sender?.attempt))continue
    const route=[...(item.from||[]),item.to].filter(Boolean).join(' → ')
    rows.push({at:item.at,kind:item.kind,route,text:item.text||'',files:item.files})
  }
  return rows.sort((a,b)=>Date.parse(a.at)-Date.parse(b.at))
}

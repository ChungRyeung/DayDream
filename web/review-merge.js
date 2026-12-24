// Shared by the PC renderer, graph compiler and scheduler. A synthesis
// produces advice only. It must never be counted as an independent vote.
export function reviewWave(graph, reader) {
  const source = port => graph.edges.find(e=>e.to===port)?.from
  const merge = source(reader+'.results')?.split('.')[0]
  if(!merge)return 0
  const order={patch:1,candidate:2,checks:2,final:3,finalChecks:3}
  const targets=graph.edges.filter(e=>e.to===merge+'.items'&&e.from.endsWith('.findings'))
    .map(e=>source(e.from.split('.')[0]+'.target')?.split('.')[1])
  return Math.max(0,...targets.map(k=>order[k]||0))
}

export function mergeOpinions(input) {
  const locations=new Map(),verdicts=new Map(),unique=new Map()
  let count=0
  const norm=s=>String(s??'').normalize('NFC').trim().replace(/\s+/g,' ')
  const reviews=[]
  for(const {id,attemptId,target,verdict,summary,findings} of input){
    reviews.push({id,attemptId,target,verdict,summary})
    if(!verdicts.has(target))verdicts.set(target,new Set())
    verdicts.get(target).add(verdict)
    for(const f of findings??[]){
      count++
      const site=[target,f.path??'',f.line??0]
      const key=JSON.stringify([...site,norm(f.request),norm(f.evidence)])
      if(!unique.has(key))unique.set(key,{target,path:f.path,line:f.line,evidence:f.evidence,request:f.request,sources:[]})
      unique.get(key).sources.push({id,owner:f.owner,severity:f.severity})
      if(!f.path||!f.line)continue
      const place=JSON.stringify(site)
      if(!locations.has(place))locations.set(place,new Set())
      locations.get(place).add(norm(f.request))
    }
  }
  return {reviews,items:[...unique.values()],duplicates:count-unique.size,
    disputedVerdicts:[...verdicts].filter(([,v])=>v.size>1).map(([target,v])=>({target,verdicts:[...v]})),
    differentRequests:[...locations].filter(([,v])=>v.size>1).map(([key])=>JSON.parse(key))}
}

import {settingsMode,type Node,type Graph} from '../web/graph.js'

export type Field='skills'|'hooks'|'memoryIds'|'context'
export function effectiveSettings(graph:Graph,n:Node){
  const rank={project:0,recipe:1,linked:2}
  const sources=graph.edges.filter(e=>e.to===n.id+'.settings')
    .map(e=>e.from.split('.')[0]).sort()
    .map(id=>graph.nodes.find(x=>x.id===id)).filter((s):s is Node=>s?.kind==='Settings')
    .sort((a,b)=>rank[a.config.settingsLayer??'linked']-rank[b.config.settingsLayer??'linked'])
  const inherit=n.config.inheritance??'inherit'
  const mode=(field:Field)=>settingsMode(n.config,field)
  const contributors=(field:Field)=>sources.filter(s=>
    mode(field)==='inherit'||(field==='hooks'&&!s.config.optionalHooks))
  const shared=(key:Exclude<Field,'context'>)=>[...new Set([
    ...contributors(key).flatMap(s=>s.config[key]??[]),
    ...(mode(key)==='empty'?[]:n.config[key]??[]),
  ])]
  const sourceModel=sources.filter(s=>s.config.modelDefault?.startsWith(n.config.provider+'=')).at(-1)
  function fieldsFrom(s:Node){
    const fields:string[]=(['skills','hooks','memoryIds','context'] as const)
      .filter(k=>contributors(k).includes(s)&&!!s.config[k]?.length)
    if(sourceModel===s&&n.config.modelMode==='inherit')fields.push('model')
    return fields
  }
  return {sources,inherit,mode,contributors,shared,sourceModel,fieldsFrom}
}

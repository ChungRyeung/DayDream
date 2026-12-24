import type { DefinitionCopy, SkillLink } from './skills-catalog.ts'
import type { SkillInfo } from './resources.ts'

// Compare only declarative metadata already parsed by the resource reader.
// Never invoke an executable, a model or an MCP server to report compatibility.
const declared = ['providers','models','tools','permissions','mcp'] as const
export function skillDelta(before:DefinitionCopy, after:DefinitionCopy) {
  const a=before.info, b=after.info
  const declarations=declared.flatMap(field=>{
    const left=new Set<string>(a[field]??[])
    const right=new Set<string>(b[field]??[])
    const added=[...right].filter(x=>!left.has(x))
    const removed=[...left].filter(x=>!right.has(x))
    return added.length||removed.length?[{field,added,removed}]:[]
  })
  const oldRefs=new Map(a.references.map(ref=>[ref.path,ref]))
  const newRefs=new Map(b.references.map(ref=>[ref.path,ref]))
  const references=Array.from(new Set([...oldRefs.keys(),...newRefs.keys()])).sort().flatMap(path=>{
    const previous=oldRefs.get(path), next=newRefs.get(path)
    if(previous && next && previous.hash===next.hash && previous.includeInPrompt===next.includeInPrompt)return []
    return [{path,change:!previous?'added':!next?'removed':'changed',delivered:!!next?.includeInPrompt}]
  })
  const beforeLines=before.instructions.split(/\r?\n/)
  const afterLines=after.instructions.split(/\r?\n/)
  const limit=Math.min(beforeLines.length,afterLines.length)
  let first=0,tail=0
  while(first<limit && beforeLines[first]===afterLines[first])first++
  while(tail<limit-first && beforeLines.at(-tail-1)===afterLines.at(-tail-1))tail++
  const text = before.instructions!==after.instructions ? {
    first:first+1,before:beforeLines.length-first-tail,after:afterLines.length-first-tail,
  } : undefined
  return {
    nameChanged:a.name!==b.name,descriptionChanged:a.description!==b.description,
    from:a.version,to:b.version, declarations, references,text,
  }
}
export function profileMatrix(info:SkillInfo, providers:string[], links:SkillLink[]) {
  const requiresTools=!!(info.tools.length||info.mcp.length||info.permissions.length)
  const modelIds=info.models.filter(x=>x!=='inherit')
  return providers.map(provider=>{
    const linked=links.some(link=>link.provider===provider)
    const scopeMismatch=!!info.providers?.length && !info.providers.includes(provider)
    const state=info.compatibility==='blocked'?'blocked':scopeMismatch?'provider_excluded':
      requiresTools?'instructions_only':info.compatibility==='unverified'?'unconfirmed':'prompt'
    return {provider,linked,state,allowedModels:info.models.includes('inherit')?[]:modelIds}
  })
}

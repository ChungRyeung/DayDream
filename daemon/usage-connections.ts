import type {FastifyInstance} from 'fastify'
import {probeLocal} from './local-models.ts'
import {codexAccountUsage} from './usage-codex.ts'
import {claudeAccountUsage} from './usage-claude.ts'

async function ollamaUsage(){
  const profile=await probeLocal('ollama')
  if(!profile.version)return {status:'offline',at:Date.now()}
  const details=profile.modelDetails as {name:string;context:number}[]|undefined
  // Report a verified installed Gemma model only, never user-created tags,
  // filenames, digests or the unfiltered local profile.
  const gemma=details?.find(m=>/^gemma4:(?:\d+b|e\d+b|latest)$/i.test(m.name)&&profile.models.includes(m.name))
  return {
    status:profile.available?'connected':'empty',at:Date.now(),models:profile.models.length,
    gemma:gemma?.name,
  }
}

// Keep account lookups separate from execution history. A PC dashboard may
// share a pending read with another tab, but it can never choose a CLI path,
// directory, credentials, model, command or server address.
export function registerUsageConnections(app:FastifyInstance){
  const readers={codex:codexAccountUsage,claude:claudeAccountUsage,ollama:ollamaUsage}
  const recent=new Map<string,{expires:number;result:Promise<unknown>}>()
  app.post('/api/usage/connections/:provider',async(req,res)=>{
    if(!req.headers.origin||req.headers['sec-fetch-site']!=='same-origin')
      return res.code(403).send({error:'PC_UI_ONLY'})
    const {provider} = req.params as {provider:string}
    if(!Object.hasOwn(readers,provider)||Object.keys(req.body as object).length)
      return res.code(400).send({error:'INVALID_INPUT'})
    res.header('Cache-Control','no-store')
    const saved=recent.get(provider)
    if(saved&&saved.expires>Date.now())return saved.result
    const entry={expires:Infinity,result:readers[provider as keyof typeof readers]()
      .catch(()=>({at:Date.now(),status:'unavailable'}))
      .finally(()=>{entry.expires=Date.now()+(provider==='claude'?60000:15000)})}
    recent.set(provider,entry)
    return entry.result
  })
}

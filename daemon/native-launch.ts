// A CLI-authenticated request may open a fixed local binary. No request can
// name a command, choose a run, post keys or confirm a dialog over HTTP.
import type { FastifyInstance } from 'fastify'
import { Problem } from '../shared/contracts.ts'
import type { Engine } from './engine.ts'
import {launchWindow,type BenchProcess} from './native-window.ts'
import {resources} from './resource-policy.ts'
import { type NativeApi,unavailableApi } from './native-api.ts'
import { Workbench } from './native-workbench.ts'
import type { NativeTerminal } from './native-terminal.ts'
import { requiresLocalInference } from './provider-policy.ts'
import { m9,projectDirectory } from './native-cutover.ts'
export type {BenchProcess} from './native-window.ts'
export type StarterProject={dir:string;draft?:string}

export function starterProject(body:unknown):StarterProject|undefined{
  if(!body||typeof body!=='object'||Array.isArray(body))throw new Problem(400,'INVALID_INPUT')
  const fields=Object.keys(body)
  if(!fields.length)return
  const {dir,draft}=body as Partial<StarterProject>
  if(!m9||fields.some(k=>!['dir','draft'].includes(k))||typeof dir!=='string'||
     draft!==undefined&&(typeof draft!=='string'||!/^\d{1,30}$/.test(draft)))throw new Problem(400,'INVALID_INPUT')
  return {dir:projectDirectory(dir),draft}
}

export async function launchWorkbench(engine:Engine,term:NativeTerminal,api:NativeApi=unavailableApi,project?:StarterProject):Promise<BenchProcess>{
  return launchWindow(out=>{
    const bench=new Workbench(engine,term,out,api)
    return {start:()=>bench.start(project),receive:line=>bench.receive(line),dispose:()=>bench.dispose(),
      get stopped(){return engine.stopped},tick:()=>bench.tick(),unavailable:()=>bench.unavailable()}
  })
}
export function registerWorkbench(app:FastifyInstance,engine:Engine,factory:()=>NativeTerminal,launch=launchWorkbench,api:NativeApi=unavailableApi){
  let pending=false,child:BenchProcess|undefined,closing=false
  app.post('/api/native/workbench',async req=>{
    const h=req.headers
    if(h.origin!==undefined||h['sec-fetch-site']!==undefined||h['x-canvas-recorded']!==undefined||
       h['x-canvas-retry']!==undefined||requiresLocalInference()||closing||engine.stopped||engine.store.recoveryOnly)
      throw new Problem(403,'PC_CLI_ONLY')
    const project=starterProject(req.body)
    if(pending||child&&!child.closed)throw new Problem(409,'NATIVE_VIEW_ACTIVE')
    pending=true
    try{
      child=await launch(engine,factory(),api,project)
      if(engine.store)resources(engine.store).trackWindow(()=>child&&!child.closed?child.processId:undefined)
      if(closing||engine.stopped){child.close();throw new Problem(409,'DAEMON_STOPPING')}
      return {opened:true,protocol:3}
    }finally{pending=false}
  })
  app.addHook('onClose',async()=>{closing=true;child?.close()})
}

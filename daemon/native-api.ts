// Only PC-owned panel handlers construct requests. Never accept HTTP
// routes, request headers, idempotency keys or credentials on the wire.
import {randomUUID} from 'node:crypto'
import type {FastifyInstance} from 'fastify'
import {Problem,host,port} from '../shared/contracts.ts'
import {requiresLocalInference} from './provider-policy.ts'

export type NativeApi=<T=unknown>(path:string,body?:object,method?:'GET'|'POST'|'PUT'|'PATCH'|'DELETE',scope?:'studio')=>Promise<T>
export const unavailableApi:NativeApi=async()=>{throw new Problem(503,'NATIVE_DAEMON_REQUIRED')}
export function nativeApi(app:FastifyInstance,token:string):NativeApi{
  const local=host+':'+port
  return async<T>(path:string,body?:object,method:'GET'|'POST'|'PATCH'|'PUT'|'DELETE'=body?'POST':'GET',scope?:'studio')=>{
    if(requiresLocalInference()||!/^\/[a-z][a-z0-9-]*(?:[/?]|$)/.test(path)||
      /[\\#\x00-\x20]|\.\.|%(?:2e|5c)/i.test(path.split('?')[0])||
      /^\/(?:shutdown|hello|native)(?:[/?]|$)/.test(path))throw new Problem(403,'PC_CLI_ONLY')
    const result=await app.inject({
      method,url:'/api'+path,headers:{host:local,'x-canvas':token,
        ...(scope==='studio'?{origin:'http://'+local,'sec-fetch-site':'same-origin'}:{}),
        ...(method!=='GET'?{'content-type':'application/json','idempotency-key':randomUUID()}:{})},
      ...(method!=='GET'?{payload:JSON.stringify(body??{})}:{}),
    })
    if(result.statusCode>=300){
      let code='NATIVE_REQUEST_FAILED'
      try{const v=result.json().error;if(typeof v==='string'&&/^[A-Z0-9_]{1,100}$/.test(v))code=v}catch{}
      throw new Problem(result.statusCode,code)
    }
    return (result.body?result.json():undefined) as T
  }
}

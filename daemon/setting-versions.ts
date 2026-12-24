import {effectiveSettings} from './setting-sources.ts'
import {checkedDirectory,inside} from './workspace.ts'
import {protectedWorkRoot} from './attempt-space.ts'
import {lstat} from 'node:fs/promises'
import {lstatSync} from 'node:fs'
import { randomUUID } from 'node:crypto'
import type {FastifyInstance,FastifyRequest} from 'fastify'
import {z} from 'zod'
import {hashBody} from '../shared/local.ts'
import {looksSecret,Problem} from '../shared/contracts.ts'
import type {Store} from './store.ts'
import type {FlowRecord,FlowMeta} from './flow-library.ts'
import {requiresLocalInference} from './provider-policy.ts'

const safe=(n:number)=>z.string().max(n).refine(x=>x.isWellFormed()&&!looksSecret(x)&&
  !/[\x00-\x08\x0b-\x1f\x7f-\x9f]|(?:[a-z]:[\\/]|\\\\|\/(?:Users|home|root)\/)/i.test(x))
const list=z.array(safe(300)).max(16)
const config=z.strictObject({settingsLayer:z.enum(['project','recipe','linked']).optional(),
  skills:list.optional(),hooks:list.optional(),memoryIds:list.optional(),context:safe(4096).optional(),
  modelDefault:safe(160).optional(),optionalHooks:z.boolean().optional()})
const pin=z.strictObject({id:z.uuid(),version:z.number().int().positive(),digest:z.string().regex(/^[a-f0-9]{64}$/)})
const put=z.strictObject({id:z.uuid().optional(),previous:z.number().int().min(0),name:safe(64).refine(x=>!!x.trim()),config})
type RecordVersion=z.infer<typeof pin>&{name:string;config:z.infer<typeof config>;at:string}
const item='shared-setting',head='shared-setting-head'
const versionKey=(id:string,v:number)=>id+'/'+v
type Default={revision:number;pin:z.infer<typeof pin>|null;project?:string;recipe?:string}
const kind='setting-default'
export function defaultSkillUsers(s:Store,dir:string,touches:(tokens?:string[])=>boolean|undefined){
  const stat=lstatSync(dir,{bigint:true})
  const project=hashBody([[dir,String(stat.dev),String(stat.ino),String(stat.birthtimeNs)],'project',''])
  return s.keys(kind).flatMap(k=>{
    const setting=s.read<Default>(kind,k)
    if(!setting.pin||(k!==project&&setting.project!==project))return []
    const v=s.read<RecordVersion>(item,versionKey(setting.pin.id,setting.pin.version))
    return touches(v.config.skills)?[{kind:k===project?'프로젝트 기본 설정':'레시피 기본 설정',
      subject:v.name+' v'+v.version,role:setting.recipe||'새 초안',provider:'',state:'상속하는 역할에 적용'}]:[]
  })
}
export function assertSettings(s:Store,values:unknown){
  const {settingPin,autoDefault,autoTargets,...data}=values as Record<string,unknown>
  if(autoTargets!==undefined&&!autoDefault)throw new Problem(409,'SETTING_VERSION_CHANGED')
  if(autoDefault&&(!settingPin||autoDefault!==data.settingsLayer))throw new Problem(409,'SETTING_VERSION_CHANGED')
  if(!settingPin)return
  const ref=pin.parse(settingPin)
  const found=s.find<RecordVersion>(item,versionKey(ref.id,ref.version))
  if(!found||found.id!==ref.id||found.version!==ref.version||found.digest!==ref.digest||
     hashBody(config.parse(data))!==ref.digest||hashBody(config.parse(found.config))!==ref.digest)
    throw new Problem(409,'SETTING_VERSION_CHANGED')
}
export function registerSettings(app:FastifyInstance,s:Store,key:(r:FastifyRequest)=>string){
  const scope=z.strictObject({dir:z.string().max(2048).min(1),recipe:safe(128)})
  const binding=scope.extend({layer:z.enum(['project','recipe']),previous:z.number().int().min(0),pin:pin.nullable()})
  async function scopeKey(b:z.infer<typeof scope>){
    if(requiresLocalInference())throw new Problem(403,'PC_ONLY')
    const root=await checkedDirectory(b.dir)
    if(protectedWorkRoot(root)||inside(s.dir,root)||inside(root,s.dir))throw new Problem(403,'INVALID_PROJECT')
    const stat=await lstat(root,{bigint:true})
    const ref=[root,stat.dev.toString(),stat.ino.toString(),stat.birthtimeNs.toString()]
    return (layer:'project'|'recipe')=>hashBody([ref,layer,layer==='recipe'?b.recipe.trim().normalize('NFC'):''])
  }
  function resolveVersion(layer:'project'|'recipe',ref:z.infer<typeof pin>){
    const row=s.read<RecordVersion>(item,versionKey(ref.id,ref.version))
    assertSettings(s,{settingPin:ref,...row.config})
    if(row.config.settingsLayer!==layer)throw new Problem(409,'SETTING_LAYER_REQUIRED')
    return row
  }
  app.post('/api/setting-defaults/query',async req=>{
    const b=scope.parse(req.body),ref=await scopeKey(b)
    return (['project','recipe'] as const).map(layer=>{
      const d=s.find<Default>(kind,ref(layer))
      return {layer,revision:d?.revision??0,value:d?.pin?resolveVersion(layer,d.pin):null}
    })
  })
  app.post('/api/setting-defaults/bind',async req=>{
    const b=binding.parse(req.body),scopeFor=await scopeKey(b),ref=scopeFor(b.layer)
    if(b.layer==='recipe'&&!b.recipe.trim())throw new Problem(400,'RECIPE_NAME_REQUIRED')
    return s.claim(key(req),'setting-default',ref,b,()=>{
      if((s.find<Default>(kind,ref)?.revision??0)!==b.previous)throw new Problem(409,'SETTING_VERSION_CHANGED')
      if(b.pin)resolveVersion(b.layer,b.pin)
      const d={revision:b.previous+1,pin:b.pin}
      s.save(kind,ref,{...d,project:scopeFor('project'),...(b.layer==='recipe'?{recipe:b.recipe.trim().normalize('NFC')}:{})})
      return {id:'',actionResult:d}
    }).receipt.result
  })
  app.get('/api/setting-versions',async()=>{
    if(requiresLocalInference())throw new Problem(403,'PC_ONLY')
    const flows=s.keys('flow-head').map(id=>{
      const h=s.read<FlowMeta>('flow-head',id)
      return s.read<FlowRecord>('flow-version',versionKey(id,h.version))
    })
    return s.keys(item).map(k=>{
      const v=s.read<RecordVersion>(item,k)
      return {...v,latest:s.read<number>(head,v.id),usedBy:flows.flatMap(f=>{
        const nodes=f.graph.nodes.filter(n=>n.kind==='Settings'&&n.config.settingPin?.id===v.id&&
          n.config.settingPin.version===v.version)
        if(!nodes.length)return []
        const roles=f.graph.nodes.filter(n=>n.kind==='Agent').flatMap(n=>{
          const setting=effectiveSettings(f.graph,n)
          const fields=[...new Set(nodes.flatMap(x=>setting.fieldsFrom(x)))]
          return fields.length?[{id:n.id,fields}]:[]
        })
        return [{flow:f.name,version:f.version,roles}]
      })}
    }).sort((a,b)=>b.at.localeCompare(a.at))
  })
  app.post('/api/setting-versions',async req=>{
    if(requiresLocalInference())throw new Problem(403,'PC_ONLY')
    const b=put.parse(req.body)
    const {receipt}=s.claim(key(req),'setting-version',b.id??'new',b,()=>{
      const id=b.id??randomUUID(),version=b.previous+1
      if((b.id&&!b.previous)||(!b.id&&b.previous)||(s.find<number>(head,id)??0)!==b.previous)
        throw new Problem(409,'SETTING_VERSION_CHANGED')
      const row={id,name:b.name,version,at:new Date().toISOString(),config:b.config,digest:hashBody(b.config)}
      s.save(item,versionKey(id,version),row)
      s.save(head,id,version)
      return {id:'',actionResult:row}
    })
    return receipt.result
  })
}

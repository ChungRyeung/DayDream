// Server-owned forms. A native click resolves to a one-shot closure, never a
// route, pairing code, request body or approval target chosen by the child.
import { clean,looksSecret,Problem,type Run } from '../shared/contracts.ts'
import type { Engine } from './engine.ts'
import type { NativeApi } from './native-api.ts'
import type { NativeCanvas } from './native-canvas.ts'
import { button,type Field,type Panel,type Values } from './native-panel.ts'

export type Screen=Panel & { callbacks?:Handler[], qr?:boolean[][], openRun?:string, planFolder?:string, planFiles?:string[] }
export type Handler=(values:Values)=>Screen|Promise<Screen>
export type MenuItem=[string,Handler|string,string?]
export type Context={api:NativeApi,engine:Engine,dir:string,run?:Run,canvas?:Pick<NativeCanvas,'view'|'applySettingDraft'>}
export const back:MenuItem=['관리 홈','manage.home']
export const pc:MenuItem=['웹에서 열기','desk.web']
export const open=(openRun:string):Screen=>({title:'실행 이동',text:'',actions:[],openRun})
export const field=(key:string,label:string,value='',multi=false):Field=>({key,label,value,multiline:multi})
export const folder=(value='',key='dir',label='작업 폴더'):Field=>({key,label,value,browse:'folder'})
export const flag=(key:string,label:string,on=false)=>select(key,label,[['no','아니요'],['yes','예']],on?'yes':'no')
export function select(key:string,label:string,choices:(string|[string,string])[],value?:string):Field {
  const rows=choices.map(row=>typeof row==='string'?{label:row,value:row}:{value:row[0],label:clean(row[1]).slice(0,156)})
  if(!rows.length)throw new Problem(400,'EMPTY_LIST')
  return {key,label,value:value??rows[0].value,choices:rows}
}
export function pick<T>(items:T[],describe:(item:T)=>string,key='index',label='선택'):Field[]{
  if(!items.length)return []
  return [select(key,label,items.slice(0,500).map((x,i)=>[String(i),describe(x)]))]
}
export function requireValue(s:string){
  if(!s?.trim()||looksSecret(s))throw new Problem(400,'INVALID_INPUT')
  return s.trim()
}
export const lines=(s='')=>s.split(/\r?\n/).map(x=>x.trim()).filter(Boolean)
export const split=(s='')=>s.split(/[\n,]/).map(x=>x.trim()).filter(Boolean)
export function describe(data:unknown):string{
  return clean(JSON.stringify(data,(key,value)=>{
    if(/^(?:password|token|privatekey|secret|apikey|authorization|providerSessionId|tokenHash|accessToken|refreshToken)$/i.test(key))return undefined
    if(typeof value==='string'&&looksSecret(value))return '[민감 정보 생략]'
    return value
  },2)??'')
}
export function page(title:string,text:string,fields:Field[],items:MenuItem[]):Screen {
  const callbacks:Handler[]=[]
  const actions=items.map(([label,action,confirm])=>{
    if(typeof action==='string')return button(action,label,confirm)
    const id='manage.item.'+callbacks.length
    callbacks.push(action)
    return button(id,label,confirm)
  })
  return {title,text,fields,actions,callbacks}
}
export function info(title:string,data:unknown,link:string|Handler,extra:MenuItem[]=[]):Screen {
  return page(title,typeof data==='string'?data:describe(data),[],[...extra,['돌아가기',link],back])
}
export function confirmPage(title:string,text:string,accept:string,handler:Handler,cancel:Handler|string,message?:string):Screen{
  return page(title,text,[],[[accept,handler,message??(title+'\n표시된 대상을 확인하고 진행할까요?')],['취소',cancel],back])
}
export function opt<T extends object>(flag:boolean,part:T){return flag?part:{}}
export function parseJson(text:string){
  try{
    if(looksSecret(text))throw Error()
    const result:unknown=JSON.parse(text)
    if(!result||typeof result!=='object'||Array.isArray(result))throw Error()
    return result as Record<string,unknown>
  }catch{throw new Problem(400,'INVALID_INPUT')}
}
export const options=(yes:boolean,...items:MenuItem[]):MenuItem[]=>yes?items:[]
export function need(value:unknown,code='INVALID_INPUT'):asserts value{
  if(!value)throw new Problem(400,code)
}

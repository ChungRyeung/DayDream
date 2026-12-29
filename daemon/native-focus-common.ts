import {button, deny, type Panel, type Field, type Values} from './native-panel.ts'
import {clean, type Run} from '../shared/contracts.ts'

export const field=(key:string,label:string,value='',multiline=false):Field=>({key,label,value,multiline})
export const pick=(key:string,label:string,items:[string,string][],initial?:string):Field=>{
  const choices=items.slice(0,500).map(([value,name])=>({value,label:clean(name).slice(0,140)}))
  if(!choices.length)deny()
  return {key,label,choices,value:choices.find(o=>o.value===initial)?.value??choices[0].value}
}
export const yes=(key:string,label:string)=>pick(key,label,[['no','아니요'],['yes','예']])
export const fmt=(items:unknown)=>JSON.stringify(items,(_k,v)=>v,2)??'없음'
export const lines=(...items:(string|false|null|undefined)[])=>items.filter(Boolean).join('\n')
export const shorten=(s:string)=>s.slice(0,8)
export const idx=<T>(a:T[],key:string)=>{
  if(!/^(0|[1-9]\d{0,4})$/.test(key)||!Object.hasOwn(a,key))deny()
  return a[Number(key)]
}
export const desk=button('desk.home','작업실 메뉴')
export const web=button('desk.web','기존 PC 화면')
export const focus=button('focus.home','집중 화면')
export const usage=button('usage.home','사용량')
export const roleTitle=(r:Run,role:string)=>[role,r.team?.roles[role]?.provider,r.team?.roles[role]?.actualModel??r.team?.roles[role]?.model].filter(Boolean).join(' · ')
export const open=(id:string,role?:string):Panel=>({title:'실행 이동',text:'',actions:[],openRun:id,selectRole:role})
export type Callback=(v:Values)=>Panel|Promise<Panel>
export class LocalActions {
  private pending=new Map<string,Callback>()
  private prefix:string
  constructor(prefix:string){this.prefix=prefix}
  reset(){this.pending.clear()}
  action(id:string,label:string,invoke:Callback,confirm?:string){
    const key=this.prefix+'.'+id
    this.pending.set(key,invoke)
    return button(key,label,confirm)
  }
  async invoke(id:string,v:Values) {
    const fn=this.pending.get(id)
    this.reset()
    if(!fn)deny('NATIVE_FORM_EXPIRED')
    return fn(v)
  }
}

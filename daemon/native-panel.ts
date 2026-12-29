// Bounded, data-only forms. A child cannot choose an endpoint or submit a
// payload other than fields actually offered by the current daemon panel.
import { Problem } from '../shared/contracts.ts'
export type Field={key:string;label:string;value:string;choices?:{value:string;label:string}[];
  multiline?:boolean;readonly?:boolean;browse?:'folder'}
export type Button={id:string;label:string;confirm?:string}
export type Chart={kind:'heat'|'bars'|'line';title:string;labels:string[];rows:{label:string;values:number[]}[]}
export type Panel={title:string;text:string;fields?:Field[];actions:Button[];runId?:string;
  openRun?:string;selectRole?:string;planGraph?:import('../web/graph.js').Graph;
  planRerun?:import('../shared/flow.ts').FlowInput['rerun'];planSource?:{flowId:string;version:number};
  chart?:Chart;qr?:boolean[][];planFolder?:string;planFiles?:string[];canvasDraft?:boolean}
export type Values=Record<string,string>
export const nav=['list','plan','run','cli','control','review','desk.home','canvas.home','focus.home','studio.home','usage.home','manage.home','usage.planning','desk.palette','resource.home'] as const
export const button=(id:string,label:string,confirm?:string):Button=>({id,label,confirm})
export function deny(reason='NATIVE_FORM_EXPIRED'):never{throw new Problem(409,reason)}
export function pack(s:string){
  return Buffer.from(s.replaceAll('\0','�')).toString('hex')||'-'
}
export function unpack(value:string,limit=65536){
  if(value==='-')return ''
  if(!value||value.length>limit*2||value.length%2||/[^0-9a-f]/.test(value))deny()
  const bytes=Buffer.from(value,'hex')
  const text=bytes.toString()
  if(!Buffer.from(text).equals(bytes)||text.includes('\0'))deny()
  return text
}
export function integer(v:string){
  if(!/^(0|[1-9]\d{0,12})$/.test(v))deny()
  return Number(v)
}
export function formFrame(rev:number,p:Panel){
  const fields=p.fields??[]
  if(fields.length>10||p.actions.length>8||new Set(fields.map(f=>f.key)).size!==fields.length||
    new Set(p.actions.map(b=>b.id)).size!==p.actions.length)deny('NATIVE_PANEL_LIMIT')
  const row:(number|string)[]=['FORM',rev,pack(p.title),pack(p.text),fields.length]
  for(const f of fields){
    const options=f.choices??[]
    if(f.choices&&(!options.length||options.length>500))deny('NATIVE_OPTIONS_LIMIT')
    row.push(pack(f.label),f.readonly?'r':f.choices?'c':f.browse?'f':f.key==='$terminal'?'t':f.multiline?'m':'e',pack(f.value),options.length)
    for(const opt of options)row.push(pack(opt.label),pack(opt.value))
  }
  row.push(p.actions.length)
  for(const a of p.actions)row.push(pack(a.label),pack(a.confirm??''))
  const frame=row.join('\t')+'\n'
  if(frame.length>2*1024*1024)deny('NATIVE_PANEL_LIMIT')
  return frame
}
export function actionOf(p:Panel,fields:string[]){
  const [key,...raw]=fields
  if(key.startsWith('n')){
    const name=nav[integer(key.slice(1))]
    if(!name||raw.length)deny()
    return {action:name,values:{},nav:true}
  }
  const b=p.actions[integer(key)],visible=p.fields??[]
  if(!b||raw.length!==visible.length)deny()
  const values:Values=Object.create(null)
  for(const [i,f] of visible.entries()){
    const val=f.readonly?f.value:unpack(raw[i])
    if(f.choices&&!f.choices.some(o=>o.value===val))deny()
    values[f.key]=val
  }
  return {action:b.id,values,nav:false}
}

import { id, type Run } from '../shared/contracts.ts'
import type { Graph } from '../web/graph.js'
import type { FlowMeta, FlowRecord } from './flow-library.ts'
import type { NativeApi } from './native-api.ts'
import { deny, type Panel, type Values } from './native-panel.ts'
import { b,back,choice,f } from './native-canvas-fields.ts'

export type Saved={flowId:string;version:number}
export type CanvasFile={
  graph:Graph;selected:string[];source?:Saved;origin?:string;dirty:boolean
}
type Library={
  file:CanvasFile
  api:NativeApi
  load:(graph:Graph,saved?:Saved,origin?:string)=>Panel
  replace:(graph:Graph,notice?:string)=>Panel
  report:(title:string,text:string)=>Panel
}
type Sub={id:string;name:string;version:number;depth:number;tasks:number}
const lib=b('library','보관함')
const ask='저장하지 않은 초안을 교체할까요?'
const version=(s:string)=>{
  if(!/^[1-9][0-9]{0,8}$/.test(s))deny('INVALID_INPUT')
  return Number(s)
}
export const saveMenu=(file:CanvasFile):Panel=>({
  title:'워크플로우 저장',text:file.graph.name+'\n'+(file.source?
    '현재 연결된 v'+file.source.version+'에 이어 새 버전을 만듭니다. 기존 버전은 그대로 남습니다.':
    '이름을 지정하고 새 저장본을 만드세요.')+'\n미완성 초안도 저장할 수 있습니다. 실행 권한은 저장되지 않습니다.',
  fields:[f('name','이름',file.graph.name)],actions:[
    ...(file.source?[b('store','새 버전 저장','연결된 저장본의 새 버전을 만들까요?')]:[]),
    b('storeCopy',file.source?'사본으로 저장':'새로 저장','이 초안을 새 워크플로우로 보관할까요?'),back]})
export async function library(ctx:Library,a:string,v:Values,current?:Run):Promise<Panel>{
  const {file,api}=ctx
  const {graph,source,selected}=file
  if(a==='library')return {title:'보관함 · '+graph.name,text:[
    source?'저장본 '+source.flowId+'  ·  v'+source.version:'로컬 편집 사본',
    file.dirty?'저장하지 않은 편집이 있습니다.':'',
    '현재 실행을 가져오면 그 실행을 기준으로 부분 재실행하거나 독립적으로 비교할 수 있습니다.',
    '공유용 레시피는 시스템별 설정과 적용 권한을 제외합니다.'].filter(Boolean).join('\n'),
    actions:[b('save','저장'),b('saved','저장본 열기'),b('new','새 캔버스'),
      ...(current?.input.graph?[b('current','현재 실행 복사',ask)]:[]),
      b('subflows','하위 흐름'),b('portable','가져오기·내보내기'),back]}
  if(a==='save')return saveMenu(file)
  if(a==='store'||a==='storeCopy'){
    if(a==='store'&&!source)deny()
    if(!v.name.trim())deny('INVALID_INPUT')
    const result=await api<FlowRecord>('/flows',{graph:{...graph,name:v.name.trim()},
      ...(a==='store'?{id:source!.flowId,expectedVersion:source!.version}:{})})
    return ctx.load(result.graph,{flowId:result.id,version:result.version},file.origin)
  }
  if(a==='saved'){
    const {flows}=await api<{flows:FlowMeta[]}>('/flows')
    if(!flows.length)return {title:'저장본',text:'저장된 워크플로우가 없습니다.',actions:[b('save','저장'),lib,back]}
    return {title:'저장한 워크플로우',text:'이름과 최근 버전을 확인하세요. 최신 500개를 표시합니다.',
      fields:[choice('flow','저장본',flows.slice(0,500).map(x=>[x.id,x.name+' · v'+x.version+' · '+x.id.slice(0,8)]),source?.flowId)],
      actions:[b('versions','버전 선택'),b('loadLatest','최신 버전 열기',ask),lib,back]}
  }
  if(['loadLatest','versions','load','versionDiff'].includes(a)){
    const key=id.parse(v.flow)
    if(a==='loadLatest'||a==='load'){
      const rec=await api<FlowRecord>('/flows/'+key+(a==='load'?'/versions/'+version(v.version):''))
      return ctx.load(rec.graph,{flowId:rec.id,version:rec.version})
    }
    if(a==='versionDiff'){
      const from=version(v.base),to=version(v.version)
      const {from:earlier,to:later,...diff}=await api<{from:FlowRecord;to:FlowRecord}>('/flows/'+key+'/compare?from='+from+'&to='+to)
      return ctx.report(earlier.name+' · v'+from+' → v'+to+' · '+later.name,JSON.stringify(diff,null,2))
    }
    const {versions}=await api<{versions:FlowMeta[]}>('/flows/'+key+'/versions')
    const rev=versions[0]
    return {title:rev.name+' · 버전 선택',text:versions.slice(0,100).map(r=>'v'+r.version+' · '+r.updatedAt+' · '+r.name).join('\n'),
      fields:[choice('flow','저장본',[[key,rev.name]]),f('version','열기·비교 버전',rev.version),f('base','비교 기준',Math.max(1,rev.version-1))],
      actions:[b('load','선택 버전 열기',ask),b('versionDiff','변경과 영향'),lib,back]}
  }
  if(a==='portable')return {title:'공유용 레시피',text:'가져올 JSON을 아래에 붙여넣으세요. 경로·자유 지시문·적용 권한이 없는 공유용 형식만 허용됩니다. 내보낼 때는 현재 초안만 사용합니다.',
    fields:[f('json','레시피 JSON','',true)],actions:[b('import','가져오기',ask),b('export','내보내기'),lib,back]}
  if(a==='export'){
    const recipe=await api('/subflows/export',{graph})
    return {title:'공유용 레시피 · JSON을 선택해 복사하세요',text:JSON.stringify(recipe),actions:[lib,back]}
  }
  if(a==='import'){
    const input=JSON.parse(v.json)
    if(!input||Array.isArray(input)||typeof input!=='object')deny('INVALID_RECIPE')
    return ctx.load((await api<{graph:Graph}>('/subflows/import',input)).graph)
  }
  if(a==='subflows'){
    const {flows}=await api<{flows:Sub[]}>('/subflows')
    const pins=graph.fragments??[]
    return {title:'하위 워크플로우',text:'묶을 노드  '+(selected.join(', ')||'선택 없음')+'\n현재 고정  '+
      (pins.map(p=>p.name+' v'+p.version).join(' · ')||'없음')+'\n삽입 시 같은 하위 흐름이 있으면 해당 버전을 교체합니다. 버전 칸을 비우면 표시된 최신 버전을 사용합니다.',
      fields:[f('name','새 묶음 이름',graph.name.slice(0,60)+' · 하위 흐름'),
        ...(flows.length?[choice('flow','보관된 묶음',flows.slice(0,500).map(x=>[x.id+'@'+x.version,x.name+' v'+x.version+' · '+x.tasks+'개 업무'])),f('version','지정 버전')]:[])],
      actions:[...(selected.length?[b('group','선택을 묶기','선택 노드를 새 하위 흐름으로 저장할까요?')]:[]),
        ...(flows.length?[b('insert','삽입·교체','현재 초안에 하위 흐름을 삽입하거나 기존 고정을 교체할까요?'),
          b('subCopy','사본 저장','선택한 하위 흐름의 별도 사본을 저장할까요?'),b('inspect','연결 정보')]:[]),
        ...(pins.length?[b('detach','고정 해제')]:[]),lib,back]}
  }
  if(a==='group'){
    const r=await api<{graph:Graph}>('/subflows',{graph,nodes:selected,name:v.name})
    return ctx.replace(r.graph,'하위 흐름을 저장하고 이 초안에 고정했습니다.')
  }
  if(a==='detach'){
    const pins=graph.fragments??[]
    return {title:'하위 흐름 고정 해제',text:'노드와 연결은 유지됩니다. 기존 저장본은 변경되지 않습니다.',
      fields:[choice('pin','고정한 묶음',pins.map(p=>[p.id,p.name+' v'+p.version]))],
      actions:[b('unpin','고정 해제','초안에서 해당 버전 고정을 풀까요?'),back]}
  }
  if(a==='unpin')return ctx.replace({...graph,fragments:graph.fragments?.filter(p=>p.id!==v.pin)})
  if(['insert','subCopy','inspect'].includes(a)){
    const [key,ver]=v.flow.split('@')
    const ref={id:id.parse(key),version:version(v.version.trim()||ver)}
    if(a==='inspect'){
      const record=await api('/subflows/'+ref.id+'/versions/'+ref.version)
      return ctx.report('하위 흐름 · 연결과 권한',JSON.stringify(record,null,2))
    }
    if(a==='subCopy'){
      const result=await api<Sub>('/subflows/copy',{...ref,name:v.name})
      return {title:'사본 저장 완료',text:result.name+' · v'+result.version,actions:[b('subflows','하위 흐름'),back]}
    }
    const replaceVersion=graph.fragments?.find(p=>p.id===ref.id)?.version
    const r=await api<{graph:Graph;open:string[]}>('/subflows/insert',{...ref,graph,...(replaceVersion?{replaceVersion}:{})})
    return ctx.replace(r.graph,'연결이 필요한 포트  '+(r.open.join(', ')||'없음'))
  }
  return deny()
}

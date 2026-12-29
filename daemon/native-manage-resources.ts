import { dependencyPreview } from './offline-checks.ts'
import { analyze,type Graph,type Node,type Config } from '../web/graph.js'
import { assertSettings } from './setting-versions.ts'
import type { FlowMeta,FlowRecord } from './flow-library.ts'
import { hashBody } from '../shared/local.ts'
// These are the PC's existing graph transforms. No HTML rendering or browser
// storage participates; use the same inheritance rules in both front ends.
// @ts-expect-error Unannotated JavaScript module, typed below
import { materialize as applyDefaults } from '../web/setting-defaults.js'
// @ts-expect-error Unannotated JavaScript module, typed below
import { insert as addNode } from '../web/canvas-model.js'
// @ts-expect-error Unannotated JavaScript module, typed below
import { takeDefault as inheritedModel } from '../web/setting-versions.js'
import { back,confirmPage,describe,field,flag,folder,info,need,opt,options,page,pick,requireValue,select,split,type Context,type Screen } from './native-manage-ui.ts'

const home='manage.resources',models='manage.settings'
type Skill={id:string,revision:number,info:{name:string},links:{provider:string,instruction:string}[],history:{revision:number,action:string}[]}
type Catalog={available:{id:string,name:string}[],managed:Skill[],providers:string[]}
type Version={id:string,name:string,version:number,latest:number,digest:string,config:Config}
type DefaultRow={layer:'recipe'|'project',revision:number,value:Version|null}
const materialize:(graph:Graph,defaults:DefaultRow[])=>void=applyDefaults
const insert:(graph:Graph,kind:'Settings',pos:{x:number,y:number})=>Node=addNode
const takeDefault:(graph:Graph,agent:Node)=>string=inheritedModel
type KeyRef={provider:string,aliases:string[],revision:string,index:number|null}

export async function resources(c:Context):Promise<Screen>{
  const r=c.run
  return page('스킬 · 훅 · 검사기','프로젝트에서 발견한 스킬과 훅, 실행별 승인을 확인합니다. 검사기 미리보기는 패키지를 설치하지 않습니다.',[
    folder(c.dir),select('kind','검사기',['pytest','vitest'])],[
    ['리소스 확인',async v=>info('프로젝트 리소스',await c.api('/project-workspace/resources',{dir:c.dir=requireValue(v.dir)}),home,
      [['대화에 설정','manage.session'],['캔버스','canvas.home']])],
    ['스킬 관리',v=>catalog(c,c.dir=requireValue(v.dir))],
    ['검색 폴더',v=>roots(c,c.dir=requireValue(v.dir))],
    ['검사기 미리보기',async v=>info('오프라인 검사기 · '+v.kind,await dependencyPreview(requireValue(v.dir),v.kind==='pytest'?'pytest':'vitest'),home)],
    ...options(!!r,['실행 훅',async()=>info('실행 훅 · '+r!.id,await c.api('/runs/'+encodeURIComponent(r!.id)+'/hooks'),home,[
      ['훅 승인 · 개입','control'],['저장 승인 회수',async()=>{
        await c.api('/runs/'+encodeURIComponent(r!.id)+'/hooks/revoke',{stateVersion:r!.stateVersion})
        return resources(c)
      },'이 실행에 저장된 훅 승인을 회수할까요?']])],['검사 결과',async()=>info('실행 검사',await c.api('/runs/'+encodeURIComponent(r!.id)+'/checks'),home)]),
    ['모델 · 설정',models],back])
}
async function roots(c:Context,dir:string):Promise<Screen>{
  const path='/skills/roots'
  const data=await c.api<{items:{path:string}[]}>(path,{dir,action:'list'})
  const change=async(action:string,source:string)=>{
    const body={action,dir,path:source}
    const p=await c.api<{fingerprint:string}>(path,body)
    need(p.fingerprint)
    return confirmPage('검색 폴더 변경',describe(p),'변경',async()=>{
      await c.api(path,{...body,confirm:p.fingerprint});return roots(c,dir)
    },home)
  }
  return page('스킬 검색 폴더',describe(data),[folder('','path','추가할 폴더'),...pick(data.items,x=>x.path)],[
    ['추가 미리보기',v=>change('add',requireValue(v.path))],
    ...options(!!data.items.length,['제거 미리보기',v=>change('remove',data.items[Number(v.index)].path)]),['스킬 목록',()=>catalog(c,dir)],back])
}
async function catalog(c:Context,dir:string):Promise<Screen>{
  const data=await c.api<Catalog>('/skills/scan',{dir})
  const again=()=>catalog(c,dir)
  const preview=async(request:object)=>{
    const change={dir,...request}
    const p=await c.api<{conflicts:string[],consentHash:string}>('/skills/preview',change)
    need(p.consentHash)
    const conflict=!!p.conflicts?.length
    return confirmPage('스킬 변경 · 영향 검토',describe({change,preview:p}),conflict?'충돌 허용 · 적용':'적용',async()=>{
      await c.api('/skills/confirm',{change,consentHash:p.consentHash,confirmed:true,acceptConflict:conflict})
      return again()
    },again,conflict?'이름 충돌과 영향을 확인했나요? 충돌을 허용하고 적용합니다.':'표시된 스킬 변경을 적용할까요?')
  }
  const edit=(s:Skill)=>{
    const base={id:s.id,revision:s.revision}
    const link=(provider:string,instruction:string)=>[...s.links.filter(l=>l.provider!==provider),{provider,instruction}]
    return page(s.info.name+' · v'+s.revision,'한 번에 한 제공사의 연결을 변경합니다. 기존 연결을 유지하며 원본을 갱신하려면 업데이트를 선택하세요.\n'+describe(s),[
      select('provider','제공사',data.providers),field('instruction','연결 지침','',true),...pick(s.history,x=>'v'+x.revision+' · '+x.action,'prior','복원할 버전')],[
      ['연결 · 수정',v=>preview({...base,action:'link',links:link(v.provider,v.instruction)})],
      ['연결 해제',v=>preview({...base,action:'disconnect',provider:v.provider})],
      ['업데이트',()=>preview({...base,action:'update',links:s.links})],
      ['제거',()=>preview({...base,action:'remove'})],
      ...options(!!s.history.length,['복원',v=>preview({...base,action:'restore',target:s.history[Number(v.prior)].revision})]),
      ['스킬 목록',again],back])
  }
  return page('스킬 관리 · '+data.managed.length,'설치 미리보기에서 직접 지정한 원본 폴더가 검색 결과보다 우선합니다.\n'+describe(data),[
    ...pick(data.managed,x=>x.info.name+' · v'+x.revision,'managed','관리 스킬'),
    ...pick(data.available,x=>x.name,'available','검색 결과'),folder('','source','원본 폴더 · 선택'),
    select('provider','연결 제공사',data.providers),field('instruction','연결 지침','',true)],[
    ...options(!!data.managed.length,['연결 · 버전',v=>edit(data.managed[Number(v.managed)])]),
    ['설치 미리보기',v=>{
      need(v.source.trim()||data.available[Number(v.available)])
      return preview({action:'install',...(v.source.trim()?{source:v.source.trim()}:{sourceId:data.available[Number(v.available)].id}),
        links:[{provider:v.provider,instruction:v.instruction}]})
    }],['검색 폴더',()=>roots(c,dir)],['리소스',home],back])
}
export async function settings(c:Context):Promise<Screen>{
  return page('모델 · 설정 버전','로그인 자격과 키 값은 입력하지 않습니다. 선택형 API는 데몬에 이미 등록된 참조만 전환합니다.',[
    folder(c.dir),select('provider','점검 대상',[['','전체'],'codex','claude','gemini','ollama','lmstudio','antigravity']),flag('local','로컬 점검만',true)],[
    ['제공사 목록',async()=>info('모델 · 제공사',await c.api('/providers'),models)],
    ['연결 점검',async v=>info('제공사 점검',await c.api('/providers/probe',{...opt(!!v.dir,{dir:v.dir}),...opt(!!v.provider,{provider:v.provider}),
      localOnly:v.local==='yes',skills:true}),models),'선택한 제공사의 사용 가능 여부를 점검할까요?'],
    ['API 참조',()=>references(c)],['설정 버전',v=>{c.dir=v.dir;return versions(c)}],['스킬 · 훅',home],back])
}
async function references(c:Context):Promise<Screen>{
  const path='/providers/key-reference'
  const rows=await c.api<KeyRef[]>(path)
  if(!rows.length)return info('API 키 참조','데몬에 사용 가능한 키 참조가 없습니다. 기존 로그인 또는 로컬 모델을 선택하세요.',models)
  return page('API 키 참조',describe(rows),pick(rows,x=>x.provider),[
    ['참조 선택',v=>{
      const row=rows[Number(v.index)]
      return page('참조 변경 · '+row.provider,'이 설정은 이후 요청에 사용됩니다. 유료 요청은 별도 동의가 필요합니다.',[
        select('alias','키 별칭',[['','선택 해제'],...row.aliases.map((a,i)=>[String(i),a] as [string,string])],String(row.index??''))],[
        ['저장',async w=>{
          await c.api(path,{provider:row.provider,index:w.alias===''?null:Number(w.alias),revision:row.revision});return references(c)
        },'선택한 키 참조로 변경할까요?'],['취소',models]])
    }],['설정',models],back])
}
const pin=(x:Version)=>({id:x.id,version:x.version,digest:x.digest})
const versionName=(x:Pick<Version,'name'|'version'>)=>x.name+' · v'+x.version
const defaultsPath='/setting-defaults/query'
async function versions(c:Context):Promise<Screen>{
  const rows=await c.api<Version[]>('/setting-versions')
  const again=()=>versions(c)
  const edit=(x?:Version,copy?:Node)=>{
    const f=copy?.config??x?.config??{}
    return page('공유 설정 · '+(x?'새 버전':'새 설정'),'기존 버전은 보존됩니다. 기본 모델은 제공사=모델 형식입니다. 권한과 승인 기록은 이관되지 않습니다.',[
      field('name','이름',x?.name??copy?.label),select('layer','적용 범위',['linked','project','recipe'],f.settingsLayer??'project'),
      field('model','제공사=모델',f.modelDefault),field('skills','스킬 ID · 쉼표',f.skills?.join(',')),field('hooks','훅 ID · 쉼표',f.hooks?.join(',')),
      flag('optional','훅 선택 사용',f.optionalHooks),field('memory','기억 ID · 쉼표',f.memoryIds?.join(',')),field('context','문맥',f.context,true)],[
      ['저장 검토',v=>{
        need(!v.model||/^[\w.\-]+=[\w.:/+\-]+$/.test(v.model),'INVALID_MODEL')
        const config={settingsLayer:v.layer,modelDefault:v.model,skills:split(v.skills),hooks:split(v.hooks),
          optionalHooks:v.optional==='yes',memoryIds:split(v.memory),context:v.context}
        need(config.modelDefault||config.skills.length||config.hooks.length||config.memoryIds.length||config.context.trim(),'INVALID_SETTINGS')
        const body={id:x?.id,previous:x?.latest??0,name:requireValue(v.name),config}
        return confirmPage('공유 설정 저장',describe({source:x,copy:copy?.id,next:body}),'저장',async()=>{
          await c.api('/setting-versions',body);return again()
        },again)
      }],['취소',again],back])
  }
  const draft=c.canvas?.view()?.graph
  const settings=draft?.nodes.filter(n=>n.kind==='Settings')??[]
  return page('설정 버전 · '+rows.length,'설정은 대상 흐름을 검토한 뒤 별도로 이관합니다. 저장 버전과 진행 중인 실행은 유지됩니다.\n'+describe(rows),[
    ...pick(rows,versionName),folder(c.dir||draft?.nodes.find(n=>n.kind==='Workspace')?.config.dir),field('recipe','레시피 이름',draft?.name),
    ...pick(settings,n=>n.label,'node','초안 설정 노드')],[
    ['새 설정',()=>edit()],...options(!!rows.length,['새 버전',v=>edit(rows[Number(v.index)])]),
    ...options(!!settings.length,['노드에서 복사',v=>edit(undefined,settings[Number(v.node)])]),
    ['기본값 관리',async v=>{
      const scope={dir:c.dir=requireValue(v.dir),recipe:v.recipe.trim()},x=rows[Number(v.index)]
      const defaults=await c.api<DefaultRow[]>(defaultsPath,scope)
      const bind=(layer:string,clear:boolean)=>{
        const d=defaults.find(item=>item.layer===layer);need(d)
        need(clear||x?.config.settingsLayer===layer,'SETTING_LAYER_REQUIRED')
        const next=clear?null:x,body={...scope,layer,previous:d.revision,pin:next?pin(next):null}
        return confirmPage('기본값 변경','이 작업은 기본값을 지정합니다. 기존 흐름에는 이관 화면에서 반영하세요.\n'+
          describe({scope,layer,previous:d.value,next}),'변경 확인',async()=>{
            await c.api('/setting-defaults/bind',body)
            return again()
          },again)
      }
      return page('기본값 연결',describe({scope,defaults,selected:x}),[select('layer','대상',scope.recipe?['project','recipe']:['project'],
        x?.config.settingsLayer==='recipe'&&scope.recipe?'recipe':'project')],[
        ...options(!!x&&x.config.settingsLayer!=='linked',['연결',w=>bind(w.layer,false)]),
        ['연결 해제',w=>bind(w.layer,true)],['돌아가기',again],back])
    }],
    ...options(!!draft,['현재 초안에 이관',v=>migrate(c,draft!,rows[Number(v.index)])]),
    ['저장 흐름에 이관',async v=>{
      const {flows}=await c.api<{flows:FlowMeta[]}>('/flows')
      return page('설정 이관 대상','저장 흐름의 최신 버전을 바탕으로 새 버전을 만듭니다.',pick(flows,versionName),[
        ...options(!!flows.length,['대상 선택',async w=>{
          const meta=flows[Number(w.index)],saved=await c.api<FlowRecord>('/flows/'+encodeURIComponent(meta.id))
          need(saved.version===meta.version,'STALE_FLOW_VERSION')
          return migrate(c,saved.graph,rows[Number(v.index)],meta)
        }]),['돌아가기',again],back])
    }],['설정',models],back])
}

function migrate(c:Context,source:Graph,version?:Version,meta?:FlowMeta):Screen{
  const again=()=>versions(c)
  const workspace=source.nodes.find(n=>n.kind==='Workspace')
  const target=meta?meta.name+' v'+meta.version+' → v'+(meta.version+1):'현재 캔버스 초안 · 저장 전'
  const scope={dir:workspace?.config.dir?.trim(),recipe:source.name.trim()}
  const owned=new Set(source.fragments?.flatMap(f=>Object.values(f.members??{})))
  const editable=source.nodes.filter(n=>n.kind==='Settings'&&!n.config.autoDefault&&!owned.has(n.id))
  const agents=source.nodes.filter(n=>n.kind==='Agent'&&!owned.has(n.id))
  function preview(graph:Graph,defaults?:DefaultRow[]){
    need(hashBody(graph)!==hashBody(source),'NO_CHANGES')
    for(const n of graph.nodes)if(n.kind==='Settings')assertSettings(c.engine.store,n.config)
    const report=analyze(graph)
    const digest=(g:Graph)=>({settings:g.nodes.filter(n=>n.kind==='Settings'),
      roles:g.nodes.filter(n=>n.kind==='Agent').map(n=>({id:n.id,config:n.config})),
      links:g.edges.filter(e=>e.to.endsWith('.settings'))})
    const text=target+'\n기존 실행 · 자동화의 고정 버전과 승인 권한은 변경되지 않습니다.\n'+
      describe({scope,defaults,previous:digest(source),next:digest(graph),errors:report.errors})
    if(report.errors.length&&(!analyze(source).errors.length||meta))return info('설정 이관 보류',text,again)
    return confirmPage('설정 이관 검토',text,meta?'새 버전으로 저장':'초안에 반영',async()=>{
      if(defaults){
        const current=await c.api<DefaultRow[]>(defaultsPath,scope)
        need(hashBody(current)===hashBody(defaults),'SETTING_VERSION_CHANGED')
      }
      if(meta){
        const result=await c.api<FlowRecord>('/flows',{id:meta.id,expectedVersion:meta.version,graph})
        return info('설정 이관 완료',versionName(result),again,[['캔버스 열기','canvas.home']])
      }
      need(c.canvas,'NATIVE_FORM_EXPIRED')
      return c.canvas.applySettingDraft(graph,source)
    },again)
  }
  return page('설정 이관 · '+target,'기본값 불러오기는 프로젝트·레시피 연결만 갱신합니다. 직접 연결한 노드와 역할별 재정의는 유지됩니다.\n'+
    describe({scope,selected:version,editable}),[
    select('node','설정 노드',[['','새 노드 추가'],...editable.map(n=>[n.id,n.label] as [string,string])]),
    select('agent','새 노드 연결',[['','모든 편집 가능 역할'],...agents.map(n=>[n.id,n.label] as [string,string])])],[
    ...options(!!scope.dir,['기본값 불러오기',async()=>{
      const defaults=await c.api<DefaultRow[]>(defaultsPath,scope)
      const graph=structuredClone(source)
      materialize(graph,defaults)
      return preview(graph,defaults)
    }]),
    ...options(!!version,['선택 버전 연결',v=>{
      need(version&&workspace,'INVALID_GRAPH')
      const graph=structuredClone(source)
      const node=v.node?graph.nodes.find(n=>n.id===v.node):insert(graph,'Settings',{x:workspace.x+150,y:workspace.y+410})
      need(node&&(!v.node||editable.some(n=>n.id===node.id)),'INVALID_GRAPH')
      node.config={...structuredClone(version.config),settingPin:pin(version)}
      node.label=versionName(version).slice(0,70)
      if(!v.node){
        for(const a of agents.filter(n=>!v.agent||n.id===v.agent)){
          graph.edges.push({from:node.id+'.settings',to:a.id+'.settings'})
        }
      }
      for(const a of graph.nodes.filter(n=>n.kind==='Agent'&&n.config.modelMode==='inherit')){
        const model=takeDefault(graph,a)
        if(a.config.model!==model){
          a.config.model=model
          for(const key of ['effort','localSteps','localCheck','localDetail'] as const)delete a.config[key]
        }
      }
      return preview(graph)
    }]),['돌아가기',again],back])
}

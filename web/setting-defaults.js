import {insert,unbindDefault,ofKind} from './canvas-model.js'
import {e,kv,fold,json} from './ui.js'
import {takeDefault} from './setting-versions.js'

const labels={project:'프로젝트',recipe:'레시피'}
const pin=v=>({id:v.id,version:v.version,digest:v.digest})
const ref=v=>v.id+'/'+v.version
const inputs=g=>({dir:ofKind(g,'Workspace')?.config.dir?.trim(),recipe:g.name.trim()})
const wires=(g,from,to)=>g.edges.some(w=>w.from===from&&w.to===to)
const automatic=g=>g.nodes.filter(n=>n.kind==='Settings'&&n.config.autoDefault)
function assignModel(config,model){
  if(config.model!==model){
    for(const key of ['effort','localSteps','localCheck','localDetail'])delete config[key]
  }
  if(model)config.model=model
  else delete config.model
}
export function linkDefaults(g,role){
  if(role.kind!=='Agent')return
  const rows=automatic(g)
  if(!rows.length)return
  for(const node of rows){
    const from=node.id+'.settings',to=role.id+'.settings'
    if(!wires(g,from,to)){
      g.edges.push({from,to})
      const added=node.config.autoTargets
      if(added&&!added.includes(role.id))added.push(role.id)
    }
  }
  const c=role.config
  if((c.modelMode==='inherit'||(!c.modelMode&&!c.model))&&
      rows.some(n=>n.config.modelDefault?.startsWith(c.provider+'='))){
    assignModel(c,takeDefault(g,role))
    c.modelMode='inherit'
  }
}
export function materialize(g,rows){
  if(!rows.some(x=>x.value)&&!automatic(g).length)return
  for(const old of automatic(g)){
    if(g.fragments?.some(f=>Object.values(f.members||{}).includes(old.id)))throw Error('고정한 하위 흐름의 기본 설정을 먼저 분리하세요.')
    unbindDefault(g,old)
  }
  const ws=ofKind(g,'Workspace')
  for(const {layer,value:v} of rows){
    if(!v)continue
    const same=g.nodes.find(n=>n.kind==='Settings'&&n.config.settingPin?.id===v.id&&
      n.config.settingPin.version===v.version&&n.config.settingPin.digest===v.digest&&
      !g.fragments?.some(f=>Object.values(f.members||{}).includes(n.id)))
    if(same){
      // An explicitly placed version stays editable and survives unbinding.
      same.config.autoDefault=layer
      same.config.autoTargets=[]
      continue
    }
    const node=insert(g,'Settings',{x:ws.x+120,y:ws.y+(layer==='project'?420:650)})
    node.label=(labels[layer]+' · '+v.name+' v'+v.version).slice(0,70)
    node.config={...structuredClone(v.config),settingPin:pin(v),autoDefault:layer}
  }
  for(const n of g.nodes){
    if(n.kind!=='Agent')continue
    linkDefaults(g,n)
    if(n.config.modelMode==='inherit'){
      let model
      try{model=takeDefault(g,n)}catch{delete n.config.modelMode}
      assignModel(n.config,model)
    }
  }
  if(g.nodes.length>64||g.edges.length>256)throw Error('기본 설정 연결로 노드 또는 연결 수 한도를 넘습니다.')
}
export function defaultsManager(app,s,editable,commit){
  const {post,get,dialog,modal,toast}=app
  async function refresh(explicit=false){
    const scope=inputs(s.graph)
    if(!scope.dir||!editable()||s.rerun)return
    const rows=await post('/setting-defaults/query',scope)
    if(!editable()||s.rerun||JSON.stringify(scope)!==JSON.stringify(inputs(s.graph)))return
    if(rows.some(row=>row.value)||automatic(s.graph).length){
      commit(g=>materialize(g,rows))
      toast('기본 설정을 연결했습니다. 전송 전 역할별 출처를 확인하세요.')
    }else if(explicit)toast('이 폴더와 레시피에 지정한 기본 설정이 없습니다.')
  }
  async function manage(){
    const graph=s.graph,scope=inputs(graph)
    if(!scope.dir||!editable())throw Error('프로젝트의 작업 폴더를 먼저 지정하세요.')
    const [current,versions]=await Promise.all([post('/setting-defaults/query',scope),get('/setting-versions')])
    const choices=current.map(row=>{
      const values=versions.filter(v=>v.config.settingsLayer===row.layer)
      return '<label>'+labels[row.layer]+' 기본 설정<select data-layer="'+row.layer+'"><option value="">없음</option>'+
        values.map(v=>'<option value="'+ref(v)+'" '+(row.value&&ref(row.value)===ref(v)?'selected':'')+'>'+e(v.name)+' · v'+v.version+'</option>').join('')+
        '</select></label>'+values.map(v=>fold(v.name+' v'+v.version,json(v.config))).join('')
    })
    dialog('기본 설정 연결',kv('프로젝트 폴더',scope.dir)+kv('이 폴더에서 사용할 레시피 이름',scope.recipe)+
      '<p>공유 설정 노드에서 적용 순서를 프로젝트 또는 레시피로 지정한 버전만 표시합니다. 현재 초안과 다음 새 초안에 적용합니다. 이미 게시한 버전은 변경되지 않습니다.</p>'+
      choices.join('')+'<p>역할별 직접 지정과 상속 제외는 유지됩니다. 모델과 전송 범위는 실행 전에 다시 확인하세요.</p>',
      '저장하고 현재 초안에 반영',async()=>{
        if(graph!==s.graph||!editable())throw Error('초안이 바뀌었습니다. 다시 여세요.')
        const selections=current.map(row=>{
          const key=modal.querySelector('[data-layer="'+row.layer+'"]').value
          return {...row,next:versions.find(v=>ref(v)===key)??null}
        })
        const preview=structuredClone(graph)
        materialize(preview,selections.map(x=>({...x,value:x.next})))
        for(const {next,layer,revision,value} of selections){
          if((next?ref(next):'')===(value?ref(value):''))continue
          await post('/setting-defaults/bind',{...scope,layer,previous:revision,pin:next?pin(next):null})
        }
        modal.close()
        if(graph===s.graph)await refresh(true)
      })
  }
  return {manage,refresh,auto:()=>refresh().catch(()=>toast('기본 설정을 불러오지 못했습니다. 폴더와 설정 버전을 확인하세요.'))}
}

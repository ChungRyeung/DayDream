import {e,fold,json} from './ui.js'
export function takeDefault(graph,agent){
  const rank={project:0,recipe:1,linked:2}
  const sources=graph.edges.filter(x=>x.to===agent.id+'.settings').map(x=>x.from.split('.')[0]).sort()
    .map(id=>graph.nodes.find(n=>n.id===id)).filter(n=>n?.config.modelDefault?.startsWith(agent.config.provider+'='))
    .sort((a,b)=>rank[a.config.settingsLayer??'linked']-rank[b.config.settingsLayer??'linked'])
  const value=sources.at(-1)?.config.modelDefault
  if(!value)throw Error('같은 제공자의 기본 모델을 지정한 공유 설정을 먼저 연결하세요.')
  return value.slice(value.indexOf('=')+1)
}
export async function settingVersions(app,node,assign){
  const {get,post,modal,dialog}=app
  const rows=await get('/setting-versions')
  const {settingPin,autoDefault,autoTargets,...config}=node.config
  const current=rows.find(x=>x.id===settingPin?.id&&x.version===settingPin?.version)
  const pin=x=>{
    assign({...x.config,settingPin:{id:x.id,version:x.version,digest:x.digest}})
    modal.close()
  }
  const button=(label,index)=>'<button type="button" class="tiny" data-pick-setting="'+index+'">'+e(label)+'</button>'
  dialog('공유 설정 버전',
    '<p>게시된 흐름은 기존 버전을 유지합니다. 다른 흐름에서는 사용할 버전을 직접 선택하세요. 권한과 승인 내역은 공유하지 않습니다.</p>'+
    '<label>설정 이름<input id="setting-version-name" maxlength="64" value="'+e(current?.name||node.label||'공유 설정')+'"></label>'+
    fold('저장할 항목',json(config),true)+
    (current?'<label class="inline"><input type="checkbox" id="advance-setting" '+(current.version!==current.latest?'disabled':'checked')+'>기존 설정의 새 버전으로 저장</label>':'')+
    rows.map((x,i)=>'<section class="card"><b>'+e(x.name)+' · v'+x.version+(x.latest===x.version?' · 최신':'')+'</b>'+
      fold('설정 내용',json(x.config))+fold('사용 중인 흐름과 역할 · '+x.usedBy.length,json(x.usedBy),!!current&&x.id===current.id)+
      button('이 버전 연결',i)+'</section>').join(''),
    '저장하고 연결',async()=>{
      const name=modal.querySelector('#setting-version-name').value.trim()
      if(!name)throw Error('설정 이름을 입력하세요.')
      const advance=modal.querySelector('#advance-setting')?.checked
      pin(await post('/setting-versions',{name,config,id:advance?current.id:undefined,previous:advance?current.version:0}))
    })
  modal.querySelectorAll('[data-pick-setting]').forEach(b=>b.onclick=()=>{
    const item=rows[Number(b.dataset.pickSetting)]
    if(!confirm(item.name+' v'+item.version+'으로 현재 노드 설정을 교체할까요?'))return
    modal.close()
    pin(item)
  })
}

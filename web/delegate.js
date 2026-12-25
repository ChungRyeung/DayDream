import { analyze, makeNode, deliveredPaths, settingsMode } from './graph.js'
import { arrange, unique } from './canvas-model.js'
import { e, kv, opt, providers } from './ui.js'
import { forecast, matchesAgents } from './cost-policy.js'
import { routeSplit, splitOptions, splitSummary } from './patch-routing.js'

// A plan can suggest a partition, never tool names, prompts, recipients or new files.
function inputs(g, id) {
  const lead = g.nodes.find((n) => n.id === id && n.kind === 'Agent' && n.config.role === 'code')
  const workspace = g.nodes.find((n) => n.kind === 'Workspace')
  const check = g.nodes.find((n) => n.kind === 'Check')
  if (!lead || !workspace || check?.config.mode !== 'integrate' || !analyze(g).allowed)
    throw Error('검증이 끝난 통합 방식의 흐름과 구현 노드를 선택하세요.')
  const mode=settingsMode(lead.config,'hooks')
  const linked=g.edges.filter(e=>e.to===id+'.settings').map(e=>g.nodes.find(n=>n.id===e.from.split('.')[0]))
  const inheritedHooks=linked.some(n=>n?.config.hooks?.length&&(mode==='inherit'||!n.config.optionalHooks))
  if (g.fragments?.some((f) => Object.values(f.members).includes(id)) || lead.config.hooks?.length || inheritedHooks)
    throw Error('고정된 하위 흐름과 훅이 연결된 역할은 자동 복제하지 않습니다.')
  const files = lead.config.paths?.length ? lead.config.paths : workspace.config.files
  if (!files.length) throw Error('구현 담당 파일을 지정하세요.')
  for (const n of g.nodes.filter((n) => n.id !== id && n.config.role === 'code')) {
    const other = n.config.paths?.length ? n.config.paths : workspace.config.files
    if (other.some((p) => files.includes(p))) throw Error('다른 구현 담당자의 쓰기 범위와 겹칩니다.')
  }
  return { lead, workspace, check, files, linked }
}
export function leadPlan(g, id) {
  const { lead, workspace, files } = inputs(g, id)
  const request = g.nodes.find((n) => n.kind === 'Input')
  const config = g.nodes.find((n) => n.config.role === 'plan' &&
    !g.edges.some(e=>e.from===n.id+'.plan'&&/\.(analysis|replan)$/.test(e.to)))?.config ?? lead.config
  const allowed=deliveredPaths(config,workspace.config)
  const shared=deliveredPaths(lead.config,workspace.config).filter(p=>allowed.includes(p))
  if(files.some(p=>!shared.includes(p.replaceAll('\\','/'))))throw Error('계획과 구현 담당자의 공통 전송 범위에 분담 대상 파일을 포함하세요.')
  const { provider, model, effort, outputTokens } = config
  const instruction =
    'Group related code files into work items. Return in the summary ONLY a JSON array of positive integers (one per path, same group means same integer, at most 12 groups). Paths in order: ' +
    JSON.stringify(files)
  const planner = makeNode('Agent', 'delegate', 350, 100, {
    role: 'plan',
    provider,
    model,
    effort,
    outputTokens,
    readPaths:shared, sendPaths:shared,
    instruction,
  })
  const plan = {
    schema: 1,
    name: '분담 제안',
    scope: 'read_only',
    localOnly: g.localOnly,
    maxCalls: 1,
    maxParallel: 1,
    timeoutSec: g.timeoutSec,
    nodes: structuredClone([request, workspace, planner]),
    edges: [
      { from: request.id + '.request', to: 'delegate.request' },
      { from: workspace.id + '.workspace', to: 'delegate.workspace' },
    ],
  }
  if(g.costPlan){
    const plannerId=g.nodes.find(n=>n.config===config)?.id
    const rate=g.costPlan.rates.find(r=>r.id===plannerId)
    if(!rate)throw Error('비용 계획에서 리드의 호출 예산을 먼저 설정하세요.')
    plan.costPlan={limit:g.costPlan.limit,rates:[{...rate,id:'delegate'}]}
  }
  const clean = JSON.parse(JSON.stringify(plan))
  if (!analyze(clean).allowed) throw Error('계획 모델과 입력을 확인하세요.')
  return clean
}
// A read-only research branch feeds only the selected lead's tasks. Reuse
// a chosen model and its rate, without copying skills, memory or edit rights.
function research(graph,lead,workspace,roleId) {
  const source=graph.nodes.find(n=>n.kind==='Agent'&&n.id===roleId)
  if(!source||!['ollama','lmstudio'].includes(source.config.provider)||!source.config.model)
    throw Error('보조 조사를 맡길 로컬 모델을 지정하세요.')
  const allowed=deliveredPaths(source.config,workspace.config)
  const files=deliveredPaths(lead.config,workspace.config).filter(p=>allowed.includes(p))
  if(!files.length)throw Error('조사 담당과 구현 담당의 전송 범위가 겹치지 않습니다.')
  const {provider,model,outputTokens}=source.config
  const agent=makeNode('Agent',unique(graph,'research'),0,0,{
    role:'plan',readOnly:true,research:true,provider,model,
    ...(outputTokens?{outputTokens}:{}),
    readPaths:files,sendPaths:files,
    instruction:'Read only. Identify relevant interfaces, edge cases, dependencies and risks. Give concrete evidence from the supplied files. No edits or tool calls.',
  })
  agent.label='보조 조사'
  const request=graph.nodes.find(n=>n.kind==='Input').id+'.request'
  const to=lead.id+'.results'
  const previous=graph.edges.find(e=>e.to===to)?.from.split('.')[0]
  const existing=previous?graph.edges.filter(e=>e.to===previous+'.items').map(e=>e.from):[request]
  const packet=makeNode('Merge',unique(graph,'brief'))
  packet.label='조사 자료 전달'
  graph.nodes.push(agent,packet)
  graph.edges=graph.edges.filter(e=>e.to!==to)
  const guard=graph.edges.find(e=>e.to===lead.id+'.when')
  if(guard)graph.edges.push({from:guard.from,to:agent.id+'.when'})
  graph.edges.push({from:request,to:agent.id+'.request'},
    {from:workspace.id+'.workspace',to:agent.id+'.workspace'},
    ...[...existing,agent.id+'.plan'].map(from=>({from,to:packet.id+'.items'})),
    {from:packet.id+'.results',to})
  if(graph.costPlan){
    const rate=graph.costPlan.rates.find(r=>r.id===roleId)
    if(!rate)throw Error('조사 담당의 단가가 없습니다.')
    graph.costPlan.rates.push({...rate,id:agent.id})
  }
  return {id:agent.id,files,provider,model}
}
function estimate(graph,seconds,prior) {
  const report=analyze(graph)
  const agents=graph.nodes.filter(n=>n.kind==='Agent')
  const price=graph.costPlan?.rates.reduce((sum,r)=>sum+forecast(r),0)
  let waves=0
  for(const layer of report.layers){
    const jobs=agents.filter(n=>layer.includes(n.id))
    waves+=Math.max(Math.ceil(jobs.length/graph.maxParallel),
      ...['ollama','lmstudio'].map(p=>jobs.filter(n=>n.config.provider===p).length))
  }
  const steps=[(agents.length+(prior?1:0))+'회']
  if(seconds>=1&&seconds<=3600)steps.push(((waves+(prior?1:0))*seconds)+'초')
  steps.push(price===undefined?'단가 미설정':'$'+((price+(prior?.spent??0))/1e9).toFixed(6))
  if(price>graph.costPlan?.limit)steps.push('설정 한도 초과 예상')
  return steps.join(' · ')
}
export function distribute(g, id, groups, reserved = 0, researchId, spent=0) {
  const graph = structuredClone(g)
  const { lead, check, files,workspace,linked } = inputs(graph, id)
  if (
    !Array.isArray(groups) ||
    groups.length !== files.length ||
    !groups.every((n) => Number.isInteger(n) && n > 0 && n <= 12)
  )
    throw Error('각 파일에 1~12 사이의 업무 번호를 하나씩 지정하세요.')
  const tasks = [...new Set(groups)].map((group) => files.filter((_, i) => groups[i] === group))
  const base = analyze(graph).calls
  const additional=researchId?1:0
  if (tasks.length + base - 1 + additional > 12 || tasks.length + base - 1 + reserved + additional > graph.maxCalls)
    throw Error('담당자 수 또는 호출 한도를 초과합니다.')
  const adviser=researchId?research(graph,lead,workspace,researchId):undefined
  const incoming = graph.edges.filter((edge) => edge.to.split('.')[0] === id)
  const price=graph.costPlan?.rates.find(r=>r.id===id)
  const roles = []
  for (const [i, paths] of tasks.entries()) {
    const n = i ? structuredClone(lead) : lead
    n.config.paths = paths
    if (i) {
      n.id = unique(graph, 'part' + (i + 1))
      n.label = '구현 · 업무 ' + (i + 1)
      graph.nodes.push(n)
      if(price)graph.costPlan.rates.push({...price,id:n.id})
      for (const edge of incoming)
        graph.edges.push({ from: edge.from, to: n.id + '.' + edge.to.split('.')[1] })
      for(const source of linked) {
        const targets=source.config.autoTargets
        if(targets?.includes(id)&&!targets.includes(n.id))targets.push(n.id)
      }
      graph.edges.push({ from: n.id + '.patch', to: check.id + '.patches' })
    }
    roles.push({ id: n.id, paths, provider: n.config.provider, model: n.config.model })
  }
  if (reserved) graph.maxCalls -= reserved
  if(graph.costPlan) {
    if(!matchesAgents(graph.costPlan,graph.nodes))throw Error('담당 역할에 맞는 단가가 필요합니다.')
    if(!Number.isSafeInteger(spent)||spent<0||spent>=graph.costPlan.limit)throw Error('리드 제안 비용이 한도에 도달했거나 사용량이 미확정입니다.')
    graph.costPlan.limit-=spent
  }
  arrange(graph)
  const result = analyze(graph)
  if (!result.allowed) throw Error(result.errors[0].message || result.errors[0].code)
  return { graph,roles,base,calls:result.calls,parallel:Math.min(tasks.length,graph.maxParallel),adviser }
}
export function delegationPanel(g, body, app, finish, current, state) {
  const agents = g.nodes.filter((n) => n.config.role === 'code')
  if (!agents.length) throw Error('구현 노드를 먼저 배치하세요.')
  const prior = state.delegation?.graph === g ? state.delegation : null
  body.innerHTML = `<h3>파일별 업무 배정</h3><label>구현 리드<select id="dd-lead">${agents.map((n) => opt(n.id, n.label + ' · ' + n.id, prior?.id)).join('')}</select></label><div id="dd-groups"></div>`
  const $ = (s) => body.querySelector(s),
    picker = $('#dd-lead')
  const show = async () => {
    const key = picker.value,
      main = $('#dd-groups')
    const { lead, files } = inputs(g, key)
    const used = prior ? 1 : 0
    const localAgents=g.nodes.filter(n=>n.kind==='Agent'&&['ollama','lmstudio'].includes(n.config.provider)&&n.config.model)
    const leadFee=g.costPlan?g.costPlan.rates.find(r=>r.id===g.nodes.find(n=>n.config.role==='plan'&&
      !g.edges.some(e=>e.from===n.id+'.plan'&&/\.(analysis|replan)$/.test(e.to)))?.id)??g.costPlan.rates.find(r=>r.id===key):null
    const folders=files.map(p=>p.split(/[\\/]/).slice(0,-1).join('/'))
    const outputs=files.map(p=>/\.(md|rst|txt)$/i.test(p)?'docs':
      /\.(css|html|scss|vue|tsx|jsx|svelte)$/i.test(p)?'ui':
      /\.(toml|ini|ya?ml|json)$/i.test(p)?'config':
      /\.(sql|prisma)$/i.test(p)?'db':'logic')
    const indices=items=>items.map(item=>[...new Set(items)].indexOf(item)+1)
    const modes={single:files.map(()=>1),file:files.map((_,i)=>i+1),folder:indices(folders),output:indices(outputs)}
    let pending=!!(prior && g.costPlan)
    let proposal
    let routingKey = ''
    main.innerHTML = `<p>같은 번호의 파일은 한 에이전트에게 맡깁니다. 원래 모델과 입력 연결을 유지하며 새 담당자는 통합 검사에 합류합니다.</p>
  <div class="row wrap"><button type="button" id="dd-single">직접 처리</button><button type="button" id="dd-file">파일별</button><button type="button" id="dd-folder">폴더별</button><button type="button" id="dd-output">산출물별</button><button type="button" id="dd-agent">리드 제안 검토</button></div>
  <label>호출당 예상 시간 · 초 (선택)<input type="number" id="dd-duration" min="1" max="3600" placeholder="직접 입력"></label>
  <label>보조 조사에 사용할 로컬 모델<select id="dd-adviser"><option value="">추가하지 않음</option>${localAgents.map(n=>opt(n.id,n.id+' · '+n.config.model,'')).join('')}</select></label>
  <p class="note">${localAgents.length?'선택한 모델로 읽기 전용 조사 노드를 추가합니다. 구현 리드와 공통으로 허용한 파일만 전송하고 조사 결과를 각 구현 담당자에게 전달합니다.':'로컬 모델을 배정한 노드가 있으면 보조 조사도 비교할 수 있습니다.'}</p>
  <div id="dd-alternatives"></div>
  <p id="dd-status" role="status"></p>
  ${files.map((p, i) => `<label>${e(p)}<input type="number" data-dd-group min="1" max="12" value="${(i % 12) + 1}"></label>`).join('')}
  <div id="dd-patch-routing"></div>
  <div id="dd-preview"></div><button type="button" class="primary" id="dd-confirm">배선을 초안에 반영</button>`
    const fields = [...main.querySelectorAll('[data-dd-group]')]
    const update = () => {
      const seconds=Number($('#dd-duration').value)
      const researcher=$('#dd-adviser').value||undefined
      const possible=researcher||localAgents[0]?.id
      const compare=(title,groups,advisor)=>{
        try{
          const option=distribute(g,key,groups,used,advisor,prior?.spent)
          return kv(title,estimate(option.graph,seconds,prior))
        }catch(err){return kv(title,err.message)}
      }
      $('#dd-alternatives').innerHTML='<h4>모델 호출 전체 비교</h4>'+
        compare('직접 처리',modes.single)+
        (possible?compare('직접 처리 + 보조 조사 · '+possible,modes.single,possible):'')+
        compare('파일별',modes.file)+compare('폴더별',modes.folder)+compare('산출물별',modes.output)+
        kv('리드 제안',prior?'1회 포함 · '+(prior.spent==null?'정산 정보 없음':'$'+(prior.spent/1e9).toFixed(6)):
          '요청 시 1회 추가'+(leadFee?' · $'+(forecast(leadFee)/1e9).toFixed(6):'')+
          (seconds>=1&&seconds<=3600?' · '+seconds+'초':''))+
        '<p class="note">계획부터 리뷰까지 역할당 한 번, 연결 순서와 로컬 제공자별 직렬 처리를 고려한 예상치입니다. 조건 미선택, 반복 호출, 도구와 응답 대기 시간에 따라 달라집니다. 분담 시 구현 역할의 단가를 복사합니다.</p>'
      try {
        if(pending)throw Error('리드 요청이 끝나고 사용량이 보고되어야 남은 예산을 계산할 수 있습니다.')
        const partition = distribute(
          g,
          key,
          fields.map((el) => Number(el.value)),
          used,
          researcher,
          prior?.spent,
        )
        const routing = $('#dd-patch-routing')
        const signature = JSON.stringify(partition.roles)
        if (signature !== routingKey) {
          routingKey = signature
          routing.innerHTML = splitOptions(partition)
        }
        proposal = routeSplit(partition, [...routing.querySelectorAll('[data-patch-to]')].map(row => ({
          id: row.dataset.patchTo,
          sources: [...row.querySelectorAll('[data-patch-source]:checked')].map(el => el.dataset.patchSource),
        })))
        $('#dd-preview').innerHTML =
          kv('선택한 배정 합계',estimate(proposal.graph,seconds,prior))+
          (proposal.adviser?kv('보조 조사 모델',proposal.adviser.model)+kv('조사 파일',proposal.adviser.files.join(', ')):'')+
          (g.costPlan?kv('새 실행의 예상 한도','$'+(proposal.graph.costPlan.limit/1e9).toFixed(6)):'')+
          kv(
            '직접 처리 → 분담 후 호출',
            proposal.base + '회 → ' + proposal.calls + '회' + (used ? ' · 리드 제안 별도 1회' : ''),
          ) +
          kv('동시 배정', proposal.parallel + '개 이내') +
          kv('담당 모델', providers[lead.config.provider] + ' · ' + (lead.config.model || '기본값')) +
          proposal.roles.map((r) => kv(r.id, r.paths.join(', '))).join('') +
          splitSummary(proposal)
      } catch (e) {
        proposal = null
        $('#dd-preview').textContent = e.message
      }
      $('#dd-confirm').disabled = !proposal
    }
    const apply = (groups) => {
      distribute(g, key, groups, used)
      fields.forEach((f, i) => (f.value = groups[i]))
      update()
    }
    for (const el of fields) el.oninput = update
    $('#dd-patch-routing').onchange=update
    $('#dd-duration').oninput=update
    $('#dd-adviser').onchange=update
    $('#dd-single').onclick=()=>{fields.forEach(f=>f.value=1);update()}
    $('#dd-output').onclick=()=>{
      const artifacts=files.map(path=>/\.(md|rst|txt)$/i.test(path)?'docs':
        /\.(css|html|scss|vue|tsx|jsx|svelte)$/i.test(path)?'ui':
        /\.(toml|ini|ya?ml|json)$/i.test(path)?'config':
        /\.(sql|prisma)$/i.test(path)?'db':'logic')
      const keys=[...new Set(artifacts)]
      fields.forEach((f,i)=>f.value=keys.indexOf(artifacts[i])+1)
      update()
    }
    $('#dd-file').onclick = () => {
      fields.forEach((f, i) => (f.value = (i % 12) + 1))
      update()
    }
    $('#dd-folder').onclick = () => {
      const dirs = files.map((s) => s.split(/[\\/]/).slice(0, -1).join('/'))
      const set = [...new Set(dirs)]
      fields.forEach((f, i) => (f.value = set.indexOf(dirs[i]) + 1))
      update()
    }
    $('#dd-confirm').onclick = () => {
      if (proposal && current())
        finish(proposal, '업무 배정을 반영했습니다. 전송 범위와 단가를 확인하세요.')
    }
    const status = $('#dd-status')
    $('#dd-agent').onclick = async () => {
      try {
        if (used) throw Error('이미 제안을 요청한 초안입니다. 다시 열어 결과를 확인하세요.')
        if(analyze(g).calls+1>g.maxCalls)throw Error('리드 제안을 위한 호출 한도가 부족합니다.')
        const graph = leadPlan(g, key),
          r = graph.nodes.find((n) => n.id === 'delegate').config
        const plan = await app.post('/flows/plan', { graph })
        if (!current() || picker.value !== key) return
        const ws = graph.nodes.find((n) => n.kind === 'Workspace').config
        app.dialog(
          '리드에게 분담 제안 요청',
          kv('모델', providers[r.provider] + ' · ' + (r.model || '기본값')) +
            kv('작업 폴더', ws.dir) +
            kv('전달할 파일', deliveredPaths(graph.nodes.find(n=>n.id==='delegate').config,ws).join(', ')) +
            kv('요청', graph.nodes.find((n) => n.kind === 'Input').config.goal) +
            kv('지시문', r.instruction) +
            (leadFee?kv('리드 1회 예상 비용','$'+(forecast(leadFee)/1e9).toFixed(6)):'')+
            '<p>읽기 전용 1회 호출입니다. 완료 후 하위 흐름 → 업무 배정에서 결과를 확인하세요.</p>',
          '1회 요청',
          async () => {
            const run = await app.mutate(
              '/flows/run',
              { graph, planHash: plan.planHash, allowSend: true },
              '분담 제안을 요청했습니다.',
            )
            state.delegation = { id: key, graph: g, runId: run.id }
          },
        )
      } catch (e) {
        status.textContent = e.message
      }
    }
    update()
    if (prior) {
      try {
        const r = await app.get('/runs/' + prior.runId)
        if (!current() || picker.value !== key) return
        if (r.state !== 'report_ready') {
          status.textContent = '제안 상태 · ' + r.state + ' · 완료 후 다시 여세요.'
          return
        }
        if(g.costPlan){
          const ledger=r.team?.costLedger
          if(!ledger||ledger.hold||ledger.reserved||!Number.isSafeInteger(ledger.spent)){
            status.textContent='리드 사용량이 없거나 한도에 도달했습니다. 비용 계획을 다시 설정하세요.'
            return
          }
          prior.spent=ledger.spent
        }
        pending=false
        update()
        if(prior.id!==key)return
        apply(JSON.parse(r.team.roles.delegate.summary))
        status.textContent = '리드 제안을 적용했습니다. 번호를 조정한 뒤 확인하세요.'
      } catch {
        status.textContent = '제안의 번호나 예산을 확인할 수 없습니다. 직접 번호를 지정하세요.'
      }
    }
  }
  const open = () =>
    show().catch((e) => {
      $('#dd-groups').textContent = e.message
    })
  picker.onchange = open
  return open()
}

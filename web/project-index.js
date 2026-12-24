import { e, split, size, filename, errorText } from './ui.js'
import { testRunner } from './graph.js'

const maxFile = 128 * 1024
const maxTotal = 256 * 1024
const pageSize = 30
const asPaths = (value) => (Array.isArray(value) ? value : split(value)).map(p=>p.replaceAll('\\','/'))
const key = p => p.normalize('NFC').toLowerCase()
function stem(path) {
  return key(filename(path)).replace(/\.[^.]+$/,'').replace(/^(?:test_)/,'')
    .replace(/(?:\.vitest)?\.(?:test|spec)$|_test$/,'')
}
const runnerLabel = { node:'Node', pytest:'pytest', vitest:'Vitest' }
// Tab-local path lists only. Switching a part is an edit of a draft, never
// a grant to send files, change permission scope, run a model or apply edits.
const queues=new Map()
function makeQueue(entries,sharedKeys){
  if(entries.length>500)throw Error('한 번에 최대 500개 경로를 나눌 수 있습니다. 하위 폴더별로 담아 주세요.')
  if(entries.some(item=>!item || item.bytes>maxFile || !Number.isFinite(item.bytes)))
    throw Error('목록에 없는 파일이나 128 KiB를 넘는 파일을 제외하세요.')
  const shared=entries.filter(row=>sharedKeys.has(key(row.path)))
  if(shared.some(r=>testRunner(r.path)))throw Error('테스트는 공통 파일에서 제외하세요.')
  const total=list=>list.reduce((sum,r)=>sum+r.bytes,0)
  const code=entries.filter(row=>!sharedKeys.has(key(row.path))&&!testRunner(row.path))
    .sort((a,b)=>a.path.localeCompare(b.path))
  const tests=entries.filter(row=>testRunner(row.path)).sort((a,b)=>a.path.localeCompare(b.path))
  if(!shared.length&&!code.length)throw Error('코드 파일을 하나 이상 선택하세요.')
  if(shared.length>31||total(shared)>=maxTotal)throw Error('공통 파일이 너무 많습니다. 공통으로 넣을 파일을 줄이세요.')
  const parts=[]
  const fresh=()=>({files:[...shared],tests:[],bytes:total(shared)})
  const can=(part,item)=>part.files.length+part.tests.length<32 && part.bytes+item.bytes<=maxTotal &&
    (!testRunner(item.path) || (part.tests.length<8&&(!part.tests.length||testRunner(part.tests[0].path)===testRunner(item.path))))
  const put=(part,item)=>{
    if(!can(part,item))throw Error('공통 파일을 포함하면 한도를 넘습니다. '+item.path+'의 묶음을 따로 만들거나 공통 파일을 줄이세요.')
    if(testRunner(item.path))part.tests.push(item)
    else part.files.push(item)
    part.bytes+=item.bytes
  }
  const related=(a,b)=>stem(a.path)===stem(b.path)
  const assigned=new Set()
  for(const t of tests){
    const peers=code.filter(c=>related(t,c))
    const anchor=peers[0] || (!shared.length?code.find(c=>total(shared)+t.bytes+c.bytes<=maxTotal):null)
    if(!shared.length&&!anchor)throw Error('함께 담을 수 있는 코드가 없습니다. '+t.path+'의 묶음을 조정하세요.')
    let part=parts.find(p=>can(p,t)&&(!anchor || p.files.includes(anchor)))
    if(!part)part=parts.find(p=>can(p,t)&&anchor && can({...p,tests:[...p.tests,t],bytes:p.bytes+t.bytes},anchor))
    if(!part){part=fresh();parts.push(part)}
    if(anchor&&!part.files.includes(anchor)){put(part,anchor);assigned.add(anchor)}
    put(part,t)
  }
  for(const item of code){
    if(assigned.has(item))continue
    let target=parts.find(p=>p.tests.some(t=>related(t,item))&&can(p,item))||parts.find(p=>can(p,item))
    if(!target){target=fresh();parts.push(target)}
    put(target,item)
  }
  if(!parts.length)parts.push(fresh())
  return parts.map(p=>({files:p.files.map(r=>r.path),tests:p.tests.map(r=>r.path),bytes:p.bytes}))
}
const caption = {
  PROJECT_BUSY:'이 폴더에 실행 중인 작업이 있습니다. 종료 후 등록하세요.',
  PROJECT_RUNNER_MISMATCH:'선택한 검사 명령이 테스트 파일 형식과 다릅니다. 파일 구성을 확인하세요.',
  PROJECT_REVISION_CHANGED:'설정이나 파일이 변경됐습니다. 목록을 갱신하고 다시 검토하세요.',
  PROJECT_POLICY_MISMATCH:'현재 선택이 등록 범위와 다릅니다. 최신 설정을 불러오거나 변경 범위를 검토하세요.',
  SHARED_REFERENCE_UNAVAILABLE:'공유 파일에 민감한 자료가 있거나 전체 128 KiB를 넘습니다.',
  OFFLINE_CHECK_REQUIRED:'공유 파일과 외부 검사기를 함께 쓰려면 PC에 고정된 오프라인 이미지가 필요합니다.',
  GIT_REQUIRED:'공유 자료는 Git 저장소 안의 하위 프로젝트에서 선택할 수 있습니다.',
  INVALID_MOVE:'기존 파일 이동은 HEAD에 없고 지금은 디스크에 있는 새 경로를 함께 선택하세요.',
  INDEX_EXPIRED:'검색 목록이 만료됐습니다. 목록 갱신 후 다시 검색하세요.',
  INDEX_SCOPE_REQUIRED:'파일이 많습니다. 하위 폴더를 입력하고 목록을 갱신하세요.',
  INDEX_BUSY:'이 PC에서 다른 폴더를 읽고 있습니다. 잠시 후 다시 시도하세요.',
  INDEX_LIMIT:'본문 검색 범위를 줄이세요.',
  FILE_TOO_LARGE:'목록이 큽니다. 하위 폴더로 검색 범위를 줄이세요.',
  INVALID_INPUT:'입력 형식과 민감한 내용 포함 여부를 확인하세요.',
}

export function pickProjectFiles({post,dialog,modal},input,apply) {
  const dir=input.dir.trim()
  if(!dir) throw Error('작업 폴더를 먼저 입력하세요.')
  const chosen = new Map()
  const known = new Map()
  for(const group of ['files','tests']) {
    for (const path of asPaths(input[group])) {
      if(!path) continue
      if(chosen.has(key(path)))throw Error('중복된 경로를 먼저 정리하세요.')
      chosen.set(key(path),{path,group})
    }
  }
  let rowSet=[], index=null, showMatches=null, onlyChosen=false, loading=false, page=0
  let resultSet=[], currentlyVisible=[]
  let recommendations=[], activeQueue=queues.get(dir), pendingPart=-1
  const panel=`<section id="pi-panel">
  <p class="note pi-path">${e(dir)}</p>
  <p class="note">현재 디스크에서 파일을 찾습니다. 선택한 파일만 초안에 담고 실행 전 전송 범위를 다시 확인합니다.</p>
  <div class="pi-search">
    <label>하위 폴더<input id="pi-scope" type="text" spellcheck="false" maxlength="512" placeholder="예) src/services · 비우면 전체"></label>
    <button type="button" id="pi-refresh">목록 갱신</button>
  </div>
  <p class="note" role="status" id="pi-stats"></p>
  <details class="pi-planner" id="pi-policy">
    <summary id="pi-policy-title">프로젝트 등록 · 권한과 실행 환경</summary>
    <p class="note">작업 폴더와 현재 담은 코드·테스트를 이 PC의 프로젝트로 고정합니다. 등록 범위를 바꾸면 기존 실행을 다시 시작해야 합니다. 설정은 자동 실행이나 모델 전송을 허용하지 않습니다.</p>
    <div class="row wrap"><button type="button" id="pi-profile-load">현재 등록 불러오기</button>
      <label>이전 버전<input id="pi-profile-version" type="number" min="1" step="1" placeholder="버전 번호"></label>
      <button type="button" id="pi-profile-back">이전 설정으로 초안 작성</button></div>
    <p class="note" id="pi-profile-status" role="status"></p>
    <p>이번 기준 · ${e(input.base||'current')} <small>기준 변경은 작업 폴더에서 지정하세요.</small></p>
    <label class="inline"><input id="pi-profile-write" type="checkbox">최종 승인 후 적용 가능 · 해제 시 제안과 읽기만</label>
    <label class="inline"><input id="pi-profile-local" type="checkbox">로컬 전용 실행만 허용</label>
    <p class="note">선택한 코드와 테스트가 읽기 범위입니다. 아래 목록은 한 줄에 한 경로를 적습니다. * 한 줄은 선택한 모든 경로와 생성 목적지를 허용하며, 빈 목록은 모두 막습니다.</p>
    <label>변경안을 만들 수 있는 경로<textarea id="pi-profile-edits" rows="2">*</textarea></label>
    <label>외부 AI에 전달할 수 있는 경로<textarea id="pi-profile-send" rows="2">*</textarea></label>
    <label class="inline"><input id="pi-profile-subset" type="checkbox">선택한 코드 중 일부만 사용하는 실행 허용 · 설정과 테스트는 유지</label>
    <label>검사 명령<select id="pi-profile-runner"><option value="auto">선택한 테스트 형식으로 지정</option><option value="none">검사 없음 · 테스트 미선택</option><option value="node">Node test</option><option value="pytest">pytest</option><option value="vitest">Vitest</option></select></label>
    <label>의존성 준비<select id="pi-profile-packages"><option value="none">패키지 준비 차단</option><option value="selected">직접 선택한 오프라인 잠금 자료만</option></select></label>
    <p class="note">외부 전송 대상이 허용 범위를 넘으면 실행을 보류합니다. 팀은 테스트까지 포함합니다. 등록은 패키지 설치나 검사 실행을 시작하지 않습니다.</p>
    <label>허용할 새 파일과 이동 목적지 · 한 줄에 하나<textarea id="pi-profile-operations" rows="2" placeholder="src/new.ts"></textarea></label>
    <label>작업 사본 방식<select id="pi-profile-tree"><option value="default">PC의 기본 방식</option>
      <option value="independent">독립 사본만</option><option value="private">비공개 worktree 요구 · PC에서 허용한 경우</option></select></label>
    ${input.base==='selected'?`<h4>커밋 위에 반영할 현재 파일</h4>
      <p class="note">체크한 파일은 저장한 디스크 내용으로, 나머지 선택 파일은 시작 커밋으로 구성합니다. 새 파일은 반드시 체크하세요.</p>
      <div id="pi-overlay"></div>`:''}
    ${input.base!=='commit'?`<label>작업 전에 이미 삭제하거나 이동한 파일<textarea id="pi-profile-missing" rows="2" placeholder="old.ts&#10;before.ts → after.ts"></textarea></label>
      <p class="note">삭제는 기존 이름, 이동은 기존 이름 → 현재 이름으로 적습니다. 기존 경로는 현재 없어야 하며 이동한 새 파일은 디스크 기준으로 담으세요. 이 기록은 삭제 명령을 만들지 않습니다.</p>`:''}
    <details id="pi-shared" hidden><summary>상위 저장소의 읽기 전용 자료</summary>
      <p class="note">현재 폴더 밖에서 같은 저장소가 추적하는 파일명만 찾습니다. 최대 12개, 합계 128 KiB입니다. 검토할 때 선택한 내용의 지문을 고정합니다. 원본 변경과 모델 입력에 추가되지 않습니다.</p>
      <div class="pi-search"><label>경로 필터<input id="pi-ref-filter" maxlength="160" placeholder="tsconfig 또는 packages/shared/"></label><button type="button" id="pi-ref-search">상위 저장소에서 찾기</button></div>
      <p class="note" id="pi-ref-root"></p><div id="pi-ref-found"></div><div id="pi-ref-chosen"></div>
      <label class="inline"><input type="checkbox" id="pi-ref-stage">검사 사본에도 daydream-shared/ 아래로 복사</label>
      <p class="note">선택한 자료를 검사 코드가 읽을 수 있습니다. Node 내장 검사 또는 이미 준비된 오프라인 환경만 허용합니다.</p>
      <pre id="pi-ref-text" hidden></pre>
    </details>
    <div class="row wrap"><button type="button" id="pi-profile-review">등록 내용 검토</button>
      <button type="button" id="pi-profile-off">등록 제한 해제 검토</button></div>
    <div id="pi-profile-approval" hidden><div id="pi-profile-report"></div>
      <button type="button" id="pi-profile-confirm" class="primary">이 버전 저장</button></div>
    <p class="note" id="pi-profile-msg" role="status"></p>
  </details>
  <details class="pi-planner">
    <summary>의존 파일과 모노레포 설정 찾기</summary>
    <p class="note">현재 목록에서 담은 파일의 직접 참조와 관련 테스트, 상위 설정을 찾습니다. 제안할 파일 경로만 표시합니다. PC에서 최대 200개·6 MiB를 읽습니다.</p>
    <label class="inline"><input type="checkbox" id="pi-packages">목록의 package.json도 읽어 공유 패키지 연결</label>
    <button type="button" id="pi-related">담은 파일 분석</button>
    <p id="pi-hints" class="note" role="status"></p>
    <div id="pi-links"></div>
    <button type="button" id="pi-link-add" hidden>체크한 후보 담기</button>
  </details>
  <details class="pi-planner" id="pi-planner">
    <summary id="pi-parts-title">작업 묶음으로 나누기</summary>
    <p class="note">코드와 테스트 이름, 검사기와 용량에 따라 초안을 나눕니다. 모든 묶음에 포함할 코드를 아래에서 체크하세요. 파일 선택만 바뀌므로 담당 경로와 실행 기준은 따로 검토하세요.</p>
    <div id="pi-common"></div>
    <div class="row wrap"><button type="button" id="pi-divide">현재 선택으로 묶음 만들기</button>
    <button type="button" id="pi-clear">묶음 지우기</button></div>
    <p class="note" role="status" id="pi-progress"></p>
    <div id="pi-parts"></div>
  </details>
  <div class="pi-search">
    <label>경로 또는 파일명<input id="pi-name" type="search" placeholder="예) order price" autocomplete="off" spellcheck="false" maxlength="180" autofocus></label>
    <label>유형<select id="pi-type"><option value="">전체</option><option value="code">코드</option><option value="tests">테스트</option><option value="node">Node</option><option value="pytest">pytest</option><option value="vitest">Vitest</option></select></label>
  </div>
  <details id="pi-extra">
    <summary>이 PC에서 본문 검색</summary>
    <p class="note">아래 버튼을 누르면 경로와 유형으로 거른 목록의 코드를 PC에서 읽습니다. 파일당 128 KiB 이내, 한 번에 200개·6 MiB까지 검색합니다. 본문은 반환하지 않습니다.</p>
    <div class="pi-search"><label>찾을 문자열<input id="pi-query" type="search" maxlength="120" placeholder="함수명 또는 문구 · 2자 이상" autocomplete="off" spellcheck="false"></label>
    <button type="button" id="pi-search">본문 검색</button></div>
    <p id="pi-symbols" role="status" class="note"></p>
  </details>
  <div class="row wrap"><button type="button" id="pi-all" class="tiny">필터 해제</button>
  <label class="inline"><input id="pi-chosen" type="checkbox"> 담은 파일만</label>
  <span id="pi-count" class="note" aria-live="polite"></span></div>
  <div id="pi-files" role="group" aria-label="프로젝트 파일 선택"></div>
  <div id="pi-pages" class="row"><button type="button" id="pi-prev" class="tiny">이전</button><span id="pi-page" class="note"></span><button type="button" id="pi-next" class="tiny">다음</button></div>
  <div class="pi-budget"><strong id="pi-volume"></strong><meter id="pi-meter" min="0" max="262144" aria-label="선택 파일 용량"></meter>
  <p class="note" id="pi-help" role="status"></p></div></section>`
  dialog('프로젝트 검색',panel,'선택한 파일 담기',()=>{
    if(loading || !live())return
    const state=summary()
    if(state.error)throw Error(state.error)
    apply({files:state.files,tests:state.tests})
    if(pendingPart>=0 && activeQueue) activeQueue.last=pendingPart
    modal.close()
  })
  const root=modal.querySelector('#pi-panel')
  const $=id=>root.querySelector('#pi-'+id)
  const live=()=>modal.open && root.isConnected
  const submit=modal.querySelector('button[data-act="submit"]')
  const profile=projectOptions({$,input,post,summary,chosen,getIndex:()=>index,message:(err)=>message(err),live,
    busy,loading:()=>loading,reloadSelection:()=>{
      pendingPart=-1
      clearLinks()
      showCommon()
      showQueue()
      reset()
      $('chosen').checked=onlyChosen=true
      filter()
    }})
  const message=err=>caption[err.message]||errorText(err.message)
  const stats=(text,bad=false)=>{
    $('stats').textContent=text
    $('stats').classList.toggle('bad',bad)
  }
  function summary() {
    const files=[],tests=[]
    let bytes=0,missing=0,large=false
    for(const [k,{group,path}] of chosen) {
      ;(group==='tests'?tests:files).push(path)
      const item=known.get(k)
      if(!item || item.path!==path) missing++
      else {bytes+=item.bytes;if(item.bytes>maxFile)large=true}
    }
    const error=!files.length?'코드 파일을 하나 이상 선택하세요.':
      chosen.size>32 || tests.length>8?'코드와 테스트를 합쳐 32개까지, 테스트는 8개까지 선택하세요.':
      files.some(testRunner)||tests.some(p=>!testRunner(p))?'테스트 경로와 파일 형식을 확인하세요.':
      new Set(tests.map(testRunner)).size>1?'한 번에 검사기 한 종류만 선택하세요.':
      large || bytes>maxTotal?'128 KiB를 넘는 파일을 빼고 합계가 256 KiB 이내가 되게 선택하세요.':''
    return {files,tests,error,bytes,missing}
  }
  function budget() {
    const {bytes,error,missing,tests}=summary()
    $('volume').textContent=`전체 ${chosen.size}/32 · 테스트 ${tests.length}/8 · ${size(bytes)} / 256 KiB`
    $('meter').value=Math.min(maxTotal,bytes)
    $('help').classList.toggle('ask',!!error)
    $('help').textContent=error || (missing?`목록에서 찾지 못한 ${missing}개는 용량에서 제외했습니다. 전송 전 검토에서 확인하세요.`:
      '선택 경로의 현재 용량입니다. 실제 기준본과 모델별 전송 한도는 실행 전에 확인합니다.')
    submit.disabled=loading||!!error
  }
  function clearLinks(){
    recommendations=[]
    $('links').replaceChildren()
    $('hints').textContent=''
    $('link-add').hidden=true
  }
  async function related(){
    if(loading)return
    clearLinks()
    const text=$('hints')
    const ids=rowSet.filter(r=>chosen.get(key(r.path))?.path===r.path).map(r=>r.i)
    if(!index||!ids.length){text.textContent='목록을 갱신하고 코드 또는 테스트를 담으세요.';return}
    if(ids.length>index.searchFiles||ids.reduce((sum,i)=>sum+rowSet[i].bytes,0)>index.searchBytes){
      text.textContent='작업 묶음을 먼저 고르거나 분석할 파일을 줄이세요.'
      return
    }
    busy(true)
    text.textContent='선택한 파일에서 직접 참조를 찾고 있습니다.'
    const reason={import:'참조',test:'관련 테스트',config:'상위 설정',workspace:'공유 패키지'}
    try{
      const data=await post('/project/index/dependencies',{id:index.id,indexes:ids,workspacePackages:$('packages').checked})
      if(!live())return
      recommendations=data.links
      $('links').innerHTML=recommendations.map((r,i)=>{
        const item=rowSet[r.index]
        return `<label><input type="checkbox" data-link="${i}" ${item.bytes>maxFile?'disabled':''}><span>${e(item.path)} · ${size(item.bytes)}
          <small>${reason[r.reason]} ← ${e(rowSet[r.from].path)}${item.bytes>maxFile?' · 한도 초과':''}</small></span></label>`
      }).join('')
      $('link-add').hidden=!recommendations.length
      text.textContent=`후보 ${recommendations.length}개 · 읽기 시도 ${data.attempts}개 · 제외 ${data.skipped}개${data.limited?' · 한도 도달로 일부 생략':''}${index.scope?' · 하위 폴더 밖은 검색하지 않음':''}${ids.length<chosen.size?' · 현재 목록에 없는 선택은 건너뜀':''}`
    }catch(err){if(live())text.textContent=message(err)}
    finally{if(live())busy(false)}
  }
  function addLinks(){
    if(loading)return
    for(const el of $('links').querySelectorAll('input:checked')){
      const item=rowSet[recommendations[Number(el.dataset.link)].index]
      if(!item||item.bytes>maxFile)continue
      chosen.set(key(item.path),{path:item.path,group:testRunner(item.path)?'tests':'files'})
    }
    clearLinks()
    $('chosen').checked=onlyChosen=true
    $('name').value=$('type').value=''
    pendingPart=-1
    showCommon()
    showQueue()
    filter()
  }
  function showCommon(){
    profile.refreshDisk()
    const old=new Set([...$('common').querySelectorAll('input:checked')].map(el=>el.value))
    $('common').innerHTML=[...chosen.values()].filter(r=>!testRunner(r.path)).slice(0,500).map(({path})=>
      `<label><input type="checkbox" value="${e(path)}" ${old.has(path)?'checked':''}><span>${e(path)}</span></label>`).join('')
  }
  function showQueue(){
    $('parts-title').textContent=activeQueue?`작업 묶음 ${activeQueue.parts.length}개 · 이 탭에서만 유지`:'작업 묶음으로 나누기'
    $('clear').hidden=!activeQueue
    $('parts').innerHTML=(activeQueue?.parts||[]).map((p,i)=>
      `<div><details><summary>${i+1} · 코드 ${p.files.length}개 · ${p.tests.length?'테스트 '+p.tests.length+'개':'테스트 없음'} · ${size(p.bytes)}</summary>
        <p class="note">${[...p.files,...p.tests].map(e).join('<br>')}</p></details>
        <button class="tiny" type="button" data-part="${i}">${pendingPart===i?'선택 중':i===activeQueue.last+1?'다음 묶음으로 교체':'선택 교체'}</button></div>`).join('')
    $('progress').textContent=activeQueue?'목록에서 선택을 교체하고 하단의 선택한 파일 담기를 누르세요. 다음 초안은 같은 작업 폴더에서 프로젝트 검색을 다시 열어 선택합니다. 자동 실행하지 않습니다.':''
  }
  function divide(){
    try{
      const chosenItems=[...chosen.values()].map(({path})=>known.get(key(path))?.path===path?known.get(key(path)):undefined)
      const common=new Set([...$('common').querySelectorAll('input:checked')].map(el=>key(el.value)))
      const parts=makeQueue(chosenItems,common)
      activeQueue={parts,last:-1}
      pendingPart=-1
      queues.delete(dir)
      if(queues.size>=4)queues.delete(queues.keys().next().value)
      queues.set(dir,activeQueue)
      showQueue()
    }catch(err){$('progress').textContent=err.message}
  }
  function loadPart(i){
    const part=activeQueue?.parts[i]
    if(!part||loading)return
    const entries=[...part.files,...part.tests]
    if(entries.some(path=>known.get(key(path))?.path!==path)){
      $('progress').textContent='현재 목록에 없는 경로가 있습니다. 폴더 범위를 넓히거나 묶음을 다시 구성하세요.'
      return
    }
    chosen.clear()
    for(const path of entries)chosen.set(key(path),{path,group:testRunner(path)?'tests':'files'})
    pendingPart=i
    clearLinks()
    showCommon()
    showQueue()
    reset()
    $('chosen').checked=onlyChosen=true
    filter()
  }
  function candidates(){
    const terms=key($('name').value.trim().replaceAll('\\','/')).split(/\s+/).filter(Boolean)
    const kind=$('type').value
    const stems=new Set([...chosen.values()].map(x=>stem(x.path)))
    const items=onlyChosen?[...chosen.values()].map(({path})=>{
      const got=known.get(key(path))
      return got?.path===path ? got : {path}
    }):rowSet
    const hits=[]
    for (const item of items) {
      const {path}=item, id=key(path), name=key(filename(path)), runner=testRunner(path)
      if(kind && kind!==(runner||'code') && !(runner&&kind==='tests'))continue
      if(!terms.every(t=>id.includes(t)))continue
      const score=terms.reduce((n,term)=>n+(name===term?12:name.startsWith(term)?6:name.includes(term)?3:0),0)+
        (stems.has(stem(path))?2:0)
      hits.push({item,score})
    }
    return hits.sort((a,b)=>b.score-a.score||a.item.path.localeCompare(b.item.path,'ko')).map(x=>x.item)
  }
  function showPage(){
    const pages=Math.max(1,Math.ceil(resultSet.length/pageSize))
    page=Math.max(0,Math.min(pages-1,page))
    currentlyVisible=resultSet.slice(page*pageSize,(page+1)*pageSize)
    $('count').textContent=`${resultSet.length.toLocaleString('ko-KR')}개${showMatches?' · 본문 일치':''}`
    $('prev').disabled=page===0||loading
    $('next').disabled=page===pages-1||loading
    $('pages').hidden=pages===1
    $('page').textContent=`${page+1} / ${pages}`
    const body=$('files')
    body.innerHTML=currentlyVisible.map(({path,bytes,i},position)=>{
      const runner=testRunner(path)
      const line=showMatches?.get(i)
      const existing=chosen.has(key(path)), large=bytes>maxFile
      return `<div class="pi-entry"><label>
        <input type="checkbox" data-pi-pick="${position}"${existing?' checked':''}${large&&!existing?' disabled':''}>
        <span><b>${e(filename(path))}</b><small>${e(path)}${line?' · '+line+'행':''}</small></span>
        <span class="pi-info${large?' ask':''}">${runnerLabel[runner]||'코드'} · ${size(bytes)}${large?' · 한도 초과':''}</span></label>
        <button type="button" data-pi-similar="${position}" class="plain tiny" aria-label="${e(path)}과 이름이 같은 코드와 테스트 찾기">관련</button></div>`
    }).join('') || '<p class="note">조건에 맞는 파일이 없습니다. 경로, 유형 또는 하위 폴더를 변경하세요.</p>'
    body.scrollTop=0
    budget()
  }
  function filter() {
    showMatches=null
    $('symbols').textContent=''
    resultSet=candidates()
    page=0
    showPage()
  }
  function busy(value) {
    loading=value
    root.setAttribute('aria-busy',String(value))
    for (const el of root.querySelectorAll('input,button,select'))el.disabled=value
    if(!value)for(const el of $('links').querySelectorAll('[data-link]'))
      el.disabled=rowSet[recommendations[Number(el.dataset.link)].index].bytes>maxFile
    if(!value)showPage()
    budget()
  }
  function reset(){
    $('name').value=''
    $('query').value=''
    $('type').value=''
    $('chosen').checked=onlyChosen=false
    filter()
  }
  async function reload(){
    if(loading)return
    clearLinks()
    busy(true)
    stats('경로와 파일 크기를 읽고 있습니다.')
    try {
      const data=await post('/project/index',{dir,scope:$('scope').value.trim()})
      if(!live())return
      index=data
      profile.setIndex(data)
      rowSet=data.rows.map((r,i)=>({...r,i}))
      // A new listing owns its own ordinals. Retain only byte estimates of
      // previously marked entries from another subtree.
      for(const [k,old] of known){
        if(!chosen.has(k) || !data.scope || old.path.startsWith(data.scope+'/'))known.delete(k)
        else known.set(k,{path:old.path,bytes:old.bytes})
      }
      for(const item of rowSet)known.set(key(item.path),item)
      $('scope').value=data.scope
      stats((data.git?'Git · 무시 파일 제외':'디스크')+' · '+rowSet.length.toLocaleString('ko-KR')+
        '개 · '+(data.truncated?'목록 일부만 표시합니다. 하위 폴더를 좁히세요.':'파일명과 크기만 읽었습니다.')+
        (data.subproject?' 저장소 하위 프로젝트입니다. 프로젝트 등록에서 상위 공유 자료를 선택할 수 있습니다.':''),data.truncated)
      reset()
    }catch(err){
      if(!live())return
      index=null
      rowSet=[]
      known.clear()
      stats(message(err),true)
      filter()
    }finally{if(live())busy(false)}
  }
  async function search(){
    if(loading)return
    const query=$('query').value.trim()
    const info=$('symbols')
    const subset=candidates().filter(r=>r.i!==undefined && r.bytes<=maxFile)
    if(!index || !subset.length){info.textContent='현재 목록에서 검색 가능한 파일이 없습니다.';return}
    if(query.length<2){info.textContent='두 글자 이상 입력하세요.';return}
    if(subset.length>index.searchFiles || subset.reduce((sum,r)=>sum+r.bytes,0)>index.searchBytes){
      info.textContent='경로 또는 유형을 더 좁히거나 담은 파일만 검색하세요. 현재 대상 '+subset.length+'개'
      return
    }
    busy(true)
    info.textContent='본문을 검색하고 있습니다.'
    try {
      const data=await post('/project/index/search',{id:index.id,indexes:subset.map(r=>r.i),query})
      if(!live())return
      showMatches=new Map(data.matches.map(m=>[m.index,m.line]))
      resultSet=subset.filter(r=>showMatches.has(r.i))
      info.textContent=`${subset.length}개 중 ${resultSet.length}개 일치 · 읽을 수 없거나 제외된 파일 ${data.skipped}개`
      page=0
    }catch(err){if(live())info.textContent=message(err)}
    finally{if(live())busy(false)}
  }
  $('files').onchange=ev=>{
    const pos=ev.target.dataset.piPick
    if(pos===undefined||loading)return
    const {path}=currentlyVisible[Number(pos)]
    const id=key(path)
    if(ev.target.checked)chosen.set(id,{path,group:testRunner(path)?'tests':'files'})
    else chosen.delete(id)
    pendingPart=-1
    clearLinks()
    showCommon()
    showQueue()
    if(onlyChosen)filter()
    else budget()
  }
  $('files').onclick=ev=>{
    const pos=ev.target.dataset.piSimilar
    if(pos===undefined||loading)return
    const name=stem(currentlyVisible[Number(pos)].path)
    $('chosen').checked=onlyChosen=false
    $('name').value=name
    $('type').value=''
    filter()
  }
  $('prev').onclick=()=>{page--;showPage()}
  $('next').onclick=()=>{page++;showPage()}
  $('chosen').onchange=()=>{onlyChosen=$('chosen').checked;filter()}
  $('refresh').onclick=reload
  $('name').oninput=filter
  $('type').onchange=filter
  $('scope').oninput=()=>{
    clearLinks()
    if(index?.scope!==$('scope').value.trim()){
      index=null
      rowSet=[]
      stats('목록 갱신을 눌러 새 폴더를 읽으세요. 다른 폴더에서 담은 파일은 유지됩니다.')
      filter()
    }
  }
  $('all').onclick=reset
  $('related').onclick=related
  $('packages').onchange=clearLinks
  $('link-add').onclick=addLinks
  $('divide').onclick=divide
  $('clear').onclick=()=>{
    queues.delete(dir)
    activeQueue=undefined
    pendingPart=-1
    showQueue()
  }
  $('parts').onclick=ev=>{
    if(ev.target.dataset.part!==undefined)loadPart(Number(ev.target.dataset.part))
  }
  showCommon()
  showQueue()
  if(activeQueue)$('planner').open=true
  $('search').onclick=search
  $('query').oninput=()=>{if(showMatches)filter()}
  root.onkeydown=ev=>{
    if(ev.key!=='Enter'||ev.isComposing||ev.target.tagName!=='INPUT')return
    ev.preventDefault()
    ev.stopPropagation()
    if(ev.target===$('query'))void search()
    if(ev.target===$('scope'))void reload()
  }
  void reload()
}

function projectOptions({$,input,post,summary,chosen,getIndex,message,live,busy,loading,reloadSelection}){
  let revision=0,enabled=false,pending,loaded=0
  let disk=new Set(),refs=new Set()
  const lines=value=>value.split(/\r?\n/).map(v=>v.trim().replaceAll('\\','/')).filter(Boolean)
  const label=key=>$('profile-'+key)
  const status=(text,bad=false)=>{
    label('msg').textContent=text
    label('msg').classList.toggle('bad',bad)
  }
  function invalidate(){
    pending=undefined
    label('approval').hidden=true
  }
  function action(fn){
    return async ev=>{
      if(!live()||loading())return
      const index=getIndex()
      if(!index){status('먼저 목록을 갱신하세요.',true);return}
      busy(true)
      status('설정과 입력 범위를 읽는 중입니다.')
      try{await fn(index,ev)}
      catch(err){if(live()){invalidate();status(caption[err.code]||caption[err.message]||message(err)||err.message,true)}}
      finally{if(live())busy(false)}
    }
  }
  function refreshDisk(){
    invalidate()
    if(!$('overlay'))return
    $('overlay').innerHTML=[...chosen.values()].map(({path})=>`<label>
      <input type="checkbox" data-overlay="${e(path)}" ${disk.has(path)?'checked':''}><span>${e(path)}</span></label>`).join('')
  }
  function setIndex(index){
    invalidate()
    enabled=!!index.project?.enabled
    revision=index.project?.revision||0
    if(loaded!==revision){
      loaded=0
      refs.clear()
      disk.clear()
      $('ref-stage').checked=false
      $('ref-found').replaceChildren()
      $('ref-text').hidden=true
      showRefs()
    }
    $('shared').hidden=!index.subproject
    $('policy-title').textContent='프로젝트 등록 · '+(revision?'v'+revision+(enabled?' 사용 중':' 제한 해제됨'):'설정할 수 있음')
    label('status').textContent=enabled?'현재 설정을 불러오면 선택과 등록 초안이 교체됩니다. 기존 설정을 바꾸려면 먼저 불러오세요.':
      '저장 전에는 현재 실행 설정이 유지됩니다.'
    label('off').hidden=!enabled
    label('version').max=String(revision)
    refreshDisk()
  }
  function showRefs(){
    $('ref-chosen').innerHTML=[...refs].map(path=>`<div class="row wrap"><span>${e(path)}</span>
      <button type="button" class="tiny" data-read="${e(path)}">등록본 읽기</button>
      <button type="button" class="tiny" data-remove="${e(path)}">빼기</button></div>`).join('')
    for(const el of $('ref-found').querySelectorAll('input'))el.checked=refs.has(el.value)
  }
  $('ref-search').onclick=action(async index=>{
    const data=await post('/project/index/shared',{id:index.id,query:$('ref-filter').value.trim()})
    if(!live())return
    $('ref-root').textContent=data.root+' · '+data.count+'개 중 '+data.paths.length+'개'
    $('ref-found').innerHTML=data.paths.map(path=>`<label><input type="checkbox" value="${e(path)}"><span>${e(path)}</span></label>`).join('')
    showRefs()
    status('선택 후 등록 검토에서 내용 지문을 확인하세요.')
  })
  $('ref-found').onchange=ev=>{
    const el=ev.target
    if(el.checked&&refs.size>=12){el.checked=false;status('공유 자료는 최대 12개입니다.',true);return}
    if(el.checked)refs.add(el.value)
    else refs.delete(el.value)
    showRefs()
  }
  $('ref-chosen').onclick=action(async(index,ev)=>{
    const {read,remove}=ev.target.dataset
    if(remove){refs.delete(remove);invalidate();showRefs();$('ref-text').hidden=true;status('공유 초안에서 제외했습니다.');return}
    if(!read){status('');return}
    $('ref-text').hidden=true
    const data=await post('/project/index/read',{id:index.id,revision,path:read})
    if(!live())return
    $('ref-text').textContent=data.path+' · '+data.hash+'\n\n'+data.content
    $('ref-text').hidden=false
    status('PC에서 승인한 지문과 일치하는 원본입니다.')
  })
  $('policy').oninput=ev=>{
    if(ev.target.dataset.overlay){
      const path=ev.target.dataset.overlay
      if(ev.target.checked)disk.add(path)
      else disk.delete(path)
    }
    invalidate()
  }
  const load=historic=>action(async index=>{
    const old=historic?Number(label('version').value):undefined
    if(historic&&(!Number.isInteger(old)||old<1||old>revision))throw Error('버전 번호를 확인하세요.')
    const data=await post('/project/index/profile',{id:index.id,...(historic?{revision:old}:{})})
    if(!live())return
    const p=data.profile
    if(!p){status('등록된 설정이 없습니다.');return}
    if(data.latest!==revision)throw Error('PROJECT_REVISION_CHANGED')
    loaded=data.latest
    chosen.clear()
    for(const group of ['files','tests'])for(const path of p[group])chosen.set(key(path),{path,group})
    disk=new Set(p.disk)
    refs=new Set(p.refs.map(f=>f.path))
    label('operations').value=p.operations.join('\n')
    label('edits').value=p.writePaths?.join('\n')??'*'
    label('send').value=p.sendPaths?.join('\n')??'*'
    label('subset').checked=!!p.allowSubset
    label('runner').value=p.runner??'auto'
    label('packages').value=p.packages??'selected'
    label('write').checked=p.writable
    label('local').checked=p.localOnly
    label('tree').value=p.worktree
    if(label('missing'))label('missing').value=p.absent.map(r=>r.path+(r.to?' → '+r.to:'')).join('\n')
    $('ref-stage').checked=p.stageRefs
    $('ref-text').hidden=true
    showRefs()
    reloadSelection()
    label('status').textContent=`v${p.revision} · ${new Date(p.at).toLocaleString()} · ${p.base} · ${p.writable?'승인 후 적용 가능':'제안·읽기 전용'}${p.localOnly?' · 로컬 전용':''}`
    status((p.base===(input.base||'current')?'':'작업 폴더 기준이 다릅니다. '+p.base+'로 바꾸고 다시 여세요. ')+
      '등록 초안을 불러왔습니다. 기존 범위를 변경할 때만 새 버전으로 저장하세요.',p.base!==(input.base||'current'))
  })
  label('load').onclick=load(false)
  label('back').onclick=load(true)
  function draft(index,on){
    const base=input.base||'current'
    const {files,tests,error}=summary()
    if(on&&error)throw Error(error)
    if(on&&enabled&&loaded!==revision)throw Error('현재 설정을 먼저 불러온 후 변경하세요.')
    if(!on)return {id:index.id,previous:revision,enabled:false,files:[],tests:[],disk:[],absent:[],refs:[],
      stageRefs:false,writable:false,localOnly:false,worktree:'default',operations:[],base:'current'}
    const operations=lines(label('operations').value)
    const permission=name=>label(name).value.trim()==='*'?[...files,...tests,...operations]:lines(label(name).value)
    return {id:index.id,previous:revision,enabled:true,files,tests,base,
      writePaths:permission('edits'),sendPaths:permission('send'),allowSubset:label('subset').checked,
      runner:label('runner').value,packages:label('packages').value,
      disk:base==='selected'?[...files,...tests].filter(path=>disk.has(path)):[],
      absent:lines(label('missing')?.value||'').map(text=>{
        const parts=text.split(/\s*(?:→|->)\s*/)
        if(parts.length>2||parts.some(s=>!s))throw Error('INVALID_MOVE')
        return {path:parts[0],...(parts[1]?{to:parts[1]}:{})}
      }),
      refs:[...refs],stageRefs:$('ref-stage').checked,writable:label('write').checked,
      localOnly:label('local').checked,worktree:label('tree').value,operations}
  }
  const review=on=>action(async index=>{
    invalidate()
    const body=draft(index,on)
    const data=await post('/project/index/register',body)
    if(!live())return
    const p=data.profile
    const note=on?'이 폴더에서 새 실행은 지정한 파일과 실행 환경으로 제한됩니다.':'이 폴더의 추가 제한을 해제합니다. 모델 전송 동의와 원본 적용 승인은 유지됩니다.'
    const details=document.createElement('pre')
    details.textContent=JSON.stringify({설정:p,실행기준:data.evidence,검토지문:data.fingerprint},null,2)
    const title=document.createElement('p')
    title.textContent=note+' 이전 승인 대기 건은 적용할 수 없게 됩니다.'
    label('report').replaceChildren(title,details)
    label('approval').hidden=false
    label('confirm').textContent='v'+p.revision+(on?' · 이 범위로 등록':' · 등록 제한 해제')
    pending={body,confirm:data.fingerprint}
    status('추가된 경로와 권한, 변경할 환경을 확인한 뒤 확정하세요.')
  })
  label('review').onclick=review(true)
  label('off').onclick=review(false)
  label('confirm').onclick=action(async index=>{
    if(!pending||JSON.stringify(draft(index,pending.body.enabled))!==JSON.stringify(pending.body))
      throw Error('PROJECT_REVISION_CHANGED')
    const {profile:p}=await post('/project/index/register',{...pending.body,confirm:pending.confirm})
    if(!live())return
    index.project={revision:p.revision,enabled:p.enabled}
    loaded=p.revision
    setIndex(index)
    status('v'+revision+' 저장 완료 · 작업 목록에 반영하려면 아래 선택한 파일 담기를 누르세요.')
  })
  return {setIndex,refreshDisk}
}

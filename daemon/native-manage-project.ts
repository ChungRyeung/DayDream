import {setTimeout as delay} from 'node:timers/promises'
import {testRunner} from '../web/graph.js'
import {isPaid} from '../shared/contracts.ts'
import type {FlowRecord,FlowMeta} from './flow-library.ts'
import {page,select,pick,flag,field,folder,back,pc,open,lines,info,confirmPage,describe,options,need,requireValue,parseJson,type Context,type Screen} from './native-manage-ui.ts'
import type {Values} from './native-panel.ts'

const home='manage.project'
const base='/project-workspace/'
type Git={git:boolean;head?:string;canCopy:boolean;branches:{name:string;commit:string;source:string}[];trees:{dir:string;commit:string;source:string}[]}
type ProjectIndex={id:string;rows:{path:string;bytes:number}[];searchFiles:number;truncated:boolean}
type File={path:string;content:string;hash:string;writable:boolean;revision:number;expectedHash?:string;input:{dir:string;files:string[];tests:string[];base:string}}
type Recent={dir:string;id:string;run?:string}
export async function project(c:Context):Promise<Screen>{
  const {api}=c
  const {folders}=await api<{folders:Recent[]}>(base+'recent')
  const use=(v:Values)=>c.dir=requireValue(v.dir)
  return page('프로젝트 · 작업 폴더','폴더를 고른 뒤 파일을 열거나 기록한 위치를 다시 선택하세요.\n'+folders.map(f=>f.dir).join('\n'),
    [folder(c.dir),field('scope','하위 폴더'),...pick(folders,f=>f.dir,'index','최근 폴더')],[
      ['파일 탐색',v=>browse(c,use(v),v.scope.trim())],
      ['Git · 사본',v=>git(c,use(v))],
      ['프로젝트 보드',v=>board(c,use(v))],
      ['최근 목록에 추가',async v=>{await api(base+'remember',{dir:use(v)});return project(c)},'이 폴더를 최근 목록에 기록할까요?'],
      ...options(!!folders.length,['최근 폴더 열기',v=>{
        const f=folders[Number(v.index)];c.dir=f.dir
        return browse(c,c.dir,'')
      }],['목록에서 제거',async v=>{await api(base+'forget',{id:folders[Number(v.index)].id});return project(c)},'최근 목록에서 선택한 항목만 지울까요?']),
      ['새 작업',v=>({title:'새 작업',text:'',actions:[],planFolder:use(v)})],back])
}

async function browse(c:Context,dir:string,scope:string):Promise<Screen>{
  const {api}=c
  const data=await api<ProjectIndex>('/project/index',{dir,scope})
  const {rows,id}=data
  const render=(number:number):Screen=>{
    const offset=number*150,list=rows.slice(offset,offset+150)
    const indexes=(v:Values)=>{
      const request=v.paths.trim()?lines(v.paths):[rows[offset+Number(v.index)].path]
      const ids=request.map(name=>rows.findIndex(x=>x.path===name))
      need(ids.every(i=>i>=0)&&ids.length<=data.searchFiles,'INVALID_SELECTION')
      return ids
    }
    const paths=(v:Values)=>v.paths.trim()?lines(v.paths):[rows[offset+Number(v.index)].path]
    return page('프로젝트 파일 · '+rows.length+'개',dir+'\n'+(data.truncated?'일부만 표시합니다. 하위 폴더로 범위를 좁히세요.\n':'')+
      '경로 목록을 비우면 선택한 파일 한 개를 사용합니다. 검색과 의존성 확인은 최대 '+data.searchFiles+'개입니다.\n'+
      list.map(r=>r.path+'   '+r.bytes+' B').join('\n'),
      [...pick(list,x=>x.path),field('paths','파일 경로 · 줄별','',true),field('query','검색어'),field('tests','기존 테스트','',true)],[
        ...options(!!list.length,['파일 보기',v=>read(c,dir,list[Number(v.index)].path,lines(v.tests))],
          ['검색',async v=>info('파일 내용 검색',await api('/project/index/search',{id,indexes:indexes(v),query:v.query}),()=>render(number))],
          ['의존성',async v=>info('의존성 후보',await api('/project/index/dependencies',{id,indexes:indexes(v),workspacePackages:true}),()=>render(number))],
          ['새 작업',v=>({title:'새 작업',text:'',actions:[],planFolder:dir,planFiles:[...new Set([...paths(v),...lines(v.tests)])]})],
          ['등록 · 권한',v=>policy(c,dir,id,paths(v),lines(v.tests))]),
        ...options(number>0,['이전',()=>render(number-1)]),...options(offset+150<rows.length,['다음',()=>render(number+1)]),
        ['폴더',home]])
  }
  return render(0)
}

async function policy(c:Context,dir:string,id:string,paths:string[],tests:string[]):Promise<Screen>{
  const {api}=c
  const prior=await api<{latest:number;profile?:Record<string,unknown>}>('/project/index/profile',{id})
  const files=paths.filter(p=>!testRunner(p)),suite=[...new Set([...tests,...paths.filter(p=>testRunner(p))])]
  const extra={disk:[],operations:[],absent:[],refs:[],stageRefs:false,allowSubset:true}
  return page('등록 범위와 검사기',dir+'\n현재 등록 정보\n'+describe(prior)+'\n고급 설정은 경로별 쓰기·전송 권한과 참조 정책을 지정합니다. 저장 전 전체 변경을 대조합니다.',
    [field('files','파일',files.join('\n'),true),field('tests','테스트',suite.join('\n'),true),flag('enabled','등록 정책 켜기',true),
      select('runner','검사기',['auto','node','pytest','vitest','none']),select('base','기준',['current','commit','selected']),
      select('worktree','사본',['default','independent','private']),flag('writable','변경 허용'),flag('local','로컬 전용',true),
      field('extra','고급 설정 JSON',JSON.stringify(extra),true)],[
      ['등록 미리보기',async v=>{
        const settings=parseJson(v.extra)
        need(Object.keys(settings).every(key=>[...Object.keys(extra),'writePaths','sendPaths','packages'].includes(key)))
        const body={...extra,...settings,id,previous:prior.latest,files:lines(v.files),tests:lines(v.tests),runner:v.runner,
          base:v.base,worktree:v.worktree,enabled:v.enabled==='yes',writable:v.writable==='yes',localOnly:v.local==='yes'}
        const review=await api<{fingerprint:string}>('/project/index/register',body)
        return confirmPage('프로젝트 등록',describe(review),'등록 확정',async()=>info('등록 결과',await api('/project/index/register',{...body,confirm:review.fingerprint}),home),home)
      }],['폴더',home],back])
}

async function git(c:Context,dir:string){
  const {api}=c
  const source=await api<Git>(base+'git',{dir})
  return page('Git 브랜치와 작업 트리',dir+'\n'+(source.git?describe(source):'Git 저장소가 아닙니다.')+'\n비교는 파일 보기에서도 열 수 있습니다.',
    source.branches.length?[...pick(source.branches,b=>b.name+' · '+b.commit.slice(0,9)),field('paths','파일 경로 · 줄별','',true),field('target','사본 이름')]:[],[
      ...options(!!source.branches.length,['파일 비교',v=>read(c,dir,requireValue(lines(v.paths)[0]),[],source.branches[Number(v.index)].source)]),
      ...options(!!source.canCopy&&!!source.branches.length,['사본 검토',async v=>{
        const body={dir,paths:lines(v.paths),branch:source.branches[Number(v.index)].name,target:v.target}
        const review=await api<{fingerprint:string}>(base+'copy',body)
        return confirmPage('독립 Git 사본',describe(review),'선택 파일 복사',async()=>{
          const result=await api<{target:string}>(base+'copy',{...body,confirm:review.fingerprint})
          c.dir=result.target
          return info('사본 생성 결과',result,home)
        },home)
      }]),['폴더',home],back])
}

async function read(c:Context,dir:string,path:string,tests:string[],first?:string):Promise<Screen>{
  const {api}=c
  const file=await api<File>(base+'read',{dir,path,tests})
  const git=await api<Git>(base+'git',{dir})
  const refs=[...git.branches.map(b=>({source:b.source,label:b.name})),...git.trees.map(t=>({source:t.source,label:t.dir}))]
  const compare=async(source:string)=>{
    const body={dir,path,tests,source,expected:file.hash,expectedHash:file.expectedHash,revision:file.revision}
    const other=await api<{commit:string;content:string;fingerprint:string}>(base+'compare',body)
    return info('Git 비교 · '+path,'기준 '+other.commit+'\n'+other.content+'\n\n──── 작업 폴더 ────\n'+file.content,()=>read(c,dir,path,tests),
      options(file.writable&&Buffer.byteLength(other.content)<=60000,['기준으로 편집',async()=>{
        await api(base+'compare',{...body,confirm:other.fingerprint})
        return edit(c,file,other.content)
      }]))
  }
  if(first)return compare(first)
  return page(path,file.content,pick(refs,x=>x.label,'index','Git 비교 기준'),[
    ...options(!!refs.length,['Git 비교',v=>compare(refs[Number(v.index)].source)]),
    ...options(file.writable&&Buffer.byteLength(file.content)<=60000,['직접 편집',()=>edit(c,file,file.content)]),
    ['새 작업',()=>({title:'새 작업',text:'',actions:[],planFolder:dir,planFiles:[path,...tests]})],['폴더',home],pc,back])
}

function edit(c:Context,file:File,content:string):Screen{
  const {api}=c,path=file.path
  return page('격리 사본 편집 · '+path,'원본은 변경 검토에서 별도 승인할 때까지 유지됩니다. 테스트가 없으면 제안만 생성합니다.',
    [field('content','편집 내용',content,true)],[
      ['변경 검토',async v=>{
        const next=v.content.replace(/\r\n/g,'\n').replace(/\n/g,file.content.includes('\r\n')?'\r\n':'\n')
        need(next!==file.content,'NO_CHANGES')
        const body={...file.input,expectedHash:file.expectedHash,recipe:'single',scope:file.input.tests.length?'applicable':'proposal_only',
          goal:'PC 직접 편집 · '+path,provider:'manual',allowSend:true}
        const plan=await api<{context?:{planHash:string};planHash?:string}>('/plan',body)
        const planHash=plan.planHash??plan.context?.planHash
        need(planHash,'PLAN_CHANGED')
        return confirmPage('사본에 반영',describe(body)+'\n원본\n'+file.content+'\n변경\n'+next,'사본 제출',async()=>{
          const run=await api<{id:string}>('/runs',{...body,planHash})
          for(let i=0;i<80;i++){
            const state=c.engine.store.get(run.id)
            if(state.state==='waiting_handoff'){
              await api(base+'edit',{dir:file.input.dir,path,runId:run.id,version:state.stateVersion,expected:file.hash,content:next})
              await api('/runs/'+encodeURIComponent(run.id)+'/handoff',{stateVersion:state.stateVersion})
              return open(run.id)
            }
            if(['failed','stopped','cancelled','unknown'].includes(state.state))break
            await delay(200)
          }
          return info('수동 인계 대기','사본이 준비되지 않았습니다. 이미 만든 실행을 먼저 확인하세요.',home,[['실행 열기',()=>open(run.id)]])
        },()=>edit(c,file,next))
      }],['취소',home]])
}

type Link={runId:string;roleId?:string;attempt?:string}
type Dependency={id:string;gate:string;runId?:string;candidate?:string}
type Card={id:string;stamp:string;stage:string;title:string;body:string;criteria:string;owner:string;decision:string;kind:string;localOnly:boolean;
  taskId?:string;question:string;answer:string;reason:string;links:Link[];depends:Dependency[];references:string[];ready:boolean;blocks:string[]}
type BoardRun={id:string;title:string;state:string;roles:{id:string;title:string;attempt?:string}[];candidates:{id:string;passed:boolean}[];localOnly:boolean}
type Board={revision:number;cards:Card[];runs:BoardRun[];tasks:{id:string;title:string;bot:string}[];questions:{runId:string;roleId?:string;text:string}[];overlaps:unknown[]}
const runLabel=(r:BoardRun)=>r.state+' · '+r.title+' · '+r.id.slice(0,8)
const labelCard=(row:Card)=>(row.ready?'':'대기 · ')+row.stage+' · '+row.title
const navigate=(l:Link):Screen=>({...open(l.runId),selectRole:l.roleId})
async function board(c:Context,dir:string):Promise<Screen>{
  const b=await c.api<Board>('/project-board/view',{dir}),refresh=()=>board(c,dir)
  const filtered=(search='',filter='all'):Screen=>{
    const rows=b.cards.filter(x=>(!search||[x.title,x.body,x.criteria,x.decision,x.owner,x.question,x.answer].join('\n').toLowerCase().includes(search.toLowerCase()))&&
      (filter==='all'||filter==='blocked'&&!x.ready||filter==='question'&&x.question&&!x.answer||filter==='here'&&x.links.some(l=>l.runId===c.run?.id)||x.stage===filter))
    const target=(v:Values)=>rows[Number(v.index)]
    const edit=(card?:Card)=>page('주제와 작업표',dir,[select('kind','종류',['ticket','topic'],card?.kind),field('title','제목',card?.title),
      field('body','내용',card?.body,true),field('owner','담당',card?.owner),field('decision','결정 사항',card?.decision,true),
      field('criteria','완료 조건',card?.criteria,true),select('stage','상태',['open','research','doing','confirm','done','dropped'],card?.stage),
      flag('local','로컬 전용',card?.localOnly)],[
      ['저장 검토',v=>save(card,{kind:v.kind,title:v.title,body:v.body,owner:v.owner,decision:v.decision,criteria:v.criteria,stage:v.stage,
        localOnly:!!card?.localOnly||v.local==='yes'})],['취소',refresh]])
    return page('프로젝트 보드 · '+rows.length+' / '+b.cards.length,dir+'\n'+rows.map(x=>labelCard(x)+'\n'+x.blocks.join(' · ')).join('\n')+
      '\n\n미해결 질문과 쓰기 범위 중복\n'+describe({questions:b.questions,overlaps:b.overlaps}),[
        ...pick(rows,labelCard),field('search','검색',search),select('filter','보기',['all','here','question','blocked','open','research','doing','confirm','done','dropped'],filter),
        ...pick(b.questions,q=>q.text,'question','실행 질문')],[
      ['새 주제·작업',()=>edit()],['필터 적용',v=>filtered(v.search.trim(),v.filter)],
      ...options(!!rows.length,['편집',v=>edit(target(v))],['연결 · 참조 · 질문',v=>relations(target(v))],
        ['업무 실행 검토',v=>ticket(c,dir,target(v),refresh)],['삭제',v=>{
          const card=target(v)
          return confirmPage('카드 삭제',describe(card),'삭제 확인',async()=>{
            await c.api('/project-board/remove',{dir,revision:b.revision,cardId:card.id});return refresh()
          },refresh)
        }]),
      ...options(!!b.questions.length,['질문 실행 열기',v=>navigate(b.questions[Number(v.question)])]),['폴더',home]])
  }
  function save(card:Card|undefined,changes:Partial<Card>):Screen{
    const {id,kind,title,stage,owner,body,decision,reason,criteria,question,answer,links,taskId,depends,references,localOnly}=card??{}
    const next={id,kind,title,stage,owner,body,decision,reason,criteria,question,answer,links,taskId,depends,references,localOnly,...changes}
    return confirmPage('카드 변경 검토','봇 업무와 로컬 전용 실행을 연결하면 로컬 제한이 유지됩니다.\n'+describe({dir,revision:b.revision,previous:card,next}),
      '저장',async()=>{await c.api('/project-board/save',{dir,revision:b.revision,card:next});return refresh()},refresh)
  }
  function relations(card:Card):Screen{
    const {links,depends,references}=card,others=b.cards.filter(x=>x.id!==card.id)
    const lookup=(id:string)=>b.cards.find(x=>x.id===id)?.title??id
    const runs=[...b.runs].sort((a,z)=>Number(z.id===c.run?.id)-Number(a.id===c.run?.id))
    const taskRows=b.tasks.slice(0,499)
    const selected=taskRows.find(t=>t.id===card.taskId)
    const remove=[...links.map((x,i)=>({title:'실행 · '+x.runId+' · '+(x.roleId??'전체'),data:{links:links.filter((_,j)=>j!==i)}})),
      ...references.map((x,i)=>({title:'참조 · '+lookup(x),data:{references:references.filter((_,j)=>j!==i)}})),
      ...depends.map((x,i)=>({title:'선행 · '+lookup(x.id)+' · '+x.gate,data:{depends:depends.filter((_,j)=>j!==i)}}))]
    const notes=()=>page('카드 질문과 봇 업무',describe({card,tasks:taskRows}),[
      field('question','질문',card.question,true),field('answer','답변',card.answer,true),field('reason','결정 사유',card.reason,true),
      select('task','봇 업무',[['','연결 없음'],...taskRows.map(t=>[t.id,t.bot+' · '+t.title] as [string,string])],selected?.id??'')],[
      ['저장 검토',v=>save(card,{question:v.question,answer:v.answer,reason:v.reason,taskId:v.task||undefined,localOnly:!!v.task||card.localOnly})],
      ['돌아가기',()=>relations(card)]])
    return page(card.title+' · 연결과 이력',describe(card),[
      ...pick(runs,runLabel,'run','연결할 실행'),...pick(links,x=>x.runId+' · '+(x.roleId??'전체'),'jump','연결된 실행'),
      ...pick(others,labelCard,'card','관련 카드'),...pick(remove,x=>x.title,'drop','해제할 항목')],[
      ['질문 · 봇 업무',notes],
      ...options(!!runs.length,['실행 · 역할 연결',v=>{
        const r=runs[Number(v.run)]
        return page('실행 연결',describe({card:card.title,run:r}),[select('role','대상',[['','실행 전체'],...r.roles.map(x=>[x.id,x.title] as [string,string])])],[
          ['연결 검토',w=>{
            const role=r.roles.find(x=>x.id===w.role)
            const link={runId:r.id,roleId:role?.id,attempt:role?.attempt}
            need(!links.some(l=>l.runId===link.runId&&l.roleId===link.roleId&&l.attempt===link.attempt),'BOARD_LINK_INVALID')
            return save(card,{links:[...links,link],localOnly:card.localOnly||r.localOnly})
          }],['취소',()=>relations(card)]])
      }]),...options(!!links.length,['실행 · CLI 열기',v=>navigate(links[Number(v.jump)])]),
      ...options(!!others.length,['참조 추가',v=>{
        const ref=others[Number(v.card)].id;need(!references.includes(ref),'BOARD_REFERENCE')
        return save(card,{references:[...references,ref]})
      }],['선행 조건',v=>{
        const before=others[Number(v.card)],evidence=runs.filter(r=>before.links.some(l=>l.runId===r.id))
        return page('선행 조건 · '+before.title,'결정 확정은 카드의 결정과 완료를 확인합니다. 검사·리뷰·적용은 연결된 실행을 다시 확인합니다.\n'+describe({before,evidence}),[
          select('gate','통과 기준',[['decision','결정 확정'],['checked','검사 통과'],['reviewed','최종 리뷰 통과'],['applied','원본 적용']]),
          ...pick(evidence,runLabel,'run','근거 실행')],[
            ['조건 검토',w=>{
              const gate=w.gate,r=gate==='decision'?undefined:evidence[Number(w.run)]
              need(gate==='decision'||r,'BOARD_REFERENCE')
              const add=(candidate?:string)=>save(card,{depends:[...depends,{id:before.id,gate,runId:r?.id,candidate}]})
              if(gate!=='checked'||!r?.candidates.length)return add()
              return page('검사 후보',describe(r),[select('candidate','후보',[['','실행 전체'],...r.candidates.map(x=>[x.id,x.id+' · '+(x.passed?'통과':'대기')] as [string,string])])],[
                ['조건 검토',x=>add(x.candidate||undefined)],['취소',()=>relations(card)]])
            }],['취소',()=>relations(card)]])
      }],['관련 카드 열기',v=>relations(others[Number(v.card)])]),
      ...options(!!remove.length,['선택 연결 해제',v=>save(card,remove[Number(v.drop)].data)]),['보드',refresh]])
  }
  return filtered()
}

async function ticket(c:Context,dir:string,card:Card,refresh:()=>Promise<Screen>):Promise<Screen>{
  const workTicket={cardId:card.id,stamp:card.stamp}
  const draft=await c.api<{goal:string;dir:string;localOnly:boolean}>('/project-board/draft',{dir,...workTicket})
  const current=c.canvas?.view()?.graph
  const {flows}=await c.api<{flows:FlowMeta[]}>('/flows')
  const names=flows.slice(0,499).map(f=>[f.id,f.name+' · v'+f.version] as [string,string])
  if(current)names.unshift(['','현재 캔버스 초안'])
  if(!names.length)return info('실행할 흐름 없음','캔버스에서 작업 폴더와 파일을 지정하고 흐름을 만드세요.',refresh,[['캔버스','canvas.home']])
  return page('보드 업무 · '+card.title,'같은 프로젝트의 흐름 사본에서 요청을 교체합니다. 실행에 성공하면 카드에 자동으로 연결됩니다. 유료 API와 직접 입력 연결은 이 경로에서 사용하지 않습니다.\n'+describe(draft),[
    select('flow','흐름',names),field('goal','요청',draft.goal,true)],[
    ['전송 범위 미리보기',async v=>{
      const chosen=flows.find(x=>x.id===v.flow)
      const source=chosen?await c.api<FlowRecord>('/flows/'+encodeURIComponent(chosen.id)):undefined
      if(chosen)need(source?.version===chosen.version,'STALE_FLOW_VERSION')
      const g=source?.graph??current
      need(g&&g.nodes.find(n=>n.kind==='Workspace')?.config.dir===draft.dir,'BOARD_LINK_INVALID')
      need(!draft.localOnly||g.localOnly,'LOCAL_ONLY')
      need(!g.nodes.some(n=>n.kind==='Agent'&&isPaid(n.config.provider)),'DIRECT_SCOPE_DENIED')
      const graph=structuredClone(g),input=graph.nodes.find(n=>n.kind==='Input')
      need(input,'INVALID_GRAPH')
      input.config.goal=requireValue(v.goal)
      const body={graph,workTicket}
      const plan=await c.api<{planHash:string}>('/flows/plan',body)
      need(plan.planHash)
      return confirmPage('업무 실행 승인',describe({card:card.title,source:chosen,graph,plan}),'전송 · 실행',async()=>{
        if(!chosen)need(current===c.canvas?.view()?.graph,'NATIVE_FORM_EXPIRED')
        const run=await c.api<{id:string}>('/flows/run',{...body,planHash:plan.planHash,allowSend:true})
        return open(run.id)
      },refresh,'표시된 자료를 각 수신자에게 전송하고 실행을 보드에 연결할까요?')
    }],['취소',refresh]])
}

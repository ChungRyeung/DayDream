import { clean, type Selection } from '../shared/contracts.ts'
import type { connect } from './client.ts'
type Options={
  interactive:boolean
  localOnly:boolean
  scope?:string
  confirm?:string
  prompt:(q:string)=>Promise<string>
  ask:(q:string)=>Promise<boolean>
  print:(value:unknown)=>void
}

export async function firstProject(api:Awaited<ReturnType<typeof connect>>['api'],input:Selection,opts:Options) {
  const {files,dir,tests,base}=input
  const operations=[...(input.create??[]),...(input.moves??[]).map(m=>m.to)]
  const read=[...files,...tests]
  const all=[...read,...operations]
  const wizard=opts.interactive && !opts.confirm
  let writable=opts.scope==='applicable',allowSubset=false, packages='none'
  let writePaths=[...files,...operations],sendPaths=opts.localOnly?[]:[...files,...operations]
  if(wizard){
    console.error(clean(['처음 사용하는 폴더  '+dir,'기준  '+base,'읽기  '+read.join(', '),
      '생성 또는 이동 목적지  '+(operations.join(', ')||'없음')].join('\n')))
    if(!await opts.ask('위 범위를 읽고 이 프로젝트를 등록할까요?'))return false
    const choose=async(label:string,defaults:string[])=>{
      const text=await opts.prompt(clean(label+' · Enter = '+(defaults.join(', ')||'없음')+
        ' · * = 전체 · - = 없음 · 쉼표로 구분 > '))
      if(!text)return defaults
      if(text==='*')return all
      if(text==='-')return []
      const paths=text.split(',').map(s=>s.trim().replaceAll('\\','/'))
      if(paths.some(p=>!all.includes(p)))throw Error('PROJECT_POLICY_MISMATCH')
      return paths
    }
    writePaths=await choose('수정 제안을 허용할 경로',writePaths)
    if(!opts.localOnly)sendPaths=await choose('외부 모델에 전달할 경로',sendPaths)
    if(tests.length&&!opts.scope)writable=await opts.ask('향후 실행에서 별도 최종 승인을 거친 원본 적용도 허용할까요?')
    allowSubset=await opts.ask('코드를 일부만 선택한 실행도 허용할까요? 테스트와 필수 설정은 유지합니다.')
    if(tests.length&&await opts.ask('검사 시 직접 선택한 오프라인 패키지 복사를 허용할까요? 다운로드와 설치 스크립트는 차단합니다.'))packages='selected'
  }
  const body={dir,enabled:true,files,tests,base,operations,writePaths,sendPaths,allowSubset,
    packages,runner:'auto',localOnly:opts.localOnly,writable,disk:base==='selected'?read:[],
    absent:[],refs:[],stageRefs:false,worktree:'default'}
  const route='/project/register-first'
  const proposal=await api<{profile:unknown;evidence:unknown;fingerprint:string}>(route,body)
  if(!wizard&&!opts.confirm) {
    opts.print({state:'waiting_project_approval',...proposal,
      next:'등록하려면 같은 명령에 --project-confirm '+proposal.fingerprint+' 추가 · 실행은 별도 요청'})
    return false
  }
  if(wizard) {
    console.error(clean(JSON.stringify({설정:proposal.profile,검사와훅:proposal.evidence},null,2)))
    if(!await opts.ask('검사 명령·결과 형식·훅을 확인하고 이 버전으로 저장할까요?'))return false
  }
  if(opts.confirm && opts.confirm!==proposal.fingerprint)throw Error('STALE_CONFIRMATION')
  const result=await api(route,{...body,confirm:proposal.fingerprint})
  if(!wizard)opts.print(result)
  return wizard
}

import { Problem,type Run } from '../shared/contracts.ts'
import type { Engine } from './engine.ts'
import type { NativeApi } from './native-api.ts'
import { deny,type Values,type Panel } from './native-panel.ts'
import { page,folder,pc,type Context,type Screen } from './native-manage-ui.ts'
import { project } from './native-manage-project.ts'
import { sessions,memory } from './native-manage-session.ts'
import { resources,settings } from './native-manage-resources.ts'
import { bots } from './native-manage-bots.ts'
import { automation,remote } from './native-manage-connect.ts'

const pages=new Map<string,(c:Context)=>Screen|Promise<Screen>>([
  ['manage.project',project],['manage.session',sessions],['manage.memory',memory],
  ['manage.resources',resources],['manage.settings',settings],['manage.bots',bots],
  ['manage.automation',automation],['manage.remote',remote],
])
export class NativeManage{
  private c:Context
  private runId?:string
  private screen?:Screen
  private generation=0
  constructor(engine:Engine,api:NativeApi,canvas?:Context['canvas']){this.c={engine,api,dir:'',canvas}}
  reset(){this.screen=undefined;this.generation++}
  private home(){
    const c=this.c
    return page('데스크톱 관리','작업 폴더를 지정한 뒤 항목을 여세요. 이 폴더는 관리 화면에만 적용됩니다.\n'+
      (c.run?'선택한 실행  '+c.run.id+' · '+c.run.input.dir:'실행을 선택하면 해당 작업의 폴더와 세션을 이어볼 수 있습니다.')+
      '\n\n프로젝트에서는 파일과 Git을 비교하고 새 작업으로 이어갑니다. 스킬과 훅은 적용할 범위와 차이를 먼저 확인하세요.',
      [folder(c.dir)],[
        ['프로젝트 · Git','manage.project'],['일반 세션','manage.session'],['작업 기억','manage.memory'],
        ['스킬 · 훅 · 검사기','manage.resources'],['모델 · 설정 버전','manage.settings'],
        ['개인 봇','manage.bots'],['자동화','manage.automation'],['기기 · 공유','manage.remote']])
  }
  async panel(action:string,values:Values,current?:Run):Promise<Panel>{
    const last=this.screen
    this.reset()
    const generation=this.generation
    const c=this.c
    if(this.runId!==current?.id){
      this.runId=current?.id;c.dir=current?.input.dir??''
      if(action.startsWith('manage.item.'))deny()
    }
    c.run=current
    let next:Screen
    if(action==='manage.home')next=this.home()
    else if(pages.has(action)){
      if(last?.actions.some(b=>b.id===action)&&last.fields?.some(f=>f.key==='dir')&&values.dir!==undefined)c.dir=values.dir.trim()
      next=await pages.get(action)!(c)
    }else{
      const row=last?.actions.find(b=>b.id===action)
      const handler=last?.callbacks?.[Number(action.split('.')[2])]
      if(!row||!handler||!/^manage\.item\.\d+\.\d+$/.test(action))deny()
      for(const f of last!.fields??[]){
        if(f.choices&&!f.choices.some(x=>x.value===values[f.key]))deny()
      }
      next=await handler(values)
    }
    if(this.generation!==generation)deny()
    if(next.actions.length>8||next.text.length>900_000)throw new Problem(409,'NATIVE_PANEL_LIMIT')
    for(const item of next.actions)if(item.id.startsWith('manage.item.'))item.id+='.'+generation
    this.screen=next
    const {callbacks,...p}=next
    return p
  }
}

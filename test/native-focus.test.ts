import {test} from 'node:test'
import assert from 'node:assert/strict'
import type {Run} from '../shared/contracts.ts'
import {NativeFocus} from '../daemon/native-focus.ts'
import type {NativeApi} from '../daemon/native-api.ts'
import type {Engine} from '../daemon/engine.ts'
import {formFrame} from '../daemon/native-panel.ts'

function fixture(){
  const actor={id:'code',provider:'ollama',state:'completed',attemptId:'try1',patch:'@@ changes',patchHash:'patch',files:['f.ts']}
  const run={id:'fixture',attemptId:'main',stateVersion:6,phase:'review',state:'waiting_approval',
    input:{goal:'테스트',dir:'project',base:'current',recipe:'plan-and-code',files:['f.ts'],tests:[]},
    check:{status:'passed'},latestCursor:5,team:{roles:{code:actor},attempts:[],comments:[],candidates:[],reviews:[],calls:2,maxCalls:6}} as unknown as Run
  const calls:{path:string;body?:object;scope?:string}[]=[]
  const api:NativeApi=async <T>(path:string,body?:object,_method?:string,scope?:string)=>{
    calls.push({path,body,scope})
    return (path.endsWith('/view')?{fingerprint:'pin',revision:5,delta:'diff'}:{}) as T
  }
  const slots=new Map()
  const engine={slots,store:{find:()=>[],events:()=>[],list:()=>[run]}} as unknown as Engine
  const ui=new NativeFocus(engine,api)
  const show=async(action:string,v:Record<string,string>={})=>{
    const p=await ui.panel('focus.'+action,v,run,'code')
    formFrame(1,p)
    return p
  }
  return {ui,show,run,calls,slots}
}
test('focus tabs update on tick only for the selected live view, keep previous attempts read-only',async()=>{
  const {ui,show,run,calls}=fixture()
  assert.match((await show('home')).text,/테스트/)
  for(let i=0;i<6;i++){
    const p=await show('tab.'+i)
    assert.equal(p.actions.length,8)
    assert.deepEqual(ui.live(run,'code'),p)
  }
  await show('freeze')
  assert.equal(ui.live(run,'code'),undefined)
  await show('roles')
  await show('attempt',{attempt:'try1'})
  const selected=await show('actor')
  assert.equal(selected.openRun,run.id)
  assert.equal(selected.selectRole,'code')
  assert.equal(calls.length,0)
  await show('notes')
  await show('newComment',{target:'0'})
  assert.equal(ui.live(run,'code'),undefined)
  await assert.rejects(ui.panel('focus.saveComment',{},run,'other'))
})
test('comments bind the author attempt and digest and cumulative decisions bind the reviewed fingerprint',async()=>{
  const {show,calls}=fixture()
  await show('notes')
  await show('newComment',{target:'0'})
  await show('saveComment',{path:'f.ts',line:'42',side:'old',note:'검토'})
  assert.deepEqual(calls[0].body,{stateVersion:6,role:'code',attemptId:'try1',patchHash:'patch',path:'f.ts',side:'old',line:42,text:'검토'})
  await assert.rejects(show('saveComment',{}))
  await show('series')
  await show('seriesView',{ids:'1'})
  await show('seriesNote',{verdict:'checked',note:'ok'})
  assert.equal(calls[2].scope,'studio')
  assert.deepEqual(calls[2].body,{runIds:['fixture'],revision:5,fingerprint:'pin',verdict:'checked',note:'ok'})
})
test('live revision choices stay bound to the question, role and audience shown by the daemon',async()=>{
  const {show,calls,slots,run}=fixture()
  slots.set(run.id,{team:{live:{view:()=>({events:[],revision:8,controllable:true,participants:['code'],
    questions:[{role:'code',attempt:'try1',questionId:'qid',question:'범위?',options:[{digest:'digest',ids:['code','test']}]}]})}}})
  await show('steer')
  await show('questions')
  await show('answer',{q:'0'})
  await show('reply',{scope:'0',text:'ok'})
  assert.deepEqual(calls[0].body,{action:'answerRole',revision:8,role:'code',attempt:'try1',questionId:'qid',scope:'dependent',audience:'digest',text:'ok'})
})

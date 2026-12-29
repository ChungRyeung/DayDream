// One display mirror per trusted window. Cursors, epochs and frame budgets
// stay separate from the terminal owner's input counter.
import { graph, nodes } from './native-view.ts'
import { NativeWire } from './native-pipe.ts'
import type { NativeConsole } from './native-terminal.ts'
import type { Run } from '../shared/contracts.ts'
import { pack, deny } from './native-panel.ts'

export type Output={send:(s:string)=>void;busy:()=>boolean}
type Slot={key:string;after:number;state:string}
export class NativeStream {
  out:Output
  wire=new NativeWire()
  generation=0
  nodeIds:string[]=[]
  private slots:(Slot|undefined)[]=Array(8)
  private next=0
  private version=-1
  private waits=''
  private last=''
  constructor(out:Output){this.out=out}
  reset(){
    this.wire=new NativeWire()
    this.slots.fill(undefined)
    this.nodeIds=[]
    this.version=-1
    this.last=''
    this.out.send('RESET\t'+(++this.generation)+'\n')
  }
  display(r:Run, role:string, sessions:NativeConsole[], label:string,waiting=new Map<string,string>()) {
    const stamp=JSON.stringify([...waiting])
    if(r.stateVersion!==this.version||stamp!==this.waits) {
      const data=r.team||r.input.graph ? graph(r,nodes(r)) :
        {runId:r.id,title:r.input.recipe,nodes:[{id:'single',name:'단일 실행',provider:r.route?.provider??'–',
          model:r.route?.model,state:r.state,x:0,y:0,attempt:r.attemptId,parent:''}],edges:[]}
      this.waits=stamp
      for(const n of data.nodes)if(waiting.has(n.id))n.state='대기 · '+waiting.get(n.id)
      const ids=data.nodes.map(n=>n.id)
      if(this.nodeIds.length && (ids.length!==this.nodeIds.length||ids.some((id,i)=>id!==this.nodeIds[i])))deny('STALE_RUN')
      this.nodeIds=ids
      this.out.send(this.wire.graph(data))
      this.out.send(this.wire.select(Math.max(0,ids.indexOf(role))))
      this.version=r.stateVersion
    }
    this.pages(sessions,label)
  }
  independent(role:string,sessions:NativeConsole[]){
    const labels=['plan','code','test','review']
    const data=labels.map((id,i)=>{
      const s=sessions.find(t=>t.role===id)
      return {id,name:['계획','구현','테스트','리뷰'][i],provider:['ollama','codex','claude','codex'][i],
        state:s?.state??'idle',x:i%2*250,y:Math.floor(i/2)*160,attempt:s?.attempt??'',parent:''}
    })
    const label='독립 CLI  ·  '+role+'  ·  '+data.map(t=>t.state).join(' / ')
    if(this.last!==label){
      this.nodeIds=labels
      this.out.send(this.wire.graph({runId:'standalone',title:'독립 CLI',nodes:data,edges:[]}))
      this.out.send(this.wire.select(labels.indexOf(role)))
    }
    this.pages(sessions,label)
  }
  private pages(sessions:NativeConsole[],label:string){
    if(this.last!==label){
      this.last=label
      this.out.send('STATE\t'+pack(label)+'\n')
    }
    const current=new Map(sessions.map(s=>[JSON.stringify([s.role,s.attempt,s.call,s.session,s.generation,s.cols,s.rows]),s]))
    for(const [i,slot] of this.slots.entries())if(slot&&!current.has(slot.key)){
      this.out.send(this.wire.bind(i,null))
      this.slots[i]=undefined
    }
    for(const [key,s] of current) {
      if(this.slots.some(slot=>slot?.key===key))continue
      const i=this.slots.findIndex(v=>!v)
      const node=this.nodeIds.indexOf(s.role)
      if(i<0||node<0)continue
      this.out.send(this.wire.bind(i,{...s,node}))
      this.slots[i]={key,after:0,state:''}
    }
    let budget=4
    for(let n=0;n<8&&budget>0&&!this.out.busy();n++){
      const i=this.next
      this.next=(i+1)%8
      const slot=this.slots[i]
      if(!slot)continue
      const s=current.get(slot.key)!
      if(s.through===slot.after&&s.state===slot.state)continue
      const page=s.read(slot.after)
      this.out.send(this.wire.page(i,page))
      slot.after=page.cursor
      slot.state=page.state
      budget--
    }
  }
}

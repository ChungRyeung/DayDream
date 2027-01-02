import {swarmStrip} from './swarm-strip.js'
import {icon} from './ui.js'

// Each surface keeps its own zoom and folded branches. No UI state goes
// into graph config, agent prompts, approval evidence or saved flows.
export function swarmPanel(select){
  let current,host,context,expanded=false,folded=new Set(),hidden=false,x=0,y=0
  function render(){
    const {graph,run,selected,compact,live}=context
    const html=swarmStrip({graph,run,selected,compact,live,expanded,collapsed:[...folded]})
    const content=html?`<div class="dd-swarm-row${expanded?' full':''}">
      <button type="button" data-swarm-toggle aria-keyshortcuts="F9" aria-expanded="${!hidden}" title="${hidden?'스웜 구조 보기':'스웜 구조 접기'}">
      ${icon('flow',16)}<span>스웜</span>${icon(hidden?'down':'up',12)}</button>
      ${hidden?'':html}</div>`:''
    if(host._swarm===content)return
    const old=host.querySelector('.swarm-scroll')
    if(old){x=old.scrollLeft;y=old.scrollTop}
    const active=host.contains(document.activeElement)?JSON.stringify(document.activeElement.dataset):''
    host.innerHTML=host._swarm=content
    const view=host.querySelector('.swarm-scroll')
    if(view){
      view.scrollTo(x,y)
      const node=[...view.querySelectorAll('[data-swarm-select]')].find(b=>b.dataset.swarmSelect===selected)
      if(node&&host._selection!==selected){
        const a=node.getBoundingClientRect(),b=view.getBoundingClientRect()
        if(a.left<b.left||a.right>b.right)view.scrollLeft+=a.left-b.left-b.width/2+a.width/2
        if(a.top<b.top||a.bottom>b.bottom)view.scrollTop+=a.top-b.top-b.height/2+a.height/2
      }
      host._selection=selected
    }
    if(active)[...host.querySelectorAll('button')].find(b=>JSON.stringify(b.dataset)===active)?.focus({preventScroll:true})
  }
  function click(ev){
    const btn=ev.target.closest('button')
    if(!btn||!host.contains(btn))return
    const d=btn.dataset
    ev.stopPropagation()
    if('swarmToggle' in d)hidden=!hidden
    else if('swarmExpand' in d)expanded=!expanded
    else if('swarmFold' in d){
      if(!folded.delete(d.swarmFold))folded.add(d.swarmFold)
    }else if(d.swarmSelect){
      if(!document.body.hasAttribute('aria-busy'))select(d.swarmSelect)
      return
    }else return
    render()
  }
  return (target,data)=>{
    if(!target)return
    const id=data.run?.id??'draft'
    if(current!==id){current=id;folded.clear();expanded=false;x=y=0}
    if(host!==target){
      host?.removeEventListener('click',click)
      host=target
      host.addEventListener('click',click)
    }
    context={...data,graph:data.graph??data.run?.input?.graph}
    render()
  }
}

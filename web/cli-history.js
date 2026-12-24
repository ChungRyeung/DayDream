// Use the PC terminal's transient owner. Never put provider IDs in the DOM or URL.
export async function conversationPicker({post,owner,target,manage=false,toast}){
  const rows=await post('/studio/history',{owner,...(target?{target}:{}),...(manage?{manage:true}:{})})
  if(!rows.length){
    toast(target?'같은 프로젝트·계정·역할·파일 범위에 저장한 대화가 없습니다.':'아직 연결한 대화가 없습니다.')
    return
  }
  const dialog=document.createElement('dialog')
  dialog.className='dd-history'
  const add=(root,tag,text)=>{
    const el=document.createElement(tag)
    el.textContent=text
    root.append(el)
    return el
  }
  add(dialog,'h2',manage?'역할 대화 연결 관리':target?'이 역할의 이전 대화':'직접 CLI 대화 목록')
  add(dialog,'p',manage?'모든 프로젝트의 연결을 해제할 수 있습니다. 역할에 다시 연결하려면 해당 실행의 참여 CLI를 사용하세요.':
    'Claude Code에서 직접 이어갈 기록을 선택하세요. 이전 대화 전체에 포함된 자료와 현재 계정을 확인하세요. 기록이 삭제되었다면 재개할 수 없습니다.')
  const when=n=>new Date(n).toLocaleString('ko-KR')
  let selected
  for(const item of rows){
    const row=add(dialog,'article','')
    add(row,'b',(item.source?'실행 '+item.source:'직접 CLI')+' · '+when(item.created))
    add(row,'p',when(item.expires)+'까지'+(item.busy?' · 연결 중 또는 임시 보관 중':''))
    if(!manage){
      const open=add(row,'button','이 대화 재개')
      open.disabled=item.busy
      open.onclick=()=>{
        if(!confirm('같은 계정으로 이전 대화 전체를 다시 엽니다.'+(target?' 이번 목표와 관련된 자료만 포함되어 있는지 확인하세요. 현재 작업은 직접 다시 제출해야 합니다.':'')+' 계속할까요?'))return
        selected=item.ref
        dialog.close()
      }
    }
    const forget=add(row,'button','연결 해제')
    forget.disabled=item.busy
    forget.onclick=async()=>{
      if(!confirm('DayDream에서 이 연결을 지웁니다. Claude Code 기록은 별도로 관리해야 합니다. 진행할까요?'))return
      forget.disabled=true
      try{
        await post('/studio/history-forget',{owner,ref:item.ref,workflow:!!target||manage,consent:true})
        row.remove()
        if(localStorage.getItem('daydream.owner.claude')===item.ref)localStorage.removeItem('daydream.owner.claude')
        if(!dialog.querySelector('article'))dialog.close()
      }catch{forget.disabled=false;toast('연결 상태를 확인하고 다시 시도하세요.')}
    }
  }
  add(dialog,'button','닫기').onclick=()=>dialog.close()
  document.body.append(dialog)
  try{
    const closed=new Promise(resolve=>dialog.addEventListener('close',resolve,{once:true}))
    dialog.showModal()
    await closed
    return selected
  }finally{dialog.remove()}
}

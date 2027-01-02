import {test} from 'node:test'
import assert from 'node:assert/strict'
import {setImmediate} from 'node:timers/promises'
import {readFileSync} from 'node:fs'

test('the mobile cache and public asset manifest match exactly',()=>{
  const {assets,version}=JSON.parse(readFileSync(new URL('../../shared/mobile-assets.json',import.meta.url),'utf8'))
  const sw=readFileSync(new URL('../mobile/sw.js',import.meta.url),'utf8')
  const entries=[...sw.split('const shell = [')[1].split(']')[0].matchAll(/'\/([^']*)'/g)].map(x=>x[1]||'index.html')
  assert.ok(sw.includes("'"+version+"'"))
  assert.deepEqual(entries.sort(),assets.filter(x=>x!=='sw.js').sort())
})

test('a mismatched shell clears stale controls and reconnect never sends an action',async t=>{
  const nodes={}
  for(const key of ['page','sheet','dock','notice','top']){
    nodes['#'+key]=Object.assign(new EventTarget(),{innerHTML:'',close(){},querySelector(){},replaceChildren(){this.innerHTML=''}})
  }
  const document=Object.assign(new EventTarget(),{hidden:false,querySelector:key=>nodes[key],querySelectorAll:()=>[]})
  const window=new EventTarget()
  let calls=0
  const fetch=async(url,options)=>{
    calls++
    assert.equal(url,'/api/session')
    assert.match(options.headers['X-DayDream-Mobile'],/mobile-/)
    assert.equal(options.method,'GET')
    return {status:412,ok:false,headers:new Headers({'X-DayDream-Mobile':'future'})}
  }
  for(const [name,value] of Object.entries({document,window,fetch,navigator:{onLine:true},localStorage:{getItem(){return null}}})){
    const prior=Object.getOwnPropertyDescriptor(globalThis,name)
    Object.defineProperty(globalThis,name,{configurable:true,value})
    t.after(()=>prior?Object.defineProperty(globalThis,name,prior):delete globalThis[name])
  }
  const app=await import('../mobile/app.js')
  app.start()
  await setImmediate()
  window.dispatchEvent(new Event('online'))
  await setImmediate()
  assert.equal(calls,1)
  assert.match(nodes['#page'].innerHTML,/data-update/)
  assert.equal(nodes['#sheet'].innerHTML,'')
})

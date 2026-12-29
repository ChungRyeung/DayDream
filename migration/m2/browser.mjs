// Isolated component test. No HTTP listener, user profile or provider request.
// Use DD_NATIVE_BROWSER=1 with test/native-view.test.ts and installed playwright-core.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { promisify } from 'node:util'

const { chromium } = createRequire(import.meta.url)('playwright-core')
const root = join(import.meta.dirname,'../../web')
const origin = 'http://127.0.0.1:38082'
export async function browserSmoke(t,f) {
  const browser=await chromium.launch({
    executablePath:join(process.env.ProgramFiles,'Google/Chrome/Application/chrome.exe'),
    headless:true,chromiumSandbox:true,args:['--disable-background-networking','--disable-sync',
      '--disable-component-update','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND']
  })
  try {
    const page=await browser.newPage({viewport:{width:1550,height:945},serviceWorkers:'block'})
    const errors=[]
    page.setDefaultTimeout(4500)
    page.on('pageerror',err=>errors.push(err.message))
    const styles=readFileSync(join(root,'index.html'),'utf8').match(/<link rel="stylesheet"[^>]*>/g)
    await page.route('**/*',route=>{
      const u=new URL(route.request().url())
      if(u.origin!==origin || route.request().method()!=='GET')return route.abort()
      const asset=u.pathname.slice(1)
      if(!asset)return route.fulfill({contentType:'text/html; charset=utf-8',
        body:'<!doctype html><html lang="ko"><head>'+styles.join('')+'</head><body></body></html>'})
      if(!/^[a-z0-9-]+\.(js|css|svg)$/i.test(asset))return route.abort()
      return route.fulfill({path:join(root,asset)})
    })
    let tab
    await page.exposeFunction('snapshot',()=>f.live())
    await page.exposeFunction('studioPost',(path,body)=>{
      assert.match(path,/^\/studio\/native\/(open|sync|close)$/)
      if(!tab)tab=body.owner
      assert.equal(body.owner,tab)
      return f.api(path.slice(8),body)
    })
    await page.goto(origin)
    await page.evaluate(async ({run,role})=>{
      const {createStudio}=await import('/studio.js')
      const {setupStage}=await import('/canvas-stage.js')
      document.body.innerHTML='<main id="canvas"><div id="cv-surface" style="position:relative;width:640px;height:680px">'+
        '<div id="cv-world"><svg id="cv-lines"><g id="cv-wires"></g><path id="cv-preview"/></svg>'+
        '<div id="cv-nodes"></div></div><svg id="cv-mini" width="165" height="92"></svg>'+
        '<span id="cv-zoom"></span></div></main><main id="studio" hidden></main>'
      const s={run,graph:run.input.graph,selected:role,analysis:{errors:[]},view:{x:0,y:0,z:1}}
      const stage=setupStage(document.body,s,{})
      const pick=(_,id)=>{s.selected=id;stage.paint()}
      const studio=createStudio({root:document.getElementById('studio'),get:window.snapshot,
        post:window.studioPost,current:()=>run,runs:()=>[run],focus(){},canvas(){stage.paint();stage.fitAll()},
        pick,selection:()=>s.selected,viewed(){},drafting:()=>false,dock(){},events(){},
        toast:msg=>{throw Error(msg)}})
      document.getElementById('canvas').addEventListener('click',ev=>{
        const id=ev.target.closest('.cv-node-head')?.dataset.id
        if(id){pick(run.id,id);studio.follow(run.id,id)}
      })
      studio.open(true,role)
    },{run:f.run,role:f.role})
    const open=page.locator('button[data-studio=native]')
    await open.click()
    await page.locator('[data-studio=native][data-phase=active]').waitFor()
    assert.equal(f.opened.length,0)
    const {id}=await f.attach(f.role,tab)
    await t.waitFor(()=>assert.equal(f.links[0]?.link.session,id))
    await t.waitFor(()=>assert.ok(f.pages.length>0))
    const nodes=f.graphs[0].nodes
    const at=key=>nodes.findIndex(n=>n.id===key)
    await page.locator('[data-part-role=plan] .part-heading').click()
    await t.waitFor(()=>assert.equal(f.selections.at(-1),at('plan')))
    await page.locator('.cv-node.selected[data-node=plan]').waitFor()
    await page.locator('.cv-node-head[data-id=review]').click()
    await t.waitFor(()=>assert.equal(f.selections.at(-1),at('review')))
    await promisify(execFile)('pwsh.exe',['-NoProfile','-NonInteractive','-File',
      join(import.meta.dirname,'selection.ps1'),'-ChildId',String(f.processId()),'-Expected',String(at('review'))],
      {windowsHide:true,timeout:6000})
    const next=nodes[(at('review')+1)%nodes.length].id
    await page.locator('.cv-node.selected[data-node="'+next+'"]').waitFor()
    await open.click()
    await t.waitFor(()=>assert.equal(f.counts().windowCloses,1))
    assert.equal(f.opened.length,1)
    assert.equal(f.writes.length,0)
    assert.equal(f.counts().closed,0)
    assert.deepEqual(errors,[])
  }finally{await browser.close()}
}

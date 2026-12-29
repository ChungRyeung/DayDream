// Real local store, engine slot, workflow call binding and studio routes.
// Ordinary runs use synthetic PTYs. DD_NATIVE_E2E=1 additionally drives the
// Windows viewer and a local Node process in ConPTY, with no model request.
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { Engine } from '../daemon/engine.ts'
import { Store } from '../daemon/store.ts'
import { registerFlowLibrary, type FlowRecord } from '../daemon/flow-library.ts'
import { TeamExecution } from '../daemon/team-run.ts'
import { registerStudio } from '../daemon/studio.ts'
import { openPty, type PtyOptions } from '../daemon/conpty.ts'
import { launchNative, type NativeGraph, type NativeLink, type NativePage } from '../daemon/native-pipe.ts'
import { withLocalInference } from '../daemon/provider-policy.ts'
import { Problem, port, type Team, type AgentRole } from '../shared/contracts.ts'
import { template } from '../web/graph.js'

const Fastify = createRequire(new URL('../daemon/package.json', import.meta.url))('fastify') as
  () => Parameters<typeof registerStudio>[0]
const browser = { origin: 'http://127.0.0.1:' + port, 'sec-fetch-site': 'same-origin' }

async function fixture(t: TestContext, mode = 'plan-and-code', real:boolean|'conpty' = false) {
  const root = await mkdtemp(join(import.meta.dirname, 'native-view-'))
  const [home, dir, registry] = ['private', 'work', 'owners'].map(name => join(root, name))
  for (const path of [home, dir, registry]) await mkdir(path)
  await writeFile(join(dir,'f.mjs'), 'export const n = 1\n')
  const store = new Store(home)
  const never = async () => assert.fail('unexpected provider dispatch')
  const engine = new Engine(store, home, never, registry)
  const graph = mode === 'team' ? undefined : template(mode, { dir })
  // Two extra parallel reviewers exercise the studio's eight-PTY limit.
  if (graph && mode === 'group-race') {
    const review = graph.nodes.find(n => n.id==='review')!
    for (const id of ['audit','coverage']) {
      graph.nodes.push({...review,id})
      for (const edge of graph.edges.filter(e=>e.to.startsWith('review.')))
        graph.edges.push({...edge,to:edge.to.replace('review.',id+'.')})
    }
  }
  const role = mode === 'team' ? 'code' : mode === 'branch' ? 'review' : 'fix'
  const roles: Record<string, AgentRole> = {}
  for (const id of graph?.nodes.filter(n => n.kind === 'Agent').map(n => n.id) ?? ['plan','code']) {
    roles[id] = { id, provider: 'codex', model: 'fixture', required: true, files: ['f.mjs'],
      state: id === role ? 'running' : 'queued', attemptId: randomUUID() }
  }
  const team: Team = {
    roles, comments: [], reviews: [], candidates: [], attempts: [], calls: 0, maxCalls: 8,
    usage: { input: 0, output: 0, cached: 0, unknown: 0 }, minSuccess: 1, waitMs: 0,
    planHash: 'b'.repeat(64), proceed: false, canProceed: false, timeoutSec: 60,
  }
  const created = store.create(randomUUID(), {
    dir, base: 'current', files: ['f.mjs'], tests: [], goal: 'PRIVATE_TASK',
    scope: 'proposal_only', recipe: graph ? 'canvas' : 'plan-and-code',
    graph, expectedHash: 'a'.repeat(64), allowSend: true,
  }, { team })
  const run = store.advance(created.id, { state: 'running' })
  const controller = new AbortController()
  const execution = new TeamExecution(run, {
    store, model: never, authorize: never, signal: controller.signal, registry: () => {}, locks: new Set(),
  })
  engine.slots.set(run.id, { team: execution, controller, done: Promise.resolve() })
  const app = Fastify(), owner = randomUUID()
  const opened: PtyOptions[] = [], writes: Buffer[] = []
  let closed = 0, windows = 0, windowCloses = 0, busy = false
  const graphs: NativeGraph[] = [], selections: number[] = []
  const links: { slot: number; link: NativeLink | null }[] = []
  const pages: { slot: number; page: NativePage }[] = []
  let pick: (index: number) => void = () => assert.fail()
  let processId:number|undefined
  const launch: typeof launchNative = async (onPick,onExit) => {
    windows++
    pick = onPick
    const child = real ? await launchNative(onPick,onExit) : undefined
    processId=child?.processId
    let done = false
    return {
      get closed() { return done || !!child?.closed },
      get busy() { return busy || !!child?.busy },
      graph(g) { graphs.push(g); child?.graph(g) },
      select(i) { selections.push(i); child?.select(i) },
      bind(slot,link) { links.push({ slot, link }); child?.bind(slot,link) },
      page(slot,page) { pages.push({ slot, page }); child?.page(slot,page) },
      close() {
        if (done) return
        done = true
        windowCloses++
        child?.close()
        onExit()
      },
    }
  }
  app.setErrorHandler((e, _, reply) => {
    if (e instanceof Problem) return reply.code(e.status).send({ error: e.message })
    if (e instanceof Error && e.name === 'ZodError') return reply.code(400).send({error: 'INVALID_INPUT'})
    throw e
  })
  registerStudio(app, home, {
    spec: async () => ({ executable: 'fixture', args: [], env: {} }),
    open: async o => {
      opened.push(o)
      if(real==='conpty'){
        const root=process.env.SystemRoot || 'C:\\Windows'
        const pty=await openPty({ ...o, executable: process.execPath,
          args:['-e',[
            'if(!process.stdin.isTTY||!process.stdout.isTTY)process.exit(55)',
            'console.log("local-start-한글")',
            'setInterval(()=>console.log("live-tick-"+Date.now()),400)',
            'setTimeout(()=>process.exit(0),15000)'
          ].join(';')],
          env:{SystemRoot:root,WINDIR:root,PATH:join(root,'System32')},
        })
        return {pid:pty.pid,write(data){writes.push(data);pty.write(data)},resize:()=>assert.fail('viewer resized PTY'),close(){closed++;pty.close()}}
      }
      return {pid: 100 + opened.length, write: data => writes.push(data), resize() {},
        close() { closed++; o.onExit(0) }}
    },
  }, engine, launch)
  t.after(async () => {
    controller.abort()
    execution.live.close()
    engine.slots.delete(run.id)
    await app.close()
    await engine.stop()
    engine.close()
    store.close()
    await rm(root, {recursive:true,force:true})
  })
  const api = async (action: string, body: object, status = 200, headers: Record<string,string> = browser) => {
    const res = await app.inject({ method: 'POST', url: '/api/studio/' + action,
      headers, payload: action==='progress' ? body : { owner, ...body } })
    assert.equal(res.statusCode, status, action + ' ' + res.json().error)
    return res.json()
  }
  const tty = execution.live.tty
  async function attach(key = role, tab = owner) {
    const actor = roles[key]
    tty.rearm(actor, true)
    void tty.invoke(actor, {
      cwd: dir, files: [{ path:'f.mjs', content:'PRIVATE_CONTENT' }], instruction:'PRIVATE_INSTRUCTION',
      signal: controller.signal, onSession() {}, model:'fixture',
    }, never, true, true, {
      provider:'codex', available:true, auth:'chatgpt', local:false, models:['fixture'],
      profileId:'fixture', version:'1', reasons:[],
    }).catch(() => {})
    const {call,attempt} = tty.snapshot(true).turns.find(item=>item.role===key)!
    const target = {runId:run.id,role:key,call,attempt}
    const req = {target, cols:90,rows:23,owner:tab}
    const {id} = await api('attach', req)
    await t.waitFor(async () => assert.equal((await api('attach', req)).state, 'running'))
    return { id, target, host: opened.at(-1)! }
  }
  return {
    api, attach, owner, run, store, role, engine, graphs, pages, links, selections, opened, writes,
    live:()=>execution.live.view(store.get(run.id)),
    request: {runId:run.id, protocol:2, selected:role}, pick: (i:number) => pick(i),
    processId:()=>processId,busy(value:boolean){busy=value}, counts: () => ({closed, windows, windowCloses}),
  }
}

async function replay(t: TestContext, real = false) {
  const f = await fixture(t, 'plan-and-code', real)
  const {id,host,target} = await f.attach()
  const original = f.store.get(f.run.id)
  const logs = await f.api('progress', {runId:f.run.id})
  const text = Buffer.from('한글')
  host.onData(text.subarray(0,1))
  const {view,protocol} = await f.api('native/open', f.request)
  assert.equal(protocol, 2)
  const sync = { ...f.request, view, change:false }
  const first = f.graphs[0]
  const node = first.nodes.findIndex(n => n.id === f.role)
  assert.equal(first.nodes[node].parent,'plan')
  assert.equal(first.nodes[node].attempt,target.attempt)
  assert.equal(first.nodes.length, f.run.input.graph!.nodes.length)
  assert.equal(first.edges.length, f.run.input.graph!.edges.length)
  assert.deepEqual(f.links[0].link, {node,session:id,call:target.call,cols:90,rows:23,through:1})
  host.onData(text.subarray(1))
  await t.waitFor(() => assert.equal(f.pages.length,2))
  assert.deepEqual(f.pages.map(p => p.page.after),[0,1])
  assert.deepEqual(Buffer.concat(f.pages.map(p => Buffer.from(p.page.data,'base64'))), text)
  assert.deepEqual(f.selections,[node])
  const plan = first.nodes.findIndex(n => n.id === 'plan')
  if (!real) {
    f.pick(999)
    f.pick(plan)
    assert.deepEqual(await f.api('native/sync',sync),{selected:'plan',revision:2})
    await t.waitFor(()=>assert.deepEqual(f.selections,[node,plan]))
  }
  await f.api('native/sync',{...sync,change:true,selected:'review'})
  assert.equal(f.selections.at(-1), first.nodes.findIndex(n=>n.id==='review'))
  await pause(real ? 450 : 120)
  assert.equal((await f.api('native/sync',sync)).selected,'review')
  assert.equal(f.graphs.length,1)
  assert.equal(f.pages.length,2)
  assert.doesNotMatch(JSON.stringify([f.graphs,f.links,f.pages]), /PRIVATE_|"pid"|owner|lease|instruction/)
  await f.api('native/close',{view})
  assert.equal(f.opened.length,1)
  assert.equal(f.writes.length,0)
  assert.deepEqual(f.counts(),{closed:0,windows:1,windowCloses:1})
  assert.deepEqual(await f.api('progress',{runId:f.run.id}),logs)
  assert.deepEqual(f.store.get(f.run.id), original)
}

test('native observer reads a linked workflow without new dispatch, lease changes or input', t=>replay(t))
if (process.env.DD_NATIVE_BROWSER==='1' && process.platform==='win32') {
  test('Windows Studio button, participating card, live canvas and native F8 selection', async t=>{
    const runner='../migration/m2/browser.mjs'
    const { browserSmoke } = await import(runner)
    await browserSmoke(t,await fixture(t,'plan-and-code','conpty'))
  })
}
if (process.env.DD_NATIVE_E2E==='1' && process.platform==='win32') {
  test('real Windows ConPTY stream follows one existing workflow call in the native window', async t=>{
    const f=await fixture(t,'plan-and-code','conpty')
    const {id,target}=await f.attach()
    const baseline=f.store.get(f.run.id)
    const {view}=await f.api('native/open',f.request)
    const text=()=>Buffer.concat(f.pages.map(p=>Buffer.from(p.page.data,'base64'))).toString('utf8')
    await t.waitFor(()=>assert.ok(text().includes('local-start-한글')&&text().includes('live-tick-')))
    assert.equal(f.links[0].link?.session,id)
    assert.equal(f.links[0].link?.call,target.call)
    const seen=f.pages.at(-1)!.page.cursor
    const select={...f.request,view,change:true,selected:'review'}
    assert.equal((await f.api('native/sync',select)).selected,'review')
    await t.waitFor(()=>assert.ok(f.pages.at(-1)!.page.cursor>seen))
    assert.equal((await f.api('native/sync',{...select,selected:f.role})).selected,f.role)
    await f.api('native/close',{view})
    const second=await f.api('native/open',f.request)
    await t.waitFor(()=>assert.equal(f.links.length,2))
    assert.equal(f.links[1].link?.session,id)
    assert.equal(f.links[1].link?.call,target.call)
    assert.equal(f.opened.length,1)
    assert.equal(f.writes.length,0)
    await f.api('native/close',{view:second.view})
    const webModule='../web/studio.js'
    const {nativeViewBridge,nativeLiveEligible}=await import(webModule)
    assert.ok(nativeLiveEligible(f.run))
    let selected='review',phase='',error=''
    const bridge=nativeViewBridge({
      post:(path:string,body:object)=>f.api(path.slice('/studio/'.length),body),
      scope:()=>({owner:f.owner,run:f.run,selected}),
      select:(runId:string,id:string)=>{assert.equal(runId,f.run.id);selected=id},
      toast:(message:string)=>{error=message},
      render:(state:string)=>{phase=state}
    })
    try {
      bridge.toggle()
      await t.waitFor(()=>assert.equal(phase,'active'))
      const index=f.graphs.at(-1)!.nodes.findIndex(n=>n.id===selected)
      const child=f.processId()
      assert.ok(child && index>=0)
      await promisify(execFile)('pwsh.exe',['-NoProfile','-NonInteractive','-File',
        join(import.meta.dirname,'../migration/m2/selection.ps1'),'-ChildId',String(child),'-Expected',String(index)],
        {windowsHide:true,timeout:6000})
      const nodes=f.graphs.at(-1)!.nodes
      await t.waitFor(()=>assert.equal(selected,nodes[(index+1)%nodes.length].id))
      selected=f.role
      const before=f.selections.length
      bridge.refresh()
      await t.waitFor(()=>assert.ok(f.selections.length>before&&nodes[f.selections.at(-1)!].id===selected))
      assert.equal(error,'')
    }finally{bridge.stop()}
    await t.waitFor(()=>assert.equal(f.counts().windowCloses,3))
    assert.equal(f.opened.length,1)
    assert.equal(f.writes.length,0)
    assert.equal(f.counts().closed,0)
    assert.deepEqual(f.store.get(f.run.id),baseline)
  })
}
if (process.env.DD_NATIVE_E2E === '1' && process.platform === 'win32')
  test('offline Windows native observer process with the real engine and a synthetic PTY', t=>replay(t,true))

test('PC-only, owner-scoped view IDs and protocol with one child per owner', async t => {
  const f = await fixture(t,'team')
  await f.api('native/open',{...f.request,protocol:1},400)
  await f.api('native/open',{...f.request,executable:'other'},400)
  await f.api('native/open',{...f.request,selected:'unknown'},409)
  const {view} = await f.api('native/open',f.request)
  await f.api('native/open',f.request,409)
  const other = randomUUID()
  const sync = {...f.request,view,change:false}
  for (const [op,body] of [['open',f.request],['sync',sync],['close',{view}]] as const) {
    await f.api('native/'+op,body,403,{...browser,origin:'https://other.invalid'})
    await f.api('native/'+op,body,403,{...browser,'x-canvas-recorded':'1'})
    await withLocalInference(() => f.api('native/'+op,body,403))
  }
  await f.api('native/sync',{...sync,owner:other},404)
  await f.api('native/close',{view,owner:other},404)
  assert.equal(f.graphs[0].nodes.length,2)
  assert.equal(f.links.length,0)
  assert.equal(f.opened.length,0)
  assert.equal(f.counts().windows,1)
  await f.api('native/sync',{...sync,runId:randomUUID()},404)
  assert.equal(f.counts().windowCloses,1)
})

test('lease transfer clears output, never forwards other tabs or standalone consoles', async t => {
  const f = await fixture(t)
  const {id,host,target} = await f.attach()
  await f.api('start',{role:'code',cols:90,rows:23})
  await t.waitFor(()=>assert.equal(f.opened.length,2))
  f.opened[1].onData(Buffer.from('STANDALONE'))
  host.onData(Buffer.from('linked'))
  await f.api('native/open',f.request)
  assert.equal(f.links.length,1)
  const {lease} = await f.api('park',{id})
  await t.waitFor(()=>assert.equal(f.links.at(-1)?.link,null))
  host.onData(Buffer.from('parked'))
  await f.api('reattach',{target,lease,owner:randomUUID(),cols:90,rows:23})
  host.onData(Buffer.from('other tab'))
  await pause(220)
  assert.equal(f.links.length,2)
  assert.equal(f.pages.length,1)
  assert.equal(Buffer.from(f.pages[0].page.data,'base64').toString(),'linked')
  assert.equal(f.counts().closed,0)
})

test('branch labels and stable node ordering survive status updates, history revokes access',async t=>{
  const f = await fixture(t,'branch')
  const {view} = await f.api('native/open',f.request)
  const edges = f.graphs[0].edges.map(e=>e.label)
  assert.ok(edges.includes('참 → 실행 조건') && edges.includes('거짓 → 실행 조건'))
  const team = f.store.get(f.run.id).team!
  team.roles.coverage.state = 'skipped'
  f.store.advance(f.run.id,{team})
  await t.waitFor(()=>assert.equal(f.graphs.at(-1)?.nodes.find(n=>n.id==='coverage')?.state,'skipped'))
  f.store.advance(f.run.id,{sessionState:'archived'})
  await f.api('native/sync',{...f.request,view,change:false},403)
  assert.equal(f.counts().windowCloses,1)
})

test('old role attempts cannot receive bytes and graph ID reordering revokes the view', async t=>{
  const f=await fixture(t)
  const {host}=await f.attach()
  await f.api('native/open',f.request)
  const {team,input}=f.store.get(f.run.id)
  team!.roles[f.role].attemptId=randomUUID()
  f.store.advance(f.run.id,{team})
  host.onData(Buffer.from('from obsolete turn'))
  await t.waitFor(()=>assert.equal(f.links.at(-1)?.link,null))
  assert.equal(f.pages.length,1)
  input.graph!.nodes.reverse()
  f.store.advance(f.run.id,{input})
  await t.waitFor(()=>assert.equal(f.counts().windowCloses,1))
})

test('the viewer cannot refresh a studio lease and expires without a web heartbeat', async t => {
  const f=await fixture(t)
  const {host}=await f.attach()
  let now=Date.now()+119000
  const clock=t.mock.method(Date,'now',()=>now)
  try {
    const {view}=await f.api('native/open',f.request)
    assert.equal(f.links.length,1)
    now+=2000
    host.onData(Buffer.from('late'))
    await t.waitFor(()=>assert.equal(f.links.at(-1)?.link,null))
    assert.equal(f.pages.length,1)
    now+=11000
    await t.waitFor(()=>assert.equal(f.counts().windowCloses,1))
    await f.api('native/sync',{...f.request,view,change:false},404)
  } finally { clock.mock.restore() }
})

test('backpressure pauses reads and an overflow stays visible without recording a studio action', async t => {
  const f = await fixture(t)
  const {host} = await f.attach()
  const before = await f.api('progress', {runId:f.run.id})
  await f.api('native/open',f.request)
  f.busy(true)
  host.onData(Buffer.alloc(1024*1024+1,65))
  await pause(160)
  assert.equal(f.pages.length,1)
  f.busy(false)
  await t.waitFor(()=>assert.ok(f.pages.length>1))
  const page = f.pages[1].page
  assert.equal(page.skipped,true)
  assert.equal(page.more,true)
  assert.equal(Buffer.from(page.data,'base64').length,128*1024)
  assert.deepEqual(await f.api('progress',{runId:f.run.id}),before)
  f.busy(true)
  f.store.advance(f.run.id,{collected:true})
  await t.waitFor(()=>assert.equal(f.counts().windowCloses,1))
  assert.equal(f.counts().closed,0)
  assert.equal(f.writes.length,0)
})

test('an interactive PC view cannot survive a session switch or run inside automation',async t=>{
  const f=await fixture(t,'team')
  await f.api('native/open',f.request)
  f.store.advance(f.run.id,{hostSessionId:randomUUID()})
  await t.waitFor(()=>assert.equal(f.counts().windowCloses,1))
  const input = f.run.input
  f.store.advance(f.run.id,{input:{...input,localInference:true}})
  await f.api('native/open',f.request,403)
  f.store.advance(f.run.id,{input:{...input,automation:{
    id:randomUUID(), revision:1, eventId:randomUUID(), source:'fixture', scheduledAt:new Date().toISOString(),
  }}})
  await f.api('native/open',f.request,403)
  f.store.advance(f.run.id,{input,editLease:{status:'editing',epoch:1}})
  await f.api('native/open',f.request,403)
  assert.equal(f.counts().windows,1)
})

test('eight linked panes rotate in batches of four while the first four still have output', async t=>{
  const f = await fixture(t,'group-race')
  const keys = Object.keys(f.run.team!.roles)
  assert.equal(keys.length,8)
  for (const key of keys) {
    const {host}=await f.attach(key)
    host.onData(Buffer.alloc(128*1024+1,65))
  }
  await f.api('native/open',{...f.request,selected:keys[0]})
  assert.deepEqual(f.pages.map(p=>p.slot),[0,1,2,3])
  await t.waitFor(()=>assert.equal(f.pages.length,16))
  assert.deepEqual(f.pages.map(p=>p.slot),[0,1,2,3,4,5,6,7,0,1,2,3,4,5,6,7])
  assert.ok(f.pages.slice(0,8).every(p=>p.page.more && p.page.after===0 && p.page.cursor===4))
  assert.ok(f.pages.slice(8).every(p=>!p.page.more && p.page.after===4 && p.page.cursor===5))
  assert.equal(f.opened.length,8)
  assert.equal(f.writes.length,0)
})

// An empty execution table is deliberate: a library view must neither start a
// run nor borrow metadata, outputs or permissions from an unrelated session.
async function savedFixture(t: TestContext, real=false) {
  const home = await mkdtemp(join(import.meta.dirname,'native-saved-'))
  const store = new Store(home)
  const never = () => assert.fail('saved view requested an execution capability')
  const engine = new Engine(store,home,never,join(home,'registry'))
  const app = Fastify()
  const owner = randomUUID()
  const graphs: NativeGraph[] = [], selections: number[] = []
  let pick: (index:number)=>void = never, launches = 0, closes = 0
  let childId: number | undefined
  app.setErrorHandler((e, _, reply) => {
    if (e instanceof Problem) return reply.code(e.status).send({error:e.message})
    if (e instanceof Error && e.name === 'ZodError') return reply.code(400).send({error:'INVALID_INPUT'})
    throw e
  })
  registerFlowLibrary(app,engine,()=>randomUUID(),never)
  registerStudio(app,home,{spec:never,open:never},engine,async (onPick,onExit) => {
    launches++
    pick = onPick
    if (real) {
      const child = await launchNative(onPick,onExit)
      childId = child.processId
      return child
    }
    return {
      closed:false, busy:false,
      graph(data) { graphs.push(data) },
      select(i) { selections.push(i) },
      bind:never, page:never,
      close() { closes++; onExit() },
    }
  })
  t.after(async () => {
    await app.close()
    await engine.stop()
    engine.close()
    store.close()
    await rm(home,{recursive:true,force:true})
  })
  const send = async (path:string, body:object, status=200, headers:Record<string,string>=browser) => {
    const response = await app.inject({method:'POST',url:'/api/'+path,headers,payload:body})
    assert.equal(response.statusCode,status,path+' '+response.json().error)
    return response.json()
  }
  const api = (op:string, body:object, status=200, headers:Record<string,string>=browser) =>
    send('studio/native/'+op,{owner,...body},status,headers)
  const graph = template('branch',{dir:'C:/PRIVATE_ROOT',goal:'PRIVATE_GOAL'})
  graph.nodes.find(n=>n.id==='review')!.config.instruction='PRIVATE_INSTRUCTION'
  const flow: FlowRecord = await send('flows',{graph})
  const req = {flowId:flow.id,version:flow.version,protocol:2,selected:'route'}
  const changes = () => store.db.prepare('SELECT total_changes() AS changes').get()!.changes
  return {
    api, req, graphs, selections, owner, store, flow, changes,
    childId:()=>childId,
    counts:()=>({launches,closes}), pick:(i:number)=>pick(i),
    save:()=>send('flows',{id:flow.id,expectedVersion:flow.version,graph:{...graph,name:'Next'}}),
  }
}

if (process.env.DD_NATIVE_E2E === '1' && process.platform === 'win32')
  test('offline Windows native observer process with a saved branch graph and no PTY',async t=>{
    const f = await savedFixture(t,true)
    const before = f.changes()
    const {view} = await f.api('open',f.req)
    const nodes=f.flow.graph.nodes, index=nodes.findIndex(n=>n.id===f.req.selected)
    assert.ok(f.childId() && index>=0)
    await promisify(execFile)('pwsh.exe',['-NoProfile','-NonInteractive','-File',
      join(import.meta.dirname,'../migration/m2/selection.ps1'),'-ChildId',String(f.childId()),'-Expected',String(index)],
      {windowsHide:true,timeout:6000})
    await t.waitFor(async()=>assert.equal((await f.api('sync',{...f.req,view,change:false})).selected,nodes[(index+1)%nodes.length].id))
    await f.api('close',{view})
    assert.deepEqual(f.store.list(),[])
    assert.equal(f.changes(),before)
  })

test('saved native graph uses the canonical head and exposes only display metadata, no writes or PTY',async t=>{
  const f = await savedFixture(t)
  const before = f.changes()
  const {view} = await f.api('open',f.req)
  const data=f.graphs[0]
  assert.equal(data.saved,true)
  assert.equal(data.runId,f.flow.id)
  assert.deepEqual(data.nodes.map(n=>n.id),f.flow.graph.nodes.map(n=>n.id))
  assert.ok(data.nodes.every(n=>n.state==='saved' && n.attempt===''))
  assert.ok(data.edges.some(e=>e.label==='참 → 실행 조건'))
  assert.ok(data.edges.some(e=>e.label==='거짓 → 실행 조건'))
  assert.doesNotMatch(JSON.stringify(data),/PRIVATE_|instruction|config|lease|prompt/)
  assert.ok(!JSON.stringify(data).includes(f.owner))
  const sync = {...f.req,view,change:false}
  f.pick(data.nodes.findIndex(n=>n.id==='review'))
  assert.deepEqual(await f.api('sync',sync),{selected:'review',revision:2})
  await t.waitFor(()=>assert.equal(f.selections.length,2))
  await f.api('sync',{...sync,change:true,selected:'choice'})
  assert.deepEqual(f.selections.map(i=>data.nodes[i].id),['route','review','choice'])
  await f.api('close',{view})
  assert.deepEqual(f.counts(),{launches:1,closes:1})
  assert.deepEqual(f.store.list(),[])
  assert.equal(f.changes(),before)
})

test('saved native views reject mixed targets, non-PC requests and another owner',async t=>{
  const f = await savedFixture(t)
  await f.api('open',{...f.req,runId:randomUUID()},400)
  await f.api('open',{...f.req,graph:f.flow.graph},400)
  await f.api('open',{...f.req,version:0},400)
  await f.api('open',f.req,403,{...browser,'x-canvas-recorded':'1'})
  await withLocalInference(()=>f.api('open',f.req,403))
  assert.equal(f.counts().launches,0)
  const {view}=await f.api('open',f.req)
  await f.api('open',f.req,409)
  await f.api('sync',{...f.req,view,change:false,owner:randomUUID()},404)
  await f.api('close',{view,owner:randomUUID()},404)
  assert.equal(f.counts().closes,0)
  await f.api('sync',{runId:f.flow.id,view,change:false,protocol:2,selected:''},404)
  assert.equal(f.counts().closes,1)
})

test('a saved view expires on head replacement or deletion and cannot open an old version', async t=>{
  const f=await savedFixture(t)
  const {view}=await f.api('open',f.req)
  const next=await f.save()
  const expired=await f.api('sync',{...f.req,view,change:false},404)
  assert.equal(expired.error,'NATIVE_VIEW_EXPIRED')
  await f.api('open',f.req,404)
  await f.api('open',{...f.req,version:next.version})
  // Simulate deletion in this disposable SQLite fixture only.
  f.store.db.prepare('DELETE FROM objects WHERE kind=? AND key=?').run('flow-head',f.flow.id)
  await t.waitFor(()=>assert.equal(f.counts().closes,2))
  await f.api('open',{...f.req,version:next.version},404)
  assert.equal(f.counts().launches,2)
  assert.deepEqual(f.store.list(),[])
})

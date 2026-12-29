import test from 'node:test'
import assert from 'node:assert/strict'
import {API} from 'typescript/async'
import {inspect,classify} from './inspect.mjs'
import {summarize} from './census.mjs'
import data from './baseline.json' with {type:'json'}

async function analyze(path,code,files=[]) {
  await using api=new API({runExternalCode:false})
  await using lease=await api.createSourceFile(path,code)
  return inspect(lease.sourceFile,path,new Set(files))
}

test('Type-only declarations, Node stripped inline types, reexports, require and import() stay separate',async()=>{
  const item=await analyze('daemon/fixture.ts',[
    "import type {Foo} from 'a'",
    "import {type Bar, z} from 'b'",
    "import {type Baz} from 'c'",
    "export type {Q} from 'd'",
    "export {R,type S} from 'e'",
    "type T = import('f').Type",
    "const load=createRequire(import.meta.url)",
    "const data = load('g')",
    "// import('skip')",
    "export async function request(){return import('h')}",
    "const dynamic=import(path)",
    "const userText = \"import('nope')\"",
  ].join('\n'))
  assert.deepEqual(item.refs,[
    ['type','a',1],['import','b',2],['type','b',2],['import','c',3],['type','c',3],
    ['type','d',4],['reexport','e',5],['type','e',5],['type','f',6],
    ['require','g',8],['dynamic','h',10],['dynamic',null,11],
  ])
  assert.deepEqual(item.exports,['R','request'])
})

test('Declaration imports have no execution edges',async()=>{
  const item=await analyze('web/mobile/message.d.ts',"import {Message} from '../wire.js'; export * from 'z'",['web/wire.d.ts'])
  assert.deepEqual(item.refs,[['type','web/wire.d.ts',1],['type','z',1]])
  assert.equal(item.exports,undefined)
})

test('Relative assets, browser registration, workers and unknown references are visible without execution',async()=>{
  const item=await analyze('web/mobile/view.js',[
    "navigator.serviceWorker.register('/sw.js')",
    "new Worker('./owner.js')",
    "const base=new URL(flag?'../../templates/금액 계산':'../style.css',import.meta.url)",
    "fetch('https://example.invalid')",
    "if(!result)throw Error('NETWORK_FAILED')",
    "const outside=import('https://example.invalid/private')",
  ].join('\n'),['web/mobile/sw.js','templates/금액 계산/total.mjs','web/style.css'])
  assert.deepEqual(item.refs,[['service-worker','web/mobile/sw.js',1],['worker','web/mobile/owner.js',2],
    ['asset','templates/금액 계산/',3],['asset','web/style.css',3],['dynamic',null,6]])
  assert.deepEqual(item.missing,[['worker','web/mobile/owner.js',2]])
  assert.equal(item.signals.browser,1)
  assert.equal(item.signals.network,4)
  assert.deepEqual(item.errors,['NETWORK_FAILED'])
})

test('Reach ignores type and filesystem references, includes lazy imports and terminates on cycles',()=>{
  const s=summarize([
    {kind:'daemon',path:'daemon/main.ts',refs:[['type','web/t.js',1],['asset','web/v.js',2],['dynamic','daemon/x.ts',3]]},
    {kind:'daemon',path:'daemon/x.ts',refs:[['import','daemon/main.ts',1]]},
    {kind:'desktop',path:'web/t.js'},{kind:'desktop',path:'web/v.js'},
  ])
  assert.deepEqual(s.reach['daemon/main.ts'],['daemon/main.ts','daemon/x.ts'])
})

test('v1.0.0 census includes the known 7 shared web policies without vendor or declaration leakage',()=>{
  assert.equal(data.summary.tracked,481)
  assert.equal(data.summary.parsed,358)
  assert.equal(new Set(data.files.map(f=>f.path)).size,481)
  assert.equal(classify('misc/unknown.ext'),'other')
  assert.equal(classify('web/xterm-vendor.js'),'vendor')
  assert.equal(data.files.find(f=>f.path==='web/xterm-vendor.js').parsed,undefined)
  assert.equal(data.files.some(f=>f.missing),false)
  assert.deepEqual(data.summary.sharedWithWeb,
    ['candidate-gate','cost-policy','fragments','graph','mobile/state','review-merge','usage-activity'].map(n=>'web/'+n+'.js'))
  assert(data.summary.reach['daemon/main.ts'].includes('daemon/remote.ts'))
  assert(data.summary.reach['web/mobile/boot.js'].includes('web/mobile/sw.js'))
  assert(!data.summary.reach['web/app.js'].some(p=>p.endsWith('.d.ts')))
  assert.deepEqual(summarize(data.files),data.summary)
})

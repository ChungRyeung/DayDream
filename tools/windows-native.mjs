// M9 native ZIP. A pinned local runtime is only used by the compatibility
// adapter. No code, tools or dependencies are downloaded during packaging.
import {execFileSync} from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {readFileSync,realpathSync,writeFileSync,unlinkSync} from 'node:fs'
import assert from 'node:assert/strict'

const runtime='14319838b3f355e0398c13569a90270bce4fc68f25189f58c59b03dadae0e6d5'
const notice='8e603aa87c70d36e497004f0dec63111511cb61b7d65ace12e10ea791599286c'
const sha=data=>createHash('sha256').update(data).digest('hex')
const limit=2*1024*1024
function fingerprint(bytes){
  if(bytes.length<=limit)return sha(bytes)
  let chain='DD9\n'
  for(let i=0;i<bytes.length;i+=limit)chain+=sha(bytes.subarray(i,i+limit))
  return sha(chain)
}
export function releaseInputs({text,version,mobile,read,files,add,inventory}){
  for(const folder of ['shared','cli','daemon','web']){
    assert.equal(JSON.parse(text(folder+'/package.json')).version,version)
  }
  assert.ok(text('shared/contracts.ts').includes("export const version = '"+version+"'"))
  assert.ok(text('native/control/Cargo.toml').includes('version = "'+version+'"'))
  assert.equal(mobile.version,version+'-mobile-9')
  assert.equal(process.version,'v26.13.0')
  const node=readFileSync(realpathSync.native(process.execPath))
  // A byte-exact, reviewed official runtime. Reject custom builds and shims.
  assert.equal(sha(node),runtime,'review the runtime and its matching license before changing the pin')
  assert.equal(sha(read('third_party/node-26.13.0-LICENSE.txt')),notice)
  assert.equal(node.readUInt16LE(node.readUInt32LE(0x3c)+4),0x8664)
  assert.ok(!files.has('runtime/node.exe'))
  files.set('runtime/node.exe',node)
  inventory.push({name:'Node.js',version:process.versions.node,path:'runtime/node.exe',
    license:'third_party/node-26.13.0-LICENSE.txt',sha256:runtime})
  const reader=JSON.parse(text('package.json')).daydreamReader
  assert.deepEqual(reader,{schemas:[1,2],protection:1})
  add('release.json',JSON.stringify({product:'DayDream',version,platform:'windows-x64',milestone:'M9',
    entry:'DayDream.exe',desktop:'native',mobile:mobile.version,reader,compatibility:'runtime/node.exe'},null,2)+'\n')
  add('daydream.cmd','@echo off\r\nsetlocal DisableDelayedExpansion\r\nif not "%~1"=="" goto cli\r\n"%~dp0DayDream.exe"\r\nexit /b %errorlevel%\r\n:cli\r\n"%~dp0DayDream.exe" cli %*\r\nexit /b %errorlevel%\r\n')
}

export function controller({root,dist,version,sorted,add,binaries}){
  const chunks=[version,...sorted().map(([name,bytes])=>fingerprint(bytes)+' '+bytes.length+'  '+name)]
  const list=join(dist,'manifest-'+randomUUID()+'.tmp')
  const native=join(root,'native')
  assert.ok(process.env.DD_RESOURCE_COMPILER,'Use native/build-release.ps1 with the Windows SDK')
  writeFileSync(list,chunks.join('\n')+'\n',{flag:'wx'})
  try{
    execFileSync('cargo',['build','--offline','--locked','--release','--target-dir','target/portable','-p','dd-control'],{
      cwd:native,stdio:'inherit',windowsHide:true,env:{...process.env,DD_RELEASE_LIST:list}})
    const image=readFileSync(join(native,'target/portable/release/daydream.exe'))
    assert.equal(image.readUInt16LE(image.readUInt32LE(0x3c)+4),0x8664)
    binaries.push('DayDream.exe')
    add('DayDream.exe',image)
  }finally{unlinkSync(list)}
}

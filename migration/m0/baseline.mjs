// Local M0 baseline. Use a fresh checkout of committed files, never the user's daemon.
// No installation or model calls. Keep detailed output outside the repository.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync, symlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { cpus } from 'node:os'
import { performance } from 'node:perf_hooks'
import assert from 'node:assert/strict'

const source = resolve(import.meta.dirname,'../..')
const commit = '746d49d157fb0a409df37ff38ba0c9ed191e698c'
const modes = new Set(['tests','snapshots','forward'])
const mode = process.argv[2]
if(!modes.has(mode)) throw Error('Expected tests, snapshots or forward')
assert.equal(process.platform,'win32')
const parent = resolve(source,'../.tmp')
mkdirSync(parent,{recursive:true})
assert.equal(realpathSync.native(parent),parent)
const base = mkdtempSync(join(parent,'dd-m0-'))
const root = join(base,'source'), tmp = join(base,'temp')
for(const p of [root,tmp,join(base,'profile'),join(base,'profile','local'),join(base,'profile','roaming')]) mkdirSync(p)
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  /^(path|pathext|windir|systemroot|systemdrive|comspec|programfiles(?:\(x86\))?|programw6432|commonprogramfiles|processor_architecture|number_of_processors|os|public|programdata|username|userdomain)$/i.test(k)))
Object.assign(env, {AC_V43_LIVE:'off',AC_HOME:join(base,'profile','ac'),TEMP:tmp,TMP:tmp,HOME:join(base,'profile'),
  USERPROFILE:join(base,'profile'),LOCALAPPDATA:join(base,'profile','local'),APPDATA:join(base,'profile','roaming'),
  GIT_CONFIG_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0',GIT_CEILING_DIRECTORIES:parent,NO_COLOR:'1'})
function command(cmd,args,cwd=root) {
  const start = performance.now()
  const r = spawnSync(cmd,args,{cwd,env,encoding:'utf8',maxBuffer:32*1024*1024,windowsHide:true})
  if(r.error)throw r.error
  return {...r,elapsedMs:Math.round(performance.now()-start)}
}
function runOk(cmd,args,cwd) {
  const r=command(cmd,args,cwd)
  if(r.status!==0)throw Error(cmd+' exited '+r.status+' '+r.stderr.slice(0,360))
  return r
}
console.log('Private run ID',base.slice(parent.length+1))
const zip=join(base,'source.zip')
runOk('git',['archive','--format=zip','--output='+zip,commit],source)
runOk('python',['-X','utf8','-c',[
  'import zipfile, sys, pathlib',
  'with zipfile.ZipFile(sys.argv[1]) as z:',
  ' for f in z.namelist():',
  '  assert not pathlib.Path(f).is_absolute() and ".." not in pathlib.Path(f).parts',
  ' z.extractall(sys.argv[2])'].join('\n'),zip,root])
// Junctions reference only already installed dependencies. Never remove the source tree via a junction.
for(const area of ['','daemon','shared']){
  const path=join(source,area,'node_modules')
  assert.ok(existsSync(path),'Need existing '+area+' dependencies')
  symlinkSync(path,join(root,area,'node_modules'),'junction')
}
const output={commit,mode,node:process.version,arch:process.arch,logicalCpus:cpus().length,started:new Date().toISOString()}
const save=()=>writeFileSync(join(base,'summary.json'),JSON.stringify(output,null,2)+'\n')
if(mode==='forward'){
  const changed = runOk('git',['diff','--name-only','-z',commit,'--','test','web/tests'],source)
  output.overrides = changed.stdout.split('\0').filter(Boolean)
  for(const file of output.overrides){
    assert.match(file,/^(?:test|web\/tests)\/[\w.-]+\.test\.(?:ts|js)$/)
    const from = join(source,file), to = join(root,file)
    for(const path of [from,to]){
      assert.ok(lstatSync(path).isFile())
      assert.equal(realpathSync.native(path),path)
    }
    copyFileSync(from,to)
  }
}
if(mode!=='snapshots'){
  const tsc=command(process.execPath,['node_modules/typescript/bin/tsc','--noEmit','--pretty','false'])
  output.typecheck={exit:tsc.status,elapsedMs:tsc.elapsedMs}
  writeFileSync(join(base,'tsc.log'),tsc.stdout+tsc.stderr)
  save()
  const r=command(process.execPath,['--test','--test-reporter=tap','--test-concurrency=3','test/*.test.ts','web/tests/*.test.js'])
  writeFileSync(join(base,'tests.log'),r.stdout+'\n'+r.stderr)
  const stats=Object.fromEntries([...r.stdout.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)\s*$/gm)].map(m=>[m[1],Number(m[2])]))
  output.suite={exit:r.status,elapsedMs:r.elapsedMs,...stats}
  if(tsc.status!==0||r.status!==0||!stats.tests)process.exitCode=1
}else{
  output.samples=[]
  for(let sample=1;sample<=3;sample++){
    const r=runOk(process.execPath,['tools/stability.mjs','--runs=1000','--cycles=500'])
    output.samples.push({sample,...JSON.parse(r.stdout)})
    save()
  }
}
save()
console.log(JSON.stringify(output,null,2))

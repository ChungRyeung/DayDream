// Offline Windows transition package. Nothing is installed, packed from a
// working-directory glob, fetched, executed from a dependency, or published.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, isAbsolute } from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import { releaseInputs, controller } from './windows-native.mjs'

assert.equal(process.platform, 'win32')
assert.equal(process.arch, 'x64')
const final=process.argv.length===3&&process.argv[2]==='--m9'
assert.ok(final||process.argv.length===2,'Usage: node tools/transition.mjs [--m9]')
const real = realpathSync.native
const root = real(join(import.meta.dirname, '..'))
const dist = join(root, 'dist')
assert.equal(real(dist), dist, 'Build the native executable in a regular dist folder first')
const binaries=['Native','Rules','Engine','Job','Pty','Owner','Backup','Storage','Effects'].map(name=>'dist/DayDream-'+name+'-windows-x64.exe')
const cargo = real(process.env.CARGO_HOME || join(homedir(), '.cargo'))
const files = new Map()
const lower = new Set()
const sha = data => createHash('sha256').update(data).digest('hex')
const text = name => read(name).toString('utf8')
const slash = path => path.replaceAll('\\', '/')
const privateRoots = [root,homedir(),cargo].map(p=>slash(p).toLowerCase())
function valid(path) {
  assert.ok(!isAbsolute(path) && /^[0-9a-zA-Z._@/가-힣+ -]+$/.test(path) && path.split('/').every(part =>
    part && !/^(?:\.{1,2}|\.git|\.tmp|\.env.*|\.ac|\.codex|\.claude|profile\.v\d+|evidence)$/i.test(part) &&
    !/[. ]$/.test(part)), 'Invalid path: '+path)
}
function read(path, base=root) {
  valid(path)
  const file = join(base,path), stat = lstatSync(file)
  assert.ok(stat.isFile() && stat.size <= 32*1024*1024 && (base!==root || stat.nlink===1) &&
    slash(relative(base,real(file)))===path, 'Unexpected source, size or link: '+path)
  return readFileSync(file)
}
function add(path, bytes) {
  valid(path)
  assert.ok(!lower.has(path.toLowerCase()), 'Duplicate: '+path)
  lower.add(path.toLowerCase())
  const data = Buffer.from(bytes)
  assert.ok(!/\.(?:sqlite.*|dll|pfx|pem|key|token|log|lnk|db|zip|map|pdb)$/i.test(path))
  if (!/\.(png|ico|woff2)$/i.test(path)) {
    const raw = data.toString('utf8')
    assert.ok(!/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^-]{0,150}[A-Za-z0-9+/]{32,}|(?:gh[pousr]_|github_pat_)\w{30,}|sk-(?:proj-)?[a-zA-Z0-9_-]{40,}/.test(raw), 'Inspect possible secret: '+path)
    for (const s of binaries.includes(path) ? [raw,data.toString('utf16le')] : [raw]) {
      const clean = slash(s).replaceAll('//','/').toLowerCase()
      assert.ok(!privateRoots.some(p=>clean.includes(p)), 'Local build path: '+path)
    }
    if (!binaries.includes(path)) assert.ok(!raw.includes('\0'), 'Unexpected binary: '+path)
  }
  files.set(path,data)
}

const version = JSON.parse(text('package.json')).version
assert.match(version,/^\d+\.\d+\.\d+$/)
const archive = 'DayDream-'+version+(final?'-windows-x64.zip':'-M8-transition-windows-x64.zip')
for(const executable of binaries){
  const image = read(executable)
  assert.equal(sha(image),text(executable+'.sha256').trim().toLowerCase(),'Native SHA256 mismatch')
  assert.equal(image.subarray(0,2).toString(),'MZ')
  assert.equal(image.readUInt16LE(image.readUInt32LE(0x3c)+4),0x8664,'Expected an x64 executable')
}
const launchers = ['DayDream-M8.cmd','DayDream-M7.cmd','DayDream-M6.cmd','DayDream-Native.cmd','DayDream-Web.cmd','DayDream-Recovery.cmd']
const mobile=JSON.parse(text('shared/mobile-assets.json'))
const phone=mobile.assets.map(name=>'web/mobile/'+name)
assert.equal(new Set(phone).size,phone.length)
assert.ok(text('web/mobile/sw.js').includes("'"+mobile.version+"'"))
assert.ok(text('web/mobile/app.js').includes("'"+mobile.version+"'"))
for(const path of phone)assert.match(path,/^web\/mobile\/[a-z0-9-]+\.(js|css|html|png|webmanifest)$/)
const entries = new Set([
  ...phone,'shared/mobile-assets.json','migration/m8/windows.md',
  ...JSON.parse(text('tools/release-files.json')).filter(p=>
    /^(?:cli|daemon|shared|templates|third_party)\/|^web\/(?!(?:tests|mobile)\/)/.test(p)),
  ...launchers, ...binaries.flatMap(name=>[name,name+'.sha256']), 'migration/m4/windows.md','migration/m5/windows.md','migration/m6/windows.md','migration/m7/windows.md',
  'package.json','LICENSE','THIRD_PARTY_NOTICES.md','daydream.cmd','docs/owner-controls.md',
  'tools/ac-conpty.cs','tools/ac-jobwrap.cs','tools/ac-effects.cs','tools/check-reporter.mjs','tools/local-owner.cs',
])
if(final){
  for(const name of entries){
    if(name.endsWith('.cmd')||name.endsWith('.cs')||name.startsWith('migration/'))entries.delete(name)
  }
  for(const p of ['migration/m9/windows.md','migration/m9/changes.md','docs/project-recovery.md'])entries.add(p)
}
for(const name of entries) {
  assert.ok(!/(?:^|\/)(?:node_modules|test|tests|ac-jobwrap-bin|target)\//.test(name))
  assert.ok(binaries.includes(name) || !name.endsWith('.exe'))
  // The historical M8 bundle does not have the separate portable launcher.
  const bytes = name==='DayDream-Native.cmd' ? Buffer.from('@echo off\nnode "%~dp0cli\\main.ts" native\nexit /b %errorlevel%\n') : read(name)
  add(name, name.endsWith('.cmd')? bytes.toString('utf8').replace(/\r?\n/g,'\r\n') : bytes)
}
// Keep instructions visible next to the launchers in Explorer.
add('README.txt',text(final?'migration/m9/windows.md':'migration/m8/windows.md').replace(/\r?\n/g,'\r\n'))
for (const [name,bytes] of files) {
  if(!/^(?:daemon|shared|cli|web)\/.+\.(?:[cm]?js|ts)$/.test(name))continue
  for (const [,spec] of bytes.toString().matchAll(
    /\b(?:from|import(?:\s*\()?|load\(|new\s+URL\s*\()\s*["'](\.{1,2}\/[^'"\r\n]+\.(?:[cm]?js|ts|json|cs))["']/g,
  )) {
    const dep = slash(relative(root,resolve(root,dirname(name),spec)))
    if(final&&/^tools\/(?:local-owner|ac-effects|ac-conpty|ac-jobwrap)\.cs$/.test(dep))continue
    assert.ok(files.has(dep),'Missing runtime import: '+name+' → '+spec)
  }
}
for(const path of ['web/index.html','web/mobile/index.html','web/xterm-vendor.js','templates/금액 계산/total.mjs'])assert.ok(files.has(path),path)

// pnpm links resolve only at package boundaries. Rebuild the dependency
// tree with ordinary files, never copying .pnpm, bin shims or workspaces.
const lock = text('pnpm-lock.yaml')
const queue = ['daemon','shared','cli','web'].map(folder=>({
  meta:JSON.parse(text(folder+'/package.json')), dir:join(root,folder,'node_modules'), prefix:'',
}))
const installed = new Map()
const inventory = []
const license = /^(?:licen[cs]e|notice|copyright|copying|unlicense)(?:$|[.-])/i
function copyPackage(dir,prefix,meta) {
  let notices = 0
  function copy(sub='') {
    for (const entry of readdirSync(join(dir,sub),{withFileTypes:true})) {
      const n=entry.name, path=sub+n
      if (/^\.|^(?:node_modules|coverage|bin|integration|benchmarks?|bench|examples?|demos?|tests?|fixtures?|spec|docs?|scripts|__tests__|__fixtures__)$/i.test(n) ||
        (n==='types'&&!sub) ||
        /^(?:tsconfig|eslint|webpack|rollup|test|example|benchmark|bench)\./i.test(n))continue
      if (entry.isDirectory()) {
        if (sub===''&&n==='src'&&['zod','ajv-formats'].includes(meta.name))continue
        assert.equal(real(join(dir,path)),join(dir,path))
        copy(path+'/')
      } else if (license.test(n)||(/\.(?:[mc]?js|json)$/.test(n)&&!/\.(?:spec|test)\./.test(n))) {
        if(license.test(n))notices++
        add(prefix+path,read(path,dir))
      }
    }
  }
  copy()
  // These two packages declare the license in their npm metadata and
  // have no standalone license file. Preserve the published attribution.
  if (!notices) {
    const basis = {'saxes':['ISC','Louis-Dominique Dubeau','node_modules/semver/LICENSE'],
      'abstract-logging':['MIT','James Sumners','node_modules/fastify/LICENSE']}[meta.name]
    assert.ok(basis && meta.license===basis[0], 'Missing notice for '+meta.name)
    const [id,author,source]=basis
    const standard = files.get(source).toString()
    const begin = standard.indexOf(id==='MIT'?'Permission is hereby granted':'Permission to use')
    assert.ok(begin>=0,source)
    add(prefix+'LICENSE.txt',id+' · '+meta.name+' '+meta.version+'\nCopyright (c) '+author+'\n\n'+standard.slice(begin))
  }
}
const pending=[]
for (const parent of queue) {
  for (const name of Object.keys({...parent.meta.dependencies,...parent.meta.peerDependencies}).sort()) {
    if (name==='@daydream/shared')continue
    assert.match(name,/^(?:@[\w.-]+\/)?[\w.-]+$/)
    const dir = real(join(parent.dir,name))
    const modules = dirname(name.startsWith('@')?dirname(dir):dir)
    assert.ok(slash(modules).includes('/node_modules/.pnpm/')&&dir===join(modules,name), 'Unexpected installation: '+name)
    const meta = JSON.parse(read('package.json',dir))
    const id = name+'@'+meta.version
    assert.equal(meta.name,name)
    assert.ok(lock.includes(id+':')||lock.includes(id+"'")||lock.includes(id+'('),'Dependency not locked: '+id)
    if(!parent.prefix)assert.equal(meta.version,parent.meta.dependencies[name])
    // A nested copy is required if two parents use different versions.
    const top='node_modules/'+name+'/'
    const prefix=installed.has(top)&&installed.get(top)!==id?parent.prefix+top:top
    if(installed.has(prefix)){
      assert.equal(installed.get(prefix),id)
      continue
    }
    installed.set(prefix,id)
    inventory.push({name,version:meta.version,license:meta.license,path:prefix})
    queue.push({dir:modules,prefix,meta})
    pending.push({dir,prefix,meta})
  }
}
for(const {dir,prefix,meta} of pending.sort((a,b)=>Number(['saxes','abstract-logging'].includes(a.meta.name))-Number(['saxes','abstract-logging'].includes(b.meta.name))))copyPackage(dir,prefix,meta)

// Ship the license files of the exact locked Rust crates, including notices
// for the compile-time crates. No registry directories enter the artifact.
const src = join(cargo,'registry','src')
const caches = readdirSync(src).filter(n=>/^index\.crates\.io-[0-9a-f]+$/.test(n))
// Cargo.lock also includes platform-specific crates not used or cached on Windows.
const selected = execFileSync(join(cargo,'bin','cargo.exe'),['tree','--locked','--offline','--workspace','--all-features','--edges','normal,build','--prefix','none','--format','{p}'],{cwd:join(root,'native'),encoding:'utf8',windowsHide:true})
const linked = new Set([...selected.matchAll(/^([\w-]+) v([\w.+-]+)/gm)].map(m=>m[1]+'-'+m[2]))
for(const block of text('native/Cargo.lock').split('[[package]]')) {
  if (!block.includes('source = "registry+'))continue
  const [,name,version] = block.match(/name = "([\w-]+)"\r?\nversion = "([\w.+-]+)"/)
  const key = name+'-'+version
  if(!linked.has(key))continue
  const dir = caches.map(c=>join(src,c,key)).find(p=>existsSync(p))
  assert.ok(dir&&real(dir)===dir,'Missing cached licenses for '+key)
  const notices = readdirSync(dir).filter(n=>license.test(n))
  assert.ok(notices.length,key)
  const prefix='third_party/rust/'+key+'/'
  for(const file of notices)add(prefix+file,read(file,dir))
  inventory.push({name,version,path:prefix})
}
if(final)releaseInputs({text,version,mobile,read,files,add,inventory})
add('third_party/runtime.json',JSON.stringify(inventory,null,2)+'\n')
const sorted=()=>[...files].sort(([a],[b])=>a<b?-1:a>b?1:0)
if(final)controller({root,dist,version,sorted,add,binaries})
add('SHA256SUMS.txt',sorted().map(([name,bytes])=>sha(bytes)+'  '+name+'\n').join(''))

// Deterministic classic ZIP, UTF-8 names, 2000-01-01, deflate, no host
// paths or extra records. Size bounds deliberately exclude ZIP64.
function zip() {
  const parts=[],central=[]
  let offset=0
  assert.ok(files.size < 65535)
  for(const [path,bytes] of sorted()){
    const name=Buffer.from(path), data=deflateRawSync(bytes)
    const head=Buffer.alloc(30)
    head.writeUInt32LE(0x04034b50)
    head.writeUInt16LE(20,4)
    head.writeUInt16LE(0x800,6)
    head.writeUInt16LE(8,8)
    head.writeUInt16LE(0x2821,12)
    head.writeUInt32LE(crc32(bytes),14)
    head.writeUInt32LE(data.length,18)
    head.writeUInt32LE(bytes.length,22)
    head.writeUInt16LE(name.length,26)
    const entry=Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50)
    entry.writeUInt16LE(20,4)
    head.copy(entry,6,4)
    entry.writeUInt32LE(offset,42)
    central.push(entry,name)
    parts.push(head,name,data)
    offset+=head.length+name.length+data.length
    assert.ok(offset<256*1024*1024)
  }
  const end=Buffer.alloc(22), directory=Buffer.concat(central)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(files.size,8)
  end.writeUInt16LE(files.size,10)
  end.writeUInt32LE(directory.length,12)
  end.writeUInt32LE(offset,16)
  return Buffer.concat([...parts,directory,end])
}
const bytes=zip()
function publish(path,body) {
  const out=join(dist,path), tmp=out+'.'+randomUUID()+'.tmp'
  if(existsSync(out))assert.ok(real(out)===out&&lstatSync(out).isFile()&&lstatSync(out).nlink===1)
  writeFileSync(tmp,body,{flag:'wx'})
  try{renameSync(tmp,out)}finally{if(existsSync(tmp))unlinkSync(tmp)}
}
publish(archive,bytes)
publish(archive+'.sha256',sha(bytes)+'  '+archive+'\n')
console.log(archive, files.size+' files',installed.size+' Node packages',sha(bytes))

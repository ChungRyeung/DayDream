import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { posix } from 'node:path'
import { API } from 'typescript/async'
import { classify, classifications, inspect } from './inspect.mjs'
import { render } from './report.mjs'

export const baseline = '746d49d157fb0a409df37ff38ba0c9ed191e698c'
const root = fileURLToPath(new URL('../../../',import.meta.url))
const parser = JSON.parse(readFileSync(new URL(import.meta.resolve('typescript/package.json')),'utf8')).version
function git(args,input) {
  return execFileSync('git',args,{cwd:root,input,windowsHide:true,maxBuffer:32*1024*1024,
    env:{...process.env,GIT_NO_LAZY_FETCH:'1',GIT_NO_REPLACE_OBJECTS:'1'}})
}

function objects() {
  const listed=git(['ls-tree','-rz','--full-tree',baseline]).toString('utf8')
  const entries=listed.split('\0').filter(Boolean).map(record=>{
    const [metadata,path]=record.split('\t')
    const [mode,type,oid]=metadata.split(' ')
    if(!/^100(644|755)$/.test(mode)||type!=='blob'||!path)throw Error('Unsupported tree entry')
    return {path,oid}
  })
  const bytes=git(['cat-file','--batch'],entries.map(r=>r.oid+'\n').join(''))
  let offset=0
  return entries.map(({path,oid})=>{
    const end=bytes.indexOf(10,offset)
    const [sha,kind,size]=bytes.toString('ascii',offset,end).split(' ')
    if(oid!==sha||kind!=='blob'||!/^\d+$/.test(size))throw Error('Invalid object header')
    const buffer=bytes.subarray(end+1,end+1+Number(size))
    offset=end+2+Number(size)
    if(bytes[offset-1]!==10)throw Error('Truncated git object')
    return {path,buffer}
  })
}

function increment(count,key){ count[key]=(count[key]??0)+1 }
export function summarize(files) {
  const kinds={}, extensions={}, refs={}, signals={}, byPath=new Map()
  const unresolved=[], sharedWithWeb=new Set()
  let parsed=0, lines=0
  for(const f of files) {
    increment(kinds,f.kind)
    increment(extensions,f.path.endsWith('.d.ts')?'.d.ts':posix.extname(f.path)||'(none)')
    if(f.parsed) {parsed++;lines+=f.lines}
    byPath.set(f.path,f)
    for(const key of Object.keys(f.signals??{})) increment(signals,key)
    for(const [kind,target,at] of f.refs??[]){
      increment(refs,kind)
      if(target===null || target.endsWith('/')) unresolved.push([f.path,at,kind,target])
      if(kind!=='type' && ['shared','daemon'].includes(f.kind) && target?.startsWith('web/') &&
        target.endsWith('.js')) sharedWithWeb.add(target)
    }
  }
  const roots=['cli/main.ts','daemon/main.ts','web/app.js','web/mobile/boot.js']
  const reach={}
  for (const start of roots){
    const seen=new Set([start])
    for (const path of seen) {
      for (const [kind,target] of byPath.get(path)?.refs??[]) {
        if (kind!=='type'&&kind!=='asset'&&byPath.has(target)) seen.add(target)
      }
    }
    reach[start]=[...seen].sort()
  }
  return {tracked:files.length,parsed,physicalLines:lines,kinds,extensions,refs,signals,
    sharedWithWeb:[...sharedWithWeb].sort(),unresolved,reach}
}

export async function collect(){
  if (parser!=='7.1.2')throw Error('Use baseline TypeScript 7.1.2')
  const blobs=objects(), paths=new Set(blobs.map(f=>f.path)), files=[]
  await using api=new API({runExternalCode:false})
  for(const {path,buffer} of blobs) {
    const kind=classify(path), row={path,kind}
    if(/\.(?:[mc]?[jt]s|[tj]sx|ps1|cs|cmd)$/.test(path) && kind!=='vendor') {
      const source=new TextDecoder('utf-8',{fatal:true}).decode(buffer)
      row.lines=source.split(/\r\n|\n|\r/).length-Number(/(?:\r|\n)$/.test(source)||!source)
      if(/\.(?:[mc]?[jt]s|[tj]sx)$/.test(path)) {
        await using lease=await api.createSourceFile(path,source)
        Object.assign(row,{parsed:true},inspect(lease.sourceFile,path,paths))
      }
    }
    files.push(row)
  }
  return {baseline,parser,classifications,summary:summarize(files),files}
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const data=await collect()
  const {files,...header}=data
  // One record per line keeps diffs and later baseline comparisons manageable.
  const json=JSON.stringify(header,null,2).slice(0,-2)+',\n  "files": [\n    '+
    files.map(row=>JSON.stringify(row)).join(',\n    ')+'\n  ]\n}\n'
  const outputs={'baseline.json':json,'README.md':render(data)}
  for(const [name,body] of Object.entries(outputs)){
    const destination=new URL(name,import.meta.url)
    if(process.argv.includes('--check')){
      if(readFileSync(destination,'utf8').replaceAll('\r\n','\n')!==body)throw Error(name+' differs from baseline')
    }else writeFileSync(destination,body)
  }
  console.log(JSON.stringify({...data.summary,reach:undefined}))
}

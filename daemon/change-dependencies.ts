import { posix } from 'node:path'
import { Problem, type Candidate } from '../shared/contracts.ts'
import type { TextFile } from './workspace.ts'

type Group=Candidate['groups'][number]
const canonical=(path:string)=>posix.normalize(path).normalize('NFC').toLowerCase()
const suffixes=['','.js','.jsx','.ts','.tsx','.mjs','.cjs','.mts','.cts','.json','.css','.scss','.vue','.svelte']
const python=(p:string)=>/\.pyi?$/i.test(p)

// Read only the sealed trees. No package resolution, execution or reads from the
// current filesystem. Resolve ambiguous extensions conservatively to every match.
function imports(files:TextFile[],known:TextFile[]) {
  const table=new Map(known.map(f=>[canonical(f.path),f.path]))
  const graph=new Map<string,Set<string>>()
  for(const {path,content} of files){
    const refs=new Set<string>()
    const add=(name:string)=>{
      const target=table.get(canonical(name))
      if(target&&target!==path)refs.add(target)
    }
    const dir=posix.dirname(path)
    if(python(path)){
      for(const [,raw,names] of content.matchAll(/^[ \t]*(?:from\s+([.\w]+)\s+import\s+|import\s+)([^\r\n#;]{1,768})/gm)){
        const lead=raw?.match(/^\.+/)?.[0].length??0
        const root=lead?posix.join(dir,'../'.repeat(lead-1)):'.'
        const mod=posix.join(root,(raw??'').slice(lead).replaceAll('.','/'))
        const include=(p:string)=>{add(p+'.py');add(p+'.pyi');add(posix.join(p,'__init__.py'))}
        if(raw)include(mod)
        for(const part of names.split(',')){
          const name=part.trim().replace(/^\(\s*/,'').split(/[\s)]/)[0]
          if(/^[\w.]+$/.test(name))include(posix.join(mod,name.replaceAll('.','/')))
        }
      }
    }else if(/\.(?:[cm]?[jt]sx?|s?css|less|vue|svelte|astro|html|jsonc?)$/i.test(path)){
      for(const [,raw] of content.matchAll(/(?:\bfrom\b|\bimport\b|\brequire(?:\.resolve)?\b|@(?:import|use|forward)\b|\burl\b|\b(?:src|href)\s*=|"(?:extends|\$ref)"\s*:)\s*\(?\s*["'](\.\.?\/[^"'\r\n?#]{1,512})/g)){
        const dest=posix.join(dir,raw)
        for(const ext of suffixes){
          add(dest+ext)
          add(posix.join(dest,'index'+ext))
        }
        if(/\.[cm]?jsx?$/i.test(dest)){
          add(dest.replace(/\.([cm]?)jsx?$/i,'.$1ts'))
          add(dest.replace(/\.jsx?$/i,'.tsx'))
        }
      }
    }
    graph.set(path,refs)
  }
  return graph
}

export function dependencies(groups:Group[],before:TextFile[],after:TextFile[],tests:string[]) {
  const previous=imports(before,before),now=imports(after,[...before,...after])
  const owners=new Map<string,Group>()
  const required=new Map<string,Set<string>>()
  for(const g of groups){
    for(const path of g.paths)owners.set(path,g)
    required.set(g.id,new Set())
    if(g.required)g.reason=g.paths.some(p=>tests.includes(p))?'검사에 지정한 테스트':'실행·설치 설정 또는 테스트 자료'
  }
  // Reach through unchanged intermediate modules. Stop at another selected
  // group because that group carries its own direct edges, including cycles.
  function connect(start:string,g:Group,edges:Map<string,Set<string>>,reason:string){
    const queue=[start],seen=new Set<string>()
    while(queue.length){
      const current=queue.pop()!
      if(seen.has(current))continue
      seen.add(current)
      for(const path of edges.get(current)??[]){
        const target=owners.get(path)
        if(!target||target===g){queue.push(path);continue}
        const ids=required.get(g.id)!
        if(!ids.has(target.id)){
          ids.add(target.id)
          ;(g.requires??=[]).push({id:target.id,reason:current+' → '+path+' · '+reason})
        }
      }
    }
  }
  const reverse=new Map<string,Set<string>>()
  for(const [file,refs] of previous)for(const path of refs){
    if(!reverse.has(path))reverse.set(path,new Set())
    reverse.get(path)!.add(file)
  }
  for(const [path,g] of owners){
    if(now.has(path))connect(path,g,now,'연결된 모듈')
    if(previous.has(path)&&!now.has(path))connect(path,g,reverse,'이전 경로를 참조하던 파일')
  }
  for(let changed=true;changed;){
    changed=false
    for(const g of groups)if(g.required){
      for(const dep of g.requires??[]){
        const target=groups.find(x=>x.id===dep.id)!
        if(!target.required){
          target.required=true
          target.reason='필수 묶음의 의존 파일 · '+dep.reason
          changed=true
        }
      }
    }
  }
  return groups
}

export function requireDependencies(groups:Group[],ids:string[]){
  const chosen=new Set(ids)
  for(const group of groups){
    if(group.required&&!chosen.has(group.id))throw new Problem(409,'DEPENDENCY_REQUIRED')
    if(chosen.has(group.id)&&group.requires?.some(edge=>!chosen.has(edge.id)))
      throw new Problem(409,'DEPENDENCY_REQUIRED')
  }
}

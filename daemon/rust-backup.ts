import { dirname,join } from 'node:path'
import { Problem } from '../shared/contracts.ts'
import { runManagedBytes } from './runner.ts'
import { executionBinary } from './rust-host.ts'

// Keep file contents and the backup location off the command line. The M6 job
// controller registers and bounds the worker before handing off any bytes.
export async function rustBackup(folder:string,id:string,hash:string,data?:string){
  const binary=executionBinary('Backup')!
  const root=process.env.SystemRoot??'C:\\Windows'
  const maxBytes=8*1024*1024
  if(/[\t\r\n]/.test(folder)||!/^[\da-f-]{36}$/.test(id)||!/^[\da-f]{64}$/.test(hash)||
      (data!==undefined&&Buffer.byteLength(data)>maxBytes))throw new Problem(409,'BACKUP_CHANGED')
  const result=await runManagedBytes(binary,[],{
    cwd:dirname(binary),env:{SystemRoot:root,WINDIR:root,PATH:join(root,'System32')},
    input:[data===undefined?'read':'create',folder,id,hash].join('\t')+'\n'+(data??''),
    timeoutMs:15_000,maxBytes,
  })
  if(result.code!==0||result.stderr.length)throw new Problem(409,result.code===35?'BACKUP_NO_SPACE':'BACKUP_CHANGED')
  return result.stdout
}

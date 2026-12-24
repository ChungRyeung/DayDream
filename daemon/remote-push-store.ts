import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import type { Store } from './store.ts'

// Use only Windows CurrentUser DPAPI and anonymous process pipes. PowerShell
// receives a fixed program. No secret or endpoint is passed as an argument.
const seal = String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$data=[Convert]::FromBase64String([Console]::In.ReadToEnd())
$scope=[System.Security.Cryptography.DataProtectionScope]::CurrentUser
if ($env:DAYDREAM_MODE -eq 'seal') {
  $result=[System.Security.Cryptography.ProtectedData]::Protect($data,$null,$scope)
} else {
  $result=[System.Security.Cryptography.ProtectedData]::Unprotect($data,$null,$scope)
}
[Console]::Out.Write([Convert]::ToBase64String($result))
`
const kind='remote-push-device-store'
export const persistentPush = () =>
  process.platform==='win32' && process.env.DAYDREAM_WEB_PUSH_PERSIST==='1'

function protect(mode:'open'|'seal',data:string) {
  if (!persistentPush() || data.length>262144 || !/^[A-Za-z0-9+/]+=*$/.test(data)) throw Error('PUSH_STORAGE')
  const system=process.env.SystemRoot??'C:\\Windows'
  const ps=join(system,'System32','WindowsPowerShell','v1.0','powershell.exe')
  try {
    return execFileSync(ps,['-NoProfile','-NonInteractive','-NoLogo','-EncodedCommand',Buffer.from(seal,'utf16le').toString('base64')],{
      env:{SystemRoot:system,WINDIR:system,DAYDREAM_MODE:mode},cwd:system,
      windowsHide:true,stdio:'pipe',input:data,timeout:5000,maxBuffer:262144,encoding:'utf8',
    }).trim()
  } catch {throw Error('PUSH_STORAGE')}
}
export function openPush(store:Store) {
  const data=store.find<string>(kind,'active')
  if (!data || !persistentPush())return
  return JSON.parse(Buffer.from(protect('open',data),'base64').toString('utf8')) as unknown
}
export function savePush(store:Store, record?:object) {
  if (!record) return store.save(kind,'active',null)
  const sealed=protect('seal',Buffer.from(JSON.stringify(record)).toString('base64'))
  store.save(kind,'active',sealed)
}

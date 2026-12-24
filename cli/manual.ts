import { clientAttempt } from '../daemon/attempt-space.ts'
import { spawn } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import { join, relative, isAbsolute } from 'node:path'
import { id, type Run } from '../shared/contracts.ts'
import { home } from '../shared/local.ts'
import type { connect } from './client.ts'

type Api = Awaited<ReturnType<typeof connect>>['api']
export type Editor = 'shell' | 'code'
type Lease = {
  external?: string[]
  writable?: string[]
  projectRevision?: number
  folder: string
  stateVersion: number
  files: string[]
  create?: string[]
  remove?: string[]
  moves?: { from: string; to: string }[]
}

// Use the owner's normal tool search path and profile folders. Never forward
// AC_*, provider credentials, shell startup options or inherited IPC handles.
export function editorEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keys = new Set([
    'systemroot',
    'windir',
    'systemdrive',
    'comspec',
    'path',
    'pathext',
    'programfiles',
    'programfiles(x86)',
    'programw6432',
    'programdata',
    'userprofile',
    'appdata',
    'localappdata',
    'homedrive',
    'homepath',
    'username',
    'userdomain',
    'tmp',
    'temp',
    'lang',
    'term',
    'no_color',
  ])
  return Object.fromEntries(Object.entries(source).filter(([key]) => keys.has(key.toLowerCase())))
}

export function validateLease(r: Run, node?: string) {
  if (
    r.team ||
    r.state !== 'waiting_handoff' ||
    (r.route?.provider !== 'manual' && r.editLease?.status !== 'editing') ||
    r.collected
  )
    throw Error('NOT_IN_HANDOFF')
  if (node !== undefined && !['single', 'manual', r.attemptId].includes(node)) throw Error('UNKNOWN_ROLE')
}

// The editor is only available for the one writable copy covered by the
// daemon's manual lease. Never open an arbitrary project, run.cwd or provider output.
export async function readLease(api: Api, r: Run, node?: string) {
  validateLease(r, node)
  const lease = await api<Lease>('/runs/' + id.parse(r.id) + '/open')
  const expected = join(clientAttempt(home,id.parse(r.attemptId),lease.folder),'handoff')
  if (
    lease.stateVersion !== r.stateVersion ||
    !isAbsolute(lease.folder) ||
    relative(expected, lease.folder) ||
    relative(expected, realpathSync.native(expected)) ||
    !lstatSync(expected).isDirectory()
  )
    throw Error('STALE_HANDOFF')
  return { ...lease, folder: expected }
}
function executable(kind: Editor) {
  const files =
    kind === 'shell'
      ? [
          join(
            process.env.SystemRoot ?? 'C:\\Windows',
            'System32',
            'WindowsPowerShell',
            'v1.0',
            'powershell.exe',
          ),
        ]
      : [
          process.env.LOCALAPPDATA &&
            join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe'),
          join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Microsoft VS Code', 'Code.exe'),
        ]
  for (const file of files) {
    try {
      if (file && isAbsolute(file) && lstatSync(file).isFile() && !relative(file, realpathSync.native(file)))
        return file
    } catch {}
  }
  throw Error(kind === 'shell' ? 'SHELL_UNAVAILABLE' : 'EDITOR_UNAVAILABLE')
}
// Only called after the PC host has resolved an active, exclusive handoff.
export async function launchOnDesktop(kind:Editor,folder:string) {
  const exe=executable(kind)
  if(!isAbsolute(folder)||relative(folder,realpathSync.native(folder))||!lstatSync(folder).isDirectory())
    throw Error('STALE_HANDOFF')
  const args=kind==='shell'?['-NoLogo','-NoProfile']:['--new-window','--disable-extensions',folder]
  await new Promise<void>((accept,reject)=>{
    const child=spawn(exe,args,{cwd:folder,detached:true,stdio:'ignore',shell:false,windowsHide:false,env:editorEnv(process.env)})
    child.once('error',()=>reject(Error('EDITOR_OPEN_FAILED')))
    child.once('spawn',()=>{child.unref();accept()})
  })
}
export async function openLease(api: Api, r: Run, kind: Editor, node?: string) {
  const exe = executable(kind)
  const { folder } = await readLease(api, r, node)
  const args =
    kind === 'shell' ? ['-NoLogo', '-NoProfile'] : ['--new-window', '--disable-extensions', '--wait', folder]
  await new Promise<void>((ok, fail) => {
    const child = spawn(exe, args, {
      cwd: folder,
      stdio: 'inherit',
      shell: false,
      env: editorEnv(process.env),
    })
    child.once('error', () => fail(Error('EDITOR_OPEN_FAILED')))
    child.once('exit', (code) => (code === 0 ? ok() : fail(Error('EDITOR_OPEN_FAILED'))))
  })
}

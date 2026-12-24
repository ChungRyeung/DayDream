import {existsSync} from 'node:fs'
import {join} from 'node:path'
import {id,Problem} from '../shared/contracts.ts'
import {home} from '../shared/local.ts'
import {secureHome} from './profile.ts'
import {Store} from './store.ts'
import {Ownership,registryPath} from './ownership.ts'
import {Writer} from './journal.ts'
import {databaseReport} from './transition.ts'

// No Engine, HTTP listeners, jobs, GC, webhook, or model adapters here.
export async function recoveryOnly(receipt?:string, keep=false, confirm?:string) {
  if(!existsSync(home))throw new Problem(503,'DATABASE_MISSING')
  secureHome(home)
  if (!receipt) return databaseReport(home,confirm)
  id.parse(receipt)
  if(!existsSync(join(registryPath,'initialized'))||!existsSync(join(registryPath,'registry.sqlite')))
    throw new Problem(503,'REGISTRY_MISSING')
  const store=new Store(home,true)
  try {
    const ownership=new Ownership(store)
    try {
      return await new Writer(store,ownership).recoverOffline(receipt,keep,confirm)
    } finally {ownership.close()}
  } finally {store.close()}
}

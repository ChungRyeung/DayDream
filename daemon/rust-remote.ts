// The remote bridge accepts public operation names and non-secret facts.
// Pairing codes, cookies, CSRF values, request bodies and messages stay here.
import {Problem} from '../shared/contracts.ts'
import {execution,executionSync,quarantined} from './rust-host.ts'

const codes:Record<string,number>={
  REMOTE_DENIED:403,REMOTE_ORIGIN_INVALID:400,REMOTE_PORT_INVALID:400,
  DEVICE_REQUIRED:401,PAIR_DECIDED:409,PAIR_NOT_CLAIMED:409,PAIR_EXPIRED:410,
  PAIR_LIMIT:429,PAIR_MISMATCH:403,PAIR_NOT_APPROVED:409,PREVIEW_BUSY:429,
  REQUEST_KEY_CONFLICT:409,REQUEST_NOT_FOUND:404,STALE_RUN:409,PLAN_CHANGED:409,
  RETRY_PREVIEW_EXPIRED:409,STALE_OBSERVATION:409,NO_CONFIRMED_FILES:409,INVALID_GROUP:409,
}
function denied(error:unknown):never{
  if(error instanceof Problem && Object.hasOwn(codes,error.message))
    throw new Problem(codes[error.message],error.message)
  throw new Problem(503,'REMOTE_UNAVAILABLE')
}
// Only an exact match for a pure set of booleans, counts and enum values
// is reusable. Never cache a credential, ticket, request or receipt.
const table=new Map<string,unknown>()
type Policy='pair'|'device'|'controls'|'command'|'receipt'|'scope'|'confirm'
export function mobileRule<T>(op:Policy,facts:object):T{
  if(quarantined())throw new Problem(503,'REMOTE_UNAVAILABLE')
  const key=op+JSON.stringify(facts)
  if(table.has(key))return table.get(key) as T
  const result=mobileNow<T>(op,facts)
  if(table.size>=256)table.delete(table.keys().next().value!)
  table.set(key,result)
  return result
}
export function mobileNow<T>(op:Policy|'bookmark'|'pending'|'restore',facts:object):T{
  try{return executionSync<T>('remote.'+op,facts)}
  catch(error){return denied(error)}
}
export async function mobile<T>(op:'retry'|'route'|'listen',facts:object):Promise<T>{
  try{return await execution<T>('remote.'+op,facts,0)}
  catch(error){return denied(error)}
}

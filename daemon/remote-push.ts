import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import type { Store } from './store.ts'
import { persistentPush, openPush, savePush } from './remote-push-store.ts'
import { resolve4 } from 'node:dns'
import { request } from 'node:https'
import { Problem } from '../shared/contracts.ts'
import { z } from '../shared/flow.ts'
import { notificationChanges, notificationView } from '../web/mobile/state.js'
import { notifyTarget, publicAddress } from './remote-notify.ts'

// Only a zero-length wake-up is sent. Never collect subscription encryption
// keys or copy run data into a push service request.
const topics=z.array(z.enum(['waiting','question','failed','recovery','complete'])).min(1).max(5)
const registration=z.strictObject({endpoint:z.string().max(2048),topics})
const saved=z.strictObject({origin:z.string(),contact:z.string(),pkcs8:z.string().max(512),
  devices:z.array(registration.extend({device:z.uuid()})).max(32)})
const change = z.union([
  z.strictObject({ disable:z.literal(true) }),
  registration.extend({publicKey:z.string().length(87),remember:z.boolean().default(false),
    topics:topics.default(['waiting','question','failed','recovery','complete'])}),
])
type View = ReturnType<typeof notificationView>
type Subscription = {
  topics:z.infer<typeof topics>
  remember:boolean
  url:URL
  prior?: View
  epoch:string
  next:number
  stop:AbortController
}
function pushURL(value:string) {
  const u=notifyTarget(value)
  if (!u || u.href!==value || u.search || !/^\/[A-Za-z0-9_\-.:/=%~]{16,}$/.test(u.pathname)) return
  if (u.hostname==='fcm.googleapis.com' && /^\/(?:fcm\/send|wp)\//.test(u.pathname)) return u
  if (u.hostname==='updates.push.services.mozilla.com' && u.pathname.startsWith('/wpush/')) return u
  if (u.hostname==='web.push.apple.com') return u
}
const encode=(obj:object)=>Buffer.from(JSON.stringify(obj)).toString('base64url')
function credentials(pkcs8?:string) {
  const contact=process.env.DAYDREAM_WEB_PUSH_CONTACT
  if (!contact || contact.length>240 || !/^mailto:[A-Za-z0-9_.+-]+@[A-Za-z0-9.-]+\.[a-zA-Z]{2,}$/.test(contact)) return
  const privateKey=pkcs8 ? createPrivateKey({key:Buffer.from(pkcs8,'base64'),format:'der',type:'pkcs8'})
    :generateKeyPairSync('ec',{namedCurve:'prime256v1'}).privateKey
  const {x,y,crv}=createPublicKey(privateKey).export({format:'jwk'})
  if(crv!=='P-256')return
  if (!x || !y) return
  const publicKey=Buffer.concat([Buffer.from([4]),Buffer.from(x,'base64url'),Buffer.from(y,'base64url')]).toString('base64url')
  return {publicKey,privateKey,contact}
}
function authorization(url:URL, key:KeyObject, publicKey:string, contact:string) {
  const input=encode({typ:'JWT',alg:'ES256'})+'.'+encode({
    aud:url.origin,sub:contact,exp:Math.floor(Date.now()/1000)+300,
  })
  const signature=sign('sha256',Buffer.from(input),{key,dsaEncoding:'ieee-p1363'}).toString('base64url')
  return 'vapid t='+input+'.'+signature+', k='+publicKey
}
export class RemotePush {
  private subscriptions=new Map<string,Subscription>()
  private keys?:ReturnType<typeof credentials>
  private timer?:ReturnType<typeof setInterval>
  private origin=''
  private store?: Store
  private read:(device:string)=>{ view:View;epoch:string }
  constructor(read:(device:string)=>{view:View;epoch:string}) {this.read=read}
  start(store?:Store,origin='') {
    this.close()
    this.store=store
    this.origin=origin
    try { this.keys=credentials() } catch { return }
    if (!this.keys) return
    if(store && origin && persistentPush()) {
      try {
        const data=openPush(store)
        if(data){
          const record=saved.parse(data)
          if(record.origin!==origin||record.contact!==this.keys.contact)throw Error()
          const restored=credentials(record.pkcs8)
          if(!restored)throw Error()
          this.keys=restored
          for(const entry of record.devices) {
            const url=pushURL(entry.endpoint)
            if(!url)continue
            try {
              const {view,epoch}=this.read(entry.device)
              this.subscriptions.set(entry.device,{url,topics:entry.topics,remember:true,prior:view,
                epoch,next:0,stop:new AbortController()})
            } catch { /* Device expired, revoked or no longer bound to this origin. */ }
          }
          if(this.subscriptions.size!==record.devices.length)this.persist()
        }
      } catch { savePush(store) }
    }
    this.timer=setInterval(()=>this.poll(),4000)
    this.timer.unref()
  }
  close(clear=false) {
    if (this.timer) clearInterval(this.timer)
    this.timer=undefined
    this.keys=undefined
    if (clear && this.store)savePush(this.store)
    this.store=undefined
    this.forget()
  }
  private persist() {
    if(!this.store || !this.keys || !this.origin)return false
    const devices=Array.from(this.subscriptions,([device,r])=>r.remember?{device,topics:r.topics,endpoint:r.url.href}:null)
      .filter(x=>!!x)
    if(!devices.length){savePush(this.store);return true}
    try {
      const pkcs8=this.keys.privateKey.export({type:'pkcs8',format:'der'}).toString('base64')
      savePush(this.store,saved.parse({origin:this.origin,contact:this.keys.contact,pkcs8,devices}))
      return true
    } catch {
      savePush(this.store)
      for(const s of this.subscriptions.values())s.remember=false
      return false
    }
  }
  forget(device?:string) {
    let changed=false
    for(const [id,s] of this.subscriptions) if (!device || device===id) {
      changed ||= s.remember
      s.stop.abort()
      this.subscriptions.delete(id)
    }
    if(changed)this.persist()
  }
  status(device:string) {
    const item=this.subscriptions.get(device)
    return {available:!!this.keys,publicKey:this.keys?.publicKey,subscribed:!!item,
      canRemember:!!this.store&&!!this.origin&&persistentPush(),remember:!!item?.remember,topics:item?.topics??[]}
  }
  configure(device:string, body:unknown) {
    const input=change.parse(body)
    if ('disable' in input) this.forget(device)
    else {
      const url=pushURL(input.endpoint)
      if (!url || !this.keys || input.publicKey!==this.keys.publicKey)
        throw new Problem(400,'PUSH_UNAVAILABLE')
      const current=this.read(device)
      if(input.remember && !this.status(device).canRemember)throw new Problem(409,'PUSH_STORAGE')
      for(const [owner,previous] of this.subscriptions)
        if(previous.url.href===url.href && owner!==device) throw new Problem(409,'PUSH_IN_USE')
      const old=this.subscriptions.get(device)
      old?.stop.abort()
      this.subscriptions.set(device,{
        url,topics:input.topics,remember:input.remember, prior:current.view, epoch:current.epoch, next:0, stop:new AbortController(),
      })
      if ((input.remember||old?.remember)&&!this.persist()) {
        this.forget(device)
        throw new Problem(409,'PUSH_STORAGE')
      }
    }
    return this.status(device)
  }
  private poll() {
    const keys=this.keys
    if(!keys) return
    for(const [device,s] of this.subscriptions) {
      try {
        const {view,epoch}=this.read(device)
        const notify=epoch===s.epoch && notificationChanges(s.prior,view).some(t=>s.topics.includes(t))
        s.prior=view
        s.epoch=epoch
        if (!notify || Date.now()<s.next) continue
        s.next=Date.now()+15000
        const req=request(s.url,{
          method:'POST', agent:false, family:4, rejectUnauthorized:true,
          signal:AbortSignal.any([s.stop.signal,AbortSignal.timeout(5000)]),
          headers:{TTL:'60','Content-Length':'0',Authorization:authorization(s.url,keys.privateKey,keys.publicKey,keys.contact)},
          lookup(host,_,cb) {
            resolve4(host,(err,ips)=>{
              if(err || !ips.length || !ips.every(publicAddress)) return cb(Error('PUSH_DENIED'),'',4)
              cb(null,ips[0],4)
            })
          },
        },response=>{
          const code=response.statusCode??0
          response.destroy()
          if(this.subscriptions.get(device)!==s)return
          if([404,410].includes(code))this.forget(device)
          else if(code===429 || code>=500)s.next=Date.now()+300000
        })
        req.on('error',()=>{})
        req.end()
      } catch { this.forget(device) }
    }
  }
}

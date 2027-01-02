// The worker accepts data, never CLI arguments or a daemon credential.
const MAX=4*1024*1024
const invalid=():never=>{throw Error('RULE_CONTRACT')}
export function encodeRule(op:string,input:unknown){
  let buf=Buffer.allocUnsafe(1024),at=4,budget=250_000
  function space(n:number){
    if(n<0||at+n>MAX+4)invalid()
    if(at+n>buf.length){
      const bigger=Buffer.allocUnsafe(Math.min(MAX+4,Math.max(at+n,buf.length*2)))
      buf.copy(bigger,0,0,at);buf=bigger
    }
  }
  const size=(n:number)=>{space(4);at=buf.writeUInt32LE(n,at)}
  function string(s:string){
    if(s.length>MAX||!s.isWellFormed())invalid()
    const n=Buffer.byteLength(s)
    size(n);space(n)
    at+=buf.write(s,at,n)
  }
  function write(v:unknown,depth:number){
    if(depth>48||--budget<0)invalid()
    space(1)
    if(v==null){buf[at++]=0;return}
    if(typeof v==='boolean'){buf[at++]=v?2:1;return}
    if(typeof v==='string'){buf[at++]=4;string(v);return}
    if(typeof v==='number'&&Number.isSafeInteger(v)){
      buf[at++]=3;space(8);at=buf.writeBigInt64LE(BigInt(v),at);return
    }
    if(Array.isArray(v)){
      buf[at++]=5;size(v.length)
      for(const item of v)write(item,depth+1)
      return
    }
    if(typeof v!=='object'||![Object.prototype,null].includes(Object.getPrototypeOf(v)))return invalid()
    const fields=Object.entries(v).filter(([,value])=>value!==undefined)
    buf[at++]=6;size(fields.length)
    for(const [key,val] of fields){string(key);write(val,depth+1)}
  }
  write([op,input],0);buf.writeUInt32LE(at-4)
  return buf.subarray(0,at)
}
const utf8=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})
export function decodeRule(buf:Buffer):unknown{
  let at=0,budget=250_000
  const size=()=>{const n=buf.readUInt32LE(at);at+=4;return n}
  const string=()=>{
    const n=size()
    if(at+n>buf.length)invalid()
    return utf8.decode(buf.subarray(at,at+=n))
  }
  function read(depth:number):unknown{
    if(depth>48||--budget<0)invalid()
    switch(buf[at++]){
      case 0:return null
      case 1:return false
      case 2:return true
      case 3:{
        const n=Number(buf.readBigInt64LE(at));at+=8
        return Number.isSafeInteger(n)?n:invalid()
      }
      case 4:return string()
      case 5:{
        const n=size()
        if(n>budget)invalid()
        return Array.from({length:n},()=>read(depth+1))
      }
      case 6:{
        const n=size(),out={}
        if(n>budget)invalid()
        for(let i=0;i<n;i++){
          const key=string()
          if(Object.hasOwn(out,key))invalid()
          Object.defineProperty(out,key,{value:read(depth+1),writable:true,enumerable:true,configurable:true})
        }
        return out
      }
      default:return invalid()
    }
  }
  const result=read(0)
  if(at!==buf.length)invalid()
  return result
}

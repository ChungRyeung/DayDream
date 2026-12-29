import {NativeWire} from '../../daemon/native-pipe.ts'
import {formFrame} from '../../daemon/native-panel.ts'
import {NativeDesktop} from '../../daemon/native-desktop.ts'
const wire=new NativeWire()
const node={id:'plan',name:'계획',provider:'fixture',state:'running',x:0,y:0,attempt:'attempt',parent:''}
const graph=wire.graph({nodes:[node],title:'M4',runId:'offline',edges:[]})
const bind=wire.bind(0,{node:0,cols:80,rows:24,session:'one',call:'local',through:1})
const data=wire.page(0,{after:0,cursor:1,state:'running',more:false,skipped:false,data:Buffer.from('local M4').toString('base64')})
const desktop=new NativeDesktop({}, {}, async()=>{throw Error('offline')})
const panel=await desktop.panel('canvas.home',{})
const first='RESET\t1\n'+graph+wire.select(0)+bind+data+formFrame(1,{title:'M4',text:'Offline',actions:[]})
process.stdout.write(first.trimEnd()+'|'+formFrame(2,panel)+desktop.visual(2,panel,'canvas.home'))

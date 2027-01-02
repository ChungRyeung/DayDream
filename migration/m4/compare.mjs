// Compare the graphs seen in the native draft with the PC web constructor.
// No profile, local daemon, shell or model is needed.
import assert from 'node:assert/strict'
import {NativeDesktop} from '../../daemon/native-desktop.ts'
import {formFrame,unpack} from '../../daemon/native-panel.ts'
import {template} from '../../web/graph.js'
import {swarmTemplate} from '../../web/swarm-builder.js'

const desk=new NativeDesktop({}, {}, async()=>assert.fail('unexpected API'))
const root=await desk.panel('canvas.new',{})
const variants=root.fields.find(f=>f.key==='template').choices
const input={dir:'C:\\Sample',goal:'두 수의 합',files:['math.ts'],tests:['math.test.ts']}
let n=0
for(const {value:key} of variants){
 const expected=['swarm','nested'].includes(key)?swarmTemplate(input,key==='nested'):template(key,input)
 const form=await desk.panel('canvas.create',{...input,template:key,files:input.files.join('\n'),tests:input.tests.join('\n')})
 formFrame(++n,form)
 assert.deepEqual(desk.canvas.view()?.graph??{...expected,nodes:[],edges:[]},expected,key)
 const tokens=desk.visual(n,form,'canvas.create').trimEnd().split('\t')
 assert.equal(Number(tokens[4]),expected.nodes.length,key)
 assert.equal(Number(tokens[5]),expected.edges.length,key)
 let pos=6
 for(const row of expected.nodes){
   assert.equal(Number(tokens[pos]),Math.round(row.x))
   assert.equal(Number(tokens[pos+1]),Math.round(row.y))
   assert.equal(unpack(tokens[pos+3]),row.label)
   pos+=7
 }
 for(const edge of expected.edges){
   assert.equal(expected.nodes[Number(tokens[pos++])].id,edge.from.split('.')[0])
   assert.equal(expected.nodes[Number(tokens[pos++])].id,edge.to.split('.')[0])
 }
 assert.equal(tokens.length,pos)
}
console.log(n+' template and swarm graph projections match')

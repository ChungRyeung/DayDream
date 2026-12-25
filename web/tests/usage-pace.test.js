import assert from 'node:assert/strict'
import test from 'node:test'
import { pacePlots, paceSeries } from '../usage-pace.js'

const hour=3600000
const start=+new Date(2026,4,20,12,0,0)
const reset=start+5*hour
const now=start+4*hour
const quota=percent=>({window:300,percent,reset})
const row=(at,percent,props={})=>({provider:'codex',at,limits:[quota(percent)],...props})

test('5H follows the provider plan across models and merges history at actual observation times',()=>{
  const rows=[
    row(start,60,{model:'a',observed:start+3*hour,limitHistory:[
      {at:start+2*hour,limits:[quota(41)]},
      {at:start+hour,limits:[quota(0)]},
      {at:start+3*hour,limits:[quota(59)]}
    ]}),
    row(start+2*hour,41,{model:'b'}),
    row(start+hour,40,{provider:'claude'}),
    row(now+1,98),
    row(now,99,{state:'unsent'})
  ]
  const series=paceSeries(rows,300,now)
  assert.deepEqual(series.map(s=>s.provider),['codex','claude'])
  assert.deepEqual(series[0].points.map(p=>[p.x,p.y,p.value]),[[20,100,0],[40,59,41],[60,40,60]])
  assert.equal(series[1].points.length,1)
  assert.equal((pacePlots(rows,now).match(/<polyline/g)??[]).length,1)
})

test('a new reset ends the trace, expired and incomplete frames never fabricate a quota',()=>{
  const rows=[
    row(start+hour,85),
    row(start+2*hour,1,{limits:[{...quota(1),reset:reset+hour}]}),
    row(now,2)
  ]
  assert.deepEqual(paceSeries(rows,300,now)[0].points.map(p=>p.value),[2])
  assert.deepEqual(paceSeries(rows,300,reset),[])
  const limits=[quota(undefined),quota(-2),quota(101),{...quota(9),reset:null},{...quota(49),retry:true},{...quota(undefined),reached:true}]
  const empty=pacePlots([row(start-1,3),row(now,1,{limits})],now)
  assert.equal((empty.match(/class="ud-pace-empty"/g)??[]).length,2)
  assert.doesNotMatch(empty,/data-ud-curve=|NaN|Infinity|<polyline/)
  assert.equal((empty.match(/data-ud-pace-guide/g)??[]).length,2)
})

test('weekly lanes include the two partial calendar days and retain a full seven-day pace',()=>{
  const span=7*24*hour
  const rows=[{provider:'claude',at:start+span/2,limits:[{window:10080,reset:start+span,percent:74}]}]
  const [s]=paceSeries(rows,10080,start+span-1)
  assert.deepEqual([s.left,s.right,s.points[0].elapsed,s.points[0].x,s.points[0].y],[6.25,93.75,50,50,26])
  const html=pacePlots(rows,start+span-1)
  assert.match(html,/>8D</)
  assert.match(html,/cx="50%" cy="26%"/)
  assert.match(html,/aria-pressed="false"/)
  assert.doesNotMatch(html,/<polyline/)
})

test('no raw row contents, unsanitized provider names, remote assets or inline styles in markup',()=>{
  const rows=[row(now,12.5,{provider:'unknown"><img src=bad>',model:'private-model',runId:'private-run',role:'private-role'})]
  const html=pacePlots(rows,now)
  assert.match(html,/12.5%/)
  assert.doesNotMatch(html,/private-|<img|https?:|style=|<script/i)
})

test('large runs retain true first and last measurements and short-lived extremes',()=>{
  const history=Array.from({length:2500},(_,i)=>({at:start+i,limits:[quota(i===113?97:44)]}))
  const html=pacePlots([row(now,55,{limitHistory:history})],now)
  const kept=JSON.parse(html.match(/data-ud-values="([^"]+)"/)[1])
  assert.ok(kept.length<=960)
  assert.deepEqual(kept[0],[start,44])
  assert.deepEqual(kept.at(-1),[now,55])
  assert.ok(kept.some(([,value])=>value===97))
})

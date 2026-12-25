import { e } from './ui.js'
import { providerColor, providerName } from './usage-math.js'

const day = 86400000
const pct = n => Number(n.toFixed(1)) + '%'
const pos = n => +n.toFixed(3)
const clamp = (x, low, high) => Math.min(high, Math.max(low, x))
const two = n => String(n).padStart(2,'0')
const date = stamp => {
  const d = new Date(stamp)
  return `${d.getMonth()+1}/${d.getDate()} ${two(d.getHours())}:${two(d.getMinutes())}`
}
const shortNames = { codex:'Codex', claude:'Claude', gemini:'Gemini', antigravity:'Ag',
  'openai-api':'OpenAI', 'anthropic-api':'Anth.', 'gemini-api':'G API', 'xai-api':'xAI' }
const badgeName = id => Object.hasOwn(shortNames,id) ? shortNames[id] : providerName(id).slice(0,7)
const validTime = n => Number.isSafeInteger(n) && n>=0 && n<=8.64e15
const pointAt = (s,at,value) => {
  const elapsed = 100 * (at-s.start) / (s.reset-s.start)
  return { at, value, elapsed, x:s.left+(s.right-s.left)*elapsed/100, y:100-value }
}

// Source timestamps are absolute. Calendar lanes start at the local midnight
// before each weekly window, so two clients need not share the same origin.
function span(minutes, reset) {
  const start = reset-minutes*60000
  if(minutes===300)return {start,reset,left:0,right:100}
  const d = new Date(start)
  const offset = (d.getHours()*3600000+d.getMinutes()*60000+d.getSeconds()*1000+d.getMilliseconds())/day
  return {start,reset,left:offset*12.5,right:(offset+7)*12.5}
}

// Never create an origin, extrapolate to "now" or join observations across
// reset boundaries. A late duplicate status frame replaces the same instant.
export function paceSeries(rows, minutes, asOf) {
  const byProvider = new Map()
  for(const row of rows) {
    if(!row.provider || row.state==='unsent')continue
    for(const sample of [...(row.limitHistory??[]),{at:row.observed??row.at,limits:row.limits}]) {
      if(!validTime(sample.at) || sample.at>asOf)continue
      for(const q of sample.limits??[]) {
        if(q.window!==minutes || q.retry || !validTime(q.reset))continue
        if(!byProvider.has(row.provider))byProvider.set(row.provider,[])
        byProvider.get(row.provider).push({at:sample.at,reset:q.reset,value:q.percent})
      }
    }
  }
  const out=[]
  for(const [provider, observations] of byProvider) {
    observations.sort((a,b)=>a.at-b.at)
    const reset=observations.at(-1).reset
    if(reset<=asOf)continue
    const meta=span(minutes,reset)
    const times=new Map()
    for(const {at,reset:until,value} of observations) {
      if(until!==reset){times.clear();continue}
      if(at<meta.start||!Number.isFinite(value)||value<0||value>100)continue
      times.set(at,value)
    }
    if(!times.size)continue
    const points=[...times].map(([at,value])=>pointAt(meta,at,value))
    out.push({...meta,provider,points})
  }
  return out.sort((a,b)=>b.points.at(-1).at-a.points.at(-1).at || a.provider.localeCompare(b.provider))
}

// Use actual measurements at both extremes of a bucket to keep the plot
// responsive for long sessions. The first and most recent points stay exact.
function samples(points) {
  if(points.length<=960)return points
  const result=[points[0]]
  const size=Math.ceil((points.length-2)/478)
  for(let i=1;i<points.length-1;i+=size) {
    const end=Math.min(i+size,points.length-1)
    let low=i, high=i
    for(let j=i+1;j<end;j++) {
      if(points[j].value<points[low].value)low=j
      if(points[j].value>points[high].value)high=j
    }
    result.push(points[Math.min(low,high)])
    if(low!==high)result.push(points[Math.max(low,high)])
  }
  result.push(points.at(-1))
  return result
}

function badgeLane(p, slots) {
  const left=p.x>70
  const x=clamp(p.x+(left?-12:12),0,100)
  const lanes=Array.from({length:9},(_,i)=>clamp(p.y+(i%2?1:-1)*Math.ceil(i/2)*13,1,99))
  const y=lanes.find(y=>slots.every(other=>Math.abs(other.x-x)>25 || Math.abs(other.y-y)>=12))??p.y
  slots.push({x,y})
  return {y,left}
}

function trace(s, slots) {
  const points=samples(s.points)
  const color=e(providerColor(s.provider)), name=providerName(s.provider)
  const p=points.at(-1), x=pos(p.x), y=pos(p.y)
  const line=points.map(a=>pos(a.x*10)+','+pos(a.y*10)).join(' ')
  const path=points.length<2?'':`<svg width="100%" height="100%" viewBox="0 0 1000 1000" preserveAspectRatio="none" overflow="visible">
    <polygon points="${pos(points[0].x*10)},1000 ${line} ${pos(p.x*10)},1000" fill="${color}" class="ud-pace-wash"/>
    <polyline vector-effect="non-scaling-stroke" class="ud-pace-stroke" points="${line}" stroke="${color}" fill="none"/>
  </svg>`
  const side=badgeLane(p,slots)
  const text=badgeName(s.provider), width=Math.max(28,text.length*7+13)
  const badgeX=side.left?-width-9:9
  const title=`${name} · 사용률 ${pct(p.value)} · ${date(p.at)} 관측 · ${date(s.reset)} 초기화 예정`
  // Only the numerical quota samples and provider IDs reach this view.
  const data=JSON.stringify(points.map(a=>[a.at,a.value]))
  return `<g data-ud-curve="${e(s.provider)}" data-ud-reset="${s.reset}" data-ud-values="${data}">
    ${path}
    <line x1="${x}%" y1="${y}%" x2="${x}%" y2="${pos(side.y)}%" stroke="${color}" stroke-opacity=".48"/>
    <circle cx="${x}%" cy="${y}%" r="4" fill="${color}" class="ud-pace-end"/>
    <svg x="${x}%" y="${pos(side.y)}%" width="1" height="1" overflow="visible">
      <g class="ud-pace-badge" tabindex="0" role="button" aria-pressed="false" aria-label="${e(title)}" transform="translate(${badgeX} -9)">
        <rect width="${width}" height="18" rx="4" fill="${color}"/>
        <text x="${width/2}" y="12.5" text-anchor="middle">${e(text)}</text>
      </g>
    </svg>
  </g>`
}

function chart(rows, minutes, asOf, fallback) {
  const weekly=minutes!==300, series=paceSeries(rows,minutes,asOf)
  if(!series.length&&fallback){
    const plot=fallback(minutes)
    if(plot)return plot
  }
  const caption=weekly?'주간':'5시간'
  const nominal=series[0]??{left:weekly?6.25:0,right:weekly?93.75:100}
  const start=pos(nominal.left), end=pos(nominal.right)
  const ticks=weekly?Array.from({length:8},(_,i)=>[6.25+i*12.5,(i+1)+'D']):[[0,'0%'],[50,'50%'],[100,'100%']]
  const slots=[]
  const title=weekly?'시작일 자정 기준 · 사용률':'기간 경과율 · 사용률'
  const paths=series.map(s=>trace(s,slots)).reverse().join('')
  const info=series.length===0?'사용률과 초기화 시각이 함께 보고되면 표시됩니다.':
    series.every(s=>s.points.length===1)?'관측값이 한 건이면 점만 표시합니다.':'점을 선택해 고정 · ← → 로 이전과 다음 관측값 보기'
  return `<section class="ud-pace" data-ud-window="${minutes}">
    <div class="ud-pace-head"><h3>${caption} <span>${weekly?'7D':'5H'}</span></h3><small>${title}</small></div>
    <div class="ud-pace-field">
      <svg class="ud-pace-svg" width="100%" height="100%" overflow="visible" role="group" aria-label="${caption} 한도 사용률 추이">
        <g aria-hidden="true" class="ud-pace-grid">
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" width="100%" height="100%">
            <polygon data-ud-hot points="0,0 ${end},0 ${start},100 0,100"/>
          </svg>
          ${[0,50,100].map(y=>`<line x1="0" y1="${y}%" x2="100%" y2="${y}%"/><text x="-9" y="${y}%" dy="4" text-anchor="end">${100-y}</text>`).join('')}
          ${ticks.map(([x,t],i)=>`<line x1="${x}%" y1="0%" x2="${x}%" y2="100%" class="ud-pace-v"/>
            <text x="${x}%" y="100%" dy="22" text-anchor="${weekly||i===1?'middle':i===0?'start':'end'}">${t}</text>`).join('')}
          <line data-ud-pace-guide x1="${start}%" x2="${end}%" y1="100%" y2="0%" data-ud-origin="${start}" data-ud-end="${end}"/>
        </g>
        ${paths}
        <g class="ud-pace-probe" aria-hidden="true" visibility="hidden">
          <line y1="0" y2="100%"/>
          <circle r="5"/>
        </g>
      </svg>
      ${series.length?'':'<div class="ud-pace-empty">현재 구간의 한도 기록 없음</div>'}
      <div class="ud-pace-tip" role="status" hidden></div>
    </div>
    <div class="ud-pace-foot"><span>균등 사용선</span><small>${info}</small></div>
  </section>`
}

export function pacePlots(rows,asOf=Date.now(),fallback) {
  return `<div class="ud-plots">${chart(rows,300,asOf,fallback)}${chart(rows,10080,asOf,fallback)}</div>`
}


function guide(chart, series) {
  const line=chart.querySelector('[data-ud-pace-guide]')
  const from=series?pos(series.left):line.dataset.udOrigin
  const to=series?pos(series.right):line.dataset.udEnd
  line.setAttribute('x1',from+'%')
  line.setAttribute('x2',to+'%')
  chart.querySelector('[data-ud-hot]').setAttribute('points',`0,0 ${to},0 ${from},100 0,100`)
}

function tooltip(chart, s, p, pinned) {
  const field=chart.querySelector('.ud-pace-field'), tip=field.querySelector('.ud-pace-tip')
  const x=pos(p.x)+'%', y=pos(p.y)+'%'
  const probe=field.querySelector('.ud-pace-probe')
  probe.querySelector('line').setAttribute('x1',x)
  probe.querySelector('line').setAttribute('x2',x)
  const dot=probe.querySelector('circle')
  dot.setAttribute('cx',x)
  dot.setAttribute('cy',y)
  dot.setAttribute('fill',providerColor(s.provider))
  probe.setAttribute('visibility','visible')
  const deviation=+(p.value-p.elapsed).toFixed(1)
  const title=`${providerName(s.provider)} · ${pct(p.value)} (${deviation>0?'+':''}${deviation}%p)`
  tip.innerHTML=`<strong>${e(title)}${pinned?' · 고정':''}</strong>
    <span>${date(p.at)} 관측 · ${pct(p.elapsed)} 경과</span><span>${date(s.reset)} 초기화 예정</span>`
  tip.hidden=false
  const x0=field.clientWidth*p.x/100, y0=field.clientHeight*p.y/100
  tip.style.left=clamp(x0-tip.offsetWidth/2,0,field.clientWidth-tip.offsetWidth)+'px'
  tip.style.top=(y0<tip.offsetHeight+12?y0+12:y0-tip.offsetHeight-12)+'px'
}

export function bindPace(root) {
  const events=new AbortController(), parsed=new WeakMap()
  const listen=(type,fn)=>root.addEventListener(type,fn,{signal:events.signal})
  let active, pin

  function read(curve) {
    if(!parsed.has(curve)) {
      const chart=curve.closest('.ud-pace')
      const bounds=span(+chart.dataset.udWindow,+curve.dataset.udReset)
      const points=JSON.parse(curve.dataset.udValues).map(([at,value])=>pointAt(bounds,at,value))
      parsed.set(curve,{...bounds,curve,chart,points,provider:curve.dataset.udCurve})
    }
    return parsed.get(curve)
  }
  function paint(selection) {
    active=selection
    for(const chart of root.querySelectorAll('.ud-pace')) {
      let match
      for(const curve of chart.querySelectorAll('[data-ud-curve]')) {
        const current=curve.dataset.udCurve===active?.provider
        if(current)match=read(curve)
        curve.classList.toggle('ud-pace-dim',!!active&&!current)
        curve.classList.toggle('ud-pace-active',current)
        curve.querySelector('.ud-pace-badge').setAttribute('aria-pressed',String(pin?.curve===curve))
      }
      guide(chart,match)
      if(match && (!active.curve || active.curve===match.curve)) {
        tooltip(chart,match,active.point??match.points.at(-1),!!pin)
      } else {
        chart.querySelector('.ud-pace-probe').setAttribute('visibility','hidden')
        chart.querySelector('.ud-pace-tip').hidden=true
      }
    }
  }
  const latest=curve=>{
    const {provider,points}=read(curve)
    return {curve,provider,point:points.at(-1)}
  }
  function locate(ev) {
    const field=ev.target.closest('.ud-pace-field')
    if(!field)return
    const direct=ev.target.closest('.ud-pace-badge,.ud-pace-end')
    if(direct)return latest(direct.closest('[data-ud-curve]'))
    const box=field.getBoundingClientRect()
    let found, best=Infinity
    for(const curve of field.querySelectorAll('[data-ud-curve]')) {
      const {provider,points}=read(curve)
      for(const point of points) {
        const dx=ev.clientX-box.left-box.width*point.x/100
        const dy=ev.clientY-box.top-box.height*point.y/100
        const distance=dx*dx+dy*dy
        if(distance<best){best=distance;found={curve,provider,point}}
      }
    }
    return found
  }
  function preview(next) {
    if(pin&&!root.contains(pin.curve))pin=undefined
    if(pin || (active?.point===next?.point&&active?.provider===next?.provider))return
    paint(next)
  }
  function toggle(next) {
    pin=(pin?.point===next.point)?undefined:next
    paint(pin)
  }
  listen('pointermove',ev=>{
    if(ev.target.closest('.ud-pace-field'))preview(locate(ev))
  })
  listen('pointerover',ev=>{
    const row=ev.target.closest('[data-ud-provider]')
    if(row)preview({provider:row.dataset.udProvider})
  })
  listen('focusin',ev=>{
    const row=ev.target.closest('[data-ud-provider]')
    const curve=ev.target.closest('[data-ud-curve]')
    if(curve)preview(latest(curve))
    else if(row)preview({provider:row.dataset.udProvider})
  })
  for(const type of ['pointerout','focusout'])listen(type,ev=>{
    const box=ev.target.closest('.ud-pace-field,[data-ud-provider]')
    if(box&&!box.contains(ev.relatedTarget))preview()
  })
  listen('click',ev=>{
    const next=locate(ev)
    if(next) {
      next.curve.querySelector('.ud-pace-badge').focus({preventScroll:true})
      toggle(next)
    }
    else if(pin){pin=undefined;paint()}
  })
  listen('keydown',ev=>{
    if(ev.key==='Escape'&&(active||pin)) {
      ev.preventDefault()
      ev.preventDefault()
      ev.stopPropagation()
      pin=undefined
      paint()
      return
    }
    const curve=ev.target.closest('[data-ud-curve]')
    if(!curve)return
    const current=active?.curve===curve?active:latest(curve)
    if(ev.key==='Enter'||ev.key===' ') {
      ev.preventDefault()
      toggle(current)
    } else if(['ArrowLeft','ArrowRight','Home','End'].includes(ev.key)) {
      ev.preventDefault()
      const points=read(curve).points
      const i=points.indexOf(current.point)+(ev.key==='ArrowLeft'?-1:1)
      const point=ev.key==='Home'?points[0]:ev.key==='End'?points.at(-1):points[clamp(i,0,points.length-1)]
      const next={...current,point}
      if(pin)pin=next
      paint(next)
    }
  })
  const observer=new ResizeObserver(()=>{if(active)paint(active)})
  for(const field of root.querySelectorAll('.ud-pace-field'))observer.observe(field)
  return ()=>{events.abort();observer.disconnect();pin=undefined;paint()}
}

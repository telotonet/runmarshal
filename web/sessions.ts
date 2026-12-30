/// <reference lib="dom" />
import { button, el } from './parts.ts'
import { branches } from './outside.ts'
import { current, requestPage } from './peers.ts'
import type { Outside, Snapshot } from '../src/external.ts'

const states = {busy:'Working',idle:'Turn complete',stale:'No recent signal',unknown:'Unknown',failed:'Failed'}
const tools:Record<string,string> = {commandExecution:'Command',fileChange:'File change',mcpToolCall:'MCP call',webSearch:'Web search',collabAgentToolCall:'Delegation',imageView:'Image view'}
const clock = (ms:number)=>new Date(ms).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',second:'2-digit'})
export function groupsOf(rows:Outside[], mode:string, source:string) {
  return branches(rows.filter(r=>!source || r.source===source),'').filter(g=>{
    const busy = g.some(x=>x.row.state==='busy')
    if (mode==='Active') return busy
    if (mode==='Failed') return g.some(x=>x.row.state==='failed')
    return !busy
  })
}

export function mountSessions(root:HTMLElement, all:()=>void) {
  const section=el('section','sessions')
  const status=el('span','ss-time','Reading local sessions…')
  const list=el('div','ss-list'), tabs=el('div','ss-tabs'), source=el('select')
  source.ariaLabel='Filter by client'
  const heading=el('div','ss-head',el('h2','','Agent sessions'),status,button('All sessions ↗','ss-more',all))
  const footer=el('div','ss-info')
  section.append(heading,el('div','ss-toolbar',tabs,source),list,footer)
  let snap:Snapshot|undefined, mode='Active', shown=6, last=0, failed=false, stopped=true
  let pending:AbortController|undefined, timer:number|undefined
  const selected = new Set<string>()
  const history=el('dialog','ss-history')
  history.ariaLabel='Project activity'
  document.body.append(history)
  let sequence=0
  async function timeline(r:Outside) {
    const turn=++sequence
    const rows=el('div','','Reading history…')
    history.replaceChildren(el('div','ss-history-head',el('h2','',r.project),button('Close','',()=>history.close())),rows)
    history.showModal()
    try {
      const res=await requestPage(current,'/api/registry',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({op:'timeline',folder:r.folderId})})
      if(!res.ok) throw Error()
      const {observe,events}=await res.json()
      if(turn!==sequence)return
      rows.replaceChildren(el('p','',observe?'Observed changes in this folder · latest 80 signals':'Recording is off. Turn it on in Registry → Autopilot.'))
      if(observe && !events.length)rows.append(el('p','','No saved signals yet. Local activity is checked once a minute.'))
      for(const e of events) {
        const time=new Date(e.at).toLocaleString('en-GB',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})
        rows.append(el('div','ss-event',el('time','',time),el('div','',el('strong','',[e.source,e.model].filter(Boolean).join(' · ')),
          el('p','',[e.state,e.tool,e.status].filter(Boolean).join(' · ')),el('code','',e.session))))
      }
    } catch {rows.textContent='Could not read project history.'}
  }
  function draw(){
    const rows=snap?.sessions ?? []
    const sources=[...new Set(rows.map(r=>r.source).filter((s):s is string=>!!s))]
    const previous=source.value
    source.replaceChildren(new Option('All clients',''),...sources.map(s=>new Option(s,s)))
    if(sources.includes(previous)) source.value=previous
    const here=rows.filter(r=>!source.value || r.source===source.value)
    const busy=here.filter(r=>r.state==='busy').length
    const groups=groupsOf(rows,mode,source.value)
    const names=['Active','Recent','Failed']
    tabs.replaceChildren(...names.map(name=>{
      const count=name==='Active'?busy:name==='Failed'?here.filter(r=>r.state==='failed').length:groupsOf(rows,name,source.value).flat().length
      const tab=button(name+' '+count,'',()=>{mode=name;shown=6;draw()})
      tab.setAttribute('aria-pressed',String(name===mode))
      return tab
    }))
    status.textContent=failed ? (last?'Disconnected · last read '+clock(last):'Connection unavailable') :
      (snap?.issues?.length?'Unavailable: '+snap.issues.join(', ')+' · ':'')+'Checked '+clock(last)
    section.classList.toggle('ss-off',failed)
    list.replaceChildren()
    for (const group of groups.slice(0,shown)) {
      const tree=el('div','ss-tree')
      for(const {row:r,depth} of group){
        const title=r.title || r.project || r.agent || r.source || 'Session'
        const sub=[r.source,r.project!==title && r.project,r.agent,r.model].filter(Boolean).join('  ·  ')
        const tool=r.tool && (Object.hasOwn(tools,r.tool)?tools[r.tool]:r.tool)
        const time=el('time','',clock(r.updated))
        time.title=new Date(r.updated).toLocaleString()
        const details=el('details','ss-session')
        details.open=selected.has(r.id)
        details.ontoggle=()=>{if(details.isConnected){if(details.open)selected.add(r.id);else selected.delete(r.id)}}
        const state=el('span','ss-state',failed?'Last seen':states[r.state])
        state.dataset.state=failed?'unknown':r.state
        const name=el('strong','',(depth?'↳ ':'')+title)
        name.style.paddingInlineStart=Math.min(4,depth)*12+'px'
        const summary=el('summary','',state,el('div','',name,el('small','',sub)),el('span','ss-tool',[tool,r.status].filter(Boolean).join(' · ')),time)
        details.append(summary,el('div','ss-meta',el('b','',title),el('p','',sub),el('p','','Last signal · '+time.title),
          el('code','',r.id),r.parent && el('p','','Parent · '+r.parent),tool && el('p','','Last tool · '+tool)))
        if(r.folderId) details.append(button('Project history','ss-more',()=>timeline(r)))
        tree.append(details)
      }
      list.append(tree)
    }
    if (!groups.length) list.append(el('p','ss-empty',failed?'Waiting for a fresh snapshot.':mode==='Active'?'No sessions reporting activity.':mode==='Failed'?'No reported failures.':'No recent sessions.'))
    if(groups.length>shown) list.append(button('Show more','ss-more',()=>{shown+=10;draw()}))
    const children=here.filter(r=>r.parent).length
    footer.textContent='Read-only · '+here.length+(here.length===1?' session':' sessions')+' · '+children+(children===1?' subagent':' subagents')+(snap?.limited?' · Partial results':'')
  }
  source.onchange=()=>{shown=6;draw()}
  async function refresh(){
    if(stopped || pending || document.hidden || root.hidden) return
    const controller=new AbortController()
    pending=controller
    try {
      const res=await requestPage(current,'/api/external',{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(6000)])})
      if(!res.ok) throw Error()
      const next:Snapshot=await res.json()
      if(!Array.isArray(next.sessions)||next.error) throw Error()
      if(controller.signal.aborted) return
      const changed=failed || JSON.stringify(next)!==JSON.stringify(snap)
      snap=next
      last=Date.now()
      failed=false
      if(changed) draw()
      else status.textContent=status.textContent!.replace(/\d\d:\d\d:\d\d$/,clock(last))
    }catch{
      if(!controller.signal.aborted){failed=true;draw()}
    }finally{
      if(pending===controller){
        pending=undefined
        timer=window.setTimeout(refresh,failed?15000:5000)
      }
    }
  }
  function pause(){
    clearTimeout(timer)
    pending?.abort()
    pending=undefined
  }
  function visible(on:boolean){
    stopped=!on
    pause()
    if(on) void refresh()
  }
  document.addEventListener('visibilitychange',()=>{if(document.hidden)pause();else if(!stopped)visible(true)})
  return {section,visible}
}

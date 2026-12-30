/// <reference lib="dom" />
import { el, button } from './parts.ts'
import type { Binding, Item, defaults } from '../src/registry.ts'

type Api = (path:string,method?:string,body?:unknown)=>Promise<any>
type Snapshot = {
  rows:Item[],bindings:Record<string,Binding>,crews:string[],demo?:boolean,policy:typeof defaults,
  stats:{agent:string,runs:number,done:number,tokens:number,usd:number}[],
  signals:{at:number,id:string,state:string,project?:string,source?:string}[]
}
const label = (name:string,input:HTMLElement) => el('label','',name,input)
function field(text='',hint='') {
  const box = el('input')
  box.value=text
  box.placeholder=hint
  return box
}
function select(names:string[],current='',labels:string[]=[]) {
  const box = el('select')
  names.forEach((v,i)=>box.append(new Option(labels[i] || v || '—',v)))
  box.value=current
  return box
}
const when = (at:number) => new Date(at).toLocaleString('en-GB',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})
const kinds = ['project','network','account','service','repository','goal','decision','preference','note','automation']
const split = (s:string) => s.split(',').map(a=>a.trim()).filter(Boolean)
const icon = (r:Item) => el('span','rg-symbol rg-'+r.kind,(r.fields.platform || r.name).slice(0,2).toUpperCase())
export function mountRegistry(api:Api) {
  const modal = el('dialog','rg')
  modal.ariaLabel='Registry'
  const body = el('div','rg-body'), error = el('div','rg-error')
  error.role='alert'
  const search = field('','Find records, aliases, fields…')
  search.type='search'
  search.ariaLabel='Find records'
  const tabs = el('div','rg-tabs')
  const title = el('h2','','Registry')
  let data:Snapshot, tab='Records', selected='', group='', generation=0
  const post = (p:object) => api('/api/registry','POST',p)
  const btn = (name:string,run:()=>unknown,style='')=>button(name,style,async self=>{
    self.disabled=true
    error.textContent=''
    try { await run() } catch (e) { error.textContent=(e as Error).message }
    finally { self.disabled=false }
  })
  modal.append(el('div','rg-top',el('span','rg-mark','RM'),title,tabs,btn('Refresh',load),btn('Close',()=>modal.close())),error,body)
  document.body.append(modal)
  const byId = (id:string)=>data.rows.find(r=>r.id===id)
  const goto = (id:string)=>{ selected=id; tab='Records'; group=''; search.value=''; draw() }
  const action = async (p:object)=>{ await post(p); await load() }
  const toolbar = (...children:HTMLElement[])=>el('div','rg-tools',...children)
  function editor(r?:Item) {
    const name=field(r?.name), id=field(r?.id,'stable-id'), kind=select(kinds,r?.kind || 'project')
    const related=data.rows.filter(x=>x.id!==r?.id && !x.archived)
    const parent=select(['',...related.map(x=>x.id)],r?.parent ?? (group.startsWith(':')?'':group),['No parent',...related.map(x=>x.name)])
    const aliases=field(r?.aliases.join(', ')), links=field(r?.links.join(', '),'Record IDs, comma separated')
    const reason=field('','What changed?'), crew=select(['',...data.crews],r?.crew,['Inherit from parent'])
    const visibility=select(['shared','private'],r?.private?'private':'shared',['Shared with agents','Owner only'])
    visibility.disabled=kind.disabled=id.disabled=!!r
    const attrs=el('div','rg-attrs')
    const pairs = new Map<HTMLElement,[HTMLInputElement,HTMLInputElement]>()
    const pair=(k='',v='')=>{
      const a=field(k,'Field'), b=field(v,'Value')
      const line=toolbar(a,b,btn('Remove',()=>{pairs.delete(line);line.remove()}))
      attrs.append(line)
      pairs.set(line,[a,b])
    }
    for (const [k,v] of Object.entries(r?.fields || {})) pair(k,v)
    if (!pairs.size) pair()
    const save = btn('Save record',async()=>{
      const fields: Record<string,string|null> = Object.create(null)
      for (const k of Object.keys(r?.fields || {})) fields[k]=null
      for (const [a,b] of pairs.values()) if (a.value.trim()) fields[a.value.trim()]=b.value
      const result=await post({op:'upsert',name:name.value,id:id.value.trim(),kind:kind.value,aliases:split(aliases.value),links:split(links.value),
        parent:parent.value,crew:crew.value,version:r?.version,fields,reason:reason.value,private:visibility.value==='private'})
      selected=result.id; group=''; search.value=''; await load()
    },'rg-primary')
    body.replaceChildren(el('div','rg-form',el('h3','',r?'Edit record':'New record'),
      el('div','rg-grid',label('Name',name),label('Stable ID',id),label('Type',kind),label('Parent',parent),label('Aliases',aliases),label('Related records',links),
        label('Team context',crew),label('Visibility',visibility)),
      el('p','','Keep passwords and tokens in the vault. Fields are plain text.'),attrs,btn('+ Add field',()=>pair()),
      label('Change note',reason),toolbar(save,btn('Cancel',draw))))
    name.focus()
  }
  function binding(r:Item) {
    const b = data.bindings[r.id]
    const provider=select(['','github','youtube','instagram','tiktok','telegram'],b?.provider,['Disconnected','GitHub','YouTube','Instagram','TikTok','Telegram'])
    const remote=field(b?.remote,'Immutable account ID'), slot=field(b?.slot,'Vault slot name only')
    const crew=select(['',...data.crews],b?.crew,['Off']), job=field(b?.job,'Fixed task after a verified rename')
    body.replaceChildren(el('div','rg-form',el('h3','','Connect · '+r.name),
      el('p','','Profile checks are read-only. Use a numeric repository ID, channel ID, Graph ID, open_id or bot ID. Public GitHub repositories need no token.'),
      label('Provider',provider),label('Remote ID',remote),label('Vault reference',slot),
      el('p','','Store access tokens locally with the vault CLI. Never paste a token here.'),
      el('h4','','Optional automation · L4 only'),el('p','','On a detected rename, send the fixed task below to the selected team. Limited to once per day.'),
      label('Team',crew),label('Task',job),
      toolbar(btn('Save connection',()=>action({op:'bind',id:r.id,provider:provider.value,remote:remote.value,slot:slot.value,crew:crew.value,job:job.value}),'rg-primary'),btn('Cancel',draw))))
  }
  function inspector(r:Item) {
    const side=el('div','rg-side'), b=data.bindings[r.id]
    const parent=byId(r.parent)
    const related=data.rows.filter(x=>x.parent===r.id || r.links.includes(x.id) || x.links.includes(r.id))
    const history=el('div','rg-history')
    const values=el('dl')
    for (const [k,v] of Object.entries(r.fields)) values.append(el('dt','',k),el('dd','',v))
    const pane = generation
    void post({op:'history',id:r.id}).then((items:Item[])=>{
      if (pane!==generation) return
      for (const x of items) history.append(el('details','',el('summary','','v'+x.version+'  ·  '+x.source+'  ·  '+when(x.updated)),
        el('b','',x.name),el('p','',x.reason),el('pre','',JSON.stringify({fields:x.fields,parent:x.parent,links:x.links,aliases:x.aliases},null,2))))
    }).catch(()=>history.textContent='History unavailable')
    side.append(toolbar(icon(r),el('small','',r.kind.toUpperCase()),btn('Edit',()=>editor(r))),
      el('h3','',r.name),el('code','',r.id),el('p','',r.private?'Owner only':'Shared with agents',r.crew?' · '+r.crew:''),
      parent && btn('↑ '+parent.name,()=>goto(parent.id)) || el('span'),
      el('p','',r.aliases.join('  ·  ')),values,
      el('h4','','Related records'),...related.map(x=>btn(x.name+' ↗',()=>goto(x.id),'rg-link')),
      el('h4','','Connection'),el('p','',b ? b.provider+' · '+(b.error || (b.verified?'Last verified '+when(b.verified):'Not checked')):'No provider linked'),
      toolbar(btn(b?'Settings':'Connect',()=>binding(r)),...(b&&!r.archived?[btn('Sync now',()=>action({op:'sync',id:r.id}))]:[])),
      el('h4','','History'),history,btn(r.archived?'Restore':'Archive',()=>action({op:'upsert',id:r.id,version:r.version,archived:!r.archived})))
    return side
  }
  function records() {
    const groups=el('div','rg-groups'), list=el('div','rg-list'), panel=el('div','rg-panel')
    const nav=(name:string,id:string,indent=false)=>btn(name,()=>{group=id; search.value=''; render()},(indent?'rg-indent ':'')+(group===id?'active':''))
    const render=()=>{
      generation++
      groups.replaceChildren(el('small','','WORKSPACE'),nav('All records',''))
      for (const r of data.rows.filter(r=>r.kind==='project'&&!r.archived)) {
        groups.append(nav(r.name,r.id))
        for (const n of data.rows.filter(n=>n.parent===r.id&&n.kind==='network'&&!n.archived)) groups.append(nav(n.name,n.id,true))
      }
      groups.append(el('small','','COLLECTIONS'),nav('Memory',':memory'),nav('Accounts',':account'),nav('Services',':service'),nav('Archive',':archived'))
      if (!byId('content')) groups.append(btn('+ Network template',()=>action({op:'networks'})))
      const match=(r:Item)=>{
        if (group===':archived') return r.archived
        if (r.archived) return false
        if (group===':memory') return ['decision','goal','preference','note'].includes(r.kind)
        if (group.startsWith(':')) return r.kind===group.slice(1)
        for (let ptr:Item|undefined=r; ptr;ptr=byId(ptr.parent)) if (ptr.id===group) return true
        return !group
      }
      const rows=data.rows.filter(match).filter(r=>[r.name,r.id,r.kind,...r.aliases,...Object.values(r.fields)].join(' ').toLowerCase().includes(search.value.toLowerCase()))
      if (!rows.some(x=>x.id===selected)) selected=rows.find(r=>r.id===group)?.id || rows[0]?.id || ''
      list.replaceChildren(el('small','',rows.length+' RECORDS'))
      for (const r of rows) {
        const line=btn('',()=>{selected=r.id;render()},'rg-row'+(selected===r.id?' active':''))
        const b=data.bindings[r.id]
        line.append(icon(r),el('span','',el('strong','',r.name),el('small','',byId(r.parent)?.name || r.id)),
          el('span','rg-kind',r.kind),el('span','rg-state'+(b?.error?' warn':''),b?.error?'Review':r.source==='template'?'Template':r.source))
        list.append(line)
      }
      const current=byId(selected)
      panel.replaceChildren(...(current?[inspector(current)]:[]))
      if (!rows.length) list.append(el('p','',data.rows.length?'No matching records.':'Create a project or start with a template.'),btn('Create network template',()=>action({op:'networks'})))
    }
    search.oninput=render
    body.replaceChildren(groups,el('div','rg-main',toolbar(search,btn('+ New record',()=>editor(),'rg-primary')),list),panel)
    render()
  }
  function controls() {
    const p=data.policy
    const grid=el('div','rg-grid')
    const inputs:Record<string,HTMLInputElement|HTMLSelectElement>={}
    for (const [k,name] of Object.entries({level:'Autonomy',interval:'Sync interval · minutes (5–1440)',budget:'Context · characters (256–8000)',observe:'Observe external session metadata',economy:'Economy routing',parallel:'Concurrent agents (1–32)',retries:'Retries per step (0–10)',routine:'Discovery model',coding:'Builder model',review:'Review model'})) {
      const v=p[k as keyof typeof p]
      const box=k==='level'?select(['0','1','2','3','4'],String(v),['L0 · Observe only','L1 · Detect profile changes','L2 · Diagnose stalled tasks','L3 · Apply verified profiles','L4 · Run approved rename tasks'])
        :typeof v==='boolean'?select(['false','true'],String(v),['Off','On']):field(String(v))
      inputs[k]=box
      grid.append(label(name,box))
    }
    body.replaceChildren(el('div','rg-form',el('h3','','Automation & routing'),el('p','','L3 and L4 update connected profiles. L4 also runs tasks set in each connection. No external publishing is built in.'),
      grid,el('p','','Economy limits apply to new runs. A model hint only reorders eligible agents. Manual choices and team restrictions take priority.'),
      btn('Save settings',async()=>{
        const next:Record<string,unknown>={op:'policy'}
        for (const [k,box] of Object.entries(inputs)) {
          const type=typeof p[k as keyof typeof p]
          next[k]=type==='number'?Number(box.value):type==='boolean'?box.value==='true':box.value
        }
        await action(next)
        error.textContent='Settings saved'
      },'rg-primary')))
  }
  function draw() {
    generation++
    error.textContent=''
    tabs.replaceChildren(...['Records','Activity','Vault','Usage','Autopilot'].map(t=>btn(t,()=>{tab=t;draw()},t===tab?'active':'')))
    if (tab==='Records') return records()
    if (tab==='Autopilot') return controls()
    const block=el('div','rg-form',el('h3','',tab))
    if (tab==='Activity' && !data.demo) block.append(btn('Clear session history',async()=>{
      if (confirm('Delete saved external session history? Recording will continue if enabled.')) await action({op:'clear_activity'})
    }))
    if (tab==='Activity') for (const s of data.signals) block.append(el('div','rg-line',el('small','',when(s.at)),el('strong','',s.project || s.id || s.source),s.state))
    if (tab==='Usage') for (const s of data.stats) block.append(el('div','rg-line',el('strong','',s.agent),s.done+'/'+s.runs+' completed',s.tokens.toLocaleString()+' reported tokens · $'+s.usd.toFixed(2)+' recorded'))
    if (tab==='Vault') {
      block.append(el('p','','Encrypted credentials stay on this machine. Only slot names are shown here. Use the local vault CLI to add, rotate or revoke a token.'))
      for (const r of data.rows) {
        const b=data.bindings[r.id]
        if (b) block.append(el('div','rg-line',btn(r.name,()=>binding(r)),b.provider,b.slot || 'Public'))
      }
      block.append(btn('Manage connections in Records',()=>goto('')))
    }
    if (block.children.length===1) block.append(el('p','','No recorded activity yet.'))
    body.replaceChildren(block)
  }
  async function load() {
    data=await api('/api/registry')
    title.textContent=data.demo?'Registry · Demo':'Registry'
    draw()
  }
  return async () => {
    if (!modal.open) modal.showModal()
    try { await load() } catch {error.textContent='Registry unavailable. Check your server version.'}
  }
}

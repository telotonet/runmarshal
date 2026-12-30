import { getConfig, own } from './config.ts'
import { observed } from './observers.ts'
import { decode } from './adapters.ts'
import { credential } from './vault.ts'
import { Problem, type Binding } from './registry.ts'
import type { Store } from './store.ts'
import type { Runner } from './runner.ts'
import type { Task } from './types.ts'
import { policyOf } from './policy.ts'

export async function profile(b:Binding, send:typeof fetch = fetch) {
  const {provider,remote,slot} = b
  const token = slot ? credential(provider,slot) : ''
  const headers: Record<string,string> = {accept:'application/json'}
  if (!token && provider !== 'github') throw Error()
  if (token && provider !== 'telegram') headers.authorization = 'Bearer '+token
  const id = encodeURIComponent(remote)
  let url:string
  switch(provider) {
    case 'github': url = 'https://api.github.com/repositories/'+id; break
    case 'youtube': url = 'https://www.googleapis.com/youtube/v3/channels?part=snippet&id='+id; break
    case 'instagram': url = 'https://graph.instagram.com/me?fields=id,username,name,biography'; break
    case 'tiktok': url = 'https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,bio_description,profile_deep_link'; break
    case 'telegram':
      if (!/^\d+:[\w-]+$/.test(token)) throw Error()
      url = 'https://api.telegram.org/bot'+token+'/getMe'; break
    default: throw Error()
  }
  const r = await send(url,{headers,redirect:'error',signal:AbortSignal.timeout(10000)})
  if (!r.ok || !r.body) throw Error()
  const chunks:Buffer[] = []
  let bytes = 0
  for await (const chunk of r.body) {
    bytes += chunk.length
    if (bytes > 512000) throw Error()
    chunks.push(Buffer.from(chunk))
  }
  return decode(provider,JSON.parse(Buffer.concat(chunks).toString()),remote)
}
const running = new WeakMap<Store,Set<string>>()
export async function syncOne(store:Store,id:string,read = profile,auto = false) {
  const reg = store.registry
  if (typeof id !== 'string') throw new Problem('Missing record')
  const item = reg.item(id), b = reg.binding(id)
  if (!b || !item || item.archived) throw new Problem('Connect an active record first')
  const busy = running.get(store) ?? new Set<string>()
  if (busy.has(id)) throw new Problem('Sync already running')
  busy.add(id)
  running.set(store,busy)
  const current = () => reg.item(id)?.version === item.version && JSON.stringify(reg.binding(id)) === JSON.stringify(b) && (!auto || reg.policy.level > 0)
  try {
    const data = await read(b)
    if (!current()) throw new Problem('Record changed during sync')
    return store.atomic(() => {
      const changed = data.name !== item.name || Object.entries(data.fields).some(([k,v])=>item.fields[k]!==v)
      const at = Date.now()
      if (auto && changed && reg.policy.level < 3) {
        reg.bind(id,{...b,requested:false,checked:at,error:'Profile changed. Review and sync.'})
        reg.signal('drift:'+id,{id,state:'Profile changed',provider:b.provider,version:item.version})
        return {pending:true}
      }
      const row = reg.write({id,version:item.version,name:data.name,fields:data.fields,reason:'Verified profile '+b.remote},b.provider)
      reg.bind(id,{...b,requested:false,checked:at,verified:at,error:undefined})
      reg.signal('sync:'+id,{id,state:'Verified',provider:b.provider,version:row.version})
      return {verified:true, renamed:row.name !== item.name, version:row.version}
    })
  } catch {
    if (!current()) throw new Problem('Record changed during sync. Retry.')
    const error = 'Sync failed. Check access, permissions and account ID.'
    reg.bind(id,{...b,requested:false,error,checked:Date.now()})
    reg.signal('sync:'+id,{id,state:'Sync failed',provider:b.provider})
    throw new Problem(error)
  } finally { busy.delete(id) }
}

// Only an owner-defined, fixed prompt can run. Profile text never becomes the instruction.
export function onRename(store:Store,runner:Pick<Runner,'submit'>,id:string,version:number) {
  const reg = store.registry, b = reg.binding(id)
  if (!b?.job || !b.crew || reg.policy.level !== 4 || !b.verified || (b.fired ?? 0)>Date.now()-86400000) return
  const config = getConfig(), crew = own(config.crews,b.crew)
  if (!crew || crew.project !== b.project || policyOf(config,{crew:b.crew}).work?.closed) return
  if (store.listTasks({top:true,crew:b.crew}).some(t=>['running','queued','waiting'].includes(t.state))) {
    reg.signal('skipped:'+id,{id,state:'Automation skipped · team busy',version})
    return
  }
  reg.bind(id,{...b,fired:Date.now()})
  try {
    const task = runner.submit({dir:crew.project,crew:b.crew,prompt:b.job})
    reg.signal('job:'+id,{id,state:'Automation started',task:task.id,version})
  } catch { reg.signal('job:'+id,{id,state:'Automation failed',version}) }
}

export function monitor(store:Store,runner:Runner) {
  const reg = store.registry
  let stopped = false, work:Promise<void>|undefined
  const record = (t:Task) => {
    if (t.forget) { reg.forgetSignal('task:'+t.id); reg.forgetSignal('check:'+t.id) }
    if (!t.parent && !t.forget) reg.signal('task:'+t.id,{id:t.id,crew:t.crew,state:t.state,source:'task'})
  }
  store.on('task',record)
  const tick = async () => {
    const p = reg.policy
    if (p.level > 0) {
      for (const [key,team] of Object.entries(getConfig().crews)) {
        if (policyOf(getConfig(),{crew:key}).work?.closed) continue
        const id = 'crew-'+Buffer.from(key).toString('hex').slice(0,85)
        const prior = reg.item(id)
        if (prior || reg.rows(true).some(row=>row.crew===key && row.kind==='project')) continue
        try {
          reg.write({id,kind:'project',name:team.name,crew:key,private:true,reason:'Discovered local team'},'owner')
        } catch { reg.signal('team:'+id,{id,state:'Check team metadata'}) }
      }
    }
    const changedProjects = new Set<string>()
    if (p.observe) {
      const snapshot=observed(store.knownSessions())
      store.atomic(()=>{
        for (const s of snapshot.sessions) {
          reg.observeSession(s)
          const changed = reg.signal('session:'+s.id,{id:s.id,source:s.source,state:s.state,project:s.project,parent:s.parent,tool:s.tool})
          if (changed && s.state==='idle' && s.project && Date.now()-s.updated<120000) changedProjects.add(s.project)
        }
      })
    }
    if (p.level >= 2) for (const t of store.listTasks({top:true,limit:100})) {
      if (!t.forget && t.state === 'running' && Date.now()-t.updatedAt > 3600000)
        reg.signal('check:'+t.id,{id:t.id,state:'Check progress · no state change for 1h',source:'diagnostic'})
    }
    if (!p.level) return
    const rows = reg.rows(true)
    if (changedProjects.size) {
      const related = new Set(rows.filter(r=>r.kind==='project' && changedProjects.has(r.fields.folder)).map(r=>r.id))
      for (const row of rows) {
        for (let ptr:typeof row|undefined=row;ptr;ptr=reg.item(ptr.parent)) {
          if (related.has(ptr.id)) { reg.requestCheck(row.id); break }
        }
      }
    }
    for (const row of rows) {
      if (stopped || !reg.policy.level) break
      const b = reg.binding(row.id)
      if (row.archived || !b || (b.checked ?? 0) + (b.requested?5:reg.policy.interval)*60000 > Date.now()) continue
      const result = await syncOne(store,row.id,profile,true).catch(()=>undefined)
      if (result?.renamed && !stopped) onRename(store,runner,row.id,result.version!)
    }
  }
  const run = () => {
    if (!work && !stopped) work = tick().catch(()=>{reg.signal('monitor',{state:'Monitor failed'})}).finally(()=>{work=undefined})
  }
  run()
  const timer = setInterval(run,60000)
  timer.unref()
  return async () => { stopped=true; clearInterval(timer); store.off('task',record); await work }
}

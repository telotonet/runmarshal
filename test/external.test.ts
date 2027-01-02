import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { outside, counts } from '../src/external.ts'
import { branches } from '../web/outside.ts'

test('OpenCode v2: read-only live trees, cycles, stale work, private data and limits', t => {
  const dir = mkdtempSync(join(tmpdir(), 'outside-')), file = join(dir, 'db')
  assert.equal(outside(new Set(), file).error, 'missing')
  const db = new DatabaseSync(file)
  t.after(() => { db.close(); rmSync(dir, { recursive: true }) })
  assert.equal(outside(new Set(), file).error, 'unavailable')
  db.exec(`pragma journal_mode=wal;
    create table session_v2(id text,parent_id,directory,title,agent,model,time_updated,time_busy,time_idle,idle_outcome,time_archived);
    create table session_message(id,session_id,seq);
    create table session_part(message_id,type,data,ordinal);
    insert into session_message values(1,'a',1);
    insert into session_part values(1,'tool','{"name":"read","state":{"status":"completed","input":"secret"}}',1),
      (1,'text','{"text":"secret"}',2)`)
  const add = db.prepare(`insert into session_v2 values(?,?,'/secret/app',?,'general','{"providerID":"demo-east","id":"heavy"}',?,10,?, ?,null)`)
  add.run('a', null, 'root', 700000, null, null)
  add.run('b', 'a', 'child', 1, 12, 'failed')
  add.run('c', 'b', 'grand', 1, 10, 'succeeded')
  add.run('d', 'missing', 'orphan', 1, null, null)
  add.run('e', 'f', 'cycle', 1, 11, null)
  add.run('f', 'e', 'cycle', 1, 11, null)
  add.run('g', 'h', 'secret', 1, 11, null)
  add.run('h', null, 'baton a2b3', 1, 11, null)
  db.exec('begin immediate; update session_v2 set time_archived=1')
  const snap = outside(new Set(), file, 700010)
  assert.equal(snap.sessions.length, 6)
  assert.equal(snap.sessions[0].tool, 'read')
  assert.equal(snap.sessions[0].model, 'demo-east/heavy')
  assert.doesNotMatch(JSON.stringify(snap), /secret/)
  assert.equal(counts(snap).busy, 1)
  assert.equal(counts(snap).stale, 1)
  assert.equal(counts(snap).failed, 1)
  assert.doesNotMatch(JSON.stringify(counts(snap)), /general|demo-east|root/)
  assert.deepEqual(branches(snap.sessions, 'grand')[0].map(s => s.depth), [0,1,2])
  assert.equal(branches(snap.sessions, '').flat().length, 6)
  db.exec('rollback')
  assert.equal(outside(new Set(['a']), file).sessions.length, 3)
  for (let i = 0; i < 205; i++) add.run('n'+i, null, 'more', 2, 12, null)
  assert.equal(outside(new Set(), file).limited, true)
  db.exec('update session_v2 set time_archived=1')
  assert.deepEqual(outside(new Set(), file).sessions, [])
})

test('Codex, Claude Code and custom producers keep separate trees and hide transcripts', async t => {
  const { mkdirSync, writeFileSync, symlinkSync } = await import('node:fs')
  const { observed } = await import('../src/observers.ts')
  const dir = mkdtempSync(join(tmpdir(), 'observe-'))
  const env = { ...process.env }
  for (const key of ['XDG_DATA_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'BATON_HOME']) process.env[key] = dir
  t.after(() => { process.env = env; rmSync(dir, { recursive: true, force: true }) })
  const claude = join(dir, 'projects', 'demo')
  const sub = join(claude, 'root', 'subagents')
  const codex = join(dir, 'sessions', '2026', '01', '02')
  const other = join(dir, 'observers')
  for (const d of [sub, codex, other]) mkdirSync(d, { recursive: true })
  const assistant = { type: 'assistant', sessionId: 'root', cwd: '/tmp/demo',
    message: { model: 'sonnet', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Read', input: 'SECRET' }] } }
  writeFileSync(join(claude, 'root.jsonl'), JSON.stringify(assistant))
  writeFileSync(join(sub, 'agent-1.jsonl'), JSON.stringify({ ...assistant, message: { stop_reason: 'end_turn' } }))
  writeFileSync(join(codex, 'rollout-demo.jsonl'), [
    { type: 'session_meta', payload: { id: 'thread', cwd: '/tmp/test' } },
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'SECRET' } },
  ].map(x => JSON.stringify(x)).join('\n'))
  const now = Date.now()
  writeFileSync(join(other, 'foo.json'), JSON.stringify([
    { id: 'root', state: 'busy', updated: now, prompt: 'SECRET' }, { id: 'helper', parent: 'root', updated: now - 800000, state: 'busy' },
    { id: 'helper', updated: now, title: 'duplicate' },
  ]))
  symlinkSync(join(other, 'foo.json'), join(other, 'link.json'))
  writeFileSync(join(other, 'broken.json'), '{')
  const snap = observed(new Set(), now)
  assert.equal(snap.sessions.length, 5)
  assert.deepEqual(counts(snap).sources, { opencode: 0, codex: 1, claude: 2, other: 2 })
  assert.deepEqual(snap.issues, ['Other'])
  assert.equal(branches(snap.sessions, '').length, 3)
  assert.equal(branches(snap.sessions, 'sonnet')[0].length, 2)
  assert.equal(snap.sessions.find(s => s.id === 'Claude Code:root')?.tool, 'Read')
  assert.equal(counts(snap).stale, 1)
  assert.doesNotMatch(JSON.stringify(snap), /SECRET|duplicate/)
  assert.equal(observed(new Set(['root'])).sessions.length, 3)
  const db = new DatabaseSync(join(dir, 'state_5.sqlite'))
  db.exec(`create table threads(id,cwd,model,agent_role,name,updated_at_ms,archived);
    create table thread_spawn_edges(parent_thread_id,child_thread_id);
    insert into threads values('t1','/tmp/example','model','lead','Example',1,0),('t2','/tmp/example','model','worker','Worker',2,0);
    insert into thread_spawn_edges values('t1','t2')`)
  db.close()
  const history = new DatabaseSync(join(dir, 'thread_history_1.sqlite'))
  history.exec(`create table thread_turns(thread_id,status,started_at,completed_at,rollout_ordinal);
    create table thread_items(thread_id,created_at_ms,item_type,rollout_ordinal);
    insert into thread_turns values('t1','inProgress',1,null,1);
    insert into thread_items values('t1',${now},'commandExecution',2)`)
  history.close()
  const rows = observed(new Set()).sessions.filter(s => s.source === 'Codex')
  assert.equal(rows.length, 2)
  assert.equal(rows[0].state, 'busy')
  assert.equal(rows[1].parent, rows[0].id)
  assert.equal(observed(new Set(['t1'])).sessions.filter(s => s.source === 'Codex').length, 0)
})

test('live groups include a working grandchild without counting the parent as active',async()=>{
  const {groupsOf}=await import('../web/sessions.ts')
  const rows = ['a','b','c','d'].map((id,i)=>({id,source:i===3?'Codex':'OpenCode',parent:[null,'a','b',null][i],title:'',model:'',agent:'',project:'',updated:100,state:(['idle','idle','busy','failed'] as const)[i]}))
  assert.deepEqual(groupsOf(rows,'Active','').flat().map(r=>r.row.id),['a','b','c'])
  assert.deepEqual(groupsOf(rows,'Recent','').flat().map(r=>r.row.id),['d'])
  assert.equal(groupsOf(rows,'Failed','OpenCode').length,0)
  assert.equal(groupsOf([],'Active','').length,0)
})

test('activity isolates same-name folders and never saves titles or full paths',async()=>{
  const {openStore}=await import('../src/store.ts')
  const {folderKey}=await import('../src/external.ts')
  const s=openStore(':memory:'), r=s.registry
  const a=folderKey('/secret/one/shop')!, b=folderKey('/secret/two/shop')!
  assert.notEqual(a,b)
  const row={id:'Codex:a',folderId:a,project:'shop',parent:null,source:'Codex',title:'secret title',agent:'',model:'x',state:'busy' as const,updated:123}
  r.observeSession(row)
  assert.equal(r.timeline(a).length,0)
  r.configure({observe:true})
  r.observeSession(row)
  r.observeSession({...row,updated:124})
  r.observeSession({...row,updated:125,state:'idle'})
  r.observeSession({...row,id:'OpenCode:b',source:'OpenCode'})
  assert.equal(r.timeline(a).length,3)
  assert.equal(r.timeline(b).length,0)
  assert.doesNotMatch(JSON.stringify(r.timeline(a)),/secret/)
  assert.throws(()=>r.request({op:'timeline',folder:a},false))
  r.request({op:'clear_activity'},true)
  assert.equal(r.timeline(a).length,0)
  s.close()
})

test('sessions at work stand on the map: helpers in their parent, beside the crew of the same folder',async()=>{
  const {withSessions}=await import('../web/outside.ts'), {network}=await import('../web/graph.ts'), {demo}=await import('../web/demo.ts')
  const graph=demo(3), crew=graph.crews[0]!.id
  const row=(id:string,more:object={})=>({id,source:'Claude Code',parent:null,title:id,model:'',agent:'',project:'shop',updated:1,state:'busy' as const,tool:'mcp__x__y',...more})
  const rows=[row('a',{state:'idle'}),row('b',{parent:'a',tool:'Bash'}),row('c',{crew}),row('d',{state:'idle'}),row('e',{project:'other'})]
  const drawn=withSessions(graph,rows), net=network(drawn,{spare:false}), ours=net.nodes.filter(({ai})=>ai?.outside)
  assert.deepEqual(ours.map(({id,ai})=>[id,ai!.short]),[['resource:session:a','Claude Code · Команда'],['resource:session:c','Claude Code · Вызов MCP'],['resource:session:e','Claude Code · Вызов MCP']])
  assert.deepEqual(net.services.filter(({outside})=>outside).map(({name})=>name),['shop','other'])
  const lead=net.groups.find(({id})=>id===crew)!.lead
  assert.ok(net.edges.some(({a,b})=>a===lead&&b==='resource:session:c'))
  assert.equal(withSessions(graph,[rows[3]!]),graph)
  assert.equal(graph.spare.ais.some(({outside})=>outside),false)
})

test('a working session does not vanish behind a picture, and a long turn of Codex is still a turn',async t=>{
  const {mkdirSync,writeFileSync,utimesSync}=await import('node:fs')
  const {observed}=await import('../src/observers.ts')
  const dir=mkdtempSync(join(tmpdir(),'observe-')), env={...process.env}
  for(const key of ['XDG_DATA_HOME','CODEX_HOME','CLAUDE_CONFIG_DIR','BATON_HOME']) process.env[key]=dir
  t.after(()=>{process.env=env;rmSync(dir,{recursive:true,force:true})})
  const claude=join(dir,'projects','demo'), codex=join(dir,'sessions','2026','01','02')
  for(const d of [claude,codex]) mkdirSync(d,{recursive:true})
  const text=(...rows:object[])=>rows.map(row=>JSON.stringify(row)).join('\n')+'\n', big='x'.repeat(600_000)
  const call={type:'assistant',sessionId:'pic',cwd:'/tmp/demo',message:{model:'opus',stop_reason:'tool_use',content:[{type:'tool_use',name:'Read'}]}}
  const picture={type:'user',sessionId:'pic',cwd:'/tmp/demo',message:{content:[{type:'tool_result',content:big}]}}
  writeFileSync(join(claude,'pic.jsonl'),text(call,picture))
  writeFileSync(join(claude,'old.jsonl'),text({...call,sessionId:'old'},{...picture,sessionId:'old'}))
  const past=new Date(Date.now()-3600_000); utimesSync(join(claude,'old.jsonl'),past,past)
  writeFileSync(join(codex,'rollout-long.jsonl'),text({type:'session_meta',payload:{id:'long',cwd:'/tmp/test'}},{type:'event_msg',payload:{type:'task_started'}},{type:'response_item',payload:{type:'message',content:big}}))
  const rows=observed(new Set()).sessions
  assert.deepEqual(rows.map(({id,state})=>[id,state]).sort(),[['Claude Code:pic','busy'],['Codex:long','busy']])
  assert.equal(rows.find(({id})=>id.endsWith('pic'))!.tool,'Read')
})

test('a helper of Claude Code has the name its parent gave it, and its words can be read but not answered',async t=>{
  const {mkdirSync,writeFileSync}=await import('node:fs')
  const {observed}=await import('../src/observers.ts'), {read,locate}=await import('../src/reach.ts')
  const dir=mkdtempSync(join(tmpdir(),'helper-')), env={...process.env}
  for(const key of ['XDG_DATA_HOME','CODEX_HOME','CLAUDE_CONFIG_DIR','BATON_HOME']) process.env[key]=dir
  t.after(()=>{process.env=env;rmSync(dir,{recursive:true,force:true})})
  const sub=join(dir,'projects','demo','root','subagents'); mkdirSync(sub,{recursive:true})
  const line=(type:string,content:unknown,stop_reason?:string)=>JSON.stringify({type,isSidechain:true,sessionId:'root',cwd:dir,timestamp:'2027-01-01T10:00:00Z',message:{content,stop_reason}})
  writeFileSync(join(sub,'agent-7f.jsonl'),[line('user','Найди тесты'),line('assistant',[{type:'text',text:'Нашёл три'}],'end_turn')].join('\n')+'\n')
  writeFileSync(join(sub,'agent-7f.meta.json'),JSON.stringify({agentType:'Explore',description:'Поиск тестов',toolUseId:'x'}))
  writeFileSync(join(sub,'agent-8a.jsonl'),line('assistant',[{type:'tool_use',name:'SubagentHandback',input:{}}],'tool_use')+'\n')
  const rows=observed(new Set()).sessions, helper=rows.find(({id})=>id.endsWith('7f'))
  assert.equal(rows.find(({id})=>id.endsWith('8a'))!.state,'idle','it has handed its work back')
  assert.deepEqual([helper!.id,helper!.parent,helper!.title,helper!.agent,helper!.state],['Claude Code:agent-7f','Claude Code:root','Поиск тестов','Explore','idle'])
  assert.deepEqual(read(helper!.id).map(({kind,text})=>[kind,text]),[['user','Найди тесты'],['text','Нашёл три']])
  assert.equal(locate(helper!.id),undefined)
  assert.deepEqual(read('Claude Code:agent-../../x'),[])
})

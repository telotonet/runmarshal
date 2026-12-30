import {test} from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { temp, world, DONE, folder } from './world.ts'
import { openStore } from '../src/store.ts'
import { syncOne, profile, onRename } from '../src/monitor.ts'
import { credential, putCredential } from '../src/vault.ts'

test('registry survives restart, replay and concurrent edits, and preserves old names',()=>{
  const path=join(temp,'persist.db')
  let store=openStore(path)
  store.registry.networks()
  store.registry.networks()
  assert.equal(store.registry.rows().length,11)
  const cmd={op:'upsert',id:'content-en-youtube',version:1,event:'abc',name:'New name',reason:'Task 10'}
  store.atomic(()=>store.registry.request(cmd,false))
  store.close()
  store=openStore(path)
  const r=store.registry
  r.request(cmd,false)
  assert.equal(r.item(cmd.id)?.version,2)
  assert.throws(()=>r.request({...cmd,name:'Different'},false),/already used/)
  assert.throws(()=>r.request({...cmd,event:'def'},false),/conflict/)
  assert.throws(()=>r.write({id:'content',parent:cmd.id,version:1},'owner'),/Circular/)
  assert.match(r.context('YouTube · English'),/New name/)
  assert.equal(r.history(cmd.id)[1].name,'YouTube · English')
  assert.equal(r.history(cmd.id)[0].source,'agent')
  store.close()
})

test('agent scope, alias resolution, linking and immutable private records',()=>{
  const {registry:r}=world({dev:()=>DONE}).store
  r.write({id:'a',name:'English',crew:'a',kind:'network',aliases:['англ сетка']},'owner')
  r.write({id:'child',parent:'a',name:'Channel',kind:'account'},'agent')
  r.write({id:'b',name:'Other',kind:'project',crew:'b'},'owner')
  r.write({id:'only',name:'Hidden',kind:'note',private:true},'owner')
  r.write({id:'pref',name:'Style',kind:'preference',fields:{ui:'English'}},'owner')
  assert.match(r.context('англ сетка','a'),/Channel/)
  assert.match(r.context('','a'),/Style/)
  assert.doesNotMatch(r.context('Channel','b'),/Channel|Hidden/)
  assert.throws(()=>r.request({op:'get',id:'only'},false))
  assert.throws(()=>r.request({op:'policy',level:4},false))
  assert.throws(()=>r.request({op:'link',id:'a',target:'only',version:1},false))
  assert.throws(()=>r.write({id:'only',name:'Leak',version:1},'agent'))
  assert.throws(()=>r.write({id:'b',version:1,fields:{password:'abc'}},'agent'))
  assert.throws(()=>r.write({id:'b',version:1,fields:{note:'password: abc'}},'agent'))
  r.configure({level:0})
  assert.throws(()=>r.write({id:'b',version:1},'agent'))
  assert.throws(()=>r.configure({interval:0}))
})

test('manual sync, conservative detection, L3 and stale response rejection',async()=>{
  const {store}=world({dev:()=>DONE}), r=store.registry
  r.networks()
  const id='content-en-youtube'
  r.bind(id,{provider:'youtube',slot:'en',remote:'1234'})
  const fake=async()=>({name:'First',fields:{handle:'@en'}})
  await syncOne(store,id,fake,true)
  assert.equal(r.item(id)?.version,1)
  assert.match(r.binding(id)!.error!,/Review/)
  r.configure({level:3})
  await syncOne(store,id,fake,true)
  await syncOne(store,id,fake,true)
  assert.equal(r.item(id)?.version,2)
  assert.ok(r.binding(id)?.verified)
  assert.throws(()=>r.write({id,name:'No',version:2},'agent'))
  const pending=syncOne(store,id,async()=>({name:'Stale',fields:{}}))
  const duplicate = assert.rejects(syncOne(store,id,fake),/already running/)
  r.write({id,version:2,name:'Second'},'owner')
  await Promise.all([duplicate,assert.rejects(pending,/changed/)])
  assert.equal(r.item(id)?.name,'Second')
  await assert.rejects(syncOne(store,id,async()=>{throw Error('sensitive-response')}),/Sync failed/)
  assert.doesNotMatch(JSON.stringify(r.dashboard()),/sensitive-response/)
})

test('encrypted provider-specific slots, rotation and fixed-origin requests',async()=>{
  const prev=process.env.RUNMARSHAL_VAULT_KEY_FILE
  const file=join(temp,'test-master')
  writeFileSync(file,randomBytes(32),{mode:0o600})
  process.env.RUNMARSHAL_VAULT_KEY_FILE=file
  try {
    putCredential('youtube','channel','temporary-token')
    assert.equal(credential('youtube','channel'),'temporary-token')
    assert.ok(!readFileSync(join(temp,'vault/youtube-channel.bin')).includes('temporary-token'))
    assert.throws(()=>credential('telegram','channel'))
    assert.throws(()=>credential('youtube','../../file'))
    putCredential('youtube','channel','second-token')
    const payload=await profile({provider:'youtube',remote:'1234',slot:'channel'},async(url,options)=>{
      assert.equal(new URL(String(url)).host,'www.googleapis.com')
      assert.equal(options?.redirect,'error')
      assert.equal(new Headers(options?.headers).get('authorization'),'Bearer second-token')
      return Response.json({items:[{id:'1234',snippet:{title:'New name'}}]})
    })
    assert.equal(payload.name,'New name')
    writeFileSync(file,randomBytes(32))
    assert.throws(()=>credential('youtube','channel'))
  } finally {
    if (prev) process.env.RUNMARSHAL_VAULT_KEY_FILE=prev
    else delete process.env.RUNMARSHAL_VAULT_KEY_FILE
  }
})

test('only the approved prompt can run on L4 and only once per day',()=>{
  const project=folder(), {store}=world({dev:()=>DONE},{crews:{team:{name:'Example',project}}})
  const r=store.registry
  r.networks()
  r.bind('content',{provider:'github',remote:'123',slot:'',verified:Date.now(),project,crew:'team',job:'Check names'})
  let calls=0
  const run=()=>onRename(store,{submit(req){calls++; assert.equal(req.prompt,'Check names'); return {id:'t'} as any}},'content',2)
  run()
  assert.equal(calls,0)
  r.configure({level:4})
  run();run()
  assert.equal(calls,1)
})

test('bounded history, shared sync requests and duplicate identities',()=>{
  const {store}=world({dev:()=>DONE}),r=store.registry
  r.networks()
  const id='content-en-youtube', b={provider:'youtube',remote:'abc',slot:'a',checked:Date.now()}
  r.bind(id,b)
  assert.throws(()=>r.bind('content-ru-youtube',b),/already connected/)
  assert.deepEqual(r.request({op:'request_sync',id},false),{queued:true})
  assert.equal(r.binding(id)?.requested,true)
  r.write({id:'private',kind:'note',private:true,name:'Hidden'},'owner')
  assert.doesNotMatch(JSON.stringify(r.changes(0,Date.now()+1)),/Hidden/)
  assert.equal(r.changes(0,Date.now()+1,'content-en').length,4)
  assert.match(r.context('Which English profiles have YouTube accounts?'),/YouTube/)
  assert.throws(()=>r.changes(5,4))
})

test('a role needs five attempts to influence economy routing',()=>{
  const {store}=world({dev:()=>DONE})
  const now=Date.now()
  store.createTask({id:'sample',title:'x',dir:temp,project:temp,prompt:'x',team:'test',role:'builder',state:'done',createdAt:now,updatedAt:now})
  for(let i=0;i<5;i++) store.startLeg({task:'sample',agent:'unstable',startedAt:now,outcome:i<3?'failed':'done'})
  assert.equal(store.registry.penalized('builder').has('unstable'),true)
  assert.equal(store.registry.penalized('reviewer').has('unstable'),false)
  assert.equal(store.registry.stats()[0].runs,5)
})

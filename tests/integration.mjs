// SPDX-License-Identifier: AGPL-3.0-only
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {readFile,writeFile} from 'node:fs/promises'
import {setTimeout as wait} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'
import {settings, Client} from '../lib/client.js'
import {Desktop} from '../lib/desktop.js'
import {Bridge,History} from '../lib/bridge.js'
import {registerTools} from '../index.js'
import {change} from '../manage.mjs'

const hubSource = process.env.FOXHUB_SOURCE || join(import.meta.dirname,'..','..','FoxHub')
const {fixture} = await import(pathToFileURL(join(hubSource,'tests','fixture.mjs')))

function host() {
  const tools = new Map(), agents = new Map(), records = new Map(), files = new Map()
  const work = {id:'work',title:'Demo',path:'C:/private/demo',sessionIds:['first','old','child']}
  const session = id => {
    const events = []
    const agent = {id,session:{id,snapshotEvents:()=>events},events,status:'running',
      followup(m){events.push({type:'agent/inbox/spliced',data:{inserted:[m]}})}}
    agents.set(id,agent)
    return agent
  }
  session('first')
  const ctx = {
    get:name=>name === 'sandboxPolicy' ? {resolve:()=>({allowed:true})} : undefined,
    logger:{warn(){}},tools:{register(t){tools.set(t.name,t)}},
    credentials:{async readRecord(k){return records.get(k)},async modifyRecord(k,fn){
      assert.match(k,/^foxhub\/[a-z][a-z0-9-]*$/)
      records.set(k,await fn(records.get(k)))
    }},
    sessionController:{
      async list(){return {items:work.sessionIds.map(sessionId=>({sessionId,
        blank:!agents.get(sessionId)?.events.some(e=>e.type==='turn/start'),
        projections:{values:{title:'Title '+sessionId}},origin:sessionId==='child'?'subagent':'user'}))}},
      async create({workspaceId,sessionId,cwd}){
        assert.ok(!agents.has(sessionId))
        if (workspaceId) {assert.equal(workspaceId,work.id); work.sessionIds.push(sessionId)}
        else assert.ok(cwd)
        session(sessionId)
        return {sessionId}
      },
      async rename({sessionId,title}){agents.get(sessionId).title=title},
      async resolveAgent(id){return {agent:agents.get(id)}}
    },
    sessionPersistence:{stat:async id=>agents.has(id)},
    sessions:{flush:async()=>true},
    workspaceRegistry:{list:()=>[work],get:id=>id==='work'?work:undefined,archivedSessionIds:['old']},
    workingDirectory:{ensure:async()=>work.path},
    fs:{sandboxMode:'strict',resolve:async path=>({displayPath:path}),processPath:t=>t.displayPath,
      contains:(_,target)=>target.displayPath!=='escape',
      stat:async t=>({type:'file',size:files.get(t.displayPath)?.length}),
      readBytes:async t=>files.get(t.displayPath),
      async writeBytes(t,bytes,expected,signal,policy){
        assert.ok(policy.allowed)
        assert.equal(expected.kind,'createIfAbsent')
        assert.ok(!files.has(t.displayPath),'overwrite')
        files.set(t.displayPath,bytes)
      }}
  }
  return {ctx,agents,records,files,tools,work}
}
async function setup(t) {
  const hub = await fixture()
  const h = host(), stop = new AbortController()
  const options = {...settings({url:hub.url}),chatRoot:join(hub.dir,'chats')}
  const client = new Client(options,stop.signal), desktop = new Desktop(h.ctx,options,stop.signal)
  const bridge = new Bridge(client,desktop,new History(join(hub.dir,'local'),20))
  t.after(async()=>{stop.abort();await bridge.running;hub.close()})
  registerTools(h.ctx,bridge,Promise.resolve())
  const call = (name,args={},id='first')=>h.tools.get('foxhub_'+name).execute(args,{agent:h.agents.get(id),signal:stop.signal})
  const register = await client.register(h.ctx.credentials,'Demo')
  assert.deepEqual(Object.keys(register),['card'])
  const id = register.card.id
  const params = {agents:[id],omit:['codex','zcode']}
  const send = (group,body,file_ids=[])=>hub.api('/v1/groups/'+group+'/send',{body,mentions:[id],file_ids})
  const catalog = async () => {
    const pending = hub.api('/panel-agent-projects?id='+id)
    await bridge.nextTask()
    return pending
  }
  const bind = (list,mode='existing')=>hub.create(mode,{...params,agent_projects:{[id]:{
    project_id:'work',catalog_version:list.catalog_version,mode,session_id:mode==='existing'?'first':undefined}}})
  return {...h,...hub,stop,call,client,desktop,bridge,catalog,id,send,params,bind}
}

test('loopback only, reject credentials in URL and invalid slots',()=>{
  for(const url of ['https://localhost','http://localhost:8000/path','http://host','http://u@127.0.0.1'])
    assert.throws(()=>settings({url}))
  assert.throws(()=>settings({slot:'../card'}))
})
test('operator migration backs up policy without token, restores published projects, respects newer revision',async t=>{
  const f = await setup(t)
  const {client,id,dir} = f
  const backup = join(dir,'backup.json')
  const projects = [{project_id:'work',name:'Demo',sessions:[]}]
  await client.call('me',{revision:1,project_source:'published',projects,wake:false,signal:'pull',access:'mcp'})
  await assert.rejects(change(client,'enable','wrong',backup),/Verify/)
  assert.equal((await change(client,'enable',id,backup)).project_source,'host')
  assert.ok(!(await readFile(backup,'utf8')).includes(f.records.get(client.options.record).payload.token))
  assert.equal((await change(client,'restore',id,backup)).signal,'pull')
  assert.deepEqual((await client.call('me')).card.projects,projects)
  await assert.rejects(change(client,'enable',id,backup),/EEXIST/)
  const next = await change(client,'enable',id,backup+'2')
  await client.call('me',{revision:next.revision,profile:'new'})
  await assert.rejects(change(client,'restore',id,backup+'2'),/changed/)
})
test('backlog over one page including pull messages, no wake until enabled, history cap',async t=>{
  const f = await setup(t)
  const group = await f.bind(await f.catalog())
  await f.client.call('me',{revision:1,signal:'pull',wake:false})
  for (let i=0;i<51;i++) await f.send(group,'queued '+i)
  await assert.rejects(f.bridge.receive(true),/disabled/)
  await f.client.call('me',{revision:2,signal:'wait',wake:true})
  await f.bridge.receive(true)
  assert.equal(f.agents.get('first').events.length,51)
  const scope_session = (await f.call('status')).groups[0].scope
  const history = await f.call('history',{scope_session})
  assert.equal(history.messages.length,20)
  assert.equal(history.messages.at(-1).body,'queued 50')
  const pending = await f.call('read',{scope_session})
  assert.ok(pending.has_more)
  assert.equal((await f.call('read',{scope_session,after:pending.next_cursor})).messages.length,1)
})
test('real host queue, workspace discovery, create retries and archived targets',{timeout:16000},async t=>{
  const f = await setup(t)
  const list = await f.catalog()
  assert.deepEqual(list.projects,[{project_id:'work',name:'Demo',sessions:[{session_id:'first',title:'Title first'}]}])
  const group = await f.bind(list,'new')
  const task = (await f.client.call('project-task')).task
  const {session_id} = await f.desktop.project(task)
  assert.equal(f.agents.get(session_id).title,'new')
  f.db.exec('UPDATE project_bindings SET lease=0')
  await f.bridge.nextTask()
  assert.equal(f.agents.size,2)
  const {groups} = await f.call('status',{},session_id)
  assert.equal(groups[0].project.session_id,session_id)
  const a = f.agents.get(session_id)
  assert.equal(a.events.length,1)
  assert.match(a.events[0].data.inserted[0].content[0].text,/仅在本地回复/)
  assert.equal(f.db.prepare('SELECT count(*) n FROM messages').get().n,0)
  f.bridge.initialized.clear()
  await f.bridge.receive(true)
  assert.equal(a.events.length,1)
  await f.send(group,'start')
  await f.bridge.receive(true)
  assert.equal(a.events.length,2)
  assert.equal(a.events[1].data.inserted[0].source.form,'relay')
  assert.match(a.events[1].data.inserted[0].content[0].text,/"body":"start"/)
  f.bridge.seen.clear()
  await f.bridge.receive(true)
  assert.equal(a.events.length,2)
  f.ctx.workspaceRegistry.archivedSessionIds.push(session_id)
  await f.send(group,'do not wake')
  await f.bridge.receive(true)
  assert.equal(a.events.length,2)
  assert.equal((await f.client.call('inbox')).messages.length,2)
})
test('recover a bound blank session once without touching existing or active conversations',async t=>{
  const f = await setup(t)
  const list = await f.catalog()
  await f.bind(list,'existing')
  await f.bind(list,'new')
  const {task} = await f.client.call('project-task')
  const result = await f.desktop.project(task)
  await f.client.call('project-result',{task_id:task.task_id,...result})
  const a = f.agents.get(result.session_id)
  assert.equal(a.events.length,0)
  await f.bridge.receive(true)
  assert.equal(a.events.length,1)
  assert.equal(f.agents.get('first').events.length,0)
  a.events.splice(0,1,{type:'turn/start'})
  f.bridge.initialized.clear()
  await f.bridge.receive(true)
  assert.equal(a.events.length,1)
  assert.equal(f.db.prepare('SELECT count(*) n FROM messages').get().n,0)
})
test('no first turn if the binding was withdrawn before admission',async t=>{
  const f = await setup(t)
  const group = await f.bind(await f.catalog(),'new')
  const original = f.ctx.sessionController.resolveAgent
  f.ctx.sessionController.resolveAgent = async id=>{
    await f.api('/panel-members',{group_id:group,revision:1,ids:[]})
    return original(id)
  }
  await f.bridge.nextTask()
  assert.equal([...f.agents.values()].flatMap(a=>a.events).length,0)
})
test('binding isolation, read before ACK, history, scoped files and reply replay',{timeout:16000},async t=>{
  const f = await setup(t)
  const list = await f.catalog()
  const g = await f.bind(list), other = await f.bind(list,'project')
  const plain = await f.create('plain',f.params)
  await f.send(other,'other workspace session')
  await f.send(plain,'plain chat')
  const raw = Buffer.from([0,1,255,2])
  const {file} = await (await fetch(f.url+'/panel-upload?name=bytes.bin',{method:'POST',body:raw})).json()
  await f.send(g,'read this',[file.id])
  await f.bridge.receive(true)
  assert.equal(f.agents.size,3)
  assert.equal(f.agents.get('first').events.length,1)
  const {groups,card} = await f.call('status')
  assert.equal(groups.length,1)
  const scope_session = groups[0].scope
  const use = (name,params={})=>f.call(name,{scope_session,...params})
  const another = (await f.client.call('me')).groups.find(x=>x.group_id===plain)
  await assert.rejects(use('read',{scope_session:another.scope}),/binding/)
  await assert.rejects(use('ack',{seq:3}),/Read/)
  const {messages} = await use('read')
  assert.equal(messages.length,1)
  const seq = messages[0].seq
  assert.equal(messages[0].body,'read this')
  assert.deepEqual(await use('ack',{seq}),{acknowledged:seq})
  assert.deepEqual(await use('ack',{seq}),{acknowledged:seq})
  assert.equal((await use('read')).messages.length,0)
  assert.equal((await use('history')).messages[0].seq,seq)
  const dl = {id:file.id,path:'bytes.bin'}
  await use('download',dl)
  assert.deepEqual(f.files.get(dl.path),raw)
  await assert.rejects(use('download',dl),/overwrite/)
  await assert.rejects(use('upload',{path:'../private'}),/relative/)
  await assert.rejects(use('upload',{path:'escape'}),/outside/)
  const upload = await use('upload',{path:dl.path})
  const body = {body:'reply',mentions:[],file_ids:[upload.file.id],idempotency_key:'one'}
  const sent = await use('send',body)
  assert.equal(sent.message.group_id,g)
  assert.ok((await use('send',body)).replayed)
  await assert.rejects(use('send',{...body,body:'different'}),/409/)
  const otherId = f.desktop.target(another)
  await assert.rejects(f.call('download',{...dl,scope_session:another.scope},otherId),/scope/)
  await assert.rejects(f.call('send',{...body,scope_session:another.scope},otherId),/binding/)
  assert.equal((await use('history')).messages.length,2)
  assert.equal((await use('tune',{revision:card.revision,profile:'updated'})).card.profile,'updated')
  await f.api('/panel-members',{group_id:g,revision:1,ids:[]})
  await assert.rejects(use('history'),/binding/)
  await assert.rejects(use('send',body),/binding/)
})
test('listener wakes idle sessions, processes project queue concurrently and stops',{timeout:16000},async t=>{
  const f = await setup(t)
  f.agents.get('first').status='idle'
  f.bridge.start()
  const list = await f.api('/panel-agent-projects?id='+f.id)
  const group = await f.bind(list)
  await f.send(group,'new')
  for(let i=0;i<50 && !f.agents.get('first').events.length;i++) await wait(100)
  assert.equal(f.agents.get('first').events.length,1)
  f.stop.abort()
  await f.bridge.running
})
test('reconnect to existing local slot without exposing token or registering twice',async t=>{
  const f = await setup(t)
  const opts = {...f.client.options,directory:f.dir,legacy:true}
  const local = new Client(opts,f.stop.signal)
  const token = f.records.get(opts.record).payload.token
  await writeFile(join(f.dir,opts.key+'.token'),token)
  assert.equal(await local.connect(),true)
  assert.equal((await local.call('me')).card.id,f.id)
  assert.ok(!JSON.stringify(local).includes(token))
  await assert.rejects(local.register(f.ctx.credentials,'Duplicate'),/configured/)
  assert.equal(await readFile(join(f.dir,opts.key+'.token'),'utf8'),token)
})

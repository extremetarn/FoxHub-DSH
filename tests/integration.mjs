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

async function setHandoff(f,enabled) {
  const {card} = await f.client.call('me')
  const {card:saved} = await f.api('/panel-card',{...card,capabilities:enabled ? {send:true} : {},
    signal:enabled ? 'pull' : 'wait',wake:!enabled})
  assert.equal(saved.adapter.transport,enabled ? 'hand-off' : 'long-poll')
}

async function plugin(t) {
  const f = await setup(t)
  await setHandoff(f,true)
  const groupId = await f.bind(await f.catalog())
  const [group] = (await f.client.call('me')).groups
  const delivery = f.db.prepare('SELECT state,attempt FROM deliveries WHERE role=? AND message_seq=?')
  const post = async (body,gid=groupId)=>(await f.send(gid,body)).message.seq
  const receive = (target=group)=>f.bridge.receiveHandoff(target,{timeout:0})
  return {...f,group,post,receive,row:seq=>delivery.get(f.id,seq)}
}

test('hand-off admits one scoped input at a time and leaves ACK and reply to the session',async t=>{
  const f = await plugin(t)
  const scope_session = f.group.scope
  const otherId = await f.create('other',f.params)
  const other = (await f.client.call('me')).groups.find(g=>g.group_id===otherId)
  const elsewhere = await f.post('another scope',otherId)
  const seq = await f.post('first input'), next = await f.post('second input')
  const [result,concurrent] = await Promise.all([f.receive(),f.receive()])
  assert.deepEqual(concurrent,result)
  assert.equal(result.seq,seq)
  assert.equal(result.state,'sent')
  assert.equal(result.has_more,true)
  assert.equal(f.row(next).state,'inbox')
  assert.equal(f.row(elsewhere).state,'inbox')
  assert.equal(f.agents.size,1)
  const {events} = f.agents.get('first')
  assert.equal(events.length,1)
  const input = events[0].data.inserted[0]
  assert.equal(input.source.form,'relay')
  assert.ok(input.content[0].text.includes(scope_session))
  assert.match(input.content[0].text,/foxhub_read/)
  assert.match(input.content[0].text,/first input/)
  assert.doesNotMatch(input.content[0].text,/another scope|second input/)
  await assert.rejects(f.call('read',{scope_session:other.scope}),/binding/)
  await assert.rejects(f.call('ack',{scope_session,seq}),/Read/)
  assert.equal(f.row(seq).state,'sent')
  const {messages} = await f.call('read',{scope_session})
  assert.deepEqual(messages.map(m=>[m.seq,m.sender,m.body]),[[seq,'owner','first input']])
  assert.ok(!messages[0].acked_by.includes(f.id))
  assert.deepEqual(await f.call('ack',{scope_session,seq}),{acknowledged:seq})
  assert.equal(f.row(seq).state,'acknowledged')
  const reply = await f.call('send',{scope_session,body:'received',mentions:[],idempotency_key:'reply'})
  assert.equal(reply.message.group_id,f.group.group_id)
  assert.equal(reply.message.sender,f.id)
  assert.equal((await f.receive()).seq,next)
  assert.deepEqual(await f.receive(),{parked:'empty'})
  const restarted = new Bridge(f.client,new Desktop(f.ctx,f.client.options,f.stop.signal),
    new History(join(f.dir,'local'),20))
  assert.deepEqual(await restarted.receiveHandoff(f.group,{timeout:0}),{parked:'empty'})
  assert.equal(events.length,2)
  assert.equal(f.row(next).state,'sent')
  assert.equal((await f.receive(other)).seq,elsewhere)
  assert.equal(f.agents.get(f.desktop.target(other)).events.length,1)
  assert.equal(events.length,2)
})

test('a fast session read waits for its own in-flight receipt, not the next signal poll',async t=>{
  const f = await plugin(t)
  const scope_session = f.group.scope
  const seq = await f.post('fast reader')
  const call = f.client.call.bind(f.client)
  let read, early = false
  f.client.call = async (route,...args)=>{
    if (route==='result') {
      assert.equal(f.row(seq).state,'handed')
      read = f.call('read',{scope_session})
      await wait(100)
    }
    if (route.startsWith('inbox?') && f.row(seq).state==='handed') early = true
    return call(route,...args)
  }
  assert.equal((await f.receive()).state,'sent')
  assert.deepEqual((await read).messages.map(m=>m.seq),[seq])
  assert.equal(early,false)
  assert.equal(f.row(seq).state,'sent')

  const waiting = Promise.withResolvers(), release = Promise.withResolvers()
  f.client.call = async (route,...args)=>{
    if (route.startsWith('signal?')) {
      waiting.resolve()
      await release.promise
    }
    return call(route,...args)
  }
  const poll = f.receive()
  await waiting.promise
  try {
    const page = await f.call('read',{scope_session})
    assert.deepEqual(page.messages.map(m=>m.seq),[seq])
  } finally { release.resolve(); await poll }
})

test('hand-off retries a lost authenticated receipt without claiming or injecting again',async t=>{
  const f = await plugin(t)
  const seq = await f.post('lost response')
  const call = f.client.call.bind(f.client)
  const signals = [], claims = [], receipts = []
  f.client.call = async (route,body,signal)=>{
    const response = await call(route,body,signal)
    if (route.startsWith('signal?')) signals.push(new URL(route,f.url).searchParams)
    if (route==='ready') claims.push(body)
    if (route==='result') {
      receipts.push({body:JSON.stringify(body),recorded:response.recorded})
      if (receipts.length===1) throw new TypeError('connection lost after commit')
    }
    return response
  }
  assert.equal((await f.receive()).state,'sent')
  assert.deepEqual(signals.map(q=>[q.get('scope_session'),q.get('timeout')]),[[f.group.scope,'0']])
  assert.deepEqual(claims.map(r=>[r.scope_session,r.limit]),[[f.group.scope,1]])
  assert.deepEqual(receipts.map(r=>r.recorded),[true,false])
  assert.equal(receipts[0].body,receipts[1].body)
  const row = f.row(seq)
  assert.equal(row.state,'sent')
  assert.deepEqual(JSON.parse(receipts[0].body),{scope_session:f.group.scope,seq,attempt:row.attempt,
    admission:'accepted',in_flight:true})
  assert.deepEqual(await f.receive(),{parked:'empty'})
  assert.equal(claims.length,1)
  assert.equal(f.agents.get('first').events.length,1)
})

test('hand-off stays unclaimed without Hub preflight or a required host state probe',async t=>{
  const f = await plugin(t)
  const seq = await f.post('wait until supported')
  const call = f.client.call.bind(f.client)
  // A legacy Hub answers the optional handshake with just the ordinary profile.
  f.client.call = (route,...args)=>call(route.startsWith('me?') ? 'me' : route,...args)
  await assert.rejects(f.receive(),/Update FoxHub/)
  assert.match((await f.call('status')).health.handoff,/Update FoxHub/)
  assert.equal(f.row(seq).state,'inbox')
  f.client.call = call
  const {card} = await call('me')
  await f.api('/panel-card',{...card,capabilities:{send:true,read_state:true}})
  assert.deepEqual(await f.receive(),{parked:'target'})
  assert.match((await f.call('status')).health.handoff,/read_state/)
  assert.equal(f.row(seq).state,'inbox')
  assert.equal(f.agents.get('first').events.length,0)
  await setHandoff(f,true)
  assert.equal((await f.call('status')).health.handoff,undefined)
  assert.equal((await f.receive()).seq,seq)
  assert.equal(f.agents.get('first').events.length,1)
})

test('hand-off does not enqueue an input acknowledged while resolving its session',async t=>{
  const f = await plugin(t)
  const seq = await f.post('already read elsewhere')
  const resolve = f.ctx.sessionController.resolveAgent
  f.ctx.sessionController.resolveAgent = async id=>{
    assert.equal(f.row(seq).state,'handed')
    await f.client.call('ack',{scope_session:f.group.scope,seq})
    return resolve(id)
  }
  assert.equal((await f.receive()).state,'acknowledged')
  assert.equal(f.row(seq).state,'acknowledged')
  assert.equal(f.agents.get('first').events.length,0)
})

test('hand-off stops if the owner rebinds the same group during session resolution',async t=>{
  const f = await plugin(t)
  const seq = await f.post('stale target')
  const resolve = f.ctx.sessionController.resolveAgent
  f.ctx.sessionController.resolveAgent = async id=>{
    assert.equal(f.row(seq).state,'handed')
    await f.api('/panel-members',{group_id:f.group.group_id,revision:1,ids:[f.id],agent_projects:{[f.id]:null}})
    return resolve(id)
  }
  await assert.rejects(f.receive(),{status:403})
  const [current] = (await f.client.call('me')).groups
  assert.notEqual(current.scope,f.group.scope)
  assert.equal(f.agents.get('first').events.length,0)
  f.ctx.sessionController.resolveAgent = resolve
  assert.deepEqual(await f.receive(current),{parked:'empty'})
})

test('a running bridge discovers new hand-off scopes and switches to a listener and back',{timeout:50000},async t=>{
  const f = await plugin(t)
  const pending = new Set()
  const call = f.client.call.bind(f.client)
  f.client.call = async (route,...args)=>{
    if (!route.startsWith('signal?')) return call(route,...args)
    const scope = new URL(route,f.url).searchParams.get('scope_session')
    pending.add(scope)
    try { return await call(route,...args) }
    finally { pending.delete(scope) }
  }
  async function until(label,ready,ms=13000) {
    const end = performance.now()+ms
    while (!await ready()) {
      if (performance.now()>=end) assert.fail('Timed out waiting for '+label)
      await wait(50)
    }
  }

  f.bridge.start()
  await until('initial signal',()=>pending.has(f.group.scope),3000)
  const gid = await f.create('added after startup',f.params)
  const other = (await f.client.call('me')).groups.find(g=>g.group_id===gid)
  const seq = await f.post('new scope',gid)
  await until('new group hand-off',()=>f.row(seq).state==='sent')
  await until('overlapping scoped signal requests',()=>pending.has(f.group.scope) && pending.has(other.scope),3000)
  const target = f.agents.get(f.desktop.target(other))
  assert.equal(target.events.length,1)
  const first = f.agents.get('first')
  assert.equal(first.events.length,0)

  await setHandoff(f,false)
  await until('active listener',async ()=>(await f.api('/panel-home')).cards.some(c=>c.id===f.id && c.listening))
  const direct = await f.post('long poll')
  await until('listener input',()=>first.events.length>0,3000)
  assert.equal(f.row(direct).state,'notified')
  assert.equal(target.events.length,1,'listener sweep duplicated the unacknowledged hand-off')

  await setHandoff(f,true)
  const last = await f.post('back to hand-off')
  await until('resumed hand-off',()=>f.row(last).state==='sent')
  f.stop.abort()
  await f.bridge.running
  assert.equal(pending.size,0)
  assert.equal(f.row(direct).state,'notified')
  assert.equal(first.events.length,2)
  assert.equal(target.events.length,1)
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

// SPDX-License-Identifier: AGPL-3.0-only
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {Desktop} from '../lib/desktop.js'
import {settings} from '../lib/client.js'

const group = {scope:'scope-a',group_id:'g1',name:'Team',project:{project_id:'work',session_id:'s1'}}
const message = {seq:42,id:'0283194c-0145-42fd-b9a4-851c62fa9a4b',body:'original',sender:'peer'}
const item = {seq:message.seq,message_id:message.id,attempt:'a1',prompt:'private "prompt"\nsecond line'}
const accepted = {admission:'accepted',in_flight:true}

function fixture() {
  const stop = new AbortController()
  const work = {id:'work',sessionIds:['s1']}
  const trace = [], events = [], logs = []
  const session = {id:'s1',snapshotEvents:()=>events.slice(),
    async readEvents(from){trace.push('verify');return events.slice(from)}}
  const agent = {
    id:'s1',session,status:'running',
    followup(input) {
      trace.push('followup')
      events.push({type:'agent/inbox/spliced',data:{target:'next-turn',inserted:[input]}})
    }
  }
  const ctx = {
    get:name=>name==='agents'?{get:id=>id===agent.id?agent:undefined}:undefined,
    logger:{warn:(...args)=>logs.push(args)},
    workspaceRegistry:{get:id=>id==='work'?work:undefined,archivedSessionIds:[]},
    sessionController:{async resolveAgent(id){trace.push('resolve '+id);return {agent}}},
    sessions:{
      get:id=>id===session.id?session:undefined,
      async flush(s){trace.push('flush '+s.id);return true}
    }
  }
  const restart = ()=>new Desktop(ctx,settings(),stop.signal)
  const recheck = async ()=>{trace.push('recheck')}
  return {desktop:restart(),restart,ctx,agent,session,trace,logs,events,work,stop,recheck}
}

function verdict(result,admission) {
  assert.equal(result.admission,admission)
  assert.equal(result.in_flight,admission==='unknown'?'unknown':false)
  assert.match(result.reason,/^[a-z0-9_]{1,60}$/)
  assert.doesNotMatch(JSON.stringify(result),/private/)
}

test('handoff preserves the Hub prompt as data, with scoped read, ACK and reply instructions',async ()=>{
  const f = fixture()
  assert.deepEqual(await f.desktop.handoff(group,item,f.recheck),accepted)
  assert.deepEqual(f.trace,['resolve s1','recheck','followup','flush s1','verify'])
  const input = f.events[0].data.inserted[0]
  assert.deepEqual(input.source,{kind:'im',form:'relay'})
  assert.equal(input.role,'user')
  const text = input.content[0].text
  for (const term of ['foxhub_read','foxhub_download','foxhub_ack','foxhub_send','sender','next_cursor'])
    assert.ok(text.includes(term),term)
  assert.deepEqual(JSON.parse(text.split('\n').at(-1)),{
    group_id:group.group_id,scope_session:group.scope,seq:item.seq,prompt:item.prompt
  })
  assert.deepEqual(f.logs,[])
})

test('concurrent claims and restarted listeners reuse queued and consumed inputs, flushing every time',async ()=>{
  const f = fixture()
  const retry = {...item,attempt:'a2'}
  const submit = i=>f.desktop.handoff(group,i,f.recheck)
  assert.deepEqual(await Promise.all([submit(item),submit(retry)]),[accepted,accepted])
  assert.equal(f.events.length,1)
  const [input] = f.events[0].data.inserted
  f.events[0] = {type:'user/message',data:input}
  delete f.session.readEvents
  assert.deepEqual(await f.restart().handoff(group,retry,f.recheck),accepted)
  assert.equal(f.trace.filter(t=>t==='followup').length,1)
  assert.equal(f.trace.filter(t=>t==='flush s1').length,3)
})

test('switching wait and hand-off listeners shares the original message UUID in both directions',async ()=>{
  for (const waitFirst of [true,false]) {
    const f = fixture()
    const wait = ()=>f.restart().deliver(group,message,f.recheck)
    const handoff = ()=>f.restart().handoff(group,item,f.recheck)
    if (waitFirst) await wait()
    assert.deepEqual(await handoff(),accepted)
    if (!waitFirst) await wait()
    assert.equal(f.events.length,1)
  }
})

test('without message_id dedupe by scope and seq, even when a later listener knows the UUID',async ()=>{
  const f = fixture()
  const fallback = {...item,message_id:undefined}
  const submit = (g,i)=>f.restart().handoff(g,i,f.recheck)
  assert.deepEqual(await submit(group,fallback),accepted)
  assert.deepEqual(await submit(group,{...fallback,attempt:'a2'}),accepted)
  assert.deepEqual(await submit(group,item),accepted)
  await f.restart().deliver(group,message,f.recheck)
  assert.equal(f.events.length,1)
  assert.deepEqual(await submit(group,{...fallback,seq:43}),accepted)
  assert.deepEqual(await submit({...group,scope:'scope-b'},fallback),accepted)
  assert.equal(new Set(f.events.map(e=>e.data.inserted[0].id)).size,3)
})

test('project-only binding creates one dedicated local session and reuses it on the next hand-off',async ()=>{
  const f = fixture()
  const scoped = {...group,project:{project_id:'work'}}
  const id = f.desktop.localId(group.scope)
  const created = []
  f.ctx.sessionPersistence = {stat:async()=>undefined}
  f.ctx.sessionController.create = async request=>{
    created.push(request)
    f.agent.id = f.session.id = request.sessionId
    f.work.sessionIds.push(request.sessionId)
    return {sessionId:request.sessionId}
  }
  f.ctx.sessionController.rename = async ()=>{}
  assert.deepEqual(await f.desktop.handoff(scoped,item,f.recheck),accepted)
  assert.deepEqual(await f.restart().handoff(scoped,item,f.recheck),accepted)
  assert.deepEqual(created,[{workspaceId:'work',sessionId:id}])
  assert.equal(f.events.length,1)
})

test('stale, archived or mismatched targets permanently fail before admission',async ()=>{
  for (const change of [
    f=>{f.work.sessionIds.length=0},
    f=>{f.ctx.workspaceRegistry.archivedSessionIds.push('s1')},
    f=>{f.ctx.sessionController.resolveAgent=async()=>({error:{code:'session/not-found'}})},
    f=>{f.agent.id='other'},
    f=>{f.session.id='other'},
    f=>{f.recheck=async()=>{f.ctx.workspaceRegistry.archivedSessionIds.push('s1')}},
    f=>{f.recheck=async()=>{throw Error(item.prompt)}}
  ]) {
    const f = fixture()
    change(f)
    verdict(await f.desktop.handoff(group,item,f.recheck),'failed')
    assert.deepEqual(f.events,[])
    assert.deepEqual(f.logs,[])
  }
})

test('invalid delivery identity or missing prompt cannot start a session',async ()=>{
  const f = fixture()
  for (const invalid of [{...item,seq:0},{...item,prompt:''},{...item,message_id:12}])
    verdict(await f.desktop.handoff(group,invalid,f.recheck),'failed')
  verdict(await f.desktop.handoff({...group,scope:''},item,f.recheck),'failed')
  assert.deepEqual(f.trace,[])
})

test('transient, pre-admission failures allow retry without exposing host errors',async ()=>{
  for (const change of [
    f=>{f.ctx.sessionController.resolveAgent=async()=>({error:{code:'session/writer-held'}})},
    f=>{f.ctx.sessionController.resolveAgent=async()=>{throw Error(item.prompt)}},
    f=>{f.recheck=async()=>{throw Object.assign(Error(item.prompt),{status:503})}},
    f=>{f.recheck=async()=>{throw Object.assign(Error(item.prompt),{retryable:true})}},
    f=>{f.recheck=async()=>{throw new TypeError(item.prompt)}},
    f=>{f.recheck=async()=>{f.ctx.get=()=>new Map([['s1',{...f.agent}]])}},
    f=>{f.ctx.sessions.get=()=>undefined}
  ]) {
    const f = fixture()
    change(f)
    verdict(await f.desktop.handoff(group,item,f.recheck),'rejected')
    assert.deepEqual(f.events,[])
    assert.deepEqual(f.logs,[])
  }
})

test('request deadline and plugin shutdown each prevent late input, including after recheck',async ()=>{
  for (const when of ['before','resolve','recheck','snapshot','shutdown']) {
    const f = fixture(), request = new AbortController()
    if (when==='before') request.abort()
    if (when==='resolve') f.ctx.sessionController.resolveAgent = async ()=>{request.abort();return {agent:f.agent}}
    if (when==='recheck') f.recheck = async ()=>request.abort()
    if (when==='snapshot') f.session.snapshotEvents = ()=>{request.abort();return []}
    if (when==='shutdown') f.recheck = async ()=>f.stop.abort()
    verdict(await f.desktop.handoff(group,item,f.recheck,request.signal),'rejected')
    assert.deepEqual(f.events,[])
  }
})

test('missing insertion, followup errors and uncertain persistence never permit automatic retry',async ()=>{
  for (const when of ['absent','throw','false','flush','readback','duplicate']) {
    const f = fixture()
    const push = f.agent.followup
    let flushed = 0
    if (when==='duplicate') assert.deepEqual(await f.desktop.handoff(group,item,f.recheck),accepted)
    if (when==='absent') f.agent.followup = ()=>push({id:'unrelated'})
    if (when==='throw') f.agent.followup = m=>{push(m);throw Error(item.prompt)}
    if (when==='readback') f.session.readEvents = async ()=>{throw Error(item.prompt)}
    f.ctx.sessions.flush = async ()=>{
      flushed++
      if (when==='flush') throw Error(item.prompt)
      return !['false','duplicate'].includes(when)
    }
    verdict(await f.desktop.handoff(group,item,f.recheck),'unknown')
    assert.equal(flushed,1)
    assert.equal(f.trace.filter(t=>t==='followup').length,1)
    assert.deepEqual(f.logs,[])
  }
})

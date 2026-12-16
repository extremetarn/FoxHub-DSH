// SPDX-License-Identifier: AGPL-3.0-only
// Opt-in Windows test. Run the installed DSH engine in a private web profile.
// The local model below drives the real tool registry. No live desktop, card,
// user credentials, user workspaces or remote model are used.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {copyFileSync,cpSync,mkdirSync,readFileSync,readdirSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import {zstdDecompressSync} from 'node:zlib'
import {settings} from '../lib/client.js'

const root=resolve(import.meta.dirname,'..')
const hub=process.env.FOXHUB_SOURCE || resolve(root,'../FoxHub')

// A deterministic Messages endpoint. Only ask for ACK after seeing the real
// tool output with the expected scope, sender, sequence and message body.
function nextCall(body,run) {
  const parts=body.messages?.flatMap(m=>Array.isArray(m.content)?m.content:[]) ?? []
  const last=parts.findLast(part=>part.type==='tool_result')
  const {scope_session,steps}=run
  const offered=name=>body.tools?.some(tool=>tool.name===name)
  if (!last && !run.registered && JSON.stringify(parts).includes('[QA registration]') && offered('foxhub_register')) {
    run.registered=true
    return ['foxhub_register',{name:'DSH QA'}]
  }
  const job=run.jobs[Math.floor(steps.length/3)]
  if (!job || !JSON.stringify(parts).includes(job.marker) || last?.is_error) return
  const {seq,marker,reply}=job
  if (steps.length%3===0 && offered('foxhub_read'))
    return ['foxhub_read',{scope_session}]
  const raw=last?.content?.map(c=>c.text).join('')
  if (!raw) return
  const result=JSON.parse(raw)
  if (last.tool_use_id==='qa_read_'+seq && steps.length%3===1 && offered('foxhub_ack') &&
    result.messages?.some(m=>m.scope_session===scope_session && m.group_id===run.group &&
      m.seq===seq && m.sender==='owner' && m.body===marker && !m.file_ids.length)){
    return ['foxhub_ack',{scope_session,seq}]
  }
  if (last.tool_use_id==='qa_ack_'+seq && steps.length%3===2 && offered('foxhub_send') &&
      result.acknowledged===seq) {
    return ['foxhub_send',{scope_session,body:reply,mentions:[],idempotency_key:'qa-'+seq}]
  }
}

async function respond(res,body,run) {
  const [name,input]=nextCall(body,run) || []
  const job=run.jobs[Math.floor(run.steps.length/3)]
  // Hold the model mid-turn with a real read in hand. The second message
  // must reach the host before the first turn is allowed to continue.
  if (name==='foxhub_ack' && run.steps.length===1 && run.gate) {
    run.busy=true
    await run.gate.promise
  }
  if (name && name!=='foxhub_register') run.steps.push(name)
  const block=name ? {type:'tool_use',id:'qa_'+name.slice(7)+'_'+(job?.seq || 0),name,input} : {type:'text',text:'OK'}
  const message={id:'msg_qa_'+(++run.calls),type:'message',model:body.model,role:'assistant',content:[block],
    usage:{input_tokens:45,output_tokens:15},stop_reason:name?'tool_use':'end_turn',stop_sequence:null}
  if (!body.stream) {
    res.writeHead(200,{'content-type':'application/json'})
    return res.end(JSON.stringify(message))
  }
  res.writeHead(200,{'content-type':'text/event-stream'})
  const write=(type,fields)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...fields})+'\n\n')
  write('message_start',{message:{...message,content:[],stop_reason:null}})
  write('content_block_start',{index:0,content_block:name?{...block,input:{}}:{type:'text',text:''}})
  write('content_block_delta',{index:0,delta:name?
    {type:'input_json_delta',partial_json:JSON.stringify(input)}:{type:'text_delta',text:'OK'}})
  write('content_block_stop',{index:0})
  write('message_delta',{delta:{stop_reason:message.stop_reason,stop_sequence:null},usage:{output_tokens:15}})
  write('message_stop',{})
  res.end()
}

function isolatedEnvironment(dir,url) {
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
    /^(PATH|PATHEXT|COMSPEC|SYSTEMROOT|WINDIR|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|SYSTEMDRIVE|PROGRAMFILES|PROGRAMDATA|OS)$/i.test(key)))
  return {...env,ELECTRON_RUN_AS_NODE:'1',DSH_HOME:join(dir,'.dsh'),USERPROFILE:dir,HOME:dir,TEMP:dir,TMP:dir,
    APPDATA:join(dir,'AppData','Roaming'),LOCALAPPDATA:join(dir,'AppData','Local'),
    DEEPSEEK_API_KEY:'local-placeholder',DEEPSEEK_BASE_URL:url,DSH_TELEMETRY_MODE:'DISABLED'}
}

function prepareProfile(dir,origin,token,modelURL) {
  const home=join(dir,'.dsh','profiles','web')
  const plugin=join(home,'node_modules','@local','foxhub-host')
  mkdirSync(plugin,{recursive:true})
  const manifest=JSON.parse(readFileSync(join(root,'package.json'),'utf8'))
  copyFileSync(join(root,'package.json'),join(plugin,'package.json'))
  for (const file of manifest.files) cpSync(join(root,file),join(plugin,file),{recursive:true})
  if (token) {
    const {key}=settings({url:origin,slot:'qa'})
    mkdirSync(join(dir,'.foxhub-agents'),{recursive:true})
    writeFileSync(join(dir,'.foxhub-agents',key+'.token'),token,{flag:'wx',mode:0o600})
  } else {
    const starter=join(home,'node_modules','@local','registration-session')
    mkdirSync(starter,{recursive:true})
    copyFileSync(join(import.meta.dirname,'fixtures','registration-session.mjs'),join(starter,'index.mjs'))
    writeFileSync(join(starter,'package.json'),JSON.stringify({
      name:'@local/registration-session',version:'1.0.0',type:'module',exports:'./index.mjs'
    }))
  }
  const patch=readFileSync(join(plugin,'cordis.patch.yml'),'utf8')
    .replace('legacy: false','legacy: '+!!token).replace('slot: desktop','slot: qa')
    .replace('http://127.0.0.1:43132',origin)
  assert.ok(patch.split(/\r?\n/).some(line=>line.trim()==='url: '+origin) && patch.includes('legacy: '+!!token))
  writeFileSync(join(home,'cordis.patch.yml'),[
    '- id: session-telemetry-otel','  disabled: true',
    '- id: session-title-llm','  disabled: true',
    '- id: llm-deepseek','  config:','    baseURL: '+modelURL,patch,
    token ? '' : "- insert:\n    - id: qa-register\n      name: '@local/registration-session'"
  ].join('\n'))
}

for (const mode of ['register','existing']) test('installed DSH queues each input once, reads, ACKs and replies via '+mode,
  {skip:process.platform!=='win32',timeout:60000},async t=>{
    const {fixture}=await import(pathToFileURL(join(hub,'tests','fixture.mjs')))
    const f=await fixture()
    const dir=join(f.dir,'isolated-home')
    mkdirSync(dir)
    const run={calls:0,steps:[],jobs:[],gate:mode==='register' ? Promise.withResolvers() : null}
    const model=createServer(async(req,res)=>{
      try {
        let body=''
        for await (const chunk of req) body+=chunk
        await respond(res,JSON.parse(body),run)
      } catch {res.writeHead(500);res.end()}
    })
    let child
    t.after(async()=>{
      run.gate?.resolve()
      if (child?.pid && child.exitCode===null && !child.signalCode) {
        const exit=once(child,'exit')
        child.kill()
        await exit
      }
      model.closeAllConnections()
      model.close()
      f.close()
    })
    model.listen(0,'127.0.0.1')
    await once(model,'listening')
    const modelURL='http://127.0.0.1:'+model.address().port+'/anthropic'
    const app=process.env.DSH_NEXT_DIR || join(process.env.LOCALAPPDATA,'Programs','DSH NEXT')
    const exe=join(app,'DSH NEXT.exe')
    const argv=['--expose-internals',join(app,'resources','app.asar','lib','desktop-cli.js'),'--profile','web']
    const options={cwd:dir,env:isolatedEnvironment(dir,modelURL),windowsHide:true,stdio:'ignore'}
    const init=spawnSync(exe,[...argv,'--dump-config'],{...options,timeout:10000})
    if (init.error) throw init.error
    assert.equal(init.status,0,'Failed to create an isolated DSH web profile')
    const {token}=mode==='existing'?await f.api('/panel-card',{id:'agent-dsh-qa',name:'DSH QA',
      revision:0,signal:'pull',wake:false,access:'http',capabilities:{send:true},project_source:'host'}):{}
    prepareProfile(dir,f.url,token,modelURL)
    child=spawn(exe,[...argv,'--no-open','--host','127.0.0.1','--port','0'],options)
    async function until(label,check) {
      for(let i=0;i<80 && child.exitCode===null;i++){
        if (await check()) return
        await delay(200)
      }
      assert.fail(label+' (observed tools '+run.steps.join(', ')+')')
    }
    const card=async()=>(await f.api('/panel-home')).cards.find(c=>c.name==='DSH QA')
    await until('DSH plugin did not announce',async()=> (await card())?.handoff_recent)
    const identity=await card(), id=identity.id
    if(mode==='register'){
      assert.equal(run.registered,true)
      assert.equal(identity.adapter.kind,'listener')
      await f.api('/panel-card',{...identity,capabilities:{send:true},wake:true})
    }
    const {projects,catalog_version}=await f.api('/panel-agent-projects?id='+id)
    assert.ok(Array.isArray(projects))
    const params={agents:[id],omit:['codex','zcode']}
    if(mode==='register') {
      const project=projects.find(p=>p.sessions.some(s=>s.session_id==='qa-register'))
      assert.ok(project,'Missing registration session in the DSH workspace')
      params.agent_projects={[id]:{mode:'existing',project_id:project.project_id,session_id:'qa-register',catalog_version}}
    }
    run.group=await f.create('DSH QA',params)
    run.scope_session=f.db.prepare('SELECT scope FROM group_agents WHERE group_id=? AND agent=?').get(run.group,id).scope
    const send=async label=>{
      const marker='[FoxHub QA] '+label
      const {message}=await f.api('/v1/groups/'+run.group+'/send',{body:marker,mentions:[id]})
      run.jobs.push({marker,seq:message.seq,reply:'DSH-RUNTIME-OK-'+label})
    }
    const delivery=f.db.prepare('SELECT state,transport FROM deliveries WHERE role=? AND message_seq=?')
    await send('idle')
    if (run.gate) {
      await until('first turn did not read the first message',()=>run.busy)
      await send('busy')
      await until('second message was not queued during the first turn',()=>
        delivery.get(id,run.jobs[1].seq)?.state==='sent')
      assert.equal(delivery.get(id,run.jobs[0].seq).state,'sent')
      assert.deepEqual(run.steps,['foxhub_read'])
      run.gate.resolve()
    }
    const replies=f.db.prepare('SELECT seq FROM messages WHERE sender=? AND group_id=? AND body=?')
    for (const {seq,reply} of run.jobs) {
      await until('missing reply '+reply,()=>replies.get(id,run.group,reply))
      assert.equal(delivery.get(id,seq).state,'acknowledged')
      assert.equal(delivery.get(id,seq).transport,'hand-off')
      assert.equal(replies.all(id,run.group,reply).length,1)
    }
    assert.deepEqual(run.steps,run.jobs.flatMap(()=>['foxhub_read','foxhub_ack','foxhub_send']))
    const sessions=join(dir,'.dsh','sessions')
    const target=mode==='register'?'qa-register':'foxhub-local-'
    const logs=readdirSync(sessions,{recursive:true}).filter(n=>n.endsWith('.jsonl.zstd') && n.includes(target))
    assert.equal(logs.length,1)
    const text=zstdDecompressSync(readFileSync(join(sessions,logs[0]))).toString()
    const events=text.split('\n').filter(Boolean).map(s=>JSON.parse(s))
    for (const {marker} of run.jobs) {
      const copies=type=>events.filter(e=>e.type===type && JSON.stringify(e.data?.inserted || e.data).includes(marker))
      assert.equal(copies('agent/inbox/spliced').length,1)
      assert.equal(copies('user/message').length,1)
    }
  })

// SPDX-License-Identifier: AGPL-3.0-only
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {History} from '../lib/bridge.js'
import {settings} from '../lib/client.js'
import {Desktop} from '../lib/desktop.js'
import {prepare} from '../manage.mjs'

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(),'foxhub-dsh-'))
  t.after(() => rm(dir,{recursive:true,force:true}))
  return dir
}

test('default origin matches the public Hub, only local origins are accepted',()=>{
  assert.equal(settings().origin,'http://127.0.0.1:43132')
  for (const url of ['http://example.com','http://localhost/path','http://x@127.0.0.1','https://localhost']) {
    assert.throws(()=>settings({url}))
  }
  assert.notEqual(settings({slot:'a'}).key,settings({slot:'b'}).key)
})

test('migration carries only origin and slot, without overwriting a destination', async t=>{
  const dir = await temporary(t)
  const src = join(dir,'old')
  await mkdir(src)
  await writeFile(join(src,'cordis.patch.yml'),[
    '  FOXHUB_URL: http://localhost:45678',
    '  FOXHUB_SLOT: "existing"',
    '  FOXHUB_TOKEN: cannot-copy'
  ].join('\n'))
  const dest = join(dir,'local')
  await prepare(src,dest)
  const patch = await readFile(join(dest,'cordis.patch.yml'),'utf8')
  assert.match(patch,/url: http:\/\/localhost:45678/)
  assert.match(patch,/slot: "existing"/)
  assert.match(patch,/legacy: true/)
  assert.doesNotMatch(patch,/cannot-copy|FOXHUB_TOKEN/)
  await assert.rejects(prepare(src,dest),/EEXIST/)
})

test('bounded cache serializes concurrent appends, deduplicates, and isolates scopes', async t=>{
  const dir = await temporary(t)
  const history = new History(dir,2)
  await Promise.all([3,1,2,2].map(seq=>history.save('one',[{seq}])))
  assert.deepEqual(await history.rows('one'),[{seq:2},{seq:3}])
  assert.deepEqual(await history.rows('two'),[])
  assert.deepEqual(await new History(dir,0).rows('one'),[])
})

test('project-only discovery never queries local session titles or identifiers',async ()=>{
  const workspace={id:'a',title:'Work',get sessionIds(){assert.fail('sessions requested')}}
  const ctx={workspaceRegistry:{list:()=>[workspace]},sessionController:{list(){assert.fail('titles requested')}}}
  const desktop=new Desktop(ctx,settings(),new AbortController().signal)
  assert.deepEqual(await desktop.project({type:'list_projects',include_sessions:false}),
    {projects:[{project_id:'a',name:'Work',sessions:[]}]})
})

test('project allowlist, title projection, hidden sessions and workspace membership',async ()=>{
  const rows = [{id:'a',title:'Public',sessionIds:['s','old','child']},{id:'b',title:'Private',sessionIds:[]}]
  const ctx = {
    sessionController:{list:async()=>({items:[{sessionId:'s',projections:{values:{title:'Visible'}}},
      {sessionId:'old'},{sessionId:'child',origin:'subagent'}]})},
    workspaceRegistry:{list:()=>rows,get:id=>rows.find(w=>w.id===id),archivedSessionIds:['old']}
  }
  const desktop = new Desktop(ctx,settings({projects:['a']}),new AbortController().signal)
  assert.deepEqual(await desktop.catalog(),[{project_id:'a',name:'Public',sessions:[{session_id:'s',title:'Visible'}]}])
  assert.throws(()=>desktop.workspace('b'))
  assert.throws(()=>desktop.validate({project:{project_id:'a',session_id:'old'}},'old'))
  assert.notEqual(desktop.target({scope:'one'}),desktop.target({scope:'two'}))
})

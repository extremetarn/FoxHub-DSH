// SPDX-License-Identifier: AGPL-3.0-only
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { check, Client, fileId, maxBytes, settings } from './lib/client.js'
import { Desktop } from './lib/desktop.js'
import { Bridge, History } from './lib/bridge.js'
import { handoffIssue } from './lib/handoff.js'

export const name = 'foxhub-host'
export const inject = ['tools','credentials','sessionController','workspaceRegistry','sessionPersistence',
  'sessions','workingDirectory','fs']
const str = {type:'string'}
const integer = {type:'integer'}
const strings = {type:'array',items:str}
const scopeParam = {scope_session:{type:'string',description:'Current FoxHub scope from foxhub_status or delivery.'}}
const output = {schema:{type:'object'}, render:(_,value) => [{type:'text',text:JSON.stringify(value)}]}
const positive = n => check(Number.isSafeInteger(n) && n > 0,'Expected positive integer')
const localPath = path => check(typeof path === 'string' && !/^(?:[a-z]:|[\\/])|[:\x00-\x1f]|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(path)
  && !!path.trim(), 'Use a relative path inside the workspace')

export function registerTools(ctx, bridge, ready) {
  const {desktop, client, history} = bridge
  async function workspaceFile(agent,path,signal) {
    localPath(path)
    const cwd = await ctx.workingDirectory.ensure(agent,signal)
    const root = await ctx.fs.resolve('.',{cwd,signal})
    const target = await ctx.fs.resolve(path,{cwd,signal})
    check(ctx.fs.contains(root,target),'Path resolves outside the working directory')
    return target
  }
  const add = (name,description,properties,required,run,scoped = true) => {
    ctx.tools.register({
      name:'foxhub_' + name, description, output,
      host:['upload','download'].includes(name) ? 'bound' : 'independent', timeoutMs:45000,
      parameters:{type:'object',additionalProperties:false,
        properties:scoped ? {...scopeParam,...properties} : properties,
        required:scoped ? ['scope_session',...required] : required},
      async execute(args,exec) {
        const agent = exec.agent
        check(agent?.id && agent.id === agent.session.id,'Calling DSH session required')
        await ready
        const signal = AbortSignal.any([exec.signal,bridge.signal].filter(Boolean))
        signal.throwIfAborted()
        const scope = args.scope_session
        if (scoped) await bridge.binding(agent.id,scope,signal)
        const recheck = () => bridge.binding(agent.id,scope,signal)
        return run(args,{agent,scope,signal,recheck})
      }
    })
  }
  if (!client.options.legacy) add('register','Only on explicit owner request, register a new local card once. Never replaces an existing identity.',
    {name:str},['name'],async (args,{signal}) => {
      const result = await client.register(ctx.credentials,args.name,signal)
      bridge.start()
      return result
    },false)
  add('status','Show card, listener health and only this DSH session’s active group, scope and member IDs.',
    {},[],async (_,{agent,signal}) => {
      const profile = await client.call('me?handoff=v1',undefined,signal)
      const {groups,card} = profile
      const {projects,...identity} = card
      const active = groups.filter(group => {
        try { desktop.validate(group,agent.id); return true } catch { return false }
      })
      const health = {...bridge.health}
      const issue = handoffIssue(profile)
      if (issue) health.handoff = issue
      return {card:identity,groups:active,health}
    },false)
  add('tune','Update this card’s public profile only on owner request. Use the revision from status.',
    {revision:integer,name:str,profile:str,avatar:{oneOf:[str,{type:'null'}]}},['revision'],
    async ({revision,name,profile,avatar},{signal}) =>
      client.call('me',{revision,name,profile,avatar},signal))
  for (const mode of ['read','wait']) {
    add(mode,mode === 'read' ? 'Read pending messages without ACK. Use after=seq−1 for one delivery.' :
      'Wait up to 20 seconds for pending wake messages, without ACK.',{after:integer},[],
    async ({after = 0},{scope,signal,recheck}) => {
      positive(after + 1)
      if (await bridge.waitForReceipt(scope,after,signal)) await recheck()
      const query = new URLSearchParams({scope_session:scope,after,timeout:20})
      const page = await client.call((mode === 'read' ? 'inbox?' : 'wait?') + query,undefined,signal)
      await history.save(scope,page.messages)
      for (const m of page.messages) bridge.read.set(scope + '/' + m.seq,m)
      return page
    })
  }
  add('ack','Confirm receipt only after reading the full message via foxhub_read or foxhub_wait. This does not mark work complete.',
    {seq:integer},['seq'],async ({seq},{scope,signal}) => {
      positive(seq)
      const key = scope + '/' + seq
      check(bridge.read.has(key) || bridge.acked.has(key),'Read the pending message first')
      const result = await client.call('ack',{scope_session:scope,seq},signal)
      bridge.read.delete(key)
      bridge.acked.add(key)
      if (bridge.acked.size > 500) bridge.acked.delete(bridge.acked.values().next().value)
      return result
    })
  add('history','Read this binding’s local cache of received and sent messages, including acknowledged messages. Not full server history.',
    {before:integer,limit:integer},[],async ({before = Number.MAX_SAFE_INTEGER,limit = 20},{scope}) => {
      positive(before); positive(limit)
      const rows = (await history.rows(scope)).filter(m => m.seq < before)
      const messages = rows.slice(-Math.min(50,limit))
      return {messages,has_more:rows.length > messages.length}
    })
  add('send','Send once with user authorization. Use mentions=[] for owner only. Retry with identical key, body, mentions and file_ids. Never auto-relay.',
    {body:str,mentions:strings,idempotency_key:str,file_ids:strings},['body','mentions','idempotency_key'],
    async ({body,mentions,idempotency_key,file_ids = []},{scope,signal}) => {
      check(typeof idempotency_key === 'string' && idempotency_key.trim() && idempotency_key.length <= 128,
        'Stable idempotency key required')
      for (const id of file_ids) {
        fileId(id)
        check(bridge.uploads.get(id) === scope,'Use an upload from this binding')
      }
      const result = await client.call('send',{scope_session:scope,body,mentions,idempotency_key,file_ids},signal)
      try { await history.save(scope,[result.message]) }
      catch { return {message:result.message,warning:'Sent, local history write failed'} }
      return {message:result.message,replayed:!!result.replayed}
    })
  add('upload','Upload an explicitly authorized workspace file (≤32 MiB). Attach the returned file.id via foxhub_send.',
    {path:str},['path'],async ({path},{agent,scope,signal,recheck}) => {
      const target = await workspaceFile(agent,path,signal)
      const info = await ctx.fs.stat(target,signal)
      check(info?.type === 'file' && info.size > 0 && info.size <= maxBytes,'Expected a nonempty file ≤32 MiB')
      const bytes = await ctx.fs.readBytes(target,signal,maxBytes)
      await recheck()
      const result = await client.upload(basename(target.displayPath),bytes,signal)
      bridge.uploads.set(result.file.id,scope)
      return result
    })
  add('download','Save a received attachment (≤32 MiB) at a new relative workspace path. Does not overwrite.',
    {id:str,path:str},['id','path'],async ({id,path},{agent,scope,signal,recheck}) => {
      fileId(id)
      const allowed = m => m.scope_session === scope && m.file_ids?.includes(id)
      check([...bridge.read.values()].some(allowed) || (await history.rows(scope)).some(allowed),
        'Read the attachment message in this scope first')
      const target = await workspaceFile(agent,path,signal)
      const bytes = await client.download(id,signal)
      await recheck()
      const policy = ctx.get('sandboxPolicy')?.resolve({session:agent.session})
      check(ctx.fs.sandboxMode === undefined || policy,'Missing filesystem sandbox policy')
      await ctx.fs.writeBytes(target,bytes,{kind:'createIfAbsent'},signal,policy)
      return {path:ctx.fs.processPath(target),size:bytes.length}
    })
}

export function apply(ctx,config) {
  const options = settings(config)
  const root = join(homedir(),'.dsh','foxhub',options.key)
  options.chatRoot = join(root,'chats')
  const stop = new AbortController()
  const client = new Client(options,stop.signal)
  const desktop = new Desktop(ctx,options,stop.signal)
  const bridge = new Bridge(client,desktop,new History(join(root,'history'),options.limit))
  ctx.effect(() => {
    const ready = client.connect(ctx.credentials).then(configured => {
      if (configured && !stop.signal.aborted) bridge.start()
    }).catch(() => { ctx.logger.warn('FoxHub credential unavailable. Check slot and reload.') })
    registerTools(ctx,bridge,ready)
    return async () => {
      stop.abort()
      await ready
      await bridge.running
    }
  })
}

// SPDX-License-Identifier: AGPL-3.0-only
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { check, hash } from './client.js'

export class History {
  constructor(dir, limit) {
    check(Number.isInteger(limit) && limit >= 0 && limit <= 2000, 'Invalid history limit')
    this.dir = dir
    this.limit = limit
    this.tail = Promise.resolve()
  }
  file(scope) { return join(this.dir, hash(scope) + '.json') }
  async rows(scope) {
    if (!this.limit) return []
    try { return JSON.parse(await readFile(this.file(scope),'utf8')).slice(-this.limit) }
    catch (error) { if (error.code === 'ENOENT') return []; throw error }
  }
  save(scope, messages) {
    if (!this.limit || !messages.length) return
    const pending = this.tail.then(async () => {
      const rows = new Map((await this.rows(scope)).map(m => [m.seq,m]))
      for (const m of messages) rows.set(m.seq,m)
      const file = this.file(scope)
      await mkdir(this.dir,{recursive:true,mode:0o700})
      await writeFile(file + '.tmp',JSON.stringify([...rows.values()].sort((a,b) => a.seq-b.seq)
        .slice(-this.limit)),{mode:0o600})
      await rename(file + '.tmp',file)
    })
    this.tail = pending.catch(() => {})
    return pending
  }
}

export class Bridge {
  constructor(client, desktop, history) {
    this.client = client
    this.desktop = desktop
    this.history = history
    this.signal = desktop.signal
    this.seen = new Set()
    this.uploads = new Map()
    this.read = new Map()
    this.acked = new Set()
    this.initialized = new Set()
    this.health = {}
  }
  async binding(id, scope, signal) {
    const {groups} = await this.client.call('me',undefined,signal)
    const matches = groups.filter(g => this.desktop.target(g) === id)
    check(matches.length === 1 && matches[0].scope === scope, 'No matching active FoxHub binding')
    this.desktop.validate(matches[0],id)
    return matches[0]
  }
  async nextTask() {
    const {task} = await this.client.call('project-task?timeout=20')
    if (!task) return
    let result
    try { result = await this.desktop.project(task) }
    catch {
      // Never disclose local paths or host exceptions as project metadata.
      result = {error:task.type === 'list_projects' ? 'DSH 项目列表不可用，请检查清单大小与工作区权限' :
        'DSH 无法在所选项目中建会话，请检查工作区与归档状态'}
    }
    await this.client.call('project-result',{task_id:task.task_id,...result})
    if (result.session_id) await this.initialize(result.session_id,task.scope_session)
  }
  async initialize(id,scope) {
    if (this.initialized.has(scope)) return
    const current = () => this.binding(id,scope)
    try {
      if (!this.desktop.ownsNewSession(await current())) return
      await this.desktop.startFirstTurn(id,current)
      this.initialized.add(scope)
      delete this.health.initialization
    } catch {
      // The Hub has already committed this binding. Retry only the local turn.
      this.health.initialization = 'Could not start the first DSH turn'
    }
  }
  async recoverBlankSessions(groups) {
    const pending = groups.filter(g => this.desktop.ownsNewSession(g) && !this.initialized.has(g.scope))
    if (!pending.length) return
    const {items} = await this.desktop.ctx.sessionController.list({},this.signal)
    const blank = new Map(items.map(item => [item.sessionId,item.blank]))
    for (const g of pending) {
      const id = g.project.session_id
      if (blank.get(id) === true) await this.initialize(id,g.scope)
      else if (blank.get(id) === false) this.initialized.add(g.scope)
    }
  }
  async deliver(message) {
    const scope = message.scope_session
    const {groups,card} = await this.client.call('me')
    const group = groups.find(g => g.scope === scope && g.group_id === message.group_id)
    check(group && card.wake && card.signal === 'wait', 'Delivery no longer active')
    const id = this.desktop.target(group)
    check(group.project?.project_id === message.project?.project_id &&
      group.project?.session_id === message.project?.session_id, 'Project changed')
    await this.desktop.deliver(group,message, async () => {
      await this.binding(id,scope)
      const page = await this.client.call('inbox?' + new URLSearchParams({scope_session:scope,after:message.seq-1}))
      check(page.messages[0]?.id === message.id, 'Delivery no longer pending')
    })
    await this.history.save(scope,[message])
  }
  async receive(sweep) {
    let after = sweep ? 0 : this.cursor || 0
    const live = new Set()
    let groups
    if (sweep) {
      const profile = await this.client.call('me')
      check(profile.card.wake && profile.card.signal === 'wait', 'Wake disabled')
      groups = profile.groups
    }
    for (;;) {
      const page = await this.client.call((sweep ? 'inbox?' : 'wait?timeout=12&') + 'after=' + after)
      for (const m of page.messages) {
        this.signal.throwIfAborted()
        live.add(m.id)
        if (this.seen.has(m.id)) continue
        try {
          await this.deliver(m)
          this.seen.add(m.id)
          delete this.health.delivery
        } catch {
          this.health.delivery = 'Pending message ' + m.seq + ' will be checked again'
        }
      }
      after = page.next_cursor
      if (!page.has_more) break
    }
    if (sweep) this.seen = new Set([...this.seen].filter(id => live.has(id)))
    this.cursor = after
    if (sweep) await this.recoverBlankSessions(groups)
  }
  async loop(name, action) {
    let failures = 0
    while (!this.signal.aborted) {
      try {
        await action()
        failures = 0
        delete this.health[name]
      } catch (error) {
        if (this.signal.aborted) return
        const reason = error.status ? 'HTTP ' + error.status : 'unavailable'
        if (reason !== this.health[name]) this.desktop.ctx.logger.warn('FoxHub ' + name + ': ' + reason)
        this.health[name] = reason
        await delay(Math.min(15000, 1000 * 2 ** failures++),undefined,{signal:this.signal}).catch(() => {})
      }
    }
  }
  start() {
    if (this.running) return
    let sweepAt = 0
    this.running = Promise.all([
      this.loop('projects',() => this.nextTask()),
      this.loop('messages',async () => {
        const sweep = Date.now() >= sweepAt
        await this.receive(sweep)
        if (sweep) sweepAt = Date.now() + 30000
      })
    ])
  }
}

// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'

export const hash = value => createHash('sha256').update(value).digest('hex')
export const maxBytes = 32 * 1024 * 1024
export const check = (ok, reason) => { if (!ok) throw new Error(reason) }
export const validToken = token => check(/^[0-9a-f]{64}$/.test(token), 'Invalid FoxHub credential')
export const fileId = id => check(typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id), 'Invalid file id')

export function settings(config = {}) {
  const url = new URL(config.url || 'http://127.0.0.1:43132')
  check(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)
    && url.href === url.origin + '/', 'FoxHub requires a loopback HTTP origin')
  const slot = config.slot || 'desktop'
  check(/^[a-zA-Z0-9_-]{1,80}$/.test(slot), 'Invalid slot')
  const key = hash(url.origin + '/' + slot)
  check(!config.projects || (Array.isArray(config.projects) && config.projects.every(p => typeof p === 'string')), 'Invalid projects')
  return { origin: url.origin, key, record: 'foxhub/card-' + key, legacy: config.legacy === true,
    directory: join(homedir(), '.foxhub-agents'), limit: config.historyLimit ?? 300,
    projects: config.projects }
}

export async function legacyToken(options) {
  const token = (await readFile(join(options.directory, options.key + '.token'), 'utf8')).trim()
  validToken(token)
  return token
}

export class Client {
  #token
  constructor(options, signal) {
    this.options = options
    this.signal = signal
  }
  async connect(credentials) {
    const opts = this.options
    if (opts.legacy) this.#token = await legacyToken(opts)
    else this.#token = (await credentials.readRecord(opts.record))?.payload?.token
    if (this.#token !== undefined) validToken(this.#token)
    return !!this.#token
  }
  async register(credentials, name, signal) {
    check(!this.options.legacy && !this.#token, 'Already configured')
    check(typeof name === 'string' && name.trim(), 'Missing name')
    let card
    await credentials.modifyRecord(this.options.record, async current => {
      check(!current, 'Occupied card slot')
      const result = await this.call('register', {name, access:'http', project_source:'host',
        signal:'wait', wake:true}, signal)
      validToken(result.token)
      card = result.card
      return { kind:'grant', payload:{token:result.token} }
    })
    check(await this.connect(credentials), 'Failed to load saved card')
    return {card}
  }
  async request(path, method, body, type, signal) {
    const headers = {}
    if (path !== '/v1/agent/register') {
      check(this.#token, 'Link an existing card or call foxhub_register')
      headers.authorization = 'Bearer ' + this.#token
    }
    if (type) headers['content-type'] = type
    const response = await fetch(this.options.origin + path, {
      method, body, headers, redirect:'error',
      signal: AbortSignal.any([this.signal, signal, AbortSignal.timeout(35000)].filter(Boolean))
    })
    if (!response.ok) {
      const detail = (await response.json().catch(() => ({}))).error
      const error = new Error('FoxHub HTTP ' + response.status + ' ' + String(detail || '').slice(0,240))
      error.status = response.status
      throw error
    }
    return response
  }
  async call(route, data, signal) {
    const post = data !== undefined
    const response = await this.request('/v1/agent/' + route, post ? 'POST' : 'GET',
      post ? JSON.stringify(data) : undefined, post ? 'application/json' : undefined, signal)
    return response.json()
  }
  async upload(name, bytes, signal) {
    check(bytes.byteLength <= maxBytes, 'File exceeds 32 MiB')
    const response = await this.request('/v1/files?name=' + encodeURIComponent(name),
      'POST', bytes, 'application/octet-stream', signal)
    return response.json()
  }
  async download(id, signal) {
    fileId(id)
    const response = await this.request('/v1/files/' + id + '/download', 'GET', undefined, undefined, signal)
    const chunks = []
    let size = 0
    for await (const chunk of response.body) {
      size += chunk.byteLength
      check(size <= maxBytes, 'File exceeds 32 MiB')
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  }
}

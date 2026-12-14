// SPDX-License-Identifier: AGPL-3.0-only
// Local operator CLI. No plugin-manager or owner-panel access.
import { readFile, writeFile, mkdir, cp } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { check, Client, settings } from './lib/client.js'

export async function prepare(source, destination) {
  const text = await readFile(join(source,'cordis.patch.yml'),'utf8')
  const field = key => {
    const values = [...text.matchAll(new RegExp('^\\s*' + key + ':\\s*[^\\S\\r\\n]*[\\x27"]?([^\\s\\x27"]+)[\\x27"]?\\s*$','gm'))]
    check(values.length === 1,'Missing or ambiguous ' + key)
    return values[0][1]
  }
  const slot = field('FOXHUB_SLOT')
  const opts = settings({url:field('FOXHUB_URL'),slot})
  const target = resolve(destination)
  const manifest = JSON.parse(await readFile(join(import.meta.dirname,'package.json'),'utf8'))
  await mkdir(target)
  for (const file of ['package.json',...manifest.files]) {
    const original = join(import.meta.dirname,file)
    if (file === 'cordis.patch.yml') {
      const patch = (await readFile(original,'utf8'))
        .replace('slot: desktop','slot: "' + slot + '"')
        .replace('legacy: false','legacy: true')
        .replace(/url: [^\r\n]+/,'url: ' + opts.origin)
      await writeFile(join(target,file),patch,{flag:'wx'})
    } else await cp(original,join(target,file),{recursive:true,errorOnExist:true,force:false})
  }
  return {bundle:target}
}

function policy(card) {
  const {access,signal,wake,project_source,projects} = card
  return {access,signal,wake:!!wake,project_source,...(projects ? {projects} : {})}
}
export async function change(client, mode, id, backup) {
  const {card} = await client.call('me')
  check(id && id === card.id && card.self_managed, 'Verify the card ID and self-management permission')
  const next = {access:'http',project_source:'host',signal:'wait',wake:true}
  if (mode === 'enable') {
    check(!isDeepStrictEqual(policy(card),next),'Already enabled')
    await writeFile(backup,JSON.stringify({id,revision:card.revision,previous:policy(card)},null,2),
      {mode:0o600,flag:'wx'})
    await client.call('me',{revision:card.revision,...next})
  } else {
    check(mode === 'restore','Invalid command')
    const saved = JSON.parse(await readFile(backup,'utf8'))
    check(saved.id === id && saved.revision + 1 === card.revision &&
      isDeepStrictEqual(policy(card),next),'Card changed. Review backup manually.')
    Object.assign(next,policy(saved.previous))
    await client.call('me',{revision:card.revision,...next})
  }
  const verified = (await client.call('me')).card
  check(verified.id === id && verified.revision === card.revision + 1 && isDeepStrictEqual(policy(verified),next),
    'Verify card status')
  return summary(verified)
}
function summary({id,name,revision,access,signal,wake,project_source}) {
  return {id,name,revision,access,signal,wake,project_source}
}
async function main([mode,arg,backup]) {
  if (mode === 'prepare') return prepare(arg || join(homedir(),'dsh-plugins','foxhub-mcp'),backup || 'foxhub-host-local')
  check(['status','enable','restore'].includes(mode),'Use prepare | status | enable <id> <backup> | restore <id> <backup>')
  const patch = await readFile(join(import.meta.dirname,'cordis.patch.yml'),'utf8')
  check(patch.includes('legacy: true'),'Run from the prepared local bundle')
  const client = new Client(settings({legacy:true,slot:patch.match(/slot: "([^"]+)"/)?.[1],
    url:patch.match(/url: (\S+)/)?.[1]}))
  await client.connect()
  if (mode === 'status') return summary((await client.call('me')).card)
  check(backup,'Specify a private backup file path')
  return change(client,mode,arg,resolve(backup))
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).then(value => console.log(JSON.stringify(value))).catch(e => {
    console.error(e.message)
    process.exitCode = 1
  })
}

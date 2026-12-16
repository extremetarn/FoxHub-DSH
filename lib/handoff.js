// SPDX-License-Identifier: AGPL-3.0-only
import {setTimeout as delay} from 'node:timers/promises'
import {check} from './client.js'

export const pluginCard = card => card?.adapter?.transport === 'hand-off' && !!card.capabilities?.send
export function handoffIssue({card,handoff}) {
  if (!pluginCard(card)) return
  if (handoff?.preflight !== true) return 'Update FoxHub for guarded hand-offs or switch this card back to listener mode.'
  if (card.capabilities.read_state) return 'DSH queues busy sessions itself. Turn off read_state on this card to resume delivery.'
}
const sameBinding = (a,b) => a.scope === b.scope && a.group_id === b.group_id &&
  a.project?.project_id === b.project?.project_id && a.project?.session_id === b.project?.session_id
const deadline = (signal,ms) => AbortSignal.any([signal,AbortSignal.timeout(ms)])

// The receipt is idempotent by attempt. Neither the claim nor followup is retried here.
async function report(client, receipt, signal) {
  for (const pause of [0,150,500]) {
    if (pause) await delay(pause,undefined,{signal})
    try {
      return await client.call('result',receipt,deadline(signal,5000))
    } catch (error) {
      if (signal.aborted || pause === 500 || (error.status && error.status < 500)) throw error
    }
  }
}

export async function receiveHandoff(bridge, group, {timeout=12,signal=bridge.signal}={},onEnqueue) {
  const {client,desktop} = bridge
  const scope_session = group.scope
  check(Number.isInteger(timeout) && timeout >= 0 && timeout <= 25, 'Invalid signal timeout')
  const hint = await client.call('signal?' + new URLSearchParams({scope_session,timeout}),undefined,signal)
  check(hint.scope_session === scope_session && hint.group_id === group.group_id &&
    Number.isSafeInteger(hint.handoff_pending) && hint.handoff_pending >= 0, 'Invalid hand-off signal')
  if (!hint.handoff_pending) return {parked:'empty'}
  const {groups,card,handoff} = await client.call('me?handoff=v1',undefined,signal)
  check(handoff?.preflight === true, 'Update FoxHub for guarded hand-offs')
  const current = groups.find(g => sameBinding(g,group))
  check(current && card.id === hint.participant && pluginCard(card), 'Hand-off binding changed')
  // DSH queues followups itself. Do not invent an idle status for a card whose
  // owner explicitly requires a probe that this adapter does not implement.
  if (card.capabilities.read_state) return {parked:'target'}
  const {handed,parked,has_more} = await client.call('ready',{scope_session,limit:1},deadline(signal,5000))
  if (!handed.length) return {parked:parked || 'empty'}
  const [item] = handed
  const {seq,attempt} = item
  check(handed.length === 1 && Number.isSafeInteger(seq) && seq > 0 &&
    typeof attempt === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(attempt) &&
    typeof item.prompt === 'string' && item.prompt, 'Malformed hand-off')
  const hostSignal = deadline(signal,45000)
  const recheck = async () => {
    const binding = await bridge.binding(desktop.target(current),scope_session,hostSignal)
    check(sameBinding(binding,current), 'Hand-off binding changed')
    const query = new URLSearchParams({scope_session,seq,attempt})
    const claim = await client.call('inspect?' + query,undefined,hostSignal)
    if (claim.current === undefined) throw Object.assign(Error('Update FoxHub for guarded hand-offs'),{retryable:true})
    check(claim.current === true && claim.attempt === attempt, 'Hand-off no longer pending')
    hostSignal.throwIfAborted()
    onEnqueue?.(seq)
  }
  // A timeout may occur after the host received the input. Report uncertainty
  // and leave the next action with the operator. The host rechecks cancellation
  // before insertion even when a slow resolveAgent completes after this deadline.
  let verdict = {admission:'unknown',in_flight:'unknown'}
  const expired = new Promise((_,reject) => {
    if (hostSignal.aborted) reject(hostSignal.reason)
    else hostSignal.addEventListener('abort', () => reject(hostSignal.reason), {once:true})
  })
  try {
    const outcome = await Promise.race([desktop.handoff(current,item,recheck,hostSignal),expired])
    if (['accepted','rejected','unknown','failed'].includes(outcome?.admission)) {
      verdict = {admission:outcome.admission,
        in_flight:typeof outcome.in_flight === 'boolean' ? outcome.in_flight : 'unknown'}
      if (typeof outcome.reason === 'string' && /^[a-z0-9_]{1,60}$/.test(outcome.reason))
        verdict.reason = outcome.reason
    }
  } catch { /* No evidence of non-delivery. */ }
  const result = await report(client,{scope_session,seq,attempt,...verdict},bridge.signal)
  return {seq,attempt,state:result.delivery?.state ?? result.state,has_more}
}

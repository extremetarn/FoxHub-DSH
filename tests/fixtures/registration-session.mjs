// SPDX-License-Identifier: AGPL-3.0-only
// Only loaded by tests/dsh-runtime.mjs inside its disposable web profile.
export const name='foxhub-qa-registration'
export const inject=['sessionController','sessions','workspaceRegistry']
export function apply(ctx) {
  ctx.effect(()=>{
    const start=async()=>{
      const sessionId='qa-register'
      const {sessionController,sessions}=ctx
      const workspace=await ctx.workspaceRegistry.create(process.cwd(),'QA workspace')
      const session=await sessionController.create({sessionId,workspaceId:workspace.id})
      const {agent}=await sessionController.resolveAgent(session.sessionId)
      agent.followup({id:'qa-request',role:'user',source:{kind:'im',form:'relay'},
        content:[{type:'text',text:'[QA registration] Register a test card named DSH QA.'}]})
      await sessions.flush(agent.session)
    }
    const timer=setTimeout(()=>start().catch(()=>ctx.logger.warn('Could not start QA session')),500)
    return ()=>clearTimeout(timer)
  })
}

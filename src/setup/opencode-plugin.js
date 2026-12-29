// Stops opencode from changing a project that belongs to a baton crew. All decisions are made by the guard that Claude Code and Codex use too.
import { spawn } from 'node:child_process'

const GUARD = '@GUARD@'

const ask = input => new Promise(done => {
  const child = spawn('/bin/sh', [GUARD, 'opencode'], { stdio: ['pipe', 'pipe', 'pipe'] })
  let out = ''
  let problem = ''
  child.stdout.on('data', data => out += data)
  child.stderr.on('data', data => problem += data)
  child.stdin.on('error', () => {})
  child.once('error', () => done({}))
  child.once('close', code => {
    if (code === 2) return done({ permissionDecision: 'deny', permissionDecisionReason: problem.trim() })
    try {
      done(JSON.parse(out).hookSpecificOutput)
    } catch {
      done({})
    }
  })
  child.stdin.end(JSON.stringify(input))
})

export default {
  id: 'baton.guard',
  async setup(ctx) {
    // Subagents have sessions of their own, but the owner talks only to the first one.
    const find = async sessionID => {
      let session = await ctx.session.get({ sessionID })
      const cwd = session.location.directory
      const child = !!session.parentID
      while (session.parentID) session = await ctx.session.get({ sessionID: session.parentID })
      return { cwd, session_id: session.id, child }
    }
    // Without an answer about the session every tool of every project would fail.
    const place = sessionID => find(sessionID).catch(() => ({ cwd: process.cwd(), session_id: sessionID, child: false }))
    const rules = new Map()
    await ctx.session.hook('prompt', async event => {
      const { child, ...where } = await place(event.sessionID)
      const { additionalContext } = await ask({ hook_event_name: child ? 'SessionStart' : 'UserPromptSubmit', ...where, prompt: event.prompt.text })
      rules.set(event.sessionID, additionalContext)
    })
    await ctx.session.hook('context', event => {
      const text = rules.get(event.sessionID)
      if (text) event.system.push({ type: 'text', text })
    })
    await ctx.tool.hook('execute.before', async event => {
      const { child, ...where } = await place(event.sessionID)
      const { permissionDecision, permissionDecisionReason } = await ask({ hook_event_name: 'PreToolUse', ...where, tool_name: event.tool, tool_input: event.input })
      if (permissionDecision === 'deny') throw new Error(permissionDecisionReason)
    })
  },
}

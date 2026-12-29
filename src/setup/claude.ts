import { resolve } from 'node:path'
import type { Session } from '../agents/sessions.ts'
import { candidates, parseJsonc, projectFor } from '../config.ts'
import { policyOf } from '../policy.ts'
import type { Config, JournalEntry, Task } from '../types.ts'
import { readText, writeWithBackup } from './files.ts'
import { chainLimit } from './opencode.ts'

const HOOK_ARGS = 'take claude --hook'

export function claudeEnv(config: Config, port: number, token: string, dir: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const chain = config.defaultChain
  const policy = policyOf(config, { project: dir })
  const small = config.chains.fast && candidates(config, 'fast', policy).length ? 'fast' : chain
  // Header values are latin1, so the UTF-8 bytes of the path go one per character; the gateway decodes them back.
  // Claude Code trims the value, and the last byte of some letters («Р») looks like a space, hence the slash.
  const project = `x-baton-project: ${Buffer.from(`${dir}/`).toString('latin1')}`
  const env: NodeJS.ProcessEnv = {
    ...base,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    ANTHROPIC_AUTH_TOKEN: token,
    ANTHROPIC_CUSTOM_HEADERS: [base.ANTHROPIC_CUSTOM_HEADERS, project].filter(Boolean).join('\n'),
    ANTHROPIC_MODEL: chain,
    ANTHROPIC_DEFAULT_FABLE_MODEL: chain,
    ANTHROPIC_DEFAULT_OPUS_MODEL: chain,
    ANTHROPIC_DEFAULT_SONNET_MODEL: chain,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: small,
    CLAUDE_CODE_SUBAGENT_MODEL: chain,
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(chainLimit(config, chain, policy).context),
  }
  delete env.ANTHROPIC_API_KEY
  return env
}

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

export function setupClaudeTakeover(file: string, options: { launcher: string, remove?: boolean }): { backup?: string } {
  const text = readText(file)
  if (text === undefined && options.remove) return {}
  const settings = text?.trim() ? parseJsonc(text) as any : {}
  const hooks = settings.hooks ??= {}
  const others = (hooks.StopFailure ?? [])
    .map((group: any) => ({ ...group, hooks: (group.hooks ?? []).filter((hook: any) => !String(hook.command).includes(HOOK_ARGS)) }))
    .filter((group: any) => group.hooks.length)
  const ours = {
    matcher: 'rate_limit|billing_error',
    hooks: [{ type: 'command', command: `${shellQuote(options.launcher)} ${HOOK_ARGS}`, timeout: 60 }],
  }
  hooks.StopFailure = options.remove ? others : [...others, ours]
  if (!hooks.StopFailure.length) delete hooks.StopFailure
  if (!Object.keys(hooks).length) delete settings.hooks
  return { backup: writeWithBackup(file, JSON.stringify(settings, null, 2) + '\n') }
}

export async function takeoverFromHook(input: string, deps: {
  config: Config
  env?: NodeJS.ProcessEnv
  tasks(): Promise<Task[]>
  session(dir: string, id: string): Session | undefined
  submit(body: { dir: string, prompt: string, seed: JournalEntry[] }): Promise<Task>
}): Promise<Task | undefined> {
  let payload: any
  try {
    payload = JSON.parse(input)
  } catch {
    return undefined
  }
  const { cwd, session_id: id, error } = payload ?? {}
  if (typeof cwd !== 'string' || typeof id !== 'string' || !['rate_limit', 'billing_error'].includes(error)) return undefined
  // Agents that baton itself started are handed over by the runner, not by this hook.
  if ((deps.env ?? process.env).BATON_TASK || !projectFor(deps.config, cwd).autoTakeover) return undefined
  const dir = resolve(cwd)
  const busy = (await deps.tasks()).some(task => ['queued', 'running', 'waiting'].includes(task.state) && (task.dir === dir || task.project === dir))
  if (busy) return undefined
  const session = deps.session(dir, id)
  if (!session) return undefined
  return deps.submit({ dir, prompt: session.prompt, seed: session.entries })
}

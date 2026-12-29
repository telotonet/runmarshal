import { dirname, join, relative, resolve } from 'node:path'
import { classifyText } from '../classify.ts'
import { getConfig, parseJsonc, realPath, serviceOf } from '../config.ts'
import { COPIED, LET_IN, NO_MODEL, NOT_INSTALLED, OPEN_SERVICE, OPEN_SKILLS, signIn, UNSURE } from '../handoff.ts'
import { expandHome } from '../paths.ts'
import { calledAs, closedByName, insidePath, servicePlaces, settledPath, shellPatterns, wholeCopies } from '../permit.ts'
import { repoRoot } from '../git.ts'
import { gatewayModel } from '../policy.ts'
import { redact, redactAnswer } from '../secrets.ts'
import { modelEntry } from '../setup/opencode.ts'
import { GatewayError } from '../types.ts'
import type { AgentConfig, AgentDriver, AgentEvent, Failure, RunRequest } from '../types.ts'
import { below, projectRoot, skillIds } from '../skill-files.ts'
import { skillFlags, withSkills } from '../skills.ts'
import type { SkillFlags } from '../skills.ts'
import { insideOpencode, isCopied, opencodeAccounts, opencodeLogin } from './login.ts'
import { askSettings, binary, childEnv, clip, crashed, drive, parseLine, summarize, tokensOf, withReads } from './process.ts'

const MAX_RETRIES = 5
const LONG_WAIT_MS = 60_000

// Of two agents the first one could win.
const withoutAgent = (args: string[] = []) => args.filter((arg, index) => !/^--agent(?:=|$)/.test(arg) && args[index - 1] !== '--agent')

interface Rule { action: string, resource: string, effect: 'allow' | 'deny' }
const fits = (mask: string, name: string): boolean => new RegExp(`^${mask.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.')}$`, 's').test(name)
const covers = (what: string, name: string) => ({ action, resource }: Rule): boolean => fits(action, what) && fits(resource, name)

// The common instructions of the owner are not meant for models of other companies. opencode reads them in one go with those of the project,
// so that part of it is off, and our plugin gives those of the project alone.
const OWN_RULES = '-opencode.config.instruction'
const PROJECT_RULES = join(import.meta.dirname, 'opencode-rules')
// The part that makes the agent "plan" reminds it of its limits by a message. Next to any plugin that comes too late, during the first request:
// a second request follows for nothing, and after a refused one `opencode run` waits for ever until somebody takes the message.
// So that part is off, the agent is described here, and our plugin reminds it.
const OWN_PLAN = '-opencode.plan'
const PLAN = { mode: 'primary', permissions: [{ action: 'edit', resource: '*', effect: 'deny' }] }

interface Said { names: string[], lets(what: string, name: string): boolean, opens(name: string): boolean, rules: { from: string, files: string[] }[], skills: string[], agents: string[], main?: string }

/** What all the settings files say together: names of the servers, what some file lets in, the files with instructions, the skills of folders that they name, the owner's own agents and the main one. */
const settings = (config: AgentConfig, request: RunRequest): Promise<Said> =>
  askSettings([binary('opencode', config), 'debug', 'config', '--standalone'], config, request, (answer: any[]) => ({
    names: answer.flatMap(({ info }) => Object.keys(info?.mcp?.servers ?? {})),
    // Inside one file the last rule wins.
    lets: (what, name) => answer.some(({ info }) => (info?.policies ?? []).findLast(covers(what, name))?.effect === 'allow'),
    // Our own settings have no path, and our rules come after what is there.
    opens: name => answer.some(({ path, info }) => path && (info?.policies ?? []).findLast(covers('tool.use', name))?.effect === 'allow'),
    rules: answer.filter(({ path, info }) => path && info?.instructions?.length).map(({ path, info }) => ({ from: dirname(path), files: info.instructions })),
    skills: answer.flatMap(({ path, info }) => (info?.skills ?? []).filter((folder: string) => !/^https?:/.test(folder))
      .flatMap((folder: string) => [request.dir, ...(path ? [dirname(path)] : [])].flatMap(from => skillIds(resolve(from, expandHome(folder)))))),
    agents: ownAgents(answer, projectRoot(getConfig(), request.dir)),
    main: answer.findLast(({ info }) => info?.default_agent)?.info.default_agent,
  }))

/** Agents from outside the project, by name: the text of each is an instruction of the owner. Whoever only has another model set is not one of them. */
const ownAgents = (answer: any[], root?: string): string[] =>
  answer.filter(({ path }) => path && !(root !== undefined && `${realPath(path)}/`.startsWith(`${root}/`))).flatMap(({ path, info }) => info
    ? Object.entries<any>(info.agents ?? {}).filter(([, { system, description }]) => system || description).map(([name]) => name)
    : ['agent', 'agents', 'mode', 'modes'].flatMap(kind => below(join(path, kind), name => name.endsWith('.md')).map(file => relative(join(path, kind), file).replace(/\.md$/, ''))))

const stop = (message: string, scope: Failure['scope'] = 'provider'): never => { throw new GatewayError({ kind: 'auth', message, scope }) }

/** Whether the run may touch the service "anthropic". Never with a copied plan, and with a key only when the agent was given it. */
async function anthropic(config: AgentConfig, letIn: () => Promise<boolean>): Promise<boolean> {
  const service = serviceOf(config)
  // Asked every time: the owner may have signed in a minute ago.
  const accounts = await opencodeAccounts(config, true).catch(() => undefined)
  if (accounts && !accounts.some(isCopied)) return service === undefined || service === 'anthropic'
  if (service === 'anthropic') stop(accounts ? COPIED : UNSURE)
  // Without a model opencode takes any service it can reach, and that would be one nobody has chosen.
  if (service === undefined && accounts) stop(NO_MODEL)
  // Our own rule is the weakest one, so against this one nothing helps. Helpers have models of their own, whatever the agent was given.
  if (await letIn()) stop(accounts ? LET_IN : UNSURE)
  return false
}

/** Settings on top of the owner's own, with all his servers switched off except the allowed ones. */
async function closed(config: AgentConfig, request: RunRequest, skills: SkillFlags['opencode'] = {}): Promise<string> {
  const asked = settings(config, request)
  const [{ names, lets, opens, rules: configs, skills: theirs, agents, main }, withAnthropic] = await Promise.all([asked, anthropic(config, async () => (await asked).lets('provider.use', 'anthropic'))])
  // The same weakness as with the service: what a file lets in our rule cannot close.
  const given = request.skills?.given.map(({ id }) => id) ?? []
  // Without the name: this text goes to Telegram and to the hub. The sign-in is all right, so it is about this agent alone.
  if (request.skills && [...request.skills.hide.map(({ id }) => id), ...theirs.filter(id => !given.includes(id))].some(id => lets('skill.use', id))) stop(OPEN_SKILLS, 'model')
  // With comments, as opencode itself reads it.
  const own: any = parseJsonc(childEnv(config, request).OPENCODE_CONFIG_CONTENT || '{}')
  // The entry replaces the owner's one as a whole. Without a type and a command opencode ignores it, and the server stays on.
  const off = names.filter(name => !request.tools?.includes(name)).map(name => [name, { type: 'local', command: ['true'], disabled: true }])
  // Plugins add servers that no list shows, and only a rule stops them. The rule alone is not enough: any other settings file wins over it.
  // The service and other tasks' copies are closed for reading; of a shell only commands that name them, see docs/FACTORY.md.
  const open = [request.skills?.dir, ...request.materials ?? []].filter((path): path is string => !!path)
  const files = (paths: string[], effect: string) => paths.map(path => path.replaceAll('\\', '/').replace(/\/+$/, '')).flatMap(base =>
    ['read', 'external_directory'].flatMap(tool => [['tool.use', `${tool}:${base}`, effect], ['tool.use', `${tool}:${base}/*`, effect]]))
  // The last rule that fits decides: the service is closed whole, ours is opened, and what is closed by its name stays so.
  const ours = [request.dir, ...request.reads ?? [], ...open], places = servicePlaces(ours), named = closedByName(request.dir, request.reads, open)
  // A rule of any file is stronger than ours, and a project may bring one along.
  if ([...places, ...named].flatMap(calledAs).some(path => opens(`read:${path}/x`) || opens(`external_directory:${path}/*`))) stop(OPEN_SERVICE, 'model')
  const inside = [...wholeCopies([request.dir, ...request.reads ?? []]), ...ours.map(settledPath)].filter(path => places.some(top => insidePath(top, path)))
  // Inside the repository of the working folder opencode compares names relative to that folder.
  const root = repoRoot(request.dir), near = root === undefined ? [] : [...places, ...named].filter(path => insidePath(root, path)).map(path => relative(settledPath(request.dir), path))
  const closed = [...files(places.flatMap(calledAs), 'deny'), ...files(inside.flatMap(calledAs), 'allow'),
    ...files([...named.flatMap(calledAs), ...near], 'deny'),
    ...shellPatterns(request.dir, request.reads, open).map(seen => ['tool.use', `shell:${seen}`, 'deny'])]
  const rules = [['mcp.use', '*', 'deny'], ...(request.tools ?? []).map(name => ['mcp.use', name, 'allow']),
    ...(withAnthropic ? [] : [['provider.use', 'anthropic', 'deny']]),
    // The agent "plan" may not edit, but the helpers it calls may.
    ...(request.readonly ? [['tool.use', 'edit:*', 'deny']] : []),
    ...closed].map(([action, resource, effect]) => ({ action, resource, effect }))
  const { policies = [], ...copies } = skills
  // The one it works as he has chosen himself.
  const flags = config.args ?? [], as = request.readonly ? 'plan' : flags.flatMap((flag, index) => flag === '--agent' ? flags[index + 1] ?? [] : /^--agent=(.*)/.exec(flag)?.[1] ?? []).at(-1) ?? 'build'
  const personal = agents.filter(name => name !== as)
  // The settings of opencode know only the chains, so a model chosen by its name is described here.
  const chosen = gatewayModel(config)
  const model = chosen?.includes('/') && { [chosen]: modelEntry(getConfig(), chosen) }
  return JSON.stringify({
    ...own, ...(model && { providers: { ...own.providers, baton: { ...own.providers?.baton, models: { ...own.providers?.baton?.models, ...model } } } }), policies: [...own.policies ?? [], ...rules, ...policies], ...copies,
    ...(request.reads?.length ? { permission: { ...own.permission, external_directory: 'allow' } } : {}),
    agents: { ...own.agents, plan: { ...PLAN, ...own.agents?.plan, permissions: [...own.agents?.plan?.permissions ?? [], ...PLAN.permissions] }, ...Object.fromEntries(personal.map(name => [name, { disabled: true }])) },
    ...(main !== undefined && personal.includes(main) && { default_agent: 'build' }),
    plugins: [...own.plugins ?? [], OWN_RULES, OWN_PLAN, { package: PROJECT_RULES, options: { configs } }],
    mcp: { ...own.mcp, servers: { ...own.mcp?.servers, ...Object.fromEntries(off) } },
  })
}

/** The helpers of one run. Their own words and deeds never come here, only through the gateway. */
function crowd(mute: boolean) {
  const open = new Set<string>()
  let waited = 0 // jobs in the last wait
  const finish = (ids: string[]): AgentEvent[] => ids.map(id => {
    open.delete(id)
    return { type: 'helper', id, patch: { state: 'done' } }
  })
  const met = (id: string, name?: string, asked?: string): AgentEvent => {
    open.add(id)
    return { type: 'helper', id, patch: { state: 'working', ...(name && { name: redact(name) }), ...(asked && { asked: redact(asked) }), ...(mute && { mute }) } }
  }
  let count = 0
  return {
    any: () => count > 0,
    called({ status: ended, input, output, error, metadata }: any): AgentEvent[] {
      const { sessionID, status } = metadata?.metadata ?? metadata ?? {}, failed = ended === 'error'
      const text = String((failed ? error?.message ?? error : output) ?? ''), id = sessionID ?? /\bses_\w+/.exec(text)?.[0]
      if (!id) return []
      count++
      const events = [met(id, input?.description, input?.prompt)]
      // Its answer may speak of a background too.
      if (!failed && (status === undefined ? /^\s*The subagent is working in the background/.test(text) : status === 'running')) return events
      open.delete(id)
      return [...events, { type: 'helper', id, patch: { state: failed ? 'failed' : 'done', result: clip(text) } }]
    },
    /** The agent has nothing to do until one of these is ready. Whoever is not among them any more is. */
    waits(jobs: any[]): AgentEvent[] {
      waited = jobs.length
      const now = jobs.filter(({ kind }) => kind === 'subagent')
      const events = finish([...open].filter(id => !now.some(job => job.id === id)))
      for (const { id, title } of now) if (!open.has(id)) events.push(met(id, title))
      return now.length ? [...events, { type: 'waits', on: 'helpers', count: now.length }] : events
    },
    /** It works again. Only when it has waited for a single one is it known who has finished. */
    wakes(): AgentEvent[] {
      const one = waited === 1
      waited = 0
      return one ? finish([...open]) : []
    },
    end: () => finish([...open]),
  }
}

export const opencode: AgentDriver = {
  quiet: true,
  servers: async (config, request) => (await settings(config, request)).names,
  login: config => opencodeLogin(config),
  // Of a helper too `x-session-id` is that of its host.
  session(headers) {
    const [id, parent] = ['x-opencode-session-id', 'x-opencode-parent-session-id'].map(name => headers[name]).map(value => typeof value === 'string' && value ? value : undefined)
    return id === undefined ? undefined : { id, ...(parent !== undefined && { parent }) }
  },
  run(_id, config, request) {
    // A trial question comes without skills, and nobody else's model needs to hear of them then.
    const skills = skillFlags('opencode', request.skills ?? { given: [], hide: [] }, request.dir)
    // --standalone: with the shared background service a kill stops only the client, and env does not reach the run
    // Through the gateway the thoughts are heard as they come, and so are the helpers.
    const direct = gatewayModel(config) === undefined
    const argv = [binary('opencode', config), 'run', '--standalone', '--format', 'json', '--auto', ...(direct ? ['--thinking'] : []),
      // Without a title opencode shows the first message to its small model, which may belong to another service.
      '--title', `baton ${request.env?.BATON_TASK ?? ''}`.trim(),
      ...(config.model ? ['-m', config.model] : []),
      ...(request.resume ? ['-s', request.resume] : []),
      ...skills.args ?? [],
      ...(request.readonly ? [...withoutAgent(config.args), '--agent', 'plan'] : config.args ?? [])]
    const total = { input: 0, output: 0, cached: 0, cost: 0 }
    let session: string | undefined
    let reason: string | undefined
    let failure: Failure | undefined
    const helpers = crowd(direct)
    const partial = () => direct && helpers.any() && { partial: true as const }

    const inClaude = serviceOf(config) === 'claude-agent'
    const start = async () => {
      // Without a sign-in opencode only says that there is no such model.
      const login = inClaude && await insideOpencode(config)
      if (login === 'out' || login === 'missing') stop(login === 'out' ? signIn(config) : `${NOT_INSTALLED}: claude`)
      return { argv, env: { ...skills.env, OPENCODE_CONFIG_CONTENT: await closed(config, request, skills.opencode) } }
    }

    return drive(start, config, request, withReads(withSkills(request.prompt, skills), request.reads), {
      line(text) {
        const message = parseLine(text)
        if (!message) return {}
        const events: AgentEvent[] = []
        if (message.sessionID && message.sessionID !== session) {
          session = message.sessionID
          events.push({ type: 'session', id: message.sessionID })
        }
        const part = message.part
        if (message.type === 'step_start') events.push(...helpers.wakes())
        if (message.type === 'background_wait') events.push(...helpers.waits(message.jobs ?? []))
        if (message.type === 'reasoning' && part) events.push({ type: 'thought', text: redact(part.text ?? '') })
        if (message.type === 'text' && part?.text) events.push({ type: 'text', text: redact(part.text) })
        if (message.type === 'tool_use' && part?.state) {
          const id: string = part.id ?? part.callID
          const { status, input, output, error } = part.state
          events.push({ type: 'tool', name: part.tool, summary: summarize(input), id })
          events.push({ type: 'tool_end', id, ok: status !== 'error', output: clip(output ?? error?.message ?? error) })
          if (/^(?:subagent|task)$/.test(part.tool)) events.push(...helpers.called(part.state))
        }
        if (message.type === 'step_finish' && part) {
          reason = part.reason
          if (reason !== 'tool-calls') failure = undefined
          const tokens = part.tokens ?? {}
          total.cached += tokens.cache?.read ?? 0
          total.input += (tokens.input ?? 0) + (tokens.cache?.read ?? 0) + (tokens.cache?.write ?? 0)
          total.output += (tokens.output ?? 0) + (tokens.reasoning ?? 0)
          total.cost += part.cost ?? 0
          events.push({ type: 'spent', spent: { tokens: tokensOf(total), ...partial() } })
        }
        // It obeys any retry-after, even one of several days.
        if (message.type === 'retry' && (message.attempt > MAX_RETRIES || message.nextRetryAt - Date.now() > LONG_WAIT_MS)) {
          const { type, message: said, status, retryAfterMs } = message.error ?? {}
          return { events, stop: classifyText(String(said ?? type), { type, status, retryAfterMs }) }
        }
        if (message.type === 'error') {
          const { type, message: said, status, retryAfterMs, response } = message.error ?? {}
          const retry = retryAfterMs ?? response?.retryAfterMs
          failure = type === 'provider.no-route'
            // Right after a sign-in opencode does not know the models of Claude Code yet, and the next run finds them.
            ? { kind: inClaude ? 'unknown' : 'model', message: redactAnswer(String(said)), scope: 'model' }
            : classifyText(String(said ?? type), { type, status, retryAfterMs: retry })
        }
        return { events }
      },
      end(exit) {
        const { cost, ...usage } = total
        // the exit code is 0 even when the run broke off
        const broken = reason === undefined || reason === 'tool-calls'
        const events: AgentEvent[] = usage.input || usage.output ? [{ type: 'usage', usage, cost, ...(broken && { about: true as const }), ...partial() }] : []
        return {
          events: [...failure || broken ? [] : helpers.end(), ...events],
          failure: failure ?? (broken ? crashed(exit) : undefined),
        }
      },
    })
  },
}

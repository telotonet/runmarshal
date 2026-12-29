import assert from 'node:assert/strict'
import { test } from 'node:test'
import { candidates } from '../src/config.ts'
import { agentAllowed, describe, modelAllowed, modelForbidden, plainName, policyOf, resolveSelectors } from '../src/policy.ts'
import type { AgentConfig, Config, ProviderConfig } from '../src/types.ts'

const provider = (models: ProviderConfig['models'], extra: Partial<ProviderConfig> = {}): ProviderConfig => ({ type: 'openai', baseUrl: 'http://127.0.0.1:1/v1', models, ...extra })

const setup = (extra: Partial<Config> = {}): Config => ({
  port: 4141, defaultChain: 'best', defaultTeam: 'default', maxParallel: 3, maxLegs: 40, idleMinutes: 15,
  teams: {}, projects: {}, crews: {}, sources: {}, roles: {}, groups: {}, exclude: [],
  providers: {
    subq: provider({ savant: { id: 'subq-savant', name: 'Savant' } }, { name: 'SubQ' }),
    router: provider({ sonnet: { id: 'anthropic/claude-sonnet' }, free: { id: 'glm-5-Abliterated' }, qwen: { id: 'qwen4-max' } }),
    direct: provider({ big: { id: 'big' } }, { type: 'anthropic', baseUrl: 'https://api.anthropic.com' }),
  },
  chains: { best: ['subq/savant', 'router/free'], wild: ['router/free'] },
  agents: {
    opus: { type: 'claude', name: 'Claude Opus', model: 'claude-opus-5-6' },
    codex: { type: 'codex', model: 'gpt-6' },
    copilot: { type: 'opencode', model: 'github-copilot/claude-opus-5.5' },
    gpt: { type: 'opencode', model: 'openai/gpt-6' },
    pool: { type: 'opencode', name: 'Пул', model: 'baton/best' },
    wild: { type: 'opencode', model: 'baton/wild' },
    script: { type: 'command', command: ['sh', '-c', '/opt/bin/claude -p'] },
  },
  ...extra,
})

const left = (config: Config, exclude: string[]) => Object.keys(config.agents).filter(id => agentAllowed(config, policyOf({ ...config, exclude }), id))
const models = (config: Config, exclude: string[]) => Object.entries(config.providers).flatMap(([id, { models }]) =>
  Object.entries(models).filter(([key, spec]) => modelAllowed(policyOf({ ...config, exclude }), id, key, spec)).map(([key]) => `${id}/${key}`))

test('the phrase of the owner becomes three groups', () => {
  const config = setup()
  const exclude = ['group:uncensored', 'group:claude', 'group:codex']
  assert.deepEqual(resolveSelectors(config, 'расцензуренные модели, claude, codex подписочные'), exclude)
  assert.deepEqual(resolveSelectors(config, ['Расцензуренные модели', 'claude', 'codex подписочные']), exclude)
  assert.deepEqual(left(config, exclude), ['pool'])
  assert.deepEqual(models(config, exclude), ['subq/savant', 'router/qwen'])
})

test('Russian word forms of the built-in groups', () => {
  const forms: Record<string, string[]> = {
    'group:subscriptions': ['подписки', 'все подписки', 'подписочные', 'подписочных агентов', 'subscriptions'],
    'group:claude': ['Claude', 'клод', 'клода', 'Клодом', 'клауд', 'антропик', 'модели claude', 'исключи клода', 'без claude', 'подписку клода'],
    'group:codex': ['кодекс', 'кодекса', 'ChatGPT', 'подписочный кодекс'],
    'group:uncensored': ['расцензуренные', 'расцензуренных', 'все модели без цензуры', 'нецензурные', 'uncensored', 'аблитерированные'],
  }
  for (const [group, words] of Object.entries(forms)) for (const word of words) assert.deepEqual(resolveSelectors(setup(), word), [group], word)
  assert.deepEqual(resolveSelectors(setup(), 'клода и кодекс; подписки'), ['group:claude', 'group:codex', 'group:subscriptions'])
})

test('words: own group, agent, provider, type, then a model', () => {
  const config = setup({ groups: { 'Дорогие': ['agent:opus'] } })
  const cases: Record<string, string[]> = {
    'дорогие': ['group:Дорогие'], 'claude opus': ['agent:opus'], copilot: ['agent:copilot'], SubQ: ['provider:subq'], opencode: ['type:opencode'],
    qwen: ['model:*qwen*'], 'модели qwen4 max': ['model:*qwen4*max*'], 'Agent:Opus': ['agent:opus'], 'model:gpt*': ['model:gpt*'], 'group:Claude': ['group:claude'],
  }
  for (const [word, selectors] of Object.entries(cases)) assert.deepEqual(resolveSelectors(config, word), selectors, word)
  config.agents.subq = { type: 'opencode', model: 'baton/best' }
  assert.deepEqual(resolveSelectors(config, 'subq'), ['agent:subq', 'provider:subq'])
})

test('an unknown word is an error with close names, never a silent skip', () => {
  const config = setup()
  assert.throws(() => resolveSelectors(config, ['claude', 'savantt']), /^Error: Не нахожу «savantt»\. Похожее: Savant$/)
  assert.throws(() => resolveSelectors(config, 'agent:opuss'), /Claude Opus/)
  for (const word of ['абракадабра', 'agents', 'все модели', 'group:nope', 'type:gemini', 'best']) assert.throws(() => resolveSelectors(config, word), /Не нахожу/, word)
})

test('a ban on something that is gone can be named to lift it', () => {
  assert.throws(() => resolveSelectors(setup(), 'agent:gone'))
  assert.deepEqual(resolveSelectors(setup(), 'agent:gone', ['agent:gone']), ['agent:gone'])
})

test('groups cover every way to the same thing', () => {
  const config = setup()
  assert.deepEqual(left(config, ['group:subscriptions']), ['pool', 'wild'])
  assert.deepEqual(left(config, ['group:claude']), ['codex', 'gpt', 'pool', 'wild'])
  assert.deepEqual(models(config, ['group:claude']), ['subq/savant', 'router/free', 'router/qwen'])
  assert.deepEqual(left(config, ['group:codex']), ['opus', 'copilot', 'pool', 'wild', 'script'])
})

test('own groups extend the built-in ones, nest and survive a circle; a lost group forbids everything', () => {
  const config = setup({ groups: { uncensored: ['model:qwen*'], a: ['group:b', 'agent:opus'], b: ['group:a', 'type:codex'] } })
  assert.deepEqual(models(config, ['group:uncensored']), ['subq/savant', 'router/sonnet', 'direct/big'])
  assert.deepEqual(left(config, ['group:a']), ['copilot', 'gpt', 'pool', 'wild', 'script'])
  assert.deepEqual([left(config, ['group:gone']), models(config, ['group:gone'])], [[], []])
})

test('model patterns: key, upstream id, name, any case; a provider name counts only with a slash', () => {
  const config = setup()
  const gone = (pattern: string) => models(config, []).filter(name => !models(config, [`model:${pattern}`]).includes(name))
  assert.deepEqual(gone('*ABLIT*'), ['router/free'])
  assert.deepEqual(gone('Savant'), ['subq/savant'])
  assert.deepEqual(gone('subq-savant'), ['subq/savant'])
  assert.deepEqual(gone('*router*'), [])
  assert.deepEqual(gone('router/*'), ['router/sonnet', 'router/free', 'router/qwen'])
  assert.deepEqual(gone('glm.5*'), [], 'a dot is a dot')
})

test('an agent cannot slip past a model ban by a flag, a variable, its default or the gateway', () => {
  const allowed = (agent: AgentConfig, exclude: string[]) => {
    const config = setup({ agents: { x: agent }, exclude })
    return agentAllowed(config, policyOf(config), 'x')
  }
  const ban = ['model:*opus*']
  assert.equal(allowed({ type: 'claude', model: 'opus' }, ['model:claude-opus*']), false)
  assert.equal(allowed({ type: 'claude', model: 'sonnet', args: ['--model=opus-5'] }, ban), false)
  assert.equal(allowed({ type: 'claude', model: 'sonnet', env: { ANTHROPIC_MODEL: 'opus' } }, ban), false)
  assert.equal(allowed({ type: 'claude' }, ban), false)
  assert.equal(allowed({ type: 'opencode' }, ban), false)
  assert.equal(allowed({ type: 'claude', model: 'sonnet' }, ban), true)
  assert.equal(allowed({ type: 'codex' }, ban), true)
  assert.equal(allowed({ type: 'opencode', model: 'subq/savant' }, ['provider:subq']), false)
  // The plans inside opencode, however their models are called.
  assert.equal(allowed({ type: 'opencode', model: 'claude-agent/opus' }, ['group:claude']), false)
  assert.equal(allowed({ type: 'opencode', model: 'claude-agent/opus' }, ['model:claude-opus*']), false)
  for (const rule of ['group:codex', 'model:*gpt*']) for (const agent of [{ model: 'openai/astra' }, { args: ['-m', 'openai/astra'] }]) assert.equal(allowed({ type: 'opencode', ...agent }, [rule]), false, rule)
  assert.equal(allowed({ type: 'opencode', model: 'openai/astra' }, ['group:claude']), true)
  assert.equal(allowed({ type: 'opencode', model: 'github-copilot/auto' }, ['model:*gpt*']), false, 'the service picks a model itself')
  assert.equal(allowed({ type: 'opencode', model: 'github-copilot/auto' }, []), true)
  for (const args of [['-m', 'subq/savant'], ['--model=subq/savant']]) assert.equal(allowed({ type: 'opencode', model: 'openai/gpt-6', args }, ['provider:subq']), false)
  assert.equal(allowed({ type: 'opencode', model: 'baton/wild' }, ['group:uncensored']), false)
  assert.equal(allowed({ type: 'opencode', model: 'baton/best' }, ['group:uncensored']), true)
  assert.equal(allowed({ type: 'opencode', model: 'baton/best' }, ['provider:subq', 'provider:router']), false)
})

test('a folder in the command says nothing about the program', () => {
  const left = (command: string[], exclude: string[]) => {
    const config = setup({ agents: { x: { type: 'command', command } }, exclude })
    return agentAllowed(config, policyOf(config), 'x')
  }
  const groups = ['group:claude', 'group:codex', 'group:subscriptions']
  assert.equal(left(['node', '/tmp/claude-501/codex/agent.js'], groups), true)
  for (const program of ['/opt/bin/claude', '~/bin/codex', '@anthropic-ai/claude-code']) assert.equal(left(['npx', program], groups), false, program)
})

test('agents that do not tell the gateway their task are out while a local ban touches its models', () => {
  const agents: Config['agents'] = {
    codex: { type: 'codex', model: 'best', args: ['-p', 'baton'] },
    claude: { type: 'claude', model: 'best', env: { ANTHROPIC_BASE_URL: 'http://localhost:4141' } },
    own: { type: 'command', command: ['/usr/local/bin/baton', 'claude'] },
  }
  const left = (exclude: string[], common: string[]) => {
    const config = setup({ agents, exclude: common })
    return Object.keys(agents).filter(id => agentAllowed(config, policyOf(config, { task: { project: '/p', exclude } }), id))
  }
  assert.deepEqual(left(['provider:subq'], []), [])
  assert.deepEqual(left(['provider:subq'], ['provider:subq']), ['codex', 'claude', 'own'])
  assert.deepEqual(left(['model:nobody'], []), ['codex', 'claude', 'own'])
})

test('bans of every level, parent folder and linked crew are united and beat allow', () => {
  const config = setup({
    exclude: ['agent:codex'],
    projects: { '/w': { exclude: ['agent:copilot'] }, '/w/app': { allow: ['opus', 'codex', 'pool', 'subq'] }, '/other': { allow: ['pool', 'subq'], exclude: ['model:qwen'] } },
    crews: { main: { name: 'Main', project: '/w/app', exclude: ['agent:wild'] }, other: { name: 'Other', project: '/other', exclude: ['agent:script'] } },
  })
  const task = { project: '/w/app', crew: 'main', exclude: ['agent:gpt', 'agent:codex'] }
  const policy = policyOf(config, { task })
  assert.deepEqual(policy.exclude, ['agent:codex', 'agent:copilot', 'agent:wild', 'agent:gpt'])
  assert.deepEqual(['opus', 'codex', 'pool', 'gone'].filter(id => agentAllowed(config, policy, id)), ['opus', 'pool'])
  assert.deepEqual(policyOf(config, { crew: 'main' }).exclude, ['agent:codex', 'agent:copilot', 'agent:wild'])
  const linked = policyOf(config, { task, linked: ['other', 'deleted'] })
  assert.deepEqual(linked.allow, ['pool', 'subq'])
  assert.deepEqual(linked.exclude, [...policy.exclude.slice(0, 2), 'model:qwen', ...policy.exclude.slice(2, 3), 'agent:script', 'agent:gpt'])
  assert.deepEqual(policyOf(config).exclude, ['agent:codex'])
})

test('candidates: a ban works in a chain, for a direct model and in the fallback; nobody left is not "no such model"', () => {
  const config = setup()
  const ban = (exclude: string[]) => policyOf(config, { task: { project: '/p', exclude } })
  const names = (model: string, exclude: string[]) => candidates(config, model, ban(exclude)).map(item => `${item.provider}/${item.model}`)
  assert.deepEqual(names('best', ['group:uncensored']), ['subq/savant'])
  assert.deepEqual(names('router/free', ['group:uncensored']), ['subq/savant'])
  assert.deepEqual(names('router/qwen', ['provider:subq']), ['router/qwen', 'router/free'])
  assert.deepEqual([modelForbidden(config, ban(['group:uncensored']), 'wild'), modelForbidden(config, ban([]), 'wild'), modelForbidden(config, ban(['group:uncensored']), 'nope')], [true, false, false])
  assert.deepEqual(candidates({ ...config, exclude: ['group:uncensored'] }, 'wild'), [], 'the common ban needs no policy')
})

test('plain words: who is out, who remains, nobody left', () => {
  const config = setup()
  const text = (exclude: string[], extra: Partial<Config> = {}) => describe({ ...config, ...extra }, policyOf({ ...config, ...extra, exclude }))
  assert.equal(text(['group:uncensored', 'group:claude', 'group:codex', 'model:*heretic*']), [
    'Запрещено: модели без цензуры, Claude, Codex, модели heretic.',
    'Не участвуют: агенты Claude Opus, codex, copilot, gpt, wild, script; модели router · sonnet, router · free, direct · big.',
    'Остались: агенты Пул; модели SubQ · Savant, router · qwen.',
    'Сейчас таких нет, но запрет запомнен: модели heretic.',
  ].join('\n'))
  assert.match(text(['type:claude', 'type:codex', 'type:opencode', 'type:command']), /\nРаботать некому: не осталось ни одного агента\.$/)
  assert.match(text([]), /^Запретов нет\.\nОстались: /)
  assert.match(describe(config, { allow: ['opus', 'subq'], exclude: [], rules: [] }), /^Запретов нет\.\nРазрешены только: Claude Opus, SubQ\.\nНе участвуют: агенты codex,/)
})

test('a plain name said back means the same ban', () => {
  const config = setup()
  for (const selector of ['group:uncensored', 'group:claude', 'group:codex', 'group:subscriptions', 'agent:opus', 'provider:subq', 'type:opencode', 'type:command', 'model:*qwen*']) {
    assert.deepEqual(resolveSelectors(config, plainName(config, selector)), [selector])
  }
})

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, beforeEach, test } from 'node:test'

// Skills and instructions here are made up, the home folder too. The programs are the installed ones, and the model is a server of our own.

const root = realpathSync(mkdtempSync(join(tmpdir(), 'baton-skills-')))
const home = join(root, 'home'), shop = join(home, 'code/shop'), office = join(home, 'work/office')
const where = (name: string) => spawnSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim()
const programs = { claude: where('claude'), codex: where('codex'), opencode: where('opencode') }
for (const name of Object.keys(process.env)) if (/^(?:CODEX|OPENCODE|XDG|CLAUDE|ANTHROPIC|OPENAI)_/.test(name)) delete process.env[name]
Object.assign(process.env, { HOME: home, BATON_HOME: join(root, 'baton'), GIT_CONFIG_GLOBAL: '/dev/null' })

const HOME_SKILLS = join(home, '.agents/skills')
const { drivers } = await import('../src/agents/index.ts')
const { getConfig } = await import('../src/config.ts')
const { dropFolder } = await import('../src/agents/process.ts')
const { foundSkills, packSkills, skillNames, skillsFor, skillsRoute } = await import('../src/skills.ts')
const { policyOf } = await import('../src/policy.ts')
const { OPEN_SKILLS, remedy } = await import('../src/handoff.ts')
const { plainCrew, settingsOf } = await import('../src/settings.ts')
type Failure = import('../src/types.ts').Failure
type Task = import('../src/types.ts').Task
type RunSkills = import('../src/types.ts').RunSkills
type Type = keyof typeof programs

const put = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}
const skill = (folder: string, name: string, more = '') => put(join(folder, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ABOUT-${name}\n---\nBODY-${name}\n${more}`)

function lay(): void {
  rmSync(home, { recursive: true, force: true })
  mkdirSync(shop, { recursive: true })
  mkdirSync(office, { recursive: true })
  for (const cwd of [shop, office]) execFileSync('git', ['init', '-q'], { cwd })
  // Personal ones, wherever the programs look.
  skill(join(home, '.agents/skills'), 'red-kite')
  mkdirSync(join(home, '.claude/skills'), { recursive: true })
  symlinkSync(join(home, '.agents/skills/red-kite'), join(home, '.claude/skills/red-kite'))
  skill(join(home, '.claude/skills'), 'blue-crab')
  put(join(home, '.claude/commands/git/lark.md'), '---\ndescription: ABOUT-lark\n---\nBODY-lark\n')
  skill(join(home, '.codex/skills'), 'grey-seal')
  skill(join(home, '.config/opencode/skills'), 'far-heron')
  put(join(home, '.config/opencode/skills/flat-owl.md'), '---\ndescription: ABOUT-flat-owl\n---\nBODY-flat-owl\n')
  skill(join(home, 'code/.agents/skills'), 'above-ox')
  // The project's own.
  skill(join(shop, '.agents/skills'), 'shop-till')
  skill(join(shop, '.claude/skills'), 'shop-desk')
  // Instructions: the owner's and the project's.
  put(join(home, '.claude/CLAUDE.md'), 'PERSONAL-claude\n')
  put(join(home, '.codex/AGENTS.md'), 'PERSONAL-codex\n')
  put(join(home, '.config/opencode/AGENTS.md'), 'PERSONAL-opencode\n')
  put(join(home, 'AGENTS.md'), 'PERSONAL-home\n')
  put(join(home, 'code/CLAUDE.md'), 'PERSONAL-above\n')
  put(join(home, 'extra.md'), 'PERSONAL-extra\n')
  put(join(shop, 'AGENTS.md'), 'PROJECT-agents\n')
  put(join(shop, 'docs/rule.md'), 'PROJECT-docs\n')
  put(join(shop, 'opencode.json'), JSON.stringify({ instructions: ['docs/*.md', '~/extra.md', '../../extra.md'] }))
}

// ---------- the model ----------

interface Call { name: string, args: object, namespace?: string }
let script: Call[] = [], asked: string[] = [], refuse: number | undefined
const HELPER = 'HELPER-TASK'

const events = (list: [name: string, data: object | string][]) => list.map(([name, data]) => `${name && `event: ${name}\n`}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`).join('')

function answer(path: string, call: Call | undefined, id: string): string {
  if (path.endsWith('/messages')) return events([
    ['message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model: 'test', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: call ? { type: 'tool_use', id: `toolu_${id}`, name: call.name, input: {} } : { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: call ? { type: 'input_json_delta', partial_json: JSON.stringify(call.args) } : { type: 'text_delta', text: 'ok' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }],
    ['message_stop', { type: 'message_stop' }],
  ])
  if (path.endsWith('/responses')) {
    const item = call ? { type: 'function_call', id: `f${id}`, call_id: `call_${id}`, ...(call.namespace && { namespace: call.namespace }), name: call.name, arguments: JSON.stringify(call.args) }
      : { type: 'message', role: 'assistant', id: `m${id}`, status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }
    return events([
      ['response.created', { type: 'response.created', response: { id } }],
      ['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item }],
      ['response.completed', { type: 'response.completed', response: { id, output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }],
    ])
  }
  const chunk = (more: object): [string, object] => ['', { id, object: 'chat.completion.chunk', created: 1, model: 'test', ...more }]
  const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${id}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] } : { role: 'assistant', content: 'ok' }
  return events([
    chunk({ choices: [{ index: 0, delta, finish_reason: null }] }),
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }),
    ['', '[DONE]'],
  ])
}

const isHelper = (body: string) => body.includes(HELPER) && !body.includes('HOST-TASK')
const model = createServer(async (req: IncomingMessage, res) => {
  let body = ''
  for await (const part of req) body += part
  const path = req.url!.split('?')[0]
  if (!/\/(?:messages|responses|chat\/completions)$/.test(path)) return void res.writeHead(404, { 'content-type': 'application/json' }).end('{}')
  asked.push(body)
  if (refuse) return void res.writeHead(refuse, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: `REFUSED-${refuse}`, type: 'x' } }))
  const call = !isHelper(body) && JSON.parse(body).tools?.length ? script.shift() : undefined
  res.writeHead(200, { 'content-type': 'text/event-stream' }).end(answer(path, call, String(asked.length)))
})
let url = ''
before(async () => {
  await new Promise<void>(done => model.listen(0, '127.0.0.1', done))
  url = `http://127.0.0.1:${(model.address() as AddressInfo).port}`
  // It makes its database at the first start, and two that start together get in each other's way.
  if (programs.opencode) spawnSync(programs.opencode, ['debug', 'config', '--standalone'], { cwd: root, env: { PATH: process.env.PATH, HOME: root, XDG_DATA_HOME: join(root, 'data') } })
})
after(() => {
  model.closeAllConnections()
  model.close()
  rmSync(root, { recursive: true, force: true })
})
beforeEach(() => {
  lay()
  mkdirSync(join(root, 'baton'), { recursive: true })
  settle()
})
/** The settings of baton: a crew at home, and one at work where only one AI is allowed. */
function settle(more: object = {}, crew: object = {}): void {
  writeFileSync(join(root, 'baton/config.json'), JSON.stringify({
    agents: { a: { type: 'command', command: ['x'] }, b: { type: 'command', command: ['y'] } }, teams: { default: ['a', 'b'] },
    crews: { shop: { name: 'Магазин', project: shop, ...crew }, office: { name: 'Работа', project: office, ...crew } },
    projects: { [office]: { work: true, allow: ['a'] } }, ...more,
  }))
}

const envOf = (type: Type): Record<string, string> => ({
  [`BATON_BIN_${type.toUpperCase()}`]: programs[type],
  ...(type === 'claude' && { ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'test', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' }),
  ...(type === 'opencode' && {
    XDG_DATA_HOME: join(root, 'data'),
    OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ providers: { fake: { name: 'fake', package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: `${url}/v1`, apiKey: 'x' }, models: { test: { name: 'test', capabilities: { tools: true, input: ['text'], output: ['text'] }, limit: { context: 128_000, output: 16_000 } } } } } }),
  }),
})

/** What the model was asked by the agent and by its helpers. */
async function run(type: Type, skills: RunSkills, calls: Call[] = [], args: string[] = []) {
  if (type === 'codex') writeFileSync(join(home, '.codex/config.toml'), `model = "test"\nmodel_provider = "stub"\n[model_providers.stub]\nname = "stub"\nbase_url = "${url}/v1"\nwire_api = "responses"\n`)
  script = [...calls]
  asked = []
  let failure: Failure | undefined
  const config = { type, args, env: envOf(type), ...(type === 'opencode' && { model: 'fake/test' }) }
  for await (const event of drivers[type].run('a', config, { dir: shop, prompt: 'HOST-TASK', skills, signal: AbortSignal.timeout(60_000) })) if (event.type === 'end') failure = event.failure
  assert.equal(failure, undefined)
  assert.equal(script.length, 0, 'every call was asked for')
  return { host: asked.filter(body => !isHelper(body)).join('\n'), helper: asked.filter(isHelper).join('\n') }
}
const HELPERS: Record<Type, Call[]> = {
  claude: [{ name: 'Agent', args: { description: 'help', subagent_type: 'general-purpose', prompt: HELPER, run_in_background: false } }],
  codex: [{ namespace: 'multi_agent_v1', name: 'spawn_agent', args: { message: HELPER } }, { name: 'exec_command', args: { cmd: 'sleep 3' } }],
  opencode: [{ name: 'subagent', args: { agent: 'general', description: 'help', prompt: HELPER } }],
}
const task = (more: Partial<Task> = {}): Task => ({ id: 't1', dir: shop, crew: 'shop', role: 'builder', agent: 'a', ...more }) as Task
const chosen = (more?: Partial<Task>) => skillsFor(getConfig(), policyOf(getConfig(), { task: task(more) }), task(more))
const names = (more?: Partial<Task>) => chosen(more).given.filter(({ project }) => !project).map(({ id }) => id).sort()
const marks = (text: string, kind: string) => [...new Set(text.match(new RegExp(`${kind}-[a-z]+(?:-[a-z]+)*`, 'g')))].sort()
const installed = (type: Type) => ({ skip: !programs[type] && `${type} is not installed` })

// ---------- which there are ----------

test('every place where a program looks for skills is found, and the project’s own are told apart', () => {
  const { items, unread } = foundSkills(getConfig(), shop)
  assert.deepEqual(unread, [])
  const ids = (project: boolean) => [...new Set(items.filter(item => Boolean(item.project) === project).map(({ id }) => id))].sort()
  assert.deepEqual(ids(false), ['above-ox', 'blue-crab', 'far-heron', 'flat-owl', 'git:lark', 'grey-seal', 'red-kite'])
  assert.deepEqual(ids(true), ['shop-desk', 'shop-till'])
  assert.equal(items.find(({ id }) => id === 'red-kite')!.about, 'ABOUT-red-kite')
})

test('a list that cannot be read stops the step instead of opening everything', { skip: process.getuid?.() === 0 }, () => {
  chmodSync(join(home, '.codex/skills'), 0)
  try {
    assert.throws(() => chosen(), /Codex/)
  } finally { chmodSync(join(home, '.codex/skills'), 0o755) }
  put(join(home, '.claude/plugins/installed_plugins.json'), '{ broken')
  assert.throws(() => chosen(), /Claude Code/)
})

test('a home folder that is a repository itself is still not a project', () => {
  execFileSync('git', ['init', '-q'], { cwd: home })
  const loose = join(home, 'code/notes')
  skill(join(loose, '.agents/skills'), 'note-pen')
  const { items } = foundSkills(getConfig(), loose)
  assert.deepEqual(items.filter(({ project }) => project).map(({ id }) => id), ['note-pen'])
  assert.ok(!foundSkills(getConfig(), home).items.some(({ project }) => project))
})

test('a header is read the way people write it', () => {
  put(join(home, '.agents/skills/wide/SKILL.md'), '---\nname: "Wide one"\ndescription: >-\n  First line\n  and the second.\nother: x\n---\ntext\n')
  put(join(home, '.agents/skills/bare/SKILL.md'), '# Just a title\ntext\n')
  const { items } = foundSkills(getConfig(), shop)
  const { name, about } = items.find(({ id }) => id === 'wide')!
  assert.deepEqual([name, about], ['Wide one', 'First line and the second.'])
  assert.equal(items.find(({ id }) => id === 'bare')!.about, 'Just a title')
})

// ---------- who gets what ----------

const work = { skills: { 'red-kite': { mark: 'plain' }, 'blue-crab': { mark: 'work' }, 'grey-seal': { mark: 'own' } } }

test('a mark alone gives nothing, a choice without a mark neither; the role gets its own on top of those of the crew', () => {
  settle(work)
  assert.deepEqual(names(), [])
  settle({}, { skills: ['red-kite'] })
  assert.deepEqual(names(), [])
  settle({ skills: { ...work.skills, 'far-heron': { mark: 'plain' } } }, { skills: ['red-kite', 'grey-seal', 'gone'], roles: { reviewer: { skills: ['far-heron'] } } })
  assert.deepEqual([names(), names({ role: 'reviewer' }), names({ crew: undefined })], [['red-kite'], ['far-heron', 'red-kite'], []], 'a personal one goes to nobody')
})

test('a skill for work reaches only a crew of a work project, and only the AI that is allowed there', () => {
  settle(work, { skills: ['red-kite', 'blue-crab'] })
  const there = { dir: office, project: office, crew: 'office' }
  assert.deepEqual(names(), ['red-kite'], 'not a project of his own')
  assert.deepEqual(names({ ...there, agent: 'a' }), ['blue-crab', 'red-kite'])
  assert.deepEqual(names({ ...there, agent: 'b' }), ['red-kite'], 'another AI has taken the step over')
  assert.deepEqual(names({ ...there, agent: undefined }), ['red-kite'])
  settle({ ...work, projects: { [office]: { work: true } } }, { skills: ['blue-crab'] })
  assert.deepEqual(names({ ...there, agent: 'a' }), [], 'nobody has been allowed yet')
})

test('baton is for the owner alone whatever the settings say, the others of that kind until he marks them', () => {
  for (const name of ['baton', 'telegram-notify', 'mac-fans']) skill(HOME_SKILLS, name)
  const all = ['baton', 'telegram-notify', 'mac-fans']
  assert.deepEqual(foundSkills(getConfig(), shop).items.filter(({ id }) => all.includes(id)).map(({ mark }) => mark), ['own', 'own', 'own'])
  settle({ skills: Object.fromEntries(all.map(id => [id, { mark: 'plain' }])) }, { skills: all })
  assert.deepEqual(names(), ['mac-fans', 'telegram-notify'])
})

test('the chosen ones are copied with all their files, into a folder of the run', () => {
  settle(work, { skills: ['red-kite'] })
  put(join(HOME_SKILLS, 'red-kite/more/table.md'), 'TABLE')
  const { dir } = packSkills('t1', chosen())
  assert.equal(dir, join(root, 'baton/skills/t1'))
  assert.equal(readFileSync(join(dir!, 'skills/red-kite/more/table.md'), 'utf8'), 'TABLE')
  assert.ok(!existsSync(join(dir!, 'skills/blue-crab')))
  rmSync(dir!, { recursive: true })
  settle()
  assert.equal(packSkills('t1', chosen()).dir, undefined, 'nothing to copy')
})

test('a copy can always be made and removed: of folders closed for writing, with links that lead nowhere', () => {
  settle({ skills: { 'red-kite': { mark: 'plain' } } }, { skills: ['red-kite'] })
  const from = join(HOME_SKILLS, 'red-kite')
  put(join(from, 'more/table.md'), 'TABLE')
  symlinkSync('/nowhere/at/all', join(from, 'dead'))
  for (const path of [join(from, 'more'), from]) chmodSync(path, 0o555)
  try {
    const { dir } = packSkills('t1', chosen()), copy = join(dir!, 'skills/red-kite')
    assert.deepEqual([existsSync(join(copy, 'more/table.md')), readdirSync(copy).sort()], [true, ['SKILL.md', 'more']])
    chmodSync(copy, 0o555)
    dropFolder(dir!)
    assert.ok(!existsSync(dir!))
    dropFolder(dir!)
  } finally { for (const path of [from, join(from, 'more')]) chmodSync(path, 0o755) }
})

test('what the flags of Claude Code add is found too, and that of the project stays its own', () => {
  skill(join(home, 'extra/.claude/skills'), 'added-elk')
  skill(join(home, 'second/.claude/skills'), 'second-elk')
  skill(join(home, 'kit/skills'), 'plug-wren')
  put(join(home, 'kit/.claude-plugin/plugin.json'), '{"name":"tools"}')
  const args = ['--add-dir', '~/extra', '../../second', shop, '--model', 'x', `--plugin-dir=${join(home, 'kit')}`]
  settle({ agents: { a: { type: 'claude', args } }, teams: { default: ['a'] } })
  const { items } = foundSkills(getConfig(), shop)
  for (const id of ['added-elk', 'second-elk', 'tools:plug-wren']) assert.ok(items.some(item => item.id === id && !item.project), id)
  assert.equal(items.find(({ id }) => id === 'tools:plug-wren')!.plugin, 'tools@inline')
  assert.ok(items.filter(({ id }) => id === 'shop-desk').every(({ project }) => project))
})

// ---------- the page ----------

const page = (route: string, id: string, body: object = {}): Promise<any> => skillsRoute(route, id, body)
const LIST = 'GET crews/:id/skills', GIVE = 'PUT crews/:id/skills', MARK = 'PUT skills/:id'

test('the page: a skill is marked, given to the crew or to a role, and taken back', async () => {
  const of = (list: any, name: string) => list.items.find(({ id }: { id: string }) => id === name)
  const before = await page(LIST, 'shop')
  assert.deepEqual(of(before, 'red-kite'), { id: 'red-kite', name: 'red-kite', about: 'ABOUT-red-kite', tokens: of(before, 'red-kite').tokens, on: false, roles: [] })
  assert.equal(before.items.length, new Set(before.items.map(({ id }: { id: string }) => id)).size, 'one line for each')
  assert.doesNotMatch(JSON.stringify(before), new RegExp(root), 'no paths')
  assert.deepEqual([of(before, 'shop-till').on, of(before, 'shop-till').project], [true, true])

  await assert.rejects(page(GIVE, 'shop', { skills: ['red-kite'] }), /сначала отметьте/)
  await page(MARK, 'red-kite', { mark: 'plain' })
  assert.equal(of(await page(GIVE, 'shop', { skills: ['red-kite'] }), 'red-kite').on, true)
  await page(MARK, 'far-heron', { mark: 'plain' })
  assert.deepEqual(of(await page(GIVE, 'shop', { role: 'reviewer', skills: ['far-heron'] }), 'far-heron').roles, ['reviewer'])
  assert.deepEqual([skillNames(getConfig(), 'shop', 'lead'), skillNames(getConfig(), 'shop', 'reviewer')], [['red-kite'], ['red-kite', 'far-heron']])
  assert.doesNotMatch(JSON.stringify([plainCrew(getConfig().crews.shop), settingsOf(getConfig(), 'shop')]), /red-kite|far-heron/, 'agents read these answers too')

  // What it was given before must not keep the owner from changing the rest.
  await page(MARK, 'red-kite', { mark: 'own' })
  assert.match(of(await page(LIST, 'shop'), 'red-kite').why, /Личное/)
  assert.deepEqual(skillNames(getConfig(), 'shop', 'lead'), [])
  await page(GIVE, 'shop', { skills: ['red-kite'] })
  await page(GIVE, 'shop', { skills: [] })
  await page(GIVE, 'shop', { role: 'reviewer', skills: [] })
  assert.deepEqual([getConfig().crews.shop.skills, getConfig().crews.shop.roles], [undefined, undefined])
  await page(MARK, 'far-heron', { mark: null })
  await page(MARK, 'red-kite', { mark: null })
  assert.equal(getConfig().skills, undefined)
})

test('the page: what may not be given is refused with the reason', async () => {
  skill(HOME_SKILLS, 'baton')
  settle(work)
  assert.match((await page(LIST, 'shop')).items.find(({ id }: { id: string }) => id === 'blue-crab').why, /в личный проект не даём/)
  assert.equal((await page(LIST, 'office')).items.find(({ id }: { id: string }) => id === 'blue-crab').why, undefined)
  for (const [route, id, body, why] of [
    [GIVE, 'shop', { skills: ['blue-crab'] }, /в личный проект не даём/], [GIVE, 'shop', { skills: ['grey-seal'] }, /Личное/], [GIVE, 'shop', { skills: ['baton'] }, /всегда только для вас/],
    [GIVE, 'shop', { skills: ['nope'] }, /Нет умения nope/], [GIVE, 'shop', { skills: 'red-kite' }, /список/], [GIVE, 'shop', { role: 'boss', skills: [] }, /Нет роли/],
    [MARK, 'baton', { mark: 'plain' }, /всегда только для вас/], [MARK, 'nope', { mark: 'plain' }, /Нет умения/], [MARK, 'red-kite', { mark: 'loud' }, /plain, work, own/], [MARK, 'red-kite', {}, /plain, work, own/],
  ] as [string, string, object, RegExp][]) await assert.rejects(page(route, id, body), why)
})

// ---------- what leaves this Mac ----------

const PERSONAL = /(?:ABOUT|BODY)-(?:red-kite|blue-crab|lark|grey-seal|far-heron|flat-owl|above-ox|plug-wren|plug-cmd)/
const closedFor = async (type: Type, args: string[] = []) => {
  // The project has one with the same name, and it must not go together with the personal one.
  put(join(shop, '.agents/skills/red-kite/SKILL.md'), '---\nname: red-kite\ndescription: ABOUT-shop-kite\n---\nBODY-shop-kite\n')
  symlinkSync('../.agents', join(shop, '.claude/skills/shared'))
  put(join(shop, '.claude/skills/red-kite/SKILL.md'), '---\nname: red-kite\ndescription: ABOUT-shop-kite\n---\nBODY-shop-kite\n')
  // Two are given: one from the common folder, the other from a folder that this program does not read itself.
  settle({ skills: { 'sand-fox': { mark: 'plain' }, 'tide-crab': { mark: 'plain' } } }, { skills: ['sand-fox', 'tide-crab'] })
  skill(HOME_SKILLS, 'sand-fox')
  skill(join(home, type === 'opencode' ? '.claude/skills' : '.config/opencode/skills'), 'tide-crab')
  const { host, helper } = await run(type, packSkills('t1', chosen()), HELPERS[type], args)
  assert.ok(host && helper, 'both have asked the model')
  for (const text of [host, helper]) assert.doesNotMatch(text, PERSONAL)
  return { host, helper }
}

/** A plugin of the owner's, laid as Claude Code itself lays it. */
function plugin(): void {
  const market = join(home, 'market'), copy = join(home, '.claude/plugins/cache/mine/kit/1.0.0')
  put(join(market, '.claude-plugin/marketplace.json'), JSON.stringify({ name: 'mine', owner: { name: 'x' }, plugins: [{ name: 'kit', source: './kit', description: 'd' }] }))
  for (const folder of [join(market, 'kit'), copy]) {
    put(join(folder, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'kit', version: '1.0.0' }))
    skill(join(folder, 'skills'), 'plug-wren')
    put(join(folder, 'commands/plug-cmd.md'), '---\ndescription: ABOUT-plug-cmd\n---\nBODY-plug-cmd\n')
  }
  const source = { source: 'directory', path: market }, at = new Date().toISOString()
  put(join(home, '.claude/plugins/known_marketplaces.json'), JSON.stringify({ mine: { source, installLocation: market, lastUpdated: at } }))
  put(join(home, '.claude/plugins/installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'kit@mine': [{ scope: 'user', installPath: copy, version: '1.0.0', installedAt: at, lastUpdated: at }] } }))
  put(join(home, '.claude/settings.json'), JSON.stringify({ extraKnownMarketplaces: { mine: { source } }, enabledPlugins: { 'kit@mine': true } }))
}

test('claude: no personal skill, command or plugin reaches the agent and its helper', installed('claude'), async () => {
  plugin()
  // Without this the rest would prove nothing.
  assert.deepEqual(marks((await run('claude', { given: [], hide: [] })).host, 'ABOUT'), ['ABOUT-blue-crab', 'ABOUT-lark', 'ABOUT-plug-cmd', 'ABOUT-plug-wren', 'ABOUT-red-kite', 'ABOUT-shop-desk'])
  const { host, helper } = await closedFor('claude', ['--settings', '{"skillOverrides":{"shop-desk":"off"}}'])
  for (const text of [host, helper]) assert.deepEqual(marks(text, 'ABOUT'), ['ABOUT-sand-fox', 'ABOUT-shop-kite', 'ABOUT-tide-crab'], 'what the owner has switched off himself stays off')
  assert.match(host, /PERSONAL-claude/, 'his own Claude reads his instructions as before')
})

test('codex: no personal skill reaches the agent and its helper', installed('codex'), async () => {
  assert.match((await run('codex', { given: [], hide: [] })).host, PERSONAL)
  const { host, helper } = await closedFor('codex', ['-c', 'skills.config=[]'])
  assert.deepEqual(marks(helper, 'ABOUT'), ['ABOUT-sand-fox', 'ABOUT-shop-kite', 'ABOUT-shop-till'])
  assert.deepEqual(marks(host, 'ABOUT'), [...marks(helper, 'ABOUT'), 'ABOUT-tide-crab'], 'a skill from elsewhere is only told of, and that is up to the agent to pass on')
  assert.equal(host.split('sand-fox: ABOUT-sand-fox').length, host.split('shop-till: ABOUT-shop-till').length, 'told of once')
  assert.match(host, /PERSONAL-codex/, 'his own Codex reads his instructions as before')
})

test('opencode: neither personal skills nor personal instructions reach the agent and its helper', installed('opencode'), async () => {
  const { host, helper } = await closedFor('opencode')
  for (const text of [host, helper]) {
    assert.deepEqual(marks(text, 'ABOUT'), ['ABOUT-sand-fox', 'ABOUT-shop-desk', 'ABOUT-shop-kite', 'ABOUT-shop-till', 'ABOUT-tide-crab'])
    assert.deepEqual([marks(text, 'PERSONAL'), marks(text, 'PROJECT')], [[], ['PROJECT-agents', 'PROJECT-docs']])
  }
})

test('opencode: a refused request ends the run at once, whatever the agent', installed('opencode'), async t => {
  t.after(() => { refuse = undefined })
  const went = async (more: object, args: string[] = []) => {
    const list: any[] = []
    asked = []
    for await (const event of drivers.opencode.run('a', { type: 'opencode', args, env: envOf('opencode'), model: 'fake/test' }, { dir: shop, prompt: 'HOST-TASK', ...more, signal: AbortSignal.timeout(30_000) })) list.push(event)
    return list.at(-1).failure as Failure | undefined
  }
  for (const [status, more, args] of [[403, { readonly: true }], [400, { readonly: true }], [402, { readonly: true }], [403, {}, ['--agent', 'plan']], [403, {}]] as [number, object, string[]?][]) {
    refuse = status
    assert.match((await went(more, args))?.message ?? '', new RegExp(`REFUSED-${status}`), `${status} ${JSON.stringify(more)}`)
  }
  refuse = undefined
  assert.equal(await went({ readonly: true }), undefined)
  assert.equal(asked.length, 1, 'one question is one request')
  const names = JSON.parse(asked[0]).tools.map((tool: any) => tool.function.name)
  assert.deepEqual([names.includes('read'), names.filter((name: string) => /^(?:edit|write|patch)$/.test(name))], [true, []])
  assert.deepEqual([marks(asked[0], 'PERSONAL'), marks(asked[0], 'PROJECT')], [[], ['PROJECT-agents', 'PROJECT-docs']])
  assert.match(asked[0], /You are in Plan mode/)
})

test('only the project’s own instructions are given: not through a link that leads out, not those of the home folder', async () => {
  const file = join(import.meta.dirname, '../src/agents/opencode-rules/index.js')
  const { default: rules } = await import(file)
  const told = async (directory: string, project: string, configs: object[] = []): Promise<string[]> => {
    const system: { text: string }[] = []
    await rules.setup({ location: { directory, project: { directory: project } }, options: { configs }, session: { hook: async (_: string, run: (event: object) => void) => run({ system }) } })
    return marks(system.map(({ text }) => text).join('\n'), '(?:PERSONAL|PROJECT|DEEP)')
  }
  put(join(shop, 'deep/CLAUDE.md'), 'DEEP-claude')
  assert.deepEqual(await told(join(shop, 'deep'), shop), ['DEEP-claude', 'PROJECT-agents'])
  rmSync(join(shop, 'AGENTS.md'))
  symlinkSync(join(home, 'AGENTS.md'), join(shop, 'AGENTS.md'))
  assert.deepEqual(await told(shop, shop), [])
  assert.deepEqual(await told(shop, home), [], 'the home folder is a repository')
  assert.deepEqual(await told(home, home), [])
  assert.deepEqual(await told(shop, shop, [{ from: join(home, '.config/opencode'), files: ['AGENTS.md'] }, { from: shop, files: ['../../extra.md', join(home, 'extra.md'), 'docs/rule.md'] }]), ['PROJECT-docs'])
})

test('opencode: settings that let a closed skill in stop the step', installed('opencode'), async () => {
  put(join(home, '.config/opencode/opencode.json'), JSON.stringify({ policies: [{ action: 'skill.use', resource: 'blue-*', effect: 'allow' }] }))
  const refused = async () => {
    const list: any[] = []
    asked = []
    for await (const event of drivers.opencode.run('a', { type: 'opencode', args: [], env: envOf('opencode'), model: 'fake/test' }, { dir: shop, prompt: 'x', skills: packSkills('t1', chosen()), signal: AbortSignal.timeout(60_000) })) list.push(event)
    assert.deepEqual([asked, list.length], [[], 1])
    return list[0].failure as Failure
  }
  // This goes to Telegram and to the hub, and the sign-in of the owner has nothing to do with it.
  assert.deepEqual(await refused(), { kind: 'auth', scope: 'model', message: OPEN_SKILLS })
  assert.equal(remedy(OPEN_SKILLS, { type: 'opencode' }), OPEN_SKILLS)
  // From a folder that only these settings name.
  skill(join(home, 'mine'), 'dark-moth')
  put(join(home, '.config/opencode/opencode.json'), JSON.stringify({ skills: ['~/mine'], policies: [{ action: 'skill.use', resource: 'dark-*', effect: 'allow' }] }))
  assert.equal((await refused()).message, OPEN_SKILLS)
})

test('a given skill can be opened with its files, a closed one cannot even be named', installed('claude'), async () => {
  settle({ skills: { 'sand-fox': { mark: 'plain' } } }, { skills: ['sand-fox'] })
  skill(HOME_SKILLS, 'sand-fox')
  put(join(HOME_SKILLS, 'sand-fox/more.md'), 'MORE-fox')
  const skills = packSkills('t1', chosen())
  const { host } = await run('claude', skills, [
    { name: 'Skill', args: { skill: 'skills:sand-fox' } }, { name: 'Read', args: { file_path: join(skills.dir!, 'skills/sand-fox/more.md') } },
    { name: 'Skill', args: { skill: 'blue-crab' } }, { name: 'Skill', args: { skill: 'git:lark' } },
  ])
  assert.deepEqual([marks(host, 'BODY'), marks(host, 'MORE')], [['BODY-sand-fox'], ['MORE-fox']])
})

test('opencode: a skill for work is locked by its path too, the copy that was given is open', installed('opencode'), async () => {
  settle({ skills: { 'sand-fox': { mark: 'plain' }, 'red-kite': { mark: 'work' } } }, { skills: ['sand-fox', 'red-kite'] })
  skill(HOME_SKILLS, 'sand-fox')
  const skills = packSkills('t1', chosen())
  const { host } = await run('opencode', skills, [
    { name: 'skill', args: { id: 'sand-fox' } }, { name: 'skill', args: { id: 'red-kite' } }, { name: 'read', args: { path: join(HOME_SKILLS, 'red-kite/SKILL.md') } },
    { name: 'shell', args: { command: 'cat ~/.agents/skills/red-kite/SKILL.md; cat ~/.claude/skills/red-kite/SKILL.md' } },
    // It does not have to name it.
    { name: 'shell', args: { command: 'cat $HOME/.agents/skills/*/SKILL.md' } }, { name: 'grep', args: { pattern: 'BODY', path: join(home, '.agents') } }, { name: 'glob', args: { pattern: '**/SKILL.md', path: HOME_SKILLS } }, { name: 'read', args: { path: join(skills.dir!, 'skills/sand-fox/SKILL.md') } },
  ])
  assert.deepEqual(marks(host, 'BODY'), ['BODY-sand-fox'])
  assert.match(host, /Blocked by configuration policy/)
})

test('claude: skills and plugins that come with its flags are closed too, and nothing names them in the arguments', installed('claude'), async () => {
  skill(join(home, 'extra/.claude/skills'), 'far-heron')
  put(join(home, 'extra/.claude/commands/git/lark.md'), '---\ndescription: ABOUT-lark\n---\nBODY-lark\n')
  skill(join(home, 'kit/skills'), 'plug-wren')
  put(join(home, 'kit/.claude-plugin/plugin.json'), '{"name":"kit"}')
  const args = ['--add-dir', join(home, 'extra'), '--plugin-dir', join(home, 'kit')]
  assert.match((await run('claude', { given: [], hide: [] }, [], args)).host, /ABOUT-plug-wren/)
  settle({ agents: { a: { type: 'claude', args } }, teams: { default: ['a'] } })
  const seen = join(root, 'argv'), wrapper = join(root, 'claude.sh')
  put(wrapper, `#!/bin/sh\nprintf '%s\\n' "$@" > '${seen}'\nexec '${programs.claude}' "$@"\n`)
  chmodSync(wrapper, 0o755)
  const real = programs.claude
  programs.claude = wrapper
  try {
    assert.doesNotMatch((await run('claude', packSkills('t1', chosen()), [], args)).host, PERSONAL)
  } finally { programs.claude = real }
  assert.doesNotMatch(readFileSync(seen, 'utf8'), /blue-crab|far-heron|plug-wren/)
  assert.deepEqual(readdirSync(join(root, 'baton/files')), [])
})

test('claude: a model behind the gateway of baton does not get the instructions of the owner', installed('claude'), async () => {
  put(join(shop, 'CLAUDE.md'), 'PROJECT-claude\n')
  settle({ port: Number(new URL(url).port) })
  const { host } = await run('claude', { given: [], hide: [] })
  assert.deepEqual([marks(host, 'PERSONAL'), marks(host, 'PROJECT')], [[], ['PROJECT-claude']])
})

test('opencode: the owner’s own agents are not told of, those of the project are', installed('opencode'), async () => {
  put(join(home, '.config/opencode/agents/pal.md'), '---\ndescription: ABOUT-pal\nmode: subagent\n---\nPERSONAL-pal\n')
  put(join(home, '.config/opencode/opencode.json'), JSON.stringify({ agents: { chum: { description: 'ABOUT-chum', mode: 'subagent', system: 'PERSONAL-chum' } } }))
  put(join(shop, '.opencode/agents/mate.md'), '---\ndescription: ABOUT-mate\nmode: subagent\n---\nPROJECT-mate\n')
  const { host } = await run('opencode', { given: [], hide: [] })
  assert.deepEqual(marks(host, 'ABOUT').filter(name => /pal|chum|mate/.test(name)), ['ABOUT-mate'])
})

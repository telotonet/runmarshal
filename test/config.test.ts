import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, test } from 'node:test'
import { accountOf, candidates, configError, configWarnings, getConfig, healthKeys, loadConfig, parseJsonc, projectFor, updateConfig, watchConfig } from '../src/config.ts'

let home: string
let file: string
beforeEach(() => {
  home = process.env.BATON_HOME = mkdtempSync(join(tmpdir(), 'baton-config-'))
  file = join(home, 'config.json')
})
const write = (value: unknown) => writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
const provider = (models: object, extra: object = {}) => ({ type: 'openai', baseUrl: 'http://127.0.0.1:1/v1', models, ...extra })

test('a missing file gives defaults', () => {
  const config = loadConfig()
  assert.deepEqual([config.port, config.defaultChain, config.defaultTeam, config.maxParallel, config.maxLegs, config.idleMinutes], [4141, 'best', 'default', 3, 40, 15])
  assert.deepEqual([config.providers, config.chains, config.agents, config.teams, config.projects], [{}, {}, {}, {}, {}])
  assert.deepEqual([config.crews, config.roles, config.groups, config.exclude], [{}, {}, {}, []])
  assert.deepEqual(configWarnings(config), [])
  assert.equal(existsSync(file), false)
})

test('jsonc: comments, trailing commas, comment marks inside strings', () => {
  assert.deepEqual(parseJsonc('\uFEFF{ // a\n "u": "http://x/*no*/", /* b\n */ "l": [1, -2.5e3, true, null,], "q": "a\\"b", }'),
    { u: 'http://x/*no*/', l: [1, -2500, true, null], q: 'a"b' })
})

test('jsonc errors name the line and never quote the text', () => {
  for (const text of ['{\n"key": "sk-secret" "b": 1}', '{\n"key": sk-secret}', '{\n"key": "sk-secret', '{\n/* open', '{\n} x', '{\n,}']) {
    assert.throws(() => parseJsonc(text), (error: Error) => /строка 2/.test(error.message) && !error.message.includes('secret'), text)
  }
  assert.throws(() => parseJsonc(''), /строка 1/)
})

test('validation errors carry the path to the field', () => {
  const cases: [object, RegExp][] = [
    [{ port: '4141' }, /^Error: port: /],
    [{ providers: { a: { type: 'openai', models: {} } } }, /^Error: providers\.a\.baseUrl: /],
    [{ providers: { a: provider({ m: {} }) } }, /^Error: providers\.a\.models\.m\.id: /],
    [{ providers: { a: { ...provider({}), type: 'gemini' } } }, /^Error: providers\.a\.type: .*openai, anthropic/],
    [{ chains: { best: ['a/b', 1] } }, /^Error: chains\.best\[1\]: /],
    [{ agents: { x: { type: 'command' } } }, /^Error: agents\.x\.command: /],
    [{ projects: { '/x': { allow: 'a' } } }, /^Error: projects\.\/x\.allow: /],
    [{ projects: { '/x': { exclude: ['claude'] } } }, /^Error: projects\.\/x\.exclude\[0\]: .*group/],
    [{ exclude: ['type:gemini'] }, /^Error: exclude\[0\]: /],
    [{ groups: { mine: ['model:'] } }, /^Error: groups\.mine\[0\]: /],
    [{ crews: { c: { name: 'C', project: 'app' } } }, /^Error: crews\.c\.project: /],
    [{ crews: { c: { name: 'C', project: '/x', roles: { lead: { agents: 'opus' } } } } }, /^Error: crews\.c\.roles\.lead\.agents: /],
    [{ crews: { c: { name: 'C', project: '/x', skills: 'x' } } }, /^Error: crews\.c\.skills: /],
    [{ skills: { x: { mark: 'mine' } } }, /^Error: skills\.x\.mark: допустимо: plain, work, own/],
  ]
  for (const [value, message] of cases) {
    write(value)
    assert.throws(() => loadConfig(), message)
  }
  write([])
  assert.throws(() => loadConfig(), /нужен объект/)
})

test('a raw key in the config is refused without being shown', () => {
  write({ providers: { a: provider({}, { key: 'sk-very-secret' }) } })
  assert.throws(() => loadConfig(), (error: Error) => error.message.startsWith('providers.a.key: ') && !error.message.includes('secret'))
})

test('getConfig keeps the previous config while the file is broken', () => {
  write({ port: 5001 })
  assert.equal(getConfig().port, 5001)
  assert.equal(configError(), undefined)
  write('{ "port": 5002, broken')
  assert.equal(getConfig().port, 5001)
  assert.match(configError()!, /config\.json: ошибка в JSON/)
  write({ port: 50030 })
  assert.equal(getConfig().port, 50030)
  assert.equal(configError(), undefined)
})

test('a file broken from the start gives defaults and an error', () => {
  write('{')
  assert.equal(getConfig().port, 4141)
  assert.ok(configError())
})

test('a process that starts with a broken file works by the last good version', () => {
  const elsewhere = () => { process.env.BATON_HOME = mkdtempSync(join(tmpdir(), 'baton-other-')); getConfig(); process.env.BATON_HOME = home }
  write('{ // mine\n "port": 5001 }')
  getConfig()
  assert.equal(statSync(`${file}.good`).mode & 0o777, 0o600)
  assert.match(readFileSync(`${file}.good`, 'utf8'), /mine/)
  for (const broken of ['{ "port": 5002, broken', '{ "port": "5002" }']) {
    write(broken)
    elsewhere() // forgets the config in memory, as a restart does
    assert.equal(getConfig().port, 5001)
    assert.ok(configError())
  }
  writeFileSync(`${file}.good`, 'broken too')
  elsewhere()
  assert.equal(getConfig().port, 4141)
  write({ port: 5003 })
  assert.equal(getConfig().port, 5003)
  assert.deepEqual(JSON.parse(readFileSync(`${file}.good`, 'utf8')), { port: 5003 })
  assert.deepEqual(readdirSync(home).sort(), ['config.json', 'config.json.good'])
})

test('the listener sees every new config at once', () => {
  const seen: number[] = []
  write({ port: 5001 })
  watchConfig(config => { seen.push(config.port) })
  getConfig()
  write({ port: 50020 })
  getConfig()
  watchConfig(() => {})
  assert.deepEqual(seen, [5001, 50020])
})

test('updateConfig writes atomically and keeps the commented original', () => {
  write('{ // mine\n "port": 5001 }')
  assert.equal(updateConfig(raw => { raw.port = 5002 }).port, 5002)
  updateConfig(raw => { raw.projects = { '~/p': {} } })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { port: 5002, projects: { '~/p': {} } })
  assert.match(readFileSync(`${file}.bak`, 'utf8'), /mine/)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(statSync(`${file}.bak`).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(home).sort(), ['config.json', 'config.json.bak'])
})

test('updateConfig creates the file and refuses to save an invalid or overwrite a broken config', () => {
  process.env.BATON_HOME = join(home, 'new')
  updateConfig(raw => { raw.port = 5001 })
  assert.equal(loadConfig().port, 5001)
  assert.throws(() => updateConfig(raw => { raw.port = 'x' }), /^Error: port/)
  assert.equal(loadConfig().port, 5001)
  process.env.BATON_HOME = home
  write('{ broken')
  assert.throws(() => updateConfig(() => {}))
  assert.equal(readFileSync(file, 'utf8'), '{ broken')
})

test('projects: "~", longest prefix, folder boundaries, symlinks', () => {
  const real = join(home, 'work')
  mkdirSync(join(real, 'inner/deep'), { recursive: true })
  mkdirSync(join(home, 'workshop'))
  symlinkSync(real, join(home, 'link'))
  write({ projects: { '~/baton-test': { team: 'h' }, [real]: { team: 'outer' }, [`${real}/inner/`]: { team: 'inner' } } })
  const config = loadConfig()
  assert.deepEqual(projectFor(config, `${homedir()}/baton-test/a`), { team: 'h', path: `${homedir()}/baton-test` })
  assert.equal(projectFor(config, real).team, 'outer')
  assert.equal(projectFor(config, join(real, 'inner/deep')).team, 'inner')
  assert.equal(projectFor(config, join(home, 'link/inner')).team, 'inner')
  assert.deepEqual(projectFor(config, join(home, 'workshop')), {})
})

test('a nested project keeps the settings of its parents', () => {
  write({ projects: { '/w/app': { check: 'npm test' }, '/w': { allow: ['opus'], team: 't', check: 'make' }, '/w/app/open': { allow: ['a'] } } })
  const config = loadConfig()
  assert.deepEqual(projectFor(config, '/w/app/src'), { allow: ['opus'], team: 't', check: 'npm test', path: '/w/app' })
  assert.deepEqual(projectFor(config, '/w/app/open').allow, ['a'])
  assert.deepEqual(projectFor(config, '/w/other'), { allow: ['opus'], team: 't', check: 'make', path: '/w' })
})

test('bans of parent folders add up and an own allow list does not lift them', () => {
  write({ projects: { '/w': { exclude: ['group:claude', 'agent:x'] }, '/w/app': { allow: ['opus'], exclude: ['provider:a', 'agent:x'] } } })
  const config = loadConfig()
  assert.deepEqual(projectFor(config, '/w/app/src').exclude, ['group:claude', 'agent:x', 'provider:a'])
  assert.deepEqual(projectFor(config, '/w/other').exclude, ['group:claude', 'agent:x'])
})

test('crews: "~" in the folder, wrong names and a crew without anybody are warnings', () => {
  write({
    agents: { opus: { type: 'claude' }, codex: { type: 'codex' } }, teams: { default: ['opus'] }, roles: { lead: { agents: ['gone1'] } },
    exclude: ['agent:gone2'], groups: { mine: ['provider:gone3'] },
    crews: {
      ok: { name: 'Ok', project: '~/ok', exclude: ['group:claude'], roles: { builder: { agents: ['gone4'] } } },
      empty: { name: 'Empty', project: '/e', exclude: ['group:subscriptions'] },
      typo: { name: 'Typo', project: '/t', exclude: ['group:gone5'] },
    },
  })
  const config = loadConfig()
  assert.equal(config.crews.ok.project, `${homedir()}/ok`)
  assert.deepEqual(configWarnings(config), [
    'exclude: нет агента gone2', 'groups.mine: нет провайдера gone3', 'crews.typo.exclude: нет группы gone5, поэтому запрещено всё',
    'roles.lead.agents: нет агента gone1, пропускаю', 'crews.ok.roles.builder.agents: нет агента gone4, пропускаю',
    'crews.empty: запрещены все агенты, работать некому', 'crews.typo: запрещены все агенты, работать некому',
  ])
})

test('own commands do not share an account by default', () => {
  const command = { type: 'command' as const, command: ['x'] }
  assert.deepEqual([accountOf('a', command), accountOf('b', command), accountOf('b', { ...command, account: 'a' })], ['command:a', 'command:b', 'a'])
  assert.deepEqual([accountOf('a', { type: 'claude' }), accountOf('b', { type: 'opencode', model: 'subq/m' })], ['claude', 'opencode:subq'])
})

test('one plan is one wallet, whichever program spends it, but every program has its own sign-in', () => {
  const through = (model: string, extra = {}) => ({ type: 'opencode' as const, model, ...extra })
  assert.deepEqual(healthKeys('a', through('claude-agent/opus')), ['agent:a', 'account:claude', 'login:opencode:claude-agent'])
  assert.deepEqual(healthKeys('a', through('openai/gpt-6-luna')), ['agent:a', 'account:codex', 'login:opencode:openai'])
  assert.deepEqual(healthKeys('a', { type: 'opencode', args: ['--model=openai/gpt-6-luna'] }), ['agent:a', 'account:codex', 'login:opencode:openai'])
  assert.deepEqual(healthKeys('a', { type: 'codex' }), ['agent:a', 'account:codex', 'login:codex'])
  assert.equal(accountOf('a', through('github-copilot/claude-opus-5.5')), 'opencode:github-copilot')
  assert.equal(accountOf('a', through('openai/gpt-6-luna', { account: 'work' })), 'work')
})

const catalog = () => {
  write({
    providers: {
      a: provider({ 'meta/llama': { id: 'llama-up' }, savant: { id: 'org/savant-1' } }),
      b: provider({ savant: { id: 'savant-b' } }),
      off: provider({ m: { id: 'm' } }, { enabled: false }),
    },
    chains: { best: ['b/savant', 'off/m', 'ghost/m', 'a/meta/llama'], solo: ['a/savant'] },
    agents: { opus: { type: 'claude' } },
    teams: { default: ['opus', 'nobody'] },
    projects: { '/p': { team: 'gone', allow: ['opus', 'a', 'typo'] } },
  })
  return loadConfig()
}
const names = (model: string, allow?: string[]) => candidates(catalog(), model, { allow, exclude: [], rules: [] }).map(item => `${item.provider}/${item.model}`)

test('candidates', () => {
  assert.deepEqual(names('best'), ['b/savant', 'a/meta/llama'])
  assert.deepEqual(names('solo'), ['a/savant'])
  assert.deepEqual(names('a/meta/llama'), ['a/meta/llama', 'b/savant'])
  assert.deepEqual(names('a/org/savant-1'), ['a/savant', 'b/savant', 'a/meta/llama'])
  assert.deepEqual(names('meta/llama'), ['a/meta/llama', 'b/savant'])
  assert.deepEqual(names('savant'), ['a/savant', 'b/savant', 'a/meta/llama'])
  assert.deepEqual(names('off/m'), ['b/savant', 'a/meta/llama'])
  for (const unknown of ['a/none', 'ghost/m', 'constructor', '']) assert.deepEqual(names(unknown), [], unknown)
})

test('allow limits every candidate, the fallback chain included', () => {
  assert.deepEqual(names('b/savant', ['a']), ['a/meta/llama'])
  assert.deepEqual(names('best', ['opus']), [])
  assert.deepEqual(names('best', []), [])
})

test('unknown references are warnings', () => {
  const warnings = configWarnings(catalog()).join('\n')
  for (const part of ['ghost/m', 'nobody', 'gone', 'typo']) assert.match(warnings, new RegExp(part))
  assert.equal(configWarnings(catalog()).length, 4)
})

test('waiting longer than fetch can is a warning, not an error', () => {
  write({ providers: { a: provider({}, { firstByteSeconds: 301, idleSeconds: 300 }) }, chains: { best: [] }, teams: { default: [] } })
  const [warning, ...rest] = configWarnings(loadConfig())
  assert.match(warning, /providers\.a\.firstByteSeconds/)
  assert.deepEqual(rest, [])
})

test('an allow list that leaves a gateway agent without providers is a warning', () => {
  const agents = { opus: { type: 'claude' }, pool: { type: 'opencode', model: 'baton/best' }, own: { type: 'opencode', model: 'subq/m' } }
  const warnings = (allow: string[]) => {
    write({ providers: { a: provider({}) }, chains: { best: [] }, agents, teams: { default: [] }, projects: { '/p': { allow } } })
    return configWarnings(loadConfig())
  }
  const [warning, ...rest] = warnings(['opus', 'pool'])
  assert.match(warning, /projects\.\/p\.allow: агент pool .*нет ни одного провайдера/)
  assert.deepEqual(rest, [])
  assert.deepEqual(warnings(['pool', 'a']), [])
  assert.deepEqual(warnings(['opus', 'own']), [])
})

test('crew rules and knowledge are checked when config.json is loaded', () => {
  const twenty = Array.from({ length: 20 }, (_, index) => ` Правило ${index + 1} `)
  const knowledge = [
    { name: ' Документы ', where: ' /x/docs ', when: ' описание API ' },
    { name: 'Сайт', where: 'https://example.com/api' },
  ]
  write({ crews: { c: { name: 'C', project: '/x', rules: twenty, knowledge } } })
  const config = loadConfig()
  assert.equal(config.crews.c.rules!.length, 20)
  assert.equal(config.crews.c.rules![0], 'Правило 1')
  assert.deepEqual(config.crews.c.knowledge, [
    { name: 'Документы', where: '/x/docs', when: 'описание API' },
    { name: 'Сайт', where: 'https://example.com/api' },
  ])
  write({ crews: { c: { name: 'C', project: '/x' } } })
  assert.deepEqual([loadConfig().crews.c.rules, loadConfig().crews.c.knowledge], [undefined, undefined])

  const bad: [object, RegExp][] = [
    [{ crews: { c: { name: 'C', project: '/x', rules: Array.from({ length: 21 }, (_, index) => `П${index}`) } } }, /crews\.c\.rules: правил может быть не больше 20/],
    [{ crews: { c: { name: 'C', project: '/x', rules: ['я'.repeat(301)] } } }, /crews\.c\.rules\[0\]: правило длиннее 300 знаков/],
    [{ crews: { c: { name: 'C', project: '/x', rules: ['   '] } } }, /crews\.c\.rules\[0\]: нужно непустое правило/],
    [{ crews: { c: { name: 'C', project: '/x', knowledge: [{ name: 'К', where: 'docs/a.md' }] } } }, /crews\.c\.knowledge\[0\]\.where: .*http\/https/],
    [{ crews: { c: { name: 'C', project: '/x', knowledge: [{ name: 'К', where: '/tmp/a', extra: true }] } } }, /crews\.c\.knowledge\[0\]: нет поля extra/],
    [{ crews: { c: { name: 'C', project: '/x', knowledge: [{ name: 'К', where: '/tmp/.env' }] } } }, /файл с ключами добавить нельзя/],
    [{ crews: { c: { name: 'C', project: '/x', knowledge: Array.from({ length: 21 }, (_, index) => ({ name: `М${index}`, where: `/tmp/${index}` })) } } }, /материалов может быть не больше 20/],
  ]
  for (const [value, message] of bad) {
    write(value)
    assert.throws(() => loadConfig(), message)
  }
})

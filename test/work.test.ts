import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { candidates, getConfig, loadConfig, updateConfig } from '../src/config.ts'
import { buildGraph } from '../src/graph.ts'
import { snapshot } from '../src/hub.ts'
import { TOOLS } from '../src/mcp.ts'
import { permitOf, setPermit } from '../src/permit.ts'
import { agentAllowed, describe, modelAllowed, policyOf } from '../src/policy.ts'
import { start } from '../src/server.ts'
import { accessOf, hostOf } from '../src/work.ts'
import { hasChrome, openChrome } from './chrome.ts'
import { DONE, end, failed, folder, hang, say, sleep, temp, world } from './world.ts'

// Every address here is invented, and nothing is ever fetched from it.
const CORP = 'git@git.corp.example:risk/antifraud-secret.git'
const git = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
function repo(...addresses: string[]): string {
  const dir = folder()
  addresses.forEach((address, index) => git(dir, 'remote', 'add', index ? `r${index}` : 'origin', address))
  return dir
}

const model = (id: string) => ({ [id]: { id } })
const parts = {
  providers: {
    pub: { type: 'openai', name: 'Паблик', baseUrl: 'http://127.0.0.1:1/v1', models: model('m') },
    corp: { type: 'openai', name: 'Шлюз', baseUrl: 'https://llm.corp.example/v1', models: model('n') },
  },
  chains: { best: ['pub/m', 'corp/n'], own: ['corp/n'] },
  agents: {
    opus: { type: 'claude', name: 'Опус', model: 'claude-opus-5-6' }, cx: { type: 'codex' },
    pool: { type: 'opencode', model: 'baton/best' }, inner: { type: 'opencode', model: 'baton/own' },
    routed: { type: 'claude', env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4141' } },
  },
  teams: { default: ['opus', 'cx', 'pool', 'inner', 'routed'] },
}
function config(patch: object = {}) {
  writeFileSync(join(temp, 'config.json'), JSON.stringify({ ...parts, ...patch }))
  return loadConfig()
}
const working = (dir: string, projects: object, place: object = { project: dir }) => {
  const now = config({ projects })
  return Object.keys(now.agents).filter(id => agentAllowed(now, policyOf(now, place), id))
}

test('the address says whose the repository is', () => {
  const cases: [string, string | undefined][] = [
    [CORP, 'git.corp.example'], ['https://user:pa@ss@Git.Corp.example:8443/a/b', 'git.corp.example'], ['ssh://git@git.corp.example:22/a', 'git.corp.example'],
    ['github.com:me/x.git', 'github.com'], ['work:risk/x', 'work'], ['/Users/me/x', undefined], ['../x', undefined], ['file:///x/y', undefined], ['', undefined],
  ]
  for (const [address, host] of cases) assert.equal(hostOf(address), host, address)
})

test('a repository is personal only when all its addresses are public', () => {
  const now = config()
  for (const address of ['git@github.com:me/x.git', 'https://gitlab.com/me/x', 'ssh://git@ssh.github.com:443/me/x', 'https://codeberg.org/me/x', 'git@bitbucket.org:me/x', '/tmp/copy']) {
    assert.equal(accessOf(now, repo(address)), undefined, address)
  }
  assert.equal(accessOf(now, folder()), undefined, 'no address')
  assert.equal(accessOf(now, folder(false)), undefined, 'no git')
  for (const address of [CORP, 'https://git.corp.example/a/b.git', 'https://github.com.corp.example/a', 'https://mygithub.com/a']) {
    assert.deepEqual([accessOf(now, repo(address))?.allow, accessOf(now, repo('git@github.com:me/x', address))?.host], [[], hostOf(address)], address)
  }
  const pushed = repo('git@github.com:me/x')
  git(pushed, 'remote', 'set-url', '--push', 'origin', CORP)
  assert.equal(accessOf(now, pushed)?.host, 'git.corp.example')
})

test('a worktree, a submodule, a folder inside and an edited address are noticed', () => {
  const now = config()
  const dir = repo(CORP)
  const copy = join(temp, 'copy-of-work')
  git(dir, 'worktree', 'add', '-q', copy)
  mkdirSync(join(dir, 'src/deep'), { recursive: true })
  for (const place of [copy, join(dir, 'src/deep')]) assert.equal(accessOf(now, place)?.host, 'git.corp.example', place)

  const outer = repo('git@github.com:me/outer'), inner = join(outer, 'inner'), store = join(outer, '.git/modules/inner')
  for (const path of [inner, join(outer, '.git/modules')]) mkdirSync(path)
  git(outer, 'init', '-q', '--separate-git-dir', store, inner)
  assert.equal(accessOf(now, inner), undefined)
  git(inner, 'remote', 'add', 'origin', CORP)
  assert.equal(accessOf(now, inner)?.host, 'git.corp.example')
  assert.equal(accessOf(now, outer), undefined)

  rmSync(store, { recursive: true })
  assert.equal(accessOf(now, inner)?.host, 'адрес не прочитался', 'nobody knows whose it is, so it is closed')
  const broken = folder()
  assert.equal(accessOf(now, broken), undefined)
  appendFileSync(join(broken, '.git/config'), '[remote "origin\n')
  assert.ok(accessOf(now, broken)?.closed)
})

test('a copy of a work repository and a new one inside it are work ones too', () => {
  const now = config()
  const dir = repo(CORP), inner = join(dir, 'services/new')
  mkdirSync(inner, { recursive: true })
  git(inner, 'init', '-q')
  const [copy, bare, second] = ['copy', 'bare.git', 'second'].map(name => join(temp, name))
  git(temp, 'clone', '-q', dir, copy)
  git(temp, 'clone', '-q', '--bare', dir, bare)
  git(bare, 'remote', 'set-url', 'origin', CORP)
  git(temp, 'clone', '-q', `file://${bare}`, second)
  for (const place of [inner, copy, second]) assert.equal(accessOf(now, place)?.host, 'git.corp.example', place)
  const mine = folder(), other = join(temp, 'other')
  git(temp, 'clone', '-q', mine, other)
  git(mine, 'remote', 'add', 'other', other)
  assert.equal(accessOf(now, mine), undefined, 'two that point at each other')
  git(mine, 'config', 'submodule.lib.url', CORP)
  assert.equal(accessOf(now, mine)?.host, 'git.corp.example', 'the code of the company lies inside')
  const plain = folder(false)
  writeFileSync(join(plain, 'HEAD'), '')
  assert.equal(accessOf(now, plain), undefined, 'a file with this name does not make a repository')
})

test('what cannot be read is closed and breaks nothing', () => {
  const dir = repo(CORP), loop = folder(false)
  symlinkSync('.git', join(loop, '.git'))
  assert.ok(accessOf(config(), loop)?.closed)
  for (const path of [dir, join(dir, '.git')]) {
    chmodSync(path, 0)
    try {
      assert.ok(accessOf(config({ crews: { w: { name: 'W', project: dir } } }), dir)?.closed, path)
    } finally {
      chmodSync(path, 0o755)
    }
  }
  // So does git answer after an update of macOS, until its tools are installed again.
  const bin = join(temp, 'bin'), { PATH } = process.env
  mkdirSync(bin)
  writeFileSync(join(bin, 'git'), '#!/bin/sh\necho "xcrun: error: invalid active developer path" >&2\nexit 1\n', { mode: 0o755 })
  const unseen = repo(CORP)
  process.env.PATH = bin
  try {
    assert.ok(accessOf(config(), unseen)?.closed)
  } finally {
    process.env.PATH = PATH
  }
  assert.equal(accessOf(config(), unseen)?.host, 'git.corp.example', 'the failure is not remembered')
})

test('the mark in README closes a project for good', () => {
  const dir = folder(false)
  writeFileSync(join(dir, 'Readme.md'), '# x\n')
  assert.equal(accessOf(config(), dir), undefined)
  writeFileSync(join(dir, 'Readme.md'), '# x\n<!-- fleet:noagent -->\n')
  const access = accessOf(config({ projects: { [dir]: { allow: ['opus'], work: false } } }), dir)
  assert.deepEqual([access?.refused, access?.allow], [true, []])
  assert.match(access!.closed!, /компания просит не давать этот репозиторий агентам/)
})

test('only the answer about the repository itself opens it', () => {
  const dir = repo(CORP)
  mkdirSync(join(dir, 'a/b'), { recursive: true })
  assert.deepEqual(working(dir, {}), [])
  assert.deepEqual(working(dir, { [temp]: { allow: ['opus'], work: false, tell: true } }), [], 'the folder around it does not count')
  assert.deepEqual(working(dir, { [dir]: { allow: ['opus'] } }), ['opus'])
  assert.deepEqual(working(join(dir, 'a/b'), { [dir]: { allow: ['opus'] } }), ['opus'])
  assert.deepEqual(working(dir, { [join(dir, 'a')]: { allow: ['opus'] } }), [], 'a part does not open the whole')
  assert.equal(working(dir, { [dir]: { work: false } }).length, 5)

  const mine = repo('git@github.com:me/x')
  assert.equal(working(mine, {}).length, 5)
  assert.deepEqual(working(mine, { [mine]: { work: true } }), [])
  const marked = folder(false)
  mkdirSync(join(marked, 'a'))
  assert.deepEqual(working(join(marked, 'a'), { [marked]: { work: true, allow: ['cx'] } }), ['cx'], 'outside git the marked folder is the project')
})

test('a crew that existed before, a linked one, the gateway and a new service are closed too', () => {
  const [dir, mine] = [repo(CORP), folder()]
  const crews = { w: { name: 'W', project: dir }, p: { name: 'P', project: mine } }
  const closed = config({ crews })
  for (const place of [{ crew: 'w' }, { project: dir }, { crew: 'p', linked: ['w'] }]) {
    const policy = policyOf(closed, place)
    assert.deepEqual([policy.allow, candidates(closed, 'best', policy)], [[], []])
    assert.match(describe(closed, policy), /^Проект «project\d+» закрыт: похоже на рабочий репозиторий \(git\.corp\.example\)/)
  }
  assert.deepEqual(policyOf(closed, { crew: 'p' }), { exclude: [], rules: [] }, 'a personal project has nothing new')
  assert.deepEqual(policyOf(closed), { exclude: [], rules: [] })

  const open = config({ crews, projects: { [dir]: { allow: ['corp', 'inner', 'routed', 'pool'] } }, providers: { ...parts.providers, fresh: { type: 'openai', baseUrl: 'http://127.0.0.1:1/v1', models: model('f') } } })
  const policy = policyOf(open, { crew: 'w' })
  assert.equal(modelAllowed(policy, 'fresh', 'f', { id: 'f' }), false)
  assert.deepEqual(candidates(open, 'best', policy).map(item => item.provider), ['corp'])
  // `routed` does not name its task, so the gateway would give it any model.
  assert.deepEqual(['inner', 'routed', 'opus'].map(id => agentAllowed(open, policy, id)), [true, false, false])
  const personal = config({ projects: { [mine]: { allow: ['routed'] } } })
  assert.equal(agentAllowed(personal, policyOf(personal, { project: mine }), 'routed'), true, 'a personal project works as before')
})

test('the answer of the owner: only what he ticked, and the agents that work through it', () => {
  const dir = repo(CORP)
  const now = config({ crews: { w: { name: 'W', project: dir, exclude: ['type:codex'] } }, projects: { [dir]: { check: 'make' } } })
  const asked = permitOf(now, 'w')
  assert.deepEqual(asked.services.map(({ id, company, allowed }) => [id, company, allowed]), [['opus', undefined, false], ['pub', undefined, false], ['corp', true, false]])
  assert.deepEqual([asked.work, asked.host, asked.tell], [true, 'git.corp.example', false])
  const raw = JSON.parse(readFileSync(join(temp, 'config.json'), 'utf8'))
  setPermit(raw, now, 'w', { allow: ['corp'], tell: false })
  assert.deepEqual(raw.projects, { [dir]: { check: 'make', tell: false, allow: ['corp', 'pool', 'inner'] } })
  setPermit(raw, now, 'w', { allow: ['pub', 'corp'] })
  assert.deepEqual(raw.projects[dir].allow, ['pub', 'corp', 'pool', 'inner', 'routed'])
  setPermit(raw, now, 'w', { allow: [] })
  assert.deepEqual(raw.projects[dir].allow, [])
})

test('the owner sees where the code goes, and one id stands for everybody who has it', () => {
  const dir = repo(CORP), link = join(temp, 'alias')
  symlinkSync(dir, link)
  const agents = { pub: { type: 'claude', name: 'Клод' }, far: { type: 'claude', env: { ANTHROPIC_BASE_URL: 'https://api.far.example/x', ANTHROPIC_AUTH_TOKEN: 'keychain:far' } } }
  const now = config({ agents, teams: { default: ['pub'] }, crews: { w: { name: 'W', project: dir } }, projects: { [dir]: { check: 'make' }, [link]: { allow: ['pub'] } } })
  assert.deepEqual(permitOf(now, 'w').services.map(({ id, name, about, allowed }) => [id, name, about, allowed]), [
    ['pub', 'Клод и Паблик', 'Claude Code и 127.0.0.1', true], ['far', 'far', 'Claude Code, api.far.example', false], ['corp', 'Шлюз', 'llm.corp.example', false],
  ])
  // Written at the other name of the folder, the old answer would stay in force.
  updateConfig(raw => setPermit(raw, now, 'w', { allow: [] }))
  assert.ok(accessOf(getConfig(), dir)?.closed)
})

// ---------- work itself ----------

const LIMIT = failed('quota', 'limit', { resetAt: Date.now() + 60 * 60_000 })

test('a task and a picked-up session are refused before anybody has seen them', () => {
  const dir = repo(CORP)
  const w = world({ a: () => DONE }, { projects: { [dir]: { autoTakeover: true } } })
  const seed = [{ at: 1, leg: 0, agent: 'claude', kind: 'text' as const, text: 'x' }]
  for (const extra of [{}, { seed }, { first: 'a' }]) assert.throws(() => w.runner.submit({ dir, prompt: 'x', ...extra }), /закрыт: похоже на рабочий репозиторий/)
  assert.deepEqual([w.store.listTasks().length, w.calls.length, w.notes.length], [0, 0, 0])
})

test('at a limit the work goes only to those the owner has allowed, and nothing about it is told', async () => {
  const dir = repo(CORP)
  const w = world({ a: () => [LIMIT], outsider: () => DONE, b: () => [say('Секретный итог.\nBATON: DONE'), end] }, { projects: { [dir]: { allow: ['a', 'b'] } } })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'Секретная задача' })
  await w.until(id, 'done')
  assert.deepEqual(w.calls.map(call => call.agent), ['a', 'b'])
  assert.deepEqual(w.notes, [`Готово: Рабочая задача ${id}`])
})

test('waiting and a failure are told without words of the project, and the owner may ask for more', async () => {
  const dir = repo(CORP)
  const secret = `${dir}/secret.py: boom`
  const scripts = { a: () => [LIMIT], b: () => [failed('unknown', secret)] }
  const w = world(scripts, { projects: { [dir]: { allow: ['a'] } } })
  w.runner.start()
  const waits = w.runner.submit({ dir, prompt: 'Секретная задача' })
  await w.until(waits.id, 'waiting')
  assert.deepEqual(w.notes, [`Ждёт: Рабочая задача ${waits.id}. Продолжу сам.`])

  const f = world(scripts, { projects: { [dir]: { allow: ['b'] } } })
  f.runner.start()
  const fails = f.runner.submit({ dir, prompt: 'Секретная задача' })
  await f.until(fails.id, 'failed', 'waiting')
  assert.ok(f.store.legs(fails.id)[0]!.failure!.message.includes('secret.py'), 'the owner sees the whole reason')
  const hub = JSON.stringify(snapshot(getConfig(), f.store, f.health))
  for (const word of ['Секретн', 'secret.py', basename(dir)]) assert.ok(!hub.includes(word) && !f.notes.join().includes(word), word)

  const open = world({ a: () => DONE }, { projects: { [dir]: { allow: ['a'], tell: true } } })
  open.runner.start()
  const told = open.runner.submit({ dir, prompt: 'Задача' })
  await open.until(told.id, 'done')
  assert.match(open.notes[0]!, /^Готово: Задача \(project/)
})

test('the words of a limit do not get out through the state of the agent', async () => {
  const dir = repo(CORP)
  const w = world({ a: () => [failed('quota', `${dir}/secret.py: daily transfer limit reached`)] }, { projects: { [dir]: { allow: ['a'] } } })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  await w.until(id, 'waiting')
  const hub = JSON.stringify(snapshot(getConfig(), w.store, w.health))
  assert.ok(hub.includes('"kind":"quota"') && !hub.includes('secret.py') && !hub.includes(basename(dir)))
})

test('a project closed in the middle of the work stops it at once', async () => {
  const dir = repo(CORP)
  const agents = { a: { type: 'command', command: ['x'] } }
  const w = world({ a: hang }, { projects: { [dir]: { allow: ['a'] } } })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  await w.seen(1)
  writeFileSync(join(temp, 'config.json'), JSON.stringify({ agents, teams: { default: ['a'] } }))
  w.runner.tick()
  assert.match((await w.until(id, 'stopped')).note!, /закрыт: похоже на рабочий репозиторий/)
})

test('the hub hears only the number, state and time of a work task', () => {
  const [dir, mine] = [repo(CORP), folder()]
  const crews = { 'antifraud-secret': { name: 'Секретная команда', project: dir, duty: 'Секретные правила' }, site: { name: 'Сайт', project: mine } }
  const w = world({ a: () => DONE }, { crews, projects: { [dir]: { allow: ['a'] } } })
  w.store.addLink({ id: 'l', from: 'site', to: 'antifraud-secret', note: 'Секретная связь', createdAt: 1 })
  const secret = w.runner.submit({ dir, prompt: 'Секретная задача' })
  const personal = w.runner.submit({ dir: mine, prompt: 'Личная задача' })
  const [step] = w.store.steps(secret.id)
  const leg = w.store.startLeg({ task: step!.id, agent: 'a', startedAt: Date.now() })
  w.store.addJournal(step!.id, { at: Date.now(), leg, agent: 'a', kind: 'text', text: 'Секретные слова' })
  w.store.updateTask(secret.id, { state: 'stopped', note: 'Секретный вопрос' })

  const sent = () => snapshot(getConfig(), w.store, w.health) as any
  const check = (body: any) => {
    const { created, updated, ...rest } = body.tasks.find((task: any) => task.id === secret.id)
    assert.deepEqual(rest, { id: secret.id, title: `Рабочая задача ${secret.id}`, state: 'stopped', wake: null, legs: [] })
    assert.ok(created > 0 && updated > 0)
    assert.doesNotMatch(JSON.stringify(body), /[Сс]екрет|secret|corp/)
    assert.ok(!JSON.stringify(body).includes(basename(dir)))
  }
  const body = sent()
  check(body)
  assert.deepEqual(body.graph.crews.map(({ id }: any) => id), ['site'])
  assert.deepEqual([body.graph.links, body.graph.attention], [[], [{ text: `Рабочая задача ${secret.id} ждёт вас`, task: secret.id }]])
  assert.ok(body.tasks.some((task: any) => task.id === personal.id && task.title === 'Личная задача'))
  assert.ok(body.events.some((event: any) => event.task === personal.id))

  const graph = buildGraph(getConfig(), w.store, w.health)
  assert.equal(graph.crews[0]!.task!.title, 'Секретная задача', 'the page of the owner shows everything')
  assert.equal(graph.crews[0]!.locked, undefined)
  // The folder is gone, and nothing says any more that it was a work one.
  rmSync(dir, { recursive: true })
  check(sent())
})

// ---------- the daemon ----------

test('only the page opens a work project', async t => {
  const [dir, mine, forbidden] = [repo(CORP), folder(), repo(CORP)]
  writeFileSync(join(forbidden, 'README.md'), '<!-- fleet:noagent -->')
  // `cat` stands for every agent: nobody real is started.
  const agents = { one: { type: 'command', name: 'Первый', command: ['cat'] }, two: { type: 'command', name: 'Второй', command: ['cat'] } }
  writeFileSync(join(temp, 'config.json'), JSON.stringify({ providers: parts.providers, agents, teams: { default: ['one', 'two'] } }))
  const daemon = await start({ port: 0 })
  t.after(() => daemon.close())
  updateConfig(raw => { raw.port = daemon.port })
  const at = `http://127.0.0.1:${daemon.port}`
  const main = readFileSync(join(temp, 'token'), 'utf8')
  const call = async (method: string, path: string, body?: object, token = main): Promise<{ status: number, body: any }> => {
    const answer = await fetch(at + path, { method, headers: { authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) })
    return { status: answer.status, body: await answer.json() }
  }
  const link = async (): Promise<string> => (await call('POST', '/api/ui')).body.url
  const page = (await call('POST', '/ui/login', { code: new URL(await link()).hash.slice(1) })).body.token

  const refused = await call('POST', '/api/crews', { project: forbidden })
  assert.equal(refused.status, 400)
  assert.match(refused.body.error.message, /компания просит не давать/)

  const personal = await call('POST', '/api/crews', { project: mine })
  assert.equal(personal.body.locked, undefined)
  assert.match(personal.body.message, /^Запретов нет\.\nОстались: агенты Первый, Второй/)
  const made = await call('POST', '/api/crews', { project: dir, name: 'Работа' })
  assert.equal(made.body.locked, true)
  assert.match(made.body.message, /закрыт: похоже на рабочий репозиторий/)
  const permit = `/api/crews/${made.body.id}/permit`
  const locked = async () => (await call('GET', '/api/graph', undefined, page)).body.crews.find((crew: any) => crew.id === made.body.id).locked

  assert.match(await locked(), /git\.corp\.example/)
  assert.equal((await call('GET', `/api/settings?crew=${made.body.id}`, undefined, page)).body.crew.closed, true)
  assert.equal((await call('POST', '/api/tasks', { dir, prompt: 'x' })).status, 423)
  const headers = { authorization: `Bearer ${main}`, 'x-baton-project': dir }
  assert.deepEqual((await (await fetch(`${at}/v1/models`, { headers })).json() as any).data, [])
  assert.equal((await call('POST', permit, { allow: ['one'] })).status, 403, 'an agent holds this token')
  assert.equal((await call('POST', permit, { allow: ['nobody'] }, page)).status, 400)
  assert.equal((await call('POST', permit, { allow: ['one'], tell: 'yes' }, page)).status, 400)
  assert.match(await locked(), /закрыт/)

  // What an outer agent is told to do and to say.
  const words = /git\.corp\.example.*Скажи владельцу.*решает только он сам.*baton_open.*Сам ничего не разрешай/s
  assert.match(await TOOLS.baton_start!.run({ project: dir }), words)
  await assert.rejects(TOOLS.baton_submit!.run({ project: dir, task: 'x' }), ({ message }) => words.test(message) && message.includes('Задача не принята'))
  assert.match(await TOOLS.baton_start!.run({ project: mine }), /Команда включена\. Скажи владельцу одной фразой/)

  await t.test('the owner ticks the services on the page', { skip: !hasChrome && 'needs Google Chrome', timeout: 60_000 }, async () => {
    const chrome = await openChrome()
    try {
      const tab = await chrome.open(await link(), 1440, 900)
      await tab.until(`(() => { const found = [...document.querySelectorAll('.crew')].find(node => node.textContent === ${JSON.stringify(getConfig().crews[made.body.id]!.name)}); found?.click(); return found })()`)
      await tab.until(`[...document.querySelectorAll('#drawer button')].some(node => node.textContent === 'Кому можно отдавать код')`)
      assert.equal(await tab.run(`document.querySelector('#drawer textarea') === null`), true, 'a closed project has no task form')
      await tab.run(`[...document.querySelectorAll('#drawer button')].find(node => node.textContent === 'Кому можно отдавать код').click()`)
      await tab.until(`document.querySelectorAll('#drawer .permit-row').length === 5`)
      assert.match(await tab.run(`document.querySelector('#drawer .permit').textContent`), /Похоже на рабочий репозиторий: git\.corp\.example\..*Он тоже может передавать запросы наружу/s)
      assert.deepEqual(await tab.run(`[document.querySelectorAll('#drawer :checked').length, document.querySelector('#drawer .permit .main').disabled]`), [0, true])
      await tab.run(`document.querySelector('#drawer .permit input').click(), document.querySelector('#drawer .permit .main').click()`)
      await tab.until(`!document.querySelector('[data-live^="locked"]') && document.querySelector('#drawer .permit')`)
      await tab.run(`[...document.querySelectorAll('#drawer button')].find(node => node.textContent === 'К команде').click()`)
      await tab.until(`document.querySelector('#drawer .foot textarea')`)
      assert.deepEqual(getConfig().projects[dir], { tell: false, allow: ['one'] })
      await tab.close()
    } finally {
      await chrome.close()
    }
  })

  assert.equal((await call('POST', permit, { allow: ['two'], tell: true }, page)).status, 200)
  assert.deepEqual([await locked(), getConfig().projects[dir]], [undefined, { tell: true, allow: ['two'] }])
  assert.equal((await call('POST', '/api/tasks', { dir, prompt: 'x' })).status, 200)
  await call('POST', permit, { allow: [] }, page)
  assert.match(await locked(), /закрыт/)
})

test('of a part that has stopped in a closed project only the number of its task is told', async () => {
  const dir = repo(CORP); let free = false
  const lead = '```json\n' + JSON.stringify({ steps: [1, 2].map(n => ({ who: `Секретный ${n}`, title: `Секрет ${n}`, text: `часть ${n}`, after: [] })), done: ['а'], review: false }) + '\n```\nBATON: DONE'
  const w = world({ a: async function* ({ prompt }) {
    if (prompt.startsWith('Ты ведущий')) { yield say(lead); yield end; return }
    if (prompt.includes('часть 2')) { yield say('BATON: BLOCKED секретный вопрос'); yield end; return }
    while (!free) await sleep(5)
    yield* DONE
  } }, { idleMinutes: 2000, crews: { s: { name: 'Секретная', project: dir } }, projects: { [dir]: { allow: ['a'] } } })
  w.runner.start(); const { id } = w.runner.submit({ dir, prompt: 'Секретная задача' })
  for (let i = 0; i < 2000 && w.store.getTask(`${id}-3`)?.state !== 'stopped'; i++) await sleep(5)
  assert.deepEqual(w.notes, [`Нужно ваше решение: Рабочая задача ${id}. Остальные работают`])
  const body = JSON.stringify(snapshot(getConfig(), w.store, w.health))
  assert.doesNotMatch(body, /[Сс]екрет|secret|corp/); assert.ok(body.includes(`Рабочая задача ${id}`))
  assert.deepEqual((snapshot(getConfig(), w.store, w.health) as any).graph.attention, [{ text: `Рабочая задача ${id} ждёт вас`, task: id }])
  assert.match(buildGraph(getConfig(), w.store, w.health).attention[0].text, /Секрет 2/, 'the page of the owner shows it')
  free = true; await w.until(`${id}-2`, 'done')
})

test('no role, hand-over, limit or word of the owner brings a part of a closed project to an AI that is not allowed there', async () => {
  const dir = repo(CORP); let limits = 2
  const lead = '```json\n' + JSON.stringify({ steps: [['Дизайнер', []], ['Мастер', []], ['Дизайнер', [1, 2]]].map(([who, after], i) => ({ who, title: `Ч${i + 1}`, text: `часть ${i + 1}`, after })), done: ['а'], review: true }) + '\n```\nBATON: DONE'
  const eyes = '```json\n{"criteria":[{"n":1,"met":"yes","how":"смотрел"}],"findings":[]}\n```\nBATON: DONE'
  const inside = async function* ({ prompt }: { prompt: string }) {
    if (prompt.startsWith('Ты ведущий')) { yield say(lead); yield end; return }
    if (prompt.startsWith('Ты проверяющий') || prompt.includes('Страж')) { yield say(eyes); yield end; return }
    await sleep(30)
    if (limits-- > 0) { yield failed('quota', 'предел', { resetAt: Date.now() + 200 }); return }
    yield* DONE
  }
  const foreign = { agents: ['outsider'] }
  const w = world({ outsider: () => DONE, a: inside, b: inside }, { idleMinutes: 2000, projects: { [dir]: { allow: ['a', 'b'] } }, crews: { s: { name: 'С', project: dir, roles: {
    lead: foreign, builder: foreign, reviewer: foreign, des: { title: 'Дизайнер', prompt: 'секрет', ...foreign }, eye: { title: 'Страж', looks: true, after: true, ...foreign },
  } } } })
  w.runner.start(); const { id } = w.runner.submit({ dir, prompt: 'Секретная задача' })
  await sleep(200)
  if (!w.calls.length) { // a role of foreign AIs only waits for the owner instead of going to them
    updateConfig(raw => { for (const role of Object.values<any>(raw.crews.s.roles)) role.agents = ['outsider', 'a', 'b'] })
    w.runner.resume(id)
  }
  await w.seen(3)
  for (const { id: step } of w.store.steps(id)) assert.throws(() => w.runner.switch(step, 'outsider'))
  const { state, note } = await w.until(id, 'done', 'stopped', 'failed'); assert.equal(state, 'done', note)
  assert.ok(w.calls.length > 6); assert.deepEqual(w.calls.filter(({ agent }) => agent === 'outsider'), [])
  assert.doesNotMatch(JSON.stringify([snapshot(getConfig(), w.store, w.health), w.notes]), /[Сс]екрет|Дизайнер|Страж|Ч1/)
})

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, test } from 'node:test'
import { getConfig } from '../src/config.ts'
import { Health } from '../src/health.ts'
import { snapshot } from '../src/hub.ts'
import { askFolder, Clones, ownFolder, repository, showFolder } from '../src/places.ts'
import { ensureToken, startServer, type Deps, type Server } from '../src/server.ts'
import { openStore } from '../src/store.ts'
import type { Clone, Task } from '../src/types.ts'
import { ProjectClosed } from '../src/work.ts'

// What the page does besides looking: projects, tasks and outlines from the graph. Everything on its own home, and git never leaves this machine.

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'baton-desk-')))
const home = join(temp, 'home'), outside = join(temp, 'outside'), bin = join(temp, 'bin')
for (const path of [join(home, 'Desktop/shop/src'), join(home, 'Desktop/notes'), join(home, '.ssh'), join(home, 'Library/Mail'), join(home, 'a/.hidden/b'), join(outside, 'secret'), bin]) mkdirSync(path, { recursive: true })
process.env.HOME = home
process.env.BATON_HOME = join(temp, 'baton')
process.env.GIT_CONFIG_GLOBAL = join(temp, 'gitconfig')
for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_DATA_HOME', 'GIT_SSH_COMMAND']) delete process.env[name]
writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n name = Owner\n email = owner@example.com\n[init]\n defaultBranch = main\n')
mkdirSync(process.env.BATON_HOME)
const file = join(process.env.BATON_HOME, 'config.json')
const shop = join(home, 'Desktop/shop')
const git = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' })
git(shop, 'init', '-q')
writeFileSync(join(shop, 'package.json'), '{"scripts":{"test":"node --test"}}')
symlinkSync(join(outside, 'secret'), join(home, 'Desktop/sly'))
symlinkSync(shop, join(home, 'Desktop/alias'))

const base = {
  providers: { a: { type: 'openai', baseUrl: 'http://127.0.0.1:1/v1', models: { m: { id: 'm' }, n: { id: 'n' } } } },
  chains: { best: ['a/m'] },
  agents: { pool: { type: 'opencode', model: 'baton/best' }, one: { type: 'command', command: ['true'] }, two: { type: 'command', command: ['true'] }, off: { type: 'command', command: ['true'], enabled: false } },
  teams: { default: ['one', 'two'] },
  crews: { shop: { name: 'Магазин', project: shop }, bot: { name: 'Бот', project: join(home, 'Desktop/notes') } },
}
const write = (value: object = base) => writeFileSync(file, JSON.stringify(value))

const store = openStore(':memory:')
const seen: any[] = []
let picked: string | undefined | (() => Promise<string | undefined>)
let closed = false, answers = true
const deps = {
  store, health: new Health(store), engine: {}, protocols: {},
  async *callUpstream() {
    if (!answers) throw new Error('нет сети')
    yield { type: 'tool', call: { id: '1', name: 'ping', args: '{}' } }
  },
  mac: {
    ask: async (prompt: string) => { seen.push(['ask', prompt]); return typeof picked === 'function' ? picked() : picked },
    show: async (path: string) => { seen.push(['show', path]) },
  },
  runner: {
    submit(input: any): Task {
      seen.push(['submit', input])
      if (closed) throw new ProjectClosed('Проект «shop» закрыт')
      const task: Task = { id: `t${seen.length}`, title: input.prompt, dir: input.dir, project: input.dir, prompt: input.prompt, crew: input.crew, team: 'default', state: 'queued', createdAt: Date.now(), updatedAt: Date.now() }
      store.createTask(task)
      return task
    },
    ais: (place: any) => { seen.push(['ais', place]); return { choice: place.knob ?? 'wise', money: 0, source: '', who: [], offers: [] } },
    heal: (key: string) => { seen.push(['heal', key]) },
    tick() {}, changes: async () => [], mayPay: () => true, instead: () => [], only: () => undefined,
  },
} as unknown as Deps

let server: Server, token: string, page: string
before(async () => {
  write()
  token = ensureToken()
  server = await startServer(deps, { port: 0 })
  const { url } = (await call('POST', '/api/ui', undefined, token)).body
  page = (await call('POST', '/ui/login', { code: url.split('#')[1] }, '')).body.token
})
after(() => server.close())
beforeEach(() => {
  write()
  seen.length = 0
  picked = undefined
  closed = false
  answers = true
})

/** As the page, unless another token is given. */
function call(method: string, path: string, body?: unknown, as = page): Promise<{ status: number, body: any }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.port, method, path, headers: { authorization: as && `Bearer ${as}` } }, res => {
      let text = ''
      res.on('data', chunk => text += chunk)
      res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text) }))
    })
    req.on('error', reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}
const refused = async (status: number, words: RegExp, method: string, path: string, body?: unknown) => {
  const answer = await call(method, path, body)
  assert.equal(answer.status, status, `${method} ${path} ${JSON.stringify(body)}: ${JSON.stringify(answer.body)}`)
  assert.match(answer.body.error.message, words)
}
const place = (path: string) => `/api/place?path=${encodeURIComponent(path)}`

test('a folder of the owner is real, inside his home and not hidden', async () => {
  assert.equal(ownFolder('~/Desktop/shop'), shop)
  assert.equal(ownFolder(join(home, 'Desktop/alias')), shop, 'a link leads to where it leads')
  const { body } = await call('GET', place(`${shop}/../shop`))
  assert.deepEqual(body, { path: shop, name: 'shop', where: '~/Desktop', git: true, checks: ['npm test'], crews: ['Магазин'] })
  for (const [path, words] of [
    [home, /вся домашняя папка/], [`${shop}/../..`, /вся домашняя папка/], [outside, /внутри вашей домашней/], [`${home}/../outside`, /внутри вашей домашней/], [join(home, 'Desktop/sly'), /внутри вашей домашней/], ['/etc', /внутри/],
    [join(home, '.ssh'), /скрытая/], [join(home, 'a/.hidden/b'), /скрытая/], [join(home, 'Library/Mail'), /служебная/],
    [join(home, 'nope'), /Такой папки нет/], [join(shop, 'package.json'), /Такой папки нет/], ['Desktop/shop', /Такой папки нет/], [`${shop}\n`, /Нужна папка/], [`${shop}\u0000`, /Нужна папка/], ['', /Нужна папка/], [`/${'x'.repeat(2000)}`, /Нужна папка/],
  ] as [string, RegExp][]) await refused(400, words, 'GET', place(path))
  await refused(400, /Нужна папка/, 'GET', '/api/place')
})

test('a new folder gets git, and nothing that was there is touched', async () => {
  const { status, body } = await call('POST', '/api/folders', { where: '~/Desktop', name: ' Новый сайт ' })
  assert.equal(status, 200)
  assert.deepEqual([body.path, body.git, body.crews], [join(home, 'Desktop/Новый сайт'), true, []])
  assert.ok(existsSync(join(body.path, '.git')))
  writeFileSync(join(body.path, 'mine'), '')
  await refused(400, /уже есть/, 'POST', '/api/folders', { where: '~/Desktop', name: 'Новый сайт' })
  assert.ok(existsSync(join(body.path, 'mine')))
  for (const [name, words] of [['../x', /косых/], ['a/b', /косых/], ['a:b', /двоеточий/], ['.git', /точки или дефиса/], ['-rf', /точки или дефиса/], ['..', /точки/], ['', /Назовите/], ['a\u0007', /косых|знак/], ['x'.repeat(300), /Слишком длинное/], [5, /Назовите/]] as [unknown, RegExp][]) {
    await refused(400, words, 'POST', '/api/folders', { where: '~/Desktop', name })
  }
  for (const where of [outside, '~/Desktop/sly', '~/.ssh', undefined]) await refused(400, /./, 'POST', '/api/folders', { where, name: 'x' })
  assert.deepEqual(readdirSync(join(outside, 'secret')), [])
  assert.equal((await call('POST', '/api/folders', { where: '~', name: 'top' })).status, 200, 'a new one may lie in the home itself')
})

test('the window of macOS: a folder, a refusal in silence, and never two at once', async () => {
  picked = `${shop}/`
  assert.equal((await call('POST', '/api/pick', {})).body.place.path, shop)
  assert.deepEqual((await call('POST', '/api/pick', { around: true })).body, { path: shop, name: '~/Desktop/shop' })
  picked = undefined
  assert.deepEqual((await call('POST', '/api/pick', {})).body, {})
  picked = outside
  await refused(400, /внутри вашей домашней/, 'POST', '/api/pick', {})
  let answer = (_: string | undefined) => {}
  picked = () => new Promise(done => { answer = done })
  const first = call('POST', '/api/pick', {})
  while (seen.filter(([what]) => what === 'ask').length < 5) await new Promise(done => setTimeout(done, 5))
  await refused(409, /уже открыто/, 'POST', '/api/pick', {})
  answer(undefined)
  assert.deepEqual((await first).body, {})
  picked = () => Promise.reject(new Error('Окно выбора папки не открылось: нет экрана'))
  await refused(400, /не открылось/, 'POST', '/api/pick', {})
  picked = undefined
  assert.equal((await call('POST', '/api/pick', {})).status, 200, 'it can be opened again after a failure')
})

test('the programs of macOS get what the page says only as an argument', async () => {
  const program = join(bin, 'osascript'), log = join(temp, 'said')
  const fake = (body: string) => { writeFileSync(program, `#!/bin/sh\n${body}\n`); chmodSync(program, 0o755) }
  const signal = new AbortController().signal
  fake(`for last; do :; done; printf %s "$last" > '${log}'; echo '/Users/me/мой проект/'`)
  assert.equal(await askFolder('Где "код"; $(rm)', signal, program), '/Users/me/мой проект/')
  assert.equal(readFileSync(log, 'utf8'), 'Где "код"; $(rm)')
  fake('echo "execution error: User canceled. (-128)" >&2; exit 1')
  assert.equal(await askFolder('x', signal, program), undefined)
  fake('echo "execution error: no user interaction (-1713)" >&2; exit 1')
  await assert.rejects(askFolder('x', signal, program), /не открылось: execution error/)
  const gone = new AbortController()
  fake('sleep 20')
  const asked = askFolder('x', gone.signal, program)
  setTimeout(() => gone.abort(), 50)
  assert.equal(await asked, undefined, 'the page has gone')

  fake(`printf '%s|' "$@" > '${log}'`)
  await showFolder(shop, program)
  assert.equal(readFileSync(log, 'utf8'), `-a|Finder|${shop}|`)
  mkdirSync(join(home, 'Evil.app'))
  await showFolder(join(home, 'Evil.app'), program)
  assert.equal(readFileSync(log, 'utf8'), `-R|${join(home, 'Evil.app')}|`, 'a program is only pointed at')
  await assert.rejects(showFolder(join(home, 'nope'), program), /больше нет/)
})

test('only https and ssh addresses without secrets go to git', async () => {
  for (const [given, url, name] of [
    ['https://github.com/me/shop.git', 'https://github.com/me/shop.git', 'shop'], ['github.com/me/shop', 'https://github.com/me/shop', 'shop'], ['https://github.com/me/shop/tree/main/src?tab=x#top', 'https://github.com/me/shop', 'shop'],
    ['git@github.com:me/shop.git', 'git@github.com:me/shop.git', 'shop'], ['ssh://git@git.example.com:2222/a/b.git', 'ssh://git@git.example.com:2222/a/b.git', 'b'], [' https://git.example.com/a/b/ ', 'https://git.example.com/a/b', 'b'],
  ]) assert.deepEqual(repository(given), { url, name })
  for (const given of [
    '', 'http://github.com/me/x', 'file:///etc', 'ext::sh -c id', 'git://github.com/me/x', '/etc/passwd', '../x', '--upload-pack=id', '-oProxyCommand=id@host:x', 'git@-oProxyCommand=id:x', 'ssh://-oProxyCommand=id/x', 'git@host:-x',
    'https://me:secret@github.com/me/x', 'https://ghp_token@github.com/me/x', 'https://github.com', 'https://a.b/x y', 'https://a.b/x\n--config=y', `https://a.b/${'x'.repeat(600)}`, null, {},
  ]) assert.throws(() => repository(given), Error, String(given))
  for (const body of [{ url: 'ext::sh -c id', where: '~' }, { url: 'https://a.b/c', where: outside }, { url: 'https://a.b/c', where: '~', name: '../c' }, { url: 'https://a.b/c', where: '~', gb: 500 }, { url: 'https://a.b/c', where: '~', gb: '1' }, { url: 'https://a.b/c', where: '~/Desktop', name: 'shop' }]) {
    await refused(400, /./, 'POST', '/api/clones', body)
  }
  assert.ok(existsSync(join(shop, 'package.json')))
})

test('a repository is downloaded, and one that fails or is called off leaves nothing', async t => {
  // In place of a server: what git would ask of it over ssh is done right here.
  const source = join(temp, 'source')
  mkdirSync(source)
  git(source, 'init', '-q')
  writeFileSync(join(source, 'Makefile'), 'test:\n\ttrue\n')
  git(source, 'add', '.')
  git(source, 'commit', '-qm', 'one')
  const ssh = join(bin, 'ssh')
  const answer = (script: string) => { writeFileSync(ssh, `#!/bin/sh\nfor last; do :; done\nprintf '%s\\n' "$*" > '${temp}/ssh-args'\n${script}\n`); chmodSync(ssh, 0o755) }
  process.env.GIT_SSH_COMMAND = ssh
  t.after(() => { delete process.env.GIT_SSH_COMMAND })
  const ended = async (id: string) => {
    for (;;) {
      const { body } = await call('GET', `/api/clones/${id}`) as { body: Clone }
      if (body.state !== 'running') return body
      await new Promise(done => setTimeout(done, 20))
    }
  }
  const start = async (more: object = {}) => {
    const { status, body } = await call('POST', '/api/clones', { url: `git@example.com:${source}`, where: '~/Desktop', name: 'copy', ...more })
    assert.equal(status, 200, JSON.stringify(body))
    return body as Clone
  }

  answer('eval "$last"')
  const done = await ended((await start()).id)
  assert.equal(done.state, 'done', done.error)
  assert.deepEqual([done.place!.path, done.place!.checks], [join(home, 'Desktop/copy'), ['make test']])
  assert.ok(existsSync(join(home, 'Desktop/copy/Makefile')))
  assert.match(readFileSync(join(temp, 'ssh-args'), 'utf8'), /-oBatchMode=yes/)

  for (const [script, words] of [
    ['echo "git@example.com: Permission denied (publickey)." >&2; exit 255', /example\.com не пустил/], ['echo "Host key verification failed." >&2; exit 255', /ещё не знает example\.com/],
    ['echo "ERROR: Repository not found." >&2; exit 1', /репозитория нет/], ['echo "Receiving objects:  10% (1/10), 1.50 GiB | 9 MiB/s" >&2; sleep 20', /больше 1 ГБ/],
  ] as [string, RegExp][]) {
    answer(script)
    const failed = await ended((await start({ name: 'bad', gb: 1 })).id)
    assert.equal(failed.state, 'failed')
    assert.match(failed.error!, words)
    assert.ok(!existsSync(join(home, 'Desktop/bad')), 'nothing is left')
  }

  // What a repository brings is only read when it is a file of its own and of a sane size.
  const evil = join(temp, 'evil')
  mkdirSync(evil)
  git(evil, 'init', '-q')
  symlinkSync('/dev/zero', join(evil, 'package.json'))
  symlinkSync('/dev/zero', join(evil, 'README.md'))
  symlinkSync(join(source, 'Makefile'), join(evil, 'Makefile'))
  git(evil, 'add', '.')
  git(evil, 'commit', '-qm', 'one')
  answer('eval "$last"')
  const taken = await ended((await start({ url: `git@example.com:${evil}`, name: 'evil' })).id)
  assert.deepEqual([taken.state, taken.place?.checks], ['done', []])

  assert.deepEqual((await call('GET', '/api/clones')).body, {})

  answer('sleep 20')
  const { id } = await start({ name: 'slow' })
  assert.deepEqual((({ id, url, state }) => [id, url, state])((await call('GET', '/api/clones')).body), [id, `git@example.com:${source}`, 'running'], 'a page opened again finds it')
  await refused(409, /Уже скачивается/, 'POST', '/api/clones', { url: 'https://a.b/c', where: '~' })
  assert.equal((await call('DELETE', `/api/clones/${id}`)).status, 200)
  const off = await ended(id)
  assert.deepEqual([off.state, off.stage, off.error], ['failed', 'Отменено', undefined])
  assert.ok(!existsSync(join(home, 'Desktop/slow')))
  await refused(404, /прервалось/, 'GET', '/api/clones/nope')

  // git says nothing of the size here, and only the disk shows it: while it works, or when it has already unpacked everything.
  for (const script of ['sleep 20', 'eval "$last"']) {
    answer(script)
    const heavy = new Clones(async () => 1.5)
    const { id } = heavy.start({ url: `git@example.com:${source}`, where: '~/Desktop', name: 'big', gb: 1 }, () => { throw new Error('too late') })
    while (heavy.busy()) await new Promise(done => setTimeout(done, 20))
    assert.match(heavy.get(id)!.error!, /больше 1 ГБ/)
    assert.ok(!existsSync(join(home, 'Desktop/big')))
  }

  answer('sleep 20')
  const clones = new Clones()
  clones.start({ url: `git@example.com:${source}`, where: '~/Desktop', name: 'late' }, () => { throw new Error() })
  assert.ok(existsSync(join(home, 'Desktop/late')))
  await clones.stop()
  assert.ok(!existsSync(join(home, 'Desktop/late')), 'the service stops only after the unfinished is gone')
})

test('projects are found where the code is and where agents have worked', async () => {
  const project = (path: string, day: number) => {
    mkdirSync(join(home, path, '.git'), { recursive: true })
    writeFileSync(join(home, path, '.git/HEAD'), 'ref: refs/heads/main\n')
    utimesSync(join(home, path, '.git/HEAD'), day, day)
  }
  project('work/deep/api', 1_000_000)
  project('work/web', 2_000_000)
  project('work/web/node_modules/left-pad', 9_000_000)
  project('Library/hidden', 9_000_000)
  project('.config/dot', 9_000_000)
  mkdirSync(join(home, 'plain/part'), { recursive: true })
  const session = (path: string, name: string) => {
    mkdirSync(join(home, '.claude/projects', name), { recursive: true })
    writeFileSync(join(home, '.claude/projects', name, 's.jsonl'), `{"type":"summary"}\n{"cwd":${JSON.stringify(path)},"x":1}\n`)
  }
  session(join(home, 'plain/part'), 'p')
  session(join(home, 'work/web/src'), 'gone')
  session(outside, 'o')
  const { status, body } = await call('GET', '/api/projects?fresh')
  assert.equal(status, 200)
  const names = body.items.map(({ where, name }: any) => `${where}/${name}`)
  for (const name of ['~/work/deep/api', '~/work/web', '~/plain/part']) assert.ok(names.includes(name), name)
  assert.ok(names.indexOf('~/plain/part') < names.indexOf('~/work/web') && names.indexOf('~/work/web') < names.indexOf('~/work/deep/api'), 'the latest first')
  assert.ok(!names.some((name: string) => /shop|left-pad|hidden|dot|outside/.test(name)), names.join())
  assert.ok(body.places.some(({ name }: any) => name === '~/Desktop'))
})

test('the page makes a crew of its own folder, and only with what its form has', async () => {
  const project = join(home, 'work/web')
  const { status, body } = await call('POST', '/api/crews', { project, name: 'Сайт', check: 'npm test', only: ['two', 'a/m'] })
  assert.equal(status, 200, JSON.stringify(body))
  const crew = getConfig().crews[body.id]!
  assert.deepEqual([crew.name, crew.project, crew.check], ['Сайт', project, 'npm test'])
  for (const role of ['lead', 'builder', 'reviewer'] as const) assert.deepEqual(crew.roles?.[role]?.agents, ['two', 'a/m'])
  await refused(409, /уже есть команда «Сайт»/, 'POST', '/api/crews', { project, name: 'сайт' })
  assert.equal((await call('POST', '/api/crews', { project, name: 'Сайт 2', choice: 'save' })).status, 200)
  for (const extra of [{ exclude: ['one'] }, { advice: {} }, { roles: {} }, { agents: [] }, { command: ['id'] }]) await refused(403, /Со страницы/, 'POST', '/api/crews', { project, name: 'Y', ...extra })
  for (const [more, words] of [
    [{ project: outside }, /внутри/], [{ project: home }, /домашняя/], [{ project: join(home, '.ssh') }, /скрытая/], [{ name: 'a\nb' }, /одна строка/], [{ only: [] }, /хотя бы один/], [{ only: ['nope'] }, /Нет ИИ nope/], [{ only: ['off'] }, /выключен/], [{ choice: 'any' }, /./],
  ] as [object, RegExp][]) await refused(400, words, 'POST', '/api/crews', { project, name: 'Z', ...more })
  assert.equal(Object.keys(getConfig().crews).length, 4)
})

test('who would work is told before there is a crew', async () => {
  assert.equal((await call('GET', `/api/ais?project=${encodeURIComponent(shop)}&choice=best`)).body.choice, 'best')
  assert.deepEqual(seen.at(-1), ['ais', { crew: undefined, project: shop, knob: 'best' }])
  assert.equal((await call('GET', '/api/ais?choice=save')).status, 200)
  await refused(400, /внутри/, 'GET', `/api/ais?project=${encodeURIComponent(outside)}`)
  await refused(400, /choice/, 'GET', '/api/ais?choice=any')
})

test('the page gives a task to a crew by its name in the service, never to a folder', async () => {
  const { status, body } = await call('POST', '/api/tasks', { crew: 'shop', prompt: 'Сделай', mode: 'solo', worktree: true })
  assert.equal(status, 200)
  const [, input] = seen.at(-1)
  assert.deepEqual([input.dir, input.crew, input.mode, input.worktree], [shop, 'shop', 'solo', true])
  await call('POST', '/api/tasks', { crew: 'bot', prompt: 'Другое' })
  assert.deepEqual((await call('GET', '/api/tasks?crew=shop')).body.map(({ id }: Task) => id), [body.id])
  for (const more of [{ dir: shop }, { check: 'id' }, { team: 'default' }, { exclude: [] }, { seed: [] }]) await refused(403, /Со страницы/, 'POST', '/api/tasks', { crew: 'shop', prompt: 'x', ...more })
  await refused(409, /Исполнитель недоступен/, 'POST', '/api/tasks', { crew: 'shop', prompt: 'x', first: 'one' })
  await refused(404, /./, 'POST', '/api/tasks', { prompt: 'x' })
  await refused(404, /./, 'POST', '/api/tasks', { crew: 'nope', prompt: 'x' })
  await refused(400, /пустая/, 'POST', '/api/tasks', { crew: 'shop', prompt: '  ' })
  await refused(413, /./, 'POST', '/api/tasks', { crew: 'shop', prompt: 'x'.repeat(300 * 1024) })
  closed = true
  await refused(423, /закрыт/, 'POST', '/api/tasks', { crew: 'shop', prompt: 'x' })
})

test('a crew leaves the graph with its links and outlines, and its folder stays', async () => {
  const { body: area } = await call('POST', '/api/areas', { name: ' Всё ', crews: ['shop', 'bot', 'shop'] })
  assert.deepEqual([area.name, area.crews], ['Всё', ['shop', 'bot']])
  await call('POST', '/api/areas', { name: 'Один', crews: ['shop'] })
  const { body: { links: [link] } } = (await call('POST', '/api/links', { from: 'shop', to: 'bot' }), await call('GET', '/api/graph'))
  assert.equal((await call('PATCH', `/api/links/${link.id}`, { note: 'общие цены' })).status, 200)
  assert.equal((await call('GET', '/api/graph')).body.links[0].note, 'общие цены')
  await call('PATCH', `/api/links/${link.id}`, { note: '' })
  assert.equal((await call('GET', '/api/graph')).body.links[0].note, undefined)
  await refused(404, /./, 'PATCH', '/api/links/nope', { note: 'x' })

  await refused(409, /незаконченная/, 'DELETE', '/api/crews/shop')
  store.createTask({ ...store.listTasks({ crew: 'shop' })[0], id: 'both', title: 'Одна цена', mode: 'goal', crew: 'bot', crews: ['bot', 'shop'], state: 'stopped', goalState: { phase: 'parts', version: 1, rounds: 0 } })
  for (const { id } of store.listTasks({ crew: 'shop' })) store.updateTask(id, { state: 'done' })
  await refused(409, /общем деле «Одна цена»/, 'DELETE', '/api/crews/shop')
  store.updateTask('both', { goalState: { phase: 'rejected', version: 1, rounds: 0 } })
  assert.equal((await call('DELETE', '/api/crews/shop')).status, 200)
  const { body: graph } = await call('GET', '/api/graph')
  assert.deepEqual(graph.areas, [{ id: area.id, name: 'Всё', crews: ['bot'] }], 'an empty outline is gone')
  assert.deepEqual(graph.links, [])
  assert.ok(existsSync(join(shop, 'package.json')))

  assert.equal((await call('PATCH', `/api/areas/${area.id}`, { name: 'Бот' })).body.name, 'Бот')
  for (const [body, words, status = 400] of [[{ name: '' }, /Назовите/], [{ name: 'x'.repeat(61), crews: ['bot'] }, /60/], [{ name: 'a\nb', crews: ['bot'] }, /одна строка/], [{ name: 'x' }, /хотя бы одна/], [{ name: 'x', crews: [] }, /хотя бы одна/], [{ name: 'x', crews: ['nope'] }, /./, 404]] as [object, RegExp, number?][]) {
    await refused(status, words, 'POST', '/api/areas', body)
  }
  await refused(404, /уже нет/, 'PATCH', '/api/areas/nope', { name: 'x' })
  await call('DELETE', `/api/areas/${area.id}`)
  assert.deepEqual((await call('GET', '/api/graph')).body.areas, [])
})

test('an outline keeps its name on this Mac when the hidden project it was named for has left', async () => {
  const bank = join(home, 'Desktop/zorg-pay')
  mkdirSync(bank)
  git(bank, 'init', '-q')
  git(bank, 'remote', 'add', 'origin', 'git@git.example.corp:pay.git')
  const sent = () => (snapshot(getConfig(), store, deps.health) as any).graph.areas as { name: string }[]
  const crew = async () => (await call('POST', '/api/crews', { project: bank })).body.id as string
  const outline = async (...crews: string[]) => (await call('POST', '/api/areas', { name: 'Банк ZORG', crews })).body.id as string
  const forget = async () => { for (const { id } of store.areas()) await call('DELETE', `/api/areas/${id}`) }

  let hidden = await crew(), id = await outline('bot', hidden)
  assert.deepEqual(sent(), [])
  assert.equal((await call('DELETE', `/api/crews/${hidden}`)).status, 200)
  assert.deepEqual([sent(), store.areas()[0]!.crews], [[], ['bot']])
  await call('PATCH', `/api/areas/${id}`, { crews: ['bot', 'shop'] })
  assert.deepEqual(sent(), [], 'the name is still the old one')
  await call('PATCH', `/api/areas/${id}`, { name: 'Моё' })
  assert.deepEqual(sent().map(({ name }) => name), ['Моё'])

  await forget()
  hidden = await crew()
  id = await outline('bot', hidden)
  await call('PATCH', `/api/areas/${id}`, { crews: ['bot'] })
  assert.deepEqual(sent(), [], 'taken out by hand')
  await forget()
})

test('a folder with a closed work project inside is said to have one', async () => {
  const work = join(home, 'Desktop/box/pay')
  mkdirSync(work, { recursive: true })
  git(work, 'init', '-q')
  git(work, 'remote', 'add', 'origin', 'git@git.example.corp:pay.git')
  await call('GET', '/api/projects?fresh')
  assert.deepEqual((await call('GET', place(join(home, 'Desktop/box')))).body.inside, ['pay'])
  assert.equal((await call('GET', place(shop))).body.inside, undefined)
})

test('the folder of a crew is shown, one AI is asked, and nothing else of the kind', async () => {
  assert.equal((await call('POST', '/api/crews/shop/show', {})).status, 200)
  assert.deepEqual(seen, [['show', shop]])
  await refused(404, /./, 'POST', '/api/crews/nope/show', {})
  const { body } = await call('POST', '/api/probe', { ai: 'model:a/m' })
  assert.equal(body.ok, true, body.message)
  assert.match(body.message, /ответил за \d+ с/)
  assert.deepEqual(seen.at(-1), ['heal', 'model:a/m'])
  answers = false
  const bad = (await call('POST', '/api/probe', { ai: 'model:a/m' })).body
  assert.equal(bad.ok, false)
  assert.match(bad.message, /не ответил/)
  await refused(404, /Нет ИИ/, 'POST', '/api/probe', { ai: 'agent:nope' })
  await refused(400, /выключен/, 'POST', '/api/probe', { ai: 'agent:off' })
  for (const [method, path, body] of [['POST', '/api/agents', { name: 'x', command: ['id'] }], ['POST', '/api/providers', {}], ['POST', '/api/connect', {}], ['PUT', '/api/teams/default', { agents: [] }], ['POST', '/api/ui', {}], ['POST', '/api/through/x', {}]] as [string, string, object][]) {
    await refused(403, /Со страницы/, method, path, body)
  }
})

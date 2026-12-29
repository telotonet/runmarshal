import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'

// Real clones of a real repository, a real daemon, and a home of its own. Only launchctl and the agents are made up.

const REPO = join(import.meta.dirname, '..')
const root = realpathSync(mkdtempSync(join(tmpdir(), 'baton-install-')))
const homes: string[] = []

// Starts the service with nothing but what the plist says, as launchd does.
const LAUNCHCTL = `#!${process.execPath}
const fs = require('fs'), { spawn } = require('child_process')
const dir = process.env.FAKE_LAUNCHD, [verb, target, file] = process.argv.slice(2)
fs.appendFileSync(dir + '/calls', verb + ' ' + target + '\\n')
const text = file && fs.readFileSync(file, 'utf8').replaceAll('&amp;', '&')
const name = file ? /Label<\\/key><string>([^<]*)/.exec(text)[1] : target.split('/').at(-1)
const pidFile = dir + '/' + name
const alive = () => { try { process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0); return true } catch { return false } }
if (verb === 'bootstrap') {
  const strings = part => [...part.matchAll(/<string>([^<]*)/g)].map(match => match[1])
  const [program, ...args] = strings(/<array>.*?<\\/array>/s.exec(text)[0])
  const dict = /<dict>(<key>PATH.*?)<\\/dict>/s.exec(text)[1]
  const env = Object.fromEntries([...dict.matchAll(/<key>([^<]*)<\\/key><string>([^<]*)/g)].map(([, key, value]) => [key, value]))
  const log = fs.openSync(/StandardOutPath<\\/key><string>([^<]*)/.exec(text)[1], 'a')
  const child = spawn(program, args, { env: { HOME: '/nowhere', ...env }, detached: true, stdio: ['ignore', log, log] })
  fs.writeFileSync(pidFile, String(child.pid))
  child.unref()
} else if (verb === 'bootout') {
  if (!alive()) process.exit(3)
  process.kill(Number(fs.readFileSync(pidFile, 'utf8')))
} else process.exit(alive() ? 0 : 113)
`
const CLAUDE = `#!${process.execPath}
const fs = require('fs'), file = process.env.HOME + '/.claude.json'
if (process.argv[2] === 'auth') { console.log(JSON.stringify({ loggedIn: fs.existsSync(process.env.HOME + '/signed-in') })); process.exit() }
const [, verb, , , name, value] = process.argv.slice(2)
const all = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
if (verb === 'remove') delete all.mcpServers[name]
else (all.mcpServers ??= {})[name] = JSON.parse(value)
fs.writeFileSync(file, JSON.stringify(all))
`

const GIT = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Owner', GIT_AUTHOR_EMAIL: 'o@example.com', GIT_COMMITTER_NAME: 'Owner', GIT_COMMITTER_EMAIL: 'o@example.com' }
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: GIT, stdio: ['ignore', 'pipe', 'pipe'] }).trim()

// The repository as it is now, with the edits that are not committed yet.
const origin = join(root, 'origin.git')
const work = join(root, 'work')
mkdirSync(work)
for (const name of git(REPO, 'ls-files', '-co', '--exclude-standard', '-z').split('\0').filter(Boolean)) {
  if (name === 'node_modules' || !existsSync(join(REPO, name))) continue
  mkdirSync(dirname(join(work, name)), { recursive: true })
  cpSync(join(REPO, name), join(work, name))
}
git(work, 'init', '-q', '-b', 'main')
git(work, 'add', '-A')
git(work, 'commit', '-qm', 'first')
git(root, 'clone', '-q', '--bare', work, origin)
git(work, 'remote', 'add', 'origin', origin)
const release = (name: string) => {
  writeFileSync(join(work, name), name)
  git(work, 'add', '-A')
  git(work, 'commit', '-qm', name)
  git(work, 'push', '-q', 'origin', 'main')
}

const closing = (server: Server) => () => { server.close(); server.closeAllConnections() }

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const { port } = server.address() as AddressInfo
  await new Promise(done => server.close(done))
  return port
}

async function sandbox({ claude = true, opencode = true } = {}) {
  const home = realpathSync(mkdtempSync(join(root, 'Мой дом & ёй-')))
  homes.push(home)
  const port = await freePort()
  const put = (name: string, text: string, mode = 0o600) => {
    mkdirSync(dirname(join(home, name)), { recursive: true })
    writeFileSync(join(home, name), text)
    chmodSync(join(home, name), mode)
  }
  mkdirSync(join(home, 'launchd'))
  put('bin/launchctl', LAUNCHCTL, 0o755)
  put('bin/claude', CLAUDE, 0o755)
  put('bin/codex', '#!/bin/sh\nexit 1\n', 0o755)
  put('bin/opencode', '#!/bin/sh\necho 2.3.2\n', 0o755)
  put('bin/open', '#!/bin/sh\n', 0o755)
  symlinkSync(process.execPath, join(home, 'bin/node'))
  put('.config/baton/config.json', JSON.stringify({ port, ratings: false }))
  put('.claude/settings.json', '{"model":"haiku"}')
  if (claude) put('signed-in', '')
  // Nobody listens there: the address is written as it is, only with a warning.
  if (opencode) put('.config/opencode/opencode.json', JSON.stringify({ model: 'own/m1', providers: { own: { settings: { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'sk-very-secret-1' }, models: { m1: {} } } } }))
  const env = { HOME: home, PATH: `${home}/bin:/usr/bin:/bin`, FAKE_LAUNCHD: join(home, 'launchd'), CODEX_HOME: join(home, '.codex') }
  const run = (command: string, args: string[], more: NodeJS.ProcessEnv = {}) => new Promise<{ code: number | null, output: string }>(done => {
    const child = spawn(command, args, { cwd: home, env: { ...env, ...more } })
    let output = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => output += data)
    child.stdin.end()
    child.once('close', code => done({ code, output }))
  })
  const clone = (name = 'скачано сюда', ...args: string[]) => {
    git(home, 'clone', '-q', ...args, args.includes('--depth=1') ? `file://${origin}` : origin, name)
    return join(home, name)
  }
  const read = (name: string) => readFileSync(join(home, name), 'utf8')
  const app = join(home, '.local/share/baton/app')
  const baton = (...args: string[]) => run(join(home, '.local/bin/baton'), args)
  const healthy = () => fetch(`http://127.0.0.1:${port}/healthz`).then(answer => answer.ok, () => false)
  const pid = () => { const name = /^bootstrap/m.test(read('launchd/calls')) && execFileSync('ls', [join(home, 'launchd')], { encoding: 'utf8' }).split('\n').find(name => name.startsWith('com.')); return name && read(`launchd/${name}`) }
  return { home, port, put, run, clone, read, app, baton, healthy, pid, json: (name: string) => JSON.parse(read(name)) }
}

after(async () => {
  for (const home of homes) {
    const calls = join(home, 'launchd/calls')
    if (existsSync(calls)) for (const name of new Set(readFileSync(calls, 'utf8').match(/com\.baton\.daemon[.\w]*/g))) {
      try { process.kill(Number(readFileSync(join(home, 'launchd', name), 'utf8'))) } catch {}
    }
  }
  await new Promise(done => setTimeout(done, 300))
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

test('from a link to a working crew, again, forward, and away without losing the data', async () => {
  const box = await sandbox()
  const { home, app, baton, read, json } = box
  const temp = box.clone('скачано сюда', '--depth=1')
  git(temp, 'remote', 'set-url', 'origin', `file://${origin}`)

  // ---- install
  const first = await box.run(join(temp, 'bin/baton'), ['install'])
  assert.equal(first.code, 0, first.output)
  assert.match(first.output, /ГОТОВО\. baton стоит в .*\/app, служба работает/)
  assert.match(first.output, /Работать в командах могут: Claude Code, opencode, модели по ключам\./)
  assert.match(first.output, /'.*\/\.local\/bin\/baton' start --project ПАПКА/, 'the command is not on PATH yet, so its full path is given')
  assert.doesNotMatch(first.output, /very-secret/)
  assert.ok(await box.healthy())
  assert.equal(readlinkSync(join(home, '.local/bin/baton')), join(app, 'bin/baton'))
  assert.equal(git(app, 'remote', 'get-url', 'origin'), `file://${origin}`)
  // The owner's own service has the plain name.
  assert.doesNotMatch(read('launchd/calls'), /com\.baton\.daemon$/m)
  assert.equal(json('.claude.json').mcpServers.baton.command, join(app, 'bin/baton'))
  assert.match(read('.claude/skills/baton/SKILL.md'), /Инструментов нет/)
  const config = json('.config/baton/config.json')
  assert.deepEqual([Object.keys(config.providers), config.chains.best, config.teams.default], [['own'], ['own/m1'], ['claude', 'pool']])
  assert.deepEqual(json('.config/opencode/opencode.json').model, 'own/m1')

  // ---- the same conversation goes on without the tools, also when the clone is gone
  rmSync(temp, { recursive: true })
  const project = join(home, 'проект')
  mkdirSync(project)
  const started = await baton('start', '--project', project, '--exclude', 'claude')
  assert.equal(started.code, 0, started.output)
  assert.match(started.output, /baton submit/)
  assert.doesNotMatch(started.output, /baton_/)
  assert.equal(Object.values<any>(json('.config/baton/config.json').crews)[0].project, project)

  // ---- again: nothing is asked for and nothing changes
  const kept = json('.config/baton/config.json')
  delete kept.agents.pool
  box.put('.config/baton/config.json', JSON.stringify({ ...kept, teams: { default: ['claude'] } }))
  const before = [read('.claude/settings.json'), read('.config/baton/config.json'), read('.config/opencode/opencode.json')]
  const pid = box.pid()
  const again = await box.run(join(box.clone(), 'bin/baton'), ['install'])
  assert.equal(again.code, 0, again.output)
  assert.match(again.output, /уже есть: .*\/app\. Второй не ставлю\.\nВерсия последняя\./)
  assert.deepEqual([read('.claude/settings.json'), read('.config/baton/config.json'), read('.config/opencode/opencode.json')], before)
  assert.equal(box.pid(), pid, 'the service was not restarted')

  // ---- update
  assert.match((await baton('update')).output, /Стоит последняя версия/)
  release('news.txt')
  const updated = await baton('update')
  assert.equal(updated.code, 0, updated.output)
  assert.ok(existsSync(join(app, 'news.txt')))
  assert.notEqual(box.pid(), pid, 'the new version runs')
  assert.ok(await box.healthy())

  // ---- edits and own commits are left alone
  release('later.txt')
  appendFileSync(join(app, 'README.md'), 'моя правка')
  const dirty = await baton('update')
  assert.equal(dirty.code, 1)
  assert.match(dirty.output, /незакоммиченные правки/)
  git(app, 'commit', '-qam', 'mine')
  assert.match((await baton('update')).output, /свои коммиты/)
  assert.match(read('.local/share/baton/app/README.md'), /моя правка/)
  assert.ok(!existsSync(join(app, 'later.txt')))
  git(app, 'reset', '-q', '--hard', '@{upstream}')

  // ---- away
  const gone = await baton('uninstall')
  assert.equal(gone.code, 0, gone.output)
  assert.ok(!await box.healthy())
  for (const name of ['.local/bin/baton', '.local/share/baton/app', '.claude/skills/baton', '.config/baton/guard.sh']) assert.ok(!existsSync(join(home, name)), name)
  assert.equal(execFileSync('ls', [join(home, 'Library/LaunchAgents')], { encoding: 'utf8' }), '')
  assert.deepEqual([json('.claude/settings.json'), json('.claude.json').mcpServers], [{ model: 'haiku' }, {}])
  assert.deepEqual(Object.keys(json('.config/opencode/opencode.json')), ['model', 'providers'])
  assert.deepEqual(Object.keys(json('.config/opencode/opencode.json').providers), ['own'])
  assert.ok(existsSync(join(home, '.local/share/baton/baton.db')))
  assert.equal(Object.keys(json('.config/baton/config.json').crews).length, 1)
})

test('a baton that works from the owner\'s folder stays the only one, with his edits', async () => {
  const box = await sandbox()
  const own = box.clone('Desktop/baton')
  assert.equal((await box.run(join(own, 'bin/baton'), ['up'])).code, 0)
  appendFileSync(join(own, 'README.md'), 'моя правка')
  release('for-owner.txt')
  const { code, output } = await box.run(join(box.clone(), 'bin/baton'), ['install'])
  assert.equal(code, 0, output)
  assert.match(output, /уже есть: .*Desktop\/baton\. Второй не ставлю\.\nОбновить не вышло\. .*незакоммиченные правки/)
  assert.match(output, /ГОТОВО\. baton стоит в .*Desktop\/baton,/)
  assert.ok(!existsSync(box.app))
  assert.match(readFileSync(join(own, 'README.md'), 'utf8'), /моя правка$/)
  assert.equal(readlinkSync(join(box.home, '.local/bin/baton')), join(own, 'bin/baton'))

  // A version that knows nothing about "install" is only checked.
  rmSync(join(own, 'src/setup/install.ts'))
  assert.match((await box.run(join(box.home, 'скачано сюда/bin/baton'), ['install'])).output, /Служба работает, настраивать больше нечего/)
  git(own, 'checkout', '-q', '.')

  assert.equal((await box.baton('setup', 'claude', '--takeover')).code, 0)
  assert.match((await box.baton('uninstall')).output, /Папка .*Desktop\/baton осталась/)
  assert.deepEqual(box.json('.claude/settings.json'), { model: 'haiku' }, 'the takeover hook is gone too')
  assert.ok(existsSync(join(own, 'src/cli.ts')))
})

test('nobody to work: the owner hears what is needed, and the next run picks it up', async () => {
  const box = await sandbox({ claude: false, opencode: false })
  const launcher = join(box.clone(), 'bin/baton')
  const first = await box.run(launcher, ['install'])
  assert.equal(first.code, 0, first.output)
  assert.match(first.output, /НУЖНО ОТ ВЛАДЕЛЬЦА:\n- Некому работать\. .*claude auth login/)
  box.put('signed-in', '')
  assert.match((await box.run(launcher, ['install'])).output, /Работать в командах могут: Claude Code\./)
  rmSync(join(box.home, 'signed-in'))
  const out = (await box.run(launcher, ['install'])).output
  assert.match(out, /Работать в командах пока некому\./)
  assert.match(out, /НУЖНО ОТ ВЛАДЕЛЬЦА:\n- Claude Code: нужен вход\. .*claude auth login/)
})

test('nobody but a subscription inside opencode: its name and a ready command', async () => {
  const box = await sandbox({ claude: false, opencode: false })
  box.put('bin/opencode', `#!/bin/sh
case "$1" in
  auth) echo '[{"id":"openai","name":"OpenAI","connections":[{"type":"credential","method":"oauth","label":"o@mail.test"}]}]' ;;
  models) echo openai/gpt-6-luna ;;
  debug) echo '[]' ;;
  *) echo 2.3.2 ;;
esac
`, 0o755)
  const { code, output } = await box.run(join(box.clone(), 'bin/baton'), ['install'])
  assert.equal(code, 0, output)
  assert.match(output, /opencode вошёл ещё сюда: ChatGPT\. Подключи, и будет кому работать: .*connect_provider --through openai\./)
  assert.doesNotMatch(output, /Некому работать|mail\.test/)
})

test('an update that does not start gives way to the version that did', async () => {
  const box = await sandbox()
  assert.equal((await box.run(join(box.clone(), 'bin/baton'), ['install'])).code, 0)
  const before = git(box.app, 'rev-parse', 'HEAD'), cli = join(work, 'src/server.ts'), good = readFileSync(cli, 'utf8')
  writeFileSync(cli, `throw new Error('сломано')\n${good}`)
  release('broken.txt')
  try {
    const { code, output } = await box.baton('update')
    assert.equal(code, 1, output)
    assert.match(output, /Новая версия не запустилась, поэтому вернулась и работает прежняя/)
    assert.deepEqual([git(box.app, 'rev-parse', 'HEAD'), git(box.app, 'status', '--porcelain'), await box.healthy()], [before, '', true])
  } finally {
    writeFileSync(cli, good)
    release('mended.txt')
  }
  assert.match((await box.baton('update')).output, /baton обновлён/)
  process.kill(Number(box.pid()))
  for (let i = 0; i < 50 && await box.healthy(); i++) await new Promise(done => setTimeout(done, 100))
  assert.match((await box.baton('update')).output, /последняя версия.*Служба не отвечала, теперь работает/)
  assert.equal(await box.healthy(), true)
})

test('an update waits for a working crew', async t => {
  const box = await sandbox()
  const own = box.clone('own')
  release('busy.txt')
  git(own, 'reset', '-q', '--hard', 'HEAD~1')
  const daemon = createServer((req, res) => res.end(JSON.stringify(req.url === '/api/tasks?state=running' ? [{ id: 't1', title: 'чинит вход' }] : [])))
  t.after(closing(daemon))
  await new Promise<void>(done => daemon.listen(box.port, '127.0.0.1', done))
  mkdirSync(join(box.home, '.local/bin'), { recursive: true })
  symlinkSync(join(own, 'bin/baton'), join(box.home, '.local/bin/baton'))
  for (const command of ['update', 'uninstall']) {
    const { code, output } = await box.baton(command)
    assert.equal(code, 1)
    assert.match(output, /Сейчас команда работает: «чинит вход»/)
  }
  assert.ok(!existsSync(join(own, 'busy.txt')))
  assert.ok(existsSync(join(box.home, '.local/bin/baton')))
})

test('a closed repository and a lost network are told apart, and nobody is asked for a password', async t => {
  const box = await sandbox()
  const own = box.clone('own')
  mkdirSync(join(box.home, '.local/bin'), { recursive: true })
  symlinkSync(join(own, 'bin/baton'), join(box.home, '.local/bin/baton'))
  const site = createServer((_, res) => res.writeHead(401, { 'www-authenticate': 'Basic realm="x"' }).end())
  t.after(closing(site))
  await new Promise<void>(done => site.listen(0, '127.0.0.1', done))
  git(own, 'remote', 'set-url', 'origin', `http://127.0.0.1:${(site.address() as AddressInfo).port}/github.com/o/baton.git`)
  assert.match((await box.baton('update')).output, /Нет доступа .*закрытый.*поставить gh/)
  box.put('bin/gh', '#!/bin/sh\nexit 0\n', 0o755)
  assert.match((await box.baton('update')).output, /Нет доступа .*войти командой gh auth login/)
  await new Promise(done => site.close(done))
  assert.match((await box.baton('update')).output, /Нет связи/)
})

test('what cannot be installed says why', async () => {
  const box = await sandbox()
  const temp = box.clone()
  // An old Node on PATH and no other one.
  const launcher = readFileSync(join(temp, 'bin/baton'), 'utf8').replace(/ \/opt\/homebrew\/bin\/node \/usr\/local\/bin\/node/, '')
  assert.doesNotMatch(launcher, /homebrew/)
  writeFileSync(join(temp, 'bin/baton'), launcher)
  for (const [name, text] of [['old', '#!/bin/sh\necho 18\n'], ['broken', '#!/bin/sh\nexit 1\n']]) {
    box.put(`${name}/node`, text, 0o755)
    const { code, output } = await box.run(join(temp, 'bin/baton'), ['install'], { PATH: `${box.home}/${name}:/usr/bin:/bin` })
    assert.equal(code, 1)
    assert.match(output, /^baton: нужен Node 24 или новее.*brew install node.*\n$/)
  }
  const linux = `data:text/javascript,${encodeURIComponent("Object.defineProperty(process, 'platform', { value: 'linux' })")}`
  assert.match((await box.run(process.execPath, ['--import', linux, join(temp, 'src/cli.ts'), 'install'])).output, /только на Mac/)
  rmSync(join(temp, '.git'), { recursive: true })
  assert.match((await box.run(join(temp, 'bin/baton'), ['install'])).output, /просто файлы/)
  assert.ok(!existsSync(join(box.home, 'launchd/calls')) || !/bootstrap/.test(box.read('launchd/calls')))
  assert.match((await box.run(process.execPath, [join(temp, 'src/cli.ts'), 'install'], { BATON_TASK: 't-1' })).output, /сами выполняете шаг/)
})

test('a port that belongs to somebody else and a foreign command are named', async t => {
  const box = await sandbox()
  const stranger = createServer((_, res) => res.writeHead(401).end('{}'))
  t.after(closing(stranger))
  await new Promise<void>(done => stranger.listen(box.port, '127.0.0.1', done))
  const launcher = join(box.clone(), 'bin/baton')
  assert.match((await box.run(launcher, ['install'])).output, /отвечает не этот baton\. Впишите свободный порт/)
  closing(stranger)()
  rmSync(join(box.home, '.local/bin/baton'))
  box.put('.local/bin/baton', '#!/bin/sh\necho чужая\n', 0o755)
  const { code, output } = await box.run(launcher, ['install'])
  assert.equal(code, 0, output)
  assert.match(output, /занят другой программой/)
  assert.match(output, /app\/bin\/baton' start --project/)
  assert.match(box.read('.local/bin/baton'), /чужая/)
})

test('the token in the address of a clone does not stay on the disk', async () => {
  const box = await sandbox({ opencode: false })
  const temp = box.clone()
  git(temp, 'remote', 'set-url', 'origin', 'https://x-access-token:ghs_secret@github.com/o/baton.git')
  await box.run(join(temp, 'bin/baton'), ['install'])
  assert.equal(git(box.app, 'remote', 'get-url', 'origin'), 'https://github.com/o/baton.git')
})

test('the skill fits every agent and names what the owner says', () => {
  const [, description] = /^description: (.*)$/m.exec(readFileSync(join(REPO, 'skills/baton/SKILL.md'), 'utf8'))!
  assert.ok(description.length <= 1024, 'Codex and opencode take no more')
  for (const words of ['создай батон агентов', 'собери команду', 'ссылку на репозиторий baton']) assert.ok(description.includes(words), words)
  assert.equal(readFileSync(join(REPO, 'CLAUDE.md'), 'utf8').trim(), '@AGENTS.md')
  for (const name of ['README.md', 'AGENTS.md']) assert.match(readFileSync(join(REPO, name), 'utf8').slice(0, 900), /\/bin\/baton" install/, name)
})

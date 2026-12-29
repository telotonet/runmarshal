import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { after, test } from 'node:test'
import type { AgentDriver, AgentType, RunRequest } from '../src/types.ts'

// A real daemon with a database on the disk, killed with its whole process group the way launchd does it, while git writes into the folder.

const { KILLED_DO: doing, KILLED_HOME: home } = process.env
const FILES = 400
const json = (value: unknown) => '```json\n' + JSON.stringify(value) + '\n```\nBATON: DONE'

if (doing) await child(doing, home!)
else {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'baton-killed-')))
  after(() => rmSync(temp, { recursive: true, force: true }))
  // Git in whose place it dies: the real one begins to write, and when a part of the files is gone or new everybody is killed.
  const bin = join(temp, 'bin'), real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  mkdirSync(bin)
  writeFileSync(join(bin, 'git'), `#!/bin/sh
case " $* " in *" --check "*) ;; *" apply "*) for patch; do :; done; if [ -n "$KILLED_AT" ] && grep -q many/ "$patch"; then
  [ "$KILLED_AT" = after ] && "${real}" "$@"
  [ "$KILLED_AT" = half ] && { rm -f many/f1*; printf 'ne' > many/f2; }
  kill -9 0
fi;; esac
exec "${real}" "$@"
`)
  chmodSync(join(bin, 'git'), 0o755)

  let count = 0
  const place = (copy?: string) => {
    const home = join(temp, `h${++count}`), dir = join(home, 'project')
    mkdirSync(join(dir, 'many'), { recursive: true })
    writeFileSync(join(home, 'gitconfig'), '[user]\n name=O\n email=o@e.c\n')
    const git = (...args: string[]) => execFileSync(real, args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: join(home, 'gitconfig') } }).trim()
    for (let i = 0; i < FILES; i++) writeFileSync(join(dir, `many/f${i}`), `old ${i}\n`)
    writeFileSync(join(dir, 'mine'), 'старое\n')
    git('init', '-q'); git('add', '.'); git('commit', '-qm', 'x'); writeFileSync(join(dir, 'draft'), 'черновик\n')
    writeFileSync(join(home, 'config.json'), JSON.stringify({ agents: { one: { type: 'command', command: ['x'] } }, teams: { default: ['one'] }, crews: { site: { name: 'С', project: dir, copy } } }))
    /** What the daemon prints, or undefined when it was killed. */
    const run = (doing: string, at?: 'half' | 'after') => new Promise<string | undefined>((done, fail) => {
      const it = spawn(process.execPath, [import.meta.filename], { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NODE_TEST_CONTEXT: undefined, KILLED_DO: doing, KILLED_HOME: home, KILLED_AT: at, PATH: `${bin}${delimiter}${process.env.PATH}` } })
      let out = '', err = ''
      it.stdout.on('data', text => { out += text }); it.stderr.on('data', text => { err += text })
      it.on('close', (code, signal) => signal ? done(undefined) : code ? fail(new Error(err)) : done(out.trim()))
    })
    const files = () => Object.fromEntries((readdirSync(dir, { recursive: true, encoding: 'utf8' }) as string[]).filter(name => !/^\.git(\/|$)/.test(name) && !['many'].includes(name)).map(name => [name, readFileSync(join(dir, name), 'utf8')]))
    return { dir, run, files, git }
  }
  const changed = (before: Record<string, string>) => ({ ...Object.fromEntries(Object.entries(before).map(([name, text]) => [name, name.startsWith('many/') ? text.replace('old', 'new') : text])), extra: 'x\n' })

  for (const at of ['half', 'after'] as const) test(`killed in the acceptance, ${at === 'half' ? 'in the middle' : 'before it was written down'}: the folder is as before the press, and the second press does it whole`, async () => {
    const { dir, run, files } = place('folder'), before = files()
    assert.match((await run('work'))!, /^done/)
    assert.deepEqual(files(), before)
    assert.equal(await run('accept', at), undefined)
    assert.notDeepEqual(files(), before, 'it was killed while it wrote')
    writeFileSync(join(dir, 'mine'), 'правка владельца\n')
    assert.match((await run('look'))!, /^done/)
    assert.deepEqual(files(), { ...before, mine: 'правка владельца\n' })
    assert.match((await run('accept'))!, /^done accepted/)
    assert.deepEqual(files(), changed({ ...before, mine: 'правка владельца\n' }))
  })

  for (const at of ['half', 'after'] as const) test(`killed in "take it back", ${at === 'half' ? 'in the middle' : 'before it was written down'}: the work is there as before the press, and the second press takes it back`, async () => {
    const { dir, run, files } = place(), before = files()
    assert.match((await run('work'))!, /^done/)
    const work = files(); assert.deepEqual(work, changed(before))
    assert.equal(await run('undo', at), undefined)
    assert.notDeepEqual(files(), work)
    writeFileSync(join(dir, 'mine'), 'правка владельца\n')
    await run('look')
    assert.deepEqual(files(), { ...work, mine: 'правка владельца\n' })
    assert.match((await run('undo'))!, /^stopped/)
    assert.deepEqual(files(), { ...before, mine: 'правка владельца\n' })
  })

  for (const at of ['half', 'after'] as const) test(`killed in a partial "take it back", ${at === 'half' ? 'in the middle' : 'before it was written down'}: the owner's file stays and the second press takes back the rest`, async () => {
    const { dir, run, files } = place(), before = files()
    assert.match((await run('work'))!, /^done/)
    const work = files()
    writeFileSync(join(dir, 'extra'), 'правка владельца\n')
    assert.equal(await run('undo', at), undefined)
    writeFileSync(join(dir, 'mine'), 'правка владельца\n')
    assert.match((await run('look'))!, /^done/)
    assert.deepEqual(files(), { ...work, extra: 'правка владельца\n', mine: 'правка владельца\n' })
    assert.match((await run('undo'))!, /^stopped/)
    assert.deepEqual(files(), { ...before, extra: 'правка владельца\n', mine: 'правка владельца\n' })
  })

  test('killed while a part was joined: taken back at once after the start, or finished, nothing is lost and no copy is left', async () => {
    for (const next of ['undo', 'work']) {
      const { run, files, git } = place(), before = files()
      assert.equal(await run('parts', 'half'), undefined)
      assert.notDeepEqual(files(), before)
      assert.match((await run(next === 'undo' ? 'undo' : 'parts'))!, next === 'undo' ? /^stopped/ : /^done/)
      assert.deepEqual(files(), next === 'undo' ? before : { ...changed(before), extra: 'x\n', second: 'x\n' })
      assert.equal(git('worktree', 'list').split('\n').length, 1); assert.equal(git('branch').split('\n').length, 1)
    }
  })
}

async function child(doing: string, home: string): Promise<never> {
  Object.assign(process.env, { BATON_HOME: home, HOME: home, GIT_CONFIG_GLOBAL: join(home, 'gitconfig') })
  const [{ Health }, { Runner }, { openStore }] = [await import('../src/health.ts'), await import('../src/runner.ts'), await import('../src/store.ts')]
  const dir = join(home, 'project'), store = openStore(join(home, 'db'))
  const driver: AgentDriver = { async *run(_agent, _config, { prompt, dir }: RunRequest) {
    if (prompt.startsWith('Ты ведущий')) yield { type: 'text', text: json({ steps: doing === 'parts' ? [1, 2].map(n => ({ who: `М${n}`, title: `Ч${n}`, text: `сделай часть ${n}`, after: [] })) : [{ who: 'М', title: 'Ч', text: 'сделай часть 1' }], done: ['а'], review: false }) }
    else {
      if (prompt.includes('часть 2')) writeFileSync(join(dir, 'second'), 'x\n')
      else {
        for (let i = 0; i < FILES; i++) writeFileSync(join(dir, `many/f${i}`), `new ${i}\n`)
        writeFileSync(join(dir, 'extra'), 'x\n')
      }
      yield { type: 'text', text: 'Сделал.\nBATON: DONE' }
    }
    yield { type: 'end' }
  } }
  const runner = new Runner(store, new Health(store), { drivers: { claude: driver, codex: driver, opencode: driver, command: driver } satisfies Record<AgentType, AgentDriver>, notify: () => {} })
  const root = () => store.listTasks({ top: true })[0]
  if (!root()) runner.submit({ dir, prompt: 'Сделай' })
  runner.start()
  if (doing === 'undo') await runner.undo(root().id)
  if (doing === 'accept') await runner.accept(root().id)
  while (['queued', 'running', 'waiting'].includes(root().state) || root().writing) await new Promise(done => setTimeout(done, 10))
  await new Promise(done => setTimeout(done, 200)) // the copies go away behind the back
  await runner.close()
  console.log(root().state, root().copy?.end ?? '', root().note)
  process.exit(0)
}

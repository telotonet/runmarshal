import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { addWorktree, bring, carry, changedFiles, cloneModules, commitBranch, fileDiffs, mainBranch, mend, obstacle, onesided, removeWorktree, renew, resolveRef, restoreWorktree, snapshot, summary, taken, unseen, workRoot, worktreePath } from '../src/git.ts'

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'baton-git-')))
process.env.BATON_HOME = join(temp, 'home')
process.env.GIT_CONFIG_GLOBAL = join(temp, 'gitconfig')
process.env.GIT_CONFIG_NOSYSTEM = '1'
writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n name = Owner\n email = owner@example.com\n[init]\n defaultBranch = main\n[protocol "file"]\n allow = always\n')
after(() => rmSync(temp, { recursive: true, force: true }))

const run = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
let count = 0
function repo(commit = true): string {
  const dir = join(temp, `repo${++count}`)
  mkdirSync(dir)
  run(dir, 'init', '-q')
  if (commit) {
    writeFileSync(join(dir, 'a.txt'), 'one\n')
    writeFileSync(join(dir, '.gitignore'), 'ignored\n')
    run(dir, 'add', '.')
    run(dir, 'commit', '-qm', 'first')
  }
  return dir
}
const state = (dir: string) => ({
  index: readFileSync(join(dir, '.git/index')).toString('hex'),
  head: readFileSync(join(dir, '.git/HEAD'), 'utf8') + run(dir, 'rev-parse', 'HEAD'),
  status: run(dir, '--no-optional-locks', 'status', '--porcelain'),
  branches: run(dir, 'branch', '-a'),
})
const ref = 'refs/baton/t1/1'

test('a snapshot holds the whole working tree and leaves index, HEAD, branch and status alone', async () => {
  const dir = repo()
  writeFileSync(join(dir, 'staged.txt'), 'staged\n')
  run(dir, 'add', 'staged.txt')
  writeFileSync(join(dir, 'a.txt'), 'two\n')
  writeFileSync(join(dir, 'новый файл.txt'), 'new\n')
  writeFileSync(join(dir, 'ignored'), 'x')
  const before = state(dir)

  const commit = await snapshot(dir, ref, 'baton t1 1')
  assert.ok(commit)
  assert.deepEqual(state(dir), before)
  assert.equal(await resolveRef(dir, ref), commit)
  assert.equal(run(dir, 'show', `${commit}:a.txt`), 'two')
  assert.deepEqual(run(dir, '-c', 'core.quotePath=false', 'ls-tree', '-r', '--name-only', commit).split('\n').sort(),
    ['.gitignore', 'a.txt', 'staged.txt', 'новый файл.txt'])
  assert.equal(run(dir, 'log', '-1', '--format=%an <%ae>|%B', commit), 'Owner <owner@example.com>|baton t1 1')
})

test('an unchanged tree returns the previous snapshot, an edit of the same size does not', async () => {
  const dir = repo()
  const first = await snapshot(dir, ref, 'm')
  assert.equal(await snapshot(dir, 'refs/baton/t1/2', 'm', first), first)
  assert.equal(await resolveRef(dir, 'refs/baton/t1/2'), undefined)
  writeFileSync(join(dir, 'a.txt'), 'two\n')
  const second = await snapshot(dir, 'refs/baton/t1/2', 'm', first)
  assert.ok(second && second !== first)
})

test('hooks and signing never run', async () => {
  const dir = repo()
  for (const hook of ['pre-commit', 'reference-transaction', 'post-index-change', 'post-checkout']) {
    const file = join(dir, '.git/hooks', hook)
    mkdirSync(join(dir, '.git/hooks'), { recursive: true })
    writeFileSync(file, `#!/bin/sh\ntouch "${dir}/hook-ran"\nexit 1\n`)
    chmodSync(file, 0o755)
  }
  run(dir, 'config', 'commit.gpgsign', 'true')
  run(dir, 'config', 'gpg.program', '/usr/bin/false')
  assert.ok(await snapshot(dir, ref, 'm'))
  assert.ok(existsSync(await addWorktree(dir, 'hooks')))
  assert.equal(existsSync(join(dir, 'hook-ran')), false)
})

test('no snapshot outside a repository or with huge untracked files', async () => {
  const plain = join(temp, 'plain')
  mkdirSync(plain)
  assert.equal(await snapshot(plain, ref, 'm'), undefined)
  assert.equal(await summary(plain), undefined)

  const huge = repo()
  writeFileSync(join(huge, 'video.bin'), '')
  truncateSync(join(huge, 'video.bin'), 201 * 1024 * 1024)
  writeFileSync(join(huge, 'a.txt'), 'two\n')
  assert.equal(await snapshot(huge, ref, 'm'), undefined)
  assert.match((await obstacle(huge))!, /больше 200 МБ, самый большой video\.bin/)
  assert.match((await summary(huge))!.diff, /\+two/)
})

test('submodules, nested repositories, LFS and merge conflicts do not break it', async () => {
  const dir = repo()
  const library = repo()
  run(dir, 'submodule', 'add', '-q', library, 'lib')
  writeFileSync(join(dir, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n')
  run(dir, 'commit', '-qam', 'submodule')
  run(dir, 'config', 'filter.lfs.clean', 'no-such-git-lfs clean')
  run(dir, 'config', 'filter.lfs.process', 'no-such-git-lfs process')
  run(dir, 'config', 'filter.lfs.required', 'true')
  writeFileSync(join(dir, 'big.bin'), 'raw')
  writeFileSync(join(dir, 'lib/a.txt'), 'dirty\n')
  mkdirSync(join(dir, 'nested'))
  run(join(dir, 'nested'), 'init', '-q')
  writeFileSync(join(dir, 'nested/file'), 'x')

  run(dir, 'checkout', '-qb', 'other')
  writeFileSync(join(dir, 'a.txt'), 'other\n')
  run(dir, 'commit', '-qm', 'other', 'a.txt')
  run(dir, 'checkout', '-q', 'main')
  writeFileSync(join(dir, 'a.txt'), 'main\n')
  run(dir, 'commit', '-qm', 'main', 'a.txt')
  assert.throws(() => run(dir, 'merge', 'other'))

  const commit = await snapshot(dir, ref, 'm')
  assert.ok(commit)
  assert.equal(run(dir, 'show', `${commit}:big.bin`), 'raw')
  assert.match(run(dir, 'show', `${commit}:a.txt`), /<<<<<<</)
  assert.match(run(dir, 'ls-tree', commit, 'lib'), /^160000 commit/)
  assert.ok(run(dir, 'ls-files', '-u'))
})

test('the summary shows what changed since a snapshot, new files included', async () => {
  const dir = repo()
  writeFileSync(join(dir, 'a.txt'), 'before the task\n')
  const start = await snapshot(dir, ref, 'm')
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src/new.txt'), 'fresh\n')
  const before = state(dir)
  const { status, stat, diff } = (await summary(join(dir, 'src'), start))!
  assert.match(status, /\?\? src\//)
  assert.match(stat, /src\/new\.txt/)
  assert.match(diff, /\+fresh/)
  assert.doesNotMatch(diff, /before the task/)
  assert.deepEqual(state(dir), before)
})

test('a worktree gets its own branch and keeps the subdirectory', async () => {
  const dir = repo()
  mkdirSync(join(dir, 'pkg'))
  writeFileSync(join(dir, 'pkg/x'), 'x')
  run(dir, 'add', '.')
  run(dir, 'commit', '-qm', 'pkg')
  const path = await addWorktree(join(dir, 'pkg'), 'abcd')
  assert.ok(path.endsWith('-abcd/pkg') && existsSync(join(path, 'x')))
  assert.equal(run(path, 'branch', '--show-current'), 'baton/abcd')
  assert.equal(run(dir, 'branch', '--show-current'), 'main')
  assert.ok(await snapshot(path, ref, 'm'))
  await assert.rejects(addWorktree(temp, 'x'), /не git-репозиторий/)
  await assert.rejects(addWorktree(repo(false), 'x'), /нет коммитов/)
})

test('a repository without commits gets snapshots too', async () => {
  const dir = repo(false)
  assert.ok(await snapshot(dir, 'refs/baton/t1/0', 'm'))
  writeFileSync(join(dir, 'x'), 'one\n')
  assert.deepEqual(await summary(dir), { status: '?? x', stat: '', diff: '' })
  const first = await snapshot(dir, ref, 'm')
  assert.ok(first)
  assert.equal(await snapshot(dir, 'refs/baton/t1/2', 'm', first), first)
  run(dir, 'add', 'x')
  writeFileSync(join(dir, 'x'), 'two\n')
  assert.match((await summary(dir, first))!.diff, /-one\n\+two/)
  assert.notEqual(await snapshot(dir, 'refs/baton/t1/2', 'm', first), first)
  assert.equal(run(dir, 'status', '--porcelain'), 'AM x')
})

test('untracked secrets stay out of snapshots, but not out of the status', async () => {
  const dir = repo()
  mkdirSync(join(dir, 'conf'))
  const secrets = ['.env', '.env.local', 'conf/server.key', 'conf/cert.PEM', 'id_ed25519', 'credentials.json']
  const plain = ['.env.example', 'conf/keys.ts', 'credentials.ts', 'environment']
  for (const name of [...secrets, ...plain]) writeFileSync(join(dir, name), 'password\n')
  const commit = (await snapshot(dir, ref, 'm'))!
  assert.deepEqual(run(dir, 'ls-tree', '-r', '--name-only', commit).split('\n').sort(), ['.gitignore', 'a.txt', ...plain].sort())
  const { status, diff } = (await summary(dir))!
  assert.match(status, /\.env\.local/)
  assert.doesNotMatch(diff, /\.env\.local|id_ed25519/)
})

test('the work root is the repository, or the folder itself outside git', () => {
  const dir = repo()
  mkdirSync(join(dir, 'pkg/deep'), { recursive: true })
  assert.equal(workRoot(join(dir, 'pkg/deep')), dir)
  assert.equal(workRoot(temp), temp)
})

test('what happened between two snapshots can be taken back, together or not at all', async () => {
  const dir = repo()
  mkdirSync(join(dir, 'sub'))
  writeFileSync(join(dir, 'gone.txt'), 'важное\n')
  const before = (await snapshot(dir, 'refs/baton/t/0', 'x'))!
  writeFileSync(join(dir, 'a.txt'), Buffer.from([0xcf, 0xf0, 0xe8, 10]))
  writeFileSync(join(dir, 'sub', 'новый файл'), 'x\n')
  rmSync(join(dir, 'gone.txt'))
  const after = (await snapshot(dir, 'refs/baton/t/1', 'x'))!
  assert.deepEqual(await changedFiles(join(dir, 'sub'), before, after), ['a.txt', 'gone.txt', 'sub/новый файл'])

  writeFileSync(join(dir, 'sub', 'новый файл'), 'чужая правка\n')
  const takeBack = async (at = dir) => carry(at, after, before, (await snapshot(dir, 'refs/baton/t/now', 'x'))!)
  assert.deepEqual(await takeBack(), ['sub/новый файл'])
  assert.ok(!existsSync(join(dir, 'gone.txt')), 'nothing is touched')

  writeFileSync(join(dir, 'sub', 'новый файл'), 'x\n')
  const { index, head } = state(dir)
  // The settings of the owner must not change the patch.
  run(dir, 'config', 'diff.noprefix', 'true')
  run(dir, 'config', 'apply.whitespace', 'error')
  assert.deepEqual(await takeBack(join(dir, 'sub')), [])
  assert.deepEqual([readFileSync(join(dir, 'a.txt'), 'utf8'), readFileSync(join(dir, 'gone.txt'), 'utf8')], ['one\n', 'важное\n'])
  assert.ok(!existsSync(join(dir, 'sub', 'новый файл')))
  assert.deepEqual([state(dir).index, state(dir).head], [index, head])
  assert.deepEqual(await takeBack(), [], 'what is done already is not done twice')
})

test('a difference to read: every file with its lines, and nothing that looks like a header of git is lost', async () => {
  const dir = repo()
  const put = (name: string, text: string | Buffer) => writeFileSync(join(dir, name), text)
  put('b link', 'was a file\n')
  put('c.sql', '-- a/old\nkeep\n')
  put('gone.txt', 'x\n')
  const before = (await snapshot(dir, 'refs/baton/d/0', 'x'))!
  rmSync(join(dir, 'b link'))
  symlinkSync('a.txt', join(dir, 'b link'))
  put('c.sql', 'keep\n++ b/new\n')
  put('empty', '')
  rmSync(join(dir, 'gone.txt'))
  put('huge.lock', 'x\n'.repeat(2000))
  put('picture', Buffer.from([1, 0, 2, 0]))
  put('ещё.txt', 'два')
  const after = (await snapshot(dir, 'refs/baton/d/1', 'x'))!
  // The settings of the owner must not change what is read.
  run(dir, 'config', 'diff.external', 'false')
  run(dir, 'config', 'color.diff', 'always')
  assert.deepEqual(await fileDiffs(dir, before, after), [
    { path: 'b link', kind: 'changed', added: 1, removed: 1, lines: ['@@ -1 +0,0 @@', '-was a file', '@@ -0,0 +1 @@', '+a.txt', '\\ No newline at end of file'] },
    { path: 'c.sql', kind: 'changed', added: 1, removed: 1, lines: ['@@ -1,2 +1,2 @@', '--- a/old', ' keep', '+++ b/new'] },
    { path: 'empty', kind: 'added', added: 0, removed: 0, lines: [] },
    { path: 'gone.txt', kind: 'deleted', added: 0, removed: 1, lines: ['@@ -1 +0,0 @@', '-x'] },
    { path: 'huge.lock', kind: 'added', added: 2000, removed: 0 },
    { path: 'picture', kind: 'added' },
    { path: 'ещё.txt', kind: 'added', added: 1, removed: 0, lines: ['@@ -0,0 +1 @@', '+два', '\\ No newline at end of file'] },
  ])
})

test('a branch is made once, beside others of that name, and never with files of LFS', async () => {
  const dir = repo()
  const before = (await snapshot(dir, 'refs/baton/b/0', 'x'))!
  writeFileSync(join(dir, 'new.txt'), 'x\n')
  const after = (await snapshot(dir, 'refs/baton/b/1', 'x'))!
  run(dir, 'branch', 'AD-1')
  const was = state(dir)
  assert.equal(await commitBranch(dir, before, after, 'AD-1', 'AD-1 Новое'), 'AD-1-2')
  assert.equal(await commitBranch(dir, before, after, 'AD-1', 'AD-1 Новое'), 'AD-1-2', 'an attempt that was cut off is not repeated')
  assert.deepEqual({ ...state(dir), branches: '' }, { ...was, branches: '' })
  assert.equal(run(dir, 'log', '--format=%an %s', '-1', 'AD-1-2'), 'Owner AD-1 Новое')

  writeFileSync(join(dir, '.gitattributes'), '*.psd filter=lfs\n')
  writeFileSync(join(dir, 'x.psd'), 'x')
  const big = (await snapshot(dir, 'refs/baton/b/2', 'x'))!
  await assert.rejects(commitBranch(dir, before, big, 'AD-2', 'x'), /Git LFS/)
})

test('the main branch is what the server calls so, as it was last fetched', async () => {
  const from = repo()
  run(from, 'branch', '-M', 'develop')
  const dir = join(temp, `repo${++count}`)
  run(temp, 'clone', '-q', from, dir)
  run(dir, 'commit', '-q', '--allow-empty', '-m', 'mine')
  const main = (await mainBranch(dir))!
  assert.deepEqual([main.name, main.commit], ['develop', run(from, 'rev-parse', 'develop')])
  assert.ok(Math.abs(main.at - Date.now()) < 60_000)
  run(from, 'branch', '-M', 'other')
  assert.equal(await mainBranch(from), undefined)
})

test('a copy: packages come along, keys stay where they are, and nothing is left of it', async () => {
  const dir = repo()
  writeFileSync(join(dir, '.gitignore'), 'node_modules\n.env\n')
  mkdirSync(join(dir, 'web/node_modules/x'), { recursive: true })
  writeFileSync(join(dir, 'web/node_modules/x/index.js'), '1')
  writeFileSync(join(dir, 'web/page.js'), '1')
  const from = (await snapshot(dir, 'refs/baton/c/0', 'x'))!
  const copy = await addWorktree(dir, 'c', from)
  assert.equal(copy, worktreePath(dir, 'c'))
  await cloneModules(dir, 'c')
  assert.equal(readFileSync(join(copy, 'web/node_modules/x/index.js'), 'utf8'), '1')
  assert.deepEqual(await unseen(copy), [])
  writeFileSync(join(copy, '.env'), 'KEY=1')
  writeFileSync(join(copy, 'server.pem'), '1')
  writeFileSync(join(copy, 'seen.txt'), '1')
  mkdirSync(join(copy, 'app'))
  run(join(copy, 'app'), 'init', '-q')
  assert.deepEqual((await unseen(copy)).sort(), ['.env', 'app/', 'server.pem'])
  await removeWorktree(dir, 'c')
  assert.deepEqual([existsSync(copy), run(dir, 'branch', '--list', 'baton/*')], [false, ''])
  await removeWorktree(dir, 'c')
})

test('service snapshots of tools are not work: frames is never seen or brought, real ignored files and repositories are', async () => {
  const dir = repo()
  writeFileSync(join(dir, '.gitignore'), 'frames/\nout.log\n')
  run(dir, 'commit', '-qam', 'ignore')
  const copy = await addWorktree(dir, 'f', (await snapshot(dir, 'refs/baton/f/0', 'x'))!)
  mkdirSync(join(copy, 'frames'), { recursive: true })
  writeFileSync(join(copy, 'frames/first.png'), 'x')
  mkdirSync(join(copy, 'src/frames'), { recursive: true })
  writeFileSync(join(copy, 'src/frames/second.png'), 'x')
  writeFileSync(join(copy, 'out.log'), 'лог\n')
  mkdirSync(join(copy, 'app'))
  run(join(copy, 'app'), 'init', '-q')
  writeFileSync(join(copy, 'app/main.go'), 'package main\n')

  assert.deepEqual((await unseen(copy)).sort(), ['app/', 'out.log'])
  assert.deepEqual(await taken(copy, dir, ['frames/', 'src/frames/', 'out.log']), [])
  await bring(copy, dir, ['frames/', 'src/frames/', 'out.log', 'app/'])
  assert.deepEqual([existsSync(join(dir, 'frames')), existsSync(join(dir, 'src/frames'))], [false, false])
  assert.deepEqual([readFileSync(join(dir, 'out.log'), 'utf8'), readFileSync(join(dir, 'app/main.go'), 'utf8')], ['лог\n', 'package main\n'])
  await removeWorktree(dir, 'f')
})

const text = (tag: string) => Array.from({ length: 3000 }, (_, i) => `${tag} ${i} lorem ipsum`).join('\n') + '\n'

test('git killed in the middle of writing: the folder becomes what it was, an edit of the owner stays, and the work goes in whole afterwards', async () => {
  const dir = repo(), names = Array.from({ length: 400 }, (_, i) => `f${i}.txt`)
  for (const name of names) writeFileSync(join(dir, name), text('old'))
  const now = (await snapshot(dir, 'refs/baton/m/now', 'x'))!, copy = await addWorktree(dir, 'm1', now), from = (await snapshot(copy, 'refs/baton/m/0', 'x'))!
  for (const name of names) writeFileSync(join(copy, name), text('old').replace('old 7 ', 'new 7 '))
  writeFileSync(join(copy, 'added.txt'), text('added'))
  const to = (await snapshot(copy, 'refs/baton/m/1', 'x'))!
  const script = join(temp, 'carry.mjs')
  writeFileSync(script, `import { carry } from ${JSON.stringify(join(import.meta.dirname, '../src/git.ts'))}\nimport { writeFileSync } from 'node:fs'\nconst [dir, from, to, now, goal] = process.argv.slice(2)\nawait carry(dir, from, to, now, tree => writeFileSync(goal, tree))\n`)
  const missing = () => names.filter(name => !existsSync(join(dir, name))).length
  let hurt = 0
  for (const wish of [5, 200, 390]) {
    const file = join(temp, `goal${wish}`)
    const child = spawn(process.execPath, ['--no-warnings', script, dir, from, to, now, file], { stdio: 'ignore', detached: true, env: { ...process.env, TMPDIR: temp } })
    const gone = new Promise(done => child.on('exit', done))
    while (child.exitCode === null && missing() < wish) await new Promise(setImmediate)
    try { process.kill(-child.pid!, 'SIGKILL') } catch { /* it was quicker */ }
    await gone
    hurt += missing()
    writeFileSync(join(dir, 'f7.txt'), text('old').replace('old 2999 ', 'OWNER 2999 '))
    const goal = readFileSync(file, 'utf8')
    await mend(dir, now, goal, { pause: 50 })
    assert.equal(existsSync(join(dir, 'added.txt')), false)
    for (const name of names) assert.equal(readFileSync(join(dir, name), 'utf8') === text('old'), name !== 'f7.txt', name)
    assert.match(readFileSync(join(dir, 'f7.txt'), 'utf8'), /OWNER 2999/)
  }
  assert.ok(hurt > 0, 'git was really killed halfway')
  assert.deepEqual(await carry(dir, from, to, (await snapshot(dir, 'refs/baton/m/then', 'x'))!), [])
  assert.match(readFileSync(join(dir, 'f7.txt'), 'utf8'), /new 7 [^]*OWNER 2999/)
  assert.match(readFileSync(join(dir, 'f399.txt'), 'utf8'), /new 7 /)
})

test('mending knows a half of a file, links, the right to execute, folders in place of files and another case of a name', async () => {
  const dir = repo(), put = (path: string, body: string) => { mkdirSync(join(dir, path, '..'), { recursive: true }); writeFileSync(join(dir, path), body) }, read = (path: string) => existsSync(join(dir, path)) ? readFileSync(join(dir, path), 'utf8') : undefined
  for (const path of ['half', 'mine', 'same', 'gone', 'run', 'place', 'Button.txt', 'grown']) put(path, `${path} old\n`)
  symlinkSync('a.txt', join(dir, 'link'))
  const now = (await snapshot(dir, 'refs/baton/m2/now', 'x'))!, copy = await addWorktree(dir, 'm2', now)
  for (const path of ['half', 'mine', 'same']) writeFileSync(join(copy, path), `${path} new and longer\n`)
  writeFileSync(join(copy, 'grown'), 'grown old\nand more\n')
  rmSync(join(copy, 'gone')); chmodSync(join(copy, 'run'), 0o755)
  rmSync(join(copy, 'place')); mkdirSync(join(copy, 'place')); writeFileSync(join(copy, 'place/in'), 'in\n')
  rmSync(join(copy, 'link')); symlinkSync('b.txt', join(copy, 'link'))
  run(copy, 'mv', '-f', 'Button.txt', 'button.txt')
  writeFileSync(join(copy, 'fresh'), 'fresh\n')
  const goal = run(dir, 'rev-parse', `${(await snapshot(copy, 'refs/baton/m2/1', 'x'))!}^{tree}`)
  // Git was cut off here, and the owner has edited "mine" since then.
  put('half', 'half new a'); put('mine', 'mine by the owner\n'); rmSync(join(dir, 'gone')); chmodSync(join(dir, 'run'), 0o755)
  rmSync(join(dir, 'place')); put('place/in', 'in\n'); rmSync(join(dir, 'link')); symlinkSync('b.txt', join(dir, 'link')); put('fresh', 'fre')
  rmSync(join(dir, 'Button.txt')); put('button.txt', 'Button.txt old\n')
  await mend(dir, now, goal, { pause: 10 })
  assert.deepEqual(['half', 'mine', 'same', 'gone', 'place', 'grown', 'fresh', 'Button.txt'].map(read), ['half old\n', 'mine by the owner\n', 'same old\n', 'gone old\n', 'place old\n', 'grown old\n', undefined, 'Button.txt old\n'])
  assert.equal(statSync(join(dir, 'run')).mode & 0o100, 0); assert.equal(readlinkSync(join(dir, 'link')), 'a.txt')
  assert.deepEqual(await changedFiles(dir, now, (await snapshot(dir, 'refs/baton/m2/2', 'x'))!), ['mine'])
  await mend(dir, now, goal, { pause: 10 }) // cut off itself, it is done once more
  assert.deepEqual(await changedFiles(dir, now, (await snapshot(dir, 'refs/baton/m2/3', 'x'))!), ['mine'])
})

test('what a killed git leaves behind does not stand in the way: locks of the names of baton, a copy made halfway', async () => {
  const dir = repo()
  const lock = (ref: string) => { const file = join(dir, '.git', `${ref}.lock`); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, ''); return file }
  lock('refs/baton/t/0'); lock('refs/heads/baton/w1x1')
  assert.ok(await snapshot(dir, 'refs/baton/t/0', 'x'))
  await removeWorktree(dir, 'w1x1'); await addWorktree(dir, 'w1x1') // as makeCopy() does
  const copy = worktreePath(dir, 'w1x1')!
  // Killed in "worktree add": git has marked it as being made, and its link may not be there yet.
  for (const spoil of [() => {}, () => rmSync(join(copy, '.git')), () => rmSync(copy, { recursive: true })]) {
    writeFileSync(join(dir, '.git/worktrees', basename(copy), 'locked'), 'initializing'); spoil(); lock('refs/heads/baton/w1x1')
    await removeWorktree(dir, 'w1x1')
    assert.equal(execFileSync('git', ['worktree', 'list'], { cwd: dir, encoding: 'utf8' }).trim().split('\n').length, 1)
    assert.equal(execFileSync('git', ['branch', '--list', 'baton/*'], { cwd: dir, encoding: 'utf8' }), '')
    await addWorktree(dir, 'w1x1'); assert.ok(existsSync(join(copy, '.git')))
  }
  await removeWorktree(dir, 'w1x1')
  // The lock of somebody else is not touched.
  const theirs = lock('refs/heads/theirs'); assert.equal(await snapshot(dir, 'refs/heads/theirs', 'x'), undefined); assert.ok(existsSync(theirs))
})

test('copies are made and removed at the same time, and one half written by a killed git does not stop the others', async () => {
  const dir = repo(), git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  // Git writes the note about a copy in several steps, and another git that reads it in between gives up.
  await Promise.all(Array.from({ length: 8 }, async (_, n) => { for (let i = 0; i < 25; i++) { await addWorktree(dir, `m${n}`); await removeWorktree(dir, `m${n}`) } }))
  assert.equal(git('worktree', 'list').split('\n').length, 1); assert.equal(git('branch', '--list', 'baton/*'), '')
  await addWorktree(dir, 'dead'); writeFileSync(join(dir, '.git/worktrees', basename(worktreePath(dir, 'dead')!), 'commondir'), '')
  await addWorktree(dir, 'next'); assert.ok(existsSync(join(worktreePath(dir, 'next')!, '.git')))
  await removeWorktree(dir, 'dead'); await removeWorktree(dir, 'next')
  assert.equal(git('worktree', 'list').split('\n').length, 1); assert.ok(!existsSync(worktreePath(dir, 'dead')!))
  // The broken note of somebody else is his.
  const theirs = join(mkdtempSync(join(tmpdir(), 'baton-theirs-')), 'copy'); git('worktree', 'add', '-q', '-b', 'theirs', theirs)
  writeFileSync(join(dir, '.git/worktrees/copy/commondir'), '')
  await assert.rejects(addWorktree(dir, 'next'), /commondir/); assert.ok(existsSync(join(dir, '.git/worktrees/copy')))
  rmSync(dirname(theirs), { recursive: true })
})

test('killed while a copy was put on a new state of the folder: the locks it has left there do not stop the second attempt', async () => {
  const dir = repo(), copy = await addWorktree(dir, 'l1'), git = (...args: string[]) => execFileSync('git', args, { cwd: copy, encoding: 'utf8' }).trim()
  const from = (await snapshot(copy, 'refs/baton/l1/0', 'x'))!
  writeFileSync(join(copy, 'a.txt'), 'команда\n'); const to = (await snapshot(copy, 'refs/baton/l1/1', 'x'))!
  writeFileSync(join(dir, 'a.txt'), 'владелец\n'); const now = (await snapshot(dir, 'refs/baton/l1/folder', 'x'))!
  for (const name of ['index', 'HEAD', 'refs/heads/baton/l1']) {
    const lock = `${git('rev-parse', '--path-format=absolute', '--git-path', name)}.lock`; mkdirSync(dirname(lock), { recursive: true }); writeFileSync(lock, '')
    const { torn } = await renew(copy, 'refs/baton/l1', from, to, now)
    assert.deepEqual(torn, ['a.txt'], name); assert.ok(!existsSync(lock)); assert.match(readFileSync(join(copy, 'a.txt'), 'utf8'), /<<<<<<<[^]*владелец[^]*команда[^]*>>>>>>>/)
  }
  await removeWorktree(dir, 'l1')
})

test('whose edit is left after a clash', async () => {
  const dir = repo(), write = (...lines: string[]) => writeFileSync(join(dir, 'a.txt'), lines.join('\n') + '\n'), keep = async (n: number) => (await snapshot(dir, `refs/baton/s/${n}`, 'x'))!
  const rows = ['1', '2', '3', '4', '5', '6', '7', '8', '9'], but = (...edits: [number, string][]) => rows.map((row, i) => edits.find(([n]) => n === i + 1)?.[1] ?? row)
  write(...rows); const from = await keep(0)
  write(...but([1, 'моё'])); const mine = await keep(1)
  write(...but([1, 'чужое'], [9, 'ещё'])); const theirs = await keep(2)
  const left = async (...edits: [number, string][]) => { write(...but(...edits)); return onesided(dir, from, mine, theirs, await keep(3), ['a.txt']) }
  assert.deepEqual(await left([1, 'моё']), ['a.txt'], 'written over as a whole'); assert.deepEqual(await left([1, 'моё'], [9, 'ещё']), ['a.txt'], 'his side in the torn place')
  assert.deepEqual(await left([1, 'моё и чужое'], [9, 'ещё']), []); assert.deepEqual(await left([1, 'чужое'], [9, 'ещё']), [], 'he has given way himself')
  rmSync(join(dir, 'a.txt')); assert.deepEqual(await onesided(dir, from, await keep(4), theirs, await keep(4), ['a.txt']), ['a.txt'], 'deleted')
})

test('a copy whose folder is gone comes back as the last snapshot remembers it', async () => {
  const dir = repo(), copy = await addWorktree(dir, 'g1'), before = (await snapshot(copy, 'refs/baton/g1/0', 'x'))!, head = await resolveRef(copy, 'HEAD')
  writeFileSync(join(copy, 'new'), 'x\n'); const after = (await snapshot(copy, 'refs/baton/g1/1', 'x'))!
  rmSync(copy, { recursive: true }); await restoreWorktree(dir, 'g1', { before, after })
  assert.equal(readFileSync(join(copy, 'new'), 'utf8'), 'x\n'); assert.equal(await resolveRef(copy, 'HEAD'), head)
  assert.equal(await snapshot(copy, 'refs/baton/g1/2', 'x', after), after); await removeWorktree(dir, 'g1')
})

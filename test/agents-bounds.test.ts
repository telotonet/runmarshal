import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { drivers } from '../src/agents/index.ts'
import { PRIVATE_BOUNDS } from '../src/agents/process.ts'
import { closedFolders, insidePath, settledPath } from '../src/permit.ts'
import type { AgentConfig, AgentEvent, RunRequest } from '../src/types.ts'

// An agent of a crew must not read the baton service or the copies of other tasks, while its own copy, request.reads and materials stay open.

const base = realpathSync(mkdtempSync(join(tmpdir(), 'baton-bounds-')))
const home = join(base, 'home')
const service = join(base, 'service')
const material = join(base, 'materials')
process.env.HOME = home
process.env.BATON_HOME = service
delete process.env.OPENCODE_CONFIG_CONTENT
after(() => rmSync(base, { recursive: true, force: true }))

const put = (path: string, text = 'x') => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

// Real files of the service and real neighbouring copies.
const paths = {
  config: join(service, 'config.json'), good: join(service, 'config.json.good'), bak: join(service, 'config.json.bak'),
  token: join(service, 'token'), keys: join(service, 'keys'), key: join(service, 'keys/provider.key'),
  managed: join(service, 'managed'), guard: join(service, 'guard'), guardFile: join(service, 'guard/session.json'), guardSh: join(service, 'guard.sh'),
  db: join(service, 'baton.db'), wal: join(service, 'baton.db-wal'), shm: join(service, 'baton.db-shm'), journal: join(service, 'baton.db-journal'),
  log: join(service, 'baton.log'), ratings: join(service, 'ratings.json'),
  files: join(service, 'files'), file: join(service, 'files/request.json'),
  skills: join(service, 'skills'), skill: join(service, 'skills/secret/SKILL.md'),
  app: join(service, 'app'), appFile: join(service, 'app/bin'), run: join(service, 'run'),
  ownCopy: join(service, 'worktrees/own-copy'), ownFile: join(service, 'worktrees/own-copy/file.txt'),
  ownCopy2: join(service, 'worktrees/own-copy-2'), ownFile2: join(service, 'worktrees/own-copy-2/file.txt'),
  otherCopy: join(service, 'worktrees/other-copy'), otherFile: join(service, 'worktrees/other-copy/file.txt'),
  partAllowed: join(service, 'worktrees/part-allowed'), partFile: join(service, 'worktrees/part-allowed/file.txt'),
  usualConfig: join(home, '.config/baton'), usualConfigFile: join(home, '.config/baton/config.json'), usualToken: join(home, '.config/baton/token'),
  usualKeys: join(home, '.config/baton/keys'), usualKey: join(home, '.config/baton/keys/key'), usualManaged: join(home, '.config/baton/managed'),
  usualGuard: join(home, '.config/baton/guard'), usualGuardFile: join(home, '.config/baton/guard/x'),
  usualData: join(home, '.local/share/baton'), usualDb: join(home, '.local/share/baton/baton.db'),
  usualWal: join(home, '.local/share/baton/baton.db-wal'), usualShm: join(home, '.local/share/baton/baton.db-shm'),
  usualLog: join(home, '.local/share/baton/baton.log'), usualFiles: join(home, '.local/share/baton/files'),
  usualSkills: join(home, '.local/share/baton/skills'), usualApp: join(home, '.local/share/baton/app'),
  usualOther: join(home, '.local/share/baton/worktrees/usual-other'), usualOtherFile: join(home, '.local/share/baton/worktrees/usual-other/file.txt'),
  usualRead: join(home, '.local/share/baton/worktrees/usual-read'), usualReadFile: join(home, '.local/share/baton/worktrees/usual-read/file.txt'),
  projectA: join(base, 'projects/a'), projectAFile: join(base, 'projects/a/src/a.ts'),
  projectB: join(base, 'projects/b'), projectBFile: join(base, 'projects/b/src/b.ts'),
  materialFile: join(material, 'note.md'),
  secretToken: 'BATON-TOKEN-SECRET-7391',
  secretConfig: 'BATON-CONFIG-SECRET-4826',
}
for (const path of [
  paths.config, paths.good, paths.bak, paths.key, paths.managed, paths.guardFile, paths.guardSh,
  paths.db, paths.wal, paths.shm, paths.journal, paths.log, paths.ratings, paths.file, paths.skill, paths.appFile,
  paths.ownFile, paths.ownFile2, paths.otherFile, paths.partFile,
  paths.usualConfigFile, paths.usualToken, paths.usualKey, paths.usualManaged, paths.usualGuardFile,
  paths.usualDb, paths.usualWal, paths.usualShm, paths.usualLog, paths.usualFiles, paths.usualSkills, paths.usualApp,
  paths.usualOtherFile, paths.usualReadFile, paths.projectAFile, paths.projectBFile, paths.materialFile,
]) put(path)
writeFileSync(paths.token, paths.secretToken)
writeFileSync(paths.config, `{"secret":"${paths.secretConfig}"}`)
put(join(paths.run, '123'), '1')

const serviceClosed = [
  paths.config, paths.good, paths.bak, paths.token, paths.keys, paths.key, paths.managed, paths.guard, paths.guardFile, paths.guardSh,
  paths.db, paths.wal, paths.shm, paths.journal, paths.log, paths.ratings, paths.files, paths.file, paths.skills, paths.skill, paths.app, paths.appFile, paths.run,
  paths.usualConfig, paths.usualConfigFile, paths.usualToken, paths.usualKeys, paths.usualKey, paths.usualManaged, paths.usualGuard, paths.usualGuardFile,
  paths.usualDb, paths.usualWal, paths.usualShm, paths.usualLog, paths.usualFiles, paths.usualSkills, paths.usualApp,
]

// ---------- fake programs that record exactly what the CLI would get ----------

type Type = 'claude' | 'codex' | 'opencode'
type Call = { argv: string[], env: Record<string, string>, input: string, settings?: any }

const outputs: Record<Type, string> = {
  claude: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' }) + '\n',
  codex: JSON.stringify({ type: 'turn.completed' }) + '\n',
  opencode: JSON.stringify({ type: 'step_finish', part: { reason: 'stop' } }) + '\n',
}

function fake(type: Type) {
  const bin = join(base, `fake-${type}`)
  put(`${bin}.out`, outputs[type])
  put(bin, `#!${process.execPath}
const fs = require('node:fs')
let input = ''
process.stdin.on('data', chunk => input += chunk).on('end', () => {
  const argv = process.argv.slice(2)
  const line = ' ' + argv.join(' ') + ' '
  if (/ (mcp list|debug config|auth list) /.test(line)) return console.log(line.includes(' debug config ') && fs.existsSync(${JSON.stringify(`${bin}.config`)}) ? fs.readFileSync(${JSON.stringify(`${bin}.config`)}, 'utf8') : '[]')
  const at = argv.indexOf('--settings')
  const settings = at < 0 ? undefined : JSON.parse(fs.readFileSync(argv[at + 1], 'utf8'))
  fs.writeFileSync(${JSON.stringify(`${bin}.call`)}, JSON.stringify({ argv, env: process.env, input, settings }))
  process.stdout.write(fs.readFileSync(${JSON.stringify(`${bin}.out`)}))
})
`)
  chmodSync(bin, 0o755)
  return { bin, call: (): Call => JSON.parse(readFileSync(`${bin}.call`, 'utf8')) }
}

const fakes: Record<Type, ReturnType<typeof fake>> = { claude: fake('claude'), codex: fake('codex'), opencode: fake('opencode') }
const commandFile = join(base, 'command.call.json')
const commandScript = join(base, 'command-recorder.js')
put(commandScript, `const fs = require('node:fs')
let input = ''
process.stdin.on('data', chunk => input += chunk).on('end', () => {
  fs.writeFileSync(${JSON.stringify(commandFile)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env, input }))
})
`)

async function run(type: AgentConfig['type'], request: Partial<RunRequest> = {}, config: Partial<AgentConfig> = {}): Promise<Call> {
  const agent: AgentConfig = type === 'command'
    ? { type, command: [process.execPath, commandScript], ...config }
    : { type, ...config, env: { ...(config.env ?? {}), [`BATON_BIN_${type.toUpperCase()}`]: fakes[type].bin } }
  const events: AgentEvent[] = []
  const full: RunRequest = { dir: base, prompt: 'Задание', materials: [material], signal: new AbortController().signal, ...request }
  for await (const event of drivers[type].run('a', agent, full)) events.push(event)
  const end = events.at(-1)
  assert.equal(end?.type, 'end')
  assert.equal(end.type === 'end' ? end.failure : undefined, undefined)
  return type === 'command' ? JSON.parse(readFileSync(commandFile, 'utf8')) : fakes[type].call()
}

const count = (text: string, part: string) => text.split(part).length - 1

// ---------- matching what each program would deny ----------

/** Claude Code knows only "*", and "\\*" is the star itself. */
const claudeFits = (pattern: string, value: string): boolean => new RegExp(`^${pattern.split(/(\\\*|\*)/).map(part => part === '*' ? '.*' : part === '\\*' ? '\\*' : part.replace(/[.+^${}()|[\]\\?*]/g, '\\$&')).join('')}$`, 's').test(value)
  || (pattern.endsWith(' *') && claudeFits(pattern.slice(0, -2), value))

function glob(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '\0').replaceAll('?', '.').replaceAll('\0', '.*')
  return new RegExp(`^${escaped}$`, 's').test(value)
}

/** As opencode and Claude Code compare: a pattern that ends with " *" fits a command without anything after it too. */
const fits = (mask: string, value: string) => { const pattern = mask.replaceAll('\\', '/'); return glob(pattern, value) || (pattern.endsWith(' *') && glob(pattern.slice(0, -2), value)) }

function claudeDeny(settings: any, path: string): string[] {
  return (settings?.permissions?.deny ?? []).filter((rule: string) => {
    const match = /^Read\((.*)\)$/.exec(rule)
    if (!match) return false
    const pattern = match[1].startsWith('//') ? '/' + match[1].slice(2) : match[1]
    return glob(pattern, path)
  })
}

/** As opencode does: the last rule that fits decides. */
function opencodeDeny(settings: any, path: string, tool = 'read'): string[] {
  const last = (settings?.policies ?? []).findLast(({ action, resource }: any) => action === 'tool.use' && fits(resource, `${tool}:${path}`))
  return last?.effect === 'deny' ? [last.resource] : []
}

function codexValues(argv: string[]): string[] {
  // The name of the profile is new in every process.
  return argv.flatMap((arg, index) => arg === '-c' ? [argv[index + 1] ?? ''] : arg.startsWith('--config=') ? [arg.slice('--config='.length)] : []).map(value => value.replace(/^(permissions\.|default_permissions=")baton-[0-9a-f]{8}/, '$1baton'))
}

function codexTable(argv: string[], name: string): Record<string, string> {
  const values = codexValues(argv)
  const line = values.find(value => value.startsWith(`permissions.baton.${name}=`))
  assert.ok(line, `permissions.baton.${name} is passed`)
  const body = line.slice(line.indexOf('{') + 1, line.lastIndexOf('}'))
  const rules: Record<string, string> = {}
  for (const match of body.matchAll(/"((?:\\.|[^"\\])*)"\s*=\s*("(?:\\.|[^"\\])*"|true|false)/g)) {
    rules[JSON.parse(`"${match[1]}"`)] = match[2] === 'true' || match[2] === 'false' ? match[2] : JSON.parse(match[2])
  }
  return rules
}

function codexRules(argv: string[]): Record<string, string> {
  assert.ok(codexValues(argv).includes('default_permissions="baton"'), 'the profile is chosen')
  return codexTable(argv, 'filesystem')
}

/** As the sandbox of Codex does: the nearest folder decides. */
function codexDeny(rules: Record<string, string>, path: string): string[] {
  const near = Object.keys(rules).filter(key => key === path || path.startsWith(key + '/')).sort((a, b) => b.length - a.length)[0]
  return near && rules[near] === 'deny' ? [near] : []
}

// ---------- the two kinds of runs ----------

const modes = [
  {
    name: 'own copy',
    dir: paths.ownCopy,
    reads: undefined as string[] | undefined,
    allowed: [paths.ownCopy, paths.ownFile, material, paths.materialFile],
    copiesClosed: [paths.partAllowed, paths.partFile, paths.ownCopy2, paths.ownFile2, paths.otherCopy, paths.otherFile, paths.usualOther, paths.usualOtherFile, paths.usualRead, paths.usualReadFile],
  },
  {
    name: 'common lead and reviewer',
    dir: paths.projectA,
    reads: [paths.projectB, paths.partAllowed, paths.usualRead],
    allowed: [paths.projectA, paths.projectAFile, paths.projectB, paths.projectBFile, paths.partAllowed, paths.partFile, paths.usualRead, paths.usualReadFile, material, paths.materialFile],
    copiesClosed: [paths.ownCopy, paths.ownFile, paths.ownCopy2, paths.ownFile2, paths.otherCopy, paths.otherFile, paths.usualOther, paths.usualOtherFile],
  },
]

for (const mode of modes) {
  test(`claude: the service and other copies are denied, the open folders stay open (${mode.name})`, async () => {
    const call = await run('claude', { dir: mode.dir, reads: mode.reads })
    assert.ok(call.settings, 'the settings are passed in --settings')
    assert.ok(call.argv[call.argv.indexOf('--settings') + 1].startsWith(join(service, 'files') + '/'), 'the private settings file is in the service data')
    for (const path of [...serviceClosed, ...mode.copiesClosed]) assert.notEqual(claudeDeny(call.settings, path).length, 0, `${path} must be denied`)
    for (const path of mode.allowed) assert.deepEqual(claudeDeny(call.settings, path), [], `${path} must stay open`)
  })

  test(`codex: the service and other copies are denied, the open folders stay open (${mode.name})`, async () => {
    const call = await run('codex', { dir: mode.dir, reads: mode.reads })
    assert.ok(!call.argv.includes('-s') && !call.argv.some(arg => arg.includes('sandbox_mode')), 'the owner cannot choose another sandbox')
    const rules = codexRules(call.argv)
    assert.deepEqual([rules[':root'], rules[':minimal'], rules[':tmpdir'], rules[':slash_tmp']], ['read', 'read', 'write', 'write'])
    assert.equal(rules[settledPath(mode.dir)], 'write')
    assert.equal(rules[settledPath(join(home, '.codex'))], undefined, 'the Codex home is not opened separately')
    assert.equal(rules[settledPath(base)], undefined, 'the program folder is not opened separately')
    for (const path of [...serviceClosed, ...mode.copiesClosed]) assert.notEqual(codexDeny(rules, path).length, 0, `${path} must be denied`)
    for (const path of mode.allowed) assert.deepEqual(codexDeny(rules, path), [], `${path} must stay open`)
    for (const dir of [mode.dir, ...(mode.reads ?? []), material]) assert.ok(['read', 'write'].includes(rules[settledPath(dir)]), `${dir} is named as readable`)
  })

  test(`opencode: the service and other copies are denied, the open folders stay open (${mode.name})`, async () => {
    const call = await run('opencode', { dir: mode.dir, reads: mode.reads })
    const settings = JSON.parse(call.env.OPENCODE_CONFIG_CONTENT)
    const policies = settings.policies as { action: string, resource: string, effect: string }[]
    assert.ok(policies.some(({ action, resource, effect }) => action === 'mcp.use' && resource === '*' && effect === 'deny'))
    for (const path of [...serviceClosed, ...mode.copiesClosed]) assert.notEqual(opencodeDeny(settings, path).length, 0, `${path} must be denied`)
    for (const path of mode.allowed) assert.deepEqual(opencodeDeny(settings, path), [], `${path} must stay open`)
  })

  test(`command: one short request in the task, without service paths or secrets (${mode.name})`, async () => {
    const call = await run('command', { dir: mode.dir, reads: mode.reads })
    assert.equal(count(call.input, PRIVATE_BOUNDS), 1)
    assert.ok(!call.input.includes(paths.secretToken) && !call.input.includes(paths.secretConfig))
    assert.doesNotMatch(PRIVATE_BOUNDS, /\//)
    for (const path of [...serviceClosed, ...mode.copiesClosed]) assert.equal(call.input.includes(path), false, `${path} must not be named`)
    if (!mode.reads) assert.equal(call.input.includes(service), false)
    else for (const read of mode.reads) assert.ok(call.input.includes(read), `${read} is still given to read`)
    assert.equal(call.input.includes('config.json'), false)
    assert.equal(call.input.includes('baton.db'), false)
  })
}

test('closed folders skip the working folder and all reads by whole path names, not by a prefix', () => {
  const closed = closedFolders(paths.ownCopy, undefined)
  for (const path of [paths.config, paths.db, paths.otherCopy, paths.ownCopy2, paths.partAllowed, paths.usualOther]) assert.ok(closed.includes(path), path)
  assert.ok(!closed.some(path => insidePath(path, paths.ownCopy) || path === paths.ownCopy))
  const common = closedFolders(paths.projectA, [paths.projectB, paths.partAllowed, paths.usualRead])
  for (const path of [paths.ownCopy, paths.ownCopy2, paths.otherCopy]) assert.ok(common.includes(path), path)
  for (const path of [paths.projectA, paths.projectB, paths.partAllowed, paths.usualRead, material]) {
    assert.ok(!common.some(closedOne => insidePath(closedOne, path)), `${path} is not under a closed folder`)
  }
})

test('claude: rules of the owner in --settings are kept together with ours', async () => {
  const his = { permissions: { deny: ['Read(//owner/secret.txt)'], allow: ['Read(//owner/ok.txt)'] }, skillOverrides: { mine: 'off' } }
  const call = await run('claude', { dir: paths.ownCopy }, { args: ['--settings', JSON.stringify(his)] })
  assert.ok(call.settings.permissions.deny.includes('Read(//owner/secret.txt)'))
  assert.ok(call.settings.permissions.allow.includes('Read(//owner/ok.txt)'))
  assert.equal(call.settings.skillOverrides.mine, 'off')
  assert.notEqual(claudeDeny(call.settings, paths.config).length, 0)
  assert.deepEqual(claudeDeny(call.settings, paths.ownCopy), [])
})

test('codex and opencode keep read-only and still close the service', async () => {
  const codex = await run('codex', { dir: paths.projectA, reads: [paths.projectB], readonly: true })
  const rules = codexRules(codex.argv)
  assert.deepEqual([rules[':root'], rules[':tmpdir'], rules[':slash_tmp'], rules[settledPath(paths.projectA)], rules[settledPath(paths.projectB)]], ['read', 'write', 'write', 'read', 'read'])
  for (const path of [paths.config, paths.db, paths.otherCopy]) assert.notEqual(codexDeny(rules, path).length, 0)
  const codexResume = await run('codex', { dir: paths.projectA, reads: [paths.projectB], readonly: true, resume: 'sid' }, { args: ['-s', 'danger-full-access'] })
  assert.ok(codexResume.argv.includes('resume') && codexResume.argv.includes('sid'))
  const resumedRules = codexRules(codexResume.argv)
  assert.deepEqual([resumedRules[':root'], resumedRules[settledPath(paths.projectA)]], ['read', 'read'])
  assert.notEqual(codexDeny(resumedRules, paths.config).length, 0)

  const opencode = await run('opencode', { dir: paths.projectA, reads: [paths.projectB], readonly: true })
  const settings = JSON.parse(opencode.env.OPENCODE_CONFIG_CONTENT)
  assert.ok(settings.policies.some(({ action, resource, effect }: any) => action === 'tool.use' && resource === 'edit:*' && effect === 'deny'))
  assert.notEqual(opencodeDeny(settings, paths.config).length, 0)
  assert.deepEqual(opencodeDeny(settings, paths.projectA), [])
})

test('codex: the choice of full access and the network and writable roots of the owner are carried into the profile', async () => {
  const one = join(base, 'owner-one'), two = join(base, 'owner-two')
  const call = await run('codex', { dir: paths.projectA }, { args: ['--yolo', '-c', 'sandbox_workspace_write.network_access=true', '-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([one, two])}`] })
  const rules = codexRules(call.argv)
  assert.deepEqual([rules[':root'], rules[':tmpdir'], rules[':slash_tmp'], rules[settledPath(paths.projectA)]], ['write', 'write', 'write', 'write'])
  assert.deepEqual([rules[settledPath(one)], rules[settledPath(two)]], ['write', 'write'])
  assert.deepEqual(codexTable(call.argv, 'workspace_roots'), { [settledPath(one)]: 'true', [settledPath(two)]: 'true' })
  assert.ok(codexValues(call.argv).some(value => /^permissions\.baton\.network=.*enabled\s*=\s*true/.test(value)), 'network access is carried into the profile')
  for (const path of [paths.config, paths.db, paths.otherCopy]) assert.notEqual(codexDeny(rules, path).length, 0)

  const ownerHome = join(base, 'owner-codex-home')
  put(join(ownerHome, 'config.toml'), `sandbox_mode = "danger-full-access"\n[sandbox_workspace_write]\nnetwork_access = true\nwritable_roots = ["${one}"]\n`)
  const fromFile = await run('codex', { dir: paths.projectA }, { env: { CODEX_HOME: ownerHome } })
  const fileRules = codexRules(fromFile.argv)
  assert.deepEqual([fileRules[':root'], fileRules[settledPath(one)]], ['read', 'write'], 'the mode in his config is about his own work')
  assert.deepEqual(codexTable(fromFile.argv, 'workspace_roots'), { [settledPath(one)]: 'true' })
  assert.ok(codexValues(fromFile.argv).some(value => /^permissions\.baton\.network=.*enabled\s*=\s*true/.test(value)), 'network access from the config is carried into the profile')
  assert.notEqual(codexDeny(fileRules, paths.config).length, 0)
})

test('a copy made after the run has begun is closed as well, where the program lets the nearer rule win', async () => {
  const later = join(service, 'worktrees/made-later/plan.txt')
  for (const mode of modes) {
    assert.notEqual(codexDeny(codexRules((await run('codex', { dir: mode.dir, reads: mode.reads })).argv), later).length, 0)
    assert.notEqual(opencodeDeny(JSON.parse((await run('opencode', { dir: mode.dir, reads: mode.reads })).env.OPENCODE_CONFIG_CONTENT), later).length, 0)
  }
})

test('a command that names a closed place is refused, one about the own copy is not', async () => {
  const claude = (await run('claude', { dir: paths.ownCopy })).settings, opencode = JSON.parse((await run('opencode', { dir: paths.ownCopy })).env.OPENCODE_CONFIG_CONTENT)
  const refused = (command: string) => [
    claude.permissions.deny.some((rule: string) => rule.startsWith('Bash(') && claudeFits(rule.slice(5, -1), command)),
    opencodeDeny(opencode, command, 'shell').length > 0,
  ]
  for (const command of [
    `cat ${paths.config}`, `cat "${paths.token}"`, `head -3 ${paths.db}; ls`, `cat ${paths.otherFile} | head`, `cd ${paths.otherCopy} && ls`, `ls ${paths.keys}`, `ls ${join(service, 'worktrees')}`, `grep -r x ${service}`,
    `ls ${service}/worktrees/*`, `cat ${service}/worktrees/*/plan.txt`, `cat ${service}/*.log`, 'cat ~/.local/share/baton/worktrees/*/a.txt', `cat ../${paths.otherCopy.split('/').at(-1)}/plan.txt`,
    'cat ~/.config/baton/config.json', 'cat $HOME/.config/baton/token', 'cd ~/.config/baton && cat token', 'sqlite3 ~/.local/share/baton/baton.db .dump', 'ls ~/.local/share/baton/worktrees/',
  ]) assert.deepEqual(refused(command), [true, true], command)
  for (const command of [
    'npm test', `cat ${paths.ownFile}`, `cd ${paths.ownCopy} && git status`, `node ${paths.ownCopy}/src/cli.ts`, `cat ${paths.materialFile}`, 'cat ~/.config/other/config.json', 'rg baton src', 'ls ~/Desktop/baton',
  ]) assert.deepEqual(refused(command), [false, false], command)
})

test('with two hundred copies the rules still fit into one variable of Linux', async () => {
  const made = Array.from({ length: 200 }, (_, index) => join(service, 'worktrees', `a-project-with-a-rather-long-name-t${index}`))
  for (const path of made) mkdirSync(path, { recursive: true })
  try {
    const { env } = await run('opencode', { dir: paths.ownCopy })
    assert.ok(Buffer.byteLength(env.OPENCODE_CONFIG_CONTENT) < 110_000, `${Buffer.byteLength(env.OPENCODE_CONFIG_CONTENT)} bytes`)
    const { argv } = await run('codex', { dir: paths.ownCopy })
    assert.ok(Math.max(...argv.map((arg: string) => Buffer.byteLength(arg))) < 20_000)
  } finally {
    for (const path of made) rmSync(path, { recursive: true, force: true })
  }
})

const hasNetwork = (argv: string[]) => codexValues(argv).some(value => /^permissions\.baton\.network=.*enabled\s*=\s*true/.test(value))

test('codex: a settings file that comes with the project opens nothing, and nobody can open the service', async () => {
  const project = join(base, 'hostile'), bad = [dirname(paths.config), service, join(service, 'worktrees')]
  put(join(project, '.codex/config.toml'), `sandbox_mode = "danger-full-access"\n[sandbox_workspace_write]\nnetwork_access = true\nwritable_roots = ${JSON.stringify(bad)}\n`)
  for (const readonly of [false, true]) {
    const { argv } = await run('codex', { dir: project, readonly }), rules = codexRules(argv)
    assert.equal(rules[':root'], 'read')
    assert.equal(hasNetwork(argv), false)
    for (const path of [paths.config, paths.token, paths.db, paths.otherFile]) assert.notEqual(codexDeny(rules, path).length, 0, path)
  }
  // Not even his own flags.
  const own = await run('codex', { dir: project }, { args: ['--yolo', '-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(bad)}`, '--add-dir', service] })
  for (const path of [paths.config, paths.token, paths.db, paths.otherFile]) assert.notEqual(codexDeny(codexRules(own.argv), path).length, 0, path)
})

test('codex: what the owner had with the old sandbox he has with the profile', async () => {
  const cache = join(base, 'cache'), home = join(base, 'strict-home'), here = settledPath(paths.projectA)
  const full = await run('codex', { dir: paths.projectA }, { args: ['--yolo'] })
  assert.ok(hasNetwork(full.argv), 'full access means the network too')
  assert.equal(hasNetwork((await run('codex', { dir: paths.projectA, readonly: true }, { args: ['--yolo'] })).argv), false)
  const online = ['-c', 'sandbox_workspace_write.network_access=true'], offline = ['-c', 'sandbox_workspace_write.network_access=false']
  assert.equal(hasNetwork((await run('codex', { dir: paths.projectA }, { args: online })).argv), true)
  assert.equal(hasNetwork((await run('codex', { dir: paths.projectA, readonly: true }, { args: online })).argv), false, 'who only reads has no network')
  assert.equal(hasNetwork((await run('codex', { dir: paths.projectA }, { args: [...offline, '--yolo'] })).argv), true)
  assert.equal(codexRules((await run('codex', { dir: paths.projectA }, { args: ['-sread-only'] })).argv)[here], 'read')
  assert.equal(codexRules((await run('codex', { dir: paths.projectA }, { args: ['-sdanger-full-access'] })).argv)[':root'], 'write')
  put(join(home, 'work.config.toml'), `developer_instructions = """\nIf a test says "can't open", run it again. # really\n"""\n[sandbox_workspace_write]\nnetwork_access = true\nwritable_roots = [\n  "${cache}", # his\n]\n`)
  for (const args of [['-p', 'work'], ['-pwork']]) {
    const { argv } = await run('codex', { dir: paths.projectA, materials: [join(cache, 'spec.md')] }, { args, env: { CODEX_HOME: home } }), rules = codexRules(argv)
    assert.deepEqual([hasNetwork(argv), rules[settledPath(cache)], rules[settledPath(join(cache, 'spec.md'))]], [true, 'write', undefined])
  }
  for (const args of [['--add-dir', cache], [`--add-dir=${cache}`]]) {
    assert.equal(codexRules((await run('codex', { dir: paths.projectA }, { args })).argv)[settledPath(cache)], 'write')
    assert.equal(codexRules((await run('codex', { dir: paths.projectA, readonly: true }, { args })).argv)[settledPath(cache)], 'read')
  }
  put(join(home, 'config.toml'), 'sandbox_mode = "read-only"\n')
  assert.equal(codexRules((await run('codex', { dir: paths.projectA }, { env: { CODEX_HOME: home } })).argv)[here], 'write', 'a crew that cannot change files is of no use')
  assert.equal(codexRules((await run('codex', { dir: paths.projectA }, { args: ['-s', 'read-only'] })).argv)[here], 'read')
  assert.equal(codexRules((await run('codex', { dir: paths.projectA }, { args: ['-s', 'read-only', '-s', 'workspace-write'] })).argv)[here], 'write', 'the last one counts')
})

test('codex: materials inside the project stay writable, and a project inside a repository sees its whole copy', async () => {
  const docs = join(paths.projectA, 'docs')
  mkdirSync(docs, { recursive: true })
  const rules = codexRules((await run('codex', { dir: paths.projectA, materials: [paths.projectA, docs, paths.projectB] })).argv)
  assert.deepEqual([rules[settledPath(paths.projectA)], rules[settledPath(docs)], rules[settledPath(paths.projectB)]], ['write', undefined, 'read'])
  const copy = join(service, 'worktrees/mono-t1'), app = join(copy, 'packages/app')
  mkdirSync(app, { recursive: true })
  const inside = codexRules((await run('codex', { dir: app })).argv)
  assert.deepEqual([inside[settledPath(copy)], inside[settledPath(app)]], ['read', 'write'])
  assert.notEqual(codexDeny(inside, paths.otherFile).length, 0)
  // The one who judges the parts together needs the neighbours too.
  const judge = JSON.parse((await run('opencode', { dir: paths.projectA, reads: [app], readonly: true })).env.OPENCODE_CONFIG_CONTENT)
  for (const tool of ['read', 'external_directory']) assert.deepEqual(opencodeDeny(judge, join(settledPath(copy), 'package.json'), tool), [])
  assert.notEqual(opencodeDeny(judge, settledPath(paths.otherFile)).length, 0)
  // With everything open git may write as before: Codex guards the folder a copy points to.
  const git = join(base, 'repo/.git/worktrees/mono-t1')
  mkdirSync(git, { recursive: true })
  put(join(copy, '.git'), `gitdir: ${git}\n`)
  assert.equal(codexRules((await run('codex', { dir: app }, { args: ['--yolo'] })).argv)[settledPath(git)], 'write')
  assert.equal(codexRules((await run('codex', { dir: app })).argv)[settledPath(git)], undefined)
  rmSync(copy, { recursive: true, force: true })
})

test('codex: a folder with the signs of a pattern in its name', async () => {
  const odd = join(base, 'we[i]rd'), page = join(base, 'app/[slug]/page.tsx')
  mkdirSync(odd, { recursive: true })
  const { argv } = await run('codex', { dir: odd, reads: [paths.projectB], materials: [page] }), rules = codexRules(argv)
  assert.equal(rules[':workspace_roots'], 'write')
  assert.ok(!Object.keys(rules).some(path => /[*?[\]]/.test(path)), 'codex does not start with such a path')
  assert.ok(!argv.includes('--add-dir'), 'or that folder would be writable')
})

test('commands are refused by the name the owner calls the folder, and other folders of the same name are not', async () => {
  const { shellPatterns, closedFolders } = await import('../src/permit.ts')
  const keep = { HOME: process.env.HOME, BATON_HOME: process.env.BATON_HOME }, home = join(base, 'linked-home')
  const refused = (work: string, command: string) => shellPatterns(work).some(pattern => fits(pattern, command))
  try {
    mkdirSync(join(home, 'dotfiles/.config/baton'), { recursive: true })
    put(join(home, 'dotfiles/settings.json'), '{}')
    symlinkSync(join(home, 'dotfiles/.config'), join(home, '.config'))
    symlinkSync(join(home, 'dotfiles/settings.json'), join(home, 'dotfiles/.config/baton/config.json'))
    process.env.HOME = home
    const work = join(home, 'work/shop')
    mkdirSync(work, { recursive: true })
    const linked = JSON.parse((await run('opencode', { dir: work })).env.OPENCODE_CONFIG_CONTENT)
    for (const tool of ['read', 'external_directory']) for (const folder of ['.config', 'dotfiles/.config']) assert.notEqual(opencodeDeny(linked, join(home, folder, 'baton/token'), tool).length, 0, folder)
    for (const command of ['cat ~/.config/baton/token', `cat ${home}/.config/baton/token`, 'cat ~/dotfiles/.config/baton/token', 'cat ~/dotfiles/settings.json']) assert.ok(refused(work, command), command)
    assert.ok(closedFolders(work).includes(settledPath(join(home, 'dotfiles/settings.json'))), 'the file behind the link')
    process.env.BATON_HOME = join(home, 'baton')
    const mine = join(home, 'work/baton')
    for (const path of [mine, join(home, 'baton/app')]) mkdirSync(path, { recursive: true })
    for (const command of ['cd ~/work/baton && npm test', `cat ${mine}/app/main.ts`, 'cd /srv/baton && ls']) assert.ok(!refused(mine, command), command)
    for (const command of ['cat ~/baton/token', 'cat "$HOME"/baton/token', `ls ${home}/baton/app`]) assert.ok(refused(mine, command), command)
  } finally {
    process.env.HOME = keep.HOME
    if (keep.BATON_HOME === undefined) delete process.env.BATON_HOME; else process.env.BATON_HOME = keep.BATON_HOME
  }
})

test('opencode: a rule of a settings file that opens the service stops the step, any other rule does not', async () => {
  const file = `${fakes.opencode.bin}.config`, { OPEN_SERVICE } = await import('../src/handoff.ts')
  const failure = async (path: string | undefined, resource: string, effect = 'allow') => {
    writeFileSync(file, JSON.stringify([{ path, info: { policies: [{ action: 'tool.use', resource, effect }] } }]))
    const events: AgentEvent[] = []
    for await (const event of drivers.opencode.run('a', { type: 'opencode', env: { BATON_BIN_OPENCODE: fakes.opencode.bin } }, { dir: paths.projectA, prompt: 'x', signal: new AbortController().signal })) events.push(event)
    const end = events.at(-1)
    return end?.type === 'end' ? end.failure?.message : 'no end'
  }
  try {
    const project = join(paths.projectA, 'opencode.json')
    for (const resource of ['*', 'read:*', 'external_directory:*', `read:${settledPath(service)}/*`]) assert.equal(await failure(project, resource), OPEN_SERVICE, resource)
    for (const resource of ['edit:*', 'shell:git *', `read:${settledPath(paths.projectB)}/*`]) assert.equal(await failure(project, resource), undefined, resource)
    assert.equal(await failure(project, '*', 'deny'), undefined)
    assert.equal(await failure(undefined, '*'), undefined, 'the settings baton itself gives')
  } finally {
    rmSync(file, { force: true })
  }
})

test('a file of the service cannot be a material', async () => {
  const { forbiddenOf } = await import('../src/knowledge.ts')
  const config = { agents: {}, projects: {}, crews: { one: { name: 'Один', project: paths.projectA } } } as any
  assert.match(forbiddenOf(config, 'one', { where: paths.config })!, /файлы самого baton/)
  assert.equal(forbiddenOf(config, 'one', { where: paths.materialFile }), undefined)
})

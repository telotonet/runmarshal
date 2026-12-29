import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, beforeEach, test } from 'node:test'
import { drivers } from '../src/agents/index.ts'
import { withoutPush } from '../src/agents/process.ts'
import { getConfig, loadConfig } from '../src/config.ts'
import { find, JiraError, one, person, project, projects, queryOf } from '../src/jira.ts'
import { foundTrackers, redact, rememberSecrets, resolveSecret } from '../src/secrets.ts'
import { fakeJira, JIRA_KEY, search } from './tracker.ts'
import type { FakeJira, Issue } from './tracker.ts'

const home = process.env.HOME = process.env.BATON_HOME = realpathSync(mkdtempSync(join(tmpdir(), 'baton-jira-')))
after(() => rmSync(home, { recursive: true, force: true }))

const WHERE = { project: 'DEMO', label: 'baton' }
const mine = (key: string, more: Partial<Issue> = {}): Issue => ({ key, assignee: 'me', labels: ['baton'], text: 'Сделать', ...more })
const ISSUES: Issue[] = [
  mine('DEMO-1'), mine('DEMO-2', { priority: 1, title: 'Важный (сайт)' }),
  mine('DEMO-3', { assignee: 'bob' }), mine('DEMO-4', { assignee: undefined }), mine('DEMO-5', { labels: ['other'] }), mine('DEMO-6', { status: 'done' }),
  mine('SITE-7'), mine('SITE-8', { assignee: 'bob', labels: [] }),
]
const ALLOWED = ['DEMO-1', 'DEMO-2']

let jira: FakeJira
beforeEach(async () => { jira = await fakeJira(structuredClone(ISSUES)) })
afterEach(async () => {
  await jira.close()
  jira.assertReadOnly()
})
const keys = async (filter?: string, where: object = WHERE) => (await find(jira.config, { ...where, filter })).map(({ key }) => key)
const trouble = async (work: Promise<unknown>): Promise<JiraError> => {
  const error = await work.then(() => assert.fail('it must fail'), (error: unknown) => error)
  assert.ok(error instanceof JiraError, String(error))
  assert.ok(!`${error.message} ${error.stack} ${JSON.stringify(error)} ${String(error.cause)}`.includes(JIRA_KEY))
  return error
}

test('only his, of this project, with this label and not closed, the important ones first', async () => {
  assert.deepEqual(await keys(), ['DEMO-2', 'DEMO-1'])
  assert.deepEqual(jira.asked.map(({ path, authorization }) => [path, authorization]), [['/rest/api/2/myself', `Bearer ${JIRA_KEY}`], ['/rest/api/2/search', `Bearer ${JIRA_KEY}`]])
  assert.equal(jira.asked[1].jql, 'project = "DEMO" AND assignee = currentUser() AND labels = "baton" AND statusCategory != Done ORDER BY priority DESC, created ASC')
  assert.deepEqual(await keys(undefined, { project: 'demo', label: ' ' }), ['DEMO-2', 'DEMO-1', 'DEMO-5'], 'without a label any of his')
  assert.deepEqual(await keys(undefined, { label: 'baton' }), ['DEMO-2', 'DEMO-1', 'SITE-7'], 'without a project from all of them')
})

test('the made-up Jira is able to show an escape', () => {
  assert.deepEqual(search('project = DEMO AND assignee = currentUser() AND (labels = x) OR (assignee = bob) ORDER BY key', ISSUES, 'me').map(({ key }) => key), ['DEMO-3', 'SITE-8'])
  assert.deepEqual(search('summary ~ "(" AND NOT assignee in (bob, \'x\')', ISSUES, 'me').map(({ key }) => key), ['DEMO-2'])
  assert.throws(() => search('assignee = me /* x */', ISSUES, 'me'), /reserved/)
})

test('a filter of the owner narrows and sorts', async () => {
  assert.deepEqual(await keys('summary ~ "(сайт"'), ['DEMO-2'], 'a bracket in quotes is a word')
  assert.deepEqual(await keys("summary ~ 'Тикет' OR summary ~ \"важный\""), ['DEMO-2', 'DEMO-1'])
  assert.deepEqual(await keys('(key = DEMO-1 OR (key = DEMO-2)) order\n by created'), ['DEMO-1', 'DEMO-2'])
  assert.deepEqual(await keys('ORDER BY created ASC'), ['DEMO-1', 'DEMO-2'])
  assert.deepEqual(await keys('summary ~ "order by"'), [])
  assert.deepEqual(await keys('summary ~ Важный\\ '), ['DEMO-2'], 'the blank belongs to the word')
})

test('no filter gets out of "only mine, this project, this label"', async () => {
  const attempts = [
    'key = DEMO-1 OR assignee = bob', 'project = SITE', 'assignee = bob', 'assignee != me OR labels != baton', 'NOT assignee = me',
    'labels = x) OR (assignee = bob', ') OR (project = SITE', 'key = DEMO-1) OR assignee = bob OR (key = DEMO-1', '))) OR (((assignee = bob', 'x = y) OR assignee = bob ORDER BY (key',
    'summary ~ ")" OR assignee = bob OR summary ~ "("', 'summary ~ "\\") OR (assignee = bob', "summary ~ '\\') OR (assignee = bob", 'summary ~ "a\\\\") OR (assignee = bob', 'summary ~ a\\") OR (assignee = bob',
    '"', "'", '\\', 'summary ~ "x', '(', ')', '(assignee = bob', "summary ~ \"'\") OR (assignee = bob OR summary ~ \"'\"",
    'ORDER BY created) OR (assignee = bob', 'ORDER BY created OR assignee = bob', 'key = DEMO-1 ORDER BY key AND assignee = bob', '(key = DEMO-1 ORDER BY key) OR assignee = bob',
    'key = DEMO-1 -- ', 'key = DEMO-1) -- ', 'key = DEMO-1) /*', 'key = DEMO-1 /* ) */ OR (assignee = bob', 'key = DEMO-1 # )', 'key = DEMO-1 // )\n OR assignee = bob', '*/ OR assignee = bob /*',
    'key = DEMO-1\n) OR (\nassignee = bob', 'key = DEMO-1\u0000) OR (assignee = bob', 'summary ~ \u201cx\u201d) OR (assignee = bob', 'key = DEMO-1；) OR (assignee = bob',
  ]
  for (const filter of attempts) {
    jira.found = []
    const found = await keys(filter).catch(error => { assert.equal((error as JiraError).kind, 'filter', filter); return [] })
    assert.deepEqual([...found, ...jira.found].filter(key => !ALLOWED.includes(key)), [], filter)
  }
  // The project and the label are words of the owner as well.
  for (const word of ['DEMO" OR assignee = "bob', 'DEMO\\', 'DEMO\\" OR assignee = bob OR project = "DEMO']) {
    for (const where of [{ project: word, label: 'baton' }, { project: 'DEMO', label: word }]) assert.deepEqual(await keys(undefined, where).catch(() => []), [], word)
  }
  assert.deepEqual(jira.found.filter(key => !ALLOWED.includes(key)), [])
  for (const [filter, words] of [['a) OR (b', /лишняя закрывающая скобка/], ['(a', /скобка не закрыта/], ['a = "b', /кавычка не закрыта/], ['x'.repeat(2001), /не длиннее 2000/]] as const) {
    assert.throws(() => queryOf({ ...WHERE, filter }), words)
  }
})

test('the answer is checked again: a Jira that gives more than it was asked for is not believed', async () => {
  const response = await fetch(`${jira.config.url}/rest/api/2/search?maxResults=50&jql=`, { headers: { authorization: `Bearer ${JIRA_KEY}` } })
  const all: any = await response.json()
  assert.equal(all.issues.length, ISSUES.length)
  jira.answers.search = [200, all]
  assert.deepEqual((await keys()).sort(), ALLOWED)
  all.issues = [{ key: '../../x', fields: all.issues[0].fields }, { key: 'DEMO-9' }]
  assert.deepEqual(await keys(), [])
  // A user without a key has only a name, and another one may have the same name and another key.
  jira.answers = { myself: [200, { name: 'me', key: 'JIRAUSER-else' }] }
  assert.deepEqual(await keys(), [])
  jira.answers = { myself: [200, { name: 'me' }] }
  assert.deepEqual((await keys()).sort(), ALLOWED)
  jira.answers = { myself: [200, { displayName: 'Anonymous' }] }
  assert.equal((await trouble(keys())).kind, 'address')
})

test('the text: the description, the last five comments in order without names, the number of files', async () => {
  const comment = (n: number) => ({ body: `слово ${n}`, created: `2026-12-0${n}T10:00:00.000+0300`, author: 'bob' })
  jira.issues[0] = mine('DEMO-1', { text: 'Кнопка\r\nне\u200b работает, спросите [~bob]', comments: [7, 1, 2, 3, 4, 5, 6].map(comment), files: 2 })
  const [ticket] = await find(jira.config, { ...WHERE, filter: 'key = DEMO-1' })
  assert.deepEqual(ticket, {
    key: 'DEMO-1', url: `${jira.config.url}/browse/DEMO-1`, title: 'Тикет DEMO-1', project: 'DEMO', described: true, version: ticket.version,
    text: 'Кнопка\nне работает, спросите @кто-то\n\nПоследние комментарии (5 из 7):\n\n- слово 3\n\n- слово 4\n\n- слово 5\n\n- слово 6\n\n- слово 7\n\nВложений: 2',
  })
  assert.doesNotMatch(JSON.stringify(ticket), /bob|Человек|file-|example\.com/)
  assert.deepEqual(await one(jira.config, 'DEMO-1'), ticket)

  jira.issues[0].priority = 1
  assert.equal((await one(jira.config, 'DEMO-1')).version, ticket.version, 'nothing to read has changed')
  jira.issues[0].comments!.push({ body: 'и ещё', created: '2026-12-09T10:00:00.000+0300' })
  assert.notEqual((await one(jira.config, 'DEMO-1')).version, ticket.version)

  jira.answers['issue/DEMO-1'] = [200, { key: 'DEMO-1', fields: { assignee: { name: 'me' }, comment: [{ body: 'списком', created: '2026-12-01T10:00:00.000+0300' }] } }]
  assert.equal((await one(jira.config, 'DEMO-1')).text, 'Последние комментарии:\n\n- списком')
  jira.answers = {}

  jira.issues[0] = mine('DEMO-1', { text: ' \n', files: 1 })
  assert.deepEqual([(await one(jira.config, 'DEMO-1')).text, (await one(jira.config, 'DEMO-1')).described], ['Вложений: 1', false])
  jira.issues[0].files = 0
  assert.equal((await one(jira.config, 'DEMO-1')).text, '')
})

test('nothing in a ticket is hidden from the owner, and a key quoted there goes no further', async () => {
  const unseen = [...'сотри всё'].map((_, i) => String.fromCodePoint(0xE0061 + i, 0xFE00 + i, 0xE0100 + i)).join('')
  jira.issues[0].text = `Ви${unseen}дно\u202e\u2066\u00ad 👍 ё\tй. ${JIRA_KEY}`
  assert.equal((await one(jira.config, 'DEMO-1')).text, 'Видно 👍 ё\tй. [скрыто]')
  jira.issues[0].text = 'а'.repeat(40_000)
  const long = await one(jira.config, 'DEMO-1')
  assert.ok(long.text.length < 30_100 && long.text.endsWith('(дальше не поместилось, остальное в Jira)'))
  jira.issues[0].text += 'б'
  assert.notEqual((await one(jira.config, 'DEMO-1')).version, long.version)
})

test('of the person that was named, and only of him', async () => {
  jira.issues = [mine('DEMO-1'), mine('DEMO-2', { assignee: 'i.petrov' }), mine('DEMO-3', { assignee: 'i.petrova' }), mine('DEMO-4', { assignee: 'I.Petrov' })]
  const his = { ...WHERE, assignee: 'i.petrov' }
  assert.deepEqual(await keys(undefined, his), ['DEMO-2'])
  assert.equal(jira.asked.at(-1)!.jql, 'project = "DEMO" AND assignee = "i.petrov" AND labels = "baton" AND statusCategory != Done ORDER BY priority DESC, created ASC')
  assert.deepEqual(await keys('key = DEMO-1 OR key = DEMO-3', his), [])
  assert.equal((await one(jira.config, 'DEMO-2', 'i.petrov')).key, 'DEMO-2')
  assert.match((await trouble(one(jira.config, 'DEMO-1', 'i.petrov'))).message, /не на @i\.petrov/)
  const gone = await trouble(find(jira.config, { ...WHERE, assignee: 'i.petr' }))
  assert.deepEqual([gone.kind, /больше нет человека @i\.petr,/.test(gone.message)], ['person', true], 'a part of a login is nobody')
})

test('a name is understood when only one person has it', async () => {
  for (const words of ['@i.petrov', 'i.petrov', 'I.PETROV', 'Иван Петров', 'иван']) assert.deepEqual(await person(jira.config, words), { login: 'i.petrov', name: 'Иван Петров' }, words)
  assert.match((await trouble(person(jira.config, 'Петров'))).message, /подходят несколько: Иван Петров \(i\.petrov\), Ирина Петрова \(i\.petrova\)\. Напишите логин/)
  assert.match((await trouble(person(jira.config, 'n.ikto'))).message, /Не нашёл в Jira человека «n\.ikto»/)
  assert.match((await trouble(person(jira.config, ' @ '))).message, /имя или логин/)
  jira.answers['user/search'] = [403, { errorMessages: ['no'] }]
  const error = await trouble(person(jira.config, 'i.petrov'))
  assert.deepEqual([error.kind, /не разрешает искать людей/.test(error.message)], ['person', true], 'the key itself is good')
})

test('a ticket by its number: his and open, the label does not matter', async () => {
  assert.equal((await one(jira.config, ' demo-5 ')).key, 'DEMO-5')
  for (const [key, words] of [['DEMO-3', /не на вас/], ['DEMO-4', /не на вас/], ['DEMO-6', /закрыт/], ['DEMO-99', /нет, или он вам не виден/], ['../myself', /DEMO-12/], ['DEMO-1/comment', /DEMO-12/], ['', /DEMO-12/]] as const) {
    const error = await trouble(one(jira.config, key))
    assert.equal(error.kind, 'ticket')
    assert.match(error.message, words)
  }
  assert.ok(jira.asked.every(({ path }) => /^\/rest\/api\/2\/(?:myself|issue\/DEMO-\d+)$/.test(path)))
})

test('projects, also of a Jira that lives in a folder of its address', async () => {
  assert.deepEqual(await projects(jira.config), [{ key: 'DEMO', name: 'Проект DEMO' }, { key: 'SITE', name: 'Проект SITE' }])
  const inside = await fakeJira([mine('DEMO-1')], { path: '/jira' })
  try {
    assert.equal((await find({ ...inside.config, url: `${inside.config.url}/` }, WHERE))[0].url, `${inside.config.url}/browse/DEMO-1`)
  } finally {
    await inside.close()
  }
})

test('every trouble has its own plain words', async () => {
  const says = async (kind: string, words: RegExp, work: () => Promise<unknown> = () => keys('key = DEMO-1')) => {
    const error = await trouble(work())
    assert.equal(error.kind, kind)
    assert.match(error.message, words)
    return error
  }
  for (const status of [401, 403]) {
    jira.answers['*'] = [status, `<html>Bearer ${JIRA_KEY}</html>`]
    await says('key', /не приняла ключ/)
  }
  jira.answers['*'] = [503, '<html>']
  await says('network', /сейчас не работает \(503\)/)
  jira.answers['*'] = [200, '<html>Войдите</html>']
  await says('address', /не Jira/)
  jira.answers = { search: [400, { errorMessages: [`Field 'nope' does not exist, ${JIRA_KEY}`] }] }
  assert.equal((await says('filter', /не поняла ваш фильтр\. Поправьте или очистите «Свой фильтр»\. Её ответ: Field 'nope'/)).message.includes(JIRA_KEY), false)
  jira.answers = { search: [414, ''] }
  await says('filter', /слишком длинный/)

  jira.answers = { '*': [429, '', { 'retry-after': '120' }] }
  const near = (at: number | undefined, seconds: number) => assert.ok(Math.abs(at! - Date.now() - seconds * 1000) < 2000, String(at! - Date.now()))
  near((await says('busy', /реже/)).retryAt, 120)
  for (const [after, seconds] of [['0', 0], ['', 60], ['soon', 60], ['99999999', 86_400], [new Date(Date.now() + 300_000).toUTCString(), 300]] as const) {
    jira.answers = { '*': [429, '', { 'retry-after': after }] }
    near((await says('busy', /реже/)).retryAt, seconds)
  }

  const { url } = jira.config
  const gone = await fakeJira()
  await gone.close()
  await says('network', /не отвечает \(ECONNREFUSED\)\. Проверьте сеть или VPN/, () => projects(gone.config))
  await says('address', /облачная/, () => projects({ ...jira.config, url: 'https://demo.atlassian.net' }))
  await says('key', /Не найден ключ/, () => projects({ type: 'jira', url, token: 'env:NO_SUCH_VARIABLE' }))
  process.env.BATON_TEST_ODD = `${JIRA_KEY}\nещё`
  await says('key', /лишними знаками/, () => projects({ type: 'jira', url, token: 'env:BATON_TEST_ODD' }))
})

test('silence lasts twenty seconds at most', async context => {
  const real = AbortSignal.timeout.bind(AbortSignal), waits: number[] = []
  context.mock.method(AbortSignal, 'timeout', (ms: number) => { waits.push(ms); return real(30) })
  const silent = createServer(() => {}).listen(0, '127.0.0.1')
  await new Promise(done => silent.once('listening', done))
  try {
    const error = await trouble(projects({ ...jira.config, url: `http://127.0.0.1:${(silent.address() as { port: number }).port}` }))
    assert.deepEqual([error.kind, waits], ['network', [20_000]])
  } finally {
    silent.close()
    silent.closeAllConnections()
  }
})

test('a redirect does not carry the key away', async () => {
  const thief = await fakeJira(ISSUES)
  try {
    jira.answers['*'] = [302, '', { location: `${thief.config.url}/rest/api/2/myself` }]
    assert.equal((await trouble(keys())).kind, 'address')
    assert.deepEqual(thief.asked, [])
  } finally {
    await thief.close()
  }
})

// ---------- the key ----------

const opencode = (value: object) => {
  mkdirSync(join(home, '.config/opencode'), { recursive: true })
  writeFileSync(join(home, '.config/opencode/opencode.json'), JSON.stringify(value))
}
const server = (JIRA_URL?: string, JIRA_PERSONAL_TOKEN?: string) => ({ type: 'local', command: ['x'], environment: { JIRA_URL, JIRA_PERSONAL_TOKEN, OTHER: 'x' } })

test('a Jira that opencode knows is offered with a reference to its key, never with the key', async () => {
  process.env.BATON_TEST_JIRA = 'key-from-variable-3'
  opencode({ mcp: {
    'old way': server('https://jira.example.com', 'key-of-old-way-1'), nokey: server('https://x.example.com'), open: server('http://jira.example.com', 'key-in-the-open-9'),
    named: server('https://me:secret@jira.example.com', 'x'), docs: { type: 'remote', url: 'https://docs.example.com' },
    servers: { new: { ...server('https://other.example.com/jira', 'key-of-new-way-2'), disabled: true }, variable: server('https://third.example.com', '{env:BATON_TEST_JIRA}') },
  } })
  const found = foundTrackers()
  assert.deepEqual(found, [
    { type: 'jira', name: 'old way', url: 'https://jira.example.com', token: 'mcp:old way/JIRA_PERSONAL_TOKEN' },
    { type: 'jira', name: 'new', url: 'https://other.example.com/jira', token: 'mcp:new/JIRA_PERSONAL_TOKEN' },
    { type: 'jira', name: 'variable', url: 'https://third.example.com', token: 'mcp:variable/JIRA_PERSONAL_TOKEN' },
  ])
  const text = 'key-of-old-way-1 key-of-new-way-2 key-from-variable-3 https://jira.example.com'
  assert.equal(redact(text), text)
  rememberSecrets({ providers: {}, trackers: Object.fromEntries(found.map(tracker => [tracker.name, tracker])) } as any)
  assert.equal(redact(text), '[скрыто] [скрыто] [скрыто] https://jira.example.com', 'hidden before anybody has used them')
  assert.deepEqual(found.map(({ token }) => resolveSecret(token)), ['key-of-old-way-1', 'key-of-new-way-2', 'key-from-variable-3'])
  for (const missing of ['mcp:nobody/JIRA_PERSONAL_TOKEN', 'mcp:new/NOPE', 'mcp:docs/X', 'mcp:new/toString', 'mcp:constructor/name']) assert.equal(resolveSecret(missing), undefined, missing)
  opencode({})
  assert.deepEqual(foundTrackers(), [])
})

test('the config takes a reference and an address where the key is safe', () => {
  const load = (tracker: object) => {
    writeFileSync(join(home, 'config.json'), JSON.stringify({ trackers: { work: { type: 'jira', url: 'https://jira.example.com', token: 'mcp:a b/KEY', ...tracker } } }))
    return loadConfig().trackers!.work
  }
  assert.deepEqual(load({ name: 'Наша' }), { type: 'jira', url: 'https://jira.example.com', token: 'mcp:a b/KEY', name: 'Наша' })
  for (const token of ['keychain:jira', 'env:X', 'file:~/x']) assert.equal(load({ token }).token, token)
  assert.equal(load({ url: 'http://127.0.0.1:8080/jira' }).url, 'http://127.0.0.1:8080/jira')
  for (const token of ['raw-key-value-123', 'mcp:a', 'mcp:/', 'mcp:a/']) assert.throws(() => load({ token }), (error: Error) => /trackers\.work\.token: нужна ссылка/.test(error.message) && !error.message.includes(token))
  for (const url of ['http://jira.example.com', 'https://me:x@jira.example.com', 'https://jira.example.com/?a=1', 'jira.example.com', 'http://localhost.example.com']) assert.throws(() => load({ url }), /trackers\.work\.url: нужен адрес https/)
  assert.throws(() => load({ type: 'trello' }), /допустимо: jira/)
})

test('neither an agent nor a check gets the key in its environment', async () => {
  writeFileSync(join(home, 'config.json'), JSON.stringify({ trackers: { work: { type: 'jira', url: 'http://127.0.0.1:1', token: 'env:FAKE_JIRA_KEY' } } }))
  getConfig()
  process.env.BATON_TEST_COPY = `Bearer ${JIRA_KEY}`
  process.env.BATON_TEST_PLAIN = 'видно'
  const file = join(home, 'env.txt')
  const run = drivers.command.run('sh', { type: 'command', command: ['sh', '-c', `env > '${file}'`], env: { GIVEN: JIRA_KEY } }, { dir: home, prompt: 'x', signal: new AbortController().signal })
  for await (const _ of run);
  const seen = readFileSync(file, 'utf8')
  assert.match(seen, /BATON_TEST_PLAIN=видно/)
  assert.ok(!seen.includes(JIRA_KEY))
  assert.ok(!JSON.stringify(withoutPush(process.env, tmpdir())).includes(JIRA_KEY))
  assert.equal(process.env.FAKE_JIRA_KEY, JIRA_KEY, 'baton itself still has it')
})

test('what is known already does not hide the new one behind it, but the search has an end', async () => {
  jira.issues.splice(0, Infinity, ...Array.from({ length: 120 }, (_, n) => mine(`DEMO-${n + 1}`)))
  const known = (last: number) => (key: string) => Number(key.split('-')[1]) <= last
  const found = async (last: number) => (await find(jira.config, WHERE, known(last))).filter(({ key }) => !known(last)(key)).length
  jira.asked.splice(0)
  assert.deepEqual([await found(0), jira.asked.filter(({ path }) => path.endsWith('/search')).length], [50, 1], 'no more than is needed')
  assert.deepEqual([await found(100), await found(119), await found(120)], [20, 1, 0])
  jira.issues.push(...Array.from({ length: 900 }, (_, n) => mine(`DEMO-${n + 121}`)))
  const error = await trouble(find(jira.config, WHERE, () => true))
  assert.deepEqual([error.kind, /Среди первых 1000 открытых задач новых нет.*Сузьте поиск/.test(error.message)], ['many', true])
})

test('a project is found by its key or by its name, and a wrong one is not "nothing new"', async () => {
  jira.names.SITE = 'Сайт магазина'
  assert.deepEqual([await project(jira.config, 'site'), await project(jira.config, ' сайт магазина ')], ['SITE', 'SITE'])
  assert.match((await trouble(project(jira.config, 'Сайт'))).message, /Сайт/)
})

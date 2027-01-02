import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { after, before, test } from 'node:test'
import { start } from '../src/server.ts'
import type { Server } from '../src/server.ts'
import type { OfficeView } from '../src/office.ts'
import { folderName } from '../src/external.ts'
import type { Outside } from '../src/external.ts'
import { topicIn, topicOf } from '../src/reach.ts'
import { sessionName } from '../web/marshal-agents.ts'
import { missed } from '../web/marshal-chat.ts'
import { begun } from '../web/marshal-call.ts'
import { hits } from '../web/marshal-find.ts'
import type { Host } from '../web/marshal-parts.ts'
import { company } from './company.ts'
import type { Company } from './company.ts'

// The whole daemon and the page of the marshal over HTTP. The AI is a shell command.

const home = process.env.HOME = process.env.BATON_HOME = realpathSync(mkdtempSync(join(tmpdir(), 'baton-office-')))
process.env.BATON_BIN_OPENCODE = '/usr/bin/false'
const site = join(home, 'site')
mkdirSync(site)
let server: Server, co: Company, page = ''

const main = () => readFileSync(join(home, 'token'), 'utf8')
async function call(method: string, path: string, body?: object, token = page): Promise<{ status: number, body: any }> {
  const response = await fetch(`http://127.0.0.1:${server.port}${path}`, { method, headers: { ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) })
  const text = await response.text()
  return { status: response.status, body: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text }
}
before(async () => {
  co = await company()
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    agents: { sh: { type: 'command', name: 'Эхо', command: ['sh', '-c', `[ -f '${home}/say' ] && cat '${home}/say' && rm '${home}/say' || echo "На связи"`] } }, teams: { default: ['sh'] }, crews: { site: { name: 'Сайт', project: site } },
  }))
  server = await start({ port: 0 })
  const { body: { url } } = await call('POST', '/api/ui', {}, main())
  assert.match(url, /\/ui#/)
  page = (await call('POST', '/ui/login', { code: url.split('#')[1] }, '')).body.token
})
after(async () => { await server.close(); await co.close(); rmSync(home, { recursive: true, force: true }) })

test('only the page gives orders: an agent with the main token may not press the buttons of the owner', async () => {
  assert.equal((await call('GET', '/api/office')).status, 200)
  for (const [method, path] of [['GET', 'office'], ['POST', 'marshal'], ['POST', 'out/x'], ['POST', 'secrets'], ['GET', 'outside/x'], ['POST', 'services'], ['POST', 'runs/x']]) {
    const { status } = await call(method, `/api/${path}`, method === 'POST' ? {} : undefined, main())
    assert.ok(status === 403 || status === 404, `${path}: ${status}`)
  }
  const html = await fetch(`http://127.0.0.1:${server.port}/ui/marshal`)
  assert.match(html.headers.get('content-security-policy')!, /default-src 'self'/)
})

test('a word to the marshal comes back with an answer', async () => {
  assert.equal((await call('POST', '/api/marshal', { text: 'ты тут?' })).status, 200)
  for (let i = 0; ; i++) {
    const { words, ai } = (await call('GET', '/api/office')).body
    if (!words.at(-1).thinking) {
      assert.deepEqual([words.length, words[1].text, words[1].error, ai.name], [2, 'На связи', undefined, 'Эхо'])
      break
    }
    assert.ok(i < 200)
    await new Promise(done => setTimeout(done, 20))
  }
  await call('DELETE', '/api/marshal')
  assert.deepEqual((await call('GET', '/api/office')).body.words, [])
})

test('the marshal makes a team for the folder the owner has named', async () => {
  mkdirSync(join(home, 'pay'))
  writeFileSync(join(home, 'say'), 'Собираю.\n```marshal\n[{"do":"project","folder":"~/pay","name":"Платежи","duty":"оплата заказов"}]\n```\n')
  await call('POST', '/api/marshal', { text: 'возьми проект ~/pay' })
  for (let i = 0; ; i++) {
    const { words, crews } = (await call('GET', '/api/office')).body
    if (!words.at(-1).thinking) {
      assert.match(words.at(-1).deeds[0].said, /^команда «Платежи» собрана/)
      assert.deepEqual(crews.map(({ name }: any) => name), ['Сайт', 'Платежи'])
      break
    }
    assert.ok(i < 200)
    await new Promise(done => setTimeout(done, 20))
  }
  await call('DELETE', '/api/marshal')
})

test('services are connected with a key that goes to the safe and is never shown', async () => {
  const wrong = await call('POST', '/api/services', { type: 'gitlab', url: co.url, token: 'wrong' })
  assert.match(JSON.stringify(wrong.body), /не принял ключ/)
  assert.deepEqual((await call('GET', '/api/office')).body.secrets, [], 'a key that does not fit is not kept')
  for (const body of [{ type: 'gitlab' }, { type: 'rocketchat', user: 'u1' }, { type: 'jira' }]) {
    const { status, body: answer } = await call('POST', '/api/services', { ...body, url: co.url, token: `key-of-${body.type}-0123456789` })
    assert.equal(status, 200, JSON.stringify(answer))
  }
  const office = await call('GET', '/api/office')
  assert.deepEqual(office.body.services.map(({ type, me }: any) => [type, me]), [['gitlab', 'me'], ['rocketchat', 'me']])
  assert.equal(office.body.trackers.length, 1)
  assert.doesNotMatch(JSON.stringify(office.body), /key-of-|vault:/)
  const [secret] = office.body.secrets
  assert.match((await call('DELETE', `/api/secrets/${secret.id}`)).body.error?.message ?? '', /Этим ключом пользуется/)
  const flow = await call('POST', '/api/flows', { template: 'prod', crew: 'site', tracker: office.body.trackers[0].id, gitlab: office.body.services[0].id })
  assert.equal(flow.status, 200, JSON.stringify(flow.body))
  assert.match(JSON.stringify((await call('DELETE', `/api/services/${office.body.services[0].id}`)).body), /использует процесс/)
  // A key runs out while the flow needs the service: a new one goes in its place.
  const [{ id: gitlab }] = office.body.services
  assert.match(JSON.stringify((await call('POST', `/api/services/${gitlab}/key`, { token: 'wrong' })).body), /не принял ключ/)
  assert.equal((await call('GET', '/api/office')).body.secrets.length, 3, 'a key that does not fit is not kept')
  assert.equal((await call('POST', `/api/services/${gitlab}/key`, { token: 'newer-key-of-gitlab-0123' })).status, 200)
  const renewed = (await call('GET', '/api/office')).body
  assert.deepEqual([renewed.secrets.length, renewed.passes[gitlab]], [3, { until: Date.parse('2030-03-12') }])
  assert.ok(co.keys.includes('newer-key-of-gitlab-0123'))
  await call('DELETE', `/api/flows/${flow.body.id}`)
  for (const { id } of [...office.body.services, ...office.body.trackers]) assert.equal((await call('DELETE', `/api/services/${id}`)).status, 200)
  const empty = (await call('GET', '/api/office')).body
  assert.deepEqual([empty.services, empty.trackers, empty.secrets], [[], [], []], 'the keys go with the services')
})

test('a Service Desk takes the address and the key of the Jira, and tells what may be asked of it', async () => {
  await call('POST', '/api/services', { type: 'jira', url: co.url, token: 'key-of-jira-0123456789' })
  const desk = (await call('POST', '/api/services', { type: 'desk' })).body, { trackers, secrets } = (await call('GET', '/api/office')).body
  assert.equal(secrets.length, 1, 'one key for both')
  const { desks } = (await call('GET', `/api/services/${desk.id}/desks`)).body
  assert.deepEqual(desks, [{ desk: '4', request: '17', name: 'IT: Доступ' }])
  const flow = (await call('POST', '/api/flows', { name: 'Доступы', crew: 'site', steps: [{ type: 'work' }, { type: 'request', text: 'Дайте доступ' }] })).body
  const lacks = async () => (await call('GET', '/api/office')).body.lacks[flow.id].map(({ text }: any) => text)
  assert.deepEqual(await lacks(), ['У Service Desk не выбран вид обращения'])
  await call('PATCH', `/api/services/${desk.id}`, desks[0])
  assert.deepEqual(await lacks(), [])
  const { checks } = (await call('POST', `/api/flows/${flow.id}/check`, {})).body
  assert.deepEqual(checks.map(({ state, text }: any) => [state, text]), [['good', 'Команде есть кому работать'], ['good', 'Service Desk принимает такие обращения']])
  assert.deepEqual((await call('GET', `/api/flows/${flow.id}/hints`)).body, { envs: [], statuses: [], people: [] }, 'who is not connected gives nothing')
  await call('DELETE', `/api/services/${trackers[0].id}`)
  assert.equal((await call('GET', '/api/office')).body.secrets.length, 1, 'the key is still of use')
  await call('DELETE', `/api/services/${desk.id}`)
  assert.equal((await call('GET', '/api/office')).body.secrets.length, 0)
  await call('DELETE', `/api/flows/${flow.id}`)
})

test('a session that has ended with a question waits for the owner', async () => {
  const talk = (id: string, said: string, ago: number, more: object[] = []) => {
    const base = join(home, '.claude/projects', site.replace(/[^a-zA-Z0-9]/g, '-')), at = Date.now() - ago
    mkdirSync(base, { recursive: true })
    const row = (role: string, content: unknown, n: number) => ({ type: role, sessionId: id, cwd: site, timestamp: new Date(at + n).toISOString(), uuid: `${id}-${n}`, message: { role, content, ...(role === 'assistant' && { stop_reason: 'end_turn' }) } })
    writeFileSync(join(base, `${id}.jsonl`), [row('user', 'почисти диск', 1), row('assistant', [{ type: 'text', text: said }], 2), ...more].map(line => `${JSON.stringify(line)}\n`).join(''))
    utimesSync(join(base, `${id}.jsonl`), at / 1000, at / 1000)
  }
  talk('asks0001', 'Нашёл 20 ГБ. Что это? Старые копии.\n\nНичего не трогал. **Удалить копии за декабрь?**', 600_000)
  talk('ends0002', 'Почему так вышло? Диск был забит.\n\nУдалил, места хватает.', 600_000)
  talk('past0003', 'Удалить?', 2 * 86400_000)
  const asked = async () => Object.fromEntries((await call('GET', '/api/office')).body.sessions.map(({ id, asks }: any) => [id.split(':')[1], asks]))
  let found: Record<string, string | undefined> = {}
  for (let i = 0; i < 60 && !('asks0001' in found); i++) { found = await asked(); await new Promise(done => setTimeout(done, 100)) }
  assert.deepEqual([found.asks0001, found.ends0002, found.past0003], ['Удалить копии за декабрь?', undefined, undefined])
  const { title, topic } = (await call('GET', '/api/office')).body.sessions.find(({ id }: any) => id === 'Claude Code:ends0002')
  assert.deepEqual([title, topic], ['', 'почисти диск'], 'without a name it is called by what was asked')
  talk('long0004', 'Готово', 0, Array.from({ length: 300 }, (_, n) => ({ type: 'user', sessionId: 'long0004', cwd: site, timestamp: new Date().toISOString(), uuid: `l${n}`, message: { role: 'user', content: 'да, делай' } })))
  assert.equal(topicOf('Claude Code:long0004'), 'почисти диск', 'a word from the middle of the talk is no name')
  assert.equal(sessionName({ id: 'Claude Code:ends0002', title, topic, project: 'site' } as Outside), 'почисти диск')
})

test('a folder whose name says nothing is not named', () => {
  assert.deepEqual(['scratch-2026-12-31-885634', basename(homedir()), 'scratches', 'shop'].map(folderName), ['', '', 'scratches', 'shop'])
})

test('the first request becomes a name without its preface', () => {
  const name = (text: string) => topicIn([{ kind: 'text', text: 'привет' }, { kind: 'user', text }, { kind: 'user', text: 'и ещё' }])
  assert.equal(name('Ты — аналитик. Задача: собрать цены на хостинг.\nСсылки обязательны'), 'собрать цены на хостинг.')
  assert.equal(name('You are a reviewer.\nFind what breaks'), 'Find what breaks')
  assert.equal(name('Ты где?'), 'Ты где?')
  assert.equal(name('Тысяча мелочей: разбери'), 'Тысяча мелочей: разбери')
  assert.equal(topicIn([{ kind: 'text', text: 'привет' }]), undefined)
})

test('only what has begun to wait since the last look is called about', () => {
  const ask = (id: string, about: string) => ({ id, title: id, about, at: 0, body: () => [] }), one = ask('run-1', 'Открыть MR'), two = ask('run-2', 'Взять в работу?')
  const first = begun(undefined, [one])
  assert.deepEqual(first.fresh, [], 'what waited before the page was opened is seen on it')
  const second = begun(first.known, [one, two])
  assert.deepEqual(second.fresh, [two])
  assert.deepEqual(begun(second.known, [ask('run-1', 'Комментарий'), two]).fresh.map(({ about }) => about), ['Комментарий'], 'the same work waits for another thing')
  assert.deepEqual(begun(begun(second.known, [two]).known, [one, two]).fresh, [one], 'it has come back')
})

test('one field finds works, teams, sessions and pages, and what is nowhere becomes a question', () => {
  const office = { crews: [{ id: 'shop', name: 'Лавка', folder: 'shop' }], flows: [{ id: 'f', name: 'До прода' }], sessions: [{ id: 'Codex:1', parent: null, source: 'Codex', project: 'api', title: 'Оплата картой' }, { id: 'Codex:2', parent: 'Codex:1', title: 'Оплата: помощник' }],
    runs: [{ id: 'r', flow: 'f', state: 'queued', at: 0, steps: [], by: {}, ticket: { key: 'PAY-1', title: 'Оплата дважды' } }],
    ended: [{ id: 't1', title: 'Списал дважды', crew: 'shop', state: 'failed', note: 'деньги ушли', at: 0 }, { id: 't2', title: 'Возврат клиента', crew: 'ghost', state: 'stopped', at: 0 }] } as unknown as OfficeView
  const all = (text: string) => hits({ office } as Host, text, [['flows', 'Процессы'], ['keys', 'Ключи']])
  const find = (text: string) => all(text).map(({ kind, title }) => [kind, title])
  assert.deepEqual(find('оплат'), [['Сессия', 'Оплата картой'], ['Работа', 'PAY-1 Оплата дважды'], ['Спросить Маршала', 'оплат']])
  assert.deepEqual(find('pay-1')[0], ['Работа', 'PAY-1 Оплата дважды'])
  assert.deepEqual(find('codex api'), [['Сессия', 'Оплата картой'], ['Спросить Маршала', 'codex api']])
  assert.deepEqual(find('как дела?'), [['Спросить Маршала', 'как дела?']])
  assert.deepEqual(find(''), [['Работа', 'PAY-1 Оплата дважды'], ['Раздел', 'Процессы'], ['Раздел', 'Ключи']])
  assert.deepEqual(find('дважды'), [['Работа', 'PAY-1 Оплата дважды'], ['Сделано', 'Списал дважды'], ['Спросить Маршала', 'дважды']])
  assert.deepEqual(find('возврат'), [['Сделано', 'Возврат клиента'], ['Спросить Маршала', 'возврат']])
  assert.deepEqual(all('дважды').map(({ note }) => note)[1], 'Лавка · не получилось')
  assert.deepEqual(all('возврат').map(({ note }) => note)[0], 'остановлена')
})

test('what went on while the owner was away: what has ended or broken, newest first', () => {
  const log = (at: number, text: string, tone?: string) => ({ at, text, tone })
  const office = { crews: [{ id: 'shop', name: 'Лавка' }], ended: [{ id: 't1', title: 'Давняя', crew: 'shop', state: 'done', at: 5 }, { id: 't2', title: 'Сборка', crew: 'shop', state: 'failed', note: 'упала', at: 20 }],
    runs: [{ id: 'r1', state: 'done', ticket: { key: 'A-1', title: 'Оплата' }, log: [log(12, 'Ревью: слит', 'good'), log(30, 'Готово', 'good')] }, { id: 'r2', state: 'you', ticket: { title: 'Чеки' }, log: [log(22, 'Сделать: готово', 'good'), log(25, 'нужно ваше «да»', 'you')] }] } as unknown as OfficeView
  assert.deepEqual(missed({ office, away: 10 }).map(({ state, sign, title, note, kind, id }) => [state, sign, title, note, kind, id]), [['done', 'A-1', 'Оплата', 'Готово', 'run', 'r1'], ['bad', 'Лавка', 'Сборка', 'упала', 'work', 't2']])
  assert.deepEqual(missed({ office }), [])
})

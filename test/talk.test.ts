import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openStore } from '../src/store.ts'
import type { Said, TraceRow } from '../src/store.ts'
import { helperRows, rowOf, talkOf } from '../src/talk.ts'
import type { JournalEntry, Task } from '../src/types.ts'

process.env.BATON_HOME = mkdtempSync(join(tmpdir(), 'baton-talk-'))

const answer = (value: object) => `Посмотрел проект.\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\nBATON: DONE`

function setup() {
  const store = openStore(':memory:'), live: Said[] = []
  store.on('journal', (task, { id, kind, ...entry }) => { if (kind !== 'tool_end') live.push({ from: 'journal', task, id: id!, kind, ...entry }) })
  store.on('trace', row => live.push({ from: 'trace', ...row }))
  const task = (id: string, patch: Partial<Task> = {}): Task => store.createTask({
    id, title: id, dir: '/w', project: '/w', prompt: '', team: 'default', crew: 'c', state: 'done', createdAt: 0, updatedAt: 0, ...patch,
  })
  const say = (id: string, at: number, kind: JournalEntry['kind'], text: string, agent = 'opus', leg = 1) => store.addJournal(id, { at, leg, agent, kind, text })
  const trace = (id: string, at: number, kind: TraceRow['kind'], text: string, helper?: string) => store.addTrace({ task: id, at, leg: 1, kind, text, ...(helper && { helper }) })
  const rows = (limit = 100, before?: number) => talkOf(store, store.getTask('root')!, limit, before).rows
  const short = () => rows().map(({ who, to, kind, text }) => [to ? `${who.name} → ${to.name}` : who.name, kind, text])
  return { store, live, task, say, trace, rows, short }
}

test('the conversation of a crew reads like one: who, to whom, in plain words', () => {
  const { store, live, task, say, trace, rows, short } = setup()
  task('root', { state: 'running', prompt: 'Добавь скидки', check: 't' })
  task('p', { parent: 'root', step: 'plan', role: 'lead', who: 'Ведущий', answer: answer({ steps: [{ title: 'Корзина', text: 'x' }], done: ['ок'] }) })
  task('b', { parent: 'root', step: 'build', role: 'builder', who: 'Корзина', state: 'running', answer: 'Готово.' })
  store.updateLeg(store.startLeg({ task: 'p', agent: 'opus', startedAt: 10 }), { endedAt: 15 })
  say('p', 11, 'tool', 'read: README.md')
  say('p', 12, 'text', store.getTask('p')!.answer!)
  say('p', 13, 'text', '```json\n{"steps": []}\n```\nBATON: DONE')
  const leg = store.startLeg({ task: 'b', agent: 'opus', startedAt: 20 })
  trace('b', 21, 'thinks', '**Скидка** считается до доставки')
  trace('b', 22, 'thinks', '')
  store.putHelper('b', leg, { id: 'h', name: 'Поиск мест', asked: 'Найди, где считается сумма', state: 'done', since: 23, ended: 26, result: 'В `total.ts`' })
  store.putHelper('b', leg, { id: 'k', parent: 'h', name: 'Чтение', state: 'lost', since: 24, ended: 27 })
  trace('b', 25, 'does', 'grep: сумма', 'h')
  trace('b', 25, 'does', 'правит total.ts', 'h')
  say('b', 28, 'tool_end', 'секретный вывод')
  say('b', 29, 'tool', 'bash: rm -rf /tmp/x')
  say('root', 30, 'user', 'И для старых заказов', 'user')
  say('b', 30, 'user', 'И для старых заказов', 'user')
  say('b', 31, 'text', 'Правила готовы.\nИТОГ: Скидка видна в корзине\nBATON: DONE')
  store.updateLeg(leg, { endedAt: 32 })
  say('b', 40, 'note', 'Проверка «t» не прошла: код 1', 'baton')
  store.updateTask('root', { checks: [{ at: 40, step: 'b', leg, ok: false, output: 'код 1\nупал тест' }, { at: 50, step: 'b', ok: true }] })
  assert.deepEqual(short(), [
    ['Вы', 'owner', 'Добавь скидки'],
    ['Ведущий', 'does', 'читает README.md'],
    ['Ведущий', 'says', 'Посмотрел проект.'],
    ['Ведущий → Корзина', 'pass', 'План: 1 часть'],
    ['Корзина', 'thinks', 'Скидка считается до доставки'],
    ['Корзина → Поиск мест', 'asks', 'Найди, где считается сумма'],
    ['Поиск мест → Чтение', 'does', 'Зовёт на помощь'],
    ['Поиск мест', 'does', 'читает проект'],
    ['Поиск мест', 'does', 'правит total.ts'],
    ['Поиск мест → Корзина', 'answers', 'В total.ts'],
    ['Чтение → Поиск мест', 'answers', 'Не дождались'],
    ['Корзина', 'does', 'выполняет команду'],
    ['Вы', 'owner', 'И для старых заказов'],
    ['Корзина', 'says', 'Правила готовы. Скидка видна в корзине'],
    ['Корзина → Проверка', 'pass', 'Работа готова'],
    ['Проверка → Корзина', 'back', 'Проверка не прошла'],
    ['Корзина → Проверка', 'pass', 'Работа готова'],
    ['Проверка', 'says', 'Всё прошло'],
  ])
  const all = rows(), keys = all.map(({ key }) => key)
  assert.equal(new Set(keys).size, keys.length, 'every row has a key of its own')
  assert.deepEqual([all[4].who, all[4].step, all[7].who], [{ id: 'builder:b', name: 'Корзина' }, 'b', { id: 'builder:b', helper: 'h', name: 'Поиск мест' }])
  // The stream and the history say the same.
  for (const said of live) {
    const row = rowOf(store, said)
    assert.deepEqual(row, all.find(({ key }) => key === `${said.from === 'journal' ? 'j' : 't'}${said.id}`))
  }
  assert.deepEqual(helperRows(store, 'b', store.helpers('b')[0]), all.filter(({ key }) => key.endsWith(':b:h')))
  assert.deepEqual(talkOf(store, store.getTask('b')!, 100).rows, all, 'a step means its whole task')
})

test('pages of the history join without a gap and without a repeat', () => {
  const { store, task, say, rows } = setup()
  task('root', { prompt: 'Просьба', createdAt: 1 })
  task('b', { parent: 'root', step: 'build', role: 'builder', who: 'Мастер' })
  // Most of the journal is not for people, and some rows are of one moment.
  for (let i = 0; i < 200; i++) say('b', 10 + Math.floor(i / 3), i % 4 ? 'tool_end' : i % 8 ? 'text' : 'user', `строка ${i}`)
  const whole = rows(1000), seen = []
  for (let before: number | undefined, more = true; more;) {
    const page = talkOf(store, store.getTask('root')!, 7, before)
    assert.ok(page.rows.length >= 1 && page.rows.length < 12)
    seen.unshift(...page.rows)
    before = page.rows[0].at
    more = page.more === true
  }
  assert.deepEqual(seen, whole)
  assert.equal(whole[0].kind, 'owner')
})

test('questions of the lead are seen, although his answer is only for baton', () => {
  const { store, task, say, short } = setup()
  task('root', { state: 'stopped', prompt: 'Сделай', asks: 'answer' })
  const said = answer({ questions: ['Куда писать?', 'Когда?'] })
  task('p', { parent: 'root', step: 'plan', role: 'lead', who: 'Ведущий', answer: said, updatedAt: 9 })
  say('p', 5, 'note', 'Ответ не годится: нет списка done', 'baton')
  assert.deepEqual(short(), [['Вы', 'owner', 'Сделай'], ['baton', 'note', 'Ответ неполный, прошу прислать его ещё раз'], ['Ведущий → Вы', 'asks', 'Куда писать? Когда?']])
  assert.equal(store.helpers('p').length, 0)
})

test('what was said before baton stays out, a key is hidden, a long text is kept whole', () => {
  const { task, say, rows } = setup()
  task('root', { prompt: 'x', source: 'morning', title: 'Утренняя проверка' })
  task('b', { parent: 'root', step: 'build', role: 'builder', who: 'Мастер sk-abcdefgh12345678' })
  say('b', 1, 'text', 'разговор до baton', 'claude', -1)
  say('b', 2, 'text', `ключ sk-abcdefgh12345678 ${'слово '.repeat(600)}`)
  const [first, long, ...rest] = rows()
  assert.deepEqual([first.who.name, first.text, rest.length], ['baton', 'Новая задача: Утренняя проверка', 0])
  assert.deepEqual([long.text.length, long.whole!.length], [160, 2000])
  assert.doesNotMatch(JSON.stringify([first, long]), /abcdefgh/)
})

test('a task without a crew has a conversation too', () => {
  const { task, say, short } = setup()
  task('root', { crew: undefined, prompt: 'Почини' })
  say('root', 1, 'text', 'Чиню')
  say('root', 2, 'note', 'Проверка «t» не прошла: код 1', 'baton')
  assert.deepEqual(short(), [['Вы', 'owner', 'Почини'], ['Исполнитель', 'says', 'Чиню'], ['baton', 'note', 'Проверка «t» не прошла: код 1']])
})

test('when another AI goes on with a step, the talk says so, and a call of a helper is told once', () => {
  const { store, task, say, trace } = setup()
  task('root', { state: 'running' })
  task('b', { parent: 'root', step: 'build', role: 'builder', who: 'Корзина', state: 'running' })
  for (const [at, agent] of [[10, 'opus'], [20, 'opus'], [30, 'codex']] as const) store.updateLeg(store.startLeg({ task: 'b', agent, startedAt: at }), { endedAt: at + 5, outcome: 'failed' })
  say('b', 11, 'tool', 'Agent: найди сумму')
  trace('b', 12, 'does', 'subagent: прочитай', 'h')
  const notes = talkOf(store, store.getTask('root')!, 100, undefined, ({ agent }) => agent.toUpperCase()).rows.filter(({ key }) => key !== 'task')
  assert.deepEqual(notes.map(({ at, kind, text }) => [at, kind, text]), [[30, 'note', 'Корзина: вместо OPUS теперь работает CODEX']])
})

test('files read one after another are one line, and what is said between them stays', async () => {
  const { lines } = await import('../web/talk.ts')
  const row = (at: number, kind: string, text: string, name = 'Анна') => ({ key: `j${at}`, at, kind, text, who: { name } }) as any
  const told = (rows: any[]) => lines(rows).map(({ text }) => text)
  assert.deepEqual(told([row(1, 'does', 'читает проект'), row(2, 'does', 'читает a.ts'), row(3, 'does', 'читает b.ts'), row(4, 'does', 'читает a.ts'), row(5, 'says', 'Вижу'), row(6, 'does', 'читает c.ts'), row(7, 'does', 'правит c.ts')]),
    ['читает a.ts, b.ts', 'Вижу', 'читает c.ts', 'правит c.ts'])
  assert.deepEqual(told([row(1, 'does', 'читает a.ts'), row(2, 'does', 'читает b.ts', 'Борис')]), ['читает a.ts', 'читает b.ts'])
  assert.deepEqual(told(['a', 'b', 'c', 'd', 'e', 'f'].map((name, at) => row(at, 'does', `читает ${name}`))), ['читает c, d, e, f и ещё 2'])
})

test('words between crews are one row in the talk of both, and nothing else repeats them', () => {
  const { store, live, task, say, rows, short } = setup()
  writeFileSync(join(process.env.BATON_HOME!, 'config.json'), JSON.stringify({ crews: { c: { name: 'Память', project: '/w' }, d: { name: 'Сайт', project: '/w' } } }))
  task('root', { prompt: 'Сжать' }); task('b', { parent: 'root', step: 'build', role: 'builder', who: 'Мастер' }); task('other', { crew: 'd', prompt: 'Кнопка' })
  say('b', 5, 'text', 'Сделал.\n**BATON: TELL «Сайт» поле sum**\nBATON: DONE')
  const news = store.addNews({ at: 5, from: 'c', to: 'd', kind: 'tells', text: 'поле sum', task: 'root', step: 'b' })
  assert.equal(rows().find(({ key }) => key === `n${news.id}`)?.mark, 'waits')
  store.giveNews(news.id, 'other')
  say('other', 6, 'news', '«Память» сообщает: поле sum', 'crew')
  say('b', 6, 'aside', 'Не передано: нет связанной команды «Почта».', 'baton')
  assert.deepEqual(short(), [['Вы', 'owner', 'Сжать'], ['Память → Сайт', 'pass', 'поле sum'], ['Мастер', 'says', 'Сделал.']])
  assert.deepEqual(talkOf(store, store.getTask('other')!, 50).rows.map(({ key, text }) => [key, text]), [['task', 'Кнопка'], [`n${news.id}`, 'поле sum']])
  const news2 = store.addNews({ at: 6, from: 'c', to: 'd', kind: 'tells', text: 'поле sum', task: 'other' })
  const row2 = talkOf(store, store.getTask('other')!, 50).rows.find(({ key }) => key === `n${news2.id}`)!
  assert.deepEqual([row2.who.id, row2.to?.id], ['c', 'd'], 'the row keeps the ids of crews')
  assert.equal(live.filter(said => rowOf(store, said)).length, 1)
})

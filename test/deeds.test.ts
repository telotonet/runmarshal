import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Graph, Settings } from '../src/types.ts'
import type { MenuTarget } from '../web/graph.ts'
import { crewsIn, goneFrom, itemsFor, PARTS, pickedText, plainAi, rolesFor, type Deeds, type Part } from '../web/deeds.ts'
import { onlyFew, pinned, unpinned } from '../web/choice.ts'
import { demo } from '../web/demo.ts'
import type { Item } from '../web/menu.ts'

// What a menu offers, by what is under the pointer. The deeds only write down that they were asked.

const said: unknown[][] = []
const deeds = new Proxy({} as Deeds, { get: (_, name) => (...args: unknown[]) => { said.push([name, ...args]) } })
const menu = (graph: Graph, kind: MenuTarget['kind'], ...ids: string[]) => itemsFor({ kind, ids, world: { x: 5, y: 6 } }, graph, 'dots', deeds)
const flat = (menu?: { groups: Item[][] }) => menu?.groups.flat() ?? []
const texts = (items: Item[]) => items.map(({ text }) => text)
const find = (items: Item[], text: string) => items.find(item => item.text === text) ?? assert.fail(`no ${text} in ${texts(items).join(', ')}`)
const press = (items: Item[], text: string) => { said.length = 0; find(items, text).run!(); return said }
const world = (edit: (graph: Graph) => void = () => {}) => { const graph = demo(5); graph.areas = []; edit(graph); return graph }

test('a busy crew gets another task in the queue, can be stopped, and cannot be taken away', () => {
  const graph = world(), items = flat(menu(graph, 'crew', 'shop'))
  assert.equal(menu(graph, 'crew', 'shop')!.title, 'Магазин мерча')
  assert.deepEqual(texts(items), ['Дать задачу', 'Последний итог', 'Связать с…', 'Обвести с другими…', 'Настройки команды', 'Добавить роль…', 'Откуда брать задачи…', 'Расставить заново', 'Открыть папку', 'Остановить работу', 'Убрать команду с графа'])
  assert.equal(find(items, 'Дать задачу').hint, 'Встанет в очередь')
  assert.ok(find(items, 'Остановить работу').ask!.includes(graph.crews.find(({ id }) => id === 'shop')!.name), 'says whose work')
  assert.match(find(items, 'Убрать команду с графа').off!, /остановите/)
  assert.deepEqual(press(items, 'Последний итог'), [['result', 'r1']])
  assert.deepEqual(press(items, 'Остановить работу'), [['stop', ['job-Добавить промокоды в корзину']]])
})

test('a crew at rest: its last work can be taken back, and it leaves the graph after a second press', () => {
  const graph = world(graph => {
    const crew = graph.crews.find(({ id }) => id === 'shop')!
    Object.assign(crew, { state: 'done', queued: 0, task: { ...crew.task, id: 'last', state: 'done' } })
    graph.areas = [{ id: 'z', name: 'Всё', crews: ['shop', 'bot'] }]
  })
  const items = flat(menu(graph, 'crew', 'shop'))
  assert.equal(find(items, 'Вернуть как было').hint, 'Файлы, как до последней задачи')
  const away = find(items, 'Убрать команду с графа')
  assert.deepEqual([away.off, away.hint], [undefined, 'Файлы проекта останутся'])
  assert.ok(away.ask)
  const [areas] = find(items, 'Обвести с другими…').more!() as Item[][]
  assert.deepEqual(areas!.map(({ text, on }) => [text, on]), [['Всё', true]])
  said.length = 0
  areas![0]!.run!()
  assert.deepEqual(said, [['fillArea', 'z', ['bot']]])
  const crew = graph.crews.find(({ id }) => id === 'shop')!
  crew.task!.undone = true
  assert.ok(!texts(flat(menu(graph, 'crew', 'shop'))).includes('Вернуть как было'), 'not twice')
  crew.task = { ...crew.task!, undone: undefined, accepted: 'branch' }
  assert.ok(!texts(flat(menu(graph, 'crew', 'shop'))).includes('Вернуть как было'), 'a branch is not in the folder')
  crew.inbox = [{ id: 'last', title: 'x', state: 'done', at: 0 }] as any
  assert.match(find(flat(menu(graph, 'crew', 'shop')), 'Убрать команду с графа').off!, /примите/)
  assert.deepEqual(press(flat(menu(graph, 'crew', 'shop')), 'Посмотреть работу'), [['accept', 'last']])
})

test('a closed project says why nothing can be given to it', () => {
  const graph = world(graph => { graph.crews[0]!.locked = 'закрыт' }), { id, members } = graph.crews[0]!
  assert.match(find(flat(menu(graph, 'crew', id)), 'Дать задачу').off!, /закрыт/i)
  const person = flat(menu(graph, 'member', `${id}/${members[0]!.id}`))
  for (const text of ['Дать задачу команде', 'Поставить другой ИИ']) assert.match(find(person, text).off!, /закрыт/i)
})

test('one who works can be written to, one who waits only looked at, and the check has no AI', () => {
  const graph = world(), crew = graph.crews.find(({ id }) => id === 'shop')!
  const id = (state: string) => `shop/${crew.members.find(member => member.state === state)!.id}`
  const busy = flat(menu(graph, 'member', id('working'))), rest = flat(menu(graph, 'member', id('next')))
  assert.ok(texts(busy).includes('Написать ему') && texts(busy).includes('Что он делает'))
  assert.ok(!texts(rest).includes('Написать ему') && texts(rest).includes('Подробнее'))
  assert.equal(texts(busy)[0], 'Написать ему')
  assert.ok(texts(busy).includes('Остановить работу команды') && !texts(rest).some(text => /Остановить/.test(text)), 'the whole crew stops, and only beside the one who works')
  assert.deepEqual(texts((find(busy, 'Команда «Магазин мерча»').more!() as Item[][]).flat()), texts(flat(menu(graph, 'crew', 'shop'))), 'the crew is near too')
  assert.notEqual(find(busy, 'Поставить другой ИИ').hint, find(rest, 'Поставить другой ИИ').hint)
  const check = flat(menu(graph, 'member', `shop/${crew.members.find(({ role }) => role === 'check')!.id}`))
  assert.ok(!texts(check).includes('Поставить другой ИИ') && !texts(check).includes('Не использовать этот ИИ здесь'))
})

test('a standing work is given to a person, looked at now, put on pause, and its menu closes with it', () => {
  const source = { id: 'jira', crew: 'shop', type: 'jira', who: 'lead', name: 'Jira DEMO', seeks: 'x', how: 'каждые 5 минут', state: 'on', words: 'в 14:45', today: 0, perDay: 3 } as NonNullable<Graph['sources']>[number]
  const graph = world(graph => { graph.sources = [source] }), id = 'shop/source:jira'
  const lead = graph.crews[0]!.members.find(({ role }) => role === 'lead')!
  const person = flat(menu(graph, 'member', `shop/${lead.id}`))
  assert.match(find(person, 'Написать агенту…').hint!, /Jira DEMO/)
  assert.deepEqual(press(person, 'Написать агенту…'), [['duty', 'shop', 'lead']])
  assert.deepEqual(press(flat(menu(graph, 'crew', 'shop')), 'Откуда брать задачи…'), [['duty', 'shop']])
  const items = flat(menu(graph, 'source', id))
  assert.equal(find(items, 'Проверить сейчас').hint, 'В 14:45')
  assert.deepEqual(press(items, 'Проверить сейчас'), [['look', 'jira']])
  assert.deepEqual(press(items, 'Пауза'), [['pause', 'jira', false]])
  assert.deepEqual(press(items, 'Настроить'), [['open', id]])
  assert.ok(find(items, 'Убрать дело').ask)
  assert.deepEqual(press(items, 'Убрать дело'), [['drop', 'jira']])
  source.state = 'off'
  const off = flat(menu(graph, 'source', id))
  assert.deepEqual(press(off, 'Снять паузу'), [['pause', 'jira', true]])
  assert.equal(find(off, 'Проверить сейчас').off, 'На паузе', 'it would only refuse')
  source.pausedAll = true
  for (const text of ['Проверить сейчас', 'Снять паузу']) assert.equal(find(flat(menu(graph, 'source', id)), text).off, 'Все на паузе в настройках', 'its own switch would change nothing')
  assert.equal(goneFrom({ kind: 'source', ids: [id] }, graph), undefined)
  graph.sources = []
  assert.match(goneFrom({ kind: 'source', ids: [id] }, graph)!, /дела больше нет/)
  graph.crews[0]!.inbox = [{ id: 't', title: 'DEMO-12', state: 'stopped', at: 0, asks: 'start' }]
  assert.deepEqual(press(flat(menu(graph, 'crew', 'shop')), 'Решить, брать ли'), [['accept', 't']])
  graph.sources = [{ ...source, state: 'on', pausedAll: undefined, waits: 't' }]
  assert.deepEqual(press(flat(menu(graph, 'source', id)), 'Решить, брать ли'), [['accept', 't']], 'from the square too')
})

test('a question of the team is answered, not gone on with, and everything that waits is named', () => {
  const graph = world(), crew = graph.crews.find(({ id }) => id === 'shop')!, lead = `shop/${crew.members.find(({ role }) => role === 'lead')!.id}`
  Object.assign(crew, { queued: 0, state: 'you', task: { ...crew.task, id: 'q', state: 'stopped' }, inbox: [{ id: 'q', title: 'DEMO-2 Цвет', state: 'stopped', at: 0, asks: 'answer' }] })
  for (const items of [flat(menu(graph, 'crew', 'shop')), flat(menu(graph, 'member', lead))]) {
    assert.ok(!texts(items).includes('Продолжить'), 'it could only be refused')
    assert.deepEqual(press(items, 'Ответить на вопрос'), [['accept', 'q']])
  }
  assert.match(find(flat(menu(graph, 'crew', 'shop')), 'Убрать команду с графа').off!, /ответьте на её вопрос/)
  crew.inbox.unshift({ id: 'w', title: 'DEMO-3', state: 'done', at: 0 }, { id: 't', title: 'DEMO-4 Чужая', key: 'DEMO-4', state: 'stopped', at: 0, asks: 'start' })
  const [rows] = find(flat(menu(graph, 'crew', 'shop')), 'Ждут вас: 3').more!() as Item[][]
  assert.deepEqual(rows!.map(({ text, hint }) => [text, hint]), [['Посмотреть работу', 'DEMO-3'], ['Решить, брать ли', 'DEMO-4 Чужая'], ['Ответить на вопрос', 'DEMO-2 Цвет']])
  assert.ok(texts(flat(menu(graph, 'member', lead))).includes('Ответить на вопрос'), 'the lead has only the question')
})

test('whoever takes a crew away is told what goes with it', () => {
  const graph = world(graph => {
    const crew = graph.crews.find(({ id }) => id === 'shop')!
    Object.assign(crew, { queued: 0, task: undefined, inbox: [{ id: 't', title: 'DEMO-4 Чужая', key: 'DEMO-4', state: 'stopped', at: 0, asks: 'start' }] })
    graph.sources = [{ id: 'jira', crew: 'shop', name: 'Jira @i.petrov' }, { id: 'x', crew: 'bot', name: 'Чужое' }] as Graph['sources']
  })
  assert.equal(find(flat(menu(graph, 'crew', 'shop')), 'Убрать команду с графа').hint, 'Файлы проекта останутся. Постоянные дела удалятся: Jira @i.petrov. Невзятое забудется: DEMO-4')
})

test('a spare AI starts a project, joins a crew in a part of its work, and is forbidden only after a question', () => {
  const graph = world(), ai = graph.spare.ais.find(({ state }) => state === 'ok')!, down = graph.spare.ais.find(({ state }) => state === 'down')!
  const items = flat(menu(graph, 'spare', `resource:${ai.id}`))
  assert.deepEqual(press(items, 'Новый проект с этим ИИ'), [['project', undefined, [ai.id]]])
  assert.match(find(items, 'Проверить сейчас').hint!, /один короткий запрос/)
  assert.ok(find(items, 'Не использовать нигде').ask)
  assert.ok(!texts(items).includes('Снять паузу'))
  assert.ok(texts(flat(menu(graph, 'spare', `resource:${down.id}`))).some(text => /Снять паузу|вход/.test(text)))
  const [crews] = find(items, 'Взять в команду…').more!() as Item[][]
  assert.equal(crews!.length, graph.crews.length)
  said.length = 0
  rolesFor(ai.id, 'shop', deeds).flat().forEach(item => item.run!())
  assert.deepEqual(said.map(([, , , roles]) => roles), [['lead'], ['builder'], ['reviewer'], ['lead', 'builder', 'reviewer']])
})

test('a link goes both ways or one way, has a note and an end', () => {
  const graph = world(graph => { graph.links = [{ id: 'l1', from: 'shop', to: 'bot', note: 'цены' }, { id: 'l2', from: 'bot', to: 'shop' }] })
  const both = flat(menu(graph, 'link', 'l1', 'l2')), one = flat(menu(graph, 'link', 'l1'))
  assert.deepEqual(both.filter(({ on }) => on).map(({ text }) => text), ['Знают друг о друге', 'Разговаривают'])
  assert.deepEqual(one.filter(({ on }) => on).map(({ text }) => text), ['Только «Бот записи» знает о проекте «Магазин мерча»', 'Разговаривают'])
  assert.equal(find(both, 'Изменить заметку…').hint, 'цены')
  assert.deepEqual(press(both, 'Убрать связь'), [['unlink', ['l1', 'l2']]])
  assert.equal(menu(graph, 'link', 'gone'), undefined)
})

test('the talk of two crews is one switch for both ways, and what they have said is opened from the same menu', () => {
  const graph = world(graph => { graph.links = [{ id: 'l1', from: 'shop', to: 'bot' }, { id: 'l2', from: 'bot', to: 'shop' }] }), items = () => flat(menu(graph, 'link', 'l1', 'l2'))
  assert.deepEqual([find(items(), 'Разговаривают').on, find(items(), 'Разговаривают').hint], [true, undefined])
  assert.deepEqual(press(items(), 'Разговаривают'), [['talk', ['l1', 'l2'], false]])
  graph.links[1]!.quiet = true
  assert.deepEqual([find(items(), 'Разговаривают').on, find(items(), 'Разговаривают').hint], [false, 'Только итоги, перед планом'], 'one silent half is enough')
  assert.deepEqual(press(items(), 'Разговаривают'), [['talk', ['l1', 'l2'], true]])
  assert.deepEqual(press(items(), 'Сообщения…'), [['words', ['l1', 'l2']]])
})

test('several crews are told at once while any of them works', () => {
  const graph = world(), items = () => flat(menu(graph, 'many', 'shop/lead', 'bot', 'site'))
  assert.deepEqual(press(items(), 'Сказать всем…'), [['tell', ['shop', 'bot', 'site']]])
  graph.crews.forEach(crew => { if (crew.task) crew.task.state = 'done' })
  assert.equal(find(items(), 'Сказать всем…').off, 'Сейчас никто из них не работает')
  assert.ok(!texts(flat(menu(graph, 'many', 'shop', 'shop/lead'))).includes('Сказать всем…'), 'one crew is told in its own panel')
})

test('many: a task for each that may have one, links between all, and AIs only for a project', () => {
  const graph = world(graph => { graph.crews.find(({ id }) => id === 'bot')!.locked = 'x' })
  const crews = menu(graph, 'many', 'shop/lead', 'shop/reviewer', 'bot/lead', 'site')!
  assert.equal(crews.title, '3 команды')
  assert.equal(find(flat(crews), 'Дать задачу всем').hint, 'Каждая из 2 команд сделает её у себя')
  assert.deepEqual(press(flat(crews), 'Дать задачу всем'), [['task', ['shop', 'site']]])
  assert.deepEqual(press(flat(crews), 'Связать между собой'), [['link', [['shop', 'site'], ['bot', 'site']]]], 'two of them know each other already')
  assert.ok(find(flat(crews), 'Связать между собой').ask, 'a closed project closes those it is linked with')
  graph.crews.forEach(crew => { crew.locked = undefined })
  assert.equal(find(flat(menu(graph, 'many', 'shop', 'bot')), 'Связать между собой').ask, undefined)
  const [a, b] = graph.spare.ais, ais = flat(menu(graph, 'many', `resource:${a!.id}`, `resource:${b!.id}`))
  assert.deepEqual(texts(ais), ['Новый проект с этими ИИ', 'Снять выделение'])
  assert.deepEqual(press(ais, 'Новый проект с этими ИИ'), [['project', undefined, [a!.id, b!.id]]])
  assert.equal(menu(graph, 'many', 'shop/lead', 'shop/reviewer')!.title, 'Магазин мерча', 'people of one crew are that crew')
  assert.ok(texts(flat(menu(graph, 'many', 'shop/lead', `resource:${a!.id}`))).includes('Новый проект с этим ИИ'))
})

test('the empty place, an outline and a service', () => {
  const graph = world(graph => { graph.areas = [{ id: 'z', name: 'Всё', crews: ['shop', 'site'] }] })
  assert.deepEqual(texts(flat(menu(graph, 'empty'))), ['Новый проект', 'Выбрать', 'Весь граф', 'Расставить заново', 'Фон', 'Свободные ИИ', 'Что показывать', 'Что значат кружки', 'Настройки'])
  assert.deepEqual((find(flat(menu(graph, 'empty')), 'Фон').more!() as Item[][]).flat().map(({ text, on }) => [text, on]), [['Точки', true], ['Сетка', false], ['Без фона', false]])
  assert.ok(!texts(flat(menu({ ...graph, crews: [] }, 'empty'))).includes('Выбрать'), 'nobody is there to be chosen')
  assert.deepEqual(press(flat(menu(graph, 'empty')), 'Свободные ИИ'), [['spare']])
  assert.deepEqual(press(flat(menu(graph, 'empty')), 'Новый проект'), [['project', { x: 5, y: 6 }, []]])
  assert.deepEqual(texts(flat(menu(graph, 'area', 'z'))), ['Дать задачу всем', 'Имя и состав…', 'Убрать обводку'])
  const { id } = graph.spare.ais.find(({ id }) => id.startsWith('model:'))!
  assert.deepEqual(press(flat(menu(graph, 'service', `resource:${id}`)), 'Не использовать нигде'), [['ban', `provider:${id.slice(6).split('/')[0]}`]])
  for (const kind of ['member', 'crew', 'spare', 'area', 'service', 'many'] as const) assert.equal(menu(graph, kind, 'gone'), undefined, kind)
})

test('every part of the picture can be taken off, and the list stays for the next one', () => {
  const on = Object.fromEntries(Object.keys(PARTS).map(part => [part, part !== 'tokens'])) as Record<Part, boolean>, pressed: Part[] = []
  const found = itemsFor({ kind: 'empty', ids: [], world: { x: 0, y: 0 } }, world(), 'dots', { ...deeds, parts: () => on, part: name => { pressed.push(name) } } as Deeds)
  const rows = (find(flat(found), 'Что показывать').more!() as Item[][]).flat()
  assert.deepEqual(rows.map(({ text, on, stay }) => [text, on, stay]), ['Ход работ', 'Разговор', 'Слова', 'Помощники', 'Что передают', 'Токены', 'Движение'].map(text => [text, text !== 'Токены', true]))
  find(rows, 'Разговор').run!()
  assert.deepEqual(pressed, ['talk'])
})

test('ids of circles', () => {
  assert.deepEqual(crewsIn(['a/lead', 'a/b/c', 'b', 'resource:model:x/y']), ['a', 'b'])
  assert.deepEqual(['agent:opus', 'model:cloptima/kimi-k3'].map(plainAi), ['opus', 'cloptima/kimi-k3'])
  assert.equal(pickedText(['a/lead', 'b', 'resource:agent:opus']), '2 команды и 1 ИИ')
})

test('a pin lets nobody new into a crew of the chosen few, and goes away without a trace', () => {
  const team = ['a', 'b', 'c', 'd'], of = (lead?: string[], builder = lead, reviewer = lead) => ({
    team, roles: Object.fromEntries(Object.entries({ lead, builder, reviewer }).map(([role, agents]) => [role, { usual: {}, common: {}, own: { agents } }])),
  }) as unknown as Settings
  const few = of(['b', 'c'])
  assert.ok(onlyFew(few, 'builder'))
  assert.deepEqual(pinned(few, 'builder', 'd'), ['d', 'b', 'c'])
  const held = of(['b', 'c'], ['d', 'b', 'c'])
  assert.ok(!onlyFew(held, 'builder'))
  assert.deepEqual(unpinned(held, 'builder'), ['b', 'c'])
  // among all: the pin moves one to the front, and then baton chooses again
  assert.deepEqual(pinned(of(), 'builder', 'c'), ['c', 'a', 'b', 'd'])
  assert.equal(unpinned(of(undefined, ['c', 'a', 'b', 'd']), 'builder'), null)
  const all = of(['c', 'a', 'b', 'd'])
  assert.deepEqual([unpinned(all, 'builder'), onlyFew(all, 'builder')], [null, false], 'pinned to all the work, it is still a pin')
})

test('a menu about what has left the graph has a plain word for it', () => {
  const graph = world(graph => { graph.areas = [{ id: 'z', name: 'Всё', crews: ['shop'] }] }), { id } = graph.spare.ais[0]!, member = `shop/${graph.crews.find(({ id }) => id === 'shop')!.members[0]!.id}`
  const why = (kind: MenuTarget['kind'], ...ids: string[]) => goneFrom({ kind, ids }, graph)
  const here: [MenuTarget['kind'], ...string[]][] = [['crew', 'shop'], ['member', member], ['spare', `resource:${id}`], ['many', 'shop', 'bot/lead', `resource:${id}`], ['link', graph.links[0]!.id], ['area', 'z'], ['empty']]
  for (const target of here) assert.equal(why(...target), undefined, target.join(' '))
  assert.deepEqual([why('crew', 'x'), why('member', 'x/lead'), why('member', 'shop/x')], ['Этой команды больше нет на графе', 'Этой команды больше нет на графе', 'Этого агента в команде больше нет'])
  assert.deepEqual([why('spare', 'resource:x'), why('link', 'x'), why('area', 'x')], ['Этого ИИ больше нет на графе', 'Этой связи больше нет', 'Этой обводки больше нет'])
  assert.match(why('many', 'shop', 'x')!, /Одной из этих команд/)
})

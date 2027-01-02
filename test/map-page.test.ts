import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import type { Outside } from '../src/external.ts'
import { ended } from '../web/marshal-call.ts'
import { veil, working } from '../src/external.ts'
import type { Pair } from '../src/reach.ts'
import { demo, serve } from '../web/demo.ts'
import { hasChrome, openChrome } from './chrome.ts'
import { helpersOf, mapGraph } from '../web/marshal-map.ts'
import { sessionGroups } from '../web/marshal-agents.ts'
import { yesOrNo } from '../web/marshal-you.ts'
import { isLong } from '../web/marshal-chat.ts'

// The map of the first screen: every agent of this Mac with its helpers, and what the owner does with them there.

const HOUR = 3600_000, now = Date.now()
const row = (id: string, more: Partial<Outside> = {}): Outside => ({ id, source: 'Claude Code', parent: null, project: 'shop', title: id, agent: '', model: 'opus', state: 'busy', updated: now, ...more })

test('a session stands on the map with its helpers, whoever has just finished stays, and the old ones come only when asked for', () => {
  const rows = [
    row('main', { state: 'idle' }), row('one', { parent: 'main', tool: 'Grep' }), row('two', { parent: 'one', state: 'idle' }), row('lost', { parent: 'main', state: 'stale', updated: now - HOUR }),
    row('ended', { state: 'idle', updated: now - HOUR }), row('old', { state: 'idle', updated: now - 9 * HOUR }), row('old-helper', { parent: 'old', state: 'idle', updated: now - 9 * HOUR }), row('tied', { state: 'idle', updated: now - 90 * HOUR }),
  ]
  const graph = demo(1, now), pairs: Pair[] = [{ id: 'p', a: 'tied', b: 'main', note: 'зачем', live: true, seen: {}, sent: [5], at: 1 }]
  const names = (hours: number) => mapGraph(graph, rows, pairs, hours, now).crews.slice(1).map(({ name }) => name)
  assert.deepEqual(names(0), ['main', 'tied'])
  assert.deepEqual(names(3), ['main', 'ended', 'tied'])
  assert.deepEqual(names(24), ['main', 'ended', 'old', 'tied'])
  const shown = mapGraph(graph, rows, pairs, 24, now), main = shown.crews.find(({ name }) => name === 'main')!
  assert.deepEqual(main.members.map(({ id, role, state, doing }) => [id, role, state, doing]), [
    ['lead', 'lead', 'working', 'ждёт субагентов'], ['one', 'builder', 'working', 'Ищет в коде'], ['two', 'builder', 'done', undefined], ['lost', 'builder', 'idle', undefined]])
  assert.deepEqual(shown.crews.find(({ name }) => name === 'old')!.members.map(({ id, result }) => [id, result]), [['lead', 'субагентов: 1']])
  assert.deepEqual(shown.links.filter(({ id }) => id.startsWith('pair:')).map(({ from, to, note, at }) => [from, to, note, at]), [['session:tied', 'session:main', 'зачем', 5], ['session:main', 'session:tied', undefined, 5]])
  assert.equal(graph.crews.length, 1, 'what the server has sent is not changed')
  assert.equal(working(rows), 1, 'a session that waits for its helpers is at work, and it is one')
  assert.deepEqual(helpersOf([row('a', { parent: 'b' }), row('b', { parent: 'a' })], 'a').map(({ id }) => id), ['b'], 'a ring of parents has an end')
})

test('the sessions of the list stand under headings of time, and the empty ones stay out', () => {
  const noon = new Date().setHours(12, 0, 0, 0)
  const rows = [row('old', { state: 'idle', updated: noon - 72 * HOUR }), row('yesterday', { state: 'idle', updated: noon - 24 * HOUR }), row('morning', { state: 'idle', updated: noon - 3 * HOUR }), row('soon', { state: 'idle', updated: noon - HOUR }), row('working', { updated: noon })]
  assert.deepEqual(sessionGroups(rows, noon).map(([word, list]) => [word, list.map(({ id }) => id)]), [
    ['Сейчас', ['working']], ['Сегодня', ['soon', 'morning']], ['Вчера', ['yesterday']], ['Раньше', ['old']]])
  assert.deepEqual(sessionGroups([row('night', { updated: noon - 24 * HOUR })], noon).map(([word]) => word), ['Сейчас'], 'a session at work counts as now, however old it is')
  assert.deepEqual(sessionGroups([row('ahead', { state: 'idle', updated: noon + HOUR })], noon).map(([word]) => word), ['Сегодня'], 'a session from the future is one of today')
  assert.deepEqual(sessionGroups([], noon), [])
})

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof openChrome>>['open']>>
let chrome: Awaited<ReturnType<typeof openChrome>>, service: ReturnType<typeof serve>
before(async () => { if (hasChrome) { service = serve(0); chrome = await openChrome() } })
after(async () => { await chrome?.close(); service?.server.closeAllConnections(); service?.server.close() })
const at = (page: Page, id: string) => page.run<{ x: number, y: number }>(`(() => { const { x, y, width, height } = document.querySelector('[data-id=${JSON.stringify(id)}]').getBoundingClientRect(); return { x: x + width / 2, y: y + height / 2 } })()`)
const lead = (id: string) => `session:${id}/lead`

test('on the map the owner looks into a helper, ties two sessions with the mouse and writes to several at once', { skip: !hasChrome, timeout: 60_000 }, async () => {
  const page = await chrome.open(`http://127.0.0.1:${(service.server.address() as AddressInfo).port}/ui/marshal?live=0#demo`, 1440, 900)
  const still = () => page.until(`document.querySelector('.graph')?.dataset.still`)
  const shows = (text: string, within = '#drawer') => page.until(`document.querySelector(${JSON.stringify(within)})?.innerText.includes(${JSON.stringify(text)})`)
  const press = (text: string, within: string) => page.until(`(() => { const found = [...document.querySelectorAll('${within} button')].find(node => node.textContent === ${JSON.stringify(text)}); found?.click(); return found })()`)
  await shows('3 агента работают', '.over')
  await shows('2 субагента', '.over')
  await still()

  const helper = await at(page, 'session:Claude Code:s1/Claude Code:agent-h1')
  await page.press(helper.x, helper.y)
  await page.release(helper.x, helper.y)
  await shows('Найти тесты для промокодов')
  await press('Главный: Новый формат ответа API', '#drawer')
  await shows('Субагенты: 3, работают 2')
  await press('×', '#drawer')
  await page.until(`document.querySelector('#drawer').hidden`)
  await still()

  // A press on a line tells what has gone over.
  const [one, two] = [await at(page, lead('Claude Code:s1')), await at(page, lead('Codex:s2'))], middle = { x: (one.x + two.x) / 2, y: (one.y + two.y) / 2 }
  await page.press(middle.x, middle.y)
  await page.release(middle.x, middle.y)
  await shows('Новый формат ответа API ⇄ Витрина на новом API')
  for (const words of ['поле называется price_minor', 'Учту: цена теперь в копейках', '110 тыс.', 'Ждёт вашего следующего сообщения в «Новый формат ответа API»']) await shows(words)
  await press('Не передавать', '#drawer')
  await page.until(`!document.querySelector('#drawer').innerText.includes('Ждёт вашего')`)
  assert.equal(await page.run(`document.querySelector('#ride-on').checked`), true)
  await page.run(`document.querySelector('#ride-on').click()`)
  await page.until(`document.querySelector('#ride-on')?.checked === false`)
  await page.run(`const list = document.querySelector('#drawer select'); list.value = 'none'; list.dispatchEvent(new Event('change')); 0`)
  await press('×', '#drawer')
  await page.until(`document.querySelector('#drawer').hidden`)
  await still()

  const from = await at(page, lead('OpenCode:s3')), to = await at(page, lead('Codex:s2'))
  await page.press(from.x, from.y)
  for (const part of [0.2, 0.6, 1]) await page.moveTo(from.x + (to.x - from.x) * part, from.y + (to.y - from.y) * part)
  await page.release(to.x, to.y)
  await shows('Перенос базы на новый сервер ⇄ Витрина на новом API')
  await press('Связать', '#drawer')
  await page.until(`document.querySelector('#drawer').hidden && document.querySelectorAll('.graph [data-link]').length === 3`)
  await still()

  await page.run(`window.sent = []; const real = window.fetch; window.fetch = (url, init) => { if (init?.method === 'POST') sent.push([decodeURIComponent(new URL(url, location).pathname), init.body]); return real(url, init) }; 0`)
  for (const id of ['Codex:s2', 'OpenCode:s3']) {
    const { x, y } = await at(page, lead(id))
    for (const type of ['mousePressed', 'mouseReleased']) await page.say('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, modifiers: 8 })
  }
  await page.until(`document.querySelectorAll('.whom span').length === 2`)
  await page.run(`const box = document.querySelector('#map-say'); box.value = 'Заканчивайте'; box.dispatchEvent(new Event('input')); 0`)
  await press('Отправить', '.under')
  await page.until(`sent.length === 2 && !document.querySelector('.whom')`)
  assert.deepEqual(await page.run('sent'), ['Codex:s2', 'OpenCode:s3'].map(id => [`/api/outside/${id}`, '{"text":"Заканчивайте"}']))
  await page.close()
})

test('what the owner has put away is off the map with its helpers, and comes back when it is written to', () => {
  const rows = [row('ended', { state: 'idle', updated: now - HOUR }), row('helper', { parent: 'ended', state: 'idle', updated: now - HOUR }), row('busy')]
  const away = (list: Outside[]) => list.filter(({ hidden }) => hidden).map(({ id }) => id)
  const hidden = [{ id: 'ended', at: now - 60_000 }, { id: 'busy', at: now - 60_000, busy: true as const }]
  assert.deepEqual(away(veil(rows, hidden)), ['ended', 'helper', 'busy'])
  assert.deepEqual(mapGraph(demo(0, now), veil(rows, hidden), [], 24, now).crews, [])
  assert.deepEqual(away(veil([{ ...rows[0]!, updated: now }, rows[2]!], hidden)), ['busy'], 'one that was at work when put away stays away')
  assert.equal(veil(rows, []), rows)
})

const open = async (query: string, width = 1440) => {
  const page = await chrome.open(`http://127.0.0.1:${(service.server.address() as AddressInfo).port}/ui/marshal?live=0&${query}#demo`, width, 900)
  await page.until(`document.querySelector('.graph')?.dataset.still`)
  return page
}
type Spot = { x: number, y: number }
const spots = (page: Page) => page.run<Record<string, Spot>>(`Object.fromEntries([...document.querySelectorAll('.graph [data-id$="/lead"]')].map(node => { const { x, y, width, height } = node.getBoundingClientRect(); return [node.dataset.id, { x: x + width / 2, y: y + height / 2 }] }))`)

test('everybody stays in his place after a reload, those who were dragged too, and one put away does not move the others', { skip: !hasChrome, timeout: 60_000 }, async () => {
  const page = await open('places'), still = () => page.until(`document.querySelector('.graph')?.dataset.still`), moved = lead('OpenCode:s3')
  const shape = (at: Record<string, Spot>) => { const a = at[lead('Codex:s2')]!, b = at['site/lead'] ?? Object.values(at)[0]!, k = Math.hypot(a.x - b.x, a.y - b.y); return Object.fromEntries(Object.entries(at).map(([id, { x, y }]) => [id, [(x - a.x) / k, (y - a.y) / k]])) }
  const same = (was: Record<string, Spot>, now: Record<string, Spot>, what: string) => { const [a, b] = [shape(was), shape(now)]; for (const id of Object.keys(b)) assert.ok(Math.hypot(a[id]![0]! - b[id]![0]!, a[id]![1]! - b[id]![1]!) < 0.03, `${what}: ${id}`) }
  await page.until(`localStorage.getItem('map-places')`)
  const from = (await spots(page))[moved]!
  await page.press(from.x, from.y)
  for (const part of [0.3, 1]) await page.moveTo(from.x + 90 * part, from.y + 40 * part)
  await page.release(from.x + 90, from.y + 40)
  await still()
  await new Promise(done => setTimeout(done, 400))
  const was = await spots(page)
  await page.run(`window.old = true; location.reload(); 0`)
  await page.until(`!window.old && document.querySelector('.graph')?.dataset.still && document.querySelector('.graph [data-id$="/lead"]')`)
  same(was, await spots(page), 'after the reload')

  // By the right button he puts one away, and brings it back from the list.
  const { x, y } = (await spots(page))[moved]!
  for (const type of ['mousePressed', 'mouseReleased']) await page.say('Input.dispatchMouseEvent', { type, x, y, button: 'right', clickCount: 1 })
  await page.until(`(() => { const found = [...document.querySelectorAll('.menu-item')].find(node => node.textContent.startsWith('Скрыть с карты')); found?.click(); return found })()`)
  await page.until(`document.querySelector('.over')?.innerText.includes('скрыто: 1') && !document.querySelector('[data-id="${moved}"]')`)
  await still()
  same(was, await spots(page), 'after one is put away')
  await page.run(`location.hash = 'agents'`)
  await page.until(`(() => { const box = [...document.querySelectorAll('details')].find(node => node.innerText.includes('Скрытые: 1')); if (box) box.open = true; const found = box && [...box.querySelectorAll('button')].find(node => node.textContent === 'Вернуть'); found?.click(); return found })()`)
  await page.until(`![...document.querySelectorAll('summary')].some(node => node.textContent.startsWith('Скрытые'))`)
  await page.close()
})

test('the list of agents stands under headings of time, and the search keeps the headings of what is left', { skip: !hasChrome, timeout: 30_000 }, async () => {
  const page = await open('')
  await page.run(`location.hash = 'agents'; 0`)
  await page.until(`document.querySelector('#main.agents')`)
  const part = `[...document.querySelectorAll('#main.agents section.part')].find(node => node.querySelector('h2')?.textContent === 'Ваши сессии')`
  await page.until(`${part} && ${part}.querySelector('h3')`)
  const shown = await page.run<Array<[string, string]>>(`(() => { const part = ${part}, pairs = []; let word = ''; for (const node of part.children) { if (node.tagName === 'H3') word = node.textContent; else if (String(node.className).includes('strip')) pairs.push([word, node.querySelector('b')?.textContent]) } return pairs })()`)
  // The demo sessions were last heard of minutes ago, so the day they fall in depends on when the test runs.
  const word = (minutes: number) => Math.round((new Date(Date.now() - minutes * 60_000).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86400_000) === -1 ? 'Вчера' : 'Сегодня'
  assert.deepEqual(shown, [['Сейчас', 'Новый формат ответа API'], [word(7), 'Витрина на новом API'], [word(21), 'Перенос базы на новый сервер'], [word(190), 'Поиск по заметкам']], 'the helpers stand under their lead and are not listed here')
  assert.match(await page.run<string>(`[...${part}.querySelectorAll('.strip.you')].map(node => node.innerText).join('|')`), /^[^|]*Перенос базы на новый сервер[^|]*Ждёт вашего ответа[^|]*$/)
  const find = (text: string) => page.run(`(() => { const box = document.querySelector('#agents-find'); box.value = ${JSON.stringify(text)}; box.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  await find('нет такой сессии')
  await page.until(`${part} && ${part}.querySelector('.none')`)
  assert.deepEqual(await page.run<string[]>(`[...${part}.querySelectorAll('h3')].map(node => node.textContent)`), [])
  assert.equal(await page.run(`${part}.querySelector('.none').textContent`), 'Ничего не нашлось.')
  await find('Витрина на новом API')
  await page.until(`${part} && ${part}.querySelectorAll('h3').length === 1`)
  assert.deepEqual(await page.run<string[]>(`[...${part}.querySelectorAll('h3')].map(node => node.textContent)`), [word(7)])
  assert.equal(await page.run(`${part}.querySelector('.strip b').textContent`), 'Витрина на новом API')
  await page.close()
})

test('an answer is drawn as its Markdown says, and nothing of it becomes a tag of the page', { skip: !hasChrome, timeout: 30_000 }, async () => {
  const page = await open('rich')
  await page.run(`import('/ui/rich.ts').then(({ rich }) => { window.rich = rich }); 0`)
  await page.until(`window.rich`)
  const draw = (text: string) => page.run<string>(`rich(${JSON.stringify(text)}).innerHTML`)
  const table = await draw('Итог:\n| что | сколько |\n|---|--:|\n| **A** | `a|b` |\n| B | x \\| y<br>z |\n\nдальше')
  assert.match(table, /^<p>Итог:<\/p><div class="table" tabindex="0"><table><thead><tr><th>что<\/th><th style="text-align: right;">сколько<\/th>/)
  assert.match(table, /<td><b>A<\/b><\/td><td style="text-align: right;"><code>a\|b<\/code><\/td>/)
  assert.match(table, /x \| y\nz<\/td><\/tr><\/tbody><\/table><\/div><p>дальше<\/p>$/)
  assert.equal(await draw('1. раз\n   - внутри\n\n2. два'), '<ol><li>раз<ul><li>внутри</li></ul></li><li>два</li></ol>')
  assert.equal(await draw('snake_case_x и 2 * 3 * 4, *курсив*, ~~нет~~'), '<p>snake_case_x и 2 * 3 * 4, <em>курсив</em>, <s>нет</s></p>')
  assert.equal(await draw('https://a.io/x_y, [файл](src/a.ts)'), '<p><a href="https://a.io/x_y" target="_blank" rel="noreferrer">a.io/x_y</a>, <code>файл</code></p>')
  assert.equal(await draw('<img src=x onerror=alert(1)> [x](javascript:alert)'), '<p>&lt;img src=x onerror=alert(1)&gt; <code>x</code></p>')
  const code = await draw('```ts\nconst a = **1**\n```')
  assert.match(code, /<small>ts<\/small>.*<pre>const a = \*\*1\*\*<\/pre>/)
  assert.match(await draw('```\nне закрыт'), /<pre>не закрыт<\/pre>/)
  await page.close()
})

test('a code block has a copy button that says the copy is done for two seconds', { skip: !hasChrome, timeout: 30_000 }, async () => {
  const page = await open('rich')
  await page.run(`import('/ui/rich.ts').then(({ rich }) => { window.rich = rich }); 0`)
  await page.until(`window.rich`)
  await page.run(`document.body.append(rich(${JSON.stringify('```ts\nconst a = 1\n```')})); 0`)
  await page.until(`[...document.querySelectorAll('button')].some(node => node.textContent === 'Скопировать')`)
  await page.run(`navigator.clipboard.writeText = () => Promise.resolve(); 0`)
  const press = (text: string) => page.until(`(() => { const found = [...document.querySelectorAll('button')].find(node => node.textContent === ${JSON.stringify(text)}); found?.click(); return found })()`)
  await press('Скопировать')
  await page.until(`[...document.querySelectorAll('button')].some(node => node.textContent === 'Скопировано')`)
  await page.until(`[...document.querySelectorAll('button')].some(node => node.textContent === 'Скопировать')`)
  await page.close()
})

test('a theme, a font and a size are chosen with the mouse and stay after a reload', { skip: !hasChrome, timeout: 30_000 }, async () => {
  const page = await open('look')
  const press = (text: string) => page.until(`(() => { const found = [...document.querySelectorAll('button')].find(node => node.textContent === ${JSON.stringify(text)}); found?.click(); return found })()`)
  await page.run(`location.hash = 'look'`)
  await press('Monokai')
  await page.until(`document.documentElement.dataset.theme === 'monokai'`)
  await press('С засечками')
  await page.run(`const range = document.querySelector('#look-size'); range.value = '19'; range.dispatchEvent(new Event('input')); 0`)
  await page.run(`window.old = true; location.reload(); 0`)
  await page.until(`!window.old && document.querySelector('#rail .item')`)
  assert.deepEqual(await page.run(`[document.documentElement.dataset.theme, document.documentElement.dataset.font, getComputedStyle(document.body).backgroundColor, Math.round(19 / 15 * 100) / 100 === Math.round(getComputedStyle(document.documentElement).getPropertyValue('--k') * 100) / 100]`), ['monokai', 'serif', 'rgb(29, 30, 25)', true])
  await page.run(`localStorage.clear(); 0`)
  await page.close()
})

test('in every theme the words are readable', async () => {
  const { readFileSync } = await import('node:fs'), { THEMES } = await import('../web/look.ts')
  const css = readFileSync(new URL('../web/themes.css', import.meta.url), 'utf8')
  const light = (hex: string) => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16) / 255).map(part => part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4).reduce((sum, part, i) => sum + part * [0.2126, 0.7152, 0.0722][i]!, 0)
  const contrast = (a: string, b: string) => { const [x, y] = [light(a), light(b)].sort((a, b) => b - a) as [number, number]; return (x + 0.05) / (y + 0.05) }
  const poor: string[] = []
  for (const [id] of THEMES.slice(1)) {
    const [, body] = new RegExp(`\\[data-theme=${id}\\] \\{([^}]*)\\}`).exec(css)!, colour = Object.fromEntries([...body!.matchAll(/--([\w-]+): (#\w{6})/g)].map(([, name, hex]) => [name, hex!]))
    for (const ground of ['desk', 'field', 'strip']) for (const [names, least] of [[['ink', 'ink-2', 'ink-3', 'go', 'signal', 'bad'], 4.5], [['h0', 'h1', 'h2', 'h3', 'h4', 'h5'], 3]] as const)
      for (const name of names) if (!(contrast(colour[name]!, colour[ground]!) >= least)) poor.push(`${id}: ${name} on ${ground} ${contrast(colour[name]!, colour[ground]!).toFixed(2)}`)
  }
  assert.deepEqual(poor, [])
})

test('the largest text does not widen the page on a phone', { skip: !hasChrome, timeout: 30_000 }, async () => {
  const page = await open('large', 390)
  await page.run(`localStorage.setItem('look-size', '20'); dispatchEvent(new Event('look')); 0`)
  for (const [view, word] of [['you', 'PAY-233'], ['keys', 'Кому доступен'], ['agents', 'Claude Code'], ['flows', 'PAY-190']]) {
    await page.run(`location.hash = '${view}'; 0`)
    await page.until(`document.querySelector('#main').textContent.includes('${word}')`)
    assert.ok(await page.run(`document.querySelector('#main').scrollWidth <= innerWidth`), view)
  }
  await page.run(`localStorage.clear(); 0`)
  await page.close()
})

test('the talk of a helper: words in full, steps in one line, and what the owner has folded stays folded', { skip: !hasChrome, timeout: 60_000 }, async () => {
  const page = await open('talk')
  const entries = [{ at: 1, kind: 'user', text: 'Найди каналы' }, ...Array.from({ length: 60 }, (_, i) => [{ at: 2 + i, kind: 'tool', text: `Read: notes/${i}.md` }, { at: 2 + i, kind: 'tool_end', text: 'строка\nещё строка' }]).flat(), { at: 90, kind: 'text', text: '**Вывод:** есть\n\n| а | б |\n|---|---|\n| 1 | 2 |' }, { at: 91, kind: 'tool_end', text: 'delivered' }]
  await page.run(`const real = fetch; window.fetch = (url, init) => String(url).includes('/api/outside/') ? Promise.resolve(new Response(JSON.stringify({ entries: ${JSON.stringify(entries)} }))) : real(url, init); 0`)
  await page.run(`location.hash = 'session:' + encodeURIComponent('Claude Code:s1')`)
  await page.until(`document.querySelector('#drawer .script table')`)
  assert.equal(await page.run(`document.querySelectorAll('.moves').length`), 1)
  assert.equal(await page.run(`document.querySelector('.moves summary').textContent`), '60 действий · Читает файл')
  await page.run(`document.querySelector('.moves summary').click()`)
  await page.until(`document.querySelector('.moves').open`)
  assert.ok(await page.run<number>(`Math.min(...[...document.querySelectorAll('.moves .tool')].map(node => node.getBoundingClientRect().height))`) > 14, 'no line is pressed flat')
  const helpers = `[...document.querySelectorAll('#drawer details.helpers')][0]`
  assert.equal(await page.run(`${helpers}.open`), false, 'the helpers are folded from the start')
  for (const open of [true, false]) {
    await page.run(`${helpers}.querySelector('summary').click()`)
    await page.until(`${helpers}.open === ${open}`)
    // Something new has come, and the panel is drawn again.
    await page.run(`window.before = ${helpers}; document.querySelector('.moves').append('.'); location.hash = '${open ? 'marshal' : 'agents'}'`)
    await page.until(`${helpers} !== before`)
    assert.equal(await page.run(`${helpers}.open`), open)
  }
  // The Marshal sums it up at one press, and what the owner was writing to him stays.
  await page.run(`window.said = []; const next = fetch; window.fetch = (url, init) => { if (String(url).endsWith('/api/marshal') && init?.method === 'POST') said.push(JSON.parse(init.body).text); return next(url, init) }; 0`)
  await page.run(`[...document.querySelectorAll('#drawer .links button')].find(node => node.textContent === 'Пересказать').click()`)
  await page.until(`location.hash === '#marshal' && document.getElementById('drawer').hidden`)
  assert.match((await page.run<string[]>('said')).join(), /^Прочитай сессию Claude Code:s1 и перескажи коротко/)
  await page.close()
})

test('the question of a session is answered from the list of what waits, and may be put away', { skip: !hasChrome, timeout: 60_000 }, async () => {
  const page = await open('asks')
  await page.run(`window.sent = []; const real = fetch; window.fetch = (url, init) => { if (init?.method === 'POST') sent.push([String(url), init.body]); return real(url, init) }; location.hash = 'you'; 0`)
  await page.until(`document.querySelector('#main.you header')?.innerText.includes('Письма, MR и тикеты уходят только после вашего слова')`)
  const row = `[...document.querySelectorAll('#main.you article, #main.you details, #main.you section')].findLast(node => node.textContent.includes('Можно удалить копии за декабрь?'))`
  await page.until(row)
  await page.run(`{ const box = ${row}.querySelector('textarea'); box.value = 'Удаляй'; box.dispatchEvent(new Event('input', { bubbles: true })) }; 0`)
  await page.run(`[...${row}.querySelectorAll('button')].find(node => node.textContent === 'Ответить').click()`)
  await page.until('sent.length')
  assert.deepEqual(await page.run('sent[0]'), ['/api/outside/OpenCode%3As3', JSON.stringify({ text: 'Удаляй' })])
  await page.run(`[...${row}.querySelectorAll('button')].find(node => node.textContent === 'Да').click()`)
  await page.until('sent.length === 2')
  assert.deepEqual(await page.run('sent[1]'), ['/api/outside/OpenCode%3As3', JSON.stringify({ text: 'Да' })])
  await page.run(`[...${row}.querySelectorAll('button')].find(node => node.textContent === 'Убрать').click()`)
  await page.until(`!${row}`)
  await page.close()
})

test('where nothing can be written into a session from here, the page says how to answer instead of a button that fails', { skip: !hasChrome, timeout: 60_000 }, async () => {
  const page = await open('mute')
  await page.run(`{ const real = fetch; window.fetch = async (url, init) => { const answer = await real(url, init); if (!String(url).includes('/api/office')) return answer; const office = await answer.json()
    office.mute = { 'Claude Code': 'missing', Codex: 'out' }; for (const row of office.sessions) { delete row.asks; if (row.id === 'Claude Code:s5') Object.assign(row, { state: 'idle', asks: 'Запушить?' }); if (row.id === 'Claude Code:agent-h3') Object.assign(row, { asks: 'Куда положить отчёт?', updated: Date.now() - 400 * 3600_000 }) }
    return new Response(JSON.stringify(office), { headers: { 'content-type': 'application/json' } }) } }; navigator.clipboard.writeText = () => Promise.resolve(); location.hash = 'you'; 0`)
  const row = `[...document.querySelectorAll('#main.you article')].find(node => node.textContent.includes('Запушить?'))`
  const other = `[...document.querySelectorAll('#main.you article')].find(node => node.textContent.includes('Можно удалить копии'))`
  const next = `[...document.querySelectorAll('#main.you article')].find(node => node.textContent.includes('Куда положить отчёт?'))`
  await page.until(other)
  await page.run(`[...${other}.querySelectorAll('button')].find(node => node.textContent === 'Убрать').click(); 0`) // the page asks for everything anew
  await page.until(`${row}?.querySelector('.mute') && ${next}?.querySelector('.mute')`)
  // The fold of how to answer stands only in the first card of the program, here the one heard of last.
  assert.ok(await page.run(`!!${row}.querySelector('.mute details')`))
  assert.ok(!await page.run(`!!${next}.querySelector('.mute details')`))
  assert.ok(await page.run(`${next}.querySelector('.mute p').textContent.includes('Ответьте в самом приложении')`))
  assert.deepEqual(await page.run(`[...${row}.querySelectorAll('button')].map(node => node.textContent)`), ['Скопировать', 'Скопировать', 'Открыть сессию', 'Убрать'])
  assert.ok(!await page.run(`!!${row}.querySelector('textarea')`))
  assert.deepEqual(await page.run(`[...${row}.querySelectorAll('.mute code')].map(node => node.firstChild.textContent)`), ['npm install -g @anthropic-ai/claude-code', 'claude auth login'])
  await page.run(`${row}.querySelector('.mute details').open = true; [...${row}.querySelectorAll('button')].find(node => node.textContent === 'Скопировать').click(); 0`)
  await page.until(`[...${row}.querySelectorAll('button')].some(node => node.textContent === 'Скопировано')`)
  await page.run(`[...${row}.querySelectorAll('button')].find(node => node.textContent === 'Открыть сессию').click(); 0`)
  await page.until(`document.querySelector('#drawer .mute')`)
  assert.ok(!await page.run(`!!document.querySelector('#drawer textarea')`))
  await page.close()
})

test('a press of "Yes" is offered only where one word is an answer', () => {
  for (const text of ['Можно удалить копии за декабрь?', 'Переоформить этот канал: имя, аватарку и описание?', 'Запушить?', 'Shall I delete the old copies?']) assert.ok(yesOrNo(text), text)
  for (const text of ['Ты в России или во Вьетнаме?', 'В какой цвет покрасить?', 'Что дальше?', 'Merge it or wait?', 'Which one?', 'Жду ответа']) assert.ok(!yesOrNo(text), text)
})

test('the answer of a session is sent by ⌘Enter, while a plain Enter only breaks a line', { skip: !hasChrome, timeout: 60_000 }, async () => {
  // A world of its own: the test above has answered the same ask and put it away already.
  const page = await open('asks&again=1')
  await page.run(`window.sent = []; const real = fetch; window.fetch = (url, init) => { if (init?.method === 'POST') sent.push([String(url), init.body]); return real(url, init) }; location.hash = 'you'; 0`)
  const row = `[...document.querySelectorAll('#main.you article, #main.you details, #main.you section')].findLast(node => node.textContent.includes('Можно удалить копии за декабрь?'))`
  await page.until(row)
  await page.run(`{ const box = ${row}.querySelector('textarea'); box.value = 'Удаляй'; box.dispatchEvent(new Event('input', { bubbles: true })) }; 0`)
  await page.run(`${row}.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); 0`)
  await new Promise(done => setTimeout(done, 100))
  assert.equal(await page.run('sent.length'), 0, 'a plain Enter sends nothing')
  // The hint names the key as the machine has it, so the test says which machine this is.
  const hint = (machine: string) => `Object.defineProperty(navigator, 'platform', { value: '${machine}', configurable: true }); { const box = ${row}.querySelector('textarea'); box.blur(); box.focus() }; [...${row}.querySelectorAll('button')].find(node => node.textContent === 'Ответить').title`
  assert.equal(await page.run(hint('Win32')), 'Ctrl+Enter')
  assert.equal(await page.run(hint('MacIntel')), '⌘Enter')
  await page.run(`${row}.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })); 0`)
  await page.until('sent.length === 1')
  assert.deepEqual(await page.run('sent'), [['/api/outside/OpenCode%3As3', JSON.stringify({ text: 'Удаляй' })]])
  await page.close()
})

test('the browser calls about whoever worked long and has ended with his helpers, once', () => {
  const since = new Map<string, number>(), busy = [row('a'), row('h', { parent: 'a' }), row('b'), row('c', { hidden: true })]
  const names = (rows: Outside[], at: number) => ended(since, rows, at).map(({ id }) => id)
  assert.deepEqual(names(busy, 0), [])
  const waits = [row('a', { state: 'idle' }), row('h', { parent: 'a' }), row('b', { state: 'idle' }), row('c', { state: 'idle', hidden: true })]
  assert.deepEqual(names(waits, 30_000), [], 'b was quick, and a waits for its helper')
  assert.deepEqual(names(waits.map(one => ({ ...one, state: 'idle' as const })), 70_000), ['a'])
  assert.deepEqual(names(waits.map(one => ({ ...one, state: 'idle' as const })), 80_000), [])
})

test('the panel of a team tells what came out of each part, and a part opens with all its work', { skip: !hasChrome, timeout: 30_000 }, async () => {
  const page = await open('course')
  await page.run(`[...document.querySelectorAll('.crew')].find(node => node.textContent === 'Сайт студии').click()`)
  await page.until(`document.querySelectorAll('#drawer .steps li').length > 2`)
  assert.match(await page.run(`document.querySelector('#drawer .steps').innerText`), /Верстальщик · 11 мин · 58 тыс\.[\s\S]*Страница готова[\s\S]*Думает: /)
  await page.run(`import('/ui/marshal-agents.ts').then(({ nowLine }) => { const now = Date.now(), member = { state: 'working', doing: 'читает total.ts' }; window.lines = [nowLine({ ...member, signalAt: now - 1000 }), nowLine({ ...member, signalAt: now - 7 * 60_000 })] }); 0`)
  await page.until(`window.lines`)
  assert.deepEqual(await page.run(`lines`), ['читает total.ts', 'Молчит 7 мин'])
  const part = `[...document.querySelectorAll('#drawer .steps li > button')].find(node => node.closest('li').matches('.done'))`
  await page.until(part)
  await page.run(`${part}.click()`)
  await page.until(`document.querySelector('#drawer .steps .script')?.innerText.includes('вычитается до доставки')`)
  assert.match(await page.run(`document.querySelector('#drawer .steps .script .moves summary').textContent`), /^2 действия/)
  await page.run(`document.querySelector('#drawer .steps .script').closest('li').querySelector('button').click()`)
  await page.until(`!document.querySelector('#drawer .steps .script')`)
  await page.close()
})

test('a task that is over opens: what came out, what has changed and who did what', { skip: !hasChrome, timeout: 30_000 }, async () => {
  const page = await open('over')
  await page.until(`document.querySelectorAll('.crew').length > 2`)
  await page.run(`[...document.querySelectorAll('.crew')].find(node => node.textContent === 'Магазин мерча').click()`)
  await page.until(`document.querySelector('#drawer')?.innerText.includes('Починить оплату с телефона')`)
  await page.run(`[...document.querySelectorAll('#drawer .strip, #drawer button')].find(node => node.textContent.includes('Починить оплату с телефона')).click()`)
  await page.until(`document.querySelector('#drawer .signs')`)
  const text = await page.run<string>(`document.querySelector('#drawer').innerText`)
  for (const part of ['Готово, тесты прошли', 'С телефона можно оплатить заказ', 'прошёл оплату на экране 375 точек', 'Что изменилось', 'Кто что делал', 'Исполнитель · 9 мин']) assert.ok(text.includes(part), part)
  // How a met condition was checked is one line until it is pressed.
  const proof = `document.querySelector('#drawer .signs .proof')`
  assert.deepEqual(await page.run(`[getComputedStyle(${proof}).whiteSpace, ${proof}.ariaExpanded]`), ['nowrap', 'false'])
  assert.ok(await page.run(`(() => { const was = ${proof}.textContent; ${proof}.textContent = 'длинно '.repeat(60); const fits = ${proof}.getBoundingClientRect().right <= innerWidth - 20; ${proof}.textContent = was; return fits })()`), 'a long one does not stretch the panel')
  await page.run(`${proof}.click()`)
  await page.until(`${proof}.ariaExpanded === 'true' && getComputedStyle(${proof}).whiteSpace === 'normal'`)
  await page.run(`[...document.querySelectorAll('#drawer summary')].find(node => node.textContent.includes('Весь ответ команды')).click()`)
  await page.until(`document.querySelector('#drawer .rich b')?.textContent === 'всегда видна'`)
  // More to do, or not that at all: both right here.
  await page.run(`window.sent = []; const real = fetch; window.fetch = (to, options) => options?.method === 'POST' && /tasks\\/r1/.test(to) ? (sent.push([new URL(to, location.href).pathname, options.body ?? '']), Promise.resolve(new Response('{}', { headers: { 'content-type': 'application/json' } }))) : real(to, options); 0`)
  await page.run(`(() => { const box = document.querySelector('#drawer textarea'); box.value = 'и на планшете'; box.dispatchEvent(new Event('input', { bubbles: true })); [...document.querySelectorAll('#drawer button')].find(node => node.textContent === 'Доделать').click() })()`)
  await page.until(`sent.length === 1 && document.querySelector('#drawer textarea')?.value === ''`)
  await page.run(`[...document.querySelectorAll('#drawer button')].find(node => node.textContent === 'Вернуть как было').click()`)
  await page.until(`[...document.querySelectorAll('#drawer button')].some(node => node.textContent === 'Вернуть файлы, какими были?')`)
  assert.equal(await page.run(`sent.length`), 1, 'one press only asks')
  await page.run(`[...document.querySelectorAll('#drawer button')].find(node => node.textContent === 'Вернуть файлы, какими были?').click()`)
  await page.until(`sent.length === 2`)
  assert.deepEqual(await page.run(`sent`), [['/api/tasks/r1/say', '{"text":"и на планшете"}'], ['/api/tasks/r1/undo', '']])
  await page.until(`document.querySelector('#drawer .signs')`)
  await page.run(`[...document.querySelectorAll('#drawer header button')].find(node => node.textContent === 'Магазин мерча').click()`)
  await page.until(`document.querySelector('#drawer')?.innerText.includes('Настройки команды')`)
  // The marshal has told about it in the talk, and the same opens from there.
  await page.run(`location.hash = 'marshal'`)
  await page.until(`[...document.querySelectorAll('.word button')].some(node => node.textContent === 'Что сделано')`)
  await page.run(`[...document.querySelectorAll('.word button')].find(node => node.textContent === 'Что сделано').click()`)
  await page.until(`document.querySelector('#drawer .signs')?.innerText.includes('С телефона можно оплатить заказ')`)
  await page.close()
})

test('the talk with the marshal opens at its last word, on a phone too', { skip: !hasChrome, timeout: 30_000 }, async () => {
  const page = await open('talk')
  for (const [width, height] of [[1200, 420], [390, 640]]) {
    await page.say('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 })
    await page.run(`location.hash = 'map'`)
    await page.until(`!document.querySelector('.words')`)
    await page.run(`location.hash = 'marshal'`)
    await page.until(`document.querySelector('.words')?.scrollHeight > document.querySelector('.words')?.clientHeight + 40`)
    const [left, say] = await page.run<number[]>(`(() => { const words = document.querySelector('.words'); return [words.scrollHeight - words.scrollTop - words.clientHeight, innerHeight - document.querySelector('.say').getBoundingClientRect().bottom] })()`)
    assert.ok(left < 2, `${width}: the last word is in sight`)
    assert.ok(say >= 0, `${width}: and so is the field for an answer`)
  }
  await page.close()
})

test('a word is long by the lines it takes, be it one paragraph or many', () => {
  assert.deepEqual(['коротко', 'a\n'.repeat(7) + 'a', 'a\n'.repeat(8) + 'a', 'слово '.repeat(70), 'слово '.repeat(90)].map(isLong), [false, false, true, false, true])
})

test('a long word of the owner folds to six lines until he unfolds it, and no word of the marshal ever folds', { skip: !hasChrome, timeout: 60_000 }, async () => {
  const page = await open('fold')
  // The demo page drops the address of its world when it enters by the code; the test puts it back, so a reload finds the same talk.
  await page.run(`history.replaceState(null, '', location.pathname + '?live=0&fold' + location.hash)`)
  await page.run(`location.hash = 'marshal'`)
  await page.until(`document.querySelector('.composer textarea')`)
  const text = [...Array(10)].map((_, line) => `строка номер ${line + 1}`).join('\n')
  await page.run(`(() => { const box = document.querySelector('.composer textarea'); box.value = ${JSON.stringify(text)}; box.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  await page.run(`[...document.querySelectorAll('.composer button')].find(node => node.textContent === 'Отправить').click()`)
  const owner = `[...document.querySelectorAll('.words .word.owner')].at(-1)`
  const fold = `${owner}?.querySelector('.fold')`
  // The lines in sight are counted from the height of the word itself, without any measuring in the page.
  const seen = `(() => { const p = ${owner}?.querySelector('.fold p'); if (!p) return 0; const style = getComputedStyle(p)
    return Math.round((p.getBoundingClientRect().height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) - parseFloat(style.borderTopWidth) - parseFloat(style.borderBottomWidth)) / parseFloat(style.lineHeight)) })()`
  await page.until(`${fold}?.querySelector('button')`)
  assert.equal(await page.run<number>(seen), 6, 'folded to six lines')
  assert.equal(await page.run(`${fold}?.querySelector('button').textContent`), 'Показать всё')
  assert.ok(await page.run(`getComputedStyle(${fold}.querySelector('span')).overflow === 'hidden' && getComputedStyle(${fold}.querySelector('span')).paddingBottom === '0px'`), 'no top of the next line looks out below')
  await page.run(`${fold}.querySelector('button').click()`)
  await page.until(`${fold}.querySelector('button')?.textContent === 'Свернуть'`)
  assert.equal(await page.run<number>(seen), 10, 'unfolded shows everything')
  await page.run(`${fold}.querySelector('button').click()`)
  await page.until(`${fold}.querySelector('button')?.textContent === 'Показать всё'`)
  assert.equal(await page.run<number>(seen), 6, 'folded back')
  // What the owner has unfolded stays so when the talk is drawn again.
  await page.run(`${fold}.querySelector('button').click()`)
  await page.until(`${fold}.querySelector('button')?.textContent === 'Свернуть'`)
  await page.run(`location.hash = 'map'`)
  await page.until(`!document.querySelector('.words')`)
  await page.run(`location.hash = 'marshal'`)
  await page.until(`${fold}?.querySelector('button')`)
  assert.equal(await page.run(`${fold}?.querySelector('button').textContent`), 'Свернуть', 'a redraw keeps the word unfolded')
  // The words of the marshal stand whole however long they are.
  await page.run(`{ const real = fetch; window.fetch = async (url, init) => { const answer = await real(url, init); if (!String(url).includes('/api/office')) return answer; const office = await answer.json()
    if (!office.words.some(word => word.id === 'm-fold')) office.words.push({ id: 'm-fold', at: Date.now(), by: 'marshal', ai: 'Opus', text: [...Array(12)].map((_, line) => 'строка номер ' + (line + 1)).join('\\n') })
    return new Response(JSON.stringify(office), { headers: { 'content-type': 'application/json' } }) } }; 0`)
  await page.run(`[...document.querySelectorAll('.word .acts button')].find(node => node.textContent === 'Сделать')?.click()`)
  const said = `[...document.querySelectorAll('.words .word:not(.owner)')].at(-1)`
  await page.until(`${said}?.innerText.includes('строка номер 12')`)
  assert.ok(!await page.run(`!!${said}?.querySelector('.fold')`), 'the marshal is not folded')
  // And the fold of the owner lives through the page being served anew.
  await page.run(`location.reload(); 0`)
  await page.until(`${owner}?.querySelector('.fold button')?.textContent === 'Свернуть'`)
  assert.equal(await page.run<number>(seen), 10, 'still unfolded after the page has been served anew')
  await page.close()
})

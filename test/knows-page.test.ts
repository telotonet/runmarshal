import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { serve } from '../web/demo.ts'
import { hasChrome, openChrome, type Page } from './chrome.ts'

// «Что команда знает» in the panel of a crew, in a real browser. The service is the one of web/demo.ts.

const SHOTS = join(tmpdir(), 'baton-knows-shots')
if (hasChrome) mkdirSync(SHOTS, { recursive: true })

let calls: { method: string, path: string, body: any }[] = []
let refusal: string | undefined
let demo: ReturnType<typeof serve>
let chrome: Awaited<ReturnType<typeof openChrome>>
before(async () => {
  if (!hasChrome) return
  demo = serve(0, (method, path, body) => {
    calls.push({ method, path, body })
    if (refusal) return refusal
  })
  await once(demo.server, 'listening')
  chrome = await openChrome()
})
after(async () => {
  if (!hasChrome) return
  await chrome.close()
  demo.server.closeAllConnections()
  demo.server.close()
})

type World = ReturnType<ReturnType<typeof serve>['world']>
const [DESK, PHONE] = [[1440, 1000], [390, 844]] as const
let turn = 0
function check(name: string, query: string, [width, height]: readonly [number, number], body: (page: Page, world: World, again: () => Promise<void>) => Promise<void>, theme = 'dark'): void {
  test(name, { skip: !hasChrome && 'needs Google Chrome', timeout: 90_000 }, async () => {
    const q = query.includes('n=') ? query : `n=1&${query}`
    const key = `live=0&${q}&turn=${++turn}`, world = demo.world(key)
    const page = await chrome.open('about:blank', width, height)
    await page.say('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }, { name: 'prefers-color-scheme', value: theme }] })
    await page.say('Page.enable')
    await page.say('Page.addScriptToEvaluateOnNewDocument', { source: `window.wrongs = []
      const said = console.error; console.error = (...all) => { wrongs.push(all.join(' ')); said(...all) }
      addEventListener('error', event => wrongs.push(event.message)); addEventListener('unhandledrejection', event => wrongs.push(String(event.reason)))` })
    // The page forgets what stood in its address, so a reload has to say it again.
    const open = async () => {
      await page.run('window.old = true')
      await page.say('Page.navigate', { url: `http://127.0.0.1:${(demo.server.address() as AddressInfo).port}/ui?${key}#code` })
      await page.until('!window.old')
      await ready(page)
    }
    try {
      await open()
      while (!world.streams.size) await pause(10)
      calls = []
      await body(page, world, open)
      assert.deepEqual(await page.run('wrongs'), [], 'nothing has gone wrong unseen')
    } finally {
      await page.close()
      while (world.streams.size) await pause(10)
    }
  })
}

const pause = (ms: number) => new Promise(done => setTimeout(done, ms))
const ready = (page: Page) => page.until(`document.querySelector('.graph')?.dataset.still && document.querySelector('.crew')`)
const by = (id: string) => `document.getElementById(${JSON.stringify(id)})`
const circle = (page: Page, id: string) => page.run(`document.querySelector('[data-id="${id}"]').click()`)
const openCrew = async (page: Page, id: string) => {
  await page.until(`document.querySelector('.crew')`)
  await page.run(`[...document.querySelectorAll('.crew')].find(node => node.textContent === '${({ shop: 'Магазин мерча', bot: 'Бот записи', site: 'Сайт студии' } as Record<string, string>)[id]}').click()`)
  await page.until(`(() => { const found = [...document.querySelectorAll('#drawer button')].find(node => node.textContent === 'Настройки команды'); found?.click(); return found })()`)
  await page.until(by('knows-rules-list'))
}
const press = async (page: Page, id: string) => { await page.until(by(id)); await page.run(`${by(id)}.click()`) }
const type = async (page: Page, id: string, text: string) => {
  await page.until(by(id))
  await page.run(`{ const field = ${by(id)}; field.focus(); field.value = ${JSON.stringify(text)}; field.dispatchEvent(new Event('input')) }`)
}
const made = async (count: number) => { const end = Date.now() + 5000; while (calls.length < count && Date.now() < end) await pause(20); return calls }
const fresh = ({ streams, graph }: World) => { graph.at++; for (const stream of streams) stream.write('event: task\ndata: {}\n\n'); return graph.at }
const seen = (page: Page, at: number) => page.until(`document.getElementById('main').dataset.at === '${at}'`)
const [ENTER, TAB] = [['Enter', 13, '\r'], ['Tab', 9]] as [string, number, string?][]
const picture = async (page: Page, name: string) => {
  const { data } = await page.say('Page.captureScreenshot', { format: 'png' })
  writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, 'base64'))
}

// ---------- what is shown ----------

check('что команда знает: три части, правила, материалы и пропавший файл в строке, прошлые задачи одной строкой', '', DESK, async page => {
  await openCrew(page, 'shop')
  assert.equal(await page.run(`document.querySelector('#knows h3').textContent`), 'Что команда знает')
  assert.deepEqual(await page.run(`[...document.querySelectorAll('#knows .knows-part h4')].map(node => node.textContent)`), ['Правила', 'Материалы', 'Что команда помнит'])
  assert.deepEqual(await page.run<string[]>(`[...document.querySelectorAll('#knows-rules-list .knows-row .knows-text')].map(node => node.textContent)`),
    ['Папку legacy не трогать', 'Цены показывать в рублях без копеек'])

  const materials = await page.run<{ text: string, missing: string | null, missingShown: boolean, forbidden: string | null, forbiddenShown: boolean }[]>(
    `[...document.querySelectorAll('#knows-materials-list .knows-material')].map(node => ({ text: node.textContent, missing: node.querySelector('.knows-missing')?.textContent ?? null, missingShown: node.classList.contains('missing'), forbidden: node.querySelector('.knows-forbidden')?.textContent ?? null, forbiddenShown: node.classList.contains('forbidden') }))`)
  assert.equal(materials.length, 6)
  const gone = materials.find(item => item.text.includes('Старый расчёт суммы'))!
  assert.deepEqual([gone.missingShown, gone.missing], [true, 'На диске этого больше нет'])
  assert.ok(materials.some(item => item.missingShown && item.text.includes('Старый расчёт суммы')), 'the missing file is seen in its own row')
  assert.ok(materials.every(item => !item.missingShown || item === gone), 'only the missing one is marked')
  const closed = materials.find(item => item.text.includes('Заметки отдела продаж'))!
  assert.deepEqual([closed.forbiddenShown, closed.forbidden], [true, 'Нельзя открыть: Файл лежит вне папки проекта'])
  assert.ok(materials.some(item => /Файл/.test(item.text) && item.text.includes('~/shop/src/cart/discount.ts') && item.text.includes('Когда смотреть: Перед правкой скидок')))
  assert.ok(materials.some(item => /Папка/.test(item.text) && item.text.includes('~/shop/docs/')))
  assert.ok(materials.some(item => /Ссылка/.test(item.text) && item.text.includes('https://shop.example.com')))

  assert.deepEqual(await page.run<string[]>(`[...document.querySelectorAll('#knows-memory-list .knows-deed')].map(node => node.querySelector('.knows-one').textContent)`), [
    'Починить оплату с телефона — принято, вчера',
    'Обновить фото товаров — отклонено, 20 декабря',
    'Добавить скидку в письмо о заказе — остановлено, 3 дня назад',
  ])
  assert.deepEqual(await page.run(`[...document.querySelectorAll('#knows-memory-list .knows-deed')].map(node => node.querySelector('button').textContent)`), ['Скрыть', 'Скрыть', 'Скрыть'])
  await page.run(`document.getElementById('knows').scrollIntoView({ block: 'start' })`)
  await pause(100)
  await picture(page, 'knows-desktop-dark')
})

// ---------- rules ----------

check('правило добавляется, меняется на месте и убирается в два нажатия, и всё остаётся после повторного открытия', '', DESK, async (page, _world, again) => {
  await openCrew(page, 'shop')
  await press(page, 'knows-rules-add')
  await page.until(`document.activeElement.id === 'knows-rule-input'`)
  assert.equal(await page.run(`${by('knows-rule-input')}.placeholder`), 'Папку legacy не трогать')
  await type(page, 'knows-rule-input', 'Не менять цены без спроса')
  await press(page, 'knows-rule-save')
  await page.until(`document.getElementById('knows-rules-list').textContent.includes('Не менять цены без спроса')`)
  assert.deepEqual((await made(1))[0], { method: 'PATCH', path: '/api/crews/shop', body: { rules: ['Папку legacy не трогать', 'Цены показывать в рублях без копеек', 'Не менять цены без спроса'] } })

  await press(page, 'knows-rule-edit-2')
  await page.until(`${by('knows-rule-input')}?.value === 'Не менять цены без спроса'`)
  await type(page, 'knows-rule-input', 'Цены менять только с владельцем')
  await press(page, 'knows-rule-save')
  await page.until(`document.getElementById('knows-rules-list').textContent.includes('Цены менять только с владельцем')`)
  assert.deepEqual((await made(2))[1], { method: 'PATCH', path: '/api/crews/shop', body: { rules: ['Папку legacy не трогать', 'Цены показывать в рублях без копеек', 'Цены менять только с владельцем'] } })
  assert.equal(await page.run(`document.getElementById('knows-rules-list').textContent.includes('Не менять цены без спроса')`), false)

  calls = []
  await press(page, 'knows-rule-drop-0')
  await pause(150)
  assert.deepEqual([calls, await page.run(`${by('knows-rule-drop-0')}.textContent`)], [[], 'Точно убрать?'], 'one press only asks')
  await press(page, 'knows-rule-drop-0')
  await page.until(`!document.getElementById('knows-rules-list').textContent.includes('Папку legacy не трогать')`)
  assert.deepEqual((await made(1))[0], { method: 'PATCH', path: '/api/crews/shop', body: { rules: ['Цены показывать в рублях без копеек', 'Цены менять только с владельцем'] } })
  assert.equal(await page.run('document.activeElement.id'), 'knows-rules-add', 'the focus stays on the page after a rule is gone')

  await again()
  await openCrew(page, 'shop')
  assert.deepEqual(await page.run<string[]>(`[...document.querySelectorAll('#knows-rules-list .knows-row .knows-text')].map(node => node.textContent)`), ['Цены показывать в рублях без копеек', 'Цены менять только с владельцем'])
})

// ---------- materials ----------

check('материал добавляется, меняется и убирается; пропавший файл виден и исчезает после исправления места', '', DESK, async (page, _world, again) => {
  await openCrew(page, 'shop')
  await press(page, 'knows-materials-add')
  await page.until(`document.activeElement.id === 'knows-material-title'`)
  assert.deepEqual(await page.run(`[...document.querySelectorAll('#knows .knows-form label')].map(node => node.textContent)`), ['Название', 'Где лежит', 'Когда смотреть'])
  assert.equal(await page.run(`${by('knows-material-where')}.placeholder`), 'Файл, папка или ссылка')
  await type(page, 'knows-material-title', 'Договор с поставщиком')
  await type(page, 'knows-material-where', '~/shop/docs/supplier.pdf')
  await type(page, 'knows-material-when', 'Перед сменой цен')
  await press(page, 'knows-material-save')
  await page.until(`document.getElementById('knows-materials-list').textContent.includes('Договор с поставщиком')`)
  const first = (await made(1))[0]!
  assert.deepEqual([first.method, first.path], ['PATCH', '/api/crews/shop'])
  const added = first.body.knowledge.at(-1)
  assert.deepEqual(added, { name: 'Договор с поставщиком', where: '~/shop/docs/supplier.pdf', when: 'Перед сменой цен' })

  await press(page, 'knows-materials-add')
  await page.until(`document.activeElement.id === 'knows-material-title'`)
  await type(page, 'knows-material-title', 'Вики магазина')
  await type(page, 'knows-material-where', 'https://wiki.example.com/shop')
  await press(page, 'knows-material-save')
  await page.until(`document.getElementById('knows-materials-list').textContent.includes('Вики магазина')`)
  const link = (await made(2))[1]!.body.knowledge.at(-1)
  assert.deepEqual(link, { name: 'Вики магазина', where: 'https://wiki.example.com/shop' }, '«Когда смотреть» is optional')
  assert.equal(await page.run(`[...document.querySelectorAll('#knows-materials-list .knows-material')].at(-1).querySelectorAll('.knows-when').length`), 0)

  const oldIndex = await page.run<number>(`[...document.querySelectorAll('#knows-materials-list .knows-material')].findIndex(node => node.querySelector('.knows-text').textContent === 'Старый расчёт суммы')`)
  assert.equal(await page.run(`document.querySelectorAll('#knows-materials-list .knows-material')[${oldIndex}].querySelector('.knows-missing').textContent`), 'На диске этого больше нет')
  await press(page, `knows-material-edit-${oldIndex}`)
  await page.until(`${by('knows-material-where')}?.value === '~/shop/src/cart/old-total.ts'`)
  assert.deepEqual(await page.run(`[${by('knows-material-title')}.value, ${by('knows-material-where')}.value, ${by('knows-material-when')}.value]`), ['Старый расчёт суммы', '~/shop/src/cart/old-total.ts', ''])
  await type(page, 'knows-material-where', '~/shop/src/cart/total.ts')
  await type(page, 'knows-material-when', 'Когда считаешь сумму')
  await press(page, 'knows-material-save')
  await page.until(`document.getElementById('knows-materials-list').textContent.includes('~/shop/src/cart/total.ts')`)
  const edited = (await made(3))[2]!.body.knowledge[oldIndex]
  assert.deepEqual(edited, { name: 'Старый расчёт суммы', where: '~/shop/src/cart/total.ts', when: 'Когда считаешь сумму' })
  assert.equal(await page.run(`document.querySelectorAll('#knows-materials-list .knows-material')[${oldIndex}].querySelector('.knows-missing')`), null, 'the file is there again')
  assert.match(await page.run(`document.querySelectorAll('#knows-materials-list .knows-material')[${oldIndex}].textContent`), /Когда смотреть: Когда считаешь сумму/)

  calls = []
  const dropIndex = await page.run<number>(`[...document.querySelectorAll('#knows-materials-list .knows-material')].findIndex(node => node.querySelector('.knows-text').textContent === 'Договор с поставщиком')`)
  await press(page, `knows-material-drop-${dropIndex}`)
  await pause(150)
  assert.deepEqual([calls, await page.run(`${by(`knows-material-drop-${dropIndex}`)}.textContent`)], [[], 'Точно убрать?'], 'one press only asks')
  await press(page, `knows-material-drop-${dropIndex}`)
  await page.until(`!document.getElementById('knows-materials-list').textContent.includes('Договор с поставщиком')`)
  const afterDrop = (await made(1))[0]!
  assert.equal(afterDrop.method, 'PATCH')
  assert.equal(afterDrop.body.knowledge.some((item: any) => item.name === 'Договор с поставщиком'), false)

  await again()
  await openCrew(page, 'shop')
  assert.equal(await page.run(`document.getElementById('knows-materials-list').textContent.includes('Договор с поставщиком')`), false)
  assert.equal(await page.run(`document.getElementById('knows-materials-list').textContent.includes('Вики магазина')`), true)
  assert.equal(await page.run(`document.getElementById('knows-materials-list').textContent.includes('больше нет')`), false)
})

// ---------- somebody else changes the same lists ----------

check('правило, материал и «Убрать» не стирают того, что тем временем добавил кто-то другой', '', DESK, async (page, world) => {
  await openCrew(page, 'shop')
  const now = () => world.knows.read('shop'), was = now()
  await press(page, 'knows-rules-add')
  await type(page, 'knows-rule-input', 'Моё правило')
  world.knows.change('shop', { rules: ['Правило агента', ...was.rules], knowledge: [{ name: 'От агента', where: '~/shop/new.md' }, ...was.knowledge] })
  await press(page, 'knows-rule-save')
  await page.until(`document.activeElement.id === 'knows-rules-add'`)
  assert.deepEqual(now().rules, ['Правило агента', ...was.rules, 'Моё правило'])
  assert.deepEqual(await page.run(`[...document.querySelectorAll('#knows-rules-list .knows-text')].map(node => node.textContent)`), now().rules, 'the page shows what there is')

  // The place in the list is another one by now.
  await press(page, 'knows-rule-edit-1')
  await page.until(`${by('knows-rule-input')}?.value === ${JSON.stringify(was.rules[0])}`)
  await type(page, 'knows-rule-input', 'Папку legacy можно')
  world.knows.change('shop', { rules: now().rules.slice(1) })
  await press(page, 'knows-rule-save')
  await page.until(`document.getElementById('knows-rules-list').textContent.includes('Папку legacy можно')`)
  assert.deepEqual(now().rules, ['Папку legacy можно', was.rules[1], 'Моё правило'])

  await press(page, 'knows-material-drop-1')
  world.knows.change('shop', { knowledge: [{ name: 'Ещё один', where: '~/shop/more.md' }, ...now().knowledge] })
  await press(page, 'knows-material-drop-1')
  await page.until(`document.getElementById('knows-materials-list').textContent.includes('Ещё один')`)
  assert.deepEqual(now().knowledge.map(({ name }) => name), ['Ещё один', 'От агента', ...was.knowledge.slice(1).map(({ name }) => name)])
})

check('событие, которое пришло сразу после чтения, не теряется: список перечитывается сам', '', DESK, async (page, world) => {
  await openCrew(page, 'shop')
  world.knows.change('shop', { rules: ['Правило от агента'] })
  await seen(page, fresh(world))
  await page.until(`document.getElementById('knows-rules-list').textContent.includes('Правило от агента')`)
})

check('папка без косой черты названа папкой', '', DESK, async (page, world) => {
  const read = world.knows.read
  world.knows.read = crew => ({ ...read(crew), knowledge: [{ name: 'Документы', where: '~/shop/docs', folder: true }] })
  await openCrew(page, 'shop')
  assert.equal(await page.run(`document.querySelector('.knows-kind').textContent`), 'Папка')
})

// ---------- refusals ----------

check('отказ сервера сказан его словами на странице, а введённое не теряется', '', DESK, async page => {
  await openCrew(page, 'shop')
  calls = []
  try {
    refusal = 'Правило не подходит этой команде: так нельзя'
    await press(page, 'knows-rules-add')
    await page.until(`document.activeElement.id === 'knows-rule-input'`)
    await type(page, 'knows-rule-input', 'Очень важное правило')
    await press(page, 'knows-rule-save')
    await page.until(by('knows-rules-wrong'))
    assert.equal(await page.run(`${by('knows-rules-wrong')}.textContent`), refusal)
    assert.equal(await page.run(`${by('knows-rules-wrong')}.hidden`), false)
    assert.equal(await page.run(`${by('knows-rules-wrong')}.getBoundingClientRect().height > 0`), true, 'the refusal is seen on the page')
    assert.deepEqual(await page.run(`[${by('knows-rule-input')}.value, Boolean(${by('knows-rule-save')})]`), ['Очень важное правило', true])
    assert.equal(await page.run(`document.getElementById('toast').hidden`), true, 'not a toast')
    assert.equal(calls.length, 1)

    await press(page, 'knows-rule-cancel')
    refusal = 'Материал не сохранён: файл закрыт для этой команды'
    await press(page, 'knows-materials-add')
    await page.until(`document.activeElement.id === 'knows-material-title'`)
    await type(page, 'knows-material-title', 'Закрытый файл')
    await type(page, 'knows-material-where', '~/shop/secrets/key.txt')
    await type(page, 'knows-material-when', 'Никогда')
    await press(page, 'knows-material-save')
    await page.until(by('knows-materials-wrong'))
    assert.equal(await page.run(`${by('knows-materials-wrong')}.textContent`), refusal)
    assert.equal(await page.run('document.activeElement.id'), 'knows-material-where', 'the place is what has to be mended')
    assert.deepEqual(await page.run(`[${by('knows-material-title')}.value, ${by('knows-material-where')}.value, ${by('knows-material-when')}.value]`), ['Закрытый файл', '~/shop/secrets/key.txt', 'Никогда'])
    assert.ok(!await page.run(`document.getElementById('knows-materials-list').textContent.includes('Закрытый файл')`))

    refusal = undefined
    await press(page, 'knows-material-save')
    await page.until(`document.getElementById('knows-materials-list').textContent.includes('Закрытый файл')`)
    assert.equal(await page.run(by('knows-materials-wrong')), null)
  } finally { refusal = undefined }
})

check('без связи ошибка сказана понятными словами и введённое остаётся', '', DESK, async page => {
  await openCrew(page, 'shop')
  await press(page, 'knows-rules-add')
  await page.until(`document.activeElement.id === 'knows-rule-input'`)
  await type(page, 'knows-rule-input', 'Правило без связи')
  await page.run(`window.realFetch = window.fetch; window.fetch = (...args) => String(args[0]).includes('/api/crews/shop') && args[1]?.method === 'PATCH' ? Promise.reject(new TypeError('Failed to fetch')) : window.realFetch(...args)`)
  await press(page, 'knows-rule-save')
  await page.until(by('knows-rules-wrong'))
  assert.equal(await page.run(`${by('knows-rules-wrong')}.textContent`), 'Нет связи с RunMarshal. Проверьте, что он запущен, и попробуйте ещё раз.')
  assert.equal(await page.run(`${by('knows-rule-input')}.value`), 'Правило без связи')
  await page.run(`window.fetch = window.realFetch`)
  await press(page, 'knows-rule-cancel')
})

// ---------- what the crew remembers ----------

check('прошлая задача скрывается и возвращается, и это остаётся после повторного открытия', '', DESK, async (page, _world, again) => {
  await openCrew(page, 'shop')
  await press(page, 'knows-deed-hide-0')
  await page.until(by('knows-deed-show-0'))
  assert.deepEqual(calls[0], { method: 'POST', path: '/api/tasks/r1/forget', body: { on: true } })
  await page.until(`document.querySelectorAll('#knows-memory-list .knows-deed')[0].classList.contains('hidden')`)
  assert.equal(await page.run(`document.querySelectorAll('#knows-memory-list .knows-deed')[0].querySelector('.knows-one').textContent`), 'Починить оплату с телефона — принято, вчера · скрыта')
  assert.equal(await page.run(`document.querySelectorAll('#knows-memory-list .knows-deed')[0].querySelector('button').textContent`), 'Вернуть')

  await again()
  await openCrew(page, 'shop')
  await page.until(by('knows-deed-show-0'))
  assert.equal(await page.run(`document.querySelectorAll('#knows-memory-list .knows-deed')[0].classList.contains('hidden')`), true)
  calls = []
  await press(page, 'knows-deed-show-0')
  await page.until(by('knows-deed-hide-0'))
  assert.deepEqual(calls[0], { method: 'POST', path: '/api/tasks/r1/forget', body: { on: false } })
  await page.until(`!document.querySelectorAll('#knows-memory-list .knows-deed')[0].classList.contains('hidden')`)
  assert.equal(await page.run(`document.querySelectorAll('#knows-memory-list .knows-deed')[0].querySelector('button').textContent`), 'Скрыть')
  assert.equal(await page.run(`document.querySelectorAll('#knows-memory-list .knows-deed')[0].querySelector('.knows-one').textContent`), 'Починить оплату с телефона — принято, вчера')

  await again()
  await openCrew(page, 'shop')
  await page.until(by('knows-deed-hide-0'))
  assert.equal(await page.run(`document.querySelectorAll('#knows-memory-list .knows-deed')[0].classList.contains('hidden')`), false)
})

check('если прошлое не прочиталось, сказано почему, а не «прошлых задач нет»', '', DESK, async (page, world) => {
  await page.run(`window.realFetch = window.fetch; window.fetch = (...args) => String(args[0]).includes('/memory') ? Promise.reject(new TypeError('Failed to fetch')) : window.realFetch(...args)`)
  await openCrew(page, 'shop')
  await page.until(by('knows-memory-unread'))
  assert.equal(await page.run(`${by('knows-memory-unread')}.textContent`), 'Нет связи с RunMarshal. Проверьте, что он запущен, и попробуйте ещё раз.')
  assert.equal(await page.run(`Boolean(${by('knows-memory-refresh')})`), false)
  assert.equal(await page.run(`document.querySelectorAll('#knows-rules-list .knows-text').length`), 2, 'the rest is there')
})

// ---------- empty parts ----------

check('пустые части показывают одну строку-пояснение и кнопку', 'n=2', DESK, async page => {
  await openCrew(page, 'bot')
  const parts = await page.run<{ id: string, empty: number, rows: number, text: string | undefined, buttons: string[] }[]>(
    `[...document.querySelectorAll('#knows .knows-part')].map(part => ({ id: part.id, empty: part.querySelectorAll('.knows-empty').length, rows: part.querySelectorAll('.knows-row').length, text: part.querySelector('.knows-empty p')?.textContent, buttons: [...part.querySelectorAll('.knows-empty button')].map(node => node.textContent) }))`)
  assert.deepEqual(parts.map(part => part.id), ['knows-rules', 'knows-materials', 'knows-memory'])
  for (const part of parts) {
    assert.equal(part.empty, 1, `${part.id}: one explanation`)
    assert.equal(part.rows, 0, `${part.id}: nothing else`)
    assert.ok(part.text && part.text.length > 10, `${part.id}: says what this is`)
    assert.equal(part.buttons.length, 1, `${part.id}: one button`)
  }
  assert.deepEqual(parts.map(part => part.buttons[0]), ['Добавить', 'Добавить', 'Обновить'])

  await press(page, 'knows-rules-add')
  await page.until(`document.activeElement.id === 'knows-rule-input'`)
  await press(page, 'knows-rule-cancel')
  await page.until(`document.activeElement.id === 'knows-rules-add'`)
  await press(page, 'knows-materials-add')
  await page.until(`document.activeElement.id === 'knows-material-title'`)
  await press(page, 'knows-material-cancel')
  await page.until(`document.activeElement.id === 'knows-materials-add'`)
})

// ---------- phone, themes, keyboard ----------

const contrast = `(() => {
  const parse = color => { const m = color.match(/rgba?\\(([^)]+)\\)/); if (!m) return [0, 0, 0, 0]; const p = m[1].split(/[ ,/]+/).map(Number); return [p[0], p[1], p[2], p[3] ?? 1] }
  const light = rgb => rgb.map(v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((s, v, i) => s + v * [.2126, .7152, .0722][i], 0)
  const bgOf = node => { for (let n = node; n; n = n.parentElement) { const [r, g, b, a] = parse(getComputedStyle(n).backgroundColor); if (a > 0) return [r, g, b] } return [255, 255, 255] }
  const bad = []
  for (const node of [document.getElementById('knows'), ...document.querySelectorAll('#knows *')]) {
    if (!node.offsetWidth || !node.offsetHeight) continue
    if (![...node.childNodes].some(child => child.nodeType === 3 && child.textContent.trim())) continue
    const [r, g, b] = parse(getComputedStyle(node).color), bg = bgOf(node)
    const [a, b2] = [light([r, g, b]), light(bg)].sort((x, y) => y - x)
    const ratio = (a + .05) / (b2 + .05)
    if (ratio < 4.5) bad.push([node.textContent.trim().slice(0, 40), ratio])
  }
  return bad
})()`

for (const [size, place] of [[DESK, 'desktop'], [PHONE, 'phone']] as const) for (const theme of ['light', 'dark'] as const) {
  check(`обе темы и ширина ${size[0]} px: всё видно, текст читается, горизонтальной прокрутки нет, ${place}, ${theme}`, '', size, async page => {
    await openCrew(page, 'shop')
    const panelFits = await page.run(`document.getElementById('drawer').scrollWidth <= document.getElementById('drawer').clientWidth`)
    assert.equal(panelFits, true, 'the panel scrolls only down')
    if (size === PHONE) assert.equal(await page.run('document.documentElement.scrollWidth'), 390, 'nothing sticks out on a phone')
    assert.deepEqual(await page.run(`(() => { const panel = document.getElementById('drawer').getBoundingClientRect(); return [...document.querySelectorAll('#knows *')].filter(node => node.offsetWidth && node.getBoundingClientRect().right > panel.right + 0.5).map(node => node.id || node.className || node.tagName) })()`), [], 'nothing sticks out of the panel')
    assert.deepEqual(await page.run(contrast), [], 'every text is readable')
    await page.run(`document.getElementById('knows').scrollIntoView({ block: 'start' })`)
    await pause(80)
    await picture(page, `knows-${place}-${theme}`)
  }, theme)
}

check('с клавиатуры: Enter сохраняет, Esc отменяет и возвращает фокус, граф обновляется без потери набранного', '', DESK, async (page, world) => {
  await openCrew(page, 'shop')
  calls = []

  await page.run(`${by('knows-rules-add')}.focus()`)
  await page.key(...ENTER)
  await page.until(`document.activeElement.id === 'knows-rule-input'`)
  assert.equal(await page.run(`${by('knows-rule-input')}.placeholder`), 'Папку legacy не трогать')
  await page.write('Правило с клавиатуры')
  await seen(page, fresh(world))
  await pause(150)
  assert.deepEqual(await page.run(`[document.activeElement.id, document.activeElement.value]`), ['knows-rule-input', 'Правило с клавиатуры'], 'the graph refresh keeps what is typed and the focus')
  await page.key('Escape', 27)
  await page.until(`document.activeElement.id === 'knows-rules-add'`)
  assert.equal(await page.run(by('knows-rule-input')), null)
  assert.equal(calls.some(call => call.method === 'PATCH'), false, 'Esc changes nothing')

  await page.key(...ENTER)
  await page.until(`document.activeElement.id === 'knows-rule-input'`)
  await page.write('Правило с клавиатуры')
  await page.key(...ENTER)
  await page.until(`document.getElementById('knows-rules-list').textContent.includes('Правило с клавиатуры')`)
  assert.deepEqual((await made(1))[0], { method: 'PATCH', path: '/api/crews/shop', body: { rules: ['Папку legacy не трогать', 'Цены показывать в рублях без копеек', 'Правило с клавиатуры'] } })
  assert.equal(await page.run('document.activeElement.id'), 'knows-rules-add', 'the focus is back on the button')

  await page.run(`${by('knows-rule-edit-2')}.focus()`)
  await page.key(...ENTER)
  await page.until(`document.activeElement.id === 'knows-rule-input'`)
  await page.write(' не сохранять')
  await page.key('Escape', 27)
  await page.until(`document.activeElement.id === 'knows-rule-edit-2'`)
  assert.equal(await page.run(`document.getElementById('knows-rules-list').textContent.includes('не сохранять')`), false)

  // A redraw of the page from a new graph keeps the focus on its button.
  await pause(5200)
  await page.run(`${by('knows-rule-edit-1')}.focus()`)
  await seen(page, fresh(world))
  await pause(200)
  assert.equal(await page.run('document.activeElement.id'), 'knows-rule-edit-1')

  await page.run(`${by('knows-materials-add')}.focus()`)
  await page.key(...ENTER)
  await page.until(`document.activeElement.id === 'knows-material-title'`)
  await page.write('Материал с клавиатуры')
  await page.key(...TAB)
  assert.equal(await page.run('document.activeElement.id'), 'knows-material-where')
  await page.write('~/shop/docs/keyboard.md')
  await page.key(...ENTER)
  await page.until(`document.getElementById('knows-materials-list').textContent.includes('Материал с клавиатуры')`)
  assert.equal(await page.run('document.activeElement.id'), 'knows-materials-add')
  assert.equal((await made(2))[1]!.body.knowledge.at(-1).name, 'Материал с клавиатуры')

  await page.run(`${by('knows-material-edit-0')}.focus()`)
  await page.key(...ENTER)
  await page.until(`document.activeElement.id === 'knows-material-title'`)
  await page.write('!')
  await page.key('Escape', 27)
  await page.until(`document.activeElement.id === 'knows-material-edit-0'`)
  assert.equal(await page.run(`document.getElementById('knows-materials-list').textContent.includes('!')`), false)

  assert.deepEqual(await page.run(`[...document.querySelectorAll('#knows :is(input, textarea, select)')].filter(node => node.offsetWidth && !node.labels.length && !node.ariaLabel).map(node => node.id)`), [], 'every field has a name')
  assert.deepEqual(await page.run(`[...document.querySelectorAll('#knows button')].filter(node => node.offsetWidth && (node.tabIndex < 0 || node.disabled)).map(node => node.id)`), [], 'every action is reachable from the keyboard')
})

import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { after, before, test } from 'node:test'
import { ensureToken, startServer } from '../src/server.ts'
import type { Deps } from '../src/server.ts'
import type { AgentEvent, RunRequest } from '../src/types.ts'
import { hasChrome, openChrome, type Page } from './chrome.ts'
import { DONE, end, folder, say, sleep, world } from './world.ts'

// The common thing on the real page with the real service: src/server.ts, its runner, git and invented agents.
// web/demo.ts only plays the service, so whatever the two would understand differently shows here.

let chrome: Awaited<ReturnType<typeof openChrome>>
before(async () => { if (hasChrome) chrome = await openChrome() })
after(async () => { if (hasChrome) await chrome.close() })

const json = (value: unknown) => '```json\n' + JSON.stringify(value) + '\n```\nBATON: DONE'
const agreement = (path: string) => ({
  text: `Сайт берёт людей у сервера по GET ${path}.`,
  examples: [`GET ${path} -> []`],
  parts: [{ crew: 'front', title: 'Страница людей', text: 'Покажи людей', after: [] }, { crew: 'Бэк', title: 'Список людей', text: 'Отдай людей', after: [1] }],
  done: ['Сайт показывает людей с сервера'],
})
const PLAN = json({ steps: [{ who: 'Мастер', title: 'Сделать часть', text: 'Сделай часть', after: [] }], done: ['Часть сделана'], review: false })
const PASSED = { criteria: [{ n: 1, met: 'yes', how: 'Открыл сайт, люди есть' }], findings: [] }
const FOUND = { criteria: [{ n: 1, met: 'no', how: 'Список пуст' }], findings: [{ crew: 'back', serious: true, file: 'people.txt', text: 'Сервер отдаёт пустой список' }] }

interface Agents {
  agree: object[]           // what the common lead answers, one by one, the last again and again
  joint?: object[]
  part?: (plan: boolean, crew: 'front' | 'back', prompt: string) => string | undefined // what a crew says instead of its work
}

async function stand(t: { after(done: () => Promise<void>): void }, agents: Agents) {
  const dirs = { front: folder(), back: folder(), plain: folder(false) }
  // Everybody waits for his turn, so that the page is looked at in every phase.
  const turns: Record<string, number> = {}, taken: Record<string, number> = {}
  const go = (who: string, times = 1) => { turns[who] = (turns[who] ?? 0) + times }
  const turn = async (who: string, { signal }: RunRequest): Promise<number> => {
    while ((turns[who] ?? 0) <= (taken[who] ?? 0)) {
      if (signal.aborted) return -1
      await sleep(10)
    }
    return taken[who] = (taken[who] ?? 0) + 1
  }
  const ai = async function* (request: RunRequest): AsyncGenerator<AgentEvent> {
    const { prompt, dir } = request
    const kind = prompt.includes('Прочитай все проекты и напиши договорённость') ? 'agree' : prompt.includes('Проверь все части вместе') ? 'joint' : undefined
    if (kind) {
      const call = await turn(kind, request), answers = agents[kind] ?? [PASSED]
      if (call > 0) yield say(json(answers[Math.min(call, answers.length) - 1]))
      yield end
      return
    }
    const crew = dir.includes(basename(dirs.back)) ? 'back' : 'front', plan = prompt.startsWith('Ты ведущий команды')
    const call = plan ? 0 : await turn(crew, request), other = call < 0 ? undefined : agents.part?.(plan, crew, prompt)
    if (call < 0) return void (yield end)
    if (other !== undefined || plan) { yield say(other ?? PLAN); yield end; return }
    writeFileSync(join(dir, 'a.txt'), `${crew} ${call}\n`)
    writeFileSync(join(dir, 'people.txt'), `Аня, ${crew} ${call}\n`)
    yield* DONE
  }
  const crew = (name: string, project: string) => ({ name, project, copy: 'folder', limits: { review: 'never' } })
  const w = world({ ai }, {
    teams: { default: ['ai'] }, roles: Object.fromEntries(['lead', 'builder', 'reviewer'].map(role => [role, { agents: ['ai'] }])),
    crews: { front: crew('Фронт', dirs.front), back: crew('Бэк', dirs.back), plain: crew('Черновик', dirs.plain) },
  }, undefined, 6000)
  for (const [from, to] of [['front', 'back'], ['back', 'front'], ['front', 'plain'], ['plain', 'front']] as const) w.store.addLink({ id: `${from}-${to}`, from, to, createdAt: Date.now() })
  w.runner.start()
  const none = async function* () { yield* [] }
  const server = await startServer({ store: w.store, health: w.health, live: w.live, runner: w.runner, engine: { run: none }, protocols: { chat: {}, responses: {}, messages: {} }, callUpstream: none } as unknown as Deps, { port: 0 })
  const page = await chrome.open('about:blank', 1440, 900)
  t.after(async () => { await page.close(); await server.close() })
  await page.say('Page.enable')
  await page.say('Page.addScriptToEvaluateOnNewDocument', { source: `window.wrongs = []; addEventListener('error', event => wrongs.push(event.message)); addEventListener('unhandledrejection', event => wrongs.push(String(event.reason)))` })
  const { url } = await (await fetch(`http://127.0.0.1:${server.port}/api/ui`, { method: 'POST', headers: { authorization: `Bearer ${ensureToken()}` } })).json() as { url: string }
  await page.say('Page.navigate', { url })
  await page.until(`document.querySelectorAll('.marks [data-id]').length >= 3 && document.getElementById('graph').dataset.still`)
  const goal = () => w.store.listTasks({ top: true }).find(({ mode }) => mode === 'goal')!
  return { ...w, dirs, go, page, goal }
}

const seen = (selector: string) => `document.querySelector(${JSON.stringify(selector)})?.checkVisibility()`
const says = (selector: string, words: string) => `${seen(selector)} && document.querySelector(${JSON.stringify(selector)}).textContent.includes(${JSON.stringify(words)})`
const text = (page: Page, selector: string) => page.run<string>(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`)
async function press(page: Page, name: string, inside: string): Promise<void> {
  const find = `[...document.querySelectorAll('${inside} button')].find(node => node.checkVisibility() && !node.disabled && node.textContent === ${JSON.stringify(name)})`
  await page.until(find)
  await page.run(`${find}.click()`)
}
async function type(page: Page, id: string, value: string): Promise<void> {
  await page.until(seen(`#${id}`))
  await page.run(`document.getElementById('${id}').focus()`)
  await page.write(value)
}
async function begin(page: Page, crews: string[], words: string): Promise<void> {
  await page.run(`for (const id of ${JSON.stringify(crews)}) document.querySelector('.marks [data-id="' + id + '"]').dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))`)
  await press(page, 'Общее дело', '#picked')
  await type(page, 'goal-text', words)
  await press(page, 'Начать общее дело', '#panel')
}
const track = (crew: string) => `#course .goal-track[data-crew="${crew}"]`
const reject = async (page: Page) => {
  await press(page, 'Отклонить всё', '#panel')
  await press(page, 'Точно удалить работу всех команд?', '#panel')
}

const live = (name: string, agents: Agents, body: (all: Awaited<ReturnType<typeof stand>>) => Promise<void>) =>
  test(name, { skip: !hasChrome && 'needs Google Chrome', timeout: 120_000 }, async t => {
    const all = await stand(t, agents)
    await body(all)
    assert.deepEqual((await all.page.run<string[]>('wrongs')).filter(one => !one.includes('ResizeObserver loop')), [], 'nothing has gone wrong unseen')
  })

live('a common thing goes on the page from two crews to one acceptance: question, agreement, correction, parts, findings, changes', {
  agree: [{ questions: ['По какому адресу сервер отдаёт людей?'] }, agreement('/people'), agreement('/api/people')],
  joint: [FOUND, PASSED],
}, async ({ page, go, goal, dirs, store }) => {
  await begin(page, ['front', 'back'], 'Сайт показывает людей с сервера')
  await page.until(says('#goal-route-text', 'Сайт показывает людей с сервера'))
  await page.until(says('.goal-route-line', 'Общий ведущий пишет договорённость'))
  assert.match(await text(page, track('front')), /Фронт.*Ждёт договорённости/)
  assert.equal(await page.run(`document.querySelectorAll('.marks [data-goal="true"]').length`), 2)

  // The common lead asks, and the answer comes back to him.
  go('agree')
  await page.until(says('.goal-route-line', 'По какому адресу сервер отдаёт людей?'))
  await page.run(`document.querySelector('#panel .close').click()`)
  await press(page, 'Ответить', '#course')
  await type(page, 'goal-fix', 'По адресу /people')
  await press(page, 'Отправить', '#panel')
  await page.until(says('#goal-done', 'Ответ передан'))
  await page.until(says('.goal-route-line', 'Общий ведущий пишет договорённость'))

  // The agreement as it is, and the only correction of it.
  go('agree')
  await page.until(says('#goal-agreement-text', 'GET /people.'))
  assert.match(await text(page, '#panel .goal-agreement-more'), /GET \/people -> \[\].*Сайт показывает людей с сервера/)
  await page.until(`${seen(`${track('front')} .goal-step`)} && ${says(track('back'), 'Ещё не начата')}`)
  const [first] = store.goalParts(goal().id)
  await type(page, 'goal-fix', 'Адрес теперь /api/people')
  await press(page, 'Отправить', '#panel')
  await page.until(says('#goal-done', 'перепишет договорённость'))
  go('agree')
  await page.until(says('#goal-agreement-text', 'GET /api/people.'))
  await page.until(says('#goal-hint', 'больше её менять нельзя'))
  await page.until(`document.getElementById('goal-done').hidden`) // it has been rewritten, so nothing is promised any more
  assert.equal(await page.run(`Boolean(${seen('#goal-fix')})`), false, 'a third version is not offered')
  assert.equal(store.getTask(first!.id)!.goal, undefined, 'the first part has been replaced')

  // Each crew has a track of its own steps.
  await page.until(`${says(track('front'), 'Страница людей')} && ${says(`${track('front')} .goal-step.current`, 'Сделать часть')}`)
  assert.equal(await page.run(`document.getElementById('goal-accept-open').disabled`), true)
  go('front')
  await page.until(`[...document.querySelectorAll('${track('front')} .goal-step')].every(node => node.dataset.state === 'done') && ${seen(`${track('back')} .goal-step`)}`)

  // The common check finds something, the crew mends it, the next one passes.
  go('back')
  go('joint')
  await page.until(says('.goal-joint', '1 замечание, команды исправляют'))
  await page.until(says('#panel .goal-findings', 'Бэк. people.txt: Сервер отдаёт пустой список'))
  go('back')
  await page.until(says('.goal-joint', 'круг 2'))
  go('joint')
  await page.until(says('.goal-joint', 'Прошла, круг 2'))

  // Every change is seen before the only acceptance.
  await page.run(`document.querySelector('#panel .close').click()`)
  await press(page, 'Приёмка', '#course')
  await page.until(`document.querySelectorAll('#goal-preview .goal-part').length === 2 && !document.getElementById('goal-accept').disabled`)
  const preview = await text(page, '#goal-preview')
  for (const words of ['Проверено 1 пункт: всё сошлось', 'Сайт показывает людей с сервера', 'Фронт', 'Бэк', dirs.front, dirs.back, 'people.txt', 'a.txt']) assert.ok(preview.includes(words), `no "${words}" in ${preview}`)
  const folded = await text(page, '#goal-preview .fact summary')
  assert.ok(folded.includes('Сайт показывает людей с сервера') && !folded.includes('Открыл сайт, люди есть'), `the check is folded at first: ${folded}`)
  await page.run(`document.querySelector('#goal-preview .fact summary').click()`)
  await page.until(says('#goal-preview .fact-full', 'Открыл сайт, люди есть'))
  await page.run(`document.querySelector('#goal-preview [data-crew=back] .files-block summary').click()`)
  await page.until(`document.querySelector('#goal-preview [data-crew=back] .files-block').open`)
  await page.run(`document.querySelector('#goal-preview [data-crew=back] .file summary').click()`)
  await page.until(says('#goal-preview [data-crew=back] .code .plus', 'back 2'))
  assert.equal(existsSync(join(dirs.front, 'people.txt')) || existsSync(join(dirs.back, 'people.txt')), false, 'nothing is in the projects yet')

  // His own edit in the way: a refusal in words, nothing is moved, and he may press again.
  writeFileSync(join(dirs.back, 'a.txt'), 'owner\n')
  await press(page, 'Принять всё', '#panel')
  await page.until(says('#goal-error', 'изменены те же места'))
  await page.until(says('#panel .goal-state', 'Приёмка не прошла'))
  assert.equal(readFileSync(join(dirs.front, 'a.txt'), 'utf8'), 'one\n')
  writeFileSync(join(dirs.back, 'a.txt'), 'one\n')
  await press(page, 'Принять всё', '#panel')
  await page.until(says('#panel .goal-state', 'Дело принято'))
  assert.equal(goal().goalState?.phase, 'accepted')
  assert.equal(readFileSync(join(dirs.front, 'people.txt'), 'utf8'), 'Аня, front 1\n')
  assert.equal(readFileSync(join(dirs.back, 'people.txt'), 'utf8'), 'Аня, back 2\n')
  assert.equal(await page.run(`Boolean(${seen('#goal-reject')} || ${seen('#goal-accept')})`), false, 'nothing is left to decide')
  await page.until(`!document.getElementById('course').classList.contains('showing-goal') && !document.querySelector('.marks [data-goal="true"]')`)
})

live('the service refuses in words at the form, and a common thing that has stopped says why and is rejected', {
  agree: [agreement('/people')], part: (plan, crew, prompt) => plan && crew === 'back' && !prompt.includes('Порт 8080') ? json({ questions: ['Какой порт?'] }) : undefined, joint: [FOUND],
}, async ({ page, go, goal, dirs, store }) => {
  await begin(page, ['front', 'plain'], 'Сделайте вместе')
  await page.until(says('#goal-error', 'без git'))
  assert.equal(await page.run(`document.getElementById('goal-text').value`), 'Сделайте вместе')
  assert.equal(goal(), undefined)
  await page.run(`document.querySelector('#panel .close').click()`)
  await page.run(`document.querySelector('#picked .away').click()`)

  await begin(page, ['front', 'back'], 'Сайт показывает людей')
  go('agree')
  go('front')
  // A question of a crew inside its part is answered to that crew, and the thing goes on.
  await page.until(says(track('back'), 'Какой порт?'))
  assert.equal(await page.run(`document.querySelector('${track('back')}').dataset.state`), 'you')
  assert.equal(goal().goalState?.error, undefined)
  await page.run(`document.querySelector('.marks [data-id="back"]').click()`)
  await type(page, 'say', 'Порт 8080')
  await page.key('Enter', 13, '\r')
  await page.until(says(`${track('back')} .goal-step.current`, 'Сделать часть'))

  await press(page, 'Договорённость', '#course')
  await reject(page)
  await page.until(says('#panel .goal-state', 'Дело отклонено'))
  assert.equal(goal().goalState?.phase, 'rejected')
  assert.ok(store.goalParts(goal().id).every(part => part.state === 'stopped' && part.copy?.end === 'rejected'))
  assert.equal(existsSync(join(dirs.front, 'people.txt')), false)
  await page.until(`!document.getElementById('course').classList.contains('showing-goal')`)
})

live('findings of the second round stop the common thing, and the page says so', { agree: [agreement('/people')], joint: [FOUND] }, async ({ page, go }) => {
  await begin(page, ['front', 'back'], 'Сайт показывает людей')
  for (const [who, times] of [['agree', 1], ['front', 1], ['back', 2], ['joint', 2]] as const) go(who, times)
  await page.until(says('.goal-route-line', 'Остановлено: Общая проверка нашла замечания и во втором круге'))
  assert.match(await text(page, '.goal-joint'), /1 замечание, круг 2, дальше решаете вы/)
  assert.match(await text(page, '#panel .goal-findings'), /Бэк\. people\.txt/)
  // The check has said its word, and he may take the work as it is.
  await page.until(`!document.getElementById('goal-accept').disabled`)
  assert.match(await text(page, '#goal-acceptance'), /Работу можно принять и такой/)
  await press(page, 'Принять всё', '#panel')
  await page.until(says('#panel .goal-state', 'Дело принято'))
})

live('when one crew is enough, its ordinary task is on the page with its own acceptance', { agree: [{ one: 'Бэк' }] }, async ({ page, go, goal, store }) => {
  await begin(page, ['front', 'back'], 'Поправь список людей')
  go('agree')
  await page.until(says('#panel .goal-state', 'Одной команды достаточно: «Бэк»'))
  await page.until(`!document.getElementById('course').classList.contains('showing-goal') && ${says('#route-head', 'Поправь список людей')}`)
  assert.equal(await page.run(`Boolean(${seen('#goal-reject')})`), false)
  await press(page, 'Открыть задачу команды', '#panel')
  await page.until(says('#panel .goal-links', 'Одной команды достаточно'))
  go('back')
  await page.until(`[...document.querySelectorAll('#panel button.person')].some(node => node.textContent.includes('Поправь список людей'))`)
  assert.equal(store.getTask(goal().goalState!.one!.task)!.copy?.end, undefined, 'it waits for its own acceptance')
  assert.match(await text(page, '#panel .goal-links'), /Одной команды достаточно/)
})

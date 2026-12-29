import { tr } from './language.ts'
import type { Through, ThroughItem } from '../src/types.ts'
import { act, el, focusOn } from './parts.ts'
import type { Form } from './settings.ts'

// AIs that only opencode can reach. It takes opencode seconds to answer, so it is asked when the owner opens the list.

const FRESH = 5000 // the daemon remembers for longer, but knows when somebody signs in
// The panel is drawn anew at any change, so what goes on here is kept outside of it.
let known: { answer: Through, at: number } | undefined
let asking: Promise<void> | undefined
let trying: string | undefined              // the service that is being tried now
const picked = new Map<string, string>()    // the model chosen and not connected yet
const refused = new Map<string, string>()
const wanted = new Set<string>()            // ticked before a model was chosen
let draw = () => {}
const dollars = (usd: number) => `$${String(Math.round(usd * 100) / 100).replace('.', ',')}`

export function through(form: Form): HTMLElement {
  const { host } = form
  const list = el('div', 'through')

  const load = (fresh = false) => asking ??= host.api(`/api/through${fresh ? '?fresh=1' : ''}`)
    .then((answer: Through) => { known = { answer, at: Date.now() } }, error => { known = { answer: { items: [], gateway: [], error: tr`Не получилось узнать: ${error.message}` }, at: 0 } })
    .finally(() => { asking = undefined; draw() })

  async function send(item: ThroughItem, change: object): Promise<void> {
    const { id } = item
    wanted.delete(id)
    refused.delete(id)
    trying = id
    draw()
    await host.attempt(async () => {
      try {
        const { through, status, message } = await host.api('/api/through', 'POST', { service: id, ...change })
        known = { answer: through, at: Date.now() }
        if (status === 'failed') refused.set(id, message)
        else picked.delete(id)
        return { message }
      } catch (error) {
        refused.set(id, (error as Error).message)
        throw error
      } finally {
        trying = undefined
      }
    })
    draw()
  }

  function row(item: ThroughItem): HTMLElement {
    const { id, name, state, why, models, marks, on, wallet, apart, rests } = item
    const model = picked.get(id) ?? item.model ?? ''
    const box = el('input')
    box.type = 'checkbox'
    box.id = `set-through-${id}`
    box.checked = on || wanted.has(id) || trying === id
    // Whoever is connected may always be switched off.
    box.disabled = trying !== undefined || (state === 'blocked' && !on)
    const select = el('select', '', !model && el('option', '', tr('Выберите модель')), ...models.map(name => {
      const known = marks[name]
      const option = el('option', '', [name, known && String(Math.round(known.code)), known?.in !== undefined && known.out !== undefined && `${dollars(known.in)}/${dollars(known.out)}`].filter(Boolean).join(' · '))
      option.value = name
      option.selected = name === model
      return option
    }))
    if (!model) (select.firstElementChild as HTMLOptionElement).value = ''
    select.id = `set-through-${id}-model`
    select.ariaLabel = tr`Модель ${name}`
    select.disabled = trying !== undefined
    box.onchange = () => {
      if (on) return void send(item, { on: false })
      if (select.value) return void send(item, { model: select.value })
      wanted[box.checked ? 'add' : 'delete'](id)
      draw()
      if (box.checked) focusOn(document.getElementById(select.id))
    }
    select.onchange = () => {
      picked.set(id, select.value)
      if (on || wanted.has(id)) void send(item, { model: select.value })
    }
    const own = el('input')
    own.type = 'checkbox'
    own.id = `set-through-${id}-own`
    own.checked = apart === true
    own.disabled = trying !== undefined
    own.onchange = () => send(item, { apart: own.checked })
    const now = trying === id ? tr('Проверяю одним коротким запросом. Это до полутора минут') : refused.get(id) ?? why
      ?? (wanted.has(id) ? tr('Выберите модель, и я подключу') : on ? rests ? tr`Подключён, но отдыхает: вернётся ${rests}` : tr('Подключён, стоит на графе и в общей очереди') : state === 'signed' ? tr('Вход есть') : tr('Входа не видно. Отметьте, и я проверю одним коротким запросом'))
    return el('div', 'field', el('label', 'permit-row', box, el('span', '', name, el('span', 'small', now))),
      state !== 'blocked' && select,
      wallet && (on || state !== 'blocked') && el('p', 'small', apart ? tr`Лимит считается отдельно от «${wallet}».` : tr`Лимит общий с «${wallet}»: кончится у одного, отдохнут оба.`),
      wallet && on && el('label', 'permit-row', own, tr('Это другая подписка')))
  }

  draw = () => {
    if (!known) return list.replaceChildren(el('p', 'small', tr('Спрашиваю у opencode, это несколько секунд…')))
    const { items, gateway, error } = known.answer
    const held = list.contains(document.activeElement) ? document.activeElement!.id : ''
    const [unseen, rest] = [items.filter(({ state, on }) => state === 'unseen' && !on), items.filter(({ state, on }) => state !== 'unseen' || on)]
    const again = act(tr('Посмотреть заново'), 'back', () => load(true))
    again.id = 'set-through-again'
    list.replaceChildren(...[
      error ? el('p', 'small', error) : !rest.length && el('p', 'small', tr('В opencode пока никуда не вошли.')),
      ...rest.map(row),
      unseen.length > 0 && form.fold('through-unseen', tr`Ещё ${unseen.length} без видимого входа`, () => unseen.map(row)),
      items.some(({ marks }) => Object.keys(marks).length) && el('p', 'small', tr('Рядом с моделью оценка за код и цена миллиона токенов, на входе и на выходе: Artificial Analysis, через OpenRouter.')),
      gateway.length > 0 && el('p', 'small', tr`Уже работают по ключу, второй раз не нужны: ${gateway.join(', ')}.`),
      el('p', 'small', tr('Нет нужного? Скажите своему агенту «подключи ChatGPT через opencode».')),
      el('p', 'origin', again),
    ].filter(Boolean) as Node[])
    if (held) focusOn(document.getElementById(held))
  }
  draw()
  if (!known || Date.now() - known.at > FRESH) void load()
  return el('div', 'field', el('p', 'small', tr('Подписки ChatGPT, Copilot и Claude, а ещё сервисы из плагинов. Их запускает сам opencode.')), list)
}

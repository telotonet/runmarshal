import { tr } from './language.ts'
import type { Criterion, GraphCrew } from '../src/types.ts'
import { el } from './parts.ts'
import type { Host, Section } from './settings.ts'

// What the lead calls ready, with a mark at every sign: met, not met, not checked. How it was checked is under the pointer or behind a tap.

const SAID: Record<Criterion['met'], string> = { yes: tr('Выполнено'), no: tr('Не выполнено'), unknown: tr('Не проверено') }

export function criteria({ api }: Pick<Host, 'api'>, taskOf: () => GraphCrew['task']): Section {
  const node = el('section', 'criteria')
  node.hidden = true
  const opened = new Set<string>()
  let asked = '', shown = ''

  function row({ text, met, how }: Criterion, index: number, over: boolean): HTMLElement {
    const mark = el('i', 'mark')
    mark.dataset.met = met
    const said = `${SAID[met]}. ${how ?? (over ? tr('Проверяющий это не смотрел') : tr('Проверяющий ещё не смотрел'))}`
    const button = el('button', '', mark, el('span', '', text, el('span', 'unseen', `. ${SAID[met]}`)))
    button.type = 'button'
    button.id = `criterion-${index}`
    button.setAttribute('aria-controls', `${button.id}-how`)
    const about = el('p', 'how', said)
    about.id = `${button.id}-how`
    const show = () => button.setAttribute('aria-expanded', String(opened.has(text)))
    button.onclick = () => {
      if (!opened.delete(text)) opened.add(text)
      show()
    }
    show()
    return el('li', '', button, about)
  }

  async function read(id: string, key: string): Promise<void> {
    try {
      const { criteria, state } = await api(`/api/tasks/${encodeURIComponent(id)}/result`) as { criteria: Criterion[], state: string }
      const now = JSON.stringify([id, criteria, state])
      if (key !== asked || now === shown) return
      shown = now
      const over = state === 'done' || state === 'failed' || state === 'stopped'
      const held = node.contains(document.activeElement) && document.activeElement!.id
      node.replaceChildren(...criteria.length ? [el('h3', '', tr('Готово, когда')), el('ul', over ? 'over' : '', ...criteria.map((item, index) => row(item, index, over)))] : [])
      node.hidden = !node.childNodes.length || taskOf()?.undone === true
      if (held) document.getElementById(held)?.focus({ preventScroll: true })
    } catch {
      asked = '' // the next change of the graph asks again
    }
  }

  return {
    node,
    refresh() {
      const task = taskOf()
      // Of a work that was taken back nothing is true any more.
      const live = task !== undefined && !task.undone
      node.hidden = !live || !node.childNodes.length
      if (!live) return
      const key = JSON.stringify([task.id, task.state, task.step])
      if (key !== asked) void read(task.id, asked = key)
    },
  }
}

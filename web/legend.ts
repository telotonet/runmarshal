import { mark } from './course.ts'
import { el } from './parts.ts'

// What the circles of the graph and the marks of the course mean, for whoever sees them the first time.

const orb = (kind: string) => el('i', `orb ${kind}`)
const list = (...rows: [node: HTMLElement, name: string, about: string][]) => el('ul', 'legend-list', ...rows.map(([node, name, about]) => {
  node.ariaHidden = 'true'
  return el('li', '', node, el('span', '', el('b', '', name), el('span', '', about)))
}))

export function legend(): HTMLElement {
  return el('div', 'legend-all',
    el('section', '', el('h2', '', 'Что значат кружки'), el('p', 'up', 'Цвет кружка это цвет команды')),
    el('section', '', el('h3', '', 'Агенты'), list(
      [orb('big'), 'Большой кружок', 'Ведущий: читает проект и делит задачу на шаги'],
      [orb('works'), 'Кольцо крутится', 'Работает прямо сейчас'],
      [orb('checks'), 'Две дуги', 'Проверяет сделанное'],
      [orb('asks'), 'Оранжевое кольцо', 'Ждёт вас'],
      [orb('waits'), 'Прерывистое кольцо', 'Ждёт: ответа модели, помощников или своей очереди'],
      [orb('rests'), 'Жёлтое прерывистое кольцо', 'Пауза, продолжит сам'],
      [orb('fails'), 'Красное кольцо', 'Не получилось'],
      [orb('dim'), 'Бледный без кольца', 'Сейчас нет дела'],
      [orb('duty'), 'Квадрат', 'Постоянное дело: сам находит задачи'])),
    el('section', '', el('h3', '', 'Помощники, маленькие кружки рядом с агентом'), list(
      [orb('tiny'), 'Полный', 'Работает'], [orb('tiny empty'), 'Пустой', 'Ждёт'], [mark('done'), 'Галочка', 'Закончил'], [mark('failed'), 'Крестик', 'Не вышло'], [orb('tiny mute'), 'Пунктирный', 'Не рассказывает, что делает'])),
    el('section', '', el('h3', '', 'Ход работ'), list(
      [mark('done'), 'Галочка', 'Шаг готов'], [mark('working', '3'), 'Кольцо дышит', 'Шаг делают'], [mark('checking', '5'), 'Дуга бежит', 'Шаг проверяют'], [mark('next', '4'), 'Серое кольцо', 'Ждёт очереди'],
      [mark('waiting', '3'), 'Прерывистое кольцо', 'Пауза'], [mark('you'), 'Вопрос', 'Ждёт вас'], [mark('failed'), 'Крестик', 'Не получилось'], [mark('idle', '3'), 'Перечёркнут', 'Остановлен'])))
}

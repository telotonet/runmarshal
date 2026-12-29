import { tr } from './language.ts'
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
    el('section', '', el('h2', '', tr('Что значат кружки')), el('p', 'up', tr('Цвет кружка это цвет команды'))),
    el('section', '', el('h3', '', tr('Агенты')), list(
      [orb('big'), tr('Большой кружок'), tr('Ведущий: читает проект и делит задачу на шаги')],
      [orb('works'), tr('Кольцо крутится'), tr('Работает прямо сейчас')],
      [orb('checks'), tr('Две дуги'), tr('Проверяет сделанное')],
      [orb('asks'), tr('Оранжевое кольцо'), tr('Ждёт вас')],
      [orb('waits'), tr('Прерывистое кольцо'), tr('Ждёт: ответа модели, помощников или своей очереди')],
      [orb('rests'), tr('Жёлтое прерывистое кольцо'), tr('Пауза, продолжит сам')],
      [orb('fails'), tr('Красное кольцо'), tr('Не получилось')],
      [orb('dim'), tr('Бледный без кольца'), tr('Сейчас нет дела')],
      [orb('duty'), tr('Квадрат'), tr('Постоянное дело: сам находит задачи')])),
    el('section', '', el('h3', '', tr('Помощники, маленькие кружки рядом с агентом')), list(
      [orb('tiny'), tr('Полный'), tr('Работает')], [orb('tiny empty'), tr('Пустой'), tr('Ждёт')], [mark('done'), tr('Галочка'), tr('Закончил')], [mark('failed'), tr('Крестик'), tr('Не вышло')], [orb('tiny mute'), tr('Пунктирный'), tr('Не рассказывает, что делает')])),
    el('section', '', el('h3', '', tr('Ход работ')), list(
      [mark('done'), tr('Галочка'), tr('Шаг готов')], [mark('working', '3'), tr('Кольцо дышит'), tr('Шаг делают')], [mark('checking', '5'), tr('Дуга бежит'), tr('Шаг проверяют')], [mark('next', '4'), tr('Серое кольцо'), tr('Ждёт очереди')],
      [mark('waiting', '3'), tr('Прерывистое кольцо'), tr('Пауза')], [mark('you'), tr('Вопрос'), tr('Ждёт вас')], [mark('failed'), tr('Крестик'), tr('Не получилось')], [mark('idle', '3'), tr('Перечёркнут'), tr('Остановлен')])))
}

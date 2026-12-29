import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deedWords, spoken } from '../src/words.ts'

test('a deed is told in plain words', () => {
  for (const [deed, words] of [
    ['edit: src/cart.ts', 'правит cart.ts'], ['Read: /w/a/README.md', 'читает README.md'], ['Grep: total', 'читает проект'], ['bash: git status', 'читает проект'],
    ['Bash: cd /w && npm test', 'запускает проверку'], ['bash: rm -r x', 'выполняет команду'], ['websearch: tea', 'ищет в интернете'], ['nobody_knows: x', 'работает'], ['', 'работает'],
  ]) assert.equal(deedWords(deed!), words, deed)
})

test('of what is said only the words for people stay', () => {
  assert.equal(spoken('## План\n- Правлю **корзину** и `cart.ts`\n\nBATON: DONE'), 'План\nПравлю корзину и cart.ts')
  assert.equal(spoken('Вот план.\n```json\n{"steps": []}\n```\nНачинаю.'), 'Вот план.\nНачинаю.')
  assert.equal(spoken('Пишу код\n```ts\nconst a = 1'), 'Пишу код', 'a block that is still being written')
  assert.equal(spoken('{"steps": [{"who": "x"}]}'), '')
  assert.equal(spoken('rt1.prd1.VAd/kq5vwNkAC99nsv4aiOHfIy+cZdSU8XewMdcKKww9/G5RnQ54gGeWSEhTK0SWpnAiXuRCb8DFuHxpEqPdhlHb'), '', 'a cipher instead of thoughts')
  assert.equal(spoken('Смотрю /private/tmp/claude-501/Users-anna/9f2b7c1e-11aa-4d0e/src/veryLongFileName.ts'), 'Смотрю /private/tmp/claude-501/Users-anna/9f2b7c1e-11aa-4d0e/src/veryLongFileName.ts')
  assert.equal(spoken('Файл __init__.py на месте'), 'Файл __init__.py на месте')
})

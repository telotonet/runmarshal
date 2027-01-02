import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { hasChrome, openChrome } from './chrome.ts'
const { serve } = await import('../web/demo.ts')

test('the code of a merge request is read before the yes, stays unfolded and goes back with a remark', { skip: !hasChrome }, async t => {
  const { server } = serve(0)
  await once(server, 'listening')
  const { port } = server.address() as { port: number }, chrome = await openChrome()
  t.after(async () => { await chrome.close(); server.closeAllConnections(); server.close() })
  const page = await chrome.open(`http://127.0.0.1:${port}/ui/marshal?live=0&n=4#demo`, 390, 800)
  await page.until('document.querySelector("#rail .item")')
  await page.run(`location.hash = 'you'`)
  const card = `[...document.querySelectorAll('.ask')].find(({ textContent }) => textContent.includes('PAY-233'))`
  const press = (text: string) => page.until(`(() => { const found = [...(${card}?.querySelectorAll('button') ?? [])].find(({ textContent }) => textContent === '${text}'); found?.click(); return !!found })()`)
  await page.until(`${card}?.querySelectorAll('.file').length === 2`)
  await page.run(`${card}.querySelector('.file summary').click()`)
  await page.until(`${card}.querySelectorAll('.code .plus').length === 3`)
  assert.ok(await page.run('document.querySelector("#main").scrollWidth <= innerWidth'), 'long lines scroll inside the code, not with the page')
  await press('Вернуть команде')
  await page.until(`${card}?.querySelector('textarea') && ${card}.querySelectorAll('.code .plus').length === 3`)
  await page.run(`(() => { const box = ${card}.querySelector('textarea'); box.value = 'И минус тоже'; box.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  await press('Передать команде')
  await page.until(`!${card}`)
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cronWords, nextCron, readCrontab } from '../src/clock.ts'

const at = (text: string) => new Date(text).getTime()

test('cron is told in words and its next time is counted', () => {
  const from = at('2027-01-01T10:20:00')
  const next = (line: string) => { const time = nextCron(line, from); return time === undefined ? undefined : new Date(time).toLocaleString('sv') }
  assert.equal(next('30 9 * * *'), '2027-01-02 09:30:00')
  assert.equal(next('*/15 * * * *'), '2027-01-01 10:30:00')
  assert.equal(next('0 9 * * 1-5'), '2027-01-04 09:00:00')
  assert.equal(next('0 0 29 2 *'), '2028-02-29 00:00:00')
  assert.equal(next('0 0 31 2 *'), undefined)
  assert.equal(next('@daily'), '2027-01-02 00:00:00')
  assert.equal(next('чушь'), undefined)
  assert.match(cronWords('30 9 * * *'), /09:30/)
  assert.match(cronWords('*/15 * * * *'), /15/)
})

test('a crontab is read line by line, and what it holds is not shown as secrets', () => {
  const jobs = readCrontab('# сборка\nMAILTO=me\n0 3 * * * cd ~/app && ./backup.sh\n\n@reboot ~/start.sh\n', at('2027-01-01T10:20:00'))
  assert.equal(jobs.length, 2)
  assert.match(JSON.stringify(jobs[0]), /backup\.sh/)
})

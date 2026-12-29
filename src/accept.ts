import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { doubts, said } from './crew.ts'
import { addWorktree, changedFiles, cloneModules, fileDiffs, isKey, lacking, mainBranch, obstacle, removeWorktree, snapshot, taken, unseen, workRoot } from './git.ts'
import { mayTake } from './goal.ts'
import { reportOf } from './report.ts'
import { redact } from './secrets.ts'
import type { Copy, Handover, Task } from './types.ts'

// A crew that works in a copy of the project, and what the owner sees before he takes the work. See "Отдельная копия и приёмка" in docs/FACTORY.md.

/** The note of a task whose work the owner did not want: nobody waits for him then. */
export const REJECTED = 'отклонена владельцем'
/** The same about a ticket that nobody has begun. */
export const NOT_TAKEN = 'не взята'

/** Shown to the owner and not begun, or he did not want it: it is not a work of the crew yet. */
export const unbegun = ({ asks, note }: Task): boolean => asks === 'start' || note === NOT_TAKEN

/** Over, but its work still lies in the copy, and only the owner says what to do with it. A goal is accepted whole, its parts are not. */
export const awaits = ({ copy, state, mode, goal, goalState }: Task): boolean =>
  mode === 'goal' ? mayTake(goalState) && (state === 'done' || state === 'failed' || state === 'stopped')
    : goal === undefined && copy?.made !== undefined && !copy.end && (state === 'done' || state === 'failed' || state === 'stopped')

/** `base`: of a part, the work of the task as it is now and where it lies. */
export async function makeCopy({ project, id, copy }: Task, base?: { dir: string, commit: string }): Promise<Copy['base']> {
  // An attempt that was cut off in the middle, nobody has worked there yet.
  await removeWorktree(project, id)
  const main = copy!.to === 'branch' ? await mainBranch(project) : undefined
  if (copy!.to === 'branch' && !main) throw new Error('в проекте не нашлась основная ветка: ни main, ни master. Выберите в настройках команды перенос в папку')
  const from = base?.commit ?? main?.commit ?? await snapshot(project, `refs/baton/${id}/folder`, `baton ${id}`)
  if (!from) throw new Error(`не получилось запомнить папку для копии: ${await obstacle(project) ?? 'git её не читает'}`)
  const hollow = await lacking(base?.dir ?? project, from)
  if (hollow) throw new Error(`отдельную копию здесь сделать нельзя: ${hollow}. ${base ? 'Поставьте в настройках команды, что агенты работают по одному, и дайте задачу заново' : 'Выключите её в настройках команды, и команда будет работать прямо в папке'}`)
  await addWorktree(project, id, from)
  await cloneModules(project, id, base?.dir)
  return main && { name: main.name, at: main.at }
}

/** What lies in the copy apart from the work. A check writes its reports every time anew, so only a file with keys is known by its time as well. */
export async function apart(dir: string): Promise<{ path: string, mark: string }[]> {
  return (await unseen(dir)).map(path => ({ path, mark: isKey(path) ? `${path} ${statSync(join(workRoot(dir), path)).mtimeMs}` : path }))
}

/** What of it the crew has made. */
export async function extras({ dir, copy }: Task): Promise<string[]> {
  return !existsSync(dir) ? [] : (await apart(dir)).filter(({ mark }) => !copy!.aside?.includes(mark)).map(({ path }) => path)
}

type Range = { before: string, after: string }

/** What the owner would lose without seeing it, if nobody told him, and what goes to his folder besides the files of git. */
export async function losses(task: Task, range: Range, steps: Task[] = []): Promise<Pick<Handover, 'along' | 'lost'>> {
  const { dir, project, copy } = task
  const made = await extras(task)
  const stay = copy!.to === 'branch' || !made.length ? made : await taken(dir, project, made)
  const whole = copy!.moved?.whole ?? []
  const changed = whole.length ? await changedFiles(project, range.before, range.after) : []
  return {
    along: made.filter(path => !stay.includes(path)),
    lost: [
      ...steps.filter(({ copy }) => copy?.made !== undefined && !copy.end).map(({ title }) => ({ path: `Часть «${title}»`, why: 'её не закончили, эта работа пропадёт' })),
      ...stay.map(path => ({ path, why: copy!.to === 'branch' ? 'git это не хранит, в ветку не попадёт' : 'в папке уже есть своё, оно и останется' })),
      ...whole.map(path => ({ path, why: `меняли и вы, и команда, соединить нельзя. Останется ${changed.includes(path) ? 'как у команды, ваша правка пропадёт' : 'как у вас, правка команды пропадёт'}` })),
    ],
  }
}

const TICKET = /^[A-Z][A-Z0-9]+-\d+(?=[\s:.,]|$)/
export const branchName = ({ id, title, ticket }: Task): string => (ticket?.url ? ticket.key : undefined) ?? TICKET.exec(title)?.[0] ?? `task-${id}`

export async function handover(task: Task, steps: Task[], range?: Range): Promise<Handover> {
  const { id, title, state, note, prompt, check, checks, copy, project, dir, ticket } = task
  const last = checks?.findLast(({ before, ok }) => !before && ok !== undefined)
  const files = range && await fileDiffs(project, range.before, range.after)
  return {
    id, title: redact(title), state, to: copy!.to, base: copy!.base, behind: copy!.behind, asked: ticket ? `${ticket.title}\n\n${ticket.text}` : redact(prompt), ...(ticket && { ticket: { key: ticket.key, url: ticket.url } }), said: said(steps).map(redact), ...(task.source !== undefined && { report: reportOf(task, steps) }),
    ...(state !== 'done' && note && { why: redact(note) }),
    facts: [
      ...(check && last ? [{ text: `Проверка «${check}» ${last.ok ? 'прошла' : 'не прошла'}`, good: last.ok || undefined }] : []),
      ...doubts(task, steps).map(text => ({ text: redact(text) })),
    ],
    files: files?.map(file => ({ ...file, lines: file.lines?.map(redact) })),
    ...(range ? await losses(task, range, steps) : { along: [], lost: [], unknown: redact(`${await obstacle(dir) ?? 'снимок последнего этапа не сделан'}. Копия лежит в ${dir}`) }),
  }
}

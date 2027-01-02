import { secretsFor } from './vault.ts'
import { spawn } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { apart, awaits, branchName, extras, handover, losses, makeCopy, NOT_TAKEN, REJECTED } from './accept.ts'
import { drivers as realDrivers } from './agents/index.ts'
import { dropFolder, plus, startProcess, withoutPush } from './agents/process.ts'
import { addCost, costOf, freeOf, isPlan, LOOK, markOf, modelNamed, needOf, noFree, offersOf, order, recordsOf, UNCONFIRMED, whyFree, whyOf, windowsOf } from './choice.ts'
import type { Facts, Knob, Need, Offer } from './choice.ts'
import { accountOf, aiOf, candidates, configError, getConfig, healthKeys, loginOf, own, projectFor, toldModel } from './config.ts'
import { beforeOf, brief, BY_OWNER, criteriaOf, fixDraft, flawless, incomplete, isStuck, lastResume, listeners, lookerVoice, nextStep, openSteps, planDraft, planOf, report, resultOf, Several, shareOut, stage, stuckWords, TAKEN_OFF, UNDONE, usable, voices, weighty, WITH_GOAL } from './crew.ts'
import type { Draft, LinkedCrew } from './crew.ts'
import { changesOf } from './facts.ts'
import { chartHint, chartRequested, publishChart } from './charts.ts'
import { checkGoalCrews, crewFrom, GOAL_AGREEMENT_MAX, GOAL_CREWS_MAX, GOAL_CREWS_MIN, GOAL_FROM_LEAD, GOAL_HALTED, goalAgreementText, goalHandover, goalNext, goalResult, goalVoice, goalView, isApplied, isGoalLead, isGoalOver, isGoalRoot, isGoalStep, mayTake, readAgreement, readJoint } from './goal.ts'
import type { GoalHandoverInput, GoalNext, GoalPart, GoalState } from './goal.ts'
import { addWorktree, bring, carry, changedFiles, changedSince, checkCarry, cloneModules, commitBranch, commitNext, countedFrom, fileDiffs, filesName, filesNow, HalfWritten, inGit, isKey, lacking, mend, obstacle, onesided, removeBranch, removeWorktree, renew, resolveRef, restoreWorktree, snapshot, summary, takeBack, taken, unjoined, workRoot, worktreePath } from './git.ts'
import type { GitSummary } from './git.ts'
import { blockReason, buildPrompt, capital, clip, clipLine, isOurs, NOT_INSTALLED, reasonText, remedy, RESERVED, times, verdict, when } from './handoff.ts'
import { busyWith } from './graph.ts'
import { needsOwner } from './health.ts'
import type { Health } from './health.ts'
import { isKnowledgeUrl, knowledgeView } from './knowledge.ts'
import { limitsOf, USUAL_RESERVE } from './limits.ts'
import { memoryFor } from './memory.ts'
import type { Live } from './live.ts'
import { acceptedText, nearText, newsText, readNews, saidText } from './news.ts'
import type { Line, Near } from './news.ts'
import { expandHome } from './paths.ts'
import { agentAllowed, alsoOf, covers, describe, gatewayModel, livingLinks, policyOf, resolveSelectors, untold } from './policy.ts'
import type { Policy } from './policy.ts'
import { readRatings, SOURCE } from './ratings.ts'
import { reportOf } from './report.ts'
import { isReader, ownRoles, roleOf } from './roles.ts'
import { redact, redactAnswer } from './secrets.ts'
import { packSkills, skillsFor } from './skills.ts'
import type { Store } from './store.ts'
import type { AgentConfig, AgentDriver, AgentEvent, AgentType, Ais, CheckRun, Config, Copy, CrewNews, FailKind, Failure, FileDiff, Handover, JournalEntry, Leg, Level, Link, Reason, RoleId, RunSkills, Task, TaskState, Usage } from './types.ts'
import { plainFailure, ProjectClosed, workTask } from './work.ts'

const MINUTE = 60_000
const ABORT_GRACE = 15_000
const WATCH_STEPS = 10
const TOOL_PATIENCE = 4
const NEARLY_USED = 0.98
const MAX_NUDGES = 3
const MAX_CRASHES = 3
const EASY_REFUSALS = 3
const LONGEST_REFUSAL = 10 * MINUTE
const HOPELESS_REST = 3 * 60 * MINUTE
const MAX_FAILED_CHECKS = 5
const CHECK_TAIL = 6 * 1024
const TEXT_LIMIT = 4000
const SHORT_OUTPUT = 200
const ANSWER_LIMIT = 200_000
const LINKED_TASKS = 3
const WAITED_MOST = 10 // of what was said while a crew did nothing its next task hears only the newest
const HELD_MOST = 20
const GIT_PATIENCE = 3000
const ASIDES = 5
const LIMIT_TOLD = 'Предел сообщений этой задачи исчерпан'
const NO_WAITING = 'Ответа не жди: реши сам и продолжай'
const CHECK_NOTE = 2000
const RETURNED = 'Пока эта работа ждала владельца, в его папке изменились те же места. baton перенёс работу на новое состояние папки.'
const CLASHED = 'Пока ты делал свою часть, другая часть этой же задачи изменила те же места. baton перенёс твою работу поверх неё.'
const CHOSEN = 3 // AIs that are tried before the team of the owner takes over
const IN_QUEUE = 'Стоит в очереди, которая задана для этой роли'
const IN_ROW = 'Части делаются по очереди'
const FIRST_FREE = 'Первый свободный в общей очереди'
const WAIT_TOLD = 'владельцу сообщили, что задача ждёт'

export interface SubmitRequest {
  title?: string           // what to call it, otherwise the first line of the prompt
  mission?: Task['mission']
  dir: string
  prompt: string
  team?: string
  first?: string           // an AI, see aiOf()
  check?: string
  worktree?: boolean
  crew?: string            // id or name; a folder with one crew goes to it by itself
  mode?: Task['mode']      // for a crew
  exclude?: string[]       // never use for this task, in the owner's words
  seed?: JournalEntry[]    // an interactive session to continue from
  source?: string          // where it comes from without the owner, see sources.ts
  to?: Copy['to']          // where its work goes, whatever the crew does
  ticket?: Task['ticket']
  tracker?: string
  asks?: 'start'           // nobody begins until the owner says so
  role?: RoleId            // look: who does it
  known?: string[]
}

export interface RunnerOptions {
  drivers?: Record<AgentType, AgentDriver>
  now?: () => number
  timeScale?: number       // multiplies every timer, for tests
  notify?: (text: string) => void
  live?: Live
}

interface Run {
  owner?: string           // the task: its own steps do not stand in each other's way
  root: string             // nobody else may work inside or around it
  abort: AbortController
  finished: Promise<void>
  halt?: 'stop' | 'close'
  agent?: string
  prefer?: string          // continues with the same agent while it is available
  avoid?: string           // the owner asked for anybody else
  instead?: string[]       // the next ones by the same choice
  asked?: boolean          // the coming hand-off is the owner's wish
  baseline?: string
  checking?: true          // the check runs on a finished work
}

// What is known about a task between its legs. Losing it on restart only gives the task a few extra tries.
interface Memory {
  nudges: number
  unconfirmed: number
  failedChecks: number
  waitNotified: boolean
  blocked: Map<string, string> // who cannot go on without a person, and why
  crashes: Map<string, number>
  rest: Map<string, { until: number, failure: Failure }>
}

interface Green { files: string, check: string, at: number } // the last time the check of a folder has passed
const FRESH = 12 * 60 * 60_000

interface GitRange { git?: GitSummary, range: string }
interface Member { id: string, config: AgentConfig, account: string, until?: number, why?: Pick<Failure, 'kind' | 'message' | 'resetAt'> }
interface LegResult { failure?: Failure, text: string, said: string, acted: boolean, hung: boolean, asked?: true } // `text` is what came after the last tool, `said` is everything

const CRASHES = new Set<FailKind>(['crash', 'timeout', 'unknown', 'context', 'request'])
const SESSION_LOST = /\b(?:session|conversation|thread|rollout)\b.{0,80}(?:not found|no longer|not exist|missing|expired)|\bno\b.{0,20}\b(?:session|conversation|thread|rollout)\b.{0,20}\bfound/i

const isFinal = (state: TaskState) => state === 'done' || state === 'failed' || state === 'stopped'
const baseRef = (id: string) => `refs/baton/${id}/0`
const closing = (run: Run) => run.halt === 'close'
const within = (inner: string, outer: string) => `${inner}/`.startsWith(outer.endsWith('/') ? outer : `${outer}/`)
const agentKey = (id: string) => `agent:${id}`
const accountKey = (account: string) => `account:${account}`

function failureKey(member: Member, { kind, scope }: Failure): string {
  const shared = kind === 'quota' || kind === 'billing' || kind === 'auth' || kind === 'rate' || kind === 'overloaded' || kind === 'network'
  if (!shared || scope === 'model') return agentKey(member.id)
  return kind === 'auth' ? `login:${loginOf(member.id, member.config)}` : accountKey(member.account)
}

function sendNotification(text: string): void {
  const command = getConfig().notify?.command
  if (!command) return
  const child = spawn(command[0], [...command.slice(1), text], { detached: true, stdio: 'ignore' })
  child.on('error', error => console.error(`notify failed: ${error.message}`))
  child.on('exit', code => { if (code) console.error(`notify exited with ${code}`) })
  child.unref()
}

export class Runner {
  private store: Store
  private health: Health
  private drivers: Record<AgentType, AgentDriver>
  private now: () => number
  private scale: number
  private notify: (text: string) => void
  private live?: Live
  private active = new Map<string, Run>()
  private early = new Map<string, { root: string, check: string, abort: AbortController, done: Promise<void> }>() // checks that go beside the plan, by task
  private memories = new Map<string, Memory>()
  private turns = new Map<string, Promise<unknown>>() // task -> the last of its parts that is being joined
  private writing = new Set<string>() // tasks into whose folder baton writes this moment
  private mending = new Map<string, Promise<void>>()
  private recoveries = new Map<string, Promise<void>>() // goal root -> its unfinished acceptance is being put in order
  private timer?: NodeJS.Timeout
  private started = false
  private ripe = new Set<string>() // roots that baton is going to accept itself
  private counted?: { by: unknown[], records: NonNullable<Facts['records']> }

  constructor(store: Store, health: Health, { drivers = realDrivers, now = Date.now, timeScale = 1, notify = sendNotification, live }: RunnerOptions = {}) {
    this.store = store
    this.health = health
    this.drivers = drivers
    this.now = now
    this.scale = timeScale
    this.live = live
    this.notify = text => notify(redact(text))
    store.on('task', task => { if (isRoot(task) && isFinal(task.state)) this.counted = undefined })
  }

  // ---------- owner's commands ----------

  submit(request: SubmitRequest): Task {
    const { id } = this.create(request)
    this.tick()
    return this.task(id)
  }

  /** A common goal of 2..4 crews. Returns the root task with mode 'goal'; its parts are ordinary tasks of their crews. */
  submitGoal({ crews, goal, mission, title: name }: { crews: string[], goal: string, mission?: Task['mission'], title?: string }): Task {
    const config = getConfig(), names = this.goalNames()
    if (typeof goal !== 'string' || !goal.trim()) throw new Error('goal: пустое общее дело')
    if (!Array.isArray(crews)) throw new Error('crews: нужен список команд')
    if (crews.length < GOAL_CREWS_MIN || crews.length > GOAL_CREWS_MAX) throw new Error(`в общем деле нужно от ${GOAL_CREWS_MIN} до ${GOAL_CREWS_MAX} команд, а передано ${crews.length}`)
    const all = Object.keys(config.crews)
    const ids = crews.map(raw => crewFrom(raw, all, names))
    checkGoalCrews(ids, names)
    const folders = new Map<string, string>()
    for (const id of ids) {
      const crew = config.crews[id], unfit = this.unfit(id)
      if (unfit) throw new Error(unfit)
      const here = realFolder(crew.project)
      const twin = [...folders.entries()].find(([, path]) => overlap(path, here))
      if (twin) {
        if (twin[1] === here) throw new Error(`команды «${config.crews[twin[0]].name}» и «${crew.name}» работают в одной папке ${crew.project}: для общего дела нужны разные папки проектов`)
        throw new Error(`папки проектов команд «${config.crews[twin[0]].name}» и «${crew.name}» вложены друг в друга (${twin[1]} и ${here}): для общего дела нужны разные папки проектов`)
      }
      folders.set(id, here)
    }
    const first = config.crews[ids[0]], settings = projectFor(config, first.project)
    const id = this.newId(), at = this.now(), title = clipLine(name?.trim() || goal.trim().split('\n')[0], 80)
    this.store.atomic(() => {
      this.store.createTask({
        id, title, dir: first.project, project: first.project, prompt: goal, team: settings.team ?? config.defaultTeam,
        crew: ids[0], mode: 'goal', crews: ids, mission,
        goalState: mission ? { phase: 'parts', version: 1, rounds: 0, agreement: {
          text: goal, done: [goal], parts: mission.parts.map(p => ({ crew: p.crew, title: clipLine(p.task, 80), text: p.task })),
        } } : { phase: 'agree', version: 0, rounds: 0 },
        state: 'queued', createdAt: at, updatedAt: at,
      })
      this.store.addEvent({ at, kind: 'task', task: id, text: redact(`Новое общее дело: ${title}`), data: { state: 'queued' } })
      this.advanceGoal(id)
    })
    this.tick()
    return this.task(id)
  }

  // Why a crew cannot be in a common goal. It may become so while the goal goes on.
  private unfit(id: string): string | undefined {
    const crew = own(getConfig().crews, id)
    if (!crew) return `нет команды ${id}`
    if (!statSync(crew.project, { throwIfNoEntry: false })?.isDirectory()) return `папка проекта команды «${crew.name}» не найдена: ${crew.project}`
    if (!inGit(realFolder(crew.project))) return `команда «${crew.name}» работает в папке без git (${crew.project}), а общее дело возможно только в git-проектах`
    const { work } = this.policy({ project: crew.project, crew: id })
    if (work) return `команда «${crew.name}» работает в рабочем проекте, а рабочие и закрытые проекты в общее дело не берутся${work.closed ? `: ${work.closed}` : ''}`
  }

  private unfitGoal = (root: Task): string | undefined => (root.crews ?? []).map(id => this.unfit(id)).find(why => why !== undefined)

  /** Nobody starts before the next tick(), so the caller may write more in the same transaction. */
  create({ title, dir, prompt, team, first, check, worktree, crew, mode = 'auto', exclude, seed = [], source, to: goes, ticket, tracker, asks, role, known, mission }: SubmitRequest): Task {
    const config = getConfig()
    const named = resolve(expandHome(dir))
    if (!prompt.trim()) throw new Error('пустая задача')
    if (!statSync(named, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`нет папки ${named}`)
    const project = realpathSync.native(named)
    const settings = projectFor(config, project)
    const teamName = team ?? settings.team ?? config.defaultTeam
    if (!Object.hasOwn(config.teams, teamName)) throw new Error(`нет команды ${teamName}`)
    const crewId = findCrew(config, project, crew)
    const banned = exclude?.length ? resolveSelectors(config, exclude) : undefined
    const { work } = this.policy({ project, crew: crewId, tracker })
    if (work?.closed) throw work.refused ? new Error(work.closed) : new ProjectClosed(work.closed)
    if (first !== undefined) this.checkAgent(first, { project, crew: crewId, tracker, exclude: banned })

    const history = seed.map(entry => ({ ...entry, leg: -1, text: redact(clip(entry.text, TEXT_LIMIT)) }))
    const id = this.newId()
    // What a crew does apart from the folder needs somebody who takes it there.
    const to = crewId === undefined || mode === 'look' ? undefined : goes ?? config.crews[crewId].copy ?? (worktree ? 'folder' : undefined)
    const place = worktree || to ? worktreePath(project, id) : project
    if (!place) throw new Error(`${project}: не git-репозиторий, отдельная рабочая копия невозможна`)
    const at = this.now()
    this.store.atomic(() => {
      const task = this.store.createTask({
        // Until the owner takes a ticket, only its number goes around.
        id, title: ticket ? asks ? ticket.key : ticketTitle(ticket) : clipLine(title?.trim() || prompt.trim().split('\n')[0], 80), dir: place, project, prompt, team: teamName, first,
        check: check ?? (crewId === undefined ? undefined : config.crews[crewId].check) ?? settings.check, exclude: banned,
        ...(work && { work: true }), ...(to && { copy: { to } }), ...(mission && { mission }),
        // A session that is already in the middle of the work has nothing to plan.
        ...(crewId !== undefined && { crew: crewId, mode: history.length ? 'solo' : mode }),
        // Nobody looks at it before the work, and only trifles are sent so.
        ...(crewId !== undefined && mode === 'solo' && !history.length && { level: 'easy' as const }),
        ...(source !== undefined && { source }), ...(mode === 'look' && { role, known }), ...(ticket && { ticket }), ...(tracker && { tracker }),
        ...(asks ? { asks, state: 'stopped' as const, note: 'ждёт, когда вы разрешите начать' } : { state: 'queued' as const }), createdAt: at, updatedAt: at,
      })
      if (crewId !== undefined) this.advance(id)
      for (const entry of history) this.store.addJournal(this.open(task)[0].id, entry)
      this.event(task, `Новая задача: ${task.title}`)
    })
    return this.task(id)
  }

  // Commands to a step mean its whole task: the order of the steps belongs to baton.
  stop(id: string, note = BY_OWNER): Task {
    const task = this.owner(id)
    this.early.get(task.id)?.abort.abort()
    if (isFinal(task.state)) return task
    if (task.mode === 'goal') {
      // Its parts would go on and wake it again.
      this.stopGoal(task, GOAL_HALTED, {}, true)
      return this.task(task.id)
    }
    const open = this.open(task)
    for (const { id } of open) {
      const run = this.active.get(id)
      if (!run) continue
      run.halt = 'stop'
      run.abort.abort()
    }
    return this.store.atomic(() => {
      const stopped = this.setState(task.id, 'stopped', note)
      for (const step of open) if (step.id !== task.id && !isStuck(step)) this.setState(step.id, 'stopped', note)
      if (task.goal) this.showGoal(task.goal)
      else this.advanceOneGoal(task.id)
      return stopped
    })
  }

  resume(id: string): Task {
    const task = this.owner(id)
    if (task.mode === 'goal') return this.resumeGoal(task)
    if (task.state === 'running' || task.state === 'queued') {
      // One of its parts has stopped while the others go on.
      const stuck = isRoot(task) ? this.open(task).filter(isStuck) : [], named = stuck.filter(step => step.id === id)
      if (stuck.length) this.store.atomic(() => this.wake(task, named.length ? named : stuck))
      if (stuck.length) this.tick()
      return this.task(task.id)
    }
    this.checkOpen(task)
    if (task.crew && task.state === 'done') throw new Error('задача уже готова. Напишите, что ещё сделать')
    this.store.atomic(() => {
      if (task.goal) this.goalGoesOn(task)
      this.reopen(task, '', id)
    })
    if (task.goal) this.advanceGoal(task.goal)
    this.tick()
    return this.task(task.id)
  }

  switch(id: string, agent?: string): Task {
    const owner = this.owner(id)
    const open = this.open(owner), working = open.filter(({ id }) => this.active.has(id))
    const task = open.find(step => step.id === id) ?? (working.length === 1 ? working[0] : open[0])
    if (!task) throw new Error('сейчас над этой задачей никто не работает')
    if (task.id !== id && open.length > 1 && working.length !== 1) throw new Several(`Сейчас работают несколько: ${open.map(({ id, who }) => `${who} (${id})`).join(', ')}. Скажите, кого сменить`)
    const run = this.active.get(task.id)
    if (agent !== undefined) {
      this.checkAgent(agent, task)
      const { until, why } = this.pause(task.id, agent, aiOf(getConfig(), agent)!.config)
      // The working agent is not interrupted for one that cannot take over.
      if (run && !run.halt && agent !== run.agent && until !== undefined) {
        throw new Error(`${agent} на паузе, вернётся ${when(until, this.now())}: ${reasonText({ ...why!, resetAt: undefined }, this.now())}. Снять паузу: baton heal ${agent}`)
      }
      this.memories.get(task.id)?.blocked.delete(agent)
      this.store.updateTask(task.id, { first: agent })
    }
    if (!run || run.halt) {
      if (!task.parent || task.state !== 'waiting' || owner.state === 'waiting') return this.resume(id)
      // The others go on, and this one need not wait any more.
      this.again(task.id)
      this.tick()
      return this.task(owner.id)
    }
    if (agent !== undefined && agent === run.agent) return this.task(owner.id)
    run.prefer = agent
    run.avoid = run.agent
    run.asked = true
    run.abort.abort()
    return this.task(owner.id)
  }

  say(id: string, text: string, more?: { by?: 'goal' }): Task {
    const task = this.owner(id)
    if (!text.trim()) throw new Error('пустое сообщение')
    if (task.mode === 'goal' && more?.by !== 'goal') return this.sayGoal(task, text)
    const byGoal = more?.by === 'goal'
    const open = this.open(task), named = open.filter(step => step.id === id), meant = named.length ? named : open
    // Whoever looks at the end is taken off instead, see nextStep().
    const heard = meant.filter(({ step }) => step !== 'review')
    // A note of the common lead goes into the journal as a note of baton, never as the owner's words.
    const entry = {
      at: this.now(), agent: byGoal ? 'baton' : 'user', kind: byGoal ? 'note' as const : 'user' as const,
      text: byGoal && !text.startsWith(GOAL_FROM_LEAD) ? `${GOAL_FROM_LEAD}: ${text}` : text,
    }
    this.store.atomic(() => {
      if (isFinal(task.state) && task.goal && !byGoal) this.goalGoesOn(task)
      if (isFinal(task.state)) this.reopen(task, text, id, byGoal)
      // The later steps have to know it too.
      if (task.crew) this.store.addJournal(task.id, { ...entry, leg: this.lastLeg(task) })
      for (const step of heard) this.store.addJournal(step.id, { ...entry, leg: this.lastLeg(step) })
      const stuck = isRoot(task) && !isFinal(task.state) ? meant.filter(isStuck) : []
      if (stuck.length) this.wake(task, stuck)
      if (open.length && open.every(({ step }) => step === 'review')) this.advance(task.id)
    })
    if (task.crew) for (const step of heard) {
      const run = this.active.get(step.id)
      if (!run || run.halt) continue
      // A check of what is going to change is of no use, and his agent goes on at once.
      if (run.checking) { run.abort.abort(); continue }
      // Words to a working executor interrupt its leg and go on in the same session, as switch() does.
      if (run.agent !== undefined && (step.step === 'plan' || step.step === 'build' || step.step === 'fix')) {
        run.prefer = run.agent
        run.asked = true
        run.abort.abort()
      }
    }
    for (const step of heard) this.memories.get(step.id)?.blocked.clear()
    if (task.goal && !byGoal) this.advanceGoal(task.goal)
    this.tick()
    return this.task(task.id)
  }

  // The first checks of this version of the agreement, also those that do not count any more.
  private jointsOf = ({ id, goalState }: Task): Task[] => this.store.steps(id).filter(({ step, goalVersion }) => step === 'joint' && goalVersion === goalState?.version)

  // An acceptance that was cut off has left a part of the work in a folder, and only its own end may forget about that.
  private untaken(root: Task): void {
    if (!isApplied(root.goalState)) return
    const folders = root.goalState!.accept!.parts.filter(({ state }) => state === 'applied').map(({ task }) => this.task(task).project)
    throw new Error(`прошлая приёмка не закончилась, и часть работы уже лежит в папке ${few(folders)}. Сначала примите всё дело ещё раз или отклоните его`)
  }

  // The owner goes on with a part of a goal. If the goal stood, it goes on too, and what was checked before his words is checked anew.
  private goalGoesOn(part: Task): void {
    this.undecided(part.id)
    const root = this.task(part.goal!), state = root.goalState!
    if (isGoalOver(root)) return
    this.untaken(root)
    if (state.phase === 'agree') throw new Error('договорённость сейчас пишут заново, и эта часть начнётся сначала. Напишите об этом самому общему делу')
    const checked = state.phase === 'joint' || state.phase === 'accept'
    if (checked) this.haltSteps(root)
    this.store.updateTask(root.id, { goalState: {
      ...state, error: undefined, anyway: undefined,
      ...(checked && { phase: 'parts' as const, rounds: 0, since: this.jointsOf(root).length, findings: undefined, accept: undefined }),
    } })
    if (isFinal(root.state)) this.setState(root.id, 'queued')
    for (const other of this.goalPartTasks(root)) if (other.id !== part.id && isStuck(other) && other.note === WITH_GOAL) this.reopen(other)
  }

  // The whole goal goes on: whoever stands in it begins again, and a check that has not worked out is made anew.
  private resumeGoal(root: Task): Task {
    const state = root.goalState!
    if (state.one && !isGoalOver(root)) {
      this.resume(state.one.task)
      return this.task(root.id)
    }
    this.undecided(root.id)
    if (isGoalOver(root)) throw new Error(`дело уже ${state.phase === 'accepted' ? 'принято' : 'отклонено'}. Поставьте новую задачу`)
    if (root.asks) throw new Error('общий ведущий ждёт ответа на вопросы. Напишите его')
    if (state.phase === 'accept') throw new Error('дело готово и ждёт приёмки')
    if (state.phase === 'agree' && state.error === undefined) return root // it is being written
    this.untaken(root)
    this.store.atomic(() => {
      this.journal(root.id, this.lastLeg(root), 'owner', 'note', 'владелец продолжил дело')
      const again = state.phase === 'joint' && state.error !== undefined
      this.store.updateTask(root.id, { goalState: {
        ...state, error: undefined, anyway: undefined, accept: undefined,
        // What it has found goes to the crews once more; one that has found nothing is of no use.
        ...(again && { rounds: 0, findings: undefined, since: this.jointsOf(root).length - (state.findings?.length ? 1 : 0) }),
      } })
      if (isFinal(root.state)) this.setState(root.id, 'queued')
      if (state.phase === 'agree') this.addGoalStep(root, 'agree', state.version ? 'Договорённость заново' : 'Договорённость')
      else for (const part of this.goalPartTasks(root)) if (isStuck(part) && !part.asks) this.reopen(part)
    })
    this.advanceGoal(root.id)
    this.tick()
    return this.task(root.id)
  }

  // Takes the common lead off.
  private haltSteps(root: Task): void {
    for (const step of this.open(root)) {
      const run = this.active.get(step.id)
      if (run && !run.halt) { run.halt = 'stop'; run.abort.abort() }
      if (!isFinal(step.state)) this.setState(step.id, 'stopped', BY_OWNER)
    }
  }

  // The owner's words to a goal change its agreement (at most GOAL_AGREEMENT_MAX versions) or answer its questions.
  private sayGoal(root: Task, text: string): Task {
    const state = root.goalState, phase = state?.phase
    // An ordinary task by now, so its crew hears it.
    if (state?.one && phase !== 'rejected') {
      this.say(state.one.task, text)
      return this.task(root.id)
    }
    this.undecided(root.id)
    if (phase === 'accepted') throw new Error('дело уже принято. Поставьте новую задачу')
    if (phase === 'rejected') throw new Error('дело уже отклонено. Поставьте новую задачу')
    this.untaken(root)
    if (state?.agreement && state.version >= GOAL_AGREEMENT_MAX) {
      throw new Error(`договорённость уже меняли ${GOAL_AGREEMENT_MAX} раза, больше её менять нельзя. Напишите той команде, чью часть надо доделать: общая проверка пройдёт заново`)
    }
    const open = this.open(root)
    const entry = { at: this.now(), agent: 'user' as const, kind: 'user' as const, text }
    // With an agreement of its own a word of the owner asks for a new version: the parts are stopped and wait for it.
    const editing = state?.agreement !== undefined
    const parts = editing ? this.goalPartTasks(root) : []
    this.store.atomic(() => {
      this.store.addJournal(root.id, { ...entry, leg: this.lastLeg(root) })
      for (const step of open) if (step.step === 'agree' || step.step === 'joint') this.store.addJournal(step.id, { ...entry, leg: this.lastLeg(step) })
      if (root.asks || isFinal(root.state)) this.store.updateTask(root.id, { asks: undefined, ...(state?.error !== undefined && { goalState: { ...state, error: undefined, anyway: undefined } }) })
      if (root.state !== 'queued' && root.state !== 'running' && root.state !== 'waiting') this.setState(root.id, 'queued')
      if (editing) {
        this.haltSteps(root)
        for (const part of parts) this.stop(part.id, WITH_GOAL)
      }
    })
    if (!editing) for (const step of open) {
      const run = this.active.get(step.id)
      if (run && !run.halt) { run.asked = true; run.abort.abort() }
    }
    this.advanceGoal(root.id)
    this.tick()
    return this.task(root.id)
  }

  // Files go back to what they were before the task. Commits stay as they are.
  async undo(id: string): Promise<Task> {
    const task = this.owner(id)
    const { copy } = task
    if (task.mode === 'goal') {
      if (task.goalState?.one) return this.undo(task.goalState.one.task)
      if (task.goalState?.phase !== 'accepted') throw new Error('в папках это дело ничего не меняло, работа команд лежит отдельно. Если она не нужна, отклоните дело')
      throw new Error(`у каждой команды отменяется её часть: ${this.goalPartTasks(task).map(({ title, id }) => `«${title}» (${id})`).join(', ')}`)
    }
    if (copy && copy.made === undefined) throw new Error('эта задача не меняла файлы')
    if (copy && copy.end !== 'accepted') throw new Error('в папке эта задача ничего не меняла, её работа лежит отдельно. Если она не нужна, отклоните её')
    if (copy?.branch) throw new Error(`папку эта задача не меняла, её работа лежит в ветке ${copy.branch}. Если она не нужна, удалите ветку`)
    this.stop(task.id)
    await this.settled(task)
    await this.whole(task.id)
    if (this.undone(task)) throw new Error('изменения этой задачи уже отменены')
    if (!this.lastLeg(task)) throw new Error('эта задача не меняла файлы')
    const dir = copy ? task.project : task.dir
    const root = workRoot(dir)
    if (this.busy(root) || this.held(task, root)) throw new Error('в этой папке сейчас работает другая задача. Отмените, когда она закончит')
    return this.alone(`undo:${task.id}`, root, async () => {
      const range = await this.range(task)
      if (!range) throw new Error('папка не в git или файлов в ней слишком много, поэтому отменить изменения нельзя')
      const back = (given: string[] = [], left: string[] = []) => this.store.atomic(() => {
        this.journal(task.id, this.lastLeg(task), 'baton', 'note', UNDONE)
        // Whoever has edited the folder while an agent worked in it learns where his words are: baton cannot tell them from those of the agent.
        if (given.length) this.journal(task.id, this.lastLeg(task), 'baton', 'note', `Возвращено как было: ${given.slice(0, 20).join(', ')}${given.length > 20 ? ` и ещё ${given.length - 20}` : ''}. Если там были и ваши правки, они целы в git: refs/baton/${task.id}/undo`)
        if (left.length) this.journal(task.id, this.lastLeg(task), 'baton', 'note', `не отменены файлы, которые меняли и агент, и владелец, они остались как есть: ${left.join('; ')}`)
        this.dropParts(task)
        this.store.updateTask(task.id, { writing: undefined })
        return this.setState(task.id, 'stopped', UNDONE)
      })
      const files = await changedFiles(dir, range.before, range.after)
      if (!files.length) {
        // Nothing has come to the folder yet, but there are copies in which somebody has worked.
        if (this.stepsOf(task).some(step => isPart(step) && step.copy!.made !== undefined)) return back()
        throw new Error('эта задача не меняла файлы')
      }
      // The steps of a task with a copy were never in the folder, so nobody has got in between them there.
      if (!copy && this.mixed(task)) throw new Error('пока задача стояла, в этой папке работала другая, и отмена задела бы её правки. Ничего не тронуто')
      if (!copy) {
        // Only files the agent has changed are taken back, and never one the owner has changed too: after the snapshot or between the legs.
        let changed: Set<string>
        try {
          changed = new Set(await changedSince(dir, range.after))
        } catch (error) {
          throw new Error(`не получилось проверить, менял ли владелец файлы после снимка задачи: ${clipLine((error as Error).message, 200)}. Ничего не тронуто`)
        }
        const between = new Set(task.ownerEdits ?? [])
        const why = (path: string) => [changed.has(path) && 'файл изменён после снимка задачи', between.has(path) && 'файл изменён между этапами, пока агент не работал'].filter(Boolean).join(', ')
        const skipped = files.filter(path => changed.has(path) || between.has(path))
        const left = skipped.map(path => `${path} (файл меняли и агент, и владелец: ${why(path)})`)
        const rollback = files.filter(path => !skipped.includes(path))
        if (!rollback.length) throw new Error(`ничего не отменено: ${left.join('; ')}. Файлы, которые меняли и агент, и владелец, оставлены целиком как есть`)
        const now = await snapshot(dir, `refs/baton/${task.id}/undo`, `baton ${task.id} undo`)
        if (!now) throw new Error(`${NO_SNAPSHOT}. Ничего не тронуто`)
        const torn = await this.write(task.id, dir, range.after, range.before, now, () => { back(rollback, left) }, rollback)
        if (torn.length) throw new Error('эти файлы с тех пор меняли, отмена задела бы новые правки. Ничего не тронуто')
        return this.task(task.id)
      }
      const now = await snapshot(dir, `refs/baton/${task.id}/undo`, `baton ${task.id} undo`)
      if (!now) throw new Error(`${NO_SNAPSHOT}. Ничего не тронуто`)
      const torn = await this.write(task.id, dir, range.after, range.before, now, () => { back(files) })
      if (torn.length) throw new Error('эти файлы с тех пор меняли, отмена задела бы новые правки. Ничего не тронуто')
      return this.task(task.id)
    })
  }

  // ---------- the owner takes the work or not ----------

  /** `agreed`: what the owner knows he will lose, see `Handover.lost`. */
  async accept(id: string, agreed: string[] = []): Promise<Task> {
    const asked = this.owner(id)
    if (asked.mode === 'goal') return this.acceptGoal(asked, agreed)
    if (asked.goal !== undefined) throw new Error('Часть общего дела нельзя принять отдельно: примите или отклоните всё дело целиком')
    // Without a pause when there is nobody to wait for: the folder has to be taken before the next task gets it.
    if (isFinal(this.owner(id).state) && this.unsettled(this.owner(id))) await this.settled(this.owner(id))
    if (this.owner(id).writing) await this.whole(this.owner(id).id)
    const task = this.withCopy(id)
    const { copy, project } = task
    if (task.asks) throw new Error(task.asks === 'start' ? 'эту задачу ещё не начинали. Сначала решите, брать ли её' : 'команда ждёт ответа на вопросы, принимать пока нечего')
    if (!isFinal(task.state)) throw new Error('команда ещё работает над этой задачей. Примите, когда она закончит')
    const root = placeOf(task)
    if (this.occupied(task)) throw new Error('в этой папке сейчас работает другая задача. Примите, когда она закончит')
    return this.alone(acceptKey(task.id), root, async () => {
      const range = await this.range(task)
      if (!range) throw new Error('точно не известно, что изменила эта задача. Ничего не тронуто')
      const { before, after } = range
      const changed = (await changedFiles(project, before, after)).length > 0
      const { along, lost } = await losses(task, range, this.stepsOf(task))
      if (!changed && !along.length && !lost.length) throw new Error('принимать нечего: файлы не менялись')
      if (!changed && copy.to === 'branch') throw new Error(`в ветку сохранять нечего: git не хранит ${few(lost.map(({ path }) => path))}. Всё это лежит в копии ${task.dir}`)
      const loose = copy.moved ? await unjoined(project, before, after) : []
      if (loose.length) throw new Error(`две правки ещё не соединены: ${few(loose)}. Верните работу команде. Ничего не тронуто`)
      const news = lost.filter(({ path }) => !agreed.includes(path))
      if (news.length) throw new Error(`не всё удастся сохранить, нужно ваше согласие: ${news.map(({ path, why }) => `${path} (${why})`).join('; ')}. Ничего не тронуто`)
      if (copy.to === 'branch') {
        const branch = await commitBranch(project, before, after, branchName(task), task.title)
        return this.decide(task, { end: 'accepted', branch }, 'done', `принято, ветка ${branch}`)
      }
      const facts = await this.factsOf(task, [...await changedFiles(project, before, after), ...along])
      const now = await snapshot(project, `refs/baton/${task.id}/accept`, `baton ${task.id} accept`)
      if (!now) throw new Error(`${NO_SNAPSHOT}. Ничего не тронуто`)
      const torn = await this.write(task.id, project, before, after, now, async () => {
        await bring(task.dir, project, along)
        this.store.atomic(() => {
          this.decide(task, { end: 'accepted' }, 'done', 'принято')
          for (const { to, root, text } of facts) {
            const other = this.task(root)
            if (unfinished(other)) this.hand(this.store.addNews({ at: this.now(), from: task.crew!, to, kind: 'facts', text, task: task.id, root }), other)
          }
        })
      })
      if (torn.length) {
        this.store.updateTask(task.id, { copy: { ...copy, behind: true } })
        throw new Error(`в папке с тех пор меняли те же места: ${few(torn)}. Ничего не тронуто. Верните работу, и команда соединит обе правки`)
      }
      return this.task(task.id)
    })
  }

  // The copy goes away. The snapshots stay in refs/baton.
  async reject(id: string): Promise<Task> {
    const given = this.owner(id)
    if (given.mode === 'goal') return this.rejectGoal(given)
    if (given.goal !== undefined) throw new Error('Часть общего дела нельзя отклонить отдельно: отклоните всё дело целиком')
    const asked = given
    // The lead asks before any work, so in the folder itself there is nothing to take away.
    if (asked.asks === 'answer' && !asked.copy) return this.store.atomic(() => {
      this.store.updateTask(asked.id, { asks: undefined })
      return this.setState(asked.id, 'stopped', BY_OWNER)
    })
    const task = this.withCopy(id)
    this.stop(task.id)
    if (task.writing) await this.whole(task.id)
    return this.alone(acceptKey(task.id), task.dir, async () => {
      await this.settled(task)
      if (task.asks === 'start') this.store.dropTicket(task.id)
      return this.decide(task, { end: 'rejected' }, 'stopped', task.asks === 'start' ? NOT_TAKEN : REJECTED)
    })
  }

  /** The finished work as a commit for a merge request. It goes on waiting in its copy, so the crew may still be asked to mend it. */
  async publish(id: string, title: string, last?: string): Promise<string> {
    const task = this.withCopy(id)
    if (!isFinal(task.state)) throw new Error('команда ещё работает над этой задачей')
    await this.settled(task)
    return this.alone(`publish:${task.id}`, task.dir, async () => {
      const range = await this.range(task)
      if (!range) throw new Error('точно не известно, что изменила эта задача')
      if (!(await changedFiles(task.project, range.before, range.after)).length) throw new Error('команда не изменила ни одного файла')
      return commitNext(task.project, range.before, range.after, title, last)
    })
  }

  /** It was taken on the server, so the copy is not needed any more. */
  async merged(id: string, branch: string): Promise<Task> {
    const task = this.withCopy(id)
    return this.alone(acceptKey(task.id), task.dir, async () => {
      await this.settled(task)
      return this.decide(task, { end: 'accepted', branch }, 'done', `слито из ветки ${branch}`)
    })
  }

  async handover(id: string): Promise<Handover> {
    const asked = this.owner(id)
    if (asked.mode === 'goal') return this.goalHandoverOf(asked)
    const task = this.withCopy(id)
    if (task.asks === 'start') throw new Error('эту задачу ещё не начинали')
    if (isFinal(task.state)) await this.settled(task)
    const steps = this.stepsOf(task), cost = steps.flatMap(step => this.store.legs(step.id)).map(leg => leg.cost).reduce(addCost, undefined)
    return { ...await handover(task, steps, await this.range(task)), ...(cost && { cost }) }
  }

  // ---------- a common goal ----------

  private goalNames(): Record<string, string> {
    return Object.fromEntries(Object.entries(getConfig().crews).map(([id, crew]) => [id, crew.name]))
  }

  private goalRelated(root: Task): Task[] {
    const steps = this.store.steps(root.id), parts = this.store.goalParts(root.id)
    const one = root.goalState?.one?.task ? this.store.getTask(root.goalState.one.task) : undefined
    return [...steps, ...parts, ...(one && one.id !== root.id ? [one] : [])]
  }

  // The common lead reads all project folders of the goal, and for the joint check all copies of the parts too.
  private goalReads(task: Task): string[] | undefined {
    if (!task.parent || (task.step !== 'agree' && task.step !== 'joint')) return undefined
    const root = this.store.getTask(task.parent)
    if (!root || root.mode !== 'goal') return undefined
    const config = getConfig()
    const dirs = (root.crews ?? []).map(id => config.crews[id]?.project).filter((dir): dir is string => !!dir).map(realFolder)
    if (task.step === 'joint') for (const part of this.store.goalParts(root.id)) if (part.dir && existsSync(part.dir)) dirs.push(part.dir)
    return [...new Set(dirs)]
  }

  // Local places of the crew's materials: they are named in the task too, and a sandboxed agent opens them only when they are given.
  private materialsOf(task: Task): string[] | undefined {
    const config = getConfig()
    const crew = task.crew === undefined ? undefined : own(config.crews, task.crew)
    if (!crew?.knowledge?.length || task.crew === undefined) return undefined
    const linked = this.store.linkedTo(task.crew).map(link => link.from)
    const places = knowledgeView(config, task.crew, crew.knowledge, linked)
      .filter(item => !item.forbidden && !isKnowledgeUrl(item.where)).map(({ where }) => expandHome(where))
    return places.length ? places : undefined
  }

  private goalPrompt(root: Task, step: Task): string {
    const names = this.goalNames(), state = root.goalState ?? { phase: 'agree' as const, version: 0, rounds: 0 }
    const config = getConfig()
    const words = this.store.journal(root.id).filter(entry => entry.kind === 'user' && entry.agent === 'user').map(entry => entry.text)
    if (step.step === 'joint') {
      const agreement = state.agreement
      const parts = agreement ? this.goalPartTasks(root).map((part, index) => {
        const crewId = part.crew ?? '', name = names[crewId] ?? crewId
        return `${index + 1}. «${name}» (${crewId}), задача ${part.id}, ${existsSync(part.dir) ? `копия: ${part.dir}` : 'файлы не менялись, копии нет'}, проект: ${part.project}`
      }).join('\n') : ''
      return [
        goalVoice('joint'),
        `Общее дело: ${root.prompt}`,
        agreement ? `Договорённость:\n${goalAgreementText(agreement, names)}` : '',
        parts ? `Копии частей (смотри их вместе):\n${parts}` : '',
        words.length ? `Слова владельца:\n${words.map(word => `- ${word}`).join('\n')}` : '',
      ].filter(Boolean).join('\n\n')
    }
    const crewList = (root.crews ?? []).map((id, index) => {
      const crew = config.crews[id]
      return `${index + 1}. «${crew?.name ?? id}» (${id}), папка проекта: ${crew?.project ?? 'нет'}${crew?.duty ? `. Отвечает за: ${crew.duty}` : ''}`
    }).join('\n')
    const agreement = state.agreement
    const remarks = agreement ? this.goalPartTasks(root).map(part => {
      const crewName = names[part.crew ?? ''] ?? part.crew ?? ''
      const note = part.note?.trim()
      return `- «${crewName}», часть «${part.title}» (${part.id}): ${part.state}${note ? ` — ${note}` : ''}`
    }).join('\n') : ''
    return [
      goalVoice('agree'),
      `Общее дело владельца: ${root.prompt}`,
      `Команды общего дела:\n${crewList}`,
      agreement ? `Прежняя договорённость (версия ${state.version}):\n${goalAgreementText(agreement, names)}` : '',
      remarks ? `Замечания частей:\n${remarks}` : '',
      words.length ? `Слова владельца:\n${words.map(word => `- ${word}`).join('\n')}` : '',
    ].filter(Boolean).join('\n\n')
  }

  // Parts of the goal in the order of the agreement.
  private goalPartTasks(root: Task): Task[] {
    const all = this.store.goalParts(root.id), agreed = root.goalState?.agreement?.parts ?? []
    if (!agreed.length) return all
    const used = new Set<string>()
    const ordered = agreed.map(part => {
      let task = part.task ? all.find(one => one.id === part.task && !used.has(one.id)) : undefined
      if (!task) task = all.find(one => one.crew === part.crew && !used.has(one.id))
      if (task) used.add(task.id)
      return task
    }).filter((one): one is Task => one !== undefined)
    return [...ordered, ...all.filter(one => !used.has(one.id))]
  }

  // Applies the decisions of the pure goalNext() until there is nothing to do right now.
  private advanceGoal(id: string): void {
    // While the owner's decision is carried out, nothing begins and nothing is reported.
    if (this.active.has(acceptKey(id))) return
    try {
      for (let turn = 0; turn < 100; turn++) {
        const root = this.store.getTask(id)
        if (!root || root.mode !== 'goal' || isGoalOver(root)) return
        const next = goalNext(root, this.goalRelated(root), this.store.journal(id), this.goalNames())
        const why = next.act === 'agree' || next.act === 'part' || next.act === 'joint' ? this.unfitGoal(root) : undefined
        if (why) return this.stopGoal(root, why)
        if (!this.applyGoal(root, next)) return
      }
    } catch (error) {
      // One goal that cannot go on must hold neither its owner nor anybody else.
      console.error(`goal ${id}:`, error)
      this.stopGoal(this.task(id), inWords(error))
    } finally {
      this.showGoal(id)
    }
  }

  private showGoal(id: string): void {
    const root = this.store.getTask(id)
    if (!root || root.mode !== 'goal') return
    // One crew was enough: the goal stands and goes on with its task.
    const one = root.goalState?.one && this.store.getTask(root.goalState.one.task)
    if (one && isStuck(one) && !isFinal(root.state)) this.setState(id, 'stopped', one.note)
    const text = goalResult(root, this.goalRelated(root), this.goalNames())
    if (root.state === 'stopped' || root.state === 'failed') {
      if (root.answer !== text) this.store.updateTask(root.id, { answer: text })
      return
    }
    if (root.note !== text || root.answer !== text) this.store.updateTask(root.id, { note: text, answer: text })
  }

  private applyGoal(root: Task, next: GoalNext): boolean {
    const state = root.goalState ?? { phase: 'agree' as const, version: 0, rounds: 0 }
    const names = this.goalNames()
    switch (next.act) {
      case 'wait': return false
      case 'agree': {
        this.store.updateTask(root.id, {
          goalState: { ...state, phase: 'agree', findings: undefined, error: undefined, anyway: undefined, accept: undefined, reason: next.blocked },
        })
        this.addGoalStep(root, 'agree', state.version ? 'Договорённость заново' : 'Договорённость')
        return false
      }
      case 'save': {
        const agreement = next.agreement
        const oldParts = this.store.goalParts(root.id)
        const goalState: GoalState = {
          ...state, phase: 'parts', version: next.version, agreement, rounds: 0, since: undefined, findings: undefined, error: undefined, anyway: undefined, reason: undefined,
        }
        this.store.atomic(() => {
          this.store.updateTask(root.id, { goalState, asks: undefined, ...(isFinal(root.state) ? { state: 'queued' as const, note: undefined } : {}) })
          for (const part of oldParts) this.detachGoalPart(part)
        })
        for (const part of oldParts) if (part.copy?.made !== undefined) void this.discard(this.task(part.id))
        return true
      }
      case 'one': {
        const existing = next.task ? this.store.getTask(next.task) : undefined
        if (existing) return false
        const crew = getConfig().crews[next.crew]
        if (!crew) throw new Error(`нет команды ${next.crew}`)
        const oldParts = this.store.goalParts(root.id)
        this.store.atomic(() => {
          const made = this.create({ dir: crew.project, prompt: next.text, crew: next.crew, mission: root.mission })
          if (root.mission) this.store.updateTask(made.id, { missionRoot: root.id })
          const current = this.store.getTask(root.id)!
          this.store.updateTask(root.id, {
            goalState: { ...(current.goalState ?? state), phase: 'parts', one: { crew: next.crew, task: made.id }, error: undefined, reason: undefined },
            note: `Одной команды достаточно: «${crew.name}». Обычная задача ${made.id}`,
          })
          for (const part of oldParts) this.detachGoalPart(part)
        })
        for (const part of oldParts) if (part.copy?.made !== undefined) void this.discard(this.task(part.id))
        return false
      }
      case 'ask': {
        const note = next.questions.length === 1 ? `Вопрос:\n${next.questions[0]}`
          : `Вопросы:\n${next.questions.map((question, index) => `${index + 1}. ${question}`).join('\n')}`
        this.store.updateTask(root.id, { asks: 'answer', goalState: { ...state, error: undefined } })
        this.setState(root.id, 'stopped', redact(note))
        this.tell(this.task(root.id))
        return false
      }
      case 'part': {
        this.createGoalPart(root, next.index, next.part, next.after)
        return true
      }
      case 'joint': {
        this.addGoalStep(root, 'joint', next.round > 1 ? 'Общая проверка, круг 2' : 'Общая проверка')
        return false
      }
      case 'findings': {
        for (const note of next.notes) this.say(note.task, note.text, { by: 'goal' })
        this.store.updateTask(root.id, { goalState: { ...state, phase: 'parts', rounds: next.round, findings: next.findings, error: undefined } })
        return true
      }
      case 'stop': {
        this.stopGoal(root, next.note, next)
        return false
      }
      case 'finish': {
        if (next.awaits === 'accept') {
          this.store.updateTask(root.id, { goalState: { ...state, phase: 'accept', rounds: next.round ?? state.rounds, findings: next.findings, error: undefined } })
          this.setState(root.id, 'done', redact(next.note))
        } else {
          this.store.updateTask(root.id, { goalState: { ...state, phase: 'accepted', error: undefined } })
          this.setState(root.id, 'done', redact(next.note))
        }
        this.tell(this.task(root.id))
        return false
      }
    }
  }

  private addGoalStep(root: Task, step: 'agree' | 'joint', title: string): Task {
    let number = this.store.steps(root.id).length + 1, id = `${root.id}-${number}`
    while (this.store.getTask(id)) { number++; id = `${root.id}-${number}` }
    const at = this.now()
    return this.store.atomic(() => {
      const current = this.store.getTask(root.id)!
      const made = this.store.createTask({
        id, parent: root.id, dir: root.project, project: root.project, team: root.team, crew: root.crew,
        title, prompt: '', role: 'lead', who: 'Общий ведущий',
        duty: step === 'agree' ? 'Согласует стык между командами' : 'Проверяет все части вместе',
        // One that was stopped holds nobody behind it.
        after: [], step, goalVersion: current.goalState?.version ?? 0, state: 'queued', createdAt: at, updatedAt: at,
      })
      this.store.updateTask(root.id, {
        asks: undefined,
        ...(step === 'joint' && current.goalState && { goalState: { ...current.goalState, phase: 'joint' as const, findings: undefined, error: undefined } }),
        ...(isFinal(current.state) && { state: 'queued' as const, note: undefined }),
      })
      return made
    })
  }

  // Takes an old part of a previous agreement version off the goal: it is stopped and its copy is not kept.
  private detachGoalPart(part: Task): void {
    const word = 'Заменена новой договорённостью'
    for (const step of this.open(part)) {
      const run = this.active.get(step.id)
      if (run && !run.halt) { run.halt = 'stop'; run.abort.abort() }
      if (!isFinal(step.state)) this.setState(step.id, 'stopped', word)
    }
    const run = this.active.get(part.id)
    if (run && !run.halt) { run.halt = 'stop'; run.abort.abort() }
    const cur = this.task(part.id), at = this.now()
    this.store.updateTask(part.id, {
      goal: undefined, agreed: undefined, asks: undefined, writing: undefined,
      copy: { ...(cur.copy ?? { to: 'folder' as const }), end: 'rejected' as const, endedAt: at },
    })
    if (cur.state !== 'stopped') this.setState(part.id, 'stopped', word)
  }

  private createGoalPart(root: Task, index: number, part: GoalPart, after: string[]): void {
    const config = getConfig(), crew = config.crews[part.crew]
    if (!crew) throw new Error(`нет команды ${part.crew}`)
    const id = this.newId(), project = crew.project, to = 'folder' as const // a part always lands in its project folder on acceptance
    const dir = worktreePath(project, id)
    if (!dir) throw new Error(`${project}: не git-репозиторий, отдельная рабочая копия невозможна`)
    const at = this.now(), settings = projectFor(config, project)
    const text = goalAgreementText(root.goalState!.agreement!, this.goalNames(), index)
    const check = crew.check ?? settings.check
    this.store.atomic(() => {
      this.store.createTask({
        id, title: part.title, dir, project, team: settings.team ?? config.defaultTeam, prompt: part.text,
        crew: part.crew, mode: 'auto', check, copy: { to }, goal: root.id, agreed: text,
        ...(root.mission && { missionRoot: root.id }),
        ...(after.length && { after }), state: 'queued', createdAt: at, updatedAt: at,
      })
      const current = this.store.getTask(root.id)!
      const currentState = current.goalState!
      const parts = currentState.agreement!.parts.map((one, at) => at === index ? { ...one, task: id } : one)
      this.store.updateTask(root.id, { goalState: { ...currentState, agreement: { ...currentState.agreement!, parts } } })
    })
    this.advance(id)
  }

  private stopGoal(root: Task, note: string, { round, findings, anyway }: Partial<Extract<GoalNext, { act: 'stop' }>> = {}, byOwner = false): void {
    const state = root.goalState ?? { phase: 'agree' as const, version: 0, rounds: 0 }
    this.store.atomic(() => {
      this.haltSteps(root)
      for (const part of this.goalPartTasks(root)) this.stop(part.id, byOwner ? BY_OWNER : WITH_GOAL)
      if (state.one && this.store.getTask(state.one.task)) this.stop(state.one.task)
      this.store.updateTask(root.id, { goalState: { ...state, error: note, ...(round && { rounds: round }), ...(findings && { findings }), ...(anyway && { anyway }) } })
      this.setState(root.id, 'stopped', redact(note))
    })
    if (!byOwner) this.tell(this.task(root.id))
  }

  // Takes locks for several folders at once, in the order given, so nobody else works in any of them meanwhile.
  private locked<T>(locks: { key: string, root: string }[], work: () => Promise<T>): Promise<T> {
    const added: string[] = []
    for (const { key, root } of locks) {
      if (this.active.has(key)) {
        for (const done of added) this.active.delete(done)
        return Promise.reject(new Error(DECIDING))
      }
      const lock: Run = { root, abort: new AbortController(), finished: Promise.resolve() }
      this.active.set(key, lock)
      added.push(key)
    }
    const working = work()
    for (const key of added) this.active.get(key)!.finished = working.then(() => {}, () => {})
    return working.finally(() => {
      for (const key of added) this.active.delete(key)
      this.tick()
    })
  }

  // After a restart, finishes mending a goal part that was being written when baton died, holding all target folders.
  private recoverGoalAccept(rootId: string): Promise<void> {
    const known = this.recoveries.get(rootId)
    if (known) return known
    const parts = this.store.goalParts(rootId)
    const folders = [...new Set(parts.map(part => workRoot(part.project)))].sort()
    const run = folders.length && !isGoalOver(this.task(rootId))
      ? this.locked([{ key: acceptKey(rootId), root: folders[0] }, ...folders.map(dir => ({ key: `recover:${rootId}:${dir}`, root: dir }))], async () => {
        let mended = false
        for (const part of this.store.goalParts(rootId)) if (part.writing) {
          await this.whole(part.id)
          mended = true
        }
        // Git knows nothing of these, so mend() has left them there.
        for (const { task, state, along } of this.task(rootId).goalState?.accept?.parts ?? []) if (state === 'pending' && along) await this.dropAlong(rootId, this.task(task), along)
        const cur = this.task(rootId), accept = cur.goalState?.accept
        if (accept && !accept.error) {
          const applied = accept.parts.filter(entry => entry.state === 'applied').length
          if (mended || (applied > 0 && applied < accept.parts.length)) {
            this.store.updateTask(rootId, {
              goalState: { ...cur.goalState!, accept: { ...accept, error: 'Приёмка была прервана: изменения не перенесены целиком, повторите приёмку' } },
            })
          }
        }
      })
      : Promise.resolve()
    const tracked = run.catch(error => console.error(`goal ${rootId} recovery: ${error.message}`)).finally(() => {
      if (this.recoveries.get(rootId) === tracked) this.recoveries.delete(rootId)
    })
    this.recoveries.set(rootId, tracked)
    return tracked
  }

  private async acceptGoal(root: Task, agreed: string[] = []): Promise<Task> {
    await this.recoveries.get(root.id)?.catch(() => {})
    const fresh = this.task(root.id), state = fresh.goalState ?? { phase: 'agree' as const, version: 0, rounds: 0 }
    if (state.phase === 'accepted') throw new Error('работа уже принята. Поставьте новую задачу')
    if (state.phase === 'rejected') throw new Error('дело уже отклонено')
    if (!mayTake(state)) throw new Error('общее дело ещё не готово к приёмке')
    this.undecided(root.id)
    const parts = this.goalPartTasks(fresh)
    if (!parts.length) throw new Error('у общего дела нет частей')
    for (const part of parts) {
      if (part.writing) await this.whole(part.id)
      if (isFinal(part.state)) await this.settled(part)
    }
    const waiting = parts.filter(part => part.state !== 'done')
    if (waiting.length) throw new Error(`не все части готовы: ${waiting.map(({ title }) => title).join(', ')}. Примите, когда всё закончится`)
    for (const part of parts) {
      if (part.writing) throw new Error(`часть «${part.title}» ещё записывается. Примите позже`)
      if (this.occupied(part)) throw new Error(`в папке команды «${getConfig().crews[part.crew!]?.name ?? part.crew}» сейчас работает другая задача. Примите, когда она закончит`)
    }
    const folders = [...new Set(parts.map(part => workRoot(part.project)))].sort()
    const locks = [
      { key: acceptKey(root.id), root: folders[0]! },
      ...folders.map(dir => ({ key: `accept:${root.id}:${dir}`, root: dir })),
    ]
    return this.locked(locks, async () => {
      const nowRoot = this.task(root.id), goalState = nowRoot.goalState ?? state
      if (goalState.phase === 'accepted') throw new Error('работа уже принята. Поставьте новую задачу')
      if (goalState.phase === 'rejected') throw new Error('дело уже отклонено')
      if (!mayTake(goalState)) throw new Error('общее дело ещё не готово к приёмке')
      const currentParts = this.goalPartTasks(nowRoot)
      const oldAccept = goalState.accept
      const knownAgreed = [...new Set([...(oldAccept?.agreed ?? []), ...agreed])]
      const setAcceptError = (error: string) => {
        const cur = this.task(root.id), gs = cur.goalState ?? goalState
        this.store.updateTask(root.id, { goalState: { ...gs, accept: { agreed: knownAgreed, parts: gs.accept?.parts ?? [], error } }, note: error, answer: error })
      }
      type PartEntry = NonNullable<GoalState['accept']>['parts'][number]
      type Plan = { part: Task, crewName: string, range: { before: string, after: string }, lost: { path: string, why: string }[], along: string[], changes: string[], entry?: PartEntry }
      const plans: Plan[] = []

      // First check every part without writing anything to the project folders.
      try {
        for (const part of currentParts) {
          const crewName = getConfig().crews[part.crew!]?.name ?? part.crew ?? ''
          const who = `часть «${part.title}» команды «${crewName}»`
          if (part.state !== 'done') throw new Error(`${who} ещё не готова: ${part.state}`)
          if (!part.copy) throw new Error(`у части «${part.title}» нет отдельной копии`)
          if (part.copy.end) throw new Error(`копия части «${part.title}» уже ${part.copy.end === 'accepted' ? 'принята' : 'отклонена'}`)
          if (part.writing) throw new Error(`${who} ещё записывается. Ничего не тронуто`)
          if (this.unsettled(part)) throw new Error(`шаги части «${part.title}» ещё работают. Ничего не тронуто`)
          const range = await this.range(part)
          if (!range) throw new Error(`точно не известно, что изменила ${who}. Ничего не тронуто`)
          // It is there since the acceptance that was cut off, and what the owner has done on top of it is his.
          const entry = oldAccept?.parts.find(({ task, state }) => task === part.id && state !== 'pending')
          if (entry) {
            plans.push({ part, crewName, range, lost: [], along: [], changes: [], entry })
            continue
          }
          const loose = await unjoined(part.project, range.before, range.after)
          if (loose.length) throw new Error(`две правки ещё не соединены в части «${part.title}»: ${loose.slice(0, 3).join(', ')}. Верните работу команде. Ничего не тронуто`)
          const { along, lost } = await losses(part, range, this.stepsOf(part))
          const changed = await changedFiles(part.project, range.before, range.after)
          if (!changed.length && !along.length && !lost.length && part.copy.to === 'branch') throw new Error(`в ветку сохранять нечего: часть «${part.title}» не изменила файлы. Ничего не тронуто`)
          const torn = await checkCarry(part.project, range.before, range.after)
          if (torn.length) throw new Error(`Не удалось перенести все части: ${who}: в папке ${part.project} изменены те же места (${torn.slice(0, 3).join(', ')}). Ничего не тронуто`)
          plans.push({ part, crewName, range, lost, along, changes: changed })
        }
        const allLost = plans.flatMap(({ part, crewName, lost }) => lost.map(({ path, why }) => ({ crew: crewName, path: `${part.id}:${path}`, why })))
        const missing = allLost.filter(({ path }) => !knownAgreed.includes(path))
        if (missing.length) throw new Error(`не всё удастся сохранить, нужно ваше согласие: ${missing.map(({ crew, path, why }) => `${crew}: ${path} (${why})`).join('; ')}. Ничего не тронуто`)
        for (const plan of plans) {
          if (plan.entry) continue
          const before = await snapshot(plan.part.project, `refs/baton/${plan.part.id}/goal-accept/before`, `baton ${plan.part.id} goal-accept before`)
          if (!before) throw new Error(`не получилось запомнить, как папка ${plan.part.project} выглядит сейчас. Ничего не тронуто`)
          plan.entry = { task: plan.part.id, before, state: 'pending', ...(plan.along.length && { along: plan.along }) }
        }
      } catch (failure) {
        const there = (oldAccept?.parts ?? []).filter(({ state }) => state !== 'pending').map(({ task }) => this.task(task).project)
        const error = there.length ? new Error(`${(failure as Error).message.replace(/ Ничего не тронуто$/, '')} С прошлой приёмки часть работы уже лежит в папке ${few(there)}: повторите приёмку, когда ничего не мешает, или отклоните дело, и baton уберёт её`) : failure as Error
        setAcceptError(error.message)
        throw error
      }

      // The whole plan is saved before the first write, so a restart knows what was already moved.
      const updated: GoalState = { ...goalState, accept: { agreed: knownAgreed, parts: plans.map(plan => plan.entry!), error: undefined } }
      this.store.updateTask(root.id, { goalState: updated })

      // Then transfer all of them. A failure returns what was already transferred.
      let current: Plan | undefined
      try {
        for (const plan of plans) {
          current = plan
          const entry = this.task(root.id).goalState!.accept!.parts.find(one => one.task === plan.part.id)!
          if (entry.state === 'applied' || entry.state === 'accepted') continue
          // Keeps the recorded plan fresh for a restart in the middle of each transfer.
          this.updateGoalAcceptPart(root.id, plan.part.id, { before: entry.before })
          if (plan.part.copy!.to === 'branch') {
            const branch = await commitBranch(plan.part.project, plan.range.before, plan.range.after, branchName(plan.part), plan.part.title)
            this.updateGoalAcceptPart(root.id, plan.part.id, { state: 'applied', applied: branch })
            continue
          }
          const before = entry.before!
          const torn = await this.write(plan.part.id, plan.part.project, plan.range.before, plan.range.after, before, async () => {
            if (plan.part.copy!.to === 'folder' && plan.along.length) await bring(plan.part.dir, plan.part.project, plan.along)
            const applied = await snapshot(plan.part.project, `refs/baton/${plan.part.id}/goal-accept/after`, `baton ${plan.part.id} goal-accept after`)
            if (!applied) throw new Error(`не получилось запомнить, что применилось в папке ${plan.part.project}`)
            this.store.atomic(() => {
              this.store.updateTask(plan.part.id, { writing: undefined })
              this.updateGoalAcceptPart(root.id, plan.part.id, { state: 'applied', applied })
            })
          })
          if (torn.length) throw new Error(`в папке ${plan.part.project} изменены те же места (${torn.slice(0, 3).join(', ')}). Часть «${plan.part.title}» не перенесена`)
        }
        current = undefined
      } catch (error) {
        const reason = current
          ? `часть «${current.part.title}» команды «${current.crewName}»: ${(error as Error).message}`
          : (error as Error).message
        const { restored, failed } = await this.rollbackGoalAccept(root.id)
        const message = failed.length
          ? `Не удалось перенести все части: ${reason}. Не удалось вернуть изменения в папке: ${failed.join('; ')}${restored.length ? `. Возвращены папки: ${restored.join(', ')}` : ''}`
          : `Не удалось перенести все части: ${reason}. Ранее перенесённые части возвращены, папки проектов не изменены`
        const cur = this.task(root.id), gs = cur.goalState ?? goalState
        this.store.updateTask(root.id, { goalState: { ...gs, accept: { agreed: knownAgreed, parts: gs.accept?.parts ?? [], error: message } }, note: message, answer: message })
        throw new Error(message)
      }

      // All writes are done: mark the whole goal accepted in one change.
      const at = this.now()
      this.store.atomic(() => {
        const currentRoot = this.task(root.id)
        const partsInState = currentRoot.goalState?.accept?.parts ?? []
        for (const { part } of plans) {
          const cur = this.task(part.id)
          const entry = partsInState.find(one => one.task === part.id)
          this.store.updateTask(part.id, {
            copy: { ...cur.copy!, end: 'accepted', endedAt: at, ...(cur.copy!.to === 'branch' && entry?.applied && { branch: entry.applied }) },
            writing: undefined,
          })
        }
        const cur = this.task(root.id), gs = cur.goalState!
        const accepted: GoalState = { ...gs, phase: 'accepted', findings: undefined, error: undefined, anyway: undefined, accept: undefined }
        this.store.updateTask(root.id, { goalState: accepted, note: 'Дело принято: все части перенесены в проекты', answer: 'Дело принято: все части перенесены в проекты' })
        this.setState(root.id, 'done', 'Принято: все части перенесены в проекты')
        this.journal(root.id, this.lastLeg(cur), 'baton', 'note', 'Общее дело принято: все части перенесены в проекты')
      })
      for (const { part } of plans) void this.discard(this.task(part.id))
      return this.task(root.id)
    })
  }

  private updateGoalAcceptPart(rootId: string, taskId: string, patch: Partial<NonNullable<GoalState['accept']>['parts'][number]>): void {
    this.store.atomic(() => {
      const cur = this.task(rootId), gs = cur.goalState
      if (!gs?.accept) return
      const parts = gs.accept.parts.map(entry => entry.task === taskId ? { ...entry, ...patch } : entry)
      this.store.updateTask(rootId, { goalState: { ...gs, accept: { ...gs.accept, parts } } })
    })
  }

  // Takes away what baton has brought to the folder besides the files of git.
  private async dropAlong(rootId: string, part: Task, along: string[]): Promise<void> {
    if (existsSync(part.dir)) await takeBack(part.dir, part.project, along)
    this.updateGoalAcceptPart(rootId, part.id, { along: undefined })
  }

  // Returns the parts already moved into their project folders to their snapshots before the transfer. A part counts as moved until it is really back.
  private async rollbackGoalAccept(rootId: string): Promise<{ restored: string[], failed: string[] }> {
    const entries = (this.task(rootId).goalState?.accept?.parts ?? []).filter(entry => entry.state === 'applied' || entry.along).reverse()
    const failed: string[] = []
    const restored: string[] = []
    for (const entry of entries) {
      const part = this.task(entry.task)
      const back = () => this.store.atomic(() => {
        this.store.updateTask(part.id, { writing: undefined })
        this.updateGoalAcceptPart(rootId, part.id, { state: 'pending', applied: undefined })
      })
      try {
        if (entry.state !== 'applied') {
          await this.dropAlong(rootId, part, entry.along!)
          continue
        }
        if (part.copy?.to === 'branch' && entry.applied) {
          await removeBranch(part.project, entry.applied)
          back()
        } else if (entry.applied && entry.before) {
          const now = await snapshot(part.project, `refs/baton/${part.id}/goal-accept/rollback`, `baton ${part.id} goal-accept rollback`)
          if (!now) throw new Error(`не получилось запомнить папку ${part.project}`)
          const torn = await this.write(part.id, part.project, entry.applied, entry.before, now, back)
          if (torn.length) throw new Error(`изменены те же места: ${few(torn)}`)
        }
        if (entry.along) await this.dropAlong(rootId, part, entry.along)
        restored.push(part.project)
      } catch (undoError) {
        failed.push(`${part.project} (${(undoError as Error).message})`)
      }
    }
    return { restored, failed }
  }

  // Under the same lock as the acceptance: only one of them decides, and the other hears that.
  private async rejectGoal({ id }: Task): Promise<Task> {
    await this.recoveries.get(id)?.catch(() => {})
    return this.locked([{ key: acceptKey(id), root: `goal:${id}` }], () => this.rejectGoalNow(this.task(id)))
  }

  private async rejectGoalNow(root: Task): Promise<Task> {
    const state = root.goalState ?? { phase: 'agree' as const, version: 0, rounds: 0 }
    if (state.phase === 'accepted') throw new Error('дело уже принято: отклонить нельзя')
    if (state.phase === 'rejected') {
      if (root.state !== 'stopped' || root.note !== REJECTED) return this.setState(root.id, 'stopped', REJECTED)
      return root
    }
    const applied = this.goalPartTasks(root).filter(part => state.accept?.parts.some(entry => entry.task === part.id && entry.state === 'applied'))
    if (applied.length) {
      const taken = applied.find(part => this.occupied(part))
      if (taken) throw new Error(`в папке ${taken.project} сейчас работает другая задача. Отклоните, когда она закончит`)
      const folders = [...new Set(applied.map(part => workRoot(part.project)))].sort()
      const { failed } = await this.locked(folders.map(dir => ({ key: `reject:${root.id}:${dir}`, root: dir })), () => this.rollbackGoalAccept(root.id))
      if (failed.length) throw new Error(`Не удалось вернуть изменения в папке: ${failed.join('; ')}`)
    }
    this.haltSteps(root)
    if (!isFinal(root.state)) this.setState(root.id, 'stopped', BY_OWNER)
    const parts = this.goalPartTasks(root)
    const one = state.one?.task ? this.store.getTask(state.one.task) : undefined
    const all = [...parts, ...(one && !parts.some(part => part.id === one.id) ? [one] : [])]
    for (const part of all) {
      if (!isFinal(part.state)) this.stop(part.id)
      if (part.writing) await this.whole(part.id)
    }
    for (const part of all) {
      await this.settled(part)
      const cur = this.task(part.id)
      for (const step of this.open(cur)) {
        const run = this.active.get(step.id)
        if (run && !run.halt) { run.halt = 'stop'; run.abort.abort() }
        if (!isFinal(step.state)) this.setState(step.id, 'stopped', BY_OWNER)
      }
      const at = this.now()
      if (cur.copy) this.store.updateTask(part.id, { copy: { ...cur.copy, end: 'rejected', endedAt: at }, asks: undefined, writing: undefined })
      this.store.updateTask(part.id, { state: 'stopped', note: REJECTED, asks: undefined })
      await this.discard(this.task(part.id))
    }
    this.store.updateTask(root.id, { goalState: { ...state, phase: 'rejected', error: undefined, anyway: undefined, accept: undefined }, asks: undefined })
    const done = this.setState(root.id, 'stopped', REJECTED)
    this.journal(root.id, this.lastLeg(root), 'baton', 'note', 'Общее дело отклонено')
    return done
  }

  private async goalHandoverOf(root: Task): Promise<Handover> {
    const names = this.goalNames(), parts = this.goalPartTasks(root)
    const cards: GoalHandoverInput[] = []
    for (const part of parts) {
      const range = await this.range(part)
      if (!range) {
        const why = redact(`${await obstacle(part.dir) ?? 'снимок последнего этапа не сделан'}. Копия лежит в ${part.dir}`)
        cards.push({ task: part, unknown: why })
        continue
      }
      const card = await handover(part, this.stepsOf(part), range)
      const shown: Task = part.copy?.to === 'branch' && !part.copy.branch ? { ...part, copy: { ...part.copy, branch: branchName(part) } } : part
      cards.push({ task: shown, files: card.files, along: card.along, lost: card.lost, facts: card.facts, unknown: card.unknown })
    }
    const goal = goalHandover(root, cards, names)
    return {
      id: root.id, title: redact(root.title), state: root.state, asked: redact(root.prompt), said: [], facts: this.jointFacts(root),
      to: parts[0]?.copy?.to ?? 'folder', along: [], lost: goal.parts.flatMap(part => part.lost), goal,
    }
  }

  // What the common check has said about every point of the agreement.
  private jointFacts(root: Task): Handover['facts'] {
    const steps = this.store.steps(root.id), done = root.goalState?.agreement?.done ?? [], last = steps.findLast(({ step }) => step === 'joint')
    const strange = [...new Set(steps.flatMap(step => step.strange ?? []))]
    const touched = strange.length ? [{ text: redact(`Пока общий ведущий читал проекты, в них изменилось: ${few(strange)}. Если это не вы, проверьте`) }] : []
    if (last?.state !== 'done' || last.goalVersion !== root.goalState?.version) return touched
    try {
      return [...touched, ...readJoint(last.answer ?? '', done, root.crews ?? [], this.goalNames()).criteria
        .map(({ n, met, how }) => ({ text: redact(`${done[n - 1]}${met === 'yes' ? '' : met === 'no' ? ': не выполнено' : ': не проверено'}${how ? `. ${how}` : ''}`), good: met === 'yes' || undefined, item: redact(done[n - 1]!), met }))]
    } catch {
      return touched
    }
  }

  // A task that was stopped is over at once, but its agent may still be writing its last words into the files.
  private async settled(task: Task): Promise<void> {
    this.early.get(task.id)?.abort.abort()
    await Promise.all([this.early.get(task.id)?.done, ...this.stepsOf(task).map(step => this.active.get(step.id)?.finished)])
  }

  private unsettled = (task: Task): boolean => this.stepsOf(task).some(({ id }) => this.active.has(id))

  private withCopy(id: string): Task & { copy: Copy } {
    const { copy, ...task } = this.owner(id)
    if (!copy) throw new Error('эта задача шла прямо в папке, принимать нечего')
    this.checkOpen({ ...task, copy })
    return { ...task, copy }
  }

  // After the decision there is no copy to go on in.
  private checkOpen({ id, copy }: Task): void {
    if (copy?.end) throw new Error(`работа уже ${copy.end === 'accepted' ? 'принята' : 'отклонена'}. Поставьте новую задачу`)
    this.undecided(id)
  }

  // A part is decided about together with its goal.
  private undecided(id: string): void {
    const goal = this.store.getTask(id)?.goal
    if (this.active.has(acceptKey(id)) || (goal !== undefined && this.active.has(acceptKey(goal)))) throw new Error(DECIDING)
  }

  private decide(task: Task & { copy: Copy }, end: Pick<Copy, 'end' | 'branch'>, state: 'done' | 'stopped', note: string): Task {
    const decided = this.store.atomic(() => {
      for (const step of this.open(task)) this.setState(step.id, 'stopped', BY_OWNER)
      this.dropParts(task)
      // The owner has looked himself, so nothing is left to confirm.
      this.store.updateTask(task.id, { copy: { ...task.copy, ...end, endedAt: this.now() }, confirmed: undefined, asks: undefined, writing: undefined })
      return this.setState(task.id, state, state === 'done' && task.state === 'done' && task.note ? `${task.note.replace(/\.$/, '')}. ${capital(note)}` : note)
    })
    void this.discard(task)
    return decided
  }

  // The parts that were not joined are of no use without the task.
  private dropParts(task: Task): void {
    for (const step of this.stepsOf(task)) if (isPart(step)) {
      this.store.updateTask(step.id, { copy: { ...step.copy!, end: 'rejected', endedAt: this.now() } })
      void this.discard(step)
    }
  }

  private discard({ id, project, dir }: Task): Promise<void> {
    return this.alone(`discard:${id}`, worktreePath(project, id) ?? dir, () => removeWorktree(project, id)).catch(error => console.error(`the copy of ${id} is still there: ${error.message}`))
  }

  // Baton itself writes into the folder, and `then` puts down that it is done and takes `writing` away in the same change. Killed or failed
  // in between, it has not happened: the folder becomes as it was, see whole(). Returns the files that clash, then nothing is touched.
  private async write(root: string, dir: string, from: string, to: string, now: string, then: () => void | Promise<void>, only?: string[]): Promise<string[]> {
    this.writing.add(root)
    try {
      const torn = await carry(dir, from, to, now, goal => { this.store.updateTask(root, { writing: { dir, now, goal } }) }, only)
      if (!torn.length) await then()
      return torn
    } catch (error) {
      const { writing } = this.task(root)
      // One that says so has already put everything back.
      if (writing && !(error instanceof HalfWritten)) {
        await mend(dir, now, writing.goal)
        this.store.updateTask(root, { writing: undefined })
      }
      throw error
    } finally {
      this.writing.delete(root)
    }
  }

  // What was cut off in the middle has simply not happened: the folder becomes as it was before it, and then all goes its usual way.
  private whole(id: string): Promise<void> {
    const { writing } = this.task(id), known = this.mending.get(id)
    if (!writing || this.writing.has(id)) return Promise.resolve()
    if (known) return known
    const { dir, now, goal } = writing, root = workRoot(dir)
    const work = this.busy(root) || this.held(this.task(id), root) ? Promise.reject(new Error('в этой папке сейчас работает другая задача')) : this.alone(`mend:${id}`, root, async () => {
      if (!existsSync(dir)) throw new Error(`нет папки ${dir}`)
      await mend(dir, now, goal)
      this.store.updateTask(id, { writing: undefined })
    })
    const mending = work.catch(error => {
      const why = `baton выключили, пока он записывал изменения в папку, и вернуть её как было не вышло: ${clipLine(error.message, 200)}`
      this.store.atomic(() => {
        for (const step of this.open(this.task(id))) if (step.id !== id && !isStuck(step)) this.setState(step.id, 'stopped', WITH_TASK)
        this.setState(id, 'stopped', `${why}. Нажмите «Продолжить», чтобы попробовать ещё раз`)
      })
      this.tell(this.task(id))
      throw new Error(why)
    }).finally(() => {
      this.mending.delete(id)
      this.tick()
    })
    this.mending.set(id, mending)
    return mending
  }

  // Nobody may work in this place meanwhile.
  private async alone<T>(key: string, root: string, work: () => Promise<T>): Promise<T> {
    const lock: Run = { root, abort: new AbortController(), finished: Promise.resolve() }
    this.active.set(key, lock)
    const working = work()
    lock.finished = working.then(() => {}, () => {})
    try {
      return await working
    } finally {
      this.active.delete(key)
      this.tick()
    }
  }

  // What the task has changed; undefined when nobody knows, because the folder is not in git.
  async changes(id: string): Promise<string[] | undefined> {
    const task = this.owner(id)
    const range = existsSync(task.project) ? await this.range(task) : undefined
    return range && changedFiles(task.project, range.before, range.after)
  }

  /** The same with the lines, for the owner to look at. */
  async diffs(id: string): Promise<FileDiff[] | undefined> {
    const task = this.owner(id), range = existsSync(task.project) ? await this.range(task) : undefined
    return range && (await fileDiffs(task.project, range.before, range.after)).map(file => ({ ...file, lines: file.lines?.map(redact) }))
  }

  // Takes a health key or a plain name of an agent or a provider. An agent is healed together with its account.
  heal(key?: string): void {
    const config = getConfig()
    const name = key?.replace(/^(agent|provider):/, '') ?? ''
    const kind = key === name ? undefined : key?.split(':')[0]
    if (key === undefined) this.health.heal()
    else if (kind !== 'provider' && Object.hasOwn(config.agents, name)) {
      for (const own of healthKeys(name, config.agents[name])) this.health.heal(own)
    } else if (kind !== 'agent' && Object.hasOwn(config.providers, name)) {
      const own = (row: { key: string }) => row.key === `provider:${name}` || row.key.startsWith(`model:${name}/`)
      for (const row of this.health.rows().filter(own)) this.health.heal(row.key)
    } else if (this.health.rows().some(row => row.key === key) || (key.startsWith('model:') && candidates(config, key.slice('model:'.length)).length)) this.health.heal(key)
    else throw new Error(`нет агента или провайдера ${key}`)
    for (const { rest } of this.memories.values()) rest.clear()
    this.tick()
  }

  // ---------- schedule ----------

  start(): void {
    this.started = true
    this.store.loseHelpers(this.now())
    for (const { id, writing } of this.store.listTasks({ top: true })) if (writing) this.whole(id).catch(error => console.error(`task ${id}: ${error.message}`))
    for (const task of this.store.listTasks({ top: true })) {
      if (task.mode === 'goal' && !isGoalOver(task) && mayTake(task.goalState)
        && (task.goalState!.accept || this.store.goalParts(task.id).some(part => part.writing))) void this.recoverGoalAccept(task.id)
    }
    for (const task of [...this.store.listTasks({ state: 'running' }), ...this.store.listTasks({ state: 'stopped' })]) {
      if (this.active.has(task.id) || isRoot(task)) continue
      const cut = this.store.legs(task.id).filter(leg => leg.outcome === undefined)
      for (const leg of cut) {
        // Nobody has worked since its last word: baton may have been off all night.
        this.store.updateLeg(leg.id, { endedAt: Math.max(leg.startedAt, this.store.heardAt(task.id, leg.id) ?? 0), outcome: 'failed', failure: { kind: 'crash', message: 'baton перезапущен', scope: 'none' } })
      }
      if (task.state === 'running') this.setState(task.id, 'queued', 'baton перезапущен, задача продолжится')
      if (cut.length) this.keepLeft(task, cut.at(-1)!.id)
    }
    for (const task of this.unfinished()) if (isRoot(task)) {
      // Whatever is wrong with one of them, the others and the service itself go on.
      try {
        task.mode === 'goal' ? this.advanceGoal(task.id) : this.advance(task.id)
      } catch (error) {
        console.error(`task ${task.id}:`, error)
      }
    }
    for (const step of this.store.listTasks()) if (step.parent && step.copy?.end && existsSync(worktreePath(step.project, step.id) ?? '')) void this.discard(step)
    // Copies that nobody needs any more, but the daemon went down before they were gone. A goal part keeps its copy until the whole goal is accepted or rejected.
    for (const task of this.store.listTasks({ top: true })) if (task.accepts && awaits(task)) this.ripe.add(task.id)
    else if (task.copy && isFinal(task.state) && !awaits(task) && existsSync(task.dir)
      && (task.goal === undefined || ['accepted', 'rejected'].includes(this.store.getTask(task.goal)?.goalState?.phase ?? ''))) void this.discard(task)
    this.tick()
  }

  // What an agent cut off by the restart has left in the files is a part of its task, even if nobody goes on with it.
  private keepLeft(task: Task, leg: number): void {
    if (task.step === 'look') return
    const run: Run = { root: this.folder(task), abort: new AbortController(), finished: Promise.resolve() }
    this.active.set(task.id, run)
    const number = this.store.legs(task.id).length
    const ready = this.mending.get(task.parent ?? '')?.catch(() => {}) ?? Promise.resolve()
    run.finished = ready.then(() => snapshot(task.dir, `refs/baton/${task.id}/${number}`, `baton ${task.id} ${number}`)).then(commit => {
      this.store.updateLeg(leg, { snapshot: commit })
      this.active.delete(task.id)
      this.tick()
    })
  }

  async close(): Promise<void> {
    this.started = false
    clearTimeout(this.timer)
    const runs = [...this.active.values()]
    for (const run of runs) {
      run.halt ??= 'close'
      run.abort.abort()
    }
    for (const { abort } of this.early.values()) abort.abort()
    await Promise.all([...runs.map(run => run.finished), ...[...this.early.values()].map(({ done }) => done)])
  }

  // Starts everything that can work now. Runs at least every minute, because timers stand still while the Mac sleeps.
  tick(): void {
    if (!this.started) return
    clearTimeout(this.timer)
    // A daemon that has never seen a valid config knows no agents: the tasks wait until the owner fixes the file.
    if (!Object.keys(getConfig().agents).length && configError()) {
      this.timer = setTimeout(() => this.tick(), MINUTE * this.scale)
      return
    }
    for (const [id, run] of this.active) {
      if (run.agent && !run.halt && !this.mayWork(this.task(id), run.agent)) run.abort.abort()
    }
    // A folder that is busy now will be free, so that is not a refusal: the work stays ripe.
    for (const id of this.ripe) if (!this.occupied(this.task(id)) && !this.unsettled(this.task(id))) void this.acceptItself(id)
    let nextWake = Infinity
    // The first part of every task goes before the second of any, so that one crew does not keep the others waiting.
    const all = this.unfinished().flatMap(task => this.open(task).map((step, rank) => ({ task, step, rank }))).sort((a, b) => a.rank - b.rank)
    for (const { task, step } of all) {
      if (task.writing && !this.writing.has(task.id)) {
        this.whole(task.id).catch(() => {})
        continue
      }
      if (step.state === 'running' || (step.parent && isStuck(step))) continue
      if (step.state === 'waiting') {
        const choice = this.choose(step)
        if (choice.wait) {
          this.wait(step, choice.wait)
          nextWake = Math.min(nextWake, choice.wait.until!)
          continue
        }
      }
      const root = this.folder(task)
      // A crew does one thing at a time, even when each has a copy of its own: the owner sees what it does.
      // A goal root is not a task of its crew, so its common lead does not wait for the crew's queue.
      const busy = this.active.has(step.id) || this.busy(root, task.id) || this.full(task) || this.held(task, root)
        || (!isGoalRoot(task) && isRoot(task) && task.mode !== 'look' && this.others(task).some(({ crew }) => crew === task.crew))
      const policy = this.store.registry.policy
      if (!busy && this.active.size < Math.min(getConfig().maxParallel, policy.economy ? policy.parallel : Infinity)) this.launch(step, isPart(step) ? step.dir : root)
    }
    const delay = Math.min(Math.max(nextWake - this.now(), 1000), MINUTE)
    this.timer = setTimeout(() => this.tick(), delay * this.scale)
  }

  private launch(task: Task, root: string): void {
    const run: Run = { root, owner: task.parent ?? task.id, abort: new AbortController(), finished: Promise.resolve() }
    this.active.set(task.id, run)
    this.setState(task.id, 'running')
    if (task.crew && task.mode !== 'look') this.deliver(task.crew)
    run.finished = this.work(task.id, run)
      .catch(error => {
        console.error(`task ${task.id} failed:`, error)
        if (!run.halt) this.finish(task.id, 'failed', `внутренняя ошибка baton: ${clipLine(String(error?.message ?? error), 200)}`)
      })
      .finally(() => {
        this.active.delete(task.id)
        this.tick()
      })
  }

  // Oldest first.
  private unfinished(): Task[] {
    return (['waiting', 'queued', 'running'] as const).flatMap(state => this.store.listTasks({ state, top: true, looks: true }).reverse())
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  // Between its steps a crew's task has no agent, but nobody else may get into its files.
  private held(task: Task, root: string): boolean {
    return this.others(task).some(other => overlap(this.folder(other), root))
  }

  // Other tasks of crews that are in work. A goal root is not a task in a folder: it never runs an agent itself.
  private others(task: Task): Task[] {
    return (['running', 'waiting'] as const).flatMap(state => this.store.listTasks({ state, top: true })).filter(other => isRoot(other) && other.id !== task.id && !isGoalRoot(other))
  }

  private occupied(task: Task): boolean {
    const root = placeOf(task)
    return this.busy(root) || this.held(task, root)
  }

  private busy(root: string, owner?: string): boolean {
    return [...this.active.values(), ...[...this.early].map(([owner, { root }]) => ({ owner, root }))].some(run => (owner === undefined || run.owner !== owner) && overlap(run.root, root))
  }

  // Before anybody has begun the check runs once, and the others wait for it. A red one may stop the task, so they wait until somebody begins all the same.
  private full(task: Task): boolean {
    if (!isRoot(task)) return false
    // Whoever was taken off may still be writing his last words into the files.
    if (this.store.steps(task.id).some(({ id, note }) => note === TAKEN_OFF && this.active.has(id))) return true
    const { check, checks } = task, builds = this.store.steps(task.id).filter(({ step }) => step === 'build')
    const early = check !== undefined && builds.length > 0 && !checks?.some(({ before, ok }) => before && ok) && !builds.some(({ id }) => this.store.legs(id).length)
    return [...this.active.values()].filter(({ owner }) => owner === task.id).length >= (early ? 1 : limitsOf(getConfig(), task.crew).parallel)
  }

  // A worktree belongs to its task alone, and until it is made its path says nothing about the repository.
  // The copy of a folder is made while nobody changes that folder.
  // Whoever only looks for work stands in nobody's way.
  // A goal root and its common lead steps stand in no project folder at all.
  private folder(task: Task): string {
    const { id, dir, project, copy, mode, parent } = task
    if (isGoalLead(task)) return `goal:${parent ?? id}`
    return mode === 'look' ? `look:${id}` : dir === project || (!parent && copy?.to === 'folder' && copy.made === undefined) ? workRoot(project) : dir
  }

  // Where the work of a copy comes to: that of a part to the others of its task.
  private goal({ parent, project }: Task): string {
    return parent ? this.folder(this.task(parent)) : workRoot(project)
  }

  // ---------- a crew's task ----------

  // Reads what is next from the database alone, so it may be repeated at any moment.
  private advance(id: string): void {
    const root = this.task(id)
    if (isFinal(root.state)) return
    if (root.mode === 'goal') return this.advanceGoal(root.id)
    const steps = this.store.steps(id)
    const listened = Math.max(0, ...listeners(steps).map(step => this.store.legs(step.id).at(-1)?.id ?? 0))
    const all = this.store.journal(id), journal = this.tired(root, all) ? all.filter(({ kind }) => kind !== 'news') : all
    const next = nextStep(root, steps, journal, limitsOf(getConfig(), root.crew), ownRoles(getConfig(), root.crew), listened)
    if ('steps' in next) return this.mirror(id)
    if ('finish' in next) {
      this.store.atomic(() => {
        this.store.updateTask(id, {
          answer: root.mode === 'look' ? steps.at(-1)!.answer : report(steps), confirmed: next.finish === 'done' ? next.proven : undefined, asks: next.finish === 'done' ? undefined : next.asks,
          accepts: next.finish === 'done' && next.proven && this.mayAccept(root) && flawless(root, weighty(steps)) || undefined, refused: undefined,
        })
        this.setState(id, next.finish, redact(next.note))
      })
      if (next.finish === 'done' && root.copy && root.changes?.files === 0 && !root.changes.apart?.length) {
        // Nothing to accept. If the owner asks for more, the copy is made anew.
        this.store.updateTask(id, { copy: { to: root.copy.to }, accepts: undefined })
        void this.discard(root)
      }
      if (this.task(id).accepts) return void this.ripe.add(id)
      if (root.goal) return this.partOver(root.id, root.goal)
      this.advanceOneGoal(root.id)
      return this.tell(this.task(id))
    }
    this.store.atomic(() => {
      if (next.check !== undefined) this.store.updateTask(id, { check: next.check })
      // The work changes again, so nobody looks at it now, neither those who have begun nor those behind them.
      for (const step of steps) if (step.step === 'review' && step.state !== 'done' && step.state !== 'failed' && step.note !== TAKEN_OFF) {
        const run = this.active.get(step.id)
        if (run) {
          run.halt = 'stop'
          run.abort.abort()
        }
        this.setState(step.id, 'stopped', TAKEN_OFF)
        // A check of his that was cut off will never have a result.
        const { checks } = this.task(id)
        if (checks?.some(({ ok }) => ok === undefined)) this.store.updateTask(id, { checks: checks.filter(({ ok }) => ok !== undefined) })
      }
      this.addSteps(root, next.add)
    })
  }

  // Only by the command that the owner has set himself: one that the lead has made up proves nothing.
  private mayAccept({ source, copy, check, crew, project }: Task): boolean {
    const config = getConfig()
    return copy !== undefined && own(config.sources, source ?? '')?.accept === 'auto' && check === (own(config.crews, crew ?? '')?.check ?? projectFor(config, project).check)
  }

  private async acceptItself(id: string): Promise<void> {
    this.ripe.delete(id)
    const task = this.task(id)
    // The owner may have said something else meanwhile.
    if (!task.accepts || !awaits(task)) return
    let refused: string | undefined
    try {
      if (!this.mayAccept(task)) throw new Error('приёмка снова за вами')
      await this.accept(id)
    } catch (error) {
      refused = redact(clipLine((error as Error).message, 200))
    }
    this.store.updateTask(id, { accepts: undefined, refused })
    this.tell(this.task(id))
  }

  private addSteps({ id, dir, project, team, first, crew, exclude, tracker }: Task, drafts: Draft[]): void {
    const known = this.store.steps(id).length
    const named = (index: number) => `${id}-${known + index + 1}`
    for (const [index, { needs, apart, ...draft }] of drafts.entries()) {
      const at = this.now()
      const { title, duty } = roleOf(getConfig(), draft.role, crew)
      this.store.createTask({
        id: named(index), dir: apart ? worktreePath(project, named(index))! : dir, project, team, crew, exclude, tracker, parent: id, ...draft, ...(needs && { after: needs.map(named) }), ...(apart && { copy: { to: 'folder' as const } }), who: draft.who ?? title, duty: draft.duty ?? duty,
        first: draft.role === 'builder' ? first : undefined, state: 'queued', createdAt: at, updatedAt: at,
      })
    }
  }

  // `wish` is what the owner wants after the end. It becomes a step of its own when nothing else is open.
  // `id`: the one he has named, and then whoever has stopped for a reason of his own stays so.
  private reopen(task: Task, wish = '', id = task.id, byGoal = false): void {
    this.checkOpen(task)
    if (task.accepts || task.refused) this.store.updateTask(task.id, { accepts: undefined, refused: undefined })
    if (this.undone(task)) throw new Error(`${UNDONE}, продолжать нечего. Поставьте задачу заново`)
    if (crewGone(task)) throw new Error(CREW_GONE)
    const { asks, ticket } = task
    if (asks === 'start' && ticket?.bare && !wish.trim()) throw new Error(`в ${ticket.key} не написано, что сделать. Допишите это своими словами`)
    if (asks === 'answer' && !wish.trim()) throw new Error('команда ждёт ответа на вопросы. Напишите его')
    const open = this.open(task)
    if (task.state !== 'waiting' && !byGoal) this.journal(task.id, this.lastLeg(task), 'owner', 'note', 'владелец продолжил задачу')
    // A waiting task keeps its folder.
    if (asks) this.store.updateTask(task.id, { asks: undefined, ...(asks === 'start' && ticket && { title: ticketTitle(ticket) }) })
    if (task.state !== 'waiting' || !task.crew) this.setState(task.id, 'queued')
    if (!task.crew) return
    const named = open.some(step => step.id === id)
    if (open.length) for (const step of open) { if (step.state !== 'running' && (!named || step.id === id || !isStuck(step) || WITH_ALL.includes(step.note ?? ''))) this.again(step.id) }
    else if (asks === 'answer') this.addSteps(task, [planDraft])
    else if (wish && asks !== 'start') this.addSteps(task, [fixDraft(task, this.store.steps(task.id), wish)])
    else this.advance(task.id)
    // Nobody looks at a work for which there are words that nobody has heard yet.
    if (open.length && open.every(({ step }) => step === 'review')) this.advance(task.id)
  }

  // Some of its parts have stopped while the others go on. The limits are counted anew, or it would stop at once.
  private wake(task: Task, stuck: Task[]): void {
    this.journal(task.id, this.lastLeg(task), 'owner', 'note', 'владелец продолжил задачу')
    for (const { id } of stuck) this.again(id)
  }

  private again(step: string): void {
    this.memories.delete(step)
    this.setState(step, 'queued')
  }

  private brief(root: Task, step: Task, git: GitRange | undefined, linked: LinkedCrew[], near: string): string {
    const config = getConfig()
    const memory = memoryFor(this.store, config, step)
    const crew = root.crew === undefined ? undefined : own(config.crews, root.crew)
    const linkedIds = root.crew === undefined ? [] : this.store.linkedTo(root.crew).map(link => link.from)
    return [brief({
      root, step, steps: this.store.steps(root.id), journal: this.concerning(root, step), heard: this.store.journal(step.id).filter(({ kind }) => kind === 'user' || kind === 'aside'),
      crewDuty: crew?.duty, agreement: root.agreed, rules: crew?.rules,
      knowledge: crew && root.crew !== undefined ? knowledgeView(config, root.crew, crew.knowledge, linkedIds) : undefined,
      role: roleOf(config, step.role!, root.crew), linked, near, own: ownRoles(config, root.crew), ...git, passed: this.store.doc<Green>('green', root.dir)?.check,
      mayTell: this.talking(root).some(({ from, to }) => from === root.crew && this.mayHear(root, to)),
      said: saidText(this.store.newsOf(root.id).filter(({ task, kind }) => task === root.id && kind !== 'facts')
        .map(({ to, kind, text }) => ({ name: own(config.crews, to)?.name ?? to, kind, text }))),
      answered: this.store.newsOf(root.id).flatMap(({ about }) => about ?? []),
    }), memory].filter(Boolean).join('\n\n')
  }

  // What the owner has said to one of several who work side by side is only for him and for those who come after him. What the lead has heard is for all.
  private concerning(root: Task, step: Task): JournalEntry[] {
    const journal = this.store.journal(root.id)
    if (step.step !== 'build' || !step.after) return journal
    const steps = this.store.steps(root.id), before = beforeOf(steps, step)
    const heard = steps.filter(({ step }) => step !== 'plan').map(({ id }) => ({ id, said: this.store.journal(id).filter(({ kind }) => kind === 'user') }))
    return journal.filter(({ kind, at, text }) => {
      const to = kind === 'user' ? heard.filter(({ said }) => said.some(entry => entry.at === at && entry.text === text)) : []
      return !to.length || to.some(({ id }) => id === step.id || before.has(id))
    })
  }

  // What the common lead has no business to do: he only reads. The owner may have edited it himself, so it is only said, with what the check has shown.
  private async noteTouched(step: Task, since: number, before: (readonly [string, Map<string, string> | undefined])[]): Promise<void> {
    for (const [dir, was] of before) if (was && !this.stirred({ ...step, project: dir }, since)) await this.noteStrange(step.id, dir, was, `${basename(dir)}/`)
  }

  private linkedCrews(crew: string): LinkedCrew[] {
    const config = getConfig()
    return livingLinks(config, this.store).filter(({ to }) => to === crew).map(({ id, from, note = '' }) => {
      this.store.touchLink(id, this.now())
      const { name, duty = '' } = config.crews[from]
      // What the owner has not accepted yet is not in the project.
      // And what a ticket of a company says is not for every service that works here.
      const results = this.store.listTasks({ state: 'done', crew: from, top: true })
        .filter(({ copy, tracker, forget, mode }) => !forget && !tracker && mode !== 'goal' && (!copy || copy.end === 'accepted')).slice(0, LINKED_TASKS).map(({ title, answer, note = '' }) => ({ title: redact(title), text: redact(answer || note) }))
      return { name, duty: redact(duty), note: redact(note), now: busyWith(config, this.store, this.health, from), results }
    })
  }

  // ---------- crews talk to each other ----------

  // The goal a task belongs to: the root itself, a part, or any step of either.
  private goalIdOf(task?: Task): string | undefined {
    if (!task) return undefined
    if (task.mode === 'goal') return task.id
    if (task.goal) return task.goal
    if (task.parent) return this.goalIdOf(this.store.getTask(task.parent))
    return undefined
  }

  // Parts of one goal may talk to each other as linked crews do, but a word still passes only when the bans of the sender cover those of the receiver: a part must not hear what its own project bans. Other tasks of these crews have nothing to do with it.
  private goalLinks(task: Task): Link[] {
    const config = getConfig(), id = this.goalIdOf(task), root = id === undefined ? undefined : this.store.getTask(id)
    if (!root || isGoalOver(root)) return []
    const crews = (root.crews ?? []).filter(id => Object.hasOwn(config.crews, id))
    return crews.flatMap(from => crews.filter(to => to !== from).map(to => ({ id: `goal:${root.id}:${from}:${to}`, from, to, note: 'Общее дело', createdAt: root.createdAt })))
  }

  // For whom the crew of this task has words, and whose words are for it.
  private talking(task: Task): Link[] {
    const links = livingLinks(getConfig(), this.store).filter(({ quiet }) => !quiet)
    const extra = this.goalLinks(task).filter(one => !links.some(link => link.from === one.from && link.to === one.to))
    return [...links, ...extra]
  }

  // What a crew does now.
  private at(crew: string): Task | undefined {
    return (['running', 'waiting'] as const).flatMap(state => this.store.listTasks({ state, top: true, crew })).find(task => task.mode !== 'goal')
  }

  // `to`: its task that would hear it. Parts of one goal pass the same `covers` check as linked crews do.
  private mayHear(from: Task, crew: string, to = this.at(crew)): boolean {
    const known = own(getConfig().crews, crew)
    if (known === undefined) return false
    return covers(this.policy(from), this.policy(to ?? { project: known.project, crew }), from, to)
  }

  /** What linked crews do now, for one who begins a step. */
  private async neighbours(root: Task): Promise<string> {
    const near = this.talking(root).filter(({ to }) => to === root.crew).flatMap(({ id, from }) => {
      const busy = this.at(from), other = busy && id.startsWith('goal:') && this.goalIdOf(busy) !== this.goalIdOf(root) ? undefined : busy
      return other && covers(this.policy(other), this.policy(root)) ? { from, other, open: covers(this.policy(other), this.policy(root), other, root) } : []
    })
    if (!near.length) return ''
    const place = workRoot(root.project), mine = near.some(({ other, open }) => open && workRoot(other.project) === place) ? this.touched(root) : undefined
    return nearText(await Promise.all(near.map(async ({ from, other, open }): Promise<Near> => {
      const { name } = getConfig().crews[from]
      if (!open) return { name }
      const files = await this.touched(other), ours = workRoot(other.project) === place ? await mine : undefined
      return { name, title: other.title, who: this.open(other).filter(({ state }) => state === 'running').flatMap(({ who }) => who ?? []), files, common: files?.filter(file => ours?.includes(file)) }
    })))
  }

  // Which files a task has changed so far, in its folder and in the copies of its parts. Git may be slow, and nobody waits for it long.
  private async touched(root: Task): Promise<string[] | undefined> {
    const places = [root, ...this.open(root).filter(isPart)].map(async ({ id, dir, project, copy }) => {
      const from = existsSync(dir) ? copy?.moved?.before ?? await resolveRef(project, baseRef(id)) : undefined
      return from === undefined ? [] : changedSince(dir, from)
    })
    const files = await Promise.race([Promise.all(places).catch(() => undefined), new Promise<undefined>(done => { setTimeout(() => done(undefined), GIT_PATIENCE).unref() })])
    return files && [...new Set(files.flat())].filter(path => !isKey(path))
  }

  // To whom baton says that a work has come to the folder: linked crews with something unfinished there.
  private async factsOf(task: Task, changed: string[]): Promise<{ to: string, root: string, text: string }[]> {
    const files = changed.filter(path => !isKey(path))
    const roots = files.length ? this.talking(task).filter(({ from }) => from === task.crew).flatMap(({ to }) => {
      const root = this.at(to) ?? this.store.listTasks({ top: true, crew: to }).find(root => (root.state === 'stopped' || root.state === 'failed') && unfinished(root) && root.asks !== 'start' && !this.undone(root))
      return root && workRoot(root.project) === workRoot(task.project) && this.mayHear(task, to, root) ? { to, root } : []
    }) : []
    return Promise.all(roots.map(async ({ to, root }) => {
      const theirs = await this.touched(root)
      return { to, root: root.id, text: acceptedText(task.title, files, files.filter(file => theirs?.includes(file))) }
    }))
  }

  // Baton to an agent about what he has said to others.
  private aside(step: Task, leg: number, text: string): void {
    const told = this.store.journal(step.id).filter(({ kind, agent }) => kind === 'aside' && agent === 'baton')
    if (told.length < ASIDES && !told.some(entry => entry.text === text)) this.journal(step.id, leg, 'baton', 'aside', text)
  }

  // Sends what the agent has said to linked crews. True when he has asked something.
  private pass(step: Task, leg: number, text: string): boolean {
    const root = this.owner(step.id)
    if (!step.parent || root.mode === 'look' || !root.crew) return false
    const lines = readNews(text, Object.values(getConfig().crews).map(({ name }) => name))
    let asked = false
    for (const line of lines) {
      const refused = line.kind === 'answers' ? this.answer(root, step, line) : this.sayTo(root, step, leg, line)
      if (refused) this.aside(step, leg, `Не передано${refused}`)
      // A question that was not sent wakes nobody: the agent would wait for an answer that will not come.
      else if (line.kind === 'asks') asked = true
    }
    return asked
  }

  // Both return why it has not been sent.
  private answer(root: Task, step: Task, { about, text }: Line): string | undefined {
    const asked = about === undefined ? undefined : this.store.oneNews(about)
    if (asked?.kind !== 'asks' || asked.to !== root.crew) return about === undefined ? ': не указан номер вопроса.' : `: команду не спрашивали о ${about}.`
    if (this.store.newsOf(asked.task).some(other => other.kind === 'answers' && other.about === about)) return undefined
    const asker = this.store.getTask(asked.task), name = own(getConfig().crews, asked.from)?.name
    if (!asker || !name || !this.talking(root).some(({ from, to }) => from === root.crew && to === asked.from)) return `: нет связанной команды «${name ?? asked.from}».`
    if (!this.mayHear(root, asked.from, asker)) return ` команде «${name}»: ей нельзя знать об этой работе.`
    this.hand(this.store.addNews({ at: this.now(), from: root.crew!, to: asked.from, kind: 'answers', text, task: root.id, step: step.id, about, root: asker.id }), asker, asked.step)
    return undefined
  }

  private sayTo(root: Task, step: Task, leg: number, { kind, name, lost, text }: Line): string | undefined {
    const { crews } = getConfig(), talking = this.talking(root), near = talking.filter(({ from }) => from === root.crew).map(({ to }) => to)
    const fits = name === undefined ? near : near.filter(id => crews[id].name.toLowerCase() === name.toLowerCase())
    if (name === undefined && lost === undefined && near.length > 1) return ': не ясно, какой команде. Назови её в кавычках.'
    const [to] = lost === undefined ? fits : []
    if (to === undefined) return name ?? lost ? `: нет связанной команды «${clipLine(redact(name ?? lost!), 80)}».` : ': связанных команд нет.'
    const called = crews[to].name
    if (!this.mayHear(root, to)) return ` команде «${called}»: ей нельзя знать об этой работе.`
    if (kind === 'asks' && !talking.some(link => link.from === to && link.to === root.crew)) return ` команде «${called}»: связь идёт только к ней, и ответ не дойдёт. Реши сам.`
    const sent = this.store.newsOf(root.id).filter(news => news.task === root.id && (news.kind === 'tells' || news.kind === 'asks'))
    if (sent.some(news => news.to === to && news.kind === kind && news.text === text)) return undefined
    const since = lastResume(this.store.journal(root.id))?.at ?? 0
    const held = sent.filter(({ at }) => at >= since).length >= limitsOf(getConfig(), root.crew).messages || undefined
    if (held) {
      if (!this.stepsOf(root).some(({ id }) => this.store.journal(id).some(entry => entry.kind === 'aside' && entry.text.startsWith(LIMIT_TOLD)))) this.aside(step, leg, `${LIMIT_TOLD}: команда «${called}» увидит это, но отвлекаться не станет.`)
      if (sent.filter(({ held }) => held).length >= HELD_MOST) return undefined
    }
    const { id } = this.store.addNews({ at: this.now(), from: root.crew!, to, kind, text, task: root.id, step: step.id, ...(held && { held }) })
    this.deliver(to)
    if (kind === 'asks' && this.store.oneNews(id)!.root === undefined) this.aside(step, leg, `Команда «${called}» сейчас ничего не делает: это услышит её следующая задача. Ответа сейчас не будет, решай сам.`)
    return undefined
  }

  // Gives a crew at work what waits for it. The owner may have changed links and bans since it was said.
  private deliver(crew: string): void {
    const root = this.at(crew), waiting = root ? this.store.waitingNews(crew) : []
    if (!root || !waiting.length) return
    const links = this.talking(root).filter(({ to }) => to === crew)
    const given = waiting.filter(news => {
      const from = this.store.getTask(news.task)
      return from && links.some(link => link.from === news.from) && this.mayHear(from, crew, root)
    })
    this.store.atomic(() => {
      for (const [index, news] of given.entries()) {
        if (index < given.length - WAITED_MOST) this.store.giveNews(news.id, root.id)
        else this.hand(news, root)
      }
    })
  }

  // Into the journals of a task. `asker`: the step whose question this answers.
  private hand(news: CrewNews, root: Task, asker?: string): void {
    // Of a task that is over it is only shown, or the owner's next word would find old talk there.
    if (news.kind === 'answers' && isFinal(root.state)) return
    const text = newsText(news, own(getConfig().crews, news.from)?.name ?? news.from)
    const { messages } = limitsOf(getConfig(), root.crew), journal = this.store.journal(root.id), since = lastResume(journal)?.at ?? 0
    const said = news.kind === 'tells' || news.kind === 'asks'
    const held = news.held || (said && journal.filter(({ kind, at }) => kind === 'news' && at >= since).length >= messages)
    if (said) this.store.giveNews(news.id, root.id, held || undefined)
    const wakes = said && !held
    const write = (task: Task, wakes: boolean) => this.journal(task.id, this.lastLeg(task), 'crew', wakes ? 'news' : 'aside', text)
    write(root, wakes)
    for (const step of this.open(root)) if (step.step !== 'review') write(step, wakes || step.id === asker)
  }

  // The commits before the first step and after the last one.
  private async range(task: Task): Promise<{ before: string, after: string } | undefined> {
    const { id, project, dir, copy, joined } = task
    const before = copy?.moved?.before ?? await resolveRef(project, baseRef(id))
    // What was done in the copy of a part is counted from the moment when it was joined.
    const legs = this.stepsOf(task).filter(step => step.dir === dir).flatMap(step => this.store.legs(step.id)).filter(leg => leg.id > Math.max(copy?.made ?? 0, joined?.leg ?? 0)).sort((a, b) => a.id - b.id)
    const last = isFinal(task.state) ? legs.at(-1) : legs.findLast(leg => leg.endedAt !== undefined)
    // Nobody works in a copy that waits, so what could not be remembered then may be remembered now.
    if (last && !last.snapshot && awaits(task) && existsSync(dir)) {
      last.snapshot = await snapshot(dir, `refs/baton/${id}/late`, `baton ${id} late`)
      this.store.updateLeg(last.id, { snapshot: last.snapshot })
    }
    // Without the snapshot of the last leg only a part of the work would be known.
    const after = last ? last.snapshot : joined?.after ?? copy?.moved?.after ?? before
    if (before === undefined || after === undefined) return undefined
    return { before: copy ? await countedFrom(project, before, after) : before, after }
  }

  // The task was stopped halfway, and another one has worked in the folder before it went on.
  private mixed(task: Task): boolean {
    const legs = this.stepsOf(task).flatMap(step => this.realLegs(step.id)).sort((a, b) => a.id - b.id)
    const [first, last] = [legs[0], legs.at(-1)!]
    const root = this.folder(task)
    const taken = (other: Task) => other.copy?.to === 'folder' && other.copy.end === 'accepted'
      && other.copy.endedAt! >= first.startedAt && other.copy.endedAt! <= last.startedAt && overlap(this.goal(other), root)
    return this.store.listTasks().some(other => other.id !== task.id && other.parent !== task.id && !isReader(other)
      && ((this.realLegs(other.id).some(leg => leg.id > first.id && leg.id < last.id) && overlap(this.folder(this.owner(other.id)), root)) || taken(other)))
  }

  // Undefined when the check was cut off.
  private async runCheck(check: string, step: Task, run: Run, about: Pick<CheckRun, 'before' | 'leg'>): Promise<{ ok: boolean, why: string } | undefined> {
    const began = this.now()
    const record = (result?: Pick<CheckRun, 'ok' | 'output'>) => {
      if (!step.parent) return
      const known = this.task(step.parent).checks?.filter(({ ok }) => ok !== undefined) ?? []
      this.store.updateTask(step.parent, { checks: [...known, { at: this.now(), step: step.id, ...about, ...(result && { ms: this.now() - began, ...result }) }] })
    }
    record()
    this.show(step.id, { note: `идёт проверка${about.before ? ' перед началом работы' : ''}: ${clipLine(check, 80)}` })
    const { checkMinutes } = limitsOf(getConfig(), step.crew)
    run.checking = about.before ? undefined : true
    const files = await filesName(step.dir)
    const { code, output } = await runCheck(check, step.dir, run.abort.signal, checkMinutes * MINUTE * this.scale)
    run.checking = undefined
    if (run.halt || run.abort.signal.aborted) return undefined
    const how = code === undefined ? `не уложилась в ${checkMinutes} мин` : `код ${code}`
    if (code === 0 && files && await filesName(step.dir) === files) this.store.putDoc<Green>('green', step.dir, { files, check, at: this.now() })
    else if (code !== 0 || files) this.store.dropDoc('green', step.dir) // the same files may fail today, or the check changes them itself
    record({ ok: code === 0, output: code === 0 ? undefined : redact(`${how}\n${output}`).slice(-CHECK_NOTE) })
    return { ok: code === 0, why: `${how}\n${output}` }
  }

  // ---------- one task ----------

  private async work(id: string, run: Run): Promise<void> {
    const { dir, project, parent } = this.task(id)
    const { copy } = this.owner(id), part = isPart(this.task(id))
    try {
      // Cut off for another agent it is not ready yet.
      while (copy && !run.halt && this.owner(id).copy!.made === undefined) await this.prepare(id, run, this.owner(id))
      if (part) await this.preparePart(id, run)
      else if (copy?.behind && existsSync(dir)) await this.catchUp(id, run, this.owner(id))
      else if (!copy && dir !== project && !existsSync(dir)) await addWorktree(project, parent ?? id)
    } catch (error) {
      if (!run.halt) this.finish(id, part ? 'stopped' : 'failed', part ? inWords(error) : (error as Error).message)
    }
    const owner = this.owner(id)
    // Nobody has worked in it yet, and the next attempt makes its own.
    if (copy && !closing(run) && owner.copy!.made === undefined) await removeWorktree(project, owner.id)
    if (part && !closing(run) && this.task(id).copy!.made === undefined) await removeWorktree(project, id)
    if (run.halt || this.task(id).state !== 'running') return
    if (!existsSync(dir)) return this.finish(id, 'failed', copy || part ? 'пропала копия, в которой шла работа. Отклоните задачу и поставьте её заново' : `нет папки ${dir}`)
    const looks = this.task(id).step === 'look'
    // While the task only waits, the owner goes on editing: the state before the work is that of the moment when somebody begins.
    const begun = (task: Task) => this.stepsOf(task).some(step => this.realLegs(step.id).length)
    if (parent && !copy && !looks && !begun(this.task(parent))) await snapshot(dir, baseRef(parent), `baton ${parent} 0`)
    // Nothing of a look is ever taken back or accepted, and it comes too often to keep a snapshot of each.
    if (!looks) run.baseline = begun(this.task(id)) && await resolveRef(dir, baseRef(id)) || await snapshot(dir, baseRef(id), `baton ${id} 0`)
    if (parent && !run.halt) {
      this.checkEarly(this.task(id), run)
      await this.checkBefore(this.task(id), run)
    }
    if (this.task(id).state !== 'running') return

    while (!run.halt) {
      run.abort = new AbortController()
      if (isPart(this.task(id))) {
        try {
          await this.preparePart(id, run)
        } catch (error) {
          return run.halt ? undefined : this.finish(id, 'stopped', inWords(error))
        }
        if (run.halt || this.task(id).state !== 'running') return
      }
      const task = this.task(id), { dir } = task
      const legs = this.store.legs(id)
      const finished = legs.at(-1)
      // The agent had finished before the restart, only the check is left.
      if (parent && !run.asked && finished?.outcome === 'done' && !this.unseen(id, finished.id) && !this.isRed(parent, finished.id)) {
        await this.settle(task, run, finished.id)
        if (this.store.getTask(id)?.state !== 'running') return
        continue
      }
      const limits = limitsOf(getConfig(), task.crew)
      const reached = this.reached(task, parent ? limits.legs : getConfig().maxLegs, limits)
      if (reached) return this.finish(id, 'stopped', `${reached}. Проверьте задачу и продолжите её вручную`)
      const unfit = isGoalStep(task) ? this.unfitGoal(this.task(parent!)) : undefined
      if (unfit) return this.finish(id, 'stopped', unfit)
      if (crewGone(task)) return this.finish(id, 'stopped', CREW_GONE)
      // It may take a while, so it comes before the prompt: what is said meanwhile must get there. A copy has nothing to wait for.
      if (dir === this.owner(id).dir) await this.inTurn(this.owner(id).id, () => this.rememberOwnerEdits(this.owner(id), id, dir))
      if (this.store.getTask(id)?.state !== 'running') return
      if (run.abort.signal.aborted) continue
      const { member, wait } = this.choose(task, run)
      if (wait) return this.wait(task, wait)
      if (!member) return this.finish(id, 'stopped', this.policy(task).work?.closed ?? this.nobody(task))

      const resume = this.ownSession(id, member.id, legs)
      const alone = resume !== undefined && legs.at(-1)?.id === resume.id
      const git = alone || !legs.length ? undefined : await summary(dir, resume?.snapshot ?? run.baseline)
      const root = parent ? this.task(parent) : undefined
      const goalStep = root !== undefined && isGoalRoot(root) && isGoalStep(task)
      const near = parent && !resume && task.step !== 'look' && !goalStep ? await this.neighbours(root!) : ''
      const given = this.task(id)
      if (parent && !resume) {
        if (goalStep) given.prompt = this.goalPrompt(root!, given)
        else {
          const range = task.step === 'review' ? await this.reviewed(root!, run.baseline) : undefined
          given.prompt = this.brief(root!, given, range, this.store.steps(parent)[0].id === id ? this.linkedCrews(root!.crew!) : [], near)
        }
      }
      if (run.abort.signal.aborted || !this.mayWork(task, member.id)) continue

      if (!resume && task.crew) {
        const context = this.store.registry.context((root ?? task).prompt.slice(0,1000), task.crew)
        if (context) given.prompt += '\n\n' + context
      }
      const prompt = buildPrompt({
        task: given, legs, journal: this.store.journal(id), git, agent: member.id, resume: resume?.id,
        voice: goalStep
          ? { opening: task.step === 'agree' ? 'Ты общий ведущий общего дела. Прочитай все проекты и напиши договорённость.' : 'Ты общий ведущий общего дела. Проверь все части вместе.',
            redo: 'Ответ нужно поправить: причина ниже. Пришли его заново целиком.',
            rules: 'Последней строкой ответа напиши BATON: DONE.' }
          : task.step === 'review' && task.role !== 'reviewer' ? lookerVoice(task) : task.step && voices(inGit(dir) ? limits : { ...limits, parallel: 1 }, this.owner(id).ticket !== undefined)[task.step],
      })
      const last = legs.at(-1)
      if (last && last.agent !== member.id) {
        const text = `${last.agent} → ${member.id}: ${this.switchReason(task, last, run)}`
        this.store.addEvent({ at: this.now(), kind: 'switch', task: id, text, data: { from: last.agent, to: member.id } })
      }
      run.agent = member.id
      run.prefer = run.avoid = undefined
      run.asked = false
      const hint = root && chartRequested(root, task) ? chartHint : ''
      await this.leg(task, run, member, prompt + hint, resume?.session, legs)
      run.agent = undefined
      if (this.store.getTask(id)?.state !== 'running') return
    }
  }

  // Makes the copy in which the task will be done, and what was in it before the work.
  private async prepare(id: string, run: Run, root: Task): Promise<void> {
    run.abort = new AbortController()
    this.show(id, { note: 'готовит отдельную копию проекта' })
    const place = root.parent ? this.task(root.parent) : undefined
    // Never half of what is being joined there now.
    const commit = place && ((await this.range(place))?.after ?? await this.inTurn(place.id, () => snapshot(place.dir, `refs/baton/${root.id}/folder`, `baton ${root.id}`)))
    if (place && !commit) throw new Error('не получилось запомнить папку для копии')
    const base = await makeCopy(root, commit === undefined ? undefined : { dir: place!.dir, commit })
    if (run.halt) return
    const command = own(getConfig().crews, root.crew!)?.prepare
    const { checkMinutes } = limitsOf(getConfig(), root.crew)
    if (command) this.show(id, { note: `готовит копию: ${clipLine(command, 80)}` })
    const result = command ? await runCheck(command, root.dir, run.abort.signal, checkMinutes * MINUTE * this.scale) : undefined
    if (run.halt || run.abort.signal.aborted) return
    if (!await snapshot(root.dir, baseRef(root.id), `baton ${root.id} 0`)) throw new Error('не получилось запомнить, с чего начинается работа в копии')
    this.store.updateTask(root.id, { copy: { to: root.copy!.to, base, made: this.lastLeg(root), aside: (await apart(root.dir)).map(({ mark }) => mark) } })
    run.root = root.dir
    this.show(id, { note: undefined })
    if (!result || result.code === 0) return
    const why = result.code === undefined ? `не уложилась в ${checkMinutes} мин` : clipLine(result.output.split('\n').at(-1)!, 200) || `код ${result.code}`
    this.finish(id, 'stopped', `копия не подготовилась, команда «${clipLine(command!, 80)}»: ${why}. «Продолжить» пойдёт дальше без неё`)
  }

  private async preparePart(id: string, run: Run): Promise<void> {
    while (!run.halt && this.task(id).copy!.made === undefined) await this.prepare(id, run, this.task(id))
    const task = this.task(id)
    // Somebody has cleaned up. The snapshots are in the repository.
    if (!run.halt && !existsSync(task.dir)) {
      const range = await this.range(task)
      if (!range) {
        this.store.updateTask(id, { copy: { to: 'folder' } })
        throw new Error('пропала копия, в которой делали эту часть, и что в ней было, неизвестно. «Продолжить» начнёт часть заново')
      }
      await restoreWorktree(task.project, id, range)
      await cloneModules(task.project, id, this.task(task.parent!).dir)
    }
    if (!run.halt && task.copy!.behind && existsSync(task.dir)) await this.inTurn(task.parent!, () => this.catchUp(id, run, task))
  }

  // Parts of one task are joined one after another.
  private inTurn<T>(root: string, work: () => Promise<T>): Promise<T> {
    const turn = (this.turns.get(root) ?? Promise.resolve()).then(work)
    this.turns.set(root, turn.catch(() => {}))
    return turn
  }

  // Puts a ready part into the work of the task. True when it was the last one: its agent goes on there, where nobody else works any more.
  private async join(id: string, run: Run, leg: number): Promise<boolean> {
    const task = this.task(id), root = this.owner(id), { copy, project } = task
    if (run.halt || run.abort.signal.aborted || this.unseen(id, leg)) return false
    if (isReader(task)) {
      this.store.updateTask(id, { copy: { ...copy!, end: 'rejected', endedAt: this.now() } }) // nothing is taken from it
      this.finish(id, 'done', resultOf(task))
      void this.discard(task)
      return false
    }
    const range = await this.range(task)
    if (!range) throw new Error('не получилось понять, что сделано в этой части')
    const loose = copy!.moved ? await unjoined(project, range.before, range.after) : []
    if (loose.length) {
      this.store.addJournal(id, { at: this.now(), leg: this.lastLeg(task), agent: 'baton', kind: 'user', text: `В файлах ${loose.join(', ')} остались метки <<<<<<< и >>>>>>>. Соедини обе правки и убери метки.` })
      return false
    }
    // An agent that has not understood the clash writes its own again, and the work of the other would be gone without a word.
    const { moved } = copy!, clash = moved?.clash, alone = clash ? await onesided(project, clash.from, clash.mine, moved!.before, range.after, [...clash.files, ...moved!.whole]) : []
    const gone = clash?.asked ? [] : alone.filter(path => clash!.files.includes(path))
    if (gone.length) {
      this.store.atomic(() => {
        this.store.updateTask(id, { copy: { ...copy!, moved: { ...moved!, clash: { ...clash!, asked: true } } } })
        this.store.addJournal(id, { at: this.now(), leg: this.lastLeg(task), agent: 'baton', kind: 'user', text: `В ${gone.join(', ')} осталась только твоя правка, а правка другой части пропала. Как было там: git show ${moved!.before}:ПУТЬ. Соедини обе. Если правка другой части здесь правда не нужна, ничего не меняй и объясни в ответе почему.` })
      })
      return false
    }
    // The task may be stopped meanwhile, and still nobody else may come into the folder.
    run.root = this.folder(root)
    try {
      const now = await snapshot(root.dir, `refs/baton/${root.id}/now`, `baton ${root.id}`)
      if (!now) throw new Error(NO_SNAPSHOT)
      await this.rememberOwnerEdits(root, id, root.dir)
      const work = new Set(await changedFiles(project, range.before, range.after))
      let last = false
      const torn = await this.write(root.id, root.dir, range.before, range.after, now, async () => {
        // From here on the work is there, so it is written down whatever the owner has said meanwhile.
        const made = await extras(task)
        const keys = made.filter(isKey)
        const existing = (await taken(task.dir, root.dir, made)).filter(path => !isKey(path))
        const stay = new Set([...existing, ...keys])
        await bring(task.dir, root.dir, made.filter(path => !stay.has(path)))
        const after = await snapshot(root.dir, `refs/baton/${root.id}/joined`, `baton ${root.id}`)
        if (!after) throw new Error(NO_SNAPSHOT)
        // The owner may write there at this very moment too.
        const his = root.copy ? [] : (await changedFiles(root.dir, now, after)).filter(path => !work.has(path))
        this.store.atomic(() => {
          this.addOwnerEdits(root.id, his)
          if (alone.length) this.journal(root.id, leg, 'baton', 'note', `${task.who}: в ${few(alone)} оставлена только эта правка, правка другой части не вошла`)
          last = this.joined(id, leg, after, existing, keys)
        })
      })
      if (torn.length) this.store.updateTask(id, { copy: { ...copy!, behind: true } })
      return last
    } finally {
      const { copy, dir } = this.task(id)
      if (!copy!.end) run.root = dir
      else void this.discard(task)
    }
  }

  // Puts down that it lies in the common folder. True when it was the last one.
  private joined(id: string, leg: number, after: string, existing: string[], keys: string[]): boolean {
    const task = this.task(id), root = this.owner(id)
    const last = !this.stepsOf(root).some(other => other.id !== id && other.step === 'build' && !isReader(other) && other.state !== 'done')
    this.store.updateTask(root.id, { joined: { leg: this.lastLeg(root), after }, writing: undefined })
    if (existing.length) this.journal(root.id, leg, 'baton', 'note', `${task.who}: не перенесено, потому что в папке уже есть своё: ${few(existing)}`)
    if (keys.length) this.journal(root.id, leg, 'baton', 'note', `${task.who}: не перенесено, это файл с ключами, в общую папку он не попадает: ${few(keys)}`)
    // The owner has added something at the last moment: a new copy with everything that is ready.
    if (!last && this.unseen(id, leg, ['user'])) {
      this.store.updateTask(id, { copy: { to: 'folder' } })
      return false
    }
    this.store.updateTask(id, { copy: { ...task.copy!, end: 'accepted', endedAt: this.now() }, dir: root.dir, ...(last && { check: root.check }) })
    // A program keeps its sessions by the folder.
    for (const { id: leg } of this.store.legs(id)) this.store.updateLeg(leg, { session: undefined })
    if (!last) this.finish(id, 'done', resultOf(task))
    return last
  }

  // The folder has changed in the same places, so the work is put on top of it as it is now.
  private async catchUp(id: string, run: Run, root: Task): Promise<void> {
    const range = await this.range(root)
    const now = await snapshot(root.parent ? this.task(root.parent).dir : root.project, `refs/baton/${root.id}/folder`, `baton ${root.id}`)
    if (run.halt) return
    if (!range || !now) throw new Error('не получилось перенести работу на новое состояние папки')
    const theirs = root.parent ? 'в другой части' : 'у владельца'
    const { torn, whole, ...places } = await renew(root.dir, `refs/baton/${root.id}`, range.before, range.after, now)
    const marks = torn.length ? ` В файлах ${torn.join(', ')} обе правки стоят рядом между метками <<<<<<< и >>>>>>>. Соедини их так, чтобы ни одна не пропала, и убери метки.` : ''
    const either = whole.length ? ` ${whole.join(', ')}: здесь менялось и ${theirs}, и в этой работе, а соединить построчно нельзя (картинка или удалённый файл). Сейчас в копии всё так, как в этой работе. Как ${theirs}: git show ${places.before}:ПУТЬ, а если пути там нет, ${root.parent ? 'там' : 'владелец'} файл удалил${root.parent ? 'и' : ''}. Реши, что верно, и скажи об этом в итоге.` : ''
    const moved = { ...places, whole: [...new Set([...root.copy!.moved?.whole ?? [], ...whole])], ...(root.parent && { clash: { from: range.before, mine: range.after, files: torn } }) }
    this.store.atomic(() => {
      this.store.updateTask(root.id, { copy: { ...root.copy!, behind: undefined, made: this.lastLeg(root), moved }, joined: undefined })
      this.store.addJournal(id, { at: this.now(), leg: this.lastLeg(this.task(id)), agent: 'baton', kind: 'user', text: `${root.parent ? CLASHED : RETURNED}${marks}${either}` })
    })
  }

  private async reviewed(root: Task, now: string | undefined): Promise<GitRange | undefined> {
    const before = now && (root.copy?.moved?.before ?? await resolveRef(root.dir, baseRef(root.id)))
    return before ? { git: await summary(root.dir, before), range: `${before} ${now}` } : undefined
  }

  // While the plan is being written nobody changes the files, so the check before the work can go beside it. Only one that has passed here and has left the files alone.
  // Without a check of its own the task most likely gets from the plan the one that was run here the last time.
  private checkEarly(step: Task, run: Run): void {
    const { id, dir, copy, check: own, crew, ticket } = this.owner(step.id), known = this.store.doc<Green>('green', dir), running = this.early.get(id)
    // The plan may end with a question, and then nobody waits for the check.
    const watch = (abort: AbortController) => void run.finished.then(() => { if (run.halt || isFinal(this.task(id).state)) abort.abort() }).catch(() => abort.abort())
    if (running) return watch(running.abort)
    // A ticket never takes its check from a plan, and where somebody has built already nobody checks before the work.
    if (step.step !== 'plan' || copy || !known || (own ? known.check !== own : ticket) || this.store.steps(id).some(other => other.step === 'build' && this.store.legs(other.id).length)) return
    const { check } = known
    const abort = new AbortController()
    const done = (async () => {
      const files = await filesName(dir)
      if (!files || abort.signal.aborted || (files === known.files && this.now() - known.at < FRESH)) return
      const { code } = await runCheck(check, dir, abort.signal, limitsOf(getConfig(), crew).checkMinutes * MINUTE * this.scale)
      if (abort.signal.aborted) return
      if (code === 0 && await filesName(dir) === files) this.store.putDoc<Green>('green', dir, { files, check, at: this.now() })
      else this.store.dropDoc('green', dir)
    })().catch(() => {}).finally(() => { this.early.delete(id); this.tick() })
    this.early.set(id, { root: run.root, check, abort, done })
    watch(abort)
  }

  // Whoever works later has to know whether the check was red already.
  private async checkBefore(step: Task, run: Run): Promise<void> {
    const { check, checks } = this.task(step.parent!), early = this.early.get(step.parent!)
    // The plan has chosen another one, or none at all.
    if (early && step.step === 'build' && early.check !== check) { early.abort.abort(); await early.done }
    const builders = this.store.steps(step.parent!).filter(({ step }) => step === 'build')
    if (step.step !== 'build' || !check || checks?.some(({ before, ok }) => before && ok !== undefined)) return
    if (builders.some(({ id }) => this.store.legs(id).length)) return
    if (early && this.early.has(step.parent!)) {
      const stop = () => early.abort.abort()
      this.show(step.id, { note: `идёт проверка перед началом работы: ${clipLine(check, 80)}` })
      if (run.abort.signal.aborted) stop()
      run.abort.signal.addEventListener('abort', stop)
      await early.done
      run.abort.signal.removeEventListener('abort', stop)
      this.show(step.id, { note: undefined })
      if (run.halt) return
    }
    // It has passed on these very files not long ago. A copy is new every time, so there it tells more.
    const green = this.owner(step.id).copy ? undefined : this.store.doc<Green>('green', this.owner(step.id).dir)
    if (green?.check === check && this.now() - green.at < FRESH && green.files === await filesName(this.owner(step.id).dir)) {
      this.store.updateTask(step.parent!, { checks: [...checks ?? [], { at: this.now(), step: step.id, before: true, ok: true }] })
      return
    }
    const result = await this.runCheck(check, { ...step, dir: this.owner(step.id).dir }, run, { before: true })
    if (run.halt) return
    this.show(step.id, { note: undefined })
    const { id, dir, copy } = this.owner(step.id)
    this.tick() // the others have waited for it
    if (copy) this.store.updateTask(id, { copy: { ...copy, aside: (await apart(dir)).map(({ mark }) => mark) } })
    // Nobody watches over a copy, and what is wrong with it an agent would take for the task.
    if (result && !result.ok && copy) {
      for (const other of this.open(this.owner(step.id))) if (other.id !== step.id && !isStuck(other)) this.setState(other.id, 'stopped', WITH_TASK)
      this.finish(step.id, 'stopped', `в чистой копии проверка «${clipLine(check, 80)}» не проходит ещё до начала работы. Может быть, копии чего-то не хватает: .env и ключи туда не попадают. Если так и должно быть, нажмите «Продолжить»`)
    }
  }

  private isRed(root: string, leg: number): boolean {
    return !!this.task(root).checks?.some(check => check.leg === leg && check.ok === false)
  }

  private switchReason(task: Task, last: Leg, run: Run): string {
    if (!agentAllowed(getConfig(), this.policy(task), last.agent)) return 'этого агента больше нельзя использовать'
    if (run.asked || last.outcome === 'stopped') return 'по просьбе владельца'
    if (last.failure) return reasonText(last.failure, this.now())
    if (this.knobOf(task) && this.goesOn(task, last.agent) === undefined) return 'не справился с этой частью'
    if (last.outcome === 'blocked') return 'не может продолжить без человека'
    const ai = aiOf(getConfig(), last.agent)?.config
    return ai && this.usedWindow(accountOf(last.agent, ai), ai.model) ? RESERVED : 'следующий по порядку'
  }

  private async leg(task: Task, run: Run, member: Member, prompt: string, session: string | undefined, before: Leg[]): Promise<void> {
    const { id, dir } = task
    const startedAt = this.now()
    const { pick, instead } = this.reason(task, member.id)
    run.instead = instead
    const leg = this.store.startLeg({ task: id, agent: member.id, session, startedAt, pick })
    this.show(id, { agent: member.id, note: undefined })
    if (task.step === 'build') this.tick() // the others may have waited for the first to begin, see full()
    const untouched = task.step === 'look' ? await filesNow(dir).catch(() => undefined) : undefined
    const read = await Promise.all((this.goalReads(task) ?? []).map(async dir => [dir, await filesNow(dir).catch(() => undefined)] as const))
    const result = await this.drive(task, run, member, prompt, session, leg)
    if (closing(run)) return
    if (untouched && !this.stirred(task, startedAt)) await this.noteStrange(id, dir, untouched)
    if (read.length) await this.noteTouched(task, startedAt, read)

    const previous = before.findLast(item => item.snapshot)?.snapshot ?? run.baseline
    const after = task.step === 'look' ? undefined : await snapshot(dir, `refs/baton/${id}/${before.length + 1}`, `baton ${id} ${before.length + 1}`, previous)
    const changed = after !== undefined && after !== previous
    const close = (outcome: Leg['outcome'], failure?: Failure) => this.store.updateLeg(leg, { endedAt: this.now(), snapshot: after, outcome, failure })
    if (closing(run)) return
    // An agent may be cut off right after its last word, so the owner's command wins over the result.
    if (run.halt || (run.abort.signal.aborted && !result.hung)) return close('stopped')

    const memory = this.memory(id)
    const answer = verdict(result.text)
    if (changed && isReader(task)) this.store.updateTask(id, { touched: true })
    if (changed) {
      memory.nudges = memory.failedChecks = 0
      memory.crashes.clear()
      if (answer !== 'blocked') memory.blocked.clear()
    }

    const { failure } = result
    if (failure) {
      if (failure.kind === 'quota') failure.resetAt ??= this.usedWindow(member.account, member.config.model, NEARLY_USED)
      if (session && (failure.kind === 'context' || SESSION_LOST.test(failure.message) || (!result.acted && (failure.kind === 'crash' || failure.kind === 'unknown')))) {
        close('stopped', failure)
        this.forgetSession(id, member.id)
        run.prefer = member.id
        return
      }
      close('failed', failure)
      this.punish(member, this.untold(task) ? plainFailure(failure) : failure)
      if (CRASHES.has(failure.kind)) this.countCrash(task, member, failure)
      else this.countRefusal(task, member, failure)
      return
    }

    this.praise(member, startedAt)
    memory.crashes.clear()
    memory.rest.clear()
    memory.waitNotified = false
    run.prefer = member.id
    const unseen = () => this.unseen(id, leg)
    const complete = (confirmed: boolean, text: string) => {
      this.store.updateTask(id, { confirmed, answer: text })
      close('done')
      return this.settle(task, run, leg)
    }

    if (answer === 'blocked') {
      close('blocked')
      const reason = blockReason(result.text) || 'агент не может продолжить без человека'
      // A crew that says the agreement does not fit stops at once: the common lead makes a new version, nobody else is tried.
      const owner = this.owner(id)
      const part = task.goal !== undefined ? task : owner.goal !== undefined ? owner : undefined
      if (part?.goal !== undefined && /договор[её]нност/i.test(reason) && !unseen()) {
        const why = /^договор[её]нност/i.test(reason) ? reason : `Договорённость: ${reason}`
        for (const step of this.open(part)) {
          if (step.id === id) continue
          const other = this.active.get(step.id)
          if (other && !other.halt) { other.halt = 'stop'; other.abort.abort() }
          if (!isFinal(step.state)) this.setState(step.id, 'stopped', redact(why))
        }
        if (task.id !== part.id) this.setState(task.id, 'stopped', redact(why))
        this.finish(part.id, 'stopped', why)
        return
      }
      // Nobody stands and waits for an answer.
      if (result.asked && !this.store.journal(id).some(({ kind, text }) => kind === 'aside' && text === NO_WAITING)) {
        this.journal(id, leg, 'baton', 'aside', NO_WAITING)
        return close('continue')
      }
      if (!unseen()) this.block(task, leg, member, reason)
      return
    }
    // A common lead answers instead of working on files: a bad answer is asked for once more, with the reason, then the goal stops.
    if (task.parent && isGoalStep(task)) {
      const goalRoot = this.task(task.parent)
      let problem: string | undefined
      try {
        if (task.step === 'agree') readAgreement(result.said, goalRoot.crews ?? [], this.goalNames())
        else readJoint(result.said, goalRoot.goalState?.agreement?.done ?? [], goalRoot.crews ?? [], this.goalNames())
      } catch (error) {
        problem = (error as Error).message
      }
      if (problem) {
        const retried = this.store.journal(id).some(entry => entry.kind === 'note' && entry.agent === 'baton' && entry.text.startsWith('Ответ не годится'))
        if (retried) return complete(false, result.said.trim())
        this.store.updateTask(id, { answer: result.said.trim() })
        this.journal(id, leg, 'baton', 'note', `Ответ не годится: ${problem}`)
        return close('continue')
      }
      return complete(true, result.said.trim())
    }
    if (task.step === 'plan' || task.step === 'look' || task.step === 'review') {
      const { said } = result
      const steps = this.store.steps(task.parent!)
      const problem = incomplete(task.step, said, limitsOf(getConfig(), task.crew), task.role === 'reviewer' ? criteriaOf(steps).map(({ text }) => text) : [])
      const retried = this.store.journal(id).some(entry => entry.kind === 'note' && entry.agent === 'baton')
      if (!problem || retried) {
        this.store.updateTask(id, { byAuthor: (task.step === 'review' && this.wrote(steps, leg)) || undefined })
        // The second answer may be worse than the first, which has already found something.
        return complete(!problem, usable(task.step, said) ? said : task.answer ?? said)
      }
      this.store.updateTask(id, { answer: said })
      this.journal(id, leg, 'baton', 'note', `Ответ не годится: ${problem}`)
      return close('continue')
    }
    // Out of a copy only what a snapshot holds can be taken.
    const { copy } = this.owner(id)
    if (copy && answer === 'done' && after === undefined && !this.store.journal(id).some(({ kind, text }) => kind === 'note' && text.startsWith(NOT_KEPT))) {
      const why = await obstacle(dir)
      if (why) {
        this.journal(id, leg, 'baton', 'note', `${NOT_KEPT}: ${why}. Убери лишнее или добавь его в .gitignore.`)
        return close('continue')
      }
    }
    if (task.parent && !answer && ++memory.unconfirmed > 1) {
      if (this.knobOf(task)) {
        close('failed', { kind: 'unknown', message: UNCONFIRMED, scope: 'none' })
        memory.unconfirmed = 0
        run.prefer = undefined
        if (!unseen() && this.choose(this.task(id)).member?.id === member.id) this.finish(id, 'stopped', 'агент дважды закончил работу, но не подтвердил, что его часть готова')
        return
      }
      this.store.updateTask(id, { confirmed: false })
      close('continue')
      if (!unseen()) this.finish(id, 'stopped', 'агент дважды закончил работу, но не подтвердил, что его часть готова')
      return
    }
    // Without snapshots nobody knows whether the work moves on, so the agent's word counts and maxLegs is the limit.
    if (answer === 'continue' && after === undefined) return close('continue')
    if (answer !== 'done' && memory.nudges < MAX_NUDGES) {
      memory.nudges++
      return close('continue')
    }
    if (answer === 'continue') {
      close('continue')
      if (unseen()) memory.nudges = 0
      else this.finish(id, 'stopped', 'агент несколько этапов подряд говорит, что работа не закончена, а файлы не меняются')
      return
    }
    const owner = this.owner(id)
    if (answer === 'done' && !unseen() && owner.crew && chartRequested(owner, task)) {
      try {
        const chart = publishChart(owner.crew, result.said)
        if (chart) this.journal(id, leg, 'baton', 'note', `На доске диаграмма «${chart.title}»`)
      } catch (error) {
        const problem = 'Не удалось опубликовать диаграмму. ' + redact((error as Error).message)
        const retried = this.store.journal(id).some(e => e.agent === 'baton' && e.text.startsWith('Не удалось опубликовать диаграмму.'))
        this.journal(id, leg, 'baton', 'note', problem)
        if (!retried) return close('continue')
        close('blocked')
        return this.finish(id, 'stopped', problem)
      }
    }
    await complete(answer === 'done', result.text.trim())
  }

  // The agent has said its last word, now the check decides.
  private async settle(task: Task, run: Run, leg: number): Promise<void> {
    const { id } = task
    if (this.unseen(id, leg)) return
    if (task.step === 'plan') await this.mayPart(task)
    if (isPart(task)) {
      try {
        if (!await this.inTurn(task.parent!, () => this.join(id, run, leg))) {
          if (this.task(id).copy!.end === 'accepted') await this.noteChanges(this.owner(id))
          return
        }
        // The owner has changed the same places since then, and that waited until everything is here.
        const root = this.owner(id)
        if (root.copy?.behind) return await this.catchUp(id, run, root)
      } catch (error) {
        return run.halt ? undefined : this.finish(id, 'stopped', inWords(error))
      }
      task = this.task(id)
    }
    if (task.news) this.store.updateTask(id, { news: await this.unchanged(task) ? 'still' : 'new' })
    const still = this.task(id).news === 'still'
    if (!still && task.check && !await this.green(task, leg) && !await this.passes(task.check, task, run, leg)) return
    if (!still && task.parent && !isReader(task)) await this.noteChanges(this.task(task.parent))
    if (run.halt || run.abort.signal.aborted || this.unseen(id, leg)) return
    const finished = this.task(id)
    this.finish(id, 'done', finished.confirmed || task.parent ? resultOf(finished) : 'агент не подтвердил завершение')
  }

  // A round about news that has touched nothing. Without git nobody knows, and then it counts as work.
  private async unchanged({ id, dir }: Task): Promise<boolean> {
    const from = await resolveRef(dir, baseRef(id)).catch(() => undefined), to = this.store.legs(id).at(-1)?.snapshot
    return from !== undefined && to !== undefined && !(await changedFiles(dir, from, to)).length
  }

  // Somebody was heard after a good check, and no file has changed since.
  private async green(task: Task, leg: number): Promise<boolean> {
    const last = this.owner(task.id).checks?.findLast(({ before }) => !before)
    if (!last?.ok || !this.store.journal(task.id).some(({ kind }) => kind === 'news')) return false
    const legs = this.store.legs(task.id), [from, to] = [last.leg, leg].map(id => legs.find(other => other.id === id)?.snapshot)
    return from !== undefined && to !== undefined && !(await changedFiles(task.dir, from, to)).length
  }

  // Whether the parts can have copies is found out while nobody changes the folder yet.
  private async mayPart({ id, dir, crew, parent }: Task): Promise<void> {
    const plan = { ...this.task(id), state: 'done' as const }, config = getConfig()
    if (!shareOut({ ...this.task(parent!), inRow: undefined }, plan, limitsOf(config, crew), ownRoles(config, crew)).apart.includes(true)) return
    const commit = this.store.legs(id).at(-1)?.snapshot
    const why = !inGit(dir) ? 'папка не в git' : commit === undefined ? await obstacle(dir) ?? 'git занят' : (await lacking(dir, commit))?.replace(/, в копии.*/, '')
    // What git says itself is of no use to the owner.
    const words = why && !/[а-яё]/i.test(why) ? 'git занят' : why
    this.store.updateTask(parent!, { inRow: words })
    if (words) this.journal(parent!, this.lastLeg(this.task(id)), 'baton', 'note', `${IN_ROW}: ${words}`)
  }

  private async noteChanges(root: Task): Promise<void> {
    const range = await this.range(root)
    const changes = range && await changesOf(root.dir, range.before, range.after, root.check).catch(() => undefined)
    const made = changes && root.copy ? await extras(root).catch(() => []) : []
    this.store.updateTask(root.id, { changes: changes && { ...changes, ...(made.length && { apart: made }) } })
  }

  // The owner may edit the folder between legs, while no agent works there. Those paths stay on the root, so a restart does not lose them and undo keeps them whole.
  // Parts that work in copies leave the folder alone until they are joined, so whatever has changed there since the last joining is the owner's too.
  private async rememberOwnerEdits(root: Task, step: string, dir: string): Promise<void> {
    if (root.copy || dir !== root.dir) return
    const steps = this.stepsOf(root)
    // Whoever works there this moment changes it as well.
    if (steps.some(({ id, dir: place }) => id !== step && place === dir && this.active.get(id)?.agent !== undefined)) return
    if (!steps.some(({ id }) => this.store.legs(id).some(leg => leg.snapshot))) return
    const previous = (await this.range(root))?.after
    if (!previous) return
    this.addOwnerEdits(root.id, await changedSince(dir, previous).catch(() => []))
  }

  private addOwnerEdits(root: string, paths: string[]): void {
    const known = this.task(root).ownerEdits ?? [], added = paths.filter(path => !known.includes(path))
    if (added.length) this.store.updateTask(root, { ownerEdits: [...known, ...added] })
  }

  // Whoever only looks for work must leave the folder of the owner as it was. The owner may have edited it himself, so it is only said.
  private async noteStrange(id: string, dir: string, before: Map<string, string>, place = ''): Promise<void> {
    const after = await filesNow(dir).catch(() => undefined)
    const strange = after ? [...new Set([...before.keys(), ...after.keys()])].filter(path => before.get(path) !== after.get(path)) : []
    if (strange.length) this.store.updateTask(id, { strange: [...new Set([...this.task(id).strange ?? [], ...strange.map(path => place + (place && path === 'HEAD' ? 'текущий коммит git' : path))])] })
  }

  // Another task of baton has worked in this folder since then, or its work has come there.
  private stirred({ id, project }: Task, since: number): boolean {
    const root = workRoot(project)
    return this.store.listTasks().some(other => {
      const { copy, state, mode } = other, late = Math.max(other.updatedAt, copy?.endedAt ?? 0) >= since
      if (other.id === id || isReader(other) || mode === 'look' || mode === 'goal') return false
      return copy ? copy.to === 'folder' && copy.end === 'accepted' && late && overlap(this.goal(other), root) : (state === 'running' || late) && overlap(this.folder(other), root)
    })
  }

  // The AI of this leg has a part in the work. One agent may work through different models, and those are different AIs.
  private wrote(steps: Task[], leg: number): boolean {
    const byModel = limitsOf(getConfig(), steps[0].crew).choice !== 'off'
    const name = (leg: Leg) => byModel ? this.modelOf(leg) : `${leg.agent} ${leg.model}`
    const authors = steps.filter(step => !isReader(step) && !this.store.legs(step.id).some(({ id }) => id === leg)).flatMap(({ id }) => this.realLegs(id)).map(name)
    return steps.flatMap(({ id }) => this.store.legs(id)).some(other => other.id === leg && authors.includes(name(other)))
  }

  // The owner or a linked crew has said something that the agent of this leg may have missed.
  private unseen(id: string, leg: number, from: JournalEntry['kind'][] = ['user', 'news']): boolean {
    const all = this.store.journal(id).filter(entry => from.includes(entry.kind) && entry.leg >= leg)
    return all.length > 0 && !(all.every(({ kind }) => kind === 'news') && this.tired(this.owner(id), all))
  }

  // The words of others may not turn a good work into one that has stopped at a limit.
  private tired(root: Task, journal: JournalEntry[]): boolean {
    const limits = limitsOf(getConfig(), root.crew)
    return journal.some(({ kind }) => kind === 'news') && this.reached(root, limits.legs, limits) !== undefined
  }

  // What one agent cannot do another often can: sandboxes, network and logins differ.
  private block(task: Task, leg: number, member: Member, reason: string): void {
    const { blocked } = this.memory(task.id)
    blocked.set(member.id, reason)
    this.journal(task.id, leg, member.id, 'note', clipLine(reason, 300))
    if (this.members(task, [task.first]).length) return
    this.finish(task.id, 'stopped', blocked.size > 1 ? blockedText(blocked) : reason)
  }

  private async drive(task: Task, run: Run, member: Member, prompt: string, resume: string | undefined, leg: number): Promise<LegResult> {
    const { abort } = run
    const result: LegResult = { text: '', said: '', acted: false, hung: false }
    let usage: Usage = { input: 0, output: 0, cached: 0 }
    let cost = 0
    let about = false
    let partial = false
    let ended = false
    let silentSteps = 0
    const openTools = new Map<string, string>() // those of helpers begin with the id of the helper, and so does he himself while he works, with a star
    const driver = this.drivers[member.config.type]
    const patience = () => openTools.size || driver.quiet ? TOOL_PATIENCE : 1
    let skills: RunSkills
    try {
      const now = this.task(task.id) // with the AI that has this leg
      skills = packSkills(task.id, skillsFor(getConfig(), this.policy(now), now))
    } catch (error) {
      return { ...result, failure: { kind: 'crash', message: redactAnswer((error as Error).message), scope: 'model' } }
    }

    // Steps are counted instead of time, so a sleeping Mac does not look like a hung agent.
    const idle = getConfig().idleMinutes * MINUTE
    const watchdog = setInterval(() => {
      if (++silentSteps < WATCH_STEPS * patience()) return
      result.hung = true
      abort.abort()
    }, idle * this.scale / WATCH_STEPS)
    const abandoned = new Promise<undefined>(done => {
      abort.signal.addEventListener('abort', () => setTimeout(() => done(undefined), ABORT_GRACE * this.scale).unref(), { once: true })
    })

    const events = driver.run(member.id, member.config, {
      dir: task.dir, prompt, resume, readonly: isReader(task), reads: this.goalReads(task), materials: this.materialsOf(task),
      tools: own(getConfig().crews, task.crew ?? '')?.tools, skills,
      env: { ...secretsFor(this.store, task.crew), BATON_TASK: task.id }, signal: abort.signal,
    })
    this.live?.begin(task.id, leg, gatewayModel(member.config) !== undefined)
    const write = (kind: JournalEntry['kind'], text: string) => this.journal(task.id, leg, member.id, kind, text)
    const handle = (event: AgentEvent) => {
      this.live?.hear(task.id, event)
      if ('helper' in event && event.helper !== undefined) {
        // Nothing of it belongs to the answer of the agent, but while a helper is busy the silence of its host means nothing.
        const key = `${event.helper} ${('id' in event && event.id) || ''}`
        if (event.type === 'tool') openTools.set(key, event.name)
        if (event.type === 'tool_end') openTools.delete(key)
        return
      }
      switch (event.type) {
        case 'session':
          this.store.updateLeg(leg, { session: event.id })
          break
        case 'text':
          result.acted = true
          openTools.delete('')
          result.text = `${result.text}\n${event.text}`.slice(-TEXT_LIMIT)
          result.said = `${result.said}\n${event.text}`.slice(-ANSWER_LIMIT)
          this.store.atomic(() => {
            write('text', clip(event.text, TEXT_LIMIT))
            if (this.pass(task, leg, event.text)) result.asked = true
          })
          break
        case 'tool':
          result.acted = true
          result.text = ''
          openTools.set(event.id ?? '', event.name)
          write('tool', clipLine(`${event.name}: ${event.summary}`, 300))
          break
        case 'tool_end': {
          const name = openTools.get(event.id ?? '')
          openTools.delete(event.id ?? '')
          const output = event.output?.trim() ?? ''
          if (!event.ok) write('tool_end', `ошибка${name ? ` ${name}` : ''}: ${clip(output, 1000, 'tail')}`)
          else if (output && output.length <= SHORT_OUTPUT) write('tool_end', output)
          break
        }
        case 'limits':
          this.store.putLimits(event.account, event.windows)
          break
        case 'helper': {
          const { id, patch: { state } } = event
          if (state === 'working' || state === 'waiting') openTools.set(`${id} *`, 'helper')
          else if (state) for (const key of openTools.keys()) if (key.startsWith(`${id} `)) openTools.delete(key)
          break
        }
        case 'usage':
          usage = plus(usage, event.usage)
          cost += event.cost ?? 0
          about ||= event.about === true
          partial ||= event.partial === true
          break
        case 'end':
          ended = true
          result.failure = event.failure && { ...event.failure, message: redactAnswer(event.failure.message) }
      }
    }

    try {
      while (!ended) {
        const step = await Promise.race([events.next(), abandoned])
        if (!step || step.done) break
        silentSteps = 0
        if (!closing(run)) handle(step.value)
      }
    } catch (error) {
      result.failure = { kind: 'crash', message: redactAnswer(clipLine(String((error as Error)?.message ?? error), 300)), scope: 'model' }
      ended = true
    } finally {
      clearInterval(watchdog)
      events.return(undefined).catch(() => {})
      if (skills.dir !== undefined) dropFolder(skills.dir)
    }
    const { spent, helpers } = this.live?.end(task.id) ?? {}
    const counted = usage.input > 0 || usage.output > 0
    if (counted || spent?.tokens) this.store.updateLeg(leg, {
      usage: counted ? plus(usage, helpers ?? { input: 0, output: 0 }) : { input: spent!.tokens, output: 0 },
      about: !counted || about || undefined, partial: partial || spent?.partial,
    })
    if (result.hung) result.failure = { kind: 'timeout', message: `агент молчал ${getConfig().idleMinutes * patience()} мин`, scope: 'model' }
    else if (!ended) result.failure = { kind: 'crash', message: 'агент завершился без результата', scope: 'model' }
    if (closing(run)) return result

    if (usage.input || usage.output || result.failure) {
      this.store.addUsage({ at: this.now(), source: 'agent', provider: member.account, model: member.config.model ?? member.id, ...usage, cost, ok: !result.failure })
    }
    // What goes through the gateway is counted there.
    const paid = cost > 0 && gatewayModel(member.config) === undefined && !isPlan(member.config)
    if (paid && counted) this.store.updateLeg(leg, { cost: { usd: cost } })
    return result
  }

  private async passes(check: string, task: Task, run: Run, leg: number): Promise<boolean> {
    const result = await this.runCheck(check, task, run, { leg })
    if (!result) return false
    if (result.ok) return true
    this.journal(task.id, leg, 'baton', 'note', `Проверка «${check}» не прошла: ${result.why}`)
    const name = `проверка «${clipLine(check, 80)}»`
    if (task.parent) {
      const { checks = [] } = this.task(task.parent)
      const since = lastResume(this.store.journal(task.parent))?.leg ?? 0
      const red = checks.filter(({ leg = 0, ok }) => leg > since && ok === false).length
      if (red >= limitsOf(getConfig(), task.crew).redChecks) {
        const always = checks.some(({ before, ok }) => before && ok === false) ? '. Она не проходила и до начала работы' : ''
        this.finish(task.id, 'stopped', `${name} не прошла ${times(red)}${always}`)
      }
    } else if (++this.memory(task.id).failedChecks >= MAX_FAILED_CHECKS) {
      this.finish(task.id, 'stopped', `${name} не проходит, а файлы больше не меняются`)
    }
    return false
  }

  // ---------- choice of the agent ----------

  private choose(task: Task, { prefer, avoid, asked }: Pick<Run, 'prefer' | 'avoid' | 'asked'> = {}): { member?: Member, wait?: Member } {
    // After a restart whoever has begun goes on, unless he did not manage.
    const mine = this.knobOf(task) ? this.goesOn(task, prefer) : prefer
    const all = this.members(task, [mine, task.first])
    // What the owner keeps of a subscription is for his own work, so a task that came without him waits.
    const members = this.owner(task.id).source === undefined ? all : all.map(member => this.kept(member, asked && member.id === prefer))
    const available = members.filter(member => member.until === undefined)
    const policy = this.store.registry.policy
    if (policy.economy && !mine && !task.first && task.role && !roleOf(getConfig(),task.role,task.crew).agents) {
      const hint = task.step === 'look' ? policy.routine : task.role === 'builder' ? policy.coding : task.role === 'reviewer' ? policy.review : ''
      const penalty = this.store.registry.penalized(task.role)
      const match = (m: Member) => Number(!!hint && (m.id+' '+m.config.model).toLowerCase().includes(hint)) - (penalty.has(m.id) ? 2 : 0)
      available.sort((a,b) => match(b)-match(a))
    }
    const others = available.filter(member => member.id !== avoid)
    const open = others.length ? others : available
    const member = open.find(({ id, account, config }) => (asked && id === prefer) || !this.usedWindow(account, config.model)) ?? open[0]
    if (member || !members.length) return { member }
    // A sign-in does not come back with time, so whoever needs one is not waited for while there is anybody else.
    const back = members.filter(({ why }) => why?.kind !== 'auth')
    return { wait: (back.length ? back : members).reduce((a, b) => b.until! < a.until! ? b : a) }
  }

  private kept(member: Member, asked?: boolean): Member {
    const until = asked || member.until !== undefined ? undefined : this.usedWindow(member.account, member.config.model)
    return until === undefined ? member : { ...member, until, why: { kind: 'quota', message: RESERVED } }
  }

  /** Why nobody can begin a work here now that the owner has not asked for; undefined when somebody can. `looker`: he would only look for it. */
  idle(place: Pick<Task, 'project' | 'crew'>, looker?: RoleId): string | undefined {
    const config = getConfig(), policy = this.policy(place)
    const team = projectFor(config, place.project).team ?? config.defaultTeam
    const role = looker ?? 'lead', knob = this.knobOf({ role, crew: place.crew, step: looker && 'look' })
    const offers = knob === undefined ? [] : this.offers({ ...place, team }).filter(this.mayPick(place.crew))
    const queue = roleOf(config, role, place.crew).agents
      ?? [...(knob === 'off' ? freeOf(offers, LOOK) : offers).map(({ ai }) => ai), ...own(config.teams, team) ?? []]
    const free = [...new Set(queue)].flatMap(id => {
      const ai = aiOf(config, id, policy)?.config
      return ai && ai.enabled !== false && agentAllowed(config, policy, id) && this.pause('', id, ai).until === undefined ? [{ id, ai }] : []
    })
    if (!free.length) return 'все ИИ заняты или недоступны'
    return free.every(({ id, ai }) => this.usedWindow(accountOf(id, ai), ai.model)) ? 'берегу лимит подписки' : undefined
  }

  private members(task: Task, ahead: (string | undefined)[] = []): Member[] {
    const config = getConfig()
    const policy = this.policy(task)
    const names = new Set([...ahead, ...this.queue(config, task)])
    const blocked = this.memories.get(task.id)?.blocked
    const members: Member[] = []
    for (const id of names) {
      const agent = id === undefined ? undefined : aiOf(config, id, policy)?.config
      if (id === undefined || !agent || agent.enabled === false || !agentAllowed(config, policy, id) || blocked?.has(id)) continue
      const account = accountOf(id, agent)
      members.push({ id, config: agent, account, ...this.pause(task.id, id, agent) })
    }
    return members
  }

  private queue(config: Config, task: Task): string[] {
    const team = own(config.teams, task.team) ?? []
    if (!task.role) return team
    const knob = this.knobOf(task)
    if (knob) return [...this.ranked(task, knob).ids, ...team]
    const names = roleOf(config, task.role, task.crew).agents ?? team
    if (task.step !== 'review' || !isReader(task)) return names
    // A fresh look is worth more from somebody who has not written this code.
    const authors = new Set(this.store.steps(task.parent!).filter(step => !isReader(step))
      .flatMap(({ id }) => this.realLegs(id)).map(leg => leg.agent))
    return [...names.filter(name => !authors.has(name)), ...names.filter(name => authors.has(name))]
  }

  // ---------- the choice by marks and prices, see choice.ts ----------

  // A queue set by hand is stronger than any choice. "off": only the free ones are chosen, and after them comes the team.
  // Whoever only looks for new work does it many times a day, so a cheap one is enough.
  private knobOf({ role, crew, step }: Pick<Task, 'role' | 'crew' | 'step'>): Knob | 'off' | undefined {
    const config = getConfig()
    const { choice, freeFirst } = limitsOf(config, crew)
    if (role === undefined || roleOf(config, role, crew).agents) return
    if (choice === 'off') return freeFirst && (step === 'look' || (role !== 'lead' && role !== 'reviewer' && step !== 'review')) ? 'off' : undefined
    return step === 'look' ? 'save' : choice
  }

  // Whoever learns from the requests is taken only by the word of the owner.
  private mayPick(crew?: string): (offer: Offer) => boolean {
    const { freeFirst, freeTrains } = limitsOf(getConfig(), crew)
    return ({ trains }) => !trains || (freeFirst && freeTrains)
  }

  /** The model that has really worked. */
  private modelOf = (leg: Leg): string => modelNamed(getConfig(), readRatings(), leg.model ?? aiOf(getConfig(), leg.agent)?.config.model ?? leg.agent)

  private needOf(task: Task): Need & { why?: string } {
    const root = this.owner(task.id)
    const { money } = limitsOf(getConfig(), task.crew)
    const need = needOf(task, root, this.stepsOf(root), step => this.realLegs(step.id), this.modelOf)
    const remaining = this.remaining(root, money)
    return { ...need, ...(Number.isFinite(remaining) && { budget: Math.max(0, remaining) }) }
  }

  private goesOn(task: Task, prefer?: string): string | undefined {
    const last = this.realLegs(task.id).at(-1)
    const id = prefer ?? (last?.outcome === 'stopped' ? undefined : last?.agent)
    return id !== undefined && last?.agent === id && this.needOf(task).failed?.includes(this.modelOf(last)) ? undefined : id
  }

  private offers(place: Pick<Task, 'project' | 'crew' | 'exclude' | 'tracker'> & { id?: string, team: string }): Offer[] {
    const config = getConfig()
    const limits = new Map(this.store.limits().map(({ account, windows }) => [account, windows]))
    const policy = this.policy(place), configOf = (ai: string) => aiOf(config, ai, policy)!.config
    return offersOf(config, own(config.teams, place.team) ?? [], {
      ratings: readRatings(), policy, records: this.records(),
      until: ai => {
        const agent = configOf(ai), account = accountOf(ai, agent)
        return this.pause(place.id ?? '', ai, agent).until ?? this.usedWindow(account, agent.model) ?? this.health.down(this.keysOf(ai, agent))?.until
      },
      windows: ai => (limits.get(accountOf(ai, configOf(ai))) ?? []).filter(({ resetAt }) => resetAt === undefined || resetAt > this.now()),
    })
  }

  // Many tasks are read for it, so it is kept until another one is over.
  private records(): NonNullable<Facts['records']> {
    const by = [getConfig(), readRatings()]
    if (!this.counted?.by.every((value, i) => value === by[i])) {
      const done = this.store.listTasks({ top: true, limit: 200 }).filter(task => isRoot(task) && isFinal(task.state)).map(root => ({ root, steps: this.store.steps(root.id) }))
      this.counted = { by, records: recordsOf(done, step => this.realLegs(step.id), this.modelOf, ({ note, copy }) => note === UNDONE || copy?.end === 'rejected') }
    }
    return this.counted!.records
  }

  // The best few for this work with the reasons. The adviser is heard first, but what is hard or has failed once goes to a strong one.
  private ranked(place: Parameters<Runner['offers']>[0] & Pick<Task, 'role'>, knob: Knob | 'off', need = this.needOf(place as Task), all = this.offers(place)): { ids: string[], why(id: string): Reason } {
    const config = getConfig()
    const offers = all.filter(this.mayPick(place.crew))
    const { freeFirst } = limitsOf(config, place.crew)
    const free = freeFirst ? freeOf(offers, need) : []
    const { good, rest } = knob === 'off' ? { good: [], rest: [] } : order(offers, knob, need)
    const advice = own(config.crews, place.crew ?? '')?.advice?.[place.role as RoleId]
    const advised = advice && offers.find(({ ai }) => ai === advice.ai)
    const { level = need.work, failed = [], authors = [] } = need
    const heard = knob !== 'off' && advised && !failed.includes(advised.model) && !authors.includes(advised.model) && level !== 'easy'
      && (level !== 'hard' || place.role !== 'builder' || good.includes(advised))
    // The word of the owner about the free ones is stronger than the advice. The paid ones stay in the list: they take over when the free ones are used up.
    const costless = [...(heard && free.includes(advised) ? [advised] : []), ...free].slice(0, CHOSEN)
    const others = [...good, ...rest].filter(offer => !free.includes(offer)).slice(0, CHOSEN)
    const next = knob === 'off' && failed.length ? this.raised(place, offers, failed) : []
    const ids = [...new Set([...[...costless, ...(heard ? [advised] : []), ...others].map(({ ai }) => ai), ...next])]
    return {
      ids,
      why: id => {
        const offer = offers.find(({ ai }) => ai === id)
        const words = heard && id === advised.ai ? `Совет вашего агента: ${clipLine(advice!.why, 200)}`
          : offer && free.includes(offer) ? whyFree(offer)
          : knob === 'off' ? next.includes(id) && need.why || FIRST_FREE
          : offer && failed.includes(offer.model) ? 'Сильнее никого свободного нет, поэтому продолжает он'
          : offer && authors.includes(offer.model) && place.role === 'reviewer' ? 'Другого свободного ИИ нет, поэтому смотрит тот же, кто писал'
          : offer && good.includes(offer) ? need.why ?? whyOf(need.work, knob)
          : offer?.code !== undefined && authors.length ? whyOf('review', knob)
          : !readRatings() ? 'Оценок моделей пока нет, поэтому по очереди'
          : offer?.code !== undefined ? 'Более подходящие заняты, не по карману или уже пробовали' : 'Из оценённых свободных нет, поэтому следующий по очереди'
        const usd = offer?.price && !offer.plan ? costOf(offer, need.work) : undefined
        // On such a part the owner expects a free one, so he is told why it is another.
        const instead = freeFirst && !offer?.free && !need.why && (need.work === 'easy' || need.work === 'normal') ? noFree(all) : ''
        return { why: instead + words, ...(offer?.code !== undefined && { code: offer.code }), ...(usd !== undefined && { usd, ...(offer!.price!.about && { about: true }) }), ...(offer?.plan && { plan: true }) }
      },
    }
  }

  // Nothing is chosen by the marks here, but whoever has failed gives way. A chain is opened, or its agent would begin with the same model again.
  private raised(place: Parameters<Runner['offers']>[0], offers: Offer[], failed: string[]): string[] {
    const config = getConfig(), policy = this.policy(place)
    const known = new Map(offers.map(offer => [offer.ai, offer]))
    const spare: string[] = []
    const queue = (own(config.teams, place.team) ?? []).flatMap(id => {
      const agent = own(config.agents, id), model = agent && gatewayModel(agent)
      if (!agent || agent.enabled === false || !agentAllowed(config, policy, id)) return []
      if (model === undefined) return [id]
      const models = candidates(config, model, policy).map(({ provider, model }) => `${provider}/${model}`).filter(ai => known.has(ai))
      if (own(config.chains, model)) return models
      // Behind a single model stands the common queue. That is not the will of the owner about this agent, so the rest of the team goes before it.
      spare.push(...models.slice(1))
      return models.slice(0, 1)
    })
    const mark = (offer?: Offer) => offer && markOf(offer)
    const bar = Math.max(...offers.filter(({ model }) => failed.includes(model)).map(offer => mark(offer) ?? -Infinity))
    const weak = (id: string) => known.get(id)?.free || (mark(known.get(id)) ?? Infinity) < bar
    const others = [...queue, ...spare].filter(id => !failed.includes(modelNamed(config, readRatings(), aiOf(config, id, policy)?.config.model ?? id)))
    return [...others.filter(id => !weak(id)), ...others.filter(weak)]
  }

  private reason(task: Task, id: string): { pick?: Reason, instead?: string[] } {
    if (task.first === id) return task.role ? { pick: { why: 'Вы сами попросили его' } } : {}
    const knob = this.knobOf(task)
    if (knob) {
      const { ids, why } = this.ranked(task, knob)
      return { pick: why(id), instead: ids }
    }
    return task.role && roleOf(getConfig(), task.role, task.crew).agents?.includes(id) ? { pick: { why: IN_QUEUE } } : {}
  }

  /** A chosen model that does not answer is replaced inside the gateway, so that the talk goes on. Not by the first of the common queue, but by the next that suits this work. */
  instead(step: string): string[] {
    const run = this.active.get(step)
    return run?.agent !== undefined && !Object.hasOwn(getConfig().agents, run.agent) ? run.instead ?? [] : []
  }

  /** A queue set by hand is all who may work, so inside the gateway nobody else comes instead of them either. Undefined when baton chooses. */
  only(step: string): string[] | undefined {
    const config = getConfig(), task = this.store.getTask(step)
    const queue = task?.role && roleOf(config, task.role, task.crew).agents
    if (!queue) return undefined
    const policy = this.policy(task), now = this.active.get(step)?.agent // the owner may have asked for one who is not in the queue
    const told = (id: string) => { const agent = aiOf(config, id, policy)?.config; return agent?.type === 'opencode' ? toldModel(agent) : '' }
    // Its program takes whatever model stands in its own settings, and nobody here knows which.
    if (now !== undefined && told(now) === undefined) return undefined
    return [...new Set([...now === undefined ? [] : [now], ...queue].map(told).filter(model => model?.startsWith('baton/'))
      .flatMap(model => candidates(config, model!.slice('baton/'.length), policy, true)).map(({ provider, model }) => `${provider}/${model}`))]
  }

  /** Who would work here now, and between whom baton chooses. */
  // `knob`: as if the owner had chosen it, for a crew that is not there yet.
  ais({ knob, ...place }: Pick<Task, 'project' | 'crew'> & { knob?: Ais['choice'] }): Ais {
    const config = getConfig()
    const here = { ...place, team: projectFor(config, place.project).team ?? config.defaultTeam }
    const policy = this.policy(here), ratings = readRatings()
    const { choice: set, money, freeFirst } = limitsOf(config, place.crew)
    // A crew that is not there yet would choose by itself, see saveCrew().
    const choice = knob ?? (place.crew === undefined ? config.limits?.choice ?? 'wise' : set)
    const offers = this.offers(here), team = own(config.teams, here.team) ?? []
    const row = (role: RoleId, need: Need, knob = choice): Ais['who'][number][] => {
      const about = need.work === 'plan' || need.work === 'review' ? { role } : { role, level: need.work }
      const queue = roleOf(config, role, place.crew).agents
      const { ids, why } = this.ranked({ ...here, role }, knob, { ...need, ...(money && { budget: money }) }, offers)
      const open = (id: string) => { const ai = aiOf(config, id, policy); return ai && ai.config.enabled !== false && agentAllowed(config, policy, id) && this.pause('', id, ai.config).until === undefined }
      const able = (queue ?? [...ids, ...team]).filter(open)
      // As in choose(): what the owner keeps of a subscription is touched last.
      const id = able.find(id => { const { config: ai } = aiOf(config, id, policy)!; return !this.usedWindow(accountOf(id, ai), ai.model) }) ?? able[0]
      if (id === undefined) return []
      return [{ ...about, ai: id, name: aiOf(config, id)!.config.name ?? id, ...why(id), ...(queue && { why: IN_QUEUE }) }]
    }
    const look = (role: RoleId) => row(role, LOOK, choice === 'off' ? 'off' : 'save').map(({ role, level, ai, ...who }) => ({ [role]: who }))
    const [lead] = row('lead', { work: 'plan' })
    const builders = (['easy', 'normal', 'hard'] as Level[]).flatMap(level => row('builder', { work: level }))
    const author = offers.find(({ ai }) => ai === builders.find(({ level }) => level === 'normal')?.ai)?.model
    return {
      choice, money, ...(freeFirst && { freeFirst }), ratedAt: ratings?.at, source: SOURCE, ...(policy.work?.closed && { closed: policy.work.closed }),
      who: [...(lead ? [lead] : []), ...builders, ...row('reviewer', { work: 'review', authors: author === undefined ? [] : [author] })],
      looks: Object.assign({}, ...(['lead', 'builder', 'reviewer'] as const).flatMap(look)),
      offers: offers.sort((a, b) => (b.code ?? -1) - (a.code ?? -1) || (b.general ?? -1) - (a.general ?? -1)).map(offer => ({
        ai: offer.ai, name: offer.name, code: offer.code, general: offer.general, context: offer.context, images: offer.images, record: offer.record,
        ...(offer.plan ? { plan: true as const } : offer.price && { usd: costOf(offer, 'normal'), ...(offer.price.about && { about: true as const }) }), ...(offer.trains && { trains: true as const }),
        now: offer.until === undefined ? '' : this.stuck(offer.ai, aiOf(config, offer.ai, policy)!.config) ?? when(offer.until, this.now()),
      })),
    }
  }

  /** Who would look for new work here now. */
  looker = (place: Pick<Task, 'project' | 'crew'>, role: RoleId): Ais['looks'][RoleId] => this.ais(place).looks[role]

  /** What the finished looks of a source have left behind: it has already been read. */
  forgetLooks(source: string): void {
    for (const { id, source: other, state, mode } of this.store.listTasks({ top: true, looks: true })) {
      if (mode === 'look' && other === source && isFinal(state) && !this.store.steps(id).some(step => this.active.has(step.id))) this.store.dropTask(id)
    }
  }

  // What does not come back with time.
  private stuck(ai: string, agent: AgentConfig): string | undefined {
    const row = this.health.down(this.keysOf(ai, agent))
    if (!row || !needsOwner(row)) return undefined
    return row.kind === 'billing' ? 'кончились деньги' : row.key.startsWith('provider:') ? 'ключ не подошёл' : 'нужен вход'
  }

  private policy(task: Parameters<typeof alsoOf>[1] & Pick<Task, 'project' | 'exclude' | 'tracker'>): Policy {
    return policyOf(getConfig(), { task, linked: alsoOf(this.store, task) })
  }

  private untold(task: Task): boolean {
    const owner = this.owner(task.id)
    return untold(this.policy(owner), owner)
  }

  private mayWork(task: Task, agent: string): boolean {
    return !crewGone(task) && !(isGoalStep(task) && this.unfitGoal(this.task(task.parent!))) && agentAllowed(getConfig(), this.policy(task), agent)
  }

  private nobody(task: Task): string {
    const config = getConfig()
    const { title = '', agents } = task.role ? roleOf(config, task.role, task.crew) : {}
    if (!agents?.length) return `в команде ${task.team} нет агентов, которым можно работать с этим проектом${this.bans(task)}`
    const names = (ids: string[]) => ids.map(id => aiOf(config, id)?.config.name ?? id).join(', ')
    const gone = agents.filter(id => !aiOf(config, id))
    const why = gone.length === agents.length ? `за ролью «${title}» закреплён ИИ, которого больше нет: ${names(gone)}` : `никому из тех, кто закреплён за ролью «${title}», здесь работать нельзя: ${names(agents)}${this.bans(task)}`
    return `${why.replace(/\.$/, '')}. Откройте эту роль на графе и поменяйте очередь или верните подбор`
  }

  private bans(task: Task): string {
    const policy = this.policy(task)
    return policy.exclude.length ? `. ${describe(getConfig(), policy).split('\n')[0]}` : ''
  }

  private keysOf(agent: string, config: AgentConfig): string[] {
    // Of a model behind the gateway its service is known too. The gateway would replace it, but then somebody else would work than was chosen.
    const model = Object.hasOwn(getConfig().agents, agent) ? undefined : gatewayModel(config)
    return [...healthKeys(agent, config), ...(model === undefined ? [] : [`provider:${model.slice(0, model.indexOf('/'))}`, `model:${model}`])]
  }

  private pause(task: string, agent: string, config: AgentConfig): Pick<Member, 'until' | 'why'> {
    const keys = this.keysOf(agent, config)
    const until = this.health.until(keys)
    const rest = this.memories.get(task)?.rest.get(agent)
    if (rest && rest.until > this.now() && rest.until > (until ?? 0)) return { until: rest.until, why: rest.failure }
    if (until === undefined) return {}
    const row = keys.map(key => this.store.getHealth(key)).find(row => row?.state === 'down' && row.until === until)
    return { until, why: { kind: row?.kind ?? 'unknown', message: row?.message ?? '' } }
  }

  // When a window resets that is used up to what the owner keeps for himself, or up to `most`.
  private usedWindow(account: string, model?: string, most = 1 - (getConfig().reserve ?? USUAL_RESERVE) / 100): number | undefined {
    const windows = windowsOf(this.store.limits().find(row => row.account === account)?.windows ?? [], model)
    const resets = windows.filter(window => (window.used ?? 0) >= most && (window.resetAt ?? 0) > this.now()).map(window => window.resetAt!)
    return resets.length ? Math.max(...resets) : undefined
  }

  private checkAgent(id: string, task: Pick<Task, 'project' | 'crew' | 'exclude' | 'tracker'>): void {
    const config = getConfig()
    const ai = aiOf(config, id, this.policy(task))
    if (!ai) throw new Error(`нет агента ${id}`)
    if (ai.config.enabled === false) throw new Error(`агент ${id} выключен`)
    if (!agentAllowed(config, this.policy(task), id)) throw new Error(`агенту ${id} нельзя работать с этим проектом`)
  }

  // ---------- health ----------

  /** A check by the owner has shown it, so there is nobody to be told. */
  failed(id: string, failure: Failure): void {
    if (failure.scope === 'none') return // stopped by the clock of the check, or the check itself was wrong
    const agent = getConfig().agents[id]
    // The gateway has already written down whose money or key it is.
    if (gatewayModel(agent) !== undefined && failure.kind !== 'crash' && !isOurs(failure.message)) return
    this.punish({ id, config: agent, account: accountOf(id, agent) }, { ...failure, message: redact(failure.message).slice(0, 300) }, true)
    this.tick()
  }

  private punish(member: Member, failure: Failure, quiet = false): void {
    if (failure.kind === 'context' || failure.kind === 'request') return
    const key = failureKey(member, failure)
    const before = this.store.getHealth(key)
    const row = this.health.fail(key, { ...failure, scope: failure.scope === 'none' ? 'model' : failure.scope })
    if (before?.state !== 'down') {
      const text = `${member.id}: ${reasonText({ ...failure, resetAt: undefined }, this.now())}. Следующая попытка ${when(row.until!, this.now())}`
      this.store.addEvent({ at: this.now(), kind: 'down', text, data: { key } })
    }
    if (!quiet && failure.kind === 'auth' && !(before?.state === 'down' && before.kind === 'auth')) {
      const name = member.config.name ?? member.id
      this.notify(failure.message.startsWith(NOT_INSTALLED)
        ? `Не найдена программа: ${name} (${failure.message}). Когда исправите: baton heal ${member.id}`
        : member.config.type === 'command' ? `Нужно войти заново: ${name}. Затем: baton heal ${member.id}`
          : `${name}: ${remedy(failure.message, member.config)}. Дальше baton продолжит сам`)
    }
  }

  private praise(member: Member, startedAt: number): void {
    for (const key of healthKeys(member.id, member.config)) {
      const row = this.store.getHealth(key)
      const wasDown = row?.state === 'down'
      // A parallel leg met the limit after this one had started: the old success proves nothing.
      if (wasDown && (row.failedAt ?? row.since) > startedAt) continue
      this.health.ok(key)
      if (wasDown) this.store.addEvent({ at: this.now(), kind: 'up', text: `${member.id} снова работает`, data: { key } })
    }
  }

  private countCrash(task: Task, member: Member, failure: Failure): void {
    const { crashes, rest } = this.memory(task.id)
    const count = (crashes.get(member.id) ?? 0) + 1
    crashes.set(member.id, count)
    // Health does not cool context and request, but giving the same agent the same task at once is pointless.
    const uncooled = failure.kind === 'context' || failure.kind === 'request'
    const pause = count >= MAX_CRASHES ? HOPELESS_REST : uncooled ? MINUTE * 2 ** (count - 1) : 0
    if (pause) rest.set(member.id, { until: this.now() + pause, failure })
    if (this.members(task, [task.first]).every(({ id }) => (crashes.get(id) ?? 0) >= MAX_CRASHES)) {
      this.finish(task.id, 'failed', `${this.everybody(task.id)} падают на этой задаче, последняя причина: ${reasonText(failure, this.now())}`)
    }
  }

  // "Try again in a second" is not always true: a request that is over the limit by itself will be refused for ever.
  private countRefusal({ id }: Task, member: Member, failure: Failure): void {
    const real = new Set(this.realLegs(id).map(leg => leg.id))
    const mine = this.store.legs(id).filter(leg => leg.agent === member.id)
    const extra = mine.length - 1 - mine.findLastIndex(leg => real.has(leg.id)) - EASY_REFUSALS
    if (extra > 0) this.memory(id).rest.set(member.id, { until: this.now() + Math.min(MINUTE / 4 * 2 ** extra, LONGEST_REFUSAL), failure })
  }

  // ---------- records ----------

  // The last leg after which the agent's own session is worth resuming.
  private ownSession(task: string, agent: string, legs: Leg[]): Leg | undefined {
    const own = legs.filter(leg => leg.agent === agent && leg.session)
    if (!own.length) return undefined
    const worked = this.store.acted(task)
    return own.findLast(leg => leg.session === own.at(-1)!.session && (worked.has(leg.id) || (leg.outcome !== 'failed' && leg.outcome !== 'stopped')))
  }

  private forgetSession(task: string, agent: string): void {
    for (const leg of this.store.legs(task)) if (leg.agent === agent) this.store.updateLeg(leg.id, { session: undefined })
  }

  // Attempts refused before any work do not count: a night without network must not use up the allowance.
  private realLegs(task: string): Leg[] {
    const worked = this.store.acted(task)
    return this.store.legs(task).filter(leg => worked.has(leg.id) || !leg.failure || CRASHES.has(leg.failure.kind))
  }

  // Which allowance of the task is used up since the owner last told it to go on.
  // An attempt that he has cut off himself, by a word or by another AI, is not one of them.
  private reached(task: Task, legs: number, { tokens, money }: { tokens: number, money: number }): string | undefined {
    const owner = this.owner(task.id)
    const since = lastResume(this.store.journal(owner.id))?.leg ?? 0
    const fresh = (all: Leg[]) => all.filter(leg => leg.id > since)
    const policy = this.store.registry.policy
    if (policy.economy && fresh(this.realLegs(task.id)).filter(l => l.outcome === 'failed').length > policy.retries) return 'Retry budget reached'
    const steps = this.stepsOf(owner)
    if (fresh(steps.flatMap(step => this.realLegs(step.id))).filter(({ outcome, failure }) => outcome !== 'stopped' || failure).length >= legs) return `достигнут предел: попыток на задачу ${legs}`
    // What was read from the cache costs next to nothing, but makes most of the input.
    const spent = fresh(steps.flatMap(step => this.store.legs(step.id)))
      .reduce((sum, { usage }) => sum + (usage ? usage.input - (usage.cached ?? 0) + usage.output : 0), 0) / 1e6
    if (tokens && spent >= tokens) return `достигнут предел: потрачено ${millions(spent)} млн токенов, а можно ${millions(tokens)} млн`
    if (this.remaining(owner, money) > 0) return
    const usd = this.moneyOf(owner)?.usd ?? 0
    return money && usd >= money ? `достигнут предел денег: потрачено ${dollars(usd)}, а можно ${dollars(money)}` : 'Исчерпан бюджет директора на цель или её часть'
  }

  private remaining(owner: Task, money: number): number {
    const left = money ? money - (this.moneyOf(owner)?.usd ?? 0) : Infinity
    const root = owner.missionRoot ? this.store.getTask(owner.missionRoot) : owner
    if (!root?.mission?.budget) return left
    // Include detached parts from earlier versions. A resume does not replenish the mission.
    const total = this.store.missionSpend(root.id)
    const part = !isGoalRoot(owner) && root.mission.parts.find(p => p.crew === owner.crew)
    return Math.min(left, root.mission.budget - total.usd, part && part.budget ? part.budget - (total.byCrew.get(part.crew) ?? 0) : Infinity)
  }

  /** Before every request of a step to the gateway. An attempt may last for hours, so the limit of money does not wait for its end. */
  mayPay(id: string): boolean {
    const task = this.store.getTask(id)
    if (!task || this.remaining(this.owner(id), limitsOf(getConfig(), task.crew).money) > 0) return true
    this.active.get(id)?.abort.abort()
    return false
  }

  // By API keys, since the owner last told the task to go on.
  private moneyOf(owner: Task): Leg['cost'] {
    const since = lastResume(this.store.journal(owner.id))?.leg ?? 0
    return this.stepsOf(owner).flatMap(step => this.store.legs(step.id)).filter(({ id }) => id > since).map(({ cost }) => cost).reduce(addCost, undefined)
  }

  private memory(task: string): Memory {
    let memory = this.memories.get(task)
    if (!memory) this.memories.set(task, memory = { nudges: 0, unconfirmed: 0, failedChecks: 0, waitNotified: false, blocked: new Map(), crashes: new Map(), rest: new Map() })
    return memory
  }

  private task(id: string): Task {
    const task = this.store.getTask(id)
    if (!task) throw new Error(`нет задачи ${id}`)
    return task
  }

  // The task the owner sees: a step belongs to its root.
  private owner(id: string): Task {
    const task = this.task(id)
    return task.parent ? this.task(task.parent) : task
  }

  private stepsOf(task: Task): Task[] {
    return isRoot(task) ? this.store.steps(task.id) : [task]
  }

  // Who works or will work next; empty when all the steps are over.
  private open(task: Task): Task[] {
    return isRoot(task) ? openSteps(this.store.steps(task.id)) : [task]
  }

  private lastLeg(task: Task): number {
    return Math.max(0, ...this.stepsOf(task).map(step => this.store.legs(step.id).at(-1)?.id ?? 0))
  }

  private undone(task: Task): boolean {
    const last = this.lastLeg(task)
    return this.store.journal(task.id).some(entry => entry.kind === 'note' && entry.agent === 'baton' && entry.text === UNDONE && entry.leg === last)
  }

  private journal(task: string, leg: number, agent: string, kind: JournalEntry['kind'], text: string): void {
    this.store.addJournal(task, { at: this.now(), leg, agent, kind, text: redact(text) })
  }

  private setState(id: string, state: TaskState, note?: string, wakeAt?: number): Task {
    const task = this.show(id, { state, note, wakeAt, agent: undefined })
    const words: Record<TaskState, string> = {
      queued: 'В очереди', running: 'В работе', waiting: 'Ждёт', done: awaits(task) ? 'Ждёт приёмки' : task.confirmed === false && !task.parent ? 'Проверьте результат' : 'Готово', failed: 'Не получилось', stopped: task.asks ? 'Ждёт вас' : 'Остановлена',
    }
    if (!task.parent) this.event(task, `${words[state]}: ${task.title}${note ? `. ${note}` : ''}`)
    else if (state === 'running' || state === 'done') this.event(task, `${task.who}. ${words[state]}: ${task.title}`)
    return task
  }

  // The root of a crew shows what its working step does.
  private show(id: string, patch: Partial<Task>): Task {
    const task = this.store.updateTask(id, patch)
    if (task.parent && (task.state === 'running' || task.state === 'waiting')) this.mirror(task.parent)
    return task
  }

  private mirror(id: string): void {
    const root = this.task(id), steps = this.store.steps(id), open = openSteps(steps)
    // It waits only when all do, till the first of them comes back.
    const front = open.find(({ state }) => state === 'running')
      ?? (open.some(({ state }) => state === 'queued') ? undefined : open.filter(({ state }) => state === 'waiting').sort((a, b) => a.wakeAt! - b.wakeAt!)[0])
    if (isFinal(root.state) || !front) return
    const note = redact(stage(steps, front))
    if (root.state !== front.state) this.setState(id, front.state, note, front.wakeAt)
    this.store.updateTask(id, { note, wakeAt: front.wakeAt, agent: front.agent })
  }

  private event(task: Task, text: string): void {
    if (task.mode === 'look' || task.step === 'look') return
    this.store.addEvent({ at: this.now(), kind: 'task', task: task.id, text: redact(text), data: { state: task.state } })
  }

  private everybody(task: string): string {
    const { blocked } = this.memory(task)
    return blocked.size ? `${blockedText(blocked)}. Остальные агенты` : 'все агенты'
  }

  private wait(task: Task, { id, until, why }: Member): void {
    const same = task.state === 'waiting' && task.wakeAt === until
    if (same && !task.parent) return
    const memory = this.memory(task.id)
    const name = aiOf(getConfig(), id)?.config.name ?? id
    const note = why?.kind === 'auth' ? `${this.everybody(task.id)} недоступны. ${name}: ${remedy(why.message, aiOf(getConfig(), id)!.config)}` : `${this.everybody(task.id)} недоступны, первым вернётся ${name} ${when(until!, this.now())}${why ? `: ${reasonText({ ...why, resetAt: undefined }, this.now())}` : ''}`
    if (same) { /* only the owner may have to be told now that all the others are over */ } else if (task.state === 'waiting') this.show(task.id, { note, wakeAt: until })
    else this.setState(task.id, 'waiting', note, until)
    const owner = this.owner(task.id)
    if (owner.mode === 'look' || !limitsOf(getConfig(), owner.crew).tell.waiting) return
    if (task.parent && owner.state !== 'waiting') return // somebody else goes on
    if (task.parent) {
      // Once for the whole task, and a restart does not make it forget.
      const journal = this.store.journal(owner.id)
      const since = lastResume(journal)?.at ?? 0
      if (journal.some(entry => entry.kind === 'note' && entry.text === WAIT_TOLD && entry.at >= since)) return
      this.journal(owner.id, this.lastLeg(owner), 'baton', 'note', WAIT_TOLD)
    } else if (memory.waitNotified) return
    memory.waitNotified = true
    this.notify(`Ждёт: ${this.label(owner)}${this.untold(owner) ? '' : `\n${note}`}. Продолжу сам.`)
  }

  private finish(id: string, state: 'done' | 'failed' | 'stopped', note: string): void {
    const task = this.setState(id, state, redact(note))
    this.memories.delete(id)
    if (!task.parent) {
      if (task.goal) return this.partOver(task.id, task.goal)
      this.advanceOneGoal(task.id)
      return this.tell(task)
    }
    if (this.task(task.parent).mode === 'goal') { this.advanceGoal(task.parent); return }
    this.advance(task.parent)
    // The others go on, but whoever can help need not wait for them.
    const root = this.task(task.parent), stuck = this.open(root).filter(isStuck)
    // A limit of the whole task stops them one by one, and that is told once.
    if (!isFinal(root.state) && stuck.some(step => step.id === id) && !stuck.some(step => step.id !== id && causeOf(step) === causeOf(task))) this.notify(this.untold(root) ? `Нужно ваше решение: ${workTask(root.id)}. Остальные работают` : `${stuckWords(task)}\n${this.label(root)}`)
  }

  // The goal says that all is ready or that it has stopped. What one crew asks the owner he hears about that crew, for the others go on.
  private partOver(id: string, goal: string): void {
    this.advanceGoal(goal)
    const part = this.task(id), { phase, error } = this.task(goal).goalState!
    if (part.goal === goal && isStuck(part) && phase !== 'agree' && error === undefined) this.tell(part)
  }

  // A goal that only needed one crew follows its ordinary task.
  private advanceOneGoal(id: string): void {
    for (const root of this.store.listTasks({ top: true, looks: true })) {
      if (root.mode === 'goal' && root.goalState?.one?.task === id) this.advanceGoal(root.id)
    }
  }

  /** A ticket that the owner has not seen yet. */
  announce(id: string): void {
    this.tell(this.task(id))
  }

  warn(text: string): void {
    this.notify(text)
  }

  private tell(task: Task): void {
    if (task.mode === 'look') return
    const { asks, ticket, project } = task
    if (asks && this.untold(task)) return this.notify(`${workTask(task.id)} ждёт вас. Откройте граф`)
    if (asks === 'start') return this.notify(`Взять в работу? ${ticket?.key ?? task.title} (${basename(project)})${ticket ? `\n${ticket.title}` : ''}`)
    const word = asks ? 'Нужен ваш ответ' : task.state === 'failed' ? 'Не получилось' : task.state === 'stopped' ? 'Нужно ваше решение'
      : awaits(task) ? 'Ждёт приёмки' : task.confirmed === false ? 'Проверьте результат' : 'Готово'
    if (word === 'Готово' && !limitsOf(getConfig(), task.crew).tell.done) return
    if (this.untold(task)) return this.notify(`${word}: ${workTask(task.id)}`)
    // Whoever has not given the task himself needs to be told what it was, and briefly.
    this.notify(`${word}: ${task.source === undefined || asks ? `${this.label(task)}\n${task.note}` : reportOf(task, this.store.steps(task.id)).join('\n')}`)
  }

  private label(task: Task): string {
    return this.untold(task) ? workTask(task.id) : `${task.title} (${basename(task.project)})`
  }

  private newId(): string {
    const letters = 'abcdefghjkmnpqrstuvwxyz'
    const pick = (from: string) => from[randomInt(from.length)]
    for (;;) {
      const id = pick(letters) + pick('23456789') + pick(letters) + pick('23456789')
      if (!this.store.getTask(id)) return id
    }
  }
}

const dollars = (usd: number) => `$${usd.toFixed(2)}`
const millions = (count: number) => String(Math.round(count * 100) / 100).replace('.', ',')
const blockedText = (blocked: Map<string, string>) =>
  `без человека не могут продолжить: ${[...blocked].map(([id, reason]) => `${id} (${clipLine(reason, 300)})`).join(', ')}`

// Its bans have gone with it, so nobody knows any more who may work on the task.
const CREW_GONE = 'команда этой задачи удалена. Поставьте задачу заново'
const ticketTitle = ({ key, title }: NonNullable<Task['ticket']>) => clipLine(`${key} ${title}`, 80)
const crewGone = ({ crew }: Task) => crew !== undefined && !own(getConfig().crews, crew)
// Stopped only because the whole task has.
const WITH_TASK = 'ждёт вашего решения'
const WITH_ALL = [BY_OWNER, WITH_TASK]
// Node puts the whole command before the words of git.
const inWords = (error: unknown) => { const { message } = error as Error; return message.startsWith('Command failed: git') ? `git не справился: ${message.trim().split('\n').findLast(line => /^(fatal|error): /.test(line))?.replace(/^\w+: /, '') ?? 'причину он не назвал'}` : message }
// How much was spent is another number each time.
const causeOf = ({ note = '' }: Task) => /^достигнут предел/.exec(note)?.[0] ?? note
const NOT_KEPT = 'Работу нельзя взять из копии'
const NO_SNAPSHOT = 'не получилось запомнить, как папка выглядит сейчас'
const acceptKey = (id: string) => `accept:${id}`
const DECIDING = 'эту работу прямо сейчас принимают или отклоняют'
const few = (files: string[]) => `${files.slice(0, 3).join(', ')}${files.length > 3 ? ` и ещё ${files.length - 3}` : ''}`
// Where the accepted work goes. A branch is made beside the folder, whoever works there.
const placeOf = ({ copy, project, dir }: Task) => copy?.to === 'folder' ? workRoot(project) : dir
// The owner may still let it go on.
const unfinished = ({ state, copy }: Task) => state !== 'done' && !copy?.end
// Works in a copy of its own that is not joined yet.
const isPart = ({ parent, copy }: Task) => parent !== undefined && copy !== undefined && !copy.end
const isRoot = (task: Task) => task.crew !== undefined && !task.parent
const overlap = (a: string, b: string) => within(a, b) || within(b, a)

// The nearest crew around the folder, or the one that was named.
function findCrew(config: Config, dir: string, name?: string): string | undefined {
  const crews = Object.entries(config.crews).map(([id, crew]) => ({ id, name: crew.name, project: realFolder(crew.project) }))
  const here = crews.filter(({ project }) => within(dir, project))
  if (name !== undefined) {
    const same = (crew: { name: string }) => crew.name.toLowerCase() === name.toLowerCase()
    const found = crews.find(({ id }) => id === name) ?? here.find(same) ?? crews.find(same)
    if (!found) throw new Error(`нет команды ${name}`)
    if (!here.includes(found)) throw new Error(`команда ${found.name} работает в другой папке: ${found.project}`)
    return found.id
  }
  const depth = Math.max(...here.map(({ project }) => project.length))
  const nearest = here.filter(({ project }) => project.length === depth)
  if (nearest.length > 1) throw new Error(`у проекта несколько команд: ${nearest.map(({ name }) => name).join(', ')}. Назовите одну`)
  return nearest[0]?.id
}

function realFolder(path: string): string {
  const folder = resolve(expandHome(path))
  return existsSync(folder) ? realpathSync.native(folder) : folder
}

// `code` is undefined when the check ran out of time or was cancelled.
async function runCheck(command: string, cwd: string, signal: AbortSignal, timeout: number): Promise<{ code?: number, output: string }> {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(timeout))])
  const check = startProcess(['sh', '-c', 'exec sh -lc "$1" 2>&1', 'sh', command], { cwd, env: withoutPush(process.env, cwd), signal: limit, tracked: true })
  let output = ''
  let step = await check.lines.next()
  for (; !step.done; step = await check.lines.next()) output = `${output}${step.value}\n`.slice(-CHECK_TAIL)
  const { code, error } = step.value
  return { code: limit.aborted ? undefined : code ?? 1, output: (error?.message ?? output).trim() }
}

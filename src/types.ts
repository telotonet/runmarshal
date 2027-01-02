// Shared contract between modules. Change it only together with every module that uses it.

import type { GoalHandover, GoalState, GoalView } from './goal.ts'

// ---------- failures ----------

export type FailKind =
  | 'quota'        // plan window used up: 5-hour, weekly, monthly
  | 'billing'      // no money on the balance, payment required
  | 'rate'         // short per-minute limit
  | 'auth'         // not logged in, bad or expired key
  | 'overloaded'   // 5xx, 529, no healthy backend
  | 'network'      // connection refused, reset, DNS, broken stream
  | 'timeout'      // no first byte or silence in the middle
  | 'model'        // the model does not exist or the plan has no access to it
  | 'context'      // the conversation does not fit into the model
  | 'request'      // this upstream rejects the request itself (400/422)
  | 'crash'        // agent process died
  | 'unknown'

export interface Failure {
  kind: FailKind
  message: string        // short, secrets removed
  status?: number
  resetAt?: number       // epoch ms when the limit is known to reset
  scope: 'provider' | 'model' | 'none' // what has to cool down; 'none' = nothing
}

// ---------- config ----------

export interface ModelConfig {
  id: string             // name on the upstream side
  name?: string
  context?: number       // tokens
  output?: number        // max output tokens
  images?: boolean       // false: pictures are replaced with text; unset: unknown, they are sent
  tools?: boolean        // default true
  reasoningField?: string // e.g. reasoning_content: replayed in history only for this model
  cost?: { input: number, output: number } // USD per 1M tokens; two zeros: free
  trains?: boolean       // its service learns from the requests, so baton does not take it by itself
}

export interface ProviderConfig {
  type: 'openai' | 'anthropic'
  name?: string
  baseUrl: string        // openai: includes /v1; anthropic: without /v1
  key?: string           // secret reference, see secrets.ts
  headers?: Record<string, string>
  models: Record<string, ModelConfig>
  enabled?: boolean      // default true
  firstByteSeconds?: number // default 90
  idleSeconds?: number      // default 90
}

export type AgentType = 'claude' | 'codex' | 'opencode' | 'command'

export interface AgentConfig {
  type: AgentType
  name?: string
  model?: string         // claude/codex: model name; opencode: provider/model
  args?: string[]        // extra CLI flags
  command?: string[]     // type=command: argv, {prompt} and {dir} are substituted; without {prompt} it goes to stdin
  env?: Record<string, string>
  models?: string[]      // more models of the same subscription that baton may choose from
  account?: string       // agents with the same account share plan limits; default is the type (opencode: provider prefix of model, but claude for claude-agent and codex for openai, command: each agent on its own)
  byKey?: boolean        // opencode is signed in to this service with an API key, so it is paid by tokens and not by a subscription
  enabled?: boolean
}

export interface ProjectConfig {
  team?: string
  allow?: string[]       // only these agents and providers may see this project
  check?: string         // default check command
  exclude?: string[]     // never use here, see policy.ts; adds to the parents' lists
  autoTakeover?: boolean // may the Claude Code hook continue an interactive session here
  work?: boolean         // belongs to a company; unset: work.ts looks at the repository
  tell?: boolean         // of a work project: names and results may go to Telegram and the hub
}

export type RoleId = 'lead' | 'builder' | 'reviewer'

export interface RoleConfig {
  title?: string
  duty?: string          // what the role answers for, one plain sentence
  prompt?: string        // extra instructions
  agents?: string[]      // queue of AIs, stronger than any choice; default is the default team. An AI is an agent, or "codex/gpt-6-luna", or "provider/model", see aiOf()
  skills?: string[]      // ids; the role gets them on top of those of its crew
  // Only of a role that the owner has made for a crew.
  looks?: true           // reads and tells, never changes files
  after?: true           // comes after every work by itself; unset: when the lead calls
}
// A role that the owner has made. `id`: its key in `roles` of the crew.
export interface OwnRole { id: string, title: string, duty: string, looks?: true, after?: true }

// How far a crew may go by itself. A crew without its own value takes the common one. See limits.ts.
export interface Limits {
  review?: 'lead' | 'always' | 'never' // does the reviewer look at the result; the lead decides by default
  fixes?: number         // how many times the findings of the reviewer are dealt with
  steps?: number         // parts of one plan
  parallel?: number      // agents of one task at once, 1: one after another
  messages?: number      // to linked crews from one task, and as many times such words may call it back to work
  redChecks?: number     // runs of the check that may fail
  legs?: number          // hand-offs per task
  checkMinutes?: number
  tokens?: number        // millions per task without the cached ones, 0: no limit
  money?: number         // dollars per task paid by API keys, 0: no limit; subscriptions are not counted
  choice?: 'off' | 'save' | 'wise' | 'best' // does baton choose AIs by itself, and what matters more, see choice.ts. off: by the order of the team
  freeFirst?: boolean    // easy and normal parts go to free models before all others
  freeTrains?: boolean   // and to those whose service learns from the requests
  tell?: { done?: boolean, waiting?: boolean } // what goes to Telegram; questions and failures always do
}
export type AllLimits = Required<Omit<Limits, 'tell'>> & { tell: Required<NonNullable<Limits['tell']>> }

// A place of a material of the crew: a file, a folder or an http/https link.
export interface KnowledgeItem {
  name: string
  where: string
  when?: string
}

// A team of agents that belongs to a project folder. See docs/FACTORY.md.
export interface CrewConfig {
  name: string
  project: string        // absolute path
  duty?: string
  check?: string
  copy?: Copy['to']      // work in a copy until the owner accepts it, and where it goes then; unset: right in the folder
  prepare?: string       // command that makes such a copy ready for work
  exclude?: string[]
  tools?: string[]       // MCP servers of the owner its steps may use, default none
  skills?: string[]      // ids of the skills everybody in it gets, default none; see skills.ts
  limits?: Limits
  roles?: Partial<Record<RoleId, RoleConfig>> & Record<string, RoleConfig> // others than the three are made by the owner
  advice?: Partial<Record<RoleId, Advice>>
  rules?: string[]       // what the crew always knows, in the owner's words, up to 20 of 300 chars
  knowledge?: KnowledgeItem[] // materials the crew knows about, up to 20; only their places are given to agents
}

// What the agent of the owner thinks after a look at the project. Weaker than a ban and than a queue set by hand.
export interface Advice { ai: string, why: string }

// When a source looks for work, by the clock of this Mac. Nothing but `days`: only by the button.
export interface When {
  every?: number         // minutes; counted from `from` or from midnight, not from the last look
  at?: string[]          // "09:00"
  from?: string          // for `every`: not before it and not after `to`, which may lie past midnight
  to?: string
  days?: number[]        // 1 is Monday; unset: all
}

// Where tasks of a crew come from without the owner. See "Источники задач" in docs/FACTORY.md.
export interface SourceConfig {
  type: 'schedule' | 'jira' | 'watch' // the same task each time; tickets, read by baton itself; whatever an agent of the crew finds
  name: string
  crew: string
  enabled?: boolean      // default true
  when: When
  perDay?: number        // tasks from midnight to midnight, default 3
  who?: RoleId           // whose standing work it is, default lead
  start?: 'now' | 'ask'  // jira, watch: what is found goes to work at once, or is only shown. Default ask
  accept?: 'owner' | 'auto' // auto: a work that everything has proved is accepted without the owner. Default owner
  after?: Copy['to']     // where the accepted work goes; unset: as the crew does, else to the folder
  task?: string          // in the owner's words. schedule: what to do; watch: what to look for
  tracker?: string       // jira
  assignee?: string      // login; unset: the owner of the key
  project?: string       // unset: all
  label?: string
  filter?: string
}

export interface Config {
  port: number                              // default 4141
  providers: Record<string, ProviderConfig>
  chains: Record<string, string[]>          // name -> ["provider/model", ...] in order of preference
  agents: Record<string, AgentConfig>
  teams: Record<string, string[]>           // name -> [agent, ...] in order of preference
  projects: Record<string, ProjectConfig>   // absolute path (or ~/...) -> settings; a nested path adds to its parents and wins over them
  crews: Record<string, CrewConfig>
  sources: Record<string, SourceConfig>
  sourcesPaused?: boolean                   // none of them takes anything
  roles: Partial<Record<RoleId, RoleConfig>>
  limits?: Limits
  reserve?: number                          // percent of a plan window that is left to the owner, default 2
  ratings?: boolean                         // may baton ask once a day for marks and prices of models, default true
  groups: Record<string, string[]>          // name -> selectors of policy.ts
  exclude: string[]                         // never use anywhere
  defaultChain: string
  defaultTeam: string
  maxParallel: number                       // tasks at once, default 3
  maxLegs: number                           // hand-offs per task before it is paused, default 40
  idleMinutes: number                       // silent agent is considered hung, default 15
  keepDays?: number                         // finished tasks and their journals are kept this many days, default 30
  notify?: { command: string[] }            // argv, message is appended as the last argument
  hub?: { url: string, token: string }      // token is a secret reference
  trackers?: Record<string, TrackerConfig>
  skills?: Record<string, { mark: SkillMark }> // by id: what the owner has said of his own skills
}

// Where the tickets of the owner live. See jira.ts.
export interface TrackerConfig {
  type: 'jira'
  url: string
  token: string          // secret reference
  name?: string
}

// What the page knows about them. found: other ones, from the settings of opencode.
export interface TrackerViews {
  trackers: { id: string, name: string, host: string, company?: true, used?: true }[]
  found: { name: string, host: string }[]
}

// ---------- gateway: canonical chat (OpenAI chat completions shape) ----------

export type ChatPart =
  | { type: 'text', text: string }
  | { type: 'image_url', image_url: { url: string } }

export interface ToolCall { id: string, name: string, args: string }

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | ChatPart[]
  reasoning?: string
  toolCalls?: ToolCall[]   // assistant
  toolCallId?: string      // tool
}

export interface ChatTool { name: string, description?: string, parameters: Record<string, unknown> }

export interface ChatRequest {
  model: string            // chain name or provider/model
  messages: ChatMessage[]
  tools?: ChatTool[]
  toolChoice?: 'auto' | 'none' | 'required' | { name: string }
  maxTokens?: number
  temperature?: number
  topP?: number
  stop?: string[]
  effort?: string          // low | medium | high | ...
  jsonSchema?: { name: string, schema: Record<string, unknown> } | 'object'
}

export interface Usage { input: number, output: number, cached?: number }

export type ChatEvent =
  | { type: 'text', text: string }
  | { type: 'reasoning', text: string }
  | { type: 'tool', call: ToolCall }   // emitted once, only when the arguments are complete
  | { type: 'usage', usage: Usage }
  | { type: 'finish', reason: 'stop' | 'tool_calls' | 'length' | 'filter' }

export interface Candidate {
  provider: string
  model: string            // key in ProviderConfig.models
  config: ProviderConfig
  spec: ModelConfig
}

// Thrown by upstreams and by the engine. Upstreams never retry themselves.
export class GatewayError extends Error {
  failure: Failure
  constructor(failure: Failure) {
    super(failure.message)
    this.name = 'GatewayError'
    this.failure = failure
  }
}

// ---------- agents ----------

export interface RunRequest {
  dir: string
  prompt: string
  resume?: string          // session id of the same agent
  env?: Record<string, string>
  readonly?: boolean       // look, but do not change files
  reads?: string[]         // more folders to look at, read only
  materials?: string[]     // local paths of the crew's materials, read only
  tools?: string[]         // MCP servers of the owner this run may use, default none
  skills?: RunSkills       // unset: a question about settings, no model will see it
  signal: AbortSignal
}

export type AgentEvent =
  | { type: 'session', id: string }
  // `helper`: its id, when it was not the agent itself. Such an event says nothing about the result of the run.
  | { type: 'text', text: string, helper?: string }                                    // what the agent said
  | { type: 'thought', text: string, helper?: string }                                 // empty: it thinks, but shows no words
  | { type: 'tool', name: string, summary: string, id?: string, helper?: string }      // started
  | { type: 'tool_end', id?: string, ok: boolean, output?: string, helper?: string }   // output is truncated to 2000 chars
  | { type: 'helper', id: string, patch: Partial<Omit<Helper, 'id' | 'voice'>> }       // called, or something new is known about it
  | { type: 'waits', on: 'helpers' | 'model', count?: number }
  | { type: 'spent', spent: Spent, helper?: string }                                   // running total of this voice in this run, replaces the previous one
  | { type: 'limits', account: string, windows: LimitWindow[] }
  | { type: 'usage', usage: Usage, cost?: number, about?: true, partial?: true }       // exact, with the helpers, at most once a run; the marks mean the same as in `Spent`
  | { type: 'end', failure?: Failure }                                // always the last event, exactly once

export interface LimitWindow {
  name: string             // "5h", "week", "month"
  used?: number            // 0..1
  resetAt?: number         // epoch ms
}

export interface AgentDriver {
  quiet?: true             // reports a tool only when it has finished, so silence says nothing about hanging
  // Never throws: every problem, a missing binary included, arrives as end.failure.
  run(id: string, config: AgentConfig, request: RunRequest): AsyncGenerator<AgentEvent>
  // Names of the owner's MCP servers, as `RunRequest.tools` wants them. Throws when they cannot be read.
  servers?(config: AgentConfig, request: RunRequest): Promise<string[]>
  // Which session of the program asks the gateway, by the headers of its request. `parent`: it is a helper of that session.
  session?(headers: Record<string, string | string[] | undefined>): Session | undefined
  // Asks the program itself, no model is called. Never throws.
  login?(config: AgentConfig): Promise<Login>
}
export interface Session { id?: string, parent?: string }
// copied: the plan of Claude under somebody else's program, which baton never uses. unknown: the check says nothing.
export type Login = 'in' | 'out' | 'missing' | 'copied' | 'unknown'

// ---------- tasks ----------

export type Level = 'easy' | 'normal' | 'hard'
export type TaskState = 'queued' | 'running' | 'waiting' | 'done' | 'failed' | 'stopped'

export interface Mission {
  goal: string
  budget?: number
  parts: { crew: string, task: string, budget?: number }[]
}

export interface Task {
  mission?: Mission
  missionRoot?: string
  id: string
  title: string
  dir: string              // where agents work (worktree path when used)
  project: string          // directory the user named
  prompt: string
  team: string
  first?: string           // agent the user asked for: goes first
  check?: string
  state: TaskState
  note?: string            // why it waits / failed / what the result is
  agent?: string           // who works right now
  wakeAt?: number
  exclude?: string[]
  crew?: string            // root of a crew: never runs itself, its steps do
  mode?: 'auto' | 'solo' | 'look' | 'goal' // look: only finds work for a source, nobody hears of it; goal: a common goal of several crews
  parent?: string          // a step of that root
  after?: string[]         // steps that have to be over first; unset: all before it
  step?: 'plan' | 'build' | 'review' | 'fix' | 'look' | 'agree' | 'joint'
  crews?: string[]         // root of a goal: ids of all crews, in the order of the agreement, 2..4
  goal?: string            // of a goal part: id of its goal root
  agreed?: string          // of a goal part: the whole text of the agreement
  goalState?: GoalState    // only of a goal root
  goalVersion?: number     // of a goal step: the agreement version it was made for
  role?: string            // RoleId or a role of the crew
  looks?: true             // such a role, only reads
  news?: 'new' | 'still'   // fix: a short round about the words of a linked crew; still: it has changed no file, so what was looked at before holds
  who?: string             // name of the specialist, chosen by the lead
  level?: Level            // how hard this part is, by the word of the lead
  images?: true            // it cannot be done without seeing a picture
  duty?: string
  confirmed?: boolean      // done, and the agent said so itself; of a root of a crew: something has proved it
  answer?: string          // whole last message of a step: the plan or the findings are read from it
  checks?: CheckRun[]      // root of a crew: every run of the check, oldest first
  touched?: true           // files changed while a read-only step worked
  strange?: string[]       // look: files of the owner that have changed meanwhile
  changes?: Changes        // root of a crew: what its builders have done to the files, unknown outside git
  byAuthor?: true          // review: done by an AI that has written the code itself
  accepts?: true           // done and proved, so baton accepts it itself as the source says
  refused?: string         // why it could not
  known?: string[]         // look: keys of what has been found before
  copy?: Copy              // root of a crew that works apart from the folder of the owner; a part that is done at the same time as another
  joined?: { leg: number, after: string } // root of a crew: the work after the last part was joined to it, and the last leg before that
  writing?: { dir: string, now: string, goal: string } // root of a crew: baton itself writes there, `now` is a snapshot from before it and `goal` a tree; still here after a start: it was cut off in the middle
  ownerEdits?: string[]   // root: files changed in the folder between legs, while no agent worked there
  inRow?: string           // root of a crew: why its parts go one after another although they need not
  source?: string          // it came from there, not from the owner
  ticket?: TicketText      // of Jira or found by an agent: as it was then, the work goes by this text
  tracker?: string         // the Jira of a company it came from, also of each step: what is said there is not for every service
  asks?: 'start' | 'answer' // what it waits for from the owner: his word to begin, or answers to the lead
  work?: true              // set in a work project: the folder may be gone later, but the title is still not for others
  forget?: true           // not kept in the memory of its crew
  createdAt: number
  updatedAt: number
}

export interface TicketText {
  key: string              // "DEMO-12", or "Находка 3" when an agent has found it
  url: string              // empty for such
  title: string
  text: string
  version: string
  bare?: true              // nobody has written there what to do, so the owner has to
  changed?: true           // it is not the same in Jira any more
  gone?: string            // why it would not be found now: closed, or somebody else's
}

// Of a part: what it was made from, its own work before the joining, and the files where both edits stood between marks. `asked`: whether the other edit is really not needed.
export interface Clash { from: string, mine: string, files: string[], asked?: true }

export interface Copy {
  to: 'folder' | 'branch'  // where the work goes when the owner accepts it
  base?: { name: string, at: number } // the main branch it was made from; unset: the folder as it was
  made?: number            // the last leg before it was made; unset: there is none
  aside?: string[]         // what lay in it apart from the work before anybody has worked: made by the preparation or by the first check
  moved?: { before: string, after: string, whole: string[], clash?: Clash } // the folder and the work on it, when the work was put on a newer state of the folder; `whole`: files both have changed that cannot be joined by lines
  behind?: true            // the folder has got other edits in the same places, the next step begins with putting them together
  end?: 'accepted' | 'rejected'
  endedAt?: number
  branch?: string          // of an accepted one
}

export interface Changes {
  files: number
  tests: string[]          // changed or deleted, without the new ones
  check: string[]          // files in which the command of the check has become another one
  program?: string[]       // files that the check starts
  apart?: string[]         // made in a copy, but git does not keep them
}

// One sign that a task of a crew is ready.
export interface Criterion {
  text: string
  met: 'yes' | 'no' | 'unknown'
  how?: string             // what the reviewer has run or read, or why nobody knows
}

// `at`: when the results of `from` were last given to `to`.
// `auto`: baton has made it by itself between crews of one project, see `livingLinks`.
export interface Link { id: string, from: string, to: string, note?: string, createdAt: number, at?: number, auto?: true, quiet?: true } // quiet: no talk, only the results before the plan

// What one crew has told another. See "Разговор команд" in docs/FACTORY.md.
export interface CrewNews {
  id: number
  at: number
  from: string             // crews
  to: string
  kind: 'tells' | 'asks' | 'answers' | 'facts' // facts: baton itself, about an accepted work
  text: string             // up to 600, without keys
  task: string             // root of who has said it
  step?: string            // who has said it
  about?: number           // answers: id of the question
  root?: string            // the task that has got it; unset: waits for the next one of that crew
  held?: true              // over the limit: kept and shown, has woken nobody
}

// A named outline around crews on the graph. It only says what belongs together: no context and no bans go along it.
export interface Area { id: string, name: string, crews: string[], work?: true } // `work`: a hidden project has left it, and the name may still tell of it

// One run of the check in a crew's task. Without `ok` it goes on or was cut off.
export interface CheckRun {
  at: number
  step: string
  before?: true            // before the work, to know whether it was red already
  leg?: number             // the leg whose result is checked
  ms?: number              // how long it took: `at` moves to its end
  ok?: boolean
  output?: string          // the end of the output of a red one
}

// ---------- live: what an agent and its helpers do right now, see docs/LIVE.md ----------

export interface Spent { tokens: number, about?: true, partial?: true } // partial: somebody has not reported his own
export interface Voice { kind: 'thinks' | 'says' | 'does' | 'waits', text?: string, at: number } // text: up to 160; none: it thinks, but the words are not given
export interface Helper {
  id: string               // of the program: task_id, thread id, session id
  parent?: string          // another helper; unset: the agent itself
  name: string             // up to 60
  asked?: string           // up to 2000
  state: 'working' | 'waiting' | 'done' | 'failed' | 'lost' // lost: the leg was over first
  since: number
  ended?: number
  voice?: Voice
  spent?: Spent
  result?: string          // up to 2000
  mute?: true              // the program does not tell what it does
}
export interface LiveNode { step: string, helper?: Helper, voice?: Voice, spent?: Spent } // whole present values, never a difference

// ---------- the course of a task and what is said in it ----------

export interface Pass { at: number, text: string, whole?: string } // text up to 28, whole up to 300
export interface Stop {
  n: number
  id: string               // the step, or 'check', 'review', 'accept' while there is none
  kind: 'plan' | 'build' | 'wish' | 'check' | 'review' | 'accept'
  title: string            // up to 60
  state: NodeState
  member?: string          // whose circle; of the check, the author of the work
  who?: string
  ais?: string[]           // plain names in the order in which they had the work
  since?: number           // of the leg in work
  ms?: number              // of the finished legs, pauses left out
  until?: number
  spent?: Spent
  round?: number           // review: 2 and more
  fixing?: true            // review: its findings are being dealt with
  line?: string            // the result, up to 160
  after?: number[]         // `n` of the parts it stands on, empty: it could begin at once. Only when something in the task may go side by side; unset: after the one before
}
// at: `n` of the current one, the first of `now`; now: all of them, only when there are several; open: no plan yet
export interface Course { stops: Stop[], at?: number, now?: number[], open?: true }
export interface Party { id?: string, helper?: string, name: string } // id of the member; on a row between crews: the id of the crew
export interface TalkRow {
  key: string              // stable: 'j12', 't7', 'p:<from>:<to>:<at>'
  at: number
  step?: string
  who: Party
  to?: Party
  kind: 'thinks' | 'says' | 'does' | 'pass' | 'back' | 'asks' | 'answers' | 'owner' | 'note'
  text: string             // up to 160
  whole?: string           // up to 2000, when it is longer than `text`
  mark?: 'waits' | 'held'  // of words between crews: nobody works there yet; over the limit
}

// ---------- skills of the owner ----------

export type SkillMark = 'plain' | 'work' | 'own' // for any crew; only for a work project and whom it allows; for nobody
export interface Skill { id: string, name: string, about: string, path: string, tokens: number, mark?: SkillMark, project?: true, plugin?: string } // no mark: the owner has not decided, so it is closed. plugin: of Claude Code, which can only be switched off as a whole
export interface RunSkills { dir?: string, given: Skill[], hide: Skill[] } // dir: the copies made for this run
// What the page shows of them for a crew. `on`: everybody in the crew has it; `roles`: only these; `why`: closed here.
// `roles` holds keys of the crew's own roles too.
export interface CrewSkills { items: (Omit<Skill, 'path'> & { on: boolean, roles: string[], why?: string })[], unread: string[] }

// ---------- graph: what the page and Telegram draw ----------

export type NodeState = 'idle' | 'working' | 'checking' | 'next' | 'waiting' | 'you' | 'failed' | 'done'

export interface GraphMember {
  id: string               // stable inside the crew: "lead", "builder:<step id>", "role:<key>" of a role of the owner, "reviewer"
  role: RoleId | 'check'   // of a role of the owner always "builder", see `own`
  title: string            // "Ведущий" or the specialist's name
  duty: string
  state: NodeState
  agent?: string           // display name of who holds the role now
  model?: string
  by?: string              // id in `spare.ais` of who does the work, while the state is working, checking or waiting
  doing?: string           // one plain line
  task?: string            // step id
  since?: number           // epoch ms, like every time here
  signalAt?: number
  until?: number
  result?: string
  pick?: Reason
  cost?: Leg['cost']       // of the whole step so far
  // Only the page knows the rest: the hub takes fields by the list in hub.ts.
  voice?: Voice            // its real words, while `doing` also goes to the linked crews and to the hub
  spent?: Spent            // on this task, his corrections included
  helpers?: Helper[]       // up to 12
  helped?: number          // how many there have been in all
  skills?: string[]        // names
  own?: string             // key of the role that the owner has made
  looks?: true             // of such a role: never changes files
  after?: string[]         // members whose work, not ready yet, holds him: he waits for his turn after them
}

export interface GraphCrew {
  id: string
  name: string
  project: string          // folder name only
  duty: string
  exclude: string[]        // plain names of what is forbidden here
  agents: string[]         // ids of the resources that may take the work
  locked?: string          // a work project that the owner has not opened: why
  work?: true
  nobody?: true            // every AI is forbidden here or switched off
  state: NodeState
  task?: { funding?: { budget: number, spent: number }, id: string, title: string, state: TaskState, note?: string, step: string, startedAt: number, wakeAt?: number, undone?: true, unproven?: true, accepted?: Copy['to'], cost?: Leg['cost'], source?: string, course?: Course, spent?: Spent, waitsAnswer?: boolean } // undone: nothing left to continue; unproven: done, but the owner has to look himself; source: the name of where it came from; waitsAnswer: stopped and waits for the owner's answer (a question or BATON: BLOCKED)
  queued: number
  recent: { id: string, title: string, state: TaskState, note?: string, at: number, accepted?: Copy['to'], report?: string[], key?: string, retake?: { source: string, ticket: string } }[] // report: of one that came by itself, see report.ts; key: of a ticket that nobody has begun, others hear only this; retake: a ticket the owner did not want, and where it can be asked for again
  inbox: (GraphCrew['recent'][number] & { asks?: Task['asks'] })[] // what waits for the owner, not in "recent". Without `asks`: over, but its work lies in a copy.
  members: GraphMember[]
  edges: { from: string, to: string, kind: 'flow' | 'back', count: number, at?: number, last?: Pass }[] // at: the last hand-over; last: what was in it
}

export interface GraphSource {
  id: string
  crew: string
  type: SourceConfig['type']
  who: RoleId              // whose standing work it is
  name: string
  seeks: string            // for what it looks, in words
  how: string              // the times in words
  state: 'on' | 'off' | 'locked' | 'error' | 'late' | 'checking' // locked: the project is not opened; late: no answer, will try again
  words: string            // one plain line
  lastAt?: number
  nextAt?: number
  found?: number           // by the last look; unset: it has not worked out
  left?: number            // of them, not given to the crew yet
  today: number
  perDay: number
  note?: string            // what is wrong
  pausedAll?: true         // off with all the others by the common settings: its own switch changes nothing now
  waits?: string           // the previous task, while it keeps the next one away and waits for the owner
}

// An agent or a provider with its state, or a spare AI.
export interface Resource {
  id: string
  key: string              // for heal
  name: string
  kind: 'agent' | 'provider' | 'model'
  service?: string         // of a model: the name of its provider
  state: 'ok' | 'low' | 'down' | 'off'
  short: string            // "", "осталось 12%", "до 1 янв", "нет денег", "нужен вход", "выключен"
  detail?: string
  until?: number
  busy?: true              // of a spare AI: works on a task without a crew
  outside?: { crew?: string } // only on the page: a session that the owner has started himself. crew: the one of the same folder
}

// One row of "All tasks": a task of a crew in plain words, as the page shows it.
export type BoardGroup = 'owner' | 'work' | 'queue' | 'done'
export interface BoardRow {
  id: string
  title: string
  goal?: true              // the common goal of several crews itself, `crew` is the first of them
  crew: string             // id of the crew
  crewName: string
  who: string              // who works on it now
  doing: string            // what is going on now
  step: string             // "2 из 4"
  tokens: string           // already formatted, empty when nothing is known
  fromOwner: string        // what the owner has to do, empty when nothing
  group: BoardGroup
  at: number               // createdAt of the root task
}

/** What was said last along a link. */
export interface LinkWord { id: number, at: number, kind: CrewNews['kind'], text: string, whole: string } // text up to 28, whole up to 600

export interface Graph {
  v: 1
  at: number
  crews: GraphCrew[]
  ratedAt?: number         // of which day the marks are
  sources?: GraphSource[]  // the hub does not know them yet, see hub.ts
  links: { id: string, from: string, to: string, note?: string, at?: number, quiet?: true, last?: LinkWord }[] // at: context was passed; last: only for the page
  resources: Resource[]    // agents and providers
  // Everybody who can take work: agents with a model of their own, and every model the others work through.
  // `relays`: ids of `ais` in the order in which they replace each other.
  spare: { ais: Resource[], relays: string[][] }
  exclude: string[]        // plain names of what is forbidden everywhere
  goals?: GoalView[]       // common goals of several crews
  areas?: Area[]           // what the owner has outlined
  places?: Record<string, [x: number, y: number, hand?: 1]> // only for the page: of a crew by its id, of its circle ("crew/member") from there, of a spare AI. hand: he has put it there himself
  attention: { text: string, action?: 'resume' | 'heal' | 'say' | 'accept' | 'take', crew?: string, task?: string, key?: string, source?: string, goal?: string }[] // goal: a common one, that no single crew stands for
}

// Everything the owner may change on the page, with where each value comes from.
export type CommonLimits = Limits & { reserve?: number, maxParallel?: number, idleMinutes?: number, keepDays?: number, ratings?: boolean, sourcesPaused?: boolean }
export interface Settings {
  usual: AllLimits & Required<Omit<CommonLimits, keyof Limits>>
  range: Record<string, [min: number, max: number]>
  common: CommonLimits
  own: Limits            // of the crew
  crew?: { id: string, name: string, duty?: string, check?: string, inherited?: string, found: string[], tools: string[], copy?: Copy['to'], prepare?: string, prepares: string[], git: boolean, closed: boolean, rules: string[], knowledge: (KnowledgeItem & { folder?: true, missing?: true, forbidden?: string })[] } // inherited: the check of the folder; closed: a work project not opened yet
  roles: Record<RoleId, { usual: Required<Pick<RoleConfig, 'title' | 'duty'>>, common: RoleConfig, own: RoleConfig }>
  made: (OwnRole & Pick<RoleConfig, 'prompt' | 'agents'>)[] // roles that the owner has made for this crew
  team: string[]         // the queue of a role without its own
  advice: NonNullable<CrewConfig['advice']>
  agents: { id: string, name: string, about: string, why?: string }[] // why: cannot work here
}

// One look of a source for work.
export interface SourceCheck {
  at: number
  found: number
  task?: { id: string, title: string, asks?: 'start' } // what was taken; asks: only shown to the owner
  why?: string             // or why nothing was
  times?: number           // the same answer so many times in a row
  cost?: Leg['cost']       // of the agent that has looked
}
export interface SourceView extends GraphSource {
  config: SourceConfig
  range: Record<'every' | 'perDay', [min: number, max: number]>
  log: SourceCheck[]       // newest first
  holds?: { id: string, title: string, why: string, accept?: true, asks?: Task['asks'] } // the previous task, while it keeps the next one away; accept: its work waits for the owner
  looks?: { perDay: number, by?: { name: string } & Reason } // watch: how many times a day an agent is run, and who it would be now
  after: Copy['to']        // where the work goes now
  money: number            // what one task may cost here, 0: no limit
}

export interface FileDiff {
  path: string
  kind: 'added' | 'changed' | 'deleted'
  added?: number           // lines; unset: not a text
  removed?: number
  lines?: string[]         // as git prints them, from the first "@@"; unset: too many to show
  cut?: true               // the rest of the lines did not fit
}

// The owner's own connections, for him to choose which a crew may use.
export interface Connections {
  found: { name: string, at: string[] }[] // at: names of the agents that have it
  unread: string[]         // agents that have not answered
}

// Who would work now and between whom baton chooses.
export interface Ais {
  choice: AllLimits['choice']
  freeFirst?: true
  money: number
  ratedAt?: number         // unset: no marks yet
  source: string
  closed?: string          // a work project that the owner has not opened
  who: ({ role: RoleId, level?: Level, ai: string, name: string } & Reason)[]
  looks: Partial<Record<RoleId, { name: string } & Reason>> // who would look for new work
  // `usd` of zero without `about`: free.
  offers: { ai: string, name: string, code?: number, general?: number, usd?: number, about?: true, plan?: true, trains?: true, context?: number, images?: boolean, now: string, record?: { n: number, good: number } }[] // now: "" when free
}

// ---------- projects that have no crew yet ----------

export interface FoundProject { path: string, name: string, where: string, at: number } // where: the folder around it, for reading; at: the last sign of life
export interface FoundProjects {
  items: FoundProject[]    // newest first
  places: { path: string, name: string }[] // where new ones may be put, the usual place first
}
// What is known of a folder before a crew is made for it.
export interface Place {
  path: string
  name: string
  where: string
  git: boolean
  checks: string[]         // commands that look like a check
  check?: string           // of the folder, from the settings
  crews: string[]          // names of the crews that are here already
  closed?: string          // a work project: a crew here waits until the owner opens it
  refused?: true           // the company wants no agents here
  inside?: string[]        // closed work projects that lie somewhere in it
}
export interface Clone {
  id: string
  url: string
  state: 'running' | 'done' | 'failed'
  percent?: number         // of the stage
  stage: string
  error?: string           // unset when the owner has cancelled it
  place?: Place
}

// The models a subscription offers, for the owner to tick.
export interface PlanModels { agent: string, name: string, own?: string, on: string[], models: { id: string, code?: number }[], error?: string }

// What baton can reach only through opencode.
export interface Through {
  items: ThroughItem[]
  gateway: string[]        // names of those that already work through the gateway
  error?: string           // why opencode was not asked
}
export interface ThroughItem {
  id: string               // of the service in opencode
  name: string
  state: 'signed' | 'unseen' | 'blocked' // unseen: opencode knows the models, but no sign-in is seen
  why?: string             // what is in the way
  models: string[]         // that the owner has not forbidden, the strongest first
  marks: Record<string, { code: number, in?: number, out?: number }> // of the models that are known: for code, and USD per 1M tokens
  rests?: string           // busy or at its limit till then
  on: boolean
  agent?: string           // id of the agent that works through it
  model?: string
  wallet?: string          // name of the agent whose limits it spends too
  apart?: true             // the owner said that it is another subscription
}

// Everything the owner needs to accept a work or to send it back.
export interface Handover extends Pick<Copy, 'to' | 'base' | 'behind'> {
  id: string
  report?: string[]        // of one that came by itself
  title: string
  state: TaskState
  asked: string            // his own words, or those of the ticket
  ticket?: Pick<TicketText, 'key' | 'url'>
  said: string[]           // what the specialists report
  why?: string             // of a task that has stopped
  // Of the common check: `item` is the point of the agreement alone, `met` what was found out about it.
  facts: { text: string, good?: true, item?: string, met?: 'yes' | 'no' | 'unknown' }[]
  cost?: Leg['cost']       // of the whole task, by API keys
  files?: FileDiff[]       // unset: nobody knows, `unknown` says why
  unknown?: string
  along: string[]          // git does not keep them, but they go to the folder too
  lost: { path: string, why: string }[] // will be gone after the acceptance, so he has to agree
  goal?: GoalHandover      // root of a goal: one part per crew, paths prefixed with its task id
}

// What the page shows before the owner decides who may see a work project.
export interface Permit {
  work: boolean
  refused?: true
  host?: string
  jira?: string            // the Jira of a company its tasks come from
  tell: boolean
  services: { id: string, name: string, about: string, company?: true, allowed: boolean }[] // company: its own gateway
}

export interface Leg {
  id: number
  task: string
  agent: string
  model?: string           // provider/model that answered last, when the agent works through the gateway
  session?: string
  startedAt: number
  endedAt?: number
  outcome?: 'done' | 'continue' | 'blocked' | 'failed' | 'stopped'
  failure?: Failure
  usage?: Usage
  about?: true             // `usage` is an estimate: the run was cut off or tells nothing exact
  partial?: true           // `usage` is not all: some helper has not reported his own
  cost?: { usd: number, about?: true, unknown?: true } // paid by an API key; about: the price is not of this very service; unknown: some model has no price at all
  pick?: Reason            // why this AI, when baton has chosen it
  snapshot?: string        // git commit of the working tree after the leg
}

// `usd` is what a part like this usually costs, an estimate. Unset with `plan`: a subscription.
export interface Reason { why: string, code?: number, usd?: number, about?: true, plan?: true }

export interface JournalEntry { id?: number, at: number, leg: number, agent: string, kind: 'text' | 'tool' | 'tool_end' | 'note' | 'user' | 'news' | 'aside', text: string } // news: of a linked crew, has to be heard. aside: read by whoever comes next, wakes nobody. id: only in the event of the store

// ---------- health ----------

export interface HealthRow {
  key: string              // "provider:subq", "model:subq/savant", "agent:opus", "account:claude", "login:codex"
  state: 'ok' | 'down'
  kind?: FailKind
  message?: string
  until?: number           // next attempt, epoch ms
  exact: boolean           // `until` came from the service, not from our guess
  strikes: number          // failures in a row
  since: number
  failedAt?: number        // the latest failure, while `since` is the first one in a row
  okAt?: number
}

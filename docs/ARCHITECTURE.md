# Как устроен baton

Node 24, TypeScript без сборки (`node src/cli.ts`), ноль runtime-зависимостей: `node:http`, `fetch`, `node:sqlite`, `node:child_process`. Только стираемый синтаксис TS (без enum и parameter properties), импорты с расширением `.ts`. Контракт типов: `src/types.ts`.

Команды агентов описаны в `docs/FACTORY.md`. Один процесс-демон на 127.0.0.1 делает четыре вещи:

1. **Шлюз**: OpenAI Chat Completions, OpenAI Responses и Anthropic Messages на одном порту. Модель = имя цепочки (`best`) или `provider/model`. Отказ апстрима до первого токена: клиент ничего не замечает. Обрыв посередине: следующая модель дописывает с места обрыва. Вызов инструмента уходит клиенту только целиком.
2. **Диспетчер**: задача выполняется «этапами» (leg). Этап = один запуск официального CLI (`claude -p`, `codex exec`, `opencode run`, любая команда). При лимите, ошибке входа, падении, зависании диспетчер берёт следующего агента и передаёт ему журнал.
3. **Команды проектов**: порядок шагов (план, правки, проверка, ревью) выводится из базы чистой функцией, каждый шаг это обычная задача с эстафетой.
4. **Отчёт** в Telegram-хаб.

Подписки (Claude, ChatGPT, Copilot) используются только через их собственные CLI. Шлюз не вынимает и не подменяет чужие OAuth-токены: в него ходят только API-ключи.

## Registry

`src/registry.ts` stores versioned records, event receipts, provider bindings and policy in the daemon database. `src/context.ts` ranks multilingual data for MCP and crew prompts. `src/monitor.ts` coalesces metadata and checks fixed provider endpoints. `src/adapters.ts` validates remote identities. `src/vault.ts` holds the local credential CLI. See [Registry](REGISTRY.md).

## Данные

- `~/.config/baton/config.json`: конфиг (JSONC), `0600`. Ключей внутри нет, только ссылки.
- `~/.config/baton/config.json.good`: последняя исправная версия, с ней стартует процесс, если `config.json` испорчен. `config.json.bak`: копия с комментариями владельца перед записью через CLI/API.
- `~/.config/baton/token`: токен локального API, `0600`, создаётся сам.
- `~/.config/baton/keys/<provider>`: ключи, добавленные через CLI/API, `0600`.
- `~/.config/baton/managed`: папки с командами, по одной на строку. Пишет демон, читает страж.
- `~/.config/baton/guard.sh`: установленная копия `bin/guard`; `guard/<сессия>`: что владелец разрешил агенту до своего следующего сообщения.
- `~/.local/share/baton/baton.db`: sqlite: health, usage, события, задачи, этапы, журнал, связи, места на графе, источники и что они уже взяли, а также компактная память прошлых задач (`memories`), которая остаётся после очистки их полных строк.
- `~/.local/share/baton/ratings.json`: оценки и цены моделей из открытого каталога, `0600`, обновляется раз в день.
- `BATON_HOME` переносит всё в одну папку (`$BATON_HOME/config.json`, `token`, `keys/`, `baton.db`): нужно тестам.

## Модули и их экспорт

### src/paths.ts
`paths(): { config, token, keys, db, data, log }` (учитывает `BATON_HOME` при каждом вызове).

### src/secrets.ts
`resolveSecret(ref: string): string | undefined`. Ссылки: `env:NAME`, `file:/abs/or/~`, `opencode:<provider>` (читает `~/.config/opencode/opencode.json`: `providers.<id>.settings.apiKey` или `provider.<id>.options.apiKey`; пока файл не читается, действует последняя прочитанная версия), `keychain:<service>` (`security find-generic-password -s … -w`). `mcp:<сервер>/<ПЕРЕМЕННАЯ>`: то, что настройки opencode дают MCP-серверу в `environment`. Keychain кешируется на 30 с. Всё без известного префикса считается ошибкой: `Error('unknown secret reference')` без вывода значения.
`redact(text: string): string` вырезает все известные секреты и похожее на ключи (`sk-…`, `Bearer …`, `eyJ…`, `ghp_…`). `rememberSecrets(config)` заранее читает все ключи конфига, чтобы вырезались и те, которыми ещё не пользовались.
`foundTrackers()`: каждая Jira из настроек opencode (`JIRA_URL` вместе с `JIRA_PERSONAL_TOKEN`) со ссылкой на ключ, без самого ключа. `withoutTrackerKeys(env)`: окружение агентов и проверок без ключей трекеров, как бы ни звалась переменная.

### src/jira.ts
Читает свою Jira (Server, Data Center), только GET: `/rest/api/2/myself`, `search`, `issue/КЛЮЧ`, `project`, `user/search`. Записи нет совсем. Адрес и ключ в `Config.trackers[id] = { type: 'jira', url, token: ссылка, name? }`, адрес только https (или этот же Мак).
`find(tracker, { assignee?, project?, label?, filter? }): Promise<Ticket[]>`: до 50 открытых тикетов одного человека, без `assignee` владельца ключа. `person(tracker, слова): Promise<{ login, name }>`: кого назвал владелец, по логину, целому имени или его части, если она одна такая. `one(tracker, key, assignee?): Promise<Ticket>`: названный тикет, метка не нужна, остальное так же. `projects(tracker): Promise<{ key, name }[]>`. `queryOf({ assignee?, project?, label?, filter? }): string`: готовый JQL или отказ, им же проверяется фильтр до сохранения.
`Ticket = { key, url, title, text, version, project, described }`: текст это описание, последние 5 комментариев без имён и число вложений; невидимые знаки вырезаны. `version` меняется только вместе с названием или текстом. `described: false`: описания нет.
Свой фильтр может только сузить: скобки и кавычки проверяются до запроса, `ORDER BY` в конце берётся как порядок, а ответ код сверяет сам (исполнитель, проект, метка, не закрыт).
Ошибки `JiraError { kind, message, retryAt? }`: `key` ключ не принят, `network` нет ответа, `busy` спрашивать реже (`retryAt`), `filter`, `address` отвечает не Jira или перенаправляет, `ticket` нет такого или брать нельзя, `person` такого человека нет или их несколько. Слова готовы для владельца.

### src/config.ts
`loadConfig(): Config` (умолчания, проверка, понятные ошибки с путём до поля), `getConfig(): Config` (кеш, перечитывает по mtime; битый файл не роняет демон: остаётся прежний конфиг, а после перезапуска `config.json.good`, ошибка в `configError()`), `watchConfig(listener)` (каждый новый конфиг), `updateConfig(fn: (raw: any) => void): Config` (атомарная запись через rename, 0600, комментарии JSONC при записи теряются, поэтому рядом остаётся `config.json.bak`), `configError(): string | undefined`, `parseJsonc(text): unknown`, `projectFor(config, dir): ProjectConfig & { path?: string }` (вложенная запись дополняет родительские и меняет только свои поля), `accountOf(id, agent): string` (чьи лимиты тратит агент; своя команда без `account` ни с кем их не делит), `candidates(config, model: string, allow?: string[]): Candidate[]` (имя цепочки, `provider/model` или просто ключ модели; выключенные и неразрешённые пропускаются; прямое `provider/model` после самой модели добавляет defaultChain как запас без повторов).

### src/classify.ts
`classifyHttp(status: number, body: string, headers: Headers | Record<string,string>, now?: number): Failure`
`classifyText(message: string, hint?: { status?: number, type?: string, retryAfterMs?: number }, now?: number): Failure` (сообщения CLI-агентов)
`classifyError(error: unknown): Failure` (сеть, таймауты, AbortError)
404 без внятного текста значит, что прокси временно не нашёл сервис (`overloaded`), а не что модели нет.
Время сброса берётся из `retry-after`, `x-ratelimit-reset*`, `anthropic-ratelimit-*-reset`, поля тела `resets_at`/`resets_in_seconds`/`retryAfterMs` и текста («resets 3pm», «try again in 2h 15m», «resets at 1766600000»).

### src/store.ts
`openStore(file?: string, keepDays?: number): Store`, класс `Store` с синхронными методами (WAL, `busy_timeout`):
health: `health(): HealthRow[]`, `getHealth(key)`, `putHealth(row)`, `clearHealth(key)`;
usage: `addUsage({ at, source: 'gateway'|'agent', provider, model, input, output, cached, cost, ok })`, `usageSince(at): { provider, model, input, output, requests, errors, cost }[]`;
events: `addEvent({ at, kind, text, task?, data? })`, `events(limit, afterId?)` (виды: `switch`, `down`, `up`, `task`, `limit`, `error`);
limits: `putLimits(account, windows)`, `limits(): { account, windows, at }[]`;
tasks: `createTask(task)`, `getTask(id)`, `updateTask(id, patch)`, `listTasks({ state?, limit?, top?, looks?, crew? })`;
legs: `startLeg({ task, agent, startedAt }): number`, `updateLeg(id, patch)`, `legs(task): Leg[]`;
journal: `addJournal(taskId, entry)`, `journal(taskId, limit?): JournalEntry[]` (последние, в порядке времени).
память и история: `prune(keepDays = 30, now = Date.now())` превращает старые законченные задачи в компактную память команды (`memories`) и удаляет их полное дерево и строки, чистит старые `usage`, `events`, `news` и завершённые `tickets`, но никогда не трогает незаконченное, ждущее владельца и ждущие новости; `keptDeeds(crew?)`, `keptDeed(id)`, `keptTask(id)`, `setForget(id, on)` работают с сохранённой памятью; подробнее в `docs/FACTORY.md`, «Хранение истории»;
помощники и мысли: `putHelper(task, leg, helper)`, `helpers(task)`, `loseHelpers(at?)`, `addTrace(row)`, `talk(tasks, limit, before?)` (`docs/LIVE.md`).
События ещё и рассылаются: `store.on('event', cb)`, `store.on('journal', cb)`, `store.on('task', cb)` (EventEmitter).

### src/health.ts
`class Health { constructor(store, now?: () => number) }`
`available(keys: string[]): boolean`, `until(keys: string[]): number | undefined` (самый поздний срок среди недоступных), `fail(key, failure): HealthRow`, `ok(key)`, `heal(key?)`, `rows()`, `down(keys): HealthRow | undefined`, `checked(provider, checks)`.
`isDown(row, now)` это единственный ответ на вопрос «не работает»: им пользуются граф, `baton models`, `baton status` и подбор. Пауза проходит со временем, а «кончились деньги» и «ключ не подошёл» держатся до удачного запроса, проверки или «снять паузу» (кроме срока, который назвал сам сервис). `available` мягче: когда пауза вышла, запрос из цепочки может попробовать ещё раз.
Проверки (`doctor`, `provider test`, `connect`, `agent test`) пишут сюда же через `checked` и `Runner.failed`. Отказ всему сервису верен, только если его не опровергла другая модель: перед таким выводом спрашивается ещё одна. Перегрузка и обрыв дают обычную паузу в секунды.
Сроки, если сервис не назвал свой: rate 20 с ×2 до 5 мин; overloaded/network/timeout 15 с ×2 до 10 мин; quota 15 мин ×2 до 3 ч; billing 1 ч ×2 до 12 ч; auth 30 мин ×2 до 6 ч; model 12 ч; crash 1 мин ×2 до 30 мин; unknown 1 мин ×2 до 30 мин; context и request не охлаждают ничего. Названный сервисом срок ограничен 32 днями и берётся как есть (+2 с). Истёкший срок = доступен (полуоткрытое состояние), строка остаётся `down` до успеха. `failedAt`: последний отказ, поэтому успех запроса, начатого раньше него, паузу не снимает.

### src/gateway/upstream.ts
`callUpstream(candidate, request, signal): AsyncGenerator<ChatEvent>`; бросает `GatewayError`. Внутри `openai.ts` и `anthropic.ts`. Всегда стрим. Таймеры первого байта и тишины; пинги без данных продлевают ожидание не больше чем до 5 минут. Инструменты копятся и отдаются целиком. `finish` обязателен: поток без него = `network`. Если сервис отказал из-за одной возможности (картинки, `json_schema`, `effort`), запрос один раз повторяется без неё. Ключ, который не удалось прочитать, ставит провайдера на паузу на 12 с, а не на полчаса.

### src/gateway/engine.ts
`class Engine { constructor(store, health) }`
`run(request, { signal, policy?, project? }): AsyncGenerator<ChatEvent & { via?: Candidate }>`: перебор кандидатов, продолжение после обрыва, учёт usage, события `switch`. Все заняты и ближайший срок ≤ 45 с: ждёт и пробует снова; иначе бросает `GatewayError` с самым полезным отказом и `resetAt`. Если живая модель ответила, что разговор не помещается, клиент получает именно это и сжимает историю. Пустой ответ перепроверяется. Клиенту сообщается расход последней попытки, в базу пишутся все.

### src/gateway/chat.ts, responses.ts, messages.ts
Каждый: `parse(body): { request: ChatRequest, stream: boolean, meta? }` и `respond(res, events, { model, stream, meta })`. `meta` нужен Responses: по нему custom- и MCP-инструменты Codex возвращаются в его форме. Протоколы OpenAI Chat, OpenAI Responses, Anthropic Messages. Пока нет данных, раз в 10 с уходит SSE-комментарий (для Messages `event: ping`).

### src/agents/*.ts
`drivers: Record<AgentType, AgentDriver>` в `src/agents/index.ts`; `src/agents/process.ts`: запуск группы процессов, построчный stdout, хвост stderr, убийство агента вместе с командами, которые он запустил в других группах (SIGTERM, через 5 с SIGKILL). Причина падения ищется в stderr и в обычном тексте stdout, а не в JSON-событиях: там чужие файлы и вывод команд. `quiet` у драйвера (opencode): инструмент виден только после завершения, поэтому молчание терпят вчетверо дольше. `src/agents/sessions.ts`: `latestSession(source: 'claude'|'codex'|'opencode', dir, id?): { id, entries: JournalEntry[], prompt: string } | undefined`: чужая интерактивная сессия как журнал.

### src/handoff.ts
`buildPrompt({ task, legs, journal, git, agent, resume, budget }): string`: задача, кто работал и почему остановился, что сделано, команды, изменённые файлы, что дальше. `budget` ограничивает только журнал: задача и сообщения владельца не обрезаются. `verdict(text): 'done'|'continue'|'blocked'|undefined` по последней строке `BATON: DONE | CONTINUE | BLOCKED <причина>`.

### src/git.ts
`snapshot(dir, ref, message): Promise<string|undefined>`: коммит рабочего дерева через временный индекс в `refs/baton/<task>/<n>`; ветку, индекс и файлы не трогает. Работает и в репозитории без коммитов. Неотслеживаемые файлы с секретами (`.env`, `*.pem`, `credentials` и подобные) пропускает. `workRoot(dir)`: корень репозитория или сама папка. `summary(dir, since?): Promise<{ status, stat, diff }|undefined>`, `addWorktree(project, id, from?): Promise<string>`, `removeWorktree`. `carry(dir, from, to, now)`: повторяет в папке то, что случилось между двумя снимками, целиком или никак; так работают и приёмка, и отмена. Не записалось: всё возвращается как было. `renew`: работа копии на новом состоянии папки. `commitBranch`: один коммит в новой ветке. `obstacle`: почему снимок не выходит. `unseen`, `taken`, `bring`: что лежит мимо снимков, для чего в папке занято место, перенести остальное. `lacking`: почему копия вышла бы неполной. `fileDiffs`: разница для чтения.
`carry(dir, from, to, now, before?)` кладёт изменения в папку целиком или никак, `mend(dir, now, goal)` возвращает её как было, если запись оборвали.

### src/runner.ts
`class Runner { constructor(store, health, options?) }`: `submit({ dir, prompt, team?, first?, check?, worktree?, seed? }): Task`, `stop(id)`, `resume(id)`, `switch(id, agent?)`, `say(id, text)`, `heal(key?)`, `start()`, `close()`.

- Задачи с общим `workRoot` идут по очереди. Независимые части одной задачи команды идут одновременно, каждая в своей копии: «Части одновременно» в `docs/FACTORY.md`.
- `switch` задачи, над которой работают несколько, бросает `Several`: нужен id шага. API отвечает на это 400.
- `BLOCKED` одного агента передаёт задачу следующему, останавливает только ответ всех.
- Без снимков (папка не в git) `CONTINUE` принимается на слово, предел: `maxLegs`.
- `CONTINUE` несколько раз подряд без изменений в файлах: `stopped`, а не `done`.
- Если исправного конфига не было ни разу, задачи ждут, пока его починят.

### src/server.ts
`startServer(...)`: HTTP: `/v1/*` и `/api/*`. `docs/API.md` описывает всё. `allow` проекта применяется по заголовку `x-baton-task` (ставит opencode из `BATON_TASK`) или `x-baton-project` (ставит `baton claude`); без них ограничений нет.

### src/office.ts, marshal.ts, flow.ts, outbox.ts, reach.ts, digest.ts, clock.ts, services.ts, caller.ts, think.ts, trust.ts, ready.ts, passes.ts, web/marshal*.ts
Маршал и всё вокруг команд, см. [MARSHAL.md](MARSHAL.md). `Office` собирает части и отвечает на свои маршруты (`OFFICE_ROUTES`, только для страницы). Данные лежат в `docs` (`store.doc`, `putDoc`): одна строка на процесс, работу, связь, письмо, слово. Обращения к ИИ вне задач идут через `think()`: без инструментов, по тем же запретам проекта.

### src/hub.ts
Раз в 5–20 с шлёт снимок (до 48 КБ, без ключей и кода) и получает команды: `stop`, `resume`, `switch`, `heal`. Произвольного текста оттуда не принимает, законченную задачу заново не запускает.

### src/live.ts, src/course.ts, src/talk.ts, src/skills.ts, src/words.ts
Живой экран и умения: `docs/LIVE.md`.

### src/policy.ts, src/roles.ts, src/limits.ts, src/settings.ts, src/crew.ts, src/facts.ts, src/graph.ts, src/ui.ts, web/
Правила в `docs/FACTORY.md`, здесь только экспорт.

- `policyOf(config, { project?, crew?, task?, linked? }): Policy`: все запреты места вместе, без места только общие. `agentAllowed`, `modelAllowed`, `modelForbidden`, `describe`, `resolveSelectors` (слова владельца в точные запреты). `candidates(config, model, policy?)` без `policy` применяет общие запреты.
- `limitsOf(config, crew?)`: пределы команды с учётом общих. `keepDaysOf(config)` в `src/limits.ts`: сколько дней хранить историю (обычное значение 30, границы в `RANGE.keepDays`). `settingsOf`, `setCommon`, `setCrew` в `src/settings.ts`: настройки для страницы и MCP и их запись; `keepDays` — общая настройка. `pastDeeds(store, crew)` в `src/memory.ts`: прошлые задачи команды из полной базы и из сохранённой памяти.
- `nextStep(root, steps, journal, limits)`: что делать дальше, только из базы. `brief` и `voices(limits)`: что говорится агентам. `criteriaOf(steps)`: критерии с отметками. `changesOf` в `src/facts.ts`: сколько файлов изменила задача, какие тесты, какая команда проверки и какие её файлы стали другими. `forOwner` в `handoff.ts`: одна строка ответа для владельца.
- `src/sources.ts`: `Sources` берёт задачи по расписанию, из Jira и у агента, который следит (`Task.mode: 'look'`, шаг `look`, ответ читает `readFound` в `src/crew.ts`); `check(id, номер?)` прямо сейчас; `due`, `nextAt`, `pick` чистые, часы в них передаются. `Runner.create` ставит задачу без запуска, чтобы записать её вместе с отметкой источника.
- `src/trackers.ts`: `connectTracker`, `removeTracker`, `trackerViews`; `companyOf(config, source)`: сервер рабочей Jira, если она не на этом Маке. Он же в `Task.tracker` у задачи и всех её шагов, по нему `policyOf` и `src/work.ts` закрывают задачу.
- `Task.asks` (`start`, `answer`) это чего задача ждёт от владельца. `unbegun(task)` в `src/accept.ts`: её ещё не брали или не взяли, команда ею не занята.
- `reportOf(task, steps)` в `src/report.ts`: отчёт до шести строк. `flawless(root, steps)` в `src/crew.ts`: доказано всё, можно принять без владельца; `Task.accepts` значит, что приёмка вот-вот пройдёт сама, `Task.refused`, почему не вышла.
- `awaits(task)` в `src/accept.ts`: работа лежит в отдельной копии и ждёт владельца. `makeCopy`, `handover`: сделать копию и показать, что в ней вышло.
- `Store`: `steps(root)`, `atomic(fn)`, `links`, `addLink`, `noteLink`, `linkedTo(crew)`, `areas`, `putArea`, `removeArea`, событие `leg`. `Runner`: `undo(id)`, `accept(id, agreed?)`, `reject(id)`, `handover(id)`, `changes(id)`.
- `buildGraph(config, store, health)`: снимок для страницы и хаба, ничего не помнит. `PageAccess`: одноразовый код в памяти, подписанный токен страницы.
- `ownFolder`, `placeOf`, `newFolder`, `askFolder`, `showFolder`, `Clones` в `src/places.ts`: папки, которые владелец называет на странице, и программы macOS с git для них. `foundProjects` в `src/found.ts`: какие проекты есть на этом Маке. `Deps.mac` подменяет окно и Finder в тестах.
- `web/graph.ts` рисует граф и в браузере, и в Telegram. `scripts/hub-graph.ts` кладёт её копию в хаб.

### src/ratings.ts, src/choice.ts, src/ais.ts, src/agents/plans.ts
Правила в `docs/FACTORY.md`, «Подбор ИИ».

- `readRatings()`, `refresh(get?)`, `keepRatings()`: файл оценок и его обновление; создаёт хранителя только `start()` службы, поэтому тесты в сеть не ходят. `nameOf(model)`: имя без сервиса, `knownAs(ratings, model)`: как она названа в каталоге.
- `offersOf(config, team, facts)`: из кого выбирать. `order(offers, knob, need)`: годные по порядку замены и остальные. `freeOf(offers, need)`: бесплатные, которые идут перед ними. `needOf(step, root, steps, …)`: что нужно части и кто с ней не справился. `spent`, `costOf`: сколько стоило и сколько обычно стоит.
- `describeAis`, `describeWho`: тот же ответ словами для агента. `planModels(config)`: модели подписок (`codex debug models`, для Claude новейшие opus, sonnet и haiku из каталога).
- `modelNamed(config, ratings, reference)`: какая модель стоит за словом из журнала.
- `aiOf(config, id, policy?)` в `src/config.ts`: агент, модель подписки или модель за шлюзом по одной строке.

### src/connect.ts
`findApi({ url, key, type? })`: адрес API и протокол по любой ссылке сервиса. Ключ уходит только на сайт владельца ссылки. `freeModels(list)`: что в списке сервиса ничего не стоит и годится агенту; `undefined`, если цен там нет.

### src/through.ts, src/agents/login.ts, src/logins.ts
`throughOf(config, facts)`: что показать владельцу, `factsOf(fresh?)`: ответы самого opencode, `probe(model)`: один короткий запрос, `put(raw, …)`: запись агента. `login?(config)` у драйвера: `in`, `out`, `missing`, `copied` или `unknown`, без запроса к модели. `Logins` спрашивает их по времени и пишет `login:имя` в здоровье.

### src/client.ts
`request`, `api`: как CLI и MCP говорят с демоном. Модуль не тянет за собой сервер.

### src/mcp.ts
`serveMcp()`: MCP по stdio, JSON-RPC по строкам, без зависимостей. Только переводит вызовы в `/api` и объясняет агенту, что делать дальше. Долгую работу держит демон: `baton_result` ждёт не больше 45 с. Команду по папке, в том числе вложенной, находит в конфиге.

### src/guard.ts, bin/guard, src/setup/opencode-plugin.js
Страж внешних агентов. Хук зовёт `guard.sh`: он за несколько миллисекунд сверяет папки вызова с `managed` и без совпадения выходит с 0. Node запускается только при совпадении и на сообщениях владельца: разрешение можно дать из любой папки.

- Решает папка, которую вызов изменит, а не название программы: `Edit` вне проекта можно, а `Write` в проект из другой папки нельзя. Ссылки, регистр букв и формы Unicode приводятся к одному виду.
- Shell: разбирается на простые команды, разрешены только читающие. Подстановки, перенаправления в файл и фоновый запуск не разбираются, а запрещаются. Читающие команды нужны: у Codex и новых Claude Code другого чтения нет.
- Остальные инструменты разрешены, если в имени нет изменения или путь не в проекте. Поэтому `ToolSearch`, `Skill`, `AskUserQuestion` и новые инструменты клиентов не запирают агента.
- «Сделай сам» и просьба о коммите ищутся в первой и последней строке сообщения, без вставок, кода и цитат. Разрешение привязано к сессии и снимается следующим сообщением владельца. Отчёты фоновых агентов целиком обёрнуты в теги и за сообщение не считаются.
- Ответ содержит только `hookSpecificOutput`: на лишнее поле Codex отвечает ошибкой хука и пропускает вызов.
- Если Node или репозиторий пропали, закрыта только управляемая папка (код 2 с объяснением). Нет самого `guard.sh`: пропускается всё. После переноса репозитория его чинит `baton setup agents`.
- `onFailure: "block"` стоит только на хуках перед действием. Текст команды хука не меняется: Codex просит одобрить каждый новый.
- opencode: плагин зовёт тот же `guard.sh`. Слова, которыми агент запускает субагента, за слова владельца не считаются.

### src/cli.ts, bin/baton, src/setup/*.ts
Команды и подключение к opencode, Claude Code, Codex, launchd. `setup/agents.ts`: MCP, скилл и страж сразу в трёх клиентах. `~/.claude.json` меняет сам `claude mcp`, потому что туда пишут все открытые сессии; из `config.toml` Codex вырезается только таблица `mcp_servers.baton`. Страж ставится после инструментов: без них он только мешал бы. В plist пишется `<homebrew>/opt/node/bin/node`, а не папка версии в Cellar, которую Homebrew удаляет при обновлении.

### src/setup/install.ts
Установка, обновление и удаление. Агент клонирует репозиторий куда угодно, а служба работает из своей копии `~/.local/share/baton/app` (`BATON_HOME/app`): она клонируется с диска, сеть не нужна, `origin` берётся от исходного клона без токена в адресе.

- На Маке один baton. Где он стоит, говорит plist службы, потом ссылка `~/.local/bin/baton`. Если нашёлся, `install` из другого клона только обновляет его и запускает его же `install`.
- `pull`: только `merge --ff-only`, только без местных правок и своих коммитов, только когда нет задач в работе. К GitHub ходит через вход `gh`, пароля никогда не ждёт.
- Настройки заполняются, только если пусты: провайдеры из opencode, агенты из тех программ, которые сами сказали, что в них вошли.
- Имя службы зависит от `HOME` и `BATON_HOME`: проба в другой папке не остановит службу владельца. Простое имя `com.baton.daemon` только у его настоящего дома.

### src/tools.ts
Инструменты MCP как команды: `baton submit` это `baton_submit`. Нужны агенту, который был открыт до установки. Параметры берутся из схемы инструмента, поэтому новый инструмент надо только добавить в список `TOOL` в `cli.ts` и в `BATON` стража; тест напомнит.

## Проверка

`npm test` (node:test, фальшивые апстримы и CLI, `BATON_HOME` во временной папке, без сети), `npm run typecheck`.

### Внешние запуски

`src/observers.ts` объединяет независимые локальные источники по запросу `GET /api/external`. SQLite OpenCode читает `src/external.ts`. Для одной машины ключом служит пара из источника и ID. `web/outside.ts` строит дерево отдельно по каждой машине, оставляет всю ветку при поиске и останавливает запросы после закрытия. Наблюдение не создаёт задач, не отправляет переписку в MCP и не даёт прав на остановку внешнего процесса.

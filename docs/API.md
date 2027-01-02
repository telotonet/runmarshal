# API baton

The [Registry API](REGISTRY.md) adds `POST /api/registry` and the `baton_registry` and `baton_context` tools. Owner controls require a page session.

Только `127.0.0.1`, порт из конфига (по умолчанию 4141). Всем адресам, кроме `GET /healthz`, нужен токен: `Authorization: Bearer …` или `x-api-key`. Запросы с чужим `Host` или с `Origin` чужого сайта отклоняются. Тело до 64 МБ. Ошибки: `{"error":{"message":"…"}}`.

```sh
B=http://127.0.0.1:4141
H="Authorization: Bearer $(cat ~/.config/baton/token)"
```

## Поручения и диаграммы

Откройте страницу командой `baton open`. Для своей интеграции запросите одноразовую ссылку через `POST /api/ui` с пустым телом.

Вход хранится в браузере семь дней, поэтому страницу можно открывать просто по адресу. Когда он кончится, на странице есть кнопка «Войти»: `POST /ui/open` открывает новую ссылку в браузере владельца. Токен для этого не нужен, но запрос принимается только с самой страницы, и сама ссылка в ответе не приходит.

| MCP | CLI | HTTP |
|---|---|---|
| `baton_order` | `baton order -C . --who lead 'По будням в 9 проверяй сборку'` | `POST /api/orders` с `{"crew":"site","who":"lead","text":"По будням в 9 проверяй сборку"}` |
| `baton_chart` | `baton chart -C . --chart '{"title":"Сборки","kind":"bar","rows":[{"label":"Успех","value":8}]}'` | `POST /api/charts` с полями диаграммы и `crew` на верхнем уровне |
| `baton_canvas` | `baton canvas -C . --title Релиз --text "Проверить оплату"` | `POST /api/canvas` с `{"crew":"site","title":"Релиз","text":"Проверить оплату"}` |
| `baton_mission` | `baton mission --crews site --crews api --budget 4 --goal "Сайт обновить, сервер проверить"` | `POST /api/missions` с `{"crews":["site","api"],"goal":"Сайт обновить, сервер проверить","budget":4}` |

Директор возвращает план `parts`. Для запуска передайте `run: true`, для запуска проверенного плана добавьте `parts` с полями `crew`, `task` и долями `budget` в долларах, если есть общий лимит. Одна команда получает обычную задачу, несколько получают общее дело. При недоступности подходящей Qwen действует локальный подбор. Бюджет ограничивает следующие шаги и запросы по известным расходам API. Уже отправленные запросы могут превысить его. Составление плана, подписки и запросы без цены в лимит исполнения не входят.

На холсте `GET /api/canvas?crew=site` возвращает агенту идентификаторы и время изменения. Пришлите `id` и `updatedAt` для обновления документа с проверкой версии. Для переноса передайте `id` объекта, например `crew:site`, и координаты `x`, `y`. Полный список с текстами и удаление через `DELETE /api/canvas/:id` доступны со страницы владельца.

В MCP передайте путь `project`, при необходимости имя команды `crew`, затем `text` и необязательное `who` либо объект `chart`. Роли — `lead`, `builder`, `reviewer`. Ответ на HTTP-поручение содержит `message` и, когда применимо, номер `task`, `source` или `chart`. При `clarify` действие не выполнено. Если есть `suggestion`, покажите формулировку владельцу для подтверждения. Поддерживаются статус, расписание, перенос, пауза, возобновление, уточнение «Передай команде…» и отдельная задача. Уточнения текущей работы могут прервать шаг и продолжить его с новыми указаниями.

Для `bar` и `line` допустимо до 40 строк с `label` и числом `value`. Для `flow` — до 16 блоков с `label` и массивом имён соседних блоков `to`. Для обновления передайте `id` и при необходимости предыдущий `updatedAt`. При конфликте сервер вернёт 409. Агент получает идентификаторы, названия и время обновления через `GET /api/charts?crew=site`. Полные данные и `DELETE /api/charts/:id` доступны со страницы владельца.

Исполнитель внутри задания без токена управления может опубликовать диаграмму для своей команды, когда владелец явно попросил её построить. Перед финальной строкой `BATON: DONE` он пишет `BATON: CHART` и объект диаграммы в одну строку. Этот канал не заменяет чужие диаграммы и отключён для тикетов.

## Шлюз

`model` — имя цепочки или `provider/model`. Общие запреты (`exclude`) действуют всегда. Список `allow` и запреты проекта, команды и задачи применяются, только если запрос называет проект одним из заголовков:

- `x-baton-project: <папка>`: его шлёт `baton claude`;
- `x-baton-task: <ID задачи>`: его шлёт opencode, запущенный самим baton. Он главнее первого, на неизвестный ID ответ 403, пустой не считается.

Без заголовков доступны все провайдеры, кроме запрещённых для всех. Так работают запущенные вручную `opencode` и `codex -p baton`.

```sh
curl $B/healthz
curl -H "$H" $B/v1/models
curl -H "$H" $B/v1/chat/completions -d '{"model":"best","messages":[{"role":"user","content":"привет"}]}'
curl -H "$H" $B/v1/responses -d '{"model":"best","input":"привет"}'
curl -H "$H" $B/v1/messages -d '{"model":"best","max_tokens":100,"messages":[{"role":"user","content":"привет"}]}'
curl -H "$H" $B/v1/messages/count_tokens -d '{"model":"best","messages":[{"role":"user","content":"привет"}]}'
```

`/v1/models` отдаёт сначала цепочки, потом модели, в форме, понятной клиентам OpenAI и Anthropic. `count_tokens` даёт оценку (около 4 символов на токен), а не точный счёт. С `x-baton-task` ответ 402 значит, что предел денег на задачу достигнут.

## Команды проектов

```sh
curl -H "$H" $B/api/crews -d '{"project":"/Users/me/code/app","exclude":["claude","codex","расцензуренные"],"check":"npm test"}'
curl -H "$H" -X PATCH $B/api/crews/ID -d '{"duty":"отвечает за сайт"}'      # пустая строка или null убирает поле
curl -H "$H" -X PATCH $B/api/crews/ID -d '{"rules":["папку legacy не трогать","отвечай по-русски"]}'   # до 20 правил, каждое до 300 знаков; null или [] убирает все
curl -H "$H" -X PATCH $B/api/crews/ID -d '{"knowledge":[{"name":"Документы","where":"/Users/me/project/docs","when":"описание API"},{"name":"Регламент","where":"~/work/reglament.md"},{"name":"API","where":"https://example.com/api"}]}'   # до 20 материалов {name, where, when?}; отказ для ключевых файлов и закрытых проектов
curl -H "$H" "$B/api/settings?crew=ID"                                    # settings.crew.rules и settings.crew.knowledge, у папок folder: true, у отсутствующих путей missing: true, у запрещённых forbidden: причина
curl -H "$H" -X PATCH $B/api/crews/ID -d '{"limits":{"fixes":0,"review":"always"},"roles":{"reviewer":{"agents":["codex"]}}}'
curl -H "$H" -X PATCH $B/api/crews/ID -d '{"copy":"folder","prepare":"npm ci"}'   # работать в отдельной копии до приёмки; branch: сохранять веткой
curl -H "$H" "$B/api/settings?crew=ID"                                    # без crew: общие для всех команд
curl -H "$H" -X PATCH $B/api/crews/ID -d '{"limits":{"parallel":1}}'   # части одной задачи по очереди; обычно до 3 сразу
curl -H "$H" -X POST $B/api/crews/ID/roles -d '{"title":"Тестировщик","duty":"пишет тесты","after":true}'   # своя роль; looks: только смотрит, after: после каждой работы. Ключ роли в ответе
curl -H "$H" -X PATCH $B/api/crews/ID -d '{"roles":{"КЛЮЧ":null}}'   # убрать её
curl -H "$H" -X PATCH $B/api/settings -d '{"maxParallel":5,"reserve":10,"keepDays":30,"limits":{"fixes":3}}'   # keepDays: сколько дней хранить прошлые задачи и журналы, 1–3650, только для всех
curl -H "$H" -X PUT $B/api/crews/ID/exclude -d '{"add":["gpt"],"remove":["claude"]}'
curl -H "$H" -X PUT $B/api/exclude -d '{"add":["подписки"]}'                # запрет для всех
curl -H "$H" -X DELETE $B/api/crews/ID                                     # 409, пока есть незаконченная задача
curl -H "$H" "$B/api/ais?crew=ID"                                         # кто что сделал бы и почему, оценки и цены; до команды ?project=ПУТЬ
curl -H "$H" -X PATCH $B/api/crews/ID -d '{"limits":{"choice":"save","money":2}}'   # off, save, wise, best; не дороже 2 долларов за задачу; "freeFirst":true: сначала бесплатные
curl -H "$H" $B/api/links -d '{"from":"back","to":"front","note":"формат ответа"}'   # "both":false: только front знает о back
curl -H "$H" -X DELETE $B/api/links/ID
curl -H "$H" -X PATCH $B/api/links/ID -d '{"note":"формат ответа и ошибки"}'     # пустая строка убирает заметку
curl -H "$H" -X PATCH $B/api/links/ID -d '{"talk":false}'                    # команды больше не пишут друг другу, true: снова; у взаимной связи обе записи
curl -H "$H" $B/api/areas -d '{"name":"Магазин целиком","crews":["back","front"]}' # обводка на графе; PATCH и DELETE по /api/areas/ID
curl -H "$H" $B/api/projects                                                 # папки с проектами на этом Маке, где команды ещё нет
curl -H "$H" $B/api/clones -d '{"url":"https://github.com/me/app","where":"~/code"}' # ход: GET /api/clones/ID, отмена: DELETE
curl -H "$H" $B/api/probe -d '{"ai":"codex"}'                                # один короткий запрос этому ИИ
```

`POST /api/crews`: поля `project`, `name`, `duty`, `exclude`, `check`, `only` (работают только эти ИИ). Если у папки уже есть команда с таким именем (или любая, когда имя не дано), обновляет её, а запреты добавляет к прежним. Ответ: `id`, `crew`, `created` и `message`, где простыми словами сказано, кто исключён и кто остался.

`PATCH` кладёт присланное поверх: чего нет в запросе, остаётся, `null` возвращает команде общее значение, а общему обычное. `keepDays` — только общая настройка (целое 1–3650, обычное 30): `PATCH /api/settings` сразу запускает очистку, `PATCH /api/crews/ID` с `keepDays` отказывает. Поля и границы в `docs/FACTORY.md`, разделы «Настройки» и «Хранение истории»; значение вне границ и незнакомое поле дают 400 с объяснением. Перезапуск не нужен. `rules` и `knowledge` у команды меняются так же: `null` или `[]` убирают список, отсутствие поля его не трогает. Проверяются границы (20 правил по 300 знаков; 20 материалов `{name, where, when?}`), формат `where` (полный путь, `~/…` или http/https) и запрет ключевых файлов и материалов из недоступных по правам проектов. Через MCP оба поля меняются `baton_settings` (описание в `docs/FACTORY.md`, «Правила и материалы команды»).

В `exclude`, `add` и `remove` можно писать словами («подписки», «расцензуренные», имя агента, сервиса или часть имени модели) или точно: `agent:`, `type:`, `provider:`, `model:`, `group:`. Непонятное слово: ответ 400 с подсказками.

`links`: команды в курсе друг друга, это две записи. Команда `to` получает то, чем `from` занята сейчас, и итоги её последних готовых задач. Ответ: связь `from` → `to` и `message`, где сказано, кто теперь о ком знает и какие запреты добавились. `DELETE` убирает одну запись, так что взаимную связь снимают два запроса. Новую команду baton сам связывает с другими командами того же проекта и говорит об этом в поле `mates` ответа `POST /api/crews`.

Задача для команды это обычный `POST /api/tasks` с папкой команды. Поле `crew` нужно, если у папки их несколько, `mode: "solo"` оставляет одного исполнителя и проверку, `exclude` добавляет запреты на одну задачу.

```sh
curl -H "$H" "$B/api/tasks/ID/result?wait=45"   # ждёт до 45 с: state, confirmed, note, answer, criteria, check, files, steps
curl -H "$H" $B/api/tasks/ID/work               # result, строки файлов и stops: кто что делал
curl -H "$H" $B/api/tasks/ID/handover           # работа в отдельной копии: что просили, что вышло, файлы со строками
curl -H "$H" -X POST $B/api/tasks/ID/accept     # принять: в папку или новой веткой; 409 с причиной, если ничего не тронуто
# что-то не сохранить (lost в handover): -d '{"agreed":["путь"]}' с путями, с потерей которых владелец согласен
curl -H "$H" -X POST $B/api/tasks/ID/reject     # отклонить, копия удаляется
curl -H "$H" -X POST $B/api/tasks/ID/undo       # файлы как до задачи; 409 с причиной, если не ложится чисто
```

## Источники задач

```sh
curl -H "$H" $B/api/sources -d '{"crew":"ID","task":"Проверь, не устарели ли зависимости","when":{"at":["09:00"],"days":[1,2,3,4,5]}}'
curl -H "$H" $B/api/sources/SOURCE               # форма SourceView: настройки, что сейчас, последние проверки
curl -H "$H" -X PATCH $B/api/sources/SOURCE -d '{"when":{"every":20,"from":"09:00","to":"18:00"},"perDay":5}'   # when заменяется целиком
curl -H "$H" -X POST $B/api/sources/SOURCE/check # посмотреть и взять сейчас; выключенный только скажет, что взял бы
curl -H "$H" -X POST $B/api/sources/SOURCE/skip  # не ждать прошлую задачу, которая не закончилась
curl -H "$H" -X DELETE $B/api/sources/SOURCE
curl -H "$H" -X PATCH $B/api/settings -d '{"sourcesPaused":true}'   # пауза всех сразу

# задачи человека из Jira сразу в работу; без assignee свои, без project все проекты
curl -H "$H" $B/api/sources -d '{"type":"jira","crew":"ID","who":"lead","assignee":"i.petrov","start":"now","when":{"every":5}}'
# следить за чем угодно: в срок агент смотрит сам, только читая
curl -H "$H" $B/api/sources -d '{"type":"watch","crew":"ID","who":"reviewer","task":"Смотри почту поддержки","when":{"every":60}}'
curl -H "$H" -X POST $B/api/sources/SOURCE/check -d '{"ticket":"DEMO-12"}'   # показать названный; ответ check: {task} или {why}
curl -H "$H" -X POST $B/api/tasks/ID/resume      # «Взять»; со словами: tasks/ID/say
curl -H "$H" -X POST $B/api/tasks/ID/reject      # «Не брать»
curl -H "$H" $B/api/trackers                     # {trackers, found}: что подключено и что нашлось в настройках opencode, без ключей
curl -H "$H" $B/api/trackers/jira/projects       # проекты, которые видит ключ
```

Поля: `name`, `enabled`, `crew`, `when`, `task`, `perDay`, `after` (`folder` или `branch`), `who` (`lead`, `builder`, `reviewer`: чьё это дело), `accept` (`owner` или `auto`), у `jira` и `watch` ещё `start` (`ask` или `now`), у Jira ещё `tracker`, `assignee`, `project`, `label`, `filter`. `null` убирает поле. `POST` и `PATCH` отвечают `message`: сколько старых задач подходит, что будет с найденным, сколько запусков ИИ в день. `POST /api/trackers` (`{"found":"имя"}` или `{"url","keychain"}`) и `DELETE /api/trackers/ID` доступны только странице. У задачи `asks`: `start` ждёт «Взять», `answer` ждёт ответа. Пока тикет не взят, его название и текст отдаются только странице. Подробнее в FACTORY.md, «Источники задач».

## Граф и страница

```sh
curl -H "$H" $B/api/graph                       # форма Graph в src/types.ts
curl -H "$H" -X POST $B/api/ui -d '{}'          # {url}: ссылка на страницу, работает один раз
```

Страница получает свой токен через `POST /ui/login`, он живёт неделю. Ему доступны граф, события, задачи, разговор задачи, умения, связи, запреты и настройки вместе с проверкой проекта, но не папка команды, провайдеры, агенты и команды их запуска.

В `task` графа лежат `course` (остановки задачи по порядку: `stops`, номер нынешней `at`, все нынешние `now`, если их несколько, `open`, пока нет плана) и `spent` (токены без прочитанных из кэша), у линии `last`: что передали в последний раз. Слова агентов (`voice`), их помощников (`helpers`) и имена умений получает только страница.

`baton pair ПОРТ` запрашивает обычную ссылку через `POST /api/ui` и подставляет локальный порт SSH-туннеля. Для разных портов браузер делает `POST /ui/login` с `X-Baton-Page: pair` и одноразовым `code` в JSON. В последующих запросах к `/api/` в этом заголовке передаётся токен страницы. Список маршрутов страницы тот же. Главный ключ через этот заголовок не принимается. Адрес назначения в интерфейсе ограничен `http://127.0.0.1` с портом 1024–65535.

Для одной команды страница может передать `first` в `POST /api/tasks`. Берётся `ai` из `GET /api/ais?crew=ID`. Если предложения больше нет, оно недоступно или сервис учится на запросах, ответ 409. Без `first` работает обычный подбор.

### Страница Маршала

Страница одна, `/ui`. Старый адрес `/ui/marshal` открывает её же. Следующее доступно только странице, главный ключ получит отказ: агент не должен нажимать кнопки владельца. Смысл всего описан в [MARSHAL.md](MARSHAL.md).

| Запрос | Что делает |
| --- | --- |
| `GET office` | всё для страницы сразу |
| `POST marshal {text}`, `DELETE marshal`, `PATCH marshal {ai}` | написать, начать заново, выбрать ИИ |
| `POST marshal/ID/press {index, yes}`, `POST marshal/ID/stop` | решить о предложенном деле, остановить ответ |
| `GET outside/ID`, `POST outside/ID {text}` | прочитать сессию, написать в неё |
| `POST pairs {a, b, note, live, every}`, `PATCH pairs/ID {live, every}`, `DELETE pairs/ID` | связь двух сессий; `every`: передавать итог каждого хода |
| `PATCH ride {on}` | отдавать новости сессиям Claude Code вместе с сообщением владельца: одна строка в его настройках Claude Code |
| `POST flows`, `DELETE flows/ID`, `POST flows/ID/begin {ticket или text}`, `POST flows/ID/look` | процессы |
| `POST runs/ID {word, text}` | `take`, `next`, `retry`, `stop`, `say`, `fix` |
| `POST out/ID {yes, text}`, `POST unclear/ID` | письмо на «да», сообщение без работы |
| `PATCH digest`, `POST digest` | чтение рабочего чата |
| `PATCH report {on, at, text}` | ежедневный рассказ Маршала |
| `POST secrets`, `DELETE secrets/ID`, `POST services`, `DELETE services/ID` | сейф и сервисы |

В `/api/events` страница получает `doc {kind, id}`, когда что-то из этого поменялось, и `word` вместе с ответом Маршала, пока он пишет.

## Состояние и события

```sh
curl -H "$H" $B/api/state            # tasks, agents, teams, chains, providers, health, limits, usage, events, warnings
curl -N -H "$H" $B/api/events        # SSE: event, journal, task, leg, graph; странице ещё live и talk; ?task=ID оставляет одну задачу
curl -H "$H" $B/api/heal -d '{"key":"provider:groq"}'   # без key снимает все паузы
```

Времена в `/api` — миллисекунды epoch.

## Провайдеры

```sh
# по любой ссылке сервиса: сам найдёт адрес API, протокол и модели, проверит их
curl -H "$H" $B/api/connect -d '{"url":"https://app.example.ai/settings","key":"…","chain":"best"}'
# только бесплатные, по ценам из списка сервиса
curl -H "$H" $B/api/connect -d '{"url":"https://app.example.ai","key":"…","free":true}'
curl -H "$H" $B/api/providers
# models можно не указывать: список берётся с {baseUrl}/models
curl -H "$H" $B/api/providers -d '{"id":"my","type":"openai","baseUrl":"https://llm.example.com/v1","key":"…"}'
curl -H "$H" $B/api/providers/groq/test -d '{}'          # {"model":"…"} проверяет эту модель, {"one":true} одну любую; итог сразу виден на графе и в подборе
curl -H "$H" -X DELETE $B/api/providers/groq
```

`connect` принимает ещё `type`, `models` (если сервис не даёт списка), `id`, `free`, `trains`, `tokensPerMinute` (см. `docs/FACTORY.md`). Рабочие модели встают в конец `chain`, без него в цепочки ничего не добавляется. Те, чей сервис учится на запросах, встают туда только вместе с `trains: true`. Ответ: `status` (`ok`, `bad_key`, `no_list`, `not_found`, с `free` ещё `no_prices` и `no_free`), `message` и `tests`. Ключ уходит только на сайт из ссылки.

`test` делает настоящий потоковый вызов инструмента на каждой модели (не больше 20 за раз) и возвращает время и причину отказа. С ответившей модели и её провайдера снимается пауза. `POST /api/providers` и удаление снимают паузы провайдера и всех его моделей.

Имя `hub` занято, имена не могут отличаться только регистром букв. Если меняется адрес, ключ нужно передать заново.

## Подписки и сервисы через opencode

```sh
curl -H "$H" $B/api/through                               # что есть в opencode; ?fresh=1 спросит заново
curl -H "$H" $B/api/through -d '{"service":"copilot"}'    # без model ответит, из чего выбрать, с оценками и ценами в marks
curl -H "$H" $B/api/through -d '{"service":"github-copilot","model":"gpt-6-luna"}'  # один короткий запрос, потом в очередь
curl -H "$H" $B/api/through -d '{"service":"openai","apart":true}'  # это другая подписка, лимит свой
curl -H "$H" $B/api/through -d '{"service":"openai","on":false}'
```

## Цепочки, агенты, команды

```sh
curl -H "$H" -X PUT $B/api/chains/best -d '{"items":["groq/МОДЕЛЬ"]}'    # пустой список удаляет
curl -H "$H" $B/api/agents -d '{"id":"opus","type":"claude","model":"opus"}'
curl -H "$H" -X DELETE $B/api/agents/opus
curl -H "$H" -X PUT $B/api/teams/default -d '{"agents":["opus","codex"]}'
```

Новый агент сам добавляется в команду по умолчанию.

## Задачи

```sh
curl -H "$H" $B/api/tasks -d '{"dir":"/Users/me/code/app","prompt":"почини тесты","check":"npm test"}'
curl -H "$H" "$B/api/tasks?state=running&limit=10"        # &crew=ID: только этой команды
curl -H "$H" $B/api/tasks/ID                              # task, legs, journal
curl -H "$H" "$B/api/tasks/ID/talk?limit=60&before=ВРЕМЯ"  # разговор: { rows, more? }, только для страницы
curl -H "$H" -X POST $B/api/tasks/ID/stop
curl -H "$H" -X POST $B/api/tasks/ID/resume
curl -H "$H" -X POST $B/api/tasks/ID/forget -d '{"on":true}'  # скрыть задачу из памяти команды; {"on":false} возвращает её; только для страницы, главный ключ получает 403
curl -H "$H" $B/api/tasks/ID/switch -d '{"agent":"codex"}'
curl -H "$H" $B/api/tasks/ID/say -d '{"text":"не трогай миграции"}'   # ID задачи: слышат все; ID шага: только он
curl -H "$H" $B/api/say -d '{"crews":["back","front"],"text":"поле теперь sum"}' # сразу нескольким командам, которые сейчас работают
```

Поля новой задачи: `dir`, `prompt`, `team`, `first` (с какого агента начать), `check` (строка), `worktree` (true или false), `seed` (журнал прежней сессии: список `{at, agent, kind, text}`). Для команды ещё `crew`, `mode`, `exclude`. При неверном поле ответ 400, и задача не создаётся. Шагов команды в `GET /api/tasks` нет, они в `result`.

`switch` на агента, который стоит на паузе, отвечает 409 с причиной и сроком, текущий агент продолжает работать.

`POST /api/tasks/ID/forget` принимает `{"on":true}` и ставит задаче `forget: true`, `{"on":false}` снимает флаг и возвращает задачу в память команды; ответ `{ ok: true, task }` с обновлённой задачей. Работает и после того, как полные строки старой задачи удалены очисткой по `keepDays`: меняется сохранённая запись памяти команды. Неверное или отсутствующее `on`: 400, неизвестная задача: 404. Маршрут только для страницы, главный ключ получает 403. Список прошлых задач команды для страницы: `GET /api/crews/ID/memory` → `{ deeds }`, где у скрытой задачи `hidden: true`; в списке видны и задачи, оставшиеся только в компактной памяти.

## Общая цель

Общее дело 2–4 команд: корень `mode: "goal"`, части — обычные задачи команд с `goal` и `agreed`. Форма данных и правила — в `docs/FACTORY.md`, раздел «Общая цель», и в `src/goal.ts`; `Graph.goals` отдаёт `GoalView` (`id`, `text`, `crews`, `state`, `line`, `agreement`, `parts`, `joint`, `accept`, `awaits`, `asks`, `round`, `at`).

```sh
curl -H "$H" -X POST $B/api/goals -d '{"crews":["front","back"],"goal":"Сайт должен показывать людей с сервера"}'
curl -H "$H" $B/api/tasks/ID                  # корень: mode "goal", crews, goalState; части видны как обычные задачи своих команд
curl -H "$H" "$B/api/tasks/ID/result?wait=45" # прогресс и итог корня
curl -H "$H" $B/api/tasks/ID/handover        # goal.parts: crew, crewName, project, to, branch, files, along, lost, unknown
curl -H "$H" -X POST $B/api/tasks/ID/say -d '{"text":"Поправь договорённость: сервер отдаёт GET /api/people"}'  # правка договорённости, не больше двух версий
curl -H "$H" -X POST $B/api/tasks/ID/accept -d '{"agreed":["PARTID:путь"]}'  # одна приёмка на все части; сначала проверка переноса без записи, потом перенос всех
curl -H "$H" -X POST $B/api/tasks/ID/reject # остановить все части, удалить их копии, папки проектов не менять
```

`POST /api/goals` и MCP-инструмент `baton_goal` принимают `{ "crews": ["id или имя команды", …], "goal": "просьба владельца" }`. Нужно от 2 до 4 различных существующих git-команд; 0, 1 и 5 команд, дубли, неизвестная команда, папка без git, две команды на одной папке, рабочий или закрытый проект отклоняются понятной русской ошибкой. Ключи `agreed` и пути в `Handover.goal.parts[].lost[].path` имеют вид `<partId>:<path>`. У корня `GET /api/tasks/ID/handover` отдаёт `goal.parts` с `crew`, `crewName`, `project`, `to`, `branch`, `files`, `along`, `lost`, `unknown`; у корня `GoalView` есть в `Graph.goals`. Корень не попадает в обычные `crews[].task`, `inbox`, `queued`, `attention` и `/api/board`.

## Свой провайдер

Подойдёт любой сервис с протоколом OpenAI Chat (`type: openai`, `baseUrl` с `/v1`) или Anthropic Messages (`type: anthropic`, `baseUrl` без `/v1`).

```sh
baton provider add my --url https://llm.example.com/v1
baton provider test my
baton chain best my/МОДЕЛЬ
```

Или в `~/.config/baton/config.json`. Ключ задаётся только ссылкой: `env:`, `file:`, `keychain:` или `opencode:`.

```jsonc
"providers": {
  "my": {
    "type": "openai",
    "baseUrl": "https://llm.example.com/v1",
    "key": "env:MY_LLM_KEY",
    "models": { "coder": { "id": "coder-large", "context": 128000, "output": 16000, "reasoningField": "reasoning_content" } }
  }
}
```

`images: true` говорит, что модель видит картинки, `false`: что вместо них нужно слать текст. `baton provider add` заполняет поле сам, если сервис это сообщает. Если поле не задано, картинки отправляются; когда сервис из-за них отказал, запрос один раз повторяется без них. `reasoningField` нужен моделям, которые требуют вернуть им их рассуждения (DeepSeek, Kimi): без него они могут отклонять запросы после первого вызова инструмента. Kimi и DeepSeek у Shisa проверены: им поле не нужно.

У провайдера есть `firstByteSeconds` и `idleSeconds` (по умолчанию 90): сколько ждать первый байт и сколько терпеть тишину. Больше 300 не действует. Служебные пинги без данных продлевают ожидание не больше чем до 5 минут.

Служба launchd не видит переменные вашего терминала, поэтому для неё надёжнее `file:` или `keychain:`.

## Свой агент

Агентом может быть любая команда. `{prompt}` и `{dir}` подставляются; без `{prompt}` задание приходит в stdin.

```sh
baton agent add mine --type command -- mytool --cwd {dir} --task {prompt}
baton agent test mine
baton team default opus mine
```

Чтобы задача считалась законченной, последняя строка ответа должна быть `BATON: DONE`, `BATON: CONTINUE` или `BATON: BLOCKED <причина>`. `account` объединяет агентов с общими лимитами: пауза одного действует на всех. Без него агенты `claude` и `codex` делят лимиты внутри своего типа, `opencode` внутри провайдера, а `openai` и `claude-agent` в opencode тратят лимиты Codex и Claude модели, а каждая своя команда сама по себе.

## Инструменты для агентов (MCP)

`baton mcp` это MCP-сервер на stdio, `baton setup agents` прописывает его сам. Инструменты: `baton_models`, `baton_start`, `baton_submit`, `baton_result`, `baton_status`, `baton_say`, `baton_stop`, `baton_undo`, `baton_accept`, `baton_exclude`, `baton_settings`, `baton_connect_provider`, `baton_link`, `baton_source`, `baton_open`, `baton_off`, `baton_goal`. `baton_goal { crews, goal }` создаёт общее дело нескольких команд — то же, что `POST /api/goals`; прогресс и итог смотрят через `baton_result` по id корня. Если демон не работает, они отвечают понятной фразой. Внутри шага команды (задан `BATON_TASK`) инструментов нет: шаг не может поставить новую задачу.

## Внешние сессии

`GET /api/external` требует авторизации. С токеном страницы возвращает `{ sessions, limited, issues }`. У каждой сессии есть `source`, `id` с префиксом источника, `parent`, `project` (только имя папки), `title`, `agent`, `model`, `updated` (мс Unix), `state`, иногда `tool` и `status` последнего инструмента. Названия могут содержать слова из задачи. Обрабатывайте их как недоверенный текст.

С основным токеном и через MCP `baton_status {"external":true}` доступны только счётчики по машине и список ошибок источников. В `sources` указано число сессий по каждому клиенту (`opencode`, `codex`, `claude`, `other`). `busy` означает занятость по отметкам источника, `stale` — занятость без обновлений более 10 минут, `idle` — ход завершился, `failed` — отмечена ошибка, `unknown` — нет отметки. `helpers` входит в эти числа. С параметром `project` MCP пропускает общую сводку.

OpenCode — локальная SQLite версии 2.7, таблицы session_v2, session_message и session_part. Читаются до 200 неархивных записей, занятые первыми. `limited` означает, что часть истории не попала в выборку. Родитель может остаться за её пределами. Сессии, известные по этапам Baton или заголовку вида «baton a2b3», и их потомки в выборке скрыты. Отсутствующие источники пропускаются. В `issues` попадают ошибки базы OpenCode и разбора снимков. Команд управления этим адресом нет.

Codex — до 100 последних неархивных записей из `state_5.sqlite`, связи из `thread_spawn_edges`, последний ход и тип инструмента из `thread_history_1.sqlite`. При несовместимой схеме читаются файлы `sessions/.../rollout-*.jsonl` в `CODEX_HOME` или `~/.codex`. Claude Code — до 100 последних журналов из `projects` в `CLAUDE_CONFIG_DIR` или `~/.claude`, включая `<session>/subagents/agent-*.jsonl`. Анализируются последние 64 КиБ каждого журнала. Если в них нет явного признака состояния, возможен статус «Нет данных». В Claude Code пользовательское сообщение или запрос инструмента считается признаком активности, `end_turn` завершает ход. Это оценка по журналу, у неё нет гарантии работающего процесса.

### Другие агенты

Из хука или адаптера публикуйте текущий список сессий одного клиента в `~/.local/share/baton/observers/<имя>.json` (при заданном `BATON_HOME` — в `$BATON_HOME/observers`). Пример для агента на Node.js:

```js
import { mkdirSync, writeFileSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const dir = join(process.env.BATON_HOME || join(homedir(), '.local/share/baton'), 'observers')
mkdirSync(dir, { recursive: true, mode: 0o700 })
const updated = Date.now()
const rows = [
  { id: 'build', project: 'shop', title: 'Сборка', state: 'busy', updated },
  { id: 'tests', parent: 'build', agent: 'tester', tool: 'test', state: 'busy', updated },
]
const tmp = join(dir, 'ci.' + process.pid + '.tmp')
writeFileSync(tmp, JSON.stringify(rows), { mode: 0o600 })
renameSync(tmp, join(dir, 'ci.json'))
```

Имя файла задаёт отдельное пространство идентификаторов. Имя без расширения — до 40 латинских букв, цифр, дефисов и подчёркиваний. Обязательны уникальный `id` (до 128 таких символов, также можно точку) и `updated` в миллисекундах Unix. При каждом изменении заменяйте снимок целиком, при завершении укажите `idle` или `failed`. Для удаления всех записей отправьте `[]`. До 20 файлов по 1 МиБ, суммарно до 100 записей. Не передавайте ключи и приватный текст в названиях.

# Обмен с Telegram-хабом

Мак сам ходит на хаб, входящих портов на Маке нет.

`POST {hub.url}/agents/push`, `Authorization: Bearer <AGENTS_TOKEN>`, `Content-Type: application/json`, тело до 48 КБ. Каждые 5 с, пока есть задачи в работе, иначе каждые 20 с.

```jsonc
{
  "v": 1,
  "at": 1766600000.0,            // секунды epoch, время Мака
  "host": "macbook",
  "tasks": [                     // до 20, свежие первыми, активные всегда в списке
    { "id": "t8k2", "title": "до 120 символов", "project": "game_0", "state": "running", "agent": "opus",
      "note": "", "created": 0, "updated": 0, "wake": null,
      "legs": [ { "agent": "opus", "start": 0, "end": null, "outcome": null, "why": "лимит 5 часов", "kind": "quota" } ],  // последние 12
      "last": "последняя фраза агента, до 240 символов" }
  ],
  "agents": [                    // в порядке команды по умолчанию
    { "id": "opus", "name": "Claude Opus", "type": "claude", "state": "ok|busy|down|off", "kind": "quota", "why": "…", "until": 0, "exact": true,
      "windows": [ { "name": "5h", "used": 0.42, "reset": 0 } ] }
  ],
  "chains": [
    { "id": "best", "default": true, "now": "subq/savant", "models": [
      { "id": "subq/savant", "provider": "SubQ", "name": "Savant 1.5", "state": "ok|down|off", "kind": "billing", "why": "…", "until": 0, "exact": false } ] }
  ],
  "usage": [ { "id": "subq", "name": "SubQ", "requests": 12, "errors": 1, "input": 0, "output": 0, "cost": 0.0 } ],  // с начала суток Мака
  "events": [ { "at": 0, "kind": "switch|down|up|task|limit|error", "text": "…", "task": "t8k2" } ]  // последние 40, свежие первыми
}
```

Ещё есть `graph` (форма `Graph` из `src/types.ts`, без общего `exclude` и без `agents` у команд): граф агентов. Если снимок больше 48 КБ, первыми из него уходят свободные ИИ, потом команды без работы; число ушедших команд лежит в `graph.more`. Обводки (`graph.areas`) идут туда же без ушедших команд, а обводка, в которой есть рабочий проект, не уходит вовсе. Поля графа берутся по спискам имён в `src/hub.ts`: новое поле сначала узнаёт хаб, потом его имя пишется в список. Слов, мыслей и помощников агентов в снимке нет. Причины `why` не длиннее 160 знаков. Шагов команд в `tasks` нет, их этапы лежат в задаче команды.

Все времена в секундах epoch, кроме `graph`: там миллисекунды. Незнакомое поле хаб отклоняет, поэтому сначала обновляют его, потом baton. Ответ: `{"ok":true,"commands":[{"id":7,"do":"stop|resume|switch|heal","task":"t8k2","agent":"codex","key":"provider:gpuai"}]}`.
Выполненные команды Мак подтверждает следующим снимком: поле `"acks":[7]`. Команда живёт 10 минут, неизвестные Мак отбрасывает и тоже подтверждает. `resume` и `switch` для уже законченной задачи (`done`) ничего не делают: кнопку могли нажать до её конца.

`marshal`: что ведёт Маршал. `{ "asks": [{ "title", "note" }], "works": [{ "title", "step", "n", "of", "state": "now|wait|you", "task" }], "sessions": 2 }`: о чём он спрашивает сверх `graph.attention`, тикеты в пути с номером шага, сколько сессий ИИ сейчас за работой. `people`: до 24 сессий ИИ за сутки, `{ title, kind, project, model, state: "now|done|failed|old", tool, at, helpers, busy, team: [{ title, state, tool }] }`, и `day`: `{ sessions, helpers, projects }`, сколько их всего за сутки: кто и над чем работает и сколько у него субагентов. Скрытых на карте, сессий в папках рабочих проектов и в неизвестных папках там нет, что они говорят, не уходит. О тикете рабочего проекта уходят только номер и состояние, о письмах, чате и ключах только их число.

О задаче рабочего проекта в снимке только `id`, `title` «Рабочая задача x9d9», `state`, времена и пустой `legs`; её команды в `graph` и её событий нет (docs/FACTORY.md, «Рабочие проекты»).

Чего в снимке нет: ключей, кода, диффов, вывода команд. Тексты ошибок проходят через `redact`.

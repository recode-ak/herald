# Сторож окон агентов — план

Spec — [spec.md](./spec.md). Процесс — [workflow.md](../../workflow.md). Работа идёт по Автопилоту: исполнитель — дочерняя сессия Asema, вопросы и отчёт — ей.

## Фаза 1: Правила и источники [checkpoint: a9e2da7]

Критерии фазы: `bun run check` зелёный; требования 1–7 покрыты тестами.

- [x] Task: Домен — `Watchdog`: условия, ключи, тексты уведомлений (`src/domain/watchdog.ts`) (677c3cf)
- [x] Task: Источник — живые сессии Claude Code `ClaudeSessions` (`src/watch/claude-sessions.ts`) (cba8272)
- [x] Task: Источник — расход дня и модель сессии `UsageLedger` (`src/watch/usage-ledger.ts`) (37dc17c)
- [x] Task: Источник — текст диалога с экрана `ConfirmDialog` (`src/watch/dialog.ts`) (9fb691a)
- [x] Task: Conductor - User Manual Verification 'Фаза 1: Правила и источники' (a9e2da7) (Protocol in workflow.md)

## Фаза 2: Команда и документы [checkpoint: 8c0753e]

Критерии фазы: `bun run check` зелёный; требования 8–9; `herald watch --dry-run` на машине показывает окна, расход и уведомления.

- [x] Task: Настройки — раздел `watch` в `ClientConfig` (2a7a1b9)
- [x] Task: CLI — `herald watch [--dry-run]` (`src/cli/watch.ts`), состояние прохода (07d2414)
- [x] Task: Документы — `docs/model.md` «Сторож», `docs/install.md` (таймер), `README.md` (f55d899)
- [x] Task: Conductor - User Manual Verification 'Фаза 2: Команда и документы' (8c0753e) (Protocol in workflow.md)

## Фаза 3: Машина и ответ на запрос [checkpoint: 1cb8526]

Критерии фазы: таймер на машине работает, живая проверка пройдена, R-73 отвечен.

- [x] Task: Таймер `herald-watch` на машине по `docs/install.md` (вне репо)
- [x] Task: Живая проверка — пробное окно с диалогом подтверждения, уведомление и отсутствие повтора (живьём)
- [x] Task: Ответ в R-73 (agora), push herald, отчёт Asema, notify Нурболату (вне репо)
- [x] Task: Conductor - User Manual Verification 'Фаза 3: Машина и ответ на запрос' (1cb8526) (Protocol in workflow.md)

## Заметки к реализации (тактика, решено по ходу)

- Ожидание — не разбором экрана и не хуками: Claude Code 2.1.352 сам пишет `~/.claude/sessions/<pid>.json` (`status`, `waitingFor`, `statusUpdatedAt`, `tmux`, `name`, `sessionId`, `procStart`). Найдено пробным окном (haiku, `--permission-mode default`) в отдельной tmux-сессии. Запись `assistant` с вызовом инструмента в транскрипт до подтверждения не попадает — команда берётся только с экрана.
- `waitingFor` встретились два: `permission prompt` (подтверждение) и `input needed` (вопрос агента, AskUserQuestion). Прочие уйдут текстом «ждёт человека (причина)».
- Повторы `message.id` в транскриптах идут подряд (замер: 224 файла, 28 772 строки, 0 вразбивку) — `UsageLedger` помнит между проходами только последний id файла.
- Пороги — статический `ClientConfig.watch(env)`, а не поле: форма `ClientConfig` и её тесты не менялись.
- Сверка расхода с `scan.py`-способом (python, полный разбор): $1 027,95 против $1 028,39 минутой позже. Проход с нуля — 4,7 с, дозаписью — 0,24 с.
- Живая проверка — скриптом с отдельными состоянием и порогами (`XDG_STATE_HOME`, `HERALD_CONFIG`, ожидание 1 мин), сессия «сторож-проверка»: уведомление о пробном окне дошло, повтора нет, после подтверждения ключ забыт.
- Unit на машине — с коротким `PATH` (`~/.local/bin:~/.bun/bin:/usr/local/bin:/usr/bin:/bin`), а не `$PATH` оболочки агента: в нём временные каталоги.
- Ловушка: heredoc с текстом `docs/install.md` внутри heredoc с тем же словом-ограничителем — хвост текста выполнился как команды оболочки (создал и включил таймер без службы). Правки документов с блоками `cat <<…` — только скриптом из файла.
- На машине `~/.claude/settings.json` задаёт `"model": "fable"` — окна без своей модели стартуют на Fable; сторож напоминает о каждом раз в день. Передано Asema в ответе R-73.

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

## Фаза 3: Машина и ответ на запрос

Критерии фазы: таймер на машине работает, живая проверка пройдена, R-73 отвечен.

- [ ] Task: Таймер `herald-watch` на машине по `docs/install.md` (вне репо)
- [ ] Task: Живая проверка — пробное окно с диалогом подтверждения, уведомление и отсутствие повтора
- [ ] Task: Ответ в R-73 (agora), push herald, отчёт Asema, notify Нурболату
- [ ] Task: Conductor - User Manual Verification 'Фаза 3: Машина и ответ на запрос' (Protocol in workflow.md)

## Заметки к реализации (тактика, решено по ходу)

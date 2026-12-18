import { describe, expect, test } from 'bun:test';
import { DomainError } from './errors.ts';
import { type Observation, Watchdog, type WindowSeen } from './watchdog.ts';

const t0 = Date.UTC(2026, 11, 18, 12, 0, 0);
const MIN = 60_000;
const day = '2026-12-18';

const seen = (windows: WindowSeen[], spentUsd = 0, now = t0): Observation => ({ now, day, windows, spentUsd });
const core: WindowSeen = { pid: 101, project: 'dmg-core', name: 'Трек 45', place: 'agents:2' };

describe('Watchdog: окно ждёт человека', () => {
  const dog = new Watchdog();

  test('короче порога — молчит; с порога — уведомление: окно, срок, диалог блоком кода', () => {
    const waiting = { since: t0 - 10 * MIN + 1, reason: 'permission prompt', dialog: 'Bash command\nrm -rf build' };
    expect(dog.review(seen([{ ...core, waiting }]), [])).toEqual({ notices: [], kept: [] });

    const { notices, kept } = dog.review(seen([{ ...core, waiting }], 0, t0 + 2 * MIN), []);
    expect(kept).toEqual([]);
    expect(notices).toEqual([
      {
        keys: [`wait:101:${waiting.since}`],
        text: '⏸ Окно ждёт подтверждения 11 мин: **dmg-core** «Трек 45» (tmux `agents:2`)\n\n```\nBash command\nrm -rf build\n```',
      },
    ]);
  });

  test('о том же ожидании — один раз; окно пошло дальше — ключ забыт; встало снова — уведомление снова', () => {
    const first = { since: t0 - 20 * MIN, reason: 'permission prompt' };
    const key = `wait:101:${first.since}`;
    expect(dog.review(seen([{ ...core, waiting: first }]), [key])).toEqual({ notices: [], kept: [key] });
    expect(dog.review(seen([core]), [key])).toEqual({ notices: [], kept: [] });

    const again = { since: t0 - 12 * MIN, reason: 'permission prompt' };
    const { notices, kept } = dog.review(seen([{ ...core, waiting: again }]), [key]);
    expect(kept).toEqual([]);
    expect(notices.map((n) => n.keys)).toEqual([[`wait:101:${again.since}`]]);
  });

  test('другая причина — в тексте; без названия и tmux — проект и pid; часы — «1 ч 5 мин»', () => {
    const waiting = { since: t0 - 65 * MIN, reason: 'user question' };
    const [notice] = dog.review(seen([{ pid: 7, project: 'polis', waiting }]), []).notices;
    expect(notice?.text).toBe('⏸ Окно ждёт человека 1 ч 5 мин (user question): **polis** (pid 7)');
  });

  test('вопрос агента в терминале (input needed) — «ждёт ответа на вопрос»', () => {
    const waiting = { since: t0 - 20 * MIN, reason: 'input needed', dialog: 'Ask · Строка ввода\nДописать?' };
    const [notice] = dog.review(seen([{ ...core, waiting }]), []).notices;
    expect(notice?.text).toBe(
      '⏸ Окно ждёт ответа на вопрос 20 мин: **dmg-core** «Трек 45» (tmux `agents:2`)\n\n```\nAsk · Строка ввода\nДописать?\n```',
    );
  });

  test('диалог: тройные кавычки не рвут блок, длинный обрезается', () => {
    const dialog = `echo \`\`\`\n${'x'.repeat(2_000)}`;
    const [notice] = dog.review(
      seen([{ ...core, waiting: { since: t0 - 15 * MIN, reason: 'permission prompt', dialog } }]),
      [],
    ).notices;
    const block = notice?.text.split('\n\n```\n')[1] ?? '';
    expect(block.endsWith('…\n```')).toBe(true);
    expect(block.slice(0, -4)).not.toContain('```');
    expect(block.length).toBeLessThanOrEqual(Watchdog.DIALOG_MAX + 6);
  });

  test('порог — из настроек', () => {
    const fast = new Watchdog({ waitMs: 2 * MIN, dailyUsd: 450 });
    const waiting = { since: t0 - 3 * MIN, reason: 'permission prompt' };
    expect(fast.review(seen([{ ...core, waiting }]), []).notices).toHaveLength(1);
  });
});

describe('Watchdog: сессия на Fable', () => {
  const dog = new Watchdog();
  const fable = 'claude-fable-5-2';

  test('новые окна на Fable — одним уведомлением; Opus и окно без вызовов — нет', () => {
    const windows: WindowSeen[] = [
      { ...core, model: fable },
      { pid: 102, project: 'herald', place: 'agents:4', model: fable },
      { pid: 103, project: 'polis', model: 'claude-opus-5-5' },
      { pid: 104, project: 'asema' },
    ];
    const { notices } = dog.review(seen(windows), []);
    expect(notices).toEqual([
      {
        keys: [`fable:101:${day}`, `fable:102:${day}`],
        text: [
          '🟣 На Fable работают окна:',
          '- **dmg-core** «Трек 45» (tmux `agents:2`)',
          '- **herald** (tmux `agents:4`)',
          '',
          'Правило: Fable — только по твоему решению и только субагентом. Это напоминание, не запрет.',
        ].join('\n'),
      },
    ]);
  });

  test('одно окно — одной строкой; о сообщённом — молчит; ушло с Fable — ключ забыт', () => {
    const key = `fable:101:${day}`;
    const { notices, kept } = dog.review(
      seen([
        { ...core, model: fable },
        { pid: 102, project: 'herald', model: fable },
      ]),
      [key],
    );
    expect(kept).toEqual([key]);
    expect(notices).toEqual([
      {
        keys: [`fable:102:${day}`],
        text: '🟣 На Fable работает окно: **herald** (pid 102)\n\nПравило: Fable — только по твоему решению и только субагентом. Это напоминание, не запрет.',
      },
    ]);
    expect(dog.review(seen([{ ...core, model: 'claude-opus-5-5' }]), [key])).toEqual({ notices: [], kept: [] });
  });

  test('новый день — напоминание снова', () => {
    const next: Observation = {
      now: t0 + 24 * 60 * MIN,
      day: '2026-12-19',
      windows: [{ ...core, model: fable }],
      spentUsd: 0,
    };
    const { notices, kept } = dog.review(next, [`fable:101:${day}`]);
    expect(kept).toEqual([]);
    expect(notices.map((n) => n.keys)).toEqual([['fable:101:2026-12-19']]);
  });
});

describe('Watchdog: расход дня', () => {
  const dog = new Watchdog();

  test('ниже ориентира — молчит; с ориентира — одно уведомление за день', () => {
    expect(dog.review(seen([], 449.99), []).notices).toEqual([]);
    const { notices } = dog.review(seen([], 463.4), []);
    expect(notices).toEqual([
      {
        keys: [`spend:${day}`],
        text: '💸 Расход за сегодня — $463 при ориентире $450 (все проекты, в ценах API).\n\nНовые тяжёлые треки и пробы не открывать, Fable не включать.',
      },
    ]);
    expect(dog.review(seen([], 600), [`spend:${day}`])).toEqual({ notices: [], kept: [`spend:${day}`] });
  });

  test('новый день — ключ забыт', () => {
    const next: Observation = { now: t0 + 24 * 60 * MIN, day: '2026-12-19', windows: [], spentUsd: 3 };
    expect(dog.review(next, [`spend:${day}`])).toEqual({ notices: [], kept: [] });
  });

  test('порядок: ожидание, Fable, расход', () => {
    const waiting = { since: t0 - 30 * MIN, reason: 'permission prompt' };
    const { notices } = dog.review(seen([{ ...core, waiting, model: 'claude-fable-5-2' }], 500), []);
    expect(notices.map((n) => n.keys[0]?.split(':')[0])).toEqual(['wait', 'fable', 'spend']);
  });
});

describe('Watchdog: пороги', () => {
  test('не положительное число — ошибка', () => {
    expect(() => new Watchdog({ waitMs: 0, dailyUsd: 450 })).toThrow(DomainError);
    expect(() => new Watchdog({ waitMs: 600_000, dailyUsd: Number.NaN })).toThrow(DomainError);
    expect(Watchdog.DEFAULTS).toEqual({ waitMs: 600_000, dailyUsd: 450 });
  });
});

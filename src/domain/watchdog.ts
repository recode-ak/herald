import { DomainError } from './errors.ts';

/** Пороги сторожа. */
export interface WatchLimits {
  /** Сколько окно может ждать человека молча, мс. */
  waitMs: number;
  /** Ориентир расхода за день, $ в ценах API. */
  dailyUsd: number;
}

/** Окно ждёт человека: с какого момента, чего (`permission prompt`) и что на экране. */
export interface WaitingSeen {
  since: number;
  reason: string;
  dialog?: string;
}

/** Окно агента, как его увидел проход сторожа. */
export interface WindowSeen {
  pid: number;
  /** Имя каталога окна. */
  project: string;
  /** Название сессии. */
  name?: string;
  /** Место в tmux: `agents:2`. */
  place?: string;
  waiting?: WaitingSeen;
  /** Модель последнего вызова основной сессии за сегодня. */
  model?: string;
}

/** Что увидел один проход; `day` — календарный день машины. */
export interface Observation {
  now: number;
  day: string;
  windows: readonly WindowSeen[];
  spentUsd: number;
}

/** Уведомление человеку; `keys` — условия, о которых оно сообщает. */
export interface Notice {
  keys: string[];
  text: string;
}

/** Итог прохода: что сообщить и какие из прежних ключей помнить дальше. */
export interface Review {
  notices: Notice[];
  kept: string[];
}

/**
 * Сторож окон агентов: по наблюдению решает, о чём сообщить человеку. Условий три — окно ждёт человека дольше
 * порога, основная сессия работает на Fable, расход дня дошёл до ориентира.
 * Об одном условии — одно уведомление: ключ условия помнится, пока оно держится (`kept`); ушло — ключ забыт,
 * вернулось — уведомление снова. Ключи доставленных уведомлений к `kept` добавляет вызывающий.
 */
export class Watchdog {
  static readonly DEFAULTS: WatchLimits = { waitMs: 600_000, dailyUsd: 450 };
  /** Сколько символов диалога идёт в уведомление. */
  static readonly DIALOG_MAX = 600;
  /** Причина ожидания (`waitingFor` Claude Code) → чего ждёт окно; иная — «человека (причина)». */
  private static readonly REASONS: Readonly<Record<string, string>> = {
    'permission prompt': 'подтверждения',
    'input needed': 'ответа на вопрос',
  };
  private static readonly FABLE = /^claude-fable/;
  private static readonly FABLE_RULE =
    'Правило: Fable — только по твоему решению и только субагентом. Это напоминание, не запрет.';

  constructor(private readonly limits: WatchLimits = Watchdog.DEFAULTS) {
    for (const [name, value] of Object.entries(limits)) {
      if (!Number.isFinite(value) || value <= 0) throw new DomainError(`порог ${name} — ожидается число больше 0`);
    }
  }

  /** Основная сессия окна работает на Fable. */
  static onFable(window: WindowSeen): boolean {
    return window.model !== undefined && Watchdog.FABLE.test(window.model);
  }

  review(seen: Observation, told: readonly string[]): Review {
    const known = new Set(told);
    const holding = new Set<string>();
    const notices: Notice[] = [];

    for (const window of seen.windows) {
      const { waiting } = window;
      if (!waiting || seen.now - waiting.since < this.limits.waitMs) continue;
      const key = `wait:${window.pid}:${waiting.since}`;
      holding.add(key);
      if (!known.has(key)) notices.push({ keys: [key], text: Watchdog.waitingText(window, waiting, seen.now) });
    }

    const fable: { key: string; window: WindowSeen }[] = [];
    for (const window of seen.windows) {
      if (!Watchdog.onFable(window)) continue;
      const key = `fable:${window.pid}:${seen.day}`;
      holding.add(key);
      if (!known.has(key)) fable.push({ key, window });
    }
    if (fable.length > 0) {
      notices.push({ keys: fable.map((f) => f.key), text: Watchdog.fableText(fable.map((f) => f.window)) });
    }

    if (seen.spentUsd >= this.limits.dailyUsd) {
      const key = `spend:${seen.day}`;
      holding.add(key);
      if (!known.has(key)) notices.push({ keys: [key], text: this.spendText(seen.spentUsd) });
    }

    return { notices, kept: told.filter((key) => holding.has(key)) };
  }

  private static waitingText(window: WindowSeen, waiting: WaitingSeen, now: number): string {
    const lasted = Watchdog.duration(now - waiting.since);
    const what = Watchdog.REASONS[waiting.reason];
    const head = what
      ? `⏸ Окно ждёт ${what} ${lasted}: ${Watchdog.label(window)}`
      : `⏸ Окно ждёт человека ${lasted} (${waiting.reason}): ${Watchdog.label(window)}`;
    const dialog = waiting.dialog?.trim();
    return dialog ? `${head}\n\n\`\`\`\n${Watchdog.block(dialog)}\n\`\`\`` : head;
  }

  private static fableText(windows: readonly WindowSeen[]): string {
    const [only] = windows;
    const head =
      windows.length === 1 && only
        ? `🟣 На Fable работает окно: ${Watchdog.label(only)}`
        : ['🟣 На Fable работают окна:', ...windows.map((w) => `- ${Watchdog.label(w)}`)].join('\n');
    return `${head}\n\n${Watchdog.FABLE_RULE}`;
  }

  private spendText(usd: number): string {
    return (
      `💸 Расход за сегодня — $${Math.round(usd)} при ориентире $${this.limits.dailyUsd} (все проекты, в ценах API).` +
      '\n\nНовые тяжёлые треки и пробы не открывать, Fable не включать.'
    );
  }

  /** `**проект** «название» (tmux \`agents:2\`)`; вне tmux — pid. */
  private static label(window: WindowSeen): string {
    const name = window.name ? ` «${window.name}»` : '';
    const where = window.place ? `tmux \`${window.place}\`` : `pid ${window.pid}`;
    return `**${window.project}**${name} (${where})`;
  }

  private static duration(ms: number): string {
    const minutes = Math.floor(ms / 60_000);
    return minutes < 60 ? `${minutes} мин` : `${Math.floor(minutes / 60)} ч ${minutes % 60} мин`;
  }

  /** Текст для блока кода: без тройных кавычек (закрыли бы блок) и не длиннее `DIALOG_MAX`. */
  private static block(dialog: string): string {
    const safe = dialog.replaceAll('```', "'''");
    return safe.length > Watchdog.DIALOG_MAX ? `${safe.slice(0, Watchdog.DIALOG_MAX)}…` : safe;
  }
}

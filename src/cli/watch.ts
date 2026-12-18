import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Clock } from '../app/ports.ts';
import { Watchdog, type WatchLimits, type WindowSeen } from '../domain/watchdog.ts';
import type { TmuxRun } from '../terminal/tmux.ts';
import type { LiveSession } from '../watch/claude-sessions.ts';
import { ConfirmDialog } from '../watch/dialog.ts';
import { UsageLedger } from '../watch/usage-ledger.ts';

type Env = Record<string, string | undefined>;

export interface WatchPassDeps {
  /** Живые сессии Claude Code (`ClaudeSessions`). */
  sessions: { list(): LiveSession[] };
  /** Каталог транскриптов (`UsageLedger.rootOf`). */
  usageRoot: string;
  /** Файл состояния между проходами (`WatchPass.statePathOf`). */
  statePath: string;
  tmux: TmuxRun;
  /** Уведомление человеку; исключение — не доставлено. */
  notify: (text: string) => Promise<void>;
  clock: Clock;
  limits: WatchLimits;
}

/** Итог прохода — вывод `herald watch`. */
export interface WatchReport {
  ok: boolean;
  /** Живых сессий Claude Code. */
  windows: number;
  /** Из них ждут человека (с любого момента). */
  waiting: number;
  /** Из них основная сессия на Fable. */
  fable: number;
  spentUsd: number;
  /** Тексты уведомлений этого прохода. */
  notices: string[];
  /** Причины недоставленных уведомлений. */
  errors?: string[];
}

/**
 * Один проход сторожа (`herald watch`): сессии Claude Code → экраны ждущих окон → расход дня → правила
 * (`Watchdog`) → уведомления → состояние. Состояние — ключи условий, о которых уже сообщено, и счёт расхода.
 * Недоставленное уведомление не запоминается: следующий проход повторит. Негодный файл состояния — как пустой.
 */
export class WatchPass {
  /** Причина ожидания, если Claude Code её не назвал. */
  private static readonly WAITING = 'waiting';

  constructor(private readonly deps: WatchPassDeps) {}

  /** `$XDG_STATE_HOME/herald/watch.json`, иначе `~/.local/state/herald/watch.json`. */
  static statePathOf(env: Env): string {
    const state = env.XDG_STATE_HOME?.trim() || join(env.HOME ?? '', '.local', 'state');
    return join(state, 'herald', 'watch.json');
  }

  async run(options: { dryRun?: boolean } = {}): Promise<WatchReport> {
    const { sessions, usageRoot, clock, limits, notify } = this.deps;
    const now = clock.now();
    const day = UsageLedger.dayOf(now);
    const state = this.load();
    const ledger = new UsageLedger(usageRoot, state.ledger);
    const usage = await ledger.advance(day);

    const live = sessions.list();
    const places = await this.places();
    const windows: WindowSeen[] = [];
    for (const session of live) {
      const place = session.pane !== undefined ? (places.get(session.pane) ?? session.tmuxSession) : undefined;
      const model = usage.models.get(session.sessionId);
      const since = session.status === 'waiting' ? session.statusSince : undefined;
      const dialog = since !== undefined ? await this.dialog(session.pane) : undefined;
      windows.push({
        pid: session.pid,
        project: basename(session.cwd),
        ...(session.name !== undefined && { name: session.name }),
        ...(place !== undefined && { place }),
        ...(since !== undefined && {
          waiting: {
            since,
            reason: session.waitingFor ?? WatchPass.WAITING,
            ...(dialog !== undefined && { dialog }),
          },
        }),
        ...(model !== undefined && { model }),
      });
    }

    const review = new Watchdog(limits).review({ now, day: day.key, windows, spentUsd: usage.usd }, state.told);
    const told = [...review.kept];
    const errors: string[] = [];
    if (!options.dryRun) {
      for (const notice of review.notices) {
        try {
          await notify(notice.text);
          told.push(...notice.keys);
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error));
        }
      }
      this.save({ told, ledger: ledger.toState() });
    }
    return {
      ok: errors.length === 0,
      windows: windows.length,
      waiting: windows.filter((w) => w.waiting).length,
      fable: windows.filter((w) => Watchdog.onFable(w)).length,
      spentUsd: Math.round(usage.usd * 100) / 100,
      notices: review.notices.map((notice) => notice.text),
      ...(errors.length > 0 && { errors }),
    };
  }

  /** Панель → место окна `сессия:номер`; tmux не отвечает — пусто. */
  private async places(): Promise<Map<string, string>> {
    const places = new Map<string, string>();
    try {
      const out = await this.deps.tmux(['list-panes', '-a', '-F', '#{pane_id} #{session_name}:#{window_index}']);
      for (const line of (out ?? '').split('\n')) {
        const at = line.indexOf(' ');
        if (at > 0) places.set(line.slice(0, at), line.slice(at + 1).trim());
      }
    } catch {
      // Без tmux место окна — имя tmux-сессии из файла сессии.
    }
    return places;
  }

  /** Что спрашивает диалог на экране панели; нет панели или экрана — `undefined`. */
  private async dialog(pane: string | undefined): Promise<string | undefined> {
    if (pane === undefined) return undefined;
    try {
      return ConfirmDialog.textOf((await this.deps.tmux(['capture-pane', '-p', '-t', pane])) ?? '');
    } catch {
      return undefined;
    }
  }

  private load(): { told: string[]; ledger: unknown } {
    try {
      const raw = JSON.parse(readFileSync(this.deps.statePath, 'utf8')) as { told?: unknown; ledger?: unknown } | null;
      const told = Array.isArray(raw?.told) ? raw.told.filter((key): key is string => typeof key === 'string') : [];
      return { told, ledger: raw?.ledger };
    } catch {
      return { told: [], ledger: undefined };
    }
  }

  private save(state: { told: string[]; ledger: unknown }): void {
    const { statePath } = this.deps;
    mkdirSync(dirname(statePath), { recursive: true });
    // Через временный файл: прерванная запись не оставит половину состояния.
    writeFileSync(`${statePath}.tmp`, JSON.stringify(state));
    renameSync(`${statePath}.tmp`, statePath);
  }
}

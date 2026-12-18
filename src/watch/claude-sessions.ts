import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

type Env = Record<string, string | undefined>;

/** Живая сессия Claude Code на машине. */
export interface LiveSession {
  pid: number;
  /** id текущего разговора: имя файла основного транскрипта. */
  sessionId: string;
  cwd: string;
  name?: string;
  tmuxSession?: string;
  /** Панель tmux: `%143`. */
  pane?: string;
  /** `busy`, `idle`, `shell`, `waiting`. */
  status?: string;
  /** Чего ждёт при `waiting`: `permission prompt`. */
  waitingFor?: string;
  /** С какого момента этот статус, мс эпохи. */
  statusSince?: number;
}

/**
 * Сессии Claude Code по его файлам `~/.claude/sessions/<pid>.json`: каждый процесс пишет туда свой статус.
 * Формат внутренний (проверен на Claude Code 2.1.352) — меняется он, правится этот класс. Файл, который не
 * разобрать, и файл умершего процесса (после сбоя он остаётся) пропускаются.
 */
export class ClaudeSessions {
  private static readonly TMUX = /^(.*):@\d+\.(%\d+)$/;

  constructor(
    private readonly dir: string,
    private readonly alive: (pid: number, procStart?: string) => boolean = ClaudeSessions.systemAlive,
  ) {}

  /** `$CLAUDE_CONFIG_DIR/sessions`, иначе `~/.claude/sessions`. */
  static dirOf(env: Env): string {
    return join(env.CLAUDE_CONFIG_DIR?.trim() || join(env.HOME ?? '', '.claude'), 'sessions');
  }

  /**
   * Жив ли процесс сессии. С `/proc` — ещё и тот же ли он: время старта (поле 22 `stat`) должно совпасть
   * с записанным, иначе pid достался другому процессу. Без `/proc` — только существование.
   */
  static systemAlive(pid: number, procStart?: string): boolean {
    if (!existsSync('/proc/self/stat')) {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }
    let stat: string;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    } catch {
      return false;
    }
    // Имя процесса — в скобках и может содержать пробелы: поля считаются после последней скобки.
    const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
    // Зомби: процесс завершён, строка в /proc ещё есть.
    if (fields[0] === 'Z') return false;
    return procStart === undefined || fields[19] === procStart;
  }

  /** Живые сессии, по возрастанию pid. */
  list(): LiveSession[] {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return [];
    }
    const sessions: LiveSession[] = [];
    for (const name of names) {
      if (!/^\d+\.json$/.test(name)) continue;
      const session = this.read(join(this.dir, name));
      if (session) sessions.push(session);
    }
    return sessions.sort((a, b) => a.pid - b.pid);
  }

  private read(path: string): LiveSession | undefined {
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      return undefined;
    }
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined;
    const raw = data as Record<string, unknown>;
    const text = (key: string): string | undefined => {
      const value = raw[key];
      return typeof value === 'string' && value.trim() ? value : undefined;
    };
    const { pid, statusUpdatedAt } = raw;
    const sessionId = text('sessionId');
    const cwd = text('cwd');
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || !sessionId || !cwd) return undefined;
    if (!this.alive(pid, text('procStart'))) return undefined;
    const name = text('name');
    const tmux = text('tmux')?.match(ClaudeSessions.TMUX);
    const status = text('status');
    const waitingFor = text('waitingFor');
    return {
      pid,
      sessionId,
      cwd,
      ...(name !== undefined && { name }),
      ...(tmux?.[1] !== undefined && tmux[2] !== undefined && { tmuxSession: tmux[1], pane: tmux[2] }),
      ...(status !== undefined && { status }),
      ...(waitingFor !== undefined && { waitingFor }),
      ...(typeof statusUpdatedAt === 'number' && Number.isFinite(statusUpdatedAt) && { statusSince: statusUpdatedAt }),
    };
  }
}

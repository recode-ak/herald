import { createReadStream, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

type Env = Record<string, string | undefined>;

/**
 * Цены API, $ за 1M токенов — как в разборе расхода 2026-12-16 (`scan.py`): ориентир расхода дня выведен в них же,
 * поэтому цены и ориентир меняются только вместе. Запись кеша — ×1,25 входа (5 мин) и ×2 (1 ч).
 */
// biome-ignore lint/complexity/noStaticOnlyClass: правило проекта — класс с зоной ответственности вместо россыпи функций
export class ApiPrices {
  /** Начало id модели → вход, выход, чтение кеша. */
  private static readonly TABLE: readonly (readonly [string, number, number, number])[] = [
    ['claude-opus-5-6', 4, 20, 0.2],
    ['claude-opus-5-5', 4, 20, 0.2],
    ['claude-fable-5-2', 8, 40, 0.2],
    ['claude-sonnet-5-6', 2, 10, 0.1],
    ['claude-sonnet-5-5', 2, 10, 0.1],
    ['claude-haiku-5-5', 0.1, 0.5, 0.01],
  ];
  /** Неизвестная модель — по цене Opus. */
  private static readonly FALLBACK = ApiPrices.TABLE[0] as readonly [string, number, number, number];

  /** Цена вызова по `message.usage` транскрипта. */
  static usd(model: string, usage: Record<string, unknown>): number {
    const [, input, output, cacheRead] = ApiPrices.TABLE.find(([id]) => model.startsWith(id)) ?? ApiPrices.FALLBACK;
    const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
    const split = (usage.cache_creation ?? {}) as Record<string, unknown>;
    const hour = count(split.ephemeral_1h_input_tokens);
    let fiveMinutes = count(split.ephemeral_5m_input_tokens);
    // Разбивки нет или она неполная: остаток записи кеша — по 5-минутной цене.
    const written = count(usage.cache_creation_input_tokens);
    if (hour + fiveMinutes < written) fiveMinutes = written - hour;
    return (
      (count(usage.input_tokens) * input +
        count(usage.output_tokens) * output +
        count(usage.cache_read_input_tokens) * cacheRead +
        fiveMinutes * input * 1.25 +
        hour * input * 2) /
      1e6
    );
  }
}

/** Календарный день машины: ключ `ГГГГ-ММ-ДД` и его полночь, мс эпохи. */
export interface DaySpan {
  key: string;
  startMs: number;
}

/** Расход дня и модель последнего вызова основных сессий (id сессии → модель). */
export interface DayUsage {
  usd: number;
  models: Map<string, string>;
}

/** Что учтено по файлу транскрипта: до какого байта, на сколько, последнее сообщение и его модель. */
interface FileEntry {
  offset: number;
  usd: number;
  lastId?: string;
  model?: string;
}

export interface LedgerState {
  day: string;
  files: Record<string, FileEntry>;
}

/**
 * Счёт расхода дня по транскриптам Claude Code (`~/.claude/projects`, файлы `.jsonl` на любой глубине): записи `assistant` за день,
 * одно сообщение (`message.id`) — один раз, цена — `ApiPrices`. Субагенты (`…/subagents/`) в расход входят.
 * Считает дозаписью: по файлу помнит смещение и читает только хвост — транскриптов за день сотни мегабайт.
 * Повторы сообщения (по строке на блок ответа) идут подряд, поэтому через проход помнится только последний id.
 * Новый день — счёт с нуля; файл стал короче — пересчёт файла; недописанная строка ждёт следующего прохода.
 */
export class UsageLedger {
  private static readonly MARK = '"type":"assistant"';
  private state: LedgerState;

  /** `state` — из прошлого запуска (`toState`); негодное — счёт с нуля. */
  constructor(
    private readonly root: string,
    state?: unknown,
  ) {
    this.state = UsageLedger.restore(state) ?? { day: '', files: {} };
  }

  /** `$CLAUDE_CONFIG_DIR/projects`, иначе `~/.claude/projects`. */
  static rootOf(env: Env): string {
    return join(env.CLAUDE_CONFIG_DIR?.trim() || join(env.HOME ?? '', '.claude'), 'projects');
  }

  static dayOf(now: number): DaySpan {
    const date = new Date(now);
    const pad = (value: number) => String(value).padStart(2, '0');
    return {
      key: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
      startMs: new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime(),
    };
  }

  toState(): LedgerState {
    return this.state;
  }

  /** Дочитать транскрипты, менявшиеся за день, и вернуть расход дня. */
  async advance(day: DaySpan): Promise<DayUsage> {
    if (this.state.day !== day.key) this.state = { day: day.key, files: {} };
    const { files } = this.state;
    for (const path of this.transcripts()) {
      let size: number;
      try {
        const stat = statSync(path);
        if (stat.mtimeMs < day.startMs) continue;
        size = stat.size;
      } catch {
        continue;
      }
      let entry = files[path] ?? { offset: 0, usd: 0 };
      if (size < entry.offset) entry = { offset: 0, usd: 0 };
      if (size > entry.offset) await UsageLedger.read(path, entry, day);
      files[path] = entry;
    }
    const models = new Map<string, string>();
    let usd = 0;
    for (const [path, entry] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
      usd += entry.usd;
      const session = this.mainSession(path);
      if (session !== undefined && entry.model !== undefined) models.set(session, entry.model);
    }
    return { usd, models };
  }

  private transcripts(): string[] {
    try {
      return readdirSync(this.root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
        .map((entry) => join(entry.parentPath, entry.name));
    } catch {
      return [];
    }
  }

  /** Основной транскрипт — `<проект>/<id сессии>.jsonl`; глубже лежат субагенты. */
  private mainSession(path: string): string | undefined {
    const parts = relative(this.root, path).split(sep);
    return parts.length === 2 ? parts[1]?.replace(/\.jsonl$/, '') : undefined;
  }

  /** Прочитать целые строки файла от `entry.offset` и учесть вызовы за день. */
  private static async read(path: string, entry: FileEntry, day: DaySpan): Promise<void> {
    let pending: Buffer[] = [];
    const stream = createReadStream(path, { start: entry.offset, highWaterMark: 1 << 20 });
    try {
      for await (const data of stream) {
        const chunk = data as Buffer;
        let from = 0;
        for (let end = chunk.indexOf(10, from); end >= 0; end = chunk.indexOf(10, from)) {
          const tail = chunk.subarray(from, end);
          const line = pending.length > 0 ? Buffer.concat([...pending, tail]) : tail;
          pending = [];
          entry.offset += line.length + 1;
          UsageLedger.count(line, entry, day);
          from = end + 1;
        }
        if (from < chunk.length) pending.push(chunk.subarray(from));
      }
    } catch {
      // Файл исчез или не читается: учтённое остаётся, остальное — в следующий проход.
    }
  }

  private static count(line: Buffer, entry: FileEntry, day: DaySpan): void {
    // Строки с результатами инструментов бывают мегабайтными: не вызов модели — не разбирается.
    if (!line.includes(UsageLedger.MARK)) return;
    let record: unknown;
    try {
      record = JSON.parse(line.toString('utf8'));
    } catch {
      return;
    }
    if (!UsageLedger.isObject(record) || record.type !== 'assistant' || !UsageLedger.isObject(record.message)) return;
    const { message, timestamp } = record;
    if (typeof timestamp !== 'string' || !(Date.parse(timestamp) >= day.startMs)) return;
    const id = message.id ?? record.requestId;
    const { model } = message;
    if (typeof id !== 'string' || !id || id === entry.lastId) return;
    if (typeof model !== 'string' || model === '<synthetic>') return;
    entry.lastId = id;
    entry.model = model;
    entry.usd += ApiPrices.usd(model, UsageLedger.isObject(message.usage) ? message.usage : {});
  }

  private static restore(raw: unknown): LedgerState | undefined {
    if (!UsageLedger.isObject(raw) || typeof raw.day !== 'string' || !UsageLedger.isObject(raw.files)) return undefined;
    const files: Record<string, FileEntry> = {};
    for (const [path, entry] of Object.entries(raw.files)) {
      if (!UsageLedger.isObject(entry)) return undefined;
      const { offset, usd, lastId, model } = entry;
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) return undefined;
      if (typeof usd !== 'number' || !Number.isFinite(usd)) return undefined;
      files[path] = {
        offset,
        usd,
        ...(typeof lastId === 'string' && { lastId }),
        ...(typeof model === 'string' && { model }),
      };
    }
    return { day: raw.day, files };
  }

  private static isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }
}

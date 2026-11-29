import type { Terminal } from './terminal.ts';

type Env = Record<string, string | undefined>;
/** Запуск `tmux` с аргументами → stdout; ненулевой код — исключение. */
export type TmuxRun = (args: string[]) => Promise<string | undefined>;

/**
 * Терминал окна агента в tmux: текст набирается в панель так, будто его ввёл человек.
 * Поле ввода сначала очищается (Ctrl+U; набранное возвращает Ctrl+Y), иначе текст приклеится к черновику.
 * Многострочный — вставкой (bracketed paste): перевод строки, набранный клавишей, отправил бы сообщение по частям.
 * Длинная слэш-команда набирается порциями с паузой: одним куском Claude Code принимает её за вставку.
 * Порция подаётся после `--`: она может начинаться с дефиса, и без разделителя tmux читает её как флаг.
 * Любая ошибка набора снимает набранное: обрезанный черновик выполнится случайным Enter.
 * Если агент занят, Claude Code ставит команду в очередь и выполняет после хода.
 */
export class TmuxTerminal implements Terminal {
  /** Длина порции слэш-команды: короткий ввод Claude Code принимает за набранный, а не вставленный. */
  static readonly CHUNK = 40;
  /** Пауза между порциями, мс: быстрый приток символов Claude Code считает вставкой (`[Pasted text]`). */
  static readonly CHUNK_PAUSE_MS = 25;

  /** Пауза перед Enter после вставки или длинного текста, мс: Enter внутри приёма вставки Claude Code делает переводом строки. */
  static readonly SUBMIT_PAUSE_MS = 400;

  constructor(
    readonly pane: string,
    private readonly tmux: TmuxRun = TmuxTerminal.run,
    private readonly pause: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms),
  ) {}

  /** Панель процесса из `TMUX_PANE` (наследуется от Claude Code); вне tmux — `undefined`. */
  static fromEnv(env: Env): TmuxTerminal | undefined {
    const pane = env.TMUX_PANE?.trim();
    return pane ? new TmuxTerminal(pane) : undefined;
  }

  async send(text: string): Promise<void> {
    await this.tmux(['send-keys', '-t', this.pane, 'C-u']);
    // Порции — по символам, а не по единицам UTF-16: суррогатная пара на границе порвётся.
    const chars = Array.from(text);
    const chunks: string[] = [];
    for (let i = 0; i < chars.length; i += TmuxTerminal.CHUNK)
      chunks.push(chars.slice(i, i + TmuxTerminal.CHUNK).join(''));
    const pasted = text.includes('\n') || chunks.length > 1;
    try {
      if (text.includes('\n')) {
        // Буфер — свой у панели; -d удаляет его после вставки.
        const buffer = `herald-${this.pane}`;
        await this.tmux(['set-buffer', '-b', buffer, '--', text]);
        await this.tmux(['paste-buffer', '-p', '-d', '-b', buffer, '-t', this.pane]);
      } else if (text.startsWith('/') && chunks.length > 1) {
        // Слэш-команда внутри вставки не разбирается: набираем порциями с паузой, как человек.
        for (const [i, chunk] of chunks.entries()) {
          if (i > 0) await this.pause(TmuxTerminal.CHUNK_PAUSE_MS);
          await this.tmux(['send-keys', '-t', this.pane, '-l', '--', chunk]);
        }
        if (/\[Pasted text/.test(await this.screen()))
          throw new Error('Claude Code принял команду за вставленный текст (длинные аргументы) — она не выполнена');
      } else {
        await this.tmux(['send-keys', '-t', this.pane, '-l', '--', text]);
      }
    } catch (error) {
      // Сбой — поле ввода пустое: иначе полунабранная команда может выполниться позже.
      await this.tmux(['send-keys', '-t', this.pane, 'C-u']).catch(() => undefined);
      throw error;
    }
    if (pasted) await this.pause(TmuxTerminal.SUBMIT_PAUSE_MS);
    await this.tmux(['send-keys', '-t', this.pane, 'Enter']);
  }

  /** Текст, видимый в панели. */
  async screen(): Promise<string> {
    return (await this.tmux(['capture-pane', '-p', '-t', this.pane])) ?? '';
  }

  /** Нажать клавиши tmux (`Down`, `Enter`…) — без очистки поля ввода. */
  async press(...keys: string[]): Promise<void> {
    await this.tmux(['send-keys', '-t', this.pane, ...keys]);
  }

  static async run(args: string[]): Promise<string> {
    const proc = Bun.spawn(['tmux', ...args], { stdout: 'pipe', stderr: 'pipe' });
    const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    if (code !== 0) {
      const stderr = (await new Response(proc.stderr).text()).trim();
      throw new Error(`tmux ${args[0]}: ${stderr || `код ${code}`}`);
    }
    return stdout;
  }
}

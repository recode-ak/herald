import { describe, expect, test } from 'bun:test';
import { TmuxTerminal } from './tmux.ts';

describe('TmuxTerminal', () => {
  test('из окружения — только внутри tmux (TMUX_PANE)', () => {
    expect(TmuxTerminal.fromEnv({})).toBeUndefined();
    expect(TmuxTerminal.fromEnv({ TMUX_PANE: '%20' })).toBeInstanceOf(TmuxTerminal);
  });

  test('команда: очистить поле ввода (Ctrl+U), набрать буквально, Enter', async () => {
    const calls: string[][] = [];
    const terminal = new TmuxTerminal('%20', async (args) => void calls.push(args));
    await terminal.send('/clear');
    expect(calls).toEqual([
      ['send-keys', '-t', '%20', 'C-u'],
      ['send-keys', '-t', '%20', '-l', '--', '/clear'],
      ['send-keys', '-t', '%20', 'Enter'],
    ]);
  });

  test('многострочный текст — вставкой из буфера (bracketed paste), затем Enter: перевод строки не отправляет раньше', async () => {
    const calls: string[][] = [];
    const terminal = new TmuxTerminal('%20', async (args) => void calls.push(args));
    await terminal.send('Продолжай трек.\nФаза 2, задача 1.');
    expect(calls).toEqual([
      ['send-keys', '-t', '%20', 'C-u'],
      ['set-buffer', '-b', 'herald-%20', '--', 'Продолжай трек.\nФаза 2, задача 1.'],
      ['paste-buffer', '-p', '-d', '-b', 'herald-%20', '-t', '%20'],
      ['send-keys', '-t', '%20', 'Enter'],
    ]);
  });

  test('длинная слэш-команда — порциями с паузой между ними, затем Enter', async () => {
    const calls: string[][] = [];
    const pauses: number[] = [];
    const terminal = new TmuxTerminal(
      '%20',
      async (args) => void calls.push(args),
      async (ms) => void pauses.push(ms),
    );
    const text = `/compact ${'я'.repeat(80)}`;
    await terminal.send(text);
    const typed = calls.filter((c) => c[3] === '-l').map((c) => c[5]);
    expect(typed.length).toBe(3);
    expect(typed.every((c) => (c ?? '').length <= TmuxTerminal.CHUNK)).toBe(true);
    expect(typed.join('')).toBe(text);
    expect(pauses).toEqual([TmuxTerminal.CHUNK_PAUSE_MS, TmuxTerminal.CHUNK_PAUSE_MS, TmuxTerminal.SUBMIT_PAUSE_MS]);
    expect(calls.at(-1)).toEqual(['send-keys', '-t', '%20', 'Enter']);
  });

  test('порция с дефиса в начале — после `--`: иначе tmux читает её как флаг', async () => {
    const calls: string[][] = [];
    const pauses: number[] = [];
    const terminal = new TmuxTerminal(
      '%20',
      async (args) => void calls.push(args),
      async (ms) => void pauses.push(ms),
    );
    // Граница порции (40) приходится ровно перед дефисом: вторая порция — «-08 и пилот ролей».
    const text = `/compact ${'я'.repeat(31)}-08 и пилот ролей`;
    await terminal.send(text);
    const typed = calls.filter((c) => c[3] === '-l');
    expect(typed.length).toBe(2);
    expect(typed.every((c) => c[4] === '--')).toBe(true);
    expect(typed.map((c) => c[5]).join('')).toBe(text);
    expect(typed[1]?.[5]?.startsWith('-')).toBe(true);
    expect(pauses).toEqual([TmuxTerminal.CHUNK_PAUSE_MS, TmuxTerminal.SUBMIT_PAUSE_MS]);
  });

  test('порция не рвёт суррогатную пару (эмодзи на границе) — режем по символам, а не по UTF-16', async () => {
    const calls: string[][] = [];
    const terminal = new TmuxTerminal(
      '%20',
      async (args) => void calls.push(args),
      async () => {},
    );
    const text = `/compact ${'я'.repeat(31)}🙂 хвост`;
    await terminal.send(text);
    const typed = calls.filter((c) => c[3] === '-l').map((c) => c[5] ?? '');
    expect(typed.join('')).toBe(text);
    expect(typed.every((c) => c.isWellFormed())).toBe(true);
  });

  test('tmux упал на наборе — поле очищено (черновик не остаётся), Enter не нажат', async () => {
    const calls: string[][] = [];
    let typed = 0;
    const terminal = new TmuxTerminal(
      '%20',
      async (args) => {
        if (args.includes('-l') && ++typed === 2) throw new Error('tmux send-keys: порция потерялась');
        calls.push(args);
      },
      async () => {},
    );
    await expect(terminal.send(`/compact ${'я'.repeat(80)}`)).rejects.toThrow(/порция потерялась/);
    expect(calls.some((c) => c.at(-1) === 'Enter')).toBe(false);
    expect(calls.at(-1)).toEqual(['send-keys', '-t', '%20', 'C-u']);
  });

  test('ошибка набора не маскируется сбоем очистки поля', async () => {
    const calls: string[][] = [];
    let clears = 0;
    const terminal = new TmuxTerminal(
      '%20',
      async (args) => {
        if (args.at(-1) === 'C-u' && ++clears === 2) throw new Error("tmux send-keys: can't find pane");
        if (args.includes('-l')) throw new Error('первая ошибка');
        calls.push(args);
      },
      async () => {},
    );
    await expect(terminal.send('/clear')).rejects.toThrow(/первая ошибка/);
    expect(clears).toBe(2);
  });

  test('длинная команда принята как вставка — ошибка сразу, поле очищено, Enter не нажат', async () => {
    const calls: string[][] = [];
    const terminal = new TmuxTerminal(
      '%20',
      async (args) => {
        calls.push(args);
        return args[0] === 'capture-pane' ? '> [Pasted text #1 +1 lines]' : undefined;
      },
      async () => {},
    );
    await expect(terminal.send(`/compact ${'x'.repeat(100)}`)).rejects.toThrow(/вставленный текст/);
    expect(calls.filter((c) => c.at(-1) === 'C-u').length).toBe(2);
    expect(calls.some((c) => c.at(-1) === 'Enter')).toBe(false);
    expect(calls.at(-1)).toEqual(['send-keys', '-t', '%20', 'C-u']);
  });

  test('вставка (многострочное сообщение): пауза перед Enter — иначе Enter попадает в приём вставки и становится переводом строки', async () => {
    const events: string[] = [];
    const terminal = new TmuxTerminal(
      '%20',
      async (args) => void events.push(args.includes('Enter') ? 'Enter' : (args[0] ?? '')),
      async (ms) => void events.push(`pause:${ms}`),
    );
    await terminal.send('Продолжай трек.\nФаза 2.');
    expect(events.slice(-3)).toEqual(['paste-buffer', `pause:${TmuxTerminal.SUBMIT_PAUSE_MS}`, 'Enter']);
  });

  test('длинное однострочное сообщение (не команда): пауза перед Enter', async () => {
    const events: string[] = [];
    const terminal = new TmuxTerminal(
      '%20',
      async (args) => void events.push(args.includes('Enter') ? 'Enter' : (args[0] ?? '')),
      async (ms) => void events.push(`pause:${ms}`),
    );
    await terminal.send('Продолжай трек. '.repeat(20));
    expect(events.slice(-2)).toEqual([`pause:${TmuxTerminal.SUBMIT_PAUSE_MS}`, 'Enter']);
  });

  test('короткая команда — Enter без паузы', async () => {
    const pauses: number[] = [];
    const terminal = new TmuxTerminal(
      '%20',
      async () => undefined,
      async (ms) => void pauses.push(ms),
    );
    await terminal.send('/clear');
    expect(pauses).toEqual([]);
  });

  test('панель — из конструктора', () => {
    expect(new TmuxTerminal('%7').pane).toBe('%7');
  });

  test('экран панели — capture-pane, текст как есть', async () => {
    const calls: string[][] = [];
    const terminal = new TmuxTerminal('%20', async (args) => {
      calls.push(args);
      return 'строка 1\nстрока 2\n';
    });
    expect(await terminal.screen()).toBe('строка 1\nстрока 2\n');
    expect(calls).toEqual([['capture-pane', '-p', '-t', '%20']]);
  });

  test('клавиши — как есть, без очистки поля ввода', async () => {
    const calls: string[][] = [];
    const terminal = new TmuxTerminal('%20', async (args) => void calls.push(args));
    await terminal.press('Down', 'Enter');
    expect(calls).toEqual([['send-keys', '-t', '%20', 'Down', 'Enter']]);
  });

  test('tmux run возвращает stdout', async () => {
    expect(await TmuxTerminal.run(['-V'])).toMatch(/^tmux /);
  });

  test('tmux завершился с ошибкой — исключение с его stderr', async () => {
    const terminal = new TmuxTerminal('%999', TmuxTerminal.run);
    await expect(terminal.send('/clear')).rejects.toThrow(/tmux/);
  });
});

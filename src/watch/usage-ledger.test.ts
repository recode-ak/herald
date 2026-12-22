import { describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ApiPrices, type DaySpan, UsageLedger } from './usage-ledger.ts';

const M = 1_000_000;
const day: DaySpan = UsageLedger.dayOf(new Date(2026, 11, 18, 15, 30).getTime());
const at = (hour: number, dayOfMonth = 18) => new Date(2026, 11, dayOfMonth, hour, 0).toISOString();

interface Call {
  id: string;
  model?: string;
  ts?: string;
  out?: number;
}

/** Строка транскрипта: вызов модели с `out` выходных токенов (Opus: 1M — $20). */
const call = ({ id, model = 'claude-opus-5-5', ts = at(10), out = M }: Call): string =>
  `${JSON.stringify({
    type: 'assistant',
    timestamp: ts,
    message: { id, model, usage: { input_tokens: 0, output_tokens: out } },
  })}\n`;

const rootWith = (files: Record<string, string>): string => {
  const root = mkdtempSync(join(tmpdir(), 'herald-ledger-'));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), body);
  }
  return root;
};

describe('ApiPrices', () => {
  test('цена вызова: вход, выход, чтение кеша, запись кеша ×1,25 (5 мин) и ×2 (1 ч)', () => {
    const opus = (usage: Record<string, unknown>) => ApiPrices.usd('claude-opus-5-5', usage);
    expect(opus({ input_tokens: M })).toBe(4);
    expect(opus({ output_tokens: M })).toBe(20);
    expect(opus({ cache_read_input_tokens: M })).toBe(0.2);
    expect(opus({ cache_creation: { ephemeral_5m_input_tokens: M } })).toBe(5);
    expect(opus({ cache_creation: { ephemeral_1h_input_tokens: M } })).toBe(8);
    expect(opus({})).toBe(0);
  });

  test('запись кеша без разбивки — как 5-минутная; разбивка меньше суммы — остаток туда же', () => {
    expect(ApiPrices.usd('claude-opus-5-5', { cache_creation_input_tokens: M })).toBe(5);
    expect(
      ApiPrices.usd('claude-opus-5-5', {
        cache_creation_input_tokens: 3 * M,
        cache_creation: { ephemeral_1h_input_tokens: M, ephemeral_5m_input_tokens: M },
      }),
    ).toBe(8 + 5 + 5);
  });

  test('модели: Fable, Sonnet, Haiku; версия с датой — по началу id; неизвестная — как Opus', () => {
    const usage = { input_tokens: M, output_tokens: M, cache_read_input_tokens: M };
    expect(ApiPrices.usd('claude-fable-5-2', usage)).toBeCloseTo(48.2, 10);
    expect(ApiPrices.usd('claude-sonnet-5-5', usage)).toBeCloseTo(12.1, 10);
    expect(ApiPrices.usd('claude-opus-5-6', usage)).toBeCloseTo(24.2, 10);
    expect(ApiPrices.usd('claude-sonnet-5-6', usage)).toBeCloseTo(12.1, 10);
    expect(ApiPrices.usd('claude-haiku-5-5', usage)).toBeCloseTo(0.61, 10);
    expect(ApiPrices.usd('claude-haiku-5-5-20261001', usage)).toBeCloseTo(0.61, 10);
    expect(ApiPrices.usd('неизвестная', usage)).toBeCloseTo(24.2, 10);
  });
});

describe('UsageLedger', () => {
  test('день машины: ключ и полночь', () => {
    expect(day).toEqual({ key: '2026-12-18', startMs: new Date(2026, 11, 18).getTime() });
  });

  test('расход дня — по всем транскриптам, с субагентами; сообщение — один раз; чужое не считается', async () => {
    const root = rootWith({
      'p1/s1.jsonl':
        call({ id: 'm1' }) +
        call({ id: 'm1' }) +
        `${JSON.stringify({ type: 'user', timestamp: at(10), message: { content: '"type":"assistant"' } })}\n` +
        call({ id: 'm1' }) +
        call({ id: 'm2', model: 'claude-sonnet-5-5' }) +
        call({ id: 'вчера', ts: at(23, 17) }) +
        call({ id: 'syn', model: '<synthetic>' }) +
        '{"type":"assistant", битая строка\n' +
        `${JSON.stringify({ type: 'assistant', timestamp: at(10), message: { model: 'claude-opus-5-5', usage: { output_tokens: M } } })}\n`,
      'p1/s1/subagents/agent-a.jsonl': call({ id: 'a1', model: 'claude-fable-5-2' }),
      'p2/s2.jsonl': call({ id: 'm1' }),
      'p2/заметки.txt': call({ id: 'не транскрипт' }),
    });
    const usage = await new UsageLedger(root).advance(day);
    expect(usage.usd).toBe(20 + 10 + 40 + 20);
  });

  test('модель основной сессии — последнего вызова за день; субагент не в счёт', async () => {
    const root = rootWith({
      'p1/s1.jsonl': call({ id: 'm1', model: 'claude-fable-5-2' }) + call({ id: 'm2' }),
      'p1/s1/subagents/agent-a.jsonl': call({ id: 'a1', model: 'claude-fable-5-2' }),
      'p2/s2.jsonl': call({ id: 'm3', model: 'claude-fable-5-2' }),
      'p3/s3.jsonl': call({ id: 'вчера', model: 'claude-fable-5-2', ts: at(20, 17) }),
    });
    const usage = await new UsageLedger(root).advance(day);
    expect([...usage.models]).toEqual([
      ['s1', 'claude-opus-5-5'],
      ['s2', 'claude-fable-5-2'],
    ]);
  });

  test('второй проход читает только хвост: дописанное прибавляется, повтор сообщения на стыке — нет', async () => {
    const root = rootWith({ 'p/s.jsonl': call({ id: 'm1' }) });
    const ledger = new UsageLedger(root);
    expect((await ledger.advance(day)).usd).toBe(20);
    expect((await ledger.advance(day)).usd).toBe(20);

    appendFileSync(join(root, 'p/s.jsonl'), call({ id: 'm1' }) + call({ id: 'm2', model: 'claude-fable-5-2' }));
    const usage = await ledger.advance(day);
    expect(usage.usd).toBe(60);
    expect(usage.models.get('s')).toBe('claude-fable-5-2');
  });

  test('недописанная строка ждёт следующего прохода', async () => {
    const line = call({ id: 'm2' });
    const root = rootWith({ 'p/s.jsonl': call({ id: 'm1' }) + line.slice(0, 40) });
    const ledger = new UsageLedger(root);
    expect((await ledger.advance(day)).usd).toBe(20);
    appendFileSync(join(root, 'p/s.jsonl'), line.slice(40));
    expect((await ledger.advance(day)).usd).toBe(40);
  });

  test('состояние переносит счёт между запусками; негодное состояние — счёт с нуля', async () => {
    const root = rootWith({ 'p/s.jsonl': call({ id: 'm1', model: 'claude-fable-5-2' }) });
    const first = new UsageLedger(root);
    await first.advance(day);
    const state = JSON.parse(JSON.stringify(first.toState()));

    appendFileSync(join(root, 'p/s.jsonl'), call({ id: 'm1', model: 'claude-fable-5-2' }));
    const usage = await new UsageLedger(root, state).advance(day);
    expect(usage.usd).toBe(40);
    expect(usage.models.get('s')).toBe('claude-fable-5-2');

    for (const broken of [null, 'строка', { day: day.key }, { day: day.key, files: { x: { offset: 'много' } } }]) {
      expect((await new UsageLedger(root, broken).advance(day)).usd).toBe(40);
    }
  });

  test('файл стал короче (заменён) — пересчёт с начала', async () => {
    const root = rootWith({ 'p/s.jsonl': call({ id: 'm1' }) + call({ id: 'm2' }) });
    const ledger = new UsageLedger(root);
    expect((await ledger.advance(day)).usd).toBe(40);
    truncateSync(join(root, 'p/s.jsonl'));
    appendFileSync(join(root, 'p/s.jsonl'), call({ id: 'm3', model: 'claude-sonnet-5-5' }));
    const usage = await ledger.advance(day);
    expect(usage.usd).toBe(10);
    expect(usage.models.get('s')).toBe('claude-sonnet-5-5');
  });

  test('новый день — счёт с нуля; удалённый за день файл из счёта не уходит', async () => {
    const root = rootWith({ 'p/s.jsonl': call({ id: 'm1' }), 'p/gone.jsonl': call({ id: 'm2' }) });
    const ledger = new UsageLedger(root);
    expect((await ledger.advance(day)).usd).toBe(40);
    rmSync(join(root, 'p/gone.jsonl'));
    expect((await ledger.advance(day)).usd).toBe(40);

    const next = UsageLedger.dayOf(new Date(2026, 11, 19, 9, 0).getTime());
    appendFileSync(join(root, 'p/s.jsonl'), call({ id: 'm9', ts: at(8, 19), model: 'claude-sonnet-5-5' }));
    utimesSync(join(root, 'p/s.jsonl'), new Date(2026, 11, 19, 8, 0), new Date(2026, 11, 19, 8, 0));
    const usage = await ledger.advance(next);
    expect(usage.usd).toBe(10);
    expect(ledger.toState().day).toBe('2026-12-19');
  });

  test('файл, не менявшийся сегодня, не читается; каталога нет — ноль', async () => {
    const root = rootWith({ 'p/old.jsonl': call({ id: 'm1' }) });
    const yesterday = new Date(2026, 11, 17, 12, 0);
    utimesSync(join(root, 'p/old.jsonl'), yesterday, yesterday);
    const today = UsageLedger.dayOf(Date.now());
    expect((await new UsageLedger(root).advance(today)).usd).toBe(0);
    expect(await new UsageLedger(join(root, 'нет')).advance(day)).toEqual({ usd: 0, models: new Map() });
  });
});

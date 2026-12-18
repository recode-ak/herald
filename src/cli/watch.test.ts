import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AgentService } from '../app/agent.ts';
import { HostService } from '../app/host.ts';
import { FakeTelegram } from '../app/telegram.fake.ts';
import { ManualClock, NUR_CHAT, SeqIds } from '../app/testkit.fake.ts';
import { Waiter } from '../app/waiter.ts';
import { Access } from '../domain/access.ts';
import { HttpApi } from '../http/api.ts';
import { SqliteStore } from '../infra/sqlite-store.ts';
import { SystemClock } from '../infra/system.ts';
import type { LiveSession } from '../watch/claude-sessions.ts';
import { Cli } from './cli.ts';
import { WatchPass } from './watch.ts';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const MIN = 60_000;
const RULE = '─'.repeat(80);
const SCREEN = [RULE, ' Bash command', ' rm -rf build', '', ' Do you want to proceed?', ' ❯ 1. Yes'].join('\n');

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'herald-watch-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Вызов модели в транскрипте: Opus — $20 за 1M выходных токенов. */
function call(id: string, model: string, at: number, out = 1_000_000): string {
  return `${JSON.stringify({
    type: 'assistant',
    timestamp: new Date(at).toISOString(),
    message: { id, model, usage: { output_tokens: out } },
  })}\n`;
}

function write(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

function setup(now = new Date(2026, 11, 18, 15, 0).getTime()) {
  const dir = tempDir();
  const usageRoot = join(dir, 'projects');
  const statePath = join(dir, 'state', 'watch.json');
  const clock = new ManualClock(now);
  const sent: string[] = [];
  const tmuxCalls: string[][] = [];
  const k = {
    dir,
    usageRoot,
    statePath,
    clock,
    sent,
    tmuxCalls,
    sessions: [] as LiveSession[],
    /** Ответы tmux по первой команде; `Error` — сбой. */
    tmux: { 'list-panes': '%5 agents:2\n%6 agents:3\n', 'capture-pane': SCREEN } as Record<string, string | Error>,
    notifyError: undefined as Error | undefined,
    limits: { waitMs: 10 * MIN, dailyUsd: 450 },
    pass: () =>
      new WatchPass({
        sessions: { list: () => k.sessions },
        usageRoot,
        statePath,
        tmux: async (args) => {
          tmuxCalls.push(args);
          const answer = k.tmux[args[0] as string];
          if (answer instanceof Error) throw answer;
          return answer;
        },
        notify: async (text) => {
          if (k.notifyError) throw k.notifyError;
          sent.push(text);
        },
        clock,
        limits: k.limits,
      }),
    state: () => JSON.parse(readFileSync(statePath, 'utf8')) as { told: string[]; ledger: { day: string } },
  };
  return k;
}

const waiting = (now: number, minutes: number): LiveSession => ({
  pid: 101,
  sessionId: 's-core',
  cwd: '/home/u/dev/dmg-core',
  name: 'Трек 45',
  tmuxSession: 'agents',
  pane: '%5',
  status: 'waiting',
  waitingFor: 'permission prompt',
  statusSince: now - minutes * MIN,
});

describe('WatchPass', () => {
  test('проход: ждущее окно с диалогом, окно на Fable и расход — три уведомления, ключи в состоянии', async () => {
    const k = setup();
    const now = k.clock.now();
    k.limits = { waitMs: 10 * MIN, dailyUsd: 50 };
    k.sessions = [
      waiting(now, 12),
      {
        pid: 102,
        sessionId: 's-herald',
        cwd: '/home/u/dev/tools/herald',
        tmuxSession: 'agents',
        pane: '%6',
        status: 'busy',
      },
      { pid: 103, sessionId: 's-polis', cwd: '/home/u/dev/polis', status: 'idle', statusSince: now - 300 * MIN },
    ];
    write(join(k.usageRoot, 'p1/s-core.jsonl'), call('m1', 'claude-opus-5-5', now - MIN));
    write(join(k.usageRoot, 'p2/s-herald.jsonl'), call('m2', 'claude-fable-5-2', now - MIN));
    write(join(k.usageRoot, 'p3/s-polis.jsonl'), call('m3', 'claude-sonnet-5-5', now - MIN, 100_000));

    const report = await k.pass().run();

    expect(k.sent).toEqual([
      '⏸ Окно ждёт подтверждения 12 мин: **dmg-core** «Трек 45» (tmux `agents:2`)\n\n```\nBash command\nrm -rf build\n```',
      '🟣 На Fable работает окно: **herald** (tmux `agents:3`)\n\nПравило: Fable — только по твоему решению и только субагентом. Это напоминание, не запрет.',
      '💸 Расход за сегодня — $61 при ориентире $50 (все проекты, в ценах API).\n\nНовые тяжёлые треки и пробы не открывать, Fable не включать.',
    ]);
    expect(report).toEqual({ ok: true, windows: 3, waiting: 1, fable: 1, spentUsd: 61, notices: k.sent });
    expect(k.state().told).toEqual([`wait:101:${now - 12 * MIN}`, 'fable:102:2026-12-18', 'spend:2026-12-18']);
    expect(k.state().ledger.day).toBe('2026-12-18');
    // Экран снимается только у ждущего окна.
    expect(k.tmuxCalls.filter((c) => c[0] === 'capture-pane')).toEqual([['capture-pane', '-p', '-t', '%5']]);
  });

  test('следующий проход о том же молчит; окно пошло дальше и встало снова — уведомление снова', async () => {
    const k = setup();
    const now = k.clock.now();
    k.sessions = [waiting(now, 12)];
    await k.pass().run();
    expect(k.sent).toHaveLength(1);

    k.clock.advance(5 * MIN);
    expect((await k.pass().run()).notices).toEqual([]);
    expect(k.sent).toHaveLength(1);

    k.sessions = [{ ...waiting(now, 0), status: 'busy' }];
    await k.pass().run();
    expect(k.state().told).toEqual([]);

    k.clock.advance(20 * MIN);
    k.sessions = [waiting(k.clock.now(), 11)];
    await k.pass().run();
    expect(k.sent).toHaveLength(2);
  });

  test('ожидание короче порога и статус без момента начала — молчит', async () => {
    const k = setup();
    const { statusSince: _, ...unknownSince } = waiting(k.clock.now(), 30);
    k.sessions = [waiting(k.clock.now(), 9), { ...unknownSince, pid: 105 }];
    const report = await k.pass().run();
    expect(report).toMatchObject({ ok: true, windows: 2, waiting: 1, notices: [] });
    expect(k.sent).toEqual([]);
  });

  test('уведомление не доставлено — ok: false, ключ не запомнен, следующий проход повторит', async () => {
    const k = setup();
    k.sessions = [waiting(k.clock.now(), 12)];
    k.notifyError = new Error('сервер недоступен');
    const report = await k.pass().run();
    expect(report).toMatchObject({ ok: false, errors: ['сервер недоступен'] });
    expect(k.state().told).toEqual([]);

    k.notifyError = undefined;
    expect((await k.pass().run()).ok).toBe(true);
    expect(k.sent).toHaveLength(1);
  });

  test('--dry-run: уведомления — в отчёте, без отправки и без записи состояния', async () => {
    const k = setup();
    k.sessions = [waiting(k.clock.now(), 12)];
    const report = await k.pass().run({ dryRun: true });
    expect(report.notices).toHaveLength(1);
    expect(k.sent).toEqual([]);
    expect(existsSync(k.statePath)).toBe(false);
  });

  test('tmux не отвечает — место по имени сессии tmux, без диалога; окно вне tmux — без экрана', async () => {
    const k = setup();
    k.tmux = { 'list-panes': new Error('no server'), 'capture-pane': new Error('no server') };
    const { tmuxSession: _s, pane: _p, ...bare } = waiting(k.clock.now(), 12);
    k.sessions = [waiting(k.clock.now(), 12), { ...bare, pid: 106 }];
    await k.pass().run();
    expect(k.sent).toEqual([
      '⏸ Окно ждёт подтверждения 12 мин: **dmg-core** «Трек 45» (tmux `agents`)',
      '⏸ Окно ждёт подтверждения 12 мин: **dmg-core** «Трек 45» (pid 106)',
    ]);
  });

  test('расход копится между проходами дозаписью; битое состояние — счёт с нуля, без падения', async () => {
    const k = setup();
    const now = k.clock.now();
    const path = join(k.usageRoot, 'p/s.jsonl');
    write(path, call('m1', 'claude-opus-5-5', now - MIN));
    expect((await k.pass().run()).spentUsd).toBe(20);
    write(path, call('m1', 'claude-opus-5-5', now - MIN) + call('m2', 'claude-opus-5-5', now));
    expect((await k.pass().run()).spentUsd).toBe(40);

    writeFileSync(k.statePath, '{ битый');
    expect((await k.pass().run()).spentUsd).toBe(40);
    writeFileSync(k.statePath, JSON.stringify({ told: 'не список', ledger: 5 }));
    expect((await k.pass().run()).spentUsd).toBe(40);
  });
});

describe('herald watch', () => {
  function server() {
    const clock = new SystemClock();
    const telegram = new FakeTelegram();
    const deps = {
      store: SqliteStore.open(':memory:'),
      telegram,
      access: Access.parse('nur:t-nur', `nur:${NUR_CHAT}`),
      clock,
      ids: new SeqIds(),
      waiter: new Waiter(clock),
      timeZone: 'Asia/Oral',
    };
    const api = new HttpApi({
      agent: new AgentService(deps),
      host: new HostService(deps),
      access: deps.access,
      maxWaitMs: 40,
    }).listen({ port: 0, hostname: '127.0.0.1' });
    cleanup.push(() => api.stop(true));
    const dir = tempDir();
    const config = join(dir, 'config.json');
    writeFileSync(config, JSON.stringify({ watch: { waitMinutes: 2 } }));
    const env = {
      HOME: dir,
      HERALD_CONFIG: config,
      HERALD_URL: `http://127.0.0.1:${api.port}`,
      HERALD_TOKEN: 't-nur',
      HERALD_HOST: 'laptop',
      CLAUDE_CONFIG_DIR: join(dir, 'claude'),
      XDG_STATE_HOME: join(dir, 'state'),
    };
    const run = async (args: string[], extraEnv: Record<string, string> = {}) => {
      let stdout = '';
      let stderr = '';
      const code = await new Cli({
        env: { ...env, ...extraEnv },
        cwd: dir,
        clock,
        out: (s) => {
          stdout += s;
        },
        err: (s) => {
          stderr += s;
        },
        tmux: async (args) => (args[0] === 'list-panes' ? '%5 agents:2\n' : SCREEN),
      }).run(args);
      return { code, stdout, stderr, json: stdout.startsWith('{') ? JSON.parse(stdout) : undefined };
    };
    /** Файл сессии живого процесса — этого теста. */
    const session = (extra: Record<string, unknown>) => {
      const procStart = readFileSync('/proc/self/stat', 'utf8').split(') ').at(-1)?.split(' ')[19];
      write(
        join(dir, 'claude', 'sessions', `${process.pid}.json`),
        JSON.stringify({ pid: process.pid, procStart, sessionId: 's1', cwd: '/home/u/dev/herald', ...extra }),
      );
    };
    return { dir, env, telegram, run, session };
  }

  test('проход по файлам машины: уведомление уходит от сессии «сторож», порог — из настроек, состояние — в XDG_STATE_HOME', async () => {
    const k = server();
    k.session({
      tmux: 'agents:@7.%5',
      status: 'waiting',
      waitingFor: 'permission prompt',
      statusUpdatedAt: Date.now() - 3 * MIN,
    });
    const r = await k.run(['watch']);
    expect(r).toMatchObject({ code: 0, json: { ok: true, windows: 1, waiting: 1, fable: 0, spentUsd: 0 } });
    expect(k.telegram.last(NUR_CHAT)?.text).toBe(
      '[laptop · сторож]\n⏸ Окно ждёт подтверждения 3 мин: **herald** (tmux `agents:2`)\n\n```\nBash command\nrm -rf build\n```',
    );
    expect(existsSync(join(k.dir, 'state', 'herald', 'watch.json'))).toBe(true);

    const again = await k.run(['watch']);
    expect(again.json.notices).toEqual([]);
  });

  test('--session меняет имя сессии; --dry-run работает без сервера и ничего не шлёт', async () => {
    const k = server();
    k.session({ status: 'waiting', waitingFor: 'permission prompt', statusUpdatedAt: Date.now() - 3 * MIN });
    const dry = await k.run(['watch', '--dry-run'], { HERALD_URL: '', HERALD_TOKEN: '' });
    expect(dry.code).toBe(0);
    expect(dry.json.notices).toHaveLength(1);
    expect(k.telegram.last(NUR_CHAT)).toBeUndefined();

    await k.run(['watch', '--session', 'watchdog']);
    expect(k.telegram.last(NUR_CHAT)?.text.startsWith('[laptop · watchdog]\n')).toBe(true);
  });

  test('сервер недоступен — код 1 и причина в stderr; лишний аргумент и негодный порог — ошибка', async () => {
    const k = server();
    k.session({ status: 'waiting', waitingFor: 'permission prompt', statusUpdatedAt: Date.now() - 3 * MIN });
    const down = await k.run(['watch'], { HERALD_URL: 'http://127.0.0.1:1' });
    expect(down.code).toBe(1);
    expect(down.json).toMatchObject({ ok: false });
    expect(down.stderr).toContain('herald watch: не доставлено');

    expect((await k.run(['watch', 'лишнее'])).code).toBe(1);
    writeFileSync(k.env.HERALD_CONFIG, JSON.stringify({ watch: { dailyUsd: 0 } }));
    const bad = await k.run(['watch']);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain('watch.dailyUsd');
  });
});

import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeSessions } from './claude-sessions.ts';

const dirWith = (files: Record<string, string>): string => {
  const dir = mkdtempSync(join(tmpdir(), 'herald-sessions-'));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
};

const waiting = {
  pid: 3984536,
  sessionId: '7b4fa8fb-7498-4df7-b04c-618371ba360d',
  cwd: '/home/nur/.cache/herald-probes/watch',
  procStart: '106623642',
  kind: 'interactive',
  tmux: 'herald-probe:@127.%145',
  name: 'Проверка доступности example.com',
  status: 'waiting',
  statusUpdatedAt: 1797604423796,
  waitingFor: 'permission prompt',
};

describe('ClaudeSessions', () => {
  test('файл сессии → окно: pid, сессия, каталог, название, tmux, статус и с какого момента', () => {
    const dir = dirWith({ '3984536.json': JSON.stringify(waiting) });
    expect(new ClaudeSessions(dir, () => true).list()).toEqual([
      {
        pid: 3984536,
        sessionId: '7b4fa8fb-7498-4df7-b04c-618371ba360d',
        cwd: '/home/nur/.cache/herald-probes/watch',
        name: 'Проверка доступности example.com',
        tmuxSession: 'herald-probe',
        pane: '%145',
        status: 'waiting',
        waitingFor: 'permission prompt',
        statusSince: 1797604423796,
      },
    ]);
  });

  test('без tmux, названия и статуса — только обязательное; порядок — по pid', () => {
    const dir = dirWith({
      '20.json': JSON.stringify({ pid: 20, sessionId: 'b', cwd: '/w/b', status: 'idle', statusUpdatedAt: 5 }),
      '3.json': JSON.stringify({ pid: 3, sessionId: 'a', cwd: '/w/a' }),
    });
    expect(new ClaudeSessions(dir, () => true).list()).toEqual([
      { pid: 3, sessionId: 'a', cwd: '/w/a' },
      { pid: 20, sessionId: 'b', cwd: '/w/b', status: 'idle', statusSince: 5 },
    ]);
  });

  test('пропускаются: мёртвый процесс, не JSON, файл без pid или сессии, чужие файлы', () => {
    const asked: [number, string | undefined][] = [];
    const dir = dirWith({
      '1.json': JSON.stringify({ pid: 1, sessionId: 'dead', cwd: '/w', procStart: '77' }),
      '2.json': '{ не json',
      '3.json': JSON.stringify({ sessionId: 'no-pid', cwd: '/w' }),
      '4.json': JSON.stringify({ pid: 4, cwd: '/w' }),
      '5.json': JSON.stringify([1, 2]),
      '6.abc.key': 'секрет',
      '7.json': JSON.stringify({ pid: 7, sessionId: 'live', cwd: '/w', procStart: '99' }),
    });
    const sessions = new ClaudeSessions(dir, (pid, procStart) => {
      asked.push([pid, procStart]);
      return pid === 7;
    });
    expect(sessions.list().map((s) => s.sessionId)).toEqual(['live']);
    expect(asked.sort((a, b) => a[0] - b[0])).toEqual([
      [1, '77'],
      [7, '99'],
    ]);
  });

  test('каталога нет — пусто', () => {
    expect(new ClaudeSessions(join(tmpdir(), 'herald-нет-такого'), () => true).list()).toEqual([]);
  });

  test('каталог — из CLAUDE_CONFIG_DIR, иначе ~/.claude', () => {
    expect(ClaudeSessions.dirOf({ HOME: '/home/u' })).toBe('/home/u/.claude/sessions');
    expect(ClaudeSessions.dirOf({ HOME: '/home/u', CLAUDE_CONFIG_DIR: '/etc/claude' })).toBe('/etc/claude/sessions');
  });

  test('жив ли процесс: свой — да, с чужим временем старта — нет, завершённый — нет', () => {
    const start = readFileSync('/proc/self/stat', 'utf8').split(') ').at(-1)?.split(' ')[19];
    expect(ClaudeSessions.systemAlive(process.pid, start)).toBe(true);
    expect(ClaudeSessions.systemAlive(process.pid)).toBe(true);
    expect(ClaudeSessions.systemAlive(process.pid, '1')).toBe(false);
    const gone = spawnSync('true').pid;
    expect(ClaudeSessions.systemAlive(gone)).toBe(false);
  });
});

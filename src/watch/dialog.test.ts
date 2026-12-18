import { describe, expect, test } from 'bun:test';
import { ConfirmDialog } from './dialog.ts';

const RULE = '─'.repeat(100);
const DASHES = '╌'.repeat(100);

/** Экран Claude Code 2.1.352 с диалогом подтверждения команды (`capture-pane -p`). */
const PERMISSION = [
  ' ▐▛███▛█   Claude Code v2.1.352',
  '',
  '❯ Выполни одну bash-команду',
  '',
  '● Bash(curl -s https://example.com -o /dev/null && echo ok)',
  '  ⎿  Waiting…',
  '',
  RULE,
  ' Bash command',
  ' Fetch example.com silently and print ok on success',
  '',
  DASHES,
  ' curl -s https://example.com -o /dev/null && echo ok',
  DASHES,
  '',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  '   2. Yes, and don’t ask again for: curl -s https://example.com -o /dev/null',
  '   3. Yes, and switch to auto mode · auto mode handles these prompts for you',
  '   4. No',
  '',
  ' tab to amend · ctrl+x r to report unwanted prompt · esc to cancel',
  '',
].join('\n');

describe('ConfirmDialog', () => {
  test('диалог подтверждения: что спрашивают — от рамки до вопроса, без линий и пустых строк', () => {
    expect(ConfirmDialog.textOf(PERMISSION)).toBe(
      [
        'Bash command',
        'Fetch example.com silently and print ok on success',
        'curl -s https://example.com -o /dev/null && echo ok',
      ].join('\n'),
    );
  });

  test('берётся последняя рамка: линии выше — история окна', () => {
    const screen = [
      RULE,
      '❯ старый ввод',
      RULE,
      'вывод',
      RULE,
      ' Edit file',
      ' src/a.ts',
      ' Do you want to make this edit?',
    ].join('\n');
    expect(ConfirmDialog.textOf(screen)).toBe('Edit file\nsrc/a.ts');
  });

  test('без вопроса «Do you want» — до первого варианта выбора; без вариантов — всё под рамкой', () => {
    const question = [RULE, ' Какой вариант?', '', ' ❯ 1. Первый', '   2. Второй', ' Enter to select'].join('\n');
    expect(ConfirmDialog.textOf(question)).toBe('Какой вариант?');
    expect(ConfirmDialog.textOf([RULE, ' строка 1', ' строка 2'].join('\n'))).toBe('строка 1\nстрока 2');
  });

  test('вопрос агента (AskUserQuestion): заголовок и текст без черты слева — до вариантов', () => {
    const screen = [
      '  Одна правка меняет утверждённую строку, поэтому спрашиваю тебя:',
      RULE,
      '  Ask · Строка ввода',
      '  │ Отзывы (п4): ты утвердил строку ввода.',
      '  │ Дописать?',
      '',
      '  ❯ 1. Дописать (Recommended)',
      '       Студенту: «…»',
      '    2. Как утверждено',
      '  ↑/↓ to navigate · enter to select · esc to cancel',
    ].join('\n');
    expect(ConfirmDialog.textOf(screen)).toBe('Ask · Строка ввода\nОтзывы (п4): ты утвердил строку ввода.\nДописать?');
  });

  test('рамки нет или под ней пусто — нет текста', () => {
    expect(ConfirmDialog.textOf('просто вывод\nбез рамки')).toBeUndefined();
    expect(ConfirmDialog.textOf(`${RULE}\n\n ${DASHES}\n`)).toBeUndefined();
    expect(ConfirmDialog.textOf('')).toBeUndefined();
  });
});

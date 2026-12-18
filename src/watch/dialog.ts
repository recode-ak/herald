/**
 * Что спрашивает диалог Claude Code на экране панели (`capture-pane -p`): текст от рамки диалога до вопроса
 * «Do you want…» или до вариантов выбора — вид действия, описание и сама команда; у вопроса агента — его текст. Раскладка — Claude Code 2.1.352: диалог занимает низ
 * экрана и начинается сплошной линией. Экран иной — текст выйдет длиннее или его не будет: сторожу он нужен
 * только для подсказки человеку, само ожидание он узнаёт из файла сессии.
 */
// biome-ignore lint/complexity/noStaticOnlyClass: правило проекта — класс с зоной ответственности вместо россыпи функций
export class ConfirmDialog {
  /** Рамка диалога — сплошная линия во всю ширину. */
  private static readonly RULE = /^─{10,}$/;
  /** Линии внутри диалога: сплошные и пунктирные. */
  private static readonly LINE = /^[─╌]+$/;
  private static readonly QUESTION = /^Do you want\b/;
  private static readonly FIRST_OPTION = /^(❯\s*)?1\.\s/;

  static textOf(screen: string): string | undefined {
    // Текст вопроса агента идёт с чертой слева («│ …») — она убирается.
    const lines = screen.split('\n').map((line) => line.trim().replace(/^│\s?/, ''));
    const top = lines.findLastIndex((line) => ConfirmDialog.RULE.test(line));
    if (top < 0) return undefined;
    const body = lines.slice(top + 1);
    let end = body.findIndex((line) => ConfirmDialog.QUESTION.test(line));
    if (end < 0) end = body.findIndex((line) => ConfirmDialog.FIRST_OPTION.test(line));
    const text = (end < 0 ? body : body.slice(0, end))
      .filter((line) => line && !ConfirmDialog.LINE.test(line))
      .join('\n');
    return text || undefined;
  }
}

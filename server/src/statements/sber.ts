// Разбор выписки: СберБанк. Дата изменения этого файла показывается в настройках как дата разбора банка.
import { DATE_RE, isoDate, joinLines, ruMoney, segment, StatementError, type Item, type ParsedStatement } from './common.js';
import { checkTotals, finish, norm, sameLine, valueRightOf, type Row } from './shared.js';

const SBER_NOISE_RE = /^(Продолжение на следующей|Действителен|Для проверки подлинности|\d\. (Зайдите|Нажмите|Получите)|\* Предоставляя)/;

export function parseSber(raw: Item[]): ParsedStatement {
  const items = norm(raw).filter((i) => !SBER_NOISE_RE.test(i.text));
  const fullText = items.map((i) => i.text).join(' ');
  const account = /•{2,}\s?(\d{4})/.exec(fullText)?.[1] ?? /\*{4}(\d{4})/.exec(fullText)?.[1] ?? '';
  const start = items.find((i) => i.text === 'Расшифровка операций');
  if (!start) throw new StatementError('В файле не найдена таблица операций.');
  const after = (i: Item) => i.page > start.page || (i.page === start.page && i.y < start.y);

  // Первая строка операции: дата и время
  const anchors = items.filter((i) => after(i) && i.x < 80 && DATE_RE.test(i.text) && items.some((o) => sameLine(o, i) && o.x > 80 && o.x < 140 && /^\d{2}:\d{2}$/.test(o.text)));
  const rows: Row[] = [];
  let unreadable = 0;
  for (const [anchor, cells] of segment(items.filter(after), anchors, 45)) {
    const amountCell = cells.find((c) => sameLine(c, anchor) && c.x > 360 && c.x < 480 && /^\+?\d{1,3}(?: \d{3})*,\d{2}$/.test(c.text));
    const category = joinLines(cells.filter((c) => sameLine(c, anchor) && c.x > 140 && c.x < 360));
    if (!amountCell || !category) {
      unreadable++;
      continue;
    }
    // В выписке Сбербанка списание без знака, зачисление с «+»
    const value = ruMoney(amountCell.text.replace('+', ''));
    const amount = amountCell.text.startsWith('+') ? value : -value;
    const below = cells.filter((c) => c.y < anchor.y - 2);
    const description = joinLines(below.filter((c) => c.x > 140 && c.x < 360))
      .replace(/\.?\s*Операция по карте\s*\*+\d{4}\.?$/, '')
      .replace(/\s*Зачисление перевода на карту .*$/, '')
      .trim();
    const opSum = joinLines(below.filter((c) => c.x >= 360 && c.x < 480));
    const foreign = opSum ? ` (${opSum})` : '';

    let op: string;
    let details = description || category;
    if (/^Перевод/i.test(category)) op = category;
    else if (/Выдача наличных/i.test(category)) op = 'Снятие наличных';
    else if (/Внесение наличных/i.test(category)) op = 'Пополнение наличными';
    else if (/Возврат|отмена/i.test(category)) {
      op = 'Покупка · возврат';
      details = `Возврат. ${details}`;
    } else op = `${amount > 0 ? 'Пополнение' : 'Покупка'} · ${category}`;
    rows.push({ bank: 'sber', account, date: isoDate(anchor.text), amount, currency: 'RUB', op, details: details + foreign, pending: false });
  }

  const income = valueRightOf(items, 'Пополнение', /^\d{1,3}(?: \d{3})*,\d{2}$/, start);
  const spent = valueRightOf(items, 'Списание', /^\d{1,3}(?: \d{3})*,\d{2}$/, start);
  return finish('sber', account, rows, checkTotals(rows, 'RUB', income, spent, ['Пополнение', 'Списание']), unreadable);
}


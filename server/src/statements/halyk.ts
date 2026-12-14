// Разбор выписки: Halyk Bank. Дата изменения этого файла показывается в настройках как дата разбора банка.
import { DATE_RE, formatMoney, isoDate, joinLines, ruMoney, RU_MONEY_RE, segment, totalsWarning, type Item, type ParsedStatement } from './common.js';
import { checkTotals, finish, norm, sameLine, type Row } from './shared.js';

export function parseHalyk(raw: Item[]): ParsedStatement {
  const items = norm(raw);
  // Валюта → номер счёта из шапки
  const accounts = new Map<string, string>();
  for (const i of items) {
    const m = /^Номер счета ([A-Z]{3}): (KZ\w+)/.exec(i.text);
    if (m) accounts.set(m[1], m[2]);
  }
  const fullText = items.map((i) => i.text).join(' ');
  const account = /\*{4,}(\d{4})/.exec(fullText)?.[1] ?? [...accounts.values()][0]?.slice(-4) ?? '';
  const fallbackCurrency = accounts.has('USD') ? 'USD' : ([...accounts.keys()][0] ?? 'KZT');

  // Строка операции: две даты подряд (проведения и обработки)
  const anchors = items.filter((i) => i.x < 60 && DATE_RE.test(i.text) && items.some((o) => sameLine(o, i) && o.x > 60 && o.x < 110 && DATE_RE.test(o.text)));
  const table = items.filter((i) => i.y > 45 && !/^(Место печати|Выписка по счету|Выписка действительна)/.test(i.text));

  const rows: Row[] = [];
  let unreadable = 0;
  for (const [anchor, cells] of segment(table, anchors, 45)) {
    const money = cells.filter((c) => c.x > 200 && c.x < 480 && RU_MONEY_RE.test(c.text)).sort((a, b) => a.x - b.x);
    const opCurrency = cells.find((c) => c.x > 255 && c.x < 310 && /^[A-Z]{3}$/.test(c.text))?.text;
    if (money.length < 4 || !opCurrency) {
      unreadable++;
      continue;
    }
    const [opMoney, inMoney, outMoney, feeMoney] = money;
    const accountCell = cells.filter((c) => c.x > 480).map((c) => c.text).join(' ');
    const accountCurrency = /\(([A-Z]{3})\)/.exec(accountCell)?.[1] ?? (accounts.has(opCurrency) ? opCurrency : fallbackCurrency);
    const description = joinLines(cells.filter((c) => c.x > 105 && c.x < 220 && !RU_MONEY_RE.test(c.text)));
    const amount = ruMoney(inMoney.text) + ruMoney(outMoney.text);
    const fee = ruMoney(feeMoney.text);
    const opAmount = ruMoney(opMoney.text);
    const foreign = opCurrency !== accountCurrency ? ` (${formatMoney(opAmount, opCurrency)})` : '';

    let op = 'Разное';
    let details = description;
    if (/^Операция оплаты у коммерсанта/i.test(description)) {
      op = 'Покупка';
      details = description.replace(/^Операция оплаты у коммерсанта\s*/i, '');
    } else if (/Автоконвертация/i.test(description)) {
      details = `Автоконвертация между своими счетами`;
    } else if (/Возврат|Отмена/i.test(description)) {
      op = 'Покупка';
      details = `Возврат. ${description}`;
    } else if (/Снятие|наличн/i.test(description)) op = 'Снятие';
    else if (/Поступление|Пополнение|Зачисление/i.test(description)) op = 'Пополнение';
    else if (/Перевод/i.test(description)) op = 'Перевод';

    const base = { bank: 'halyk' as const, account, date: isoDate(anchor.text), currency: accountCurrency, pending: false };
    if (amount !== 0) rows.push({ ...base, amount, op, details: details + foreign });
    if (fee !== 0) rows.push({ ...base, amount: -Math.abs(fee), op: 'Разное', details: `Комиссия банка: ${details}` });
    if (amount === 0 && fee === 0) unreadable++;
  }

  // Итоги «Всего:» по каждой валюте: приход, расход, комиссия
  const warnings: string[] = [];
  const total = items.find((i) => i.text === 'Всего:');
  const firstAnchor = anchors[0];
  if (total && firstAnchor) {
    for (const label of items.filter((i) => i.page === total.page && i.y < total.y && i.y > firstAnchor.y && /^[A-Z]{3}$/.test(i.text) && i.x < 60)) {
      const values = items.filter((o) => sameLine(o, label) && o.x > label.x && RU_MONEY_RE.test(o.text)).sort((a, b) => a.x - b.x).map((o) => ruMoney(o.text));
      if (values.length < 2) continue;
      const fees = rows.filter((r) => r.currency === label.text && r.details.startsWith('Комиссия банка')).reduce((s, r) => s - r.amount, 0);
      warnings.push(...checkTotals(rows.filter((r) => !r.details.startsWith('Комиссия банка')), label.text, values[0], -values[1], [`Приход ${label.text}`, `Расход ${label.text}`]));
      if (values[2] !== undefined) {
        const w = totalsWarning(`Комиссия ${label.text}`, Math.abs(values[2]), fees, label.text);
        if (w) warnings.push(w);
      }
    }
  }
  return finish('halyk', account, rows, warnings, unreadable);
}


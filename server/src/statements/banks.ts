// Разбор выписок Halyk, Сбербанка и Альфа-Банка. Kaspi и Freedom разбираются в parse.ts.
import {
  DATE_RE,
  formatMoney,
  isoDate,
  joinLines,
  ruMoney,
  RU_MONEY_RE,
  segment,
  StatementError,
  totalsWarning,
  withHashes,
  type Item,
  type ParsedStatement,
  type StatementRow,
} from './common.js';

type Row = Omit<StatementRow, 'hash'>;

const norm = (items: Item[]): Item[] => items.map((i) => ({ ...i, text: i.text.replace(/[  ]/g, ' ').replace(/\s+/g, ' ').trim() }));
const sameLine = (a: Item, b: Item) => a.page === b.page && Math.abs(a.y - b.y) < 2;

function finish(bank: StatementRow['bank'], account: string, rows: Row[], warnings: string[], unreadable: number): ParsedStatement {
  if (!rows.length && !unreadable) throw new StatementError('В файле не найдено ни одной операции.');
  if (unreadable) warnings.push(`Не удалось прочитать строк: ${unreadable}. Проверь их вручную по выписке.`);
  rows.sort((a, b) => a.date.localeCompare(b.date));
  const hashed = withHashes(rows);
  return { bank, account, rows: hashed, pendingCount: 0, warnings };
}

/** Сумма положительных и отрицательных строк против итогов банка. */
function checkTotals(rows: Row[], currency: string, income: number | undefined, spent: number | undefined, labels: [string, string]): string[] {
  const own = rows.filter((r) => r.currency === currency);
  const plus = own.filter((r) => r.amount > 0).reduce((s, r) => s + r.amount, 0);
  const minus = own.filter((r) => r.amount < 0).reduce((s, r) => s - r.amount, 0);
  return [
    income === undefined ? null : totalsWarning(labels[0], income, plus, currency),
    spent === undefined ? null : totalsWarning(labels[1], spent, minus, currency),
  ].filter((w): w is string => !!w);
}

/** Значение справа от подписи в шапке выписки. */
function valueRightOf(items: Item[], label: string, re: RegExp, before?: Item): number | undefined {
  for (const item of items) {
    if (item.text !== label) continue;
    if (before && (item.page > before.page || (item.page === before.page && item.y <= before.y))) continue;
    const value = items.find((o) => sameLine(o, item) && o.x > item.x && re.test(o.text));
    if (value) return ruMoney(value.text);
  }
  return undefined;
}

// ---------------------------------------------------------------- Halyk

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

// ---------------------------------------------------------------- Сбербанк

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

// ---------------------------------------------------------------- Альфа-Банк

const ALFA_NOISE_RE = /(Уполномоченное лицо|подпись сотрудника|Ф\.И\.О\. сотрудника|^Страница$|^из$)/;

function alfaCurrency(code: string): string {
  return code === 'RUR' ? 'RUB' : code;
}

const cleanSite = (name: string) => name.replace(/^https?\s*(?:\/\/)?\s*(?:www\.?)?/i, '').trim();

function alfaRow(description: string, amount: number, accountCurrency: string): { op: string; details: string; date?: string } {
  const text = description.replace(/\s*Без НДС\.?/g, '').trim();
  let m = /^Операция по карте: [^,]*, на сумму: ([\d.]+) ([A-Z]{3}), дата совершения операции: (\d{2}\.\d{2}\.\d{2}), место совершения операции: (.+)$/.exec(text);
  if (m) {
    const place = m[4].split('\\').pop()!.replace(/\s*MCC\d+\s*$/, '').trim();
    const currency = alfaCurrency(m[2]);
    const foreign = currency !== accountCurrency ? ` (${m[1]} ${currency})` : '';
    // CARD2CARD: перевод с карты на карту другого банка, у него может быть встречная строка
    const op = /CARD2CARD/i.test(place) ? 'Перевод' : 'Покупка';
    return { op, details: `${amount > 0 && op === 'Покупка' ? 'Возврат. ' : ''}${place}${foreign}`, date: isoDate(m[3]) };
  }
  if (/Возврат через Систему быстрых платежей/.test(text)) return { op: 'Покупка', details: 'Возврат через СБП' };
  m = /^Платеж \S+ в пользу ([^,]+)/.exec(text);
  if (m) return { op: 'Платеж', details: m[1].trim() };
  m = /^Платеж \S+ в (.+?) через Систему быстрых платежей/.exec(text);
  if (m) return { op: 'Платеж', details: `${cleanSite(m[1])} (СБП)` };
  m = /^Перевод \S+ через Систему быстрых платежей (на|от) ([+\d ()-]*\d)\.?\s*(.*)$/.exec(text);
  if (m) return { op: 'Перевод', details: `СБП ${m[1]} ${m[2]}${m[3] ? `. ${m[3]}` : ''}` };
  if (/^Ком\.? ?за/i.test(text)) return { op: 'Разное', details: 'Комиссия банка за перевод' };
  // Номер операции в начале описания только мешает узнавать повторы
  const plain = text.replace(/^(Перевод|Платеж) [A-Z0-9]{10,} /, '$1 ');
  if (/перевод/i.test(plain)) return { op: 'Перевод', details: plain };
  return { op: 'Разное', details: plain };
}

export function parseAlfa(raw: Item[]): ParsedStatement {
  // Подпись сотрудника внизу каждой страницы и всё ниже неё к операциям не относится
  const all = norm(raw);
  const signatureY = new Map<number, number>();
  for (const i of all) if (/^Уполномоченное лицо$/.test(i.text)) signatureY.set(i.page, i.y);
  const items = all.filter((i) => !ALFA_NOISE_RE.test(i.text) && !(i.y < (signatureY.get(i.page) ?? -Infinity) + 15));
  const accountLabel = items.find((i) => i.text === 'Номер счета');
  const accountNumber = accountLabel ? items.find((o) => sameLine(o, accountLabel) && o.x > accountLabel.x)?.text ?? '' : '';
  const account = accountNumber.slice(-4);
  const currencyLabel = items.find((i) => i.text === 'Валюта счета');
  const currency = alfaCurrency((currencyLabel && items.find((o) => sameLine(o, currencyLabel) && o.x > currencyLabel.x)?.text) || 'RUR');

  // Строка операции: дата проводки и код операции
  const anchors = items.filter((i) => i.x < 80 && DATE_RE.test(i.text) && items.some((o) => sameLine(o, i) && o.x > 80 && o.x < 180 && /^[A-Z0-9_]{6,}$/.test(o.text)));
  const rows: Row[] = [];
  let unreadable = 0;
  for (const [anchor, cells] of segment(items, anchors, 35)) {
    const amountCell = cells.find((c) => c.x > 450 && RU_MONEY_RE.test(c.text));
    const description = joinLines(cells.filter((c) => c.x > 180 && c.x < 450));
    if (!amountCell || !description) {
      unreadable++;
      continue;
    }
    const amount = ruMoney(amountCell.text);
    const { op, details, date } = alfaRow(description, amount, currency);
    rows.push({ bank: 'alfa', account, date: date ?? isoDate(anchor.text), amount, currency, op, details, pending: false });
  }
  const income = valueRightOf(items, 'Поступления', RU_MONEY_RE);
  const spent = valueRightOf(items, 'Расходы', RU_MONEY_RE);
  return finish('alfa', account, rows, checkTotals(rows, currency, income, spent, ['Поступления', 'Расходы']), unreadable);
}

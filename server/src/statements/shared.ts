// Общее для разбора выписок Halyk, Сбербанка и Альфа-Банка. Kaspi и Freedom разбираются в parse.ts.
import {
  ruMoney,
  StatementError,
  totalsWarning,
  withHashes,
  type Item,
  type ParsedStatement,
  type StatementRow,
} from './common.js';

export type Row = Omit<StatementRow, 'hash'>;

export const norm = (items: Item[]): Item[] => items.map((i) => ({ ...i, text: i.text.replace(/[\u00a0\u202f]/g, ' ').replace(/\s+/g, ' ').trim() }));
export const sameLine = (a: Item, b: Item) => a.page === b.page && Math.abs(a.y - b.y) < 2;

export function finish(bank: StatementRow['bank'], account: string, rows: Row[], warnings: string[], unreadable: number): ParsedStatement {
  if (!rows.length && !unreadable) throw new StatementError('В файле не найдено ни одной операции.');
  if (unreadable) warnings.push(`Не удалось прочитать строк: ${unreadable}. Проверь их вручную по выписке.`);
  rows.sort((a, b) => a.date.localeCompare(b.date));
  const hashed = withHashes(rows);
  return { bank, account, rows: hashed, pendingCount: 0, warnings };
}

/** Сумма положительных и отрицательных строк против итогов банка. */
export function checkTotals(rows: Row[], currency: string, income: number | undefined, spent: number | undefined, labels: [string, string]): string[] {
  const own = rows.filter((r) => r.currency === currency);
  const plus = own.filter((r) => r.amount > 0).reduce((s, r) => s + r.amount, 0);
  const minus = own.filter((r) => r.amount < 0).reduce((s, r) => s - r.amount, 0);
  return [
    income === undefined ? null : totalsWarning(labels[0], income, plus, currency),
    spent === undefined ? null : totalsWarning(labels[1], spent, minus, currency),
  ].filter((w): w is string => !!w);
}

/** Значение справа от подписи в шапке выписки. */
export function valueRightOf(items: Item[], label: string, re: RegExp, before?: Item): number | undefined {
  for (const item of items) {
    if (item.text !== label) continue;
    if (before && (item.page > before.page || (item.page === before.page && item.y <= before.y))) continue;
    const value = items.find((o) => sameLine(o, item) && o.x > item.x && re.test(o.text));
    if (value) return ruMoney(value.text);
  }
  return undefined;
}


import { createHash } from 'node:crypto';

export type Bank = 'kaspi' | 'freedom' | 'halyk' | 'alfa' | 'sber';

/** Какие выписки умеет разбирать сервер: показывается в настройках и в сообщениях бота. */
/**
 * `sources`: файлы разбора банка (в том числе прежние имена); по их истории в git в настройках показывается,
 * когда менялся разбор этого банка. `ignore`: коммиты, которые трогали эти файлы, но не меняли разбор банка
 * (перенос кода, общие правки). Если правка не меняет разбор банка, добавь её сюда.
 */
export const BANKS: { id: Bank; name: string; title: string; formats: string; sources: string[]; ignore: string[] }[] = [
  { id: 'kaspi', name: 'Kaspi', title: 'Kaspi Gold', formats: 'выписка Kaspi Gold', sources: ['parse.ts'], ignore: ['c3b07d1', '452b711'] },
  { id: 'freedom', name: 'Freedom', title: 'Freedom Bank', formats: 'выписка по карте', sources: ['parse.ts'], ignore: ['c3b07d1', '452b711'] },
  { id: 'halyk', name: 'Halyk', title: 'Halyk Bank', formats: 'выписка по карточному счёту, в том числе мультивалютному', sources: ['halyk.ts', 'banks.ts'], ignore: ['452b711'] },
  { id: 'sber', name: 'Сбер', title: 'СберБанк', formats: 'выписка по счёту дебетовой или кредитной карты из СберБанк Онлайн', sources: ['sber.ts', 'banks.ts'], ignore: ['452b711'] },
  { id: 'alfa', name: 'Альфа', title: 'Альфа-Банк', formats: 'выписка по текущему счёту', sources: ['alfa.ts', 'banks.ts'], ignore: ['452b711'] },
];

/** «Kaspi Gold, Freedom Bank, …» для подсказок бота и ошибок */
export const BANK_LIST = BANKS.map((b) => b.title).join(', ');

export interface StatementRow {
  hash: string;
  bank: Bank;
  account: string;
  /** ISO-дата YYYY-MM-DD */
  date: string;
  /** Со знаком из выписки, в минимальных единицах валюты */
  amount: number;
  currency: string;
  op: string;
  details: string;
  pending: boolean;
}

export interface ParsedStatement {
  bank: Bank;
  account: string;
  rows: StatementRow[];
  pendingCount: number;
  warnings: string[];
}

export interface Item {
  page: number;
  x: number;
  y: number;
  text: string;
}

export class StatementError extends Error {}

export const DATE_RE = /^(\d{2})\.(\d{2})\.(\d{2}|\d{4})$/;

export function isoDate(raw: string): string {
  const m = DATE_RE.exec(raw)!;
  const year = m[3].length === 2 ? `20${m[3]}` : m[3];
  return `${year}-${m[2]}-${m[1]}`;
}

/** Российская запись суммы: «-36 513,00», «+1 000,00». Валюта, если есть, отбрасывается. */
export const RU_MONEY_RE = /^[+-]?\d{1,3}(?: \d{3})*,\d{2}(?: [A-Z]{3})?$/;

export function ruMoney(raw: string): number {
  const sign = raw.trim().startsWith('-') ? -1 : 1;
  const digits = raw.replace(/[A-Z+\-\s]/g, '').replace(',', '.');
  return sign * Math.round(Number(digits) * 100);
}

export function formatMoney(tiyn: number, currency: string): string {
  return `${(Math.abs(tiyn) / 100).toFixed(2).replace('.', ',')} ${currency}`;
}

/**
 * Делит таблицу на записи: всё от строки с датой до следующей такой строки на той же странице.
 * У последней записи на странице берётся не больше `tail` пунктов вниз, чтобы не захватить подвал.
 */
export function segment(items: Item[], anchors: Item[], tail: number): Map<Item, Item[]> {
  const sorted = [...anchors].sort((a, b) => a.page - b.page || b.y - a.y);
  const out = new Map<Item, Item[]>(sorted.map((a) => [a, []]));
  const anchorSet = new Set(anchors);
  sorted.forEach((anchor, i) => {
    const next = sorted[i + 1]?.page === anchor.page ? sorted[i + 1] : undefined;
    const bottom = next ? next.y + 2 : anchor.y - tail;
    out.set(
      anchor,
      items
        .filter((it) => !anchorSet.has(it) && it.page === anchor.page && it.y <= anchor.y + 2 && it.y > bottom)
        .sort((a, b) => b.y - a.y || a.x - b.x),
    );
  });
  return out;
}

/** Текст из нескольких строк ячейки; перенос по дефису склеивается без пробела. */
export function joinLines(cells: Item[]): string {
  return cells
    .map((c) => c.text)
    .join(' ')
    .replace(/(\d)- (\d)/g, '$1-$2')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Две одинаковые покупки в один день различаются порядковым номером. */
export function withHashes(rows: Omit<StatementRow, 'hash'>[]): StatementRow[] {
  const seen = new Map<string, number>();
  return rows.map((r) => {
    const key = [r.bank, r.account, r.date, r.amount, r.currency, r.op, r.details].join('|');
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    return { ...r, hash: createHash('sha256').update(`${key}|${n}`).digest('hex') };
  });
}

export function totalsWarning(label: string, expected: number, actual: number, currency: string): string | null {
  if (expected === actual) return null;
  return `«${label}»: в итогах банка ${(expected / 100).toFixed(2)} ${currency}, в разобранных строках ${(actual / 100).toFixed(2)} ${currency}. Сверь эту выписку внимательнее.`;
}

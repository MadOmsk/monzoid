import { all, get, run, tx, type Db } from './db.js';
import { DomainError, hiddenFundIds } from './domain.js';
import { rateOn } from './market.js';
import { scheduleNext } from './notify.js';
import type { Viewer } from './refunds.js';

// «Оплачено ранее»: запланированный платёж закрывается уже внесённой операцией, новая не создаётся.
// Сама операция не меняется, поэтому закрытые месяцы и журнал изменений это не задевает

interface Plan {
  id: number;
  comment: string;
  amount: number | null;
  fund_id: number | null;
  due_date: string;
  repeat: 'week' | 'month' | null;
  pot_id: number | null;
  units: number | null;
  pot_currency: string | null;
  currency: string;
}

export interface PaidCandidate {
  id: number;
  date: string;
  amount: number;
  fundId: number | null;
  fundName: string | null;
  description: string;
  comment: string;
  tags: string[];
  /** Сумма платежа в основной валюте: у валютного примерная, по курсу на дату операции; null, если сумма неизвестна */
  expected: number | null;
  /** Сумма совпала (или в платеже её нет): отметить можно без лишнего вопроса */
  amountMatch: boolean;
}

function ownPlan(db: Db, v: Viewer, reminderId: number): Plan {
  const plan = get<Plan>(
    db,
    `SELECT r.id, r.comment, r.amount, r.fund_id, r.due_date, r.repeat, r.pot_id, r.units, p.currency pot_currency, l.currency
     FROM reminders r JOIN ledgers l ON l.id = r.ledger_id LEFT JOIN pots p ON p.id = r.pot_id
     WHERE r.id = ? AND r.ledger_id = ? AND r.user_id = ? AND r.status <> 'done' AND r.inactive_at IS NULL`,
    reminderId,
    v.ledgerId,
    v.userId,
  );
  if (!plan) throw new DomainError('Платёж уже подтверждён или удалён', 404);
  return plan;
}

/** Слова без окончаний: «садика» и «Садик» должны совпасть */
const stems = (text: string) => (text.toLowerCase().replace(/ё/g, 'е').match(/[\p{L}\d]+/gu) ?? []).filter((w) => w.length > 2).map((w) => w.slice(0, Math.max(4, w.length - 2)));

/** Насколько операция похожа на платёж: сумма, название, фонд и близость к дате оплаты. */
function score(plan: Plan, e: PaidCandidate): number {
  let sum = 0;
  if (e.expected !== null) sum = e.amountMatch ? 5 : Math.max(0, 4 * (1 - Math.abs(e.amount - e.expected) / e.expected / 0.3));
  const wanted = stems(plan.comment);
  const words = stems([e.comment, e.description, e.fundName ?? '', ...e.tags].join(' '));
  const text = wanted.length ? (3 * wanted.filter((w) => words.some((x) => x.startsWith(w) || w.startsWith(x))).length) / wanted.length : 0;
  const fund = plan.fund_id !== null && plan.fund_id === e.fundId ? 2 : 0;
  // Такая же операция прошлого периода не должна обгонять нынешнюю, поэтому давность отнимает баллы
  const days = Math.abs(Date.parse(e.date) - Date.parse(plan.due_date)) / 86_400_000;
  const near = Math.max(-6, 3 * (1 - days / (plan.repeat === 'week' ? 10 : 45)));
  return sum + text + fund + near;
}

/**
 * Операции, которыми мог быть оплачен платёж, самые похожие первыми: видимые человеку расходы, не возвращённые
 * целиком и ещё не закрывшие другой его платёж.
 */
export function paidCandidates(db: Db, v: Viewer, reminderId: number, entryId: number | null = null): PaidCandidate[] {
  const plan = ownPlan(db, v, reminderId);
  const hidden = hiddenFundIds(db, v.ledgerId, v.userId, v.isAdmin);
  const rows = all<{ id: number; date: string; amount: number; fundId: number | null; fundName: string | null; description: string; comment: string; tags: string; sold: number }>(
    db,
    `SELECT e.id, e.date, e.amount, e.fund_id fundId, f.name fundName, e.description, e.comment,
       (SELECT json_group_array(t.name) FROM entry_tags et JOIN tags t ON t.id = et.tag_id AND t.inactive_at IS NULL WHERE et.entry_id = e.id) tags,
       EXISTS (SELECT 1 FROM pot_moves m WHERE m.pot_id = ? AND m.inactive_at IS NULL AND m.date = e.date AND m.amount = -e.amount AND ABS(m.units + ?) < 0.005) sold
     FROM entries e LEFT JOIN funds f ON f.id = e.fund_id
     WHERE e.ledger_id = ? AND e.inactive_at IS NULL AND e.kind = 'expense' AND e.amount > 0 AND e.auto_credit = 0 AND (? IS NULL OR e.id = ?)
       AND e.amount > COALESCE((SELECT -SUM(b.amount) FROM entries b WHERE b.refund_of = e.id AND b.inactive_at IS NULL), 0)
       AND NOT EXISTS (SELECT 1 FROM reminders d WHERE d.entry_id = e.id AND d.user_id = ? AND d.status = 'done' AND d.inactive_at IS NULL)`,
    plan.pot_id,
    plan.units,
    v.ledgerId,
    entryId,
    entryId,
    v.userId,
  );
  // Курс читается один раз на дату: операций за годы много, а дат меньше
  const rates = new Map<string, number | null>();
  const expectedOn = (date: string): number | null => {
    if (!plan.pot_currency || !plan.units) return plan.amount;
    if (!rates.has(date)) rates.set(date, rateOn(db, plan.pot_currency, plan.currency, date));
    const rate = rates.get(date);
    return rate ? Math.round(plan.units * rate * 100) : null;
  };
  return rows
    .filter((e) => !e.fundId || !hidden.has(e.fundId))
    .map(({ sold, tags, ...e }) => {
      const expected = expectedOn(e.date);
      // Платёж в валюте совпал, если в этот день из его вклада продали столько же валюты на сумму операции
      const amountMatch = plan.pot_id ? !!sold : expected === null || expected === e.amount;
      const candidate: PaidCandidate = { ...e, tags: JSON.parse(tags) as string[], expected: sold ? e.amount : expected, amountMatch };
      return { candidate, points: score(plan, candidate) };
    })
    .sort((a, b) => b.points - a.points || b.candidate.date.localeCompare(a.candidate.date) || b.candidate.id - a.candidate.id)
    .map((x) => x.candidate);
}

/**
 * С какой даты предлагать операции без поиска: месяц до сегодня, а у просроченного платежа месяц до его даты,
 * иначе у давно висящего напоминания нужная операция пропала бы из списка. Старее находит только поиск.
 */
export function paidSince(db: Db, v: Viewer, reminderId: number, today = new Date().toISOString().slice(0, 10)): string {
  const { due_date: due } = ownPlan(db, v, reminderId);
  return new Date(Date.parse(due < today ? due : today) - 31 * 86_400_000).toISOString().slice(0, 10);
}

/** Закрывает платёж внесённой ранее операцией; у повторяющегося ставит следующий раз по расписанию. */
export function markPaid(db: Db, v: Viewer, reminderId: number, entryId: number, amountConfirmed: boolean): void {
  tx(db, () => {
    const [entry] = paidCandidates(db, v, reminderId, entryId);
    if (!entry) throw new DomainError('Операция не найдена или уже закрыла другой платёж', 404);
    if (!entry.amountMatch && !amountConfirmed) throw new DomainError('Сумма операции отличается от суммы платежа. Подтверди, что это он.', 409);
    run(db, `UPDATE reminders SET status = 'done', entry_id = ? WHERE id = ?`, entry.id, reminderId);
    scheduleNext(db, reminderId);
  });
}

import { all, get, run, type Db } from './db.js';
import { DomainError } from './domain.js';
import { convert } from './market.js';

/**
 * Как часто банк прибавляет проценты к вкладу. Считаются они каждый день с остатка, а прибавляются раз в период,
 * и уже после этого тоже приносят проценты. Каждый день: проценты прибавляются ежедневно, а подтверждаются
 * одной суммой, когда удобно (напоминание раз в месяц). В конце срока: срочный депозит, проценты за весь срок
 * выплачиваются один раз в день окончания (payout_first), дальше не начисляются.
 */
export type Payout = 'day' | 'month' | 'quarter' | 'year' | 'end';
export const PAYOUTS: Payout[] = ['day', 'month', 'quarter', 'year', 'end'];
/** Шаг между начислениями в месяцах; у ежедневного это шаг напоминания */
const STEP: Record<Exclude<Payout, 'end'>, number> = { day: 1, month: 1, quarter: 3, year: 12 };
const DAYS_IN_YEAR = 365;

/** Дата через n месяцев с тем же числом; 31 января + 1 месяц это последний день февраля. */
export function addMonths(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, last));
  return target.toISOString().slice(0, 10);
}

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export interface DepositInput {
  /** Номинальная ставка в процентах годовых; null убирает депозит */
  rate?: number | null;
  payout?: Payout;
  /** Дата открытия: проценты идут со следующего дня */
  rateFrom?: string;
  /** Дата первой выплаты, дальше выплаты с шагом периода в тот же день месяца; null значит через период от открытия.
   * У срочного депозита это день окончания срока, он обязателен. */
  payoutFirst?: string | null;
  /** Куда по умолчанию идут проценты: во вклад или в свободные средства */
  interestTo?: InterestTo;
}

export type InterestTo = 'pot' | 'free';

/** Ставка, выплаты и даты депозита у вклада в основной валюте или в валюте; не переданное остаётся прежним. */
export function saveDeposit(db: Db, potId: number, input: DepositInput): void {
  if (input.rate === null) {
    run(db, 'UPDATE pots SET rate = NULL WHERE id = ?', potId);
    return;
  }
  if (input.interestTo) run(db, 'UPDATE pots SET interest_to = ? WHERE id = ?', input.interestTo, potId);
  const current = get<{ rate: number | null; payout: Payout | null; rateFrom: string | null; payoutFirst: string | null }>(
    db,
    'SELECT rate, payout, rate_from rateFrom, payout_first payoutFirst FROM pots WHERE id = ?',
    potId,
  )!;
  const rate = input.rate ?? current.rate;
  const payout = input.payout ?? current.payout ?? 'month';
  const from = input.rateFrom ?? current.rateFrom;
  // У ежедневного начисления дня выплаты нет
  const first = payout === 'day' ? null : input.payoutFirst !== undefined ? input.payoutFirst : current.payoutFirst;
  if (!rate || !from) throw new DomainError('Укажи ставку и дату открытия депозита.');
  if (payout === 'end' && !first) throw new DomainError('Укажи дату окончания срока депозита.');
  if (first && first <= from) throw new DomainError(payout === 'end' ? 'Срок должен заканчиваться позже открытия депозита.' : 'Первая выплата должна быть позже открытия депозита.');
  if (first && payout !== 'end' && first > addMonths(from, STEP[payout])) throw new DomainError('Первая выплата должна быть не позже, чем через период после открытия.');
  run(db, 'UPDATE pots SET rate = ?, payout = ?, rate_from = ?, payout_first = ? WHERE id = ?', rate, payout, from, first ?? null, potId);
}

export interface InterestPeriod {
  /** Прошлое начисление или открытие */
  from: string;
  /** Дата начисления: у ежедневного вчера, у выплат раз в период день выплаты */
  to: string;
  /** Последний посчитанный день: у ежедневного это to, у выплат раз в период день перед выплатой */
  last: string;
  /** Посчитанные проценты в тиынах; человек может поправить сумму перед начислением.
   * У валютного депозита это пересчёт units по последнему курсу, при начислении берётся курс на дату. */
  amount: number;
  /** Валютный депозит: проценты в валюте вклада (единицы, два знака); у вклада в основной валюте null */
  units: number | null;
}

/**
 * Следующие проценты по депозиту (вклад в основной валюте со ставкой). Начисления идут в день первой выплаты
 * и дальше с шагом периода. Выплата за дни с прошлой выплаты (или открытия) по день перед ней: при выплате 10-го
 * это с 10-го по 9-е. Проценты за день: остаток на начало дня × ставка / 365, за период они
 * складываются. Начисленные проценты лежат во вкладе, поэтому следующий период считается уже с ними (сложный
 * процент). При ежедневном начислении каждый день считается и с набежавших процентов, а период идёт по вчера включительно:
 * сегодняшний день ещё не закончился.
 * Пополнения и снятия внутри периода учитываются с их даты.
 * due: проценты, которые можно начислить; remind: пора напомнить (у ежедневного раз в месяц, у выплат раз в период
 * с дня выплаты); next: следующее начисление;
 * expected: сколько ожидается в день next по нынешнему остатку (только у выплат раз в период, пока прошлые подтверждены).
 */
export function nextInterest(
  db: Db,
  potId: number,
  today: string,
): { due: InterestPeriod | null; remind: boolean; next: string | null; expected: number | null; expectedUnits: number | null } {
  const pot = get<{ kind: string; currency: string; base: string; rate: number | null; payout: Payout | null; rateFrom: string | null; first: string | null; skipped: string | null; opening: number; openingUnits: number }>(
    db,
    `SELECT p.kind, p.currency, l.currency base, p.rate, p.payout, p.rate_from rateFrom, p.payout_first first, p.interest_skipped skipped, p.opening_balance opening, p.opening_units openingUnits
     FROM pots p JOIN ledgers l ON l.id = p.ledger_id WHERE p.id = ?`,
    potId,
  );
  const none = { due: null, remind: false, next: null, expected: null, expectedUnits: null };
  if (!pot || (pot.kind !== 'cash' && pot.kind !== 'currency') || !pot.rate || !pot.payout || !pot.rateFrom) return none;
  // Валютный депозит считается в сотых валюты по количеству, а в основную валюту переводится по последнему курсу
  const fx = pot.kind === 'currency';
  const opening = fx ? Math.round(pot.openingUnits * 100) : pot.opening;
  const unitRate = fx ? (convert(db, 1, pot.currency, pot.base)?.rate ?? 0) : 1;
  const count = (from: string, to: string, daily: boolean) => accrue(db, potId, opening, pot.rate!, from, to, daily, fx);
  const inBase = (raw: number) => (fx ? Math.round(raw * unitRate) : raw);
  const inUnits = (raw: number) => (fx ? raw / 100 : null);
  const ahead = (next: string, raw: number) => ({ due: null, remind: false, next, expected: inBase(raw), expectedUnits: inUnits(raw) });
  const confirmed = get<{ date: string | null }>(db, `SELECT MAX(date) date FROM entries WHERE pot_id = ? AND kind = 'income' AND inactive_at IS NULL`, potId)?.date;
  const start = [pot.rateFrom, confirmed, pot.skipped].filter((d): d is string => !!d).sort().at(-1)!;
  const daily = pot.payout === 'day';
  let from: string;
  let to: string;
  if (daily) {
    // Начислить можно по вчера включительно, напоминание через месяц после прошлого начисления
    const yesterday = addDays(today, -1);
    if (start >= yesterday) return { ...none, next: addDays(today, 1) };
    from = start;
    to = yesterday;
  } else if (pot.payout === 'end') {
    // Срочный: одна выплата в конце срока за дни с открытия (или пропуска) по день перед окончанием
    if (!pot.first || start >= pot.first) return none;
    from = start;
    to = pot.first;
    if (to > today) return ahead(to, count(addDays(from, -1), addDays(to, -1), false));
  } else {
    // Выплаты идут от первой (по умолчанию через период после открытия) с шагом периода; первый период может быть короче
    const step = STEP[pot.payout];
    const first = pot.first ?? addMonths(pot.rateFrom, step);
    let k = 0;
    while (addMonths(first, k * step) <= start) k++;
    to = addMonths(first, k * step);
    from = [k === 0 ? pot.rateFrom : addMonths(first, (k - 1) * step), start].sort().at(-1)!;
    // Выплата ещё не наступила: сколько придёт, если остаток до неё не изменится
    if (to > today) return ahead(to, count(addDays(from, -1), addDays(to, -1), false));
  }
  // У выплат раз в период считаются дни с from по день перед выплатой; accrue считает дни после своего from
  const last = daily ? to : addDays(to, -1);
  const raw = daily ? count(from, to, true) : count(addDays(from, -1), last, false);
  return {
    due: { from, to, last, amount: inBase(raw), units: inUnits(raw) },
    remind: daily ? addMonths(from, 1) <= today : true,
    next: daily ? addDays(today, 1) : to,
    expected: null,
    expectedUnits: null,
  };
}

/**
 * Напоминание на «Месяце». Выплаты раз в период: с дня выплаты, пока её не начислили или не пропустили.
 * Ежедневные: раз в календарный месяц, с его первого дня, если есть что начислить за прошедшее и в этом месяце ещё
 * не начисляли: ни доходом с датой в этом месяце, ни начислением, внесённым в этом месяце.
 */
export function interestReminders(db: Db, ledgerId: number, today: string): { potId: number; name: string; amount: number; from: string; to: string; last: string }[] {
  const monthStart = `${today.slice(0, 7)}-01`;
  const nextStart = addMonths(monthStart, 1);
  return all<{ id: number; name: string; payout: Payout | null }>(db, `SELECT id, name, payout FROM pots WHERE ledger_id = ? AND kind IN ('cash', 'currency') AND rate IS NOT NULL AND closed_at IS NULL ORDER BY id`, ledgerId)
    .flatMap((p) => {
      const { due } = nextInterest(db, p.id, today);
      if (!due) return [];
      const item = { potId: p.id, name: p.name, amount: due.amount, from: due.from, to: due.to, last: due.last };
      if (p.payout !== 'day') return [item];
      if (due.from >= monthStart) return [];
      const accrued = get(
        db,
        `SELECT 1 x FROM entries WHERE pot_id = ? AND kind = 'income' AND inactive_at IS NULL
           AND ((date >= ? AND date < ?) OR (created_at >= ? AND created_at < ?)) LIMIT 1`,
        p.id, monthStart, nextStart, monthStart, nextStart,
      );
      return accrued ? [] : [item];
    });
}

/**
 * Проценты за дни после from по to включительно в тиынах, с пополнениями и снятиями по их датам.
 * units: валютный депозит, всё считается в сотых валюты по количеству, а не по вложенным тенге.
 */
function accrue(db: Db, potId: number, opening: number, rate: number, from: string, to: string, daily: boolean, units = false): number {
  // Начисленные проценты приносят проценты с дня выплаты, поэтому считаются положенными накануне; остальные деньги со следующего дня
  const moves = all<{ date: string; amount: number; units: number; entryId: number | null }>(db, 'SELECT date, amount, units, entry_id entryId FROM pot_moves WHERE pot_id = ? AND inactive_at IS NULL', potId)
    .map((m) => ({ date: m.entryId ? addDays(m.date, -1) : m.date, amount: units ? Math.round(m.units * 100) : m.amount }))
    .sort((x, y) => x.date.localeCompare(y.date));
  let balance = opening + moves.filter((m) => m.date <= from).reduce((s, m) => s + m.amount, 0);
  let i = moves.findIndex((m) => m.date > from);
  if (i < 0) i = moves.length;
  let total = 0;
  for (let day = addDays(from, 1); day <= to; day = addDays(day, 1)) {
    // Деньги, положенные в день, приносят проценты со следующего дня; при ежедневном начислении и набежавшие проценты
    total += (Math.max(balance + (daily ? total : 0), 0) * rate) / 100 / DAYS_IN_YEAR;
    while (i < moves.length && moves[i].date <= day) balance += moves[i++].amount;
  }
  return Math.round(total);
}

/**
 * Проценты по депозиту записываются доходом с привязкой к вкладу (entries.pot_id), а во вкладе появляется
 * вложение на ту же сумму и дату (pot_moves.entry_id). Свободные средства не меняются, доход виден в статистике.
 * Проценты, выплаченные в свободные (entries.interest_free), вложения не получают: вклад не растёт, свободные растут.
 * Вложение следует за доходом: правка, удаление и отмена дохода переносятся сюда.
 */
export function syncInterest(db: Db, ledgerId: number): void {
  // У валютного депозита во вклад приходит и валюта (interest_units), у вклада в основной валюте количество 0
  const incomes = all<{ id: number; potId: number; date: string; amount: number; units: number }>(
    db,
    `SELECT e.id, e.pot_id potId, e.date, e.amount, CASE WHEN p.kind = 'currency' THEN COALESCE(e.interest_units, 0) ELSE 0 END units
     FROM entries e JOIN pots p ON p.id = e.pot_id
     WHERE e.ledger_id = ? AND e.kind = 'income' AND p.kind IN ('cash', 'currency') AND e.interest_free = 0 AND e.inactive_at IS NULL`,
    ledgerId,
  );
  const wanted = new Map(incomes.map((e) => [e.id, e]));
  const existing = all<{ id: number; entryId: number; potId: number; date: string; amount: number; units: number }>(
    db,
    `SELECT m.id, m.entry_id entryId, m.pot_id potId, m.date, m.amount, m.units FROM pot_moves m JOIN pots p ON p.id = m.pot_id
     WHERE p.ledger_id = ? AND m.entry_id IS NOT NULL AND m.sale_move_id IS NULL AND m.inactive_at IS NULL`,
    ledgerId,
  );
  for (const row of existing) {
    const want = wanted.get(row.entryId);
    wanted.delete(row.entryId);
    if (!want) run(db, `UPDATE pot_moves SET inactive_at = datetime('now') WHERE id = ?`, row.id);
    else if (want.potId !== row.potId || want.date !== row.date || want.amount !== row.amount || want.units !== row.units) {
      run(db, 'UPDATE pot_moves SET pot_id = ?, date = ?, amount = ?, units = ? WHERE id = ?', want.potId, want.date, want.amount, want.units, row.id);
    }
  }
  for (const e of wanted.values()) {
    run(db, `INSERT INTO pot_moves (pot_id, date, amount, units, comment, entry_id) VALUES (?, ?, ?, ?, 'Проценты', ?)`, e.potId, e.date, e.amount, e.units, e.id);
  }
}

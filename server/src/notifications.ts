import { all, get, type Db } from './db.js';
import { memberDebts, paceAlerts } from './domain.js';
import { listOpenImports } from './imports.js';
import { interestReminders } from './interest.js';
import { listQueue } from './queue.js';

/** Куда ведёт уведомление в приложении */
export type NoticeTarget =
  | { screen: 'month'; ym: string }
  | { screen: 'pot'; potId: number }
  | { screen: 'import'; batchId?: number }
  | { screen: 'entries' }
  | { screen: 'settle' }
  | { screen: 'fund'; fundId: number };

export interface AppNotice {
  /** Постоянный ключ уведомления: по нему клиент различает их между загрузками */
  key: string;
  kind: 'close' | 'interest' | 'import' | 'queue' | 'payment' | 'pace' | 'debt';
  title: string;
  text?: string;
  amount?: number;
  target: NoticeTarget;
}

const MONTHS = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
const monthName = (ym: string) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;

function shiftYm(ym: string, n: number): string {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}

/**
 * Всё, что ждёт действия человека в базе. Ничего не хранится: уведомление пропадает, когда дело сделано
 * (месяц закрыт, проценты начислены, выписка проверена, платёж подтверждён).
 */
export function listNotices(db: Db, ledgerId: number, userId: number, isAdmin: boolean, now = Date.now()): AppNotice[] {
  const today = new Date(now).toISOString().slice(0, 10);
  const ym = today.slice(0, 7);
  const out: AppNotice[] = [];
  const ledger = get<{ start_ym: string }>(db, 'SELECT start_ym FROM ledgers WHERE id = ?', ledgerId)!;

  // Сработавшие платежи: свои
  for (const r of all<{ id: number; comment: string; amount: number | null; due_date: string }>(
    db,
    `SELECT id, comment, amount, due_date FROM reminders
     WHERE ledger_id = ? AND user_id = ? AND inactive_at IS NULL AND status <> 'done' AND (status = 'due' OR remind_at <= ?) ORDER BY due_date, remind_at`,
    ledgerId,
    userId,
    now,
  )) {
    out.push({ key: `payment:${r.id}`, kind: 'payment', title: `Платёж: ${r.comment}`, text: `Оплатить ${r.due_date.slice(8, 10)}.${r.due_date.slice(5, 7)}, подтвердить в «Операциях»`, amount: r.amount ?? undefined, target: { screen: 'entries' } });
  }

  if (isAdmin) {
    const lastClosed = get<{ ym: string | null }>(db, 'SELECT MAX(ym) ym FROM closed_months WHERE ledger_id = ?', ledgerId)?.ym ?? null;
    const toClose = lastClosed ? shiftYm(lastClosed, 1) : ledger.start_ym;
    if (toClose < ym) out.push({ key: `close:${toClose}`, kind: 'close', title: `Закрыть ${monthName(toClose)}`, text: 'Когда всё за месяц внесено, закрой его: итоги зафиксируются, остатки фондов перейдут дальше', target: { screen: 'month', ym: toClose } });
    for (const d of interestReminders(db, ledgerId, today)) {
      out.push({ key: `interest:${d.potId}:${d.from}`, kind: 'interest', title: `Проценты по вкладу «${d.name}»`, text: `За ${d.from.slice(8, 10)}.${d.from.slice(5, 7)} – ${d.last.slice(8, 10)}.${d.last.slice(5, 7)}, ждут подтверждения`, amount: d.amount, target: { screen: 'pot', potId: d.potId } });
    }
  }

  // Выписки на проверке: админ видит все, участник свои
  const own = new Set(all<{ id: number }>(db, 'SELECT id FROM import_batches WHERE ledger_id = ? AND user_id = ?', ledgerId, userId).map((b) => b.id));
  for (const b of listOpenImports(db, ledgerId) as { id: number; pending: number }[]) {
    if (!isAdmin && !own.has(b.id)) continue;
    out.push({ key: `import:${b.id}`, kind: 'import', title: 'Выписка ждёт проверки', text: `Операций: ${b.pending}`, target: { screen: 'import', batchId: b.id } });
  }
  const queued = listQueue(db, ledgerId, userId, isAdmin);
  if (queued.length) {
    out.push({ key: `queue:${queued.at(-1)!.id}`, kind: 'queue', title: 'Выписки из бота ждут обработки', text: `Файлов: ${queued.length}, операций: ${queued.reduce((s, q) => s + q.count, 0)}`, target: { screen: 'month', ym } });
  }

  // Долги базы участникам и переплаты: админ видит все, участник свой
  for (const d of memberDebts(db, ledgerId)) {
    if (d.owed === 0 || (!isAdmin && d.userId !== userId)) continue;
    out.push({ key: `debt:${d.userId}:${d.owed}`, kind: 'debt', title: d.owed > 0 ? `Бюджет должен участнику ${d.name}` : `Переплата участнику ${d.name}`, amount: Math.abs(d.owed), target: { screen: 'settle' } });
  }

  for (const a of paceAlerts(db, ledgerId, ym, today)) {
    out.push({ key: `pace:${a.fundId}:${ym}`, kind: 'pace', title: `«${a.name}» тратится быстрее нормы`, text: a.runOutDay ? `В таком темпе лимит кончится к ${a.runOutDay} числу` : 'Лимит месяца уже исчерпан', target: { screen: 'fund', fundId: a.fundId } });
  }
  return out;
}

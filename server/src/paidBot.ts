import { get, type Db } from './db.js';
import { DomainError } from './domain.js';
import { SYMBOLS } from './notify.js';
import { markPaid, paidCandidates, paidSince, type PaidCandidate } from './paid.js';

// «Оплачено ранее» под напоминанием в Telegram: операция выбирается кнопками прямо в чате.
// r:p:<платёж> список, r:b:<платёж> назад к обычным кнопкам, r:e:<платёж>:<операция> выбор,
// r:y:<платёж>:<операция> согласие на другую сумму

export type Button = { text: string; callback_data: string } | { text: string; url: string } | { text: string; copy_text: { text: string } };
export type Keyboard = { inline_keyboard: Button[][] };

/** Сколько операций предлагать в чате; остальные ищутся в приложении */
const IN_CHAT = 5;

const appLink = (botUsername: string, screen: string, ledgerId: number) => `https://t.me/${botUsername}?startapp=go_${screen}_${ledgerId}`;

/** Кнопки под уведомлением: открыть приложение и, если это напоминание о платеже, действия с ним. */
export function noticeKeyboard(n: { ledgerId: number; screen: string; reminderId?: number; repeating?: boolean }, botUsername?: string): Keyboard | undefined {
  const rows: Button[][] = [];
  if (botUsername) rows.push([{ text: n.reminderId ? 'Подтвердить в Monzoid' : 'Открыть Monzoid', url: appLink(botUsername, n.screen, n.ledgerId) }]);
  if (n.reminderId) {
    rows.push([{ text: 'Оплачено ранее', callback_data: `r:p:${n.reminderId}` }]);
    rows.push([{ text: 'Через час', callback_data: `r:h:${n.reminderId}` }, { text: 'Завтра', callback_data: `r:d:${n.reminderId}` }]);
    rows.push(
      n.repeating
        ? [{ text: 'Пропустить раз', callback_data: `r:s:${n.reminderId}` }, { text: 'Удалить совсем', callback_data: `r:x:${n.reminderId}` }]
        : [{ text: 'Удалить', callback_data: `r:x:${n.reminderId}` }],
    );
  }
  return rows.length ? { inline_keyboard: rows } : undefined;
}

function sum(value: number, currency: string): string {
  return `${value.toLocaleString('ru-RU', { maximumFractionDigits: 2 }).replace(/\s/g, ' ')} ${SYMBOLS[currency] ?? currency}`;
}
const day = (date: string) => `${date.slice(8, 10)}.${date.slice(5, 7)}`;

function buttonText(e: PaidCandidate, currency: string): string {
  const text = [day(e.date), sum(e.amount / 100, currency), e.comment || e.description || e.fundName].filter(Boolean).join(' · ');
  return text.length > 60 ? `${text.slice(0, 59)}…` : text;
}

export interface PaidStep {
  /** Приписка под текстом напоминания */
  note?: string;
  /** Без кнопок: с платежом закончили */
  keyboard?: Keyboard;
}

export const isPaidAction = (action: string) => ['p', 'b', 'e', 'y'].includes(action);

/** Следующий вид сообщения после нажатия. Только свой неподтверждённый платёж в незаблокированной базе. */
export function paidStep(db: Db, userId: number, action: string, reminderId: number, entryId: number, botUsername?: string): PaidStep {
  const r = get<{ ledger_id: number; amount: number | null; units: number | null; repeat: string | null; currency: string; pot_currency: string | null; locked: number; role: string }>(
    db,
    `SELECT r.ledger_id, r.amount, r.units, r.repeat, l.currency, p.currency pot_currency, l.locked, m.role
     FROM reminders r JOIN ledgers l ON l.id = r.ledger_id
     JOIN members m ON m.ledger_id = r.ledger_id AND m.user_id = r.user_id AND m.inactive_at IS NULL
     LEFT JOIN pots p ON p.id = r.pot_id
     WHERE r.id = ? AND r.user_id = ? AND r.status <> 'done' AND r.inactive_at IS NULL`,
    reminderId,
    userId,
  );
  if (!r) return { note: 'Платёж уже подтверждён или удалён.' };
  const main = noticeKeyboard({ ledgerId: r.ledger_id, screen: 'entries', reminderId, repeating: !!r.repeat }, botUsername);
  if (r.locked) return { note: 'Бюджет заблокирован, платёж не изменить.', keyboard: main };
  if (action === 'b') return { keyboard: main };

  const viewer = { ledgerId: r.ledger_id, userId, isAdmin: r.role === 'admin' };
  const back: Button = { text: '‹ Назад', callback_data: `r:b:${reminderId}` };
  if (action === 'p') {
    const since = paidSince(db, viewer, reminderId);
    const rows = paidCandidates(db, viewer, reminderId).filter((e) => e.date >= since).slice(0, IN_CHAT);
    return {
      note: rows.length ? 'Какой операцией оплачено?' : 'За последний месяц операций нет.',
      keyboard: {
        inline_keyboard: [
          ...rows.map((e): Button[] => [{ text: buttonText(e, r.currency), callback_data: `r:e:${reminderId}:${e.id}` }]),
          ...(botUsername ? [[{ text: 'Другая операция: найти в Monzoid', url: appLink(botUsername, 'entries', r.ledger_id) }]] : []),
          [back],
        ],
      },
    };
  }

  const [entry] = paidCandidates(db, viewer, reminderId, entryId);
  if (!entry) return { note: 'Операция удалена или уже закрыла другой платёж.', keyboard: main };
  if (action === 'e' && !entry.amountMatch) {
    const planned = r.units && r.pot_currency
      ? `${sum(r.units, r.pot_currency)}${entry.expected ? ` (примерно ${sum(Math.round(entry.expected / 100), r.currency)})` : ''}`
      : sum((r.amount ?? 0) / 100, r.currency);
    return {
      note: `Суммы не совпадают: платёж ${planned}, операция ${sum(entry.amount / 100, r.currency)} от ${day(entry.date)}. Всё равно отметить оплаченным?`,
      keyboard: { inline_keyboard: [[{ text: 'Да, оплачено', callback_data: `r:y:${reminderId}:${entry.id}` }, { text: '‹ К списку', callback_data: `r:p:${reminderId}` }]] },
    };
  }
  try {
    markPaid(db, viewer, reminderId, entry.id, action === 'y');
  } catch (e) {
    if (e instanceof DomainError) return { note: e.message, keyboard: main };
    throw e;
  }
  return { note: `Оплачено ранее: ${buttonText(entry, r.currency)}.${r.repeat ? ' Следующий платёж запланирован.' : ''}` };
}

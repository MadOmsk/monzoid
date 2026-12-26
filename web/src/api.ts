import { useCallback, useEffect, useState } from 'react';
import { sessionToken, setSessionToken } from './session';

// Скрипт Telegram подключён всегда, но вне Telegram initData пустой: тогда его как будто нет
const webApp = (window as any).Telegram?.WebApp;
const tg = webApp?.initData ? webApp : undefined;

export const telegram = tg;
export const startParam: string | undefined = tg?.initDataUnsafe?.start_param;

// Локально приложение открывается без Telegram: /?devUser=1 (работает только при DEV_AUTH=1 на сервере)
const devUser = new URLSearchParams(location.search).get('devUser');

/** Приложение открыто без Telegram и без сессии: сначала вход через бота (login.tsx) */
export const needsLogin = () => !tg && !devUser && !sessionToken();

function authHeaders(): Record<string, string> {
  if (tg?.initData) return { Authorization: `tma ${tg.initData}` };
  if (devUser) return { 'X-Dev-User': devUser };
  const token = sessionToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Слушатель записей, попавших в историю изменений (undo.tsx предлагает их отменить). */
let changeListener: ((url: string, method: string, ids: number[]) => void) | null = null;
export function onLoggedChange(fn: typeof changeListener) {
  changeListener = fn;
}

/** Перезагрузка всех открытых данных, например после отмены изменения. */
const reloaders = new Set<() => Promise<void>>();
export async function reloadAll(): Promise<void> {
  await Promise.all([...reloaders].map((reload) => reload()));
}

// Вернулись в приложение (например, из чата с ботом, куда отправили выписку): данные могли измениться, перечитываем
let hiddenAt = 0;
function onReturn() {
  if (hiddenAt && Date.now() - hiddenAt > 2000) void reloadAll();
  hiddenAt = 0;
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) hiddenAt ||= Date.now();
  else onReturn();
});
// Свёрнутое в Telegram приложение может не получать visibilitychange
tg?.onEvent?.('deactivated', () => (hiddenAt ||= Date.now()));
tg?.onEvent?.('activated', onReturn);

async function request<T>(method: string, url: string, body?: unknown, form?: FormData, keepalive = false): Promise<T> {
  const res = await fetch(`/api${url}`, {
    method,
    keepalive,
    headers: { ...authHeaders(), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: form ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const data = await res.json().catch(() => null);
  // Сессию завершили или она устарела: показываем вход
  if (res.status === 401 && !tg && sessionToken()) {
    setSessionToken(null);
    location.reload();
  }
  if (!res.ok) throw new ApiError(data?.error ?? 'Сервер недоступен', res.status);
  const changed = res.headers.get('X-Change-Id');
  if (changed && method !== 'GET') changeListener?.(url, method, changed.split(',').map(Number));
  return data as T;
}

export class ApiError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

/** Запрос, который в закрытом месяце спрашивает согласие на пересчёт и повторяется с ним. null: человек отказался. */
export async function withRecalc<T>(send: (recalc: boolean) => Promise<T>): Promise<T | null> {
  try {
    return await send(false);
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 409) throw e;
    if (!(await confirmAction(`${e.message} Сохранить и пересчитать?`))) return null;
    return send(true);
  }
}

export const api = {
  get: <T,>(url: string) => request<T>('GET', url),
  post: <T = any,>(url: string, body: unknown = {}) => request<T>('POST', url, body),
  /** keepalive: запрос доходит, даже если приложение в этот момент закрывают (тело до 64 КБ) */
  put: <T = any,>(url: string, body: unknown, keepalive = false) => request<T>('PUT', url, body, undefined, keepalive),
  patch: <T = any,>(url: string, body: unknown) => request<T>('PATCH', url, body),
  del: <T = any,>(url: string) => request<T>('DELETE', url),
  upload: <T = any,>(url: string, form: FormData) => request<T>('POST', url, undefined, form),
};

export function useLoad<T>(url: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    if (!url) return;
    try {
      setData(await api.get<T>(url));
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [url]);
  useEffect(() => {
    setData(null);
    void reload();
  }, [reload]);
  useEffect(() => {
    reloaders.add(reload);
    return () => {
      reloaders.delete(reload);
    };
  }, [reload]);
  return { data, error, reload };
}

/** Ссылка на Telegram: внутри него своим способом, снаружи обычным переходом (Android-приложение откроет Telegram). */
export function openTelegramLink(url: string) {
  if (tg?.openTelegramLink) tg.openTelegramLink(url);
  else window.open(url, '_blank');
}

export function confirmAction(message: string): Promise<boolean> {
  if (tg?.isVersionAtLeast?.('6.2')) return new Promise((resolve) => tg.showConfirm(message, resolve));
  return Promise.resolve(window.confirm(message));
}

export interface Ledger {
  id: number;
  name: string;
  startYm: string;
  currency: string;
  /** Знаков после запятой в точных суммах: выбранное в настройках или по курсу валюты */
  decimals: 0 | 2;
  decimalsMode: 'auto' | 0 | 2;
  /** Что будет при «по курсу» */
  autoDecimals: 0 | 2;
  locked: boolean;
  role: 'admin' | 'member';
  displayName: string;
  /** Эмодзи фондов по названию, только непустые */
  fundEmojis: Record<string, string>;
  /** Эмодзи участников по имени в базе, только непустые */
  memberEmojis: Record<string, string>;
}
export interface Me {
  /** theme и design: личное оформление, одно на все базы */
  user: { id: number; name: string; theme: string; themeNight: string; themeMode: 'system' | 'day' | 'night' | 'telegram'; design: string; fundEmoji: boolean; memberEmoji: boolean; notify: boolean };
  ledgers: Ledger[];
  currentYm: string;
  canCreateLedger: boolean;
  isOwner: boolean;
}
export interface MonthFund {
  id: number;
  name: string;
  planned: number;
  spent: number;
  delta: number;
  balanceBefore: number;
  /** Переносы остатка за месяц: пришло минус ушло */
  moved: number;
  balanceAfter: number;
  /** Конверт фонда: остаток на конец последнего закрытого месяца и переносы после него */
  envelope: number;
}
export interface MonthReport {
  ym: string;
  closed: boolean;
  income: number;
  /** Доход с вкладов и активов (часть income) */
  assetIncome: number;
  /** Проценты по депозитам за месяц */
  interest: number;
  /** Проценты, оставшиеся на депозите (не в свободных и не в фондах) */
  interestKept: number;
  /** Изменение стоимости вкладов за месяц сверх вложенного (курсы, котировки) */
  potsGain: number;
  /** Изменение оценки активов за месяц сверх уплаченного */
  assetsGain: number;
  /** Изменение стоимости вкладов и активов за месяц целиком */
  potsChange: number;
  assetsChange: number;
  plannedTotal: number;
  spentTotal: number;
  freeDelta: number;
  fundsDelta: number;
  adjustments: number;
  /** Переносы остатков в свободные минус из свободных */
  transfers: number;
  potMoves: number;
  assetMoves: number;
  /** Валютные вклады (без акций) по курсу на конец месяца */
  currencyAfter: number;
  /** Акции по котировкам на конец месяца */
  stocksAfter: number;
  currencyInvested: number;
  stocksInvested: number;
  cashInvested: number;
  /** Расходы по активам без фонда, списываются из свободных */
  assetCosts: number;
  freeBefore: number;
  freeAfter: number;
  /** Часть свободных, которая лежит во вкладах с отметкой «учитывать в свободных» */
  freeInPots: number;
  fundsAfter: number;
  potsAfter: number;
  potsInvested: number;
  assetsAfter: number;
  assetsInvested: number;
  moneyAfter: number;
  totalAfter: number;
  funds: MonthFund[];
}
export interface Summary {
  report: MonthReport;
  startYm: string;
  lastClosed: string | null;
  isAdmin: boolean;
  debts: { userId: number; name: string; owed: number; settledUntil: string | null; /** С начислением в личный фонд: расчёты с ним регулярные */ credited: number }[];
  paceAlerts: PaceAlert[];
  /** Проценты по депозитам, которые пора подтвердить (только администратору) */
  interestDue?: { potId: number; name: string; amount: number; from: string; to: string; last: string }[];
  /** Когда последний раз загружали выписку, в UTC («2026-12-15 08:30:00»); null, если ни разу */
  lastImportAt?: string | null;
}
export interface Pot {
  id: number;
  name: string;
  kind: 'cash' | 'currency' | 'stock' | 'asset';
  currency: string;
  ticker: string | null;
  balance: number;
  units: number;
  /** Что было на старте базы: вложено в основной валюте и количество */
  openingBalance: number;
  openingUnits: number;
  price: number | null;
  value: number | null;
  rateDate: string | null;
  valuedAt?: string | null;
  /** Изменение цены за последний день с котировкой */
  day?: { gain: number; since: string } | null;
  /** Депозит: ставка в процентах годовых, период выплаты, дата открытия и ближайшие проценты (due ждёт подтверждения) */
  rate?: number;
  payout?: 'day' | 'month' | 'quarter' | 'year' | 'end';
  rateFrom?: string;
  /** Первая выплата, если день выплат не совпадает с днём открытия */
  payoutFirst?: string | null;
  /** Куда по умолчанию идут проценты: прибавляются к вкладу или выплачиваются в свободные */
  interestTo?: 'pot' | 'free';
  /** Вклад в основной валюте, где лежат свободные деньги: вложения свободные не меняют, остаток входит в них */
  inFree?: boolean;
  /** Проценты по депозиту. У валютного units и expectedUnits в валюте вклада, amount и expected по последнему курсу */
  interest?: { due: { from: string; to: string; last: string; amount: number; units: number | null } | null; remind: boolean; next: string | null; expected: number | null; expectedUnits: number | null };
  /** Начисленные проценты по месяцам (во вклад и в свободные): сумма в основной валюте и у валютного количество */
  interestByMonth?: { ym: string; amount: number; units: number }[];
  /** Удалённый вклад с историей: остаток 0, в списках скрыт, прошлые месяцы считаются с ним */
  closed?: boolean;
}
export interface AssetValue {
  id: number;
  date: string;
  value: number;
  comment: string;
  createdAt: string;
  userName: string | null;
}
export interface PaceAlert {
  fundId: number;
  name: string;
  day: number;
  daysLeft: number;
  spent: number;
  planned: number;
  left: number;
  need: number;
  runOutDay: number | null;
}
export interface Fund {
  id: number;
  name: string;
  emoji: string;
  openingBalance: number;
  archived: number;
  paceAlert: number;
  creditUserId: number | null;
  /** Как фонд архивировали: видно в списке и отменяется кнопкой «Вернуть» */
  archive?: { date: string; mode: 'keep' | 'move' | 'split'; targetName: string | null; balanceToName: string | null } | null;
  /** Чей это личный фонд */
  ownerUserId: number | null;
}
export interface Member {
  userId: number;
  role: string;
  name: string;
  emoji: string;
  account: string | null;
  /** Операции личного фонда скрыты от других участников, кроме администраторов */
  hidePersonal: number;
  /** Уведомления по этой базе включены */
  notify: number;
}
export interface Entry {
  id: number;
  date: string;
  kind: 'expense' | 'income';
  amount: number;
  fundId: number | null;
  fundName: string | null;
  /** Актив, к которому относится расход */
  potId: number | null;
  potName?: string | null;
  description: string;
  comment: string;
  paidBy: number | null;
  paidByName: string | null;
  createdBy: number;
  tags: string[];
  earnedBy: number | null;
  earnedByName: string | null;
  autoCredit: number;
  closed: boolean;
  /** Покупка, к которой привязан этот возврат */
  refundOf: { id: number; date: string; amount: number; note: string } | null;
  /** Сколько вернули по этой покупке привязанными возвратами */
  refunded: number;
}

/** Покупка, к которой можно привязать возврат */
export interface Refundable {
  id: number;
  date: string;
  amount: number;
  refunded: number;
  fundId: number | null;
  fundName: string | null;
  description: string;
  comment: string;
}

/** Операция, которой мог быть оплачен запланированный платёж */
export interface PaidCandidate {
  id: number;
  date: string;
  amount: number;
  fundId: number | null;
  fundName: string | null;
  description: string;
  comment: string;
  tags: string[];
  /** Сумма платежа в основной валюте; у платежа в валюте примерная, по курсу на дату операции */
  expected: number | null;
  amountMatch: boolean;
}
export interface IncomeRow {
  ym: string;
  userId: number | null;
  name: string | null;
  total: number;
  count: number;
}
/** Выписка, присланная боту и ждущая обработки */
export interface QueuedStatement {
  id: number;
  userId: number;
  userName: string | null;
  fileName: string;
  bank: string;
  account: string;
  dateFrom: string | null;
  dateTo: string | null;
  count: number;
}
/** Месяц участника: начисления и прочие траты за счёт базы, выплаты ему */
export interface MemberMonth {
  ym: string;
  userId: number;
  credit: number;
  spent: number;
  paid: number;
  /** Траты из личного фонда участника */
  fundSpent: number;
}
export interface MemberStats {
  members: { userId: number; name: string; fund: { id: number; name: string } | null }[];
  months: MemberMonth[];
  byFund: { userId: number; fundId: number; fundName: string; total: number; count: number }[];
}
/** Цена единицы на дату: price в currency, rate это курс currency к основной валюте. */
export interface MarketPrice {
  currency: string;
  price: number;
  priceDate: string | null;
  rate: number;
  rateOnDate: boolean;
}

export interface PotQuotes {
  /** Валюта цены: котировки акции или основная валюта базы для курса */
  currency: string;
  points: { date: string; price: number }[];
  /** toPotId: продажа актива положила деньги в этот вклад; linked: запись следует за продажей актива и руками не правится */
  moves: { id: number; date: string; amount: number; units: number; comment: string; toPotId: number | null; linked: boolean; pairPotId: number | null; salePotId: number | null; price: number | null }[];
}

/** Запись до или после изменения; у корректировки нет фонда и вида. */
export interface ChangeState {
  date: string;
  amount: number;
  comment: string;
  tags: string[];
  kind?: 'expense' | 'income';
}

export interface ClosedChange {
  id: number;
  kind: 'entry' | 'adjustment' | 'asset_value' | 'pot_move' | 'transfer';
  recordId: number;
  action: 'create' | 'update' | 'delete';
  before: ChangeState | null;
  after: ChangeState | null;
  fundBefore: string | null;
  fundAfter: string | null;
  createdAt: string;
  revertedAt: string | null;
  userName: string | null;
}

export interface Adjustment {
  id: number;
  date: string;
  amount: number;
  comment: string;
  closed: boolean;
  tags: string[];
}

export interface Tag {
  id: number;
  name: string;
  count: number;
}
export interface TagStats {
  rows: { ym: string; tagId: number; name: string; total: number; count: number }[];
  untagged: { ym: string; total: number }[];
  currentYm: string;
}
export interface StatementInfo {
  /** updated: время последнего изменения разбора этого банка, ISO; null, если неизвестно */
  banks: { id: string; title: string; formats: string; updated: string | null }[];
}
export interface ImportRow {
  id: number;
  bank: string;
  date: string;
  amount: number;
  currency: string;
  op: string;
  details: string;
  suggestedAction: 'expense' | 'income' | 'skip' | 'settlement';
  suggestedFundId: number | null;
  suggestedUserId: number | null;
  suggestionSource: string;
  hint: string;
  suggestedTags: string[];
  /** Теги похожих прошлых операций: показываются первыми */
  tagHints?: string[];
  baseAmount: number | null;
  rate: number | null;
  rateDate: string | null;
  /** Почему приложение само предложило пропуск (группа во вкладке «Пропуск») */
  skipGroup: 'transfer' | 'repeat' | 'settled' | 'cancel' | 'other';
}
export interface ImportBatch {
  id: number;
  userId: number;
  files: string[];
  warnings: string[];
  startYm: string;
  baseCurrency: string;
  closedMonths: string[];
  rows: ImportRow[];
  /** Сохранённый черновик решений по строкам */
  draft: Record<string, unknown> | null;
  /** Версия черновика: растёт с каждым сохранением */
  draftRev: number;
}
export interface SentImport {
  id: number;
  files: string[];
  userId: number;
  sentAt: string;
  posted: number;
  skipped: number;
  pending: number;
  /** Удалённый черновик: ничего не внесено, вернуть можно на проверку */
  cancelled: boolean;
}
export interface IncomeCategoryOption {
  category: string;
  tag: string;
  earnedBy: number | null;
  count: number;
}

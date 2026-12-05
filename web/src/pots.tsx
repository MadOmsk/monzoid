import { useEffect, useRef, useState } from 'react';
import { api, ApiError, confirmAction, useLoad, withRecalc, type AssetValue, type Entry, type MarketPrice, type MonthReport, type Pot, type PotQuotes } from './api';
import { confirmLeave, useBack } from './back';
import { EntryForm } from './entries';
import { FxFields, useFx } from './fx';
import { numberInput, amount, dayMonth, fundLabel, moneyRounded as money, monthShort, niceTicks, shiftYm, parseMoney, parseUnits, signedRounded as signed, symbol, today, toGroupedInput, toInput, tone } from './format';
import { Banner, Button, DateInput, Header, Segmented, Spinner, useRemembered } from './ui';

const FOREIGN_CURRENCIES = ['USD', 'EUR', 'RUB', 'GBP', 'CNY', 'TRY', 'AED', 'KZT', 'KGS', 'UZS'];

const KIND_TITLES: [Pot['kind'], string][] = [['currency', 'Валюта'], ['stock', 'Акции'], ['asset', 'Активы'], ['cash', 'Деньги в основной валюте']];

type Payout = NonNullable<Pot['payout']>;
const PAYOUT_WORDS: Record<Payout, string> = { day: 'каждый день', month: 'раз в месяц', quarter: 'раз в квартал', year: 'раз в год', end: 'в конце срока' };

/** Первая выплата: ближайшее после открытия число day; null, если оно совпадает с днём открытия (выплаты от него). */
function firstPayout(from: string, day: number): string | null {
  const [y, m, d] = from.split('-').map(Number);
  if (day === d) return null;
  const at = (year: number, month: number) => {
    const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return `${year}-${String(month).padStart(2, '0')}-${String(Math.min(day, last)).padStart(2, '0')}`;
  };
  const same = at(y, m);
  return same > from ? same : m === 12 ? at(y + 1, 1) : at(y, m + 1);
}

/**
 * Поля депозита для нового вклада и карточки: номинальная ставка, как часто начисляются проценты, дата открытия
 * и когда выплата: у ежедневного ничего, у ежемесячного число месяца, у квартального и годового дата первой выплаты.
 * optional: пустая ставка значит обычный вклад без процентов, остальные поля тогда скрыты.
 */
function useDepositForm(optional = false) {
  const [rate, setRate] = useState('');
  const [payout, setPayout] = useState<Payout>('month');
  const [from, setFrom] = useState(today());
  const [day, setDay] = useState('');
  const [first, setFirst] = useState('');
  const [interestTo, setInterestTo] = useState<'pot' | 'free'>('pot');
  const load = (pot: Pot) => {
    setInterestTo(pot.interestTo ?? 'pot');
    setRate(pot.rate ? String(pot.rate).replace('.', ',') : '');
    setPayout(pot.payout ?? 'month');
    setFrom(pot.rateFrom ?? today());
    setDay(pot.payoutFirst ? String(Number(pot.payoutFirst.slice(8))) : '');
    setFirst(pot.payoutFirst ?? '');
  };
  /** Поля запроса, null для обычного вклада или текст ошибки */
  const body = (): { rate: number; payout: Payout; rateFrom: string; payoutFirst: string | null; interestTo: 'pot' | 'free' } | null | string => {
    if (optional && !rate.trim()) return null;
    const value = parseUnits(rate);
    if (!value || value <= 0 || value > 100) return 'Укажи ставку, например 14,5.';
    if (payout === 'day') return { rate: value, payout, rateFrom: from, payoutFirst: null, interestTo };
    if (payout === 'end' && !first) return 'Укажи дату окончания срока.';
    if (payout !== 'month') return { rate: value, payout, rateFrom: from, payoutFirst: first || null, interestTo };
    const n = day.trim() ? Number(day) : null;
    if (n !== null && (!Number.isInteger(n) || n < 1 || n > 31)) return 'День выплаты это число месяца от 1 до 31.';
    return { rate: value, payout, rateFrom: from, payoutFirst: n === null ? null : firstPayout(from, n), interestTo };
  };
  const shown = !optional || !!rate.trim();
  const fields = (
    <>
      <label className="field">
        <span>Номинальная ставка, % годовых{optional && ', если это депозит'}</span>
        <input inputMode="decimal" placeholder={optional ? 'Без процентов' : '14,5'} value={rate} onChange={(e) => setRate(numberInput(e.target.value, { decimals: 4 }))} />
      </label>
      {shown && (
        <>
          <p className="muted small">Номинальная ставка из договора, а не эффективная (ГЭСВ): эффективная уже включает капитализацию, и проценты по ней посчитаются завышенными.</p>
          <label className="field">
            <span>Начисление процентов</span>
            <select value={payout} onChange={(e) => setPayout(e.target.value as Payout)}>
              <option value="day">Каждый день</option>
              <option value="month">Раз в месяц</option>
              <option value="quarter">Раз в квартал</option>
              <option value="year">Раз в год</option>
              <option value="end">В конце срока</option>
            </select>
          </label>
          <label className="field">
            <span>Куда идут проценты</span>
            <select value={interestTo} onChange={(e) => setInterestTo(e.target.value as 'pot' | 'free')}>
              <option value="pot">Во вклад: прибавляются к депозиту</option>
              <option value="free">В свободные: выплата на карту</option>
            </select>
          </label>
          <div className="field"><span>Дата открытия: проценты идут со следующего дня</span><DateInput label="Дата открытия" value={from} onChange={setFrom} /></div>
          {payout === 'month' && (
            <label className="field">
              <span>День выплаты, число месяца</span>
              <input inputMode="numeric" placeholder={`Как день открытия: ${Number(from.slice(8))}`} value={day} onChange={(e) => setDay(e.target.value.replace(/\D/g, '').slice(0, 2))} />
            </label>
          )}
          {(payout === 'quarter' || payout === 'year') && (
            <div className="field">
              <span>Дата первой выплаты, если не через {payout === 'quarter' ? 'квартал' : 'год'} от открытия</span>
              <DateInput label="Дата первой выплаты" value={first} min={from} onChange={setFirst} />
            </div>
          )}
          {payout === 'end' && (
            <div className="field">
              <span>Дата окончания срока: в этот день выплачиваются проценты</span>
              <DateInput label="Дата окончания срока" value={first} min={from} onChange={setFirst} />
            </div>
          )}
          <p className="muted small">
            {payout === 'end'
              ? 'Срочный депозит: проценты считаются каждый день с остатка и выплачиваются одной суммой в день окончания срока, за дни с открытия по день перед окончанием.'
              : payout === 'day'
              ? 'Проценты считаются и прибавляются каждый день, поэтому каждый день идут и на вчерашние. Набежавшая сумма видна в карточке вклада, начислить её можно когда удобно, напоминание раз в месяц.'
              : 'Проценты считаются каждый день с остатка, а в день выплаты сумма за период прибавляется к вкладу и дальше тоже приносит проценты. Первый период может быть короче: от открытия до первой выплаты.'}
            {' '}Каждое начисление нужно подтвердить, сумму можно поправить по банку.
          </p>
        </>
      )}
    </>
  );
  const reset = () => {
    setRate('');
    setPayout('month');
    setFrom(today());
    setDay('');
    setFirst('');
    setInterestTo('pot');
  };
  return { load, reset, body, fields };
}

function shortDate(date: string): string {
  return dayMonth(date, true);
}

type Period = '1m' | '3m' | '6m' | '1y' | '2y';
const PERIOD_DAYS: Record<Period, number> = { '1m': 31, '3m': 92, '6m': 183, '1y': 366, '2y': 731 };

function percent(ratio: number): string {
  const text = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1, minimumFractionDigits: 1 }).format(ratio * 100).replace('-', '−');
  return `${ratio > 0 ? '+' : ''}${text}%`;
}

/** Крупный знак валюты вклада: ₸ у депозитов, $ € ₽ у валюты, валюта котировки у акций. */
function PotCurrency({ pot }: { pot: Pot }) {
  const sign = symbol(pot.kind === 'cash' ? undefined : pot.currency);
  return <span className="pot-cur" title={pot.currency} aria-hidden>{sign}</span>;
}

/** Ставка и ближайшие проценты депозита, в основной валюте или в валюте; null у вклада без ставки. */
function depositFacts(p: Pot): string | null {
  if (!p.rate) return null;
  const expected = p.interest?.expectedUnits != null ? `${amount(p.interest.expectedUnits)} ${symbol(p.currency)}` : p.interest?.expected ? money(p.interest.expected) : null;
  const state = p.interest?.due && p.interest.remind ? 'проценты ждут подтверждения' : p.payout !== 'day' && p.interest?.next ? `${expected ? `≈ ${expected} к ` : 'выплата '}${shortDate(p.interest.next)}` : `начисление ${PAYOUT_WORDS[p.payout ?? 'month']}`;
  return `Депозит ${amount(p.rate)}% · ${state}`;
}

function potFacts(p: Pot): string {
  if (p.kind === 'stock') return `${p.ticker} · ${amount(p.units, 4)} шт.${p.price !== null ? ` · ${amount(p.price)} ${symbol(p.currency)}` : ''}`;
  if (p.kind === 'currency') return depositFacts(p) ?? `${amount(p.units)} ${symbol(p.currency)}${p.price !== null ? ` · курс ${amount(p.price)}` : ''}`;
  if (p.kind === 'asset') return p.units <= 0 ? 'Продан' : p.valuedAt ? `Оценка на ${shortDate(p.valuedAt)}` : 'По уплаченной сумме';
  return depositFacts(p) ?? 'В основной валюте';
}

/** Проценты по вкладам после месяца since (весь срок без него): в основной валюте и у одного вклада в его валюте. */
function interestOf(pots: Pot[], since?: string) {
  const rows = pots.flatMap((p) => p.interestByMonth ?? []).filter((r) => !since || r.ym > since);
  return { amount: rows.reduce((s, r) => s + r.amount, 0), units: rows.reduce((s, r) => s + r.units, 0) };
}

/** Остатка нет: у вклада в основной валюте ноль денег, у валюты и акций ноль единиц. Такой вклад можно удалить. */
function isEmptyPot(p: Pot): boolean {
  return p.kind === 'cash' ? p.balance === 0 : Math.abs(p.units) < 1e-9;
}

/** Вложено и стоимость по вкладам с известной оценкой. */
function totals(pots: Pot[]) {
  const valued = pots.filter((p) => p.value !== null);
  const invested = valued.reduce((sum, p) => sum + p.balance, 0);
  const value = valued.reduce((sum, p) => sum + p.value!, 0);
  return { invested, value, gain: value - invested, ratio: invested > 0 ? (value - invested) / invested : 0 };
}

function Gain({ gain, ratio }: { gain: number; ratio: number }) {
  if (gain === 0) return <span>0</span>;
  return <span className={tone(gain)}>{signed(gain)} · {percent(ratio)}</span>;
}

/** Подвкладка вкладов: валюта, акции, депозиты (все вклады в основной валюте, в том числе деньги от сделок) или активы. */
type Tab = Pot['kind'];
const TABS: [Tab, string][] = [['cash', 'Депозиты'], ['currency', 'Валюта'], ['stock', 'Акции'], ['asset', 'Активы']];
const tabOf = (kind: Pot['kind']): Tab => kind;
/** Стоимость и вложенное подвкладки на конец месяца из отчёта */
function monthSlice(m: MonthReport, tab: Tab) {
  if (tab === 'currency') return { value: m.currencyAfter, invested: m.currencyInvested };
  if (tab === 'stock') return { value: m.stocksAfter, invested: m.stocksInvested };
  // Деньги в основной валюте стоят столько, сколько вложено
  if (tab === 'cash') return { value: m.cashInvested, invested: m.cashInvested };
  return { value: m.assetsAfter, invested: m.assetsInvested };
}

/**
 * Изменение стоимости за период без учёта довнесений и выводов: сегодняшняя стоимость против конца месяца
 * N месяцев назад, минус то, что за это время вложили. Купленное внутри периода считается от цены покупки,
 * а не от курса начала периода. Месяц берётся по закрытым отчётам, поэтому «Месяц» это с конца прошлого месяца.
 * Проценты по депозитам за период входят в доход.
 */
function periodGains(months: MonthReport[], now: { value: number; invested: number }, current: string | undefined, tab: Tab, pots: Pot[]) {
  if (!current) return [];
  return ([['Месяц', 1], ['Год', 12]] as const).flatMap(([label, back]) => {
    const then = months.find((m) => m.ym === shiftYm(current, -back));
    if (!then) return [];
    const was = monthSlice(then, tab);
    const added = now.invested - was.invested;
    // Проценты не изменение стоимости, а доход: те, что легли во вклад, уже в added, поэтому прибавляются отдельно
    const gain = now.value - was.value - added + interestOf(pots, then.ym).amount;
    // Процент от денег, которые работали в периоде: стоимость в начале плюс докупленное, иначе мелкий старт раздувает процент
    const base = was.value + Math.max(0, added);
    return [{ label, since: `конца ${monthShort(then.ym)}`, gain, ratio: base > 0 ? gain / base : null }];
  });
}

function dayLabel(date: string): string {
  return dayMonth(date);
}

/** Вкладка «Вклады» в нижней панели. Доход за месяцы считается по закрытым месяцам, как в статистике. */
export function PotsScreen({ base, isAdmin, userId, currency, currentYm, openPot, onOpened }: { base: string; isAdmin: boolean; userId: number; currency: string; currentYm: string; openPot?: number | null; onOpened?: () => void }) {
  const { data, error } = useLoad<{ months: MonthReport[] }>(`${base}/history`);
  if (error) return <Banner kind="error">{error}</Banner>;
  if (!data) return <Spinner />;
  return (
    <>
      <h1>Вклады и активы</h1>
      <PotsView base={base} isAdmin={isAdmin} userId={userId} currency={currency} months={data.months.filter((m) => m.closed)} currentYm={currentYm} openPot={openPot} onOpened={onOpened} />
    </>
  );
}

/** Вклады: доходность всего, по группам и по каждому вкладу. */
function PotsView({ base, isAdmin, userId, currency, months = [], currentYm, openPot, onOpened }: { base: string; isAdmin: boolean; userId: number; currency: string; months?: MonthReport[]; currentYm?: string; openPot?: number | null; onOpened?: () => void }) {
  const { data, error, reload } = useLoad<Pot[]>(`${base}/pots`);
  const [openId, setOpenId] = useState<number | null>(openPot ?? null);
  // Пришли из плашки процентов: вклад уже открыт, запрос больше не нужен
  useEffect(() => { if (openPot) onOpened?.(); }, []);
  const [showSold, setShowSold] = useState(false);
  const [showClosed, setShowClosed] = useState(false);
  const [tab, setTab] = useRemembered<Tab>(`${base}:potsTab`, 'cash');
  // Фильтр по валюте на вкладке «Валюта»: '' значит все
  const [fxFilter, setFxFilter] = useRemembered<string>(`${base}:potsFx`, '');
  useBack(openId !== null, 2, () => setOpenId(null));

  if (error) return <Banner kind="error">{error}</Banner>;
  if (!data) return <Spinner />;
  const open = data.find((p) => p.id === openId);
  if (open?.kind === 'asset') return <AssetDetail base={base} pot={open} isAdmin={isAdmin} userId={userId} ym={currentYm ?? today().slice(0, 7)} onChanged={reload} onBack={() => setOpenId(null)} />;
  if (open) return <PotDetail base={base} pot={open} isAdmin={isAdmin} onChanged={reload} onBack={() => setOpenId(null)} onOpenPot={(id) => { setOpenId(id); window.scrollTo(0, 0); }} />;

  // Удалённые вклады с историей в списках и формах не участвуют; их можно открыть внизу вкладки
  const closed = data.filter((p) => p.closed);
  const live = data.filter((p) => !p.closed);
  // Администратору видны все вкладки: на пустой можно завести первый вклад этого вида
  const present = isAdmin ? TABS : TABS.filter(([t]) => live.some((p) => tabOf(p.kind) === t));
  const current = present.some(([t]) => t === tab) ? tab : present[0]?.[0] ?? 'currency';
  // Валюты в фильтре по убыванию общей стоимости вкладов в них
  const fxCurrencies = [...live.filter((p) => p.kind === 'currency').reduce((m, p) => m.set(p.currency, (m.get(p.currency) ?? 0) + (p.value ?? p.balance)), new Map<string, number>())]
    .sort((a, b) => b[1] - a[1])
    .map(([c]) => c);
  const fx = current === 'currency' && fxCurrencies.includes(fxFilter) ? fxFilter : '';
  const shown = live.filter((p) => tabOf(p.kind) === current && (!fx || p.currency === fx));
  const closedHere = closed.filter((p) => tabOf(p.kind) === current);
  // Проценты по депозитам вкладки за всё время: входят в доход вместе с изменением курса
  const interest = interestOf(shown);
  const deposits = current === 'cash' || current === 'currency';
  // У проданных активов стоимость 0; они не мешают итогу, но и не входят в «вложено» как действующие
  const sum = totals(shown);
  // За день: только вклады с котировкой за два дня; дата самая ранняя из них
  const days = shown.flatMap((p) => (p.day ? [p.day] : []));
  const day = days.length ? { gain: days.reduce((s, d) => s + d.gain, 0), since: days.map((d) => d.since).sort()[0] } : null;
  const dates = [...new Set(shown.flatMap((p) => (p.rateDate ? [p.rateDate] : [])))].sort();
  // Сколько каждой валюты всего: под суммой в основной валюте, по убыванию стоимости
  const byCurrency = [...shown.filter((p) => p.kind === 'currency' && p.units > 0).reduce((m, p) => {
    const c = m.get(p.currency) ?? { units: 0, value: 0 };
    return m.set(p.currency, { units: c.units + p.units, value: c.value + (p.value ?? 0) });
  }, new Map<string, { units: number; value: number }>())].sort((a, b) => b[1].value - a[1].value);
  const valueTitle = { currency: 'Стоимость валюты', stock: 'Стоимость акций', cash: 'На депозитах', asset: 'Стоимость активов' }[current];
  return (
    <>
      {live.length === 0 && <p className="muted">Вкладов пока нет. Их можно завести ниже на каждой вкладке: валюту, акции, активы вроде квартиры и машины или деньги в основной валюте.</p>}
      {live.length > 0 && shown.length === 0 && <p className="muted">Здесь пока ничего нет, первый можно завести ниже.</p>}
      {live.filter((p) => p.interest?.due && p.interest.remind).map((p) => (
        <button key={p.id} type="button" className="banner warn as-button" onClick={() => { setOpenId(p.id); window.scrollTo(0, 0); }}>
          Проценты по вкладу «{p.name}» за {shortDate(p.interest!.due!.from)} – {shortDate(p.interest!.due!.last)} ждут подтверждения: {p.interest!.due!.units !== null ? `${amount(p.interest!.due!.units)} ${symbol(p.currency)}` : money(p.interest!.due!.amount)}
        </button>
      ))}
      {present.length > 1 && <div className="sticky-head"><Segmented<Tab> value={current} options={present} onChange={setTab} subtabs /></div>}
      {current === 'currency' && fxCurrencies.length > 1 && (
        <Segmented<string> value={fx} options={[['', 'Все'], ...fxCurrencies.map((c): [string, string] => [c, `${symbol(c)} ${c}`])]} onChange={setFxFilter} />
      )}
      {shown.length > 0 && (
        <div className="tiles">
          <div className="tile full">
            <span>{valueTitle}</span>
            <strong>{money(sum.value)}</strong>
            {current === 'currency' && byCurrency.length > 0 && (
              <div className="tile-fx">
                {byCurrency.map(([c, t]) => <span key={c}>{amount(t.units)}{' '}{symbol(c)}</span>)}
              </div>
            )}
            {current !== 'cash' && <small>{current === 'asset' ? 'уплачено' : 'вложено'} {money(sum.invested)}</small>}
          </div>
          {/* Доход: изменение курса или котировки плюс проценты по депозитам (у вкладов в основной валюте только проценты) */}
          <div className="tile full">
            <span>{current === 'asset' ? 'Изменение оценки' : 'Доход'}</span>
            <dl className="period-gains">
              {day && (
                <div>
                  <dt>День <span className="muted">с {dayLabel(day.since)}</span></dt>
                  <dd className={tone(day.gain)}>{signed(day.gain)}{sum.value - day.gain > 0 && <span className="muted"> · {percent(day.gain / (sum.value - day.gain))}</span>}</dd>
                </div>
              )}
              {/* Итоги по месяцам считаются по всей валюте, поэтому при фильтре по одной валюте их нет */}
              {(fx ? [] : periodGains(months, sum, currentYm, current, shown)).map((g) => (
                <div key={g.label}>
                  <dt>{g.label} <span className="muted">с {g.since}</span></dt>
                  <dd className={tone(g.gain)}>{signed(g.gain)}{g.ratio !== null && <span className="muted"> · {percent(g.ratio)}</span>}</dd>
                </div>
              ))}
              <div>
                <dt>Всё время <span className="muted">к вложенному</span></dt>
                <dd className={tone(sum.gain + interest.amount)}>{signed(sum.gain + interest.amount)}{sum.invested > 0 && <span className="muted"> · {percent((sum.gain + interest.amount) / sum.invested)}</span>}</dd>
              </div>
            </dl>
            {deposits && <small>{interest.amount ? <>в том числе проценты {signed(interest.amount)}{fx && interest.units ? ` (${amount(interest.units)} ${symbol(fx)})` : ''}</> : 'процентов пока нет: ставку можно задать в настройках вклада'}</small>}
          </div>
        </div>
      )}
      {KIND_TITLES.filter(([kind]) => tabOf(kind) === current).map(([kind, title]) => {
        const all = live.filter((p) => p.kind === kind && (!fx || p.currency === fx));
        // Проданные активы стоят 0 и только мешают; их можно показать кнопкой
        const sold = kind === 'asset' ? all.filter((p) => p.units <= 0) : [];
        const group = showSold ? all : all.filter((p) => !sold.includes(p));
        if (!all.length) return null;
        // Валюта группируется по валютам: группы по убыванию общей стоимости (как фильтр), внутри по убыванию стоимости
        const lists = kind === 'currency'
          ? fxCurrencies.map((c) => ({ currency: c, pots: group.filter((p) => p.currency === c) })).filter((l) => l.pots.length)
          : [{ currency: null as string | null, pots: group }];
        return (
          <section key={kind} className="pot-group">
            {kind === 'asset' && <small className="muted pot-group-sum">Покупка и продажа не входят в доходы и расходы, стоимость задаётся оценкой</small>}

            {lists.map((list) => (
            <div key={list.currency ?? kind} className="pot-sublist">
            {list.currency && lists.length > 1 && (
              <div className="pot-cur-head">
                <b>{symbol(list.currency)} {list.currency}</b>
                <span>
                  {amount(list.pots.reduce((s, p) => s + p.units, 0))}{' '}{symbol(list.currency)} · {money(list.pots.reduce((s, p) => s + (p.value ?? p.balance), 0))}
                </span>
              </div>
            )}
            <ul className="tag-rank">
              {list.pots.map((p) => {
                // Доход вклада: изменение курса и все проценты по нему
                const earned = interestOf([p]).amount;
                const gain = (p.value !== null ? p.value - p.balance : 0) + earned;
                const deposit = depositFacts(p);
                const value = p.value !== null ? money(p.value) : 'нет курса';
                // У валюты сверху количество в её валюте, под ним стоимость в основной
                const isFx = p.kind === 'currency';
                return (
                  <li key={p.id}>
                    <button type="button" className="pot-row" onClick={() => { setOpenId(p.id); window.scrollTo(0, 0); }}>
                      {p.kind !== 'asset' && <PotCurrency pot={p} />}
                      <div className="pot-body">
                        <div className="fund-top"><span className="entry-title">{p.name}{p.inFree && <span className="pot-mark">в свободных</span>}</span><b>{isFx ? `${amount(p.units)}\u00a0${symbol(p.currency)}` : value}</b></div>
                        <div className="fund-bottom muted">
                          <span>{isFx ? (p.price !== null ? `курс ${amount(p.price)}` : '') : potFacts(p)}</span>
                          {isFx && <span className="pot-value">{value}</span>}
                        </div>
                        {isFx && deposit && <div className="fund-bottom muted"><span>{deposit}</span></div>}
                        {p.kind === 'cash' && earned !== 0 && <div className="fund-bottom muted"><span>проценты <span className={tone(earned)}>{signed(earned)}</span></span></div>}
                        {p.kind === 'asset' && p.units > 0 && <div className="fund-bottom muted"><span>уплачено {money(p.balance)}</span></div>}
                        {p.kind !== 'cash' && p.kind !== 'asset' && <div className="fund-bottom muted"><span>вложено {money(p.balance)}{p.balance > 0 && <> · <Gain gain={gain} ratio={gain / p.balance} /></>}</span></div>}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
            </div>
            ))}
            {sold.length > 0 && (
              <button type="button" className="link" onClick={() => setShowSold(!showSold)}>
                {showSold ? 'Скрыть проданные' : `Показать проданные: ${sold.length}`}
              </button>
            )}
          </section>
        );
      })}
      {closedHere.length > 0 && (
        <section className="pot-group">
          <button type="button" className="link" onClick={() => setShowClosed(!showClosed)}>
            {showClosed ? 'Скрыть удалённые' : `Удалённые вклады: ${closedHere.length}`}
          </button>
          {showClosed && (
            <ul className="tag-rank">
              {closedHere.map((p) => (
                <li key={p.id}>
                  <button type="button" className="pot-row" onClick={() => { setOpenId(p.id); window.scrollTo(0, 0); }}>
                    <PotCurrency pot={p} />
                    <div className="pot-body">
                      <div className="fund-top"><span className="entry-title muted">{p.name}</span><b className="muted">удалён</b></div>
                      <div className="fund-bottom muted"><span>остаток 0, история сохранена</span></div>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {dates.length > 0 && <p className="muted small">Курсы и котировки обновляются раз в день, данные на {dates.map((d) => dayMonth(d)).join(', ')}. Курсы: Нацбанк РК, котировки: Yahoo Finance. Нажми на вклад, чтобы посмотреть котировки за год.</p>}
      {isAdmin && current === 'stock' && <StockTrade base={base} pots={live} onChanged={reload} />}
      {isAdmin && current !== 'stock' && <PotTransfer base={base} pots={live} onChanged={reload} />}
      {isAdmin && <PotsManager key={current} base={base} tab={current} pots={shown} baseCurrency={currency} onChanged={reload} />}
    </>
  );
}

function PotDetail({ base, pot, isAdmin, onChanged, onBack, onOpenPot }: { base: string; pot: Pot; isAdmin: boolean; onChanged: () => Promise<void>; onBack: () => void; onOpenPot: (id: number) => void }) {
  // У вклада в основной валюте котировок нет, но сделки приходят тем же запросом
  const { data, error, reload } = useLoad<PotQuotes>(`${base}/pots/${pot.id}/quotes`);
  // Все вклады: перевод из этого вклада в другой
  const allPots = useLoad<Pot[]>(isAdmin && (pot.kind === 'cash' || pot.kind === 'currency') ? `${base}/pots` : null).data;
  const [period, setPeriod] = useState<Period>('1y');
  // Доход: изменение курса плюс все проценты по вкладу (и прибавленные к нему, и выплаченные в свободные)
  const earned = interestOf([pot]);
  const gain = (pot.value !== null ? pot.value - pot.balance : 0) + earned.amount;
  const depositable = pot.kind === 'cash' || pot.kind === 'currency';

  const from = new Date(Date.now() - PERIOD_DAYS[period] * 86_400_000).toISOString().slice(0, 10);
  const points = data?.points.filter((p) => p.date >= from) ?? [];
  // Проценты валютного депозита это не покупка: в среднюю цену и на график не идут
  const buys = data?.moves.filter((m) => m.units > 0 && m.price !== null && !m.linked) ?? [];
  const boughtUnits = buys.reduce((sum, m) => sum + m.units, 0);
  const average = boughtUnits ? buys.reduce((sum, m) => sum + m.price! * m.units, 0) / boughtUnits : null;
  const first = points[0];
  const last = points[points.length - 1];
  const unit = data ? symbol(data.currency) : '';
  // Правка сделки открывается отдельным экраном поверх карточки
  const [deal, setDeal] = useState<Move | null>(null);
  useBack(!!deal, 3, () => setDeal(null));
  const dealsChanged = async () => { await Promise.all([reload(), onChanged()]); };
  const refresh = dealsChanged;
  // Настройки вклада тоже отдельным экраном, все поля сразу
  const [settings, setSettings] = useState(false);
  useBack(settings, 3, () => setSettings(false));
  if (deal) return <DealEditor base={base} pot={pot} move={deal} unit={unit} onClose={() => setDeal(null)} onChanged={dealsChanged} />;
  if (settings) {
    return (
      <>
        <Header title="Настройки вклада" onBack={() => setSettings(false)} />
        <PotSettings base={base} pot={pot} onChanged={async () => { await refresh(); setSettings(false); }} />
      </>
    );
  }

  return (
    <>
      <Header title={pot.name} onBack={onBack} />
      {pot.kind === 'currency' || pot.kind === 'stock' ? (
        // Сколько валюты или акций: главное в карточке, крупно; курс или цена под ним
        <div className="pot-headline">
          <PotCurrency pot={pot} />
          <strong>{pot.kind === 'stock' ? `${amount(pot.units, 4)} шт.` : `${amount(pot.units)} ${symbol(pot.currency)}`}</strong>
          {pot.price !== null && (
            <span>{pot.kind === 'stock' ? `${pot.ticker} · ${amount(pot.price)} ${symbol(pot.currency)} за штуку` : `курс ${amount(pot.price)} ${symbol()} за 1 ${symbol(pot.currency)}`}</span>
          )}
          {depositFacts(pot) && <span>{depositFacts(pot)}</span>}
        </div>
      ) : (
        <div className="pot-headline">
          <PotCurrency pot={pot} />
          <strong>{money(pot.value ?? pot.balance)}{pot.inFree && <span className="pot-mark">в свободных</span>}</strong>
          <span>{potFacts(pot)}</span>
        </div>
      )}
      {pot.closed && (
        <div className="banner info stack">
          <span>Вклад удалён: остаток 0, в списках его нет, а прошлые месяцы считаются с его историей.</span>
          {isAdmin && <div className="inline-form"><Button small onClick={async () => { await api.patch(`${base}/pots/${pot.id}`, { closed: false }); await onChanged(); }}>Вернуть вклад</Button></div>}
        </div>
      )}
      <div className="tiles">
        <div className="tile"><span>Стоимость</span><strong>{pot.value !== null ? money(pot.value) : 'нет курса'}</strong><small>вложено {money(pot.balance)}</small></div>
        <div className="tile">
          <span>Доход</span>
          <strong className={tone(gain)}>{signed(gain)}</strong>
          {pot.balance > 0 && <small>{percent(gain / pot.balance)} к вложенному</small>}
        </div>
        {depositable && (pot.rate || earned.amount !== 0) && (
          <div className="tile full">
            <span>Проценты всего</span>
            <strong className={tone(earned.amount)}>{pot.kind === 'currency' ? `${amount(earned.units)} ${symbol(pot.currency)}` : money(earned.amount)}</strong>
            <small>{pot.kind === 'currency' ? `${money(earned.amount)} по курсу на дни начисления · ` : ''}входят в доход</small>
          </div>
        )}
        {average !== null && last && (
          <div className="tile full">
            <span>Средняя цена покупки</span>
            <strong>{amount(average)} {unit}</strong>
            <small>сейчас {amount(last.price)} {unit} · <span className={tone(last.price - average)}>{percent(last.price / average - 1)}</span></small>
          </div>
        )}
      </div>

      {depositable && <Deposit base={base} pot={pot} isAdmin={isAdmin} onChanged={refresh} />}
      {isAdmin && (
        <button type="button" className="section-link" onClick={() => setSettings(true)}>
          <span>Настройки вклада</span>
          <span className="muted" aria-hidden>›</span>
        </button>
      )}
      {!isAdmin && <PotSettingsSummary pot={pot} />}

      {pot.kind !== 'cash' && (
        <>
          <h2>{pot.kind === 'stock' ? `Котировка, ${unit}` : `Курс ${pot.currency}, ${unit}`}</h2>
          <Segmented value={period} options={[['1m', 'Месяц'], ['3m', '3 мес'], ['6m', 'Полгода'], ['1y', 'Год'], ['2y', '2 года']]} onChange={setPeriod} />
          {error && <Banner kind="error">{error}</Banner>}
          {!data && !error && <Spinner />}
          {data && points.length < 2 && <p className="muted">Котировок за этот период нет.</p>}
          {data && points.length >= 2 && (
            <>
              <p className="small">
                За период: <span className={tone(last.price - first.price)}>{percent(last.price / first.price - 1)}</span>
                <span className="muted"> · {amount(first.price)} → {amount(last.price)} {unit}</span>
              </p>
              <PriceChart points={points} buys={data.moves.filter((m) => m.price !== null && m.date >= from && m.units !== 0 && !m.linked)} average={average} unit={unit} period={period} />
            </>
          )}
        </>
      )}

      {data && (
        <>
          <h2>{pot.kind === 'cash' ? 'Переводы' : 'Покупки и продажи'}</h2>
          {isAdmin && (pot.kind === 'stock' && pot.ticker
            ? <StockTrade base={base} pots={[pot]} fixed={pot} onChanged={async () => { await Promise.all([reload(), onChanged()]); }} />
            : <PotMove base={base} pot={pot} onChanged={async () => { await Promise.all([reload(), onChanged()]); }} />)}
          {isAdmin && allPots && (pot.kind === 'cash' || pot.kind === 'currency') && (
            <PotTransfer base={base} pots={allPots} source={pot.id} onChanged={async () => { await Promise.all([reload(), onChanged()]); }} />
          )}
          <h2>История</h2>
          <Deals base={base} pot={pot} moves={data.moves} unit={unit} isAdmin={isAdmin} onOpenPot={onOpenPot} onEdit={setDeal} />
        </>
      )}
      {isAdmin && !pot.closed && <DeletePot base={base} pot={pot} onDeleted={async () => { onBack(); await onChanged(); }} />}
    </>
  );
}

interface AssetExpense {
  id: number;
  date: string;
  amount: number;
  comment: string;
  description: string;
  fundName: string | null;
}

/** Актив: стоимость по последней оценке, история оценок, сопутствующие расходы и сделки. */
function AssetDetail({ base, pot, isAdmin, userId, ym, onChanged, onBack }: { base: string; pot: Pot; isAdmin: boolean; userId: number; ym: string; onChanged: () => Promise<void>; onBack: () => void }) {
  const values = useLoad<AssetValue[]>(`${base}/pots/${pot.id}/values`);
  const deals = useLoad<PotQuotes>(`${base}/pots/${pot.id}/quotes`);
  const expenses = useLoad<AssetExpense[]>(`${base}/pots/${pot.id}/expenses`);
  const expensesTotal = (expenses.data ?? []).reduce((s, e) => s + e.amount, 0);
  const dealsChanged = async () => { await Promise.all([deals.reload(), values.reload(), onChanged()]); };
  const [date, setDate] = useState(today());
  const [value, setValue] = useState('');
  const [comment, setComment] = useState('');
  const [error, setError] = useState<string | null>(null);
  const owned = pot.units > 0;
  // Форма расхода по этому активу открывается поверх карточки: новый расход или правка существующего
  const [form, setForm] = useState<{ entry?: Entry } | null>(null);
  useBack(!!form, 3, async () => { if (await confirmLeave()) setForm(null); });
  const [deal, setDeal] = useState<Move | null>(null);
  useBack(!!deal, 3, () => setDeal(null));

  /** Полная операция для формы правки берётся из списка операций её месяца. */
  async function openExpense(id: number, date: string) {
    try {
      const entry = (await api.get<Entry[]>(`${base}/entries?ym=${date.slice(0, 7)}`)).find((e) => e.id === id);
      if (!entry) return setError('Операция не найдена.');
      setForm({ entry });
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function changed() {
    setError(null);
    await Promise.all([values.reload(), onChanged()]);
  }

  async function add() {
    const sum = parseMoney(value);
    if (sum === null || sum < 0) return setError('Проверь стоимость.');
    try {
      if ((await withRecalc((recalc) => api.post(`${base}/pots/${pot.id}/values`, { date, value: sum, comment, recalc }))) === null) return;
      setValue('');
      setComment('');
      await changed();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function remove(v: AssetValue) {
    if (!(await confirmAction(`Убрать оценку ${money(v.value)} на ${shortDate(v.date)}? Стоимость вернётся к предыдущей оценке.`))) return;
    try {
      if ((await withRecalc((recalc) => api.del(`${base}/pots/${pot.id}/values/${v.id}${recalc ? '?recalc=1' : ''}`))) === null) return;
      await changed();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  if (form) {
    const close = async () => {
      setForm(null);
      await Promise.all([expenses.reload(), onChanged()]);
    };
    return <EntryForm base={base} ym={ym} userId={userId} isAdmin={isAdmin} entry={form.entry} fundId={null} potId={pot.id} onClose={close} />;
  }
  if (deal) return <DealEditor base={base} pot={pot} move={deal} unit={symbol()} onClose={() => setDeal(null)} onChanged={dealsChanged} />;

  return (
    <>
      <Header title={pot.name} onBack={onBack} />
      <p className="muted small">{potFacts(pot)}</p>
      {isAdmin && <RenamePot base={base} pot={pot} onChanged={onChanged} />}
      {isAdmin && deals.data && !deals.data.moves.length && values.data && !values.data.length && pot.balance === 0 && <DeletePot base={base} pot={pot} onDeleted={async () => { onBack(); await onChanged(); }} />}
      <div className="tiles">
        <div className="tile"><span>Стоимость</span><strong>{money(pot.value ?? 0)}</strong>{owned && <small>{pot.valuedAt ? `оценка на ${shortDate(pot.valuedAt)}` : 'оценки ещё нет'}</small>}</div>
        <div className="tile"><span>{owned ? 'Уплачено' : 'Итог сделок'}</span><strong>{money(owned ? pot.balance : -pot.balance)}</strong><small>{owned ? 'покупка и вложения' : 'продажа минус покупка'}</small></div>
      </div>
      {error && <Banner kind="error">{error}</Banner>}

      <h2>Сопутствующие расходы</h2>
      <p className="muted small">Агентские, нотариус, ремонт, налог: списываются из свободных, на стоимость актива не влияют.</p>
      <Button small onClick={() => setForm({})}>Добавить расход</Button>
      {!!expenses.data?.length && (
        <>
          <ul className="tag-rank">
            {expenses.data.map((e) => (
              <li key={e.id}>
                <button type="button" onClick={() => openExpense(e.id, e.date)}>
                  <div className="fund-top"><span className="entry-title">{e.comment || e.description || 'без комментария'}</span><b>{money(e.amount)}</b></div>
                  <div className="fund-bottom muted small"><span>{shortDate(e.date)}{e.fundName ? ` · ${fundLabel(e.fundName)}` : ' · из свободных'}</span></div>
                </button>
              </li>
            ))}
          </ul>
          <dl className="facts">
            <div><dt>Сопутствующие расходы</dt><dd>{money(expensesTotal)}</dd></div>
            {owned && <div><dt>Уплачено с расходами</dt><dd><b>{money(pot.balance + expensesTotal)}</b></dd></div>}
          </dl>
        </>
      )}

      <h2>Оценки</h2>
      <p className="muted small">Стоимость в месяце берётся из последней оценки на его конец, до первой оценки актив стоит столько, сколько за него заплатили. Новая оценка не стирает старые.</p>
      {values.error && <Banner kind="error">{values.error}</Banner>}
      {!values.data && !values.error && <Spinner />}
      {values.data?.length === 0 && <p className="muted">Оценок пока нет.</p>}
      {!!values.data?.length && (
        <ul className="tag-rank">
          {values.data.map((v) => (
            <li key={v.id}>
              <div className="static">
                <div className="fund-top"><span className="entry-title">{shortDate(v.date)}</span><b>{money(v.value)}</b></div>
                <div className="fund-bottom muted small">
                  <span>{v.comment || 'без комментария'}{v.userName && ` · ${v.userName}`}</span>
                  {isAdmin && <button type="button" className="link" onClick={() => remove(v)}>Убрать</button>}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
      {isAdmin && owned && (
        <details className="section">
          <summary>Новая оценка</summary>
          <div className="section-body">
            <div className="inline-form wrap">
              <input aria-label="Стоимость" inputMode="text" placeholder={`Стоимость, ${symbol()}`} value={value} onChange={(e) => setValue(numberInput(e.target.value))} />
              <DateInput label="Дата оценки" value={date} max={today()} onChange={setDate} />
              <input aria-label="Комментарий" placeholder="Откуда оценка" value={comment} onChange={(e) => setComment(e.target.value)} />
              <Button small onClick={add}>Сохранить</Button>
            </div>
          </div>
        </details>
      )}

      <h2>Сделки</h2>
      {isAdmin && <PotMove base={base} pot={pot} onChanged={dealsChanged} />}
      {isAdmin && <OpeningEditor base={base} pot={pot} onChanged={dealsChanged} />}
      {deals.error && <Banner kind="error">{deals.error}</Banner>}
      {deals.data?.moves.length === 0 && <p className="muted">Сделок нет: актив был до начала учёта.</p>}
      {!!deals.data?.moves.length && <h2>История сделок</h2>}
      {!!deals.data?.moves.length && <Deals base={base} pot={pot} moves={deals.data.moves} unit={symbol()} isAdmin={isAdmin} onEdit={setDeal} />}
    </>
  );
}

/** Форма сделки: своим раскрывающимся разделом в карточке или телом внутри общего раздела. */
function Section({ title, inline, children }: { title: string; inline?: boolean; children: React.ReactNode }) {
  if (inline) return <div className="stack">{children}</div>;
  return (
    <details className="section">
      <summary>{title}</summary>
      <div className="section-body">{children}</div>
    </details>
  );
}

/** Число для поля ввода: до digits знаков после запятой, без лишних нулей. */
function decimalInput(value: number, digits: number): string {
  return String(Number(value.toFixed(digits))).replace('.', ',');
}

/**
 * Депозит: ставка, выплата и дата открытия, а когда период закончился, посчитанные проценты ждут подтверждения.
 * Сумму можно поправить по выписке банка; начисление пишется доходом и сразу ложится во вклад.
 */
function Deposit({ base, pot, isAdmin, onChanged }: { base: string; pot: Pot; isAdmin: boolean; onChanged: () => Promise<void> }) {
  const [sum, setSum] = useState('');
  const [toFree, setToFree] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const due = pot.interest?.due ?? null;
  // Куда пойдут проценты: как в настройке депозита, пока не выбрано другое
  const free = toFree ?? pot.interestTo === 'free';

  async function run(fn: () => Promise<unknown>) {
    try {
      if ((await fn()) === null) return;
      setError(null);
      setSum('');
      setToFree(null);
      await onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  // Валютный депозит: проценты вписываются в валюте вклада, в основную валюту их переведёт сервер по курсу на дату выплаты
  const fx = pot.kind === 'currency';
  const sign = symbol(pot.currency);
  const confirm = () => {
    if (fx) {
      const units = sum.trim() ? parseUnits(sum) : due!.units;
      if (!units || units <= 0) return setError('Проверь сумму процентов.');
      return run(() => withRecalc((recalc) => api.post(`${base}/pots/${pot.id}/interest`, { to: due!.to, units, toFree: free, recalc })));
    }
    const value = sum.trim() ? parseMoney(sum) : due!.amount;
    if (!value || value <= 0) return setError('Проверь сумму процентов.');
    return run(() => withRecalc((recalc) => api.post(`${base}/pots/${pot.id}/interest`, { to: due!.to, amount: value, toFree: free, recalc })));
  };
  const skip = async () => {
    if (!(await confirmAction(`Пропустить проценты за ${shortDate(due!.from)} – ${shortDate(due!.last)}? Следующий период посчитается от ${shortDate(due!.to)}.`))) return;
    return run(() => api.post(`${base}/pots/${pot.id}/interest`, { to: due!.to, skip: true }));
  };

  if (!pot.rate) return null;
  const expected = !due && pot.payout !== 'day' && pot.interest?.next && pot.interest.expected !== null;
  if (!due && !expected && !error) return null;
  return (
    <div className="stack">
      {error && <Banner kind="error">{error}</Banner>}
      {due && (
        <div className={`banner ${pot.interest?.remind ? 'warn' : 'info'} stack`}>
          <span>
            {pot.payout === 'day' ? `Набежало с ${shortDate(due.from)} по ${shortDate(due.to)} включительно` : `Проценты за ${shortDate(due.from)} – ${shortDate(due.last)}, выплата ${shortDate(due.to)}`} по ставке {amount(pot.rate)}%: <b>{fx && due.units !== null ? `${amount(due.units)} ${sign}` : money(due.amount)}</b>{fx && <> (≈ {money(due.amount)})</>}. Если в банке другая сумма, впиши её{fx && ` в ${sign}: в ${symbol()} она пересчитается по курсу Нацбанка на ${shortDate(due.to)}`}.
          </span>
          {isAdmin && (
            <>
              <input aria-label="Проценты" inputMode="decimal" placeholder={fx ? `${amount(due.units ?? 0)} ${sign}` : toGroupedInput(due.amount)} value={sum} onChange={(e) => setSum(numberInput(e.target.value))} />
              <select aria-label="Куда идут проценты" value={free ? 'free' : 'pot'} onChange={(e) => setToFree(e.target.value === 'free')}>
                <option value="pot">Во вклад</option>
                <option value="free">В свободные средства</option>
              </select>
              <div className="inline-form">
                <Button small onClick={confirm}>Начислить</Button>
                <Button small onClick={skip}>Пропустить</Button>
              </div>
            </>
          )}
        </div>
      )}
      {expected && (
        <div className="banner info">
          Ожидается {dayMonth(pot.interest!.next!)}: <b>≈ {fx && pot.interest!.expectedUnits !== null ? `${amount(pot.interest!.expectedUnits)} ${sign}` : money(pot.interest!.expected!)}</b>. Посчитано по нынешнему остатку; пополнения и снятия до выплаты изменят сумму.
        </div>
      )}
    </div>
  );
}

/**
 * Все настройки вклада одной формой: название, ставка депозита, учитывать в свободных и начальный остаток.
 * Уходит один запрос и только то, что изменилось; для закрытых месяцев спросят согласие на пересчёт.
 *
 * Учитывать в свободных: вклад, куда кладут свободные деньги ради процентов. Вложение и вывод свободные не меняют,
 * остаток вклада считается их частью, а во «Вклады» и отдельно во «Всего» не входит.
 */
function PotSettings({ base, pot, onChanged }: { base: string; pot: Pot; onChanged: () => Promise<void> }) {
  const cash = pot.kind === 'cash';
  // Депозитом может быть и вклад в основной валюте, и валютный
  const depositable = cash || pot.kind === 'currency';
  const counted = pot.kind === 'currency' || pot.kind === 'stock';
  const unitLabel = pot.kind === 'stock' ? 'шт.' : symbol(pot.currency);
  // Пустая ставка: обычный вклад, не депозит
  const deposit = useDepositForm(true);
  const [name, setName] = useState(pot.name);
  const [inFree, setInFree] = useState(!!pot.inFree);
  const [balance, setBalance] = useState(toInput(pot.openingBalance));
  const [count, setCount] = useState(pot.openingUnits ? String(pot.openingUnits).replace('.', ',') : '');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  // Экран настроек создаётся заново при каждом открытии, поэтому значения депозита берутся один раз
  useEffect(() => { if (depositable) deposit.load(pot); }, []);

  async function save() {
    const body: Record<string, unknown> = {};
    if (!name.trim()) return setError('Укажи название.');
    if (name.trim() !== pot.name) body.name = name.trim();
    if (depositable) {
      const dep = deposit.body();
      if (typeof dep === 'string') return setError(dep);
      if (dep === null) {
        if (pot.rate) body.rate = null;
      } else if (dep.rate !== pot.rate || dep.payout !== (pot.payout ?? 'month') || dep.rateFrom !== pot.rateFrom || dep.payoutFirst !== (pot.payoutFirst ?? null) || dep.interestTo !== (pot.interestTo ?? 'pot')) {
        Object.assign(body, dep);
      }
      if (cash && inFree !== !!pot.inFree) body.inFree = inFree;
    }
    const opening = balance.trim() ? parseMoney(balance) : 0;
    if (opening === null || opening < 0) return setError('Проверь начальный остаток.');
    const units = counted && count.trim() ? parseUnits(count) : 0;
    if (units === null || units < 0) return setError('Проверь начальное количество.');
    if (opening !== pot.openingBalance) body.openingBalance = opening;
    if (counted && units !== pot.openingUnits) body.openingUnits = units;
    if (!Object.keys(body).length) {
      setError(null);
      return setDone('Изменений нет.');
    }
    try {
      const res = await withRecalc((recalc) => api.patch(`${base}/pots/${pot.id}`, { ...body, recalc }));
      if (res === null) return;
      setError(null);
      await onChanged();
    } catch (e) {
      setDone(null);
      setError((e as Error).message);
    }
  }

  return (
    <div className="stack">
      {error && <Banner kind="error">{error}</Banner>}
      {done && <Banner kind="ok">{done}</Banner>}
      <label className="field"><span>Название</span><input value={name} onChange={(e) => setName(e.target.value)} /></label>
      {depositable && deposit.fields}
      {cash && (
        <>
          <label className="check-row">
            <input type="checkbox" className="check" checked={inFree} onChange={(e) => setInFree(e.target.checked)} />
            <span>Учитывать в свободных средствах</span>
          </label>
          <p className="muted small">
            {inFree
              ? 'Деньги этого вклада входят в свободные: вложение и снятие их не меняют, проценты их увеличивают. Перевод сюда из другого вклада, например от сделок, прибавляется к свободным.'
              : 'Для депозита, куда кладут свободные деньги ради процентов: вложение не будет уменьшать свободные, а остаток вклада станет их частью.'}
          </p>
        </>
      )}
      <label className="field">
        <span>Начальный остаток, {symbol()}</span>
        <input inputMode="decimal" value={balance} onChange={(e) => setBalance(numberInput(e.target.value))} />
      </label>
      {counted && <label className="field"><span>Было на старте, {unitLabel}</span><input inputMode="decimal" value={count} onChange={(e) => setCount(numberInput(e.target.value, { decimals: 8 }))} /></label>}
      <p className="muted small">Что было во вкладе на старте бюджета. Входит в итоги с первого месяца и не списывается со свободных средств, поэтому меняет «Всего» во всех месяцах.</p>
      <div className="inline-form">
        <Button small onClick={save}>Сохранить</Button>
      </div>
    </div>
  );
}

/** Настройки вклада для того, кто не может их менять. */
function PotSettingsSummary({ pot }: { pot: Pot }) {
  return (
    <>
      {pot.rate && (
        <p className="small">
          Депозит {amount(pot.rate)}% годовых, начисление {PAYOUT_WORDS[pot.payout ?? 'month']}{pot.interestTo === 'free' ? ' в свободные' : ''}, открыт {shortDate(pot.rateFrom!)}
          {pot.payout === 'end' && pot.payoutFirst && `, срок до ${shortDate(pot.payoutFirst)}`}
          {pot.payout !== 'day' && pot.payout !== 'end' && !pot.interest?.due && pot.interest?.next && `, следующая выплата ${shortDate(pot.interest.next)}`}.
        </p>
      )}
      {pot.inFree && <p className="muted small">Деньги этого вклада входят в свободные средства.</p>}
    </>
  );
}

/** Покупка и продажа прямо в карточке вклада (валюта, вклад в основной валюте, актив). */
function PotMove({ base, pot, inline, onChanged }: { base: string; pot: Pot; inline?: boolean; onChanged: () => Promise<void> }) {
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  const [sum, setSum] = useState('');
  const [date, setDate] = useState(today());
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const asset = pot.kind === 'asset';
  const counted = pot.kind === 'currency';
  const owned = pot.units > 0;
  // Деньги от продажи актива или валюты: во вклад в основной валюте или в свободные ('').
  // У актива по умолчанию первый такой вклад, у валюты свободные средства, как раньше.
  const cashPots = (useLoad<Pot[]>(asset || counted ? `${base}/pots` : null).data ?? []).filter((p) => p.kind === 'cash');
  const [dest, setDest] = useState<number | '' | null>(null);
  const toPot = dest ?? (asset ? cashPots[0]?.id ?? '' : '');
  const selling = (asset || counted) && side === 'sell';
  const quote = useLoad<MarketPrice>(counted ? `${base}/market/price?date=${date}&currency=${pot.currency}` : null);
  const perUnit = quote.data ? quote.data.price * quote.data.rate : null;
  // Валюта: сумма, курс и количество, два из трёх задаются, третье считается
  const fx = useFx(perUnit);
  const words = asset
    ? { buy: owned ? 'Вложение' : 'Покупка', sell: 'Продажа' }
    : pot.kind === 'cash' ? { buy: 'Положить', sell: 'Забрать' } : { buy: 'Купить', sell: 'Продать' };

  async function save() {
    const value = counted ? fx.sum : parseMoney(sum);
    if (!value || value <= 0) return setError(`Укажи сумму в ${symbol()}.`);
    const count = counted ? fx.units : 0;
    if (count === null || (counted && count <= 0)) return setError(`Укажи, сколько ${symbol(pot.currency)}.`);
    const sign = side === 'buy' ? 1 : -1;
    try {
      const toPotId = selling && toPot ? toPot : null;
      // Продажа валюты во вклад это перевод из валютного вклада: свободные средства не меняются
      const res = await withRecalc((recalc) => counted && toPotId
        ? api.post(`${base}/pots/transfer`, { fromPotId: pot.id, toPotId, date, amount: value, fromUnits: count, toUnits: 0, comment: '', recalc })
        : api.post(`${base}/pots/${pot.id}/moves`, { date, amount: sign * value, units: sign * count, comment: '', toPotId, recalc }));
      if (res === null) return;
      setError(null);
      const where = toPotId ? `Деньги во вкладе «${cashPots.find((p) => p.id === toPotId)?.name}».` : side === 'buy' ? 'Деньги взяты из свободных средств.' : 'Деньги вернулись в свободные средства.';
      setDone(`${side === 'buy' ? words.buy : words.sell}: ${money(value)}${counted ? ` (${amount(count)} ${symbol(pot.currency)})` : ''}. ${where}`);
      setSum('');
      fx.reset();
      await onChanged();
    } catch (e) {
      setDone(null);
      setError((e as Error).message);
    }
  }

  return (
    <Section inline={inline} title={asset ? (owned ? 'Вложение или продажа' : 'Покупка') : `${words.buy} или ${words.sell.toLowerCase()}`}>
        {error && <Banner kind="error">{error}</Banner>}
        {done && <Banner kind="ok">{done}</Banner>}
        {(!asset || owned) && <Segmented value={side} options={[['buy', words.buy], ['sell', words.sell]]} onChange={setSide} />}
        {selling && asset && <p className="muted small">Продажа отдаёт актив целиком.</p>}
        {selling && cashPots.length > 0 && (
          <label className="field">
            <span>Куда деньги</span>
            <select value={toPot} onChange={(e) => setDest(e.target.value ? Number(e.target.value) : '')}>
              {counted && <option value="">В свободные средства</option>}
              {cashPots.map((p) => <option key={p.id} value={p.id}>Во вклад «{p.name}»</option>)}
              {!counted && <option value="">В свободные средства</option>}
            </select>
            <small className="muted">{counted ? (toPot ? 'Деньги придут в этот вклад, свободные средства не изменятся.' : 'Деньги вернутся в свободные средства.') : toPot ? 'Расходы по активу с даты продажи (агентские, комиссии) будут забираться из этого вклада, свободные средства не изменятся.' : 'Деньги вернутся в свободные средства.'}</small>
          </label>
        )}
        {counted && (
          <>
            <p className="muted small">
              {perUnit
                ? `Нацбанк на ${dayMonth(date)}: 1 ${symbol(pot.currency)} = ${amount(perUnit)} ${symbol()}${quote.data!.rateOnDate ? '' : ' (последний известный)'}. Заполни любые два поля, третье посчитается; его можно поправить.`
                : quote.error ? 'Курс Нацбанка не загрузился: заполни любые два поля.' : 'Загружаю курс…'}
            </p>
            <FxFields fx={fx} currency={pot.currency} unitsLabel={side === 'buy' ? 'Получено' : 'Продано'} />
          </>
        )}
        <div className="inline-form wrap">
          {!counted && <input aria-label={`Сумма, ${symbol()}`} inputMode="decimal" placeholder={`Сумма, ${symbol()}`} value={sum} onChange={(e) => setSum(numberInput(e.target.value))} />}
          <DateInput label="Дата" value={date} onChange={setDate} />
          <Button small onClick={save}>{side === 'buy' ? words.buy : words.sell}</Button>
        </div>
    </Section>
  );
}

/** Начальный остаток вклада: что было на старте базы. Входит в итоги с первого месяца, со свободных не списывается. */
function OpeningEditor({ base, pot, onChanged }: { base: string; pot: Pot; onChanged: () => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [balance, setBalance] = useState('');
  const [count, setCount] = useState('');
  const [error, setError] = useState<string | null>(null);
  const counted = pot.kind === 'currency' || pot.kind === 'stock';
  const unitLabel = pot.kind === 'stock' ? 'шт.' : symbol(pot.currency);
  const summary = `${money(pot.openingBalance)}${counted ? ` · ${amount(pot.openingUnits, 4)} ${unitLabel}` : ''}`;
  if (!editing) {
    return (
      <button type="button" className="link" onClick={() => { setBalance(toInput(pot.openingBalance)); setCount(pot.openingUnits ? String(pot.openingUnits).replace('.', ',') : ''); setError(null); setEditing(true); }}>
        Начальный остаток: {summary}
      </button>
    );
  }
  async function save() {
    const value = balance.trim() ? parseMoney(balance) : 0;
    if (value === null || value < 0) return setError('Проверь сумму.');
    const units = counted && count.trim() ? parseUnits(count) : 0;
    if (units === null || units < 0) return setError('Проверь количество.');
    try {
      const res = await withRecalc((recalc) => api.patch(`${base}/pots/${pot.id}`, { openingBalance: value, ...(counted ? { openingUnits: units } : {}), recalc }));
      if (res === null) return;
      setEditing(false);
      await onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <div className="stack">
      {error && <Banner kind="error">{error}</Banner>}
      <p className="muted small">{pot.kind === 'asset' ? 'Стоимость актива, который был на старте бюджета.' : 'Что было во вкладе на старте бюджета.'} Входит в итоги с первого месяца и не списывается со свободных средств, поэтому меняет «Всего» во всех месяцах.</p>
      <label className="field"><span>{pot.kind === 'asset' ? `Стоимость, ${symbol()}` : `Вложено, ${symbol()}`}</span><input inputMode="decimal" value={balance} onChange={(e) => setBalance(numberInput(e.target.value))} /></label>
      {counted && <label className="field"><span>Было, {unitLabel}</span><input inputMode="decimal" value={count} onChange={(e) => setCount(numberInput(e.target.value, { decimals: 8 }))} /></label>}
      <div className="inline-form">
        <Button small onClick={save}>Сохранить</Button>
        <Button small onClick={() => setEditing(false)}>Отмена</Button>
      </div>
    </div>
  );
}

/**
 * Удаление вклада с нулевым остатком. Без истории он удаляется насовсем, с историей скрывается из списков,
 * а прошлые месяцы считаются как раньше. Пока остаток есть, кнопка серая.
 */
function DeletePot({ base, pot, onDeleted }: { base: string; pot: Pot; onDeleted: () => Promise<void> }) {
  const [error, setError] = useState<string | null>(null);
  const empty = isEmptyPot(pot);
  async function remove() {
    if (!(await confirmAction(`Удалить вклад «${pot.name}»? История сделок останется в прошлых месяцах, вклад пропадёт из списков.`))) return;
    try {
      await api.del(`${base}/pots/${pot.id}`);
      await onDeleted();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <>
      {error && <Banner kind="error">{error}</Banner>}
      <div className="pot-delete">
        <Button danger disabled={!empty} onClick={remove}>Удалить вклад</Button>
        {!empty && <small className="muted">Удалить можно, когда остаток 0: сначала {pot.kind === 'cash' ? 'забери или переведи все деньги' : 'продай или переведи всё'}.</small>}
      </div>
    </>
  );
}

/** Название вклада: на суммы не влияет, меняется в любой момент. */
function RenamePot({ base, pot, onChanged }: { base: string; pot: Pot; onChanged: () => Promise<void> }) {
  const [name, setName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (name === null) return <button type="button" className="link" onClick={() => setName(pot.name)}>Переименовать</button>;
  async function save() {
    try {
      await api.patch(`${base}/pots/${pot.id}`, { name });
      setError(null);
      setName(null);
      await onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <div className="stack">
      {error && <Banner kind="error">{error}</Banner>}
      <div className="inline-form">
        <input aria-label="Название вклада" value={name} onChange={(e) => setName(e.target.value)} />
        <Button small onClick={save}>Сохранить</Button>
        <Button small onClick={() => setName(null)}>Отмена</Button>
      </div>
    </div>
  );
}

function dealTitle(pot: Pot, m: PotQuotes['moves'][number]): string {
  if (m.pairPotId) return m.amount > 0 ? 'Перевод из вклада' : 'Перевод в другой вклад';
  if (m.linked && !m.salePotId) return 'Проценты';
  if (m.units > 0) return 'Покупка';
  if (m.units < 0) return 'Продажа';
  if (pot.kind === 'asset') return m.amount > 0 ? 'Вложение' : 'Возврат';
  if (m.linked && !m.salePotId) return 'Проценты';
  return m.amount > 0 ? 'Перевод во вклад' : 'Вывод из вклада';
}

/**
 * Сделки вклада. Администратор правит дату, сумму, количество и комментарий или убирает сделку;
 * покупка остаётся покупкой, продажа продажей. В закрытом месяце правка спросит согласие на пересчёт и попадёт в журнал.
 */
/** Подсказка под ценой акции: во сколько обойдётся сделка */
function stockSumHint(count: string, price: string, priceIn: 'stock' | 'base', foreign: boolean, currency: string): string {
  const units = parseUnits(count);
  const each = parseUnits(price);
  if (!units || !each) return 'Сумма посчитается по количеству и цене.';
  if (!foreign || priceIn === 'base') return `Сумма: ${money(Math.round(units * each * 100))}`;
  return `Сумма: ${amount(units * each)} ${symbol(currency)}, в ${symbol()} пересчитается по курсу Нацбанка на дату сделки`;
}

type Move = PotQuotes['moves'][number];

/** История сделок вклада. Нажатие на сделку открывает её правку отдельным экраном (onEdit). */
function Deals({ base, pot, moves, unit, isAdmin, onOpenPot, onEdit }: {
  base: string;
  pot: Pot;
  moves: PotQuotes['moves'];
  unit: string;
  isAdmin: boolean;
  /** Открыть другой вклад: запись по продаже актива меняется в карточке этого актива */
  onOpenPot?: (id: number) => void;
  onEdit: (m: Move) => void;
}) {
  const cashPots = (useLoad<Pot[]>(pot.kind === 'asset' ? `${base}/pots` : null).data ?? []).filter((p) => p.kind === 'cash');
  const counted = pot.kind === 'currency' || pot.kind === 'stock';
  if (!moves.length) return <p className="muted">{pot.kind === 'asset' ? 'Сделок нет: актив был до начала учёта.' : 'Сделок пока нет.'}</p>;
  return (
    <ul className="tag-rank">
      {[...moves].reverse().map((m) => {
        const body = <DealSummary pot={pot} m={m} unit={unit} counted={counted} cashPots={cashPots} />;
        // Запись по продаже актива правится через продажу и расходы в карточке актива
        if (m.linked && m.salePotId && onOpenPot) return <li key={m.id}><button type="button" onClick={() => onOpenPot(m.salePotId!)}>{body}</button></li>;
        return <li key={m.id}>{isAdmin && !m.linked ? <button type="button" onClick={() => onEdit(m)}>{body}</button> : <div className="static">{body}</div>}</li>;
      })}
    </ul>
  );
}

function DealSummary({ pot, m, unit, counted, cashPots }: { pot: Pot; m: Move; unit: string; counted: boolean; cashPots: Pot[] }) {
  return (
    <>
      <div className="fund-top"><span className="entry-title">{dealTitle(pot, m)}</span><b>{signed(m.amount)}</b></div>
      <div className="fund-bottom muted small">
        <span>
          {shortDate(m.date)}{m.comment && ` · ${m.comment}`}
          {m.toPotId && ` · деньги во вклад «${cashPots.find((p) => p.id === m.toPotId)?.name ?? '…'}»`}
          {m.linked && (m.salePotId ? ' · по продаже актива, меняется в его карточке' : ' · проценты, меняются в операции дохода')}
        </span>
        {counted && m.units !== 0 && <span>{amount(Math.abs(m.units), 4)}{m.price !== null && ` по ${amount(m.price)} ${unit}`}</span>}
      </div>
    </>
  );
}

/** Правка сделки отдельным экраном: дата, количество, сумма или цена, куда деньги от продажи актива, комментарий. */
function DealEditor({ base, pot, move: m, unit, onClose, onChanged }: { base: string; pot: Pot; move: Move; unit: string; onClose: () => void; onChanged: () => Promise<void> }) {
  const [date, setDate] = useState(m.date);
  const [sum, setSum] = useState(toInput(Math.abs(m.amount)));
  const [count, setCount] = useState(m.units ? String(Math.abs(m.units)).replace('.', ',') : '');
  const [comment, setComment] = useState(m.comment);
  const [price, setPrice] = useState(m.price !== null ? String(Math.round(m.price * 10000) / 10000).replace('.', ',') : '');
  const [priceIn, setPriceIn] = useState<'stock' | 'base'>('stock');
  const [toPot, setToPot] = useState<number | ''>(m.toPotId ?? '');
  const [error, setError] = useState<string | null>(null);
  // Вклады в основной валюте: куда продажа актива кладёт деньги
  const cashPots = (useLoad<Pot[]>(pot.kind === 'asset' ? `${base}/pots` : null).data ?? []).filter((p) => p.kind === 'cash');
  const sale = pot.kind === 'asset' && m.amount < 0;
  const counted = pot.kind === 'currency' || pot.kind === 'stock';
  const stock = pot.kind === 'stock';
  const foreign = symbol(pot.currency) !== symbol();

  async function save() {
    const units = counted && count.trim() ? parseUnits(count) : 0;
    if (units === null) return setError('Проверь количество.');
    // У акций сумма считается на сервере по цене за штуку; у остального вводится сама сумма
    const each = stock ? parseUnits(price) : null;
    if (stock && (each === null || each <= 0)) return setError('Проверь цену за штуку.');
    if (stock && !units) return setError('Укажи количество акций.');
    const value = stock ? Math.abs(m.amount) : parseMoney(sum);
    if (!value || value <= 0) return setError('Проверь сумму.');
    // Знак сделки сохраняется: что было покупкой или переводом во вклад, тем и остаётся
    const sign = m.amount < 0 ? -1 : 1;
    try {
      const body = { date, amount: sign * value, units: counted ? sign * Math.abs(units) : m.units, comment, ...(stock ? { price: each, priceIn } : {}), ...(sale ? { toPotId: toPot || null } : {}) };
      if ((await withRecalc((recalc) => api.put(`${base}/pots/${pot.id}/moves/${m.id}`, { ...body, recalc }))) === null) return;
      await onChanged();
      onClose();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function remove() {
    if (!(await confirmAction(`Убрать сделку «${dealTitle(pot, m)}» на ${money(Math.abs(m.amount))} от ${shortDate(m.date)}? Итоги пересчитаются.`))) return;
    try {
      if ((await withRecalc((recalc) => api.del(`${base}/pots/${pot.id}/moves/${m.id}${recalc ? '?recalc=1' : ''}`))) === null) return;
      await onChanged();
      onClose();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <>
      <Header title={dealTitle(pot, m)} onBack={onClose} />
      <ul className="tag-rank"><li><div className="static"><DealSummary pot={pot} m={m} unit={unit} counted={counted} cashPots={cashPots} /></div></li></ul>
      {error && <Banner kind="error">{error}</Banner>}
      <div className="field">
        <span>Дата сделки</span>
        <DateInput label="Дата сделки" value={date} onChange={setDate} />
      </div>
      {counted && (
        <label className="field">
          <span>{stock ? 'Количество акций, шт.' : `Сумма в ${symbol(pot.currency)}`}</span>
          <input inputMode="decimal" value={count} onChange={(e) => setCount(numberInput(e.target.value, { decimals: 8 }))} />
        </label>
      )}
      {stock ? (
        <div className="field">
          <span>Цена за одну акцию</span>
          <div className="inline-form">
            <input aria-label="Цена за одну акцию" inputMode="decimal" value={price} onChange={(e) => setPrice(numberInput(e.target.value, { decimals: 6 }))} />
            {foreign && (
              <select aria-label="Валюта цены" value={priceIn} onChange={(e) => setPriceIn(e.target.value as 'stock' | 'base')}>
                <option value="stock">{symbol(pot.currency)}</option>
                <option value="base">{symbol()}</option>
              </select>
            )}
          </div>
          <small className="muted">{stockSumHint(count, price, priceIn, foreign, pot.currency)}</small>
        </div>
      ) : (
        <label className="field">
          <span>Сумма в {symbol()}</span>
          <input inputMode="decimal" value={sum} onChange={(e) => setSum(numberInput(e.target.value))} />
        </label>
      )}
      {sale && cashPots.length > 0 && (
        <label className="field">
          <span>Куда деньги</span>
          <select value={toPot} onChange={(e) => setToPot(e.target.value ? Number(e.target.value) : '')}>
            <option value="">В свободные средства</option>
            {cashPots.map((p) => <option key={p.id} value={p.id}>Во вклад «{p.name}»</option>)}
          </select>
          <small className="muted">Во вкладе: сумма продажи минус расходы по активу с даты продажи.</small>
        </label>
      )}
      <label className="field">
        <span>Комментарий</span>
        <input value={comment} onChange={(e) => setComment(e.target.value)} />
      </label>
      <div className="stack">
        <Button primary onClick={save}>Сохранить</Button>
        <Button danger onClick={remove}>Убрать сделку</Button>
        <Button onClick={onClose}>Отмена</Button>
      </div>
    </>
  );
}

function PriceChart({ points, buys, average, unit, period }: {
  points: { date: string; price: number }[];
  buys: PotQuotes['moves'];
  average: number | null;
  unit: string;
  period: Period;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 340;
  const H = 200;
  const pad = { l: 46, r: 8, t: 10, b: 22 };
  const prices = [...points.map((p) => p.price), ...buys.map((b) => b.price!), ...(average !== null ? [average] : [])];
  const ticks = niceTicks(Math.min(...prices), Math.max(...prices));
  const lo = ticks[0];
  const hi = ticks[ticks.length - 1];
  const start = Date.parse(points[0].date);
  const span = Date.parse(points[points.length - 1].date) - start || 1;
  const x = (date: string) => pad.l + ((Date.parse(date) - start) / span) * (W - pad.l - pad.r);
  const y = (v: number) => H - pad.b - ((v - lo) / (hi - lo || 1)) * (H - pad.t - pad.b);
  const short = period === '1m' || period === '3m';
  // Подписи по оси: первые дни месяцев или равные отрезки на коротком периоде
  const labels = short
    ? [0, 0.25, 0.5, 0.75, 1].map((f) => points[Math.round(f * (points.length - 1))])
    : points.filter((p, i) => i > 0 && p.date.slice(0, 7) !== points[i - 1].date.slice(0, 7)).filter((_, i, list) => (list.length - 1 - i) % Math.ceil(list.length / 5) === 0);
  const active = hover !== null ? points[hover] : null;

  function pointer(e: React.PointerEvent<SVGSVGElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * W;
    const time = start + ((px - pad.l) / (W - pad.l - pad.r)) * span;
    let best = 0;
    points.forEach((p, i) => { if (Math.abs(Date.parse(p.date) - time) < Math.abs(Date.parse(points[best].date) - time)) best = i; });
    setHover(best);
  }

  return (
    <figure className="chart">
      <div className="legend">
        <span><i style={{ background: 'var(--series-1)' }} />Цена</span>
        {buys.length > 0 && <span><i className="dot" style={{ background: 'var(--series-3)' }} />Покупки</span>}
        {average !== null && <span><i className="dashed" style={{ borderColor: 'var(--series-2)' }} />Средняя покупки</span>}
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Цена за период, ${unit}`} onPointerMove={pointer} onPointerDown={pointer} onPointerLeave={() => setHover(null)}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} className="grid" />
            <text x={pad.l - 6} y={y(t) + 3} textAnchor="end" className="tick">{amount(t)}</text>
          </g>
        ))}
        {labels.map((p) => (
          <text key={p.date} x={Math.min(Math.max(x(p.date), pad.l + 14), W - pad.r - 14)} y={H - 6} textAnchor="middle" className="tick">{short ? dayMonth(p.date) : monthShort(p.date.slice(0, 7))}</text>
        ))}
        {average !== null && <line x1={pad.l} x2={W - pad.r} y1={y(average)} y2={y(average)} stroke="var(--series-2)" strokeWidth="1.5" strokeDasharray="5 4" />}
        <polyline fill="none" stroke="var(--series-1)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" points={points.map((p) => `${x(p.date)},${y(p.price)}`).join(' ')} />
        {buys.map((b, i) => (
          <circle key={i} cx={x(b.date)} cy={y(b.price!)} r="4.5" fill={b.units > 0 ? 'var(--series-3)' : 'var(--danger)'} className="marker" />
        ))}
        {active && (
          <>
            <line x1={x(active.date)} x2={x(active.date)} y1={pad.t} y2={H - pad.b} className="crosshair" />
            <circle cx={x(active.date)} cy={y(active.price)} r="4" fill="var(--series-1)" className="marker" />
          </>
        )}
      </svg>
      <div className="chart-readout" aria-live="polite">
        {active ? (
          <>
            <b>{dayMonth(active.date, true)}</b>
            <span>{amount(active.price)} {unit}</span>
            {average !== null && <span className={tone(active.price - average)}>{percent(active.price / average - 1)} к средней покупки</span>}
          </>
        ) : (
          <span className="muted">Нажми на график, чтобы увидеть цену на дату</span>
        )}
      </div>
    </figure>
  );
}

/** Перевод во вклад, продажа и новый вклад. */
/**
 * Покупка и продажа акций по тикеру: штуки и цена за штуку в валюте акции. Вклад под новый тикер сервер заводит сам,
 * сумма в основной валюте считается по курсу на дату сделки.
 */
/** fixed: форма внутри карточки акции, тикер уже выбран */
function StockTrade({ base, pots, fixed, inline, onChanged }: { base: string; pots: Pot[]; fixed?: Pot; inline?: boolean; onChanged: () => Promise<void> }) {
  const stocks = pots.filter((p) => p.kind === 'stock' && p.ticker);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [ticker, setTicker] = useState(fixed?.ticker ?? '');
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  const [units, setUnits] = useState('');
  const [price, setPrice] = useState('');
  const [priceIn, setPriceIn] = useState<'stock' | 'base'>('stock');
  const [date, setDate] = useState(today());
  // Цена, введённая руками, не перезаписывается котировкой
  const [priceManual, setPriceManual] = useState(false);
  const known = stocks.find((p) => p.ticker === ticker.trim().toUpperCase());
  const owned = known ? known.units : 0;
  // Котировка на дату сделки для знакомого тикера; для нового тикера цену вводят сами
  const quote = useLoad<MarketPrice>(known ? `${base}/market/price?date=${date}&ticker=${encodeURIComponent(known.ticker!)}` : null);
  const autoPrice = quote.data ? (priceIn === 'stock' ? quote.data.price : quote.data.price * quote.data.rate) : null;
  useEffect(() => {
    if (!priceManual) setPrice(autoPrice ? decimalInput(autoPrice, 2) : '');
  }, [autoPrice, priceManual]);
  const count = parseUnits(units);
  const each = parseUnits(price);
  const total = count && each && (priceIn === 'base' || quote.data) ? count * each * (priceIn === 'base' ? 1 : quote.data!.rate) : null;

  function pickTicker(value: string) {
    setTicker(value);
    setPriceManual(false);
  }

  async function trade() {
    const count = parseUnits(units);
    const each = parseUnits(price);
    if (!ticker.trim()) return setError('Укажи тикер, например AAPL.');
    if (count === null || count <= 0) return setError('Проверь количество.');
    if (each === null || each <= 0) return setError('Проверь цену за штуку.');
    try {
      const send = (priceChecked: boolean) =>
        withRecalc((recalc) => api.post<{ amount: number; rate: number }>(`${base}/stocks/trade`, { ticker, side, units: count, price: each, priceIn, priceChecked, date, recalc }));
      let res;
      try {
        res = await send(false);
      } catch (e) {
        // Цена далеко от котировки: чаще всего перепутана валюта, но сделка может быть и настоящей
        if (!(e instanceof ApiError) || e.status !== 422) throw e;
        if (!(await confirmAction(`${e.message} Всё равно записать?`))) return;
        res = await send(true);
      }
      if (res === null) return;
      setError(null);
      setDone(`${side === 'buy' ? 'Куплено' : 'Продано'}: ${ticker.trim().toUpperCase()} ${amount(count, 4)} шт. на ${money(Math.abs(res.amount))}${res.rate !== 1 ? ` (курс ${amount(res.rate)})` : ''}. ${side === 'buy' ? 'Деньги взяты из свободных средств.' : 'Деньги вернулись в свободные средства.'}`);
      setUnits('');
      setPriceManual(false);
      await onChanged();
    } catch (e) {
      setDone(null);
      setError((e as Error).message);
    }
  }

  return (
    <Section inline={inline} title={fixed ? 'Купить или продать' : 'Купить или продать акции'}>
        {error && <Banner kind="error">{error}</Banner>}
        {done && <Banner kind="ok">{done}</Banner>}
        <p className="muted small">Тикер, количество и цена за одну акцию: в валюте акции или в {symbol()}, если брокер показывает в {symbol()}. Для нового тикера вклад появится сам. Сумма в {symbol()} считается по курсу Нацбанка на дату сделки, а если его нет, по последнему.</p>
        <div className="inline-form wrap">
          <select aria-label="Сделка" value={side} onChange={(e) => setSide(e.target.value as 'buy' | 'sell')}>
            <option value="buy">Покупка</option>
            <option value="sell">Продажа</option>
          </select>
          {!fixed && <input aria-label="Тикер" placeholder="Тикер: AAPL" autoCapitalize="characters" list="stock-tickers" value={ticker} onChange={(e) => pickTicker(e.target.value)} />}
          {!fixed && <datalist id="stock-tickers">{stocks.map((p) => <option key={p.id} value={p.ticker!}>{p.name}</option>)}</datalist>}
          <input aria-label="Количество" inputMode="decimal" placeholder={side === 'sell' && known ? `Шт., есть ${amount(owned, 4)}` : 'Шт.'} value={units} onChange={(e) => setUnits(numberInput(e.target.value, { decimals: 8 }))} />
          <input aria-label="Цена за штуку" inputMode="decimal" placeholder="Цена за шт." value={price} onChange={(e) => { const text = numberInput(e.target.value, { decimals: 6 }); setPrice(text); setPriceManual(text.trim() !== ''); }} />
          <select aria-label="Валюта цены" value={priceIn} onChange={(e) => setPriceIn(e.target.value as 'stock' | 'base')}>
            <option value="stock">{known ? symbol(known.currency) : 'в валюте акции'}</option>
            <option value="base">{symbol()}</option>
          </select>
          <DateInput label="Дата сделки" value={date} onChange={setDate} />
          <Button small onClick={trade}>{side === 'buy' ? 'Купить' : 'Продать'}</Button>
        </div>
        {known && (
          <p className="muted small">
            {quote.data
              ? `Котировка ${known.ticker} на ${dayMonth(quote.data.priceDate ?? date)}: ${amount(quote.data.price)} ${symbol(quote.data.currency)}${quote.data.rate !== 1 ? ` ≈ ${amount(quote.data.price * quote.data.rate)} ${symbol()}` : ''}. ${priceManual ? 'Цена введена вручную.' : 'Цена подставлена, её можно поправить.'}`
              : quote.error ? 'Котировка не загрузилась: введи цену сам.' : 'Загружаю котировку…'}
            {total !== null && ` Сумма ≈ ${money(Math.round(total * 100))}.`}
          </p>
        )}
    </Section>
  );
}

/**
 * Перевод между вкладами в основной валюте и валютой: вывод из одного и вложение в другой одной парой сделок.
 * Свободные средства не меняются. Количество валюты по умолчанию считается по курсу Нацбанка на дату.
 */
function PotTransfer({ base, pots, source, onChanged }: { base: string; pots: Pot[]; source?: number; onChanged: () => Promise<void> }) {
  const movable = pots.filter((p) => p.kind === 'cash' || p.kind === 'currency');
  // В карточке вклада источник выбран заранее: этот вклад
  const [from, setFrom] = useState<number | ''>(source ?? movable.find((p) => p.kind === 'cash')?.id ?? '');
  const [to, setTo] = useState<number | ''>('');
  const [sum, setSum] = useState('');
  const [date, setDate] = useState(today());
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const src = movable.find((p) => p.id === from);
  const dst = movable.find((p) => p.id === to);
  const rate = (pot?: Pot) => {
    const data = useLoad<MarketPrice>(pot?.kind === 'currency' ? `${base}/market/price?date=${date}&currency=${pot.currency}` : null).data;
    return data ? data.price * data.rate : null;
  };
  const srcRate = rate(src);
  const dstRate = rate(dst);
  // Сумма в основной валюте живёт в поле валюты: из валюты списания, а если та в тенге, то из валюты получения
  const srcFx = useFx(srcRate);
  const dstFx = useFx(dstRate, src?.kind === 'currency' ? srcFx.sum : undefined);
  if (movable.length < 2) return null;
  const sumFx = src?.kind === 'currency' ? srcFx : dst?.kind === 'currency' ? dstFx : null;

  async function save() {
    if (!src || !dst) return setError('Выбери, откуда и куда.');
    const value = sumFx ? sumFx.sum : parseMoney(sum);
    if (!value || value <= 0) return setError(`Укажи сумму в ${symbol()}.`);
    const outUnits = src.kind === 'currency' ? srcFx.units : 0;
    const inUnits = dst.kind === 'currency' ? dstFx.units : 0;
    if (src.kind === 'currency' && !outUnits) return setError(`Укажи, сколько ${symbol(src.currency)} списать.`);
    if (dst.kind === 'currency' && !inUnits) return setError(`Укажи, сколько ${symbol(dst.currency)} получено.`);
    try {
      const res = await withRecalc((recalc) => api.post(`${base}/pots/transfer`, { fromPotId: src.id, toPotId: dst.id, date, amount: value, fromUnits: outUnits, toUnits: inUnits, comment: '', recalc }));
      if (res === null) return;
      setError(null);
      setDone(`Переведено ${money(value)}: «${src.name}» → «${dst.name}». Свободные средства не изменились.`);
      setSum('');
      srcFx.reset();
      dstFx.reset();
      await onChanged();
    } catch (e) {
      setDone(null);
      setError((e as Error).message);
    }
  }

  const choose = (label: string, value: number | '', set: (v: number | '') => void, except: number | '') => (
    <select aria-label={label} value={value} onChange={(e) => set(e.target.value ? Number(e.target.value) : '')}>
      <option value="">{label}</option>
      {movable.filter((p) => p.id !== except).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
    </select>
  );
  return (
    <details className="section">
      <summary>Перевести между вкладами</summary>
      <div className="section-body">
        {error && <Banner kind="error">{error}</Banner>}
        {done && <Banner kind="ok">{done}</Banner>}
        <p className="muted small">Деньги уходят из одного вклада и сразу приходят в другой: ни в доходы и расходы, ни в свободные средства перевод не попадает. У валюты заполни любые два поля из суммы, курса и количества, третье посчитается по ним; курс по умолчанию Нацбанка на дату.</p>
        <div className="inline-form wrap">
          {choose('Откуда', from, setFrom, to)}
          {choose('Куда', to, setTo, from)}
        </div>
        {src?.kind === 'currency' && <FxFields fx={srcFx} currency={src.currency} unitsLabel="Списано" />}
        {dst?.kind === 'currency' && <FxFields fx={dstFx} currency={dst.currency} unitsLabel="Получено" showSum={src?.kind !== 'currency'} />}
        <div className="inline-form wrap">
          {!sumFx && <input aria-label={`Сумма, ${symbol()}`} inputMode="decimal" placeholder={`Сумма, ${symbol()}`} value={sum} onChange={(e) => setSum(numberInput(e.target.value))} />}
          <DateInput label="Дата" value={date} onChange={setDate} />
          <Button small onClick={save}>Перевести</Button>
        </div>
      </div>
    </details>
  );
}

/** Действия вкладки: сделки по её вкладам (акции покупаются отдельной формой) и новый вклад её вида. */
function PotsManager({ base, tab, pots, baseCurrency, onChanged }: { base: string; tab: Tab; pots: Pot[]; baseCurrency: string; onChanged: () => Promise<void> }) {
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<Pot['kind']>(tab);
  const [currency, setCurrency] = useState(FOREIGN_CURRENCIES.find((c) => c !== baseCurrency)!);
  const [ticker, setTicker] = useState('');
  const [openingBalance, setOpeningBalance] = useState('');
  const [openingUnits, setOpeningUnits] = useState('');
  const [pot, setPot] = useState<number | ''>('');
  const selected = pots.find((p) => p.id === pot);
  const deposit = useDepositForm(true);
  // После создания форма закрывается и очищается, а сверху остаётся сообщение
  const createRef = useRef<HTMLDetailsElement>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [created, setCreated] = useState<string | null>(null);

  async function run(fn: () => Promise<unknown>) {
    try {
      await fn();
      setError(null);
      await onChanged();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  }

  async function create() {
    const balance = openingBalance.trim() ? parseMoney(openingBalance) : 0;
    const count = kind !== 'cash' && kind !== 'asset' && openingUnits.trim() ? parseUnits(openingUnits) : 0;
    if (!name.trim()) return setCreateError('Укажи название.');
    if (balance === null || count === null) return setCreateError('Проверь стартовые суммы.');
    const rate = kind === 'cash' || kind === 'currency' ? deposit.body() : null;
    if (typeof rate === 'string') return setCreateError(rate);
    const body = { name, kind, openingBalance: balance, openingUnits: count, ...(kind === 'currency' ? { currency } : {}), ...(kind === 'stock' ? { ticker } : {}), ...(rate ?? {}) };
    try {
      await api.post(`${base}/pots`, body);
    } catch (e) {
      return setCreateError((e as Error).message);
    }
    setCreateError(null);
    setCreated(name.trim());
    setName('');
    setTicker('');
    setOpeningBalance('');
    setOpeningUnits('');
    deposit.reset();
    if (createRef.current) createRef.current.open = false;
    await onChanged();
  }

  return (
    <>
      {error && <Banner kind="error">{error}</Banner>}
      {created && <Banner kind="ok">Создан вклад «{created}», он в списке выше.</Banner>}
      {tab !== 'stock' && pots.length > 0 && (
        <details className="section">
          <summary>{tab === 'currency' ? 'Купить или продать валюту' : tab === 'cash' ? 'Положить или забрать' : 'Купить или продать актив'}</summary>
          <div className="section-body">
            <p className="muted small">Покупка забирает деньги из свободных средств, продажа возвращает их туда{tab === 'currency' && ' или во вклад в основной валюте на выбор'}. В доходы и расходы сделка не попадает. То же можно сделать в карточке вклада.{tab === 'currency' && ' Купить на деньги из другого вклада, например от сделок, можно в «Перевести между вкладами».'}</p>
            <select aria-label="Вклад" value={pot} onChange={(e) => setPot(e.target.value ? Number(e.target.value) : '')}>
              <option value="">Выбери вклад</option>
              {pots.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            {selected && (selected.kind === 'stock' && selected.ticker
              ? <StockTrade key={selected.id} inline base={base} pots={[selected]} fixed={selected} onChanged={onChanged} />
              : <PotMove key={selected.id} inline base={base} pot={selected} onChanged={onChanged} />)}
          </div>
        </details>
      )}
      <details className="section" ref={createRef} onToggle={(e) => { if (e.currentTarget.open) setCreated(null); }}>
        <summary>{{ currency: 'Новый вклад в валюте', stock: 'Новые акции', cash: 'Новый депозит', asset: 'Новый актив' }[tab]}</summary>
        <div className="section-body">
          {tab === 'cash' && <p className="muted small">Депозит, накопительный счёт или просто отложенные деньги в основной валюте. Если есть ставка, проценты посчитаются сами и будут ждать подтверждения.</p>}
          {tab === 'currency' && <p className="muted small">Валютный депозит, счёт или наличные. Если есть ставка, проценты посчитаются в валюте и будут ждать подтверждения.</p>}
          <div className="inline-form wrap">
            <input aria-label="Название вклада" placeholder="Название" value={name} onChange={(e) => setName(e.target.value)} />
            {kind === 'currency' && (
              <select aria-label="Валюта" value={currency} onChange={(e) => setCurrency(e.target.value)}>
                {FOREIGN_CURRENCIES.filter((c) => c !== baseCurrency).map((c) => <option key={c}>{c}</option>)}
              </select>
            )}
            {kind === 'stock' && <input aria-label="Тикер" placeholder="Тикер: AAPL" autoCapitalize="characters" value={ticker} onChange={(e) => setTicker(e.target.value)} />}
            {kind !== 'cash' && kind !== 'asset' && <input aria-label="Сколько уже есть" inputMode="text" placeholder={kind === 'stock' ? 'Есть, шт.' : `Есть, ${symbol(currency)}`} value={openingUnits} onChange={(e) => setOpeningUnits(numberInput(e.target.value, { decimals: 8 }))} />}
            <input
              aria-label="Уже вложено"
              inputMode="text"
              placeholder={kind === 'asset' ? `Стоимость, если уже есть, ${symbol()}` : kind === 'cash' ? `Сколько уже лежит, ${symbol()}` : `Заплачено, ${symbol()}`}
              value={openingBalance}
              onChange={(e) => setOpeningBalance(numberInput(e.target.value))}
            />
          </div>
          {(kind === 'cash' || kind === 'currency') && deposit.fields}
          <p className="muted small">{kind === 'asset' ? 'Уже имеющийся актив входит в общий итог с первого месяца бюджета и не списывается со свободных средств. Новый заводится без суммы, а потом покупается переводом.' : kind === 'cash' ? 'Сумма, которая уже лежала на старте учёта. Она не списывается со свободных средств, но входит в общий итог.' : `Заполни, только если ${kind === 'stock' ? 'акции были' : 'валюта была'} до начала учёта: «Есть» это сколько у тебя сейчас, «Заплачено» сколько ${symbol()} ты за это отдал, от этого считается доход. Со свободных средств это не списывается. Если будешь покупать в приложении, оставь поля пустыми.`}</p>
          {createError && <Banner kind="error">{createError}</Banner>}
          <Button small onClick={create}>Создать</Button>
        </div>
      </details>
    </>
  );
}

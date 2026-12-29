import { useEffect, useState } from 'react';
import { api, confirmAction, useLoad, type Fund, type PaidCandidate, type Pot } from './api';
import { useUnsaved } from './back';
import { amount as units, numberInput, dayMonth, fundLabel, money, parseMoney, parseUnits, symbol, toInput } from './format';
import { Banner, Button, DateInput, Field, FundTiles, Header, Segmented, Spinner } from './ui';
import { AccountPicker, potAccount, Select } from './account';

export interface Reminder {
  id: number;
  comment: string;
  amount: number | null;
  fundId: number | null;
  fundName: string | null;
  dueDate: string;
  remindAt: number;
  status: 'scheduled' | 'due';
  repeat: 'week' | 'month' | null;
  /** Время оплаты ЧЧ:ММ */
  dueTime: string | null;
  anchorDay: number | null;
  /** Платёж в валюте: из этого вклада, units единиц валюты; сумма в основной валюте считается при подтверждении */
  potId: number | null;
  units: number | null;
  potName: string | null;
  currency: string | null;
}

/** Сумма платежа для показа: в валюте или в основной валюте */
function sumText(r: Reminder): string | null {
  if (r.units && r.currency) return `${units(r.units)} ${symbol(r.currency)}`;
  return r.amount ? money(r.amount) : null;
}


/** Напоминание уже сработало: платёж ждёт подтверждения. Не зависит от того, дошло ли сообщение. */
export const isDue = (r: Reminder) => r.status === 'due' || r.remindAt <= Date.now();

const pad = (n: number) => String(n).padStart(2, '0');
/** Локальное время для поля datetime-local */
function localInput(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function whenText(ms: number): string {
  const d = new Date(ms);
  return `${dayMonth(ymd(d))} в ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const WEEKDAY_ACC = ['каждое воскресенье', 'каждый понедельник', 'каждый вторник', 'каждую среду', 'каждый четверг', 'каждую пятницу', 'каждую субботу'];
const WEEKDAY_SHORT = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
const dayOf = (date: string) => new Date(`${date}T12:00`);

/** «Оплатить пт 5 дек в 10:00» */
function dueText(r: Reminder): string {
  return `Оплатить ${WEEKDAY_SHORT[dayOf(r.dueDate).getDay()]} ${dayMonth(r.dueDate)}${r.dueTime ? ` в ${r.dueTime}` : ''}`;
}
/** Расписание повтора: «каждый вторник», «каждое 5-е число» */
function scheduleText(r: Reminder): string {
  if (r.repeat === 'week') return WEEKDAY_ACC[dayOf(r.dueDate).getDay()];
  const day = r.anchorDay ?? Number(r.dueDate.slice(8, 10));
  return day === 31 ? 'каждый последний день месяца' : `каждое ${day}-е число`;
}
/** Сколько осталось до оплаты */
function untilText(date: string): string {
  const today = new Date();
  const days = Math.round((dayOf(date).getTime() - new Date(today.getFullYear(), today.getMonth(), today.getDate(), 12).getTime()) / 86_400_000);
  if (days <= 0) return 'сегодня';
  if (days === 1) return 'завтра';
  const d = days % 10, h = days % 100;
  return `через ${days} ${d === 1 && h !== 11 ? 'день' : d >= 2 && d <= 4 && (h < 12 || h > 14) ? 'дня' : 'дней'}`;
}

/**
 * Сработавшие платежи с действиями и запланированные.
 * Вверху «Операций» (onOpenAll задан) только сработавшие и ссылка на подвкладку «Платежи»;
 * на «Платежах» всё сразу. Новый платёж: кнопка ⏰ рядом с плюсом.
 */
export function RemindersBlock({ base, onEdit, onConfirm, onPaid, onOpenAll, onNew }: { base: string; onEdit: (r: Reminder) => void; onConfirm: (r: Reminder) => void; onPaid: (r: Reminder) => void; onOpenAll?: () => void; onNew?: () => void }) {
  const { data, reload } = useLoad<Reminder[]>(`${base}/reminders`);
  const [error, setError] = useState<string | null>(null);
  const due = data?.filter(isDue) ?? [];
  const later = (data?.filter((r) => !isDue(r)) ?? []).sort((a, b) => a.dueDate.localeCompare(b.dueDate) || (a.dueTime ?? '').localeCompare(b.dueTime ?? ''));

  async function act(fn: () => Promise<unknown>) {
    try {
      await fn();
      await reload();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function remove(r: Reminder) {
    const question = r.repeat ? `Удалить повторяющийся платёж «${r.comment}» совсем? Следующих напоминаний не будет.` : `Удалить платёж «${r.comment}»?`;
    if (await confirmAction(question)) await act(() => api.del(`${base}/reminders/${r.id}`));
  }
  const skip = (r: Reminder) => act(() => api.post(`${base}/reminders/${r.id}/skip`, {}));

  return (
    <div className="reminders">
      {error && <Banner kind="error">{error}</Banner>}
      {due.map((r) => (
        <div key={r.id} className="reminder due">
          <div className="entry-main">
            <span className="entry-title">{r.comment}</span>
            <b>{sumText(r) ?? '—'}</b>
          </div>
          <div className="muted small">{[`Не подтверждено · ${dueText(r).toLowerCase()}`, r.repeat && scheduleText(r), r.fundName && fundLabel(r.fundName), r.potName && `из «${r.potName}»`].filter(Boolean).join(' · ')}</div>
          <div className="btn-row reminder-actions">
            <Button small primary onClick={() => onConfirm(r)}>Подтвердить</Button>
            <Button small onClick={() => onPaid(r)}>Оплачено ранее</Button>
            <Button small onClick={() => onEdit(r)}>Перенести</Button>
            {r.repeat && <Button small onClick={() => skip(r)}>Пропустить раз</Button>}
            <Button small danger onClick={() => remove(r)}>{r.repeat ? 'Удалить совсем' : 'Удалить'}</Button>
          </div>
        </div>
      ))}
      {onOpenAll ? (
        later.length > 0 && (
          <button type="button" className="reminder-link" onClick={onOpenAll}>
            Запланировано: {later.length} ›
          </button>
        )
      ) : (
        <>
          {due.length > 0 && <h2>Запланировано</h2>}
          {data && later.length === 0 && <p className="muted">Запланированных платежей нет.</p>}
          {later.length > 0 && (
          <ul className="entry-list reminder-list">
            {later.map((r) => (
              <li key={r.id}>
                <button type="button" onClick={() => onEdit(r)}>
                  <div className="entry-main">
                    <span className="entry-title">{r.comment}</span>
                    <b>{sumText(r) ?? <span className="muted">сумма при оплате</span>}</b>
                  </div>
                  <div className="entry-main small">
                    <span>{dueText(r)}</span>
                    <span className="muted entry-date">{untilText(r.dueDate)}</span>
                  </div>
                  <div className="muted small">
                    {[r.repeat && scheduleText(r), r.fundName && fundLabel(r.fundName), r.potName && `из «${r.potName}»`, `напомню ${whenText(r.remindAt)}`].filter(Boolean).join(' · ')}
                  </div>
                </button>
              </li>
            ))}
          </ul>
          )}
          {onNew && <Button small onClick={onNew}>Запланировать платёж</Button>}
        </>
      )}
    </div>
  );
}

/** «Оплачено ранее»: платёж закрывается уже внесённой операцией. Самые подходящие операции первыми. */
export function PaidEarlierScreen({ base, reminder, onClose }: { base: string; reminder: Reminder; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [picked, setPicked] = useState<PaidCandidate | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 300);
    return () => clearTimeout(timer);
  }, [query]);
  const url = `${base}/reminders/${reminder.id}`;
  const { data, error: loadError } = useLoad<PaidCandidate[]>(`${url}/candidates${search ? `?q=${encodeURIComponent(search)}` : ''}`);
  // Выбранная операция остаётся на виду, даже если поиск её уже не находит
  const list = data && picked && !data.some((e) => e.id === picked.id) ? [picked, ...data] : data;

  async function save() {
    if (!picked) return;
    if (!picked.amountMatch) {
      const planned = `${sumText(reminder)}${reminder.units && picked.expected ? ` (примерно ${money(picked.expected)})` : ''}`;
      if (!(await confirmAction(`Суммы не совпадают: платёж ${planned}, операция ${money(picked.amount)}. Всё равно отметить оплаченным?`))) return;
    }
    try {
      await api.post(`${url}/paid`, { entryId: picked.id, amountConfirmed: !picked.amountMatch });
      onClose();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <div className="screen">
      <Header title="Оплачено ранее" onBack={onClose} />
      <p>
        <b>{reminder.comment}</b>{sumText(reminder) && ` · ${sumText(reminder)}`}
        <br />
        <span className="muted small">{dueText(reminder)}. Выбери операцию, которой это оплачено.{reminder.repeat && ` Следующий платёж останется по расписанию: ${scheduleText(reminder)}.`}</span>
      </p>
      <input type="search" className="entry-search" aria-label="Найти операцию" placeholder="Поиск: магазин, комментарий, тег, сумма" value={query} onChange={(e) => setQuery(e.target.value)} />
      {(error ?? loadError) && <Banner kind="error">{error ?? loadError}</Banner>}
      {!data && !loadError && <Spinner />}
      {list?.length === 0 && <p className="muted">{search ? 'Ничего не нашлось.' : 'За последний месяц операций нет.'}</p>}
      <ul className="entry-list paid-list">
        {list?.map((e) => {
          const on = picked?.id === e.id;
          return (
            <li key={e.id} className={on ? 'checked' : ''}>
              <button type="button" aria-pressed={on} onClick={() => setPicked(on ? null : e)}>
                <div className="entry-main">
                  <span className="entry-title">{e.fundName ? fundLabel(e.fundName) : 'Без фонда'}</span>
                  <b>{money(e.amount)}</b>
                </div>
                <div className="entry-main small">
                  <span className="entry-note">{e.comment || e.description}</span>
                  <span className="muted entry-date">{dayMonth(e.date, true)}</span>
                </div>
                {!e.amountMatch && <div className="muted small">сумма отличается от платежа</div>}
              </button>
            </li>
          );
        })}
      </ul>
      {data && !search && <p className="muted small">Здесь операции за последний месяц. Более старые найдёт поиск.</p>}
      <div className="paid-bar">
        <Button primary disabled={!picked} onClick={save}>{picked ? 'Отметить оплаченным' : 'Выбери операцию'}</Button>
      </div>
    </div>
  );
}

type Period = 'once' | 'week' | 'month';
const WEEKDAYS: [number, string][] = [[1, 'Понедельник'], [2, 'Вторник'], [3, 'Среда'], [4, 'Четверг'], [5, 'Пятница'], [6, 'Суббота'], [0, 'Воскресенье']];
/** «Напомнить за»: минуты до оплаты */
const BEFORE: [number, string][] = [[0, 'В момент оплаты'], [15, 'За 15 минут'], [60, 'За 1 час'], [180, 'За 3 часа'], [1440, 'За 1 день'], [2880, 'За 2 дня'], [10080, 'За неделю']];
const UNITS: [number, string][] = [[1, 'минут'], [60, 'часов'], [1440, 'дней']];

const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** Момент оплаты по часам устройства */
const dueMoment = (date: string, time: string) => new Date(`${date}T${time}`).getTime();

/** Ближайшая оплата по расписанию, напоминание о которой ещё впереди. */
function nextDue(period: Period, weekday: number, monthDay: number, time: string, beforeMin: number): string {
  const now = Date.now();
  const start = new Date();
  for (let i = 0; i < 400; i++) {
    const d = period === 'week'
      ? new Date(start.getFullYear(), start.getMonth(), start.getDate() + i)
      : new Date(start.getFullYear(), start.getMonth() + i, Math.min(monthDay, new Date(start.getFullYear(), start.getMonth() + i + 1, 0).getDate()));
    if (period === 'week' && d.getDay() !== weekday) continue;
    if (dueMoment(ymd(d), time) - beforeMin * 60_000 > now) return ymd(d);
  }
  return ymd(start);
}

/** Новый платёж или перенос существующего: сначала периодичность, потом день и время, напоминание «за …». */
export function ReminderForm({ base, reminder, onClose, onPay, onPaid }: { base: string; reminder?: Reminder; onClose: () => void; onPay?: (r: Reminder) => void; onPaid?: (r: Reminder) => void }) {
  const { data: funds } = useLoad<Fund[]>(`${base}/funds`);
  // Платёж можно запланировать в валюте вклада: при подтверждении валюта продаётся по курсу на дату
  const currencyPots = (useLoad<Pot[]>(`${base}/pots`).data ?? []).filter((p) => p.kind === 'currency' && (p.units > 0 || p.id === reminder?.potId));
  const [pot, setPot] = useState<number | ''>(reminder?.potId ?? '');
  const payPot = currencyPots.find((p) => p.id === pot);
  const tomorrow = ymd(new Date(Date.now() + 86_400_000));
  const startDate = reminder?.dueDate ?? tomorrow;
  const startTime = reminder?.dueTime ?? '10:00';
  // Прежнее напоминание переводится в «за …», если совпадает с вариантом; иначе своё или точное время
  const oldBefore = reminder ? Math.round((dueMoment(startDate, startTime) - reminder.remindAt) / 60_000) : 60;
  const preset = BEFORE.some(([m]) => m === oldBefore);
  const [comment, setComment] = useState(reminder?.comment ?? '');
  const [amount, setAmount] = useState(reminder?.units ? String(reminder.units).replace('.', ',') : reminder?.amount ? toInput(reminder.amount) : '');
  const [fund, setFund] = useState<number | ''>(reminder?.fundId ?? '');
  const [period, setPeriod] = useState<Period>(reminder?.repeat ?? 'once');
  // У повторяющегося платежа переносится только этот раз, если не выбрано менять всё расписание
  const [scope, setScope] = useState<'one' | 'series'>('one');
  const onlyThis = !!reminder?.repeat && scope === 'one';
  const shownPeriod: Period = onlyThis ? 'once' : period;
  const [date, setDate] = useState(startDate);
  const [weekday, setWeekday] = useState(new Date(`${startDate}T12:00`).getDay());
  const [monthDay, setMonthDay] = useState(reminder?.anchorDay ?? Number(startDate.slice(8, 10)));
  const [time, setTime] = useState(startTime);
  const [mode, setMode] = useState<'preset' | 'custom' | 'exact'>(preset || oldBefore < 0 ? (oldBefore < 0 ? 'exact' : 'preset') : 'custom');
  const [before, setBefore] = useState(preset ? oldBefore : 60);
  const unitOf = (m: number) => (m % 1440 === 0 ? 1440 : m % 60 === 0 ? 60 : 1);
  const [customN, setCustomN] = useState(String(preset || oldBefore < 0 ? 2 : oldBefore / unitOf(oldBefore)));
  const [customUnit, setCustomUnit] = useState(preset || oldBefore < 0 ? 60 : unitOf(oldBefore));
  const [exact, setExact] = useState(reminder ? localInput(reminder.remindAt) : `${tomorrow}T09:00`);
  const [error, setError] = useState<string | null>(null);
  useUnsaved(!reminder && (!!comment || !!amount));

  const beforeMin = mode === 'custom' ? Math.max(0, Math.round(Number(customN) || 0)) * customUnit : mode === 'preset' ? before : 0;
  // Если в расписании ничего не меняли, остаётся текущий раз (в том числе уже наступивший)
  const sameSchedule = !!reminder && !onlyThis && period === (reminder.repeat ?? 'once') && time === startTime && mode !== 'exact' && beforeMin === oldBefore
    && (period === 'once' ? date === startDate : period === 'week' ? weekday === new Date(`${startDate}T12:00`).getDay() : monthDay === (reminder.anchorDay ?? Number(startDate.slice(8, 10))));
  const dueDate = shownPeriod === 'once' ? date : sameSchedule ? startDate : nextDue(period, weekday, monthDay, time, beforeMin);
  const plannedRemind = mode === 'exact' && shownPeriod === 'once' ? new Date(exact).getTime() : dueMoment(dueDate, time) - beforeMin * 60_000;
  // Перенос одного раза откладывает платёж: если «за …» уводит напоминание в прошлое, напомню в момент оплаты,
  // иначе платёж так и остался бы несработавшим вверху «Операций»
  const movedLate = onlyThis && plannedRemind <= Date.now() && dueMoment(dueDate, time) > Date.now();
  const remindAt = movedLate ? dueMoment(dueDate, time) : plannedRemind;

  async function save() {
    const value = amount.trim() ? (pot ? parseUnits(amount) : parseMoney(amount)) : null;
    if (value !== null && !(value > 0)) return setError('Сумма должна быть больше нуля или пустой.');
    if (pot && value === null) return setError(`Укажи сумму в ${payPot ? symbol(payPot.currency) : 'валюте'}.`);
    if (!date || !time || !remindAt) return setError('Укажи дату и время.');
    if (onlyThis) {
      if (remindAt <= Date.now()) return setError('Выбери дату и время оплаты позже текущих.');
      try {
        await api.post(`${base}/reminders/${reminder.id}/move`, { dueDate, dueTime: time, remindAt });
        onClose();
      } catch (e) {
        setError((e as Error).message);
      }
      return;
    }
    const money = pot ? { amount: null, potId: pot, units: value } : { amount: value, potId: null, units: null };
    const body = { comment, ...money, fundId: fund === '' ? null : fund, dueDate, dueTime: time, remindAt, repeat: period === 'once' ? null : period, ...(period === 'month' ? { anchorDay: monthDay } : {}) };
    try {
      if (reminder) await api.put(`${base}/reminders/${reminder.id}`, body);
      else await api.post(`${base}/reminders`, body);
      onClose();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <div className="screen">
      <Header title={reminder ? 'Платёж' : 'Запланировать платёж'} onBack={onClose} />
      {error && <Banner kind="error">{error}</Banner>}
      {reminder && onPay && (
        // Досрочная оплата: операция сегодняшним днём, у повторяющегося следующий раз остаётся по расписанию
        <div className="pay-early">
          <Button primary onClick={() => onPay(reminder)}>Оплатить сейчас</Button>
          <div className="muted small">
            {reminder.repeat
              ? `Запишется операция сегодняшним днём, а следующий платёж останется по расписанию: ${scheduleText(reminder)}.`
              : 'Запишется операция сегодняшним днём, напоминания больше не будет.'}
          </div>
          {onPaid && <Button onClick={() => onPaid(reminder)}>Оплачено ранее</Button>}
          {onPaid && <div className="muted small">Если операция уже внесена, выбери её: новая не появится.</div>}
        </div>
      )}
      {reminder?.repeat && (
        <Segmented<'one' | 'series'> value={scope} options={[['one', 'Только этот раз'], ['series', 'Всё расписание']]} onChange={(v) => {
          setScope(v);
          // Перенос одного раза начинается с его текущей даты; точное время напоминания есть только у разового
          if (v === 'one') setDate(startDate);
          else if (mode === 'exact') setMode('preset');
        }} />
      )}
      {onlyThis ? (
        <p className="muted small">Сдвинется только платёж {dayMonth(startDate)}, дальше {scheduleText(reminder)} по-прежнему.</p>
      ) : (<>
      <Field label="За что">
        <input value={comment} maxLength={300} placeholder="Садик" onChange={(e) => setComment(e.target.value)} />
      </Field>
      {currencyPots.length > 0 && (
        <Field label="Валюта" hint={payPot ? `При подтверждении ${symbol(payPot.currency)} продадутся из вклада «${payPot.name}» по курсу Нацбанка на дату оплаты, расход из фонда будет на ту же сумму в ${symbol()}.` : undefined}>
          <AccountPicker
            label="Валюта"
            title="Чем платить"
            value={pot}
            options={[{ id: '', name: 'Основная валюта', note: 'Расход прямо из фонда', badge: symbol() }, ...currencyPots.map(potAccount)]}
            onChange={(id) => { setPot(id); setAmount(''); }}
          />
        </Field>
      )}
      <Field label={payPot ? `Сумма, ${symbol(payPot.currency)}` : 'Сумма'} hint={payPot ? undefined : 'Можно оставить пустой и указать при подтверждении.'}>
        <input inputMode="decimal" value={amount} onChange={(e) => setAmount(numberInput(e.target.value, payPot ? { decimals: 2 } : undefined))} />
      </Field>
      <Field label="Фонд">
        <FundTiles base={base} funds={funds?.filter((f) => !f.archived) ?? []} allLabel="Выберу при подтверждении" value={fund} onChange={(id) => setFund(id ?? '')} />
      </Field>

      </>)}

      <h2>Когда оплатить</h2>
      {!onlyThis && <Segmented<Period> value={period} options={[['once', 'Один раз'], ['week', 'Каждую неделю'], ['month', 'Каждый месяц']]} onChange={(p) => { setPeriod(p); if (p !== 'once' && mode === 'exact') setMode('preset'); }} />}
      <div className="range-row">
        {shownPeriod === 'once' && (
          <Field label="Дата"><DateInput value={date} min={reminder ? undefined : ymd(new Date())} onChange={setDate} /></Field>
        )}
        {shownPeriod === 'week' && (
          <Field label="День недели">
            <Select value={weekday} onChange={(v: string) => setWeekday(Number(v))}>
              {WEEKDAYS.map(([d, name]) => <option key={d} value={d}>{name}</option>)}
            </Select>
          </Field>
        )}
        {shownPeriod === 'month' && (
          <Field label="Число">
            <Select value={monthDay} onChange={(v: string) => setMonthDay(Number(v))}>
              {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => <option key={d} value={d}>{d === 31 ? '31 (или последний день)' : d}</option>)}
            </Select>
          </Field>
        )}
        <Field label="Время"><input type="time" value={time} onChange={(e) => setTime(e.target.value)} /></Field>
      </div>

      <h2>Напомнить</h2>
      <Select aria-label="Напомнить" value={mode === 'preset' ? String(before) : mode} onChange={(v: string) => {
        if (v === 'custom' || v === 'exact') setMode(v);
        else { setMode('preset'); setBefore(Number(v)); }
      }}>
        {BEFORE.map(([m, label]) => <option key={m} value={m}>{label}</option>)}
        <option value="custom">Своё: за …</option>
        {shownPeriod === 'once' && <option value="exact">В конкретную дату и время</option>}
      </Select>
      {mode === 'custom' && (
        <div className="inline-form">
          <span>За</span>
          <input aria-label="Сколько" inputMode="numeric" value={customN} onChange={(e) => setCustomN(e.target.value.replace(/\D/g, ''))} />
          <Select aria-label="Единица" value={customUnit} onChange={(v: string) => setCustomUnit(Number(v))}>
            {UNITS.map(([u, label]) => <option key={u} value={u}>{label}</option>)}
          </Select>
        </div>
      )}
      {mode === 'exact' && shownPeriod === 'once' && <DateInput withTime label="Когда напомнить" value={exact} onChange={setExact} />}

      <p className="muted small">
        {remindAt ? <>Ближайшая оплата {dayMonth(dueDate)} в {time}, напомню {whenText(remindAt)}.</> : 'Укажи дату и время.'}
        {shownPeriod !== 'once' && ' Следующий платёж появится сам после подтверждения или пропуска.'}
        {movedLate && ' Раньше напоминание было бы уже в прошлом, поэтому напомню в момент оплаты.'}
        {remindAt && remindAt <= Date.now() && ' Напоминание уже в прошлом: платёж сразу появится в «Операциях».'}
      </p>
      <Button primary onClick={save}>{reminder ? 'Сохранить' : 'Запланировать'}</Button>
    </div>
  );
}

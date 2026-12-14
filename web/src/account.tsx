import { Children, isValidElement, useEffect, useState, type ReactElement, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { api, type MonthFund, type Pot, type Summary } from './api';
import { useBack } from './back';
import { amount, fundLabel, money, symbol, today, tone } from './format';

/**
 * Строка выбора в стиле банковского приложения: значок, название, пояснение и остаток справа.
 * Без значка строка простая, как пункт обычного меню.
 */
export interface PickOption<T extends string | number> {
  id: T;
  name: string;
  note?: string;
  /** Текст в цветном кружке: символ валюты или тикер */
  badge?: string;
  /** Эмодзи в нейтральном кружке, например у фонда */
  emoji?: string;
  /** Цвет кружка, по умолчанию цвет кнопок */
  tone?: string;
  balance?: string;
  /** Класс цвета остатка: pos или neg */
  balanceTone?: string;
  /** Вторая строка под остатком */
  balanceNote?: string;
  disabled?: boolean;
}
/** Счёт: вклад или «свободные средства», '' значит не выбран. */
export type AccountOption = PickOption<number | ''>;

const TONES: Record<string, string> = { USD: '#2e9d5b', EUR: '#2f6fd6', RUB: '#7b5bd6', CNY: '#d64a3a', GBP: '#6a4fb3', TRY: '#d6402f', KGS: '#c9871f', UZS: '#1f9aa6', AED: '#8a6d3b' };

export function currencyTone(code: string): string {
  return TONES[code] ?? 'var(--accent)';
}

/** Вклад как строка выбора: у валюты остаток в валюте и под ним в основной. */
export function potAccount(p: Pot): AccountOption {
  const value = p.value ?? p.balance;
  const tone = currencyTone(p.currency);
  if (p.kind === 'currency') return { id: p.id, name: p.name, note: `Вклад в ${symbol(p.currency)}`, badge: symbol(p.currency), tone, balance: `${amount(p.units)} ${symbol(p.currency)}`, balanceNote: `≈ ${money(value)}` };
  if (p.kind === 'stock') return { id: p.id, name: p.name, note: p.ticker ?? 'Акции', badge: (p.ticker ?? p.name).slice(0, 4), tone: 'var(--series-4)', balance: `${amount(p.units, 4)} шт.`, balanceNote: `≈ ${money(value)}` };
  if (p.kind === 'asset') return { id: p.id, name: p.name, note: 'Актив', badge: '⌂', tone: 'var(--series-2)', balance: money(value) };
  return { id: p.id, name: p.name, note: p.inFree ? 'Депозит, в свободных' : 'Депозит', badge: symbol(p.currency), tone, balance: money(value) };
}

/** «Свободные средства» как счёт в списке, куда пойдут деньги от продажи. */
export function freeAccount(): AccountOption {
  return { id: '', name: 'Свободные средства', note: 'Без вклада', badge: symbol() };
}

/** Эмодзи и название фонда отдельно: эмодзи идёт в кружок. */
export function splitFund(name: string): { emoji?: string; name: string } {
  const label = fundLabel(name);
  return label === name ? { name } : { emoji: label.slice(0, label.length - name.length - 1), name };
}

/** Фонд как строка выбора, как на странице «Фонды»: справа остаток плана за месяц, под ним сколько в фонде (запас). */
export function fundOption<T extends string | number>(id: T, name: string, month?: MonthFund): PickOption<T> {
  const { emoji, name: title } = splitFund(name);
  const base = { id, name: title, emoji: emoji ?? '◦' };
  if (!month) return base;
  return {
    ...base,
    note: month.planned || month.spent ? `${money(month.spent)} из ${money(month.planned)}` : 'без плана в месяце',
    balance: money(month.delta),
    balanceTone: tone(month.delta),
    balanceNote: `в фонде ${money(month.envelope)}`,
  };
}

// Остатки фондов по месяцам: один запрос на месяц, общий для всех полей выбора на экране
const fundCache = new Map<string, { at: number; data: Promise<Map<number, MonthFund>> }>();

/** Остатки фондов за месяц (по умолчанию текущий) для строк выбора фонда. */
export function useFundBalances(base: string | undefined, ym?: string): Map<number, MonthFund> | null {
  const month = ym ?? today().slice(0, 7);
  const url = base ? `${base}/summary?ym=${month}` : null;
  const [data, setData] = useState<Map<number, MonthFund> | null>(null);
  useEffect(() => {
    if (!url) return;
    let alive = true;
    let cached = fundCache.get(url);
    if (!cached || Date.now() - cached.at > 30_000) {
      cached = { at: Date.now(), data: api.get<Summary>(url).then((s) => new Map(s.report.funds.map((f) => [f.id, f]))) };
      fundCache.set(url, cached);
    }
    cached.data.then((m) => alive && setData(m)).catch(() => fundCache.delete(url));
    return () => {
      alive = false;
    };
  }, [url]);
  return data;
}

function Badge({ option }: { option: PickOption<string | number> }) {
  if (option.emoji) return <span className="account-badge emoji" aria-hidden>{option.emoji}</span>;
  if (!option.badge) return null;
  const long = option.badge.length > 2;
  return <span className={`account-badge${long ? ' long' : ''}`} style={{ background: option.tone ?? 'var(--accent)' }} aria-hidden>{option.badge}</span>;
}

function Row({ option, selected }: { option: PickOption<string | number>; selected?: boolean }) {
  return (
    <>
      <Badge option={option} />
      <span className="account-text">
        <span className="account-name">{option.name}</span>
        {option.note && <small className="muted">{option.note}</small>}
      </span>
      {option.balance && (
        <span className="account-balance">
          <span className={option.balanceTone}>{option.balance}</span>
          {option.balanceNote && <small className="muted">{option.balanceNote}</small>}
        </span>
      )}
      {selected !== undefined && <span className={`account-check${selected ? ' on' : ''}`} aria-hidden>{selected ? '✓' : ''}</span>}
    </>
  );
}

/**
 * Выбор как в банковском приложении: поле показывает выбранное, по нажатию снизу выезжает список.
 * «Назад» Telegram закрывает список. Простые пункты (без значков) показываются компактнее.
 */
export function Picker<T extends string | number>({ label, title, value, options, placeholder = 'Выбери', disabled, className, onChange }: {
  label?: string;
  /** Заголовок списка, по умолчанию как у поля */
  title?: string;
  value: T;
  options: PickOption<T>[];
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  onChange: (id: T) => void;
}) {
  const [open, setOpen] = useState(false);
  // Без заголовка список называется как поле, в котором стоит выбор
  const [fieldName, setFieldName] = useState<string | null>(null);
  useBack(open, 10, () => setOpen(false));
  const current = options.find((o) => o.id === value);
  const rich = options.some((o) => o.badge || o.emoji || o.balance);
  const choose = (o: PickOption<T>) => {
    setOpen(false);
    if (o.id !== value) onChange(o.id);
  };
  return (
    <>
      <button
        type="button"
        className={`account-current${rich ? '' : ' plain'}${className ? ` ${className}` : ''}`}
        aria-label={label ? `${label}: ${current?.name ?? placeholder}` : undefined}
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={(e) => {
          setFieldName(e.currentTarget.closest('.field')?.querySelector(':scope > span')?.textContent ?? null);
          setOpen(true);
        }}
      >
        {current ? <Row option={current as PickOption<string | number>} /> : <span className="account-text muted">{placeholder}</span>}
        <span className="account-chevron" aria-hidden>›</span>
      </button>
      {open && createPortal(
        <div className="sheet-backdrop" onClick={() => setOpen(false)}>
          <div className={`sheet${rich ? '' : ' plain'}`} role="dialog" aria-label={title ?? label ?? fieldName ?? placeholder} onClick={(e) => e.stopPropagation()}>
            <div className="sheet-grip" aria-hidden />
            <div className="sheet-title">{title ?? label ?? fieldName ?? placeholder}</div>
            <ul className="account-list">
              {options.map((o) => (
                <li key={String(o.id)}>
                  <button type="button" className={o.id === value ? 'active' : ''} aria-pressed={o.id === value} disabled={o.disabled} onClick={() => choose(o)}>
                    <Row option={o as PickOption<string | number>} selected={o.id === value} />
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

/** Выбор счёта (вклад или свободные средства). */
export function AccountPicker(props: Parameters<typeof Picker<number | ''>>[0]) {
  return <Picker<number | ''> placeholder="Выбери вклад" {...props} />;
}

function text(node: ReactNode): string {
  return Children.toArray(node).map((c) => (typeof c === 'string' || typeof c === 'number' ? String(c) : isValidElement(c) ? text((c as ReactElement<{ children?: ReactNode }>).props.children) : '')).join('');
}

function collect(node: ReactNode, out: PickOption<string>[]) {
  Children.forEach(node, (c) => {
    if (!isValidElement(c)) return;
    const props = c.props as { value?: string | number; children?: ReactNode; disabled?: boolean };
    if (c.type === 'option') {
      const name = text(props.children);
      out.push({ id: String(props.value ?? name), name, disabled: props.disabled });
    } else collect(props.children, out);
  });
}

/**
 * Замена системного select с теми же <option> внутри: значение строкой, как у e.target.value.
 * Список выезжает снизу, как у выбора счёта.
 */
export function Select({ value, onChange, children, ...rest }: {
  value: string | number;
  onChange: (value: string) => void;
  children: ReactNode;
  'aria-label'?: string;
  title?: string;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}) {
  const options: PickOption<string>[] = [];
  collect(children, options);
  return <Picker<string> label={rest['aria-label']} title={rest.title} placeholder={rest.placeholder} disabled={rest.disabled} className={rest.className} value={String(value)} options={options} onChange={onChange} />;
}

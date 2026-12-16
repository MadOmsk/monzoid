import { useEffect, useRef, useState } from 'react';
import { api, ApiError, confirmAction, useLoad, withRecalc, type Fund, type ImportBatch, type ImportRow, type IncomeCategoryOption, type Member, type QueuedStatement, type SentImport, type Tag } from './api';
import { leaveForm, useBack, useUnsaved } from './back';
import { numberInput, amount, dayMonth, memberLabel, money, monthName, parseMoney, signed, symbol, toInput } from './format';
import { TagPicker } from './tags';
import { RefundPicker } from './entries';
import { Banner, Button, FundTiles, Header, Segmented, Spinner } from './ui';
import { Select } from './account';

const BANK_NAMES: Record<string, string> = { kaspi: 'Kaspi', freedom: 'Freedom', halyk: 'Halyk', sber: 'Сбер', alfa: 'Альфа' };

type Action = 'expense' | 'income' | 'settlement' | 'skip' | 'merge';

interface Part {
  fundId: number | '';
  amount: string;
  comment: string;
  /** Покупка, к которой привязан возврат; в старых черновиках поля нет */
  refundOf?: number | '';
}

interface Draft {
  action: Action;
  parts: Part[];
  comment: string;
  userId: number | '';
  tags: string[];
  earnedBy: number | '';
  /** С какой строкой слита (action = 'merge') */
  mergeInto: number | '';
  /** Человек нажал «Подтвердить»: операция во вкладке «Готово» (или «Пропуск»). В старых черновиках поля нет */
  confirmed?: boolean;
}

type Tab = 'todo' | 'done' | 'skip';

const SKIP_GROUPS: [ImportRow['skipGroup'] | 'manual', string][] = [
  ['transfer', 'Между своими счетами'],
  ['repeat', 'Уже были в прошлых выписках'],
  ['settled', 'Проведены банком'],
  ['cancel', 'Покупка и её отмена'],
  ['other', 'Другое'],
  ['manual', 'Пропущены тобой'],
];
const GROUP_PREVIEW = 5;

/** Чего не хватает, чтобы подтвердить операцию: подпись неактивной кнопки. */
function missing(row: ImportRow, d: Draft, blocked: boolean, drafts: Record<number, Draft>, rows: ImportRow[]): string {
  if (blocked && d.action !== 'skip') return 'Этот месяц внести нельзя, только пропустить';
  const amounts = d.parts.map((p) => parseMoney(p.amount));
  if (d.action === 'settlement' && d.userId === '') return 'Нужно выбрать, кому выплата';
  if (d.action === 'expense') {
    if (effectiveAmount(row, drafts, rows) === 0) return 'Вместе с объединёнными выходит 0, лучше пропустить';
    if (d.parts.some((p) => p.fundId === '')) return d.parts.length > 1 ? 'Нужно выбрать фонд каждой части' : 'Нужно выбрать фонд';
    if (d.parts.length > 1 || row.rate !== 1) {
      if (amounts.some((v) => v === null || v <= 0)) return 'Нужно указать суммы';
      return 'Части должны давать всю сумму';
    }
  }
  if (amounts.some((v) => v === null || v <= 0)) return 'Нужно указать сумму';
  return 'Операцию нужно заполнить';
}

export function ImportScreen({ base, isAdmin, batchId, onClose, onChanged }: { base: string; isAdmin: boolean; batchId?: number; onClose: () => void; onChanged: () => Promise<void> }) {
  const [id, setId] = useState(batchId);
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useUnsaved(!id && files.length > 0);

  async function upload() {
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      files.forEach((f) => form.append('file', f));
      const res = await api.upload<{ id: number }>(`${base}/imports`, form);
      setId(res.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (id) return <Review base={base} isAdmin={isAdmin} batchId={id} onClose={onClose} onChanged={onChanged} />;

  return (
    <div className="screen">
      <Header title="Загрузка выписки" onBack={() => leaveForm(onClose)} />
      <p className="muted">PDF из Kaspi Gold, Freedom Bank, Halyk Bank, СберБанка или Альфа-Банка (список в «Настройках бюджета»). Можно выбрать сразу несколько выписок: так переводы между своими картами найдутся автоматически. Сам файл не сохраняется.</p>
      {error && <Banner kind="error">{error}</Banner>}
      <label className="file-pick">
        <input type="file" accept="application/pdf,.pdf" multiple onChange={(e) => setFiles([...(e.target.files ?? [])])} />
        {files.length ? files.map((f) => f.name).join(', ') : 'Выбрать файлы'}
      </label>
      <Button primary disabled={!files.length || busy} onClick={upload}>{busy ? 'Читаю выписку…' : 'Разобрать'}</Button>
    </div>
  );
}

function initialDraft(row: ImportRow, isAdmin: boolean, uploader: number): Draft {
  let action: Action = row.suggestedAction;
  if (!isAdmin && (action === 'income' || action === 'settlement')) action = 'skip';
  return {
    action,
    parts: [{ fundId: row.suggestedFundId ?? '', amount: row.baseAmount === null ? '' : toInput(Math.abs(row.baseAmount)), comment: '' }],
    comment: '',
    userId: row.suggestedUserId ?? '',
    tags: row.suggestedTags,
    // Обычно выписку загружает её владелец, поэтому доход сначала записан на него
    earnedBy: uploader,
    mergeInto: '',
  };
}

/**
 * Комментарий это знак, что операцию проверили глазами: без него легко отправить автоматическую подсказку как есть.
 * Пропуск, объединение и выплата (у неё нет поля комментария) не требуют комментария.
 */
function lacksComment(d: Draft): boolean {
  if (d.action === 'income') return !d.comment.trim();
  if (d.action !== 'expense') return false;
  return d.parts.length === 1 ? !(d.comment.trim() || d.parts[0].comment.trim()) : d.parts.some((p) => !p.comment.trim() && !d.comment.trim());
}

/** Сумма строки вместе со слитыми с ней, со знаком из выписки. */
function effectiveAmount(row: ImportRow, drafts: Record<number, Draft>, rows: ImportRow[]): number {
  return row.amount + rows.filter((r) => drafts[r.id]?.action === 'merge' && drafts[r.id].mergeInto === row.id).reduce((s, r) => s + r.amount, 0);
}

function isReady(row: ImportRow, d: Draft, blocked: boolean, drafts: Record<number, Draft>, rows: ImportRow[]): boolean {
  if (d.action === 'skip') return true;
  if (d.action === 'merge') {
    const target = rows.find((r) => r.id === d.mergeInto);
    return !!target && drafts[target.id]?.action === 'expense' && isReady(target, drafts[target.id], false, drafts, rows);
  }
  if (blocked) return false;
  const parts = d.parts.map((p) => parseMoney(p.amount));
  const amountsOk = parts.every((v) => v !== null && v > 0);
  if (d.action === 'income') return row.amount > 0 && amountsOk;
  if (d.action === 'settlement') return row.amount < 0 && d.userId !== '' && amountsOk;
  // Сумму операции в другой валюте человек может поправить, поэтому части сверяются только у своей валюты.
  // Одна часть в своей валюте берёт всю сумму сама, вместе со слитыми строками
  const effective = effectiveAmount(row, drafts, rows);
  if (effective === 0) return false;
  if (row.rate === 1 && d.parts.length === 1) return d.parts[0].fundId !== '';
  const whole = row.rate !== 1 || parts.reduce((s: number, v) => s + (v ?? 0), 0) === Math.abs(effective);
  return d.parts.every((p) => p.fundId !== '') && amountsOk && whole;
}

/** Привязка уходит только у возврата: если строку потом сделали расходом, она забывается. */
function refundOf(row: ImportRow, d: Draft, drafts: Record<number, Draft>, rows: ImportRow[], p: Part): number | null {
  return effectiveAmount(row, drafts, rows) > 0 && d.parts.length === 1 && p.refundOf ? p.refundOf : null;
}

function toDecision(row: ImportRow, d: Draft, drafts: Record<number, Draft>, rows: ImportRow[]) {
  if (d.action === 'skip') return { rowId: row.id, action: 'skip' };
  if (d.action === 'merge') return { rowId: row.id, action: 'merge', intoRowId: d.mergeInto };
  const amount = row.rate === 1 ? {} : { amount: parseMoney(d.parts[0].amount) };
  if (d.action === 'income') return { rowId: row.id, action: 'income', comment: d.comment, earnedBy: d.earnedBy === '' ? null : d.earnedBy, tags: d.tags, ...amount };
  if (d.action === 'settlement') return { rowId: row.id, action: 'settlement', userId: d.userId, ...amount };
  // Комментарий строки достаётся каждой части, у которой нет своего
  return {
    rowId: row.id,
    action: 'expense',
    tags: d.tags,
    parts:
      row.rate === 1 && d.parts.length === 1
        ? [{ fundId: d.parts[0].fundId, amount: Math.abs(effectiveAmount(row, drafts, rows)), comment: d.parts[0].comment || d.comment, refundOf: refundOf(row, d, drafts, rows, d.parts[0]) }]
        : d.parts.map((p) => ({ fundId: p.fundId, amount: parseMoney(p.amount), comment: p.comment || d.comment, refundOf: refundOf(row, d, drafts, rows, p) })),
  };
}

type SaveState = 'saved' | 'saving' | 'failed';

const SAVE_DELAY_MS = 500;
const RETRY_MS = 3000;

/**
 * Черновик проверки выписки и его сохранение на сервере.
 * На сервер уходят только изменённые строки: два устройства (или владелец и администратор) не затирают решения друг друга.
 * Если черновик меняли на другом устройстве, его строки подтягиваются сюда, кроме тех, что здесь ещё не сохранены.
 * Неудачное сохранение повторяется само, при сворачивании приложения черновик дописывается сразу.
 */
function useDraftSync(base: string, batchId: number, data: ImportBatch | null, isAdmin: boolean) {
  const [drafts, setDrafts] = useState<Record<number, Draft>>({});
  const latest = useRef(drafts);
  latest.current = drafts;
  // Строка → её решение в JSON, каким оно сейчас лежит на сервере (или подсказка, если строку ещё не трогали)
  const saved = useRef<Record<number, string>>({});
  const rev = useRef<number | undefined>(undefined);
  const inFlight = useRef<Promise<boolean> | null>(null);
  const [saveState, setSaveState] = useState<SaveState>('saved');
  const [retry, setRetry] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);

  const unsavedRows = (current: Record<number, Draft>) =>
    Object.fromEntries(Object.entries(current).filter(([id, d]) => JSON.stringify(d) !== saved.current[Number(id)]));

  // Загрузка и перечитывание: строки, которые здесь ещё не сохранены, остаются как есть
  useEffect(() => {
    if (!data) return;
    const stored = (data.draft ?? {}) as Record<string, Draft>;
    const local = latest.current;
    const next: Record<number, Draft> = {};
    const baseline: Record<number, string> = {};
    for (const r of data.rows) {
      const fromServer = stored[r.id] ? { ...initialDraft(r, isAdmin, data.userId), ...stored[r.id] } : initialDraft(r, isAdmin, data.userId);
      const mine = local[r.id];
      next[r.id] = mine && JSON.stringify(mine) !== saved.current[r.id] ? mine : fromServer;
      baseline[r.id] = JSON.stringify(fromServer);
    }
    saved.current = baseline;
    rev.current = data.draftRev;
    setDrafts(next);
  }, [data, isAdmin]);

  /** Дописывает несохранённые строки. true, если на сервере теперь всё, что есть здесь. */
  async function saveNow(keepalive = false): Promise<boolean> {
    // Сохранения идут по очереди: иначе ответ старого запроса перепутает версии
    while (inFlight.current) await inFlight.current;
    if (fatal) return false;
    const rows = unsavedRows(latest.current);
    if (!Object.keys(rows).length) {
      setSaveState('saved');
      return true;
    }
    setSaveState('saving');
    const attempt = (async () => {
      try {
        const res = await api.put<{ rev: number; draft?: Record<string, Draft> }>(`${base}/imports/${batchId}/draft`, { rows, rev: rev.current }, keepalive && JSON.stringify(rows).length < 60_000);
        for (const [id, d] of Object.entries(rows)) saved.current[Number(id)] = JSON.stringify(d);
        rev.current = res.rev;
        if (res.draft) {
          // Черновик меняли на другом устройстве: берём его строки там, где здесь ничего не менялось
          const before = { ...saved.current };
          const theirs: Record<number, Draft> = {};
          for (const [id, d] of Object.entries(res.draft)) {
            const key = Number(id);
            if (!(key in latest.current)) continue;
            const value = { ...latest.current[key], ...d };
            if (JSON.stringify(value) !== before[key]) theirs[key] = value;
            saved.current[key] = JSON.stringify(value);
          }
          if (Object.keys(theirs).length) {
            setDrafts((cur) => {
              const next = { ...cur };
              for (const [id, value] of Object.entries(theirs)) if (JSON.stringify(cur[Number(id)]) === before[Number(id)]) next[Number(id)] = value;
              return next;
            });
            setNotice('Черновик меняли на другом устройстве, его изменения подтянуты сюда.');
          }
        }
        return true;
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) setFatal(e.message);
        else setTimeout(() => setRetry((n) => n + 1), RETRY_MS);
        return false;
      }
    })();
    inFlight.current = attempt;
    const ok = await attempt;
    inFlight.current = null;
    setSaveState(ok ? (Object.keys(unsavedRows(latest.current)).length ? 'saving' : 'saved') : 'failed');
    return ok;
  }
  const saveRef = useRef(saveNow);
  saveRef.current = saveNow;

  // Сохранение с небольшой задержкой, пока человек печатает; после сбоя попытка повторяется сама
  const draftJson = JSON.stringify(drafts);
  useEffect(() => {
    if (!data || fatal || !Object.keys(unsavedRows(drafts)).length) return;
    setSaveState((s) => (s === 'failed' ? s : 'saving'));
    const timer = setTimeout(() => void saveRef.current(), SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [draftJson, retry, fatal]);

  // Приложение свернули или закрыли: дописать сразу, не дожидаясь задержки
  useEffect(() => {
    const flush = () => {
      if (document.visibilityState === 'hidden') void saveRef.current(true);
    };
    document.addEventListener('visibilitychange', flush);
    window.addEventListener('pagehide', flush);
    return () => {
      document.removeEventListener('visibilitychange', flush);
      window.removeEventListener('pagehide', flush);
    };
  }, []);

  return { drafts, setDrafts, saveState, saveNow, notice, fatal };
}

function Review({ base, isAdmin, batchId, onClose, onChanged }: { base: string; isAdmin: boolean; batchId: number; onClose: () => void; onChanged: () => Promise<void> }) {
  const { data, error, reload } = useLoad<ImportBatch>(`${base}/imports/${batchId}`);
  const { data: funds } = useLoad<Fund[]>(`${base}/funds`);
  const { data: members } = useLoad<Member[]>(isAdmin ? `${base}/members` : null);
  const { data: allTags } = useLoad<Tag[]>(`${base}/tags`);
  const { data: incomeOptions } = useLoad<IncomeCategoryOption[]>(isAdmin ? `${base}/incomes/category-options` : null);
  const { drafts, setDrafts, saveState, saveNow, notice, fatal } = useDraftSync(base, batchId, data, isAdmin);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  useUnsaved(saveState !== 'saved' && !fatal);

  /** Выход: сначала дописать несохранённое. Спрашиваем, только если сохранить действительно не вышло. */
  async function leave() {
    if (fatal || (await saveNow())) return onClose();
    if (await confirmAction('Черновик не сохранился: нет связи с сервером. Всё равно выйти? Изменения после последнего сохранения пропадут.')) onClose();
  }
  useBack(true, 1, () => void leave());

  const rows = data?.rows ?? [];
  const [tab, setTab] = useState<Tab>('todo');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const blockReason = (row: ImportRow): string | null => {
    const ym = row.date.slice(0, 7);
    if (data && ym < data.startYm) return `Учёт в бюджете начинается с месяца «${monthName(data.startYm)}»`;
    if (data?.closedMonths.includes(ym)) return `Месяц «${monthName(ym)}» закрыт`;
    return null;
  };
  const readyOf = (r: ImportRow) => !!drafts[r.id] && isReady(r, drafts[r.id], !!blockReason(r), drafts, rows);
  /** Где строка: пропуск, который предложило приложение, сразу во «Пропуске»; остальное после «Подтвердить». */
  const tabOf = (r: ImportRow): Tab => {
    const d = drafts[r.id];
    if (d.action === 'skip') return r.suggestedAction === 'skip' || d.confirmed ? 'skip' : 'todo';
    if (d.action === 'merge') {
      const target = rows.find((x) => x.id === d.mergeInto);
      return target && drafts[target.id]?.action === 'expense' && drafts[target.id].confirmed && readyOf(target) && readyOf(r) ? 'done' : 'todo';
    }
    return d.confirmed && readyOf(r) ? 'done' : 'todo';
  };
  const known = rows.filter((r) => drafts[r.id]);
  const byTab = (t: Tab) => known.filter((r) => tabOf(r) === t);
  const todo = byTab('todo');
  const done = byTab('done');
  const skipped = byTab('skip');
  const ready = rows.filter(readyOf);
  const earliest = rows.map((r) => r.date.slice(0, 7)).sort()[0];
  const canMoveStart = isAdmin && !!data && !!earliest && earliest < data.startYm && data.closedMonths.length === 0;
  const hasEarly = !!data && !!earliest && earliest < data.startYm;
  const merging = done.filter((r) => drafts[r.id].action === 'merge').length;
  const posting = done.length - merging;
  const uncommented = done.filter((r) => lacksComment(drafts[r.id])).length;
  const open = todo.length;

  if (error) return <div className="screen"><Header title="Проверка" onBack={onClose} /><Banner kind="error">{error}</Banner></div>;
  if (!data || !funds) return <div className="screen"><Spinner /></div>;

  const activeFunds = funds.filter((f) => !f.archived);
  const fundName = (id: number | '') => {
    const f = funds.find((x) => x.id === id);
    return f ? `${f.emoji ? `${f.emoji} ` : ''}${f.name}` : '?';
  };
  const memberName = (id: number | '') => memberLabel(members?.find((m) => m.userId === id)?.name ?? '?');
  const update = (id: number, patch: Partial<Draft>) =>
    setDrafts((current) => {
      const next = { ...current, [id]: { ...current[id], ...patch } };
      // Первый выбранный фонд подставляется в незаполненные операции того же магазина. Подтверждённые не трогаем
      const fundId = patch.parts?.length === 1 ? patch.parts[0].fundId : '';
      const source = rows.find((r) => r.id === id);
      // Так же и с тегами: операции того же магазина без тегов получают выбранные
      if (patch.tags?.length && source) {
        for (const r of rows) {
          const d = next[r.id];
          if (r.id !== id && r.details === source.details && d?.tags.length === 0 && !d.confirmed) next[r.id] = { ...d, tags: patch.tags };
        }
      }
      if (fundId !== '' && source) {
        for (const r of rows) {
          const d = next[r.id];
          if (r.id !== id && r.details === source.details && d?.action === 'expense' && d.parts.length === 1 && d.parts[0].fundId === '' && !d.confirmed) {
            next[r.id] = { ...d, parts: [{ ...d.parts[0], fundId }] };
          }
        }
      }
      return next;
    });
  /** Вернуть операцию на проверку: из «Готово» правкой, из «Пропуска» внесением. */
  const reopen = (r: ImportRow) => {
    const d = drafts[r.id];
    if (d.action === 'skip') {
      const back = r.suggestedAction === 'skip' || (!isAdmin && (r.suggestedAction === 'income' || r.suggestedAction === 'settlement')) ? 'expense' : r.suggestedAction;
      update(r.id, { action: back, confirmed: false });
    } else if (d.action === 'merge') update(r.id, { action: 'expense', mergeInto: '', confirmed: false });
    else update(r.id, { confirmed: false });
  };

  // Итог по фондам из подтверждённого: расход с минусом, возврат с плюсом
  const totals = new Map<string, { label: string; sum: number; count: number }>();
  const add = (key: string, label: string, sum: number) => {
    const t = totals.get(key) ?? { label, sum: 0, count: 0 };
    totals.set(key, { label, sum: t.sum + sum, count: t.count + 1 });
  };
  for (const r of done) {
    const d = drafts[r.id];
    const decision = toDecision(r, d, drafts, rows) as { action: string; parts?: { fundId: number; amount: number | null }[]; amount?: number | null };
    if (d.action === 'expense') {
      const sign = effectiveAmount(r, drafts, rows) < 0 ? -1 : 1;
      for (const p of decision.parts ?? []) add(`f${p.fundId}`, fundName(p.fundId), sign * (p.amount ?? 0));
    } else if (d.action === 'income') add('income', 'Доход', r.rate === 1 ? r.amount : (decision.amount ?? 0));
    else if (d.action === 'settlement') add(`s${d.userId}`, `Выплата: ${memberName(d.userId)}`, -(r.rate === 1 ? Math.abs(r.amount) : (decision.amount ?? 0)));
  }
  const totalLines = [...totals.values()].sort((a, b) => a.sum - b.sum);
  const spent = [...totals.entries()].filter(([k]) => k.startsWith('f')).reduce((s, [, t]) => s + t.sum, 0);

  async function moveStart() {
    try {
      await api.patch(base, { startYm: earliest });
      setSaveError(null);
      await onChanged();
      await reload();
    } catch (e) {
      setSaveError((e as Error).message);
    }
  }

  async function send() {
    if (open > 0) return;
    const warning = uncommented ? `Без комментария: ${uncommented}, их могли не проверить. ` : '';
    if (!(await confirmAction(`${warning}Отправить выписку в учёт? Внести: ${posting}${merging ? `, объединить: ${merging}` : ''}, пропустить: ${skipped.length}. Отправку можно будет отменить.`))) return;
    setSending(true);
    try {
      // Черновик сохраняется и при отправке: после отмены отправки вернётся ровно он
      if (!(await saveNow())) throw new Error('Черновик не сохранился, проверь связь и попробуй ещё раз.');
      await api.post(`${base}/imports/${batchId}/decide`, { decisions: ready.map((r) => toDecision(r, drafts[r.id], drafts, rows)) });
      setSaveError(null);
      await onChanged();
      onClose();
    } catch (e) {
      setSaveError((e as Error).message);
    } finally {
      setSending(false);
    }
  }

  async function cancelAll() {
    const checked = done.length + skipped.filter((r) => drafts[r.id].confirmed).length;
    const progress = checked ? ` Уже проверено: ${checked}, эти решения сохранятся в черновике.` : '';
    if (!(await confirmAction(`Удалить черновик выписки? Все операции (${rows.length}) будут пропущены, в учёт ничего не попадёт.${progress} Вернуть выписку на проверку можно в «Бюджет → Отправленные выписки».`))) return;
    setSending(true);
    try {
      if (!(await saveNow())) throw new Error('Черновик не сохранился, проверь связь и попробуй ещё раз.');
      await api.post(`${base}/imports/${batchId}/cancel`);
      await onChanged();
      onClose();
    } catch (e) {
      setSaveError((e as Error).message);
    } finally {
      setSending(false);
    }
  }

  const card = (row: ImportRow) => (
    <ReviewCard
      key={row.id}
      base={base}
      row={row}
      draft={drafts[row.id]}
      funds={activeFunds}
      members={members ?? []}
      tagOptions={(allTags ?? []).map((t) => t.name)}
      incomeOptions={incomeOptions ?? []}
      baseCurrency={data.baseCurrency}
      isAdmin={isAdmin}
      ready={readyOf(row)}
      blockReason={blockReason(row)}
      missing={missing(row, drafts[row.id], !!blockReason(row), drafts, rows)}
      effective={effectiveAmount(row, drafts, rows)}
      mergedWith={rows.filter((r) => drafts[r.id]?.action === 'merge' && drafts[r.id].mergeInto === row.id)}
      mergeOptions={rows.filter((r) => r.id !== row.id && r.currency === data.baseCurrency && drafts[r.id]?.action === 'expense')}
      onChange={(patch) => update(row.id, patch)}
    />
  );

  const doneLabel = (r: ImportRow) => {
    const d = drafts[r.id];
    if (d.action === 'merge') {
      const target = rows.find((x) => x.id === d.mergeInto);
      return [`Объединена с «${target ? target.details || target.op : '?'}»`];
    }
    if (d.action === 'income') return ['Доход'];
    if (d.action === 'settlement') return [`Выплата: ${memberName(d.userId)}`];
    if (d.parts.length === 1) return [fundName(d.parts[0].fundId)];
    return d.parts.map((p) => `${fundName(p.fundId)} ${p.amount}`);
  };
  const comment = (d: Draft) => d.comment || d.parts.map((p) => p.comment).filter(Boolean).join(', ');

  return (
    <div className="screen with-footer">
      <Header title="Проверка выписки" onBack={() => void leave()} />
      {fatal && <Banner kind="error">{fatal}</Banner>}
      {notice && <Banner kind="info">{notice}</Banner>}
      {data.warnings.map((w) => <Banner key={w} kind="warn">{w}</Banner>)}
      {saveError && <Banner kind="error">{saveError}</Banner>}
      {rows.length === 0 && <Banner kind="ok">Новых операций нет.</Banner>}
      {hasEarly && (
        <Banner kind="warn">
          В выписке есть операции за {monthName(earliest)}, а учёт в бюджете начинается с месяца «{monthName(data.startYm)}». Такие операции пока нельзя внести.
          {canMoveStart ? ' Если начать учёт раньше, стартовые остатки будут относиться к началу нового первого месяца.' : ' Первый месяц уже нельзя сдвинуть.'}
        </Banner>
      )}
      {canMoveStart && <Button onClick={moveStart}>Начать учёт с месяца «{monthName(earliest)}»</Button>}

      {rows.length > 0 && (
        <Segmented<Tab>
          value={tab}
          options={[['todo', `Проверить ${todo.length}`], ['done', `Готово ${done.length}`], ['skip', `Пропуск ${skipped.length}`]]}
          onChange={setTab}
        />
      )}

      {tab === 'todo' && (
        <>
          {totalLines.length > 0 && (
            <button type="button" className="fund-totals as-button" onClick={() => setTab('done')}>
              <span className="muted small">Уже подтверждено {done.length}: итог по фондам ›</span>
              <span className="small">{totalLines.slice(0, 3).map((t) => `${t.label} ${signed(t.sum)}`).join(' · ')}{totalLines.length > 3 && ` · ещё ${totalLines.length - 3}`}</span>
            </button>
          )}
          {rows.length > 0 && todo.length === 0 && <Banner kind="ok">Все операции проверены, выписку можно отправлять.</Banner>}
          <ul className="review-list">{todo.map(card)}</ul>
        </>
      )}

      {tab === 'done' && (
        <>
          {totalLines.length > 0 && (
            <div className="fund-totals">
              <span className="muted small">Итог по фондам: что войдёт в учёт</span>
              {totalLines.map((t) => (
                <div className="line" key={t.label}>
                  <span>{t.label} <small className="muted">· {t.count}</small></span>
                  <b className={t.sum > 0 ? 'positive' : ''}>{signed(t.sum)}</b>
                </div>
              ))}
              {spent !== 0 && <div className="line total"><span>Расходы всего</span><b>{signed(spent)}</b></div>}
            </div>
          )}
          {done.length === 0 && <p className="muted">Здесь появятся операции, которые ты подтвердил во вкладке «Проверить».</p>}
          <ul className="review-list">
            {done.map((r) => (
              <li key={r.id} className="done-row">
                <div className="main">
                  <div className="entry-main">
                    <span className="entry-title">{r.details || r.op}</span>
                    <b className={r.amount > 0 ? 'positive' : ''}>{signed(r.rate === 1 ? r.amount : Math.sign(r.amount) * Math.abs(r.baseAmount ?? 0))}</b>
                  </div>
                  <small className="muted">{dayMonth(r.date)} · {BANK_NAMES[r.bank] ?? r.bank}{comment(drafts[r.id]) && ` · ${comment(drafts[r.id])}`}</small>
                  <div>{doneLabel(r).map((l) => <span key={l} className="chip">{l}</span>)}</div>
                </div>
                <button type="button" className="link" onClick={() => reopen(r)}>Изменить</button>
              </li>
            ))}
          </ul>
        </>
      )}

      {tab === 'skip' && (
        <>
          <p className="muted small">Эти операции не попадут в учёт. Те, что приложение пропустило само, подписаны причиной. «Внести» вернёт операцию во вкладку «Проверить».</p>
          {SKIP_GROUPS.map(([group, title]) => {
            const list = skipped.filter((r) => (group === 'manual' ? r.suggestedAction !== 'skip' : r.suggestedAction === 'skip' && r.skipGroup === group));
            if (!list.length) return null;
            const open = expanded.has(group);
            return (
              <div className="skip-group" key={group}>
                <div className="line"><b>{title}</b><span className="muted">{list.length}</span></div>
                {(open ? list : list.slice(0, GROUP_PREVIEW)).map((r) => (
                  <div className="skip-row" key={r.id}>
                    <div className="main">
                      <div className="entry-main">
                        <span className="entry-title">{r.details || r.op}</span>
                        <span className={r.amount > 0 ? 'positive' : ''}>{r.rate === 1 ? signed(r.amount) : `${r.amount > 0 ? '+' : ''}${r.amount / 100} ${r.currency}`}</span>
                      </div>
                      <small className="muted">{dayMonth(r.date)} · {BANK_NAMES[r.bank] ?? r.bank} · {r.op}</small>
                      {group !== 'manual' && r.hint && <small className="skip-reason">{r.hint.replace(/\. Если это другая операция.*$/, '')}</small>}
                    </div>
                    <button type="button" className="link" onClick={() => reopen(r)}>Внести</button>
                  </div>
                ))}
                {list.length > GROUP_PREVIEW && (
                  <button type="button" className="link" onClick={() => setExpanded(new Set(open ? [...expanded].filter((g) => g !== group) : [...expanded, group]))}>
                    {open ? 'Свернуть' : `Показать ещё ${list.length - GROUP_PREVIEW}`}
                  </button>
                )}
              </div>
            );
          })}
          {skipped.length === 0 && <p className="muted">Пропускаемых операций нет.</p>}
        </>
      )}

      {rows.length > 0 && (
        <div className="btn-row">
          <Button small disabled={sending} onClick={cancelAll}>Удалить черновик</Button>
        </div>
      )}

      {rows.length > 0 && (
        <div className="footer-bar">
          <div className="footer-progress">
            <div>{open > 0 ? <>Осталось проверить: <b>{open}</b> из {rows.length}</> : <>Внести: <b>{posting}</b>{merging > 0 && <> · объединить: <b>{merging}</b></>} · пропустить: <b>{skipped.length}</b></>}</div>
            <div className="progress"><div style={{ width: `${Math.round(((rows.length - open) / rows.length) * 100)}%` }} /></div>
            <small className="muted">
              {saveState === 'saving' ? 'Сохраняю черновик…' : saveState === 'failed' ? 'Черновик не сохранился, пробую ещё раз. Проверь связь.' : 'Черновик сохранён.'}
            </small>
          </div>
          <Button primary disabled={open > 0 || sending} onClick={send}>{sending ? 'Отправляю…' : 'Отправить'}</Button>
        </div>
      )}
    </div>
  );
}

function ReviewCard({ base, row, draft, funds, members, tagOptions, incomeOptions, baseCurrency, isAdmin, ready, blockReason, missing, effective, mergedWith, mergeOptions, onChange }: {
  base: string;
  row: ImportRow;
  draft: Draft;
  funds: Fund[];
  members: Member[];
  tagOptions: string[];
  incomeOptions: IncomeCategoryOption[];
  baseCurrency: string;
  isAdmin: boolean;
  ready: boolean;
  blockReason: string | null;
  /** Чего не хватает для «Подтвердить» */
  missing: string;
  effective: number;
  mergedWith: ImportRow[];
  mergeOptions: ImportRow[];
  onChange: (patch: Partial<Draft>) => void;
}) {
  if (draft.action === 'merge') {
    const target = mergeOptions.find((r) => r.id === draft.mergeInto);
    return (
      <li className={`review-card merged ${ready ? '' : 'incomplete'}`}>
        <div className="entry-main">
          <span className="entry-title">{row.details || row.op}</span>
          <b className={row.amount > 0 ? 'positive' : ''}>{signed(row.amount)}</b>
        </div>
        <div className="muted small">{dayMonth(row.date)} · {BANK_NAMES[row.bank] ?? row.bank} · {row.op}</div>
        <div className="hint small">
          {target ? <>Объединена с «{target.details || target.op}» за {dayMonth(target.date)}: сумма войдёт в ту операцию.</> : 'Операция, с которой объединяли, больше не расход. Выбери другую или отмени.'}
        </div>
        <Button small onClick={() => onChange({ action: 'expense', mergeInto: '' })}>Не объединять</Button>
      </li>
    );
  }
  // Отдельный компонент: у редактируемой карточки свои хуки, а объединённая строка без них
  return <EditCard base={base} row={row} draft={draft} funds={funds} members={members} tagOptions={tagOptions} incomeOptions={incomeOptions} baseCurrency={baseCurrency} isAdmin={isAdmin} ready={ready} blockReason={blockReason} missing={missing} effective={effective} mergedWith={mergedWith} mergeOptions={mergeOptions} onChange={onChange} />;
}

function EditCard({ base, row, draft, funds, members, tagOptions, incomeOptions, baseCurrency, isAdmin, ready, blockReason, missing, effective, mergedWith, mergeOptions, onChange }: Parameters<typeof ReviewCard>[0]) {
  const options: [Action, string][] = [['expense', effective > 0 ? 'Возврат' : 'Расход']];
  if (isAdmin && row.amount > 0) options.push(['income', 'Доход']);
  if (isAdmin && row.amount < 0 && /Перевод/.test(row.op)) options.push(['settlement', 'Выплата']);
  options.push(['skip', 'Пропустить']);

  const foreign = row.currency !== baseCurrency;
  const total = foreign ? Math.abs(row.baseAmount ?? 0) : Math.abs(effective);
  const allocated = draft.parts.reduce((s, p) => s + (parseMoney(p.amount) ?? 0), 0);
  const setPart = (i: number, patch: Partial<Part>) => onChange({ parts: draft.parts.map((p, j) => (j === i ? { ...p, ...patch } : p)) });
  // Сколько должны давать части: в своей валюте вся сумма строки вместе со слитыми, в чужой то, что уже распределено
  const target = (parts: Part[]) => (foreign ? parts.reduce((s, p) => s + (parseMoney(p.amount) ?? 0), 0) : total);
  /** Подгоняет часть index так, чтобы части давали target; меньше нуля не уходит. */
  const balance = (parts: Part[], index: number, sum: number) => {
    const others = parts.reduce((s, p, j) => s + (j === index ? 0 : parseMoney(p.amount) ?? 0), 0);
    return parts.map((p, j) => (j === index ? { ...p, amount: toInput(Math.max(sum - others, 0)) } : p));
  };

  /** Правка суммы части: сумма всех частей не меняется, разницу забирает последняя часть (или предпоследняя, если правят последнюю). */
  function setAmount(i: number, text: string) {
    const sum = target(draft.parts);
    const parts = draft.parts.map((p, j) => (j === i ? { ...p, amount: text } : p));
    if (parts.length < 2 || parseMoney(text) === null) return onChange({ parts });
    const other = i === parts.length - 1 ? i - 1 : parts.length - 1;
    onChange({ parts: balance(parts, other, sum) });
  }

  function split() {
    // Первая часть сначала берёт всю сумму (вместе со слитыми строками), новая забирает из неё, когда в неё впишут сумму
    const parts = draft.parts.length === 1 && !foreign ? [{ ...draft.parts[0], amount: toInput(total) }] : draft.parts;
    const left = Math.max(target(parts) - parts.reduce((s, p) => s + (parseMoney(p.amount) ?? 0), 0), 0);
    onChange({ parts: [...parts, { fundId: '', amount: left ? toInput(left) : '', comment: '' }] });
  }

  function removePart(i: number) {
    const sum = target(draft.parts);
    const parts = draft.parts.filter((_, j) => j !== i);
    // Сумма убранной части возвращается в последнюю
    onChange({ parts: parts.length ? balance(parts, parts.length - 1, sum) : parts });
  }

  // Строку объединили или разъединили: итог изменился, и разницу берёт последняя часть
  const lastTotal = useRef(total);
  useEffect(() => {
    if (lastTotal.current === total) return;
    lastTotal.current = total;
    if (!foreign && draft.action === 'expense' && draft.parts.length > 1) onChange({ parts: balance(draft.parts, draft.parts.length - 1, total) });
  }, [total]);

  return (
    <li className={`review-card ${draft.action === 'skip' ? 'skipped' : ''} ${ready ? '' : 'incomplete'}`}>
      <div className="entry-main">
        <span className="entry-title">{row.details || row.op}</span>
        <b className={row.amount > 0 ? 'positive' : ''}>{!foreign ? signed(row.amount) : `${row.amount > 0 ? '+' : ''}${row.amount / 100} ${row.currency}`}</b>
      </div>
      <div className="muted small">
        {dayMonth(row.date)} · {BANK_NAMES[row.bank] ?? row.bank} · {row.op}
        {row.suggestionSource === 'ai' && draft.action === 'expense' && ' · фонд предложил AI'}
        {row.suggestionSource === 'history' && draft.action === 'expense' && ' · фонд по истории'}
      </div>
      {row.hint && <div className="hint small">{row.hint}</div>}
      {mergedWith.length > 0 && (
        <div className="hint small">
          Вместе с {mergedWith.map((r) => `«${r.details || r.op}» ${signed(r.amount)}`).join(', ')}: итого <b>{signed(effective)}</b>
        </div>
      )}
      {lacksComment(draft) && <div className="hint warn small">Нет комментария: проверь операцию и напиши, что это.</div>}
      {blockReason && draft.action !== 'skip' && <div className="hint small">{blockReason}. Пока можно только пропустить.</div>}
      <Segmented value={draft.action} options={options} onChange={(action) => onChange({ action })} />
      {foreign && draft.action !== 'skip' && (
        <>
          <div className="muted small">
            {row.rate !== null ? `По курсу ${amount(row.rate)} на ${dayMonth(row.rateDate!)}. Сумму можно поправить.` : 'Курса пока нет, укажи сумму сам.'}
          </div>
          {draft.parts.length === 1 && (
            <input aria-label="Сумма в основной валюте" inputMode="decimal" placeholder={`Сумма, ${symbol()}`} value={draft.parts[0].amount} onChange={(e) => setPart(0, { amount: numberInput(e.target.value) })} />
          )}
        </>
      )}

      {draft.action === 'expense' && (
        <>
          {draft.parts.map((part, i) => (
            <div className="part" key={i}>
              <FundTiles base={base} ym={row.date.slice(0, 7)} funds={funds} value={part.fundId} onChange={(id) => setPart(i, { fundId: id ?? '' })} />
              {draft.parts.length > 1 && (
                <div className="part-line">
                  <input aria-label="Сумма части" inputMode="decimal" value={part.amount} onChange={(e) => setAmount(i, numberInput(e.target.value))} />
                  <input aria-label="Комментарий части" placeholder="Что купили" value={part.comment} onChange={(e) => setPart(i, { comment: e.target.value })} />
                  <button type="button" className="icon" aria-label="Убрать часть" onClick={() => removePart(i)}>×</button>
                </div>
              )}
            </div>
          ))}
          {!foreign && draft.parts.length > 1 && allocated !== total && (
            <div className="hint small">Распределено {money(allocated)} из {money(total)}</div>
          )}
          <button type="button" className="link" onClick={split}>Разделить на фонды</button>
          {draft.parts.length === 1 && (
            <input aria-label="Комментарий" placeholder="Комментарий" value={draft.comment} onChange={(e) => onChange({ comment: e.target.value })} />
          )}
          {effective > 0 && draft.parts.length === 1 && (
            <RefundPicker
              base={base}
              value={draft.parts[0].refundOf ?? ''}
              fundId={draft.parts[0].fundId}
              onChange={(id, original) => setPart(0, { refundOf: id, ...(original && draft.parts[0].fundId === '' && original.fundId ? { fundId: original.fundId } : {}) })}
            />
          )}
          <TagPicker compact value={draft.tags} options={[...(row.tagHints ?? []), ...tagOptions]} onChange={(tags) => onChange({ tags })} />
        </>
      )}
      {!foreign && draft.action !== 'skip' && mergeOptions.length > 0 && (
        <Select className="merge-pick" aria-label="Объединить с другой операцией" value="" onChange={(v: string) => v && onChange({ action: 'merge', mergeInto: Number(v) })}>
          <option value="">Объединить с другой операцией…</option>
          {mergeOptions.map((r) => <option key={r.id} value={r.id}>{dayMonth(r.date)} · {r.details || r.op} · {signed(r.amount)}</option>)}
        </Select>
      )}
      {draft.action === 'income' && (
        <>
          {incomeOptions.length > 0 && (
            <Select aria-label="Категория дохода" value={incomeOptions.find((o) => draft.tags.includes(o.tag) && (o.earnedBy === null || o.earnedBy === draft.earnedBy))?.category ?? ''} onChange={(v: string) => {
              const option = incomeOptions.find((o) => o.category === v);
              // Категория это её тег; теги других категорий снимаются, зарплата заодно ставит, чей доход
              const others = new Set(incomeOptions.map((o) => o.tag));
              const tags = draft.tags.filter((t) => !others.has(t));
              onChange(option ? { tags: [option.tag, ...tags], ...(option.earnedBy !== null ? { earnedBy: option.earnedBy } : {}) } : { tags });
            }}>
              <option value="">Категория дохода</option>
              {incomeOptions.map((o) => <option key={o.category} value={o.category}>{o.category}</option>)}
            </Select>
          )}
          <Select aria-label="Чей доход" value={draft.earnedBy} onChange={(v: string) => onChange({ earnedBy: v ? Number(v) : '' })}>
            <option value="">Чей доход: не указан</option>
            {members.map((m) => <option key={m.userId} value={m.userId}>{memberLabel(m.name)}</option>)}
          </Select>
          <input aria-label="Комментарий" placeholder="Источник дохода" value={draft.comment} onChange={(e) => onChange({ comment: e.target.value })} />
          <TagPicker compact value={draft.tags} options={[...(row.tagHints ?? []), ...tagOptions]} onChange={(tags) => onChange({ tags })} />
        </>
      )}
      {draft.action === 'settlement' && (
        <Select aria-label="Участник" value={draft.userId} onChange={(v: string) => onChange({ userId: v ? Number(v) : '' })}>
          <option value="">Кому выплата</option>
          {members.map((m) => <option key={m.userId} value={m.userId}>{memberLabel(m.name)}</option>)}
        </Select>
      )}
      <Button primary={ready} disabled={!ready} onClick={() => onChange({ confirmed: true })}>
        {!ready ? missing : draft.action === 'skip' ? 'Подтвердить пропуск' : 'Подтвердить ✓'}
      </Button>
    </li>
  );
}

const BANK_TITLES: Record<string, string> = { kaspi: 'Kaspi Gold', freedom: 'Freedom Bank', halyk: 'Halyk Bank', sber: 'СберБанк', alfa: 'Альфа-Банк' };
const shortDay = (iso: string) => dayMonth(iso, true);

/** Выписки, присланные боту. «Обработать» разбирает их все одной выпиской и открывает проверку. */
export function StatementQueue({ base, userId, onImport }: { base: string; userId: number; onImport: (batchId: number) => void }) {
  const { data, reload } = useLoad<QueuedStatement[]>(`${base}/queue`);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!data?.length) return null;

  async function process() {
    setBusy(true);
    setError(null);
    try {
      onImport((await api.post<{ id: number }>(`${base}/queue/process`)).id);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  async function remove(q: QueuedStatement) {
    if (!(await confirmAction('Убрать выписку из очереди? Операции из неё не попадут в учёт. Вернуть её можно в «Бюджет → Отправленные выписки».'))) return;
    try {
      await api.del(`${base}/queue/${q.id}`);
      await reload();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <Banner kind="warn">
      <b>Выписки из бота ждут обработки</b>
      {error && <div className="negative small">{error}</div>}
      <ul className="queue-list">
        {data.map((q) => (
          <li key={q.id}>
            <span>
              {BANK_TITLES[q.bank] ?? q.bank}{q.account && ` *${q.account}`}
              <small className="muted">
                {' '}· {q.dateFrom && q.dateTo && (q.dateFrom === q.dateTo ? shortDay(q.dateFrom) : `${shortDay(q.dateFrom)}–${shortDay(q.dateTo)}`)} · {q.count} опер.
                {q.userId !== userId && q.userName && ` · ${q.userName}`}
              </small>
            </span>
            <button className="icon" aria-label="Убрать из очереди" onClick={() => void remove(q)}>×</button>
          </li>
        ))}
      </ul>
      <Button primary disabled={busy} onClick={process}>{busy ? 'Разбираю…' : data.length > 1 ? `Обработать ${data.length} выписки` : 'Обработать'}</Button>
    </Banner>
  );
}

/** Последние отправленные выписки: отправку можно отменить, тогда операции уйдут из учёта, а выписка вернётся в черновик. */
export function SentImports({ base, onChanged }: { base: string; onChanged: () => Promise<void> }) {
  const { data, error: loadError, reload } = useLoad<SentImport[]>(`${base}/imports/sent`);
  const { data: removed, reload: reloadRemoved } = useLoad<(QueuedStatement & { removedAt: string })[]>(`${base}/queue/removed`);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  async function revert(b: SentImport) {
    const question = b.cancelled
      ? `Вернуть удалённый черновик на проверку? Операций: ${b.skipped}.`
      : `Отменить отправку? ${b.posted} операций уйдут из учёта, а выписка вернётся в черновик. Правки этих операций после отправки сохранятся в черновике.`;
    if (!(await confirmAction(question))) return;
    try {
      if ((await withRecalc((recalc) => api.post(`${base}/imports/${b.id}/revert`, { recalc }))) === null) return;
      setError(null);
      setDone('Выписка вернулась в черновик. Она ждёт проверки на экране «Месяц».');
      await Promise.all([reload(), onChanged()]);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function restore(id: number) {
    try {
      await api.post(`${base}/queue/${id}/restore`);
      setError(null);
      setDone('Выписка снова в очереди. Обработать её можно на экране «Месяц».');
      await Promise.all([reloadRemoved(), onChanged()]);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const sent = data?.filter((b) => !b.cancelled) ?? [];
  const cancelled = data?.filter((b) => b.cancelled) ?? [];
  const files = (b: SentImport) => <small className="muted sent-files">{b.files.length === 1 ? b.files[0] : `${b.files.length} файла`}</small>;

  return (
    <>
      <p className="muted small">Выписки, отправленные в учёт. Отмена отправки снимает их операции из учёта и возвращает выписку в черновик; правки операций после отправки сохраняются.</p>
      {(error || loadError) && <Banner kind="error">{error ?? loadError}</Banner>}
      {done && <Banner kind="ok">{done}</Banner>}
      {!data && !loadError && <Spinner />}
      {data && sent.length === 0 && <p className="muted">Отправленных выписок пока нет.</p>}
      {sent.length > 0 && (
        <ul className="queue-list">
          {sent.map((b) => (
            <li key={b.id}>
              <span>
                Отправлена {shortDay(b.sentAt.slice(0, 10))}: внесено {b.posted}{b.skipped > 0 && `, пропущено ${b.skipped}`}
                {files(b)}
              </span>
              <button type="button" className="link" onClick={() => void revert(b)}>Вернуть в черновик</button>
            </li>
          ))}
        </ul>
      )}
      {cancelled.length > 0 && (
        <>
          <b>Удалённые черновики</b>
          <ul className="queue-list">
            {cancelled.map((b) => (
              <li key={b.id}>
                <span>
                  Удалён {shortDay(b.sentAt.slice(0, 10))}: операций {b.skipped}
                  {files(b)}
                </span>
                <button type="button" className="link" onClick={() => void revert(b)}>Вернуть</button>
              </li>
            ))}
          </ul>
        </>
      )}
      {!!removed?.length && (
        <>
          <b>Убраны из очереди бота</b>
          <ul className="queue-list">
            {removed.map((q) => (
              <li key={q.id}>
                <span>
                  {BANK_TITLES[q.bank] ?? q.bank}{q.account && ` *${q.account}`}
                  <small className="muted">
                    {' '}· {q.dateFrom && q.dateTo && (q.dateFrom === q.dateTo ? shortDay(q.dateFrom) : `${shortDay(q.dateFrom)}–${shortDay(q.dateTo)}`)} · {q.count} опер.
                  </small>
                </span>
                <button type="button" className="link" onClick={() => void restore(q.id)}>Вернуть в очередь</button>
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

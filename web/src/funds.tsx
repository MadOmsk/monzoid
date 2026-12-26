import { useState } from 'react';
import { createPortal } from 'react-dom';
import { api, useLoad, type Fund } from './api';
import { ArchiveFund, archiveNote, restoreFund } from './archive';
import { confirmLeave, leaveForm, useBack, useUnsaved } from './back';
import { EmojiPicker } from './emoji';
import { money, numberInput, parseMoney, symbol, toGroupedInput } from './format';
import { Banner, Button, Field, Spinner } from './ui';

/** Спидометр: фонд под присмотром, предупреждаем о темпе трат. Перечёркнутый: не следим. */
function PaceIcon({ on }: { on: boolean }) {
  return (
    <svg className={`pace-icon${on ? ' on' : ''}`} viewBox="0 0 24 24" width={24} height={24} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M5.6 18a9 9 0 1 1 12.8 0" />
      <path d="M12 13l3.5-3.5" />
      {!on && <path d="M4 4l16 16" />}
    </svg>
  );
}

function FundRow({ fund, onOpen }: { fund: Fund; onOpen: () => void }) {
  return (
    <li className={fund.archived ? 'archived' : undefined}>
      <button type="button" className="fund-item" aria-haspopup="dialog" onClick={onOpen}>
        <span className="account-badge emoji" aria-hidden>{fund.emoji || '◦'}</span>
        <span className="account-text">
          <span className="account-name">{fund.name}</span>
          <small className="muted">{fund.archived ? archiveNote(fund) : fund.openingBalance ? `на старте ${money(fund.openingBalance)}` : 'с нуля'}</small>
        </span>
        {!fund.archived && <PaceIcon on={!!fund.paceAlert} />}
        {!fund.archived && <span className="visually-hidden">{fund.paceAlert ? 'следим за темпом трат' : 'за темпом трат не следим'}</span>}
        <span className="fund-chevron" aria-hidden>›</span>
      </button>
    </li>
  );
}

/** Настройки фонда снизу экрана. Без fund это новый фонд. Сохраняется всё сразу кнопкой. */
function FundSheet({ base, fund, onClose, onSaved, onArchive, onRestore }: {
  base: string;
  fund?: Fund;
  onClose: () => void;
  onSaved: () => Promise<void>;
  onArchive: () => void;
  onRestore: () => Promise<void>;
}) {
  const initial = { name: fund?.name ?? '', emoji: fund?.emoji ?? '', opening: toGroupedInput(fund?.openingBalance ?? 0), paceAlert: fund ? !!fund.paceAlert : true };
  const [form, setForm] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<typeof initial>) => setForm((f) => ({ ...f, ...patch }));
  useUnsaved(form.name !== initial.name || form.emoji !== initial.emoji || form.opening !== initial.opening || form.paceAlert !== initial.paceAlert);
  const close = () => void leaveForm(onClose);
  // Глубже страницы «Фонды», но выше набора эмодзи, который открывается поверх
  useBack(true, 5, close);

  async function save() {
    const name = form.name.trim();
    const openingBalance = form.opening.trim() === '' ? 0 : parseMoney(form.opening);
    if (!name) return setError('Введи название фонда.');
    if (openingBalance === null) return setError('Проверь сумму на начало учёта.');
    try {
      if (fund) {
        // Только изменённое: иначе затрём то, что за это время поменял другой администратор
        const patch = {
          ...(name !== fund.name && { name }),
          ...(form.emoji !== fund.emoji && { emoji: form.emoji }),
          ...(openingBalance !== fund.openingBalance && { openingBalance }),
          ...(form.paceAlert !== !!fund.paceAlert && { paceAlert: form.paceAlert }),
        };
        if (Object.keys(patch).length) await api.patch(`${base}/funds/${fund.id}`, patch);
      } else {
        // Без выбранного эмодзи сервер подберёт его по названию
        await api.post(`${base}/funds`, { name, openingBalance, paceAlert: form.paceAlert, ...(form.emoji && { emoji: form.emoji }) });
      }
      await onSaved();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const title = fund ? 'Фонд' : 'Новый фонд';
  return createPortal(
    <div className="sheet-backdrop" onClick={close}>
      <div className="sheet fund-sheet" role="dialog" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className="sheet-grip" aria-hidden />
        <div className="sheet-title">{title}</div>
        {error && <Banner kind="error">{error}</Banner>}
        <div className="fund-sheet-name">
          <EmojiPicker label="Эмодзи фонда" value={form.emoji} onChange={(emoji) => set({ emoji })} />
          <Field label="Название"><input value={form.name} placeholder="Например, Подарки" onChange={(e) => set({ name: e.target.value })} /></Field>
        </div>
        <Field label={`Накоплено на начало учёта, ${symbol()}`}>
          <input inputMode="decimal" placeholder="0" value={form.opening} onChange={(e) => set({ opening: numberInput(e.target.value, { minus: true }) })} />
        </Field>
        {!fund?.archived && (
          <label className="switch-row">
            <span>
              <b>Следить за темпом трат</b>
              <small className="muted">Предупредим, если фонд тратится быстрее нормы. Для разовых платежей, например садика, лучше выключить.</small>
            </span>
            <input type="checkbox" role="switch" className="switch" checked={form.paceAlert} onChange={(e) => set({ paceAlert: e.target.checked })} />
          </label>
        )}
        <Button primary onClick={save}>{fund ? 'Сохранить' : 'Добавить фонд'}</Button>
        {fund && !fund.archived && <button type="button" className="link danger fund-sheet-archive" onClick={async () => { if (await confirmLeave()) onArchive(); }}>Убрать в архив</button>}
        {!!fund?.archived && <Button onClick={async () => { if (await confirmLeave()) await onRestore(); }}>Вернуть из архива</Button>}
      </div>
    </div>,
    document.body,
  );
}

/** «Бюджет → Фонды»: список, настройки каждого фонда открываются снизу, архивные свёрнуты отдельно. */
export function Funds({ base, onChanged }: { base: string; onChanged: () => Promise<void> }) {
  const { data, error: loadError, reload } = useLoad<Fund[]>(`${base}/funds`);
  const [open, setOpen] = useState<Fund | 'new' | null>(null);
  const [archiving, setArchiving] = useState<Fund | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  if (loadError) return <Banner kind="error">{loadError}</Banner>;
  if (!data) return <Spinner />;

  const refresh = async (text: string | null) => {
    setError(null);
    setNotice(text);
    await reload();
    await onChanged();
  };

  if (archiving) {
    return <ArchiveFund base={base} fund={archiving} funds={data} onBack={() => setArchiving(null)} onDone={async () => { setArchiving(null); await refresh(`«${archiving.name}» в архиве. Вернуть можно из списка «Архив» внизу.`); }} />;
  }

  async function restore(fund: Fund) {
    try {
      const text = await restoreFund(base, fund);
      if (!text) return;
      setOpen(null);
      await refresh(text);
    } catch (e) {
      setOpen(null);
      setNotice(null);
      setError((e as Error).message);
    }
  }

  const show = (fund: Fund | 'new') => { setNotice(null); setError(null); setOpen(fund); };
  const active = data.filter((f) => !f.archived);
  const archived = data.filter((f) => f.archived);
  return (
    <>
      {error && <Banner kind="error">{error}</Banner>}
      {notice && <Banner kind="ok">{notice}</Banner>}
      <ul className="section fund-items">
        {active.map((f) => <FundRow key={f.id} fund={f} onOpen={() => show(f)} />)}
        <li>
          <button type="button" className="fund-item add" aria-haspopup="dialog" onClick={() => show('new')}>
            <span className="account-badge" aria-hidden>+</span>
            <span className="account-text"><span className="account-name">Новый фонд</span></span>
          </button>
        </li>
      </ul>
      <p className="muted small pace-legend"><PaceIcon on /> предупреждаем, если тратится быстрее нормы</p>
      {archived.length > 0 && (
        <details className="section">
          <summary>Архив <span className="muted">· {archived.length}</span></summary>
          <ul className="fund-items">{archived.map((f) => <FundRow key={f.id} fund={f} onOpen={() => show(f)} />)}</ul>
        </details>
      )}
      {open && (
        <FundSheet
          key={open === 'new' ? 'new' : open.id}
          base={base}
          fund={open === 'new' ? undefined : open}
          onClose={() => setOpen(null)}
          onSaved={async () => { setOpen(null); await refresh(null); }}
          onArchive={() => { if (open !== 'new') setArchiving(open); setOpen(null); }}
          onRestore={async () => { if (open !== 'new') await restore(open); }}
        />
      )}
    </>
  );
}

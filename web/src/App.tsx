import { useEffect, useState } from 'react';
import { SettleScreen } from './settle';
import { PaidEarlierScreen, ReminderForm, RemindersBlock, type Reminder } from './reminders';
import { api, startParam, telegram, useLoad, type Ledger, type Me } from './api';
import { BASE_CURRENCIES, setBaseCurrency, setEmojis } from './format';
import { confirmLeave, startBackNavigation, useBack, useTabSwipe } from './back';
import { Banner, Button, Field, MonthNav, Segmented, Spinner } from './ui';
import { EntriesScreen, EntryForm, type EntryKind, type EntryPeriod } from './entries';
import { HistoryScreen } from './history';
import { ImportScreen } from './imports';
import { MonthScreen, PlanScreen } from './month';
import { MoreScreen } from './more';
import { PotsScreen } from './pots';
import { Bell, markSeen, NoticesScreen, readSeen, type Notice } from './notices';
import { activeTheme, applyTheme, onSystemThemeChange } from './themes';
import { Select } from './account';

type Tab = 'month' | 'funds' | 'entries' | 'reminders' | 'history' | 'pots' | 'base' | 'more';
type Overlay = { type: 'add'; reminder?: Reminder } | { type: 'reminder'; reminder?: Reminder } | { type: 'paid'; reminder: Reminder } | { type: 'edit'; entry: any } | { type: 'import'; batchId?: number } | { type: 'plan' } | { type: 'settle' } | { type: 'notices' } | null;

const LEDGER_KEY = 'monzoid.ledger';
type MonthSub = 'month' | 'funds' | 'entries' | 'reminders';
const isMonthSub = (t: Tab): t is MonthSub => t === 'month' || t === 'funds' || t === 'entries' || t === 'reminders';
const MAIN_TABS: [Tab, string][] = [['month', 'Месяц'], ['history', 'Статистика'], ['pots', 'Вклады'], ['base', 'Бюджет'], ['more', 'Ещё']];

/** Названия вкладок в верхней строке; на «Месяце», «Фондах» и «Бюджете» там имя бюджета. */
const BAR_TITLES: Partial<Record<Tab, string>> = { history: 'Статистика', pots: 'Вклады и активы', more: 'Ещё' };

function readStored(): number | null {
  try {
    return Number(localStorage.getItem(LEDGER_KEY)) || null;
  } catch {
    return null;
  }
}

// Кнопка в уведомлении бота открывает приложение с параметром go_<экран>_<база>; остальные параметры это приглашения
const jump = /^go_(settle|entries)_(\d+)$/.exec(startParam ?? '');
const invite = jump ? undefined : startParam;
let jumped = false;
/** Экран из уведомления открывается один раз и только в той базе, о которой оно. */
function takeJump(ledgerId: number): 'settle' | 'entries' | null {
  if (!jump || jumped || Number(jump[2]) !== ledgerId) return null;
  jumped = true;
  return jump[1] as 'settle' | 'entries';
}

export function App() {
  const [inviteDone, setInviteDone] = useState(!invite);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [joined, setJoined] = useState<number | null>(null);

  useEffect(() => {
    telegram?.ready?.();
    telegram?.expand?.();
    startBackNavigation();
    if (!invite) return;
    api
      .post<{ ledgerId: number | null }>('/invites/accept', { token: invite })
      .then((r) => setJoined(r.ledgerId))
      .catch((e) => setInviteError(e.message))
      .finally(() => setInviteDone(true));
  }, []);

  const { data: me, error, reload } = useLoad<Me>(inviteDone ? '/me' : null);
  const [ledgerId, setLedgerId] = useState<number | null>(jump ? Number(jump[2]) : readStored());

  if (error) return <div className="screen"><Banner kind="error">{error}</Banner></div>;
  if (!me) return <Spinner />;

  const current = me.ledgers.find((l) => l.id === (joined ?? ledgerId)) ?? me.ledgers[0];
  const select = (id: number) => {
    setJoined(null);
    setLedgerId(id);
    try {
      localStorage.setItem(LEDGER_KEY, String(id));
    } catch {
      // Без хранилища просто откроется первая база
    }
  };

  if (!current && !me.canCreateLedger) {
    return (
      <div className="screen">
        <h1>Нужно приглашение</h1>
        {inviteError && <Banner kind="error">{inviteError}</Banner>}
        <p className="muted">В Monzoid можно войти только по приглашению. Попроси администратора бюджета прислать ссылку и открой её в Telegram.</p>
      </div>
    );
  }
  if (!current) {
    return <NewLedger currentYm={me.currentYm} inviteError={inviteError} onCreated={async (id) => { await reload(); select(id); }} />;
  }
  return (
    <LedgerApp
      key={current.id}
      ledger={current}
      me={me}
      inviteError={inviteError}
      onSwitch={select}
      onChanged={reload}
    />
  );
}

export function NewLedger({ currentYm, inviteError, onCreated, onCancel }: { currentYm: string; inviteError?: string | null; onCreated: (id: number) => void; onCancel?: () => void }) {
  const [name, setName] = useState('Семейный бюджет');
  const [startYm, setStartYm] = useState(currentYm);
  const [currency, setCurrency] = useState('KZT');
  const [people, setPeople] = useState('');
  const [error, setError] = useState<string | null>(null);

  async function create() {
    try {
      const personalFunds = people.split(',').map((p) => p.trim()).filter(Boolean);
      const { id } = await api.post<{ id: number }>('/ledgers', { name, startYm, currency, personalFunds });
      onCreated(id);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <div className="screen">
      <h1>Новый бюджет</h1>
      {inviteError && <Banner kind="error">{inviteError}</Banner>}
      {error && <Banner kind="error">{error}</Banner>}
      <Field label="Название"><input value={name} onChange={(e) => setName(e.target.value)} /></Field>
      <Field label="Основная валюта" hint="Выбирается один раз: пересчёта бюджета в другую валюту пока нет.">
        <Select value={currency} onChange={(v: string) => setCurrency(v)}>
          {BASE_CURRENCIES.map(([code, label]) => <option key={code} value={code}>{label}</option>)}
        </Select>
      </Field>
      <Field label="С какого месяца вести учёт"><input type="month" value={startYm} max={currentYm} onChange={(e) => setStartYm(e.target.value)} /></Field>
      <Field label="Личные фонды, через запятую" hint="Необязательно. Например: Иван, Анна"><input value={people} onChange={(e) => setPeople(e.target.value)} /></Field>
      <div className="row">
        <Button primary onClick={create}>Создать</Button>
        {onCancel && <Button onClick={onCancel}>Отмена</Button>}
      </div>
    </div>
  );
}

function LedgerApp({ ledger, me, inviteError, onSwitch, onChanged }: { ledger: Ledger; me: Me; inviteError: string | null; onSwitch: (id: number) => void; onChanged: () => Promise<void> }) {
  setBaseCurrency(ledger.currency, ledger.decimals ?? 0);
  setEmojis(ledger.fundEmojis ?? {}, ledger.memberEmojis ?? {}, me.user.fundEmoji ?? true, me.user.memberEmoji ?? true);
  // Схема по режиму; в режиме «Системная» меняется вслед за устройством, без перезапуска
  useEffect(() => {
    const apply = () => applyTheme(activeTheme(me.user), me.user.design, ledger.locked);
    apply();
    return me.user.themeMode === 'system' ? onSystemThemeChange(apply) : undefined;
  }, [me.user.theme, me.user.themeNight, me.user.themeMode, me.user.design, ledger.locked]);
  const [initial] = useState(() => takeJump(ledger.id));
  const [tab, setCurrentTab] = useState<Tab>(initial === 'entries' ? 'entries' : 'month');
  const [tabHistory, setTabHistory] = useState<Tab[]>([]);
  // Нижняя кнопка «Месяц» открывает ту подвкладку, где были в последний раз
  const [monthSub, setMonthSub] = useState<MonthSub>(initial === 'entries' ? 'entries' : 'month');
  useEffect(() => {
    if (isMonthSub(tab)) setMonthSub(tab);
  }, [tab]);
  const setTab = (next: Tab) => {
    if (next === tab) return;
    setTabHistory((h) => [...h, tab]);
    setCurrentTab(next);
  };
  // Месяц общий для экранов «Месяц» и «Операции»: от первого месяца базы до текущего
  const [ym, setMonth] = useState(me.currentYm < ledger.startYm ? ledger.startYm : me.currentYm);
  const setYm = (next: string) => setMonth(next < ledger.startYm ? ledger.startYm : next > me.currentYm ? me.currentYm : next);
  const [fundFilter, setFundFilter] = useState<number | null>(null);
  // Вклад, который открыть на вкладке «Вклады» (из плашки процентов на «Месяце»)
  const [potToOpen, setPotToOpen] = useState<number | null>(null);
  const [entryPeriod, setEntryPeriod] = useState<EntryPeriod>({ mode: 'month', from: ym, to: ym });
  const [entryKind, setEntryKind] = useState<EntryKind>('all');
  const [overlay, setOverlay] = useState<Overlay>(initial === 'settle' ? { type: 'settle' } : null);
  const [version, setVersion] = useState(0);
  // Пока в списке отмечают операции, круглые кнопки спрятаны: внизу панель отмеченных
  const [selecting, setSelecting] = useState(false);

  const base = `/ledgers/${ledger.id}`;
  const isAdmin = ledger.role === 'admin';
  // Колокольчик: все уведомления базы, перечитываются вместе с экранами
  const { data: notices } = useLoad<Notice[]>(`${base}/notices?v=${version}`);
  const [seen, setSeen] = useState(() => readSeen(ledger.id));
  const unseen = notices?.filter((n) => !seen.has(n.key)).length ?? 0;
  const openNotices = () => {
    setOverlay({ type: 'notices' });
    if (notices) markSeen(ledger.id, notices);
  };
  const openNotice = (n: Notice) => {
    setSeen(readSeen(ledger.id));
    const t = n.target;
    if (t.screen === 'import') return setOverlay({ type: 'import', batchId: t.batchId });
    if (t.screen === 'settle') return setOverlay({ type: 'settle' });
    closeOverlay();
    if (t.screen === 'month') { setYm(t.ym); setTab('month'); }
    else if (t.screen === 'pot') { setPotToOpen(t.potId); setTab('pots'); }
    else if (t.screen === 'fund') { setFundFilter(t.fundId); setTab('entries'); }
    else setTab('entries');
  };
  const refresh = () => setVersion((v) => v + 1);
  const closeOverlay = () => {
    setOverlay(null);
    refresh();
  };

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [overlay, tab]);

  useBack(!!overlay || tabHistory.length > 0, 0, async () => {
    if (overlay) {
      if (await confirmLeave()) closeOverlay();
      return;
    }
    setCurrentTab(tabHistory[tabHistory.length - 1]);
    setTabHistory((h) => h.slice(0, -1));
  });

  // Свайп в любом месте экрана листает подвкладки (верхний переключатель экрана); нижние вкладки свайпом не меняются
  useTabSwipe(!overlay && !selecting, (dir) => {
    const subtabs = document.querySelector('.segmented.subtabs');
    if (!subtabs) return;
    const buttons = [...subtabs.querySelectorAll('button')];
    const at = buttons.findIndex((b) => b.classList.contains('active'));
    buttons[at + dir]?.click();
  });

  if (overlay?.type === 'add' || overlay?.type === 'edit') {
    return <EntryForm base={base} ym={ym} userId={me.user.id} isAdmin={isAdmin} entry={overlay.type === 'edit' ? overlay.entry : undefined} fundId={fundFilter} income={tab === 'entries' && entryKind === 'income'} reminder={overlay.type === 'add' ? overlay.reminder : undefined} onClose={closeOverlay} />;
  }
  if (overlay?.type === 'reminder') {
    return <ReminderForm base={base} reminder={overlay.reminder} onClose={closeOverlay} onPay={(reminder) => setOverlay({ type: 'add', reminder })} onPaid={(reminder) => setOverlay({ type: 'paid', reminder })} />;
  }
  if (overlay?.type === 'paid') {
    return <PaidEarlierScreen base={base} reminder={overlay.reminder} onClose={closeOverlay} />;
  }
  if (overlay?.type === 'import') {
    return <ImportScreen base={base} isAdmin={isAdmin} batchId={overlay.batchId} onClose={closeOverlay} onChanged={onChanged} />;
  }
  if (overlay?.type === 'settle') {
    return <SettleScreen base={base} ym={me.currentYm} isAdmin={isAdmin} onClose={closeOverlay} />;
  }
  if (overlay?.type === 'notices') {
    return <NoticesScreen notices={notices} seen={seen} onOpen={openNotice} onClose={() => { setSeen(readSeen(ledger.id)); closeOverlay(); }} />;
  }
  if (overlay?.type === 'plan') {
    return <PlanScreen base={base} ym={ym} onClose={closeOverlay} />;
  }

  return (
    <div className="app">
      <div className="screen with-bar">
        <div className="top-bar">
          {/* Название раздела или бюджета в этой же строке, чтобы заголовок не занимал место над содержимым */}
          <span className="ledger-name">{tab === 'month' || tab === 'funds' || tab === 'base' ? ledger.name : BAR_TITLES[tab]}</span>
          <Bell count={unseen} onClick={openNotices} />
        </div>
        {inviteError && <Banner kind="error">{inviteError}</Banner>}
        {ledger.locked && <Banner kind="warn">Бюджет заблокирован: можно только смотреть. Снять блокировку: Бюджет → Настройки бюджета.</Banner>}
        {/* «Месяц», «Фонды», «Операции» и «Платежи» на одной вкладке: переключатель сверху */}
        {isMonthSub(tab) && (
          <div className="sticky-head">
            <Segmented value={tab} options={[['month', 'Месяц'], ['funds', 'Фонды'], ['entries', 'Операции'], ['reminders', 'Платежи']]} onChange={setTab} subtabs />
            {/* Месяц в закреплённой шапке: при прокрутке видно, какой месяц открыт */}
            {(tab === 'month' || tab === 'funds') && <MonthNav ym={ym} onYm={setYm} min={ledger.startYm} max={me.currentYm} />}
          </div>
        )}
        {(tab === 'month' || tab === 'funds') && (
          <MonthScreen
            key={version}
            view={tab}
            base={base}
            userId={me.user.id}
            ym={ym}
            currentYm={me.currentYm}
            onYm={setYm}
            onFund={(id) => { setFundFilter(id); setTab('entries'); }}
            onPlan={() => setOverlay({ type: 'plan' })}
            onImport={(batchId) => setOverlay({ type: 'import', batchId })}
            onSettle={() => setOverlay({ type: 'settle' })}
            onPot={(id) => { setPotToOpen(id); setTab('pots'); }}
          />
        )}
        {tab === 'entries' && (
          <EntriesScreen key={version} base={base} ym={ym} onYm={setYm} period={entryPeriod} onPeriod={setEntryPeriod} kind={entryKind} onKind={setEntryKind} startYm={ledger.startYm} currentYm={me.currentYm} userId={me.user.id} isAdmin={isAdmin} locked={ledger.locked} fundId={fundFilter} onFund={setFundFilter} onSelecting={setSelecting} onEdit={(entry) => setOverlay({ type: 'edit', entry })} onReminder={(reminder) => setOverlay({ type: 'reminder', reminder })} onConfirm={(reminder) => setOverlay({ type: 'add', reminder })} onPaid={(reminder) => setOverlay({ type: 'paid', reminder })} onReminders={() => setTab('reminders')} />
        )}
        {tab === 'reminders' && (
          <RemindersBlock key={version} base={base} onEdit={(reminder) => setOverlay({ type: 'reminder', reminder })} onConfirm={(reminder) => setOverlay({ type: 'add', reminder })} onPaid={(reminder) => setOverlay({ type: 'paid', reminder })} onNew={ledger.locked ? undefined : () => setOverlay({ type: 'reminder' })} />
        )}
        {tab === 'history' && <HistoryScreen key={version} base={base} startYm={ledger.startYm} currentYm={me.currentYm} isAdmin={isAdmin} currency={ledger.currency} />}
        {tab === 'pots' && <PotsScreen key={`pots${version}`} base={base} isAdmin={isAdmin} userId={me.user.id} currency={ledger.currency} currentYm={me.currentYm} openPot={potToOpen} onOpened={() => setPotToOpen(null)} />}
        {tab === 'base' && <MoreScreen key={`base${version}`} section="base" base={base} ledger={ledger} me={me} onSwitch={onSwitch} onChanged={onChanged} />}
        {tab === 'more' && <MoreScreen key={version} section="app" base={base} ledger={ledger} me={me} onSwitch={onSwitch} onChanged={onChanged} />}
      </div>
      {isMonthSub(tab) && !(tab === 'entries' && selecting) && !ledger.locked && (
        <>
          {/* Расчёты с участниками: рядом с плюсом, чтобы не искать в «Базе» */}
          <button className="fab fab-third" aria-label="Запланировать платёж" onClick={() => setOverlay({ type: 'reminder' })}>⏰</button>
          <button className="fab fab-settle" aria-label="Расчёты с участниками" onClick={() => setOverlay({ type: 'settle' })}>⇄</button>
          <button className="fab" aria-label="Добавить операцию" onClick={() => setOverlay({ type: 'add' })}>+</button>
        </>
      )}
      <nav className="tabs">
        {MAIN_TABS.map(([id, label]) => {
          const active = id === 'month' ? isMonthSub(tab) : tab === id;
          return <button key={id} className={active ? 'active' : ''} onClick={() => (id === 'month' ? !active && setTab(monthSub) : setTab(id))}>{label}</button>;
        })}
      </nav>
    </div>
  );
}

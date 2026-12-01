import { money as exactMoney } from './format';
import { Header, Spinner } from './ui';

/** Куда ведёт уведомление */
export type NoticeTarget =
  | { screen: 'month'; ym: string }
  | { screen: 'pot'; potId: number }
  | { screen: 'import'; batchId?: number }
  | { screen: 'entries' }
  | { screen: 'settle' }
  | { screen: 'fund'; fundId: number };

export interface Notice {
  key: string;
  kind: 'close' | 'interest' | 'import' | 'queue' | 'payment' | 'pace' | 'debt';
  title: string;
  text?: string;
  amount?: number;
  target: NoticeTarget;
}

// Просмотренные уведомления помнит устройство: счётчик на колокольчике показывает только новые
const seenKey = (ledgerId: number) => `monzoid.notices.${ledgerId}`;
export function readSeen(ledgerId: number): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(seenKey(ledgerId)) ?? '[]') as string[]);
  } catch {
    return new Set();
  }
}
export function markSeen(ledgerId: number, notices: Notice[]) {
  try {
    localStorage.setItem(seenKey(ledgerId), JSON.stringify(notices.map((n) => n.key)));
  } catch {
    // Без хранилища счётчик просто покажет все
  }
}

export function Bell({ count, onClick }: { count: number; onClick: () => void }) {
  return (
    <button type="button" className="bell" aria-label={count ? `Уведомления, новых: ${count}` : 'Уведомления'} onClick={onClick}>
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
        <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
      </svg>
      {count > 0 && <span className="bell-badge">{count > 9 ? '9+' : count}</span>}
    </button>
  );
}

/** Все уведомления базы одним списком; те же плашки остаются и на своих экранах */
export function NoticesScreen({ notices, seen, onOpen, onClose }: { notices: Notice[] | null; seen: Set<string>; onOpen: (n: Notice) => void; onClose: () => void }) {
  return (
    <div className="screen">
      <Header title="Уведомления" onBack={onClose} />
      {!notices && <Spinner />}
      {notices?.length === 0 && <p className="muted">Сейчас ничего не ждёт внимания.</p>}
      {notices?.map((n) => (
        <button key={n.key} type="button" className={`banner ${n.kind === 'debt' ? 'info' : 'warn'} as-button notice`} onClick={() => onOpen(n)}>
          <div className="entry-main">
            <span className="entry-title notice-title">{!seen.has(n.key) && <span className="notice-dot" aria-label="новое" />}{n.title}</span>
            {n.amount !== undefined && <b>{exactMoney(n.amount)}</b>}
          </div>
          {n.text && <div className="muted small">{n.text}</div>}
        </button>
      ))}
    </div>
  );
}

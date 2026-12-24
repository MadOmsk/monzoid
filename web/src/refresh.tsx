import { useEffect, useRef, useState } from 'react';
import { reloadAll } from './api';
import { hasUnsaved } from './back';

/** Сколько протянуть пальцем, чтобы обновилось; значок идёт вдвое медленнее пальца */
const PULL_PX = 140;
const START_PX = 12;
/** Значок крутится не меньше этого, иначе быстрый ответ выглядит как несработавший жест */
const MIN_SPIN_MS = 500;

const scriptOf = (doc: Document) => doc.querySelector('script[type="module"][src]')?.getAttribute('src');

/** На сервере уже другая сборка: у файла скрипта в index.html другое имя. */
async function hasNewVersion(): Promise<boolean> {
  try {
    const res = await fetch('/', { cache: 'no-store' });
    if (!res.ok) return false;
    const src = scriptOf(new DOMParser().parseFromString(await res.text(), 'text/html'));
    return !!src && src !== scriptOf(document);
  } catch {
    return false;
  }
}

async function refresh() {
  if (await hasNewVersion()) {
    location.reload();
    return;
  }
  await reloadAll();
}

/**
 * Обновление свайпом вниз от верха страницы. Только в Android-приложении: в Telegram и браузере есть своё.
 * Открытый экран остаётся на месте. При несохранённой форме жест выключен, чтобы не потерять введённое.
 */
export function PullRefresh() {
  const [pull, setPull] = useState(0);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);

  useEffect(() => {
    let start: { x: number; y: number } | null = null;
    let distance = 0;
    const reset = () => {
      start = null;
      distance = 0;
      setPull(0);
    };
    const down = (e: TouchEvent) => {
      const target = e.target as Element | null;
      const allowed = e.touches.length === 1 && window.scrollY <= 0 && !running.current && !hasUnsaved() && !target?.closest?.('.sheet-backdrop');
      reset();
      if (allowed) start = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    };
    const move = (e: TouchEvent) => {
      if (!start) return;
      const dx = e.touches[0].clientX - start.x;
      const dy = e.touches[0].clientY - start.y;
      // Страница поехала или жест начался вбок: это прокрутка или листание вкладок
      if (window.scrollY > 0 || (!distance && Math.abs(dx) > START_PX && Math.abs(dx) > dy)) return reset();
      if (!distance && dy < START_PX) return;
      distance = Math.max(1, dy);
      setPull(Math.min(1, Math.max(0, dy) / PULL_PX));
    };
    const up = async () => {
      const enough = distance >= PULL_PX;
      reset();
      if (!enough || running.current) return;
      running.current = true;
      setBusy(true);
      try {
        await Promise.all([refresh(), new Promise((r) => setTimeout(r, MIN_SPIN_MS))]);
      } finally {
        running.current = false;
        setBusy(false);
      }
    };
    const options = { passive: true };
    window.addEventListener('touchstart', down, options);
    window.addEventListener('touchmove', move, options);
    window.addEventListener('touchend', up, options);
    window.addEventListener('touchcancel', reset, options);
    // Без этого Android растягивает страницу под пальцем
    document.documentElement.style.overscrollBehaviorY = 'none';
    return () => {
      window.removeEventListener('touchstart', down);
      window.removeEventListener('touchmove', move);
      window.removeEventListener('touchend', up);
      window.removeEventListener('touchcancel', reset);
      document.documentElement.style.overscrollBehaviorY = '';
    };
  }, []);

  if (!busy && !pull) return null;
  const shown = busy ? 1 : pull;
  return (
    <div className={`pull-refresh${busy ? ' busy' : ''}`} role="status" aria-label="Обновление" style={{ transform: `translate(-50%, ${shown * 70 - 50}px)`, opacity: shown }}>
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden style={busy ? undefined : { transform: `rotate(${pull * 270}deg)` }}>
        <path d="M20 12a8 8 0 1 1-2.4-5.7M20 3v5h-5" fill="none" stroke="currentColor" strokeWidth={pull >= 1 || busy ? 2.6 : 1.8} strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>
  );
}

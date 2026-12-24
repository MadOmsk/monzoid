import { useEffect, useRef } from 'react';
import { confirmAction, telegram } from './api';

// Экран регистрирует свой шаг назад. Срабатывает самый глубокий: у него наибольшая глубина
interface Handler {
  depth: number;
  run: () => void;
  /** Шаг назад по подвкладкам экрана, а не из вложенного экрана: свайп подвкладок он не выключает */
  tabLevel?: boolean;
}

const EDGE_PX = 20;
const SWIPE_PX = 70;
const MAX_DRIFT_PX = 50;

const handlers = new Set<Handler>();

function sync() {
  if (handlers.size) telegram?.BackButton?.show?.();
  else telegram?.BackButton?.hide?.();
}

export function goBack(): boolean {
  const top = [...handlers].sort((a, b) => b.depth - a.depth)[0];
  top?.run();
  return !!top;
}

export function useBack(active: boolean, depth: number, run: () => void, tabLevel = false) {
  const latest = useRef(run);
  latest.current = run;
  useEffect(() => {
    if (!active) return;
    const handler = { depth, tabLevel, run: () => latest.current() };
    handlers.add(handler);
    sync();
    return () => {
      handlers.delete(handler);
      sync();
    };
  }, [active, depth, tabLevel]);
}

let unsaved = 0;
let asking = false;

/** Пока форма изменена, выход спрашивает подтверждение, а Telegram подтверждает закрытие приложения. */
export function useUnsaved(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    unsaved += 1;
    telegram?.enableClosingConfirmation?.();
    return () => {
      unsaved -= 1;
      if (!unsaved) telegram?.disableClosingConfirmation?.();
    };
  }, [dirty]);
}

export const hasUnsaved = () => unsaved > 0;

export async function confirmLeave(): Promise<boolean> {
  if (!unsaved) return true;
  // Повторный свайп не должен открывать второй вопрос поверх первого
  if (asking) return false;
  asking = true;
  try {
    return await confirmAction('Выйти без сохранения? Изменения пропадут.');
  } finally {
    asking = false;
  }
}

/** Выход из формы её собственной стрелкой. */
export async function leaveForm(close: () => void) {
  if (await confirmLeave()) close();
}

/** Подключает кнопку «Назад» Telegram и свайп от левого края экрана. */
export function startBackNavigation() {
  telegram?.BackButton?.onClick?.(goBack);
  // Иначе приложение сворачивается, когда страницу тянут вниз
  telegram?.disableVerticalSwipes?.();

  let start: { x: number; y: number } | null = null;
  window.addEventListener('touchstart', (e) => {
    const touch = e.touches[0];
    const inTable = (e.target as Element | null)?.closest?.('.table-wrap');
    start = e.touches.length === 1 && touch.clientX <= EDGE_PX && !inTable ? { x: touch.clientX, y: touch.clientY } : null;
  }, { passive: true });
  window.addEventListener('touchend', (e) => {
    if (!start) return;
    const touch = e.changedTouches[0];
    if (touch.clientX - start.x >= SWIPE_PX && Math.abs(touch.clientY - start.y) <= MAX_DRIFT_PX) goBack();
    start = null;
  }, { passive: true });
}

const TAB_SWIPE_PX = 70;
const CHART_SWIPE_MS = 300;

/** Есть ли под пальцем то, что само ловит горизонтальное движение: поля, графики, прокрутка вбок. */
function ownsHorizontalGesture(target: EventTarget | null): boolean {
  let el = target instanceof Element ? target : null;
  if (el?.closest('input, textarea, select, [contenteditable="true"], .no-swipe')) return true;
  for (; el && el !== document.body; el = el.parentElement) {
    const overflow = getComputedStyle(el).overflowX;
    if ((overflow === 'auto' || overflow === 'scroll') && el.scrollWidth > el.clientWidth) return true;
  }
  return false;
}

/**
 * Свайп влево или вправо по экрану переключает подвкладку (-1 назад, 1 вперёд).
 * Не срабатывает у краёв экрана (там свайп «Назад»), на полях, таблицах с прокруткой вбок (на графиках только быстрый)
 * и пока открыт вложенный экран (у него свой шаг назад глубже вкладок).
 */
export function useTabSwipe(active: boolean, onSwipe: (dir: -1 | 1) => void) {
  const latest = useRef(onSwipe);
  latest.current = onSwipe;
  useEffect(() => {
    if (!active) return;
    let start: { x: number; y: number; at: number; chart: boolean } | null = null;
    const down = (e: TouchEvent) => {
      const touch = e.touches[0];
      const nearEdge = touch.clientX <= EDGE_PX || touch.clientX >= window.innerWidth - EDGE_PX;
      const nested = [...handlers].some((h) => h.depth > 0 && !h.tabLevel);
      // По графику палец водят медленно, чтобы смотреть значения: там подвкладку меняет только быстрый свайп
      const chart = !!(e.target as Element | null)?.closest?.('svg');
      start = e.touches.length === 1 && !nearEdge && !nested && !ownsHorizontalGesture(e.target) ? { x: touch.clientX, y: touch.clientY, at: Date.now(), chart } : null;
    };
    const up = (e: TouchEvent) => {
      if (!start) return;
      const touch = e.changedTouches[0];
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      const quick = Date.now() - start.at <= CHART_SWIPE_MS;
      const chart = start.chart;
      start = null;
      // Движение заметно горизонтальное, иначе это прокрутка страницы
      if (Math.abs(dx) >= TAB_SWIPE_PX && Math.abs(dy) * 2 <= Math.abs(dx) && (!chart || quick)) latest.current(dx < 0 ? 1 : -1);
    };
    const cancel = () => { start = null; };
    window.addEventListener('touchstart', down, { passive: true });
    window.addEventListener('touchend', up, { passive: true });
    window.addEventListener('touchcancel', cancel, { passive: true });
    return () => {
      window.removeEventListener('touchstart', down);
      window.removeEventListener('touchend', up);
      window.removeEventListener('touchcancel', cancel);
    };
  }, [active]);
}

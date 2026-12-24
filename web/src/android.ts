import { goBack } from './back';

/** Мост Android-приложения (android/): есть только внутри него и только на адресе сервера. */
const shell = (window as any).MonzoidAndroid as { postMessage(message: string): void } | undefined;

export const isAndroidApp = !!shell;

/** Полосы системы сверху и снизу под цвет фона страницы. */
export function paintAndroidBars() {
  shell?.postMessage(JSON.stringify({ background: getComputedStyle(document.body).backgroundColor }));
}

export function startAndroidShell() {
  if (!shell) return;
  // Кнопка «Назад» телефона: false значит, что возвращаться некуда и приложение сворачивается
  (window as any).monzoidBack = goBack;
  paintAndroidBars();
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', paintAndroidBars);
}

import { createRoot } from 'react-dom/client';
import { App } from './App';
import { needsLogin } from './api';
import { isAndroidApp, startAndroidShell } from './android';
import { LoginScreen, returnCode } from './login';
import { PullRefresh } from './refresh';
import { UndoToast } from './undo';
import './styles.css';

startAndroidShell();
// Вне Telegram сначала вход; ссылка с кодом из бота показывает его и там, где вход не начинали
const login = needsLogin() || returnCode() !== null;
// Плашка «Отменить» живёт вне экранов: форма операции закрывается сразу после сохранения
createRoot(document.getElementById('root')!).render(
  login ? <LoginScreen /> : (
    <>
      <App />
      <UndoToast />
      {isAndroidApp && <PullRefresh />}
    </>
  ),
);

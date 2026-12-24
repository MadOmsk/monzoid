import { useEffect, useState } from 'react';
import { isAndroidApp } from './android';
import { api, ApiError, confirmAction, useLoad } from './api';
import { pendingLogin, sessionToken, setPendingLogin, setSessionToken, type PendingLogin } from './session';
import { Banner, Button, Field, Spinner } from './ui';

/** Код из кнопки «Вернуться в приложение» в сообщении бота: /#code=123456 */
export const returnCode = () => /^#code=(\d{6})$/.exec(location.hash)?.[1] ?? null;
const clearCode = () => history.replaceState(null, '', location.pathname + location.search);

function openLogin(login: PendingLogin, tab: Window | null) {
  if (tab) tab.location.href = login.link;
  else location.href = login.link;
}

export function LoginScreen() {
  const [login, setLogin] = useState(pendingLogin);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  // Кнопка бота открылась не там, где начинали вход (например, в браузере Telegram)
  const [elsewhere, setElsewhere] = useState<string | null>(null);

  async function start() {
    // Вкладку браузера нужно открыть до запроса, иначе он её заблокирует; приложение откроет Telegram само
    const tab = isAndroidApp ? null : window.open('', '_blank');
    try {
      const next = await api.post<PendingLogin>('/app-login');
      setPendingLogin(next);
      setLogin(next);
      setCode('');
      setError(null);
      openLogin(next, tab);
    } catch (e) {
      tab?.close();
      setError((e as Error).message);
    }
  }

  async function finish(value: string) {
    const current = pendingLogin();
    if (!current) {
      setLogin(null);
      setError('Вход устарел. Начни заново.');
      return;
    }
    try {
      const { token } = await api.post<{ token: string }>(`/app-login/${current.id}/finish`, { secret: current.secret, code: value });
      setPendingLogin(null);
      setSessionToken(token);
      location.reload();
    } catch (e) {
      setError((e as Error).message);
      if (e instanceof ApiError && e.status === 410) {
        setPendingLogin(null);
        setLogin(null);
      }
    }
  }

  useEffect(() => {
    const take = () => {
      const value = returnCode();
      if (!value) return;
      clearCode();
      if (sessionToken()) location.reload();
      else if (pendingLogin()) {
        setCode(value);
        void finish(value);
      } else setElsewhere(value);
    };
    take();
    window.addEventListener('hashchange', take);
    return () => window.removeEventListener('hashchange', take);
  }, []);

  if (elsewhere) {
    return (
      <div className="screen login">
        <h1>Вход в Monzoid</h1>
        <a className="btn primary" href={`monzoid://login?code=${elsewhere}`}>Открыть приложение</a>
        <p className="muted">Если приложение не открылось, вернись в него и введи код:</p>
        <p className="login-code">{elsewhere}</p>
      </div>
    );
  }
  return (
    <div className="screen login">
      <img src="/icon.svg" alt="" width={96} height={96} />
      <h1>Monzoid</h1>
      {error && <Banner kind="error">{error}</Banner>}
      {!login ? (
        <>
          <p className="muted">Вход через Telegram: бот пришлёт код. Учёт тот же, что и в мини-приложении.</p>
          <Button primary onClick={start}>Войти через Telegram</Button>
        </>
      ) : (
        <>
          <p className="muted">Нажми «Старт» в чате с ботом. Он пришлёт код, введи его здесь.</p>
          <Field label="Код из Telegram">
            <input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => {
              const value = e.target.value.replace(/\D/g, '');
              setCode(value);
              if (value.length === 6) void finish(value);
            }} />
          </Field>
          <Button onClick={() => openLogin(login, isAndroidApp ? null : window.open('', '_blank'))}>Открыть Telegram</Button>
          <Button onClick={start}>Начать заново</Button>
        </>
      )}
    </div>
  );
}

/** «Ещё → Вход в приложение»: сколько устройств вошло, выход здесь и везде. */
export function AppLogins() {
  const { data, error, reload } = useLoad<{ count: number }>('/sessions');
  const [failed, setFailed] = useState<string | null>(null);
  const here = !!sessionToken();
  async function leave(url: string, question: string) {
    if (!(await confirmAction(question))) return;
    try {
      await api.del(url);
    } catch (e) {
      setFailed((e as Error).message);
      return;
    }
    if (here) {
      setSessionToken(null);
      location.reload();
    } else await reload();
  }
  if (error || failed) return <Banner kind="error">{error ?? failed}</Banner>;
  if (!data) return <Spinner />;
  return (
    <>
      <p className="muted small">Здесь считаются входы вне Telegram: в приложении для Android и в браузере. Мини-приложение в Telegram входит само.</p>
      <p>Активных входов: {data.count}</p>
      {here && <Button onClick={() => leave('/sessions/current', 'Выйти на этом устройстве?')}>Выйти здесь</Button>}
      {data.count > 0 && <Button danger onClick={() => leave('/sessions', 'Завершить все входы вне Telegram?')}>Выйти на всех устройствах</Button>}
    </>
  );
}

// Сессия вне Telegram: выдаётся сервером после входа через бота, хранится на устройстве
const TOKEN_KEY = 'monzoid.session';
const LOGIN_KEY = 'monzoid.login';

export interface PendingLogin {
  id: string;
  secret: string;
  link: string;
  expiresAt: number;
}

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Без хранилища вход не запомнится
  }
}

export const sessionToken = () => read(TOKEN_KEY);
export const setSessionToken = (token: string | null) => write(TOKEN_KEY, token);

/** Начатый вход переживает перезапуск: пока человек в Telegram, система может выгрузить приложение */
export function pendingLogin(): PendingLogin | null {
  try {
    const login = JSON.parse(read(LOGIN_KEY) ?? 'null') as PendingLogin | null;
    return login && login.expiresAt > Date.now() ? login : null;
  } catch {
    return null;
  }
}
export const setPendingLogin = (login: PendingLogin | null) => write(LOGIN_KEY, login && JSON.stringify(login));

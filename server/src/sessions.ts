import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { all, get, run, tx, type Db } from './db.js';
import { DomainError } from './domain.js';

/**
 * Вход вне Telegram (Android-приложение, браузер) через бота, без паролей.
 * 1. Приложение создаёт заявку и открывает бота по ссылке ?start=login_<id>. Секрет заявки остаётся в приложении.
 * 2. Бот присылает нажавшему «Старт» одноразовый код.
 * 3. Приложение меняет секрет и код на сессию.
 * Нужны обе половины: чужая ссылка на вход даёт код только тому, кто её открыл, а начавший вход его не увидит.
 * В базе лежат только хеши секретов, кодов и сессий.
 */

export const LOGIN_TTL_MS = 10 * 60 * 1000;
/** Сессия без единого запроса дольше этого срока перестаёт действовать */
export const SESSION_IDLE_MS = 180 * 24 * 3600 * 1000;
const TOUCH_MS = 3600 * 1000;
const MAX_ATTEMPTS = 5;
const MAX_PENDING = 1000;

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const same = (a: string, b: string) => timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

export interface LoginPerson {
  id: number;
  name: string;
  username?: string;
}

/** origin: адрес приложения для кнопки возврата в сообщении бота, если он известен */
export function createLogin(db: Db, origin: string | null, now = Date.now()): { id: string; secret: string; expiresAt: number } {
  const id = randomBytes(12).toString('hex');
  const secret = randomBytes(32).toString('base64url');
  const expiresAt = now + LOGIN_TTL_MS;
  tx(db, () => {
    run(db, 'DELETE FROM app_logins WHERE expires_at < ?', now);
    // Заявку создают без входа: лишние вытесняют самые старые, база не растёт
    run(db, 'DELETE FROM app_logins WHERE id IN (SELECT id FROM app_logins ORDER BY expires_at DESC LIMIT -1 OFFSET ?)', MAX_PENDING - 1);
    run(db, 'INSERT INTO app_logins (id, secret_hash, origin, expires_at) VALUES (?, ?, ?, ?)', id, hash(secret), origin, expiresAt);
  });
  return { id, secret, expiresAt };
}

/** Человек открыл ссылку в боте: заявка закрепляется за ним. null: заявка устарела или её уже открыл другой. */
export function issueCode(db: Db, loginId: string, person: LoginPerson, now = Date.now()): { code: string; origin: string | null } | null {
  const login = get<{ user_id: number | null; origin: string | null }>(db, 'SELECT user_id, origin FROM app_logins WHERE id = ? AND expires_at >= ?', loginId, now);
  if (!login || (login.user_id !== null && login.user_id !== person.id)) return null;
  const code = String(randomInt(1_000_000)).padStart(6, '0');
  run(db, 'INSERT INTO users (id, name, username) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name, username = excluded.username', person.id, person.name, person.username ?? null);
  run(db, 'UPDATE app_logins SET user_id = ?, code_hash = ? WHERE id = ?', person.id, hash(`${loginId}:${code}`), loginId);
  return { code, origin: login.origin };
}

export function finishLogin(db: Db, loginId: string, secret: string, code: string, now = Date.now()): string {
  const login = get<{ secret_hash: string; code_hash: string | null; user_id: number | null; attempts: number }>(
    db,
    'SELECT secret_hash, code_hash, user_id, attempts FROM app_logins WHERE id = ? AND expires_at >= ?',
    loginId,
    now,
  );
  if (!login || !same(login.secret_hash, hash(secret))) throw new DomainError('Вход устарел. Начни заново.', 410);
  if (!login.code_hash || login.user_id === null) throw new DomainError('Сначала нажми «Старт» в боте, он пришлёт код.', 400);
  if (!same(login.code_hash, hash(`${loginId}:${code}`))) {
    if (login.attempts + 1 >= MAX_ATTEMPTS) {
      run(db, 'DELETE FROM app_logins WHERE id = ?', loginId);
      throw new DomainError('Слишком много неверных кодов. Начни вход заново.', 410);
    }
    run(db, 'UPDATE app_logins SET attempts = attempts + 1 WHERE id = ?', loginId);
    throw new DomainError('Код не подходит. Проверь последнее сообщение бота.', 400);
  }
  const token = randomBytes(32).toString('base64url');
  tx(db, () => {
    run(db, 'DELETE FROM app_logins WHERE id = ?', loginId);
    run(db, 'DELETE FROM sessions WHERE used_at < ?', now - SESSION_IDLE_MS);
    run(db, 'INSERT INTO sessions (token_hash, user_id, created_at, used_at) VALUES (?, ?, ?, ?)', hash(token), login.user_id, now, now);
  });
  return token;
}

export function sessionUser(db: Db, token: string, now = Date.now()): { id: number; name: string } | null {
  const row = get<{ id: number; name: string; used_at: number }>(
    db,
    'SELECT u.id, u.name, s.used_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.used_at >= ?',
    hash(token),
    now - SESSION_IDLE_MS,
  );
  if (!row) return null;
  // Отметка раз в час, чтобы не писать в базу на каждый запрос
  if (now - row.used_at > TOUCH_MS) run(db, 'UPDATE sessions SET used_at = ? WHERE token_hash = ?', now, hash(token));
  return { id: row.id, name: row.name };
}

export function endSession(db: Db, token: string): void {
  run(db, 'DELETE FROM sessions WHERE token_hash = ?', hash(token));
}

export function endAllSessions(db: Db, userId: number): void {
  run(db, 'DELETE FROM sessions WHERE user_id = ?', userId);
}

export function countSessions(db: Db, userId: number, now = Date.now()): number {
  return all(db, 'SELECT 1 x FROM sessions WHERE user_id = ? AND used_at >= ?', userId, now - SESSION_IDLE_MS).length;
}

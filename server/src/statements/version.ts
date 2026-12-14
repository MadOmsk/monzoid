import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Дата сборки разбора выписок: время последнего коммита, менявшего server/src/statements.
 * При выкладке её записывает deploy.sh в server/statements-build.txt (на сервере нет .git),
 * при разработке берётся из git. Неизвестна, если нет ни того, ни другого.
 */
function readBuildDate(): string | null {
  try {
    const saved = readFileSync(fileURLToPath(new URL('../../statements-build.txt', import.meta.url)), 'utf8').trim();
    if (saved) return saved;
  } catch {
    // файла нет: запуск не из выкладки
  }
  try {
    const dir = fileURLToPath(new URL('.', import.meta.url));
    const out = execFileSync('git', ['log', '-1', '--format=%cI', '--', '.'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export const STATEMENTS_BUILD = readBuildDate();

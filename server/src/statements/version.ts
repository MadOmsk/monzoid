import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BANKS, type Bank } from './common.js';

const DIR = fileURLToPath(new URL('.', import.meta.url));

/**
 * Даты разбора выписок: время последнего коммита, менявшего файл разбора.
 * При выкладке их записывает deploy.sh в server/statements-build.txt строками «файл дата»
 * (на сервере нет .git), при разработке они берутся из git.
 */
function readFileDates(): Map<string, string> {
  const dates = new Map<string, string>();
  try {
    const saved = readFileSync(fileURLToPath(new URL('../../statements-build.txt', import.meta.url)), 'utf8');
    for (const line of saved.split('\n')) {
      const [file, date] = line.trim().split(/\s+/);
      if (file && date) dates.set(file, date);
    }
    if (dates.size) return dates;
  } catch {
    // файла нет: запуск не из выкладки
  }
  try {
    for (const file of readdirSync(DIR).filter((f) => f.endsWith('.ts'))) {
      const date = execFileSync('git', ['log', '-1', '--format=%cI', '--', file], { cwd: DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (date) dates.set(file, date);
    }
  } catch {
    // git недоступен
  }
  return dates;
}

const FILE_DATES = readFileDates();

/** Дата изменения разбора каждого банка (по его файлу), ISO; null, если неизвестна. */
export const BANK_BUILDS: Record<Bank, string | null> = Object.fromEntries(BANKS.map((b) => [b.id, FILE_DATES.get(b.source) ?? null])) as Record<Bank, string | null>;

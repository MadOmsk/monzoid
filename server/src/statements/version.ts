import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BANKS, type Bank } from './common.js';

const DIR = fileURLToPath(new URL('.', import.meta.url));
const SAVED = fileURLToPath(new URL('../../statements-build.json', import.meta.url));

export type BankBuilds = Record<Bank, string | null>;

/** Дата последнего коммита в файлах разбора банка, кроме коммитов из `ignore`. Нужен git. */
export function bankBuildsFromGit(): BankBuilds {
  const out = {} as BankBuilds;
  for (const bank of BANKS) {
    out[bank.id] = null;
    try {
      const log = execFileSync('git', ['log', '--format=%H %cI', '--', ...bank.sources], { cwd: DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      for (const line of log.split('\n')) {
        const [hash, date] = line.trim().split(' ');
        if (hash && date && !bank.ignore.some((h) => hash.startsWith(h))) {
          out[bank.id] = date;
          break;
        }
      }
    } catch {
      // git недоступен
    }
  }
  return out;
}

/**
 * На сервере нет .git: даты при выкладке записывает deploy.sh в server/statements-build.json,
 * при разработке они берутся из git.
 */
function readBankBuilds(): BankBuilds {
  try {
    return { ...bankBuildsFromGit(), ...(JSON.parse(readFileSync(SAVED, 'utf8')) as Partial<BankBuilds>) };
  } catch {
    return bankBuildsFromGit();
  }
}

export const BANK_BUILDS = readBankBuilds();

// Запуск из deploy.sh: печатает даты для server/statements-build.json
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) console.log(JSON.stringify(bankBuildsFromGit()));

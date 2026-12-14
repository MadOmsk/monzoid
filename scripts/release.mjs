// Новая версия при выкладке: читает описание PR, поднимает номер и дописывает патчноуты в web/src/changelog.json.
// Запуск из .github/workflows/deploy.yml: node scripts/release.mjs, данные в переменных окружения:
//   PR_TITLE, PR_BODY, PR_LABELS (через запятую), RELEASE_DATE (ГГГГ-ММ-ДД), DRY_RUN=1 только показать.
// Номер версии: X.Y.Z, Y минорное обновление (метка minor или строка «Обновление: минорное»), Z микроапдейт (по умолчанию).
// «Обновление: нет» (только сборка, тесты, документация): выкладка без новой версии.
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const FILE = fileURLToPath(new URL('../web/src/changelog.json', import.meta.url));

/** Строки раздела «## Патчноуты» (или «## Что нового») из описания PR, без ссылок на GitHub. */
export function parseNotes(body) {
  const lines = (body ?? '').replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/);
  const start = lines.findIndex((l) => /^#{1,4}\s*(патчноуты|что нового)\s*$/i.test(l.trim()));
  if (start < 0) return null;
  const notes = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,4}\s/.test(line.trim())) break;
    const m = line.match(/^\s*[-*•]\s+(.*)$/);
    if (m) notes.push(clean(m[1]));
  }
  return notes.filter((n) => n && !/^(нет|—|-)$/i.test(n));
}

/** Убирает разметку Markdown и всё, что ведёт на GitHub: ссылки, номера PR и коммитов. */
export function clean(text) {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\(\s*#\d+\s*\)/g, '')
    .replace(/(^|\s)#\d+\b/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]*)\*\*/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function bumpKind(body, labels) {
  if (/^\s*обновление\s*:\s*нет/im.test(body ?? '')) return 'none';
  if (labels.some((l) => l.trim().toLowerCase() === 'minor')) return 'minor';
  return /^\s*обновление\s*:\s*минорное/im.test(body ?? '') ? 'minor' : 'micro';
}

export function bump(version, kind) {
  const [x, y, z] = version.split('.').map(Number);
  return kind === 'minor' ? `${x}.${y + 1}.0` : `${x}.${y}.${z + 1}`;
}

function main() {
  const env = process.env;
  const log = JSON.parse(readFileSync(FILE, 'utf8'));
  const body = env.PR_BODY ?? '';
  const labels = (env.PR_LABELS ?? '').split(',').filter(Boolean);
  const notes = parseNotes(body) ?? (env.PR_TITLE ? [clean(env.PR_TITLE)] : []);
  const kind = bumpKind(body, labels);
  if (kind === 'none') return console.log('Без новой версии');
  const version = bump(log[0].version, kind);
  const date = env.RELEASE_DATE || new Date().toISOString().slice(0, 10);
  const entry = { version, date, notes: notes.length ? notes : ['Внутренние улучшения.'] };
  console.log(`Версия ${version} (${kind === 'minor' ? 'минорное обновление' : 'микроапдейт'}), ${date}`);
  for (const n of entry.notes) console.log(`- ${n}`);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `version=${version}\n`);
  if (env.DRY_RUN === '1') return;
  writeFileSync(FILE, JSON.stringify([entry, ...log], null, 2) + '\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();

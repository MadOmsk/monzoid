// Собирает web/src/emoji-ru.json для поиска эмодзи: эмодзи и русские слова для поиска.
// Берутся эмодзи до версии 15.0, новее телефоны часто не показывают. Запуск: node web/scripts/emoji-ru.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const data = JSON.parse(readFileSync(require.resolve('emojibase-data/ru/data.json'), 'utf8'));
const out = data
  .filter((e) => e.group !== undefined && e.group !== 2 && e.version <= 15)
  .sort((a, b) => a.order - b.order)
  .map((e) => [e.emoji, [e.label, ...(e.tags ?? [])].join(' ').toLowerCase().replaceAll('ё', 'е')]);
writeFileSync(new URL('../src/emoji-ru.json', import.meta.url), JSON.stringify(out));
console.log(out.length);

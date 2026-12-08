import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useBack } from './back';

// Набор для выбора. Остальные находятся поиском по-русски или вводятся с клавиатуры телефона.
const GROUPS: [string, string][] = [
  ['Деньги и дом', '💰 💵 💳 🏦 🐷 📈 📉 🪙 💎 🧾 🏠 🏡 🏢 🏗️ 🔑 🛋️ 🛏️ 🚿 🧹 🧺 🧴 🧼 🪴 💡 🔌 🔥 💧 📦 🛠️ 🔧 🪛 🧰'],
  ['Еда', '🛒 🍎 🥦 🥕 🍞 🧀 🥩 🍗 🐟 🥚 🥛 🍕 🍔 🌭 🌮 🍣 🍜 🍝 🥗 🍰 🍩 🍪 🍫 🍬 ☕ 🍵 🧃 🍺 🍷 🥂 🍽️ 🥡'],
  ['Транспорт', '🚗 🚕 🚙 🚌 🚎 🚇 🚆 🚲 🛴 🏍️ ⛽ 🅿️ 🚘 🛞 ✈️ 🛫 🚢 ⛵ 🧳 🗺️ 🏖️ 🏔️ 🏕️ 🎫 🚦'],
  ['Люди', '👤 👥 👨 👩 🧑 👦 👧 🧒 👶 👴 👵 🧔 👱 👨‍👩‍👧 👨‍👩‍👦 👪 🤱 🧑‍💻 👷 👮 🧑‍🍳 🧑‍🎓 🧑‍⚕️ 💑 ❤️ 💙 💚 💛 💜 🧡 🖤 🤍'],
  ['Животные', '🐻 🐼 🐨 🦊 🐱 🐶 🐰 🐹 🐭 🐯 🦁 🐮 🐷 🐸 🐵 🐔 🐧 🐦 🦉 🦄 🐝 🦋 🐢 🐬 🐳 🐠 🐙 🦀 🦔 🐾'],
  ['Здоровье и дела', '💊 🩺 🏥 🦷 👓 💪 🏃 🏋️ ⚽ 🏀 🎾 🏊 🧘 🚴 ✂️ 💇 💅 👕 👖 👗 👟 👠 🧥 🎒 📚 📖 ✏️ 🎓 🏫 💼 💻 📱 🖥️ 🖨️ 📄 📎'],
  ['Отдых и праздники', '🎉 🎁 🎂 🎈 🎄 🎃 🎮 🎲 🧸 🪀 🎬 🎵 🎧 🎤 🎨 📷 📺 🎟️ 🎭 🎪 🏆 🌟 ⭐ ✨ 🌈 ☀️ 🌙 ❄️ 🌸 🌻 🍀 🌲'],
  ['Значки', '✅ ❌ ⚠️ ❓ ❗ 💯 🔴 🟠 🟡 🟢 🔵 🟣 ⚫ ⚪ 🟤 🔺 🔷 🔶 ♻️ 🔔 📌 📍 🏁 🚩 🆕 🆗 1️⃣ 2️⃣ 3️⃣ 4️⃣ 5️⃣'],
];

function graphemes(text: string): string[] {
  if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) return [...new Intl.Segmenter().segment(text)].map((s) => s.segment);
  return Array.from(text);
}

/** Один символ эмодзи (с модификаторами, флаг, цифра в рамке). */
export function isEmoji(text: string): boolean {
  return graphemes(text).length === 1 && /\p{Extended_Pictographic}|\p{Regional_Indicator}|⃣/u.test(text);
}

// Словарь для поиска (эмодзи и русские слова) грузится при первом поиске, собирает его web/scripts/emoji-ru.mjs
let index: Promise<[string, string][]> | null = null;
const loadIndex = () => (index ??= import('./emoji-ru.json').then((m) => m.default as [string, string][]));

/** Эмодзи, у которых каждое слово запроса начинает какое-то слово названия или тега. */
function search(list: [string, string][], query: string): string[] {
  const words = query.toLowerCase().replaceAll('ё', 'е').split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return list.filter(([, text]) => words.every((w) => text.startsWith(w) || text.includes(` ${w}`))).map(([e]) => e);
}

/**
 * Поле эмодзи: показывает выбранный, по нажатию снизу выезжает набор.
 * Можно выбрать ровно один эмодзи или убрать его.
 */
export function EmojiPicker({ value, label = 'Эмодзи', onChange }: { value: string; label?: string; onChange: (emoji: string) => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [list, setList] = useState<[string, string][] | null>(null);
  useBack(open, 10, () => setOpen(false));
  useEffect(() => { if (query && !list) void loadIndex().then(setList); }, [query, list]);
  const choose = (emoji: string) => {
    setOpen(false);
    setQuery('');
    if (emoji !== value) onChange(emoji);
  };
  // Эмодзи, введённые с клавиатуры, идут первыми, за ними найденные по словам
  const typed = [...new Set(graphemes(query).filter(isEmoji))];
  const words = graphemes(query).filter((g) => !isEmoji(g)).join('').trim();
  const found = words ? (list ? search(list, words).filter((e) => !typed.includes(e)).slice(0, 120) : null) : [];
  const grid = (items: string[]) => (
    <div className="emoji-grid">
      {items.map((e) => (
        <button key={e} type="button" className={e === value ? 'active' : ''} aria-pressed={e === value} onClick={() => choose(e)}>{e}</button>
      ))}
    </div>
  );
  return (
    <>
      <button type="button" className="emoji-pick" aria-label={`${label}: ${value || 'нет'}`} aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {value || <span className="muted">—</span>}
      </button>
      {open && createPortal(
        <div className="sheet-backdrop" onClick={() => setOpen(false)}>
          <div className="sheet emoji-sheet" role="dialog" aria-label={label} onClick={(e) => e.stopPropagation()}>
            <div className="sheet-grip" aria-hidden />
            <div className="emoji-head">
              <div className="sheet-title">{label}</div>
              {value && <button type="button" className="link" onClick={() => choose('')}>Убрать</button>}
            </div>
            <input
              className="emoji-search"
              type="search"
              value={query}
              placeholder="Поиск: кот, машина, дом… или свой эмодзи"
              aria-label="Поиск эмодзи"
              enterKeyHint="search"
              autoComplete="off"
              onChange={(e) => setQuery(e.target.value)}
            />
            {query.trim() ? (
              <>
                {typed.length + (found?.length ?? 0) > 0 && grid([...typed, ...(found ?? [])])}
                {found === null && <p className="muted small emoji-group">Загружаю…</p>}
                {found !== null && typed.length + found.length === 0 && <p className="muted small emoji-group">Ничего не нашлось. Можно ввести эмодзи с клавиатуры телефона.</p>}
              </>
            ) : GROUPS.map(([title, items]) => (
              <section key={title}>
                <div className="muted small emoji-group">{title}</div>
                {grid(items.split(' '))}
              </section>
            ))}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

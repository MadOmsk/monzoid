import { useState } from 'react';
import { createPortal } from 'react-dom';
import { useBack } from './back';

// Набор для выбора. Любой другой эмодзи можно ввести с клавиатуры телефона в поле внизу списка.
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

/** Последний эмодзи из введённого: всё остальное отбрасывается. */
function lastEmoji(text: string): string {
  return graphemes(text).filter(isEmoji).at(-1) ?? '';
}

/**
 * Поле эмодзи: показывает выбранный, по нажатию снизу выезжает набор.
 * Можно выбрать ровно один эмодзи или убрать его.
 */
export function EmojiPicker({ value, label = 'Эмодзи', onChange }: { value: string; label?: string; onChange: (emoji: string) => void }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  useBack(open, 10, () => setOpen(false));
  const choose = (emoji: string) => {
    setOpen(false);
    setTyped('');
    if (emoji !== value) onChange(emoji);
  };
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
            <label className="emoji-own">
              <span className="muted small">Свой с клавиатуры</span>
              <input
                value={typed}
                placeholder="🙂"
                enterKeyHint="done"
                autoComplete="off"
                onChange={(e) => setTyped(lastEmoji(e.target.value))}
                onKeyDown={(e) => { if (e.key === 'Enter' && typed) choose(typed); }}
              />
              <button type="button" disabled={!typed} onClick={() => choose(typed)}>Готово</button>
            </label>
            {GROUPS.map(([title, list]) => (
              <section key={title}>
                <div className="muted small emoji-group">{title}</div>
                <div className="emoji-grid">
                  {list.split(' ').map((e) => (
                    <button key={e} type="button" className={e === value ? 'active' : ''} aria-pressed={e === value} onClick={() => choose(e)}>{e}</button>
                  ))}
                </div>
              </section>
            ))}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

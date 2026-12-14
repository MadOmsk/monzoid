// Разбор выписки: Альфа-Банк. Дата изменения этого файла показывается в настройках как дата разбора банка.
import { DATE_RE, isoDate, joinLines, ruMoney, RU_MONEY_RE, segment, type Item, type ParsedStatement } from './common.js';
import { checkTotals, finish, norm, sameLine, valueRightOf, type Row } from './shared.js';

const ALFA_NOISE_RE = /(Уполномоченное лицо|подпись сотрудника|Ф\.И\.О\. сотрудника|^Страница$|^из$)/;

function alfaCurrency(code: string): string {
  return code === 'RUR' ? 'RUB' : code;
}

const cleanSite = (name: string) => name.replace(/^https?\s*(?:\/\/)?\s*(?:www\.?)?/i, '').trim();

function alfaRow(description: string, amount: number, accountCurrency: string): { op: string; details: string; date?: string } {
  const text = description.replace(/\s*Без НДС\.?/g, '').trim();
  let m = /^Операция по карте: [^,]*, на сумму: ([\d.]+) ([A-Z]{3}), дата совершения операции: (\d{2}\.\d{2}\.\d{2}), место совершения операции: (.+)$/.exec(text);
  if (m) {
    const place = m[4].split('\\').pop()!.replace(/\s*MCC\d+\s*$/, '').trim();
    const currency = alfaCurrency(m[2]);
    const foreign = currency !== accountCurrency ? ` (${m[1]} ${currency})` : '';
    // CARD2CARD: перевод с карты на карту другого банка, у него может быть встречная строка
    const op = /CARD2CARD/i.test(place) ? 'Перевод' : 'Покупка';
    return { op, details: `${amount > 0 && op === 'Покупка' ? 'Возврат. ' : ''}${place}${foreign}`, date: isoDate(m[3]) };
  }
  if (/Возврат через Систему быстрых платежей/.test(text)) return { op: 'Покупка', details: 'Возврат через СБП' };
  m = /^Платеж \S+ в пользу ([^,]+)/.exec(text);
  if (m) return { op: 'Платеж', details: m[1].trim() };
  m = /^Платеж \S+ в (.+?) через Систему быстрых платежей/.exec(text);
  if (m) return { op: 'Платеж', details: `${cleanSite(m[1])} (СБП)` };
  m = /^Перевод \S+ через Систему быстрых платежей (на|от) ([+\d ()-]*\d)\.?\s*(.*)$/.exec(text);
  if (m) return { op: 'Перевод', details: `СБП ${m[1]} ${m[2]}${m[3] ? `. ${m[3]}` : ''}` };
  if (/^Ком\.? ?за/i.test(text)) return { op: 'Разное', details: 'Комиссия банка за перевод' };
  // Номер операции в начале описания только мешает узнавать повторы
  const plain = text.replace(/^(Перевод|Платеж) [A-Z0-9]{10,} /, '$1 ');
  if (/перевод/i.test(plain)) return { op: 'Перевод', details: plain };
  return { op: 'Разное', details: plain };
}

export function parseAlfa(raw: Item[]): ParsedStatement {
  // Подпись сотрудника внизу каждой страницы и всё ниже неё к операциям не относится
  const all = norm(raw);
  const signatureY = new Map<number, number>();
  for (const i of all) if (/^Уполномоченное лицо$/.test(i.text)) signatureY.set(i.page, i.y);
  const items = all.filter((i) => !ALFA_NOISE_RE.test(i.text) && !(i.y < (signatureY.get(i.page) ?? -Infinity) + 15));
  const accountLabel = items.find((i) => i.text === 'Номер счета');
  const accountNumber = accountLabel ? items.find((o) => sameLine(o, accountLabel) && o.x > accountLabel.x)?.text ?? '' : '';
  const account = accountNumber.slice(-4);
  const currencyLabel = items.find((i) => i.text === 'Валюта счета');
  const currency = alfaCurrency((currencyLabel && items.find((o) => sameLine(o, currencyLabel) && o.x > currencyLabel.x)?.text) || 'RUR');

  // Строка операции: дата проводки и код операции
  const anchors = items.filter((i) => i.x < 80 && DATE_RE.test(i.text) && items.some((o) => sameLine(o, i) && o.x > 80 && o.x < 180 && /^[A-Z0-9_]{6,}$/.test(o.text)));
  const rows: Row[] = [];
  let unreadable = 0;
  for (const [anchor, cells] of segment(items, anchors, 35)) {
    const amountCell = cells.find((c) => c.x > 450 && RU_MONEY_RE.test(c.text));
    const description = joinLines(cells.filter((c) => c.x > 180 && c.x < 450));
    if (!amountCell || !description) {
      unreadable++;
      continue;
    }
    const amount = ruMoney(amountCell.text);
    const { op, details, date } = alfaRow(description, amount, currency);
    rows.push({ bank: 'alfa', account, date: date ?? isoDate(anchor.text), amount, currency, op, details, pending: false });
  }
  const income = valueRightOf(items, 'Поступления', RU_MONEY_RE);
  const spent = valueRightOf(items, 'Расходы', RU_MONEY_RE);
  return finish('alfa', account, rows, checkTotals(rows, currency, income, spent, ['Поступления', 'Расходы']), unreadable);
}

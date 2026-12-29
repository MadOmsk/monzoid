import { createHmac } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { verifyInitData } from '../src/auth.js';
import { handleUpdate, type BotIo, type TgUpdate } from '../src/bot.js';
import { openDb } from '../src/db.js';
import { LOGIN_TTL_MS, SESSION_IDLE_MS } from '../src/sessions.js';
import { ledgerCopy } from '../src/backup.js';
import { paceAlerts } from '../src/domain.js';
import { createImportFromRows } from '../src/imports.js';
import { BATCH_QUIET_MS, reminderAction, takeNotices } from '../src/notify.js';
import { dueLedgers } from '../src/backup.js';
import { backfillPotPrices, backfillRates, ensureRatesOn, freshenMarket, refreshMarket, type MarketSource } from '../src/market.js';
import { interestReminders, nextInterest } from '../src/interest.js';
import { suggestActions, merchantKey } from '../src/statements/classify.js';
import { parseItems, parseStatement, type StatementRow } from '../src/statements/parse.js';
import type { Item } from '../src/statements/common.js';
import { predictTags, type TagSample } from '../src/tagModel.js';

const k = (tenge: number) => tenge * 100;

function setup() {
  const db = openDb(':memory:');
  const app = buildApp({ db, botToken: 'test', devAuth: true, ownerIds: [1], suggestFunds: async () => new Map() });
  const call = async (user: number, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, body?: unknown) => {
    const res = await app.inject({ method, url, headers: { 'x-dev-user': String(user) }, ...(body ? { payload: body as any } : {}) });
    return { status: res.statusCode, body: res.json() };
  };
  return { db, app, call };
}

function shiftYmTest(ym: string, by: number): string {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + by, 1));
  return d.toISOString().slice(0, 7);
}

async function ledger(call: ReturnType<typeof setup>['call']) {
  const { body } = await call(1, 'POST', '/api/ledgers', { name: 'Семья', startYm: '2026-10' });
  const base = `/api/ledgers/${body.id}`;
  const funds = (await call(1, 'GET', `${base}/funds`)).body as { id: number; name: string }[];
  const fund = (name: string) => funds.find((f) => f.name === name)!.id;
  return { base, fund };
}

describe('кеш', () => {
  it('ответы API не кешируются', async () => {
    const { app, call } = setup();
    const { base } = await ledger(call);
    const res = await app.inject({ method: 'GET', url: `${base}/summary?ym=2026-10`, headers: { 'x-dev-user': '1' } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('настройки фонда', () => {
  it('новый фонд сразу с эмодзи, остатком и темпом; занятое название отклоняется', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    const added = await call(1, 'POST', `${base}/funds`, { name: 'Ремонт', emoji: '🛠️', openingBalance: k(500), paceAlert: false });
    expect(added.status).toBe(200);
    const list = (await call(1, 'GET', `${base}/funds`)).body as any[];
    expect(list.find((f) => f.id === added.body.id)).toMatchObject({ name: 'Ремонт', emoji: '🛠️', openingBalance: k(500), paceAlert: 0 });

    const taken = await call(1, 'PATCH', `${base}/funds/${fund('Подарки')}`, { name: 'Ремонт' });
    expect(taken.status).toBe(400);
    expect(taken.body.error).toBe('Такой фонд уже есть.');
    expect((await call(1, 'PATCH', `${base}/funds/${added.body.id}`, { name: 'Ремонт' })).status).toBe(200);
  });
});

describe('темп трат и архив', () => {
  it('после возврата из архива слежение за темпом такое же, как было', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    const [on, off] = [fund('Подарки'), fund('Еда')];
    await call(1, 'PATCH', `${base}/funds/${off}`, { paceAlert: false });
    for (const id of [on, off]) {
      expect((await call(1, 'POST', `${base}/funds/${id}/archive`, { mode: 'keep', targetFundId: null, balanceToFundId: null, assignments: [] })).status).toBe(200);
      expect((await call(1, 'POST', `${base}/funds/${id}/restore`, {})).status).toBe(200);
    }
    const list = (await call(1, 'GET', `${base}/funds`)).body as any[];
    expect(list.find((f) => f.id === on)).toMatchObject({ archived: 0, paceAlert: 1 });
    expect(list.find((f) => f.id === off)).toMatchObject({ archived: 0, paceAlert: 0 });
  });
});

describe('начальный остаток вклада', () => {
  it('меняется в карточке вклада; закрытый первый месяц требует согласия на пересчёт', async () => {
    const { call } = setup();
    const { base } = await ledger(call);
    const pot = (await call(1, 'POST', `${base}/pots`, { name: 'Доллары', currency: 'USD', openingBalance: k(1000), openingUnits: 2 })).body.id;
    const total = async () => (await call(1, 'GET', `${base}/summary?ym=2026-10`)).body.report.potsInvested;
    expect(await total()).toBe(k(1000));

    expect((await call(1, 'PATCH', `${base}/pots/${pot}`, { openingBalance: k(1500), openingUnits: 3 })).status).toBe(200);
    expect(await total()).toBe(k(1500));
    const listed = (await call(1, 'GET', `${base}/pots`)).body.find((p: { id: number }) => p.id === pot);
    expect(listed).toMatchObject({ openingBalance: k(1500), openingUnits: 3, units: 3 });

    expect((await call(1, 'PATCH', `${base}/pots/${pot}`, { openingBalance: -1 })).status).toBe(400);
    expect((await call(1, 'POST', `${base}/months/2026-10/close`)).status).toBe(200);
    expect((await call(1, 'PATCH', `${base}/pots/${pot}`, { openingBalance: k(2000) })).status).toBe(409);
    expect((await call(1, 'PATCH', `${base}/pots/${pot}`, { openingBalance: k(2000), recalc: true })).status).toBe(200);
    expect(await total()).toBe(k(2000));
    // Название меняется как раньше, без пересчёта
    expect((await call(1, 'PATCH', `${base}/pots/${pot}`, { name: 'Баксы' })).status).toBe(200);
  });
});

describe('архивный фонд', () => {
  it('новый расход в архивный фонд не проходит, старую запись в нём можно править', async () => {
    const { call, db } = setup();
    const { base, fund } = await ledger(call);
    const old = (await call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(100), fundId: fund('Подарки') })).body.id;
    // Фонд с остатком в архив уходит через перенос остатка; здесь важен только сам признак архива
    db.prepare('UPDATE funds SET archived = 1 WHERE id = ?').run(fund('Подарки'));
    const added = await call(1, 'POST', `${base}/entries`, { date: '2026-10-06', kind: 'expense', amount: k(50), fundId: fund('Подарки') });
    expect(added.status).toBe(400);
    expect(added.body.error).toContain('в архиве');
    expect((await call(1, 'PUT', `${base}/entries/${old}`, { date: '2026-10-05', kind: 'expense', amount: k(100), fundId: fund('Подарки'), comment: 'цветы' })).status).toBe(200);
    const other = (await call(1, 'POST', `${base}/entries`, { date: '2026-10-07', kind: 'expense', amount: k(10), fundId: fund('Еда') })).body.id;
    expect((await call(1, 'PUT', `${base}/entries/${other}`, { date: '2026-10-07', kind: 'expense', amount: k(10), fundId: fund('Подарки') })).status).toBe(400);
    expect((await call(1, 'POST', `${base}/entries/bulk`, { ids: [other], fundId: fund('Подарки') })).status).toBe(400);
  });
});

describe('фильтры операций', () => {
  it('доходы по источнику как в статистике, расходы по тому, кто платил', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    const anna = (await call(1, 'POST', `${base}/members/virtual`, { name: 'Анна' })).body.userId;
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'income', amount: k(500), tags: ['зп основная'], earnedBy: 1 });
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-06', kind: 'income', amount: k(30), tags: ['кешбек'] });
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-07', kind: 'expense', amount: k(10), fundId: fund('Еда') });
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-08', kind: 'expense', amount: k(20), fundId: fund('Еда'), paidBy: anna });
    const list = async (query: string) => (await call(1, 'GET', `${base}/entries?ym=2026-10&${query}`)).body as { amount: number; source: string | null }[];

    const incomes = await list('kind=income');
    const sources = incomes.map((e) => e.source!);
    expect(sources).toHaveLength(2);
    expect(sources).toContain('Кешбек');
    const salary = sources.find((x) => x.startsWith('ЗП'))!;
    expect(salary).toBeTruthy();
    expect((await list(`kind=income&source=${encodeURIComponent(salary)}`)).map((e) => e.amount)).toEqual([k(500)]);
    expect((await list(`kind=income&source=${encodeURIComponent('Кешбек')}`)).map((e) => e.amount)).toEqual([k(30)]);

    expect((await list('kind=expense&paidBy=base')).map((e) => e.amount)).toEqual([k(10)]);
    expect((await list(`kind=expense&paidBy=${anna}`)).map((e) => e.amount)).toEqual([k(20)]);
  });
});

describe('расчёт месяца', () => {
  it('поиск по операциям: слова в комментарии, фонде и тегах без учёта регистра, число в сумме', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(529_020), fundId: fund('Авто'), comment: 'Ёлочка в Магнуме', tags: ['Озон'] });
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-06', kind: 'expense', amount: k(1_500), fundId: fund('Еда'), comment: 'Хлеб' });
    const found = async (q: string) =>
      (await call(1, 'GET', `${base}/entries?from=2026-09&to=2026-10&q=${encodeURIComponent(q)}`)).body.map((e: any) => e.comment);
    expect(await found('магнум')).toEqual(['Ёлочка в Магнуме']);
    expect(await found('елочка #озон')).toEqual(['Ёлочка в Магнуме']);
    expect(await found('еда')).toEqual(['Хлеб']);
    expect(await found('529 020')).toEqual(['Ёлочка в Магнуме']);
    expect(await found('хлеб озон')).toEqual([]);
  });

  it('свободные средства считаются как доход минус план, а остатки идут в фонды', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    await call(1, 'PUT', `${base}/plans/2026-10`, {
      items: [
        { fundId: fund('Еда'), amount: k(500_000) },
        { fundId: fund('Авто'), amount: k(300_000) },
      ],
    });
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'income', amount: k(1_200_000) });
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-06', kind: 'expense', amount: k(550_000), fundId: fund('Еда') });
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-07', kind: 'expense', amount: k(100_000), fundId: fund('Авто') });
    // Возврат уменьшает факт по фонду
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-08', kind: 'expense', amount: k(-10_000), fundId: fund('Авто') });

    const { report } = (await call(1, 'GET', `${base}/summary?ym=2026-10`)).body;
    expect(report.freeDelta).toBe(k(400_000));
    expect(report.funds.find((f: any) => f.name === 'Еда').delta).toBe(k(-50_000));
    expect(report.funds.find((f: any) => f.name === 'Авто').delta).toBe(k(210_000));
    expect(report.fundsDelta).toBe(k(160_000));
    expect(report.totalAfter).toBe(k(560_000));
  });

  it('лимиты и остатки переходят на следующий месяц, закрытый месяц не меняется', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    await call(1, 'PATCH', `${base}/funds/${fund('Еда')}`, { openingBalance: k(1_000) });
    await call(1, 'PUT', `${base}/plans/2026-10`, { items: [{ fundId: fund('Еда'), amount: k(100) }] });
    // Закрытие ноября закрывает и октябрь, открытие октября открывает и ноябрь
    expect((await call(1, 'POST', `${base}/months/2026-11/close`)).body).toEqual({ ok: true, months: ['2026-10', '2026-11'] });
    expect((await call(1, 'POST', `${base}/months/2026-10/close`)).status).toBe(400);
    expect((await call(1, 'POST', `${base}/months/2026-10/reopen`)).body).toEqual({ ok: true, months: ['2026-10', '2026-11'] });
    expect((await call(1, 'POST', `${base}/months/2026-10/reopen`)).status).toBe(400);
    expect((await call(1, 'POST', `${base}/months/2026-10/close`)).body).toEqual({ ok: true, months: ['2026-10'] });

    const blocked = await call(1, 'POST', `${base}/entries`, { date: '2026-10-09', kind: 'expense', amount: k(1), fundId: fund('Еда') });
    expect(blocked.status).toBe(409);

    const { report } = (await call(1, 'GET', `${base}/summary?ym=2026-11`)).body;
    const food = report.funds.find((f: any) => f.name === 'Еда');
    expect(food.planned).toBe(k(100));
    expect(food.balanceBefore).toBe(k(1_100));
    expect(report.freeBefore).toBe(k(-100));
  });

  it('конверт фонда пополняется только закрытием месяца, перенос виден сразу', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    const food = fund('Еда');
    await call(1, 'PATCH', `${base}/funds/${food}`, { openingBalance: k(1_000) });
    await call(1, 'PUT', `${base}/plans/2026-10`, { items: [{ fundId: food, amount: k(100) }] });
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(300), fundId: food });
    const envelope = async (ym: string, id = food) =>
      (await call(1, 'GET', `${base}/summary?ym=${ym}`)).body.report.funds.find((f: any) => f.id === id).envelope;

    // Ничего не закрыто: стартовый остаток, в том числе через незакрытый прошлый месяц
    expect(await envelope('2026-10')).toBe(k(1_000));
    expect(await envelope('2026-11')).toBe(k(1_000));

    await call(1, 'POST', `${base}/months/2026-10/close`);
    expect(await envelope('2026-10')).toBe(k(800));
    await call(1, 'POST', `${base}/entries`, { date: '2026-11-05', kind: 'expense', amount: k(50), fundId: food });
    expect(await envelope('2026-11')).toBe(k(800));

    expect((await call(1, 'POST', `${base}/transfers`, { date: '2026-11-06', amount: k(200), fromFundId: food, toFundId: fund('Авто') })).status).toBe(200);
    expect(await envelope('2026-11')).toBe(k(600));
    expect(await envelope('2026-11', fund('Авто'))).toBe(k(200));
    expect(await envelope('2026-12')).toBe(k(600));

    await call(1, 'POST', `${base}/months/2026-11/close`);
    expect(await envelope('2026-11')).toBe(k(650));
  });

  it('копилка забирает деньги из свободных, а общий итог не меняется', async () => {
    const { call } = setup();
    const { base } = await ledger(call);
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'income', amount: k(1_000) });
    const pot = (await call(1, 'POST', `${base}/pots`, { name: 'Доллары', currency: 'USD' })).body.id;
    await call(1, 'POST', `${base}/pots/${pot}/moves`, { date: '2026-10-06', amount: k(600), units: 1 });
    const { report } = (await call(1, 'GET', `${base}/summary?ym=2026-10`)).body;
    expect(report.freeAfter).toBe(k(400));
    expect(report.potsAfter).toBe(k(600));
    expect(report.totalAfter).toBe(k(1_000));
  });
});

describe('участники', () => {
  async function withMember(ctx: ReturnType<typeof setup>) {
    const l = await ledger(ctx.call);
    const invite = (await ctx.call(1, 'POST', `${l.base}/invites`)).body;
    expect((await ctx.call(2, 'POST', '/api/invites/accept', { token: invite.token })).status).toBe(200);
    return l;
  }

  it('расходы участника копят долг базы, выплата его гасит', async () => {
    const ctx = setup();
    const { base, fund } = await withMember(ctx);
    await ctx.call(2, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(5_000), fundId: fund('Еда') });
    await ctx.call(2, 'POST', `${base}/entries`, { date: '2026-10-06', kind: 'expense', amount: k(-1_000), fundId: fund('Еда') });
    const owed = async () => (await ctx.call(2, 'GET', `${base}/summary?ym=2026-10`)).body.debts[0].owed;
    expect(await owed()).toBe(k(4_000));
    await ctx.call(1, 'POST', `${base}/settlements`, { userId: 2, date: '2026-10-07', amount: k(4_000) });
    expect(await owed()).toBe(0);
    // Выплата не считается новым расходом
    const { report } = (await ctx.call(1, 'GET', `${base}/summary?ym=2026-10`)).body;
    expect(report.spentTotal).toBe(k(4_000));
    // Возврат остаётся среди расходов, доходов тут нет
    const kinds = async (kind: string) => (await ctx.call(1, 'GET', `${base}/entries?ym=2026-10&kind=${kind}`)).body.map((e: any) => e.amount);
    expect(await kinds('expense')).toEqual([k(-1_000), k(5_000)]);
    expect(await kinds('income')).toEqual([]);
    const stats = (await ctx.call(1, 'GET', `${base}/members/stats`)).body;
    expect(stats.months).toEqual([expect.objectContaining({ ym: '2026-10', userId: 2, credit: 0, spent: k(4_000), paid: k(4_000) })]);
    expect(stats.members.map((m: any) => m.userId)).toEqual([1, 2]);
    expect(stats.byFund).toEqual([expect.objectContaining({ userId: 2, fundName: 'Еда', total: k(4_000), count: 2 })]);

    // Личный фонд выбирается явно, по названию сам не находится; его траты считаются, кто бы ни платил
    const personal = (await ctx.call(1, 'POST', `${base}/funds`, { name: `Личные: ${stats.members[0].name}` })).body.id;
    expect((await ctx.call(1, 'GET', `${base}/members/stats`)).body.members[0].fund).toBeNull();
    await ctx.call(1, 'PATCH', `${base}/funds/${personal}`, { ownerUserId: 1 });
    await ctx.call(1, 'POST', `${base}/entries`, { date: '2026-10-08', kind: 'expense', amount: k(700), fundId: personal });
    const again = (await ctx.call(1, 'GET', `${base}/members/stats`)).body;
    expect(again.members[0].fund).toEqual({ id: personal, name: `Личные: ${stats.members[0].name}` });
    expect(again.months).toEqual(expect.arrayContaining([expect.objectContaining({ ym: '2026-10', userId: 1, fundSpent: k(700) })]));
  });

  it('личные расходы со скрытием видят только владелец и администраторы', async () => {
    const ctx = setup();
    const { base, fund } = await withMember(ctx);
    const own = (await ctx.call(1, 'POST', `${base}/funds`, { name: 'Личные: админ' })).body.id;
    await ctx.call(1, 'PATCH', `${base}/funds/${own}`, { ownerUserId: 1 });
    const theirs = (await ctx.call(1, 'POST', `${base}/funds`, { name: 'Личные: участник' })).body.id;
    await ctx.call(1, 'PATCH', `${base}/funds/${theirs}`, { ownerUserId: 2 });
    await ctx.call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(700), fundId: own, comment: 'подарок', tags: ['секрет'] });
    await ctx.call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(300), fundId: theirs, comment: 'своё' });
    await ctx.call(1, 'POST', `${base}/entries`, { date: '2026-10-06', kind: 'expense', amount: k(100), fundId: fund('Еда'), comment: 'хлеб' });
    const seen = async (user: number) => (await ctx.call(user, 'GET', `${base}/entries?ym=2026-10`)).body.map((e: any) => e.comment).sort();
    const tagged = async (user: number) => (await ctx.call(user, 'GET', `${base}/tags/stats`)).body.rows.length;

    expect(await seen(2)).toEqual(['подарок', 'своё', 'хлеб']);
    expect((await ctx.call(1, 'PATCH', `${base}/members/1`, { hidePersonal: true })).status).toBe(200);
    expect(await seen(2)).toEqual(['своё', 'хлеб']);
    expect(await tagged(2)).toBe(0);
    expect(await tagged(1)).toBe(1);
    // Участник скрывает свои сам, а администратор всё равно видит; менять другое участник не может
    expect((await ctx.call(2, 'PATCH', `${base}/members/2`, { hidePersonal: true })).status).toBe(200);
    expect((await ctx.call(2, 'PATCH', `${base}/members/2`, { name: 'Другое' })).status).toBe(403);
    expect((await ctx.call(2, 'PATCH', `${base}/members/1`, { hidePersonal: false })).status).toBe(403);
    expect(await seen(1)).toEqual(['подарок', 'своё', 'хлеб']);
    expect(await seen(2)).toEqual(['своё', 'хлеб']);
    // Итоги месяца не меняются
    expect((await ctx.call(2, 'GET', `${base}/summary?ym=2026-10`)).body.report.spentTotal).toBe(k(1_100));
  });

  it('выплата запоминает дату расчёта, её можно отметить и без выплаты', async () => {
    const ctx = setup();
    const { base, fund } = await withMember(ctx);
    await ctx.call(2, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(5_000), fundId: fund('Еда') });
    const debt = async () => (await ctx.call(1, 'GET', `${base}/summary?ym=2026-10`)).body.debts.find((d: any) => d.userId === 2);
    expect((await debt()).settledUntil).toBeNull();
    await ctx.call(1, 'POST', `${base}/settlements`, { userId: 2, date: '2026-10-11', amount: k(5_000), settledUntil: '2026-10-11' });
    expect(await debt()).toEqual(expect.objectContaining({ owed: 0, settledUntil: '2026-10-11' }));
    await ctx.call(1, 'PATCH', `${base}/members/2`, { settledUntil: '2026-10-18' });
    expect((await debt()).settledUntil).toBe('2026-10-18');
    expect((await ctx.call(2, 'PATCH', `${base}/members/2`, { settledUntil: '2026-10-25' })).status).toBe(403);
  });

  it('расходы участника с последнего расчёта сходятся с долгом', async () => {
    const ctx = setup();
    const { base, fund } = await withMember(ctx);
    const spend = (date: string, amount: number, comment: string) =>
      ctx.call(2, 'POST', `${base}/entries`, { date, kind: 'expense', amount: k(amount), fundId: fund('Еда'), comment });
    const unsettled = async (user = 1) => (await ctx.call(user, 'GET', `${base}/members/2/unsettled`)).body;
    await spend('2026-10-05', 5_000, 'до расчёта');
    expect(await unsettled()).toMatchObject({ since: null, spent: k(5_000), earlier: 0 });

    // Выплатили не всё: 1000 осталось с прошлого раза. День расчёта входит в расчёт
    await ctx.call(1, 'POST', `${base}/settlements`, { userId: 2, date: '2026-10-11', amount: k(4_000), settledUntil: '2026-10-11' });
    await spend('2026-10-12', 700, 'хлеб');
    await spend('2026-10-13', 300, 'молоко');
    await spend('2026-10-14', -100, 'возврат');
    const { body: removed } = await spend('2026-10-14', 50, 'лишнее');
    await ctx.call(2, 'DELETE', `${base}/entries/${removed.id}`);
    await ctx.call(1, 'POST', `${base}/entries`, { date: '2026-10-13', kind: 'expense', amount: k(900), fundId: fund('Еда'), comment: 'общие' });
    await ctx.call(1, 'POST', `${base}/settlements`, { userId: 2, date: '2026-10-14', amount: k(200) });
    const result = await unsettled();
    expect(result.entries.map((e: any) => e.note)).toEqual(['возврат', 'молоко', 'хлеб']);
    expect(result).toMatchObject({ since: '2026-10-11', spent: k(900), paid: k(200), earlier: k(1_000), owed: k(1_700) });

    // Участник видит только свои
    expect((await unsettled(2)).spent).toBe(k(900));
    expect((await ctx.call(2, 'GET', `${base}/members/1/unsettled`)).status).toBe(403);
    expect((await ctx.call(1, 'GET', `${base}/members/99/unsettled`)).status).toBe(404);
  });

  it('уведомления: выплата сразу, операции пакетом после тишины, можно отключить', async () => {
    const ctx = setup();
    const { base, fund } = await withMember(ctx);
    const t0 = Date.now();
    // Участник внёс две операции: администратору придёт одно сообщение, но только после 10 минут тишины
    await ctx.call(2, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(1_000), fundId: fund('Еда') });
    await ctx.call(2, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(500), fundId: fund('Еда') });
    expect(takeNotices(ctx.db, t0 + 60_000)).toEqual([]);
    const batch = takeNotices(ctx.db, Date.now() + BATCH_QUIET_MS);
    expect(batch).toEqual([{ chatId: 1, ledgerId: 1, screen: 'entries', text: expect.stringContaining('2 новые операции, расходы 1 500 ₸') }]);
    expect(takeNotices(ctx.db, Date.now() + BATCH_QUIET_MS)).toEqual([]);

    // Администратор внёс за участника: придёт участнику; свой расход никому не приходит
    await ctx.call(1, 'POST', `${base}/entries`, { date: '2026-10-06', kind: 'expense', amount: k(300), fundId: fund('Еда'), paidBy: 2 });
    await ctx.call(1, 'POST', `${base}/entries`, { date: '2026-10-06', kind: 'expense', amount: k(200), fundId: fund('Еда') });
    expect(takeNotices(ctx.db, Date.now() + BATCH_QUIET_MS)).toEqual([{ chatId: 2, ledgerId: 1, screen: 'entries', text: expect.stringContaining('1 новая операция') }]);

    // Выплата приходит сразу и говорит, сколько осталось
    await ctx.call(1, 'POST', `${base}/settlements`, { userId: 2, date: '2026-10-07', amount: k(1_800) });
    expect(takeNotices(ctx.db)).toEqual([{ chatId: 2, ledgerId: 1, screen: 'settle', text: expect.stringContaining('Долг закрыт') }]);

    // Выключенные уведомления не копятся
    await ctx.call(2, 'PATCH', '/api/me', { notify: false });
    expect((await ctx.call(2, 'GET', '/api/me')).body.user.notify).toBe(false);
    await ctx.call(1, 'POST', `${base}/settlements`, { userId: 2, date: '2026-10-08', amount: k(100) });
    expect(takeNotices(ctx.db, Date.now() + BATCH_QUIET_MS)).toEqual([]);
  });

  it('уведомления по одной базе: выключаются только у себя и только в этой базе, включая напоминания', async () => {
    const ctx = setup();
    const { base, fund } = await withMember(ctx);
    // Чужие уведомления по базе не выключить, даже администратору
    expect((await ctx.call(1, 'PATCH', `${base}/members/2`, { notify: false })).status).toBe(403);
    expect((await ctx.call(2, 'PATCH', `${base}/members/2`, { notify: false })).status).toBe(200);
    expect((await ctx.call(2, 'GET', `${base}/members`)).body.find((m: { userId: number }) => m.userId === 2).notify).toBe(0);
    // Общие уведомления включены, но по этой базе участнику ничего не приходит
    expect((await ctx.call(2, 'GET', '/api/me')).body.user.notify).toBe(true);
    await ctx.call(1, 'POST', `${base}/entries`, { date: '2026-10-06', kind: 'expense', amount: k(300), fundId: fund('Еда'), paidBy: 2 });
    await ctx.call(1, 'POST', `${base}/settlements`, { userId: 2, date: '2026-10-07', amount: k(100) });
    expect(takeNotices(ctx.db, Date.now() + BATCH_QUIET_MS)).toEqual([]);
    // Напоминание в этой базе тоже молчит, но срок отмечается
    const soon = Date.now() + 1_000;
    await ctx.call(2, 'POST', `${base}/reminders`, { comment: 'Вода', dueDate: '2026-10-25', remindAt: soon });
    expect(takeNotices(ctx.db, soon)).toEqual([]);
    // Администратору по-прежнему приходит
    await ctx.call(2, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(1_000), fundId: fund('Еда') });
    expect(takeNotices(ctx.db, Date.now() + BATCH_QUIET_MS)).toEqual([{ chatId: 1, ledgerId: 1, screen: 'entries', text: expect.stringContaining('1 новая операция') }]);
    // Включил обратно: снова приходит
    await ctx.call(2, 'PATCH', `${base}/members/2`, { notify: true });
    await ctx.call(1, 'POST', `${base}/entries`, { date: '2026-10-06', kind: 'expense', amount: k(200), fundId: fund('Еда'), paidBy: 2 });
    expect(takeNotices(ctx.db, Date.now() + BATCH_QUIET_MS)).toEqual([{ chatId: 2, ledgerId: 1, screen: 'entries', text: expect.stringContaining('1 новая операция') }]);
  });

  it('выход из базы: всегда можно, профиль остаётся без аккаунта, при возвращении человек цепляется к нему', async () => {
    const ctx = setup();
    const { base, fund } = await withMember(ctx);
    // Участник потратил свои: база ему должна; выйти всё равно можно, предупреждение показывает долг
    const paid = (await ctx.call(1, 'POST', `${base}/entries`, { date: '2026-10-06', kind: 'expense', amount: k(300), fundId: fund('Еда'), paidBy: 2 })).body.id;
    expect((await ctx.call(2, 'GET', `${base}/leave`)).body).toEqual({ owed: k(300), heir: null, blocked: null });
    const soon = Date.now() + 1_000;
    await ctx.call(2, 'POST', `${base}/reminders`, { comment: 'Вода', dueDate: '2026-10-25', remindAt: soon });
    const virtualId = (await ctx.call(2, 'POST', `${base}/leave`)).body.virtualId;
    expect(virtualId).toBeLessThan(0);
    // Базы у человека больше нет, напоминание снято
    expect((await ctx.call(2, 'GET', '/api/me')).body.ledgers).toEqual([]);
    expect((await ctx.call(2, 'GET', `${base}/entries?ym=2026-10`)).status).toBe(403);
    expect(takeNotices(ctx.db, soon)).toEqual([]);
    // У администратора профиль на месте, без аккаунта, с той же операцией и долгом
    const members = (await ctx.call(1, 'GET', `${base}/members`)).body;
    expect(members.find((m: { userId: number }) => m.userId === virtualId)).toMatchObject({ account: null, role: 'member' });
    const entry = (await ctx.call(1, 'GET', `${base}/entries?ym=2026-10`)).body.find((e: { id: number }) => e.id === paid);
    expect(entry.paidBy).toBe(virtualId);
    // Администратор ведёт профиль вручную: выплата гасит долг
    expect((await ctx.call(1, 'POST', `${base}/settlements`, { userId: virtualId, date: '2026-10-07', amount: k(100) })).status).toBe(200);
    // Человек снова входит по обычному приглашению: возвращается в тот же профиль со всей историей
    const invite = (await ctx.call(1, 'POST', `${base}/invites`)).body;
    expect((await ctx.call(2, 'POST', '/api/invites/accept', { token: invite.token })).status).toBe(200);
    const after = (await ctx.call(1, 'GET', `${base}/members`)).body.map((m: { userId: number }) => m.userId).sort();
    expect(after).toEqual([1, 2]);
    expect((await ctx.call(2, 'GET', `${base}/leave`)).body.owed).toBe(k(200));
    expect((await ctx.call(1, 'GET', `${base}/entries?ym=2026-10`)).body.find((e: { id: number }) => e.id === paid).paidBy).toBe(2);
  });

  it('выход единственного администратора: права переходят другому человеку, а последнему выйти нельзя', async () => {
    const ctx = setup();
    const { base } = await withMember(ctx);
    expect((await ctx.call(1, 'GET', `${base}/leave`)).body).toMatchObject({ heir: { userId: 2 }, blocked: null });
    expect((await ctx.call(1, 'POST', `${base}/leave`)).status).toBe(200);
    expect((await ctx.call(2, 'GET', `${base}/members`)).body.find((m: { userId: number }) => m.userId === 2).role).toBe('admin');
    // Остался один человек с аккаунтом: он выйти не может, иначе в базу никто не попадёт
    const last = (await ctx.call(2, 'POST', `${base}/leave`));
    expect(last.status).toBe(400);
    expect(last.body.error).toContain('последний участник');
  });

  it('заблокированная база не шлёт напоминаний и копий, после разблокировки напоминание приходит', async () => {
    const ctx = setup();
    const { base, fund } = await withMember(ctx);
    const soon = Date.now() + 3_600_000;
    const id = (await ctx.call(1, 'POST', `${base}/reminders`, { comment: 'КАСКО', amount: k(48_000), fundId: fund('Еда'), dueDate: '2026-10-20', remindAt: soon })).body.id;
    ctx.db.prepare('UPDATE ledgers SET backup_enabled = 1, backup_last_sent_at = ? WHERE id = 1').run(new Date(0).toISOString());
    expect(dueLedgers(ctx.db)).toEqual([1]);
    expect((await ctx.call(1, 'PATCH', base, { locked: true })).status).toBe(200);
    expect(takeNotices(ctx.db, soon)).toEqual([]);
    expect(dueLedgers(ctx.db)).toEqual([]);
    expect((await ctx.call(1, 'PATCH', base, { locked: false })).status).toBe(200);
    expect(takeNotices(ctx.db, soon)).toEqual([expect.objectContaining({ chatId: 1, reminderId: id })]);
  });

  it('платёж по расписанию: напоминание в срок, перенос, подтверждение операцией, удаление', async () => {
    const ctx = setup();
    const { base, fund } = await withMember(ctx);
    const soon = Date.now() + 3_600_000;
    const id = (await ctx.call(1, 'POST', `${base}/reminders`, { comment: 'Садик', amount: k(48_000), fundId: fund('Еда'), dueDate: '2026-10-20', remindAt: soon })).body.id;
    // Чужие платежи не видны и не правятся
    expect((await ctx.call(2, 'GET', `${base}/reminders`)).body).toEqual([]);
    expect((await ctx.call(2, 'DELETE', `${base}/reminders/${id}`)).status).toBe(200);
    expect((await ctx.call(1, 'GET', `${base}/reminders`)).body).toHaveLength(1);

    // До срока напоминания нет, в срок приходит одно и платёж ждёт подтверждения
    expect(takeNotices(ctx.db, soon - 1)).toEqual([]);
    expect(takeNotices(ctx.db, soon)).toEqual([{ chatId: 1, ledgerId: 1, screen: 'entries', reminderId: id, repeating: false, text: expect.stringContaining('Садик, 48 000 ₸, оплатить 20.10') }]);
    expect(takeNotices(ctx.db, soon + 1)).toEqual([]);
    expect((await ctx.call(1, 'GET', `${base}/reminders`)).body[0].status).toBe('due');

    // Перенос снова ставит напоминание в очередь
    const later = soon + 86_400_000;
    await ctx.call(1, 'PUT', `${base}/reminders/${id}`, { comment: 'Садик', amount: k(48_000), fundId: fund('Еда'), dueDate: '2026-10-21', remindAt: later });
    expect((await ctx.call(1, 'GET', `${base}/reminders`)).body[0]).toEqual(expect.objectContaining({ status: 'scheduled', dueDate: '2026-10-21' }));

    // До подтверждения в учёте ничего нет; подтверждение создаёт операцию и убирает платёж
    expect((await ctx.call(1, 'GET', `${base}/summary?ym=2026-10`)).body.report.spentTotal).toBe(0);
    await ctx.call(1, 'POST', `${base}/entries`, { date: '2026-10-21', kind: 'expense', amount: k(47_000), fundId: fund('Еда'), comment: 'Садик', reminderId: id });
    expect((await ctx.call(1, 'GET', `${base}/summary?ym=2026-10`)).body.report.spentTotal).toBe(k(47_000));
    expect((await ctx.call(1, 'GET', `${base}/reminders`)).body).toEqual([]);
    expect((await ctx.call(1, 'POST', `${base}/entries`, { date: '2026-10-21', kind: 'expense', amount: k(1), fundId: fund('Еда'), reminderId: id })).status).toBe(409);
    expect(takeNotices(ctx.db, later + 1)).toEqual([]);

    // Кнопки под напоминанием: перенос на час и удаление, чужой платёж не трогают
    const tap = async (user: number, data: string) => {
      const edited: string[] = [];
      const io: BotIo = { send: async () => {}, edit: async (_c, _m, text) => void edited.push(text), answer: async () => {}, download: async () => new Uint8Array() };
      await handleUpdate(ctx.db, io, { update_id: 1, callback_query: { id: 'c', from: { id: user }, data, message: { message_id: 5, chat: { id: user, type: 'private' }, text: 'Напоминание' } } });
      return edited[0];
    };
    const snoozed = (await ctx.call(1, 'POST', `${base}/reminders`, { comment: 'Вода', dueDate: '2026-10-25', remindAt: soon })).body.id;
    expect(await tap(2, `r:x:${snoozed}`)).toContain('уже подтверждён или удалён');
    expect(await tap(1, `r:h:${snoozed}`)).toContain('Напомню');
    expect((await ctx.call(1, 'GET', `${base}/reminders`)).body[0].remindAt).toBeGreaterThan(Date.now() + 3_500_000);
    expect(await tap(1, `r:x:${snoozed}`)).toContain('Платёж удалён');
    expect((await ctx.call(1, 'GET', `${base}/reminders`)).body).toEqual([]);

    // Удалённый платёж не напоминает
    const other = (await ctx.call(1, 'POST', `${base}/reminders`, { comment: 'Интернет', dueDate: '2026-10-25', remindAt: soon })).body.id;
    await ctx.call(1, 'DELETE', `${base}/reminders/${other}`);
    expect((await ctx.call(1, 'GET', `${base}/reminders`)).body).toEqual([]);
    expect(takeNotices(ctx.db, later)).toEqual([]);
  });

  it('оплачено ранее: платёж закрывается внесённой операцией, подходящие первыми, другая сумма требует согласия', async () => {
    const ctx = setup();
    const { base, fund } = await withMember(ctx);
    const list = async () => (await ctx.call(1, 'GET', `${base}/reminders`)).body;
    const spend = async (date: string, amount: number, fundName: string, comment: string) =>
      (await ctx.call(1, 'POST', `${base}/entries`, { date, kind: 'expense', amount: k(amount), fundId: fund(fundName), comment })).body.id as number;
    const old = await spend('2026-10-20', 48_000, 'Садик', 'Садик');
    const other = await spend('2026-11-24', 5_000, 'Еда', 'Магазин');
    const near = await spend('2026-11-15', 47_000, 'Садик', 'оплата садика');
    const exact = await spend('2026-11-12', 48_000, 'Садик', 'Садик');
    await ctx.call(1, 'POST', `${base}/entries`, { date: '2026-11-20', kind: 'income', amount: k(48_000), comment: 'Садик' });
    const id = (await ctx.call(1, 'POST', `${base}/reminders`, { comment: 'Садик', amount: k(48_000), fundId: fund('Садик'), dueDate: '2026-11-25', remindAt: Date.parse('2026-11-24T04:00:00Z'), repeat: 'month' })).body.id;

    const candidates = async (rid: number, q = '') => (await ctx.call(1, 'GET', `${base}/reminders/${rid}/candidates${q}`)).body as { id: number; amountMatch: boolean }[];
    expect((await candidates(id)).map((e) => [e.id, e.amountMatch])).toEqual([[exact, true], [near, false], [other, false]]);
    // Старше месяца не предлагается, но находится поиском
    expect((await candidates(id, `?q=${encodeURIComponent('садик')}`)).map((e) => e.id)).toEqual([exact, near, old]);
    expect((await candidates(id, '?q=5000')).map((e) => e.id)).toEqual([other]);
    // Чужой платёж не виден
    expect((await ctx.call(2, 'GET', `${base}/reminders/${id}/candidates`)).status).toBe(404);
    expect((await ctx.call(2, 'POST', `${base}/reminders/${id}/paid`, { entryId: exact })).status).toBe(404);

    // Совпавшая сумма отмечается сразу: новой операции нет, следующий раз по расписанию
    const before = (await ctx.call(1, 'GET', `${base}/entries?ym=2026-11`)).body.length;
    expect((await ctx.call(1, 'POST', `${base}/reminders/${id}/paid`, { entryId: exact })).status).toBe(200);
    expect((await ctx.call(1, 'GET', `${base}/entries?ym=2026-11`)).body).toHaveLength(before);
    const [next] = await list();
    expect(await list()).toHaveLength(1);
    expect(next).toMatchObject({ dueDate: '2026-12-25', amount: k(48_000), repeat: 'month' });
    expect((await ctx.call(1, 'POST', `${base}/reminders/${id}/paid`, { entryId: near, amountConfirmed: true })).status).toBe(404);

    // Одна операция закрывает один платёж; другая сумма только с согласия
    expect((await candidates(next.id)).map((e) => e.id)).not.toContain(exact);
    expect((await ctx.call(1, 'POST', `${base}/reminders/${next.id}/paid`, { entryId: exact })).status).toBe(404);
    expect((await ctx.call(1, 'POST', `${base}/reminders/${next.id}/paid`, { entryId: near })).status).toBe(409);
    expect((await list())[0].id).toBe(next.id);
    expect((await ctx.call(1, 'POST', `${base}/reminders/${next.id}/paid`, { entryId: near, amountConfirmed: true })).status).toBe(200);
    expect((await list())[0].dueDate).toBe('2027-01-25');

    // Разовый платёж без суммы: сравнивать не с чем, вопроса нет, напоминаний больше нет
    const once = (await ctx.call(1, 'POST', `${base}/reminders`, { comment: 'Магазин', dueDate: '2026-11-26', remindAt: Date.parse('2026-11-26T04:00:00Z') })).body.id;
    expect((await candidates(once))[0]).toMatchObject({ id: other, amountMatch: true });
    expect((await ctx.call(1, 'POST', `${base}/reminders/${once}/paid`, { entryId: other })).status).toBe(200);
    expect(await list()).toHaveLength(1);
  });

  it('оплачено ранее в Telegram: операция выбирается кнопками, другая сумма переспрашивается', async () => {
    const ctx = setup();
    const { base, fund } = await withMember(ctx);
    const spend = async (date: string, amount: number, fundName: string, comment: string) =>
      (await ctx.call(1, 'POST', `${base}/entries`, { date, kind: 'expense', amount: k(amount), fundId: fund(fundName), comment })).body.id as number;
    const exact = await spend('2026-11-12', 48_000, 'Садик', 'Садик');
    const near = await spend('2026-11-15', 47_000, 'Садик', 'Садик и обед');
    await spend('2026-10-05', 48_000, 'Садик', 'Садик старый');
    const plan = { comment: 'Садик', amount: k(48_000), fundId: fund('Садик'), dueDate: '2026-11-25', remindAt: Date.parse('2026-11-24T04:00:00Z'), repeat: 'month' };
    const id = (await ctx.call(1, 'POST', `${base}/reminders`, plan)).body.id;
    const list = async () => (await ctx.call(1, 'GET', `${base}/reminders`)).body;

    // Сообщение живёт как в Telegram: каждое нажатие меняет текст и кнопки
    let text = 'Напоминание «Семья»: Садик';
    let buttons: { text: string; callback_data?: string; url?: string }[] = [];
    const io: BotIo = { send: async () => {}, edit: async (_c, _m, t, kb) => { text = t; buttons = (kb?.inline_keyboard.flat() ?? []) as typeof buttons; }, answer: async () => {}, download: async () => new Uint8Array(), botUsername: 'monzoid_bot' };
    const tap = (user: number, data: string) => handleUpdate(ctx.db, io, { update_id: 1, callback_query: { id: 'c', from: { id: user }, data, message: { message_id: 5, chat: { id: user, type: 'private' }, text } } });
    const datas = () => buttons.map((b) => b.callback_data ?? b.url);

    await tap(1, `r:p:${id}`);
    expect(datas()).toEqual([`r:e:${id}:${exact}`, `r:e:${id}:${near}`, 'https://t.me/monzoid_bot?startapp=go_entries_1', `r:b:${id}`]);
    expect(buttons[0].text).toBe('12.11 · 48 000 ₸ · Садик');
    await tap(1, `r:b:${id}`);
    expect(text).toBe('Напоминание «Семья»: Садик');
    expect(datas()).toEqual(expect.arrayContaining([`r:p:${id}`, `r:h:${id}`, `r:s:${id}`, `r:x:${id}`]));

    // Другая сумма: сначала вопрос, отмечается только после согласия
    await tap(1, `r:e:${id}:${near}`);
    expect(text).toContain('платёж 48 000 ₸, операция 47 000 ₸');
    expect((await list())[0].id).toBe(id);
    expect(datas()).toEqual([`r:y:${id}:${near}`, `r:p:${id}`]);
    await tap(1, `r:y:${id}:${near}`);
    expect(text).toContain('Оплачено ранее: 15.11');
    expect(text).not.toContain('Суммы не совпадают');
    expect(buttons).toEqual([]);
    const [next] = await list();
    expect(next.dueDate).toBe('2026-12-25');

    // Повторное нажатие и чужой человек ничего не меняют; занятая операция второй платёж не закрывает
    await tap(1, `r:e:${id}:${exact}`);
    expect(text).toContain('уже подтверждён или удалён');
    await tap(2, `r:e:${next.id}:${exact}`);
    expect(text).toContain('уже подтверждён или удалён');
    await tap(1, `r:y:${next.id}:${near}`);
    expect(text).toContain('уже закрыла другой платёж');
    // В заблокированной базе отметить нельзя
    await ctx.call(1, 'PATCH', base, { locked: true });
    await tap(1, `r:e:${next.id}:${exact}`);
    expect(text).toContain('заблокирован');
    await ctx.call(1, 'PATCH', base, { locked: false });
    expect((await list())[0].id).toBe(next.id);
    // Совпавшая сумма отмечается сразу
    await tap(1, `r:e:${next.id}:${exact}`);
    expect((await list())[0].dueDate).toBe('2027-01-25');
  });

  it('оплачено ранее: платёж в валюте совпадает с расходом, проданным из его вклада', async () => {
    const ctx = setup();
    const { base, fund } = await withMember(ctx);
    const rub = (await ctx.call(1, 'POST', `${base}/pots`, { name: 'Рубли', currency: 'RUB', openingBalance: k(300_000), openingUnits: 50_000 })).body.id;
    const id = (await ctx.call(1, 'POST', `${base}/reminders`, { comment: 'Учёба', dueDate: '2026-11-25', remindAt: Date.parse('2026-11-24T04:00:00Z'), potId: rub, units: 20_000 })).body.id;
    const body = { date: '2026-11-10', kind: 'expense', amount: k(120_000), fundId: fund('Учёба'), comment: 'Учёба' };
    const plain = (await ctx.call(1, 'POST', `${base}/entries`, { ...body, date: '2026-11-11', amount: k(110_000) })).body.id;
    const sold = (await ctx.call(1, 'POST', `${base}/entries`, { ...body, sellFrom: { potId: rub, units: 20_000 } })).body.id;
    const rows = (await ctx.call(1, 'GET', `${base}/reminders/${id}/candidates`)).body;
    expect(rows.map((e: { id: number; amountMatch: boolean }) => [e.id, e.amountMatch])).toEqual([[sold, true], [plain, false]]);
    expect((await ctx.call(1, 'POST', `${base}/reminders/${id}/paid`, { entryId: sold })).status).toBe(200);
    expect((await ctx.call(1, 'GET', `${base}/reminders`)).body).toEqual([]);
  });

  it('досрочная оплата: платёж, напоминание о котором ещё не пришло, подтверждается раньше; следующий раз по расписанию', async () => {
    const ctx = setup();
    const { base, fund } = await withMember(ctx);
    const list = async () => (await ctx.call(1, 'GET', `${base}/reminders`)).body;
    const remindAt = Date.parse('2026-10-24T04:00:00Z');
    const id = (await ctx.call(1, 'POST', `${base}/reminders`, { comment: 'Садик', amount: k(48_000), fundId: fund('Еда'), dueDate: '2026-10-25', remindAt, repeat: 'month' })).body.id;
    expect((await list())[0].status).toBe('scheduled');
    // Оплачен 10-го, за две недели до срока: операция этим днём, следующий раз 25 ноября
    expect((await ctx.call(1, 'POST', `${base}/entries`, { date: '2026-10-10', kind: 'expense', amount: k(48_000), fundId: fund('Еда'), comment: 'Садик', reminderId: id })).status).toBe(200);
    const [next] = await list();
    expect(next).toEqual(expect.objectContaining({ dueDate: '2026-11-25', remindAt: Date.parse('2026-11-24T04:00:00Z'), status: 'scheduled' }));
    expect(next.id).not.toBe(id);
    expect(takeNotices(ctx.db, remindAt + 1)).toEqual([]);
  });

  it('повторяющийся платёж: следующий раз после подтверждения и пропуска, по плановой дате и с тем же временем', async () => {
    const ctx = setup();
    const { base, fund } = await withMember(ctx);
    const list = async () => (await ctx.call(1, 'GET', `${base}/reminders`)).body;
    // 31-е: в ноябре 30-е, в декабре снова 31-е; напоминание за сутки в 10:00 UTC
    const remindAt = Date.parse('2026-10-30T10:00:00Z');
    const id = (await ctx.call(1, 'POST', `${base}/reminders`, { comment: 'Садик', amount: k(48_000), fundId: fund('Еда'), dueDate: '2026-10-31', remindAt, repeat: 'month' })).body.id;
    // Перенос этого раза кнопкой бота не сдвигает следующий
    reminderAction(ctx.db, 1, id, 'd', remindAt);
    await ctx.call(1, 'POST', `${base}/entries`, { date: '2026-10-31', kind: 'expense', amount: k(48_000), fundId: fund('Еда'), reminderId: id });
    const [nov] = await list();
    expect(nov).toEqual(expect.objectContaining({ dueDate: '2026-11-30', remindAt: Date.parse('2026-11-29T10:00:00Z'), repeat: 'month', status: 'scheduled', amount: k(48_000) }));
    // Пропуск ставит следующий раз, удаление снимает серию
    expect((await ctx.call(1, 'POST', `${base}/reminders/${nov.id}/skip`, {})).status).toBe(200);
    const [dec] = await list();
    expect(dec.dueDate).toBe('2026-12-31');
    expect(reminderAction(ctx.db, 1, dec.id, 's')).toContain('пропущено');
    const [jan] = await list();
    expect(jan.dueDate).toBe('2027-01-31');
    await ctx.call(1, 'DELETE', `${base}/reminders/${jan.id}`);
    expect(await list()).toEqual([]);

    // Еженедельный и разовый
    const week = (await ctx.call(1, 'POST', `${base}/reminders`, { comment: 'Уборка', dueDate: '2026-10-05', remindAt: Date.parse('2026-10-05T04:00:00Z'), repeat: 'week' })).body.id;
    await ctx.call(1, 'POST', `${base}/reminders/${week}/skip`, {});
    expect((await list())[0].dueDate).toBe('2026-10-12');
    const once = (await ctx.call(1, 'POST', `${base}/reminders`, { comment: 'Разово', dueDate: '2026-10-07', remindAt })).body.id;
    await ctx.call(1, 'POST', `${base}/reminders/${once}/skip`, {});
    expect((await list()).map((r: any) => r.comment)).toEqual(['Уборка']);
  });

  it('перенос одного раза повторяющегося платежа: следующий раз по расписанию и в прежнее время', async () => {
    const ctx = setup();
    const { base, fund } = await withMember(ctx);
    const list = async () => (await ctx.call(1, 'GET', `${base}/reminders`)).body;
    const remindAt = Date.parse('2026-10-24T04:00:00Z');
    const id = (await ctx.call(1, 'POST', `${base}/reminders`, { comment: 'Садик', amount: k(48_000), fundId: fund('Еда'), dueDate: '2026-10-25', dueTime: '10:00', remindAt, repeat: 'month' })).body.id;
    // Этот раз на 28-е в 18:00, напоминание 28-го утром
    const moved = Date.parse('2026-10-28T03:00:00Z');
    expect((await ctx.call(1, 'POST', `${base}/reminders/${id}/move`, { dueDate: '2026-10-28', dueTime: '18:00', remindAt: moved })).status).toBe(200);
    expect((await list())[0]).toEqual(expect.objectContaining({ id, dueDate: '2026-10-28', dueTime: '18:00', remindAt: moved, repeat: 'month', amount: k(48_000) }));
    // Чужой платёж не переносится
    expect((await ctx.call(2, 'POST', `${base}/reminders/${id}/move`, { dueDate: '2026-10-29', dueTime: null, remindAt: moved })).status).toBe(404);
    // Второй перенос не теряет время серии
    await ctx.call(1, 'POST', `${base}/reminders/${id}/move`, { dueDate: '2026-10-29', dueTime: '19:00', remindAt: moved });
    await ctx.call(1, 'POST', `${base}/reminders/${id}/skip`, {});
    const [nov] = await list();
    expect(nov).toEqual(expect.objectContaining({ dueDate: '2026-11-25', dueTime: '10:00', remindAt: Date.parse('2026-11-24T04:00:00Z'), repeat: 'month' }));
  });

  it('операции за конкретный день', async () => {
    const ctx = setup();
    const { base, fund } = await withMember(ctx);
    await ctx.call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(100), fundId: fund('Еда') });
    await ctx.call(1, 'POST', `${base}/entries`, { date: '2026-10-06', kind: 'expense', amount: k(200), fundId: fund('Еда') });
    const day = (await ctx.call(1, 'GET', `${base}/entries?from=2026-10&to=2026-10&day=2026-10-06`)).body;
    expect(day.map((e: any) => e.amount)).toEqual([k(200)]);
  });

  it('платёж в валюте: сумма в валюте вклада, следующий раз сохраняет вклад, напоминание с суммой в валюте', async () => {
    const ctx = setup();
    const { base, fund } = await withMember(ctx);
    const rub = (await ctx.call(1, 'POST', `${base}/pots`, { name: 'Рубли', kind: 'currency', currency: 'RUB', openingBalance: k(54_000), openingUnits: 10_000 })).body.id;
    const remindAt = Date.parse('2026-10-08T10:00:00Z');
    const body = { comment: 'Учёба', fundId: fund('Еда'), dueDate: '2026-10-09', remindAt, repeat: 'month' };
    // Без суммы в валюте и из чужого вклада нельзя; сумма в основной валюте при этом не хранится
    expect((await ctx.call(1, 'POST', `${base}/reminders`, { ...body, potId: 999, units: 20_000 })).status).toBe(404);
    const id = (await ctx.call(1, 'POST', `${base}/reminders`, { ...body, amount: k(1), potId: rub, units: 20_000 })).body.id;
    const list = async () => (await ctx.call(1, 'GET', `${base}/reminders`)).body;
    expect((await list())[0]).toMatchObject({ amount: null, potId: rub, units: 20_000, potName: 'Рубли', currency: 'RUB' });
    expect(takeNotices(ctx.db, remindAt + 1).find((n) => n.reminderId === id)?.text).toContain('20 000');
    await ctx.call(1, 'POST', `${base}/reminders/${id}/skip`, {});
    expect((await list())[0]).toMatchObject({ dueDate: '2026-11-09', potId: rub, units: 20_000 });
  });

  it('оформление: дневная и ночная схемы и режим, чужие названия не принимаются', async () => {
    const ctx = setup();
    await withMember(ctx);
    const look = async () => (await ctx.call(2, 'GET', '/api/me')).body.user;
    expect(await look()).toEqual(expect.objectContaining({ theme: 'sky', themeNight: 'midnight', themeMode: 'telegram' }));
    await ctx.call(2, 'PATCH', '/api/me', { theme: 'sky', themeNight: 'aurora', themeMode: 'night', design: 'soft' });
    expect(await look()).toEqual(expect.objectContaining({ theme: 'sky', themeNight: 'aurora', themeMode: 'night', design: 'soft' }));
    expect((await ctx.call(2, 'PATCH', '/api/me', { themeMode: 'evening' })).status).toBe(400);
    await ctx.call(2, 'PATCH', '/api/me', { themeMode: 'telegram' });
    expect((await look()).themeMode).toBe('telegram');
    expect((await ctx.call(2, 'PATCH', '/api/me', { themeNight: 'neon' })).status).toBe(400);
  });

  it('участник не может менять чужое и настройки, посторонний не видит базу', async () => {
    const ctx = setup();
    const { base, fund } = await withMember(ctx);
    const adminEntry = (await ctx.call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(100), fundId: fund('Еда') })).body.id;
    expect((await ctx.call(2, 'DELETE', `${base}/entries/${adminEntry}`)).status).toBe(403);
    expect((await ctx.call(2, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'income', amount: k(100) })).status).toBe(403);
    expect((await ctx.call(2, 'PUT', `${base}/plans/2026-10`, { items: [] })).status).toBe(403);
    expect((await ctx.call(2, 'POST', `${base}/months/2026-10/close`)).status).toBe(403);
    expect((await ctx.call(3, 'GET', `${base}/summary?ym=2026-10`)).status).toBe(403);
  });
});

describe('основная валюта и копилки', () => {
  const market = (over: Partial<MarketSource> = {}): MarketSource => ({
    rates: async () => ({ date: '2026-11-02', perUsd: { USD: 1, KZT: 500, EUR: 0.9 } }),
    quote: async (ticker) => (ticker === 'AAPL' ? { price: 200, currency: 'USD' } : null),
    ratesOn: async () => ({}),
    history: async () => null,
    daily: async () => null,
    ...over,
  });

  function start(source = market()) {
    const db = openDb(':memory:');
    const app = buildApp({ db, botToken: 'test', devAuth: true, ownerIds: [1], suggestFunds: async () => new Map(), market: source });
    const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, body?: unknown) => {
      const res = await app.inject({ method, url, headers: { 'x-dev-user': '1' }, ...(body ? { payload: body as any } : {}) });
      return { status: res.statusCode, body: res.json() };
    };
    return { db, app, call };
  }

  it('оценивает валюту и акции по курсу, а учёт считает по вложенному', async () => {
    const { db, call } = start();
    await refreshMarket(db, market(), '2026-11-02');
    const base = `/api/ledgers/${(await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2026-10' })).body.id}`;
    const usd = (await call('POST', `${base}/pots`, { name: 'Доллары', kind: 'currency', currency: 'USD' })).body.id;
    await call('POST', `${base}/pots/${usd}/moves`, { date: '2026-10-06', amount: k(45000), units: 100 });
    expect((await call('POST', `${base}/pots`, { name: 'Нет такой', kind: 'stock', ticker: 'NOPE' })).status).toBe(400);
    // Уже имеющиеся акции не списываются со свободных средств
    await call('POST', `${base}/pots`, { name: 'Apple', kind: 'stock', ticker: 'aapl', openingBalance: k(80000), openingUnits: 1 });

    const pots = (await call('GET', `${base}/pots`)).body;
    // Вклады по убыванию стоимости: акции на 100 000 выше долларов на 50 000
    expect(pots[0]).toMatchObject({ ticker: 'AAPL', currency: 'USD', price: 200, value: k(100000), balance: k(80000) });
    expect(pots[1]).toMatchObject({ balance: k(45000), units: 100, value: k(50000), price: 500 });
    const { report } = (await call('GET', `${base}/summary?ym=2026-10`)).body;
    expect(report).toMatchObject({ potsAfter: k(150000), potsInvested: k(125000), freeAfter: -k(45000), totalAfter: k(105000) });

  });

  it('фиксирует стоимость на конец месяца: рост курса виден как рост, прошлое не меняется', async () => {
    const { db, call } = start();
    const at = (kzt: number) => market({ rates: async () => ({ date: '2026-10-01', perUsd: { USD: 1, KZT: kzt } }) });
    await refreshMarket(db, at(450), '2026-09-20');
    const base = `/api/ledgers/${(await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2026-09' })).body.id}`;
    const usd = (await call('POST', `${base}/pots`, { name: 'Доллары', kind: 'currency', currency: 'USD' })).body.id;
    await call('POST', `${base}/pots/${usd}/moves`, { date: '2026-09-20', amount: k(45000), units: 100 });
    const report = async (ym: string) => (await call('GET', `${base}/summary?ym=${ym}`)).body.report;

    await refreshMarket(db, at(460), '2026-09-30');
    await refreshMarket(db, at(550), '2026-10-31');
    expect(await report('2026-09')).toMatchObject({ potsAfter: k(46000), freeAfter: -k(45000) });
    expect(await report('2026-10')).toMatchObject({ potsAfter: k(55000), potsInvested: k(45000), freeAfter: -k(45000), totalAfter: k(10000) });

    await refreshMarket(db, at(600), '2026-11-02');
    expect((await report('2026-09')).potsAfter).toBe(k(46000));
    expect((await report('2026-10')).potsAfter).toBe(k(55000));
  });

  it('вклад считает количество на конец каждого месяца', async () => {
    const { db, call } = start();
    await refreshMarket(db, market(), '2026-11-02');
    const base = `/api/ledgers/${(await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2026-09' })).body.id}`;
    const usd = (await call('POST', `${base}/pots`, { name: 'Доллары', kind: 'currency', currency: 'USD' })).body.id;
    await call('POST', `${base}/pots/${usd}/moves`, { date: '2026-09-06', amount: k(45000), units: 100 });
    await call('POST', `${base}/pots/${usd}/moves`, { date: '2026-10-06', amount: -k(22500), units: -50 });
    expect((await call('GET', `${base}/summary?ym=2026-09`)).body.report.potsAfter).toBe(k(50000));
    expect((await call('GET', `${base}/summary?ym=2026-10`)).body.report).toMatchObject({ potsAfter: k(25000), potsInvested: k(22500) });
  });

  it('расход, оплаченный валютой из вклада: продажа валюты и расход двумя отдельными записями', async () => {
    const { db, call } = start();
    await refreshMarket(db, market(), '2026-11-02');
    const base = `/api/ledgers/${(await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2026-10' })).body.id}`;
    const fund = (await call('POST', `${base}/funds`, { name: 'Курсы' })).body.id;
    const usd = (await call('POST', `${base}/pots`, { name: 'Доллары', kind: 'currency', currency: 'USD', openingBalance: k(45000), openingUnits: 100 })).body.id;
    const pay = (over: object) => call('POST', `${base}/entries`, { date: '2026-10-09', kind: 'expense', amount: k(10000), fundId: fund, comment: 'Курс', sellFrom: { potId: usd, units: 20 }, ...over });
    const before = (await call('GET', `${base}/summary?ym=2026-10`)).body.report;

    // Больше, чем есть, нельзя; возврат и расход без фонда из вклада тоже нельзя
    expect((await pay({ sellFrom: { potId: usd, units: 101 } })).status).toBe(400);
    expect((await pay({ amount: -k(10000) })).status).toBe(400);
    expect((await call('GET', `${base}/entries?ym=2026-10`)).body).toEqual([]);

    const res = await pay({});
    expect(res.status).toBe(200);
    // Обе записи в журнале изменений, каждую можно отменить
    expect((await call('GET', `${base}/changes`)).body.slice(0, 2).map((c: any) => c.kind).sort()).toEqual(['entry', 'pot_move']);
    const pot = async () => (await call('GET', `${base}/pots`)).body.find((p: any) => p.id === usd);
    expect(await pot()).toMatchObject({ units: 80, balance: k(35000) });
    const moves = (await call('GET', `${base}/pots/${usd}/quotes`)).body.moves;
    expect(moves.at(-1)).toMatchObject({ date: '2026-10-09', amount: -k(10000), units: -20, comment: 'Оплата: Курсы, Курс', linked: false });
    const after = (await call('GET', `${base}/summary?ym=2026-10`)).body.report;
    expect(after.freeAfter - before.freeAfter).toBe(k(10000));

    // Записи независимые: удаление расхода продажу не трогает
    await call('DELETE', `${base}/entries/${res.body.id}`);
    expect(await pot()).toMatchObject({ units: 80 });
  });

  it('проданная до нуля валюта стоит 0, разница покупки и продажи остаётся доходом или убытком', async () => {
    const { db, call } = start();
    await refreshMarket(db, market(), '2026-11-02');
    const base = `/api/ledgers/${(await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2026-09' })).body.id}`;
    const usd = (await call('POST', `${base}/pots`, { name: 'Доллары', kind: 'currency', currency: 'USD' })).body.id;
    await call('POST', `${base}/pots/${usd}/moves`, { date: '2026-09-06', amount: k(45000), units: 100 });
    await call('POST', `${base}/pots/${usd}/moves`, { date: '2026-10-06', amount: -k(40000), units: -100 });
    expect((await call('GET', `${base}/summary?ym=2026-10`)).body.report).toMatchObject({ potsAfter: 0, freeAfter: -k(5000), totalAfter: -k(5000) });
    expect((await call('GET', `${base}/pots`)).body[0]).toMatchObject({ units: 0, value: 0, balance: k(5000) });
  });

  it('актив: покупка и продажа не попадают в доходы и расходы, стоимость по последней оценке', async () => {
    const { db, call } = start();
    await refreshMarket(db, market(), '2026-11-02');
    const base = `/api/ledgers/${(await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2026-08' })).body.id}`;
    // Старая квартира была до начала базы: стоимость на старт входит в итог, свободные не трогает
    const old = (await call('POST', `${base}/pots`, { name: 'Старая квартира', kind: 'asset', openingBalance: k(30000) })).body.id;
    const flat = (await call('POST', `${base}/pots`, { name: 'Квартира', kind: 'asset' })).body.id;
    await call('POST', `${base}/pots/${old}/moves`, { date: '2026-09-03', amount: -k(33000) });
    await call('POST', `${base}/pots/${flat}/moves`, { date: '2026-09-18', amount: k(28000) });
    // Ремонт добавляется к уплаченному, но не делает квартиру второй
    await call('POST', `${base}/pots/${flat}/moves`, { date: '2026-10-02', amount: k(1000) });
    expect((await call('POST', `${base}/pots/${old}/moves`, { date: '2026-10-05', amount: -k(1) })).status).toBe(400);

    const report = async (ym: string) => (await call('GET', `${base}/summary?ym=${ym}`)).body.report;
    expect(await report('2026-08')).toMatchObject({ income: 0, assetsAfter: k(30000), moneyAfter: 0, totalAfter: k(30000), potsAfter: 0 });
    expect(await report('2026-09')).toMatchObject({ income: 0, spentTotal: 0, assetMoves: -k(5000), freeAfter: k(5000), assetsAfter: k(28000), assetsInvested: k(25000), totalAfter: k(33000) });

    // Оценка в закрытом месяце требует согласия и попадает в журнал, новая оценка не стирает старую
    await call('POST', `${base}/months/2026-08/close`);
    await call('POST', `${base}/months/2026-09/close`);
    expect((await call('POST', `${base}/pots/${flat}/values`, { date: '2026-09-30', value: k(31000) })).status).toBe(409);
    expect((await call('POST', `${base}/pots/${flat}/values`, { date: '2026-09-30', value: k(31000), recalc: true })).status).toBe(200);
    const later = (await call('POST', `${base}/pots/${flat}/values`, { date: '2026-10-20', value: k(32000), comment: 'по объявлениям' })).body.id;
    expect((await report('2026-09')).assetsAfter).toBe(k(31000));
    expect(await report('2026-10')).toMatchObject({ assetsAfter: k(32000), assetsInvested: k(26000), freeAfter: k(4000), totalAfter: k(36000) });
    expect((await call('GET', `${base}/pots/${flat}/values`)).body.map((v: any) => v.value)).toEqual([k(32000), k(31000)]);
    const pots = (await call('GET', `${base}/pots`)).body;
    expect(pots.find((p: any) => p.id === flat)).toMatchObject({ kind: 'asset', units: 1, value: k(32000), balance: k(29000), valuedAt: '2026-10-20' });
    expect(pots.find((p: any) => p.id === old)).toMatchObject({ units: 0, value: 0 });

    expect((await call('DELETE', `${base}/pots/${flat}/values/${later}`)).status).toBe(200);
    expect((await report('2026-10')).assetsAfter).toBe(k(31000));
    // В журнале все изменения; оценка закрытого месяца откатывается только с согласием на пересчёт
    const changes = (await call('GET', `${base}/changes`)).body.filter((c: any) => c.kind === 'asset_value' && c.after?.date === '2026-09-30');
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ kind: 'asset_value', action: 'create', fundAfter: 'Квартира' });
    expect((await call('POST', `${base}/changes/${changes[0].id}/revert`)).status).toBe(409);
    expect((await call('POST', `${base}/changes/${changes[0].id}/revert`, { recalc: true })).status).toBe(200);
    expect((await report('2026-09')).assetsAfter).toBe(k(28000));
    // Активы не получают курсов и цен вкладов
    await refreshMarket(db, market(), '2026-11-03');
    expect(db.prepare('SELECT COUNT(*) n FROM pot_prices').get()).toEqual({ n: 0 });
  });

  it('продажа актива во вклад: деньги и расходы после продажи идут через вклад, свободные не меняются', async () => {
    const { db, call } = start();
    await refreshMarket(db, market(), '2026-11-02');
    const base = `/api/ledgers/${(await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2026-09' })).body.id}`;
    const flat = (await call('POST', `${base}/pots`, { name: 'Квартира', kind: 'asset', openingBalance: k(30000) })).body.id;
    const cash = (await call('POST', `${base}/pots`, { name: 'Деньги от сделок', kind: 'cash' })).body.id;
    const usd = (await call('POST', `${base}/pots`, { name: 'Доллары', kind: 'currency', currency: 'USD' })).body.id;
    const report = async (ym: string) => (await call('GET', `${base}/summary?ym=${ym}`)).body.report;
    const balance = async (id: number) => (await call('GET', `${base}/pots`)).body.find((p: any) => p.id === id).balance;
    const linked = async () => (await call('GET', `${base}/pots/${cash}/quotes`)).body.moves;

    // Деньги кладутся только во вклад в основной валюте и только при продаже
    expect((await call('POST', `${base}/pots/${flat}/moves`, { date: '2026-09-10', amount: -k(33000), toPotId: usd })).status).toBe(404);
    expect((await call('POST', `${base}/pots/${cash}/moves`, { date: '2026-09-10', amount: k(10), toPotId: cash })).status).toBe(400);
    const sale = (await call('POST', `${base}/pots/${flat}/moves`, { date: '2026-09-10', amount: -k(33000), toPotId: cash })).body.id;
    expect(await balance(cash)).toBe(k(33000));
    expect((await report('2026-09')).freeAfter).toBe(0);

    // Расход по активу с даты продажи забирается из вклада, более ранний идёт из свободных как раньше
    const fee = (await call('POST', `${base}/entries`, { date: '2026-09-12', kind: 'expense', amount: k(500), potId: flat, comment: 'агентские' })).body.id;
    await call('POST', `${base}/entries`, { date: '2026-09-05', kind: 'expense', amount: k(100), potId: flat, comment: 'оценка' });
    expect(await balance(cash)).toBe(k(32500));
    expect((await report('2026-09')).freeAfter).toBe(-k(100));
    const moves = await linked();
    expect(moves.map((m: any) => [m.amount, m.comment, m.linked])).toEqual([[k(33000), 'Продажа: Квартира', true], [-k(500), 'агентские: Квартира', true]]);
    // Эти записи следуют за продажей и руками не правятся
    expect((await call('PUT', `${base}/pots/${cash}/moves/${moves[1].id}`, { date: '2026-09-12', amount: -k(1), comment: '' })).status).toBe(400);
    expect((await call('DELETE', `${base}/pots/${cash}/moves/${moves[1].id}`)).status).toBe(400);

    // Правка расхода и продажи переносится во вклад
    await call('PUT', `${base}/entries/${fee}`, { date: '2026-09-12', kind: 'expense', amount: k(700), potId: flat, comment: 'агентские' });
    expect(await balance(cash)).toBe(k(32300));
    await call('PUT', `${base}/pots/${flat}/moves/${sale}`, { date: '2026-09-10', amount: -k(34000), comment: '' });
    expect(await balance(cash)).toBe(k(33300));
    // Без вклада всё возвращается в свободные
    await call('PUT', `${base}/pots/${flat}/moves/${sale}`, { date: '2026-09-10', amount: -k(34000), comment: '', toPotId: null });
    expect(await balance(cash)).toBe(0);
    expect((await linked())).toEqual([]);
    expect((await report('2026-09')).freeAfter).toBe(k(34000 - 700 - 100));

    // Закрытый месяц: смена вклада спрашивает согласие и попадает в журнал, откат возвращает как было
    await call('POST', `${base}/months/2026-09/close`);
    expect((await call('PUT', `${base}/pots/${flat}/moves/${sale}`, { date: '2026-09-10', amount: -k(34000), comment: '', toPotId: cash })).status).toBe(409);
    expect((await call('PUT', `${base}/pots/${flat}/moves/${sale}`, { date: '2026-09-10', amount: -k(34000), comment: '', toPotId: cash, recalc: true })).status).toBe(200);
    expect(await balance(cash)).toBe(k(33300));
    expect((await report('2026-09')).freeAfter).toBe(-k(100));
    const change = (await call('GET', `${base}/changes`)).body[0];
    expect(change).toMatchObject({ kind: 'pot_move', action: 'update', after: { toPotId: cash } });
    expect((await call('POST', `${base}/changes/${change.id}/revert`, { recalc: true })).status).toBe(200);
    expect(await balance(cash)).toBe(0);
  });

  it('перевод между вкладами: пара сделок, свободные не меняются, правка и удаление идут парой', async () => {
    const { db, app, call } = start();
    await refreshMarket(db, market(), '2026-11-02');
    const base = `/api/ledgers/${(await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2026-10' })).body.id}`;
    const cash = (await call('POST', `${base}/pots`, { name: 'Деньги от сделок', kind: 'cash', openingBalance: k(5000) })).body.id;
    const usd = (await call('POST', `${base}/pots`, { name: 'Доллары', kind: 'currency', currency: 'USD' })).body.id;
    const flat = (await call('POST', `${base}/pots`, { name: 'Квартира', kind: 'asset' })).body.id;
    const pots = async () => (await call('GET', `${base}/pots`)).body;
    const pot = async (id: number) => (await pots()).find((p: any) => p.id === id);
    const free = async () => (await call('GET', `${base}/summary?ym=2026-10`)).body.report.freeAfter;
    const transfer = (body: object) => app.inject({ method: 'POST', url: `${base}/pots/transfer`, headers: { 'x-dev-user': '1' }, payload: { date: '2026-10-05', amount: k(1000), comment: '', ...body } });

    expect((await transfer({ fromPotId: cash, toPotId: cash })).statusCode).toBe(400);
    expect((await transfer({ fromPotId: cash, toPotId: flat })).statusCode).toBe(400);
    expect((await transfer({ fromPotId: cash, toPotId: usd })).statusCode).toBe(400);

    const res = await transfer({ fromPotId: cash, toPotId: usd, toUnits: 2 });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-change-id']).toMatch(/^\d+,\d+$/);
    expect(await pot(cash)).toMatchObject({ balance: k(4000) });
    expect(await pot(usd)).toMatchObject({ balance: k(1000), units: 2 });
    expect(await free()).toBe(0);
    const moves = (await call('GET', `${base}/pots/${usd}/quotes`)).body.moves;
    expect(moves[0]).toMatchObject({ comment: 'Перевод из «Деньги от сделок»', pairPotId: cash });

    // Правка суммы с одной стороны переносится на другую
    expect((await call('PUT', `${base}/pots/${usd}/moves/${moves[0].id}`, { date: '2026-10-06', amount: k(1200), units: 2, comment: '' })).status).toBe(200);
    expect(await pot(cash)).toMatchObject({ balance: k(3800) });
    expect(await free()).toBe(0);
    // Удаление одной стороны убирает перевод целиком, отмена по номерам возвращает обе
    const removed = await app.inject({ method: 'DELETE', url: `${base}/pots/${usd}/moves/${moves[0].id}`, headers: { 'x-dev-user': '1' } });
    expect(await pot(cash)).toMatchObject({ balance: k(5000) });
    expect(await pot(usd)).toMatchObject({ balance: 0, units: 0 });
    const ids = String(removed.headers['x-change-id']).split(',').reverse();
    expect(ids).toHaveLength(2);
    for (const id of ids) expect((await call('POST', `${base}/changes/${id}/revert`)).status).toBe(200);
    expect(await pot(cash)).toMatchObject({ balance: k(3800) });
    expect(await pot(usd)).toMatchObject({ balance: k(1200), units: 2 });
    expect(await free()).toBe(0);
  });

  it('вклад в свободных: вложение свободные не меняет, остаток входит в них, перевод от сделок прибавляется', async () => {
    const { db, call } = start();
    await refreshMarket(db, market(), '2026-11-02');
    const base = `/api/ledgers/${(await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2026-10' })).body.id}`;
    const deals = (await call('POST', `${base}/pots`, { name: 'Деньги от сделок', kind: 'cash', openingBalance: k(5000) })).body.id;
    const dep = (await call('POST', `${base}/pots`, { name: 'Депозит', kind: 'cash' })).body.id;
    const usd = (await call('POST', `${base}/pots`, { name: 'Доллары', kind: 'currency', currency: 'USD' })).body.id;
    const report = async () => (await call('GET', `${base}/summary?ym=2026-10`)).body.report;
    expect((await call('POST', `${base}/pots/${dep}/moves`, { date: '2026-10-03', amount: k(500), units: 0, comment: '' })).status).toBe(200);
    expect(await report()).toMatchObject({ freeAfter: -k(500), freeInPots: 0, potsAfter: k(5500), totalAfter: k(5000) });

    expect((await call('PATCH', `${base}/pots/${usd}`, { inFree: true })).status).toBe(400);
    expect((await call('PATCH', `${base}/pots/${dep}`, { inFree: true })).status).toBe(200);
    expect((await call('GET', `${base}/pots`)).body.find((p: any) => p.id === dep)).toMatchObject({ inFree: true });
    expect(await report()).toMatchObject({ freeAfter: 0, freeInPots: k(500), potsAfter: k(5000), totalAfter: k(5000) });

    // Перевод из денег от сделок прибавляется к свободным, «Всего» не меняется
    expect((await call('POST', `${base}/pots/transfer`, { fromPotId: deals, toPotId: dep, date: '2026-10-05', amount: k(1000), comment: '' })).status).toBe(200);
    expect(await report()).toMatchObject({ freeAfter: k(1000), freeInPots: k(1500), potsAfter: k(4000), totalAfter: k(5000) });

    // Закрытый месяц: снять отметку можно только с согласием на пересчёт
    expect((await call('POST', `${base}/months/2026-10/close`)).status).toBe(200);
    expect((await call('PATCH', `${base}/pots/${dep}`, { inFree: false })).status).toBe(409);
    expect((await call('PATCH', `${base}/pots/${dep}`, { inFree: false, recalc: true })).status).toBe(200);
    expect(await report()).toMatchObject({ freeAfter: -k(500), freeInPots: 0, totalAfter: k(5000) });
  });

  it('проценты по депозиту: сложный процент по дням, начисляются только с подтверждением, доход идёт во вклад', async () => {
    const { db, app, call } = start();
    const base = `/api/ledgers/${(await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2024-01' })).body.id}`;
    const deposit = (await call('POST', `${base}/pots`, { name: 'Депозит', kind: 'cash', openingBalance: k(1_000_000) })).body.id;
    const usd = (await call('POST', `${base}/pots`, { name: 'Доллары', kind: 'currency', currency: 'USD' })).body.id;
    expect((await call('PATCH', `${base}/pots/${usd}`, { rate: 5, rateFrom: '2024-01-10' })).status).toBe(200);
    expect((await call('PATCH', `${base}/pots/${deposit}`, { rate: 12, payout: 'month', rateFrom: '2024-01-10' })).status).toBe(200);
    const pot = async () => (await call('GET', `${base}/pots`)).body.find((p: any) => p.id === deposit);
    const report = async (ym: string) => (await call('GET', `${base}/summary?ym=${ym}`)).body.report;

    // Пока период не закончился, начислять нечего
    // 31 день по 12% годовых с миллиона: внутри периода проценты на проценты не идут
    const first = Math.round((k(1_000_000) * 12) / 100 / 365 * 31);
    // До выплаты видно, сколько придёт и когда
    expect(nextInterest(db, deposit, '2024-02-09')).toEqual({ due: null, remind: false, next: '2024-02-10', expected: first, expectedUnits: null });
    // Выплата 10 февраля за дни с 10 января по 9 февраля
    expect(nextInterest(db, deposit, '2024-02-15').due).toEqual({ from: '2024-01-10', to: '2024-02-10', last: '2024-02-09', amount: first, units: null });
    // В день выплаты уже можно начислить, напоминание в тот же день
    expect(nextInterest(db, deposit, '2024-02-10')).toMatchObject({ due: { to: '2024-02-10' }, remind: true });
    expect((await pot()).interest.due).toMatchObject({ to: '2024-02-10', amount: first });

    // Подтверждение: доход с тегом «проценты», во вкладе вложение на ту же сумму, свободные не меняются
    expect((await call('POST', `${base}/pots/${deposit}/interest`, { to: '2024-03-10' })).status).toBe(409);
    const confirmed = await app.inject({ method: 'POST', url: `${base}/pots/${deposit}/interest`, headers: { 'x-dev-user': '1' }, payload: { to: '2024-02-10' } });
    expect(confirmed.statusCode).toBe(200);
    expect(await pot()).toMatchObject({ balance: k(1_000_000) + first });
    expect(await report('2024-02')).toMatchObject({ income: first, assetIncome: first, interest: first, interestKept: first, freeAfter: 0 });
    const income = (await call('GET', `${base}/entries?ym=2024-02`)).body[0];
    expect(income).toMatchObject({ kind: 'income', potId: deposit, tags: ['депозит'], source: 'Депозит' });
    const moves = (await call('GET', `${base}/pots/${deposit}/quotes`)).body.moves;
    expect(moves).toMatchObject([{ amount: first, linked: true }]);
    expect((await call('PUT', `${base}/pots/${deposit}/moves/${moves[0].id}`, { date: '2024-02-10', amount: k(1), comment: '' })).status).toBe(400);

    // Следующий месяц считается уже с процентами (29 дней февраля 2024)
    const second = Math.round(((k(1_000_000) + first) * 12) / 100 / 365 * 29);
    expect((await pot()).interest.due).toMatchObject({ from: '2024-02-10', to: '2024-03-10', amount: second });

    // Правка дохода переносится во вклад, привязка к вкладу при правке сохраняется
    await call('PUT', `${base}/entries/${income.id}`, { date: '2024-02-10', kind: 'income', amount: k(10_000), comment: income.comment });
    expect(await pot()).toMatchObject({ balance: k(1_010_000) });
    // Отмена начисления возвращает период к подтверждению
    expect((await call('POST', `${base}/changes/${confirmed.headers['x-change-id']}/revert`)).status).toBe(400);
    await call('DELETE', `${base}/entries/${income.id}`);
    expect(await pot()).toMatchObject({ balance: k(1_000_000) });
    expect((await pot()).interest.due).toMatchObject({ to: '2024-02-10' });

    // Пропуск: период не начисляется, следующий считается от его конца
    expect((await call('POST', `${base}/pots/${deposit}/interest`, { to: '2024-02-10', skip: true })).status).toBe(200);
    expect((await pot()).interest.due).toMatchObject({ from: '2024-02-10', to: '2024-03-10' });
    expect((await call('PATCH', `${base}/pots/${deposit}`, { rate: null })).status).toBe(200);
    expect((await pot()).interest).toBeUndefined();
  });

  it('проценты в свободные: по настройке депозита или выбором при начислении, вклад не растёт', async () => {
    const { call } = start();
    const base = `/api/ledgers/${(await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2024-01' })).body.id}`;
    const id = (await call('POST', `${base}/pots`, { name: 'Депозит', kind: 'cash', openingBalance: k(1_000_000), rate: 12, payout: 'month', rateFrom: '2024-01-10', interestTo: 'free' })).body.id;
    const pot = async () => (await call('GET', `${base}/pots`)).body.find((p: any) => p.id === id);
    const report = async (ym: string) => (await call('GET', `${base}/summary?ym=${ym}`)).body.report;
    expect(await pot()).toMatchObject({ interestTo: 'free' });

    // По настройке: доход в свободные, вклад тот же, следующий период без процентов на проценты
    const first = Math.round((k(1_000_000) * 12) / 100 / 365 * 31);
    expect((await call('POST', `${base}/pots/${id}/interest`, { to: '2024-02-10' })).status).toBe(200);
    expect(await pot()).toMatchObject({ balance: k(1_000_000) });
    expect(await report('2024-02')).toMatchObject({ income: first, freeAfter: first });
    expect((await pot()).interest.due).toMatchObject({ to: '2024-03-10', amount: Math.round((k(1_000_000) * 12) / 100 / 365 * 29) });

    // Выбор при начислении важнее настройки; смена настройки прошлые начисления не двигает
    expect((await call('POST', `${base}/pots/${id}/interest`, { to: '2024-03-10', amount: k(9_000), toFree: false })).status).toBe(200);
    expect(await pot()).toMatchObject({ balance: k(1_009_000) });
    expect((await call('PATCH', `${base}/pots/${id}`, { interestTo: 'pot' })).status).toBe(200);
    expect(await pot()).toMatchObject({ interestTo: 'pot', balance: k(1_009_000) });
    expect(await report('2024-03')).toMatchObject({ freeAfter: first });
  });

  it('напоминание о процентах на «Месяце»: с первого числа, после начисления до следующего месяца не показывается', async () => {
    const { db, call } = start();
    const ledgerId = (await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2024-01' })).body.id;
    const base = `/api/ledgers/${ledgerId}`;
    const daily = (await call('POST', `${base}/pots`, { name: 'Каждый день', kind: 'cash', openingBalance: k(1_000_000), rate: 12, payout: 'day', rateFrom: '2024-01-10' })).body.id;
    const monthly = (await call('POST', `${base}/pots`, { name: 'Раз в месяц', kind: 'cash', openingBalance: k(1_000_000), rate: 12, payout: 'month', rateFrom: '2024-01-20' })).body.id;
    const names = (today: string) => interestReminders(db, ledgerId, today).map((r) => r.name);

    // Январь: депозиты открыты в этом месяце, напоминать рано
    expect(names('2024-01-31')).toEqual([]);
    // 1 февраля: у ежедневного набежало за январь; у ежемесячного выплата только 20 февраля
    expect(names('2024-02-01')).toEqual(['Каждый день']);
    // Ежемесячный: накануне выплаты ещё нет, в день выплаты есть
    expect(names('2024-02-19')).toEqual(['Каждый день']);
    expect(names('2024-02-20')).toEqual(['Каждый день', 'Раз в месяц']);
    await call('POST', `${base}/pots/${monthly}/interest`, { to: '2024-02-20' });
    expect(names('2024-02-25')).toEqual(['Каждый день']);
    // Начислили в феврале: до марта ежедневного нет; ежемесячный следующий раз в день выплаты 20 марта
    // Доход 25 февраля пишется напрямую, как будто начислили в тот день
    db.prepare(`INSERT INTO entries (ledger_id, date, kind, amount, description, comment, pot_id, created_by) VALUES (?, '2024-02-25', 'income', ?, '', 'Проценты', ?, 1)`).run(ledgerId, k(1_000), daily);
    expect(names('2024-02-27')).toEqual([]);
    expect(names('2024-03-01')).toEqual(['Каждый день']);
    expect(names('2024-03-19')).toEqual(['Каждый день']);
    expect(names('2024-03-20')).toEqual(['Каждый день', 'Раз в месяц']);
  });

  it('депозит со ставкой сразу при создании: первая выплата не в день открытия', async () => {
    const { db, call } = start();
    const base = `/api/ledgers/${(await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2024-01' })).body.id}`;
    // Первая выплата раньше открытия или позже периода не принимается
    expect((await call('POST', `${base}/pots`, { name: 'Плохой', kind: 'cash', rate: 12, payout: 'month', rateFrom: '2024-01-10', payoutFirst: '2024-01-05' })).status).toBe(400);
    expect((await call('POST', `${base}/pots`, { name: 'Плохой', kind: 'cash', rate: 12, payout: 'month', rateFrom: '2024-01-10', payoutFirst: '2024-03-01' })).status).toBe(400);
    const created = await call('POST', `${base}/pots`, { name: 'Депозит', kind: 'cash', openingBalance: k(1_000_000), rate: 12, payout: 'month', rateFrom: '2024-01-10', payoutFirst: '2024-01-25' });
    expect(created.status).toBe(200);
    const id = created.body.id;
    expect((await call('GET', `${base}/pots`)).body.find((p: any) => p.id === id)).toMatchObject({ rate: 12, payout: 'month', payoutFirst: '2024-01-25' });
    // Первый период короче: с 10 по 25 января, дальше по 25-м числам
    expect(nextInterest(db, id, '2024-01-30').due).toEqual({ from: '2024-01-10', to: '2024-01-25', last: '2024-01-24', amount: Math.round((k(1_000_000) * 12) / 100 / 365 * 15), units: null });
    expect(nextInterest(db, id, '2024-02-20')).toMatchObject({ due: { to: '2024-01-25' } });
    await call('POST', `${base}/pots/${id}/interest`, { to: '2024-01-25' });
    expect(nextInterest(db, id, '2024-02-20')).toMatchObject({ due: null, remind: false, next: '2024-02-25' });
    expect(nextInterest(db, id, '2024-02-20').expected).toBeGreaterThan(Math.round((k(1_000_000) * 12) / 100 / 365 * 31));
    // Пополнение и снятие внутри периода: деньги приносят проценты со следующего дня после операции
    const topped = (await call('POST', `${base}/pots`, { name: 'С пополнением', kind: 'cash', openingBalance: k(1_000_000), rate: 12, payout: 'month', rateFrom: '2024-01-10' })).body.id;
    await call('POST', `${base}/pots/${topped}/moves`, { date: '2024-01-20', amount: k(500_000), units: 0, comment: '' });
    await call('POST', `${base}/pots/${topped}/moves`, { date: '2024-02-01', amount: -k(200_000), units: 0, comment: '' });
    // Выплата 10 февраля за 10 янв – 9 фев: 10–20 янв 1 000 000 (11 дней); 21 янв – 1 фев 1 500 000 (12 дней); 2–9 фев 1 300 000 (8 дней)
    const perDay = (sum: number) => (sum * 12) / 100 / 365;
    expect(nextInterest(db, topped, '2024-02-10').due).toEqual({
      from: '2024-01-10',
      to: '2024-02-10',
      last: '2024-02-09',
      amount: Math.round(perDay(k(1_000_000)) * 11 + perDay(k(1_500_000)) * 12 + perDay(k(1_300_000)) * 8),
      units: null,
    });
    // Квартальное начисление: от первой выплаты каждые три месяца
    await call('PATCH', `${base}/pots/${id}`, { payout: 'quarter' });
    expect(nextInterest(db, id, '2024-02-20')).toMatchObject({ due: null, remind: false, next: '2024-04-25' });

    // Срочный: одна выплата в конце срока за дни с открытия по день перед окончанием, потом ничего
    expect((await call('POST', `${base}/pots`, { name: 'Плохой', kind: 'cash', rate: 12, payout: 'end', rateFrom: '2024-01-10' })).status).toBe(400);
    const term = (await call('POST', `${base}/pots`, { name: 'Срочный', kind: 'cash', openingBalance: k(1_000_000), rate: 12, payout: 'end', rateFrom: '2024-01-10', payoutFirst: '2024-07-10' })).body.id;
    const termSum = Math.round(perDay(k(1_000_000)) * 182);
    expect(nextInterest(db, term, '2024-03-01')).toEqual({ due: null, remind: false, next: '2024-07-10', expected: termSum, expectedUnits: null });
    expect(nextInterest(db, term, '2024-07-11')).toEqual({ due: { from: '2024-01-10', to: '2024-07-10', last: '2024-07-09', amount: termSum, units: null }, remind: true, next: '2024-07-10', expected: null, expectedUnits: null });
    await call('POST', `${base}/pots/${term}/interest`, { to: '2024-07-10' });
    expect(nextInterest(db, term, '2024-12-01')).toEqual({ due: null, remind: false, next: null, expected: null, expectedUnits: null });

    // Каждый день: проценты и на вчерашние проценты, начислить можно по вчера, напоминание раз в месяц
    const daily = (await call('POST', `${base}/pots`, { name: 'Ежедневный', kind: 'cash', openingBalance: k(1_000_000), rate: 12, payout: 'day', rateFrom: '2024-01-10', payoutFirst: '2024-01-25' })).body.id;
    expect((await call('GET', `${base}/pots`)).body.find((p: any) => p.id === daily)).toMatchObject({ payout: 'day', payoutFirst: null });
    let total = 0;
    for (let i = 0; i < 4; i++) total += ((k(1_000_000) + total) * 12) / 100 / 365;
    expect(nextInterest(db, daily, '2024-01-15')).toEqual({ due: { from: '2024-01-10', to: '2024-01-14', last: '2024-01-14', amount: Math.round(total), units: null }, remind: false, next: '2024-01-16', expected: null, expectedUnits: null });
    expect(nextInterest(db, daily, '2024-02-10')).toMatchObject({ remind: true });
    expect(nextInterest(db, daily, '2024-01-10')).toEqual({ due: null, remind: false, next: '2024-01-11', expected: null, expectedUnits: null });
    // День после открытия ещё не закончился: начислять нечего
    expect(nextInterest(db, daily, '2024-01-11')).toEqual({ due: null, remind: false, next: '2024-01-12', expected: null, expectedUnits: null });
  });

  it('пустой вклад удаляется насовсем, вклад с историей и нулевым остатком скрывается, с остатком не удаляется', async () => {
    const { call } = start();
    const base = `/api/ledgers/${(await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2024-01' })).body.id}`;
    const empty = (await call('POST', `${base}/pots`, { name: 'Пустой', kind: 'cash', rate: 10, rateFrom: '2024-01-10' })).body.id;
    const opened = (await call('POST', `${base}/pots`, { name: 'Со стартом', kind: 'cash', openingBalance: k(100) })).body.id;
    const used = (await call('POST', `${base}/pots`, { name: 'С переводом', kind: 'cash' })).body.id;
    const move = (await call('POST', `${base}/pots/${used}/moves`, { date: '2024-01-15', amount: k(50), units: 0, comment: '' })).body.id;
    await call('DELETE', `${base}/pots/${used}/moves/${move}`);
    expect((await call('DELETE', `${base}/pots/${opened}`)).status).toBe(400);
    // Снятая запись держит вклад (на неё ссылается история изменений), но остаток 0: вклад закрывается и остаётся в базе
    expect((await call('DELETE', `${base}/pots/${used}`)).body).toEqual({ ok: true, deleted: false });
    expect((await call('DELETE', `${base}/pots/${empty}`)).body).toEqual({ ok: true, deleted: true });
    const pots = async () => (await call('GET', `${base}/pots`)).body.map((p: any) => `${p.name}${p.closed ? ' (удалён)' : ''}`).sort();
    expect(await pots()).toEqual(['С переводом (удалён)', 'Со стартом']);
    // Удалённый можно вернуть
    expect((await call('PATCH', `${base}/pots/${used}`, { closed: false })).status).toBe(200);
    expect(await pots()).toEqual(['С переводом', 'Со стартом']);

    // Валюта с историей: пока есть хоть сколько-то валюты, не удаляется; продана вся, удаляется
    const usd = (await call('POST', `${base}/pots`, { name: 'Доллары', kind: 'currency', currency: 'USD' })).body.id;
    await call('POST', `${base}/pots/${usd}/moves`, { date: '2024-01-15', amount: k(50_000), units: 100 });
    await call('POST', `${base}/pots/${usd}/moves`, { date: '2024-01-20', amount: -k(30_000), units: -60 });
    expect((await call('DELETE', `${base}/pots/${usd}`)).status).toBe(400);
    await call('POST', `${base}/pots/${usd}/moves`, { date: '2024-01-25', amount: -k(21_000), units: -40 });
    expect((await call('DELETE', `${base}/pots/${usd}`)).body).toEqual({ ok: true, deleted: false });
    // Прошлые месяцы считаются со сделками удалённого вклада: свободные после покупки и продаж те же
    expect((await call('GET', `${base}/summary?ym=2024-01`)).body.report).toMatchObject({ freeAfter: k(1_000) });
  });

  it('валютный депозит: проценты считаются в валюте, доход в тенге по курсу на дату выплаты, во вклад приходит валюта', async () => {
    const { db, call } = start(market({ ratesOn: async (date): Promise<Record<string, number>> => (date === '2024-02-10' ? { USD: 450 } : {}) }));
    await refreshMarket(db, market(), '2026-11-02');
    const base = `/api/ledgers/${(await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2024-01' })).body.id}`;
    const usd = (await call('POST', `${base}/pots`, { name: 'Доллары', kind: 'currency', currency: 'USD', openingBalance: k(450_000), openingUnits: 1000, rate: 12, payout: 'month', rateFrom: '2024-01-10' })).body.id;
    const pot = async () => (await call('GET', `${base}/pots`)).body.find((p: any) => p.id === usd);
    // 31 день по 12% годовых с 1000 $: в сотых долларах, потом в доллары
    const units = Math.round((100_000 * 12) / 100 / 365 * 31) / 100;
    expect(nextInterest(db, usd, '2024-02-09')).toMatchObject({ due: null, next: '2024-02-10', expectedUnits: units, expected: Math.round(units * 500 * 100) });
    expect((await pot()).interest.due).toMatchObject({ to: '2024-02-10', units });
    expect(interestReminders(db, Number(base.split('/').at(-1)), '2024-02-15')).toHaveLength(1);

    // Подтверждение: доход в тенге по курсу на 10 февраля (450), во вкладе +units долларов и столько же вложено
    expect((await call('POST', `${base}/pots/${usd}/interest`, { to: '2024-02-10', units: 10 })).status).toBe(200);
    expect(await pot()).toMatchObject({ units: 1010, balance: k(450_000) + k(4_500), interestByMonth: [{ ym: '2024-02', amount: k(4_500), units: 10 }] });
    expect((await call('GET', `${base}/summary?ym=2024-02`)).body.report).toMatchObject({ income: k(4_500), interest: k(4_500), interestKept: k(4_500), freeAfter: 0 });
    const income = (await call('GET', `${base}/entries?ym=2024-02`)).body[0];
    expect(income).toMatchObject({ kind: 'income', potId: usd, amount: k(4_500), source: 'Депозит' });
    // Следующий период считается уже с процентами в валюте
    expect((await pot()).interest.due).toMatchObject({ from: '2024-02-10', units: Math.round((101_000 * 12) / 100 / 365 * 29) / 100 });
  });

  it('сделки вклада правятся и снимаются, в закрытом месяце через журнал; вклад переименовывается', async () => {
    const { db, call } = start();
    await refreshMarket(db, market(), '2026-11-02');
    const base = `/api/ledgers/${(await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2026-09' })).body.id}`;
    const flat = (await call('POST', `${base}/pots`, { name: 'Квартира', kind: 'asset' })).body.id;
    const buy = (await call('POST', `${base}/pots/${flat}/moves`, { date: '2026-09-18', amount: k(28000) })).body.id;
    const sell = (await call('POST', `${base}/pots/${flat}/moves`, { date: '2026-10-20', amount: -k(30000) })).body.id;
    const report = async (ym: string) => (await call('GET', `${base}/summary?ym=${ym}`)).body.report;

    // Продажу нельзя сдвинуть раньше покупки, покупку нельзя превратить в продажу
    expect((await call('PUT', `${base}/pots/${flat}/moves/${sell}`, { date: '2026-09-10', amount: -k(30000) })).status).toBe(400);
    expect((await call('PUT', `${base}/pots/${flat}/moves/${buy}`, { date: '2026-09-18', amount: -k(28000) })).status).toBe(400);

    await call('POST', `${base}/months/2026-09/close`);
    expect((await call('PUT', `${base}/pots/${flat}/moves/${buy}`, { date: '2026-09-15', amount: k(27000), comment: 'по договору' })).status).toBe(409);
    expect((await call('PUT', `${base}/pots/${flat}/moves/${buy}`, { date: '2026-09-15', amount: k(27000), comment: 'по договору', recalc: true })).status).toBe(200);
    expect(await report('2026-09')).toMatchObject({ assetMoves: k(27000), assetsAfter: k(27000) });
    // Покупку не снять, пока есть продажа
    expect((await call('DELETE', `${base}/pots/${flat}/moves/${buy}?recalc=1`)).status).toBe(400);
    expect((await call('DELETE', `${base}/pots/${flat}/moves/${sell}`)).status).toBe(200);
    expect((await report('2026-10')).assetsAfter).toBe(k(27000));

    const changes = (await call('GET', `${base}/changes`)).body.filter((c: any) => c.action === 'update');
    expect(changes).toMatchObject([{ kind: 'pot_move', action: 'update', fundAfter: 'Квартира' }]);
    expect((await call('POST', `${base}/changes/${changes[0].id}/revert`, { recalc: true })).status).toBe(200);
    expect((await report('2026-09')).assetMoves).toBe(k(28000));

    expect((await call('PATCH', `${base}/pots/${flat}`, { name: 'Квартира на Абая' })).status).toBe(200);
    expect((await call('GET', `${base}/pots`)).body[0]).toMatchObject({ name: 'Квартира на Абая', units: 1 });
  });

  it('заполняет прошлые месяцы настоящими ценами и не трогает зафиксированные', async () => {
    const source = market({
      ratesOn: async (date): Promise<Record<string, number>> => (date.startsWith('2026-09') ? { USD: 450 } : date.startsWith('2026-10') ? { USD: 500 } : {}),
      history: async () => ({ currency: 'USD', closes: { '2026-09': 100, '2026-10': 110 } }),
    });
    const { db, call } = start(source);
    await refreshMarket(db, source, '2026-11-01');
    const base = `/api/ledgers/${(await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2026-09' })).body.id}`;
    const usd = (await call('POST', `${base}/pots`, { name: 'Доллары', kind: 'currency', currency: 'USD', openingBalance: k(450), openingUnits: 1 })).body.id;
    await call('POST', `${base}/pots`, { name: 'Apple', kind: 'stock', ticker: 'AAPL', openingBalance: k(45000), openingUnits: 1 });
    await backfillPotPrices(db, source, '2026-11-01');
    const report = async (ym: string) => (await call('GET', `${base}/summary?ym=${ym}`)).body.report;
    expect((await report('2026-09')).potsAfter).toBe(k(450 + 45000));
    expect((await report('2026-10')).potsAfter).toBe(k(500 + 55000));

    db.prepare('UPDATE pot_prices SET unit_value = 1 WHERE pot_id = ? AND ym = ?').run(usd, '2026-09');
    await backfillPotPrices(db, source, '2026-11-01');
    expect((await report('2026-09')).potsAfter).toBe(1 + k(45000));
  });

  it('отдаёт котировки за два года и цену покупок в валюте котировки', async () => {
    let dailyCalls = 0;
    const source = market({
      ratesOn: async (): Promise<Record<string, number>> => ({ USD: 450 }),
      daily: async () => {
        dailyCalls += 1;
        return { currency: 'USD', closes: [{ date: '2026-10-01', price: 190 }, { date: '2026-10-02', price: 200 }] };
      },
    });
    const { db, call } = start(source);
    await refreshMarket(db, source, '2026-11-02');
    const base = `/api/ledgers/${(await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2026-10' })).body.id}`;
    const apple = (await call('POST', `${base}/pots`, { name: 'Apple', kind: 'stock', ticker: 'AAPL' })).body.id;
    await call('POST', `${base}/pots/${apple}/moves`, { date: '2026-10-06', amount: k(90000), units: 2 });
    const usd = (await call('POST', `${base}/pots`, { name: 'Доллары', kind: 'currency', currency: 'USD' })).body.id;
    await call('POST', `${base}/pots/${usd}/moves`, { date: '2026-10-06', amount: k(44000), units: 100 });

    const stock = (await call('GET', `${base}/pots/${apple}/quotes`)).body;
    expect(stock).toEqual({ currency: 'USD', points: [{ date: '2026-10-01', price: 190 }, { date: '2026-10-02', price: 200 }], moves: [{ id: expect.any(Number), date: '2026-10-06', amount: k(90000), units: 2, comment: '', toPotId: null, linked: false, pairPotId: null, salePotId: null, price: 100 }] });
    await call('GET', `${base}/pots/${apple}/quotes`);
    expect(dailyCalls).toBe(1);

    const cash = (await call('GET', `${base}/pots/${usd}/quotes`)).body;
    expect(cash.currency).toBe('KZT');
    expect(cash.points).toHaveLength(105);
    expect(cash.points[0].price).toBe(450);
    expect(cash.moves[0].price).toBe(440);
  });

  it('курсы с начала учёта по дням: при недоступном Нацбанке ждут следующего обновления, пустые даты не спрашиваются снова', async () => {
    const asked: string[] = [];
    let down = true;
    const source = market({
      ratesOn: async (date): Promise<Record<string, number>> => {
        asked.push(date);
        if (down) throw new Error('нет доступа');
        return date === '2026-10-04' ? {} : { USD: 470 };
      },
    });
    const { db, call } = start(source);
    const base = `/api/ledgers/${(await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2026-10' })).body.id}`;
    await call('POST', `${base}/pots`, { name: 'Доллары', kind: 'currency', currency: 'USD' });
    await backfillRates(db, source, '2026-11-02');
    const days = () => (db.prepare(`SELECT COUNT(*) n FROM fx_history WHERE currency = 'KZT'`).get() as { n: number }).n;
    expect(days()).toBe(0);
    // Утреннее обновление при восстановленном доступе догружает очередь: все дни с 1 октября, кроме пустого
    down = false;
    expect(await refreshMarket(db, source, '2026-11-02')).toBe(true);
    expect(days()).toBe(31 + 2 - 1);
    // Повторно ничего не спрашивается: ни загруженные дни, ни день, на который курсов нет
    asked.length = 0;
    await backfillRates(db, source, '2026-11-02');
    expect(await ensureRatesOn(db, source, '2026-10-04')).toBe(false);
    expect(asked).toEqual([]);
  });

  it('дневные цены акции хранятся в базе и у источника не запрашиваются повторно', async () => {
    let daily = 0;
    const source = market({
      daily: async () => {
        daily++;
        return { currency: 'USD', closes: [{ date: '2026-10-01', price: 180 }, { date: '2026-10-02', price: 185 }] };
      },
    });
    const { db, call } = start(source);
    await refreshMarket(db, source, '2026-11-02');
    const base = `/api/ledgers/${(await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2026-10' })).body.id}`;
    await call('POST', `${base}/pots`, { name: 'Apple', kind: 'stock', ticker: 'AAPL' });
    expect((await call('GET', `${base}/market/price?date=2026-10-02&ticker=AAPL`)).body).toMatchObject({ price: 185 });
    expect((await call('GET', `${base}/market/price?date=2026-10-01&ticker=AAPL`)).body).toMatchObject({ price: 180 });
    expect(daily).toBe(1);
    // Утреннее обновление обновляет и дневные цены отслеживаемых акций
    await refreshMarket(db, source, '2026-11-03');
    expect(daily).toBe(2);
  });

  it('обновление раз в день: после удачного сегодня больше не запускается, после сбоя не чаще раза в 15 минут', async () => {
    let calls = 0;
    let fail = true;
    const source = market({
      rates: async () => {
        calls++;
        if (fail) throw new Error('нет доступа');
        return { date: '2026-11-02', perUsd: { USD: 1, KZT: 500 } };
      },
    });
    const db = openDb(':memory:');
    await freshenMarket(db, source, true);
    expect(calls).toBe(1);
    // Заход в приложение сразу после сбоя: рано
    expect(freshenMarket(db, source)).toBeNull();
    // Утренний запуск идёт всегда; удачный отмечает день
    fail = false;
    expect(await freshenMarket(db, source, true)).toBe(true);
    expect(freshenMarket(db, source, true)).toBeNull();
    expect(calls).toBe(2);
  });

  it('курс на дату обновления берётся из базы, без запроса в Нацбанк', async () => {
    let asked = 0;
    const source = market({ ratesOn: async (): Promise<Record<string, number>> => { asked++; return { USD: 999 }; } });
    const { db, call } = start(source);
    await refreshMarket(db, source, '2026-11-02');
    const base = `/api/ledgers/${(await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2026-10' })).body.id}`;
    expect((await call('GET', `${base}/market/price?date=2026-11-02&currency=USD`)).body).toMatchObject({ rate: 500, rateOnDate: true });
    expect((await call('GET', `${base}/market/price?date=2026-11-02&currency=EUR`)).body.rate).toBeCloseTo(500 / 0.9);
    expect(asked).toBe(0);
    // На дату, которой в базе нет, курс спрашивается у Нацбанка
    expect((await call('GET', `${base}/market/price?date=2026-10-15&currency=USD`)).body).toMatchObject({ rate: 999, rateOnDate: true });
    expect(asked).toBe(1);
  });

  it('цена на дату для формы сделки: курс валюты и закрытие акции не позже даты', async () => {
    const source = market({
      ratesOn: async (date): Promise<Record<string, number>> => (date === '2026-10-03' ? { USD: 480 } : {}),
      daily: async (ticker) => (ticker === 'AAPL' ? { currency: 'USD', closes: [{ date: '2026-10-01', price: 180 }, { date: '2026-10-02', price: 185 }, { date: '2026-10-06', price: 190 }] } : null),
    });
    const { db, call } = start(source);
    await refreshMarket(db, source, '2026-11-02');
    const base = `/api/ledgers/${(await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2026-10' })).body.id}`;
    expect((await call('GET', `${base}/market/price?date=2026-10-03&currency=USD`)).body).toMatchObject({ currency: 'USD', price: 1, rate: 480, rateOnDate: true });
    expect((await call('GET', `${base}/market/price?date=2026-10-04&currency=USD`)).body).toMatchObject({ rate: 500, rateOnDate: false });
    // Выходной: берётся пятничное закрытие
    expect((await call('GET', `${base}/market/price?date=2026-10-03&ticker=aapl`)).body).toMatchObject({ currency: 'USD', price: 185, priceDate: '2026-10-02', rate: 480 });
    expect((await call('GET', `${base}/market/price?date=2026-10-03`)).status).toBe(400);
    expect((await call('GET', `${base}/market/price?date=2026-10-03&ticker=NOPE`)).status).toBe(404);
  });

  it('покупка акций по тикеру и цене: вклад заводится сам, сумма по курсу на дату, продать больше, чем есть, нельзя', async () => {
    const source = market({ ratesOn: async (date): Promise<Record<string, number>> => (date === '2026-10-03' ? { USD: 480 } : {}) });
    const { db, call } = start(source);
    await refreshMarket(db, source, '2026-11-02');
    const base = `/api/ledgers/${(await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2026-10' })).body.id}`;
    expect((await call('POST', `${base}/stocks/trade`, { ticker: 'nope', side: 'buy', units: 1, price: 10, date: '2026-10-03' })).status).toBe(400);
    expect((await call('POST', `${base}/stocks/trade`, { ticker: 'AAPL', side: 'sell', units: 1, price: 10, date: '2026-10-03' })).status).toBe(400);
    // Курс на дату есть: 480; вклад AAPL появился сам
    const buy = await call('POST', `${base}/stocks/trade`, { ticker: 'aapl', side: 'buy', units: 2, price: 190.5, date: '2026-10-03' });
    expect(buy.status).toBe(200);
    expect(buy.body).toMatchObject({ amount: k(2 * 190.5 * 480), rate: 480 });
    // Курса на дату нет: берётся последний (500), вклад тот же
    const more = await call('POST', `${base}/stocks/trade`, { ticker: 'AAPL', side: 'buy', units: 1, price: 200, date: '2026-10-04' });
    expect(more.body).toMatchObject({ potId: buy.body.potId, amount: k(200 * 500), rate: 500 });
    expect((await call('POST', `${base}/stocks/trade`, { ticker: 'AAPL', side: 'sell', units: 4, price: 210, date: '2026-10-05' })).status).toBe(400);
    const sell = await call('POST', `${base}/stocks/trade`, { ticker: 'AAPL', side: 'sell', units: 1, price: 210, date: '2026-10-05' });
    expect(sell.body.amount).toBe(-k(210 * 500));
    const pot = (await call('GET', `${base}/pots`)).body.find((p: { id: number }) => p.id === buy.body.potId);
    expect(pot).toMatchObject({ name: 'AAPL', kind: 'stock', ticker: 'AAPL', currency: 'USD', units: 2, balance: k(2 * 190.5 * 480 + 200 * 500 - 210 * 500) });
    const moves = (await call('GET', `${base}/pots/${buy.body.potId}/quotes`)).body.moves;
    expect(moves[0].comment).toBe('2 × 190.5 USD, курс 480');
    expect(moves[1].comment).toBe('1 × 200 USD, курс 500 (последний)');

    // Цена в тенге вместо долларов без пометки: сервер просит проверить валюту
    const wrong = await call('POST', `${base}/stocks/trade`, { ticker: 'AAPL', side: 'buy', units: 1, price: 95000, date: '2026-10-04' });
    expect(wrong.status).toBe(422);
    expect(wrong.body.error).toContain('Проверь валюту цены');
    // Та же цена с пометкой «в тенге» записывается как есть
    const inBase = await call('POST', `${base}/stocks/trade`, { ticker: 'AAPL', side: 'buy', units: 1, price: 95000, priceIn: 'base', date: '2026-10-04' });
    expect(inBase.body.amount).toBe(k(95000));
    // Подтверждённая необычная цена тоже записывается
    expect((await call('POST', `${base}/stocks/trade`, { ticker: 'AAPL', side: 'buy', units: 1, price: 1000, priceChecked: true, date: '2026-10-04' })).status).toBe(200);

    // Правка сделки по цене за штуку: в тенге как есть, в долларах по курсу на дату
    const potId = buy.body.potId;
    const fix = (body: object) => call('PUT', `${base}/pots/${potId}/moves/${buy.body.id}`, { date: '2026-10-03', amount: 1, units: 2, comment: '', ...body });
    expect((await fix({ price: 90000, priceIn: 'base' })).status).toBe(200);
    let edited = (await call('GET', `${base}/pots/${potId}/quotes`)).body.moves.find((m: { id: number }) => m.id === buy.body.id);
    expect(edited.amount).toBe(k(180000));
    expect((await fix({ price: 191 })).status).toBe(200);
    edited = (await call('GET', `${base}/pots/${potId}/quotes`)).body.moves.find((m: { id: number }) => m.id === buy.body.id);
    expect(edited.amount).toBe(k(2 * 191 * 480));
  });

  it('берёт курс на дату операции, а без него последний', async () => {
    const source = market({ ratesOn: async (date): Promise<Record<string, number>> => (date === '2026-10-03' ? { USD: 480 } : {}) });
    const { db, call } = start(source);
    await refreshMarket(db, source, '2026-11-02');
    const ledger = (await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2026-10' })).body.id;
    const base = `/api/ledgers/${ledger}`;
    const row = (hash: string, date: string): StatementRow => ({ hash, bank: 'freedom', account: '1', date, amount: -1000, currency: 'USD', op: 'Покупка', details: 'SHOP', pending: false });
    const batch = await createImportFromRows(db, async () => new Map(), ledger, 1, ['a.pdf'], [row('a', '2026-10-03'), row('b', '2026-10-04')], [], source);
    const { rows } = (await call('GET', `${base}/imports/${batch}`)).body;
    expect(rows.find((r: any) => r.date === '2026-10-03')).toMatchObject({ baseAmount: -480000, rate: 480, rateDate: '2026-10-03' });
    expect(rows.find((r: any) => r.date === '2026-10-04')).toMatchObject({ baseAmount: -500000, rate: 500 });
  });

  it('операция в другой валюте проводится по курсу, а сумму можно поправить', async () => {
    const { db, call } = start();
    await refreshMarket(db, market(), '2026-11-02');
    const ledger = (await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2026-10' })).body.id;
    const base = `/api/ledgers/${ledger}`;
    const funds = (await call('GET', `${base}/funds`)).body;
    const fundId = funds[0].id;
    const row = (hash: string, currency: string, amount: number): StatementRow => ({ hash, bank: 'freedom', account: '1', date: '2026-10-03', amount, currency, op: 'Покупка', details: 'ALIEXPRESS', pending: false });
    const batch = await createImportFromRows(db, async () => new Map(), ledger, 1, ['a.pdf'], [row('a', 'USD', -1066), row('b', 'KZT', -253498)], []);
    const { rows } = (await call('GET', `${base}/imports/${batch}`)).body;
    const usd = rows.find((r: any) => r.currency === 'USD');
    expect(usd).toMatchObject({ suggestedAction: 'expense', baseAmount: -533000, rate: 500 });
    expect(usd.hint).toContain('часть операции');
    const other = rows.find((r: any) => r.currency === 'KZT');
    const res = await call('POST', `${base}/imports/${batch}/decide`, {
      decisions: [
        { rowId: usd.id, action: 'expense', parts: [{ fundId, amount: 540000 }] },
        { rowId: other.id, action: 'expense', parts: [{ fundId, amount: 253498 }] },
      ],
    });
    expect(res.status).toBe(200);
    const list = (await call('GET', `${base}/entries?ym=2026-10`)).body;
    expect(list.reduce((s: number, e: any) => s + e.amount, 0)).toBe(793498);
    expect(list.find((e: any) => e.amount === 540000).description).toBe('ALIEXPRESS (10.66 USD)');
  });

  it('сбой источника оставляет прошлые курсы', async () => {
    const { db, call } = start();
    expect(await refreshMarket(db, market(), '2026-11-02')).toBe(true);
    const base = `/api/ledgers/${(await call('POST', '/api/ledgers', { name: 'Семья', startYm: '2026-10' })).body.id}`;
    await call('POST', `${base}/pots`, { name: 'Евро', kind: 'currency', currency: 'EUR', openingBalance: k(100), openingUnits: 9 });
    const broken = market({ rates: async () => { throw new Error('нет сети'); } });
    expect(await refreshMarket(db, broken, '2026-11-03')).toBe(false);
    expect((await call('GET', `${base}/pots`)).body[0]).toMatchObject({ value: k(5000), rateDate: '2026-11-02' });
  });

  it('база в долларах хранит валюту, не даёт её сменить и оценивает тенге', async () => {
    const { db, call } = start();
    await refreshMarket(db, market(), '2026-11-02');
    const ledger = (await call('POST', '/api/ledgers', { name: 'USD', startYm: '2026-10', currency: 'USD' })).body.id;
    const base = `/api/ledgers/${ledger}`;
    expect((await call('GET', '/api/me')).body.ledgers[0].currency).toBe('USD');
    await call('POST', `${base}/pots`, { name: 'Тенге', kind: 'currency', currency: 'KZT', openingBalance: k(100), openingUnits: 50000 });
    expect((await call('GET', `${base}/pots`)).body[0].value).toBe(k(100));

    const row: StatementRow = { hash: 'a', bank: 'kaspi', account: '1', date: '2026-10-10', amount: -100, currency: 'KZT', op: 'Покупка', details: 'SHOP', pending: false };
    const batch = await createImportFromRows(db, async () => new Map(), ledger, 1, ['a.pdf'], [row], []);
    const imported = (await call('GET', `${base}/imports/${batch}`)).body;
    expect(imported.baseCurrency).toBe('USD');
    expect(imported.rows[0]).toMatchObject({ suggestedAction: 'expense', baseAmount: 0 });
  });
});

describe('начисление участнику', () => {
  const now = new Date().toISOString().slice(0, 7);

  async function start() {
    const ctx = setup();
    const { body } = await ctx.call(1, 'POST', '/api/ledgers', { name: 'Семья', startYm: now });
    const base = `/api/ledgers/${body.id}`;
    const funds = (await ctx.call(1, 'GET', `${base}/funds`)).body as { id: number; name: string }[];
    const fund = funds.find((f) => f.name === 'Прочее')!.id;
    const person = (await ctx.call(1, 'POST', `${base}/members/virtual`, { name: 'Анна' })).body.userId;
    const plan = (amount: number) => ctx.call(1, 'PUT', `${base}/plans/${now}`, { items: [{ fundId: fund, amount }] });
    const state = async () => {
      const summary = (await ctx.call(1, 'GET', `${base}/summary?ym=${now}`)).body;
      return { owed: summary.debts.find((d: any) => d.userId === person).owed, row: summary.report.funds.find((f: any) => f.id === fund) };
    };
    return { ...ctx, base, fund, person, plan, state };
  }

  it('сумма плана идёт в долг, остаток фонда нулевой, запись следует за планом и не дублируется', async () => {
    const { call, base, fund, person, plan, state } = await start();
    await plan(k(50000));
    expect((await call(1, 'PATCH', `${base}/funds/${fund}`, { creditUserId: 99 })).status).toBe(404);
    await call(1, 'PATCH', `${base}/funds/${fund}`, { creditUserId: person });
    expect(await state()).toMatchObject({ owed: k(50000), row: { planned: k(50000), spent: k(50000), balanceAfter: 0 } });
    await state();
    const list = (await call(1, 'GET', `${base}/entries?ym=${now}`)).body;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ autoCredit: 1, paidBy: person });

    await plan(k(70000));
    expect((await state()).owed).toBe(k(70000));
    expect((await call(1, 'GET', `${base}/entries?ym=${now}`)).body).toHaveLength(1);

    expect((await call(1, 'DELETE', `${base}/entries/${list[0].id}`)).status).toBe(400);
    expect((await call(1, 'PUT', `${base}/entries/${list[0].id}`, { date: `${now}-02`, kind: 'expense', amount: k(1), fundId: fund })).status).toBe(400);

    await plan(0);
    expect((await state()).owed).toBe(0);
    await plan(k(30000));
    expect((await state()).owed).toBe(k(30000));

    await call(1, 'PATCH', `${base}/funds/${fund}`, { creditUserId: null });
    expect(await state()).toMatchObject({ owed: 0, row: { spent: 0, balanceAfter: k(30000) } });
  });

  it('новый месяц начисляется сам, закрытый не меняется', async () => {
    const { db, call, base, fund, person, plan, state } = await start();
    await plan(k(100));
    const ledgerId = Number(base.split('/').pop());
    // Включено раньше: месяц начала базы и настройки сдвигаются назад
    const prev = new Date(Date.UTC(Number(now.slice(0, 4)), Number(now.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7);
    db.prepare('UPDATE ledgers SET start_ym = ? WHERE id = ?').run(prev, ledgerId);
    db.prepare('INSERT INTO plans (ledger_id, ym, fund_id, amount) VALUES (?, ?, ?, ?)').run(ledgerId, prev, fund, k(100));
    db.prepare('UPDATE funds SET credit_user_id = ?, credit_from = ? WHERE id = ?').run(person, prev, fund);
    expect((await state()).owed).toBe(k(200));

    await call(1, 'POST', `${base}/months/${prev}/close`);
    db.prepare('UPDATE plans SET amount = ? WHERE ledger_id = ? AND ym = ?').run(k(999), ledgerId, prev);
    expect((await state()).owed).toBe(k(200));
    await call(1, 'PATCH', `${base}/funds/${fund}`, { creditUserId: null });
    expect((await state()).owed).toBe(k(100));
  });

  it('темп не проверяется, а после связи начисление идёт настоящему человеку', async () => {
    const { db, call, base, fund, person, plan, state } = await start();
    await plan(k(100));
    await call(1, 'PATCH', `${base}/funds/${fund}`, { creditUserId: person });
    const ledgerId = Number(base.split('/').pop());
    expect(paceAlerts(db, ledgerId, now, `${now}-27`)).toEqual([]);

    const token = (await call(1, 'POST', `${base}/members/${person}/link-invite`)).body.token;
    await call(2, 'POST', '/api/invites/accept', { token });
    await state().catch(() => null);
    const debts = (await call(1, 'GET', `${base}/summary?ym=${now}`)).body.debts;
    expect(debts.find((d: any) => d.userId === 2).owed).toBe(k(100));
    expect((await call(1, 'GET', `${base}/funds`)).body.find((f: any) => f.id === fund).creditUserId).toBe(2);
    expect((await call(1, 'GET', `${base}/entries?ym=${now}`)).body).toHaveLength(1);
  });
});

describe('статистика', () => {
  it('история доходит до прошлого месяца: незакрытые приходят с closed = false', async () => {
    const { call } = setup();
    const { base } = await ledger(call);
    const ym = new Date().toISOString().slice(0, 7);
    const prev = shiftYmTest(ym, -1);
    const start = shiftYmTest(ym, -2);
    await call(1, 'PATCH', base, { startYm: start });
    // Текущий месяц ещё не кончился
    expect((await call(1, 'POST', `${base}/months/${ym}/close`)).status).toBe(400);
    expect((await call(1, 'POST', `${base}/months/${start}/close`)).status).toBe(200);
    const months = (await call(1, 'GET', `${base}/history`)).body.months.map((m: any) => [m.ym, m.closed]);
    expect(months).toEqual([[start, true], [prev, false]]);
  });
});

describe('переносы остатков и архивация фондов', () => {
  // Октябрь закрыт, ноябрь текущий: так видно и пересчёт закрытых месяцев, и снятие плана
  async function start() {
    const ctx = setup();
    const l = await ledger(ctx.call);
    const call = ctx.call;
    const { base, fund } = l;
    const ym = new Date().toISOString().slice(0, 7);
    const prev = shiftYmTest(ym, -1);
    await call(1, 'PATCH', base, { startYm: prev });
    await call(1, 'PUT', `${base}/plans/${prev}`, { items: [{ fundId: fund('Авто'), amount: k(30_000) }, { fundId: fund('Еда'), amount: k(100_000) }] });
    await call(1, 'POST', `${base}/entries`, { date: `${prev}-05`, kind: 'income', amount: k(500_000) });
    await call(1, 'POST', `${base}/entries`, { date: `${prev}-06`, kind: 'expense', amount: k(10_000), fundId: fund('Авто'), comment: 'мойка' });
    await call(1, 'POST', `${base}/entries`, { date: `${prev}-07`, kind: 'expense', amount: k(5_000), fundId: fund('Авто'), comment: 'омыватель' });
    expect((await call(1, 'POST', `${base}/months/${prev}/close`)).status).toBe(200);
    await call(1, 'PUT', `${base}/plans/${ym}`, { items: [{ fundId: fund('Авто'), amount: k(20_000) }, { fundId: fund('Еда'), amount: k(100_000) }] });
    const report = async (at = ym) => (await call(1, 'GET', `${base}/summary?ym=${at}`)).body.report;
    const balance = async (name: string, at = ym) => (await report(at)).funds.find((f: any) => f.id === fund(name))?.balanceAfter ?? 0;
    return { ...ctx, ...l, ym, prev, report, balance };
  }

  it('перенос остатка меняет только остатки, «Деньги» те же; в закрытом месяце нужен пересчёт', async () => {
    const { call, base, fund, ym, prev, report, balance } = await start();
    const before = await report();
    await call(1, 'POST', `${base}/transfers`, { date: `${ym}-02`, amount: k(7_000), fromFundId: fund('Авто'), toFundId: fund('Еда'), comment: 'лишнее' });
    await call(1, 'POST', `${base}/transfers`, { date: `${ym}-02`, amount: k(3_000), fromFundId: fund('Авто'), toFundId: null });
    const after = await report();
    expect(await balance('Авто')).toBe(k(30_000 - 15_000 + 20_000 - 10_000));
    expect(after.freeAfter - before.freeAfter).toBe(k(3_000));
    expect(after.moneyAfter).toBe(before.moneyAfter);
    expect(after.plannedTotal).toBe(before.plannedTotal);
    expect(after.transfers).toBe(k(3_000));
    // Закрытый месяц: только с согласием, и в журнал
    expect((await call(1, 'POST', `${base}/transfers`, { date: `${prev}-20`, amount: k(1_000), fromFundId: null, toFundId: fund('Еда') })).status).toBe(409);
    const id = (await call(1, 'POST', `${base}/transfers`, { date: `${prev}-20`, amount: k(1_000), fromFundId: null, toFundId: fund('Еда'), recalc: true })).body.id;
    expect((await call(1, 'GET', `${base}/changes`)).body[0]).toEqual(expect.objectContaining({ kind: 'transfer', action: 'create', fundAfter: 'Свободные → Еда' }));
    expect((await call(1, 'DELETE', `${base}/transfers/${id}`)).status).toBe(409);
    expect((await call(1, 'DELETE', `${base}/transfers/${id}?recalc=1`)).status).toBe(200);
    expect((await report(prev)).moneyAfter).toBe(before.moneyAfter - k(20_000 + 100_000 - 0) + k(20_000 + 100_000));
    expect((await call(1, 'POST', `${base}/transfers`, { date: `${ym}-02`, amount: k(1), fromFundId: null, toFundId: null })).status).toBe(400);
  });

  it('оставить историю: операции на месте, план снят, остаток в свободные; отмена всё возвращает', async () => {
    const { call, base, fund, ym, prev, report, balance } = await start();
    const before = await report();
    const preview = (await call(1, 'GET', `${base}/funds/${fund('Авто')}/archive`)).body;
    expect(preview).toEqual(expect.objectContaining({ balance: k(35_000), closedEntries: 2, empty: false }));
    expect((await call(1, 'POST', `${base}/funds/${fund('Авто')}/archive`, { mode: 'keep', balanceToFundId: null })).status).toBe(200);
    const after = await report();
    // План текущего месяца снят (20 000), остаток прошлого (15 000) ушёл в свободные: всего свободные +35 000
    expect(after.freeAfter - before.freeAfter).toBe(k(35_000));
    expect(after.moneyAfter).toBe(before.moneyAfter);
    expect(await balance('Авто')).toBe(0);
    // Прошлый месяц не меняется
    expect((await report(prev)).freeAfter).toBe(before.freeBefore);
    const funds = (await call(1, 'GET', `${base}/funds`)).body;
    expect(funds.find((f: any) => f.id === fund('Авто'))).toEqual(expect.objectContaining({ archived: 1, archive: expect.objectContaining({ mode: 'keep' }) }));
    // Перенос архивации руками не снимается
    const transfer = (await call(1, 'GET', `${base}/transfers`)).body[0];
    expect((await call(1, 'DELETE', `${base}/transfers/${transfer.id}`)).status).toBe(400);
    // Отмена: план и остаток как были
    expect((await call(1, 'POST', `${base}/funds/${fund('Авто')}/restore`, {})).body).toEqual({ skipped: 0 });
    const back = await report();
    expect(back.freeAfter).toBe(before.freeAfter);
    expect(await balance('Авто')).toBe(k(35_000));
    expect((await call(1, 'GET', `${base}/transfers`)).body).toEqual([]);
  });

  it('перенести всё: операции и планы переезжают, свободные ни в одном месяце не меняются; отмена с пересчётом', async () => {
    const { call, base, fund, ym, prev, report, balance } = await start();
    const before = { prev: await report(prev), now: await report() };
    const auto = fund('Авто'), food = fund('Еда');
    expect((await call(1, 'POST', `${base}/funds/${auto}/archive`, { mode: 'move', targetFundId: food })).status).toBe(409);
    expect((await call(1, 'POST', `${base}/funds/${auto}/archive`, { mode: 'move', targetFundId: food, recalc: true })).status).toBe(200);
    expect((await report(prev)).freeAfter).toBe(before.prev.freeAfter);
    expect((await report()).freeAfter).toBe(before.now.freeAfter);
    expect(await balance('Еда')).toBe(k(130_000 - 15_000 + 120_000));
    expect(await balance('Авто')).toBe(0);
    const comments = (await call(1, 'GET', `${base}/entries?ym=${prev}&fundId=${food}`)).body.map((e: any) => e.comment).sort();
    expect(comments).toEqual(['мойка', 'омыватель']);
    // Перенесённые операции закрытого месяца попали в журнал
    expect((await call(1, 'GET', `${base}/changes`)).body.filter((c: any) => c.kind === 'entry' && c.action === 'update')).toHaveLength(2);
    // Одну операцию потом перенесли руками: отмена её не трогает
    const moved = (await call(1, 'GET', `${base}/entries?ym=${prev}&fundId=${food}`)).body.find((e: any) => e.comment === 'омыватель');
    await call(1, 'PUT', `${base}/entries/${moved.id}`, { ...moved, fundId: fund('Такси'), recalc: true });
    expect((await call(1, 'POST', `${base}/funds/${auto}/restore`, {})).status).toBe(409);
    expect((await call(1, 'POST', `${base}/funds/${auto}/restore`, { recalc: true })).body).toEqual({ skipped: 1 });
    expect(await balance('Авто')).toBe(k(35_000 + 5_000));
    expect(await balance('Еда')).toBe(k(200_000));
    expect((await report()).freeAfter).toBe(before.now.freeAfter);
  });

  it('разнести по фондам: план месяца идёт за операциями, остаток в выбранный фонд; пустой фонд архивируется сразу', async () => {
    const { call, base, fund, prev, report, balance } = await start();
    const before = await report();
    const entries = (await call(1, 'GET', `${base}/funds/${fund('Авто')}/archive`)).body.entries;
    const wash = entries.find((e: any) => e.comment === 'мойка').id;
    const res = await call(1, 'POST', `${base}/funds/${fund('Авто')}/archive`, {
      mode: 'split', targetFundId: fund('Такси'), balanceToFundId: fund('Еда'), assignments: [{ entryId: wash, fundId: fund('Еда') }], recalc: true,
    });
    expect(res.status).toBe(200);
    // Фонды-получатели получили операции вместе с планом: их остатки за прошлый месяц не изменились
    expect(await balance('Такси', prev)).toBe(0);
    expect(await balance('Еда', prev)).toBe(k(100_000));
    // План Авто текущего месяца (20 000) снят и ушёл в свободные, остаток прошлого (15 000) переехал в Еду
    expect(await balance('Еда')).toBe(k(200_000 + 15_000));
    expect((await report()).freeAfter).toBe(before.freeAfter + k(20_000));
    expect((await report()).moneyAfter).toBe(before.moneyAfter);
    // Пустой фонд: сразу, и через старый PATCH тоже; с операциями PATCH отказывает
    expect((await call(1, 'POST', `${base}/funds/${fund('Подарки')}/archive`, { mode: 'keep' })).status).toBe(200);
    expect((await call(1, 'PATCH', `${base}/funds/${fund('Подарки')}`, { archived: false })).status).toBe(200);
    expect((await call(1, 'PATCH', `${base}/funds/${fund('Подарки')}`, { archived: true })).status).toBe(200);
    expect((await call(1, 'PATCH', `${base}/funds/${fund('Еда')}`, { archived: true })).status).toBe(400);
  });
});

describe('записи не удаляются', () => {
  it('операция, выплата и корректировка получают отметку и выходят из расчётов', async () => {
    const { db, call } = setup();
    const { base, fund } = await ledger(call);
    const invite = (await call(1, 'POST', `${base}/invites`)).body;
    await call(2, 'POST', '/api/invites/accept', { token: invite.token });
    const income = (await call(1, 'POST', `${base}/entries`, { date: '2026-10-01', kind: 'income', amount: k(1000), earnedBy: 1 })).body.id;
    const expense = (await call(1, 'POST', `${base}/entries`, { date: '2026-10-02', kind: 'expense', amount: k(100), fundId: fund('Еда'), paidBy: 2, tags: ['кофе'] })).body.id;
    const settlement = (await call(1, 'POST', `${base}/settlements`, { userId: 2, date: '2026-10-03', amount: k(40) })).body.id;
    const adjustment = (await call(1, 'POST', `${base}/adjustments`, { date: '2026-10-04', amount: k(5), comment: 'сверка' })).body.id;

    const summary = async () => (await call(1, 'GET', `${base}/summary?ym=2026-10`)).body;
    expect((await summary()).debts.find((d: any) => d.userId === 2).owed).toBe(k(60));
    expect((await call(1, 'DELETE', `${base}/settlements/${settlement}`)).status).toBe(200);
    expect((await summary()).debts.find((d: any) => d.userId === 2).owed).toBe(k(100));
    expect((await call(1, 'DELETE', `${base}/entries/${expense}`)).status).toBe(200);
    expect((await call(1, 'DELETE', `${base}/entries/${income}`)).status).toBe(200);
    expect((await call(1, 'DELETE', `${base}/adjustments/${adjustment}`)).status).toBe(200);

    const { report, debts } = await summary();
    expect(report).toMatchObject({ income: 0, spentTotal: 0, adjustments: 0 });
    expect(debts.every((d: any) => d.owed === 0)).toBe(true);
    expect((await call(1, 'GET', `${base}/entries?ym=2026-10`)).body).toEqual([]);
    expect((await call(1, 'GET', `${base}/settlements`)).body).toEqual([]);
    expect((await call(1, 'GET', `${base}/adjustments`)).body).toEqual([]);
    expect((await call(1, 'GET', `${base}/incomes`)).body).toEqual([]);
    expect((await call(1, 'GET', `${base}/tags/stats`)).body.rows).toEqual([]);
    expect((await call(1, 'GET', `${base}/tags`)).body[0].count).toBe(0);
    expect((await call(1, 'PUT', `${base}/entries/${expense}`, { date: '2026-10-02', kind: 'expense', amount: k(1), fundId: fund('Еда') })).status).toBe(404);
    expect((await call(1, 'DELETE', `${base}/entries/${expense}`)).status).toBe(404);

    for (const [table, id] of [['entries', expense], ['entries', income], ['settlements', settlement], ['adjustments', adjustment]] as const) {
      const row = db.prepare(`SELECT inactive_at FROM ${table} WHERE id = ?`).get(id) as { inactive_at: string };
      expect(row.inactive_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    }
    const firstMark = (db.prepare('SELECT inactive_at FROM settlements WHERE id = ?').get(settlement) as any).inactive_at;
    await call(1, 'DELETE', `${base}/settlements/${settlement}`);
    expect((db.prepare('SELECT inactive_at FROM settlements WHERE id = ?').get(settlement) as any).inactive_at).toBe(firstMark);
  });

  it('убранный участник теряет доступ, а новое приглашение его возвращает', async () => {
    const { db, call } = setup();
    const { base } = await ledger(call);
    const invite = async () => (await call(1, 'POST', `${base}/invites`)).body.token;
    await call(2, 'POST', '/api/invites/accept', { token: await invite() });
    expect((await call(1, 'DELETE', `${base}/members/2`)).status).toBe(200);
    expect((await call(2, 'GET', `${base}/funds`)).status).toBe(403);
    expect((await call(2, 'GET', '/api/me')).body.ledgers).toEqual([]);
    expect((await call(1, 'GET', `${base}/members`)).body.map((m: any) => m.userId)).toEqual([1]);
    expect((db.prepare('SELECT inactive_at FROM members WHERE user_id = 2').get() as any).inactive_at).toBeTruthy();

    await call(2, 'POST', '/api/invites/accept', { token: await invite() });
    expect((await call(2, 'GET', `${base}/funds`)).status).toBe(200);
  });

  it('удалённый тег скрыт, его можно создать снова, виртуальный участник остаётся в базе после связи', async () => {
    const { db, call } = setup();
    const { base, fund } = await ledger(call);
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-02', kind: 'expense', amount: k(100), fundId: fund('Еда'), tags: ['кофе'] });
    const tag = (await call(1, 'GET', `${base}/tags`)).body[0];
    await call(1, 'DELETE', `${base}/tags/${tag.id}`);
    expect((await call(1, 'GET', `${base}/tags`)).body).toEqual([]);
    expect((await call(1, 'GET', `${base}/entries?ym=2026-10`)).body[0].tags).toEqual([]);
    expect((await call(1, 'GET', `${base}/tags/stats`)).body.untagged).toEqual([{ ym: '2026-10', total: k(100) }]);
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-03', kind: 'expense', amount: k(100), fundId: fund('Еда'), tags: ['кофе'] });
    expect((await call(1, 'GET', `${base}/tags`)).body.map((t: any) => t.name)).toEqual(['кофе']);

    const virtual = (await call(1, 'POST', `${base}/members/virtual`, { name: 'Анна' })).body.userId;
    const token = (await call(1, 'POST', `${base}/invites`)).body.token;
    await call(2, 'POST', '/api/invites/accept', { token });
    await call(1, 'POST', `${base}/members/${virtual}/link`, { userId: 2 });
    expect((await call(1, 'GET', `${base}/members`)).body.map((m: any) => m.userId).sort()).toEqual([1, 2]);
    expect((db.prepare('SELECT inactive_at FROM members WHERE user_id = ?').get(virtual) as any).inactive_at).toBeTruthy();
    expect(db.prepare('SELECT 1 x FROM users WHERE id = ?').get(virtual)).toBeTruthy();
  });
});

describe('настройки базы', () => {
  it('дробная часть сумм: по курсу, без дробных и с дробными', async () => {
    const { call } = setup();
    const { base } = await ledger(call);
    // Тенге дешевле 0.1 доллара: по умолчанию без дробных
    expect((await call(1, 'GET', '/api/me')).body.ledgers[0]).toMatchObject({ decimalsMode: 'auto', autoDecimals: 0, decimals: 0 });
    expect((await call(1, 'PATCH', base, { decimals: 2 })).status).toBe(200);
    expect((await call(1, 'GET', '/api/me')).body.ledgers[0]).toMatchObject({ decimalsMode: 2, decimals: 2 });
    expect((await call(1, 'PATCH', base, { decimals: 'auto' })).status).toBe(200);
    expect((await call(1, 'GET', '/api/me')).body.ledgers[0]).toMatchObject({ decimalsMode: 'auto', decimals: 0 });
    expect((await call(1, 'PATCH', base, { decimals: 1 })).status).toBe(400);
  });

  it('заблокированная база только читается', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    await call(1, 'PUT', `${base}/plans/2026-10`, { items: [{ fundId: fund('Еда'), amount: k(100) }] });
    expect((await call(1, 'PATCH', base, { locked: true })).status).toBe(200);
    expect((await call(1, 'GET', '/api/me')).body.ledgers[0]).toMatchObject({ locked: true });

    const blocked = await call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(10), fundId: fund('Еда') });
    expect(blocked.status).toBe(423);
    expect(blocked.body.error).toMatch(/заблокирован/);
    expect((await call(1, 'POST', `${base}/adjustments`, { date: '2026-10-05', amount: k(1), comment: 'x' })).status).toBe(423);
    expect((await call(1, 'PATCH', base, { name: 'Другое' })).status).toBe(423);
    expect((await call(1, 'GET', `${base}/summary?ym=2026-10`)).status).toBe(200);
    // Оформление личное и от блокировки базы не зависит
    expect((await call(1, 'PATCH', '/api/me', { theme: 'ocean', design: 'unlocked' })).status).toBe(200);
    expect((await call(1, 'GET', '/api/me')).body.user).toMatchObject({ theme: 'ocean', design: 'unlocked' });
    expect((await call(2, 'GET', '/api/me')).body.user).toMatchObject({ theme: 'sky', themeMode: 'telegram', design: '' });
    expect((await call(1, 'PATCH', '/api/me', { design: 'другой' })).status).toBe(400);
    expect((await call(1, 'PATCH', '/api/me', { theme: 'нет такой' })).status).toBe(400);

    expect((await call(1, 'PATCH', base, { locked: false })).status).toBe(200);
    expect((await call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(10), fundId: fund('Еда') })).status).toBe(200);
  });
});

describe('корректировки', () => {
  it('правятся с тегами, а в закрытом месяце меняются только причина и теги', async () => {
    const { call } = setup();
    const { base } = await ledger(call);
    const { body } = await call(1, 'POST', `${base}/adjustments`, { date: '2026-10-04', amount: k(5), comment: 'сверка', tags: ['#Кешбек'] });
    const list = async () => (await call(1, 'GET', `${base}/adjustments`)).body;
    expect(await list()).toEqual([{ id: body.id, date: '2026-10-04', amount: k(5), comment: 'сверка', closed: false, tags: ['кешбек'] }]);

    expect((await call(1, 'PUT', `${base}/adjustments/${body.id}`, { date: '2026-10-10', amount: k(-7), comment: 'пересчёт', tags: ['касса'] })).status).toBe(200);
    expect(await list()).toMatchObject([{ date: '2026-10-10', amount: k(-7), comment: 'пересчёт', tags: ['касса'] }]);
    const free = async () => (await call(1, 'GET', `${base}/summary?ym=2026-10`)).body.report.adjustments;
    expect(await free()).toBe(k(-7));
    const tags = (await call(1, 'GET', `${base}/tags`)).body;
    expect(tags.find((t: any) => t.name === 'касса').count).toBe(1);
    expect(tags.find((t: any) => t.name === 'кешбек').count).toBe(0);

    await call(1, 'POST', `${base}/months/2026-10/close`);
    expect((await list())[0].closed).toBe(true);
    expect((await call(1, 'PUT', `${base}/adjustments/${body.id}`, { date: '2026-10-10', amount: k(-8), comment: 'пересчёт', tags: [] })).status).toBe(409);
    expect((await call(1, 'PUT', `${base}/adjustments/${body.id}`, { date: '2026-11-01', amount: k(-7), comment: 'пересчёт', tags: [] })).status).toBe(409);
    expect((await call(1, 'PUT', `${base}/adjustments/${body.id}`, { date: '2026-10-10', amount: k(-7), comment: 'кешбек', tags: ['кешбек'] })).status).toBe(200);
    expect(await list()).toMatchObject([{ amount: k(-7), comment: 'кешбек', tags: ['кешбек'] }]);
    expect(await free()).toBe(k(-7));

    // С согласием на пересчёт закрытый месяц меняется, а остаётся закрытым
    expect((await call(1, 'PUT', `${base}/adjustments/${body.id}`, { date: '2026-10-12', amount: k(20), comment: 'кешбек', tags: ['кешбек'], recalc: true })).status).toBe(200);
    expect(await free()).toBe(k(20));
    expect((await list())[0]).toMatchObject({ date: '2026-10-12', closed: true });
    expect((await call(1, 'PUT', `${base}/adjustments/${body.id}`, { date: '2026-09-30', amount: k(20), comment: 'кешбек', tags: [], recalc: true })).status).toBe(400);
  });

  it('операцию закрытого месяца администратор меняет и удаляет с пересчётом', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    const invite = (await call(1, 'POST', `${base}/invites`)).body;
    await call(2, 'POST', '/api/invites/accept', { token: invite.token });
    const own = (await call(2, 'POST', `${base}/entries`, { date: '2026-10-02', kind: 'expense', amount: k(50), fundId: fund('Еда') })).body.id;
    const id = (await call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(100), fundId: fund('Еда') })).body.id;
    await call(1, 'POST', `${base}/months/2026-10/close`);
    const spent = async () => (await call(1, 'GET', `${base}/summary?ym=2026-10`)).body.report.spentTotal;
    const edit = (user: number, entry: number, recalc?: boolean) =>
      call(user, 'PUT', `${base}/entries/${entry}`, { date: '2026-10-05', kind: 'expense', amount: k(300), fundId: fund('Еда'), ...(recalc ? { recalc } : {}) });

    expect((await call(1, 'GET', `${base}/entries?ym=2026-10`)).body[0].closed).toBe(true);
    expect((await edit(1, id)).status).toBe(409);
    expect((await edit(2, own, true)).status).toBe(409);
    expect((await edit(1, id, true)).status).toBe(200);
    expect(await spent()).toBe(k(350));
    expect((await call(1, 'DELETE', `${base}/entries/${id}`)).status).toBe(409);
    expect((await call(1, 'DELETE', `${base}/entries/${id}?recalc=1`)).status).toBe(200);
    expect(await spent()).toBe(k(50));
  });
});

describe('журнал изменений закрытых месяцев', () => {
  it('записывает правку, удаление и добавление и откатывает их', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    const id = (await call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(100), fundId: fund('Еда'), comment: 'рынок', tags: ['овощи'] })).body.id;
    const open = (await call(1, 'POST', `${base}/entries`, { date: '2026-10-06', kind: 'expense', amount: k(10), fundId: fund('Еда') })).body.id;
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-07', kind: 'expense', amount: k(1), fundId: fund('Еда') });
    await call(1, 'POST', `${base}/months/2026-10/close`);
    const spent = async () => (await call(1, 'GET', `${base}/summary?ym=2026-10`)).body.report.spentTotal;
    // Добавления до закрытия тоже в журнале; дальше смотрим только новые изменения
    const everything = async () => (await call(1, 'GET', `${base}/changes`)).body;
    const since = (await everything())[0].id;
    const changes = async () => (await everything()).filter((c: any) => c.id > since);
    expect(await changes()).toEqual([]);

    await call(1, 'PUT', `${base}/entries/${id}`, { date: '2026-10-05', kind: 'expense', amount: k(300), fundId: fund('Еда'), comment: 'рынок', tags: ['фрукты'], recalc: true });
    await call(1, 'DELETE', `${base}/entries/${open}?recalc=1`);
    const added = (await call(1, 'POST', `${base}/adjustments`, { date: '2026-10-08', amount: k(5), comment: 'сверка', recalc: true })).body.id;
    expect(await spent()).toBe(k(301));
    const [create, remove, edit] = await changes();
    expect(edit).toMatchObject({ kind: 'entry', action: 'update', userName: expect.any(String), fundBefore: 'Еда', before: { amount: k(100), tags: ['овощи'] }, after: { amount: k(300), tags: ['фрукты'] } });
    expect(remove).toMatchObject({ action: 'delete', after: null });
    expect(create).toMatchObject({ kind: 'adjustment', action: 'create', before: null, recordId: added });

    // Откат правки, после которой запись меняли снова, запрещён
    await call(1, 'PUT', `${base}/entries/${id}`, { date: '2026-10-05', kind: 'expense', amount: k(400), fundId: fund('Еда'), comment: 'рынок', tags: ['фрукты'], recalc: true });
    expect((await call(1, 'POST', `${base}/changes/${edit.id}/revert`)).status).toBe(400);
    const latest = (await changes())[0];
    expect((await call(1, 'POST', `${base}/changes/${latest.id}/revert`, { recalc: true })).status).toBe(200);
    expect((await call(1, 'POST', `${base}/changes/${edit.id}/revert`, { recalc: true })).status).toBe(200);
    expect((await call(1, 'POST', `${base}/changes/${edit.id}/revert`)).status).toBe(400);
    expect((await call(1, 'POST', `${base}/changes/${remove.id}/revert`, { recalc: true })).status).toBe(200);
    expect((await call(1, 'POST', `${base}/changes/${create.id}/revert`, { recalc: true })).status).toBe(200);
    expect(await spent()).toBe(k(111));
    expect((await call(1, 'GET', `${base}/entries?ym=2026-10`)).body.find((e: any) => e.id === id).tags).toEqual(['овощи']);
    expect((await call(1, 'GET', `${base}/adjustments`)).body).toEqual([]);
    expect((await changes()).every((c: any) => c.revertedAt)).toBe(true);
  });
});

describe('отмена любого изменения', () => {
  it('ответ на запись несёт номер изменения, участник отменяет свою операцию, но не чужую', async () => {
    const { app, call } = setup();
    const { base, fund } = await ledger(call);
    const invite = (await call(1, 'POST', `${base}/invites`)).body;
    await call(2, 'POST', '/api/invites/accept', { token: invite.token });
    const send = (user: number, method: 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) =>
      app.inject({ method, url, headers: { 'x-dev-user': String(user) }, ...(payload ? { payload } : {}) });
    const spent = async () => (await call(1, 'GET', `${base}/summary?ym=2026-11`)).body.report.spentTotal;

    // Добавление в открытом месяце тоже попадает в журнал, номер приходит в заголовке
    const added = await send(2, 'POST', `${base}/entries`, { date: '2026-11-02', kind: 'expense', amount: k(10), fundId: fund('Еда') });
    const changeId = Number(added.headers['x-change-id']);
    expect(changeId).toBeGreaterThan(0);
    const admins = await send(1, 'POST', `${base}/entries`, { date: '2026-11-02', kind: 'expense', amount: k(5), fundId: fund('Еда') });
    expect(await spent()).toBe(k(15));
    // Чтение номера не даёт
    expect((await app.inject({ method: 'GET', url: `${base}/entries?ym=2026-11`, headers: { 'x-dev-user': '1' } })).headers['x-change-id']).toBeUndefined();

    expect((await call(2, 'POST', `${base}/changes/${admins.headers['x-change-id']}/revert`)).status).toBe(403);
    expect((await call(2, 'POST', `${base}/changes/${changeId}/revert`)).status).toBe(200);
    expect(await spent()).toBe(k(5));
    expect((await call(2, 'POST', `${base}/changes/${changeId}/revert`)).status).toBe(400);

    // Правка и удаление тоже отменяются: запись возвращается как была
    const id = admins.json().id;
    const edited = await send(1, 'PUT', `${base}/entries/${id}`, { date: '2026-11-02', kind: 'expense', amount: k(7), fundId: fund('Еда') });
    expect((await call(1, 'POST', `${base}/changes/${edited.headers['x-change-id']}/revert`)).status).toBe(200);
    expect(await spent()).toBe(k(5));
    const removed = await send(1, 'DELETE', `${base}/entries/${id}`);
    expect(await spent()).toBe(0);
    expect((await call(1, 'POST', `${base}/changes/${removed.headers['x-change-id']}/revert`)).status).toBe(200);
    expect(await spent()).toBe(k(5));
  });
});

describe('виртуальные участники', () => {
  async function start() {
    const ctx = setup();
    const l = await ledger(ctx.call);
    const virtual = (await ctx.call(1, 'POST', `${l.base}/members/virtual`, { name: 'Анна' })).body.userId;
    await ctx.call(1, 'POST', `${l.base}/entries`, { date: '2026-10-05', kind: 'income', amount: k(500), earnedBy: virtual });
    await ctx.call(1, 'POST', `${l.base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(100), fundId: l.fund('Еда'), paidBy: virtual });
    await ctx.call(1, 'POST', `${l.base}/settlements`, { userId: virtual, date: '2026-10-06', amount: k(40) });
    return { ...ctx, ...l, virtual };
  }
  const debt = async (call: any, base: string, id: number) => (await call(1, 'GET', `${base}/summary?ym=2026-10`)).body.debts.find((d: any) => d.userId === id)?.owed;

  it('копит доходы и долги, но не входит и не становится админом', async () => {
    const { call, base, virtual } = await start();
    expect(virtual).toBeLessThan(0);
    expect(await debt(call, base, virtual)).toBe(k(60));
    expect((await call(1, 'PATCH', `${base}/members/${virtual}`, { role: 'admin' })).status).toBe(400);
    expect((await call(2, 'POST', `${base}/members/virtual`, { name: 'Чужой' })).status).toBe(403);
    // Заголовок с минусом не считается входом
    const res = await call(1, 'GET', `${base}/members`);
    expect(res.body.some((m: any) => m.userId === virtual && m.name === 'Анна')).toBe(true);
  });

  it('показывает аккаунт настоящего участника, а у виртуального его нет', async () => {
    const { db, call, base, virtual } = await start();
    const members = async () => (await call(1, 'GET', `${base}/members`)).body;
    expect((await members()).find((m: any) => m.userId === 1).account).toBe('Тест 1');
    db.prepare('UPDATE users SET username = ? WHERE id = 1').run('igor');
    expect((await members()).find((m: any) => m.userId === 1).account).toBe('@igor');
    expect((await members()).find((m: any) => m.userId === virtual).account).toBeNull();
  });

  it('связывается по одноразовой ссылке и передаёт историю', async () => {
    const { call, base, virtual } = await start();
    const invite = (await call(1, 'POST', `${base}/members/${virtual}/link-invite`)).body;
    expect((await call(2, 'POST', '/api/invites/accept', { token: invite.token })).status).toBe(200);

    const members = (await call(1, 'GET', `${base}/members`)).body;
    expect(members.find((m: any) => m.userId === 2).name).toBe('Анна');
    expect(members.some((m: any) => m.userId === virtual)).toBe(false);
    expect(await debt(call, base, 2)).toBe(k(60));
    const incomes = (await call(1, 'GET', `${base}/incomes`)).body;
    expect(incomes).toMatchObject([{ userId: 2, total: k(500) }]);
    expect((await call(3, 'POST', '/api/invites/accept', { token: invite.token })).status).toBe(404);
  });

  it('связывается с уже вступившим участником, чужую базу не трогает', async () => {
    const { call, base, virtual } = await start();
    const invite = (await call(1, 'POST', `${base}/invites`)).body;
    await call(2, 'POST', '/api/invites/accept', { token: invite.token });
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-07', kind: 'expense', amount: k(10), fundId: (await call(1, 'GET', `${base}/funds`)).body[0].id, paidBy: 2 });

    expect((await call(2, 'POST', `${base}/members/${virtual}/link`, { userId: 2 })).status).toBe(403);
    expect((await call(1, 'POST', `${base}/members/${virtual}/link`, { userId: 99 })).status).toBe(404);
    expect((await call(1, 'POST', `${base}/members/2/link`, { userId: 1 })).status).toBe(400);

    const other = (await call(5, 'POST', '/api/ledgers', { name: 'Чужая', startYm: '2026-10' }));
    expect(other.status).toBe(403);
    expect((await call(1, 'POST', `${base}/members/${virtual}/link`, { userId: 2 })).status).toBe(200);
    expect(await debt(call, base, 2)).toBe(k(70));
    expect((await call(1, 'GET', `${base}/members`)).body.map((m: any) => m.userId).sort()).toEqual([1, 2]);
    expect((await call(1, 'POST', `${base}/members/${virtual}/link`, { userId: 2 })).status).toBe(404);
  });
});

describe('доходы участников', () => {
  it('привязывает доход к участнику из формы и выписки и считает по месяцам', async () => {
    const { db, call } = setup();
    const { base, fund } = await ledger(call);
    const invite = (await call(1, 'POST', `${base}/invites`)).body;
    await call(2, 'POST', '/api/invites/accept', { token: invite.token });
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'income', amount: k(1000), earnedBy: 1 });
    const second = (await call(1, 'POST', `${base}/entries`, { date: '2026-10-06', kind: 'income', amount: k(300), earnedBy: 2 })).body.id;
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-07', kind: 'income', amount: k(50) });
    expect((await call(1, 'POST', `${base}/entries`, { date: '2026-10-07', kind: 'income', amount: k(50), earnedBy: 99 })).status).toBe(404);
    // У расхода поле не сохраняется, а долг участника доход не создаёт
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-08', kind: 'expense', amount: k(10), fundId: fund('Еда'), earnedBy: 2 });

    const ledgerId = Number(base.split('/').pop());
    const row: StatementRow = { hash: 'i', bank: 'kaspi', account: '1', date: '2026-11-02', amount: k(70), currency: 'KZT', op: 'Пополнение', details: 'ТОО', pending: false };
    const batch = await createImportFromRows(db, async () => new Map(), ledgerId, 1, ['a.pdf'], [row], []);
    const rowId = (await call(1, 'GET', `${base}/imports/${batch}`)).body.rows[0].id;
    await call(1, 'POST', `${base}/imports/${batch}/decide`, { decisions: [{ rowId, action: 'income', earnedBy: 2 }] });

    const stats = (await call(1, 'GET', `${base}/incomes`)).body;
    const total = (ym: string, userId: number | null) => stats.find((r: any) => r.ym === ym && r.userId === userId)?.total;
    expect([total('2026-10', 1), total('2026-10', 2), total('2026-10', null), total('2026-11', 2)]).toEqual([k(1000), k(300), k(50), k(70)]);
    expect((await call(2, 'GET', `${base}/incomes`)).status).toBe(200);
    expect((await call(3, 'GET', `${base}/incomes`)).status).toBe(403);

    const list = (await call(1, 'GET', `${base}/entries?ym=2026-10`)).body;
    expect(list.find((e: any) => e.id === second).earnedBy).toBe(2);
    expect(list.find((e: any) => e.kind === 'expense').earnedBy).toBeNull();
    const debts = (await call(1, 'GET', `${base}/summary?ym=2026-10`)).body.debts;
    expect(debts.every((d: any) => d.owed === 0)).toBe(true);
  });
});

describe('предупреждение о темпе трат', () => {
  it('каждый день сравнивает остаток с 90% плана на оставшиеся дни и отключается галочкой', async () => {
    const { db, call } = setup();
    const { base, fund } = await ledger(call);
    const id = Number(base.split('/').pop());
    await call(1, 'PUT', `${base}/plans/2026-10`, { items: [{ fundId: fund('Еда'), amount: k(100000) }, { fundId: fund('Кафе'), amount: k(100000) }] });
    const spend = (date: string, name: string, amount: number) => call(1, 'POST', `${base}/entries`, { date, kind: 'expense', amount: k(amount), fundId: fund(name) });
    await spend('2026-10-05', 'Еда', 40000);
    await spend('2026-10-05', 'Кафе', 20000);
    await spend('2026-10-09', 'Кафе', 50000);

    // До трат предупреждать не о чем, траты после сегодняшнего дня не учитываются
    expect(paceAlerts(db, id, '2026-10', '2026-10-04')).toEqual([]);
    // 5 октября: на 26 дней по плану 83 871, 90% это 75 484. У Еды осталось 60 000, у Кафе 80 000
    expect(paceAlerts(db, id, '2026-10', '2026-10-05')).toMatchObject([{ name: 'Еда', day: 5, daysLeft: 26, left: k(60000), need: 8387097, runOutDay: 13 }]);
    // 16 октября: на 15 дней по плану 48 387, Еде 60 000 хватает, у Кафе осталось 30 000
    expect(paceAlerts(db, id, '2026-10', '2026-10-16')).toMatchObject([{ name: 'Кафе', left: k(30000), runOutDay: 23 }]);
    expect(paceAlerts(db, id, '2026-11', '2026-10-16')).toEqual([]);

    await call(1, 'PATCH', `${base}/funds/${fund('Кафе')}`, { paceAlert: false });
    expect(paceAlerts(db, id, '2026-10', '2026-10-16')).toEqual([]);
    await call(1, 'PATCH', `${base}/funds/${fund('Кафе')}`, { paceAlert: true });

    await spend('2026-10-10', 'Кафе', 30000);
    expect(paceAlerts(db, id, '2026-10', '2026-10-16')[0].runOutDay).toBeNull();

    // Пример из задачи: 10 ноября, план 30 000, на 20 дней по плану 20 000, предупреждение при остатке меньше 18 000
    await call(1, 'PUT', `${base}/plans/2026-11`, { items: [{ fundId: fund('Еда'), amount: k(30000) }] });
    await spend('2026-11-03', 'Еда', 11999);
    expect(paceAlerts(db, id, '2026-11', '2026-11-10')).toEqual([]);
    await spend('2026-11-04', 'Еда', 2);
    expect(paceAlerts(db, id, '2026-11', '2026-11-10')).toMatchObject([{ name: 'Еда', left: k(17999), need: k(20000) }]);

    await call(1, 'POST', `${base}/months/2026-10/close`);
    expect(paceAlerts(db, id, '2026-10', '2026-10-16')).toEqual([]);
  });
});

describe('теги', () => {
  const row = (hash: string, details: string, over: Partial<StatementRow> = {}): StatementRow => ({
    hash, bank: 'kaspi', account: '1', date: '2026-10-10', amount: -100000, currency: 'KZT', op: 'Покупка', details, pending: false, ...over,
  });

  it('приводятся к одному виду, попадают в статистику и не меняют суммы', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    const first = await call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(1000), fundId: fund('Еда'), comment: 'Рынок', tags: [' #Дети ', 'дети', 'Отпуск'] });
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-06', kind: 'expense', amount: k(500), fundId: fund('Еда') });
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-07', kind: 'expense', amount: -k(200), fundId: fund('Еда'), tags: ['дети'] });
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-07', kind: 'income', amount: k(9000), tags: ['дети'] });

    const list = (await call(1, 'GET', `${base}/entries?ym=2026-10`)).body;
    expect(list.find((e: any) => e.id === first.body.id).tags.sort()).toEqual(['дети', 'отпуск']);
    // Теги есть и у доходов, но статистика тегов считает только траты
    expect(list.find((e: any) => e.kind === 'income').tags).toEqual(['дети']);

    const stats = (await call(1, 'GET', `${base}/tags/stats`)).body;
    expect(stats.rows.find((r: any) => r.name === 'дети').total).toBe(k(800));
    expect(stats.untagged).toEqual([{ ym: '2026-10', total: k(500) }]);

    const tags = (await call(1, 'GET', `${base}/tags`)).body;
    const kids = tags.find((t: any) => t.name === 'дети');
    expect((await call(1, 'GET', `${base}/entries?ym=2026-10&tagId=${kids.id}`)).body).toHaveLength(3);
    const { report } = (await call(1, 'GET', `${base}/summary?ym=2026-10`)).body;
    expect(report.spentTotal).toBe(k(1300));
  });

  it('правка без поля тегов их не стирает, удаление операции снимает тег', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    const { body } = await call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(100), fundId: fund('Еда'), tags: ['кофе'] });
    await call(1, 'PUT', `${base}/entries/${body.id}`, { date: '2026-10-05', kind: 'expense', amount: k(200), fundId: fund('Еда') });
    expect((await call(1, 'GET', `${base}/entries?ym=2026-10`)).body[0].tags).toEqual(['кофе']);
    await call(1, 'DELETE', `${base}/entries/${body.id}`);
    expect((await call(1, 'GET', `${base}/tags`)).body[0].count).toBe(0);
  });

  it('переименование объединяет теги, управлять ими может только администратор', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(100), fundId: fund('Еда'), tags: ['кофе', 'кафе'] });
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-06', kind: 'expense', amount: k(100), fundId: fund('Еда'), tags: ['кафе'] });
    const tags = (await call(1, 'GET', `${base}/tags`)).body;
    const coffee = tags.find((t: any) => t.name === 'кофе');
    const invite = (await call(1, 'POST', `${base}/invites`)).body;
    await call(2, 'POST', '/api/invites/accept', { token: invite.token });
    expect((await call(2, 'DELETE', `${base}/tags/${coffee.id}`)).status).toBe(403);

    expect((await call(1, 'PATCH', `${base}/tags/${coffee.id}`, { name: 'Кафе' })).status).toBe(200);
    expect((await call(1, 'GET', `${base}/tags`)).body.map((t: any) => [t.name, t.count])).toEqual([['кафе', 2]]);
  });

  it('ручная операция получает теги прошлой с тем же комментарием', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    await call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(100), fundId: fund('Спорт'), comment: 'Бассейн', tags: ['здоровье'] });
    const res = (await call(1, 'GET', `${base}/tags/suggest?fundId=${fund('Спорт')}&text=${encodeURIComponent('бассейн')}`)).body;
    expect(res).toEqual({ auto: ['здоровье'], frequent: ['здоровье'] });
    expect((await call(1, 'GET', `${base}/tags/suggest?text=${encodeURIComponent('другое')}`)).body.auto).toEqual([]);
  });

  it('выписка: теги новому продавцу даёт AI, затем они берутся из истории', async () => {
    const { db, call } = setup();
    const { base, fund } = await ledger(call);
    const ledgerId = Number(base.split('/').pop());
    const asked: string[][] = [];
    const suggester = async (merchants: string[]) => {
      asked.push(merchants);
      return new Map(merchants.map((m) => [m, { fundId: fund('Кафе'), tags: ['Кофе', 'Кафе'] }]));
    };
    const first = await createImportFromRows(db, suggester, ledgerId, 1, ['a.pdf'], [row('a', 'COFFEE BOOM')], []);
    const batch = (await call(1, 'GET', `${base}/imports/${first}`)).body;
    // Тег, повторяющий название фонда, отбрасывается
    expect(batch.rows[0].suggestedTags).toEqual(['кофе']);
    await call(1, 'POST', `${base}/imports/${first}/decide`, {
      decisions: [{ rowId: batch.rows[0].id, action: 'expense', tags: ['кофе'], parts: [{ fundId: fund('Кафе'), amount: 60000 }, { fundId: fund('Еда'), amount: 40000 }] }],
    });
    expect((await call(1, 'GET', `${base}/entries?ym=2026-10`)).body.every((e: any) => e.tags[0] === 'кофе')).toBe(true);

    const second = await createImportFromRows(db, suggester, ledgerId, 1, ['b.pdf'], [row('b', 'COFFEE BOOM', { date: '2026-10-11' })], []);
    expect((await call(1, 'GET', `${base}/imports/${second}`)).body.rows[0].suggestedTags).toEqual(['кофе']);
    expect(asked).toHaveLength(1);
  });
});

describe('операции в обработке', () => {
  const stmtRow = (over: Partial<StatementRow>): StatementRow => ({
    hash: 'h1', bank: 'freedom', account: '1111', date: '2026-10-30', amount: -50000, currency: 'KZT', op: 'Сумма в обработке', details: 'OZON ALMATY KZ', pending: true, ...over,
  });

  async function start() {
    const ctx = setup();
    const l = await ledger(ctx.call);
    const ledgerId = Number(l.base.split('/').pop());
    const upload = (rows: StatementRow[]) => createImportFromRows(ctx.db, async () => new Map(), ledgerId, 1, ['test.pdf'], rows, []);
    return { ...ctx, ...l, upload };
  }

  it('внесённая операция в обработке не дублируется, когда банк её проводит', async () => {
    const { call, base, fund, upload } = await start();
    const first = await upload([stmtRow({})]);
    const batch = (await call(1, 'GET', `${base}/imports/${first}`)).body;
    expect(batch.rows).toHaveLength(1);
    await call(1, 'POST', `${base}/imports/${first}/decide`, {
      decisions: [{ rowId: batch.rows[0].id, action: 'expense', parts: [{ fundId: fund('Еда'), amount: 50000 }] }],
    });

    const finalRow = stmtRow({ hash: 'h2', date: '2026-10-31', op: 'Покупка', pending: false });
    const second = (await call(1, 'GET', `${base}/imports/${await upload([finalRow])}`)).body;
    // Проведённая операция видна, но сразу отмечена «Пропустить»
    expect(second.rows).toMatchObject([{ suggestedAction: 'skip' }]);
    expect(second.rows[0].hint).toContain('в обработке');
    expect(second.warnings.join(' ')).toContain('Проведены банком');
    await call(1, 'POST', `${base}/imports/${second.id}/decide`, { decisions: [{ rowId: second.rows[0].id, action: 'skip' }] });

    const third = (await call(1, 'GET', `${base}/imports/${await upload([finalRow])}`)).body;
    expect(third.rows).toMatchObject([{ suggestedAction: 'skip' }]);
    expect(third.rows[0].hint).toContain('Уже была в выписке');
    const { report } = (await call(1, 'GET', `${base}/summary?ym=2026-10`)).body;
    expect(report.spentTotal).toBe(50000);
  });

  it('выписку можно отменить целиком до отправки и вернуть на проверку', async () => {
    const { call, base, upload } = await start();
    const id = await upload([stmtRow({ hash: 'c1', op: 'Покупка', pending: false }), stmtRow({ hash: 'c2', date: '2026-10-29', op: 'Покупка', pending: false })]);
    expect((await call(1, 'GET', `${base}/imports`)).body).toHaveLength(1);
    expect((await call(1, 'POST', `${base}/imports/${id}/cancel`)).body).toEqual({ rows: 2 });
    expect((await call(1, 'GET', `${base}/imports/sent`)).body).toMatchObject([{ id, cancelled: true, skipped: 2 }]);
    // Ничего не ждёт проверки и ничего не попало в учёт
    expect((await call(1, 'GET', `${base}/imports`)).body).toEqual([]);
    expect((await call(1, 'GET', `${base}/summary?ym=2026-10`)).body.report.spentTotal).toBe(0);
    expect((await call(1, 'POST', `${base}/imports/${id}/cancel`)).status).toBe(400);
    expect((await call(1, 'GET', `${base}/imports/sent`)).body).toMatchObject([{ id, skipped: 2, posted: 0 }]);
    // Возврат из отправленных снова даёт проверить все строки
    expect((await call(1, 'POST', `${base}/imports/${id}/revert`)).body).toMatchObject({ rows: 2, entries: 0 });
    expect((await call(1, 'GET', `${base}/imports/${id}`)).body.rows).toHaveLength(2);
  });

  it('другая сумма или дальняя дата считаются новой операцией', async () => {
    const { call, base, upload } = await start();
    await upload([stmtRow({})]);
    const other = stmtRow({ hash: 'h3', amount: -49000, op: 'Покупка', pending: false });
    const far = stmtRow({ hash: 'h4', date: '2026-12-01', op: 'Покупка', pending: false });
    const batch = (await call(1, 'GET', `${base}/imports/${await upload([other, far])}`)).body;
    expect(batch.rows).toHaveLength(2);
  });

  it('банк провёл сумму за вычетом объединённого возврата: это та же операция', async () => {
    const { call, base, fund, upload } = await start();
    const first = await upload([
      stmtRow({ amount: -4539878, details: 'Wolt Helsinki FI' }),
      stmtRow({ hash: 'r1', amount: 198023, op: 'Покупка', details: 'Возврат. Отмена покупки', pending: false }),
    ]);
    const batch = (await call(1, 'GET', `${base}/imports/${first}`)).body;
    const wolt = batch.rows.find((r: any) => r.amount < 0);
    const refund = batch.rows.find((r: any) => r.amount > 0);
    await call(1, 'POST', `${base}/imports/${first}/decide`, {
      decisions: [
        { rowId: wolt.id, action: 'expense', parts: [{ fundId: fund('Еда'), amount: 4341855 }] },
        { rowId: refund.id, action: 'merge', intoRowId: wolt.id },
      ],
    });
    const settled = stmtRow({ hash: 'h6', amount: -4341855, details: 'Wolt Helsinki FI', op: 'Покупка', pending: false });
    const refundAgain = stmtRow({ hash: 'r1', amount: 198023, op: 'Покупка', details: 'Возврат. Отмена покупки', pending: false });
    const second = (await call(1, 'GET', `${base}/imports/${await upload([settled, refundAgain])}`)).body;
    expect(second.rows).toHaveLength(2);
    expect(second.rows.every((r: any) => r.suggestedAction === 'skip')).toBe(true);
  });

  it('суммы сравниваются с допуском в 2 сотых: банк округлил иначе', async () => {
    const { call, base, upload } = await start();
    await upload([stmtRow({})]);
    const rounded = stmtRow({ hash: 'h8', amount: -50002, op: 'Покупка', pending: false });
    const batch = (await call(1, 'GET', `${base}/imports/${await upload([rounded])}`)).body;
    expect(batch.rows).toMatchObject([{ suggestedAction: 'skip' }]);
  });

  it('проведённая сумма отличается: операция новая, но с подсказкой сверить', async () => {
    const { call, base, upload } = await start();
    await upload([stmtRow({})]);
    const changed = stmtRow({ hash: 'h7', amount: -52000, op: 'Покупка', pending: false });
    const batch = (await call(1, 'GET', `${base}/imports/${await upload([changed])}`)).body;
    expect(batch.rows).toMatchObject([{ suggestedAction: 'expense' }]);
    expect(batch.rows[0].hint).toContain('банк мог изменить сумму');
  });

  it('банк дописал хвост к продавцу: операция всё равно сопоставляется с той, что в обработке', async () => {
    const { call, base, upload } = await start();
    await upload([stmtRow({ details: 'GOOGLE Unknown Worlds MOUNTAIN VIEW US' })]);
    const settled = stmtRow({ hash: 'h5', details: 'GOOGLE Unknown Worlds MOUNTAIN VIEW', op: 'Покупка', pending: false });
    const batch = (await call(1, 'GET', `${base}/imports/${await upload([settled])}`)).body;
    expect(batch.rows).toMatchObject([{ suggestedAction: 'skip' }]);
  });
});

describe('доступ только по приглашению', () => {
  it('новый человек не создаёт базу, приглашённый может, а чужое приглашение не подходит', async () => {
    const { call } = setup();
    const stranger = await call(9, 'GET', '/api/me');
    expect(stranger.body).toMatchObject({ canCreateLedger: false, ledgers: [] });
    expect((await call(9, 'POST', '/api/ledgers', { name: 'Чужая' })).status).toBe(403);
    expect((await call(9, 'POST', '/api/invites/accept', { token: 'неверный-токен' })).status).toBe(404);

    const { base } = await ledger(call);
    const { token } = (await call(1, 'POST', `${base}/invites`)).body;
    expect((await call(9, 'POST', '/api/invites/accept', { token })).status).toBe(200);
    expect((await call(9, 'GET', '/api/me')).body.canCreateLedger).toBe(true);
    expect((await call(9, 'POST', '/api/ledgers', { name: 'Своя' })).status).toBe(200);
  });
});

describe('приглашение в сервис', () => {
  it('даёт одному человеку право создать базу и не открывает чужую', async () => {
    const { call } = setup();
    const { base } = await ledger(call);
    const { token } = (await call(1, 'POST', '/api/service-invites')).body;

    const accepted = await call(9, 'POST', '/api/invites/accept', { token });
    expect(accepted.status).toBe(200);
    expect(accepted.body.ledgerId).toBeNull();
    const me = (await call(9, 'GET', '/api/me')).body;
    expect(me).toMatchObject({ canCreateLedger: true, isOwner: false, ledgers: [] });
    expect((await call(9, 'GET', `${base}/summary?ym=2026-10`)).status).toBe(403);
    expect((await call(9, 'POST', '/api/ledgers', { name: 'Своя' })).status).toBe(200);

    // Повторное открытие своей ссылкой не мешает, чужой человек ею уже не войдёт
    expect((await call(9, 'POST', '/api/invites/accept', { token })).status).toBe(200);
    expect((await call(8, 'POST', '/api/invites/accept', { token })).status).toBe(404);
    expect((await call(8, 'GET', '/api/me')).body.canCreateLedger).toBe(false);
  });

  it('создаёт только владелец, устаревшая ссылка не работает', async () => {
    const { call, db } = setup();
    const { base } = await ledger(call);
    const { token } = (await call(1, 'POST', `${base}/invites`)).body;
    await call(2, 'POST', '/api/invites/accept', { token });
    expect((await call(2, 'POST', '/api/service-invites')).status).toBe(403);

    const service = (await call(1, 'POST', '/api/service-invites')).body.token;
    db.prepare('UPDATE service_invites SET expires_at = 1 WHERE token = ?').run(service);
    expect((await call(9, 'POST', '/api/invites/accept', { token: service })).status).toBe(404);
    expect((await call(9, 'GET', '/api/me')).body.canCreateLedger).toBe(false);
  });
});

describe('приглашения', () => {
  it('ведут в Main Mini App и передают токен', async () => {
    const app = buildApp({ db: openDb(':memory:'), botToken: 'test', botUsername: 'demo_bot', devAuth: true, ownerIds: [1], suggestFunds: async () => new Map() });
    const headers = { 'x-dev-user': '1' };
    const { id } = (await app.inject({ method: 'POST', url: '/api/ledgers', headers, payload: { name: 'Семья' } })).json();
    const invite = (await app.inject({ method: 'POST', url: `/api/ledgers/${id}/invites`, headers, payload: {} })).json();
    expect(invite.link).toBe(`https://t.me/demo_bot?startapp=${invite.token}`);
  });
});

describe('вход через Telegram', () => {
  function sign(fields: Record<string, string>, token: string) {
    const check = Object.entries(fields).map(([a, b]) => `${a}=${b}`).sort().join('\n');
    const secret = createHmac('sha256', 'WebAppData').update(token).digest();
    return new URLSearchParams({ ...fields, hash: createHmac('sha256', secret).update(check).digest('hex') }).toString();
  }
  const fields = { auth_date: '1000', user: JSON.stringify({ id: 7, first_name: 'Иван' }), start_param: 'abc' };

  it('принимает верную подпись и отвергает чужую и устаревшую', () => {
    expect(verifyInitData(sign(fields, 'bot'), 'bot', 1100)).toMatchObject({ id: 7, name: 'Иван', startParam: 'abc' });
    expect(verifyInitData(sign(fields, 'other'), 'bot', 1100)).toBeNull();
    expect(verifyInitData(sign(fields, 'bot'), 'bot', 1000 + 90_000)).toBeNull();
  });

  it('без подписи API не пускает, а заголовок разработчика работает только в режиме разработки', async () => {
    const app = buildApp({ db: openDb(':memory:'), botToken: 'bot', suggestFunds: async () => new Map() });
    const res = await app.inject({ method: 'GET', url: '/api/me', headers: { 'x-dev-user': '1' } });
    expect(res.statusCode).toBe(401);
  });
});

describe('подсказки по выписке', () => {
  const row = (over: Partial<StatementRow>): StatementRow => ({
    hash: String(Math.random()), bank: 'freedom', account: '1111', date: '2026-10-10', amount: -100, currency: 'KZT', op: 'Покупка', details: 'SHOP', pending: false, ...over,
  });

  it('узнаёт переводы между банками, отмены покупок, возвраты и выплаты участнику', () => {
    const transferOut = row({ op: 'Перевод', details: 'Перевод с карты на карту. Комиссия: 0 тг.', amount: -5000 });
    const transferIn = row({ bank: 'kaspi', account: '2222', op: 'Пополнение', details: 'С карты другого банка', amount: 5000 });
    const buy = row({ details: 'OZON ALMATY KZ', amount: -6299 });
    const cancel = row({ details: 'Возврат. Отмена покупки OZON', amount: 6299 });
    const refund = row({ details: 'Возврат. Отмена покупки AZS RP67', amount: 370 });
    const toMember = row({ bank: 'kaspi', account: '2222', op: 'Перевод', details: 'Анна Г.', amount: -1000 });
    const own = row({ op: 'Перевод', details: 'Между своими счетами', amount: -700 });
    const salary = row({ op: 'Пополнение', details: 'ТОО РАБОТА', amount: 90000 });
    const usd = row({ currency: 'USD', details: 'Возврат. Отмена покупки aliexpress', amount: 1066 });

    const result = suggestActions([transferOut, transferIn, buy, cancel, refund, toMember, own, salary, usd], [{ userId: 2, name: 'Анна' }]);
    const action = (r: StatementRow) => result.get(r.hash)!.action;
    expect([action(transferOut), action(transferIn), action(buy), action(cancel), action(own)]).toEqual(Array(5).fill('skip'));
    // Возврат в валюте идёт в учёт по курсу
    expect(action(usd)).toBe('expense');
    expect(action(refund)).toBe('expense');
    expect(action(toMember)).toBe('settlement');
    expect(result.get(toMember.hash)!.userId).toBe(2);
    expect(action(salary)).toBe('income');
  });

  it('узнаёт участника с эмодзи в имени, а имя из одних эмодзи ни с чем не совпадает', () => {
    const toMember = row({ bank: 'kaspi', account: '2222', op: 'Перевод', details: 'Анна Г.', amount: -1000 });
    const result = suggestActions([toMember], [{ userId: 7, name: '🐭' }, { userId: 3, name: '🤡 Анна' }]);
    expect(result.get(toMember.hash)).toMatchObject({ action: 'settlement', userId: 3 });
  });

  it('считает один и тот же магазин одним продавцом', () => {
    expect(merchantKey('IP COFFEE DAVAI QONAEV KZ')).toBe('IP COFFEE DAVAI');
    expect(merchantKey('Возврат. Отмена покупки OZON')).toBe(merchantKey('OZON ALMATY KZ'));
  });
});

// Настоящие выписки в репозитории не лежат. Путь передаётся через переменные окружения
const kaspiPath = process.env.KASPI_PDF;
const freedomPath = process.env.FREEDOM_PDF;

describe.skipIf(!kaspiPath || !existsSync(kaspiPath))('настоящая выписка Kaspi', () => {
  it('сходится с итогами банка', async () => {
    const parsed = await parseStatement(new Uint8Array(readFileSync(kaspiPath!)));
    expect(parsed.bank).toBe('kaspi');
    expect(parsed.warnings).toEqual([]);
    expect(parsed.rows.length).toBe(24);
  });
});

describe.skipIf(!freedomPath || !existsSync(freedomPath))('настоящая выписка Freedom', () => {
  it('сходится с итогами банка и помечает операции в обработке', async () => {
    const parsed = await parseStatement(new Uint8Array(readFileSync(freedomPath!)));
    expect(parsed.bank).toBe('freedom');
    expect(parsed.warnings).toEqual([]);
    expect(parsed.pendingCount).toBe(5);
    expect(parsed.rows.length).toBe(72);
    expect(parsed.rows.filter((r) => r.pending).length).toBe(5);
  });
});

// Строки таблицы как их отдаёт pdfjs: страница, x, y, текст. Данные вымышленные
const items = (rows: [number, number, string][], page = 1): Item[] => rows.map(([x, y, text]) => ({ page, x, y, text }));

describe('разбор выписок других банков', () => {
  it('Halyk: валюта счёта, сумма в валюте операции и автоконвертация', () => {
    const parsed = parseItems(items([
      [340, 743, 'БИК: HSBKKZKX'],
      [23, 637, 'Номер счета KZT: KZ000000000000000001'],
      [23, 627, 'Номер счета USD: KZ000000000000000002'],
      [32, 461, 'Всего:'],
      [36, 449, 'USD'], [331, 449, '7,65'], [395, 449, '-6,72'], [458, 449, '0,00'],
      [36, 436, 'KZT'], [324, 436, '3 418,00'], [388, 436, '-3 418,00'], [458, 436, '0,00'],
      [26, 411, '07.12.2025'], [72, 411, '09.12.2025'], [125, 411, 'Поступление перевода'], [232, 411, '22,00'], [279, 411, 'BYN'], [335, 411, '7,65'], [400, 411, '0,00'], [458, 411, '0,00'], [501, 411, '400303******1234'],
      [26, 399, '08.12.2025'], [72, 399, '10.12.2025'], [131, 399, 'Операция оплаты у'], [142, 389, 'коммерсанта'], [126, 380, 'GAME SHOP'], [225, 399, '-3 418,00'], [279, 399, 'KZT'], [335, 399, '0,00'], [392, 399, '-3 418,00'], [458, 399, '0,00'], [501, 399, '400303******1234'],
      [26, 359, '09.12.2025'], [72, 359, '09.12.2025'], [134, 359, 'Автоконвертация'], [118, 349, 'дополнительной суммы по'], [227, 359, '3 418,00'], [279, 359, 'KZT'], [328, 359, '3 418,00'], [400, 359, '0,00'], [458, 359, '0,00'], [492, 359, 'KZ000000000000000001'], [523, 349, '(KZT)'],
      [26, 328, '09.12.2025'], [72, 328, '09.12.2025'], [134, 328, 'Автоконвертация'], [225, 328, '-3 418,00'], [279, 328, 'KZT'], [335, 328, '0,00'], [399, 328, '-6,72'], [458, 328, '0,00'], [492, 328, 'KZ000000000000000002'], [523, 318, '(USD)'],
      [23, 37, 'Выписка по счету: Мультивалютный договор'],
    ]));
    expect(parsed.bank).toBe('halyk');
    expect(parsed.account).toBe('1234');
    expect(parsed.warnings).toEqual([]);
    expect(parsed.rows.map((r) => [r.date, r.amount, r.currency, r.op, r.details])).toEqual([
      ['2025-12-07', 765, 'USD', 'Пополнение', 'Поступление перевода (22,00 BYN)'],
      ['2025-12-08', -341800, 'KZT', 'Покупка', 'GAME SHOP'],
      ['2025-12-09', 341800, 'KZT', 'Разное', 'Автоконвертация между своими счетами'],
      ['2025-12-09', -672, 'USD', 'Разное', 'Автоконвертация между своими счетами (3418,00 KZT)'],
    ]);
    const hints = suggestActions(parsed.rows, []);
    expect(parsed.rows.filter((r) => r.details.startsWith('Автоконвертация')).map((r) => hints.get(r.hash)?.action)).toEqual(['skip', 'skip']);
  });

  it('Сбербанк: списание без знака, зачисление с плюсом, сверка с итогами', () => {
    const parsed = parseItems(items([
      [174, 816, 'www.sberbank.ru'],
      [198, 657, 'MasterCard Standard •••• 4321'],
      [352, 680, 'Пополнение'], [528, 680, '1 000,00'],
      [352, 669, 'Списание'], [528, 669, '349,00'],
      [48, 522, 'Расшифровка операций'],
      [48, 452, '25.10.2026'], [105, 452, '08:57'], [155, 452, 'Перевод на карту'], [430, 452, '+1 000,00'], [523, 452, '1 000,00'],
      [48, 441, '25.10.2026'], [105, 441, '487804'], [155, 441, 'Перевод от А. Тест. Операция по карте ****4321'],
      [48, 391, '12.04.2026'], [105, 391, '14:09'], [155, 391, 'Отдых и развлечения'], [440, 391, '349,00'], [523, 391, '0,00'],
      [48, 380, '12.04.2026'], [105, 380, '214154'], [155, 380, 'MOSCOW CINEMA. Операция по карте ****4321'],
      [239, 186, 'Продолжение на следующей странице'],
    ]));
    expect(parsed.bank).toBe('sber');
    expect(parsed.account).toBe('4321');
    expect(parsed.warnings).toEqual([]);
    expect(parsed.rows.map((r) => [r.date, r.amount, r.currency, r.op, r.details])).toEqual([
      ['2026-04-12', -34900, 'RUB', 'Покупка · Отдых и развлечения', 'MOSCOW CINEMA'],
      ['2026-10-25', 100000, 'RUB', 'Перевод на карту', 'Перевод от А. Тест'],
    ]);
  });

  it('Альфа-Банк: платежи, СБП и покупка по карте с датой совершения', () => {
    const parsed = parseItems(items([
      [37, 671, 'Номер счета'], [147, 671, '40817810000000005678'],
      [37, 648, 'Валюта счета'], [147, 648, 'RUR'],
      [28, 488, 'Операции по счету'],
      [316, 645, 'Поступления'], [507, 645, '500,00 RUR'],
      [316, 628, 'Расходы'], [507, 628, '872,00 RUR'],
      [27, 444, '24.06.2026'], [96, 444, 'A012406260000001'], [188, 444, 'Платеж A012406260000001 в пользу МТС,+7900+++0000,24.06.2026'], [526, 444, '-10,00 RUR'],
      [27, 425, '28.06.2026'], [96, 425, 'C422806260000002'], [188, 425, 'Перевод C422806260000002 через Систему быстрых платежей от +7 (900) 000-00-'], [188, 415, '00. Без НДС.'], [521, 425, '500,00 RUR'],
      [27, 400, '17.08.2026'], [96, 400, 'CRD_6CA0U2'], [188, 400, 'Операция по карте: 458443++++++0000, на сумму: 862.00 RUR, дата совершения'], [188, 391, 'операции: 15.08.26, место совершения операции: 00000000\\RU\\MOSKVA\\TICKETS SHOP MCC4722'], [515, 400, '-862,00 RUR'],
      [388, 123, 'Тестов Т.Т.'], [371, 112, 'Уполномоченное лицо'], [52, 102, '(подпись сотрудника АО «АЛЬФА-БАНК»)'],
    ]));
    expect(parsed.bank).toBe('alfa');
    expect(parsed.account).toBe('5678');
    expect(parsed.warnings).toEqual([]);
    expect(parsed.rows.map((r) => [r.date, r.amount, r.currency, r.op, r.details])).toEqual([
      ['2026-06-24', -1000, 'RUB', 'Платеж', 'МТС'],
      ['2026-06-28', 50000, 'RUB', 'Перевод', 'СБП от +7 (900) 000-00-00'],
      ['2026-08-15', -86200, 'RUB', 'Покупка', 'TICKETS SHOP'],
    ]);
  });

  it('Сверка с итогами банка предупреждает о расхождении', () => {
    const parsed = parseItems(items([
      [37, 671, 'Номер счета'], [147, 671, '40817810000000005678'],
      [28, 488, 'Операции по счету'],
      [316, 628, 'Расходы'], [507, 628, '20,00 RUR'],
      [27, 444, '24.06.2026'], [96, 444, 'A012406260000001'], [188, 444, 'Платеж A012406260000001 в пользу МТС,+7900'], [526, 444, '-10,00 RUR'],
      [371, 112, 'Уполномоченное лицо'], [52, 102, '(подпись сотрудника АО «АЛЬФА-БАНК»)'],
    ]));
    expect(parsed.warnings).toHaveLength(1);
    expect(parsed.warnings[0]).toContain('Расходы');
  });
});

const otherBanks: [string, string | undefined, string, number][] = [
  ['Halyk', process.env.HALYK_PDF, 'halyk', 81],
  ['Сбербанк, дебетовая карта', process.env.SBER_PDF, 'sber', 221],
  ['Сбербанк, кредитная карта', process.env.SBER_CREDIT_PDF, 'sber', 8],
  ['Альфа-Банк', process.env.ALFA_PDF, 'alfa', 42],
];
for (const [name, path, bank, count] of otherBanks) {
  describe.skipIf(!path || !existsSync(path))(`настоящая выписка: ${name}`, () => {
    it('сходится с итогами банка', async () => {
      const parsed = await parseStatement(new Uint8Array(readFileSync(path!)));
      expect(parsed.bank).toBe(bank);
      expect(parsed.warnings).toEqual([]);
      expect(parsed.rows.length).toBe(count);
    });
  });
}

describe.skipIf(!kaspiPath || !freedomPath)('импорт двух выписок через API', () => {
  it('разбирает, не показывает повторы и записывает только подтверждённое', async () => {
    const { call, app } = setup();
    const { base, fund } = await ledger(call);
    const upload = async () => {
      const boundary = 'x-boundary';
      const parts: Buffer[] = [];
      for (const [name, path] of [['k.pdf', kaspiPath!], ['f.pdf', freedomPath!]]) {
        parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/pdf\r\n\r\n`), readFileSync(path), Buffer.from('\r\n'));
      }
      parts.push(Buffer.from(`--${boundary}--\r\n`));
      const res = await app.inject({ method: 'POST', url: `${base}/imports`, headers: { 'x-dev-user': '1', 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: Buffer.concat(parts) });
      expect(res.statusCode).toBe(200);
      return res.json().id as number;
    };
    const id = await upload();
    const batch = (await call(1, 'GET', `${base}/imports/${id}`)).body;
    expect(batch.rows.length).toBe(96);
    expect(batch.warnings.filter((w: string) => w.includes('итогах'))).toEqual([]);

    const buy = batch.rows.find((r: any) => r.amount < 0 && r.suggestedAction === 'expense' && r.currency === 'KZT' && r.op === 'Покупка');
    const half = Math.floor(-buy.amount / 2);
    const decided = await call(1, 'POST', `${base}/imports/${id}/decide`, {
      decisions: [
        { rowId: buy.id, action: 'expense', parts: [{ fundId: fund('Еда'), amount: half }, { fundId: fund('Дом'), amount: -buy.amount - half }] },
        { rowId: batch.rows.find((r: any) => r.suggestedAction === 'skip').id, action: 'skip' },
      ],
    });
    expect(decided.body).toEqual({ posted: 1, skipped: 1 });
    const { report } = (await call(1, 'GET', `${base}/summary?ym=2026-10`)).body;
    expect(report.spentTotal).toBe(-buy.amount);

    const second = (await call(1, 'GET', `${base}/imports/${await upload()}`)).body;
    expect(second.rows.length).toBe(0);
    expect(second.warnings.join(' ')).toContain('Уже были');
  });
});

describe('выписки через бота', () => {
  const statement = (account: string, dates: string[]) => ({
    bank: 'kaspi' as const,
    account,
    pendingCount: 0,
    warnings: [],
    rows: dates.map((date, i): StatementRow => ({ hash: `${account}-${i}`, bank: 'kaspi', account, date, amount: -k(100 + i), currency: 'KZT', op: 'Покупка', details: 'SHOP', pending: false })),
  });
  function bot(parsed: ReturnType<typeof statement>) {
    const sent: { chat: number; text: string; keyboard?: any }[] = [];
    const edited: string[] = [];
    const io: BotIo = {
      send: async (chat, text, keyboard) => void sent.push({ chat, text, keyboard }),
      edit: async (_chat, _id, text) => void edited.push(text),
      answer: async () => {},
      download: async () => new Uint8Array([1]),
      parse: async () => parsed,
    };
    return { io, sent, edited };
  }
  const pdf = (user: number, id = 1): TgUpdate => ({
    update_id: id,
    message: { message_id: id, chat: { id: user, type: 'private' }, from: { id: user }, document: { file_id: 'f', file_name: 'gold.pdf', mime_type: 'application/pdf', file_size: 1000 } },
  });

  it('одна база: выписка сразу в очереди, обработка создаёт выписку на проверку', async () => {
    const { db, call } = setup();
    const { base } = await ledger(call);
    const { io, sent } = bot(statement('1234', ['2026-10-03', '2026-10-01', '2026-10-20']));
    await handleUpdate(db, io, pdf(1));
    expect(sent[0].text).toBe('Выписка Kaspi Gold по карте *1234 за 01.10.2026–20.10.2026 отправлена в очередь в приложении, бюджет «Семья». Чтобы разнести операции по фондам, открой приложение и нажми «Обработать».');

    const queue = (await call(1, 'GET', `${base}/queue`)).body;
    expect(queue).toMatchObject([{ bank: 'kaspi', account: '1234', dateFrom: '2026-10-01', dateTo: '2026-10-20', count: 3 }]);
    const { id } = (await call(1, 'POST', `${base}/queue/process`)).body;
    expect((await call(1, 'GET', `${base}/imports/${id}`)).body.rows).toHaveLength(3);
    expect((await call(1, 'GET', `${base}/queue`)).body).toEqual([]);
    expect((await call(1, 'POST', `${base}/queue/process`)).status).toBe(400);
  });

  it('несколько баз: бот спрашивает, в какую; чужой человек и заблокированная база не проходят', async () => {
    const { db, call } = setup();
    const first = await ledger(call);
    const second = (await call(1, 'POST', '/api/ledgers', { name: 'Тест', startYm: '2026-10' })).body.id;
    const { io, sent, edited } = bot(statement('5678', ['2026-10-05']));
    await handleUpdate(db, io, pdf(1));
    expect(sent[0].text).toBe('Выписка Kaspi Gold по карте *5678 за 05.10.2026 прочитана. В какой бюджет её отправить?');
    const buttons = sent[0].keyboard.inline_keyboard.flat();
    expect(buttons.map((b: any) => b.text)).toEqual(['Семья', 'Тест']);
    expect((await call(1, 'GET', `${first.base}/queue`)).body).toEqual([]);

    const choose = (user: number, data: string): TgUpdate => ({ update_id: 9, callback_query: { id: 'c', from: { id: user }, data, message: { message_id: 1, chat: { id: user, type: 'private' } } } });
    await handleUpdate(db, io, choose(2, buttons[1].callback_data));
    expect(edited).toEqual([]);
    await handleUpdate(db, io, choose(1, buttons[1].callback_data));
    expect(edited[0]).toMatch(/отправлена в очередь в приложении, бюджет «Тест»/);
    expect((await call(1, 'GET', `/api/ledgers/${second}/queue`)).body).toHaveLength(1);
    // Повторное нажатие ничего не меняет
    await handleUpdate(db, io, choose(1, buttons[0].callback_data));
    expect((await call(1, 'GET', `${first.base}/queue`)).body).toEqual([]);

    await call(1, 'PATCH', `/api/ledgers/${second}`, { locked: true });
    await handleUpdate(db, io, pdf(1, 2));
    expect(sent.at(-1)!.text).toMatch(/отправлена в очередь в приложении, бюджет «Семья»/);
    await handleUpdate(db, io, pdf(3, 3));
    expect(sent.at(-1)!.text).toMatch(/не участник ни одного бюджета/);
  });

  it('участник видит и убирает только свои выписки', async () => {
    const { db, call } = setup();
    const { base } = await ledger(call);
    const invite = (await call(1, 'POST', `${base}/invites`)).body;
    await call(2, 'POST', '/api/invites/accept', { token: invite.token });
    const { io } = bot(statement('1111', ['2026-10-05']));
    await handleUpdate(db, io, pdf(1));
    await handleUpdate(db, io, pdf(2, 2));
    const all = (await call(1, 'GET', `${base}/queue`)).body;
    expect(all).toHaveLength(2);
    expect((await call(2, 'GET', `${base}/queue`)).body).toHaveLength(1);
    expect((await call(2, 'DELETE', `${base}/queue/${all[0].id}`)).status).toBe(403);
    expect((await call(2, 'DELETE', `${base}/queue/${all[1].id}`)).status).toBe(200);
    expect((await call(1, 'GET', `${base}/queue`)).body).toHaveLength(1);

    // Убранная выписка не стирается: её видно и можно вернуть в очередь
    expect((await call(2, 'GET', `${base}/queue/removed`)).body).toMatchObject([{ id: all[1].id, count: 1 }]);
    expect((await call(2, 'POST', `${base}/queue/${all[0].id}/restore`)).status).toBe(404);
    expect((await call(2, 'POST', `${base}/queue/${all[1].id}/restore`)).status).toBe(200);
    expect((await call(1, 'GET', `${base}/queue`)).body).toHaveLength(2);
    expect((await call(1, 'GET', `${base}/queue/removed`)).body).toEqual([]);

    // Два «Обработать» подряд дают одну выписку на проверку
    const [a, b] = await Promise.all([call(1, 'POST', `${base}/queue/process`), call(1, 'POST', `${base}/queue/process`)]);
    expect([a.status, b.status].filter((x) => x === 200)).toHaveLength(1);
    expect((await call(1, 'GET', `${base}/imports`)).body).toHaveLength(1);
  });
});

describe('доходы по категориям', () => {
  it('зарплата по людям из тегов «зп …», остальное по самому частому тегу', async () => {
    const { call } = setup();
    const { base } = await ledger(call);
    const income = (date: string, amount: number, tags: string[], earnedBy?: number) => call(1, 'POST', `${base}/entries`, { date, kind: 'income', amount: k(amount), tags, earnedBy });
    await income('2026-10-01', 500, ['зп основная'], 1);
    await income('2026-10-15', 100, ['зп райд', 'отпускные'], 1);
    await income('2026-10-20', 30, ['кешбек']);
    await income('2026-11-01', 20, ['кешбек', 'подарки']);
    await income('2026-11-02', 5, []);
    const rows = (await call(1, 'GET', `${base}/incomes/categories`)).body;
    expect(rows).toEqual(
      expect.arrayContaining([
        { ym: '2026-10', category: 'ЗП Тест 1', total: k(600) },
        { ym: '2026-10', category: 'Кешбек', total: k(30) },
        { ym: '2026-11', category: 'Кешбек', total: k(20) },
        { ym: '2026-11', category: 'Без тега', total: k(5) },
      ]),
    );
    expect(rows).toHaveLength(4);
  });
});

describe('проверка выписки', () => {
  it('возврат объединяется с покупкой в один расход, доход получает теги', async () => {
    const { db, call } = setup();
    const { base, fund } = await ledger(call);
    const ledgerId = Number(base.split('/').at(-1));
    const row = (hash: string, amount: number, details: string, op = 'Покупка'): StatementRow => ({ hash, bank: 'freedom', account: '1', date: '2026-10-10', amount, currency: 'KZT', op, details, pending: false });
    const batch = await createImportFromRows(db, async () => new Map(), ledgerId, 1, ['a.pdf'], [row('w', -k(45_399), 'Wolt Helsinki FI'), row('r', k(1_980), 'Возврат. Отмена покупки'), row('i', k(486_700), 'Перевод с карты на карту', 'Пополнение')], []);
    const rows = (await call(1, 'GET', `${base}/imports/${batch}`)).body.rows as { id: number; details: string }[];
    const id = (details: string) => rows.find((r) => r.details === details)!.id;

    // Объединять можно только с расходом в той же пачке решений
    expect((await call(1, 'POST', `${base}/imports/${batch}/decide`, { decisions: [{ rowId: id('Возврат. Отмена покупки'), action: 'merge', intoRowId: id('Wolt Helsinki FI') }] })).status).toBe(400);
    const res = await call(1, 'POST', `${base}/imports/${batch}/decide`, {
      decisions: [
        { rowId: id('Wolt Helsinki FI'), action: 'expense', tags: ['доставка'], parts: [{ fundId: fund('Еда'), amount: k(43_419) }] },
        { rowId: id('Возврат. Отмена покупки'), action: 'merge', intoRowId: id('Wolt Helsinki FI') },
        { rowId: id('Перевод с карты на карту'), action: 'income', earnedBy: 1, tags: ['зп основная'] },
      ],
    });
    expect(res.body).toEqual({ posted: 2, merged: 1, skipped: 0 });
    const entries = (await call(1, 'GET', `${base}/entries?ym=2026-10`)).body;
    expect(entries.map((e: any) => [e.kind, e.amount, e.tags])).toEqual(expect.arrayContaining([['expense', k(43_419), ['доставка']], ['income', k(486_700), ['зп основная']]]));
    expect(entries).toHaveLength(2);
    expect((await call(1, 'GET', `${base}/imports`)).body).toEqual([]);
  });
  it('объединение вместе с разделением: части дают сумму вместе со слитыми строками', async () => {
    const { db, call } = setup();
    const { base, fund } = await ledger(call);
    const ledgerId = Number(base.split('/').at(-1));
    const row = (hash: string, amount: number, details: string): StatementRow => ({ hash, bank: 'kaspi', account: '1', date: '2026-10-10', amount, currency: 'KZT', op: 'Покупка', details, pending: false });
    const batch = await createImportFromRows(db, async () => new Map(), ledgerId, 1, ['a.pdf'], [row('a', -k(10_000), 'MAGNUM'), row('b', -k(2_500), 'MAGNUM доплата')], []);
    const rows = (await call(1, 'GET', `${base}/imports/${batch}`)).body.rows as { id: number; details: string }[];
    const id = (details: string) => rows.find((r) => r.details === details)!.id;
    const decide = (parts: { fundId: number; amount: number }[]) => call(1, 'POST', `${base}/imports/${batch}/decide`, {
      decisions: [
        { rowId: id('MAGNUM'), action: 'expense', parts: parts.map((p) => ({ ...p, comment: 'продукты' })) },
        { rowId: id('MAGNUM доплата'), action: 'merge', intoRowId: id('MAGNUM') },
      ],
    });
    // Части по сумме одной строки без слитой не проходят
    expect((await decide([{ fundId: fund('Еда'), amount: k(7_000) }, { fundId: fund('Кафе'), amount: k(3_000) }])).status).toBe(400);
    expect((await decide([{ fundId: fund('Еда'), amount: k(5_000) }, { fundId: fund('Кафе'), amount: k(7_500) }])).body).toEqual({ posted: 1, merged: 1, skipped: 0 });
    const entries = (await call(1, 'GET', `${base}/entries?ym=2026-10`)).body;
    expect(entries.map((e: any) => e.amount).sort((x: number, y: number) => x - y)).toEqual([k(5_000), k(7_500)]);
  });

  it('черновик сохраняется, выписка отправляется целиком, отправку можно вернуть в черновик', async () => {
    const { db, app, call } = setup();
    const { base, fund } = await ledger(call);
    const ledgerId = Number(base.split('/').at(-1));
    const row = (hash: string, amount: number, details: string, op = 'Покупка'): StatementRow => ({ hash, bank: 'freedom', account: '1', date: '2026-10-10', amount, currency: 'KZT', op, details, pending: false });
    const batch = await createImportFromRows(db, async () => new Map(), ledgerId, 1, ['a.pdf'], [row('w', -k(4_000), 'Wolt'), row('i', k(500_000), 'Перевод', 'Пополнение')], []);
    const rows = (await call(1, 'GET', `${base}/imports/${batch}`)).body.rows as { id: number; details: string }[];
    const id = (details: string) => rows.find((r) => r.details === details)!.id;

    expect((await call(1, 'PUT', `${base}/imports/${batch}/draft`, { draft: { [id('Wolt')]: { action: 'expense', comment: 'обед' } } })).status).toBe(200);
    expect((await call(1, 'GET', `${base}/imports/${batch}`)).body.draft).toEqual({ [id('Wolt')]: { action: 'expense', comment: 'обед' } });

    // Два устройства сохраняют свои строки и не затирают чужие; отставшее получает весь черновик
    const { draftRev } = (await call(1, 'GET', `${base}/imports/${batch}`)).body;
    const phone = await call(1, 'PUT', `${base}/imports/${batch}/draft`, { rows: { [id('Перевод')]: { action: 'income', comment: 'зп' } }, rev: draftRev });
    expect(phone.body).toEqual({ ok: true, rev: draftRev + 1 });
    const laptop = await call(1, 'PUT', `${base}/imports/${batch}/draft`, { rows: { [id('Wolt')]: { action: 'expense', comment: 'обед с коллегами' } }, rev: draftRev });
    expect(laptop.body).toEqual({
      ok: true,
      rev: draftRev + 2,
      draft: { [id('Wolt')]: { action: 'expense', comment: 'обед с коллегами' }, [id('Перевод')]: { action: 'income', comment: 'зп' } },
    });
    await call(1, 'PUT', `${base}/imports/${batch}/draft`, { rows: { [id('Wolt')]: { action: 'expense', comment: 'обед' } }, rev: draftRev + 2 });

    // Половину отправить нельзя
    expect((await call(1, 'POST', `${base}/imports/${batch}/decide`, { decisions: [{ rowId: id('Wolt'), action: 'skip' }] })).status).toBe(400);
    const wolt = { rowId: id('Wolt'), action: 'expense', parts: [{ fundId: fund('Еда'), amount: k(4_000) }] };
    expect((await call(1, 'POST', `${base}/imports/${batch}/decide`, { decisions: [wolt, { rowId: id('Перевод'), action: 'income', earnedBy: 1, tags: ['зп тест'] }] })).status).toBe(200);
    expect((await call(1, 'GET', `${base}/entries?ym=2026-10`)).body).toHaveLength(2);
    expect((await call(1, 'GET', `${base}/imports/sent`)).body).toMatchObject([{ id: batch, posted: 2, pending: 0 }]);
    // Повтор в следующей выписке подписан: где была и куда её внесли
    const again = await createImportFromRows(db, async () => new Map(), ledgerId, 1, ['b.pdf'], [row('w', -k(4_000), 'Wolt')], []);
    const repeat = (await call(1, 'GET', `${base}/imports/${again}`)).body.rows[0];
    expect(repeat).toMatchObject({ suggestedAction: 'skip', skipGroup: 'repeat' });
    expect(repeat.hint).toMatch(/внесена: «Еда»/);
    // На экране месяца видно, когда последний раз загружали выписку
    expect((await call(1, 'GET', `${base}/summary?ym=2026-10`)).body.lastImportAt).toMatch(/^\d{4}-\d\d-\d\d /);
    // Внесённое видно в истории изменений
    expect((await call(1, 'GET', `${base}/changes`)).body).toMatchObject([{ kind: 'entry', action: 'create' }, { kind: 'entry', action: 'create' }]);
    // Окно, оставшееся открытым на другом устройстве, не меняет черновик отправленной выписки
    expect((await call(1, 'PUT', `${base}/imports/${batch}/draft`, { rows: { [id('Wolt')]: { action: 'skip' } } })).status).toBe(409);

    // Категория дохода для выбора берётся из уже внесённых доходов
    expect((await call(1, 'GET', `${base}/incomes/category-options`)).body).toEqual([{ category: 'ЗП Тест 1', tag: 'зп тест', earnedBy: 1, count: 1 }]);

    // Отмена снимает операции, строки снова ждут проверки, черновик на месте
    const reverted = await app.inject({ method: 'POST', url: `${base}/imports/${batch}/revert`, headers: { 'x-dev-user': '1' }, payload: {} });
    expect(reverted.json()).toEqual({ entries: 2, settlements: 0, rows: 2 });
    // Плашки «Отменить» нет: выписку возвращают повторной отправкой
    expect(reverted.headers['x-change-id']).toBeUndefined();
    expect((await call(1, 'GET', `${base}/entries?ym=2026-10`)).body).toHaveLength(0);
    // Снятие видно в журнале, но вернуть операцию оттуда нельзя: выйдет дубль при повторной отправке
    const removal = (await call(1, 'GET', `${base}/changes`)).body[0];
    expect(removal).toMatchObject({ kind: 'entry', action: 'delete' });
    expect((await call(1, 'POST', `${base}/changes/${removal.id}/revert`, { recalc: true })).status).toBe(400);
    const back = (await call(1, 'GET', `${base}/imports/${batch}`)).body;
    expect(back.rows).toHaveLength(2);
    // В черновике то, что было в учёте: фонд и сумма отправленной операции, строка подтверждена
    expect(back.draft[id('Wolt')]).toMatchObject({ action: 'expense', parts: [{ fundId: fund('Еда'), amount: '4000' }], confirmed: true });
    expect((await call(1, 'GET', `${base}/imports/sent`)).body).toEqual([]);

    // Правки после отправки переходят в черновик при возврате, удалённая после отправки операция пропускается
    await call(1, 'POST', `${base}/imports/${batch}/decide`, { decisions: [wolt, { rowId: id('Перевод'), action: 'income', earnedBy: 1 }] });
    const posted = (await call(1, 'GET', `${base}/entries?ym=2026-10`)).body as any[];
    const woltEntry = posted.find((e) => e.kind === 'expense');
    const income = posted.find((e) => e.kind === 'income');
    expect((await call(1, 'PUT', `${base}/entries/${woltEntry.id}`, { date: '2026-10-10', kind: 'expense', amount: k(4_000), fundId: fund('Кафе'), comment: 'ужин', tags: ['гости'] })).status).toBe(200);
    expect((await call(1, 'DELETE', `${base}/entries/${income.id}`)).status).toBe(200);
    await call(1, 'POST', `${base}/imports/${batch}/revert`, {});
    const synced = (await call(1, 'GET', `${base}/imports/${batch}`)).body.draft;
    expect(synced[id('Wolt')]).toMatchObject({ action: 'expense', comment: 'ужин', tags: ['гости'], parts: [{ fundId: fund('Кафе'), amount: '4000' }], confirmed: true });
    expect(synced[id('Перевод')]).toMatchObject({ action: 'skip', confirmed: true });

    // В закрытом месяце отмена спрашивает согласие на пересчёт и пишется в журнал
    await call(1, 'POST', `${base}/imports/${batch}/decide`, { decisions: [wolt, { rowId: id('Перевод'), action: 'skip' }] });
    await call(1, 'POST', `${base}/months/2026-10/close`);
    expect((await call(1, 'POST', `${base}/imports/${batch}/revert`, {})).status).toBe(409);
    expect((await call(1, 'POST', `${base}/imports/${batch}/revert`, { recalc: true })).status).toBe(200);
    expect((await call(1, 'GET', `${base}/changes`)).body[0]).toMatchObject({ kind: 'entry', action: 'delete' });

    // Пачка из сверки блокнота не показывается в отправленных и не отменяется
    db.prepare(`UPDATE import_rows SET decision = 'posted' WHERE batch_id = ?`).run(batch);
    expect((await call(1, 'GET', `${base}/imports/sent`)).body).toHaveLength(1);
    db.prepare('UPDATE import_batches SET locked = 1 WHERE id = ?').run(batch);
    expect((await call(1, 'GET', `${base}/imports/sent`)).body).toEqual([]);
    expect((await call(1, 'POST', `${base}/imports/${batch}/revert`, { recalc: true })).status).toBe(400);
  });
});

describe('стартовые свободные', () => {
  it('старое поле ledgers.opening_free переносится в корректировку первого месяца и удаляется', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'monzoid-'));
    try {
      const path = join(dir, 'old.db');
      const old = openDb(path);
      old.exec('ALTER TABLE ledgers ADD COLUMN opening_free INTEGER NOT NULL DEFAULT 0');
      old.exec(`INSERT INTO users (id, name) VALUES (1, 'И')`);
      old.exec(`INSERT INTO ledgers (name, start_ym, opening_free, created_by) VALUES ('Старая', '2025-05', 1234500, 1), ('Пустая', '2025-05', 0, 1)`);
      old.close();
      const db = openDb(path);
      expect(db.prepare('PRAGMA table_info(ledgers)').all().some((c: any) => c.name === 'opening_free')).toBe(false);
      expect(db.prepare('SELECT ledger_id, date, amount, comment FROM adjustments').all()).toEqual([
        { ledger_id: 1, date: '2025-05-01', amount: 1234500, comment: 'Свободные средства на начало учёта' },
      ]);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('эмодзи фондов', () => {
  it('подбирается по названию, меняется, стирается и выключается в оформлении', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    const funds = () => call(1, 'GET', `${base}/funds`).then((r) => r.body as { id: number; name: string; emoji: string }[]);
    expect((await funds()).find((f) => f.name === 'Еда')!.emoji).toBe('🛒');
    await call(1, 'POST', `${base}/funds`, { name: 'Кошка' });
    expect((await funds()).find((f) => f.name === 'Кошка')!.emoji).toBe('');
    await call(1, 'PATCH', `${base}/funds/${fund('Еда')}`, { emoji: '🍎' });
    let me = (await call(1, 'GET', '/api/me')).body;
    expect(me.user.fundEmoji).toBe(true);
    expect(me.ledgers[0].fundEmojis['Еда']).toBe('🍎');
    await call(1, 'PATCH', `${base}/funds/${fund('Еда')}`, { emoji: '' });
    me = (await call(1, 'GET', '/api/me')).body;
    expect(me.ledgers[0].fundEmojis['Еда']).toBeUndefined();
    await call(1, 'PATCH', '/api/me', { fundEmoji: false, memberEmoji: false });
    expect((await call(1, 'GET', '/api/me')).body.user).toMatchObject({ fundEmoji: false, memberEmoji: false });

    // Эмодзи участника получает его личный фонд
    const { body: f } = await call(1, 'POST', `${base}/funds`, { name: 'Личные: Тест' });
    await call(1, 'PATCH', `${base}/funds/${f.id}`, { ownerUserId: 1 });
    const self = (await call(1, 'GET', `${base}/members`)).body[0];
    await call(1, 'PATCH', `${base}/members/${self.userId}`, { name: 'Тест', emoji: '🐻' });
    me = (await call(1, 'GET', '/api/me')).body;
    expect(me.ledgers[0].memberEmojis['Тест']).toBe('🐻');
    expect(me.ledgers[0].fundEmojis['Личные: Тест']).toBe('🐻');
    expect(f.id).toBeGreaterThan(0);
  });

  it('эмодзи в начале имени участника переезжает в отдельное поле', async () => {
    const { splitLeadingEmoji } = await import('../src/emoji.js');
    expect(splitLeadingEmoji('🐻Иван')).toEqual(['🐻', 'Иван']);
    expect(splitLeadingEmoji('❤️‍🔥 Аня')).toEqual(['❤️‍🔥', 'Аня']);
    expect(splitLeadingEmoji('Иван')).toEqual(['', 'Иван']);
    expect(splitLeadingEmoji('🐻')).toEqual(['', '🐻']);
  });
});

describe('личный фонд участника', () => {
  it('один на участника, начисления только в личный фонд и снимаются при смене', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    const funds = () => call(1, 'GET', `${base}/funds`).then((r) => r.body as { id: number; ownerUserId: number | null; creditUserId: number | null }[]);
    const a = (await call(1, 'POST', `${base}/funds`, { name: 'Мои' })).body.id;
    const b = (await call(1, 'POST', `${base}/funds`, { name: 'Мои 2' })).body.id;
    await call(1, 'PATCH', `${base}/funds/${a}`, { ownerUserId: 1 });
    await call(1, 'PATCH', `${base}/funds/${a}`, { creditUserId: 1 });
    expect((await funds()).find((f) => f.id === a)).toMatchObject({ ownerUserId: 1, creditUserId: 1 });
    // Другой личный фонд: прежний перестаёт быть личным, начисление с него снимается
    await call(1, 'PATCH', `${base}/funds/${b}`, { ownerUserId: 1 });
    expect((await funds()).find((f) => f.id === a)).toMatchObject({ ownerUserId: null, creditUserId: null });
    expect((await funds()).find((f) => f.id === b)).toMatchObject({ ownerUserId: 1, creditUserId: null });
    // Чужой личный фонд не получает начисления другому участнику
    const v = (await call(1, 'POST', `${base}/members/virtual`, { name: 'Аня' })).body.userId;
    expect((await call(1, 'PATCH', `${base}/funds/${b}`, { creditUserId: v })).status).toBe(400);
    // Начисление в ничейный фонд делает его личным
    await call(1, 'PATCH', `${base}/funds/${fund('Еда')}`, { creditUserId: v });
    expect((await funds()).find((f) => f.id === fund('Еда'))).toMatchObject({ ownerUserId: v, creditUserId: v });
  });
});

describe('сопутствующие расходы актива', () => {
  it('расход привязывается к активу, не меняет его стоимость и сохраняется при правке без поля', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    const flat = (await call(1, 'POST', `${base}/pots`, { name: 'Квартира', kind: 'asset', openingBalance: k(30000) })).body.id;
    const fee = { date: '2026-10-05', kind: 'expense', amount: k(500), fundId: fund('Дом'), comment: 'агентские', potId: flat };
    const { body } = await call(1, 'POST', `${base}/entries`, fee);
    expect((await call(1, 'GET', `${base}/pots/${flat}/expenses`)).body).toMatchObject([{ id: body.id, amount: k(500), comment: 'агентские', fundName: 'Дом' }]);
    // Правка без potId привязку не снимает, null снимает
    await call(1, 'PUT', `${base}/entries/${body.id}`, { ...fee, potId: undefined, comment: 'агентские за квартиру' });
    expect((await call(1, 'GET', `${base}/pots/${flat}/expenses`)).body).toHaveLength(1);
    const pot = (await call(1, 'GET', `${base}/pots`)).body.find((p: any) => p.id === flat);
    expect(pot.value).toBe(k(30000));
    await call(1, 'PUT', `${base}/entries/${body.id}`, { ...fee, potId: null });
    expect((await call(1, 'GET', `${base}/pots/${flat}/expenses`)).body).toEqual([]);
    // Не актив привязать нельзя
    const usd = (await call(1, 'POST', `${base}/pots`, { name: 'Доллары', kind: 'currency', currency: 'USD', openingBalance: k(100), openingUnits: 1 })).body.id;
    expect((await call(1, 'POST', `${base}/entries`, { ...fee, potId: usd })).status).toBe(404);
  });
});

describe('расход по активу без фонда', () => {
  it('списывается из свободных, не трогает фонды и стоимость актива', async () => {
    const { call } = setup();
    const { base } = await ledger(call);
    const flat = (await call(1, 'POST', `${base}/pots`, { name: 'Квартира', kind: 'asset', openingBalance: k(30000) })).body.id;
    const before = (await call(1, 'GET', `${base}/summary?ym=2026-10`)).body.report;
    expect((await call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(500), comment: 'агентские' })).status).toBe(400);
    const { status } = await call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(500), fundId: null, potId: flat, comment: 'агентские' });
    expect(status).toBe(200);
    const after = (await call(1, 'GET', `${base}/summary?ym=2026-10`)).body.report;
    expect(after.assetCosts).toBe(k(500));
    expect(after.freeAfter).toBe(before.freeAfter - k(500));
    expect(after.fundsAfter).toBe(before.fundsAfter);
    expect(after.spentTotal).toBe(before.spentTotal);
    expect(after.assetsAfter).toBe(before.assetsAfter);
    expect((await call(1, 'GET', `${base}/pots/${flat}/expenses`)).body).toMatchObject([{ amount: k(500), fundName: null }]);
  });
});

describe('правка операции закрытого месяца', () => {
  it('комментарий и описание меняются без согласия на пересчёт, сумма и теги только с ним', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    const body = { date: '2026-10-05', kind: 'expense', amount: k(100), fundId: fund('Еда'), comment: 'рынок', tags: ['овощи'] };
    const id = (await call(1, 'POST', `${base}/entries`, body)).body.id;
    await call(1, 'POST', `${base}/months/2026-10/close`);

    expect((await call(1, 'PUT', `${base}/entries/${id}`, { ...body, comment: 'зелёный базар', description: 'MAGNUM' })).status).toBe(200);
    // Теги в другом регистре это те же теги
    expect((await call(1, 'PUT', `${base}/entries/${id}`, { ...body, comment: 'зелёный базар', description: 'MAGNUM', tags: ['Овощи'] })).status).toBe(200);
    expect((await call(1, 'PUT', `${base}/entries/${id}`, { ...body, amount: k(101) })).status).toBe(409);
    expect((await call(1, 'PUT', `${base}/entries/${id}`, { ...body, tags: ['фрукты'] })).status).toBe(409);
    expect((await call(1, 'PUT', `${base}/entries/${id}`, { ...body, date: '2026-11-01' })).status).toBe(409);
    expect((await call(1, 'PUT', `${base}/entries/${id}`, { ...body, fundId: fund('Кафе') })).status).toBe(409);
    expect((await call(1, 'PUT', `${base}/entries/${id}`, { ...body, paidBy: 1 })).status).toBe(409);

    const entry = (await call(1, 'GET', `${base}/entries?ym=2026-10`)).body[0];
    expect(entry).toMatchObject({ comment: 'зелёный базар', description: 'MAGNUM', amount: k(100) });
    // Правка закрытого месяца всё равно попадает в журнал, её можно откатить; правка без изменений не пишется
    const changes = (await call(1, 'GET', `${base}/changes`)).body.filter((c: any) => c.action === 'update');
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ action: 'update', before: { comment: 'рынок' }, after: { comment: 'зелёный базар' } });
    expect((await call(1, 'POST', `${base}/changes/${changes[0].id}/revert`)).status).toBe(200);
    expect((await call(1, 'GET', `${base}/entries?ym=2026-10`)).body[0].comment).toBe('рынок');
  });
});

describe('возврат с привязкой', () => {
  it('возврат гасит покупку частично и полностью, больше покупки вернуть нельзя', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    const buy = (await call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(1_000), fundId: fund('Одежда'), comment: 'куртка' })).body.id;
    const income = (await call(1, 'POST', `${base}/entries`, { date: '2026-10-01', kind: 'income', amount: k(5_000) })).body.id;
    const refund = (amount: number, refundOf: number | null, date = '2026-10-10') => call(1, 'POST', `${base}/entries`, { date, kind: 'expense', amount: -k(amount), fundId: fund('Одежда'), comment: 'возврат', refundOf });
    const list = async () => (await call(1, 'GET', `${base}/entries?from=2026-10&to=2026-11`)).body as any[];

    expect((await call(1, 'GET', `${base}/entries/refundable?fundId=${fund('Одежда')}`)).body.map((e: any) => e.id)).toEqual([buy]);
    expect((await call(1, 'GET', `${base}/entries/refundable?fundId=${fund('Еда')}`)).body).toEqual([]);
    expect((await call(1, 'GET', `${base}/entries/refundable?q=${encodeURIComponent('куртка')}`)).body).toHaveLength(1);

    const first = (await refund(400, buy)).body.id;
    let rows = await list();
    expect(rows.find((e) => e.id === buy)).toMatchObject({ refunded: k(400), refundOf: null });
    expect(rows.find((e) => e.id === first)).toMatchObject({ refundOf: { id: buy, date: '2026-10-05', amount: k(1_000), note: 'куртка' }, refunded: 0 });

    expect((await refund(700, buy)).status).toBe(400);
    expect((await refund(100, income)).status).toBe(404);
    expect((await call(1, 'POST', `${base}/entries`, { date: '2026-10-10', kind: 'expense', amount: k(100), fundId: fund('Одежда'), refundOf: buy })).status).toBe(400);
    // Возврат в следующем месяце тоже гасит покупку
    const second = (await refund(600, buy, '2026-11-02')).body.id;
    rows = await list();
    expect(rows.find((e) => e.id === buy).refunded).toBe(k(1_000));
    expect((await call(1, 'GET', `${base}/entries/refundable`)).body).toEqual([]);
    expect((await call(1, 'GET', `${base}/entries/refundable?include=${buy}&except=${second}`)).body.map((e: any) => e.id)).toEqual([buy]);

    // Покупку нельзя сделать меньше возвращённого; правка суммы возврата проверяется так же
    expect((await call(1, 'PUT', `${base}/entries/${buy}`, { date: '2026-10-05', kind: 'expense', amount: k(900), fundId: fund('Одежда'), comment: 'куртка' })).status).toBe(400);
    expect((await call(1, 'PUT', `${base}/entries/${second}`, { date: '2026-11-02', kind: 'expense', amount: -k(700), fundId: fund('Одежда'), comment: 'возврат' })).status).toBe(400);
    // Без refundOf привязка остаётся, null её снимает
    expect((await call(1, 'PUT', `${base}/entries/${second}`, { date: '2026-11-02', kind: 'expense', amount: -k(500), fundId: fund('Одежда'), comment: 'возврат' })).status).toBe(200);
    expect((await list()).find((e) => e.id === buy).refunded).toBe(k(900));
    expect((await call(1, 'PUT', `${base}/entries/${second}`, { date: '2026-11-02', kind: 'expense', amount: -k(500), fundId: fund('Одежда'), comment: 'возврат', refundOf: null })).status).toBe(200);
    expect((await list()).find((e) => e.id === buy).refunded).toBe(k(400));
    // Удалённый возврат больше не гасит покупку
    await call(1, 'DELETE', `${base}/entries/${first}`);
    expect((await list()).find((e) => e.id === buy).refunded).toBe(0);
    // На итоги связь не влияет: возврат и так расход с минусом
    expect((await call(1, 'GET', `${base}/summary?ym=2026-11`)).body.report.spentTotal).toBe(-k(500));
  });

  it('привязка в закрытом месяце не требует пересчёта, пишется в журнал и откатывается', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    const buy = (await call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount: k(1_000), fundId: fund('Одежда') })).body.id;
    const body = { date: '2026-10-07', kind: 'expense', amount: -k(1_000), fundId: fund('Одежда'), comment: 'возврат' };
    const back = (await call(1, 'POST', `${base}/entries`, body)).body.id;
    await call(1, 'POST', `${base}/months/2026-10/close`);
    expect((await call(1, 'PUT', `${base}/entries/${back}`, { ...body, refundOf: buy })).status).toBe(200);
    const [change] = (await call(1, 'GET', `${base}/changes`)).body;
    expect(change.before.refundOf).toBeUndefined();
    expect(change.after.refundOf).toBe(buy);
    expect((await call(1, 'POST', `${base}/changes/${change.id}/revert`)).status).toBe(200);
    expect((await call(1, 'GET', `${base}/entries?ym=2026-10`)).body.find((e: any) => e.id === buy).refunded).toBe(0);
  });

  it('при проверке выписки возврат привязывается к покупке', async () => {
    const { db, call } = setup();
    const { base, fund } = await ledger(call);
    const ledgerId = Number(base.split('/').at(-1));
    const buy = (await call(1, 'POST', `${base}/entries`, { date: '2026-10-01', kind: 'expense', amount: k(2_000), fundId: fund('Одежда') })).body.id;
    const row = (hash: string, amount: number, details: string): StatementRow => ({ hash, bank: 'freedom', account: '1', date: '2026-10-10', amount, currency: 'KZT', op: 'Покупка', details, pending: false });
    const batch = await createImportFromRows(db, async () => new Map(), ledgerId, 1, ['a.pdf'], [row('r', k(1_500), 'Zara'), row('x', k(1_000), 'Zara 2')], []);
    const rows = (await call(1, 'GET', `${base}/imports/${batch}`)).body.rows as { id: number; details: string }[];
    const id = (details: string) => rows.find((r) => r.details === details)!.id;
    const decide = (second: number) => call(1, 'POST', `${base}/imports/${batch}/decide`, {
      decisions: [
        { rowId: id('Zara'), action: 'expense', parts: [{ fundId: fund('Одежда'), amount: k(1_500), refundOf: buy }] },
        { rowId: id('Zara 2'), action: 'expense', parts: [{ fundId: fund('Одежда'), amount: second, refundOf: second < k(1_000) ? buy : null }] },
      ],
    });
    // Вместе два возврата больше покупки: ничего не вносится
    const tooMuch = await call(1, 'POST', `${base}/imports/${batch}/decide`, {
      decisions: [
        { rowId: id('Zara'), action: 'expense', parts: [{ fundId: fund('Одежда'), amount: k(1_500), refundOf: buy }] },
        { rowId: id('Zara 2'), action: 'expense', parts: [{ fundId: fund('Одежда'), amount: k(1_000), refundOf: buy }] },
      ],
    });
    expect(tooMuch.status).toBe(400);
    expect((await call(1, 'GET', `${base}/entries?ym=2026-10`)).body).toHaveLength(1);
    expect((await decide(k(1_000))).status).toBe(200);
    const entries = (await call(1, 'GET', `${base}/entries?ym=2026-10`)).body as any[];
    expect(entries.find((e) => e.id === buy).refunded).toBe(k(1_500));
    expect(entries.filter((e) => e.refundOf?.id === buy).map((e) => e.amount)).toEqual([-k(1_500)]);
  });
});

describe('массовая правка операций', () => {
  it('теги, фонд, комментарий и сумма меняются у всех отмеченных', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    const add = async (amount: number, tags: string[]) => (await call(1, 'POST', `${base}/entries`, { date: '2026-10-05', kind: 'expense', amount, fundId: fund('Еда'), comment: 'было', tags })).body.id;
    const a = await add(k(100), ['старый', 'общий']);
    const b = await add(-k(50), ['общий']);
    const income = (await call(1, 'POST', `${base}/entries`, { date: '2026-10-01', kind: 'income', amount: k(1_000) })).body.id;
    const res = await call(1, 'POST', `${base}/entries/bulk`, { ids: [a, b, income], addTags: ['Новый'], removeTags: ['#общий'], fundId: fund('Кафе'), comment: 'стало', amount: k(70) });
    expect(res.body).toEqual({ changed: 3 });
    const rows = async () => (await call(1, 'GET', `${base}/entries?ym=2026-10`)).body as any[];
    const by = async (id: number) => (await rows()).find((e) => e.id === id);
    expect(await by(a)).toMatchObject({ amount: k(70), fundName: 'Кафе', comment: 'стало' });
    expect((await by(a)).tags.sort()).toEqual(['новый', 'старый']);
    // У возврата знак остаётся, у дохода фонда нет
    expect(await by(b)).toMatchObject({ amount: -k(70), fundName: 'Кафе', tags: ['новый'] });
    expect(await by(income)).toMatchObject({ amount: k(70), fundId: null, comment: 'стало' });
    // Каждая операция пачки в журнале и отменяется отдельно
    expect((await call(1, 'GET', `${base}/changes`)).body.filter((c: any) => c.action === 'update')).toHaveLength(3);

    expect((await call(1, 'POST', `${base}/entries/bulk`, { ids: [a] })).status).toBe(400);
    expect((await call(1, 'POST', `${base}/entries/bulk`, { ids: [a], fundId: 999_999 })).status).toBe(404);
    // Ошибка в одной операции не меняет остальные
    expect((await call(1, 'POST', `${base}/entries/bulk`, { ids: [a, 999_999], comment: 'нет' })).status).toBe(404);
    expect((await by(a)).comment).toBe('стало');
    expect((await call(1, 'POST', `${base}/entries/bulk`, { ids: [a, b], delete: true })).body).toEqual({ changed: 2 });
    expect((await rows()).map((e) => e.id)).toEqual([income]);
  });

  it('закрытые месяцы: одно согласие на всю пачку, каждая операция в журнале', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    const add = async (date: string) => (await call(1, 'POST', `${base}/entries`, { date, kind: 'expense', amount: k(100), fundId: fund('Еда'), comment: 'x' })).body.id;
    const closed1 = await add('2026-10-05');
    const closed2 = await add('2026-10-06');
    const open = await add('2026-11-01');
    await call(1, 'POST', `${base}/months/2026-10/close`);
    const ids = [closed1, closed2, open];

    // Комментарий итоги не меняет: без вопроса, но в журнал
    expect((await call(1, 'POST', `${base}/entries/bulk`, { ids, comment: 'y' })).status).toBe(200);
    expect((await call(1, 'GET', `${base}/changes`)).body.filter((c: any) => c.action === 'update')).toHaveLength(3);
    const blocked = await call(1, 'POST', `${base}/entries/bulk`, { ids, addTags: ['т'] });
    expect(blocked.status).toBe(409);
    expect(JSON.stringify(blocked.body)).toContain('2026-10');
    expect((await call(1, 'GET', `${base}/entries?ym=2026-11`)).body[0].tags).toEqual([]);
    expect((await call(1, 'POST', `${base}/entries/bulk`, { ids, addTags: ['т'], recalc: true })).body).toEqual({ changed: 3 });
    expect((await call(1, 'POST', `${base}/entries/bulk`, { ids, delete: true })).status).toBe(409);
    expect((await call(1, 'POST', `${base}/entries/bulk`, { ids, delete: true, recalc: true })).status).toBe(200);
    const changes = (await call(1, 'GET', `${base}/changes`)).body as any[];
    expect(changes.map((c) => c.action)).toEqual(['delete', 'delete', 'delete', 'update', 'update', 'update', 'update', 'update', 'update', 'create', 'create', 'create']);
    // Удаление откатывается по одной операции; в закрытом месяце с согласием на пересчёт
    const removed = changes.find((c) => c.action === 'delete' && c.recordId === closed1);
    expect((await call(1, 'POST', `${base}/changes/${removed.id}/revert`)).status).toBe(409);
    expect((await call(1, 'POST', `${base}/changes/${removed.id}/revert`, { recalc: true })).status).toBe(200);
    expect((await call(1, 'GET', `${base}/entries?ym=2026-10`)).body).toHaveLength(1);
  });

  it('участник правит только свои операции, заблокированная база не правится', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    const invite = (await call(1, 'POST', `${base}/invites`)).body;
    await call(2, 'POST', '/api/invites/accept', { token: invite.token });
    const mine = (await call(2, 'POST', `${base}/entries`, { date: '2026-11-02', kind: 'expense', amount: k(10), fundId: fund('Еда') })).body.id;
    const admins = (await call(1, 'POST', `${base}/entries`, { date: '2026-11-02', kind: 'expense', amount: k(10), fundId: fund('Еда') })).body.id;
    expect((await call(2, 'POST', `${base}/entries/bulk`, { ids: [mine, admins], comment: 'моё' })).status).toBe(403);
    expect((await call(2, 'POST', `${base}/entries/bulk`, { ids: [mine], comment: 'моё' })).status).toBe(200);
    await call(1, 'PATCH', base, { locked: true });
    expect((await call(1, 'POST', `${base}/entries/bulk`, { ids: [admins], comment: 'нет' })).status).toBe(423);
  });
});

describe('подсказка тегов по истории', () => {
  const sample = (over: Partial<TagSample>): TagSample => ({ date: '2026-10-01', kind: 'expense', fundId: 1, amount: k(1_000), merchant: '', texts: [], tags: [], ...over });
  const today = '2026-11-01';

  it('продавец: тег, который стоит почти всегда, ставится сам, редкий только подсказывается', () => {
    const history = [
      sample({ merchant: 'MAGNUM', tags: ['продукты', 'магнум'] }),
      sample({ merchant: 'MAGNUM', tags: ['продукты'] }),
      sample({ merchant: 'MAGNUM', tags: ['продукты', 'гости'] }),
      sample({ merchant: 'SMALL', tags: ['продукты'] }),
    ];
    const res = predictTags(history, { kind: 'expense', merchant: 'MAGNUM', fundId: 1, today });
    expect(res.auto).toEqual(['продукты']);
    expect(res.hints.slice(0, 3)).toEqual(['продукты', 'гости', 'магнум']);
    // Одна покупка у продавца без того же текста: только подсказка
    expect(predictTags([history[3]], { kind: 'expense', merchant: 'SMALL', today }).auto).toEqual([]);
  });

  it('у маркетплейса теги зависят от фонда', () => {
    const history = [
      sample({ merchant: 'OZON', fundId: 1, tags: ['озон', 'техника'] }),
      sample({ merchant: 'OZON', fundId: 1, tags: ['озон', 'техника'] }),
      sample({ merchant: 'OZON', fundId: 2, tags: ['озон', 'одежда'] }),
      sample({ merchant: 'OZON', fundId: 2, tags: ['озон', 'одежда'] }),
      sample({ merchant: 'OZON', fundId: 2, tags: ['озон', 'одежда'] }),
    ];
    expect(predictTags(history, { kind: 'expense', merchant: 'OZON', fundId: 1, today }).auto).toEqual(['озон', 'техника']);
    expect(predictTags(history, { kind: 'expense', merchant: 'OZON', fundId: 2, today }).auto).toEqual(['одежда', 'озон']);
    // Фонд ещё не выбран: только общий для всех тег
    expect(predictTags(history, { kind: 'expense', merchant: 'OZON', today }).auto).toEqual(['озон']);
  });

  it('повторяющаяся сумма в фонде узнаётся и у разных продавцов', () => {
    const history = [1, 2, 3].map((i) => sample({ fundId: 9, amount: k(45_000), merchant: `KASPI ${'X'.repeat(i)}`, tags: ['садик'] }));
    expect(predictTags(history, { kind: 'expense', merchant: 'PAY', fundId: 9, amount: k(45_500), today }).auto).toEqual(['садик']);
    // Другая сумма: только подсказка частого тега фонда
    const other = predictTags(history, { kind: 'expense', merchant: 'PAY', fundId: 9, amount: k(10_000), today });
    expect(other.auto).toEqual([]);
    expect(other.hints).toEqual(['садик']);
  });

  it('свежие операции весят больше: снятый тег перестаёт ставиться сам', () => {
    const old = [1, 2, 3].map(() => sample({ date: '2025-06-01', merchant: 'YANDEX', tags: ['такси'] }));
    const fresh = [1, 2].map(() => sample({ date: '2026-10-20', merchant: 'YANDEX', tags: ['доставка'] }));
    const res = predictTags([...fresh, ...old], { kind: 'expense', merchant: 'YANDEX', fundId: 1, today });
    expect(res.auto).toEqual(['доставка']);
    expect(res.hints).toContain('такси');
  });

  it('ручная операция: сумма и фонд в запросе подсказки', async () => {
    const { call } = setup();
    const { base, fund } = await ledger(call);
    for (const [day, comment] of [['01', 'оплата'], ['02', 'перевод воспитателю'], ['03', 'за ноябрь']]) {
      await call(1, 'POST', `${base}/entries`, { date: `2026-10-${day}`, kind: 'expense', amount: k(45_000), fundId: fund('Садик'), comment, tags: ['садик'] });
    }
    const suggest = async (amount: number) => (await call(1, 'GET', `${base}/tags/suggest?fundId=${fund('Садик')}&text=${encodeURIComponent('kaspi')}&amount=${amount}`)).body;
    expect(await suggest(k(45_000))).toEqual({ auto: ['садик'], frequent: ['садик'] });
    expect(await suggest(k(5_000))).toEqual({ auto: [], frequent: ['садик'] });
  });
});

describe('копия базы в Telegram', () => {
  it('настройка у базы: по умолчанию раз в неделю; администратор меняет и шлёт себе только свою базу', async () => {
    const db = openDb(':memory:');
    const sent: { chatId: number; name: string; file: Buffer }[] = [];
    const sendDocument = async (chatId: number, file: Buffer, name: string) => { sent.push({ chatId, name, file }); };
    const app = buildApp({ db, botToken: 'test', devAuth: true, ownerIds: [1, 2], suggestFunds: async () => new Map(), sendDocument });
    const call = async (user: number, method: 'GET' | 'POST' | 'PATCH', url: string, body?: unknown) => {
      const res = await app.inject({ method, url, headers: { 'x-dev-user': String(user) }, ...(body ? { payload: body as any } : {}) });
      return { status: res.statusCode, body: res.json() };
    };
    const mine = `/api/ledgers/${(await call(1, 'POST', '/api/ledgers', { name: 'Семья' })).body.id}`;
    const other = `/api/ledgers/${(await call(2, 'POST', '/api/ledgers', { name: 'Чужая' })).body.id}`;
    expect((await call(2, 'POST', `${other}/adjustments`, { date: `${new Date().toISOString().slice(0, 7)}-01`, amount: 777, comment: 'секрет чужой базы' })).status).toBe(200);

    expect((await call(1, 'GET', `${mine}/backup`)).body).toMatchObject({ enabled: true, days: 7, lastSentAt: null, canSend: true });
    expect((await call(1, 'GET', `${other}/backup`)).status).toBe(403);
    expect((await call(1, 'PATCH', `${mine}/backup`, { days: 5 })).status).toBe(400);
    expect((await call(1, 'PATCH', `${mine}/backup`, { enabled: false, days: 14 })).body).toMatchObject({ enabled: false, days: 14 });
    expect((await call(2, 'GET', `${other}/backup`)).body).toMatchObject({ enabled: true, days: 7 });

    const res = await call(1, 'POST', `${mine}/backup/send`);
    expect(res.body).toMatchObject({ sent: 1, lastSentAt: expect.any(String) });
    expect(sent).toMatchObject([{ chatId: 1, name: expect.stringMatching(/^monzoid-Семья-\d{4}-\d{2}-\d{2}\.db\.gz$/) }]);

    // В файле только своя база: чужой базы, её участников и операций нет
    const { gunzipSync } = await import('node:zlib');
    const { writeFileSync, mkdtempSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const path = join(mkdtempSync(join(tmpdir(), 'bk-')), 'c.db');
    writeFileSync(path, gunzipSync(sent[0].file));
    const copy = openDb(path);
    expect(copy.prepare('SELECT name FROM ledgers').all().map((r: any) => r.name)).toEqual(['Семья']);
    expect(copy.prepare('SELECT id FROM users').all().map((r: any) => r.id)).toEqual([1]);
    expect(copy.prepare(`SELECT COUNT(*) n FROM adjustments`).get()).toMatchObject({ n: 0 });
    copy.close();
  });

  it('по расписанию: первая отправка через полный интервал, выключенная не отправляется', async () => {
    const { dueLedgers, updateBackupSettings } = await import('../src/backup.js');
    const db = openDb(':memory:');
    const app = buildApp({ db, botToken: 'test', devAuth: true, ownerIds: [1], suggestFunds: async () => new Map() });
    const id = (await app.inject({ method: 'POST', url: '/api/ledgers', headers: { 'x-dev-user': '1' }, payload: { name: 'Семья' } })).json().id;
    expect(dueLedgers(db, new Date('2026-11-12T00:00:00Z'))).toEqual([]);
    expect(dueLedgers(db, new Date('2026-11-18T00:00:00Z'))).toEqual([]);
    expect(dueLedgers(db, new Date('2026-11-19T00:00:00Z'))).toEqual([id]);
    updateBackupSettings(db, id, { enabled: false });
    expect(dueLedgers(db, new Date('2026-12-30T00:00:00Z'))).toEqual([]);
  });
});

describe('уведомления', () => {
  it('колокольчик собирает незакрытый месяц, уведомление пропадает после действия', async () => {
    const { call } = setup();
    const { base } = await ledger(call);
    const keys = async () => ((await call(1, 'GET', `${base}/notices`)).body as { key: string }[]).map((n) => n.key);
    const first = '2026-10';
    const now = new Date().toISOString().slice(0, 7);
    if (first >= now) return;
    expect(await keys()).toContain(`close:${first}`);
    expect((await call(1, 'POST', `${base}/months/${first}/close`)).status).toBe(200);
    expect(await keys()).not.toContain(`close:${first}`);
  });
});

describe('вход вне Telegram через бота', () => {
  function loginSetup() {
    const db = openDb(':memory:');
    const app = buildApp({ db, botToken: 'test', botUsername: 'monzoid_bot', ownerIds: [7], suggestFunds: async () => new Map() });
    const call = async (method: 'GET' | 'POST' | 'DELETE', url: string, options: { body?: unknown; token?: string; headers?: Record<string, string> } = {}) => {
      const res = await app.inject({ method, url, headers: { ...options.headers, ...(options.token ? { authorization: `Bearer ${options.token}` } : {}) }, ...(options.body ? { payload: options.body as any } : {}) });
      return { status: res.statusCode, body: res.json() };
    };
    const sent: { chat: number; text: string; keyboard: any }[] = [];
    const io: BotIo = { send: async (chat, text, keyboard) => void sent.push({ chat, text, keyboard }), edit: async () => {}, answer: async () => {}, download: async () => new Uint8Array() };
    const press = async (user: number, id: string) => {
      await handleUpdate(db, io, { update_id: 1, message: { message_id: 1, chat: { id: user, type: 'private' }, from: { id: user, first_name: 'Игорь' }, text: `/start login_${id}` } });
      return /: (\d{6})\n/.exec(sent.at(-1)!.text)?.[1];
    };
    const wrong = (code: string) => (code === '000000' ? '000001' : '000000');
    return { db, call, sent, press, wrong };
  }

  it('код из бота вместе с секретом приложения даёт сессию, выход её завершает', async () => {
    const { db, call, sent, press } = loginSetup();
    const start = (await call('POST', '/api/app-login', { headers: { host: 'monzoid.example:8443', 'x-forwarded-proto': 'https' } })).body;
    expect(start.link).toBe(`https://t.me/monzoid_bot?start=login_${start.id}`);
    // До «Старта» в боте кода нет
    expect((await call('POST', `/api/app-login/${start.id}/finish`, { body: { secret: start.secret, code: '123456' } })).status).toBe(400);

    const code = (await press(7, start.id))!;
    expect(sent[0].keyboard.inline_keyboard[0][0].url).toBe(`https://monzoid.example:8443/#code=${code}`);
    // Код без секрета приложения бесполезен
    expect((await call('POST', `/api/app-login/${start.id}/finish`, { body: { secret: 'x', code } })).status).toBe(410);
    const { token } = (await call('POST', `/api/app-login/${start.id}/finish`, { body: { secret: start.secret, code } })).body;
    expect((await call('GET', '/api/me', { token })).body.user).toMatchObject({ id: 7, name: 'Игорь' });
    // Код одноразовый, в базе нет ни его, ни сессии в открытом виде
    expect((await call('POST', `/api/app-login/${start.id}/finish`, { body: { secret: start.secret, code } })).status).toBe(410);
    expect(JSON.stringify(db.prepare('SELECT * FROM sessions').all())).not.toContain(token);

    expect((await call('GET', '/api/sessions', { token })).body.count).toBe(1);
    await call('DELETE', '/api/sessions/current', { token });
    expect((await call('GET', '/api/me', { token })).status).toBe(401);
    expect((await call('GET', '/api/me', { token: 'x' })).status).toBe(401);
    expect((await call('GET', '/api/me')).status).toBe(401);
  });

  it('перебор кода, чужой и просроченный вход не проходят', async () => {
    const { db, call, sent, press, wrong } = loginSetup();
    const first = (await call('POST', '/api/app-login')).body;
    const code = (await press(7, first.id))!;
    // Без https-адреса кнопки возврата нет, код можно скопировать
    expect(sent[0].keyboard.inline_keyboard).toHaveLength(1);
    // Заявку, открытую одним человеком, другой не перехватит
    expect(await press(8, first.id)).toBeUndefined();
    const attempt = (value: string) => call('POST', `/api/app-login/${first.id}/finish`, { body: { secret: first.secret, code: value } });
    for (let i = 0; i < 4; i++) expect((await attempt(wrong(code))).status).toBe(400);
    expect((await attempt(wrong(code))).status).toBe(410);
    expect((await attempt(code)).status).toBe(410);

    const second = (await call('POST', '/api/app-login')).body;
    db.prepare('UPDATE app_logins SET expires_at = expires_at - ?').run(LOGIN_TTL_MS + 1000);
    expect(await press(7, second.id)).toBeUndefined();
    expect(sent.at(-1)!.text).toContain('устарела');
  });

  it('выход на всех устройствах, срок сессии и копия бюджета без сессий', async () => {
    const { db, call, press } = loginSetup();
    const login = async () => {
      const start = (await call('POST', '/api/app-login')).body;
      const code = await press(7, start.id);
      return (await call('POST', `/api/app-login/${start.id}/finish`, { body: { secret: start.secret, code } })).body.token as string;
    };
    const [a, b] = [await login(), await login()];
    const id = (await call('POST', '/api/ledgers', { token: a, body: { name: 'Семья' } })).body.id;

    const { gunzipSync } = await import('node:zlib');
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { DatabaseSync } = await import('node:sqlite');
    const dir = mkdtempSync(`${(await import('node:os')).tmpdir()}/monzoid-test-`);
    writeFileSync(`${dir}/copy.db`, gunzipSync(ledgerCopy(db, id)));
    const copy = new DatabaseSync(`${dir}/copy.db`);
    expect(copy.prepare('SELECT count(*) n FROM sessions').get()).toMatchObject({ n: 0 });
    copy.close();
    rmSync(dir, { recursive: true });

    db.prepare('UPDATE sessions SET used_at = used_at - ? WHERE rowid = 1').run(SESSION_IDLE_MS + 1000);
    expect((await call('GET', '/api/me', { token: a })).status).toBe(401);
    expect((await call('GET', '/api/me', { token: b })).status).toBe(200);
    await call('DELETE', '/api/sessions', { token: b });
    expect((await call('GET', '/api/me', { token: b })).status).toBe(401);
  });
});

import { useEffect, useState } from 'react';
import { api, confirmAction, useLoad, type Entry, type PaceAlert, type Summary, type TagStats } from './api';
import { leaveForm, useUnsaved } from './back';
import { numberInput, dayMonth, fundLabel, memberLabel, money as exactMoney, moneyRounded as money, monthName, parseMoney, planShare, shiftYm, signed as exactSigned, signedRounded as signed, toInput, tone } from './format';
import { StatementQueue } from './imports';
import { Banner, Button, Header, Spinner } from './ui';

function paceText(a: PaceAlert): string {
  if (a.left <= 0) return `Лимит уже исчерпан, потрачено ${money(a.spent)} из ${money(a.planned)}`;
  const forecast = a.runOutDay !== null && a.runOutDay <= a.day + a.daysLeft ? `, в таком темпе кончится примерно ${a.runOutDay} числа` : '';
  return `Осталось ${money(a.left)} на ${a.daysLeft} ${dayWord(a.daysLeft)}, по плану на них ${money(a.need)}${forecast}`;
}

function dayWord(n: number): string {
  const d = n % 10, h = n % 100;
  return d === 1 && h !== 11 ? 'день' : d >= 2 && d <= 4 && (h < 12 || h > 14) ? 'дня' : 'дней';
}

/** «2026-12-15 20:30:00» в UTC → день по часам телефона */
function localDay(utc: string): string {
  const d = new Date(`${utc.replace(' ', 'T')}Z`);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function PaceBanner({ alerts }: { alerts: PaceAlert[] }) {
  if (!alerts.length) return null;
  return (
    <Banner kind="warn">
      <b>Тратится быстрее нормы</b>
      <ul className="pace-list">
        {alerts.map((a) => <li key={a.fundId}><b>{a.name}</b><span>{paceText(a)}</span></li>)}
      </ul>
    </Banner>
  );
}

export function MonthScreen({ view = 'month', base, userId, ym, currentYm, onYm, onFund, onPlan, onImport, onSettle, onPot }: {
  /** «Месяц»: итоги и уведомления; «Фонды»: список фондов с планом */
  view?: 'month' | 'funds';
  base: string;
  userId: number;
  ym: string;
  currentYm: string;
  onYm: (ym: string) => void;
  onFund: (id: number) => void;
  onPlan: () => void;
  onImport: (batchId?: number) => void;
  onSettle: () => void;
  onPot: (potId: number) => void;
}) {
  const { data, error, reload } = useLoad<Summary>(`${base}/summary?ym=${ym}`);
  const { data: imports } = useLoad<{ id: number; pending: number; files: string[] }[]>(`${base}/imports`);
  const [actionError, setActionError] = useState<string | null>(null);

  if (error) return <Banner kind="error">{error}</Banner>;
  if (!data) return <Spinner />;
  const { report, isAdmin, startYm, lastClosed, debts } = data;
  // Закрыть можно любой открытый прошедший месяц: незакрытые до него закроются вместе с ним. Открыть любой закрытый: откроются и все после него
  const canClose = isAdmin && !report.closed && ym < currentYm;
  const canReopen = isAdmin && report.closed && !!lastClosed;
  // Итоги в плашках есть только у закрытого месяца: у открытого они ещё меняются
  const totals = report.closed ? report : null;
  const hasAssets = !!totals && (totals.assetsAfter !== 0 || totals.assetsInvested !== 0);
  const during = 'за месяц';
  // Месяцы закрываются только вручную: после 1 числа напоминаем про прошлый незакрытый
  const toClose = lastClosed ? shiftYm(lastClosed, 1) : startYm;
  const remindClose = isAdmin && toClose < currentYm;
  const fundsShown = report.funds.filter((f) => f.planned || f.spent);
  // В открытом месяце план показывается по дням: прожитая часть и весь
  const unlived = report.closed ? 0 : 1 - planShare(ym);
  const notPlanned = report.funds.filter((f) => !f.planned && !f.spent);
  const left = report.plannedTotal - report.spentTotal;
  // Расходы по активам платятся из вкладов или в счёт продажи, в результат месяца они не входят
  // Доход с вкладов и активов тоже отдельно, в «Доходы» не входит
  const assetIncome = report.assetIncome ?? 0;
  const income = report.income - assetIncome;
  // Проценты по депозитам: оставшиеся на вкладе идут отдельной строкой итога, выплаченные в свободные уже в свободных
  const interestKept = report.interestKept ?? 0;
  const interestFree = (report.interest ?? 0) - interestKept;
  // Свободные по частям: доходы минус план (без процентов, оставшихся на депозите), корректировки, переносы,
  // покупки и продажи вкладов и активов за свободные, расходы по активам; части в сумме дают «В свободные»
  const incomeMinusPlan = report.income - interestKept - report.plannedTotal;
  const assetCosts = report.assetCosts ?? 0;
  // Траты свободных: всё, что ушло из свободных во вклады и активы или пришло из них (покупки акций, валюты; расходы
  // по активам, оплаченные из вкладов, сюда не входят: снятие и расход взаимно гасятся)
  const freeSpent = report.freeDelta - incomeMinusPlan - report.adjustments - report.transfers;
  // Вклады и активы: изменение их стоимости за месяц. Складывается из купленного за свободные, процентов, курсов и оценок,
  // минус расходы по активам; продажа актива во вклад капитал не меняет
  const gains = (report.potsGain ?? 0) + (report.assetsGain ?? 0);
  const holdingsChange = (report.potsChange ?? 0) + (report.assetsChange ?? 0);
  // «Всего» это изменение капитала: свободные, фонды, вклады и активы
  const monthTotal = report.freeDelta + report.fundsDelta + holdingsChange;
  const hasMoves = report.potMoves !== 0 || report.assetCosts > 0 || report.assetMoves !== 0 || assetIncome !== 0;

  // Прошлые месяцы (закрытые и нет): кнопки наверху, у текущего внизу после фондов
  const actionsOnTop = report.closed || ym < currentYm;
  const closeCount = monthsBetween(toClose, ym);
  const closeQuestion = closeCount > 1
    ? `Месяцы закрываются по порядку, поэтому закроются ${closeCount} ${plural(closeCount)}: ${monthName(toClose)} – ${monthName(ym)}. Операции этих месяцев нельзя будет менять, пока они не открыты заново. Закрыть?`
    : `Закрыть ${monthName(ym)}? Свободные средства: ${signed(report.freeDelta)}, фонды: ${signed(report.fundsDelta)}. Операции этого месяца нельзя будет менять, пока он не открыт заново.`;
  const reopenCount = lastClosed ? monthsBetween(ym, lastClosed) : 0;
  const reopenQuestion = reopenCount > 1
    ? `Месяцы открываются по порядку, поэтому вместе с этим откроются все закрытые после него: ${reopenCount} ${plural(reopenCount)}, ${monthName(ym)} – ${monthName(lastClosed!)}. Потом их нужно будет закрыть снова. Открыть?`
    : `Открыть ${monthName(ym)} заново?`;
  const monthActions = isAdmin && (
    <div className="stack">
      {!report.closed && <Button onClick={onPlan}>Править план месяца</Button>}
      {canClose && (
        <Button primary={actionsOnTop} onClick={() => act('close', closeQuestion)}>
          {closeCount > 1 ? `Закрыть ${closeCount} ${plural(closeCount)}, по этот` : 'Закрыть месяц'}
        </Button>
      )}
      {canReopen && <Button onClick={() => act('reopen', reopenQuestion)}>{reopenCount > 1 ? `Открыть заново ${reopenCount} ${plural(reopenCount)}, с этого` : 'Открыть месяц заново'}</Button>}
    </div>
  );

  async function act(path: string, question: string) {
    if (!(await confirmAction(question))) return;
    try {
      await api.post(`${base}/months/${ym}/${path}`);
      setActionError(null);
      await reload();
    } catch (e) {
      setActionError((e as Error).message);
    }
  }

  if (view === 'funds') {
    return (
      <>
        <PaceBanner alerts={data.paceAlerts} />
        {fundsShown.length === 0 && (
          <p className="muted">В этом месяце ещё нет плана. {isAdmin ? 'Задай лимиты по фондам.' : 'Его задаёт администратор.'}</p>
        )}
        {fundsShown.length > 0 && (
          <p className="muted small">
            <b>Справа</b>: остаток плана за месяц.<br />
            <b>В фонде</b>: {report.closed
              ? 'конверт фонда на конец этого месяца.'
              : lastClosed
                ? `конверт с остатками по ${monthName(lastClosed).toLowerCase()} и переносами. Открытый месяц добавится после закрытия.`
                : 'стартовый остаток и переносы. Месяц добавится после закрытия.'}
          </p>
        )}
        <ul className="fund-list">
          {fundsShown.map((f) => {
            const share = f.planned > 0 ? Math.min(f.spent / f.planned, 1) : f.spent > 0 ? 1 : 0;
            return (
              <li key={f.id}>
                <button onClick={() => onFund(f.id)}>
                  <div className="fund-top">
                    <span>{fundLabel(f.name)}</span>
                    <b className={tone(f.delta)}>{money(f.delta)}</b>
                  </div>
                  <div className="bar" aria-hidden><i className={f.delta < 0 ? 'over' : ''} style={{ width: `${Math.max(share * 100, 0)}%` }} /></div>
                  <div className="fund-bottom muted">
                    <span>{money(f.spent)} из {money(f.planned)}</span>
                    <span>в фонде <span className={tone(f.envelope)}>{money(f.envelope)}</span></span>
                  </div>
                  {data.paceAlerts.some((a) => a.fundId === f.id) && <div className="pace-note">⚠ Тратится быстрее нормы</div>}
                </button>
              </li>
            );
          })}
        </ul>
        {notPlanned.length > 0 && <p className="muted small">Без плана и расходов: {notPlanned.map((f) => fundLabel(f.name)).join(', ')}</p>}
        {isAdmin && !report.closed && <div className="stack"><Button onClick={onPlan}>Править план месяца</Button></div>}
      </>
    );
  }

  return (
    <>
      {/* Выписки, которые ждут человека, выше всего остального */}
      {imports?.map((b) => (
        <button key={b.id} className="banner warn as-button" onClick={() => onImport(b.id)}>
          Выписка ждёт проверки: {b.pending} операций. Продолжить ›
        </button>
      ))}
      <StatementQueue base={base} userId={userId} onImport={onImport} />
      {report.closed && <Banner>Месяц закрыт, суммы зафиксированы.</Banner>}
      {remindClose && (
        <Banner kind="warn">
          <b>Закройте {monthName(toClose).toLowerCase()}</b>
          <div className="small">Когда все расходы и доходы за месяц внесены, закройте его: итоги зафиксируются, а остатки фондов перейдут в следующий месяц.</div>
          {ym !== toClose && <div className="stack"><Button small onClick={() => onYm(toClose)}>Перейти к месяцу</Button></div>}
        </Banner>
      )}
      {actionError && <Banner kind="error">{actionError}</Banner>}
      {!!data.interestDue?.length && (
        <div className="banner warn stack">
          <b>Начислить проценты по депозитам: {exactMoney(data.interestDue.reduce((s, d) => s + d.amount, 0))}</b>
          {data.interestDue.map((d) => (
            <button key={d.potId} type="button" className="link" style={{ textAlign: 'left' }} onClick={() => onPot(d.potId)}>
              {d.name}: {exactMoney(d.amount)} за {dayMonth(d.from, true)} – {dayMonth(d.last, true)} ›
            </button>
          ))}
        </div>
      )}
      {debts.filter((d) => d.owed !== 0 || (d.credited && d.settledUntil)).map((d) => (
        <button key={d.userId} className="banner info as-button" onClick={onSettle}>
          {d.owed > 0 ? <>Бюджет должен участнику {memberLabel(d.name)}: <b>{exactMoney(d.owed)}</b></> : d.owed < 0 ? <>Переплата участнику {memberLabel(d.name)}: <b>{exactMoney(-d.owed)}</b></> : <>Расчёт с участником {memberLabel(d.name)} закрыт</>}
          {d.settledUntil && <> · расчёт по {dayMonth(d.settledUntil)}</>} ›
        </button>
      ))}
      {data.lastImportAt && (
        <button className="banner info as-button" onClick={() => onImport()}>
          Последняя выписка загружена {dayMonth(localDay(data.lastImportAt))} ›
        </button>
      )}

      {actionsOnTop && monthActions}

      {totals && (
        <div className="tiles">
          <div className="tile hero">
            <span>Свободные средства</span>
            <strong>{money(totals.freeAfter)}</strong>
            {totals.freeInPots !== 0 && <small>из них на депозитах {money(totals.freeInPots)}</small>}
            <small>{during} <span className={tone(totals.freeDelta)}>{signed(totals.freeDelta)}</span></small>
          </div>
          <div className="tile">
            <span>Фонды</span>
            <strong>{money(totals.fundsAfter)}</strong>
            <small>{during} <span className={tone(totals.fundsDelta)}>{signed(totals.fundsDelta)}</span></small>
          </div>
          <div className="tile">
            <span>Вклады</span>
            <strong>{money(totals.potsAfter)}</strong>
            <small>вложено {money(totals.potsInvested)}</small>
          </div>
          {hasAssets && (
            <div className="tile">
              <span>Активы</span>
              <strong>{money(totals.assetsAfter)}</strong>
              <small>недвижимость, машины</small>
            </div>
          )}
          <div className={`tile${hasAssets ? '' : ' full'}`}>
            <span>Всего накоплено</span>
            <strong>{money(totals.totalAfter)}</strong>
            <small>деньги {money(totals.moneyAfter)} · вклады {money(totals.potsAfter)}{hasAssets && <> · активы {money(totals.assetsAfter)}</>}</small>
          </div>
        </div>
      )}

      <dl className="facts">
        <div><dt>Доходы</dt><dd>{money(income)}</dd></div>
        <div><dt>План расходов</dt><dd>{unlived > 0 && unlived < 1 && <>{money(report.plannedTotal - Math.round(report.plannedTotal * unlived))}<span className="muted"> / </span></>}{money(report.plannedTotal)}</dd></div>
        <div><dt>Потрачено</dt><dd>{money(report.spentTotal)}{report.plannedTotal > 0 && <span className="muted"> · {Math.round((report.spentTotal / report.plannedTotal) * 100)}% плана</span>}</dd></div>
        {report.plannedTotal > 0 && (
          <div><dt>{left >= 0 ? 'Осталось по плану' : 'Перерасход плана'}</dt><dd className={left >= 0 ? '' : tone(left)}>{money(Math.abs(left))}</dd></div>
        )}
        {report.adjustments !== 0 && <div><dt>Корректировки</dt><dd>{signed(report.adjustments)}</dd></div>}
        {report.transfers !== 0 && <div><dt>Переносы в свободные</dt><dd>{signed(report.transfers)}</dd></div>}
      </dl>

      {hasMoves && (
        <>
          <h2>Вклады и активы</h2>
          <dl className="facts">
            {assetIncome !== 0 && <div><dt>Доход с вкладов и активов</dt><dd>{money(assetIncome)}</dd></div>}
            {report.potMoves !== 0 && <div><dt>Во вклады</dt><dd>{money(report.potMoves)}</dd></div>}
            {report.assetMoves > 0 && <div><dt>Покупка активов</dt><dd>{money(report.assetMoves)}</dd></div>}
            {report.assetMoves < 0 && <div><dt>Продажа активов</dt><dd>{money(-report.assetMoves)}</dd></div>}
            {report.assetCosts > 0 && <div><dt>Расходы по активам</dt><dd>{money(report.assetCosts)}</dd></div>}
          </dl>
        </>
      )}

      {/* Итог месяца у всех месяцев: у открытого это то, что уйдёт при закрытии, если доходы и план не изменятся.
          Проценты, оставшиеся на депозите, отдельной строкой: в свободные и фонды они не попадают */}
      <h2>Итог месяца</h2>
      <dl className="facts result">
        <div className="result-part"><dt>Доходы минус план</dt><dd className={tone(incomeMinusPlan)}>{signed(incomeMinusPlan)}</dd></div>
        {report.adjustments !== 0 && <div className="result-part"><dt>Корректировки</dt><dd className={tone(report.adjustments)}>{signed(report.adjustments)}</dd></div>}
        {report.transfers !== 0 && <div className="result-part"><dt>Переносы в свободные</dt><dd className={tone(report.transfers)}>{signed(report.transfers)}</dd></div>}
        {freeSpent !== 0 && <div className="result-part"><dt>{freeSpent < 0 ? 'Покупки из свободных' : 'Из вкладов в свободные'}</dt><dd className={tone(freeSpent)}>{signed(freeSpent)}</dd></div>}
        <div className="result-sum"><dt>В свободные{report.closed ? '' : ' при закрытии'}</dt><dd className={tone(report.freeDelta)}>{signed(report.freeDelta)}</dd></div>
        <div className="result-sum"><dt>В фонды{report.closed ? '' : ' при закрытии'}</dt><dd className={tone(report.fundsDelta)}>{signed(report.fundsDelta)}</dd></div>
        {holdingsChange !== 0 && <div className="result-sum"><dt>Вклады и активы</dt><dd className={tone(holdingsChange)}>{signed(holdingsChange)}</dd></div>}
        {freeSpent !== 0 && <div className="result-part"><dt>{freeSpent < 0 ? 'Куплено за свободные' : 'Ушло в свободные'}</dt><dd className={tone(-freeSpent)}>{signed(-freeSpent)}</dd></div>}
        {interestKept !== 0 && <div className="result-part"><dt>Проценты на депозитах</dt><dd className={tone(interestKept)}>{signed(interestKept)}</dd></div>}
        {gains !== 0 && <div className="result-part"><dt>Курсы и оценки</dt><dd className={tone(gains)}>{signed(gains)}</dd></div>}
        {assetCosts !== 0 && <div className="result-part"><dt>Расходы по активам</dt><dd className={tone(-assetCosts)}>{signed(-assetCosts)}</dd></div>}
        <div className="result-total"><dt>Всего, капитал</dt><dd className={tone(monthTotal)}>{signed(monthTotal)}</dd></div>
      </dl>
      <p className="muted small">
        Свободные: доходы минус весь план месяца{report.adjustments !== 0 || report.transfers !== 0 ? ', с корректировками и переносами' : ''}{freeSpent !== 0 ? ', и то, что куплено во вклады и активы за свободные или вернулось из них' : ''}. Фонды: остаток плана и переносы.
        {holdingsChange !== 0 && ' Вклады и активы: насколько изменилась их стоимость. Это купленное за свободные, проценты, курсы валют и акций, оценки активов, минус расходы по активам. Продажа актива во вклад капитал не меняет.'}
        {' '}Всего: изменение всего капитала, сумма трёх строк выше.
        {interestFree !== 0 && ` Проценты, выплаченные в свободные (${money(interestFree)}), уже в строке свободных.`}
        {!report.closed && ' Изменится, если добавятся доходы, траты или поменяется план.'}
      </p>

      {!report.closed && <Button primary onClick={() => onImport()}>Загрузить выписку</Button>}

      <MonthExtras base={base} ym={ym} />

      {!actionsOnTop && monthActions}
    </>
  );
}

const TOP_ENTRIES = 5;

/** Теги месяца и самые крупные траты (раньше были на отдельной вкладке статистики). */
function MonthExtras({ base, ym }: { base: string; ym: string }) {
  const { data: entries } = useLoad<Entry[]>(`${base}/entries?ym=${ym}`);
  const { data: tags } = useLoad<TagStats>(`${base}/tags/stats`);
  const monthTags = (tags?.rows ?? []).filter((r) => r.ym === ym && r.total > 0).sort((a, b) => b.total - a.total);
  const biggest = (entries ?? []).filter((e) => e.kind === 'expense' && e.amount > 0 && !e.autoCredit).sort((a, b) => b.amount - a.amount).slice(0, TOP_ENTRIES);
  return (
    <>
      {biggest.length > 0 && (
        <>
          <h2>Самые крупные траты</h2>
          <dl className="facts">
            {biggest.map((e) => <div key={e.id}><dt>{dayMonth(e.date)} · {e.comment || e.description || fundLabel(e.fundName)}</dt><dd>{money(e.amount)}</dd></div>)}
          </dl>
        </>
      )}
      {monthTags.length > 0 && (
        <>
          <h2>По тегам</h2>
          <dl className="facts">
            {monthTags.map((t) => <div key={t.tagId}><dt>#{t.name}</dt><dd>{money(t.total)}</dd></div>)}
          </dl>
        </>
      )}
    </>
  );
}

export function PlanScreen({ base, ym, onClose }: { base: string; ym: string; onClose: () => void }) {
  const { data } = useLoad<Summary>(`${base}/summary?ym=${ym}`);
  const { data: funds } = useLoad<{ id: number; name: string; archived: number }[]>(`${base}/funds`);
  const [values, setValues] = useState<Record<number, string>>({});
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!data || !funds) return;
    const planned = new Map(data.report.funds.map((f) => [f.id, f.planned]));
    setValues(Object.fromEntries(funds.map((f) => [f.id, toInput(planned.get(f.id) ?? 0)])));
  }, [data, funds]);

  const plannedNow = new Map(data?.report.funds.map((f) => [f.id, f.planned]));
  const planChanged = !!funds?.some((f) => !f.archived && values[f.id] !== undefined && values[f.id] !== toInput(plannedNow.get(f.id) ?? 0));
  useUnsaved(planChanged);

  if (!data || !funds) return <div className="screen"><Spinner /></div>;
  const active = funds.filter((f) => !f.archived);
  const total = active.reduce((s, f) => s + (parseMoney(values[f.id] ?? '') ?? 0), 0);

  async function save() {
    const items = [];
    for (const f of active) {
      const text = (values[f.id] ?? '').trim();
      const amount = text === '' ? 0 : parseMoney(text);
      if (amount === null || amount < 0) return setError(`Проверь сумму в фонде «${f.name}»`);
      items.push({ fundId: f.id, amount });
    }
    try {
      await api.put(`${base}/plans/${ym}`, { items });
      onClose();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <div className="screen with-footer">
      <Header title={`План: ${monthName(ym)}`} onBack={() => leaveForm(onClose)} />
      {error && <Banner kind="error">{error}</Banner>}
      <ul className="plan-list">
        {active.map((f) => (
          <li key={f.id}>
            <label htmlFor={`plan-${f.id}`}>{fundLabel(f.name)}</label>
            <input id={`plan-${f.id}`} inputMode="decimal" placeholder="0" value={values[f.id] ?? ''} onChange={(e) => setValues({ ...values, [f.id]: numberInput(e.target.value, { minus: true }) })} />
          </li>
        ))}
      </ul>
      <div className="footer-bar">
        <div>
          <div>План: <b>{exactMoney(total)}</b></div>
          <small className="muted">Доходы минус план: {exactSigned(data.report.income - total)}</small>
        </div>
        <Button primary onClick={save}>Сохранить</Button>
      </div>
    </div>
  );
}

/** Сколько месяцев с from по to включительно. */
function monthsBetween(from: string, to: string): number {
  const [fy, fm] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  return Math.max((ty - fy) * 12 + tm - fm + 1, 0);
}

function plural(n: number): string {
  const d = n % 10, h = n % 100;
  return d === 1 && h !== 11 ? 'месяц' : d >= 2 && d <= 4 && (h < 12 || h > 14) ? 'месяца' : 'месяцев';
}

/**
 * 5,000-event replay through the REAL REST API.
 *
 *  1. Creates a fresh replay database (non-destructive), applies migrations + seed.
 *  2. Builds and starts the application (cron disabled) against it.
 *  3. Via HTTP: logs in, creates the 200 borrowers and 200 loans, disburses them (back-dated).
 *  4. Replays the 5,000 deliveries in simulated arrival order, day by day. Within a day loans are
 *     processed in parallel (8 workers), deliveries of one loan sequentially. After each simulated
 *     Sunday (and the last day) it triggers the accrual job via POST /accruals/run for that date.
 *  5. Collects measured results from HTTP responses, the reconciliation endpoint and independent
 *     SQL (scripts/verify-ledger.ts), and writes reports/replay-results.json + replay-report.md.
 *
 *   npm run build && npm run replay
 */
import { ChildProcess, spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { toJsonSafe } from '../src/common/json';
import { formatRupees } from '../src/common/money';
import { databaseName, loadEnvFile } from './env';
import type { Delivery } from './generate-dataset';
import { prepareDatabase } from './prepare-db';
import { verifyLedger } from './verify-ledger';

const ENV_FILE = '.env.replay';
const WORKERS = 8;

interface Dataset {
  summary: Record<string, unknown>;
  borrowers: { ref: string; borrowerCode: string; fullName: string; phone: string; city: string; groupName?: string; dateOfBirth: string }[];
  loans: { ref: string; borrowerRef: string; productCode: string; principalPaise: string; termCount: number; disbursementDate: string; profile: string }[];
  deliveries: Delivery[];
}

let BASE = '';
async function api(method: string, path: string, token: string | null, body?: unknown, headers: Record<string, string> = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(`${BASE}${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null, attempts: attempt };
    } catch (err) {
      // transport failure (no HTTP response): retry with the SAME request/idempotency key
      if (attempt >= 5) throw err;
      await new Promise((r) => setTimeout(r, 200 * attempt));
    }
  }
}

async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

const istDate = (iso: string) => new Date(new Date(iso).getTime() + 330 * 60_000).toISOString().slice(0, 10);

async function waitForHealth(timeoutMs = 60_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/api/v1/health`);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('application did not become healthy');
}

async function main() {
  const dataset: Dataset = JSON.parse(readFileSync('data/synthetic-dataset.json', 'utf8'));
  if (dataset.deliveries.length !== 5000) throw new Error('dataset must contain exactly 5,000 deliveries');

  console.log('[replay] preparing fresh replay database...');
  const url = await prepareDatabase(ENV_FILE, true);
  loadEnvFile(ENV_FILE, true);
  process.env.DATABASE_URL = url;
  const port = process.env.PORT ?? '3101';
  BASE = `http://127.0.0.1:${port}`;

  console.log(`[replay] starting application on :${port} against ${databaseName(url)} (cron disabled)`);
  const app: ChildProcess = spawn(process.execPath, ['dist/src/main.js'], {
    env: { ...process.env, DATABASE_URL: url, PORT: port, ACCRUAL_CRON_ENABLED: 'false', ENV_FILE },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const stopApp = () => { if (!app.killed) app.kill('SIGTERM'); };
  process.on('exit', stopApp);

  try {
    await waitForHealth();
    const login = async (email: string, pw: string) => (await api('POST', '/api/v1/auth/login', null, { email, password: pw })).body.accessToken as string;
    const officer = await login('officer@example.test', process.env.SEED_LOAN_OFFICER_PASSWORD!);
    const manager = await login('manager@example.test', process.env.SEED_MANAGER_PASSWORD!);
    const t0 = Date.now();

    // ---- setup through the API ----
    const borrowerIds = new Map<string, string>();
    await pool(dataset.borrowers, WORKERS, async (b) => {
      const r = await api('POST', '/api/v1/borrowers', officer, { borrowerCode: b.borrowerCode, fullName: b.fullName, phone: b.phone, city: b.city, groupName: b.groupName, dateOfBirth: b.dateOfBirth });
      if (r.status !== 201) throw new Error(`borrower ${b.ref}: ${r.status} ${JSON.stringify(r.body)}`);
      borrowerIds.set(b.ref, r.body.id);
    });
    const loanIds = new Map<string, string>();
    await pool(dataset.loans, WORKERS, async (l) => {
      const r = await api('POST', '/api/v1/loans', officer, { borrowerId: borrowerIds.get(l.borrowerRef), productCode: l.productCode, principalPaise: l.principalPaise, termCount: l.termCount });
      if (r.status !== 201) throw new Error(`loan ${l.ref}: ${r.status} ${JSON.stringify(r.body)}`);
      const d = await api('POST', `/api/v1/loans/${r.body.id}/disburse`, manager, { disbursementDate: l.disbursementDate });
      if (d.status !== 200) throw new Error(`disburse ${l.ref}: ${d.status} ${JSON.stringify(d.body)}`);
      loanIds.set(l.ref, r.body.id);
    });
    const tSetup = Date.now();
    console.log(`[replay] created ${borrowerIds.size} borrowers and disbursed ${loanIds.size} loans in ${((tSetup - t0) / 1000).toFixed(1)}s`);

    // ---- replay deliveries day by day ----
    const byDay = new Map<string, Delivery[]>();
    for (const d of dataset.deliveries) byDay.set(istDate(d.deliverAt), [...(byDay.get(istDate(d.deliverAt)) ?? []), d]);
    const firstDay = dataset.loans.map((l) => l.disbursementDate).sort()[0];
    const lastDay = [...byDay.keys()].sort().at(-1)!;

    const outcome = { posted: 0, idempotentReplay: 0, duplicateEvent: 0, failed: 0, outOfOrder: 0, transportRetries: 0 };
    const failures: { seq: number; eventId: string; status: number; code?: string }[] = [];
    const postedByKind = { ORIGINAL: 0, DUPLICATE: 0 };
    const duplicateHandledByKind = { ORIGINAL: 0, DUPLICATE: 0 };
    const accrualRuns: { asOfDate: string; recordsCreated: number; totalPaise: string; errorCount: number }[] = [];
    let repaymentMs = 0;
    let accrualMs = 0;

    for (let day = firstDay; day <= lastDay; day = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)) {
      const todays = byDay.get(day) ?? [];
      if (todays.length) {
        const perLoan = new Map<string, Delivery[]>();
        for (const d of todays) perLoan.set(d.loanRef, [...(perLoan.get(d.loanRef) ?? []), d]);
        const t = Date.now();
        await pool([...perLoan.values()], WORKERS, async (queue) => {
          queue.sort((a, b) => a.seq - b.seq);
          for (const d of queue) {
            const r = await api('POST', `/api/v1/loans/${loanIds.get(d.loanRef)}/repayments`, officer,
              { amountPaise: d.amountPaise, eventId: d.eventId, occurredAt: d.occurredAt }, { 'Idempotency-Key': d.idempotencyKey });
            outcome.transportRetries += r.attempts - 1;
            if (r.status === 201 && r.headers.get('idempotent-replayed') !== 'true') {
              outcome.posted++;
              postedByKind[d.kind]++;
              if (r.body.outOfOrder) outcome.outOfOrder++;
            } else if (r.status === 201 && r.headers.get('x-delivery-outcome') === 'IDEMPOTENT_REPLAY') {
              outcome.idempotentReplay++;
              duplicateHandledByKind[d.kind]++;
            } else if (r.status === 201 && r.headers.get('x-delivery-outcome') === 'DUPLICATE_EVENT') {
              outcome.duplicateEvent++;
              duplicateHandledByKind[d.kind]++;
            } else {
              outcome.failed++;
              failures.push({ seq: d.seq, eventId: d.eventId, status: r.status, code: r.body?.code });
            }
          }
        });
        repaymentMs += Date.now() - t;
      }
      const isSunday = new Date(`${day}T00:00:00Z`).getUTCDay() === 0;
      if (isSunday || day === lastDay) {
        const t = Date.now();
        const r = await api('POST', '/api/v1/accruals/run', manager, { asOfDate: day });
        if (r.status !== 200) throw new Error(`accrual ${day}: ${r.status} ${JSON.stringify(r.body)}`);
        accrualRuns.push({ asOfDate: day, recordsCreated: r.body.recordsCreated, totalPaise: r.body.totalPaise, errorCount: r.body.errorCount });
        accrualMs += Date.now() - t;
      }
    }
    const tEnd = Date.now();
    console.log(`[replay] replay done: ${JSON.stringify(outcome)}`);

    // ---- measured verification ----
    const recon = (await api('GET', '/api/v1/ledger/reconciliation', manager)).body;
    const independent = await verifyLedger(url);
    const { PrismaClient } = await import('@prisma/client');
    const db = new PrismaClient({ datasources: { db: { url } } });
    const dbCounts = {
      borrowers: await db.borrower.count(),
      loanProducts: await db.loanProduct.count(),
      loans: await db.loan.count(),
      loansByStatus: Object.fromEntries((await db.loan.groupBy({ by: ['status'], _count: true })).map((g) => [g.status, g._count])),
      repayments: await db.repayment.count(),
      outOfOrderRepayments: await db.repayment.count({ where: { outOfOrder: true } }),
      repaymentEventsByOutcome: Object.fromEntries((await db.repaymentEvent.groupBy({ by: ['outcome'], _count: true })).map((g) => [g.outcome, g._count])),
      distinctEventIdsPosted: (await db.$queryRaw<{ n: bigint }[]>`SELECT COUNT(DISTINCT external_event_id)::bigint n FROM repayments`)[0].n,
      repaymentTotalPaise: (await db.repayment.aggregate({ _sum: { amountPaise: true } }))._sum.amountPaise ?? 0n,
      accrualRecordsByType: Object.fromEntries((await db.accrualRecord.groupBy({ by: ['chargeType'], _count: true, _sum: { amountPaise: true } })).map((g) => [g.chargeType, { records: g._count, amountPaise: g._sum.amountPaise }])),
      ledgerTransactionsByType: Object.fromEntries((await db.ledgerTransaction.groupBy({ by: ['type'], _count: true })).map((g) => [g.type, g._count])),
      auditLogRows: await db.auditLog.count(),
    };
    await db.$disconnect();

    const uniqueInDataset = new Set(dataset.deliveries.map((d) => d.eventId)).size;
    const duplicatesInDataset = dataset.deliveries.length - uniqueInDataset;
    const duplicatesHandled = outcome.idempotentReplay + outcome.duplicateEvent;
    const datasetUniqueAmount = BigInt(dataset.summary.totalUniqueAmountPaise as string);
    const checks = {
      classificationsSumTo5000: outcome.posted + duplicatesHandled + outcome.failed === dataset.deliveries.length,
      postedEqualsUniqueEvents: outcome.posted === uniqueInDataset,
      duplicatesHandledEqualsDuplicateDeliveries: duplicatesHandled === duplicatesInDataset,
      everyDuplicateDeliveryWasNotPosted: postedByKind.DUPLICATE === 0,
      noFailedDeliveries: outcome.failed === 0,
      dbRepaymentsEqualsPosted: dbCounts.repayments === outcome.posted,
      dbDistinctEventIdsEqualsPosted: Number(dbCounts.distinctEventIdsPosted) === outcome.posted,
      dbOutOfOrderEqualsHttpOutOfOrder: dbCounts.outOfOrderRepayments === outcome.outOfOrder,
      repaymentAmountEqualsDatasetUniqueAmount: dbCounts.repaymentTotalPaise === datasetUniqueAmount,
      deliveryLogMatches: (dbCounts.repaymentEventsByOutcome.POSTED ?? 0) === outcome.posted &&
        (dbCounts.repaymentEventsByOutcome.IDEMPOTENT_REPLAY ?? 0) + (dbCounts.repaymentEventsByOutcome.DUPLICATE_EVENT ?? 0) === duplicatesHandled,
      globalLedgerBalanced: recon.trialBalance.totalDebitsPaise === recon.trialBalance.totalCreditsPaise,
      zeroUnbalancedJournals: recon.trialBalance.unbalancedTransactionCount === 0,
      allLoansReconciled: recon.loans.loansWithMismatches === 0,
      independentSqlVerificationPassed: independent.pass,
      noAccrualErrors: accrualRuns.every((a) => a.errorCount === 0),
    };
    const results = {
      generatedAt: new Date().toISOString(),
      database: databaseName(url),
      dataset: { file: 'data/synthetic-dataset.json', ...dataset.summary },
      counts: {
        borrowers: dbCounts.borrowers,
        loanProducts: dbCounts.loanProducts,
        loans: dbCounts.loans,
        loansByStatus: dbCounts.loansByStatus,
        totalDeliveries: dataset.deliveries.length,
        uniqueRepaymentsPosted: outcome.posted,
        duplicateDeliveriesHandled: duplicatesHandled,
        duplicateBreakdown: { idempotentReplaySameKey: outcome.idempotentReplay, duplicateEventDifferentKey: outcome.duplicateEvent },
        outOfOrderUniqueEventsDetected: outcome.outOfOrder,
        outOfOrderExpectedByGenerator: dataset.summary.expectedOutOfOrderUniqueEvents,
        failedOrRejectedDeliveries: outcome.failed,
        failures: failures.slice(0, 50),
        transportRetries: outcome.transportRetries,
      },
      ledger: {
        totalDebitsPaise: recon.trialBalance.totalDebitsPaise,
        totalCreditsPaise: recon.trialBalance.totalCreditsPaise,
        differencePaise: recon.trialBalance.differencePaise,
        journalTransactions: recon.trialBalance.journalTransactionCount,
        ledgerEntries: recon.trialBalance.ledgerEntryCount,
        unbalancedJournalTransactions: recon.trialBalance.unbalancedTransactionCount,
        transactionsWithFewerThanTwoEntries: recon.trialBalance.transactionsWithFewerThanTwoEntries,
        accounts: recon.trialBalance.accounts,
        transactionsByType: dbCounts.ledgerTransactionsByType,
      },
      loanReconciliation: { loansChecked: recon.loans.loansChecked, loansReconciled: recon.loans.loansReconciled, loansWithMismatches: recon.loans.loansWithMismatches, mismatches: recon.loans.mismatches, totals: recon.loans.totals },
      accruals: { runs: accrualRuns.length, recordsByType: dbCounts.accrualRecordsByType, runDetails: accrualRuns },
      independentSqlVerification: { pass: independent.pass, sqlChecks: independent.sqlChecks },
      deliveryLog: dbCounts.repaymentEventsByOutcome,
      auditLogRows: dbCounts.auditLogRows,
      timing: {
        setupSeconds: (tSetup - t0) / 1000,
        replaySeconds: (tEnd - tSetup) / 1000,
        repaymentRequestSeconds: repaymentMs / 1000,
        accrualSeconds: accrualMs / 1000,
        totalSeconds: (tEnd - t0) / 1000,
        averageRepaymentThroughputPerSecond: Number((dataset.deliveries.length / (repaymentMs / 1000)).toFixed(1)),
        workers: WORKERS,
      },
      checks,
      allChecksPassed: Object.values(checks).every(Boolean),
    };
    mkdirSync('reports', { recursive: true });
    writeFileSync('reports/replay-results.json', JSON.stringify(toJsonSafe(results), null, 2) + '\n');
    writeFileSync('reports/replay-report.md', renderReport(results));
    console.log(`[replay] all checks passed: ${results.allChecksPassed}`);
    console.log(JSON.stringify(toJsonSafe({ counts: results.counts, ledger: { d: results.ledger.totalDebitsPaise, c: results.ledger.totalCreditsPaise, diff: results.ledger.differencePaise, unbalanced: results.ledger.unbalancedJournalTransactions }, checks }), null, 2));
    if (!results.allChecksPassed) process.exitCode = 2;
  } finally {
    stopApp();
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderReport(r: any): string {
  const p = (v: string | bigint) => `${String(v)} paise (INR ${formatRupees(BigInt(String(v)))})`;
  const yes = (b: boolean) => (b ? 'PASS' : 'FAIL');
  const acc = r.ledger.accounts.map((a: { code: string; debitsPaise: string; creditsPaise: string; balancePaise: string }) => `| ${a.code} | ${a.debitsPaise} | ${a.creditsPaise} | ${a.balancePaise} |`).join('\n');
  const chk = Object.entries(r.checks).map(([k, v]) => `| ${k} | ${yes(v as boolean)} |`).join('\n');
  const acr = Object.entries(r.accruals.recordsByType).map(([k, v]) => `| ${k} | ${(v as { records: number }).records} | ${String((v as { amountPaise: bigint }).amountPaise)} |`).join('\n');
  return `# 5,000-event replay report

Generated by \`npm run replay\` at ${r.generatedAt} against the freshly created database \`${r.database}\`.
Every figure below was measured during that run (HTTP responses, the reconciliation endpoint and
independent SQL); see \`reports/replay-results.json\` for the raw output.

## Outcome

**Ledger balanced: ${r.ledger.differencePaise === '0' || r.ledger.differencePaise === 0n ? 'YES' : 'NO'}** — total debits ${p(r.ledger.totalDebitsPaise)}, total credits ${p(r.ledger.totalCreditsPaise)}, difference ${String(r.ledger.differencePaise)} paise; ${r.ledger.unbalancedJournalTransactions} unbalanced journal transactions out of ${r.ledger.journalTransactions}.

| Measure | Value |
|---|---|
| Borrowers | ${r.counts.borrowers} |
| Loan products | ${r.counts.loanProducts} |
| Loans (by status) | ${r.counts.loans} (${Object.entries(r.counts.loansByStatus).map(([k, v]) => `${k}: ${v}`).join(', ')}) |
| Repayment deliveries replayed | ${r.counts.totalDeliveries} |
| Unique repayments posted | ${r.counts.uniqueRepaymentsPosted} |
| Duplicate deliveries handled (not re-posted) | ${r.counts.duplicateDeliveriesHandled} (same key replay: ${r.counts.duplicateBreakdown.idempotentReplaySameKey}, same event / different key: ${r.counts.duplicateBreakdown.duplicateEventDifferentKey}) |
| Out-of-order unique events detected and posted | ${r.counts.outOfOrderUniqueEventsDetected} (generator's arrival-order simulation predicted ${r.counts.outOfOrderExpectedByGenerator}) |
| Failed / rejected deliveries | ${r.counts.failedOrRejectedDeliveries} |
| Transport-level retries | ${r.counts.transportRetries} |
| Journal transactions / ledger entries | ${r.ledger.journalTransactions} / ${r.ledger.ledgerEntries} |
| Loans reconciled (loan-level) | ${r.loanReconciliation.loansReconciled} of ${r.loanReconciliation.loansChecked} (mismatches: ${r.loanReconciliation.loansWithMismatches}) |
| Accrual runs (weekly, simulated Sundays + last day) | ${r.accruals.runs} |
| Execution time | setup ${r.timing.setupSeconds.toFixed(1)} s, replay ${r.timing.replaySeconds.toFixed(1)} s (repayments ${r.timing.repaymentRequestSeconds.toFixed(1)} s, accruals ${r.timing.accrualSeconds.toFixed(1)} s), total ${r.timing.totalSeconds.toFixed(1)} s |
| Average repayment throughput | ${r.timing.averageRepaymentThroughputPerSecond} deliveries/s (${r.timing.workers} parallel workers, one loan per worker at a time) |

Classification check: ${r.counts.uniqueRepaymentsPosted} posted + ${r.counts.duplicateDeliveriesHandled} duplicates + ${r.counts.failedOrRejectedDeliveries} failed = ${r.counts.uniqueRepaymentsPosted + r.counts.duplicateDeliveriesHandled + r.counts.failedOrRejectedDeliveries}.

## Trial balance (paise)

| Account | Debits | Credits | Balance (normal side) |
|---|---|---|---|
${acc}

## Accruals

| Charge type | Records | Amount (paise) |
|---|---|---|
${acr}

## Reconciliation checks

| Check | Result |
|---|---|
${chk}

Loan-level reconciliation verifies, for every disbursed loan: schedule principal = principal; disbursement cash = principal;
ledger principal = principal − principal allocations; ledger interest receivable = interest accruals − interest allocations;
ledger penalty receivable = penalty accruals − penalty allocations; ledger cash receipts = repayments; allocations = repayments;
each income account = its accrual records; no negative receivable; closed loans have zero receivables.
Independent SQL verification (\`scripts/verify-ledger.ts\`): ${yes(r.independentSqlVerification.pass)}.

## Notes on interpretation

- A duplicate is a delivery whose eventId was already posted; it returned the stored original response (\`Idempotent-Replayed: true\`) and created no ledger entries.
- Out-of-order = event \`occurredAt\` earlier than the latest \`occurredAt\` already posted on the same loan. Such events are posted (posting-date accounting) with the original timestamp retained; the measured count can differ from the generator's prediction only if posting order differs from the simulated arrival order.
- Accrual was triggered weekly in simulated time; the job's catch-up policy covers the days in between (see docs/accounting-rules.md).
`;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

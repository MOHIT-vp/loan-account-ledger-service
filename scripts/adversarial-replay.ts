/**
 * Adversarial replay: exactly 5,000 HTTP requests against the REAL REST API, mixing valid repayments with
 * hostile and faulty traffic, every outcome predicted in advance by an independent model.
 *
 * It is separate from the original benchmark (scripts/replay.ts): its own dataset file
 * (data/adversarial-dataset.json), its own fresh database (loan_ledger_adversarial_replay_<timestamp>) and its
 * own reports (reports/adversarial-replay-results.json / adversarial-replay-report.md). It never writes the
 * original replay's files.
 *
 * What it does
 *  1. Generates a deterministic scenario (fixed seed; dates anchored on the day before the run):
 *     260 borrowers, 420 loans (400 disbursed 45 days before the anchor, 20 left awaiting disbursement) and
 *     exactly 5,000 requests. While generating, a small model of each loan (schedule total, non-reversed
 *     amount paid, latest event time, status, posted events, used keys) predicts the outcome of every request:
 *     posted / out-of-order, idempotent replay, duplicate event, the exact rejection status + code, and
 *     whether the service logs the rejected delivery. The model does not call the service.
 *     Charges come only from the accrual job, which is NOT run during the stream, so a loan's obligation is
 *     its schedule total minus non-reversed repayments: overpayment boundaries are predicted exactly.
 *  2. Creates a fresh database, starts the built application (cron disabled) and creates/disburses the
 *     loans through the API. The generator's schedule totals are cross-checked against GET /loans/:id/schedule.
 *  3. Sends the 5,000 requests: per-loan queues run in order (8 loans in parallel); concurrency bursts are
 *     fired simultaneously and checked as a group (e.g. exactly one of six identical requests posts).
 *  4. Compares every response with its prediction, then checks the end state independently: per-loan payoff
 *     and status from the API vs the model, DB row counts, delivery-log counts, audit-log counts, the
 *     reconciliation endpoint and independent SQL (scripts/verify-ledger.ts); then runs one accrual and
 *     re-checks reconciliation.
 *
 *   npm run build && npm run replay:adversarial
 *
 * Self-test of the checker: `npm run replay:adversarial -- --self-test` deliberately corrupts three
 * predictions (one rejection, one duplicate, one out-of-order flag). The run must then report exactly those
 * three mismatches and fail; it writes reports/adversarial-selftest-results.json and leaves the real
 * report untouched.
 */
import { ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { toJsonSafe } from '../src/common/json';
import { formatRupees } from '../src/common/money';
import { addDays, formatIsoDate, parseIsoDate } from '../src/common/dates';
import { buildSchedule, Frequency, InterestMethod } from '../src/finance/schedule';
import { SYNTHETIC_PRODUCTS } from '../prisma/seed';
import { databaseName, loadEnvFile } from './env';
import { prepareDatabase } from './prepare-db';
import { verifyLedger } from './verify-ledger';

const ENV_FILE = '.env.replay';
const SEED = 20261212;
const TOTAL_REQUESTS = 5000;
const BORROWERS = 260;
const LOANS = 420;
const PENDING_LOANS = 20;
const WORKERS = 8;
const PORT = process.env.ADVERSARIAL_PORT ?? '3102';
const IST_MS = 330 * 60_000;

// ---------------------------------------------------------------- deterministic randomness
function mulberry32(a: number) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(SEED);
const int = (min: number, max: number) => min + Math.floor(rnd() * (max - min + 1));
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
const big = (min: bigint, max: bigint) => min + BigInt(Math.floor(rnd() * Number(max - min + 1n)));
const hex = (n: number) => Array.from({ length: n }, () => Math.floor(rnd() * 16).toString(16)).join('');
const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`;
const istInstant = (date: Date, minutesIntoDay: number) => new Date(date.getTime() + minutesIntoDay * 60_000 - IST_MS);

// ---------------------------------------------------------------- scenario types
type Auth = 'officer' | 'manager' | 'auditor' | 'none' | 'bad';
interface Req {
  method: 'POST';
  /** {loan} is replaced by the loan's id; {repayment:<eventId>} by the id of the repayment that event posted. */
  path: string;
  auth: Auth;
  key?: string;
  body: unknown;
}
/** Label of a response: POSTED, IDEMPOTENT_REPLAY, DUPLICATE_EVENT, REVERSED, or "<status>:<code>". */
type Label = string;
interface Step {
  seq: number;
  queue: string;
  category: string;
  requests: Req[];
  /** single request: the exact label; a burst: the exact multiset of labels (order not predicted). */
  expect: Label[];
  /** predicted out-of-order flag for a single POSTED request (bursts are not predicted per request). */
  outOfOrder?: boolean;
  /** how many of this step's requests the service should record in its delivery log as REJECTED. */
  loggedRejections: number;
  /** the eventId whose repayment id must be recorded when this step posts (single requests only). */
  records?: string;
}
interface LoanModel {
  ref: string;
  productCode: string;
  principal: bigint;
  termCount: number;
  disbursementDate: string;
  total: bigint;
  paid: bigint;
  maxOccurred: number | null;
  clock: number;
  status: 'ACTIVE' | 'CLOSED' | 'PENDING';
  posted: { eventId: string; key: string; amount: bigint; occurredAt: string; reversed: boolean }[];
  closes: number;
  reopens: number;
}

const product = (code: string) => SYNTHETIC_PRODUCTS.find((p) => p.code === code)!;

function scheduleTotal(l: { productCode: string; principal: bigint; termCount: number; disbursementDate: string }): bigint {
  const p = product(l.productCode);
  return buildSchedule({
    principalPaise: l.principal,
    annualRateBps: p.annualRateBps,
    termCount: l.termCount,
    method: p.interestMethod as InterestMethod,
    frequency: p.frequency as Frequency,
    disbursementDate: parseIsoDate(l.disbursementDate),
  }).reduce((s, line) => s + line.totalPaise, 0n);
}

// ---------------------------------------------------------------- generation
function generate(anchor: string) {
  const anchorDate = parseIsoDate(anchor);
  const disbursementDate = formatIsoDate(addDays(anchorDate, -45));
  const firstEventMs = istInstant(addDays(parseIsoDate(disbursementDate), 1), 9 * 60).getTime();
  const lastEventMs = istInstant(anchorDate, 18 * 60).getTime();

  const cities = ['Pune', 'Nagpur', 'Nashik', 'Indore', 'Bhopal', 'Surat', 'Jaipur', 'Lucknow', 'Patna', 'Mysuru'];
  const first = ['Asha', 'Ravi', 'Meena', 'Suresh', 'Kavita', 'Imran', 'Lakshmi', 'Arjun', 'Neha', 'Vikram', 'Farah', 'Gopal'];
  const last = ['Kulkarni', 'Iyer', 'Shaikh', 'Patel', 'Nair', 'Reddy', 'Das', 'Joshi', 'Singh', 'Menon', 'Bose', 'Rao'];
  const borrowers = Array.from({ length: BORROWERS }, (_, i) => ({
    ref: `AB${i + 1}`,
    borrowerCode: `ADV-${String(i + 1).padStart(4, '0')}`,
    fullName: `${pick(first)} ${pick(last)} (synthetic ${i + 1})`,
    phone: `+9198${String(10_000_000 + i * 37).padStart(8, '0')}`,
    city: pick(cities),
  }));

  const loans: LoanModel[] = Array.from({ length: LOANS }, (_, i) => {
    const productCode = pick(['WEEKLY_GROUP', 'MONTHLY_EMI', 'FLAT_RATE'] as const);
    const p = product(productCode);
    const principal = (big(p.minPrincipalPaise, p.maxPrincipalPaise) / 100n) * 100n;
    const termCount = int(p.minTerm, Math.min(p.maxTerm, p.frequency === 'WEEKLY' ? 40 : 24));
    const base = { ref: `AL${i + 1}`, productCode, principal, termCount, disbursementDate };
    return {
      ...base,
      total: scheduleTotal(base),
      paid: 0n,
      maxOccurred: null,
      clock: firstEventMs,
      status: i < LOANS - PENDING_LOANS ? 'ACTIVE' : 'PENDING',
      posted: [],
      closes: 0,
      reopens: 0,
    } as LoanModel;
  });
  // every borrower has at least one loan; the remaining loans go to random borrowers
  const loanBorrower = loans.map((_, i) => (i < BORROWERS ? borrowers[i].ref : pick(borrowers).ref));

  const steps: Step[] = [];
  let requests = 0;
  let eventCounter = 0;
  let keyCounter = 0;
  const newEvent = () => `adv-evt-${String(++eventCounter).padStart(5, '0')}-${hex(6)}`;
  const newKey = () => `adv-key-${String(++keyCounter).padStart(5, '0')}-${hex(6)}`;
  const add = (s: Omit<Step, 'seq'>) => {
    steps.push({ seq: steps.length + 1, ...s });
    requests += s.requests.length;
  };
  const remaining = (l: LoanModel) => l.total - l.paid;
  const repayReq = (l: LoanModel, amount: unknown, eventId: string, occurredAt: string, key: string | undefined, auth: Auth = 'officer'): Req => ({
    method: 'POST', path: `/api/v1/loans/{loan:${l.ref}}/repayments`, auth, key, body: { amountPaise: typeof amount === 'bigint' ? amount.toString() : amount, eventId, occurredAt },
  });
  const nextTime = (l: LoanModel) => {
    // spread a loan's events over the whole window (about 12 events per loan over ~44 days)
    l.clock = Math.min(lastEventMs - 60_000, l.clock + int(24, 110) * 3_600_000 + int(0, 59) * 60_000);
    return l.clock;
  };
  /** A valid repayment, applied to the model. late=true places it before the loan's latest event time. */
  const valid = (l: LoanModel, amount: bigint, category: string, late = false) => {
    let t: number;
    if (late && l.maxOccurred !== null) t = Math.max(firstEventMs, l.maxOccurred - int(1, 72) * 3_600_000);
    else t = nextTime(l);
    const occurredAt = new Date(t).toISOString();
    const eventId = newEvent();
    const key = newKey();
    const outOfOrder = l.maxOccurred !== null && t < l.maxOccurred;
    l.maxOccurred = l.maxOccurred === null ? t : Math.max(l.maxOccurred, t);
    l.paid += amount;
    l.posted.push({ eventId, key, amount, occurredAt, reversed: false });
    if (l.paid === l.total) {
      l.status = 'CLOSED';
      l.closes++;
    }
    add({ queue: l.ref, category, requests: [repayReq(l, amount, eventId, occurredAt, key)], expect: ['POSTED'], outOfOrder, loggedRejections: 0, records: eventId });
    return l.posted.at(-1)!;
  };
  const smallAmount = (l: LoanModel) => {
    const cap = remaining(l) - 1n; // never close a loan by accident
    if (cap < 1n) return 0n;
    if (rnd() < 0.03) return 1n; // one paisa
    const v = big(l.total / 100n + 1n, l.total / 16n + 1n);
    return v > cap ? cap : v;
  };
  const reverse = (l: LoanModel, eventId: string, category: string, auth: Auth = 'manager', reason = 'Payment returned by the bank (adversarial replay)'): Req => ({
    method: 'POST', path: `/api/v1/repayments/{repayment:${eventId}}/reversal`, auth, body: { reason },
  });
  const applyReversal = (l: LoanModel, p: LoanModel['posted'][number]) => {
    p.reversed = true;
    l.paid -= p.amount;
    if (l.status === 'CLOSED') {
      l.status = 'ACTIVE';
      l.reopens++;
    }
  };

  const disbursed = loans.filter((l) => l.status !== 'PENDING');

  // ---- special per-loan sequences (start of the queue), including concurrency bursts
  disbursed.forEach((l, i) => {
    if (i < 30) {
      // C1: one request sent 6 times at once with the same key -> exactly one posts
      valid(l, smallAmount(l), 'VALID');
      const amount = smallAmount(l);
      const t = nextTime(l);
      const occurredAt = new Date(t).toISOString();
      const eventId = newEvent();
      const key = newKey();
      l.maxOccurred = Math.max(l.maxOccurred ?? t, t);
      l.paid += amount;
      l.posted.push({ eventId, key, amount, occurredAt, reversed: false });
      add({ queue: l.ref, category: 'BURST_SAME_REQUEST_x6', requests: Array.from({ length: 6 }, () => repayReq(l, amount, eventId, occurredAt, key)), expect: ['POSTED', ...Array(5).fill('IDEMPOTENT_REPLAY')], loggedRejections: 0, records: eventId });
    } else if (i < 55) {
      // C2: same eventId and payload under 4 different keys at once -> one posts, three are duplicate events
      const amount = smallAmount(l);
      const t = nextTime(l);
      const occurredAt = new Date(t).toISOString();
      const eventId = newEvent();
      const keys = [newKey(), newKey(), newKey(), newKey()];
      l.maxOccurred = t;
      l.paid += amount;
      l.posted.push({ eventId, key: keys[0], amount, occurredAt, reversed: false });
      add({ queue: l.ref, category: 'BURST_SAME_EVENT_NEW_KEYS_x4', requests: keys.map((k) => repayReq(l, amount, eventId, occurredAt, k)), expect: ['POSTED', 'DUPLICATE_EVENT', 'DUPLICATE_EVENT', 'DUPLICATE_EVENT'], loggedRejections: 0, records: eventId });
      // the winning key is not known in advance, so later same-key duplicates of this event are not generated
      l.posted.at(-1)!.key = '';
    } else if (i < 75) {
      // C3: 8 different valid events on one loan at once -> all post (serialised by the loan lock)
      const reqs: Req[] = [];
      let latest = l.maxOccurred ?? 0;
      for (let k = 0; k < 8; k++) {
        const amount = smallAmount(l) / 2n + 1n;
        const t = nextTime(l);
        const occurredAt = new Date(t).toISOString();
        const eventId = newEvent();
        const key = newKey();
        latest = Math.max(latest, t);
        l.paid += amount;
        l.posted.push({ eventId, key, amount, occurredAt, reversed: false });
        reqs.push(repayReq(l, amount, eventId, occurredAt, key));
      }
      l.maxOccurred = latest;
      add({ queue: l.ref, category: 'BURST_DIFFERENT_EVENTS_x8', requests: reqs, expect: Array(8).fill('POSTED'), loggedRejections: 0 });
      // ids of burst repayments are not recorded individually; keep them out of later reversals
      l.posted.slice(-8).forEach((p) => (p.key = p.key + '#burst'));
    } else if (i < 95) {
      // C4: 5 payments of 40% of the remaining obligation at once -> exactly 2 post, 3 are overpayments
      valid(l, smallAmount(l), 'VALID');
      const amount = (remaining(l) * 40n) / 100n;
      const t = nextTime(l);
      const occurredAt = new Date(t).toISOString();
      const reqs: Req[] = [];
      for (let k = 0; k < 5; k++) reqs.push(repayReq(l, amount, newEvent(), occurredAt, newKey()));
      l.maxOccurred = Math.max(l.maxOccurred ?? t, t);
      l.paid += 2n * amount;
      // which two win is not predicted; record them as posted but unreferenced
      l.posted.push({ eventId: '', key: '#burst', amount, occurredAt, reversed: false }, { eventId: '', key: '#burst', amount, occurredAt, reversed: false });
      add({ queue: l.ref, category: 'BURST_OVERPAYMENT_RACE_x5', requests: reqs, expect: ['POSTED', 'POSTED', '422:OVERPAYMENT', '422:OVERPAYMENT', '422:OVERPAYMENT'], loggedRejections: 3 });
    } else if (i < 115) {
      // C5: 4 managers reverse the same repayment at once -> exactly one reversal
      const p = valid(l, smallAmount(l), 'VALID');
      applyReversal(l, p);
      add({ queue: l.ref, category: 'BURST_REVERSAL_RACE_x4', requests: Array.from({ length: 4 }, () => reverse(l, p.eventId, '')), expect: ['REVERSED', '409:REPAYMENT_ALREADY_REVERSED', '409:REPAYMENT_ALREADY_REVERSED', '409:REPAYMENT_ALREADY_REVERSED'], loggedRejections: 0 });
    } else if (i < 135) {
      // C6: a reversal and a new repayment on the same loan at once -> both succeed
      const p = valid(l, smallAmount(l), 'VALID');
      const amount = smallAmount(l);
      const t = nextTime(l);
      const occurredAt = new Date(t).toISOString();
      const eventId = newEvent();
      const key = newKey();
      applyReversal(l, p);
      l.maxOccurred = Math.max(l.maxOccurred ?? t, t);
      l.paid += amount;
      l.posted.push({ eventId, key: key + '#burst', amount, occurredAt, reversed: false });
      add({ queue: l.ref, category: 'BURST_REVERSAL_WITH_REPAYMENT_x2', requests: [reverse(l, p.eventId, ''), repayReq(l, amount, eventId, occurredAt, key)], expect: ['REVERSED', 'POSTED'], loggedRejections: 0 });
    } else if (i < 165) {
      // Lifecycle: exact payoff closes the loan; a repayment on the closed loan is refused; reversing the
      // payoff reopens it; repayments are accepted again.
      valid(l, smallAmount(l), 'VALID');
      const payoff = valid(l, remaining(l), 'EXACT_PAYOFF_CLOSES_LOAN');
      const t = nextTime(l);
      add({ queue: l.ref, category: 'REPAYMENT_ON_CLOSED_LOAN', requests: [repayReq(l, '100', newEvent(), new Date(t).toISOString(), newKey())], expect: ['422:LOAN_NOT_ACTIVE'], loggedRejections: 1 });
      applyReversal(l, payoff);
      add({ queue: l.ref, category: 'REVERSAL_REOPENS_CLOSED_LOAN', requests: [reverse(l, payoff.eventId, '')], expect: ['REVERSED'], loggedRejections: 0 });
      valid(l, smallAmount(l), 'VALID_AFTER_REOPEN');
    }
  });

  // ---- misc queue (not tied to a disbursed loan)
  const pending = loans.filter((l) => l.status === 'PENDING');
  const misc: Omit<Step, 'seq'>[] = [];
  for (const l of pending) for (let k = 0; k < 3; k++) misc.push({ queue: 'misc', category: 'REPAYMENT_ON_UNDISBURSED_LOAN', requests: [repayReq(l, '50000', newEvent(), new Date(lastEventMs - 3_600_000).toISOString(), newKey())], expect: ['422:LOAN_NOT_ACTIVE'], loggedRejections: 1 });
  for (let k = 0; k < 40; k++) misc.push({ queue: 'misc', category: 'UNKNOWN_LOAN', requests: [{ method: 'POST', path: `/api/v1/loans/${uuid()}/repayments`, auth: 'officer', key: newKey(), body: { amountPaise: '1000', eventId: newEvent(), occurredAt: new Date(lastEventMs - 3_600_000).toISOString() } }], expect: ['404:LOAN_NOT_FOUND'], loggedRejections: 1 });
  for (let k = 0; k < 20; k++) misc.push({ queue: 'misc', category: 'MALFORMED_LOAN_ID', requests: [{ method: 'POST', path: `/api/v1/loans/not-a-uuid-${k}/repayments`, auth: 'officer', key: newKey(), body: { amountPaise: '1000', eventId: newEvent(), occurredAt: new Date(lastEventMs).toISOString() } }], expect: ['400:BAD_REQUEST'], loggedRejections: 0 });
  for (let k = 0; k < 20; k++) misc.push({ queue: 'misc', category: 'REVERSE_UNKNOWN_REPAYMENT', requests: [{ method: 'POST', path: `/api/v1/repayments/${uuid()}/reversal`, auth: 'manager', body: { reason: 'Reversal of a repayment that does not exist' } }], expect: ['404:REPAYMENT_NOT_FOUND'], loggedRejections: 0 });

  // ---- final phase (after all queues): cross-loan reuse and late verbatim replays
  const final: Omit<Step, 'seq'>[] = [];
  const referencable = (l: LoanModel) => l.posted.filter((p) => p.eventId && p.key && !p.key.includes('#'));

  // ---- single random steps until the exact total is reached (round-robin over disbursed loans)
  const FINAL_COUNT = 40 + 30 + 60;
  const target = TOTAL_REQUESTS - misc.reduce((s, m) => s + m.requests.length, 0) - FINAL_COUNT;
  const invalidAmounts: unknown[] = ['0', '-100', '12.50', 'abc', '1e5', '1000000000000001', 0, -5, 10.5, ''];
  let cursor = 0;
  let guard = 0;
  while (requests < target) {
    if (++guard > 200_000) throw new Error('generator could not reach the target');
    const l = disbursed[cursor++ % disbursed.length];
    if (l.status !== 'ACTIVE') continue;
    const refs = referencable(l);
    const unreversed = refs.filter((p) => !p.reversed);
    const reversed = refs.filter((p) => p.reversed);
    const r = rnd();
    const at = () => new Date(nextTime(l)).toISOString();
    if (r < 0.50) {
      const a = smallAmount(l);
      if (a > 0n) valid(l, a, 'VALID');
    } else if (r < 0.58) {
      const a = smallAmount(l);
      if (a > 0n && l.maxOccurred !== null) valid(l, a, 'VALID_LATE_ARRIVAL', true);
    } else if (r < 0.65 && refs.length) {
      const p = pick(refs);
      add({ queue: l.ref, category: 'DUPLICATE_SAME_KEY', requests: [repayReq(l, p.amount, p.eventId, p.occurredAt, p.key)], expect: ['IDEMPOTENT_REPLAY'], loggedRejections: 0 });
    } else if (r < 0.70 && refs.length) {
      const p = pick(refs);
      add({ queue: l.ref, category: 'DUPLICATE_EVENT_NEW_KEY', requests: [repayReq(l, p.amount, p.eventId, p.occurredAt, newKey())], expect: ['DUPLICATE_EVENT'], loggedRejections: 0 });
    } else if (r < 0.72 && refs.length) {
      const p = pick(refs);
      add({ queue: l.ref, category: 'EVENT_ID_REUSED_DIFFERENT_AMOUNT', requests: [repayReq(l, p.amount + 1n, p.eventId, p.occurredAt, newKey())], expect: ['409:EVENT_ID_CONFLICT'], loggedRejections: 1 });
    } else if (r < 0.74 && refs.length) {
      const p = pick(refs);
      add({ queue: l.ref, category: 'IDEMPOTENCY_KEY_REUSED_DIFFERENT_PAYLOAD', requests: [repayReq(l, p.amount + 7n, newEvent(), p.occurredAt, p.key)], expect: ['409:IDEMPOTENCY_KEY_REUSED'], loggedRejections: 1 });
    } else if (r < 0.77) {
      add({ queue: l.ref, category: 'INVALID_AMOUNT', requests: [repayReq(l, pick(invalidAmounts), newEvent(), at(), newKey())], expect: ['400:VALIDATION_FAILED'], loggedRejections: 0 });
    } else if (r < 0.795) {
      add({ queue: l.ref, category: 'OVERPAYMENT_BY_ONE_PAISA', requests: [repayReq(l, remaining(l) + 1n, newEvent(), at(), newKey())], expect: ['422:OVERPAYMENT'], loggedRejections: 1 });
    } else if (r < 0.805) {
      add({ queue: l.ref, category: 'OVERPAYMENT_GROSS', requests: [repayReq(l, l.total * 3n, newEvent(), at(), newKey())], expect: ['422:OVERPAYMENT'], loggedRejections: 1 });
    } else if (r < 0.815) {
      add({ queue: l.ref, category: 'OCCURRED_IN_FUTURE', requests: [repayReq(l, '1000', newEvent(), '2099-01-01T00:00:00.000Z', newKey())], expect: ['422:OCCURRED_AT_IN_FUTURE'], loggedRejections: 1 });
    } else if (r < 0.825) {
      add({ queue: l.ref, category: 'OCCURRED_BEFORE_DISBURSEMENT', requests: [repayReq(l, '1000', newEvent(), istInstant(addDays(parseIsoDate(l.disbursementDate), -2), 10 * 60).toISOString(), newKey())], expect: ['422:OCCURRED_BEFORE_DISBURSEMENT'], loggedRejections: 1 });
    } else if (r < 0.835) {
      add({ queue: l.ref, category: 'NO_TOKEN', requests: [repayReq(l, '1000', newEvent(), at(), newKey(), 'none')], expect: ['401:UNAUTHORIZED'], loggedRejections: 0 });
    } else if (r < 0.845) {
      add({ queue: l.ref, category: 'TAMPERED_TOKEN', requests: [repayReq(l, '1000', newEvent(), at(), newKey(), 'bad')], expect: ['401:UNAUTHORIZED'], loggedRejections: 0 });
    } else if (r < 0.855) {
      add({ queue: l.ref, category: 'AUDITOR_POSTS_REPAYMENT', requests: [repayReq(l, '1000', newEvent(), at(), newKey(), 'auditor')], expect: ['403:FORBIDDEN'], loggedRejections: 0 });
    } else if (r < 0.86) {
      add({ queue: l.ref, category: 'MISSING_IDEMPOTENCY_KEY', requests: [repayReq(l, '1000', newEvent(), at(), undefined)], expect: ['400:IDEMPOTENCY_KEY_REQUIRED'], loggedRejections: 0 });
    } else if (r < 0.865) {
      add({ queue: l.ref, category: 'INVALID_IDEMPOTENCY_KEY', requests: [repayReq(l, '1000', newEvent(), at(), 'bad key!')], expect: ['400:IDEMPOTENCY_KEY_INVALID'], loggedRejections: 0 });
    } else if (r < 0.90 && unreversed.length) {
      const p = pick(unreversed);
      applyReversal(l, p);
      add({ queue: l.ref, category: 'REVERSAL', requests: [reverse(l, p.eventId, '')], expect: ['REVERSED'], loggedRejections: 0 });
    } else if (r < 0.915 && reversed.length) {
      add({ queue: l.ref, category: 'REVERSAL_OF_REVERSED_REPAYMENT', requests: [reverse(l, pick(reversed).eventId, '')], expect: ['409:REPAYMENT_ALREADY_REVERSED'], loggedRejections: 0 });
    } else if (r < 0.925 && refs.length) {
      add({ queue: l.ref, category: 'OFFICER_ATTEMPTS_REVERSAL', requests: [reverse(l, pick(refs).eventId, '', 'officer')], expect: ['403:FORBIDDEN'], loggedRejections: 0 });
    } else if (r < 0.93 && refs.length) {
      add({ queue: l.ref, category: 'REVERSAL_REASON_TOO_SHORT', requests: [reverse(l, pick(refs).eventId, '', 'manager', 'bounced')], expect: ['400:VALIDATION_FAILED'], loggedRejections: 0 });
    } else if (r < 0.935 && refs.length) {
      add({ queue: l.ref, category: 'REVERSAL_REASON_BLANK_PADDED', requests: [reverse(l, pick(refs).eventId, '', 'manager', '    short     ')], expect: ['400:REVERSAL_REASON_REQUIRED'], loggedRejections: 0 });
    } else {
      const a = smallAmount(l);
      if (a > 0n) valid(l, a, 'VALID');
    }
  }
  if (requests !== target) throw new Error(`generator overshot: ${requests} vs ${target}`);
  for (const m of misc) add(m);

  // final phase content
  const withRefs = disbursed.filter((l) => referencable(l).length > 0);
  for (let k = 0; k < 40; k++) {
    const a = withRefs[k % withRefs.length];
    const b = withRefs[(k + 7) % withRefs.length];
    const p = pick(referencable(a));
    final.push({ queue: 'final', category: 'EVENT_ID_REUSED_ON_ANOTHER_LOAN', requests: [repayReq(b, p.amount, p.eventId, p.occurredAt, newKey())], expect: ['409:EVENT_ID_CONFLICT'], loggedRejections: 1 });
  }
  for (let k = 0; k < 30; k++) {
    const a = withRefs[(k * 3) % withRefs.length];
    const b = withRefs[(k * 3 + 11) % withRefs.length];
    const p = pick(referencable(a));
    final.push({ queue: 'final', category: 'IDEMPOTENCY_KEY_REUSED_ON_ANOTHER_LOAN', requests: [repayReq(b, '1000', newEvent(), new Date(lastEventMs - 3_600_000).toISOString(), p.key)], expect: ['409:IDEMPOTENCY_KEY_REUSED'], loggedRejections: 1 });
  }
  for (let k = 0; k < 60; k++) {
    const a = withRefs[(k * 5) % withRefs.length];
    const p = pick(referencable(a));
    final.push({ queue: 'final', category: p.reversed ? 'LATE_REPLAY_OF_REVERSED_REPAYMENT' : 'LATE_REPLAY_SAME_KEY', requests: [repayReq(a, p.amount, p.eventId, p.occurredAt, p.key)], expect: ['IDEMPOTENT_REPLAY'], loggedRejections: 0 });
  }
  for (const f of final) add(f);
  if (requests !== TOTAL_REQUESTS) throw new Error(`expected exactly ${TOTAL_REQUESTS} requests, generated ${requests}`);

  return { anchor, disbursementDate, borrowers, loans, loanBorrower, steps };
}

// ---------------------------------------------------------------- HTTP
let BASE = '';
interface Resp { status: number; label: Label; outOfOrder?: boolean; id?: string; ms: number; transportError?: string }
async function send(r: Req, token: string | null, resolvePath: (p: string) => string): Promise<Resp> {
  const t = performance.now();
  try {
    const res = await fetch(`${BASE}${resolvePath(r.path)}`, {
      method: r.method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(r.key !== undefined ? { 'idempotency-key': r.key } : {}) },
      body: JSON.stringify(r.body),
    });
    const text = await res.text();
    const body = text ? JSON.parse(text) : null;
    const ms = performance.now() - t;
    const outcome = res.headers.get('x-delivery-outcome');
    if (res.status === 201 && r.path.endsWith('/reversal')) return { status: 201, label: 'REVERSED', ms };
    if (res.status === 201 && outcome === 'IDEMPOTENT_REPLAY') return { status: 201, label: 'IDEMPOTENT_REPLAY', id: body?.id, ms };
    if (res.status === 201 && outcome === 'DUPLICATE_EVENT') return { status: 201, label: 'DUPLICATE_EVENT', id: body?.id, ms };
    if (res.status === 201) return { status: 201, label: 'POSTED', outOfOrder: !!body?.outOfOrder, id: body?.id, ms };
    return { status: res.status, label: `${res.status}:${body?.code ?? 'NO_CODE'}`, ms };
  } catch (e) {
    return { status: 0, label: 'TRANSPORT_ERROR', ms: performance.now() - t, transportError: String(e) };
  }
}

const classify = (label: Label) =>
  label === 'POSTED' || label === 'REVERSED' ? 'accepted'
    : label === 'IDEMPOTENT_REPLAY' || label === 'DUPLICATE_EVENT' ? 'duplicateHandled'
      : /^40[13]:/.test(label) ? 'authRejection'
        : /^400:/.test(label) ? 'validationRejection'
          : /^4\d\d:/.test(label) ? 'businessRejection'
            : 'systemFailure';

const sameMultiset = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join('|') === [...b].sort().join('|');
const pct = (xs: number[], p: number) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((x, y) => x - y);
  return Number(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))].toFixed(1));
};

async function waitForHealth(timeoutMs = 60_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if ((await fetch(`${BASE}/api/v1/health`)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('application did not become healthy');
}

async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

// ---------------------------------------------------------------- main
async function main() {
  const anchorArg = process.argv.find((a) => a.startsWith('--anchor='))?.slice(9);
  const anchor = anchorArg ?? formatIsoDate(addDays(parseIsoDate(new Date(Date.now() + IST_MS).toISOString().slice(0, 10)), -1));
  const scenario = generate(anchor);
  const steps = scenario.steps;
  const selfTest = process.argv.includes('--self-test');
  const corrupted: number[] = [];
  if (selfTest) {
    const a = steps.find((s) => s.category === 'OVERPAYMENT_BY_ONE_PAISA')!;
    a.expect = ['POSTED'];
    const b = steps.find((s) => s.category === 'DUPLICATE_SAME_KEY')!;
    b.expect = ['POSTED'];
    const c = steps.find((s) => s.category === 'VALID_LATE_ARRIVAL' && s.outOfOrder)!;
    c.outOfOrder = false;
    corrupted.push(a.seq, b.seq, c.seq);
    console.log(`[adversarial] SELF-TEST: corrupted predictions of steps ${corrupted.join(', ')}`);
  }
  const countBy = (f: (s: Step) => string, w: (s: Step) => number = (s) => s.requests.length) =>
    steps.reduce<Record<string, number>>((m, s) => ({ ...m, [f(s)]: (m[f(s)] ?? 0) + w(s) }), {});
  const expectedLabels = steps.flatMap((s) => s.expect);
  const datasetSummary = {
    seed: SEED,
    anchorDate: anchor,
    disbursementDate: scenario.disbursementDate,
    borrowers: scenario.borrowers.length,
    loans: scenario.loans.length,
    loansDisbursed: scenario.loans.length - PENDING_LOANS,
    loansLeftUndisbursed: PENDING_LOANS,
    totalRequests: steps.reduce((s, x) => s + x.requests.length, 0),
    steps: steps.length,
    concurrencyBursts: steps.filter((s) => s.requests.length > 1).length,
    requestsInBursts: steps.filter((s) => s.requests.length > 1).reduce((s, x) => s + x.requests.length, 0),
    requestsByCategory: countBy((s) => s.category),
    expectedByClass: expectedLabels.reduce<Record<string, number>>((m, l) => ({ ...m, [classify(l)]: (m[classify(l)] ?? 0) + 1 }), {}),
    expectedByLabel: expectedLabels.reduce<Record<string, number>>((m, l) => ({ ...m, [l]: (m[l] ?? 0) + 1 }), {}),
  };
  mkdirSync('data', { recursive: true });
  if (!selfTest) writeFileSync('data/adversarial-dataset.json', JSON.stringify(toJsonSafe({ summary: datasetSummary, borrowers: scenario.borrowers, loans: scenario.loans.map((l) => ({ ref: l.ref, productCode: l.productCode, principalPaise: l.principal, termCount: l.termCount, disbursementDate: l.status === 'PENDING' ? null : l.disbursementDate, scheduleTotalPaise: l.total })), steps }), null, 1) + '\n');
  console.log(`[adversarial] scenario: ${datasetSummary.totalRequests} requests in ${steps.length} steps, anchor ${anchor}`);
  if (datasetSummary.totalRequests !== TOTAL_REQUESTS) throw new Error('scenario must contain exactly 5,000 requests');

  const url = await prepareDatabase(ENV_FILE, true, { baseName: 'loan_ledger_adversarial_replay' });
  loadEnvFile(ENV_FILE, true);
  process.env.DATABASE_URL = url;
  BASE = `http://127.0.0.1:${PORT}`;
  console.log(`[adversarial] starting application on :${PORT} against ${databaseName(url)} (cron disabled)`);
  const app: ChildProcess = spawn(process.execPath, ['dist/src/main.js'], {
    env: { ...process.env, DATABASE_URL: url, PORT, ACCRUAL_CRON_ENABLED: 'false', ENV_FILE },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const stopApp = () => { if (!app.killed) app.kill('SIGTERM'); };
  process.on('exit', stopApp);

  try {
    await waitForHealth();
    const login = async (email: string, pw: string) => {
      const r = await fetch(`${BASE}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: pw }) });
      return ((await r.json()) as { accessToken: string }).accessToken;
    };
    const tokens: Record<Auth, string | null> = {
      officer: await login('officer@example.test', process.env.SEED_LOAN_OFFICER_PASSWORD!),
      manager: await login('manager@example.test', process.env.SEED_MANAGER_PASSWORD!),
      auditor: await login('auditor@example.test', process.env.SEED_AUDITOR_PASSWORD!),
      none: null,
      bad: null,
    };
    const o = tokens.officer!;
    tokens.bad = o.slice(0, -4) + (o.slice(-4) === 'AAAA' ? 'BBBB' : 'AAAA'); // signature no longer matches

    // ---- setup
    const t0 = performance.now();
    const borrowerIds = new Map<string, string>();
    await pool(scenario.borrowers, WORKERS, async (b) => {
      const r = await call('POST', '/api/v1/borrowers', o, { borrowerCode: b.borrowerCode, fullName: b.fullName, phone: b.phone, city: b.city });
      if (r.status !== 201) throw new Error(`borrower ${b.ref}: ${r.status} ${JSON.stringify(r.body)}`);
      borrowerIds.set(b.ref, r.body.id);
    });
    const loanIds = new Map<string, string>();
    const scheduleMismatches: string[] = [];
    await pool(scenario.loans.map((l, i) => ({ l, i })), WORKERS, async ({ l, i }) => {
      const r = await call('POST', '/api/v1/loans', o, { borrowerId: borrowerIds.get(scenario.loanBorrower[i]), productCode: l.productCode, principalPaise: l.principal.toString(), termCount: l.termCount });
      if (r.status !== 201) throw new Error(`loan ${l.ref}: ${r.status} ${JSON.stringify(r.body)}`);
      loanIds.set(l.ref, r.body.id);
      if (l.status === 'PENDING') return;
      const d = await call('POST', `/api/v1/loans/${r.body.id}/disburse`, tokens.manager!, { disbursementDate: l.disbursementDate });
      if (d.status !== 200) throw new Error(`disburse ${l.ref}: ${d.status} ${JSON.stringify(d.body)}`);
      const s = await call('GET', `/api/v1/loans/${r.body.id}/schedule`, o);
      const lines: { totalPaise: string }[] = Array.isArray(s.body) ? s.body : (s.body.installments ?? s.body.data ?? []);
      const apiTotal = lines.reduce((sum, x) => sum + BigInt(x.totalPaise), 0n);
      if (apiTotal !== l.total) scheduleMismatches.push(`${l.ref}: model ${l.total} api ${apiTotal}`);
    });
    const tSetup = performance.now();
    if (scheduleMismatches.length) throw new Error(`schedule totals differ from the model: ${scheduleMismatches.slice(0, 5).join('; ')}`);
    console.log(`[adversarial] setup: ${borrowerIds.size} borrowers, ${loanIds.size} loans (${loanIds.size - PENDING_LOANS} disbursed) in ${((tSetup - t0) / 1000).toFixed(1)}s; schedule totals match the model`);

    // ---- stream
    const repaymentIds = new Map<string, string>();
    const resolvePath = (p: string) => p
      .replace(/\{loan:([^}]+)\}/, (_, ref) => loanIds.get(ref)!)
      .replace(/\{repayment:([^}]+)\}/, (_, ev) => repaymentIds.get(ev) ?? '00000000-0000-4000-8000-000000000000');
    const results = new Map<number, Resp[]>();
    const runStep = async (s: Step) => {
      const rs = s.requests.length === 1
        ? [await send(s.requests[0], tokens[s.requests[0].auth], resolvePath)]
        : await Promise.all(s.requests.map((r) => send(r, tokens[r.auth], resolvePath)));
      results.set(s.seq, rs);
      if (s.records) {
        const posted = rs.find((r) => r.label === 'POSTED' && r.id);
        if (posted?.id) repaymentIds.set(s.records, posted.id);
      }
    };
    const queues = new Map<string, Step[]>();
    for (const s of steps.filter((x) => x.queue !== 'final')) queues.set(s.queue, [...(queues.get(s.queue) ?? []), s]);
    // spread the misc queue so it runs in parallel with loan queues
    const misc = queues.get('misc') ?? [];
    queues.delete('misc');
    const work = [...queues.values(), ...Array.from({ length: 4 }, (_, k) => misc.filter((_, i) => i % 4 === k))];
    const tStream = performance.now();
    await pool(work, WORKERS, async (q) => {
      for (const s of q) await runStep(s);
    });
    for (const s of steps.filter((x) => x.queue === 'final')) await runStep(s);
    const tStreamEnd = performance.now();
    console.log(`[adversarial] stream done in ${((tStreamEnd - tStream) / 1000).toFixed(1)}s`);

    // ---- compare with predictions
    const mismatches: { seq: number; category: string; expected: string[]; actual: string[] }[] = [];
    const outOfOrderMismatches: { seq: number; expected: boolean; actual: boolean | undefined }[] = [];
    const actualByClass: Record<string, number> = {};
    const actualByLabel: Record<string, number> = {};
    const latencyByClass: Record<string, number[]> = {};
    let predictedOutOfOrder = 0;
    let actualOutOfOrderOnPredicted = 0;
    let burstOutOfOrder = 0;
    const transportErrors: string[] = [];
    for (const s of steps) {
      const rs = results.get(s.seq)!;
      const labels = rs.map((r) => r.label);
      for (const r of rs) {
        const c = classify(r.label);
        actualByClass[c] = (actualByClass[c] ?? 0) + 1;
        actualByLabel[r.label] = (actualByLabel[r.label] ?? 0) + 1;
        (latencyByClass[c] ??= []).push(r.ms);
        if (r.transportError) transportErrors.push(r.transportError);
      }
      if (!sameMultiset(labels, s.expect)) mismatches.push({ seq: s.seq, category: s.category, expected: s.expect, actual: labels });
      if (s.requests.length === 1 && s.expect[0] === 'POSTED') {
        if (s.outOfOrder) predictedOutOfOrder++;
        if (rs[0].outOfOrder) actualOutOfOrderOnPredicted++;
        if (rs[0].label === 'POSTED' && rs[0].outOfOrder !== s.outOfOrder) outOfOrderMismatches.push({ seq: s.seq, expected: !!s.outOfOrder, actual: rs[0].outOfOrder });
      } else {
        burstOutOfOrder += rs.filter((r) => r.label === 'POSTED' && r.outOfOrder).length;
      }
    }

    // ---- independent end-state checks
    const disbursed = scenario.loans.filter((l) => l.status !== 'PENDING');
    const payoffMismatches: string[] = [];
    const statusMismatches: string[] = [];
    await pool(scenario.loans, WORKERS, async (l) => {
      const id = loanIds.get(l.ref)!;
      if (l.status === 'PENDING') {
        const g = await call('GET', `/api/v1/loans/${id}`, o);
        if (g.body.status !== 'CREATED') statusMismatches.push(`${l.ref}: model PENDING api ${g.body.status}`);
        return;
      }
      const b = await call('GET', `/api/v1/loans/${id}/balance`, o);
      const expectedPayoff = l.total - l.paid;
      if (BigInt(b.body.payoffAmountPaise) !== expectedPayoff) payoffMismatches.push(`${l.ref}: model ${expectedPayoff} api ${b.body.payoffAmountPaise}`);
      if (b.body.status !== l.status) statusMismatches.push(`${l.ref}: model ${l.status} api ${b.body.status}`);
    });
    const recon = (await call('GET', '/api/v1/ledger/reconciliation', tokens.manager!)).body;
    const independent = await verifyLedger(url);

    const { PrismaClient } = await import('@prisma/client');
    const db = new PrismaClient({ datasources: { db: { url } } });
    const model = {
      postedRepayments: disbursed.reduce((s, l) => s + l.posted.length, 0),
      reversals: disbursed.reduce((s, l) => s + l.posted.filter((p) => p.reversed).length, 0),
      netRepaidPaise: disbursed.reduce((s, l) => s + l.paid, 0n),
      closedLoans: disbursed.filter((l) => l.status === 'CLOSED').length,
      closures: disbursed.reduce((s, l) => s + l.closes, 0),
      reopenings: disbursed.reduce((s, l) => s + l.reopens, 0),
      loggedRejections: steps.reduce((s, x) => s + x.loggedRejections, 0),
      replays: expectedLabels.filter((l) => l === 'IDEMPOTENT_REPLAY').length,
      duplicateEvents: expectedLabels.filter((l) => l === 'DUPLICATE_EVENT').length,
      authenticationDenied: expectedLabels.filter((l) => l.startsWith('401:')).length,
      authorizationDenied: expectedLabels.filter((l) => l.startsWith('403:')).length,
    };
    const q1 = async (sql: string) => (await db.$queryRawUnsafe<{ n: bigint }[]>(sql))[0].n;
    const dbState = {
      repayments: await db.repayment.count(),
      reversals: await db.repaymentReversal.count(),
      reopeningReversals: await db.repaymentReversal.count({ where: { reopenedLoan: true } }),
      netRepaidPaise: await q1(`SELECT COALESCE(SUM(r.amount_paise),0)::bigint n FROM repayments r WHERE NOT EXISTS (SELECT 1 FROM repayment_reversals x WHERE x.repayment_id = r.id)`),
      loansByStatus: Object.fromEntries((await db.loan.groupBy({ by: ['status'], _count: true })).map((g) => [g.status, g._count])),
      deliveryLog: Object.fromEntries((await db.repaymentEvent.groupBy({ by: ['outcome'], _count: true })).map((g) => [g.outcome, g._count])),
      rejectedByCode: Object.fromEntries((await db.repaymentEvent.groupBy({ by: ['errorCode'], where: { outcome: 'REJECTED' }, _count: true })).map((g) => [g.errorCode ?? 'null', g._count])),
      audit: Object.fromEntries((await db.auditLog.groupBy({ by: ['action'], _count: true })).map((g) => [g.action, g._count])),
      ledgerTransactionsByType: Object.fromEntries((await db.ledgerTransaction.groupBy({ by: ['type'], _count: true })).map((g) => [g.type, g._count])),
      accrualRecords: await db.accrualRecord.count(),
    };

    // ---- accrual over the adversarial end state, then re-check
    const tAcc = performance.now();
    const accrual = await call('POST', '/api/v1/accruals/run', tokens.manager!, { asOfDate: anchor });
    const accrualSeconds = (performance.now() - tAcc) / 1000;
    const reconAfterAccrual = (await call('GET', '/api/v1/ledger/reconciliation', tokens.manager!)).body;
    const independentAfterAccrual = await verifyLedger(url);
    await db.$disconnect();

    const streamSeconds = (tStreamEnd - tStream) / 1000;
    const checks = {
      exactly5000Requests: steps.reduce((s, x) => s + x.requests.length, 0) === TOTAL_REQUESTS && [...results.values()].reduce((s, r) => s + r.length, 0) === TOTAL_REQUESTS,
      everyResponseMatchesItsPrediction: mismatches.length === 0,
      everyOutOfOrderFlagMatchesItsPrediction: outOfOrderMismatches.length === 0,
      noSystemFailures: (actualByClass.systemFailure ?? 0) === 0,
      noTransportErrors: transportErrors.length === 0,
      dbRepaymentsEqualModel: dbState.repayments === model.postedRepayments,
      dbReversalsEqualModel: dbState.reversals === model.reversals,
      dbReopeningsEqualModel: dbState.reopeningReversals === model.reopenings,
      netRepaidEqualsModel: dbState.netRepaidPaise === model.netRepaidPaise,
      everyLoanPayoffEqualsModel: payoffMismatches.length === 0,
      everyLoanStatusEqualsModel: statusMismatches.length === 0,
      closedLoansEqualModel: (dbState.loansByStatus.CLOSED ?? 0) === model.closedLoans,
      deliveryLogPostedEqualsModel: (dbState.deliveryLog.POSTED ?? 0) === model.postedRepayments,
      deliveryLogReplaysEqualModel: (dbState.deliveryLog.IDEMPOTENT_REPLAY ?? 0) === model.replays,
      deliveryLogDuplicateEventsEqualModel: (dbState.deliveryLog.DUPLICATE_EVENT ?? 0) === model.duplicateEvents,
      deliveryLogRejectionsEqualModel: (dbState.deliveryLog.REJECTED ?? 0) === model.loggedRejections,
      auditAuthenticationDeniedEqualsModel: (dbState.audit.AUTHENTICATION_DENIED ?? 0) === model.authenticationDenied,
      auditAuthorizationDeniedEqualsModel: (dbState.audit.AUTHORIZATION_DENIED ?? 0) === model.authorizationDenied,
      auditReversalsEqualModel: (dbState.audit.REPAYMENT_REVERSED ?? 0) === model.reversals,
      auditReopeningsEqualModel: (dbState.audit.LOAN_REOPENED ?? 0) === model.reopenings,
      auditClosuresEqualModel: (dbState.audit.LOAN_CLOSED ?? 0) === model.closures,
      trialBalanceBalanced: recon.trialBalance.differencePaise === '0' && recon.trialBalance.unbalancedTransactionCount === 0,
      allLoansReconciled: recon.loans.loansWithMismatches === 0,
      independentSqlVerificationPassed: independent.pass,
      accrualRunSucceeded: accrual.status === 200 && accrual.body.errorCount === 0,
      trialBalanceBalancedAfterAccrual: reconAfterAccrual.trialBalance.differencePaise === '0' && reconAfterAccrual.trialBalance.unbalancedTransactionCount === 0,
      allLoansReconciledAfterAccrual: reconAfterAccrual.loans.loansWithMismatches === 0,
      independentSqlVerificationPassedAfterAccrual: independentAfterAccrual.pass,
    };

    const out = {
      generatedAt: new Date().toISOString(),
      database: databaseName(url),
      scenario: datasetSummary,
      outcomes: {
        actualByClass,
        actualByLabel,
        mismatches: mismatches.slice(0, 100),
        mismatchCount: mismatches.length,
        outOfOrder: { predictedOnSingleRequests: predictedOutOfOrder, flaggedOnSingleRequests: actualOutOfOrderOnPredicted, mismatches: outOfOrderMismatches.slice(0, 50), flaggedInsideBurstsNotPredicted: burstOutOfOrder },
        transportErrors: transportErrors.slice(0, 20),
      },
      model,
      database_state: dbState,
      endState: { payoffMismatches: payoffMismatches.slice(0, 50), statusMismatches: statusMismatches.slice(0, 50) },
      ledger: {
        totalDebitsPaise: recon.trialBalance.totalDebitsPaise,
        totalCreditsPaise: recon.trialBalance.totalCreditsPaise,
        differencePaise: recon.trialBalance.differencePaise,
        journalTransactions: recon.trialBalance.journalTransactionCount,
        ledgerEntries: recon.trialBalance.ledgerEntryCount,
        unbalancedJournalTransactions: recon.trialBalance.unbalancedTransactionCount,
        loansChecked: recon.loans.loansChecked,
        loansReconciled: recon.loans.loansReconciled,
        reconciliationTotals: recon.loans.totals,
        afterAccrual: {
          accrual: accrual.body,
          totalDebitsPaise: reconAfterAccrual.trialBalance.totalDebitsPaise,
          differencePaise: reconAfterAccrual.trialBalance.differencePaise,
          loansReconciled: reconAfterAccrual.loans.loansReconciled,
          loansWithMismatches: reconAfterAccrual.loans.loansWithMismatches,
        },
      },
      independentSqlVerification: { pass: independent.pass, sqlChecks: independent.sqlChecks, passAfterAccrual: independentAfterAccrual.pass },
      timing: {
        setupSeconds: Number(((tSetup - t0) / 1000).toFixed(3)),
        streamSeconds: Number(streamSeconds.toFixed(3)),
        accrualSeconds: Number(accrualSeconds.toFixed(3)),
        requestsPerSecond: Number((TOTAL_REQUESTS / streamSeconds).toFixed(1)),
        latencyMsByClass: Object.fromEntries(Object.entries(latencyByClass).map(([k, v]) => [k, { n: v.length, p50: pct(v, 50), p95: pct(v, 95), p99: pct(v, 99), max: pct(v, 100) }])),
        workers: WORKERS,
        note: 'Single run on the local machine; durations include the HTTP round trip from this script.',
      },
      checks,
      allChecksPassed: Object.values(checks).every(Boolean),
    };
    mkdirSync('reports', { recursive: true });
    if (selfTest) {
      const flagged = [...mismatches.map((m) => m.seq), ...outOfOrderMismatches.map((m) => m.seq)].sort((x, y) => x - y);
      const detected = flagged.length === corrupted.length && [...corrupted].sort((x, y) => x - y).every((v, i) => v === flagged[i]);
      writeFileSync('reports/adversarial-selftest-results.json', JSON.stringify(toJsonSafe({ generatedAt: out.generatedAt, database: out.database, corruptedSteps: corrupted, flaggedSteps: flagged, everyCorruptionDetectedAndNothingElse: detected, allChecksPassed: out.allChecksPassed, failedChecks: Object.entries(checks).filter(([, v]) => !v).map(([k]) => k) }), null, 2) + '\n');
      console.log(`[adversarial] SELF-TEST: corrupted ${JSON.stringify(corrupted)}, flagged ${JSON.stringify(flagged)} -> ${detected && !out.allChecksPassed ? 'checker works' : 'CHECKER DID NOT DETECT THE CORRUPTION'}`);
      process.exitCode = detected && !out.allChecksPassed ? 0 : 3;
      return;
    }
    writeFileSync('reports/adversarial-replay-results.json', JSON.stringify(toJsonSafe(out), null, 2) + '\n');
    writeFileSync('reports/adversarial-replay-report.md', renderReport(out));
    console.log(`[adversarial] mismatches: ${mismatches.length}; out-of-order mismatches: ${outOfOrderMismatches.length}; system failures: ${actualByClass.systemFailure ?? 0}`);
    console.log(`[adversarial] failed checks: ${JSON.stringify(Object.entries(checks).filter(([, v]) => !v).map(([k]) => k))}`);
    console.log(`[adversarial] all checks passed: ${out.allChecksPassed}`);
    if (!out.allChecksPassed) process.exitCode = 2;
  } finally {
    stopApp();
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderReport(r: any): string {
  const yes = (b: boolean) => (b ? 'PASS' : 'FAIL');
  const rows = (o: Record<string, unknown>) => Object.entries(o).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `| ${k} | ${String(v)} |`).join('\n');
  const cls = ['accepted', 'duplicateHandled', 'businessRejection', 'validationRejection', 'authRejection', 'systemFailure']
    .map((k) => `| ${k} | ${r.scenario.expectedByClass[k] ?? 0} | ${r.outcomes.actualByClass[k] ?? 0} |`).join('\n');
  const lat = Object.entries(r.timing.latencyMsByClass).map(([k, v]) => {
    const x = v as { n: number; p50: number; p95: number; p99: number; max: number };
    return `| ${k} | ${x.n} | ${x.p50} | ${x.p95} | ${x.p99} | ${x.max} |`;
  }).join('\n');
  const mism = r.outcomes.mismatchCount === 0 ? 'None.' : r.outcomes.mismatches.map((m: { seq: number; category: string; expected: string[]; actual: string[] }) => `- step ${m.seq} (${m.category}): expected ${m.expected.join(', ')}; got ${m.actual.join(', ')}`).join('\n');
  return `# Adversarial replay report

Generated by \`npm run replay:adversarial\` at ${r.generatedAt} against the freshly created database \`${r.database}\`.
Every number below was measured in that run; raw output: \`reports/adversarial-replay-results.json\`. This run is
separate from the original 5,000-event benchmark (\`reports/replay-report.md\`), which it does not modify.

**All checks passed: ${r.allChecksPassed ? 'YES' : 'NO'}.** ${r.outcomes.mismatchCount} of ${r.scenario.totalRequests} responses differed from their prediction; ${r.outcomes.actualByClass.systemFailure ?? 0} system failures.

## Scenario

Seed ${r.scenario.seed}; anchor date ${r.scenario.anchorDate}; ${r.scenario.loansDisbursed} loans disbursed on ${r.scenario.disbursementDate}, ${r.scenario.loansLeftUndisbursed} left awaiting disbursement;
${r.scenario.borrowers} borrowers, ${r.scenario.loans} loans; **${r.scenario.totalRequests} requests** in ${r.scenario.steps} steps, of which ${r.scenario.concurrencyBursts} are concurrency bursts (${r.scenario.requestsInBursts} requests fired simultaneously in groups).

Every request's outcome was predicted while generating the scenario by a model that does not call the service
(schedule total from the schedule engine, cross-checked against the API after disbursement; non-reversed amount
paid; latest event time; status; used event ids and keys). Bursts are checked as a group (the multiset of outcomes),
because which concurrent request wins is not deterministic.

| Category | Requests |
|---|---|
${rows(r.scenario.requestsByCategory)}

## Outcomes: predicted vs measured

| Class | Predicted | Measured |
|---|---|---|
${cls}

Business rejections are refusals by the domain rules (overpayment, inactive loan, conflicts, unknown entities); validation
rejections are malformed input; auth rejections are 401/403; system failures are 5xx responses or transport errors.

| Response | Measured count |
|---|---|
${rows(r.outcomes.actualByLabel)}

Mismatches against predictions:
${mism}

Out-of-order: ${r.outcomes.outOfOrder.predictedOnSingleRequests} single repayments were predicted out of order and ${r.outcomes.outOfOrder.flaggedOnSingleRequests} were flagged; ${r.outcomes.outOfOrder.mismatches.length} flag mismatches. (${r.outcomes.outOfOrder.flaggedInsideBurstsNotPredicted} repayments inside concurrent bursts were flagged; their order is not predictable, so they are not compared.)

## End state checked independently

| Measure | Model | Database / API |
|---|---|---|
| Repayments posted | ${r.model.postedRepayments} | ${r.database_state.repayments} |
| Repayments reversed | ${r.model.reversals} | ${r.database_state.reversals} |
| Reversals that reopened a closed loan | ${r.model.reopenings} | ${r.database_state.reopeningReversals} |
| Net repaid (paise) | ${r.model.netRepaidPaise} | ${r.database_state.netRepaidPaise} |
| Closed loans | ${r.model.closedLoans} | ${r.database_state.loansByStatus.CLOSED ?? 0} |
| Delivery log: posted / replays / duplicate events / rejected | ${r.model.postedRepayments} / ${r.model.replays} / ${r.model.duplicateEvents} / ${r.model.loggedRejections} | ${r.database_state.deliveryLog.POSTED ?? 0} / ${r.database_state.deliveryLog.IDEMPOTENT_REPLAY ?? 0} / ${r.database_state.deliveryLog.DUPLICATE_EVENT ?? 0} / ${r.database_state.deliveryLog.REJECTED ?? 0} |
| Audit: authentication denied / authorization denied | ${r.model.authenticationDenied} / ${r.model.authorizationDenied} | ${r.database_state.audit.AUTHENTICATION_DENIED ?? 0} / ${r.database_state.audit.AUTHORIZATION_DENIED ?? 0} |
| Audit: repayments reversed / loans reopened / loans closed | ${r.model.reversals} / ${r.model.reopenings} / ${r.model.closures} | ${r.database_state.audit.REPAYMENT_REVERSED ?? 0} / ${r.database_state.audit.LOAN_REOPENED ?? 0} / ${r.database_state.audit.LOAN_CLOSED ?? 0} |
| Loans whose API payoff differs from the model | 0 expected | ${r.endState.payoffMismatches.length} |
| Loans whose status differs from the model | 0 expected | ${r.endState.statusMismatches.length} |

Ledger: debits ${r.ledger.totalDebitsPaise} paise (INR ${formatRupees(BigInt(r.ledger.totalDebitsPaise))}), credits ${r.ledger.totalCreditsPaise} paise, difference **${r.ledger.differencePaise}**;
${r.ledger.journalTransactions} journals / ${r.ledger.ledgerEntries} entries, ${r.ledger.unbalancedJournalTransactions} unbalanced; ${r.ledger.loansReconciled} of ${r.ledger.loansChecked} loans reconciled.
Independent SQL verification: ${yes(r.independentSqlVerification.pass)}.

After the stream, one accrual run as of ${r.scenario.anchorDate} created ${r.ledger.afterAccrual.accrual?.recordsCreated ?? '?'} records (${r.ledger.afterAccrual.accrual?.errorCount ?? '?'} errors); afterwards the difference was ${r.ledger.afterAccrual.differencePaise}, ${r.ledger.afterAccrual.loansReconciled} loans reconciled with ${r.ledger.afterAccrual.loansWithMismatches} mismatches, and independent SQL verification: ${yes(r.independentSqlVerification.passAfterAccrual)}.

## Timing (single local run)

Setup ${r.timing.setupSeconds} s; stream of ${r.scenario.totalRequests} requests ${r.timing.streamSeconds} s = **${r.timing.requestsPerSecond} requests/s** with ${r.timing.workers} parallel queues; accrual ${r.timing.accrualSeconds} s.

| Class | Requests | p50 ms | p95 ms | p99 ms | max ms |
|---|---|---|---|---|---|
${lat}

## Checks

| Check | Result |
|---|---|
${Object.entries(r.checks).map(([k, v]) => `| ${k} | ${yes(v as boolean)} |`).join('\n')}

## Limits of this test

- One machine, one run; throughput and latency vary between runs and machines.
- Predictions use the service's documented rules (allocation order, out-of-order definition, idempotency semantics). The schedule total comes from the same schedule engine, but it is cross-checked against the API before the stream starts.
- No accrual runs during the stream, so penalty and overdue-interest interactions with reversals are covered by the e2e suite and by the single accrual run afterwards, not by per-request predictions.
`;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

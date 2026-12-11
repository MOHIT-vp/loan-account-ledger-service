/**
 * Deterministic synthetic dataset generator (invented data only, fixed seed).
 *
 * Produces data/synthetic-dataset.json with:
 *   - 200 borrowers, 200 loans over the three seeded products (disbursed Jan-Feb 2026)
 *   - exactly 5,000 repayment DELIVERIES = 4,500 unique repayment events + 500 duplicate deliveries
 *     (duplicates re-use the original eventId, idempotency key and payload)
 *   - ~500 unique events deliberately delivered late so they arrive after a later event of the same loan
 *
 * Amounts are computed from the same schedule engine the service uses; per loan the cumulative
 * amount never exceeds the scheduled total (principal + contractual interest), so no event can be an
 * overpayment under the documented policy (charges only ever increase the obligation).
 *
 *   npm run dataset:generate            (writes data/synthetic-dataset.json)
 */
import { faker } from '@faker-js/faker/locale/en_IN';
import { mkdirSync, writeFileSync } from 'node:fs';
import { addDays, formatIsoDate, parseIsoDate } from '../src/common/dates';
import { buildSchedule, Frequency, InterestMethod } from '../src/finance/schedule';
import { SYNTHETIC_PRODUCTS } from '../prisma/seed';

export const SEED = 20261211;
const TOTAL_DELIVERIES = 5000;
const TARGET_DUPLICATES = 500;
const TARGET_DELAYED = 500;
const UNIQUE_TARGET = TOTAL_DELIVERIES - TARGET_DUPLICATES;
const SIM_END = parseIsoDate('2026-07-31');
const IST_OFFSET_MS = 330 * 60 * 1000;

// ---------- seeded PRNG (mulberry32) ----------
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
const chance = (p: number) => rnd() < p;
faker.seed(SEED);

/** Instant at a given IST wall-clock time on a calendar date. */
function istInstant(date: Date, hour: number, minute: number): Date {
  return new Date(date.getTime() + (hour * 60 + minute) * 60_000 - IST_OFFSET_MS);
}

type Profile = 'ON_TIME_CLOSER' | 'REGULAR' | 'DELINQUENT';

interface DatasetLoan {
  ref: string;
  borrowerRef: string;
  productCode: string;
  principalPaise: string;
  termCount: number;
  disbursementDate: string;
  profile: Profile;
}

interface UniqueEvent {
  eventId: string;
  idempotencyKey: string;
  loanRef: string;
  amountPaise: bigint;
  occurredAt: Date;
  deliverAt: Date;
  delayed: boolean;
}

export interface Delivery {
  seq: number;
  kind: 'ORIGINAL' | 'DUPLICATE';
  eventId: string;
  idempotencyKey: string;
  loanRef: string;
  amountPaise: string;
  occurredAt: string;
  deliverAt: string;
  delayed: boolean;
}

export function generate() {
  // ---------- borrowers ----------
  const borrowers = Array.from({ length: 200 }, (_, i) => {
    const ref = `SYN-B-${String(i + 1).padStart(4, '0')}`;
    return {
      ref,
      borrowerCode: ref,
      fullName: `${faker.person.firstName()} ${faker.person.lastName()}`,
      phone: `+91${pick(['9', '8', '7'])}${String(int(0, 999_999_999)).padStart(9, '0')}`,
      city: faker.location.city(),
      groupName: i < 80 ? `SYN-GROUP-${String(Math.floor(i / 10) + 1).padStart(2, '0')}` : undefined,
      dateOfBirth: formatIsoDate(addDays(parseIsoDate('1965-01-01'), int(0, 365 * 38))),
    };
  });

  // ---------- loans ----------
  const products = Object.fromEntries(SYNTHETIC_PRODUCTS.map((p) => [p.code, p]));
  const loans: DatasetLoan[] = [];
  for (let i = 0; i < 200; i++) {
    const productCode = i < 80 ? 'WEEKLY_GROUP' : i < 140 ? 'MONTHLY_EMI' : 'FLAT_RATE';
    let profile: Profile;
    let termCount: number;
    let rupees: number;
    if (productCode === 'WEEKLY_GROUP') {
      profile = i < 25 ? 'ON_TIME_CLOSER' : i < 55 ? 'REGULAR' : 'DELINQUENT';
      termCount = profile === 'ON_TIME_CLOSER' ? pick([12, 16]) : pick([12, 16, 20, 24]);
      rupees = int(20, 100) * 500; // 10,000 - 50,000
    } else if (productCode === 'MONTHLY_EMI') {
      profile = i < 115 ? 'REGULAR' : 'DELINQUENT';
      termCount = pick([6, 9, 12, 18, 24]);
      rupees = int(25, 300) * 1000; // 25,000 - 3,00,000
    } else {
      profile = i < 175 ? 'REGULAR' : 'DELINQUENT';
      termCount = pick([6, 9, 12, 18]);
      rupees = int(20, 200) * 1000; // 20,000 - 2,00,000
    }
    const disbursementDate = formatIsoDate(addDays(parseIsoDate('2026-01-05'), int(0, 53)));
    loans.push({
      ref: `SYN-L-${String(i + 1).padStart(4, '0')}`,
      borrowerRef: borrowers[i].ref,
      productCode,
      principalPaise: (BigInt(rupees) * 100n).toString(),
      termCount,
      disbursementDate,
      profile,
    });
  }

  // ---------- unique repayment events ----------
  let counter = 0;
  const events: UniqueEvent[] = [];
  const newEvent = (loanRef: string, amountPaise: bigint, occurredAt: Date): UniqueEvent => {
    counter++;
    return {
      eventId: `SYN-EVT-${String(counter).padStart(6, '0')}`,
      idempotencyKey: `SYN-IDEM-${String(counter).padStart(6, '0')}-${Math.floor(rnd() * 1e9).toString(36)}`,
      loanRef,
      amountPaise,
      occurredAt,
      deliverAt: new Date(occurredAt.getTime() + int(5, 120) * 1000),
      delayed: false,
    };
  };
  const closerSettlers = new Set(loans.filter((l) => l.profile === 'ON_TIME_CLOSER').slice(0, 10).map((l) => l.ref));

  for (const loan of loans) {
    const p = products[loan.productCode];
    const sched = buildSchedule({
      principalPaise: BigInt(loan.principalPaise),
      annualRateBps: p.annualRateBps,
      termCount: loan.termCount,
      method: p.interestMethod as InterestMethod,
      frequency: p.frequency as Frequency,
      disbursementDate: parseIsoDate(loan.disbursementDate),
    });
    const scheduledTotal = sched.reduce((s, l) => s + l.totalPaise, 0n);
    let paid = 0n;
    const loanEvents: UniqueEvent[] = [];
    const add = (amount: bigint, date: Date, hour: number, minute: number) => {
      const capped = amount > scheduledTotal - paid ? scheduledTotal - paid : amount;
      if (capped <= 0n || date.getTime() > SIM_END.getTime()) return;
      paid += capped;
      loanEvents.push(newEvent(loan.ref, capped, istInstant(date, hour, minute)));
    };
    const settleAt = closerSettlers.has(loan.ref) ? int(4, Math.max(5, loan.termCount - 3)) : -1;

    for (const line of sched) {
      if (line.dueDate.getTime() > SIM_END.getTime()) break;
      if (loan.profile === 'ON_TIME_CLOSER') {
        if (line.seq === settleAt) {
          add(scheduledTotal - paid, line.dueDate, 10, 0); // early full settlement (payoff)
          break;
        }
        add(line.totalPaise, line.dueDate, int(9, 12), int(0, 59)); // always on the due date
        continue;
      }
      if (loan.profile === 'REGULAR') {
        const late = chance(0.08) ? int(5, 20) : 0;
        const base = addDays(line.dueDate, late || int(-2, 0));
        const parts = chance(0.55) ? 1 : chance(0.78) ? 2 : 3;
        let left = line.totalPaise;
        for (let k = 0; k < parts; k++) {
          const amt = k === parts - 1 ? left : (left * BigInt(int(30, 60))) / 100n;
          add(amt, addDays(base, k), 9 + 3 * k, int(0, 59));
          left -= amt;
        }
        continue;
      }
      // DELINQUENT
      if (chance(0.25)) continue; // missed instalment
      const base = addDays(line.dueDate, int(0, 25));
      const share = chance(0.45) ? BigInt(int(40, 80)) : 100n;
      const amt = (line.totalPaise * share) / 100n;
      if (chance(0.5)) {
        const first = (amt * BigInt(int(30, 70))) / 100n;
        add(first, base, 10, int(0, 59));
        add(amt - first, addDays(base, int(1, 4)), 15, int(0, 59));
      } else {
        add(amt, base, int(9, 17), int(0, 59));
      }
    }
    events.push(...loanEvents);
  }

  // ---------- hit exactly UNIQUE_TARGET unique events ----------
  const adjustable = () => events.filter((e) => loans.find((l) => l.ref === e.loanRef)!.profile !== 'ON_TIME_CLOSER');
  while (events.length > UNIQUE_TARGET) {
    // drop a random non-closer event: models a missed payment (never creates an overpayment)
    const cands = adjustable();
    const victim = cands[Math.floor(rnd() * cands.length)];
    events.splice(events.indexOf(victim), 1);
  }
  while (events.length < UNIQUE_TARGET) {
    // split a random non-closer event into two partial payments 2 hours apart (same total)
    const cands = adjustable().filter((e) => e.amountPaise >= 200n);
    const e = cands[Math.floor(rnd() * cands.length)];
    const half = e.amountPaise / 2n;
    e.amountPaise -= half;
    const second = newEvent(e.loanRef, half, new Date(e.occurredAt.getTime() + 2 * 3600_000));
    events.splice(events.indexOf(e) + 1, 0, second);
  }

  // ---------- deliberate late deliveries (out-of-order candidates) ----------
  const byLoan = new Map<string, UniqueEvent[]>();
  for (const e of events) byLoan.set(e.loanRef, [...(byLoan.get(e.loanRef) ?? []), e]);
  for (const list of byLoan.values()) list.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
  const delayCandidates = events.filter((e) => {
    const loan = loans.find((l) => l.ref === e.loanRef)!;
    const list = byLoan.get(e.loanRef)!;
    return loan.profile !== 'ON_TIME_CLOSER' && list.indexOf(e) < list.length - 1;
  });
  let delayed = 0;
  while (delayed < TARGET_DELAYED && delayCandidates.length > 0) {
    const idx = Math.floor(rnd() * delayCandidates.length);
    const e = delayCandidates.splice(idx, 1)[0];
    const list = byLoan.get(e.loanRef)!;
    const next = list[list.indexOf(e) + 1];
    // deliver after the next event of the same loan has been delivered
    e.deliverAt = new Date(Math.max(next.deliverAt.getTime(), e.deliverAt.getTime()) + int(3600, 4 * 86400) * 1000);
    e.delayed = true;
    delayed++;
  }

  // ---------- duplicate deliveries ----------
  const deliveries: Omit<Delivery, 'seq'>[] = events.map((e) => ({
    kind: 'ORIGINAL',
    eventId: e.eventId,
    idempotencyKey: e.idempotencyKey,
    loanRef: e.loanRef,
    amountPaise: e.amountPaise.toString(),
    occurredAt: e.occurredAt.toISOString(),
    deliverAt: e.deliverAt.toISOString(),
    delayed: e.delayed,
  }));
  for (let i = 0; i < TARGET_DUPLICATES; i++) {
    const e = events[Math.floor(rnd() * events.length)];
    const gapMs = chance(0.4) ? int(1, 30) * 1000 : int(60, 3 * 86400) * 1000; // fast retry vs later redelivery
    deliveries.push({
      kind: 'DUPLICATE',
      eventId: e.eventId,
      idempotencyKey: e.idempotencyKey,
      loanRef: e.loanRef,
      amountPaise: e.amountPaise.toString(),
      occurredAt: e.occurredAt.toISOString(),
      deliverAt: new Date(e.deliverAt.getTime() + gapMs).toISOString(),
      delayed: false,
    });
  }
  deliveries.sort((a, b) => a.deliverAt.localeCompare(b.deliverAt) || a.eventId.localeCompare(b.eventId) || a.kind.localeCompare(b.kind));
  const ordered: Delivery[] = deliveries.map((d, i) => ({ seq: i + 1, ...d }));

  // ---------- expected out-of-order count by simulating arrival order ----------
  const maxSeen = new Map<string, string>();
  const seenEvents = new Set<string>();
  let expectedOutOfOrder = 0;
  for (const d of ordered) {
    if (seenEvents.has(d.eventId)) continue;
    seenEvents.add(d.eventId);
    const m = maxSeen.get(d.loanRef);
    if (m && d.occurredAt < m) expectedOutOfOrder++;
    if (!m || d.occurredAt > m) maxSeen.set(d.loanRef, d.occurredAt);
  }

  const summary = {
    seed: SEED,
    generatedFor: 'synthetic replay; all names, phones and ids are invented',
    simulationEnd: formatIsoDate(SIM_END),
    borrowers: borrowers.length,
    loans: loans.length,
    loansByProduct: countBy(loans, (l) => l.productCode),
    loansByProfile: countBy(loans, (l) => l.profile),
    totalDeliveries: ordered.length,
    uniqueEvents: events.length,
    duplicateDeliveries: ordered.filter((d) => d.kind === 'DUPLICATE').length,
    delayedUniqueEvents: events.filter((e) => e.delayed).length,
    expectedOutOfOrderUniqueEvents: expectedOutOfOrder,
    totalUniqueAmountPaise: events.reduce((s, e) => s + e.amountPaise, 0n).toString(),
  };
  return { summary, borrowers, loans, deliveries: ordered };
}

function countBy<T>(xs: T[], f: (x: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const x of xs) out[f(x)] = (out[f(x)] ?? 0) + 1;
  return out;
}

if (require.main === module) {
  const data = generate();
  if (data.deliveries.length !== TOTAL_DELIVERIES) throw new Error(`expected ${TOTAL_DELIVERIES} deliveries`);
  mkdirSync('data', { recursive: true });
  writeFileSync('data/synthetic-dataset.json', JSON.stringify(data, null, 1) + '\n');
  console.log(JSON.stringify(data.summary, null, 2));
}

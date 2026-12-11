import { ConfigService } from '@nestjs/config';
import { LoginRateLimiter } from '../../src/auth/login-rate-limiter';
import { addMonths, dateInTimeZone, daysBetween, formatIsoDate, parseIsoDate } from '../../src/common/dates';
import { isPositivePaise, parsePaise } from '../../src/common/money';
import { allocateRepayment, InstallmentOutstanding } from '../../src/finance/allocation';
import { dailySimpleCharge } from '../../src/finance/charges';
import { Dec, toPaise } from '../../src/finance/decimal';
import { buildSchedule, dueDateFor, reducingBalanceEmiPaise } from '../../src/finance/schedule';

const iso = (s: string) => parseIsoDate(s);

describe('calendar edge cases', () => {
  it('month-end disbursements clamp every due date, including leap-year February', () => {
    const dues = Array.from({ length: 6 }, (_, i) => formatIsoDate(dueDateFor(iso('2027-12-31'), 'MONTHLY', i + 1)));
    expect(dues).toEqual(['2028-01-31', '2028-02-29', '2028-03-31', '2028-04-30', '2028-05-31', '2028-06-30']);
    // clamping never drifts: each date is computed from the disbursement date, not the previous due date
    expect(formatIsoDate(dueDateFor(iso('2026-01-31'), 'MONTHLY', 2))).toBe('2026-03-31');
    expect(formatIsoDate(addMonths(iso('2024-02-29'), 12))).toBe('2025-02-28');
    expect(formatIsoDate(addMonths(iso('2024-02-29'), 48))).toBe('2028-02-29');
  });

  it('weekly schedules cross month, year and leap-day boundaries by exact 7-day steps', () => {
    const lines = buildSchedule({ principalPaise: 1_000_000n, annualRateBps: 2600, termCount: 10, method: 'REDUCING_BALANCE', frequency: 'WEEKLY', disbursementDate: iso('2028-02-15') });
    expect(lines.map((l) => formatIsoDate(l.dueDate)).slice(0, 3)).toEqual(['2028-02-22', '2028-02-29', '2028-03-07']);
    for (let i = 1; i < lines.length; i++) expect(daysBetween(lines[i - 1].dueDate, lines[i].dueDate)).toBe(7);
  });

  it('rejects impossible calendar dates', () => {
    for (const bad of ['2026-02-29', '2025-13-01', '2026-04-31', '2026-1-1', '20260101']) expect(() => parseIsoDate(bad)).toThrow();
    expect(formatIsoDate(parseIsoDate('2028-02-29'))).toBe('2028-02-29');
  });

  it('business date of an instant uses Asia/Kolkata (UTC+05:30), not UTC', () => {
    expect(formatIsoDate(dateInTimeZone(new Date('2026-03-31T18:29:59.999Z'), 'Asia/Kolkata'))).toBe('2026-03-31');
    expect(formatIsoDate(dateInTimeZone(new Date('2026-03-31T18:30:00.000Z'), 'Asia/Kolkata'))).toBe('2026-04-01');
    expect(formatIsoDate(dateInTimeZone(new Date('2027-12-31T18:30:00.000Z'), 'Asia/Kolkata'))).toBe('2028-01-01');
  });

  it('Actual/365 is used even across a leap year (366 days charge 366/365 of a year)', () => {
    expect(daysBetween(iso('2028-01-01'), iso('2029-01-01'))).toBe(366);
    // 1,00,000.00 at 36.5% for 366 days = 36,600.00 exactly under Actual/365
    expect(dailySimpleCharge(10_000_000n, 3650, 366)).toBe(3_660_000n);
  });
});

describe('rounding boundaries (ROUND_HALF_UP at whole paise)', () => {
  it('rounds .5 up, .4999 down, and is symmetric for exact values', () => {
    expect(toPaise(new Dec('10.5'))).toBe(11n);
    expect(toPaise(new Dec('10.4999999999'))).toBe(10n);
    expect(toPaise(new Dec('10.5000000001'))).toBe(11n);
    expect(toPaise(new Dec('0.5'))).toBe(1n);
    expect(toPaise(new Dec('0.49'))).toBe(0n);
  });

  it('daily charges round once per period: 1 paise base never charges, sub-paise totals round half up', () => {
    expect(dailySimpleCharge(1n, 2400, 1)).toBe(0n);
    // 7,605 paise * 24% * 1 / 365 = 5.0005... -> 5
    expect(dailySimpleCharge(7_605n, 2400, 1)).toBe(5n);
    // 7,604 paise * 24% * 1/365 = 4.9999... -> 5 (half-up of 4.99 is 5 only because it is >= 4.5)
    expect(dailySimpleCharge(7_604n, 2400, 1)).toBe(5n);
    // exactly x.5: 36,500 paise * 10% * 1 day / 365 = 10.0 ; 182,500 * 1bps * 1 / 365 = 0.05 -> 0
    expect(dailySimpleCharge(36_500n, 1000, 1)).toBe(10n);
    expect(dailySimpleCharge(182_500n, 1, 1)).toBe(0n);
    expect(dailySimpleCharge(1_825_000n, 1, 1)).toBe(1n); // 0.5 -> 1
    expect(dailySimpleCharge(0n, 2400, 30)).toBe(0n);
    expect(dailySimpleCharge(100n, 0, 30)).toBe(0n);
    expect(dailySimpleCharge(100n, 2400, 0)).toBe(0n);
  });

  it('EMI of a 1-instalment loan is principal + one period of interest', () => {
    expect(reducingBalanceEmiPaise(1_000_000n, 1200, 1, 'MONTHLY')).toBe(1_010_000n);
    const [only] = buildSchedule({ principalPaise: 1_000_000n, annualRateBps: 1200, termCount: 1, method: 'REDUCING_BALANCE', frequency: 'MONTHLY', disbursementDate: iso('2026-01-31') });
    expect([only.principalPaise, only.interestPaise, formatIsoDate(only.dueDate)]).toEqual([1_000_000n, 10_000n, '2026-02-28']);
  });

  it('tiny principals spread across many instalments still sum exactly and never go negative', () => {
    for (const method of ['FLAT', 'REDUCING_BALANCE'] as const) {
      const lines = buildSchedule({ principalPaise: 7n, annualRateBps: 2600, termCount: 52, method, frequency: 'WEEKLY', disbursementDate: iso('2026-01-01') });
      expect(lines.reduce((s, l) => s + l.principalPaise, 0n)).toBe(7n);
      expect(lines.every((l) => l.principalPaise >= 0n && l.interestPaise >= 0n && l.closingBalancePaise >= 0n)).toBe(true);
    }
  });

  it('the largest accepted amount (10^15 paise) is exact in bigint and in schedules', () => {
    expect(parsePaise('1000000000000000')).toBe(10n ** 15n);
    expect(isPositivePaise('1000000000000001')).toBe(false);
    const lines = buildSchedule({ principalPaise: 10n ** 15n, annualRateBps: 3600, termCount: 520, method: 'REDUCING_BALANCE', frequency: 'WEEKLY', disbursementDate: iso('2026-01-01') });
    expect(lines.reduce((s, l) => s + l.principalPaise, 0n)).toBe(10n ** 15n);
    expect(lines[lines.length - 1].closingBalancePaise).toBe(0n);
  });
});

describe('allocation boundaries', () => {
  const inst = (seq: number, p: Partial<InstallmentOutstanding>): InstallmentOutstanding => ({
    installmentId: `i${seq}`, seq, dueDate: iso(`2026-0${seq}-01`), penaltyPaise: 0n, overdueInterestPaise: 0n, interestPaise: 0n, principalPaise: 0n, ...p,
  });
  const book = [inst(1, { penaltyPaise: 5n, overdueInterestPaise: 7n, interestPaise: 100n, principalPaise: 900n }), inst(2, { interestPaise: 90n, principalPaise: 910n })];

  it('an exact payoff allocates everything and leaves nothing unallocated', () => {
    const r = allocateRepayment(2_012n, book);
    expect(r.unallocatedPaise).toBe(0n);
    expect(r.totalOutstandingPaise).toBe(2_012n);
    expect(r.allocations.reduce((s, a) => s + a.amountPaise, 0n)).toBe(2_012n);
  });

  it('payoff + 1 paise reports exactly 1 paise unallocated (the caller rejects it as an overpayment)', () => {
    expect(allocateRepayment(2_013n, book).unallocatedPaise).toBe(1n);
  });

  it('a 1 paise payment goes to the oldest penalty only', () => {
    expect(allocateRepayment(1n, book).allocations).toEqual([{ installmentId: 'i1', seq: 1, component: 'PENALTY', amountPaise: 1n }]);
  });

  it('a payment that exactly clears one component stops there', () => {
    const r = allocateRepayment(12n, book);
    expect(r.allocations.map((a) => [a.component, a.amountPaise])).toEqual([['PENALTY', 5n], ['OVERDUE_INTEREST', 7n]]);
  });

  it('a later instalment is never touched while an earlier one has any balance', () => {
    const r = allocateRepayment(1_012n, book);
    expect(r.allocations.every((a) => a.seq === 1)).toBe(true);
    expect(allocateRepayment(1_013n, book).allocations.at(-1)).toMatchObject({ seq: 2, component: 'INTEREST', amountPaise: 1n });
  });

  it('nothing outstanding: any positive amount is wholly unallocated', () => {
    expect(allocateRepayment(1n, [inst(1, {})])).toMatchObject({ allocations: [], unallocatedPaise: 1n, totalOutstandingPaise: 0n });
  });
});

describe('login rate limiter', () => {
  const cfg = (v: Record<string, string>) => ({ get: (k: string) => v[k] }) as unknown as ConfigService;

  it('allows N attempts per account per window, then blocks with a Retry-After, then resets', () => {
    const l = new LoginRateLimiter(cfg({ LOGIN_RATE_LIMIT_MAX: '3', LOGIN_RATE_LIMIT_WINDOW_SECONDS: '60' }));
    const t0 = 1_000_000;
    expect([1, 2, 3].map(() => l.hit('1.1.1.1', 'A@x.test', t0).allowed)).toEqual([true, true, true]);
    const blocked = l.hit('1.1.1.1', 'a@x.test', t0 + 10_000); // e-mail is case-insensitive
    expect(blocked).toEqual({ allowed: false, retryAfterSeconds: 50 });
    expect(l.hit('1.1.1.1', 'b@x.test', t0).allowed).toBe(true); // other account unaffected
    expect(l.hit('2.2.2.2', 'a@x.test', t0).allowed).toBe(true); // other client unaffected
    expect(l.hit('1.1.1.1', 'a@x.test', t0 + 60_001).allowed).toBe(true); // new window
  });

  it('caps attempts per client IP across many accounts; success clears only the account budget', () => {
    const l = new LoginRateLimiter(cfg({ LOGIN_RATE_LIMIT_MAX: '2', LOGIN_RATE_LIMIT_IP_MAX: '4' }));
    const t = 5_000;
    expect(['a', 'b', 'c', 'd'].map((u) => l.hit('9.9.9.9', `${u}@x.test`, t).allowed)).toEqual([true, true, true, true]);
    expect(l.hit('9.9.9.9', 'e@x.test', t).allowed).toBe(false);
    const l2 = new LoginRateLimiter(cfg({ LOGIN_RATE_LIMIT_MAX: '2' }));
    l2.hit('ip', 'u@x.test', t);
    l2.hit('ip', 'u@x.test', t);
    l2.succeeded('ip', 'u@x.test');
    expect(l2.hit('ip', 'u@x.test', t).allowed).toBe(true);
  });

  it('falls back to safe defaults for missing or invalid configuration', () => {
    const l = new LoginRateLimiter(cfg({ LOGIN_RATE_LIMIT_MAX: 'abc', LOGIN_RATE_LIMIT_WINDOW_SECONDS: '-5' }));
    const results = Array.from({ length: 11 }, () => l.hit('ip', 'x@x.test', 0).allowed);
    expect(results.filter(Boolean)).toHaveLength(10);
  });
});

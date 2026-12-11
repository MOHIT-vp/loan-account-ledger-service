import { parseIsoDate } from '../../src/common/dates';
import {
  buildFlatSchedule,
  buildReducingBalanceSchedule,
  buildSchedule,
  flatTotalInterestPaise,
  reducingBalanceEmiPaise,
  ScheduleLine,
} from '../../src/finance/schedule';

const d = parseIsoDate('2026-01-31');
const sum = (lines: ScheduleLine[], k: 'principalPaise' | 'interestPaise' | 'totalPaise') => lines.reduce((s, l) => s + l[k], 0n);

function assertInvariants(lines: ScheduleLine[], principal: bigint) {
  expect(sum(lines, 'principalPaise')).toBe(principal);
  expect(lines[lines.length - 1].closingBalancePaise).toBe(0n);
  let bal = principal;
  for (const l of lines) {
    expect(l.openingBalancePaise).toBe(bal);
    expect(l.totalPaise).toBe(l.principalPaise + l.interestPaise);
    expect(l.principalPaise >= 0n && l.interestPaise >= 0n).toBe(true);
    bal -= l.principalPaise;
    expect(l.closingBalancePaise).toBe(bal);
  }
}

describe('reducing-balance EMI schedule', () => {
  it('computes the textbook EMI: INR 1,00,000 @ 18% p.a., 12 months = INR 9,168.00', () => {
    expect(reducingBalanceEmiPaise(10_000_000n, 1800, 12, 'MONTHLY')).toBe(916_800n);
  });

  it('produces an exact amortisation with final-instalment adjustment', () => {
    const lines = buildReducingBalanceSchedule({ principalPaise: 10_000_000n, annualRateBps: 1800, termCount: 12, method: 'REDUCING_BALANCE', frequency: 'MONTHLY', disbursementDate: d });
    assertInvariants(lines, 10_000_000n);
    // first period interest = 1,00,000 * 1.5% = 1,500.00
    expect(lines[0].interestPaise).toBe(150_000n);
    expect(lines[0].principalPaise).toBe(766_800n);
    // all but the last instalment equal the EMI
    for (const l of lines.slice(0, -1)) expect(l.totalPaise).toBe(916_800n);
    // the last one differs from the EMI only by accumulated rounding (a few paise)
    const diff = lines[11].totalPaise - 916_800n;
    expect(diff >= -12n && diff <= 12n).toBe(true);
    expect(sum(lines, 'interestPaise')).toBe(1_001_599n);
  });

  it('uses weekly periodic rate = annual / 52', () => {
    const lines = buildReducingBalanceSchedule({ principalPaise: 2_600_000n, annualRateBps: 2600, termCount: 24, method: 'REDUCING_BALANCE', frequency: 'WEEKLY', disbursementDate: parseIsoDate('2026-01-05') });
    expect(lines[0].interestPaise).toBe(13_000n); // 26,000 * 0.5%
    expect(lines[0].dueDate.toISOString().slice(0, 10)).toBe('2026-01-12');
    expect(lines[23].dueDate.toISOString().slice(0, 10)).toBe('2026-06-22');
    assertInvariants(lines, 2_600_000n);
  });

  it('clamps monthly due dates to month end (31 Jan -> 28 Feb)', () => {
    const lines = buildReducingBalanceSchedule({ principalPaise: 1_000_000n, annualRateBps: 1200, termCount: 3, method: 'REDUCING_BALANCE', frequency: 'MONTHLY', disbursementDate: d });
    expect(lines.map((l) => l.dueDate.toISOString().slice(0, 10))).toEqual(['2026-02-28', '2026-03-31', '2026-04-30']);
  });
});

describe('flat-rate schedule', () => {
  it('total interest = P x rate x n/12 (INR 50,000 @ 14% flat, 12 months = INR 7,000)', () => {
    expect(flatTotalInterestPaise(5_000_000n, 1400, 12, 'MONTHLY')).toBe(700_000n);
    const lines = buildFlatSchedule({ principalPaise: 5_000_000n, annualRateBps: 1400, termCount: 12, method: 'FLAT', frequency: 'MONTHLY', disbursementDate: d });
    assertInvariants(lines, 5_000_000n);
    expect(sum(lines, 'interestPaise')).toBe(700_000n);
    expect(lines[0].principalPaise).toBe(416_667n); // 4166.666.. rounded HALF_UP
    expect(lines[0].interestPaise).toBe(58_333n);
    expect(lines[11].principalPaise).toBe(5_000_000n - 416_667n * 11n); // final adjustment
    expect(lines[11].interestPaise).toBe(700_000n - 58_333n * 11n);
  });

  it('final instalment absorbs rounding so totals are exact for awkward amounts', () => {
    const lines = buildFlatSchedule({ principalPaise: 1_000_001n, annualRateBps: 1333, termCount: 7, method: 'FLAT', frequency: 'MONTHLY', disbursementDate: d });
    assertInvariants(lines, 1_000_001n);
    expect(sum(lines, 'interestPaise')).toBe(flatTotalInterestPaise(1_000_001n, 1333, 7, 'MONTHLY'));
  });
});

describe('zero-interest loans', () => {
  it.each(['FLAT', 'REDUCING_BALANCE'] as const)('%s: no interest, principal split exactly', (method) => {
    const lines = buildSchedule({ principalPaise: 1_000_000n, annualRateBps: 0, termCount: 3, method, frequency: 'MONTHLY', disbursementDate: d });
    assertInvariants(lines, 1_000_000n);
    expect(sum(lines, 'interestPaise')).toBe(0n);
    expect(lines.map((l) => l.principalPaise)).toEqual([333_333n, 333_333n, 333_334n]);
  });
});

describe('rounding', () => {
  it('uses ROUND_HALF_UP at paise conversion', () => {
    // 1 paise principal over 2 instalments: 0.5 -> 1 (half up), final gets 0
    const lines = buildFlatSchedule({ principalPaise: 3n, annualRateBps: 0, termCount: 2, method: 'FLAT', frequency: 'MONTHLY', disbursementDate: d });
    expect(lines.map((l) => l.principalPaise)).toEqual([2n, 1n]); // 1.5 -> 2
  });

  it('property: random loans always amortise exactly', () => {
    let seed = 42;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let i = 0; i < 300; i++) {
      const principal = BigInt(100_000 + Math.floor(rnd() * 50_000_000));
      const rate = Math.floor(rnd() * 3600);
      const n = 1 + Math.floor(rnd() * 60);
      const method = rnd() < 0.5 ? 'FLAT' : 'REDUCING_BALANCE';
      const frequency = rnd() < 0.5 ? 'WEEKLY' : 'MONTHLY';
      const lines = buildSchedule({ principalPaise: principal, annualRateBps: rate, termCount: n, method, frequency, disbursementDate: d });
      assertInvariants(lines, principal);
    }
  });
});

describe('input validation', () => {
  const base = { principalPaise: 1_000_000n, annualRateBps: 1200, termCount: 12, method: 'FLAT' as const, frequency: 'MONTHLY' as const, disbursementDate: d };
  it('rejects non-positive principal, bad rate and bad term', () => {
    expect(() => buildSchedule({ ...base, principalPaise: 0n })).toThrow(RangeError);
    expect(() => buildSchedule({ ...base, principalPaise: -5n })).toThrow(RangeError);
    expect(() => buildSchedule({ ...base, annualRateBps: -1 })).toThrow(RangeError);
    expect(() => buildSchedule({ ...base, annualRateBps: 10001 })).toThrow(RangeError);
    expect(() => buildSchedule({ ...base, annualRateBps: 12.5 })).toThrow(RangeError);
    expect(() => buildSchedule({ ...base, termCount: 0 })).toThrow(RangeError);
  });
});

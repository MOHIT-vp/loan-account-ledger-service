import { addMonths, dateInTimeZone, parseIsoDate } from '../../src/common/dates';
import { toJsonSafe } from '../../src/common/json';
import { formatRupees, isPositivePaise, parsePaise } from '../../src/common/money';
import { allocateRepayment, InstallmentOutstanding } from '../../src/finance/allocation';
import { dailySimpleCharge } from '../../src/finance/charges';
import { Dec, toPaise } from '../../src/finance/decimal';
import { compactJournal, UnbalancedJournalError, validateJournal } from '../../src/ledger/journal';
import { canTransition } from '../../src/loans/loan-state';
import { repaymentFingerprint } from '../../src/repayments/fingerprint';

describe('money parsing & serialisation', () => {
  it('accepts digit strings and safe integers, rejects floats/negatives/garbage', () => {
    expect(parsePaise('125050')).toBe(125050n);
    expect(parsePaise(42)).toBe(42n);
    expect(() => parsePaise(10.5)).toThrow();
    expect(() => parsePaise('10.50')).toThrow();
    expect(() => parsePaise('abc')).toThrow();
    expect(isPositivePaise('-1')).toBe(false);
    expect(isPositivePaise(0)).toBe(false);
    expect(isPositivePaise('1')).toBe(true);
    expect(isPositivePaise(2 ** 53 + 2)).toBe(false); // unsafe JS integer
    expect(isPositivePaise('9007199254740993')).toBe(false); // above the 10^15 paise validation cap
    expect(isPositivePaise('1000000000000000')).toBe(true); // cap itself
    expect(parsePaise('9007199254740993')).toBe(9007199254740993n); // parsed exactly, no float rounding
  });
  it('serialises bigint as string and formats rupees', () => {
    expect(toJsonSafe({ a: 9007199254740993n, d: new Date('2026-01-01T00:00:00Z') })).toEqual({ a: '9007199254740993', d: '2026-01-01T00:00:00.000Z' });
    expect(formatRupees(125050n)).toBe('1250.50');
    expect(formatRupees(-5n)).toBe('-0.05');
  });
  it('ROUND_HALF_UP to paise', () => {
    expect(toPaise(new Dec('2.5'))).toBe(3n);
    expect(toPaise(new Dec('2.4999'))).toBe(2n);
    expect(toPaise(new Dec('-2.5'))).toBe(-3n); // half away from zero
  });
});

describe('overdue charges (Actual/365)', () => {
  it('computes simple daily interest and rounds HALF_UP', () => {
    // 10,000.00 @ 36% for 10 days = 98.630136.. -> 98.63
    expect(dailySimpleCharge(1_000_000n, 3600, 10)).toBe(9_863n);
    expect(dailySimpleCharge(0n, 3600, 10)).toBe(0n);
    expect(dailySimpleCharge(1_000_000n, 0, 10)).toBe(0n);
  });
});

describe('payment allocation', () => {
  const inst = (seq: number, due: string, p: bigint, i: bigint, oi = 0n, pen = 0n): InstallmentOutstanding => ({
    installmentId: `i${seq}`, seq, dueDate: parseIsoDate(due), principalPaise: p, interestPaise: i, overdueInterestPaise: oi, penaltyPaise: pen,
  });
  it('oldest instalment first; penalty -> overdue interest -> interest -> principal', () => {
    const r = allocateRepayment(1_000n, [inst(2, '2026-02-01', 500n, 100n), inst(1, '2026-01-01', 500n, 100n, 20n, 30n)]);
    expect(r.allocations.map((a) => [a.seq, a.component, a.amountPaise])).toEqual([
      [1, 'PENALTY', 30n], [1, 'OVERDUE_INTEREST', 20n], [1, 'INTEREST', 100n], [1, 'PRINCIPAL', 500n], [2, 'INTEREST', 100n], [2, 'PRINCIPAL', 250n],
    ]);
    expect(r.unallocatedPaise).toBe(0n);
  });
  it('reports the excess as unallocated (overpayment) and rejects non-positive amounts', () => {
    const r = allocateRepayment(700n, [inst(1, '2026-01-01', 500n, 100n)]);
    expect(r.unallocatedPaise).toBe(100n);
    expect(() => allocateRepayment(0n, [])).toThrow(RangeError);
    expect(() => allocateRepayment(-1n, [])).toThrow(RangeError);
  });
});

describe('journal validation', () => {
  it('accepts balanced journals', () => {
    expect(validateJournal([{ account: 'CASH_BANK', direction: 'DEBIT', amountPaise: 100n }, { account: 'LOAN_PRINCIPAL_RECEIVABLE', direction: 'CREDIT', amountPaise: 100n }])).toEqual({ debits: 100n, credits: 100n });
  });
  it('rejects unbalanced, single-line, zero and negative entries', () => {
    expect(() => validateJournal([{ account: 'CASH_BANK', direction: 'DEBIT', amountPaise: 100n }, { account: 'INTEREST_INCOME', direction: 'CREDIT', amountPaise: 99n }])).toThrow(UnbalancedJournalError);
    expect(() => validateJournal([{ account: 'CASH_BANK', direction: 'DEBIT', amountPaise: 100n }])).toThrow(UnbalancedJournalError);
    expect(() => validateJournal([{ account: 'CASH_BANK', direction: 'DEBIT', amountPaise: 0n }, { account: 'INTEREST_INCOME', direction: 'CREDIT', amountPaise: 0n }])).toThrow(UnbalancedJournalError);
    expect(() => validateJournal([{ account: 'CASH_BANK', direction: 'DEBIT', amountPaise: -5n }, { account: 'INTEREST_INCOME', direction: 'CREDIT', amountPaise: -5n }])).toThrow(UnbalancedJournalError);
  });
  it('compacts zero lines and merges duplicates', () => {
    expect(compactJournal([
      { account: 'CASH_BANK', direction: 'DEBIT', amountPaise: 100n },
      { account: 'PENALTY_RECEIVABLE', direction: 'CREDIT', amountPaise: 0n },
      { account: 'INTEREST_RECEIVABLE', direction: 'CREDIT', amountPaise: 40n },
      { account: 'INTEREST_RECEIVABLE', direction: 'CREDIT', amountPaise: 60n },
    ])).toEqual([{ account: 'CASH_BANK', direction: 'DEBIT', amountPaise: 100n }, { account: 'INTEREST_RECEIVABLE', direction: 'CREDIT', amountPaise: 100n }]);
  });
});

describe('misc', () => {
  it('loan state machine', () => {
    expect(canTransition('CREATED', 'ACTIVE')).toBe(true);
    expect(canTransition('ACTIVE', 'CLOSED')).toBe(true);
    expect(canTransition('CREATED', 'CLOSED')).toBe(false);
    expect(canTransition('CLOSED', 'ACTIVE')).toBe(false);
    expect(canTransition('ACTIVE', 'CREATED')).toBe(false);
  });
  it('fingerprint is stable and payload-sensitive', () => {
    const base = { loanId: 'A0000000-0000-0000-0000-000000000000', amountPaise: 100n, eventId: 'e1', occurredAt: new Date('2026-01-01T10:00:00+05:30') };
    expect(repaymentFingerprint(base)).toBe(repaymentFingerprint({ ...base, loanId: base.loanId.toLowerCase(), occurredAt: new Date('2026-01-01T04:30:00Z') }));
    expect(repaymentFingerprint(base)).not.toBe(repaymentFingerprint({ ...base, amountPaise: 101n }));
  });
  it('date helpers', () => {
    expect(addMonths(parseIsoDate('2024-01-31'), 1).toISOString().slice(0, 10)).toBe('2024-02-29');
    expect(dateInTimeZone(new Date('2026-03-01T20:00:00Z'), 'Asia/Kolkata').toISOString().slice(0, 10)).toBe('2026-03-02');
    expect(() => parseIsoDate('2026-02-30')).toThrow();
  });
});

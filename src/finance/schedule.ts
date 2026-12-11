import { addDays, addMonths } from '../common/dates';
import { bpsToRate, Dec, decFromPaise, toPaise } from './decimal';

export type InterestMethod = 'FLAT' | 'REDUCING_BALANCE';
export type Frequency = 'WEEKLY' | 'MONTHLY';

export interface ScheduleInput {
  principalPaise: bigint;
  annualRateBps: number;
  termCount: number;
  method: InterestMethod;
  frequency: Frequency;
  /** First instalment falls due one period after this date. */
  disbursementDate: Date;
}

export interface ScheduleLine {
  seq: number;
  dueDate: Date;
  openingBalancePaise: bigint;
  principalPaise: bigint;
  interestPaise: bigint;
  totalPaise: bigint;
  closingBalancePaise: bigint;
}

export const PERIODS_PER_YEAR: Record<Frequency, number> = { WEEKLY: 52, MONTHLY: 12 };

/**
 * Periodic rate = nominal annual rate / periods per year (no compounding conversion).
 * e.g. 18 % p.a. monthly => 1.5 % per month; 26 % p.a. weekly => 0.5 % per week.
 */
export function periodicRate(annualRateBps: number, frequency: Frequency): Dec {
  return bpsToRate(annualRateBps).div(PERIODS_PER_YEAR[frequency]);
}

export function dueDateFor(disbursementDate: Date, frequency: Frequency, seq: number): Date {
  return frequency === 'WEEKLY' ? addDays(disbursementDate, 7 * seq) : addMonths(disbursementDate, seq);
}

export function validateScheduleInput(input: ScheduleInput): void {
  if (input.principalPaise <= 0n) throw new RangeError('principal must be positive');
  if (!Number.isInteger(input.annualRateBps) || input.annualRateBps < 0 || input.annualRateBps > 10000) {
    throw new RangeError('annual rate must be an integer between 0 and 10000 bps');
  }
  if (!Number.isInteger(input.termCount) || input.termCount < 1 || input.termCount > 520) {
    throw new RangeError('term must be an integer between 1 and 520 instalments');
  }
}

/**
 * Reducing-balance EMI:
 *   EMI = P * r * (1 + r)^n / ((1 + r)^n - 1),  r = periodic rate;  EMI = P / n when r = 0.
 * EMI is rounded to paise ROUND_HALF_UP. Each period: interest = round(opening * r),
 * principal = EMI - interest. The final instalment takes the entire remaining balance as
 * principal (plus its own interest) so total principal equals P exactly.
 */
export function reducingBalanceEmiPaise(principalPaise: bigint, annualRateBps: number, termCount: number, frequency: Frequency): bigint {
  const P = decFromPaise(principalPaise);
  const r = periodicRate(annualRateBps, frequency);
  if (r.isZero()) return toPaise(P.div(termCount));
  const factor = r.plus(1).pow(termCount);
  return toPaise(P.mul(r).mul(factor).div(factor.minus(1)));
}

export function buildReducingBalanceSchedule(input: ScheduleInput): ScheduleLine[] {
  validateScheduleInput(input);
  const r = periodicRate(input.annualRateBps, input.frequency);
  const emi = reducingBalanceEmiPaise(input.principalPaise, input.annualRateBps, input.termCount, input.frequency);
  const lines: ScheduleLine[] = [];
  let balance = input.principalPaise;
  for (let seq = 1; seq <= input.termCount; seq++) {
    const interest = toPaise(decFromPaise(balance).mul(r));
    let principal: bigint;
    if (seq === input.termCount) {
      principal = balance; // final-instalment adjustment absorbs all rounding
    } else {
      principal = emi - interest;
      if (principal < 0n) principal = 0n;
      if (principal > balance) principal = balance;
    }
    lines.push({
      seq,
      dueDate: dueDateFor(input.disbursementDate, input.frequency, seq),
      openingBalancePaise: balance,
      principalPaise: principal,
      interestPaise: interest,
      totalPaise: principal + interest,
      closingBalancePaise: balance - principal,
    });
    balance -= principal;
  }
  return lines;
}

/**
 * Flat rate: total interest = round(P * annualRate * n / periodsPerYear), charged on the original
 * principal for the whole term. Principal and interest are spread evenly (each rounded HALF_UP);
 * the final instalment absorbs the rounding difference of both components.
 */
export function flatTotalInterestPaise(principalPaise: bigint, annualRateBps: number, termCount: number, frequency: Frequency): bigint {
  return toPaise(
    decFromPaise(principalPaise).mul(bpsToRate(annualRateBps)).mul(termCount).div(PERIODS_PER_YEAR[frequency]),
  );
}

export function buildFlatSchedule(input: ScheduleInput): ScheduleLine[] {
  validateScheduleInput(input);
  const n = input.termCount;
  const totalInterest = flatTotalInterestPaise(input.principalPaise, input.annualRateBps, n, input.frequency);
  const regularPrincipal = toPaise(decFromPaise(input.principalPaise).div(n));
  const regularInterest = toPaise(decFromPaise(totalInterest).div(n));
  const lines: ScheduleLine[] = [];
  let balance = input.principalPaise;
  let interestLeft = totalInterest;
  for (let seq = 1; seq <= n; seq++) {
    const last = seq === n;
    let principal = last ? balance : regularPrincipal;
    if (principal > balance) principal = balance;
    let interest = last ? interestLeft : regularInterest;
    if (interest > interestLeft) interest = interestLeft;
    lines.push({
      seq,
      dueDate: dueDateFor(input.disbursementDate, input.frequency, seq),
      openingBalancePaise: balance,
      principalPaise: principal,
      interestPaise: interest,
      totalPaise: principal + interest,
      closingBalancePaise: balance - principal,
    });
    balance -= principal;
    interestLeft -= interest;
  }
  return lines;
}

export function buildSchedule(input: ScheduleInput): ScheduleLine[] {
  return input.method === 'FLAT' ? buildFlatSchedule(input) : buildReducingBalanceSchedule(input);
}

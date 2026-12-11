import { bpsToRate, DAYS_PER_YEAR, decFromPaise, toPaise } from './decimal';

/**
 * Overdue charges use simple daily interest on an Actual/365 basis:
 *   charge = round_half_up( base * annualRate * days / 365 )
 * rounded once per accrual period (per instalment, per charge type, per accrual run).
 */
export function dailySimpleCharge(basePaise: bigint, annualRateBps: number, days: number): bigint {
  if (basePaise <= 0n || annualRateBps <= 0 || days <= 0) return 0n;
  return toPaise(decFromPaise(basePaise).mul(bpsToRate(annualRateBps)).mul(days).div(DAYS_PER_YEAR));
}

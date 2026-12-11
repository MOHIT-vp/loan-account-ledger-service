import Decimal from 'decimal.js';

/**
 * Isolated Decimal constructor for all financial maths.
 * 40 significant digits is far beyond any amount this service handles, and every
 * conversion back to paise uses ROUND_HALF_UP explicitly (see toPaise).
 */
export const Dec = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
export type Dec = InstanceType<typeof Dec>;

export const BPS_PER_UNIT = new Dec(10000);
export const DAYS_PER_YEAR = new Dec(365);

/** Converts a bigint paise amount to Decimal without ever touching a JS number. */
export function decFromPaise(paise: bigint): Dec {
  return new Dec(paise.toString());
}

/** Rounds a Decimal amount of paise to whole paise with ROUND_HALF_UP and returns bigint. */
export function toPaise(value: Dec): bigint {
  return BigInt(value.toDecimalPlaces(0, Dec.ROUND_HALF_UP).toFixed(0));
}

/** Annual rate in basis points -> fractional rate (e.g. 2400 bps -> 0.24). */
export function bpsToRate(bps: number): Dec {
  return new Dec(bps).div(BPS_PER_UNIT);
}

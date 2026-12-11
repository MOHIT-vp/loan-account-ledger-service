/**
 * Money convention
 * ----------------
 * - Currency: INR. Stored and processed as integer paise (bigint in TypeScript, BIGINT in PostgreSQL).
 * - JSON: every monetary field is named `...Paise` and serialised as a base-10 integer STRING
 *   (e.g. "amountPaise": "125050" = INR 1,250.50) so values beyond 2^53 never lose precision.
 * - JSON input: monetary fields accept either such a string or a JSON integer that is a safe integer.
 */
export const MAX_PAISE = 10n ** 15n; // 10^13 INR — generous upper bound for validation.

const PAISE_STRING = /^-?\d{1,19}$/;

export function parsePaise(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error('amount must be an integer number of paise');
    return BigInt(value);
  }
  if (typeof value === 'string' && PAISE_STRING.test(value)) return BigInt(value);
  throw new Error('amount must be an integer number of paise (string or safe integer)');
}

export function isPositivePaise(value: unknown): boolean {
  try {
    const p = parsePaise(value);
    return p > 0n && p <= MAX_PAISE;
  } catch {
    return false;
  }
}

/** Human readable rupees for logs/reports only, e.g. 125050n -> "1250.50". */
export function formatRupees(paise: bigint): string {
  const neg = paise < 0n;
  const abs = neg ? -paise : paise;
  const rupees = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  return `${neg ? '-' : ''}${rupees.toString()}.${frac}`;
}

export function sumPaise(values: Iterable<bigint>): bigint {
  let total = 0n;
  for (const v of values) total += v;
  return total;
}

export function minPaise(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

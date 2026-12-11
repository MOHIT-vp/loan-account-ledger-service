/**
 * Display helpers for money. The API sends amounts as integer paise in strings; the console
 * only formats them (string / bigint arithmetic, never floating point) and never computes balances.
 */
const PAISE = /^-?\d+$/;

function groupIndian(digits: string): string {
  if (digits.length <= 3) return digits;
  const last3 = digits.slice(-3);
  const rest = digits.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `${rest},${last3}`;
}

/** "12345678" -> "₹1,23,456.78"; invalid input renders as an em dash. */
export function formatPaise(value: string | number | bigint | null | undefined, opts: { sign?: boolean; symbol?: boolean } = {}): string {
  if (value === null || value === undefined) return '—';
  const s = typeof value === 'bigint' ? value.toString() : String(value);
  if (!PAISE.test(s)) return '—';
  const negative = s.startsWith('-');
  const abs = (negative ? s.slice(1) : s).replace(/^0+(?=\d)/, '').padStart(3, '0');
  const rupees = groupIndian(abs.slice(0, -2));
  const body = `${opts.symbol === false ? '' : '₹'}${rupees}.${abs.slice(-2)}`;
  if (negative && body !== '₹0.00') return `−${body}`;
  return opts.sign && s !== '0' ? `+${body}` : body;
}

/**
 * Parses a rupee amount typed by a user ("1,234.5") into a paise string ("123450") without floats.
 * Returns null for anything that is not a positive amount with at most two decimals.
 */
export function rupeesToPaise(input: string): string | null {
  const t = input.trim().replace(/,/g, '');
  const m = /^(\d{1,13})(?:\.(\d{1,2}))?$/.exec(t);
  if (!m) return null;
  const paise = BigInt(m[1]) * 100n + BigInt((m[2] ?? '').padEnd(2, '0') || '0');
  return paise > 0n ? paise.toString() : null;
}

export function sumPaise(values: (string | null | undefined)[]): string {
  return values.reduce((s, v) => (v && PAISE.test(v) ? s + BigInt(v) : s), 0n).toString();
}

/** Share of `part` in `whole` as a 0..100 number, for bar widths only. */
export function percentOf(part: string, whole: string): number {
  if (!PAISE.test(part) || !PAISE.test(whole) || BigInt(whole) <= 0n) return 0;
  const bp = (BigInt(part) * 10000n) / BigInt(whole);
  return Math.max(0, Math.min(100, Number(bp) / 100));
}

/**
 * Converts a value into a JSON-safe structure:
 *   bigint -> base-10 string (money is always integer paise, see money.ts)
 *   Date   -> ISO-8601 string
 * Used for every HTTP response and for responses persisted in idempotency records,
 * so a replayed response carries exactly the same fields and values as the original.
 */
export function toJsonSafe(value: unknown): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(toJsonSafe);
  if (typeof value === 'object') {
    // Prisma Decimal (numeric) values expose toFixed; serialise them as strings too.
    const maybeDecimal = value as { toFixed?: unknown; constructor?: { name?: string } };
    if (typeof maybeDecimal.toFixed === 'function' && maybeDecimal.constructor?.name === 'Decimal') {
      return (value as { toString(): string }).toString();
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) out[k] = toJsonSafe(v);
    }
    return out;
  }
  return value;
}

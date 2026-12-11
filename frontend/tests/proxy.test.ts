import { describe, expect, it } from 'vitest';
import { mutationAllowed, upstreamHeaders, upstreamPath } from '@/lib/server/proxy';

describe('API proxy rules', () => {
  it('maps plain segments under /api/v1 and keeps the query string', () => {
    expect(upstreamPath(['loans', 'abc-123', 'schedule'], '?page=2')).toBe('/api/v1/loans/abc-123/schedule?page=2');
  });

  it('refuses traversal, absolute URLs, encoded separators and empty paths', () => {
    expect(upstreamPath(['..', 'admin'], '')).toBeNull();
    expect(upstreamPath(['loans', '..'], '')).toBeNull();
    expect(upstreamPath(['http:', '', 'evil.test'], '')).toBeNull();
    expect(upstreamPath(['loans%2F..'], '')).toBeNull();
    expect(upstreamPath([], '')).toBeNull();
    expect(upstreamPath(Array(9).fill('a'), '')).toBeNull();
  });

  it('allows reads freely but requires the CSRF header and same origin for mutations', () => {
    const h = (o: Record<string, string>) => new Headers(o);
    expect(mutationAllowed('GET', h({}), 'app.test')).toBe(true);
    expect(mutationAllowed('POST', h({}), 'app.test')).toBe(false);
    expect(mutationAllowed('POST', h({ 'x-ledger-csrf': '1', origin: 'http://evil.test' }), 'app.test')).toBe(false);
    expect(mutationAllowed('POST', h({ 'x-ledger-csrf': '1', origin: 'http://app.test.evil.test' }), 'app.test')).toBe(false);
    expect(mutationAllowed('POST', h({ 'x-ledger-csrf': '1', origin: 'null' }), 'app.test')).toBe(false);
    expect(mutationAllowed('POST', h({ 'x-ledger-csrf': '1', origin: 'http://app.test' }), 'app.test')).toBe(true);
    expect(mutationAllowed('POST', h({ 'x-ledger-csrf': '1', origin: 'http://127.0.0.1:3300' }), '127.0.0.1:3300')).toBe(true);
    expect(mutationAllowed('POST', h({ 'x-ledger-csrf': '1' }), 'app.test')).toBe(true);
    expect(mutationAllowed('POST', h({ 'x-ledger-csrf': '1', origin: 'http://app.test' }), null)).toBe(false);
  });

  it('forwards only allow-listed headers and adds the bearer token server-side', () => {
    const out = upstreamHeaders(
      new Headers({ 'content-type': 'application/json', 'idempotency-key': 'k-12345678', cookie: 'll_session=secret', authorization: 'Bearer attacker', host: 'x' }),
      'server-token',
      '10.0.0.7',
    );
    expect(out.get('authorization')).toBe('Bearer server-token');
    expect(out.get('cookie')).toBeNull();
    expect(out.get('host')).toBeNull();
    expect(out.get('idempotency-key')).toBe('k-12345678');
    expect(out.get('x-forwarded-for')).toBe('10.0.0.7');
  });
});

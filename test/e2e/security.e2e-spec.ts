import { randomUUID } from 'node:crypto';
import { auth, createActiveLoan, createTestApp, TestCtx } from './helpers';

describe('Security controls', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.close(); });

  it('a 403 (wrong role) is audited with the actor, route and reason; the token is never stored', async () => {
    const res = await ctx.http().post('/api/v1/accruals/run').set(auth(ctx.tokens.officer)).send({});
    expect(res.status).toBe(403);
    const row = await ctx.db.auditLog.findFirstOrThrow({ where: { action: 'AUTHORIZATION_DENIED', entityId: 'POST /api/v1/accruals/run' }, orderBy: { id: 'desc' } });
    expect(row.actorRole).toBe('LOAN_OFFICER');
    expect(row.actorId).not.toBeNull();
    expect(row.after).toMatchObject({ status: 403, reason: 'ROLE_NOT_PERMITTED' });
    expect(row.requestId).toBe(res.headers['x-request-id']);
    expect(JSON.stringify({ ...row, id: String(row.id) })).not.toContain(ctx.tokens.officer);
  });

  it('401s (missing / forged token) are audited as anonymous', async () => {
    const path = `/api/v1/loans/${randomUUID()}`;
    expect((await ctx.http().get(path)).status).toBe(401);
    const forged = ctx.tokens.manager.slice(0, -4) + 'AAAA';
    expect((await ctx.http().get(path).set(auth(forged))).status).toBe(401);
    const rows = await ctx.db.auditLog.findMany({ where: { action: 'AUTHENTICATION_DENIED', entityId: `GET ${path}` } });
    expect(rows.map((r) => (r.after as { reason: string }).reason).sort()).toEqual(['INVALID_TOKEN', 'MISSING_TOKEN']);
    expect(rows.every((r) => r.actorRole === 'ANONYMOUS' && r.actorId === null)).toBe(true);
    expect(JSON.stringify(rows.map((r) => ({ ...r, id: String(r.id) })))).not.toContain(forged);
  });

  it('login is rate limited per account (429 + Retry-After) without locking out other accounts', async () => {
    const email = 'officer@example.test';
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      statuses.push((await ctx.http().post('/api/v1/auth/login').send({ email, password: 'wrong-password-123' })).status);
    }
    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(401));
    expect(statuses[10]).toBe(429);
    // even the correct password is refused while the window is open
    const blocked = await ctx.http().post('/api/v1/auth/login').send({ email, password: process.env.SEED_LOAN_OFFICER_PASSWORD });
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe('LOGIN_RATE_LIMITED');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect(await ctx.db.auditLog.count({ where: { action: 'LOGIN_RATE_LIMITED' } })).toBeGreaterThanOrEqual(2);
    // another account from the same client is unaffected
    const other = await ctx.http().post('/api/v1/auth/login').send({ email: 'auditor@example.test', password: process.env.SEED_AUDITOR_PASSWORD });
    expect(other.status).toBe(200);
    // the earlier token still works: rate limiting never revokes sessions
    expect((await ctx.http().get('/api/v1/auth/me').set(auth(ctx.tokens.officer))).status).toBe(200);
  });

  it('request correlation ids: safe ids are echoed, unsafe ones are replaced, errors carry the id', async () => {
    const ok = await ctx.http().get('/api/v1/health').set('X-Request-Id', 'client-req.123:abc');
    expect(ok.headers['x-request-id']).toBe('client-req.123:abc');
    const evil = await ctx.http().get('/api/v1/health').set('X-Request-Id', '<script>alert(1)</script>');
    expect(evil.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    const tooLong = await ctx.http().get('/api/v1/health').set('X-Request-Id', 'a'.repeat(101));
    expect(tooLong.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    const err = await ctx.http().get(`/api/v1/loans/${randomUUID()}`).set(auth(ctx.tokens.auditor)).set('X-Request-Id', 'trace-404-check');
    expect(err.status).toBe(404);
    expect(err.body.requestId).toBe('trace-404-check');
  });

  it('sends hardening headers and no framework banner', async () => {
    const res = await ctx.http().get('/api/v1/health');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(res.headers['content-security-policy']).toContain("default-src 'self'");
  });

  it('rejects unknown fields, malformed money and oversized strings before touching the database', async () => {
    const loan = await createActiveLoan(ctx);
    const post = (body: object) => ctx.http().post(`/api/v1/loans/${loan.id}/repayments`).set(auth(ctx.tokens.officer)).set('Idempotency-Key', `val-${randomUUID()}`).send(body);
    const base = { eventId: `evt-${randomUUID()}`, occurredAt: '2026-06-29T05:00:00.000Z' };
    for (const amountPaise of ['12.50', '-100', '0', '1e5', ' 100', '0x10', '99999999999999999999', 12.5]) {
      const r = await post({ ...base, amountPaise });
      expect([r.status, amountPaise]).toEqual([400, amountPaise]);
    }
    expect((await post({ ...base, amountPaise: '100', isAdmin: true })).status).toBe(400);
    expect((await post({ ...base, amountPaise: '100', reference: 'x'.repeat(101) })).status).toBe(400);
    expect((await post({ ...base, eventId: 'bad id with spaces', amountPaise: '100' })).status).toBe(400);
    expect(await ctx.db.repayment.count({ where: { loanId: loan.id } })).toBe(0);
  });

  it('error responses never leak SQL, stack traces or secrets', async () => {
    const res = await ctx.http().get('/api/v1/loans/not-a-uuid').set(auth(ctx.tokens.auditor));
    expect(res.status).toBe(400);
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/prisma|SELECT|at .*\.ts:|postgres(ql)?:\/\//i);
    expect(text).not.toContain(process.env.JWT_SECRET!);
  });
});

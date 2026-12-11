import { auth, createActiveLoan, createTestApp, repay, TestCtx } from './helpers';

describe('Authentication, role-based access and audit trail', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.close(); });

  it('rejects bad credentials and missing/invalid tokens', async () => {
    expect((await ctx.http().post('/api/v1/auth/login').send({ email: 'officer@example.test', password: 'wrong-password' })).status).toBe(401);
    expect((await ctx.http().get('/api/v1/loans')).status).toBe(401);
    expect((await ctx.http().get('/api/v1/loans').set({ Authorization: 'Bearer not.a.jwt' })).status).toBe(401);
    expect((await ctx.http().get('/api/v1/health')).status).toBe(200);
  });

  it('enforces the permission matrix server-side', async () => {
    const { officer, manager, auditor } = ctx.tokens;
    const loan = await createActiveLoan(ctx);
    const newLoanRes = await ctx.http().post('/api/v1/loans').set(auth(officer)).send({ borrowerId: (await ctx.http().post('/api/v1/borrowers').set(auth(officer)).send({ fullName: 'RBAC Synthetic', phone: '+919822222222' })).body.id, productCode: 'FLAT_RATE', principalPaise: '5000000', termCount: 12 });
    expect(newLoanRes.status).toBe(201);

    const cases: [string, 'get' | 'post', string, string, number, object?][] = [
      ['officer cannot disburse', 'post', `/api/v1/loans/${newLoanRes.body.id}/disburse`, officer, 403, {}],
      ['auditor cannot disburse', 'post', `/api/v1/loans/${newLoanRes.body.id}/disburse`, auditor, 403, {}],
      ['auditor cannot create borrower', 'post', '/api/v1/borrowers', auditor, 403, { fullName: 'X Synthetic', phone: '+919800000009' }],
      ['auditor cannot create loan', 'post', '/api/v1/loans', auditor, 403, {}],
      ['auditor cannot run accrual', 'post', '/api/v1/accruals/run', auditor, 403, {}],
      ['officer cannot run accrual', 'post', '/api/v1/accruals/run', officer, 403, {}],
      ['officer cannot read ledger', 'get', '/api/v1/ledger/transactions', officer, 403],
      ['officer cannot read trial balance', 'get', '/api/v1/ledger/trial-balance', officer, 403],
      ['officer cannot read audit logs', 'get', '/api/v1/audit-logs', officer, 403],
      ['auditor reads ledger', 'get', '/api/v1/ledger/transactions', auditor, 200],
      ['auditor reads reconciliation', 'get', '/api/v1/ledger/reconciliation', auditor, 200],
      ['auditor reads audit logs', 'get', '/api/v1/audit-logs', auditor, 200],
      ['manager reads audit logs', 'get', '/api/v1/audit-logs', manager, 200],
      ['officer reads loan balance', 'get', `/api/v1/loans/${loan.id}/balance`, officer, 200],
      ['auditor reads schedule', 'get', `/api/v1/loans/${loan.id}/schedule`, auditor, 200],
    ];
    for (const [name, method, path, token, expected, body] of cases) {
      const req = method === 'get' ? ctx.http().get(path) : ctx.http().post(path).send(body ?? {});
      const res = await req.set(auth(token));
      expect({ name, status: res.status }).toEqual({ name, status: expected });
    }
    // auditor cannot post repayments
    const r = await repay(ctx, loan.id, { amountPaise: '1000' }, undefined, auditor);
    expect(r.status).toBe(403);
    expect(await ctx.db.repayment.count({ where: { loanId: loan.id } })).toBe(0);
  });

  it('records who changed what and when, with request correlation ids and no secrets', async () => {
    const requestId = 'audit-test-req-0001';
    const b = await ctx.http().post('/api/v1/borrowers').set(auth(ctx.tokens.officer)).set('X-Request-Id', requestId).send({ fullName: 'Audit Synthetic', phone: '+919833333333' });
    expect(b.status).toBe(201);
    expect(b.headers['x-request-id']).toBe(requestId);
    const officer = await ctx.db.user.findUniqueOrThrow({ where: { email: 'officer@example.test' } });
    const manager = await ctx.db.user.findUniqueOrThrow({ where: { email: 'manager@example.test' } });

    const created = await ctx.db.auditLog.findFirstOrThrow({ where: { entityType: 'Borrower', entityId: b.body.id } });
    expect(created).toMatchObject({ action: 'BORROWER_CREATED', actorId: officer.id, actorRole: 'LOAN_OFFICER', requestId });
    expect((created.after as { fullName: string }).fullName).toBe('Audit Synthetic');
    expect(created.createdAt.getTime()).toBeGreaterThan(Date.now() - 60_000);

    const loan = await createActiveLoan(ctx);
    const disb = await ctx.db.auditLog.findFirstOrThrow({ where: { entityType: 'Loan', entityId: loan.id, action: 'LOAN_DISBURSED' } });
    expect(disb.actorId).toBe(manager.id);
    expect(disb.actorRole).toBe('MANAGER');
    expect(disb.before).toEqual({ status: 'CREATED' });
    expect(disb.after).toMatchObject({ status: 'ACTIVE', disbursementDate: '2026-06-01' });

    const rep = await repay(ctx, loan.id, { amountPaise: '50000' });
    expect(rep.status).toBe(201);
    const repAudit = await ctx.db.auditLog.findFirstOrThrow({ where: { entityType: 'Repayment', entityId: rep.body.id } });
    expect(repAudit).toMatchObject({ action: 'REPAYMENT_POSTED', actorId: officer.id, actorRole: 'LOAN_OFFICER' });
    expect(repAudit.requestId).toBe(rep.headers['x-request-id']);

    // API exposes it to auditors, filterable by entity
    const api = await ctx.http().get(`/api/v1/audit-logs?entityType=Loan&entityId=${loan.id}`).set(auth(ctx.tokens.auditor));
    expect(api.status).toBe(200);
    expect(api.body.data.map((a: { action: string }) => a.action).sort()).toEqual(['LOAN_CREATED', 'LOAN_DISBURSED']);

    // no passwords / tokens anywhere in the audit trail
    const leaked = await ctx.db.$queryRaw<{ n: bigint }[]>`
      SELECT COUNT(*)::bigint n FROM audit_logs WHERE (COALESCE(before::text,'') || COALESCE(after::text,'')) ~* '(password|accessToken|\\$2[aby]\\$)'`;
    expect(leaked[0].n).toBe(0n);
    // audit rows are immutable
    await expect(ctx.db.$executeRaw`UPDATE audit_logs SET action = 'X' WHERE id = ${created.id}`).rejects.toThrow(/IMMUTABLE_RECORD/);
  });
});

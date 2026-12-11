import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/app.setup';
import { ClockService } from '../../src/common/clock.service';
import { parseIsoDate } from '../../src/common/dates';

/** Fixed business clock: "today" is 2026-06-30 (Asia/Kolkata), now = 12:00 IST. */
export const FIXED_NOW = new Date('2026-06-30T06:30:00.000Z');
export const FIXED_TODAY = parseIsoDate('2026-06-30');

export interface TestCtx {
  app: INestApplication;
  baseUrl: string;
  db: PrismaClient; // separate client/connection pool for independent verification
  tokens: { officer: string; manager: string; auditor: string };
  http: () => ReturnType<typeof request>;
  close: () => Promise<void>;
}

export async function createTestApp(): Promise<TestCtx> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(ClockService)
    .useValue({ now: () => new Date(FIXED_NOW), today: () => new Date(FIXED_TODAY) })
    .compile();
  const app = moduleRef.createNestApplication({ logger: ['error'] });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const db = new PrismaClient();
  const http = () => request(baseUrl);
  const login = async (email: string, envKey: string) => {
    const res = await http().post('/api/v1/auth/login').send({ email, password: process.env[envKey] });
    if (res.status !== 200) throw new Error(`login failed for ${email}: ${res.status}`);
    return res.body.accessToken as string;
  };
  const tokens = {
    officer: await login('officer@example.test', 'SEED_LOAN_OFFICER_PASSWORD'),
    manager: await login('manager@example.test', 'SEED_MANAGER_PASSWORD'),
    auditor: await login('auditor@example.test', 'SEED_AUDITOR_PASSWORD'),
  };
  return {
    app, baseUrl, db, tokens, http,
    close: async () => {
      await db.$disconnect();
      await app.close();
    },
  };
}

export const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

export async function createBorrower(ctx: TestCtx, name = 'Test Synthetic Borrower') {
  const res = await ctx.http().post('/api/v1/borrowers').set(auth(ctx.tokens.officer)).send({ fullName: name, phone: '+919811111111' });
  expect(res.status).toBe(201);
  return res.body as { id: string };
}

export async function createLoan(ctx: TestCtx, opts: { productCode?: string; principalPaise?: string; termCount?: number } = {}) {
  const b = await createBorrower(ctx);
  const res = await ctx.http().post('/api/v1/loans').set(auth(ctx.tokens.officer)).send({
    borrowerId: b.id,
    productCode: opts.productCode ?? 'MONTHLY_EMI',
    principalPaise: opts.principalPaise ?? '10000000',
    termCount: opts.termCount ?? 12,
  });
  expect(res.status).toBe(201);
  return res.body as { id: string; loanNumber: string; principalPaise: string };
}

export async function createActiveLoan(ctx: TestCtx, opts: { productCode?: string; principalPaise?: string; termCount?: number; disbursementDate?: string } = {}) {
  const loan = await createLoan(ctx, opts);
  const res = await ctx.http().post(`/api/v1/loans/${loan.id}/disburse`).set(auth(ctx.tokens.manager)).send({ disbursementDate: opts.disbursementDate ?? '2026-06-01' });
  expect(res.status).toBe(200);
  return loan;
}

export function repay(ctx: TestCtx, loanId: string, body: { amountPaise: string | number; eventId?: string; occurredAt?: string }, key: string = randomUUID(), token?: string) {
  return ctx
    .http()
    .post(`/api/v1/loans/${loanId}/repayments`)
    .set(auth(token ?? ctx.tokens.officer))
    .set('Idempotency-Key', key)
    .send({ eventId: body.eventId ?? `evt-${randomUUID()}`, occurredAt: body.occurredAt ?? '2026-06-29T05:00:00.000Z', amountPaise: body.amountPaise });
}

/** Independent ledger checks straight from PostgreSQL. */
export async function ledgerIntegrity(db: PrismaClient, loanId?: string) {
  const filter = loanId ? `WHERE lt.loan_id = '${loanId}'::uuid` : '';
  const [r] = await db.$queryRawUnsafe<{ txns: bigint; unbalanced: bigint; underfilled: bigint; debits: bigint; credits: bigint }[]>(`
    WITH t AS (
      SELECT lt.id, COUNT(e.id) n,
        COALESCE(SUM(e.amount_paise) FILTER (WHERE e.direction='DEBIT'),0) d,
        COALESCE(SUM(e.amount_paise) FILTER (WHERE e.direction='CREDIT'),0) c
      FROM ledger_transactions lt LEFT JOIN ledger_entries e ON e.transaction_id = lt.id ${filter} GROUP BY lt.id)
    SELECT COUNT(*)::bigint txns, COUNT(*) FILTER (WHERE d<>c)::bigint unbalanced, COUNT(*) FILTER (WHERE n<2)::bigint underfilled,
           COALESCE(SUM(d),0)::bigint debits, COALESCE(SUM(c),0)::bigint credits FROM t`);
  return r;
}

export async function loanAccountBalance(db: PrismaClient, loanId: string, code: string): Promise<bigint> {
  const [r] = await db.$queryRaw<{ b: bigint }[]>`
    SELECT COALESCE(SUM(CASE WHEN e.direction='DEBIT' THEN e.amount_paise ELSE -e.amount_paise END),0)::bigint b
      FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id WHERE e.loan_id = ${loanId}::uuid AND a.code = ${code}`;
  return r.b;
}

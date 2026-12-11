/**
 * Seeds reference data: chart of accounts, three SYNTHETIC loan products and three demo users.
 * Product rates/terms are invented implementation assumptions, not regulatory or real lender terms.
 * Passwords come from environment variables (never hard-coded). Idempotent: safe to re-run.
 */
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { existsSync } from 'node:fs';
import { loadEnvFile } from '../scripts/env';
import { CHART_OF_ACCOUNTS } from '../src/ledger/accounts';

const envFile = process.env.ENV_FILE ?? '.env';
if (existsSync(envFile)) loadEnvFile(envFile); // never overrides variables already set


export const SYNTHETIC_PRODUCTS = [
  {
    code: 'WEEKLY_GROUP', name: 'Weekly Group Loan (synthetic)', interestMethod: 'REDUCING_BALANCE' as const, frequency: 'WEEKLY' as const,
    annualRateBps: 2600, minTerm: 12, maxTerm: 52, minPrincipalPaise: 500_000n, maxPrincipalPaise: 10_000_000n,
    overdueInterestRateBps: 2600, penaltyRateBps: 3600, graceDays: 3,
  },
  {
    code: 'MONTHLY_EMI', name: 'Monthly Reducing-Balance EMI Loan (synthetic)', interestMethod: 'REDUCING_BALANCE' as const, frequency: 'MONTHLY' as const,
    annualRateBps: 1800, minTerm: 6, maxTerm: 36, minPrincipalPaise: 2_500_000n, maxPrincipalPaise: 50_000_000n,
    overdueInterestRateBps: 1800, penaltyRateBps: 2400, graceDays: 5,
  },
  {
    code: 'FLAT_RATE', name: 'Flat-Rate Monthly Loan (synthetic)', interestMethod: 'FLAT' as const, frequency: 'MONTHLY' as const,
    annualRateBps: 1400, minTerm: 6, maxTerm: 24, minPrincipalPaise: 2_000_000n, maxPrincipalPaise: 30_000_000n,
    overdueInterestRateBps: 1400, penaltyRateBps: 2400, graceDays: 5,
  },
];

export const SEED_USERS = [
  { email: 'officer@example.test', fullName: 'Demo Loan Officer', role: 'LOAN_OFFICER' as const, env: 'SEED_LOAN_OFFICER_PASSWORD' },
  { email: 'manager@example.test', fullName: 'Demo Manager', role: 'MANAGER' as const, env: 'SEED_MANAGER_PASSWORD' },
  { email: 'auditor@example.test', fullName: 'Demo Auditor', role: 'AUDITOR' as const, env: 'SEED_AUDITOR_PASSWORD' },
];

export async function seed(prisma: PrismaClient): Promise<void> {
  for (const a of CHART_OF_ACCOUNTS) {
    await prisma.ledgerAccount.upsert({ where: { code: a.code }, update: {}, create: a });
  }
  for (const p of SYNTHETIC_PRODUCTS) {
    await prisma.loanProduct.upsert({ where: { code: p.code }, update: {}, create: p });
  }
  for (const u of SEED_USERS) {
    const password = process.env[u.env];
    if (!password || password.length < 8 || password.startsWith('CHANGE_ME')) {
      throw new Error(`${u.env} must be set (>= 8 chars) before seeding`);
    }
    const passwordHash = await bcrypt.hash(password, 10);
    await prisma.user.upsert({
      where: { email: u.email },
      update: { passwordHash, role: u.role, active: true },
      create: { email: u.email, fullName: u.fullName, role: u.role, passwordHash },
    });
  }
}

if (require.main === module) {
  const prisma = new PrismaClient();
  seed(prisma)
    .then(() => console.log('Seed complete: accounts, 3 synthetic products, 3 users'))
    .catch((e) => {
      console.error(e);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}

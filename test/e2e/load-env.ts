import { existsSync, readFileSync } from 'node:fs';
import { loadEnvFile } from '../../scripts/env';

process.env.ENV_FILE = '.env.test';
loadEnvFile('.env.test', true);
// Point every suite at the fresh database created by global-setup for this run.
const url = process.env.TEST_DATABASE_URL ?? (existsSync('tmp/e2e-database-url') ? readFileSync('tmp/e2e-database-url', 'utf8').trim() : undefined);
if (!url || !/loan_ledger_test_\d{14}/.test(url)) throw new Error('e2e database URL from global-setup not found');
process.env.DATABASE_URL = url;

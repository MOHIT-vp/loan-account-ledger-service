import { mkdirSync, writeFileSync } from 'node:fs';
import { prepareDatabase } from '../../scripts/prepare-db';

/**
 * Runs once before all e2e suites. Creates a NEW isolated database for this run
 * (loan_ledger_test_<timestamp>, derived from .env.test), applies migrations and seeds it.
 * Nothing existing is dropped or reset; the URL is handed to the suites via a temp file.
 */
export default async function globalSetup(): Promise<void> {
  const url = await prepareDatabase('.env.test', true);
  mkdirSync('tmp', { recursive: true });
  writeFileSync('tmp/e2e-database-url', url);
  process.env.TEST_DATABASE_URL = url;
}

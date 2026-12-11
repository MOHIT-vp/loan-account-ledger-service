/**
 * Safe manual trigger of the accrual job (same code path as the daily cron), for development.
 *   npm run accrual:run -- --as-of 2026-03-31 [--env .env]
 * Re-running for the same or an earlier date is a no-op (no double accrual).
 */
import { NestFactory } from '@nestjs/core';
import { AccrualsService } from '../src/accruals/accruals.service';
import { AppModule } from '../src/app.module';
import { toJsonSafe } from '../src/common/json';
import { ClockService } from '../src/common/clock.service';
import { addDays, parseIsoDate } from '../src/common/dates';
import { loadEnvFile } from './env';

async function main() {
  const envIdx = process.argv.indexOf('--env');
  const envFile = envIdx > 0 ? process.argv[envIdx + 1] : '.env';
  process.env.ENV_FILE = envFile;
  loadEnvFile(envFile);
  process.env.ACCRUAL_CRON_ENABLED = 'false';
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  try {
    const idx = process.argv.indexOf('--as-of');
    const asOf = idx > 0 ? parseIsoDate(process.argv[idx + 1]) : addDays(app.get(ClockService).today(), -1);
    const result = await app.get(AccrualsService).run(asOf, 'CLI');
    console.log(JSON.stringify(toJsonSafe(result), null, 2));
  } finally {
    await app.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

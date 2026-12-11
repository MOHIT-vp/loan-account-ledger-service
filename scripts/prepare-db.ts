/**
 * Non-destructive database preparation: applies pending migrations (`prisma migrate deploy`)
 * and runs the idempotent seed. It never drops, truncates or resets anything.
 *
 *   ts-node scripts/prepare-db.ts --env .env.test
 *   ts-node scripts/prepare-db.ts --env .env.replay --fresh
 *      --fresh: CREATE a new, uniquely named database (<name>_<timestamp>) and use it,
 *               so every replay starts from an empty ledger without destroying old data.
 */
import { PrismaClient } from '@prisma/client';
import { execSync } from 'node:child_process';
import { databaseName, loadEnvFile } from './env';

export async function prepareDatabase(envFile: string, fresh = false, options: { baseName?: string } = {}): Promise<string> {
  loadEnvFile(envFile, true);
  let url = process.env.DATABASE_URL!;
  const name = options.baseName ?? databaseName(url);
  if (!/test|replay/.test(name)) throw new Error(`Refusing to prepare "${name}": name must contain "test" or "replay"`);
  if (fresh) {
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const newName = `${name}_${stamp}`;
    const admin = new PrismaClient({ datasources: { db: { url } } });
    try {
      await admin.$executeRawUnsafe(`CREATE DATABASE "${newName}"`);
    } finally {
      await admin.$disconnect();
    }
    const u = new URL(url);
    u.pathname = `/${newName}`;
    url = u.toString();
    process.env.DATABASE_URL = url;
  }
  const env = { ...process.env, ENV_FILE: envFile, DATABASE_URL: url };
  execSync('npx prisma migrate deploy', { stdio: 'pipe', env });
  execSync('npx ts-node --transpile-only prisma/seed.ts', { stdio: 'pipe', env });
  return url;
}

if (require.main === module) {
  const idx = process.argv.indexOf('--env');
  prepareDatabase(idx > 0 ? process.argv[idx + 1] : '.env.test', process.argv.includes('--fresh'))
    .then((url) => console.log(`prepared ${databaseName(url)} (migrations applied, seed applied)`))
    .catch((e) => {
      console.error(e);
      process.exitCode = 1;
    });
}

/**
 * Runs the Postman collection with Newman against a running instance, injecting the demo
 * passwords from the env file at runtime (they are never stored in the committed environment).
 *   npm run postman:run [-- --env .env] [-- --base-url http://localhost:3100]
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { loadEnvFile } from './env';

const arg = (n: string) => (process.argv.indexOf(n) > 0 ? process.argv[process.argv.indexOf(n) + 1] : undefined);
loadEnvFile(arg('--env') ?? '.env');
mkdirSync('reports', { recursive: true });
const r = spawnSync('npx', [
  'newman', 'run', 'postman/Loan-Ledger-Service.postman_collection.json',
  '-e', 'postman/Local.postman_environment.json',
  '--env-var', `baseUrl=${arg('--base-url') ?? `http://localhost:${process.env.PORT ?? 3100}`}`,
  '--env-var', `officerPassword=${process.env.SEED_LOAN_OFFICER_PASSWORD}`,
  '--env-var', `managerPassword=${process.env.SEED_MANAGER_PASSWORD}`,
  '--env-var', `auditorPassword=${process.env.SEED_AUDITOR_PASSWORD}`,
  // CLI reporter only: the JSON reporter would export environment values (passwords/tokens).
  '--reporters', 'cli', '--color', 'off', '--disable-unicode',
], { encoding: 'utf8' });
const output = (r.stdout ?? '') + (r.stderr ?? '');
process.stdout.write(output);
writeFileSync('reports/postman-run.txt', output.replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[JWT]'));
process.exitCode = r.status ?? 1;

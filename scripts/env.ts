import { existsSync, readFileSync } from 'node:fs';

/** Minimal .env loader (KEY=VALUE, optional double quotes). Does not override existing vars. */
export function loadEnvFile(path: string, override = false): void {
  if (!existsSync(path)) throw new Error(`env file ${path} not found (copy .env.example)`);
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(raw.trim());
    if (!m) continue;
    if (override || process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
  }
}

export function databaseName(url: string): string {
  return new URL(url).pathname.replace(/^\//, '');
}

/** Generates docs/api-specification.yaml (and .json) from the implemented controllers/DTOs. */
import { NestFactory } from '@nestjs/core';
import * as yaml from 'js-yaml';
import { writeFileSync } from 'node:fs';
import { AppModule } from '../src/app.module';
import { buildOpenApi, configureApp } from '../src/app.setup';
import { loadEnvFile } from './env';

async function main() {
  process.env.ENV_FILE = process.env.ENV_FILE ?? '.env';
  loadEnvFile(process.env.ENV_FILE);
  process.env.ACCRUAL_CRON_ENABLED = 'false';
  const app = await NestFactory.create(AppModule, { logger: ['error'] });
  configureApp(app);
  await app.init();
  const doc = buildOpenApi(app);
  writeFileSync('docs/api-specification.yaml', yaml.dump(doc, { noRefs: true, lineWidth: 140 }));
  writeFileSync('docs/api-specification.json', JSON.stringify(doc, null, 2) + '\n');
  console.log(`wrote docs/api-specification.yaml with ${Object.keys(doc.paths).length} paths`);
  await app.close();
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

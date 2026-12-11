/** Validates docs/api-specification.yaml against the OpenAPI schema and lists its operations. */
import SwaggerParser from '@apidevtools/swagger-parser';

async function main() {
  const api = (await SwaggerParser.validate('docs/api-specification.yaml')) as { openapi: string; paths: Record<string, Record<string, unknown>> };
  const ops = Object.entries(api.paths).flatMap(([p, m]) => Object.keys(m).filter((k) => ['get', 'post', 'put', 'patch', 'delete'].includes(k)).map((k) => `${k.toUpperCase()} ${p}`));
  console.log(`OpenAPI ${api.openapi} specification is valid: ${ops.length} operations`);
  for (const o of ops) console.log(`  ${o}`);
}
main().catch((e) => {
  console.error('OpenAPI validation FAILED:', e.message);
  process.exitCode = 1;
});

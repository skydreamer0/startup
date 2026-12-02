// The backend Docker image has an independent build context. Copy the wire
// contract into that context and export the corresponding OpenAPI operation.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = new URL('../../systems/enterprise-admin/', import.meta.url);
const backendRequire = createRequire(new URL('backend/package.json', root));
backendRequire('tsx/cjs');
const { z } = backendRequire('zod');
const contractPath = 'packages/contracts/src/v1/stock-reconciliation.ts';
const backendPath = 'backend/src/modules/inventory/stock-reconciliation.generated.ts';
const mode = process.argv[2];
assert.ok(['--write', '--check'].includes(mode));
async function emit(path, value) {
  const target = new URL(path, root);
  if (mode === '--write') await writeFile(target, value);
  else assert.equal(await readFile(target, 'utf8'), value, 'Stale generated file: ' + path);
}
await emit(backendPath, '// Generated from ' + contractPath + '.\n' + await readFile(new URL(contractPath, root), 'utf8'));
const { pageParameter, differenceParameter, reconciliationResponse } = backendRequire(fileURLToPath(new URL(backendPath, root)));
const schema = type => {
  const { $schema, ...properties } = z.toJSONSchema(type);
  return properties;
};
const op = {
  operationId: 'getStockReconciliationV1',
  description: 'Tenant-scoped repeatable-read snapshot, ordered by name and ID. observedAt is the observation instant. Unknown query keys are ignored. Repeated known keys are invalid.',
  parameters: Object.entries({ page: pageParameter, differenceOnly: differenceParameter }).map(([name, parameter]) => ({
    in: 'query', name, required: false, schema: schema(parameter),
  })),
  responses: { 200: { description: 'Current physical balance diagnostics', content: {
    'application/json': { schema: schema(reconciliationResponse) },
  } } },
};
await emit('packages/contracts/src/v1/stock-reconciliation.openapi.json', JSON.stringify({
  openapi: '3.1.0', info: { title: 'Pharmacy stock reconciliation', version: '1' },
  paths: { '/api/v1/admin/inventory/stock-reconciliation': { get: op } },
}, null, 2) + '\n');

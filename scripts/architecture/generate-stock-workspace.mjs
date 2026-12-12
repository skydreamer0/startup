// Keep the standalone backend's build context self-contained. The frontend
// imports the source directly, including its old-server adapter.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const mode = process.argv[2];
assert.ok(['--write', '--check'].includes(mode));
const root = new URL('../../systems/enterprise-admin/', import.meta.url);
const backendRequire = createRequire(new URL('backend/package.json', root));
backendRequire('tsx/cjs');
const { z } = backendRequire('zod');
const source = 'packages/contracts/src/v2/stock-workspace.ts';
const backend = 'backend/src/modules/inventory/stock-workspace.generated.ts';
async function emit(file, text) {
  const target = new URL(file, root);
  if (mode === '--write') await writeFile(target, text);
  else assert.equal(await readFile(target, 'utf8'), text, 'Stale generated file: ' + file);
}

await emit(backend, '// Generated from ' + source + '.\n' + await readFile(new URL(source, root), 'utf8'));
const { workspaceFilter, workspaceResponse } = backendRequire(fileURLToPath(new URL(backend, root)));
function schema(type, io = 'output') {
  const { $schema, ...wire } = z.toJSONSchema(type, { io });
  return wire;
}
const json = schema => ({ 'application/json': { schema } });
const failure = description => ({ description, content: json({ $ref: '#/components/schemas/ReadError' }) });
const operation = {
  operationId: 'getStockWorkspaceV2', security: [{ bearerAuth: [] }],
  description: 'One live read:products store snapshot (repeatable read). Unknown or repeated query keys fail. '
    + 'productId applies to stock and documents. orderId requires read:orders and filters sale allocations and returns against the displayed allocations only. '
    + 'Active locations by code then ID ascending. First 200 balances by ID ascending. Latest 100 each of purchaseLines, allocations, returns, costLayers and movements by createdAt then ID descending. '
    + 'hasMore refers only to rows visible under this policy and filter. Approvals and deliveries follow returned lines in the same descending order, entries follow movements by ascending ID. '
    + 'observedAt is the UTC transaction start, expiryDay the Taipei date. No pagination or guarantee of future availability. '
    + 'No order access means empty allocations and returns plus inventory-only sources. No cost access means empty layers and null approval costs. Only own native draft references may appear.',
  parameters: Object.entries(workspaceFilter.shape).map(([name, type]) => ({ in: 'query', name, required: false, schema: schema(type, 'input') })),
  responses: {
    200: { description: 'Projected workspace. Additive fields are ignored by readers.', content: json(schema(workspaceResponse)) },
    400: failure('Invalid filter'), 401: failure('Authentication required'), 403: failure('Missing store access or permission'),
    500: failure('Workspace projection failed'),
  },
};
const readError = z.object({ success: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) });
await emit('packages/contracts/src/v2/stock-workspace.openapi.json', JSON.stringify({
  openapi: '3.1.0', info: { title: 'Pharmacy stock operations workspace', version: '2.0.0' },
  components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: { ReadError: schema(readError, 'input') } },
  paths: { '/api/v1/admin/inventory/operations/workspace': { get: operation } },
}, null, 2) + '\n');

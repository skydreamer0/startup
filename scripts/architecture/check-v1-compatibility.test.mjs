import assert from 'node:assert/strict';
import test from 'node:test';
import { compatible } from './check-v1-compatibility.mjs';

const legacy = { type: 'object', required: ['amount'], properties: { amount: { type: 'string' } } };
test('allows optional extensions and descriptions', () => {
  compatible(legacy, { ...legacy, description: 'Updated prose', properties: { ...legacy.properties, extra: { type: 'number' } } });
});
test('rejects renamed, retyped, required or newly restricted wire fields', () => {
  for (const value of [
    { ...legacy, properties: {} },
    { ...legacy, properties: { amount: { type: 'number' } } },
    { ...legacy, properties: { amount: { type: 'string', maxLength: 5 } } },
    { ...legacy, required: ['amount', 'extra'] },
  ]) assert.throws(() => compatible(legacy, value));
});

test('protects the workspace operation, its required expiry fields and quantity transport', async () => {
  const { readFile } = await import('node:fs/promises');
  const { paths } = JSON.parse(await readFile(new URL('../../systems/enterprise-admin/infrastructure/api/stock-workspace-compatibility-baseline.json', import.meta.url), 'utf8'));
  const operation = paths['/api/v1/admin/inventory/operations/workspace'].get;
  const data = operation.responses[200].content['application/json'].schema.properties.data;
  assert.throws(() => compatible(paths, {}));
  assert.throws(() => compatible(operation.parameters, [{ ...operation.parameters[0], required: true }, operation.parameters[1]], ['parameters']));
  const row = data.properties.balances.items;
  assert.throws(() => compatible(row, { ...row, required: row.required.filter(f => f !== 'expiryDay') }));
  assert.throws(() => compatible(row, { ...row, properties: { ...row.properties, reserved: { type: 'string' } } }));
  assert.throws(() => compatible(data.properties.balances, { ...data.properties.balances, maxItems: 199 }));
});

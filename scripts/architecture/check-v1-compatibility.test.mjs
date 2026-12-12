import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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

const packageFloor = new URL('../../systems/enterprise-admin/infrastructure/api/package-checkout-compatibility-baseline.json', import.meta.url);
const packageSpec = readFileSync(packageFloor, 'utf8').replaceAll('\r\n', '\n');
const published = JSON.parse(packageSpec);
const sale = '/api/v1/admin/pos/package-checkouts';
const lookup = sale + '/{commandId}';
const jsonSchema = value => value.content['application/json'].schema;
const request = spec => jsonSchema(spec.paths[sale].post.requestBody);
const cart = spec => request(spec).properties.cartItems;
const outcomes = spec => jsonSchema(spec.paths[lookup].get.responses[200]).properties.data.oneOf;

test('preserves the published package checkout from 535e64b, independent of generation', () => {
  assert.equal(createHash('sha256').update(packageSpec).digest('hex'),
    '03f2513ec1f967a583022b2fcbd0186553f2ca532a1ec61ae9d3e840a31e472d');
});

for (const [label, change] of [
  ['payload version', spec => { request(spec).properties.payloadVersion.const = 3; }],
  ['required shift', spec => { request(spec).required = request(spec).required.filter(k => k !== 'shiftId'); }],
  ['at least one package', spec => { delete cart(spec).contains; }],
  ['revision requires count', spec => { delete cart(spec).items.dependentRequired.packageRevisionId; }],
  ['count requires revision', spec => { delete cart(spec).items.dependentRequired.packageCount; }],
  ['count range', spec => { cart(spec).items.properties.packageCount.minimum = 0; }],
  ['loose line', spec => { cart(spec).items.required.push('packageCount'); }],
  ['base unit transport', spec => { cart(spec).items.properties.quantity.type = 'string'; }],
  ['original receipt status', spec => { delete spec.paths[sale].post.responses[201]; }],
  ['command lookup key', spec => { spec.paths[lookup].get.parameters[0].name = 'id'; }],
  ['unknown outcome', spec => { outcomes(spec)[0].properties.status.const = 'FAILED'; }],
  ['stored payload hash', spec => { delete outcomes(spec)[1].properties.payloadHash; }],
  ['receipt total', spec => { delete spec.components.schemas.CheckoutReceiptV1.properties.totalAmount; }],
  ['command metadata', spec => { delete jsonSchema(spec.paths[sale].post.responses.default).properties.error.properties.command; }],
]) {
  test('rejects package checkout drift in ' + label, () => {
    const candidate = structuredClone(published);
    change(candidate);
    assert.throws(() => compatible(published, candidate), { code: 'ERR_ASSERTION' });
  });
}

test('accepts documentation edits, reordered required items and an optional receipt field', () => {
  const next = structuredClone(published);
  next.paths[lookup].get.summary = 'Look up an existing package checkout';
  cart(next).contains.required.reverse();
  next.components.schemas.CheckoutReceiptV1.properties.note = { type: 'string' };
  compatible(published, next);
});

test('the CI command reads the current package contract against the independent baseline', t => {
  const temp = mkdtempSync(join(tmpdir(), 'package-checkout-contract-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const relative = 'systems/enterprise-admin/packages/contracts/src';
  const dir = join(temp, relative);
  cpSync(new URL('../../' + relative, import.meta.url), dir, { recursive: true });
  const cli = fileURLToPath(new URL('./check-v1-compatibility.mjs', import.meta.url));
  const run = () => spawnSync(process.execPath, [cli], { cwd: temp, encoding: 'utf8' });
  const clean = run();
  assert.equal(clean.status, 0, clean.stderr);
  const file = join(dir, 'v2/package-checkout.openapi.json');
  const current = JSON.parse(readFileSync(file, 'utf8'));
  delete current.paths[lookup];
  writeFileSync(file, JSON.stringify(current));
  const changed = run();
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /package-checkout\/paths\/.*package-checkouts\/\{commandId\}/);
});

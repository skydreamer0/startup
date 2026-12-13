import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compatible, checkCheckout, compareOperations, compareFeatures, features } from './check-v1-compatibility.mjs';

const featurePin = readFileSync(new URL('../../systems/enterprise-admin/infrastructure/api/feature-compatibility.json', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
test('feature contracts cannot silently change or disappear from an integrated release', t => {
  assert.equal(createHash('sha256').update(featurePin).digest('hex'), '35583dc517c6f466747e6173c3b825374eebe81db2615b1b2f1b70df8a640d2c');
  const pin = JSON.parse(featurePin);
  assert.equal(Object.values(features).reduce((a, b) => a + b, 0), 14);
  const temp = mkdtempSync(join(tmpdir(), 'optional-contracts-')) + '/';
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  assert.equal(compareFeatures(pin, false, temp), 0);
  assert.throws(() => compareFeatures(pin, true, temp), /Missing feature contract/);
  writeFileSync(temp + 'reservations.ts', 'export {};');
  assert.throws(() => compareFeatures(pin, false, temp), /reservations/);
  // The stock branch exposes the metadata only on the two POS routes.
  // Require its presence whenever those contracts are installed.
  const reservationFile = new URL('../../systems/enterprise-admin/packages/contracts/src/v2/reservations.openapi.json', import.meta.url);
  if (existsSync(reservationFile)) {
    const doc = JSON.parse(readFileSync(reservationFile, 'utf8'));
    compareOperations(pin.reservations, doc, 7);
    for (const [route, verb] of [['/pos/reserved-checkouts', 'post'], ['/pos/reserved-checkouts/{commandId}', 'get']]) {
      const change = structuredClone(doc);
      const error = change.paths['/api/v1/admin' + route][verb].responses.default.content['application/json'];
      assert.equal(error.schema.allOf[1].properties.error.properties.command.$ref, './command.openapi.json#/components/schemas/CommandErrorV2');
      error.schema = error.schema.allOf[0];
      assert.throws(() => compareOperations(pin.reservations, change, 7), /Changed/);
    }
  }
  delete pin.reservations;
  assert.throws(() => compareFeatures(pin), /Incomplete feature baselines/);
});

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

const v1File = new URL('../../systems/enterprise-admin/infrastructure/api/checkout-read-compatibility-baseline.json', import.meta.url);
const v1Spec = readFileSync(v1File, 'utf8').replaceAll('\r\n', '\n');
test('keeps the independent #250 read and command snapshot', () => {
  assert.equal(createHash('sha256').update(v1Spec).digest('hex'),
    'c4c61e77288afdaba0bf9a47794a3be95df5ae69c1841db677d75e03fd23423d');
});

for (const [name, previous, route, filename] of [
  ['v1/checkout-command', JSON.parse(v1Spec).contracts['v1/checkout-command'], '/api/v1/admin/pos/checkout', 'v1/checkout-command'],
  ['package-checkout', published, sale, 'v2/package-checkout'],
]) {
  test(name + ' retains only the enumerated request restrictions and keeps replay intact', () => {
    const current = JSON.parse(readFileSync(new URL('../../systems/enterprise-admin/packages/contracts/src/' + filename + '.openapi.json', import.meta.url), 'utf8'));
    const saved = structuredClone(previous);
    checkCheckout(name, previous, current);
    assert.deepEqual(previous, saved);
    assert.throws(() => compatible(previous.paths, current.paths), /quantity\/maximum/);
    const reject = change => {
      const copy = structuredClone(current);
      const body = jsonSchema(copy.paths[route].post.requestBody).properties;
      change(body, body.cartItems.items.properties, body.payments.items.properties, copy);
      assert.throws(() => checkCheckout(name, previous, copy), { code: 'ERR_ASSERTION' });
    };
    for (const maximum of [2_147_483_646, 2_147_483_648, Number.MAX_SAFE_INTEGER]) {
      reject((_, line) => { line.quantity.maximum = maximum; });
    }
    reject((_, line) => { line.quantity.minimum = 0; });
    reject((_, line) => { line.quantity.type = 'number'; });
    for (const site of [0, 1, 2]) {
      for (const key of ['reservationId', 'expectedRevision', 'expectedAmount', 'packageId', 'storeId',
        'actorId', 'tenantId', 'packageRevisionId', 'packageCount']) {
        reject((...groups) => { delete groups[site][key]; });
        reject((...groups) => { groups[site][key] = { not: { type: 'string' } }; });
      }
    }
    if (route === sale) {
      reject((_, line) => { line.packageRevisionId = { not: {} }; });
      reject((_, line) => { line.packageCount = { not: {} }; });
    }
    reject((a, b, c, doc) => { delete doc.paths[route].post.responses[201]; });
    reject((a, b, c, doc) => { delete doc.paths[Object.keys(doc.paths).find(path => path.endsWith('/{commandId}'))]; });
  });
}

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

const pin = readFileSync(new URL('../../systems/enterprise-admin/infrastructure/api/operations-compatibility.json', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const operations = JSON.parse(readFileSync(new URL('../../systems/enterprise-admin/packages/contracts/src/v2/operations.openapi.json', import.meta.url), 'utf8'));

test('uses a separately reviewed operation inventory, independent of generation', () => {
  assert.equal(createHash('sha256').update(pin).digest('hex'), '38deb3310adf9c1389bd7f2d81023c280f090c02eb683acb9a2cc967e3b8ff2d');
  compareOperations(JSON.parse(pin), operations);
});

test('protects each read, write and request/response shape, including distinct methods on one URL', () => {
  const baseline = JSON.parse(pin);
  for (const entry of Object.keys(baseline.operations)) {
    const [method, path] = entry.split(' ');
    const name = method.toLowerCase();
    const candidate = structuredClone(operations);
    delete candidate.paths[path][name].security;
    assert.throws(() => compareOperations(baseline, candidate), { message: /Changed/ });
    delete candidate.paths[path][name];
    assert.throws(() => compareOperations(baseline, candidate), { message: /Missing/ });
  }
  const changed = structuredClone(operations);
  delete changed.components.schemas.Failure.properties.error.properties.command;
  assert.throws(() => compareOperations(baseline, changed), /components/);
});

test('protects the two general order operations without resetting the earlier 20 pins', () => {
  const frozen = readFileSync(new URL('../../systems/enterprise-admin/infrastructure/api/general-order-compatibility.json', import.meta.url), 'utf8').replaceAll('\r\n','\n');
  assert.equal(createHash('sha256').update(frozen).digest('hex'), '054622230e64a1ff65ecab2eee31526c40a73ea34aaf0f46fe9b68e238702bff');
  const policy = JSON.parse(frozen);
  compareOperations(policy, operations, 2);
  for (const key of Object.keys(policy.operations)) {
    assert(!Object.hasOwn(JSON.parse(pin).operations, key));
    const [method, path] = key.split(' ');
    const candidate = structuredClone(operations);
    delete candidate.paths[path][method.toLowerCase()].responses;
    assert.throws(() => compareOperations(policy, candidate, 2), /Changed/);
  }
});

const adminPin = readFileSync(new URL('../../systems/enterprise-admin/infrastructure/api/admin-compatibility.json', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const adminSurface = JSON.parse(readFileSync(new URL('../../systems/enterprise-admin/packages/contracts/src/v1/admin.openapi.json', import.meta.url), 'utf8'));

test('freezes the 122 additional contracts independently of the generator outputs', () => {
  assert.equal(createHash('sha256').update(adminPin).digest('hex'), 'd9301aa573b1af9755adf5f8655b90a472d2830d019c4984737a1c461ee086e7');
  const policy = JSON.parse(adminPin);
  compareOperations(policy, adminSurface, 122);
  // Change a single registration at a time without copying the whole document 122 times.
  for (const entry of Object.keys(policy.operations)) {
    const [method, path] = entry.split(' ');
    const name = method.toLowerCase();
    const target = adminSurface.paths[path];
    const changed = { ...adminSurface, paths: { ...adminSurface.paths, [path]: {
      ...target, [name]: { ...target[name], operationId: 'incompatibleReplacement' },
    } } };
    assert.throws(() => compareOperations(policy, changed, 122), /Changed/);
    delete changed.paths[path][name];
    assert.throws(() => compareOperations(policy, changed, 122), /Missing/);
  }
  const changed = structuredClone(adminSurface);
  delete changed.components.securitySchemes.lineSignature;
  assert.throws(() => compareOperations(policy, changed, 122), /components/);
});

// Review the exact transition from c9a48ebc30da1aabaa75e8f7a8ae9c4b1f171bbd.
// Restoring only these descriptions and removing only the negotiated headers
// and named error statuses must reproduce the entire previous pin file.
test('bounds the draft amendments and proves the previous 121-operation fingerprints', () => {
  const previous = {
    readAccountingProviderV1: "Read the configured provider name and availability.",
    syncAccountingExpenseV1: "Submit an expense or return its previous successful sync.",
    syncAccountingOrderV1: "Submit an order or return its previous successful sync.",
    readAccountingSyncStatusV1: "Read scoped sync history without provider diagnostics.",
    readBonusGateV1: "Read the monthly bonus estimate and gate conditions.",
    readAnalyticsKpisV1: "Read existing monthly KPI estimates.",
    readProductAbcV1: "Read ABC estimates by revenue with scoped product labels.",
    readReorderForecastV1: "Read existing reorder estimates, with the original limit of 100.",
    readSupplierRankingV1: "Read suppliers by composite score for this cohort.",
    readAnalyticsTrendsV1: "Read the six consecutive months ending at to.",
    createLineBroadcastV1: "Record a segment broadcast. Check the recorded status before any repeat.",
    pushLineMessageV1: "Request one message for the selected linked customer.",
    readPosReceiptV1: "Read existing receipt bytes in Base64.",
    listRolesV1: "依建立時間與識別碼升序列出角色及權限。",
    replaceRolePermissionsV1: "替換角色的權限集合。",
  };
  const policy = JSON.parse(adminPin);
  // Reconstruct 187708b8 before reversing its header-only amendment.
  const surface = structuredClone(adminSurface);
  const schemas = surface.components.schemas;
  // The new URL cannot match a legacy provider write. It reuses the
  // original service's reply. Missing negotiation must leave new pages read-only.
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const base = '/api/v1/admin/accounting/';
  const provider = surface.paths[base + 'provider'].get;
  const simulation = surface.paths[base + 'simulations'].post;
  assert.deepEqual(simulation.responses, surface.paths[base + 'sync/orders/{orderId}'].post.responses);
  assert.deepEqual(simulation.security, [{ bearerAuth: [] }]);
  assert.deepEqual(schemas.simulateAccountingV1Body.required, ['entityType', 'entityId']);
  assert.equal(schemas.simulateAccountingV1Body.additionalProperties, false);
  assert.deepEqual(provider.responses[200].headers, {
    'x-pharmacy-simulation': { required: false, schema: { type: 'string', const: '1' } },
  });
  delete schemas.simulateAccountingV1Body;
  delete surface.paths[base + 'simulations'];
  delete policy.operations['POST ' + base + 'simulations'];
  delete provider.responses[200].headers;
  policy.components = digest(surface.components);
  policy.operations['GET ' + base + 'provider'] = digest(provider);
  assert.equal(createHash('sha256').update(JSON.stringify(policy, null, 2) + '\n').digest('hex'),
    '4c942d4625c6f45bf10123c29ce995a1f7d6ce5a5c06c69359acc1714faf464a');
  const [legacy, conditional] = schemas.replaceRolePermissionsV1Body.anyOf;
  const put = surface.paths['/api/v1/admin/roles/{id}/permissions'].put;
  assert.deepEqual(legacy.properties.roleSet, { not: {} });
  assert.deepEqual(legacy.required, ['permissionIds']);
  assert.deepEqual(conditional.required, ['roleSet']);
  const { roleSet } = conditional.properties;
  assert.equal(conditional.additionalProperties, false);
  assert(!Object.hasOwn(conditional.properties, 'permissionIds'));
  assert.equal(roleSet.additionalProperties, false);
  assert.deepEqual(roleSet.required, ['permissionIds', 'version']);
  assert.deepEqual(roleSet.properties.permissionIds, legacy.properties.permissionIds);
  assert.deepEqual(roleSet.properties.version, put.parameters.find(p => p.name === 'If-Match').schema);
  delete legacy.properties.roleSet;
  schemas.replaceRolePermissionsV1Body = legacy;
  put.description = '替換角色權限。新版依讀取時的角色與權限集合送出強 If-Match，成功時回傳原標記。格式錯誤回 400，集合已變更回 412，皆不得自動重送。保留無條件的舊呼叫。';
  policy.components = digest(surface.components);
  policy.operations['PUT /api/v1/admin/roles/{id}/permissions'] = digest(put);
  assert.equal(createHash('sha256').update(JSON.stringify(policy, null, 2) + '\n').digest('hex'),
    '55924d98c8850495d266fcec25c4e8611f4cb70387b45aaf64e3bd74a47ec5c6');
  const touched = new Set();
  for (const [key, value] of Object.entries(policy.operations)) {
    const [method, path] = key.split(' ');
    const row = structuredClone(surface.paths[path][method.toLowerCase()]);
    const id = row.operationId;
    if (!Object.hasOwn(previous, id)) continue;
    assert(!touched.has(id));
    touched.add(id);
    assert.notEqual(row.description, previous[id]);
    row.description = previous[id];
    const receipt = id === 'readPosReceiptV1';
    const replace = id === 'replaceRolePermissionsV1';
    if (receipt || replace || id === 'listRolesV1') {
      const header = receipt ? 'x-receipt-preview' : replace ? 'Role-Set-Matched' : 'Role-Set-Versioning';
      const { headers } = row.responses[200];
      assert.deepEqual(Object.keys(headers), [header]);
      assert.equal(headers[header].required, !replace);
      delete row.responses[200].headers;
      if (receipt || replace) {
        assert.deepEqual(row.parameters.pop(), {
          in: 'header', name: receipt ? header : 'If-Match', required: receipt, schema: headers[header].schema,
        });
        for (const status of receipt ? [409] : [400, 412]) {
          assert.deepEqual(row.responses[status], row.responses.default);
          delete row.responses[status];
        }
      }
    }
    const restored = createHash('sha256').update(JSON.stringify(row)).digest('hex');
    assert.notEqual(restored, value);
    policy.operations[key] = restored;
  }
  assert.equal(touched.size, 15);
  assert.equal(createHash('sha256').update(JSON.stringify(policy, null, 2) + '\n').digest('hex'),
    'd2505fb20ebf64688fcbc26a0b9559bf9fe76ce65f87be621a127408f75511b5');
});

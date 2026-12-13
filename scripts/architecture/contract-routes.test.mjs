import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { accessSnapshot, checkRoutePolicies, openApiOperations, survey } from './contract-routes.mjs';

const src = new URL('../../systems/enterprise-admin/backend/src/', import.meta.url);
function replacing(fileName, original, changed) {
  return name => {
    const text = readFileSync(new URL(name, src), 'utf8');
    if (name !== fileName) return text;
    assert.ok(text.includes(original), name + ' fixture changed');
    return text.replace(original, changed);
  };
}
test('accounts for the mounted readers, command handlers, separate login and probes', () => {
  const rows = survey();
  assert(rows.length >= 148);
  assert.equal(new Set(rows.map(row => row.operation)).size, rows.length);
  assert.equal(rows.filter(row => row.contract).length, openApiOperations().size);
  assert.equal(openApiOperations().size, rows.length);
  checkRoutePolicies(rows, accessSnapshot());
  assert.equal(rows.filter(row => !row.auth).length, 6);
  const find = name => rows.find(r => r.operation === name.replace(' /', ' /api/v1/admin/'));
  assert.equal(find('POST /pos/staff-login').auth, false);
  assert.equal(find('GET /pos/checkout-context').auth, true);
  assert.equal(find('GET /inventory/operations/overview').validationMiddleware, true);
  assert.equal(find('POST /inventory/operations/returns').contract, 'v2/operations');
  assert.equal(find('GET /inventory/operations/commands/:commandId').contract, 'v2/operations');
  assert.deepEqual(find('GET /pos/refund-commands/:commandId').guards, ['permission:manage:pos', 'permission:register:refund']);
  assert.deepEqual(find('GET /daily-settlements/v2/store-days/:day').guards, ['permission:read:shifts']);
  assert.deepEqual(find('GET /excel/export/orders').guards, ['plan:starter', 'permission:read:orders']);
});
test('a disappearing mount, an ambiguous registration and a missing auth boundary are not a clean inventory', () => {
  const file = 'modules/inventory/inventory.routes.ts';
  assert.throws(() => survey(replacing(file, "router.use('/operations', operations);", '')), /Missing HTTP operation/);
  assert.throws(() => survey(replacing(file, 'router.use(authMiddleware);', '')), /Review route identity/);
  assert.throws(() => survey(replacing(file, "router.get('/products',", "router.get('/suppliers',")), /Duplicate HTTP operation/);
  assert.throws(() => survey(replacing(file, "router.get('/products',", 'router.get(dynamicPath(),')), /Unsupported route path/);
});

test('a new operation, wrong action, missing plan or changed conditional release grant requires review', () => {
  const policy = accessSnapshot();
  const file = 'modules/inventory/operations.routes.ts';
  assert.throws(() => survey(replacing(file, 'const router = Router();',
    "const router = Router(); router.get('/undocumented', (_req, res) => res.end());")), /Missing OpenAPI contract/);
  for (const [path, old, changed] of [
    [file, "requirePermission('update:products')", "requirePermission('read:products')"],
    [file, "requirePermission('release:product_batches')", "requirePermission('read:products')"],
    ['modules/pos/pos.routes.ts', "requirePlan('pro'), ", ''],
    ['modules/pos/pos.routes.ts', 'validate(productLookupSchema), ', ''],
  ]) {
    assert.throws(() => checkRoutePolicies(survey(replacing(path, old, changed)), policy), /route middleware/);
  }
  assert.throws(() => survey(replacing(file, "router.get('/overview'", "router['get']('/overview'")), /Dynamic router access/);
  const missing = openApiOperations();
  missing.delete('GET /api/v1/admin/pos/categories');
  assert.throws(() => survey(undefined, missing), /Missing OpenAPI contract/);
});

test('the compiled extension list is counted with the inventory reader’s access rules, without running any module', () => {
  const manifest = `const base = { capabilities: ['read:products'] } as const;
const row = { ...base, id: 'example', route: '/example' } as const satisfies Manifest;
export default inventoryReaderRoutes([[row, () => undefined]]);`;
  const mounting = `import extra from './composition/module-registry';
apiRouter.use('/extensions', extra);`;
  const impl = 'router.get(manifest.route, ...routePolicy({ permission: manifest.capabilities[0], validation: { query: z.strictObject({}) } }), handler);';
  const operation = 'GET /api/v1/admin/extensions/example';
  const mapping = openApiOperations();
  // In a combined tree the real compiled registry has already been checked by the first test.
  for (const key of mapping.keys()) if (key.startsWith('GET /api/v1/admin/extensions/')) mapping.delete(key);
  mapping.set(operation, 'example');
  function load(registry) {
    return file => {
      if (file === 'app.ts') return readFileSync(new URL(file, src), 'utf8')
        .replace(/apiRouter\.use\('\/extensions', extensionRoutes\);/, '') + '\n' + mounting;
      if (file === 'composition/module-registry.ts') return registry;
      if (file === 'composition/inventory-readers.ts') return impl;
      return readFileSync(new URL(file, src), 'utf8');
    };
  }
  const result = survey(load(manifest), mapping).find(row => row.operation === operation);
  assert.equal(result.auth, true);
  assert.deepEqual(result.guards, ['permission:read:products']);
  assert.equal(result.validationMiddleware, true);
  assert.throws(() => survey(load(manifest.replace("'/example'", 'unknown()')), mapping), /Unsupported route path/);
  assert.throws(() => survey(load(manifest.replace("[[row", "[[row, source], [row")), mapping), /Duplicate HTTP operation/);
});

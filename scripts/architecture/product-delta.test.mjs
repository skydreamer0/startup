import test from 'node:test';
import assert from 'node:assert/strict';
import { isProductSource, verifyDelta } from './verify-product-delta.mjs';

const file = 'systems/enterprise-admin/backend/src/modules/crm/pos-customers.ts';
const blob = '100644:' + 'a'.repeat(40);
const group = { issue: 181, owner: 'CRM', effect: 'creates customer', files: { [file]: blob },
  tests: [['backend/customer.test.ts', 'stores scoped customer']] };
const cases = () => "it('stores scoped customer', () => {})";

test('published blob, test case and reviewed deletion agree', () => {
  assert.deepEqual(verifyDelta([group], new Map([[file, blob]]), cases), { files: 1, groups: 1 });
  assert.equal(verifyDelta([{ ...group, files: { [file]: null } }], new Map([[file, null]]), cases).files, 1);
});

test('unrecorded, removed, changed or duplicated sources and missing cases fail', () => {
  for (const actual of [new Map(), new Map([[file, null]]), new Map([[file, '100755:' + 'a'.repeat(40)]]), new Map([[file, '100644:' + 'c'.repeat(40)]]),
    new Map([[file, blob], [file + '.ts', blob]])]) assert.throws(() => verifyDelta([group], actual, cases), /source/);
  assert.throws(() => verifyDelta([group, group], new Map([[file, blob]]), cases), /duplicate/);
  assert.throws(() => verifyDelta([group], new Map([[file, blob]]), () => ''), /Missing named case/);
});

test('new implementation, migrations, SPA entries and package changes enter the source comparison', () => {
  for (const suffix of ['backend/src/a/new.ts', 'backend/prisma/migrations/v2/migration.sql',
    'pos-ui/src/cart.ts', 'admin-ui/public/worker.js', 'packages/contracts/src/order.ts', 'backend/package-lock.json']) {
    assert.equal(isProductSource('systems/enterprise-admin/' + suffix), true, suffix);
  }
  assert.equal(isProductSource('systems/enterprise-admin/backend/src/__tests__/x.ts'), false);
  assert.equal(isProductSource('systems/enterprise-admin/admin-ui/src/cart.test.tsx'), false);
});

test('native driver case names must identify a declared and invoked scenario', () => {
  const native = { ...group, tests: [['systems/enterprise-admin/backend/scripts/member-pos-browser.mjs', 'checkReadback']] };
  const actual = new Map([[file, blob]]);
  const definition = 'async function checkReadback(shop, other) {}';
  assert.throws(() => verifyDelta([native], actual, () => definition), /Missing native driver case/);
  assert.equal(verifyDelta([native], actual, () => definition + '\nawait checkReadback(first, second);').groups, 1);
});

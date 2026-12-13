import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkBoundaries } from './check-boundaries.mjs';

const noExceptions = { publicDependencies: {}, legacyImports: [], inventoryWriters: {} };
function project(t, sources, policy = noExceptions) {
  const directory = mkdtempSync(path.join(tmpdir(), 'ar01-boundaries-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(path.join(directory, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] }, noLib: true, types: [] }, include: ['src/**/*'],
  }));
  for (const [name, contents] of Object.entries(sources)) {
    const file = path.join(directory, 'src', name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, contents);
  }
  return checkBoundaries(directory, policy);
}

test('public dependency and root router registration pass without resolving private services across modules', t => {
  const errors = project(t, {
    'app.ts': "import './modules/sales/sales.routes';",
    'modules/sales/sales.routes.ts': "import { identify } from '@/modules/catalog/public';",
    'modules/catalog/public.ts': "export { identify } from './domain/identity';",
    'modules/catalog/domain/identity.ts': 'export const identify = x => x;',
  }, { ...noExceptions, publicDependencies: { sales: ['catalog'] } });
  assert.deepEqual(errors, []);
});

test('two approved public directions still fail when the module graph contains a cycle', t => {
  const errors = project(t, {
    'modules/sales/public.ts': "export { item } from '../inventory/public';",
    'modules/inventory/public.ts': "export { item } from '../sales/public';",
  }, { ...noExceptions, publicDependencies: { sales: ['inventory'], inventory: ['sales'] } });
  assert.ok(errors.some(error => error.includes('module cycle:')));
});

test('absolute aliases, deep re-exports, import types, dynamic import and require cannot bypass public.ts', t => {
  const errors = project(t, {
    'modules/sales/service.ts': [
      "export * from '@/modules/catalog/private';",
      "type Item = import('../catalog/private').Item;",
      "const item = import('@/modules/catalog/private');",
      "const other = require('../catalog/private');",
      "const unknown = import(moduleName);",
      "import '@/modules/catalog/public';",
    ].join('\n'),
    'modules/catalog/private.ts': 'export type Item = string;',
    'modules/catalog/public.ts': 'export {};',
  });
  assert.equal(errors.filter(error => error.includes('deep import')).length, 4);
  assert.ok(errors.some(error => error.includes('module target must be a literal')));
  assert.ok(errors.some(error => error.includes('undeclared module direction')));
});

test('domain dependencies reject Prisma types, Express, HTTP calls and local adapters including kernel detours', t => {
  const errors = project(t, {
    'modules/inventory/domain/balance.ts': [
      "import type { Prisma } from '@prisma/client';", "import type { Request } from 'express';",
      "import '../../sales/public';", "import '../../../lib/database';", 'globalThis.fetch(url);',
      "import './amount';", "import { z } from 'zod';",
    ].join('\n'),
    'modules/inventory/domain/amount.ts': "export { Money } from '../../../kernel/money';",
    'kernel/money.ts': "export { Money } from '../lib/database';",
    'lib/database.ts': 'export type Money = number;',
    'modules/sales/public.ts': 'export {};',
  });
  for (const message of ['domain dependency @prisma/client', 'domain dependency express', 'domain performs HTTP fetch',
    'domain depends on implementation modules/sales/public.ts', 'kernel/money.ts:1 domain depends on implementation lib/database.ts']) {
    assert.ok(errors.some(error => error.includes(message)), message);
  }
  assert.ok(!errors.some(error => error.includes('zod') || error.includes('amount.ts:1')));
});

test('deep exception accepts only its named legacy import and must shrink once retired', t => {
  const policy = { ...noExceptions, legacyImports: [{
    from: 'modules/roles/service.ts', to: 'modules/users/service.ts', names: ['ServiceError'],
    owner: 'access', retire: '#184: shared error type',
  }] };
  const other = { 'modules/users/service.ts': 'export const ServiceError = 0; export const internal = 1;' };
  const caller = 'modules/roles/service.ts';
  assert.deepEqual(project(t, { ...other, [caller]: "import { ServiceError as Err } from '../users/service';" }, policy), []);
  assert.ok(project(t, { ...other, [caller]: "import { ServiceError, internal } from '../users/service';" }, policy)
    .some(error => error.includes('deep import')));
  assert.ok(project(t, other, policy).some(error => error.includes('obsolete deep-import exception')));
});

test('direct, bracket and aliased inventory writes require the declared source, delegate, action and count', t => {
  const caller = 'modules/sales/sale.ts';
  const permitted = { ...noExceptions, inventoryWriters: { [caller]: { 'product.updateMany': 1 } } };
  const original = 'declare const tx: any; tx.product.updateMany({});';
  assert.deepEqual(project(t, { [caller]: original }, permitted), []);
  const errors = project(t, {
    [caller]: original + "\ntx['product']['updateMany']({}); const lots = tx.productBatch; lots.delete({});",
    'modules/reader/report.ts': 'declare const db: any; const { inventoryTransaction: moves } = db; moves.create({});',
  }, permitted);
  for (const action of ['product.updateMany', 'productBatch.delete', 'inventoryTransaction.create']) {
    assert.ok(errors.some(error => error.includes('unreviewed inventory write ' + action)), action);
  }
  assert.ok(project(t, { [caller]: 'export {};' }, permitted).some(error => error.includes('reduce obsolete inventory writer')));
});

test('bounded raw SQL checks permit existing read locks and detect stock mutations', t => {
  const errors = project(t, { 'modules/inventory/query.ts': [
    'declare const tx: any;',
    'tx.$queryRaw`SELECT id FROM products FOR UPDATE`;',
    'tx.$queryRaw`UPDATE "products" SET stock_quantity = 1`;',
    'tx.$executeRawUnsafe(someSql);',
    'tx.$executeRaw`DELETE FROM public."inventory_transactions"`;',
  ].join('\n') });
  assert.equal(errors.length, 3);
  assert.equal(errors.filter(error => error.includes('raw SQL writes inventory')).length, 2);
});

test('new stock entries, balances and cost layers require an authorized writer', t => {
  const mutations = project(t, { 'modules/sales/change.ts': [
    'tx.stockEntry.createMany({});', 'tx.stockBalance.updateMany({});', 'tx.receiptCostLayer.create({});',
    'tx.$executeRaw`UPDATE stock_balances SET quantity = 1`;',
  ].join('\n') });
  assert.equal(mutations.filter(error => error.includes('unreviewed inventory write')).length, 3);
  assert.equal(mutations.filter(error => error.includes('raw SQL writes inventory')).length, 1);
});

test('reservations and revisions stay behind the reviewed inventory command', t => {
  const errors = project(t, { 'modules/reports/read.ts': [
    'tx.stockReservation.createMany({});', 'tx.stockReservationEvent.create({});',
    'tx.$executeRaw`DELETE FROM stock_reservation_events`;',
    'tx.$queryRaw`INSERT INTO public.stock_reservations DEFAULT VALUES`;',
  ].join('\n') });
  assert.equal(errors.filter(error => error.includes('unreviewed inventory write')).length, 2);
  assert.equal(errors.filter(error => error.includes('raw SQL writes inventory')).length, 2);
});

test('foundation and module imports cannot hide a back edge through the root', t => {
  const errors = project(t, {
    'modules/sales/public.ts': "import '../../application/flow';",
    'application/flow.ts': "import '../modules/sales/public';",
    'lib/bridge.ts': "import '../modules/sales/public'; import '../application/flow';",
  });
  assert.equal(errors.filter(error => error.includes('lower layer depends on composition root')).length, 2);
  assert.ok(errors.some(error => error.includes('only a composition root')));
});

test('a public entry cannot automatically expose future private exports', t => {
  const errors = project(t, {
    'modules/catalog/public.ts': "export * from './internal'; export * as all from './internal';",
    'modules/catalog/internal.ts': 'export const stock = 1;',
  });
  assert.equal(errors.filter(error => error.includes('public entry must export named contracts')).length, 2);
});

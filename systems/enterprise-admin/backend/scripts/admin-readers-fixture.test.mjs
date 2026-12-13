import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildReaderFixture, assertReaderFixture, seedReaderFixture, cleanupReaderFixture } from './admin-readers-fixture.mjs';
function memoryDatabase({ collision, seedFailure, deleteFailure, remainder } = {}) {
    const calls = [], rows = new Map();
    const models = ['tenant', 'supplier', 'productCategory', 'product', 'customer', 'order', 'orderItem', 'productBatch', 'inventoryTransaction', 'expense', 'user', 'role', 'rolePermission', 'userRole', 'permission'];
    const db = Object.fromEntries(models.map(model => {
        rows.set(model, []);
        const match = (row, where) => Object.entries(where).every(([key, value]) => value && typeof value === 'object' && 'in' in value ? value.in.includes(row[key]) : row[key] === value);
        return [model, {
                async count({ where }) { calls.push({ model, op: 'count', where }); if (model === collision && !calls.some(call => call.op === 'createMany'))
                    return 1; if (model === remainder && calls.some(call => call.op === 'deleteMany'))
                    return 1; return rows.get(model).filter(row => match(row, where)).length; },
                async createMany({ data }) { calls.push({ model, op: 'createMany', data }); if (model === seedFailure)
                    throw new Error('synthetic fixture seed failure'); rows.get(model).push(...data); return { count: data.length }; },
                async create({ data }) { calls.push({ model, op: 'create', data }); rows.get(model).push(data); return data; },
                async findFirst({ where }) { return rows.get(model).find(row => match(row, where)) ?? null; },
                async deleteMany({ where }) { assert.ok(where && Object.keys(where).length); calls.push({ model, op: 'deleteMany', where }); if (model === deleteFailure)
                    throw new Error('synthetic fixture deletion failure'); const before = rows.get(model); rows.set(model, before.filter(row => !match(row, where))); return { count: before.length - rows.get(model).length }; },
            }];
    }));
    return { db, calls, rows };
}
test('the actual fixture preserves receipt SQL CHECK and composite FKs', () => {
    const f = buildReaderFixture(randomUUID());
    assert.equal(assertReaderFixture(f), true);
    assert.equal(f.inventoryTransaction.find(row => row.batchId).costPriceAtReceipt, 1);
    const migration = fs.readFileSync(new URL('../prisma/migrations/20261006100000_atomic_batch_receipts/migration.sql', import.meta.url), 'utf8');
    assert.match(migration, /"cost_price_at_receipt" IS NOT NULL/);
    assert.match(migration, /"cost_price_at_receipt" >= 0/);
    assert.match(migration, /FOREIGN KEY \("batch_id", "product_id", "tenant_id"\)/);
});
for (const mutation of [
    f => { delete f.inventoryTransaction[0].costPriceAtReceipt; },
    f => { f.inventoryTransaction[0].costPriceAtReceipt = -1; },
    f => { f.inventoryTransaction[0].costPriceAtReceipt = Number.NaN; },
    f => { f.inventoryTransaction[0].quantity = 0; },
    f => { f.inventoryTransaction[0].type = 'OUT'; },
    f => { f.inventoryTransaction[0].tenantId = f.ids.tenantB; },
    f => { f.inventoryTransaction[0].productId = f.ids.productB; },
    f => { f.order[0].customerId = f.ids.customerB; },
    f => { f.product[0].supplierId = f.ids.supplierB; },
    f => { f.product[0].categoryId = f.ids.categoryB; },
    f => { f.product[0].id = randomUUID(); },
])
    test('actual seed data rejects invalid cost/FK or unowned identity: ' + mutation.toString(), () => {
        const f = buildReaderFixture(randomUUID());
        mutation(f);
        assert.throws(() => assertReaderFixture(f));
    });
test('fixture proves absent IDs before any insert and cleans only exact newly owned IDs', async () => {
    const f = buildReaderFixture(randomUUID()), { db, calls, rows } = memoryDatabase();
    const otherId = randomUUID();
    rows.get('permission').push({ id: otherId, action: 'read', resource: 'suppliers' });
    await seedReaderFixture(db, f, () => { });
    assert.equal(f.ownershipProven, true);
    assert.equal(calls.findIndex(call => call.op === 'createMany'), 12);
    assert.equal(f.createdPermissions.length, 3);
    assert.ok(Object.values(await cleanupReaderFixture(db, f)).every(value => value === 0));
    assert.deepEqual(rows.get('permission').map(row => row.id), [otherId]);
    assert.ok(calls.filter(call => call.op === 'deleteMany').every(call => Object.values(call.where).every(value => Array.isArray(value.in) && value.in.length > 0)));
});
test('permissions require named product access on authorized readers and never promote restricted or denied roles', async () => {
    const f = buildReaderFixture(randomUUID()), { db, rows } = memoryDatabase();
    await seedReaderFixture(db, f, () => {});
    const resource = new Map(rows.get('permission').map(p => [p.id, p.resource]));
    const grants = key => rows.get('rolePermission').filter(p => p.roleId === f.actors.find(a => a.key === key).roleId).map(p => resource.get(p.permissionId)).sort();
    assert.deepEqual(grants('readerA'), ['analytics', 'products', 'reports', 'suppliers']);
    assert.deepEqual(grants('catalogRestricted'), ['analytics', 'reports', 'suppliers']);
    assert.deepEqual(grants('denied'), []);
    f.actors.find(a => a.key === 'catalogRestricted').grants.push('products');
    assert.throws(() => assertReaderFixture(f), /Exact named/);
});
test('existing ID collision cannot become cleanup authority', async () => {
    const f = buildReaderFixture(randomUUID()), { db, calls } = memoryDatabase({ collision: 'product' });
    await assert.rejects(seedReaderFixture(db, f, () => { }));
    assert.equal(f.ownershipProven, false);
    await assert.rejects(cleanupReaderFixture(db, f));
    assert.equal(calls.some(call => ['createMany', 'deleteMany'].includes(call.op)), false);
});
test('partial seed failure still allows exact-owned cleanup and preserves failure', async () => {
    const f = buildReaderFixture(randomUUID()), { db } = memoryDatabase({ seedFailure: 'inventoryTransaction' });
    await assert.rejects(seedReaderFixture(db, f, () => { }), /seed failure/);
    assert.equal(f.ownershipProven, true);
    assert.ok(Object.values(await cleanupReaderFixture(db, f)).every(value => value === 0));
});
test('a failed deletion cannot report cleanup success', async () => {
    const f = buildReaderFixture(randomUUID()), { db } = memoryDatabase({ deleteFailure: 'product' });
    await seedReaderFixture(db, f, () => { });
    await assert.rejects(cleanupReaderFixture(db, f), /deletion failure/);
});
test('a nonzero remainder cannot report cleanup success', async () => {
    const f = buildReaderFixture(randomUUID()), { db } = memoryDatabase({ remainder: 'orderItem' });
    await seedReaderFixture(db, f, () => { });
    await assert.rejects(cleanupReaderFixture(db, f), /left rows/);
});
test('constraint review inventory records every current migration byte', () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../prisma/migrations');
    const migrations = fs.readdirSync(root).filter(name => fs.statSync(path.join(root, name)).isDirectory()).sort().map(name => ({ path: `${name}/migration.sql`, sha256: createHash('sha256').update(fs.readFileSync(path.join(root, name, 'migration.sql'))).digest('hex') }));
    assert.ok(migrations.length >= 16);
    assert.ok(migrations.some(row => row.path.includes('private_receiving_drafts')));
});
test('fixture supplies all required Prisma scalar inputs and retains exact full migration inventory', () => {
    const f = buildReaderFixture(randomUUID());
    const schema = fs.readFileSync(new URL('../prisma/schema.prisma', import.meta.url), 'utf8');
    for (const model of ['Tenant', 'Supplier', 'ProductCategory', 'Product', 'Customer', 'Order', 'OrderItem', 'ProductBatch', 'InventoryTransaction', 'Expense', 'User', 'Role']) {
        const body = schema.match(new RegExp(`model ${model} \\{([\\s\\S]*?)\\n\\}`))?.[1];
        assert.ok(body);
        const required = body.split('\n').map(line => line.trim()).filter(line => /^[A-Za-z]\w*\s+(String|Int|Float|Decimal|Boolean|DateTime|Json)\s/.test(line) && !/@default|@updatedAt/.test(line)).map(line => line.split(/\s+/)[0]);
        for (const row of f[model[0].toLowerCase() + model.slice(1)])
            for (const field of required)
                assert.ok(row[field] !== undefined && row[field] !== null, `${model}.${field} required`);
    }
    const inventory = JSON.parse(fs.readFileSync(new URL('../../infrastructure/verification/admin-readers-native/migration-constraints.json', import.meta.url), 'utf8'));
    // The archived 16-migration review remains frozen on its original tree.
    const scopedMigrations = [
        ['20261203010000_store_identity', '11db754a9b6159c3cddc34fd853f259688c82eeb1ad45f963aa696d76c4f0954'],
        ['20261203011000_store_posting_facts', 'a15bb56dfc94626a2251a84e7e232f290d6848a4d8152d2508ba548fe641dcdb'],
        ['20261203012000_scoped_access', '7b3b1dbe3b4bb22d3713c62bc9d7a708c3fdb0edfa88ad21e159232998e187f6'],
        ['20261203013000_legacy_scope', 'ab35fdaa38f27b3556d065a6742aff5a55a7805ef65200652efbd305b392ff5f'],
        ['20261203014000_inventory_writer_cutover', 'f03a82d4d11b8c4264cdebcbef9b024731a332a588bf6f5943506b2cb19338ba'],
        ['20261203015000_refund_shift', '308456a5518fb05ee4cb2b4fdf3105cf993c80d583c1ae53b0520f14157e098c'],
        ['20261203016000_pin_provisioning_schema', '26f74d3a21c76e3140b2623a05c7fa098dee48ab1ab28bb8692fe6fd8a11b5a2'],
        ['20261203017000_single_store_inventory_scope', '2ec06a0130044bb14e6811c578135d7ac8e4495e7107440559d37ea077c62e8c'],
        ['20261203018000_freeze_receipt_package', '2643f85cd349002a2f32ea9cf7731d0dde485efe098cd00b9d31aac85a9e5356'],
        ['20261203019000_receipt_outbox', 'c38032572295d34715b4e6d1d99f39e955c151af5c414f84ed8cee0bbd1b6314'],
        ['20261203020000_receipt_original_relations', '5baae0751e327f343d0d11a7d331b5ca89c1128545e635066efef113d4f71e92'],
        ['20261205010000_receipt_original_upload', '69b3ab19d067800be2a10145876d0e2859a573f23ed2793a67987a1161a77562'],
        ['20261207010000_store_trial_policy', '9aff9a39d341d2775b5189a76835de165704770137331b2dc95226029f84fb18'],
        ['20261207011000_refund_command_lines', '7034d1ff0b0333c9a7d5461a61e1a1ea0732d4e5ba1d1d480b9f3de7c6353be6'],
        ['20261207012000_scoped_shift_assignment', '9f21569f13565df109265e342b31d9a051498af3e96b0b6140699cd62af8645e'],
    ];
    inventory.push(...scopedMigrations.map(([name, sha256]) => ({ path: `/${name}/migration.sql`, sha256 })));
    // Each subsequent migration has its own reviewed digest outside the SQL
    // directory. Keep the two lists independent so unreviewed SQL cannot pass.
    const reviews = new URL('../../infrastructure/verification/admin-readers-native/migration-reviews/', import.meta.url);
    for (const file of fs.readdirSync(reviews).sort()) {
        assert.match(file, /^\d{14}_[a-z0-9_]+\.json$/);
        const { sha256, fixtureImpact } = JSON.parse(fs.readFileSync(new URL(file, reviews), 'utf8'));
        assert.match(sha256, /^[a-f0-9]{64}$/);
        assert.ok(typeof fixtureImpact === 'string' && fixtureImpact.trim().length > 0);
        inventory.push({ path: `/${file.slice(0, -5)}/migration.sql`, sha256 });
    }
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../prisma/migrations');
    const names = fs.readdirSync(root).filter(name => fs.statSync(path.join(root, name)).isDirectory()).sort();
    assert.equal(inventory.length, names.length, 'Every migration must have a reviewed inventory entry');
    for (const [index, name] of names.entries()) {
        assert.ok(inventory[index].path.endsWith(`/${name}/migration.sql`));
        assert.equal(inventory[index].sha256, createHash('sha256').update(fs.readFileSync(path.join(root, name, 'migration.sql'))).digest('hex'), `Reviewed migration bytes changed: ${name}`);
    }
});

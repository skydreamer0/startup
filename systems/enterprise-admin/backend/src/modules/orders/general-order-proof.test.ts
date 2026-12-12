import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { expect, it, vi } from 'vitest';
import type { CommandTransaction } from '../../platform/commands/unit-of-work';
import { confirmGeneralOrder, recordGeneralOrder } from './general-order-proof';
import type { GeneralOrderIntent } from './general-order.generated';

const store = { tenantId: 't', storeId: 's' };
const scope = { ...store, actorId: 'actor' };
const result = { id: 'o', totalAmount: '1', lineCount: 2, status: 'pending', paymentStatus: 'unpaid' };
const customerId = 'synthetic-customer';
const address = '  合成收件處 "A"  ';
const origin = { commandId: 'c', expectedRevision: 0, payloadHash: 'a'.repeat(64) };
const unknown = { statusCode: 503, errorCode: 'COMMAND_UNKNOWN' };

// Independent wire vectors built from the original transaction. A changed
// fixture row must not also change the expected historical proof.
function proof(version: 1 | 2 | 3, delivery: string | null = address, who = customerId, hash = origin.payloadHash) {
    const rows = [['A','PA',3,'0.1001'],['B','PB',1,'0.6997']];
    const entries = [
        '["A","PA","A","L1",-2]', '["A","PA","A",null,-1]', '["B","PB","B","L2",-1]',
    ];
    const input = [version, 't', 's', 'actor', 'c', 'o', ...(version === 3 ? [hash] : []),
        ...(version === 1 ? [] : [who, delivery]), rows, entries];
    return JSON.stringify({ version, lineDigest: createHash('sha256').update(JSON.stringify(input)).digest('hex') });
}

function intent(delivery: string | null = address): GeneralOrderIntent {
    return { customerId, ...(delivery === null ? {} : { shippingAddress: delivery }), items: [
        { productId: 'PB', quantity: 1, expectedUnitPrice: '0.6997' },
        { productId: 'PA', quantity: 3, expectedUnitPrice: '0.1001' },
    ] };
}

function fixture(version: 1 | 2 | 3 = 3, shippingAddress: string | null = address) {
    const items = ['A', 'B'].map((id, i) => ({
        ...store, id, productId: 'P' + id, quantity: i ? 1 : 3, unitPrice: new Prisma.Decimal(i ? '0.6997' : '0.1001'),
        batchAllocations: [{ ...store, batchId: id, movementId: 'M' + id, quantity: i ? 1 : 3 }],
    }));
    const movements = items.map(line => ({
        type: 'OUT', referenceId: 'o', sourceRevision: '1',
        id: 'M' + line.id, sourceId: line.id, commandId: 'c', actorId: scope.actorId,
        productId: line.productId, quantity: line.quantity,
    })).reverse();
    const entries = ['A', 'A', 'B'].map((id, i) => ({
        stockLocationId: i ? 'L' + i : null,
        movementId: 'M' + id, productId: 'P' + id, batchId: id, disposition: 'RELEASED', delta: i === 1 ? -2 : -1,
    }));
    const order = { id: 'o', customerId, shippingAddress, totalAmount: new Prisma.Decimal(1), items };
    const audit = [{ newValue: proof(version, shippingAddress) }];
    const tx = {
        auditLog: { findMany: vi.fn().mockResolvedValue(audit), create: vi.fn() },
        order: { findFirst: vi.fn().mockResolvedValue(order) },
        inventoryTransaction: { findMany: vi.fn().mockResolvedValue(movements) },
        stockEntry: { findMany: vi.fn().mockResolvedValue(entries) },
    };
    const db = tx as unknown as CommandTransaction;
    const write = () => recordGeneralOrder(db, scope, 'c', { ...order, items: [...items].reverse() },
        items.map(line => ({ id: line.id, productId: line.productId,
            entries: entries.filter(e => e.movementId === 'M' + line.id).reverse(),
        })), origin.payloadHash);
    return { call: (payload?: GeneralOrderIntent, source = origin) =>
        confirmGeneralOrder('c', payload)(db, scope, result, result.id, source),
        write, tx, order, items, entries, movements, audit };
}

it('binds the original order and command to the exact outbound amounts across locations', async () => {
    const f = fixture();
    await expect(f.call()).resolves.toBeUndefined();
    expect(f.tx.order.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ ...store, id: result.id, orderNumber: null, shiftId: null }),
    }));
    expect(f.tx.inventoryTransaction.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { ...store, sourceType: 'SALE', OR: [{ referenceId: 'o' }, { sourceId: { in: ['A', 'B'] } }] },
    }));
    const selection = f.tx.order.findFirst.mock.calls[0][0].select;
    expect(Object.keys(selection).sort()).toEqual(['customerId', 'items', 'shippingAddress', 'totalAmount']);
    expect(selection).toMatchObject({ customerId: true, shippingAddress: true });
    expect(JSON.stringify(selection)).not.toMatch(/"customer"|contact|phone|email|costPrice|retailPrice/i);
});

it.each([address, null, '', ' ', 'null'])('writes only a scoped v3 digest and checks the exact delivery (%#)', async value => {
    const f = fixture(3, value);
    await f.write();
    const writes = f.tx.auditLog.create.mock.calls;
    expect(writes).toHaveLength(1);
    expect(writes[0][0].data).toEqual({ ...store, userId: scope.actorId, commandId: 'c',
        action: 'GENERAL_ORDER_CREATE', resourceType: 'Order', resourceId: 'o',
        reason: '一般訂單建立與出庫', newValue: proof(3, value) });
    expect(JSON.stringify(writes)).not.toMatch(/customerId|shippingAddress|synthetic-customer|合成收件處/);
    await expect(f.call()).resolves.toBeUndefined();
    await expect(f.call(intent(value))).resolves.toBeUndefined();
    await expect(f.call(intent(value === '' ? null : ''))).rejects.toMatchObject(unknown);
    f.order.shippingAddress = value === '' ? null : '';
    await expect(f.call()).rejects.toMatchObject(unknown);
    expect(writes).toHaveLength(1);
});

it('requires the original input on v2 and never accepts an unlinked restoration on GET', async () => {
    const f = fixture(2);
    await expect(f.call()).rejects.toMatchObject(unknown);
    await expect(f.call(intent())).resolves.toBeUndefined();
    f.order.shippingAddress = '另一份資料';
    f.audit[0].newValue = proof(2, f.order.shippingAddress);
    await expect(f.call()).rejects.toMatchObject(unknown);
    await expect(f.call(intent())).rejects.toMatchObject(unknown);
    expect(f.tx.auditLog.create).not.toHaveBeenCalled();
});

it('a consistent alternative order and audit cannot borrow the original command', async () => {
    const f = fixture();
    f.order.shippingAddress = address.trim();
    f.audit[0].newValue = proof(3, f.order.shippingAddress, customerId, 'b'.repeat(64));
    await expect(f.call()).rejects.toMatchObject(unknown);
    await expect(f.call(intent())).rejects.toMatchObject(unknown);
    for (const patch of [{ commandId: 'x' }, { expectedRevision: 1 }, { payloadHash: 'x' }]) {
        await expect(fixture().call(undefined, { ...origin, ...patch })).rejects.toMatchObject(unknown);
    }
    expect(f.tx.auditLog.create).not.toHaveBeenCalled();
});

it('leaves an earlier v1 audit unresolved on GET and accepts only a matching supplied POST intent without backfill', async () => {
    const f = fixture(1);
    await expect(f.call()).rejects.toMatchObject(unknown);
    await expect(f.call(intent())).resolves.toBeUndefined();
    f.order.customerId = 'another';
    await expect(f.call(intent())).rejects.toMatchObject(unknown);
    f.order.customerId = customerId;
    f.order.shippingAddress = address.trim();
    await expect(f.call(intent())).rejects.toMatchObject(unknown);
    f.order.shippingAddress = address;
    f.entries[0].stockLocationId = 'L1';
    await expect(f.call(intent())).rejects.toMatchObject(unknown);
    expect(f.audit).toEqual([{ newValue: proof(1) }]);
    expect(f.tx.auditLog.create).not.toHaveBeenCalled();
});

it('never equates a missing delivery address with an empty one for a legacy replay', async () => {
    for (const value of [null, '']) {
        const f = fixture(1, value);
        await expect(f.call()).rejects.toMatchObject(unknown);
        await expect(f.call(intent(value))).resolves.toBeUndefined();
        await expect(f.call(intent(value === '' ? null : ''))).rejects.toMatchObject(unknown);
        expect(f.tx.auditLog.create).not.toHaveBeenCalled();
    }
});

it('matches repeated product lines and decimal padding without collapsing equal aggregate quantities', async () => {
    const f = fixture();
    for (const item of f.items) {
        item.productId = 'PA';
        item.unitPrice = new Prisma.Decimal('0.25');
    }
    for (const movement of f.movements) movement.productId = 'PA';
    for (const entry of f.entries) entry.productId = 'PA';
    await f.write();
    f.audit[0].newValue = f.tx.auditLog.create.mock.calls[0][0].data.newValue;
    const payload = intent();
    payload.items = [{ productId: 'PA', quantity: 1, expectedUnitPrice: '0.25' },
        { productId: 'PA', quantity: 3, expectedUnitPrice: '0.2500' }];
    await expect(f.call(payload)).resolves.toBeUndefined();
    payload.items[0].quantity = payload.items[1].quantity = 2;
    await expect(f.call(payload)).rejects.toMatchObject(unknown);
    expect(f.tx.auditLog.create).toHaveBeenCalledTimes(1);
});

it('requires a matching POST payload even if an unrelated restored order has a self-consistent v2 digest', async () => {
    const f = fixture();
    f.order.customerId = 'other';
    f.audit[0].newValue = proof(2, address, 'other');
    await expect(f.call(intent())).rejects.toMatchObject(unknown);
    f.order.customerId = customerId;
    f.order.shippingAddress = address.trim();
    f.audit[0].newValue = proof(2, address.trim());
    await expect(f.call(intent())).rejects.toMatchObject(unknown);
    expect(f.tx.auditLog.create).not.toHaveBeenCalled();
});

it.each([1,2,3] as const)('checks each submitted product, quantity and price with proof v%i', async version => {
    const f = fixture(version);
    for (const patch of [
        { productId: 'PA' }, { quantity: 2 }, { expectedUnitPrice: '0.6996' },
    ]) {
        const p = intent();
        Object.assign(p.items[0], patch);
        await expect(f.call(p)).rejects.toMatchObject(unknown);
    }
    const repeated = intent();
    repeated.items[0] = { ...repeated.items[1] };
    await expect(f.call(repeated)).rejects.toMatchObject(unknown);
    await expect(f.call({ ...intent(), items: [intent().items[0]] })).rejects.toMatchObject(unknown);
    expect(f.tx.auditLog.create).not.toHaveBeenCalled();
});

const mismatches: Record<string, (f: ReturnType<typeof fixture>) => void> = {
    'unrelated customer': f => { f.order.customerId = 'alternate'; },
    'missing delivery address': f => { f.order.shippingAddress = null; },
    'changed address whitespace': f => { f.order.shippingAddress = address.trim(); },
    'unavailable address column': f => { Reflect.deleteProperty(f.order, 'shippingAddress'); },
    'version label changed without a new digest': f => { f.audit[0].newValue = proof(1).replace('"version":1', '"version":2'); },
    'unknown evidence version': f => { f.audit[0].newValue = proof(3).replace('"version":3', '"version":4'); },
    'different original command digest': f => { f.audit[0].newValue = proof(3, address, customerId, 'b'.repeat(64)); },
    'missing audit': f => { f.audit.length = 0; },
    'duplicate audit': f => { f.audit.push(f.audit[0]); },
    'counterbalancing prices with unchanged total': f => {
        f.items[0].unitPrice = new Prisma.Decimal('0.1002');
        f.items[1].unitPrice = new Prisma.Decimal('0.6994');
    },
    'wrong total': f => { f.order.totalAmount = new Prisma.Decimal('1.0001'); },
    'wrong original item price': f => { f.items[0].unitPrice = new Prisma.Decimal('0.1000'); },
    'wrong store': f => { f.items[0].storeId = 'other'; },
    'wrong actor': f => { f.movements[0].actorId = 'other'; },
    'wrong key': f => { f.movements[0].commandId = 'other'; },
    'wrong item': f => { f.movements[0].sourceId = 'A'; },
    'same line debited under a second reference': f => {
        f.movements.push({ ...f.movements[0], id: 'extra', referenceId: 'other' });
    },
    'wrong movement type': f => { f.movements[0].type = 'IN'; },
    'wrong movement revision': f => { f.movements[0].sourceRevision = '2'; },
    'wrong movement reference': f => { f.movements[0].referenceId = 'other'; },
    'missing movement': f => { f.movements.pop(); },
    'missing location': f => { f.entries.shift(); },
    'different locations under the same batch': f => { f.entries[0].stockLocationId = 'L1'; },
    'compensating changes to location quantities': f => { f.entries[0].delta = -2; f.entries[1].delta = -1; },
    'split from a single debit at the same location': f => { f.entries[1].delta = -1; f.entries.push({ ...f.entries[1] }); },
    'wrong batch': f => { f.entries[1].batchId = 'B'; },
    'wrong disposition': f => { f.entries[0].disposition = 'QUARANTINE'; },
    'missing allocation': f => { f.items[0].batchAllocations.length = 0; },
    'crossed allocation': f => { f.items[1].batchAllocations[0].movementId = 'MA'; },
    'wrong quantity': f => { f.items[0].batchAllocations[0].quantity = 2; },
    'extra stock entry': f => { f.entries.push({ ...f.entries[0], batchId: 'extra' }); },
};
it.each(Object.keys(mismatches))('withholds the receipt on a partial restore (%s)', async label => {
    const f = fixture();
    mismatches[label](f);
    await expect(f.call()).rejects.toMatchObject(unknown);
    await expect(f.call(intent())).rejects.toMatchObject(unknown);
    expect(f.tx.auditLog.create).not.toHaveBeenCalled();
});

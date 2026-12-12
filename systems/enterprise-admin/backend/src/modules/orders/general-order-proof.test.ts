import { Prisma } from '@prisma/client';
import { expect, it, vi } from 'vitest';
import type { CommandTransaction } from '../../platform/commands/unit-of-work';
import { confirmGeneralOrder, originalLineEvidence } from './general-order-proof';

const store = { tenantId: 't', storeId: 's' };
const scope = { ...store, actorId: 'actor' };
const result = { id: 'o', totalAmount: '1', lineCount: 2, status: 'pending', paymentStatus: 'unpaid' };
const check = confirmGeneralOrder('c');

function fixture() {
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
    const order = { totalAmount: new Prisma.Decimal(1), items };
    const debits = entries.map(e => ({ ...e, lineId: e.movementId.slice(1) })).reverse();
    const audit = [{ newValue: originalLineEvidence(scope, 'c', 'o', [...items].reverse(), debits) }];
    const tx = {
        auditLog: { findMany: vi.fn().mockResolvedValue(audit) },
        order: { findFirst: vi.fn().mockResolvedValue(order) },
        inventoryTransaction: { findMany: vi.fn().mockResolvedValue(movements) },
        stockEntry: { findMany: vi.fn().mockResolvedValue(entries) },
    };
    return { call: () => check(tx as unknown as CommandTransaction, scope, result, result.id),
        tx, order, items, entries, movements, audit };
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
    expect(JSON.stringify(f.tx.order.findFirst.mock.calls)).not.toMatch(/address|customer|contact|costPrice|retailPrice/i);
});

const mismatches: Record<string, (f: ReturnType<typeof fixture>) => void> = {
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
    await expect(f.call()).rejects.toMatchObject({ statusCode: 503, errorCode: 'COMMAND_UNKNOWN' });
});

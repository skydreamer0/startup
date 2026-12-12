import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { CommandResultAssertion, CommandScope, CommandTransaction } from '../../platform/commands/unit-of-work';
import { AppError } from '../../lib/errors';
import { generalOrderKind, generalOrderReceipt } from './general-order.generated';

type PostedLine = { id: string; productId: string; quantity: number; unitPrice: Prisma.Decimal };

type Outbound = { batchId: string; stockLocationId: string | null; delta: number };
type PostedDebit = Outbound & { lineId: string; productId: string };

function auditKey(scope: CommandScope, commandId: string, orderId: string) {
    return { tenantId: scope.tenantId, storeId: scope.storeId, userId: scope.actorId, commandId,
        action: generalOrderKind, resourceType: 'Order', resourceId: orderId };
}

// A versioned digest of the posted numeric rows is separate from the request
// hash. Decimal padding and PG result order cannot change it. It contains
// neither address nor contact details. No sale or payment is derived from it.
export function originalLineEvidence(scope: CommandScope, commandId: string, orderId: string,
    items: PostedLine[], debits: PostedDebit[]) {
    const rows = [...items].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
        .map(item => [item.id, item.productId, item.quantity, item.unitPrice.toFixed(4)]);
    // A batch can span locations. Preserve each debit, including its sign
    // and multiplicity, even if compensating changes leave a lot total intact.
    const entries = debits.map(d => JSON.stringify([d.lineId, d.productId, d.batchId, d.stockLocationId, d.delta])).sort();
    const raw = JSON.stringify([1, scope.tenantId, scope.storeId, scope.actorId, commandId, orderId, rows, entries]);
    const lineDigest = createHash('sha256').update(raw).digest('hex');
    return JSON.stringify({ version: 1, lineDigest });
}

export async function recordGeneralOrder(tx: CommandTransaction, scope: CommandScope, commandId: string,
    order: { id: string; items: PostedLine[] },
    lines: { id: string; productId: string; entries: Outbound[] }[]) {
    const debits = lines.flatMap(line => line.entries.map(entry => ({
        lineId: line.id, productId: line.productId, ...entry,
    })));
    await tx.auditLog.create({ data: {
        ...auditKey(scope, commandId, order.id),
        reason: '一般訂單建立與出庫',
        newValue: originalLineEvidence(scope, commandId, order.id, order.items, debits),
    } });
}

function incomplete(): never {
    throw new AppError(503, '請核對原訂單、出庫與命令紀錄', 'COMMAND_UNKNOWN');
}

// Replays and reads must agree with the original rows, even if the current
// order has progressed from pending. Never select the customer's contact
// details or consult the current catalog price, lot status or stock balance.
export function confirmGeneralOrder(commandId: string): CommandResultAssertion {
    return async (tx, scope, result, orderId) => {
        const receipt = generalOrderReceipt.safeParse(result);
        if (!receipt.success || !orderId || receipt.data.id !== orderId) return incomplete();
        const { actorId, ...store } = scope;
        const order = await tx.order.findFirst({
            where: { ...store, id: orderId, orderNumber: null, shiftId: null, financePolicyVersion: null, discountAmount: 0 },
            select: {
                totalAmount: true,
                items: { select: {
                    tenantId: true, storeId: true, id: true, productId: true, quantity: true, unitPrice: true,
                    batchAllocations: { select: {
                        tenantId: true, storeId: true, batchId: true, quantity: true, movementId: true,
                    } },
                } },
            },
        });
        if (!order || !order.totalAmount.equals(receipt.data.totalAmount)
            || order.items.length !== receipt.data.lineCount) return incomplete();
        const audit = await tx.auditLog.findMany({
            where: auditKey(scope, commandId, orderId), select: { newValue: true }, take: 2,
        });
        if (audit.length !== 1) return incomplete();
        const movements = await tx.inventoryTransaction.findMany({
            // A second debit for the same sale line must not disappear
            // merely because its order reference was lost during restore.
            where: { ...store, sourceType: 'SALE',
                OR: [{ referenceId: orderId }, { sourceId: { in: order.items.map(item => item.id) } }] },
            select: { id: true, sourceId: true, type: true, referenceId: true, sourceRevision: true,
                commandId: true, actorId: true, productId: true, quantity: true },
        });
        if (movements.length !== order.items.length) return incomplete();
        const byLine = new Map(movements.map(m => [m.sourceId, m]));
        const entries = await tx.stockEntry.findMany({
            where: { ...store, movementId: { in: movements.map(m => m.id) } },
            select: { movementId: true, productId: true, batchId: true, stockLocationId: true, disposition: true, delta: true },
        });
        const key = (movementId: string, productId: string, batchId: string) => JSON.stringify([movementId, productId, batchId]);
        const lots = new Map<string, bigint>();
        const byMovement = new Map(movements.map(m => [m.id, m.sourceId]));
        const debits: PostedDebit[] = [];
        for (const entry of entries) {
            const lineId = byMovement.get(entry.movementId);
            if (!lineId || !entry.batchId || entry.disposition !== 'RELEASED' || entry.delta >= 0) return incomplete();
            debits.push({ lineId, productId: entry.productId, batchId: entry.batchId,
                stockLocationId: entry.stockLocationId, delta: entry.delta });
            const k = key(entry.movementId, entry.productId, entry.batchId);
            lots.set(k, (lots.get(k) ?? 0n) - BigInt(entry.delta));
        }
        if (audit[0].newValue !== originalLineEvidence(scope, commandId, orderId, order.items, debits)) return incomplete();
        const outside = (row: typeof store) => row.tenantId !== store.tenantId || row.storeId !== store.storeId;
        let total = 0n;
        for (const line of order.items) {
            const m = byLine.get(line.id);
            if (outside(line) || line.quantity <= 0 || line.unitPrice.isNegative() || !m
                || m.referenceId !== orderId || m.type !== 'OUT' || m.sourceRevision !== '1'
                || m.commandId !== commandId || m.actorId !== actorId
                || m.productId !== line.productId || m.quantity !== line.quantity) return incomplete();
            let allocated = 0n;
            for (const a of line.batchAllocations) {
                const k = key(a.movementId, line.productId, a.batchId);
                if (outside(a) || a.movementId !== m.id || a.quantity <= 0 || lots.get(k) !== BigInt(a.quantity)) return incomplete();
                lots.delete(k);
                allocated += BigInt(a.quantity);
            }
            if (allocated !== BigInt(line.quantity)) return incomplete();
            total += BigInt(line.unitPrice.toFixed(4).replace('.', '')) * allocated;
        }
        if (lots.size || total !== BigInt(receipt.data.totalAmount) * 10000n) return incomplete();
    };
}

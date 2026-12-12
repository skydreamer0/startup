import type { CommandResultAssertion } from '../../platform/commands/unit-of-work';
import { AppError } from '../../lib/errors';
import { generalOrderReceipt } from './general-order.generated';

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
        const movements = await tx.inventoryTransaction.findMany({
            where: { ...store, type: 'OUT', sourceType: 'SALE', referenceId: orderId },
            select: { id: true, sourceId: true, commandId: true, actorId: true, productId: true, quantity: true },
        });
        if (movements.length !== order.items.length) return incomplete();
        const byLine = new Map(movements.map(m => [m.sourceId, m]));
        const entries = await tx.stockEntry.findMany({
            where: { ...store, movementId: { in: movements.map(m => m.id) } },
            select: { movementId: true, productId: true, batchId: true, disposition: true, delta: true },
        });
        const key = (movementId: string, productId: string, batchId: string) => JSON.stringify([movementId, productId, batchId]);
        const lots = new Map<string, bigint>();
        for (const entry of entries) {
            if (!entry.batchId || entry.disposition !== 'RELEASED' || entry.delta >= 0) return incomplete();
            const k = key(entry.movementId, entry.productId, entry.batchId);
            lots.set(k, (lots.get(k) ?? 0n) - BigInt(entry.delta));
        }
        const outside = (row: typeof store) => row.tenantId !== store.tenantId || row.storeId !== store.storeId;
        let total = 0n;
        for (const line of order.items) {
            const m = byLine.get(line.id);
            if (outside(line) || line.quantity <= 0 || line.unitPrice.isNegative() || !m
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

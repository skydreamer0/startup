import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { CommandResultAssertion, CommandScope, CommandTransaction } from '../../platform/commands/unit-of-work';
import { AppError } from '../../lib/errors';
import { generalOrderKind, generalOrderReceipt, type GeneralOrderIntent } from './general-order.generated';

type PostedLine = { id: string; productId: string; quantity: number; unitPrice: Prisma.Decimal };
type Delivery = { customerId: string; shippingAddress: string | null };
type PostedOrder = Delivery & { items: PostedLine[] };

type Outbound = { batchId: string; stockLocationId: string | null; delta: number };
type PostedDebit = Outbound & { lineId: string; productId: string };

function auditKey(scope: CommandScope, commandId: string, orderId: string) {
    return { tenantId: scope.tenantId, storeId: scope.storeId, userId: scope.actorId, commandId,
        action: generalOrderKind, resourceType: 'Order', resourceId: orderId };
}

// The audit version is independent of the v2 HTTP command. v1 bound the
// amounts and physical debits, v2 also bound the delivery. v3 includes the
// original canonical command hash, which preserves line order and exact input.
// Only the final digest enters the audit. No customer details or raw intent.
function originalLineEvidence(scope: CommandScope, commandId: string, orderId: string,
    items: PostedLine[], debits: PostedDebit[], delivery: Delivery | null, payloadHash?: string) {
    const rows = [...items].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
        .map(item => [item.id, item.productId, item.quantity, item.unitPrice.toFixed(4)]);
    // A batch can span locations. Preserve each debit, including its sign
    // and multiplicity, even if compensating changes leave a lot total intact.
    const entries = debits.map(d => JSON.stringify([d.lineId, d.productId, d.batchId, d.stockLocationId, d.delta])).sort();
    const version = payloadHash === undefined ? (delivery === null ? 1 : 2) : 3;
    const raw = JSON.stringify([version, scope.tenantId, scope.storeId, scope.actorId, commandId, orderId,
        ...(payloadHash === undefined ? [] : [payloadHash]),
        ...(delivery === null ? [] : [delivery.customerId, delivery.shippingAddress]), rows, entries]);
    const lineDigest = createHash('sha256').update(raw).digest('hex');
    return JSON.stringify({ version, lineDigest });
}

// The command layer has already checked the hash of the complete submitted
// intent. Compare the actual rows too. SQL row order is not input order, and
// repeated product lines must retain the price and quantity of each occurrence.
function matchesIntent(order: PostedOrder, payload: GeneralOrderIntent) {
    if (order.customerId !== payload.customerId || order.shippingAddress !== (payload.shippingAddress ?? null)
        || order.items.length !== payload.items.length) return false;
    const key = (line: { productId: string; quantity: number }, price: Prisma.Decimal) =>
        JSON.stringify([line.productId, line.quantity, price.toFixed(4)]);
    const posted = order.items.map(item => key(item, item.unitPrice)).sort();
    const requested = payload.items.map(item => key(item, new Prisma.Decimal(item.expectedUnitPrice))).sort();
    return posted.every((line, i) => line === requested[i]);
}

export async function recordGeneralOrder(tx: CommandTransaction, scope: CommandScope, commandId: string,
    order: PostedOrder & { id: string },
    lines: { id: string; productId: string; entries: Outbound[] }[], payloadHash: string) {
    if (!validHash(payloadHash)) return incomplete();
    const debits = lines.flatMap(line => line.entries.map(entry => ({
        lineId: line.id, productId: line.productId, ...entry,
    })));
    await tx.auditLog.create({ data: {
        ...auditKey(scope, commandId, order.id),
        reason: '一般訂單建立與出庫',
        newValue: originalLineEvidence(scope, commandId, order.id, order.items, debits, order, payloadHash),
    } });
}

function validHash(value: unknown): value is string {
    return typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/.test(value);
}

function incomplete(): never {
    throw new AppError(503, '請核對原訂單、收件資料、出庫與命令紀錄', 'COMMAND_UNKNOWN');
}

// Replays and reads must agree with the original rows, even if the current
// order has progressed from pending. Read only the two original order fields
// needed for delivery verification, never the customer's current profile.
export function confirmGeneralOrder(commandId: string, payload?: GeneralOrderIntent): CommandResultAssertion {
    return async (tx, scope, result, orderId, origin) => {
        if (!origin || origin.commandId !== commandId || origin.expectedRevision !== 0 ||
            !validHash(origin.payloadHash)) return incomplete();
        const receipt = generalOrderReceipt.safeParse(result);
        if (!receipt.success || !orderId || receipt.data.id !== orderId) return incomplete();
        const { actorId, ...store } = scope;
        const order = await tx.order.findFirst({
            where: { ...store, id: orderId, orderNumber: null, shiftId: null, financePolicyVersion: null, discountAmount: 0 },
            select: {
                customerId: true, shippingAddress: true, totalAmount: true,
                items: { select: {
                    tenantId: true, storeId: true, id: true, productId: true, quantity: true, unitPrice: true,
                    batchAllocations: { select: {
                        tenantId: true, storeId: true, batchId: true, quantity: true, movementId: true,
                    } },
                } },
            },
        });
        if (!order || !order.customerId || (order.shippingAddress !== null && typeof order.shippingAddress !== 'string')
            || !order.totalAmount.equals(receipt.data.totalAmount) || order.items.length !== receipt.data.lineCount
            || (payload && !matchesIntent(order, payload))) return incomplete();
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
        const evidence = audit[0].newValue;
        if (evidence !== originalLineEvidence(scope, commandId, orderId, order.items, debits, order, origin.payloadHash)) {
            // An old digest cannot link a restored command to its original
            // input. Only an identical, hash-checked POST supplies the exact
            // intent for matchesIntent above. Never rewrite an old receipt.
            if (!payload || (evidence !== originalLineEvidence(scope, commandId, orderId, order.items, debits, order)
                && evidence !== originalLineEvidence(scope, commandId, orderId, order.items, debits, null))) {
                return incomplete();
            }
        }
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

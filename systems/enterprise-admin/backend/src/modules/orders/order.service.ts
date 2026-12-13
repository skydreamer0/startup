import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { AppError } from '../../lib/errors';
import { InventoryPostingService } from '../../lib/inventory-posting';
import type { StockTransaction } from '../../lib/stock-ledger';
import { generalOrderKind, type GeneralOrderCommand } from './general-order.generated';
import { requireTenantId, tenantContext } from '../../lib/tenant.context';
import { assertSaleWindow } from '../../lib/batch-expiry';
import { systemClock } from '../../lib/business-day';
import { requireRequestScope } from '../../platform/access/request-context';
import { effectivePermissions, requireCapability } from '../../platform/access/capabilities';

import { orderWire } from './order-wire';
import { orderCreatedResponse, orderStatusResponse, readSameOrder, verifyPendingOrder, updateOrderBody, type CreateOrderDto } from './order-contract.generated';
export type { CreateOrderDto } from './order-contract.generated';

const orderContact = { select: { tenantId: true, id: true, name: true, phone: true } } as const;

// Both the legacy extension and the scoped command supply these operations
// on their own transaction. Nothing in this function can open or commit one.
type OrderPosting = StockTransaction & {
    customer: {
        findUnique(args: { where: { id: string; tenantId: string }; select: { id: true } }): Promise<{ id: string } | null>;
        updateMany(args: Prisma.CustomerUpdateManyArgs): Promise<Prisma.BatchPayload>;
    };
    order: {
        create(args: { data: Prisma.OrderUncheckedCreateInput; include: { items: true } }):
            Promise<Prisma.OrderGetPayload<{ include: { items: true } }>>;
    };
    interaction: { create(args: { data: Prisma.InteractionUncheckedCreateInput }): Promise<unknown> };
};

export async function postPendingOrder(tx: OrderPosting, input: { legacy: CreateOrderDto } | { command: GeneralOrderCommand }) {
    const command = 'command' in input ? input.command : undefined;
    const data = 'command' in input ? input.command.payload : input.legacy;
    const tenantId = requireTenantId();
    // 1. Validate Customer
    const customer = await tx.customer.findUnique({
        where: { id: data.customerId, tenantId }, select: { id: true }
    });
    if (!customer) throw new AppError(404, 'Customer not found');

    let totalOrderAmount = new Prisma.Decimal(0);
    const orderItemsData = [];
    const { products, lines } = await InventoryPostingService.debitSale(tx, data.items);

    // The aggregate debit holds the product locks. The first read could
    // have preceded a concurrent price edit while waiting for one of them.
    if (command) {
        for (const id of products.keys()) {
            const current = await tx.product.findFirst({ where: { id, tenantId } });
            if (!current) throw new AppError(409, '商品已變更，請重新確認', 'ORDER_PRICE_CHANGED');
            products.set(id, current);
        }
    }

    // 2. Process Items
    for (const [index, item] of data.items.entries()) {
        const product = products.get(item.productId)!;

        const retailPrice = new Prisma.Decimal(product.retailPrice);
        if (command && !retailPrice.equals(command.payload.items[index].expectedUnitPrice)) {
            throw new AppError(409, '售價已變更，請重新確認', 'ORDER_PRICE_CHANGED');
        }
        totalOrderAmount = totalOrderAmount.plus(retailPrice.times(item.quantity));

        orderItemsData.push({
            id: lines[index].id,
            productId: product.id,
            quantity: item.quantity,
            unitPrice: retailPrice
        });
    }

    // This legacy workflow also increments Customer.totalSpent (Int).
    // Never truncate or choose a rounding policy on the operator's behalf.
    if (totalOrderAmount.isNegative() || totalOrderAmount.gte(100_000_000) || !totalOrderAmount.isInteger()) {
        throw new AppError(422, '本筆總額超出一般訂單或顧客累計精度，未建立訂單', 'ORDER_AMOUNT_UNREPRESENTABLE');
    }

    // 3. Create Order
    const order = await tx.order.create({
        data: {
            tenantId,
            customerId: data.customerId,
            totalAmount: totalOrderAmount,
            shippingAddress: data.shippingAddress,
            status: 'pending',
            items: {
                create: orderItemsData
            }
        },
        include: { items: true }
    });

    // Validate before commit so invalid joins or a mismatched write
    // roll back the stock debit, order and aggregate together.
    verifyPendingOrder(orderCreatedResponse.parse(orderWire(order)).data, data);
    // This is the transaction's own unredacted row. The public compatibility
    // reader may legitimately omit an address, the original insert may not.
    const expectedLines = new Map(orderItemsData.map(item => [item.id, item]));
    if (order.shippingAddress !== (data.shippingAddress ?? null) || order.tenantId !== tenantId
        || (command && order.storeId !== command.scope.storeId)
        || order.items.some(line => {
            const expected = expectedLines.get(line.id);
            return !expected || expected.quantity !== line.quantity || expected.productId !== line.productId
                || line.tenantId !== tenantId || line.storeId !== order.storeId
                || !expected.unitPrice.equals(line.unitPrice);
        })) throw new AppError(409, '一般訂單寫入與原意圖不符', 'ORDER_WRITE_MISMATCH');

    // 4. Log the stock debit in the same transaction.
    await InventoryPostingService.recordSale(tx, order.id, lines, 'Order fulfillment', command?.commandId);

    // 5. Update Customer aggregated stats
    // Bound both integer counters in the increment itself: an earlier
    // read cannot account for a concurrent order for this customer.
    const stats = await tx.customer.updateMany({
        where: { tenantId, id: data.customerId,
            totalSpent: { lte: 2_147_483_647 - totalOrderAmount.toNumber() },
            purchaseCount: { lt: 2_147_483_647 },
        },
        data: {
            totalSpent: { increment: totalOrderAmount.toNumber() },
            purchaseCount: { increment: 1 },
            lastPurchaseDate: new Date(),
            lastInteractionDate: new Date()
        }
    });

    if (stats.count !== 1) {
        throw new AppError(422, '無法更新顧客累計，未建立訂單', 'ORDER_AMOUNT_UNREPRESENTABLE');
    }

    // 6. Log Interaction
    await tx.interaction.create({
        data: {
            customerId: data.customerId,
            tenantId,
            type: 'SYSTEM_NOTICE',
            content: `Order created: ${order.id} for $${totalOrderAmount}`,
            interactedAt: new Date()
        }
    });

    return { order, debits: lines, checkWindow: () => assertSaleWindow(lines, systemClock()) };
}

export class OrderService {
    // Compatibility for the existing POST. A transport failure here never
    // authorizes a blind retry or an automatic upgrade to a new command key.
    static async createOrder(data: CreateOrderDto) {
        const scope = tenantContext.getStore()?.actorId ? requireRequestScope() : null;
        return prisma.$transaction(async tx => {
            if (scope) await requireCapability(tx, scope, 'create:orders');
            const { order, checkWindow } = await postPendingOrder(tx, { legacy: data });
            const grants = scope ? await effectivePermissions(tx, scope, 'create:orders') : [];
            checkWindow();
            return !scope || grants.includes('read:crm') ? order : { ...order, shippingAddress: null };
        });
    }

    static async getOrders(filters: { customerId?: string; status?: string }) {
        return await prisma.order.findMany({
            where: {
                customerId: filters.customerId,
                status: filters.status
            },
            include: {
                customer: orderContact,
                _count: { select: { items: true } }
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }]
        });
    }

    static async getOrderById(id: string) {
        const tenantId = requireTenantId();
        const order = await prisma.order.findUnique({
            where: { id },
            include: {
                customer: orderContact,
                items: {
                    include: {
                        product: { select: { tenantId: true, id: true, name: true, sku: true } },
                        batchAllocations: {
                            where: { tenantId },
                            include: { batch: { select: { tenantId: true, storeId: true, productId: true, id: true, batchNumber: true, expiryDate: true } } },
                        },
                    }
                }
            }
        });
        if (!order) throw new AppError(404, 'Order not found');
        return order;
    }

    static async updateStatus(id: string, status: string) {
        // Generic status edits cannot manufacture a refund or change a
        // numbered, paid or versioned sale. No reversal is implied here.
        const input = updateOrderBody.parse({ status });
        const scope = tenantContext.getStore()?.actorId ? requireRequestScope() : null;
        try {
            return await prisma.$transaction(async tx => {
                if (scope) await requireCapability(tx, scope, 'update:orders');
                const saved = await tx.order.update({
                    where: {
                        id, orderNumber: null, shiftId: null, financePolicyVersion: null,
                        paymentStatus: 'unpaid', status: { not: 'refunded' },
                        payments: { none: {} }, checkoutCommands: { none: { kind: { not: generalOrderKind } } },
                    },
                    data: input,
                    include: { customer: orderContact },
                });
                const result = readSameOrder(orderStatusResponse.parse(orderWire(saved)), id);
                if (result.data.status !== input.status) throw new AppError(409, '請核對訂單狀態', 'ORDER_STATUS_CONFLICT');
                const grants = scope ? await effectivePermissions(tx, scope, 'update:orders') : [];
                return grants.includes('read:crm') ? saved : {
                    ...saved, shippingAddress: null, customer: { ...saved.customer, name: null, phone: null },
                };
            });
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
                throw new AppError(409, '請核對一般訂單狀態，銷售與退款需使用原交易流程', 'ORDER_STATUS_CONFLICT');
            }
            throw error;
        }
    }
}

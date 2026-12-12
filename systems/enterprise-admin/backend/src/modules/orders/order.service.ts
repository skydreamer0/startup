import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { AppError } from '../../lib/errors';
import { InventoryPostingService } from '../../lib/inventory-posting';
import { requireTenantId, tenantContext } from '../../lib/tenant.context';
import { assertSaleWindow } from '../../lib/batch-expiry';
import { systemClock } from '../../lib/business-day';
import { requireRequestScope } from '../../platform/access/request-context';
import { effectivePermissions, requireCapability } from '../../platform/access/capabilities';

import { orderWire } from './order-wire';
import { orderCreatedResponse, orderStatusResponse, readSameOrder, verifyPendingOrder, updateOrderBody, type CreateOrderDto } from './order-contract.generated';
export type { CreateOrderDto } from './order-contract.generated';

const orderContact = { select: { tenantId: true, id: true, name: true, phone: true } } as const;

export class OrderService {
    /**
     * Create a new order with automatic stock reduction and transaction log
     */
    static async createOrder(data: CreateOrderDto) {
        const tenantId = requireTenantId();
        const scope = tenantContext.getStore()?.actorId ? requireRequestScope() : null;
        return await prisma.$transaction(async (tx) => {
            if (scope) await requireCapability(tx, scope, 'create:orders');
            // 1. Validate Customer
            const customer = await tx.customer.findUnique({
                where: { id: data.customerId }
            });
            if (!customer) throw new AppError(404, 'Customer not found');

            let totalOrderAmount = new Prisma.Decimal(0);
            const orderItemsData = [];
            const { products, lines } = await InventoryPostingService.debitSale(tx, data.items);

            // 2. Process Items
            for (const [index, item] of data.items.entries()) {
                const product = products.get(item.productId)!;

                const retailPrice = new Prisma.Decimal(product.retailPrice);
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

            // 4. Log the stock debit in the same transaction.
            await InventoryPostingService.recordSale(tx, order.id, lines, 'Order fulfillment');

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

            const grants = scope ? await effectivePermissions(tx, scope, 'create:orders') : [];
            assertSaleWindow(lines, systemClock());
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
                        payments: { none: {} }, checkoutCommands: { none: {} },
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

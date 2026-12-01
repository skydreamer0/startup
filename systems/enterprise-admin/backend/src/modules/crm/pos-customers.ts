import { prisma } from '../../lib/prisma';
import { tenantPersistence } from '../../lib/tenant-persistence';
import { daysBetween } from '../../kernel/elapsed-days';
import { CrmService } from './crm.service';

type PosRfmSegment = 'vip' | 'loyal' | 'new' | 'at_risk';

function classifyCustomer(totalSpent: number, purchaseCount: number, daysSinceLastPurchase: number | null): PosRfmSegment {
  if (daysSinceLastPurchase !== null && daysSinceLastPurchase >= 90) return 'at_risk';
  if (totalSpent >= 10000 || purchaseCount >= 8) return 'vip';
  if (purchaseCount >= 3) return 'loyal';
  return 'new';
}

export async function lookupPosCustomer(q: string, now = new Date()) {
  const tenant = tenantPersistence();
  const query = q.trim();
  if (!query) return null;

  const customer = await prisma.customer.findFirst({
    where: {
      tenantId: tenant.tenantId,
      OR: [
        { phone: { contains: query } },
        { id: query },
      ],
    },
    include: {
      orders: {
        where: tenant.where(),
        orderBy: { createdAt: 'desc' },
        take: 3,
        include: {
          items: {
            include: {
              product: { select: { id: true, name: true, sku: true, retailPrice: true } },
            },
          },
        },
      },
    },
  });
  if (!customer) return null;

  const lastPurchaseDate = customer.lastPurchaseDate ?? customer.orders[0]?.createdAt ?? null;
  const daysSinceLastPurchase = lastPurchaseDate ? daysBetween(lastPurchaseDate, now) : null;
  const totalSpent = Number(customer.totalSpent);
  const rfmSegment = classifyCustomer(totalSpent, customer.purchaseCount, daysSinceLastPurchase);

  const recentPurchases = customer.orders.flatMap((order) =>
    order.items.map((item) => ({
      productId: item.product.id,
      name: item.product.name,
      sku: item.product.sku,
      quantity: item.quantity,
      purchasedAt: order.createdAt.toISOString(),
    })),
  ).slice(0, 5);

  const dueByProduct = new Map<string, {
    productId: string;
    name: string;
    sku: string;
    daysSincePurchase: number;
  }>();

  for (const order of customer.orders) {
    const age = daysBetween(order.createdAt, now);
    if (age < 25) continue;
    for (const item of order.items) {
      if (!dueByProduct.has(item.product.id)) {
        dueByProduct.set(item.product.id, {
          productId: item.product.id,
          name: item.product.name,
          sku: item.product.sku,
          daysSincePurchase: age,
        });
      }
    }
  }

  return {
    id: customer.id,
    name: customer.name,
    phone: customer.phone,
    rfmSegment,
    totalSpent,
    purchaseCount: customer.purchaseCount,
    lastPurchaseDate: lastPurchaseDate?.toISOString() ?? null,
    daysSinceLastPurchase,
    recentPurchases,
    supplementDueItems: Array.from(dueByProduct.values()).slice(0, 3),
  };
}

export async function createPosCustomer(data: { phone: string; name?: string }) {
  const customer = await CrmService.createCustomer({ phone: data.phone, name: data.name });
  return {
    id: customer.id,
    name: customer.name ?? null,
    phone: customer.phone ?? null,
    rfmSegment: 'new' as const,
    totalSpent: 0,
    purchaseCount: 0,
    lastPurchaseDate: null,
    daysSinceLastPurchase: null,
    recentPurchases: [],
    supplementDueItems: [],
  };
}

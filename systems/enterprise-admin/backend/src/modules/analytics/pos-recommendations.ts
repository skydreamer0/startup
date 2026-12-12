import { eligibleStockByProduct } from '../../lib/eligible-stock';
import { prisma } from '../../lib/prisma';
import { requireTenantId } from '../../lib/tenant.context';
import { tenantPersistence } from '../../lib/tenant-persistence';
import { AppError } from '../../lib/errors';
import { daysBetween } from '../../kernel/elapsed-days';
import { ProductAnalyticsService } from './product-analytics.service';

type PosRecommendationReason = 'REPLENISHMENT_DUE' | 'HOT_SELLER';

export async function getCustomerRecommendations(customerId: string, now = new Date()) {
  const tenant = tenantPersistence();

  const customer = await prisma.customer.findFirst({
    where: tenant.where({ id: customerId }),
    select: { id: true },
  });
  if (!customer) throw new AppError(404, 'Customer not found');

  const cutoff = new Date(now);
  cutoff.setDate(cutoff.getDate() - 25);

  const purchasedItems = await prisma.orderItem.findMany({
    where: {
      order: {
        customerId,
        tenantId: tenant.tenantId,
        createdAt: { lte: cutoff },
      },
      product: tenant.where({ stockQuantity: { gt: 0 } }),
    },
    include: {
      order: { select: { createdAt: true } },
      product: { select: { id: true, name: true, sku: true, retailPrice: true, stockQuantity: true } },
    },
    orderBy: { order: { createdAt: 'desc' } },
    take: 50,
  });

  const eligible = await prisma.$transaction(tx =>
    eligibleStockByProduct(tx, [...new Set(purchasedItems.map(item => item.productId))], now));
  const recommendations = new Map<string, {
    productId: string;
    name: string;
    sku: string;
    retailPrice: number;
    stockQuantity: number;
    lastPurchasedAt: string;
    daysSincePurchase: number;
    reason: PosRecommendationReason;
  }>();

  for (const item of purchasedItems) {
    if (recommendations.has(item.productId) || !(eligible.get(item.productId) ?? 0)) continue;
    recommendations.set(item.productId, {
      productId: item.product.id,
      name: item.product.name,
      sku: item.product.sku,
      retailPrice: Number(item.product.retailPrice),
      stockQuantity: item.product.stockQuantity,
      lastPurchasedAt: item.order.createdAt.toISOString(),
      daysSincePurchase: daysBetween(item.order.createdAt, now),
      reason: 'REPLENISHMENT_DUE',
    });
    if (recommendations.size >= 3) break;
  }

  return Array.from(recommendations.values());
}

export async function getHotRecommendations(now = new Date()) {
  const tenant = tenantPersistence();
  const startDate = new Date(now);
  startDate.setDate(startDate.getDate() - 7);

  const soldItems = await prisma.orderItem.findMany({
    where: {
      order: {
        tenantId: tenant.tenantId,
        status: 'completed',
        createdAt: { gte: startDate, lte: now },
      },
      product: tenant.where({ stockQuantity: { gt: 0 } }),
    },
    include: {
      product: { select: { id: true, name: true, sku: true, retailPrice: true, stockQuantity: true } },
    },
    take: 200,
  });

  const eligible = await prisma.$transaction(tx =>
    eligibleStockByProduct(tx, [...new Set(soldItems.map(item => item.productId))], now));
  const byProduct = new Map<string, {
    productId: string;
    name: string;
    sku: string;
    retailPrice: number;
    stockQuantity: number;
    quantitySold: number;
    reason: PosRecommendationReason;
  }>();

  for (const item of soldItems) {
    if (!(eligible.get(item.productId) ?? 0)) continue;
    const existing = byProduct.get(item.productId);
    if (existing) {
      existing.quantitySold += item.quantity;
      continue;
    }
    byProduct.set(item.productId, {
      productId: item.product.id,
      name: item.product.name,
      sku: item.product.sku,
      retailPrice: Number(item.product.retailPrice),
      stockQuantity: item.product.stockQuantity,
      quantitySold: item.quantity,
      reason: 'HOT_SELLER',
    });
  }

  return Array.from(byProduct.values())
    .sort((a, b) => b.quantitySold - a.quantitySold)
    .slice(0, 3);
}

export async function getPosReorderForecast(limit = 20) {
  requireTenantId();
  return ProductAnalyticsService.getReorderForecast(limit);
}

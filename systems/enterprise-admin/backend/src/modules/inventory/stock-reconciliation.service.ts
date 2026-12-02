import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { requireTenantId } from '../../lib/tenant.context';
import { eligibleSaleBatch } from '../../lib/batch-expiry';
import { AppError } from '../../lib/errors';

export function reconciliationPage(value: unknown): number {
    if (value === undefined) return 1;
    if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) throw new AppError(400, 'Invalid reconciliation page');
    const page = Number(value);
    if (!Number.isSafeInteger(page) || page > 1_000_000) throw new AppError(400, 'Invalid reconciliation page');
    return page;
}

function exactInteger(value: number): number {
    if (!Number.isSafeInteger(value)) throw new AppError(422, 'Reconciliation quantity exceeds exact integer range; use the authorized numeric diagnostic');
    return value;
}

// Aggregate all physical states in this tenant before counting or paging.
// A single CTE gives the same predicate to the count and the bounded ID list,
// including when the requested page lies beyond the last matching product.
async function differencePage(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, tenantId: string, offset: number, limit: number) {
    const [result] = await tx.$queryRaw<Array<{ total: bigint; ids: string[] }>>`
        WITH differences AS (
            SELECT p.id, p.name
            FROM products p
            LEFT JOIN product_batches b ON b.product_id = p.id AND b.tenant_id = p.tenant_id
            WHERE p.tenant_id = ${tenantId}
            GROUP BY p.id
            HAVING p.stock_quantity <> COALESCE(SUM(b.quantity), 0)
        )
        SELECT COUNT(*) AS total,
               ARRAY(SELECT id FROM differences ORDER BY name, id LIMIT ${limit} OFFSET ${offset}) AS ids
        FROM differences
    `;
    return { total: exactInteger(Number(result.total)), ids: result.ids };
}

/** Diagnostic snapshot only. Never repairs projections or invents opening lots.
 * All quantities use the existing base stock unit. No reservation model exists;
 * eligible released quantity must not be labelled available-to-promise.
 */
export class StockReconciliationService {
    static async list(rawPage: unknown, now = new Date(), rawDifferenceOnly?: unknown) {
        if (rawDifferenceOnly !== undefined && rawDifferenceOnly !== 'true' && rawDifferenceOnly !== 'false') {
            throw new AppError(400, 'Invalid reconciliation differenceOnly');
        }
        const page = reconciliationPage(rawPage);
        const tenantId = requireTenantId();
        const limit = 50;
        const saleEligibility = eligibleSaleBatch(now);
        const cutoff = saleEligibility.expiryDate.gte;
        return prisma.$transaction(async (tx) => {
            const offset = (page - 1) * limit;
            const differences = rawDifferenceOnly === 'true' ? await differencePage(tx, tenantId, offset, limit) : undefined;
            const total = differences?.total ?? await tx.product.count({ where: { tenantId } });
            const products = await tx.product.findMany({
                where: differences ? { tenantId, id: { in: differences.ids } } : { tenantId },
                skip: differences ? 0 : offset, take: limit,
                orderBy: [{ name: 'asc' }, { id: 'asc' }],
                select: { id: true, sku: true, name: true, stockQuantity: true, stockUnitLabel: true },
            });
            const where = { tenantId, productId: { in: products.map(p => p.id) } };
            const groups = await tx.productBatch.groupBy({
                by: ['productId', 'status'], where,
                _sum: { quantity: true }, _count: { _all: true },
            });
            const eligible = await tx.productBatch.groupBy({
                by: ['productId'], where: { ...where, ...saleEligibility },
                _sum: { quantity: true },
            });
            const expired = await tx.productBatch.groupBy({
                by: ['productId'], where: { ...where, expiryDate: { lt: cutoff } }, _sum: { quantity: true },
            });
            const negative = await tx.productBatch.groupBy({
                by: ['productId'], where: { ...where, quantity: { lt: 0 } }, _count: { _all: true },
            });
            const untraced = await tx.inventoryTransaction.groupBy({
                by: ['productId'], where: { ...where, type: 'IN', batchId: null }, _count: { _all: true },
            });
            // Prisma Int aggregates are JavaScript numbers. Fail closed rather
            // than publishing rounded quantities; the existing administrative
            // SQL diagnostic retains arbitrary-size numeric strings.
            exactInteger(total);
            for (const row of [...groups, ...eligible, ...expired]) exactInteger(row._sum.quantity ?? 0);
            for (const row of [...groups, ...negative, ...untraced]) exactInteger(row._count._all);
            return {
                total, page, limit, observedAt: now.toISOString(), expiryCutoff: cutoff.toISOString(),
                data: products.map(product => {
                    const rows = groups.filter(row => row.productId === product.id);
                    const physicalBatchQuantity = rows.reduce((sum, row) => exactInteger(sum + (row._sum.quantity ?? 0)), 0);
                    const batchCount = rows.reduce((sum, row) => exactInteger(sum + row._count._all), 0);
                    return {
                        ...product, physicalBatchQuantity, batchCount,
                        difference: exactInteger(product.stockQuantity - physicalBatchQuantity),
                        releasedQuantity: rows.find(row => row.status === 'RELEASED')?._sum.quantity ?? 0,
                        quarantineQuantity: rows.find(row => row.status === 'QUARANTINE')?._sum.quantity ?? 0,
                        blockedQuantity: rows.find(row => row.status === 'BLOCKED')?._sum.quantity ?? 0,
                        expiredQuantity: expired.find(row => row.productId === product.id)?._sum.quantity ?? 0,
                        eligibleReleasedQuantity: eligible.find(row => row.productId === product.id)?._sum.quantity ?? 0,
                        negativeBatchCount: negative.find(row => row.productId === product.id)?._count._all ?? 0,
                        untracedReceiptCount: untraced.find(row => row.productId === product.id)?._count._all ?? 0,
                        reservedQuantity: null,
                        availableQuantity: null,
                        historyComplete: null,
                    };
                }),
            };
        }, { isolationLevel: 'RepeatableRead' });
    }
}

import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { requireTenantId } from '../../lib/tenant.context';
import { applyPostingScope } from '../../lib/stock-scope';
import { saleExpiryCutoff } from '../../lib/batch-expiry';
import { AppError } from '../../lib/errors';

import { pageParameter, differenceParameter, reconciliationPageLimit } from './stock-reconciliation.generated';

export function reconciliationPage(value: unknown): number {
    const parsed = pageParameter.safeParse(value);
    if (!parsed.success) throw new AppError(400, 'Invalid reconciliation page');
    return Number(parsed.data);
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
 * V1 reports gross eligible units, not ATP. Never infer a missing balance from
 * the physical lot projection; historical quantities may be unclassified.
 */
export class StockReconciliationService {
    static async list(rawPage: unknown, now = new Date(), rawDifferenceOnly?: unknown) {
        const filter = differenceParameter.safeParse(rawDifferenceOnly);
        if (!filter.success) {
            throw new AppError(400, 'Invalid reconciliation differenceOnly');
        }
        const page = reconciliationPage(rawPage);
        const tenantId = requireTenantId();
        const limit = reconciliationPageLimit;
        const cutoff = saleExpiryCutoff(now);
        return prisma.$transaction(async (tx) => {
            const { storeId } = await applyPostingScope(tx);
            // The database remembers the first secondary store, even after archival.
            // Reading the tenant flag and the selected primary store needs no RLS exemption.
            const [coverage] = await tx.$queryRaw<{complete: boolean}[]>`
                SELECT NOT t.has_secondary_stock_scope AND EXISTS (
                    SELECT 1 FROM stores s WHERE s.id=t.id AND s.tenant_id=t.id
                ) AS complete FROM tenants t WHERE t.id=${tenantId}`;
            if (storeId !== tenantId || !coverage?.complete) {
                throw new AppError(409, 'V1 總庫存與可見門店範圍無法核對；請改用本店商品庫存重播', 'RECONCILIATION_SCOPE_UNKNOWN');
            }
            const offset = (page - 1) * limit;
            const differences = filter.data === 'true' ? await differencePage(tx, tenantId, offset, limit) : undefined;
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
            // Whole-lot status is a gate, not the disposition of every unit.
            // E.g. a released lot can contain separately quarantined returns.
            const quantities = !products.length ? [] : await tx.$queryRaw<{
                product_id: string; status: string; units: bigint; eligible: bigint;
            }[]>`
                WITH scoped AS (
                    SELECT s.product_id, s.quantity, b.expiry_date,
                      CASE WHEN s.disposition = 'BLOCKED' OR b.status = 'BLOCKED' THEN 'BLOCKED'
                           WHEN s.disposition = 'RELEASED' AND b.status = 'RELEASED' THEN 'RELEASED'
                           ELSE 'QUARANTINE' END AS status
                    FROM stock_balances s LEFT JOIN product_batches b
                      ON (s.batch_id,s.product_id,s.tenant_id,s.store_id)=(b.id,b.product_id,b.tenant_id,b.store_id)
                    WHERE s.tenant_id=${tenantId} AND s.store_id=${storeId}
                      AND s.product_id IN (${Prisma.join(products.map(p => p.id))})
                )
                SELECT product_id, status, SUM(quantity) AS units,
                    COALESCE(SUM(quantity) FILTER (WHERE status='RELEASED' AND expiry_date >= (${cutoff}::timestamptz AT TIME ZONE 'UTC')),0) AS eligible
                FROM scoped GROUP BY product_id,status
            `;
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
            for (const row of [...groups, ...expired]) exactInteger(row._sum.quantity ?? 0);
            for (const row of [...groups, ...negative, ...untraced]) exactInteger(row._count._all);
            return {
                total, page, limit, observedAt: now.toISOString(), expiryCutoff: cutoff.toISOString(),
                data: products.map(product => {
                    const rows = groups.filter(row => row.productId === product.id);
                    const physicalBatchQuantity = rows.reduce((sum, row) => exactInteger(sum + (row._sum.quantity ?? 0)), 0);
                    const batchCount = rows.reduce((sum, row) => exactInteger(sum + row._count._all), 0);
                    const states = quantities.filter(row => row.product_id === product.id);
                    const amount = (state: string) => exactInteger(Number(states.find(row => row.status === state)?.units ?? 0));
                    return {
                        ...product, physicalBatchQuantity, batchCount,
                        difference: exactInteger(product.stockQuantity - physicalBatchQuantity),
                        releasedQuantity: amount('RELEASED'),
                        quarantineQuantity: amount('QUARANTINE'),
                        blockedQuantity: amount('BLOCKED'),
                        expiredQuantity: expired.find(row => row.productId === product.id)?._sum.quantity ?? 0,
                        eligibleReleasedQuantity: exactInteger(Number(states.find(row => row.status === 'RELEASED')?.eligible ?? 0)),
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

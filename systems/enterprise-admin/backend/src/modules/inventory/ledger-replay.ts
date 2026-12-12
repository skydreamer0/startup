import { readStockLedgerReplay } from './stock-ledger-replay.generated';
import { AppError } from '../../lib/errors';
import { requireRequestScope } from '../../platform/access/request-context';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import { requireCapability } from '../../platform/access/capabilities';

/** Rebuild the physical projection in a single query snapshot. This diagnostic
 * preserves both the stored and rebuilt values when a projection differs.
 * Reserve claims are separate from physical entries. */
export function replayProduct(productId: string) {
  const scope = requireRequestScope();
  return withScopedTransaction(scope, async tx => {
    await requireCapability(tx, scope, 'read:products');
    const product = await tx.product.findFirst({ where: { id: productId, tenantId: scope.tenantId }, select: { id: true } });
    if (!product) throw new AppError(404, '找不到商品');
    const rows = await tx.$queryRaw<{ stockLocationId: string | null; batchId: string | null;
      disposition: string; rebuilt: string; stored: string; difference: string }[]>`
      WITH amounts AS (
        SELECT stock_location_id, batch_id, disposition, delta::bigint AS delta, 0::bigint AS stored
        FROM stock_entries WHERE tenant_id=${scope.tenantId} AND store_id=${scope.storeId} AND product_id=${productId}
        UNION ALL
        SELECT stock_location_id, batch_id, disposition, 0, quantity FROM stock_balances
        WHERE tenant_id=${scope.tenantId} AND store_id=${scope.storeId} AND product_id=${productId}
      )
      SELECT stock_location_id AS "stockLocationId", batch_id AS "batchId", disposition,
        SUM(delta)::text AS rebuilt, SUM(stored)::text AS stored, (SUM(stored)-SUM(delta))::text AS difference
      FROM amounts GROUP BY stock_location_id, batch_id, disposition
      ORDER BY stock_location_id NULLS LAST, batch_id NULLS LAST, disposition`;
    return readStockLedgerReplay({ success: true, data: {
      productId, matches: rows.every(row => row.difference === '0'), rows,
    } }, productId);
  });
}

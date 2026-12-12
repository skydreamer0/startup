import { Prisma } from '@prisma/client';
import { AppError } from './errors';
import { applyPostingScope } from './stock-scope';
import { saleExpiryCutoff } from './batch-expiry';

// Lookup for planning only. The stock_10_location trigger also checks and
// locks the actual location at posting time, including for older writers.
function activeLocations() {
  return Prisma.sql`SELECT l.id,l.tenant_id,l.store_id FROM stock_locations l
    JOIN stores st ON (st.tenant_id,st.id)=(l.tenant_id,l.store_id)
    WHERE l.archived_at IS NULL AND st.archived_at IS NULL`;
}

export async function activeLocationIds(tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  scope: { tenantId: string; storeId: string }, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT loc.id FROM (${activeLocations()}) loc
    WHERE loc.tenant_id=${scope.tenantId} AND loc.store_id=${scope.storeId} AND loc.id IN (${Prisma.join(ids)})`;
  return new Set(rows.map(row => row.id));
}

// Fixed aliases s (stock_balances) and b (product_batches); used by both POS and the
// read-only workbench. Never pass a client-provided SQL fragment or recompute on the client.
export function releasedAtCutoff(cutoff: Date) {
  return Prisma.sql`s.disposition = 'RELEASED' AND b.status = 'RELEASED'
    AND ((s.stock_location_id IS NULL AND EXISTS (
      SELECT FROM stores st WHERE (st.tenant_id,st.id)=(s.tenant_id,s.store_id) AND st.archived_at IS NULL))
      OR EXISTS (SELECT FROM (${activeLocations()}) loc
        WHERE (loc.id,loc.tenant_id,loc.store_id)=(s.stock_location_id,s.tenant_id,s.store_id)))
    AND isfinite(b.expiry_date) AND b.expiry_date >= (${cutoff}::timestamptz AT TIME ZONE 'UTC')`;
}

/** Net of reservations in the actor's store, after whole-lot eligibility. */
export async function eligibleStockByProduct(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, productIds: string[], at = new Date()) {
  if (!productIds.length) return new Map<string, number>();
  const { tenantId, storeId } = await applyPostingScope(tx);
  const rows = await tx.$queryRaw<{ product_id: string; units: bigint }[]>`
    SELECT s.product_id, SUM(s.quantity - s.reserved) AS units
    FROM stock_balances s
    JOIN product_batches b ON (b.id,b.product_id,b.store_id,b.tenant_id) = (s.batch_id,s.product_id,s.store_id,s.tenant_id)
    WHERE s.tenant_id = ${tenantId} AND s.store_id = ${storeId} AND s.product_id IN (${Prisma.join(productIds)})
      AND ${releasedAtCutoff(saleExpiryCutoff(at))}
    GROUP BY s.product_id`;
  return new Map(rows.map(row => {
    const units = Number(row.units);
    if (!Number.isSafeInteger(units)) throw new AppError(422, '批次合計超出可顯示的數量範圍');
    return [row.product_id, units];
  }));
}

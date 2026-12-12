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

/** Independently replay signed reservation deltas. Preserve untraceable legacy
 * occupancy as a difference; never synthesize a customer or silently release it. */
export function replayReservations(productId: string) {
  const scope = requireRequestScope();
  return withScopedTransaction(scope, async tx => {
    await requireCapability(tx, scope, 'read:products');
    if (!await tx.product.findFirst({ where: { id: productId, tenantId: scope.tenantId } })) {
      throw new AppError(404, '找不到商品');
    }
    const rows = await tx.$queryRaw<{
      balanceId: string; batchId: string | null; stockLocationId: string | null;
      stored: string; rebuilt: string; difference: string; trailMatches: boolean;
    }[]>`
      WITH commands AS (
        -- Load only reservation receipts referring to this store's product.
        -- Include orphaned acknowledgements even when the stock delta was zero.
        SELECT r.balance_id, r.id, c.command_id, c.actor_id, c.expected_revision,
          c.result, c.payload_version, c.result_version, c.order_id
        FROM checkout_commands c JOIN stock_reservations r
          ON (c.tenant_id,c.store_id,c.result->>'reservationId')=(r.tenant_id,r.store_id,r.id)
        WHERE r.tenant_id=${scope.tenantId} AND r.store_id=${scope.storeId} AND r.product_id=${productId}
          AND c.kind='STOCK_RESERVATION' AND c.status='SUCCEEDED'
      ), missing AS (
        SELECT DISTINCT c.balance_id FROM commands c
        WHERE NOT EXISTS (
          SELECT FROM stock_reservation_events e
          WHERE e.tenant_id=${scope.tenantId} AND e.store_id=${scope.storeId} AND e.reservation_id=c.id
            AND e.action<>'FULFILL' AND e.command_id=c.command_id AND e.actor_id=c.actor_id
        )
      ), trail AS (
        SELECT r.balance_id, r.id, r.quantity, e.revision, e.remaining, e.delivered, e.action, e.units, e.expires_at,
          lag(e.remaining) OVER history AS prior_remaining,
          lag(e.expires_at) OVER history AS prior_expiry,
          row_number() OVER history AS seq,
          sum(CASE WHEN e.action='RESERVE' THEN e.units ELSE -e.units END) OVER history AS rebuilt,
          sum(CASE WHEN e.action='FULFILL' THEN e.units ELSE 0 END) OVER history AS shipped,
          (e.action='FULFILL' OR EXISTS (
            SELECT FROM commands c WHERE c.id=r.id AND c.command_id=e.command_id AND c.actor_id=e.actor_id
              AND c.expected_revision=e.revision-1 AND c.payload_version=2 AND c.result_version=2
              AND c.order_id IS NULL AND c.result=jsonb_build_object(
                'reservationId',r.id,'revision',e.revision,'action',e.action,'units',e.units,
                'remaining',e.remaining,'delivered',e.delivered,'orderId',e.order_id,
                'expiresAt',to_char(e.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
          )) AS confirmed,
          CASE WHEN e.action='ACK' THEN EXISTS (
            SELECT FROM stock_reservation_events f
            WHERE (f.tenant_id,f.store_id,f.reservation_id,f.order_id)=(r.tenant_id,r.store_id,r.id,e.order_id)
              AND f.action='FULFILL' AND f.revision<e.revision)
          WHEN e.action='FULFILL' THEN EXISTS (
            SELECT FROM sale_batch_allocations a
            JOIN orders o ON o.tenant_id=a.tenant_id AND o.store_id=a.store_id AND o.id=a.order_id
            JOIN inventory_transactions m ON (m.id,m.tenant_id,m.store_id)=(a.movement_id,a.tenant_id,a.store_id)
            JOIN stock_entries s ON (s.movement_id,s.tenant_id,s.store_id)=(m.id,m.tenant_id,m.store_id)
            WHERE (a.tenant_id,a.store_id,a.order_id,a.product_id,a.batch_id)=
              (r.tenant_id,r.store_id,e.order_id,r.product_id,r.batch_id)
              AND a.quantity=e.units AND o.customer_id=r.customer_id
              AND m.type='OUT' AND m.command_id=e.command_id AND m.source_id=a.order_item_id
              AND s.product_id=r.product_id AND s.batch_id=r.batch_id AND s.stock_location_id=r.stock_location_id
              AND s.disposition='RELEASED' AND s.delta=-e.units)
          ELSE true END AS linked
        FROM stock_reservations r LEFT JOIN stock_reservation_events e
          ON (e.tenant_id,e.store_id,e.reservation_id)=(r.tenant_id,r.store_id,r.id)
        WHERE r.tenant_id=${scope.tenantId} AND r.store_id=${scope.storeId} AND r.product_id=${productId}
        WINDOW history AS (PARTITION BY r.id ORDER BY e.revision ROWS UNBOUNDED PRECEDING)
      ), held AS (
        SELECT balance_id, sum(CASE WHEN action='RESERVE' THEN units ELSE -units END) AS calculated,
          bool_and((revision IS NOT NULL AND revision=seq
            AND CASE WHEN revision=1 THEN action='RESERVE' AND units=quantity
              ELSE action<>'RESERVE' AND (action='ACK' OR prior_remaining>0)
                AND CASE WHEN action='RENEW' THEN expires_at>prior_expiry ELSE expires_at=prior_expiry END END
            AND remaining=rebuilt AND delivered=shipped AND rebuilt+shipped<=quantity AND linked AND confirmed) IS TRUE) AS intact
        FROM trail GROUP BY balance_id
      )
      SELECT b.id AS "balanceId", b.batch_id AS "batchId", b.stock_location_id AS "stockLocationId",
        b.reserved::text AS stored, coalesce(h.calculated,0)::text AS rebuilt,
        (b.reserved-coalesce(h.calculated,0))::text AS difference, (coalesce(h.intact,true) AND m.balance_id IS NULL) AS "trailMatches"
      FROM stock_balances b LEFT JOIN held h ON h.balance_id=b.id
      LEFT JOIN missing m ON m.balance_id=b.id
      WHERE b.tenant_id=${scope.tenantId} AND b.store_id=${scope.storeId} AND b.product_id=${productId}
        AND (h.balance_id IS NOT NULL OR b.reserved<>0)
      ORDER BY b.id`;
    await requireCapability(tx, scope, 'read:products');
    return { productId, matches: rows.every(row => row.difference === '0' && row.trailMatches), rows };
  });
}

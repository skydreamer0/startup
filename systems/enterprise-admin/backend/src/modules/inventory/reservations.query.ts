import { Prisma } from '@prisma/client';
import { requireRequestScope } from '../../platform/access/request-context';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import { activePolicy } from '../store-policy/public';
import { testFinanceEnabled } from '../../lib/test-finance-policy';
import { currentAccess, requireCapability } from '../../platform/access/capabilities';
import { releasedAtCutoff } from '../../lib/eligible-stock';
import { saleExpiryCutoff } from '../../lib/batch-expiry';
import type { ReservationFilter } from './reservations.schema';

type Summary = {
  reservationId: string; productId: string; sku: string; name: string; unitPrice: string;
  stockUnitLabel: string | null; batchExpiryDate: Date;
  customerId: string; batchId: string; batchNumber: string; stockLocationId: string; locationCode: string;
  quantity: number; revision: number; remaining: number; delivered: number; expiresAt: Date; due: boolean; stockEligible: boolean;
};

// One snapshot. Product labels and retail price are for selection only. The
// posting transaction rechecks identity, location, eligibility, amount and expiry.
export function listReservations(filter: ReservationFilter, tokenPermissions: readonly string[]) {
  const scope = requireRequestScope();
  const { tenantId, storeId } = scope;
  return withScopedTransaction(scope, async tx => {
    await requireCapability(tx, scope, 'read:products');
    await requireCapability(tx, scope, 'read:orders');
    const access = await currentAccess(tx, scope);
    const granted = (p: string) => access.permissions.includes(p) && tokenPermissions.includes(p);
    const [gate] = await tx.$queryRaw<{ active: boolean; at: Date }[]>`
      SELECT EXISTS (SELECT FROM inventory_writer_cutover WHERE generation=2) AS active,
        date_trunc('milliseconds', statement_timestamp()) AS at`;
    const at = gate.at;
    const canUpdate = gate.active && granted('update:orders');
    const policy = {
      canCreate: gate.active && granted('create:orders'),
      canUpdate,
      canFulfill: canUpdate && granted('manage:pos') && (testFinanceEnabled() || !!await activePolicy(tx, scope)),
    };
    const rows = await tx.$queryRaw<Summary[]>`
      SELECT r.id AS "reservationId", r.product_id AS "productId", p.sku, p.name, p.retail_price::text AS "unitPrice",
        p.stock_unit_label AS "stockUnitLabel", b.expiry_date AS "batchExpiryDate",
        r.customer_id AS "customerId", r.batch_id AS "batchId", b.batch_number AS "batchNumber",
        r.stock_location_id AS "stockLocationId", l.code AS "locationCode",
        r.quantity, last.revision, last.remaining, last.delivered, last.expires_at AS "expiresAt",
        last.remaining>0 AND last.expires_at<=${at} AS due,
        last.remaining>0 AND last.expires_at>${at} AND EXISTS (
          SELECT FROM stock_balances s
          WHERE (s.id,s.tenant_id,s.store_id,s.product_id,s.batch_id,s.stock_location_id)=
            (r.balance_id,r.tenant_id,r.store_id,r.product_id,r.batch_id,r.stock_location_id)
            AND s.reserved>=last.remaining AND s.quantity>=s.reserved
            AND ${releasedAtCutoff(saleExpiryCutoff(at))}
        ) AS "stockEligible"
      FROM stock_reservations r
      JOIN products p ON (p.tenant_id,p.id)=(r.tenant_id,r.product_id)
      JOIN product_batches b ON (b.tenant_id,b.store_id,b.product_id,b.id)=(r.tenant_id,r.store_id,r.product_id,r.batch_id)
      JOIN stock_locations l ON (l.tenant_id,l.store_id,l.id)=(r.tenant_id,r.store_id,r.stock_location_id)
      CROSS JOIN LATERAL (
        SELECT revision, remaining, delivered, expires_at FROM stock_reservation_events e
        WHERE (e.tenant_id,e.store_id,e.reservation_id)=(r.tenant_id,r.store_id,r.id)
        ORDER BY revision DESC LIMIT 1
      ) last
      WHERE r.tenant_id=${tenantId} AND r.store_id=${storeId}
        ${filter.productId ? Prisma.sql`AND r.product_id=${filter.productId}` : Prisma.empty}
        ${filter.after ? Prisma.sql`AND r.id>${filter.after}` : Prisma.empty}
        ${filter.state !== 'all' ? Prisma.sql`AND last.remaining>0` : Prisma.empty}
        ${filter.state === 'due' ? Prisma.sql`AND last.expires_at<=${at}` : Prisma.empty}
      ORDER BY r.id LIMIT 26`;
    return { availabilityVersion: 2, observedAt: at.toISOString(),
      filter: { productId: filter.productId ?? null, state: filter.state, after: filter.after ?? null },
      scope, policy, items: rows.slice(0, 25), after: rows.length > 25 ? rows[24].reservationId : null };
  }, 'RepeatableRead');
}

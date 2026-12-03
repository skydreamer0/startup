import type { Prisma } from '@prisma/client';
import { AppError } from '../../../lib/errors';
import { multiplyExactDecimals } from '../../../kernel/common/exact-decimal.generated';
import type { RequestScope } from '../../../platform/access/request-context';

/**
 * Transaction-side read, not an identifier lookup or a stock writer. Call after
 * choosing a reviewed revision. The V1 unit label becomes immutable after review.
 * Write the returned facts on the line in this SAME transaction; historical
 * readback reads the saved line. Do not reconvert an old order with today's row.
 */
export async function resolvePackagePostingSnapshot(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>, scope: RequestScope,
  selected: Readonly<{ productId: string; packageRevisionId: string; packageCount: number }>,
) {
  const { productId, packageRevisionId, packageCount } = selected;
  if (![productId, packageRevisionId].every(v => typeof v === 'string' && v.trim().length > 0)
    || !Number.isSafeInteger(packageCount) || packageCount < 1 || packageCount > 2147483647) {
    throw new AppError(422, '無效的商品、包裝版本或包數');
  }
  // First acquire the source locks; this statement may wait beyond validUntil.
  // Historical lookup does not use a live revision or the current catalog.
  const [row] = await tx.$queryRaw<{units: number; unit: string}[]>`
    SELECT r.units_per_package AS units, p.stock_unit_label AS unit
    FROM product_package_revisions r
    JOIN product_packages k ON (k.id,k.tenant_id)=(r.package_id,r.tenant_id)
    JOIN products p ON (p.id,p.tenant_id)=(k.product_id,k.tenant_id)
    WHERE r.id=${packageRevisionId} AND r.tenant_id=${scope.tenantId} AND p.id=${productId}
      AND pharmacy_active_scope(r.tenant_id,${scope.storeId})
      AND current_setting('pharmacy.actor',true)=${scope.actorId}
      AND r.retired_at IS NULL
      AND r.units_per_package>0 AND length(btrim(p.stock_unit_label))>0
    FOR SHARE OF r,p`;
  if (!row) throw new AppError(409, '包裝版本已失效、與商品不符或換算不明', 'PACKAGE_REVISION_UNAVAILABLE');
  // A NEW statement after the lock wait defines the authorization instant.
  // Both bounds use that one database instant, not the transaction start.
  const [window] = await tx.$queryRaw<{effective: boolean}[]>`
    SELECT r.valid_from <= (statement_timestamp() AT TIME ZONE 'UTC')
      AND (r.valid_until IS NULL OR r.valid_until > (statement_timestamp() AT TIME ZONE 'UTC')) AS effective
    FROM product_package_revisions r WHERE r.id=${packageRevisionId} AND r.tenant_id=${scope.tenantId}`;
  if (!window?.effective) throw new AppError(409, '包裝版本不在有效期間', 'PACKAGE_REVISION_UNAVAILABLE');
  const total = BigInt(multiplyExactDecimals(String(packageCount), String(row.units)));
  if (total > 2147483647n) throw new AppError(422, '換算數量超出現有整數庫存範圍');
  return { packageRevisionId, packageCount, unitsPerPackage: row.units,
    stockUnitAtSale: row.unit, quantity: Number(total) } as const;
}

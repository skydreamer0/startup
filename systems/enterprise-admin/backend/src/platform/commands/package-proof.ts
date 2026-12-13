import { createHash } from 'node:crypto';
import type { RequestScope } from '../access/request-context';

export type PackageProofLine = {
  id: string; productId: string; quantity: number; discountRate: number;
  packageRevisionId?: string | null; packageCount?: number | null;
  unitsPerPackage?: number | null; stockUnitAtSale?: string | null;
  netAmount?: string | { toFixed(): string } | null;
};

// This serialization belongs to the original v2 posting. POS, recovery and
// historical reports must use exactly the same row ordering and decimal text.
export function packageProof(lines: readonly PackageProofLine[], scope: RequestScope, commandId: string, orderId: string) {
  const rows = lines.map(line => JSON.stringify([
    line.id, line.productId, line.quantity, line.discountRate, line.packageRevisionId ?? null,
    line.packageCount ?? null, line.unitsPerPackage ?? null, line.stockUnitAtSale ?? null,
    typeof line.netAmount === 'string' ? line.netAmount : line.netAmount?.toFixed() ?? null,
  ])).sort();
  const raw = JSON.stringify([1, scope.tenantId, scope.storeId, scope.actorId, commandId, orderId, rows]);
  return JSON.stringify({ version: 1, packageDigest: createHash('sha256').update(raw).digest('hex') });
}

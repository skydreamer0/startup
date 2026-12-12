import { createHash } from 'node:crypto';
import type { prisma } from '../../lib/prisma';
import type { RequestScope } from '../../platform/access/request-context';
import type { CheckoutDto } from './pos.schema';

type Line = {
  id: string; productId: string; quantity: number; discountRate: number;
  packageRevisionId?: string | null; packageCount?: number | null;
  unitsPerPackage?: number | null; stockUnitAtSale?: string | null;
  netAmount?: string | { toFixed(): string } | null;
};
type Audit = Pick<typeof prisma, 'auditLog'>;

function packageProof(lines: readonly Line[], scope: RequestScope, commandId: string, orderId: string) {
  const rows = lines.map(line => JSON.stringify([
    line.id, line.productId, line.quantity, line.discountRate, line.packageRevisionId ?? null,
    line.packageCount ?? null, line.unitsPerPackage ?? null, line.stockUnitAtSale ?? null,
    typeof line.netAmount === 'string' ? line.netAmount : line.netAmount?.toFixed() ?? null,
  ])).sort();
  const raw = JSON.stringify([1, scope.tenantId, scope.storeId, scope.actorId, commandId, orderId, rows]);
  return JSON.stringify({ version: 1, packageDigest: createHash('sha256').update(raw).digest('hex') });
}

const key = (scope: RequestScope, commandId: string, orderId: string) => ({
  action: 'POS_PACKAGE_POST', resourceType: 'Order', tenantId: scope.tenantId, storeId: scope.storeId,
  userId: scope.actorId, resourceId: orderId, commandId,
});

// The saved v1 wire receipt deliberately omits the additional package fields.
// Record their binding to the line IDs in the same transaction as a new v2
// sale. Store no customer, operator credential, price list or raw command here.
export async function recordPackageProof(tx: Audit, scope: RequestScope, commandId: string, orderId: string,
  lines: readonly Line[]) {
  await tx.auditLog.create({ data: { ...key(scope, commandId, orderId), reason: '收銀包裝版本與原單明細',
    newValue: packageProof(lines, scope, commandId, orderId) } });
}

export async function matchesPackageProof(tx: Audit & Pick<typeof prisma, 'checkoutCommand'>,
  scope: RequestScope, commandId: string,
  orderId: string, lines: readonly Line[], command?: CheckoutDto, fresh = false) {
  if (command) {
    // SQL row order may differ. Compare a multiset, including loose units
    // and repeated lines, not just the sum of the converted quantities.
    const intent = (line: Omit<Line, 'id' | 'discountRate'> & { discountRate?: number }) =>
      JSON.stringify([line.productId, line.quantity, line.discountRate ?? 0,
        line.packageRevisionId ?? null, line.packageCount ?? null]);
    const actual = lines.map(intent).sort();
    const expected = command.cartItems.map(intent).sort();
    if (actual.length !== expected.length || actual.some((v, i) => v !== expected[i])) return false;
  }
  const { tenantId, storeId, action, resourceType } = key(scope, commandId, orderId);
  const records = await tx.auditLog.findMany({
    where: { tenantId, storeId, action, resourceType, OR: [{ commandId }, { resourceId: orderId }] },
    select: { resourceId: true, userId: true, commandId: true, newValue: true }, take: 2,
  });
  // Absence alone cannot distinguish old evidence from a partial restore.
  // Only a committed pre-migration row may lack the supplemental digest.
  // Neither path manufactures a missing audit record or a new command.
  if (!records.length) {
    if (fresh) return false;
    const legacy = await tx.checkoutCommand.findFirst({
      where: { ...scope, kind: 'POS_CHECKOUT', commandId, orderId, status: 'SUCCEEDED',
        payloadVersion: 2, resultVersion: 1, expectedRevision: 0, packageProofVersion: null },
      select: { id: true },
    });
    return !!legacy;
  }
  const [record] = records;
  return records.length === 1 && record.userId === scope.actorId && record.commandId === commandId
    && record.resourceId === orderId && record.newValue === packageProof(lines, scope, commandId, orderId);
}

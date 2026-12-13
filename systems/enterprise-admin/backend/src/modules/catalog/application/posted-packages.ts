import type { Prisma } from '@prisma/client';

export type PackageAtSale = {
  productId: string;
  quantity: number;
  packageRevisionId: string | null;
  packageCount: number | null;
  unitsPerPackage: number | null;
  stockUnitAtSale: string | null;
};

const revisionSelect = {
  tenantId: true, id: true, unitsPerPackage: true,
  package: { select: { tenantId: true, productId: true, product: { select: { tenantId: true, stockUnitLabel: true } } } },
} as const satisfies Prisma.ProductPackageRevisionSelect;

// Both the scoped report and checkout must supply their own transaction.
// Require only this projection, not the whole Prisma model or its extensions.
type RevisionReader = {
  productPackageRevision: {
    findMany(args: { where: { tenantId: string; id: { in: string[] } }; select: typeof revisionSelect }):
      PromiseLike<Prisma.ProductPackageRevisionGetPayload<{ select: typeof revisionSelect }>[]>;
  };
};

// Reads only the revision named on the posted line. The original unit label
// and package contents are immutable once reviewed. Retirement, future labels,
// identifiers, current price and the current package head do not select it.
export async function matchesPostedPackages(tx: RevisionReader,
  tenantId: string, lines: readonly PackageAtSale[], requiresPackage: boolean) {
  const ids = new Set<string>();
  for (const line of lines) {
    const { packageRevisionId: id, packageCount: count, unitsPerPackage: units, stockUnitAtSale: label } = line;
    if (id === null && count === null && units === null && label === null) continue;
    if (!requiresPackage || !id || !count || !units || !label?.trim()
        || !Number.isSafeInteger(count) || !Number.isSafeInteger(units) || count <= 0 || units <= 0
        || BigInt(count) * BigInt(units) !== BigInt(line.quantity)) return false;
    ids.add(id);
  }
  if (!ids.size) return !requiresPackage;
  const rows = await tx.productPackageRevision.findMany({
    where: { tenantId, id: { in: [...ids] } },
    select: revisionSelect,
  });
  if (rows.length !== ids.size) return false;
  const sources = new Map(rows.map(row => [row.id, row]));
  return lines.every(line => {
    if (line.packageRevisionId === null) return true;
    const row = sources.get(line.packageRevisionId);
    return row?.tenantId === tenantId && row.package.tenantId === tenantId && row.package.product.tenantId === tenantId
      && row.unitsPerPackage === line.unitsPerPackage && row.package.productId === line.productId
      && row.package.product.stockUnitLabel === line.stockUnitAtSale;
  });
}

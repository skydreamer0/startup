import type { PosProduct } from '@pharmasaas/types';

// Legacy catalogue, package and held-draft records carry only the physical limit.
export function draftStockLimit(product: PosProduct, previous?: PosProduct): number {
  const eligible = product.eligibleReleasedQuantity ?? previous?.eligibleReleasedQuantity;
  if (eligible === undefined) return product.stockQuantity;
  if (!Number.isSafeInteger(eligible) || eligible < 0) return 0;
  return Math.min(product.stockQuantity, eligible);
}

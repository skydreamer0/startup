import type { PosProduct } from '@pharmasaas/types';

// Legacy catalogue, package and held-draft records carry only the physical limit.
export function draftStockLimit(product: PosProduct, previous?: PosProduct): number {
  const eligible = product.eligibleReleasedQuantity ?? previous?.eligibleReleasedQuantity;
  if (eligible === undefined) return product.stockQuantity;
  if (!Number.isSafeInteger(eligible) || eligible < 0) return 0;
  return Math.min(product.stockQuantity, eligible);
}

export function parseLookupProducts(value: unknown): PosProduct[] {
  if (!Array.isArray(value) || value.some((row: unknown) => {
    if (!row || typeof row !== 'object') return true;
    const product = row as Record<string, unknown>;
    const price = product.retailPrice;
    const category = product.category;
    if (category != null && (typeof category !== 'object'
      || typeof (category as Record<string, unknown>).id !== 'string'
      || typeof (category as Record<string, unknown>).name !== 'string')) return true;
    return typeof product.id !== 'string' || !product.id
      || typeof product.sku !== 'string' || !product.sku
      || typeof product.name !== 'string' || !product.name
      || (product.barcode !== undefined && typeof product.barcode !== 'string')
      || typeof product.stockQuantity !== 'number' || !Number.isInteger(product.stockQuantity)
      || (product.eligibleReleasedQuantity !== undefined && (typeof product.eligibleReleasedQuantity !== 'number'
        || !Number.isSafeInteger(product.eligibleReleasedQuantity) || product.eligibleReleasedQuantity < 0))
      || product.stockQuantity < 0
      || (typeof price !== 'number' && typeof price !== 'string')
      || (typeof price === 'string' && !price.trim())
      || !Number.isFinite(Number(price)) || Number(price) < 0;
  })) throw new Error('Invalid product lookup response');
  return value as PosProduct[];
}

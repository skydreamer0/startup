import { findPosProductBySku } from '../catalog/public';
import { productLookupSchema } from './product-lookup.schema';

/** Exact SKU only: Product does not yet have a manufacturer barcode field. */
export class ProductLookupService {
  static async lookup(code: string) {
    const query = productLookupSchema.query.parse({ code });
    return findPosProductBySku(query.code);
  }
}

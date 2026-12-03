import type { CartItemPayload } from '@pharmasaas/types';
import type { CartItem } from '../store/cartStore';

export interface SelectedPackage {
  revisionId: string;
  revision: number;
  label: string;
  unitsPerPackage: number;
  count: number;
}


export function packagedUnits(item: CartItem) {
  return item.packages?.reduce((units, pack) => units + pack.count * pack.unitsPerPackage, 0) ?? 0;
}

export function checkoutLines(items: CartItem[]): CartItemPayload[] {
  return items.flatMap(item => {
    const line = (quantity: number) => ({ productId: item.product.id, quantity, discountRate: item.discountRate });
    const packages = item.packages ?? [];
    const lines: CartItemPayload[] = packages.map(pack => ({
      ...line(pack.count * pack.unitsPerPackage), packageRevisionId: pack.revisionId, packageCount: pack.count,
    }));
    const loose = item.quantity - packagedUnits(item);
    if (!Number.isSafeInteger(loose) || loose < 0) throw new Error('包裝與散裝數量不符，請重新核對。');
    if (loose) lines.push(line(loose));
    return lines;
  });
}

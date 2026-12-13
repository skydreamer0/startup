import { classifyScanLiteral } from '../../../packages/contracts/src/v1/scan-input';
import { lookupProduct } from '../api/productLookup';
import { parseLookupProducts } from '../lib/product-stock';

export function reservedScanMessage(kind: 'unverified-label' | 'link') {
  return kind === 'link'
    ? '不會開啟連結或當作商品代碼。請返回人工搜尋。'
    : '無法確認標籤版本或批次綁定。請由有權限的人員查詢批次，未加入購物車。';
}

// This path deliberately returns display text only. It cannot supply cart
// candidates, approve a lot, infer conversion or fall back to a full-code SKU.
export async function previewProductLabel(literal: string, signal?: AbortSignal) {
  const scan = classifyScanLiteral(literal);
  if (scan.kind !== 'product-label') throw new Error('無法確認店內商品標籤');
  const response = await lookupProduct(scan.sku, signal);
  const matches = parseLookupProducts(response.data.data);
  if (matches.length !== 1 || matches[0].sku !== scan.sku) {
    return { kind: 'not-found', message: '無法唯一確認店內標籤商品，請人工核對。未加入購物車。' } as const;
  }
  return { kind: 'found', message: `店內商品標籤 · ${matches[0].name} · SKU ${scan.sku}。僅供核對，未指定批次，未加入購物車。` } as const;
}

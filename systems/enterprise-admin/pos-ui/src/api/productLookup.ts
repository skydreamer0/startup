import { productLookupSchema, readSku } from '../../../packages/contracts/src/v1/till';
import { lookupPosProductV1 } from './contract-client.generated';

/** Preserve every character, even if it looks like a number or another namespace. */
export async function lookupProduct(code: string, signal?: AbortSignal) {
  const params = productLookupSchema.query.parse({ code });
  const response = await lookupPosProductV1({ params, ...(signal && { signal }) });
  if (response.status !== 200) throw new Error('未能確認商品代碼');
  return { ...response, data: readSku(response.data, code) };
}

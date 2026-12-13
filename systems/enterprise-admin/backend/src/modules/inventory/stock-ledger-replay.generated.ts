// Generated from packages/contracts/src/v2/stock-ledger-replay.ts.
import { z } from 'zod';

// PostgreSQL aggregates are transmitted as decimal strings. Keep exact integers
// even when a rebuilt total exceeds JavaScript's safe integer range.
const integer = z.string().regex(/^(?:0|-?[1-9]\d*)(?![\s\S])/);
export const stockLedgerParams = z.object({ productId: z.uuid() });
const row = z.object({
  stockLocationId: z.string().min(1).nullable(),
  batchId: z.string().min(1).nullable(),
  disposition: z.string().min(1),
  stored: integer,
  rebuilt: integer,
  difference: integer,
});
export const stockLedgerResponse = z.object({
  success: z.literal(true),
  data: z.object({ schemaVersion: z.literal(2).optional(), productId: z.uuid(), matches: z.boolean(), rows: z.array(row) }),
});

export function readStockLedgerReplay(payload: unknown, productId: string) {
  const { data } = stockLedgerResponse.parse(payload);
  const keys = new Set<string>();
  for (const item of data.rows) {
    const key = JSON.stringify([item.batchId,item.stockLocationId,item.disposition]);
    if (keys.has(key) || BigInt(item.stored) - BigInt(item.rebuilt) !== BigInt(item.difference)) {
      throw new Error('庫存流水比對明細不一致');
    }
    keys.add(key);
  }
  if (data.productId !== productId || data.matches !== data.rows.every(item => item.difference === '0')) {
    throw new Error('庫存流水回應商品或比對結果不符');
  }
  return data;
}

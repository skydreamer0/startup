import { describe, expect, it } from 'vitest';
import { readStockLedgerReplay } from '../../../packages/contracts/src/v2/stock-ledger-replay';

const productId = '11111111-1111-4111-8111-111111111111';
const row = {
  stockLocationId: null, batchId: null, disposition: 'QUARANTINE',
  stored: '9007199254740992', rebuilt: '9007199254740993', difference: '-1',
};
const envelope = (rows: (typeof row)[], matches = false) => ({ success: true, data: { productId, rows, matches } });

describe('stock ledger replay wire contract', () => {
  it('preserves exact signed differences above the safe integer range', () => {
    expect(readStockLedgerReplay(envelope([row]), productId).rows[0]).toEqual(row);
  });
  it('accepts the unmarked legacy body and v2 only', () => {
    const legacy = envelope([row]);
    expect(readStockLedgerReplay(legacy, productId)).toEqual(legacy.data);
    const tagged = { ...legacy.data, schemaVersion: 2 };
    expect(readStockLedgerReplay({ success: true, data: tagged }, productId)).toEqual(tagged);
    for (const schemaVersion of [1, 3, null, '2']) {
      expect(() => readStockLedgerReplay({ success: true, data: { ...tagged, schemaVersion } }, productId)).toThrow();
    }
  });
  it('rejects mismatched products, repeated groups and inconsistent totals', () => {
    expect(() => readStockLedgerReplay(envelope([row]), crypto.randomUUID())).toThrow();
    expect(() => readStockLedgerReplay(envelope([row,row]), productId)).toThrow();
    expect(() => readStockLedgerReplay(envelope([row],true), productId)).toThrow();
    expect(() => readStockLedgerReplay(envelope([{...row,difference:'0'}],true),productId)).toThrow();
    expect(readStockLedgerReplay(envelope([],true), productId).rows).toEqual([]);
  });
});

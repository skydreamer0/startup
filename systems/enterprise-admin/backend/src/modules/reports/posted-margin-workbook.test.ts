import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { postedPageWorkbook } from './posted-margin-workbook';

function page(): Parameters<typeof postedPageWorkbook>[0] {
  const metrics = {
    sales: '9007199254740993.0001', refunded: '0.0001', revenue: '9007199254740993',
    saleCost: null, returnCost: '0', cogs: null, margin: null, openingCapital: '0',
    capital: null, turnover: null, inactiveCapital: null,
  };
  return {
    period: '2024-02', sort: 'inactive', page: 2, limit: 25, total: 26, basis: 'POSTED_V1',
    observedAt: new Date('2024-03-02T00:00:00Z'), complete: true, pageFingerprint: 'a'.repeat(64),
    store: { code: '0007', name: '+門市' },
    summary: { ...metrics, paid: metrics.sales, paidBack: metrics.refunded, netCash: null, missingProducts: 1,
      unresolvedOrders: 1, pendingUnpaidOrders: 0, stockMismatches: 0, matchedDays: 0,
      changedDays: 1, unclosedDays: 0, reconciled: false, internal: 'NOT_FOR_EXPORT' },
    days: [{ businessDate: '2024-02-29', paid: metrics.sales, paidBack: metrics.refunded,
      netCash: null, unresolvedOrders: 1, closeStatus: 'CHANGED', events: ['NOT_FOR_EXPORT'] }],
    items: [{ ...metrics, id: 'NOT_FOR_EXPORT', sku: '000000000000000000123', name: '=1+2',
      quantity: '0', stockMismatch: false, marginPct: null, costEvidence: 'NOT_FOR_EXPORT' }],
  };
}

describe('posted margin workbook', () => {
  it('round-trips literal text, preserves missing amounts, and exports only displayed fields', async () => {
    const source = page();
    const bytes = await postedPageWorkbook(source);
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(Uint8Array.from(bytes).buffer);
    expect(book.worksheets.map(sheet => sheet.name)).toEqual(['全店摘要', '全店日結', '本頁商品']);
    const [all, day, item] = book.worksheets;
    expect(all.getCell('B2').value).toBe('+門市');
    expect(all.getCell('C2').value).toBe('0007');
    expect(all.getCell('B3').value).toBe('2024-02');
    expect(all.getCell('C3').value).toBe('Asia/Taipei');
    expect(all.getCell('B6').value).toBe('整月未售資金由高至低');
    expect(all.getCell('B7').value).toBe('第 2 頁，共 2 頁');
    expect(all.getCell('C7').value).toContain('只含第 26 至 26 項');
    expect(day.getCell('A2').value).toBe('2024-02-29');
    expect(day.getCell('B2').value).toBe('9007199254740993.0001');
    expect(day.getCell('D2').value).toBeNull();
    expect(day.getCell('F2').value).toBe('關帳後有差異');
    expect(item.getCell('A2').value).toBe('26');
    expect(item.getCell('B2').value).toBe('000000000000000000123');
    expect(item.getCell('C2').value).toBe('=1+2');
    expect(item.getCell('E2').value).toBe('9007199254740993.0001');
    expect(item.getCell('F2').value).toBe('0.0001');
    expect(item.getCell('H2').value).toBeNull();
    expect(item.getCell('I2').value).toBe('0');
    expect(item.getCell('K2').value).toBeNull();
    for (const sheet of book.worksheets) {
      sheet.eachRow(row => row.eachCell(cell => {
        expect(typeof cell.value).toBe('string');
        expect(cell.numFmt).toBe('@');
        expect(cell.value).not.toContain('NOT_FOR_EXPORT');
        expect(cell.formula).toBeFalsy();
        expect(cell.hyperlink).toBeFalsy();
      }));
    }
  });

  it.each([
    { name: '字'.repeat(32768) }, { name: String.fromCharCode(7) }, { sku: { formula: '1+1' } },
    { saleCost: 10 }, { quantity: undefined },
  ])('declines unrepresentable or wrongly typed fields %#', async bad => {
    const report = page();
    Object.assign(report.items[0], bad);
    await expect(postedPageWorkbook(report)).rejects.toThrow(/報表欄位|無法完整寫入/);
  });
});

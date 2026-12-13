// Only imported by the private, synthetic posted-margin fixture. These are
// independent read-backs of source rows and exported bytes, not a second ledger.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import { Prisma, type PrismaClient } from '@prisma/client';
import { withScopedTransaction } from '../src/platform/access/scoped-db';
import type { RequestScope } from '../src/platform/access/request-context';
import type { readPostedMargin } from '../src/modules/reports/posted-margin.service';

export async function sourceDigest(scope: RequestScope) {
  const tables = {
    products: Prisma.sql`products`, lots: Prisma.sql`product_batches`, balances: Prisma.sql`stock_balances`,
    movement: Prisma.sql`inventory_transactions`, entries: Prisma.sql`stock_entries`, allocation: Prisma.sql`sale_batch_allocations`,
    cost: Prisma.sql`receipt_cost_layers`, orders: Prisma.sql`orders`, lines: Prisma.sql`order_items`,
    payment: Prisma.sql`order_payments`, refund: Prisma.sql`refund_facts`, physical: Prisma.sql`physical_returns`,
    shift: Prisma.sql`shifts`, day: Prisma.sql`store_day_closes`, commands: Prisma.sql`checkout_commands`,
  };
  const parts = Object.entries(tables).map(([name, table]) => Prisma.sql`
    SELECT ${name}::text AS name, count(*)::int AS count,
      encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(t) ORDER BY t.id),'[]'::jsonb)::text,'UTF8')),'hex') AS digest
    FROM ${table} t WHERE t.tenant_id=${scope.tenantId}`);
  const rows = await withScopedTransaction(scope, tx =>
    tx.$queryRaw<{ name: string; count: number; digest: string }[]>`${Prisma.join(parts, ' UNION ALL ')} ORDER BY name`,
  'RepeatableRead');
  assert.equal(rows.length, Object.keys(tables).length);
  return rows;
}

export async function receiveAtMidnight(owner: PrismaClient, tenantId: string, stockLocationId: string) {
  const store = { tenantId, storeId: tenantId };
  const product = await owner.product.findFirstOrThrow({ where: { tenantId, sku: 'TURN' } });
  const allocation = await owner.saleBatchAllocation.findFirstOrThrow({ where: { ...store, productId: product.id } });
  const position = { ...store, stockLocationId, productId: product.id, batchId: allocation.batchId };
  const createdAt = new Date('2024-02-29T16:00:00.000Z'), id = randomUUID();
  await owner.$transaction(async tx => {
    await tx.$queryRaw`SELECT set_config('pharmacy.ledger_writer','2',true)`;
    const movement = await tx.inventoryTransaction.create({ data: {
      ...position, type: 'PHYSICAL_RETURN', quantity: 1, sourceType: 'PHYSICAL_RETURN', sourceId: id,
      sourceRevision: allocation.id, referenceId: id, reason: 'Synthetic midnight intake', createdAt,
    } });
    await tx.stockEntry.create({ data: {
      ...position, movementId: movement.id, disposition: 'QUARANTINE', delta: 1, createdAt,
    } });
    await tx.physicalReturn.create({ data: {
      ...position, id, allocationId: allocation.id, movementId: movement.id, quantity: 1, createdAt,
    } });
    await tx.stockBalance.create({ data: { ...position, disposition: 'QUARANTINE', quantity: 1 } });
    await tx.product.update({ where: { id: product.id }, data: { stockQuantity: { increment: 1 } } });
    await tx.productBatch.update({ where: { id: allocation.batchId }, data: { quantity: { increment: 1 } } });
  });
  // Changing current master data cannot price the receipt, a refund or an
  // observed return. The original sale allocation remains the sole source.
  await owner.product.update({ where: { id: product.id }, data: { costPrice: '13.2345', retailPrice: '15.9999' } });
  await owner.productBatch.update({ where: { id: allocation.batchId }, data: { costPrice: '55.1234' } });
}

type Report = Awaited<ReturnType<typeof readPostedMargin>>;
export async function compareWorkbook(bytes: Buffer, source: Report) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Uint8Array.from(bytes).buffer);
  assert.deepEqual(workbook.worksheets.map(sheet => sheet.name), ['全店摘要', '全店日結', '本頁商品']);
  const [all, days, rows] = workbook.worksheets;
  const totals = new Map<string, ExcelJS.CellValue>();
  all.eachRow(row => totals.set(String(row.getCell(1).value), row.getCell(2).value));
  assert.equal(totals.get('門店'), source.store.name);
  assert.equal(all.getCell('C2').value, source.store.code);
  assert.equal(totals.get('台北營業月'), source.period);
  assert.equal(all.getCell('C3').value, 'Asia/Taipei');
  assert.equal(totals.get('商品明細範圍'), `第 ${source.page} 頁，共 ${Math.ceil(source.total/source.limit)} 頁`);
  const labels = ['折後收入','退款','銷售淨額','出庫成本','實物退回沖銷','銷貨淨成本','毛利試算','期初資金','庫存占用資金','月周轉（次）','整月未售資金'];
  const metrics = ['sales','refunded','revenue','saleCost','returnCost','cogs','margin','openingCapital','capital','turnover','inactiveCapital'];
  metrics.forEach((key, n) => assert.equal(totals.get(labels[n]), source.summary[key]));
  assert.deepEqual([totals.get('收款'),totals.get('本機登記退款'),totals.get('現金淨額')],
    [source.summary.paid,source.summary.paidBack,source.summary.netCash]);
  assert.equal(days.actualRowCount, source.days.length + 1);
  source.days.forEach((day, n) => {
    const row = days.getRow(n + 2);
    assert.deepEqual([1,2,3,4,5,6].map(i => row.getCell(i).value),
      [day.businessDate, day.paid, day.paidBack, day.netCash, String(day.unresolvedOrders),
        day.closeStatus === 'UNCLOSED' ? '尚未關帳' : day.closeStatus === 'MATCHED' ? '相符' : '關帳後有差異']);
  });
  assert.equal(rows.actualRowCount, source.items.length + 1);
  source.items.forEach((item, n) => {
    const row = rows.getRow(n + 2);
    assert.equal(row.getCell(1).value, String((source.page-1)*source.limit + n + 1));
    ['sku','name','quantity',...metrics,'marginPct'].forEach((key, col) => {
      assert.equal(row.getCell(col + 2).value,item[key],key);
    });
  });
  for (const sheet of workbook.worksheets) sheet.eachRow(row => row.eachCell(cell => {
    assert.equal(typeof cell.value,'string');
    assert.equal(cell.numFmt,'@');
    assert(!cell.formula && !cell.hyperlink);
    assert(!String(cell.value).includes('FOREIGN_PRODUCT'));
  }));
}

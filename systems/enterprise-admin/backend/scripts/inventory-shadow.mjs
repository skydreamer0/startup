// Two observations of one product on the same isolated migration copy.
// Opening quantities are observations. Only post-opening, linked movements
// can explain a change. No timestamp watermark or stock repair is involved.
import { readFile, writeFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { z } from 'zod';

const id = z.string().min(1);
const quantity = z.string().regex(/^(0|-?[1-9]\d*)$/);
const common = { id, issues: z.array(id) };
const movement = z.object({
  ...common, type: id, quantity, batchId: id.nullable(), referenceId: id.nullable(),
});
const allocation = z.object({
  ...common, movementId: id, batchId: id, orderId: id, itemId: id, quantity,
});
const observation = z.object({
  version: z.literal(1), scope: z.object({ database: id, databaseOid: id, postmasterStarted: id, tenantId: id, productId: id }),
  observedAt: z.iso.datetime(), productQuantity: quantity,
  batches: z.array(z.object({ id, quantity })),
  movements: z.array(movement), allocations: z.array(allocation),
  orderItems: z.array(z.object({ ...common, orderId: id, quantity })),
});

function byId(rows) {
  const index = new Map(rows.map(row => [row.id, row]));
  if (index.size !== rows.length) throw new Error('Duplicate record in observation');
  return index;
}

export async function capture(db, tenantId, productId) {
  const source = await readFile(new URL('../prisma/diagnostics/preflight-inventory-provenance.sql', import.meta.url), 'utf8');
  // The subquery is the same report used by the native provenance acceptance suite.
  // Only these two positional values come from the operator.
  const query = 'SELECT section, record_id, details FROM (' + source.trimEnd().replace(/;$/, '') +
    ') AS provenance WHERE tenant_id = $1 AND product_id = $2 ORDER BY section, record_id COLLATE "C"';
  return db.$transaction(async tx => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '30s'");
    const [identity] = await tx.$queryRaw`SELECT datname AS database, oid::text AS database_oid,
      extract(epoch FROM pg_postmaster_start_time())::text AS postmaster_started, transaction_timestamp() AS observed_at
      FROM pg_database WHERE datname = current_database()`;
    const rows = await tx.$queryRawUnsafe(query, tenantId, productId);
    const product = rows.find(row => row.section === 'product');
    if (!product) throw new Error('Product absent from the selected scope');
    const section = (name, project) => rows.filter(row => row.section === name).map(({ record_id, details }) => ({
      id: record_id, ...project(details),
    }));
    return observation.parse({
      version: 1, scope: { database: identity.database, databaseOid: identity.database_oid, postmasterStarted: identity.postmaster_started, tenantId, productId },
      observedAt: identity.observed_at.toISOString(), productQuantity: product.details.product_quantity,
      batches: section('batch', d => ({ quantity: d.quantity })),
      movements: section('movement', d => ({
        type: d.type, quantity: d.quantity, batchId: d.batch_id, referenceId: d.reference_id, issues: d.issues,
      })),
      orderItems: section('order_item', d => ({ orderId: d.order_id, quantity: d.quantity, issues: d.issues })),
      allocations: section('allocation', d => ({
        movementId: d.movement_id, batchId: d.batch_id, orderId: d.order_id, itemId: d.order_item_id,
        quantity: d.quantity, issues: d.issues,
      })),
    });
  }, { isolationLevel: 'RepeatableRead', timeout: 35_000 });
}

function differences(opening, current, kind, issues) {
  const before = byId(opening);
  const after = byId(current);
  for (const [id, row] of before) {
    if (!isDeepStrictEqual(row, after.get(id))) issues.push({ kind, id, reason: 'OPENING_RECORD_CHANGED_OR_MISSING' });
  }
  const added = current.filter(row => !before.has(row.id));
  for (const row of added) {
    for (const reason of row.issues) issues.push({ kind, id: row.id, reason });
  }
  return added;
}

export function compare(openingInput, currentInput) {
  const opening = observation.parse(openingInput);
  const current = observation.parse(currentInput);
  if (!isDeepStrictEqual(opening.scope, current.scope) || Date.parse(current.observedAt) < Date.parse(opening.observedAt)) {
    throw new Error('Observations require the same database/product/tenant and chronological order');
  }
  const issues = [];
  const receiptsAndSales = differences(opening.movements, current.movements, 'movement', issues);
  const allocations = differences(opening.allocations, current.allocations, 'allocation', issues);
  differences(opening.orderItems, current.orderItems, 'order_item', issues);
  const before = byId(opening.batches);
  const after = byId(current.batches);
  const lotDelta = new Map();
  function add(batchId, units) {
    lotDelta.set(batchId, (lotDelta.get(batchId) ?? 0n) + units);
  }
  const receivedLots = new Set();
  // Independent product and lot totals expose incomplete sale allocations.
  let productDelta = 0n;
  const newSales = new Map();
  for (const row of receiptsAndSales) {
    const units = BigInt(row.quantity);
    if (row.type === 'IN' && units > 0n && after.has(row.batchId)) {
      productDelta += units;
      receivedLots.add(row.batchId);
      add(row.batchId, units);
    } else if (row.type === 'OUT' && units > 0n) {
      productDelta -= units;
      newSales.set(row.id, { referenceId: row.referenceId, remaining: units });
    } else {
      issues.push({ kind: 'movement', id: row.id, reason: 'NO_SUPPORTED_POSTING' });
    }
  }
  for (const row of allocations) {
    const sale = newSales.get(row.movementId);
    const units = BigInt(row.quantity);
    if (!sale || sale.referenceId !== row.orderId || !after.has(row.batchId) || units <= 0n) {
      issues.push({ kind: 'allocation', id: row.id, reason: 'NO_MATCHING_NEW_SALE_OR_LOT' });
    } else {
      sale.remaining -= units;
      add(row.batchId, -units);
    }
  }
  for (const [id, sale] of newSales) {
    if (sale.remaining !== 0n) issues.push({ kind: 'movement', id, reason: 'OUT_ALLOCATION_QUANTITY_MISMATCH' });
  }
  for (const id of before.keys()) {
    if (!after.has(id)) issues.push({ kind: 'batch', id, reason: 'OPENING_LOT_MISSING' });
  }
  for (const id of after.keys()) {
    if (!before.has(id) && !receivedLots.has(id)) issues.push({ kind: 'batch', id, reason: 'NEW_LOT_WITHOUT_RECEIPT' });
  }
  function difference(start, delta, observed) {
    const expected = BigInt(start) + delta;
    return { opening: start, observed, expected: issues.length ? null : String(expected),
      difference: issues.length ? null : String(BigInt(observed) - expected) };
  }
  const product = difference(opening.productQuantity, productDelta, current.productQuantity);
  const batches = current.batches.map(row => ({ id: row.id,
    ...difference(before.get(row.id)?.quantity ?? '0', lotDelta.get(row.id) ?? 0n, row.quantity) }));
  function physicalGap(snapshot) {
    return String(snapshot.batches.reduce((gap, batch) => gap - BigInt(batch.quantity), BigInt(snapshot.productQuantity)));
  }
  const anomalies = batches.some(row => row.difference !== '0' || BigInt(row.observed) < 0n) ||
    product.difference !== '0' || BigInt(product.observed) < 0n || physicalGap(current) !== '0';
  const status = issues.length ? 'INCOMPLETE' : anomalies ? 'DIFFERENCE' : 'INTERVAL_MATCH';
  return { version: 1, scope: opening.scope, from: opening.observedAt, to: current.observedAt,
    status, openingVerified: false, openingProductMinusBatches: physicalGap(opening),
    currentProductMinusBatches: physicalGap(current), product, batches, issues };
}

async function main([command, ...args]) {
  if (command === 'compare' && args.length === 2) {
    const files = await Promise.all(args.map(async file => JSON.parse(await readFile(file, 'utf8'))));
    const result = compare(...files);
    console.log(JSON.stringify(result, null, 2));
    return result.status === 'INTERVAL_MATCH' ? 0 : 2;
  }
  if (command !== 'capture' || args.length !== 3 || !process.env.INVENTORY_SHADOW_DATABASE_URL) {
    throw new Error('Use capture TENANT_ID PRODUCT_ID NEW_FILE with INVENTORY_SHADOW_DATABASE_URL, or compare OPENING_FILE LATER_FILE');
  }
  const db = new PrismaClient({ datasourceUrl: process.env.INVENTORY_SHADOW_DATABASE_URL });
  try {
    const result = await capture(db, args[0], args[1]);
    await writeFile(args[2], JSON.stringify(result) + '\n', { flag: 'wx', mode: 0o600 });
    return 0;
  } finally { await db.$disconnect(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

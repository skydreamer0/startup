import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Prisma, PrismaClient } from '@prisma/client';
import { grantFixtureRole } from '../src/__tests__/helpers/live-role-fixture';
import { basePrisma } from '../src/lib/prisma';
import { tenantContext } from '../src/lib/tenant.context';
import { createPurchaseLine, approveReceipt, postDelivery } from '../src/modules/inventory/operations.service';
import type { RequestScope } from '../src/platform/access/request-context';
import { scopedCommandIdentity } from '../src/platform/commands/unit-of-work';
import { claimReceipt, indexReceipt, renewReceiptLease } from '../src/platform/jobs/receipt-index';
import { verifyReceiptPostings } from './receipt-posting-evidence-fixture';

const runtime = new URL(process.env.DATABASE_URL!);
assert.equal(runtime.hostname, '127.0.0.1');
assert.equal(runtime.pathname, '/ar13_test');
assert.equal(runtime.username, 'ar13_runtime');
assert.equal(process.env.NODE_ENV, 'test');
const childEnv = { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test',
  DATABASE_URL: runtime.href, GOMAXPROCS: '1' };
const tenant = <T>(scope: RequestScope, fn: () => Promise<T>) => tenantContext.run({ ...scope, plan: 'pro' }, fn);
type Delivery = Parameters<typeof postDelivery>[0];

async function main(db: PrismaClient) {
  const [config] = await db.$queryRaw<{ data_directory: string }[]>`SHOW data_directory`;
  assert.equal(config.data_directory, process.env.AR13_TEST_OWNED);
  const [access] = await basePrisma.$queryRaw<{ restricted: boolean }[]>`SELECT
    current_user='ar13_runtime' AND NOT (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole) AS restricted
    FROM pg_roles WHERE rolname=current_user`;
  assert.equal(access.restricted, true);

  const tenantId = randomUUID(), storeId = tenantId;
  await db.tenant.create({ data: { id: tenantId, slug: tenantId, name: 'Isolated delivery order' } });
  const scoped = { tenantId, storeId };
  async function account(permissions: string[]) {
    const actorId = randomUUID();
    await db.user.create({ data: { id: actorId, tenantId, email: actorId + '@example.invalid',
      passwordHash: 'unused', fullName: 'Fixture' } });
    await grantFixtureRole(db, tenantId, actorId, permissions);
    return { ...scoped, actorId };
  }
  const publisher = await account(['create:products', 'update:products']);
  const first = await account(['read:reports']), second = await account(['read:reports']);
  const { id: productId } = await db.product.create({ data: { tenantId, name: 'Fixture', sku: 'S', retailPrice: 2, costPrice: 1 } });
  const { id: stockLocationId } = await db.stockLocation.create({ data: { ...scoped, name: 'Test', code: 'A' } });
  const line = await tenant(publisher, () => createPurchaseLine({
    commandId: randomUUID(), productId, stockLocationId, orderedQuantity: 20 }));
  const sensitive = 'PRIVATE-' + randomUUID();
  async function prepare(rejected = false) {
    const current = await db.purchaseLine.findUniqueOrThrow({ where: { id: line.id } });
    const approval = await tenant(publisher, () => approveReceipt({
      commandId: randomUUID(), purchaseLineId: current.id, lineRevision: current.revision, batchNumber: 'LOT',
      sourceRevision: sensitive, expiryDate: '2099-01-01T00:00:00Z', unitCost: '1.2345', delivered: 2,
      released: 0, quarantined: rejected ? 0 : 1, pending: 0, rejected: rejected ? 2 : 1,
    }));
    return { commandId: randomUUID(), approvalId: approval.id };
  }
  const publish = (command: Delivery) => tenant(publisher, () => postDelivery(command));
  async function event(id: string) {
    const [row] = await db.$queryRaw<{ state: string; fence: number; projected: boolean }[]>`
      SELECT e.state,e.fence,(i.event_id IS NOT NULL) AS projected FROM receipt_posted_events e
      LEFT JOIN receipt_posted_index i USING (event_id,tenant_id,store_id)
      WHERE e.event_id=${id} AND e.tenant_id=${tenantId} AND e.store_id=${storeId}`;
    assert(row);
    return row;
  }
  async function claim(scope: RequestScope, eventId: string, duration = 30_000) {
    const result = await claimReceipt(scope, duration);
    assert(result.status === 'CLAIMED');
    assert.equal(result.lease.eventId, eventId);
    return result.lease;
  }
  async function observe(tx: Prisma.TransactionClient, text: string) {
    const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    for (let i = 0; i < 160; i++) {
      const rows = await db.$queryRaw<{ pid: number; wait_event: string }[]>`
        SELECT pid,wait_event FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'
          AND usename='ar13_runtime' AND ${holder.pid}::int=ANY(pg_blocking_pids(pid)) AND position(${text} in query)>0`;
      if (rows.length) {
        assert.equal(rows.length, 1);
        console.log('WAIT', text, rows[0].wait_event);
        return;
      }
      await delay(10);
    }
    assert.fail('missing database barrier ' + text);
  }
  const deadline = (eventId: string) => db.$queryRaw`
    SELECT 1 FROM pg_sleep(greatest(0.0,(SELECT extract(epoch FROM lease_until-clock_timestamp())::float8
      FROM receipt_posted_events WHERE event_id=${eventId}))+0.015)`;

  // The child intentionally never returns the business receipt. Observe its
  // committed facts over a second connection, then kill the publisher.
  const command = await prepare();
  const child = fork(__filename, ['publish'], { execArgv: ['--import', 'tsx'], env: childEnv,
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  const committed = once(child, 'message', { signal: AbortSignal.timeout(15_000) });
  let originalId: string;
  try {
    child.send({ scope: publisher, command });
    const [marker] = await Promise.race([committed, exited.then(() => { throw Error('publisher exited early'); })]);
    assert.equal(marker, 'committed');
    const rows = await db.$queryRaw<{ event_id: string }[]>`SELECT event_id FROM receipt_posted_events
      WHERE command_id=${command.commandId} AND state='READY' AND fence=0`;
    assert.equal(rows.length, 1);
    originalId = rows[0].event_id;
    assert.equal(await db.receiptDelivery.count(), 1);
    assert.equal(await db.stockEntry.count(), 1);
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  const a = await publish(command);
  assert.equal(a.id, originalId);
  assert.equal(a.revision, 2);
  assert.equal(await db.receiptDelivery.count(), 1);
  assert.equal(await db.stockEntry.count(), 1);
  const b = await publish(await prepare(true));
  assert.equal(b.revision, 3);
  assert.equal(b.movementId, null);
  console.log('PASS publisher SIGKILL after commit, lost receipt, same-command replay and one physical posting');

  // Lock the earlier delivery to force the second through first. Both events
  // describe independent delivery IDs even though they share a purchase line.
  const author = await db.storeMembership.findFirstOrThrow({ where: { ...scoped, userId: publisher.actorId } });
  await db.storeMembership.update({ where: { id: author.id }, data: { revokedAt: new Date() } });
  await db.$transaction(async tx => {
    await tx.$queryRaw`SELECT event_id FROM receipt_posted_events WHERE event_id=${a.id} FOR UPDATE`;
    const lease = await claim(second, b.id);
    assert.equal(await indexReceipt(second, lease), true);
    assert.equal(await indexReceipt(second, lease), false);
    assert.equal((await claimReceipt(first)).status, 'IDLE');
    assert.deepEqual(await event(a.id), { state: 'READY', fence: 0, projected: false });
  });
  const held = await claim(first, a.id);
  assert.deepEqual((await Promise.all([indexReceipt(first, held), indexReceipt(second, held)])).sort(), [false, true]);
  assert.deepEqual(await event(a.id), { state: 'DONE', fence: 1, projected: true });
  assert.deepEqual(await event(b.id), { state: 'DONE', fence: 1, projected: true });
  await db.storeMembership.update({ where: { id: author.id }, data: { revokedAt: null } });
  console.log('PASS same line revisions 3 then 2, all-rejected and partially accepted, former author, two consumers, duplicates');

  const c = await publish(await prepare());
  const roleId = 'qa-live-role-' + first.actorId;
  const grant = await db.rolePermission.findFirstOrThrow({ where: { roleId,
    permission: { action: 'read', resource: 'reports' } }, select: { roleId: true, permissionId: true } });
  let denied!: Promise<void>;
  await db.$transaction(async tx => {
    // ACCESS SHARE has passed. The UPDATE in claim now waits on a table lock.
    await tx.$executeRaw`LOCK TABLE receipt_posted_events IN SHARE MODE`;
    denied = assert.rejects(claimReceipt(first), { statusCode: 403 });
    await observe(tx, 'UPDATE receipt_posted_events');
    assert.equal((await tx.rolePermission.deleteMany({ where: grant })).count, 1);
  });
  await denied;
  assert.deepEqual(await event(c.id), { state: 'READY', fence: 0, projected: false });
  await db.rolePermission.create({ data: grant });
  console.log('PASS grant removed during claim wait, no lease, no fence advance and no projection');

  const source = await db.checkoutCommand.findFirstOrThrow({ where: { ...scoped, commandId: c.commandId } });
  // A writer and reader sharing a changed canonicalizer would otherwise
  // agree with each other while losing the original v2 wire contract.
  assert.equal(source.payloadHash, createHash('sha256').update(JSON.stringify({
    actorId: publisher.actorId, commandId: c.commandId, expectedRevision: 0, kind: 'RECEIPT_DELIVERY',
    payload: { approvalId: c.approvalId }, payloadVersion: 2, resultVersion: 2, storeId, tenantId,
  })).digest('hex'));
  const lease = await claim(first, c.id, 1500);
  let pending!: Promise<boolean>;
  await db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM checkout_commands WHERE id=${source.id} FOR UPDATE`;
    pending = indexReceipt(first, lease);
    await observe(tx, 'c.actor_id AS');
    const [row] = await db.$queryRaw<{ live: boolean }[]>`SELECT lease_until>clock_timestamp() AS live
      FROM receipt_posted_events WHERE event_id=${c.id}`;
    assert(row.live);
    await deadline(c.id);
  });
  assert.equal(await pending, false);
  assert.deepEqual(await event(c.id), { state: 'RUNNING', fence: 1, projected: false });
  const newer = await claim(second, c.id);
  assert.equal(newer.fence, 2);
  assert.equal(await renewReceiptLease(first, lease, 30_000), false);
  assert.equal(await indexReceipt(first, lease), false);
  console.log('PASS live lease expires during source row wait, stale owner cannot renew or complete');

  // Change only the synthetic command row. Even a correctly rehashed command
  // for another actor cannot claim this original actor's physical movement.
  const result = source.result as Prisma.InputJsonObject;
  const original: Prisma.CheckoutCommandUncheckedUpdateInput = {
    actorId: source.actorId, payloadHash: source.payloadHash, payloadVersion: source.payloadVersion,
    resultVersion: source.resultVersion, expectedRevision: source.expectedRevision, completedAt: source.completedAt,
    kind: source.kind, result, status: source.status,
  };
  const forged = scopedCommandIdentity({ scope: first, commandId: c.commandId, kind: 'RECEIPT_DELIVERY',
    payloadVersion: 2, resultVersion: 2, expectedRevision: 0, payload: { approvalId: c.approvalId } });
  const bad: [string, Prisma.CheckoutCommandUncheckedUpdateInput][] = [
    ['delivery command missing', { kind: 'UNAVAILABLE' }],
    ['unversioned pending', { payloadVersion: null, resultVersion: null, expectedRevision: null, actorId: null,
      status: 'PENDING', completedAt: null, result: Prisma.DbNull }],
    ['payload v1', { payloadVersion: 1 }], ['payload v3', { payloadVersion: 3 }],
    ['result v1', { resultVersion: 1 }], ['result v3', { resultVersion: 3 }],
    ['missing revision', { expectedRevision: null }], ['revision mismatch', { expectedRevision: 1 }],
    ['hash mismatch', { payloadHash: 'a'.repeat(64) }], ['result type', { result: { ...result, revision: String(c.revision) } }],
    ['extra field', { result: { ...result, unexpected: true } }],
    ['other movement', { result: { ...result, movementId: a.movementId } }],
    ['actor and matching hash', { actorId: first.actorId, payloadHash: forged.payloadHash }],
  ];
  for (const [label, delta] of bad) {
    await db.checkoutCommand.update({ where: { id: source.id }, data: { ...original, ...delta } });
    assert.equal(await indexReceipt(second, newer), false, label);
    assert.deepEqual(await event(c.id), { state: 'RUNNING', fence: 2, projected: false });
  }
  await db.checkoutCommand.update({ where: { id: source.id }, data: original });
  assert.equal(await indexReceipt(second, newer), true);
  assert.deepEqual(await event(c.id), { state: 'DONE', fence: 2, projected: true });
  console.log('PASS unsupported or absent command versions, identity and movement mismatches', bad.map(x => x[0]));

  const poison = await publish(await prepare());
  await db.checkoutCommand.updateMany({ where: { ...scoped, commandId: poison.commandId }, data: { payloadVersion: 3 } });
  for (let fence = 1; fence <= 5; fence++) {
    const attempt = await claim(first, poison.id, 150);
    assert.equal(attempt.fence, fence);
    assert.equal(await indexReceipt(first, attempt), false);
    assert.deepEqual(await event(poison.id), { state: 'RUNNING', fence, projected: false });
    await deadline(poison.id);
  }
  const unknown = await publish(await prepare());
  await db.checkoutCommand.updateMany({ where: { ...scoped, commandId: unknown.commandId }, data: { expectedRevision: null } });
  const healthy = await publish(await prepare());
  const business = async () => {
    const orderBy = { id: 'asc' as const };
    const rows = await db.$transaction([
      db.product.findMany({ orderBy }), db.productBatch.findMany({ orderBy }), db.stockBalance.findMany({ orderBy }),
      db.stockEntry.findMany({ orderBy }), db.receiptCostLayer.findMany({ orderBy }),
      db.inventoryTransaction.findMany({ orderBy }), db.purchaseLine.findMany({ orderBy }),
      db.receiptApproval.findMany({ orderBy }), db.receiptDelivery.findMany({ orderBy }),
      db.checkoutCommand.findMany({ orderBy }), db.order.findMany({ orderBy }), db.orderPayment.findMany({ orderBy }),
    ]);
    return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  };
  const before = await business();
  const cli = (actor: string, queue?: string) => {
    const proc = fork(require.resolve('../src/worker.ts'), [], {
      execArgv: ['--import', 'tsx'], env: { ...childEnv, PHARMACY_WORKER_ACTOR: actor, ...(queue ? { PHARMACY_WORKER_QUEUE: queue } : {}),
        PHARMACY_WORKER_TENANT: tenantId, PHARMACY_WORKER_STORE: storeId }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let diagnostic = '';
    for (const stream of [proc.stdout!, proc.stderr!]) stream.on('data', chunk => { diagnostic += String(chunk); });
    const ended = once(proc, 'close');
    const timer = setTimeout(() => { proc.kill('SIGKILL'); }, 15_000);
    void ended.finally(() => clearTimeout(timer));
    return { proc, ended, log: () => {
      for (const forbidden of [sensitive, runtime.href, tenantId, publisher.actorId, source.payloadHash,
        poison.id, unknown.id, healthy.id]) assert(!diagnostic.includes(forbidden));
      return diagnostic;
    } };
  };
  for (const [actor, queue] of [['', 'receipt-index'], [publisher.actorId, 'receipt-index'],
    [first.actorId, 'receipt-ocr'], [first.actorId, 'unknown-queue']]) {
    const worker = cli(actor, queue);
    assert.deepEqual(await worker.ended, [1, null]);
    assert.match(worker.log(), /Receipt worker stopped/);
    assert.deepEqual(await event(poison.id), { state: 'RUNNING', fence: 5, projected: false });
    for (const id of [unknown.id, healthy.id]) assert.deepEqual(await event(id), { state: 'READY', fence: 0, projected: false });
  }
  console.log('PASS CLI missing identity, absent report grant, disabled OCR and unknown queue refused before claim');
  const worker = cli(second.actorId);
  try {
    let complete = false;
    for (let i = 0; i < 100; i++) {
      if ((await event(healthy.id)).projected && (await event(poison.id)).state === 'DEAD'
          && (await event(unknown.id)).state === 'RUNNING'
          && worker.log().includes('Receipt projection skipped')) { complete = true; break; }
      await delay(80);
    }
    assert(complete);
  } finally {
    worker.proc.kill('SIGTERM');
    await worker.ended;
  }
  assert.deepEqual(await worker.ended, [0, null]);
  assert.match(worker.log(), /reached its attempt limit/);
  assert.match(worker.log(), /Receipt projection skipped/);
  assert.deepEqual(await event(poison.id), { state: 'DEAD', fence: 5, projected: false });
  assert.deepEqual(await event(unknown.id), { state: 'RUNNING', fence: 1, projected: false });
  assert.deepEqual(await event(healthy.id), { state: 'DONE', fence: 1, projected: true });
  const rows = await db.$queryRaw<{ n: number; private_text: boolean }[]>`
    SELECT (SELECT count(*)::int FROM receipt_posted_index) AS n,
      bool_or(position(${sensitive} in to_jsonb(e)::text)>0) AS private_text FROM receipt_posted_events e`;
  assert.deepEqual(rows, [{ n: 4, private_text: false }]);
  assert.equal(await db.receiptDelivery.count(), 6);
  assert.equal(await db.stockEntry.count(), 5);
  assert.equal(await db.orderPayment.count(), 0);
  assert.equal((await db.product.findUniqueOrThrow({ where: { id: productId } })).stockQuantity, 5);
  assert.equal(await business(), before);
  console.log('PASS CLI five leases DEAD, independent healthy projection, four unique indices, no private log or business change', before);
  await verifyReceiptPostings(db, observe, business);
}

if (process.argv[2] === 'publish') {
  assert.equal(process.env.AR13_TEST_OWNER, undefined);
  process.on('message', ({ scope, command }: { scope: RequestScope; command: Delivery }) => {
    tenant(scope, () => postDelivery(command)).then(() => process.send!('committed')).catch(() => process.exit(1));
  });
} else {
  const ownerUrl = new URL(process.env.AR13_TEST_OWNER!);
  assert.equal(ownerUrl.host, runtime.host);
  assert.equal(ownerUrl.pathname, runtime.pathname);
  assert.equal(ownerUrl.username, 'qa_owner');
  const db = new PrismaClient({ datasourceUrl: ownerUrl.href });
  main(db).catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
    await Promise.all([db.$disconnect(), basePrisma.$disconnect()]);
  });
}

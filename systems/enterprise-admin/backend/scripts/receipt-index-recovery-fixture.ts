import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Request, Response } from 'express';
import { PrismaClient, type Prisma } from '@prisma/client';
import { grantFixtureRole } from '../src/__tests__/helpers/live-role-fixture';
import { basePrisma } from '../src/lib/prisma';
import { hashPassword } from '../src/lib/password';
import { tenantContext, type TenantContextData } from '../src/lib/tenant.context';
import { authMiddleware } from '../src/middleware/auth.middleware';
import { setTenantContext } from '../src/middleware/tenant.middleware';
import { AuthService } from '../src/modules/auth/auth.service';
import { approveReceipt, createPurchaseLine, postDelivery } from '../src/modules/inventory/operations.service';
import { ReceivingDraftService } from '../src/modules/receiving-drafts/receiving-drafts.service';
import { markLedgerWriter } from '../src/platform/access/ledger-cutover';
import { LocalOriginalStore } from '../src/platform/storage/local-original-store';
import { claimReceipt, indexReceipt, renewReceiptLease } from '../src/platform/jobs/receipt-index';
import { inspectDeadReceiptIndex, lookupReceiptIndexRecovery, recoverDeadReceiptIndex } from '../src/platform/jobs/receipt-index-recovery';

type Input = Parameters<typeof recoverDeadReceiptIndex>[0];
type Actor = { tenantId: string; email: string; password: string };
type Tx = Prisma.TransactionClient;
const kind = 'RECEIPT_INDEX_RECOVERY';
const runtime = new URL(process.env.DATABASE_URL!);
const socket = runtime.searchParams.get('host')!;
assert.match(socket, /^\/[a-zA-Z0-9._/-]+\/phrc-[a-zA-Z0-9]+\/reports$/);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(runtime.href, 'postgresql://index_runtime@localhost/index_recovery_fixture?host=' + encodeURIComponent(socket));

async function session({ tenantId, email, password }: Actor) {
  // Exercise the actual password verification and signed request middleware.
  // The internal command has no server route or listening port.
  const workspace = { method: 'POST', path: '/auth/login', get: (key: string) => key === 'x-tenant-id' ? tenantId : undefined };
  let login: ReturnType<AuthService['login']> | undefined;
  await setTenantContext(workspace as unknown as Request, {} as Response, () => { login = new AuthService().login(email, password); });
  assert(login);
  const { accessToken } = await login;
  const req = { headers: { authorization: 'Bearer ' + accessToken }, get: () => undefined };
  let identity: TenantContextData | undefined;
  await authMiddleware(req as unknown as Request, {} as Response, () => { identity = tenantContext.getStore(); });
  assert(identity && identity.passwordAuthenticated && identity.requestPermissions?.includes('read:reports'));
  return identity;
}

async function until(check: () => Promise<boolean>) {
  for (let i=0; i<160; i++) { if (await check()) return; await delay(20); }
  throw Error('Did not reach the expected database barrier');
}

// The parent gets no success receipt. It kills only its disposable child once
// the DB independently exposes a committed command, then reauthenticates.
async function loseReply(db: PrismaClient, actor: Actor, request: Input) {
  const child = fork(__filename, ['lose'], {
    execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: { ...process.env, INDEX_TEST_OWNER: undefined, INDEX_ACTOR: JSON.stringify(actor), INDEX_INPUT: JSON.stringify(request) },
  });
  const exited = once(child, 'exit');
  try {
    await until(async () => (await db.checkoutCommand.count({ where: { kind, commandId: request.commandId,
      status: 'SUCCEEDED' } })) === 1);
  } finally { child.kill('SIGKILL'); await exited; }
  assert.deepEqual(await exited, [null, 'SIGKILL']);
}

async function exercise(db: PrismaClient) {
  const [server] = await db.$queryRaw<{ owned: boolean }[]>`SELECT inet_server_addr() IS NULL
    AND current_setting('listen_addresses')='' AND current_setting('data_directory')=${join(socket,'db')}
    AND current_user='fixture_owner' AND current_database()='index_recovery_fixture' AS owned`;
  assert(server.owned);
  const [permissions] = await basePrisma.$queryRaw<{ safe: boolean }[]>`SELECT current_user='index_runtime'
    AND NOT has_table_privilege('receipt_posted_index','UPDATE,DELETE,TRUNCATE')
    AND NOT has_table_privilege('audit_logs','UPDATE,DELETE,TRUNCATE') AS safe`;
  assert(permissions.safe);
  assert.equal(process.env.PHARMACY_RECEIPT_ORIGINAL_ROOT, join(socket, 'originals'));
  const tenant = () => db.tenant.create({ data: { name: 'Synthetic', plan: 'pro', slug: randomUUID() } });
  const tenantId = (await tenant()).id;
  const scope = { tenantId, storeId: tenantId };
  const operator = async (tenantId: string, reports = true) => {
    const email = randomUUID() + '@example.invalid', password = randomUUID();
    const user = await db.user.create({ data: { tenantId, fullName: 'Synthetic', email,
      passwordHash: await hashPassword(password) } });
    await grantFixtureRole(db, tenantId, user.id, reports ? ['read:reports', 'manage:reports']
      : ['read:reports', 'update:products', 'create:products']);
    return { tenantId, email, password, actorId: user.id };
  };
  const writer = await operator(tenantId, false), worker = { ...scope, actorId: writer.actorId };
  const first = await operator(tenantId), second = await operator(tenantId), outside = await operator((await tenant()).id);
  const a = await session(first), b = await session(second), foreign = await session(outside);
  const reader = await session(writer);
  assert(!reader.requestPermissions?.includes('manage:reports'));
  const reference = { ...scope, revisionId: randomUUID() };
  const store = await LocalOriginalStore.open(join(socket, 'originals'), 8_388_608);
  const original = readFileSync('../../../scripts/ocr-evaluation/vision/synthetic-conflicting.png');
  const digest = await store.put(reference, original);
  const draftId = randomUUID();
  const write = <T>(f: () => Promise<T>) => tenantContext.run({ ...worker, plan: 'pro' }, f);
  await write(() => ReceivingDraftService.save(draftId, writer.actorId, { expectedRevision: 0,
    payload: { title: 'Synthetic', lines: [{ id: randomUUID(), reviewed: false, fields: {
      productId: '', baseUnit: '', batchNumber: '', expiryDate: '', quantity: '', note: '',
    } }] } }));
  await db.receiptOriginalRevision.create({ data: { ...scope, id: reference.revisionId, draftId,
    draftRevision: 1, ownerId: writer.actorId, mediaType: 'image/png', state: 'READY', readyAt: new Date(), ...digest } });
  const customer = await db.customer.create({ data: { tenantId } });
  const product = await db.product.create({ data: { tenantId, name: 'Synthetic', sku: 'QA', retailPrice: '3.3001', costPrice: 1 } });
  const sale = await db.order.create({ data: { ...scope, customerId: customer.id, paymentStatus: 'paid', status: 'completed',
    totalAmount: '3.3001', payments: { create: { ...scope, method: 'CASH', amount: '3.3001' } },
    items: { create: { ...scope, productId: product.id, quantity: 1, unitPrice: '3.3001', netAmount: '3.3001' } } } });
  const location = await db.stockLocation.create({ data: { ...scope, code: 'QA', name: 'Synthetic' } });
  const add = async (batchNumber: string, rejected = 0, existing?: {id: string; revision: number}): Promise<Input> => {
    const line = existing ?? await write(() => createPurchaseLine({ commandId: randomUUID(), productId: product.id,
      stockLocationId: location.id, orderedQuantity: 1 }));
    const approval = await write(() => approveReceipt({ commandId: randomUUID(), purchaseLineId: line.id,
      lineRevision: line.revision, batchNumber, expiryDate: '2099-01-01T00:00:00Z', sourceRevision: 'synthetic',
      unitCost: '1', delivered: 1, released: 0, quarantined: 1 - rejected, pending: 0, rejected }));
    const sourceCommandId = randomUUID();
    const delivery = await write(() => postDelivery({ commandId: sourceCommandId, approvalId: approval.id }));
    return { commandId: randomUUID(), eventId: delivery.id, expectedFence: 5, sourceCommandId,
      action: 'RECOVER_RECEIPT_INDEX', reason: 'LOCAL_WORKER_RESTORED' };
  };
  const run = (who: TenantContextData, input: Input) => tenantContext.run(who, () => recoverDeadReceiptIndex(input));
  const lookup = (who: TenantContextData, input: Input) => tenantContext.run(who, () => lookupReceiptIndexRecovery(input));
  const inspect = (input: Input) => tenantContext.run(a, () => inspectDeadReceiptIndex(input.eventId));
  const denied = { statusCode: 403 }, ineligible = { errorCode: 'RECEIPT_INDEX_NOT_RECOVERABLE' };
  const already = { errorCode: 'RECEIPT_INDEX_ALREADY_PRESENT' };
  const conflict = { errorCode: 'COMMAND_PAYLOAD_CONFLICT' };
  const stopped = { errorCode: 'RECOVERY_HOLD' };
  const event = (eventId: string) => db.receiptPostedEvent.findUniqueOrThrow({ where: { eventId } });
  async function exhaust(input: Input) {
    const { eventId } = input;
    let stale;
    for (let fence=1; fence<=5; fence++) {
      const claim = await claimReceipt(worker, 5);
      assert(claim.status === 'CLAIMED');
      assert.equal(claim.lease.eventId, eventId);
      assert.equal(claim.lease.fence, fence);
      stale = claim.lease;
      await db.$queryRaw`SELECT 1 FROM pg_sleep(GREATEST(0.0, (SELECT EXTRACT(EPOCH FROM lease_until-clock_timestamp())::float8
        FROM receipt_posted_events WHERE event_id=${eventId}))+0.005)`;
    }
    assert(stale);
    await assert.rejects(run(a, input), ineligible); // expired but still RUNNING
    assert.equal((await claimReceipt(worker)).status, 'DEAD');
    assert.equal((await claimReceipt(worker)).status, 'IDLE');
    assert.equal((await event(eventId)).fence, 5);
    return stale;
  }
  // Place this command after the deterministic first page below.
  const lost = { ...await add('lost'), commandId: 'f0000000-0000-4000-8000-000000000001' };
  await assert.rejects(run(a, lost), ineligible);
  const expired = await exhaust(lost);
  const race = await add('race');
  await exhaust(race);
  const good = await add('healthy');
  const claim = await claimReceipt(worker);
  assert(claim.status === 'CLAIMED' && claim.lease.eventId === good.eventId);
  assert(await indexReceipt(worker, claim.lease));
  await assert.rejects(run(a, good), ineligible);
  assert.equal((await event(good.eventId)).state, 'DONE');
  assert.deepEqual(await inspect(lost), { eventId: lost.eventId, sourceCommandId: lost.sourceCommandId,
    expectedFence: 5, status: 'AWAITING_RECOVERY' });
  console.log('PASS real posted events, READY, expired RUNNING and DONE refused, five leases, DEAD, healthy worker sibling');

  const snapshot = async () => {
    const options = { orderBy: { id: 'asc' as const } };
    const rows = [
      await db.receiptPostedEvent.findMany({ orderBy: { eventId: 'asc' } }),
      await db.checkoutCommand.findMany({ ...options, where: { kind: { not: kind } } }),
      await db.receiptDelivery.findMany(options), await db.receiptApproval.findMany(options),
      await db.purchaseLine.findMany(options), await db.product.findMany(options), await db.productBatch.findMany(options),
      await db.inventoryTransaction.findMany(options), await db.stockEntry.findMany(options), await db.stockBalance.findMany(options),
      await db.receiptCostLayer.findMany(options), await db.order.findMany(options), await db.orderItem.findMany(options),
      await db.orderPayment.findMany(options), await db.receiptOriginalRevision.findMany(options),
      await db.receivingDraft.findMany(options), await db.receivingDraftRevision.findMany(),
    ];
    assert.deepEqual(await store.read(reference, digest), original);
    return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  };
  const before = await snapshot();
  const totals = async (expected: number) => {
    assert.equal(await db.receiptPostedIndex.count(), expected + 1); // includes the healthy projection
    assert.equal(await db.checkoutCommand.count({ where: { kind } }), expected);
    assert.equal(await db.auditLog.count({ where: { action: lost.action } }), expected);
    assert.equal(await snapshot(), before);
  };
  const unknown = { commandId: lost.commandId, status: 'UNKNOWN' };
  // The owner models a partially restored delivery in this isolated DB. Each
  // variant changes one fact. The application may neither repair nor trust it.
  const originalCommand = (input: Input) => db.checkoutCommand.findFirstOrThrow({
    where: { ...scope, kind: 'RECEIPT_DELIVERY', commandId: input.sourceCommandId } });
  const source = await originalCommand(lost), otherSource = await originalCommand(race);
  const result = source.result as Prisma.InputJsonObject;
  assert.equal(source.actorId, writer.actorId);
  assert.notEqual(source.payloadHash, otherSource.payloadHash);
  const forgedHash = createHash('sha256').update(JSON.stringify({ actorId: second.actorId, commandId: lost.sourceCommandId,
    expectedRevision: 0, kind: 'RECEIPT_DELIVERY', payload: { approvalId: result.approvalId },
    payloadVersion: 2, resultVersion: 2, storeId: tenantId, tenantId })).digest('hex');
  const drift = async (recovered: boolean) => {
    const variants: Prisma.CheckoutCommandUncheckedUpdateInput[] = [
      { payloadHash: otherSource.payloadHash }, { expectedRevision: 999 }, { orderId: sale.id },
      { actorId: second.actorId }, { result: { ...result, revision: 999 } },
      { result: { ...result, revision: String(result.revision) } }, { result: { ...result, extra: true } },
      { payloadVersion: 1 }, { payloadVersion: 3 }, { resultVersion: 1 }, { resultVersion: 3 },
      { expectedRevision: null }, { actorId: second.actorId, payloadHash: forgedHash },
    ];
    const where = { id: source.id };
    for (const data of variants) {
      const changed = await db.checkoutCommand.update({ where, data });
      assert.notDeepEqual(changed, source);
      await assert.rejects(inspect(lost), ineligible);
      await assert.rejects(run(a, lost), ineligible);
      if (recovered) await assert.rejects(lookup(a, lost), ineligible);
      else assert.deepEqual(await lookup(a, lost), unknown);
      assert.deepEqual(await originalCommand(lost), changed);
      const restored = await db.checkoutCommand.update({ where, data: {
        payloadHash: source.payloadHash, expectedRevision: source.expectedRevision, orderId: source.orderId,
        actorId: source.actorId, payloadVersion: source.payloadVersion, resultVersion: source.resultVersion, result } });
      assert.deepEqual(restored, source);
      await totals(recovered ? 1 : 0);
    }
    console.log('PASS', variants.length, 'delivery mismatches including unsupported versions and rehashed actor vs movement',
      recovered ? 'after recovery, no successful lookup or replay' : 'before recovery, no projection or receipt');
  };
  await drift(false);
  assert.deepEqual(await lookup(a, lost), unknown);
  await assert.rejects(run(foreign, lost), ineligible);
  await assert.rejects(run({ ...a, storeId: randomUUID() }, lost), denied);
  await assert.rejects(write(() => recoverDeadReceiptIndex(lost)), denied);
  await assert.rejects(run(reader, lost), denied);
  await assert.rejects(lookup(reader, lost), denied);
  await assert.rejects(tenantContext.run(reader, () => inspectDeadReceiptIndex(lost.eventId)), denied);
  for (const restricted of [{ ...a, requestPermissions: ['read:reports'] }, { ...a, requestPermissions: ['manage:reports'] },
    { ...a, passwordAuthenticated: false }, { ...a, requestPermissions: undefined }]) {
    await assert.rejects(run(restricted, lost), denied);
    await assert.rejects(lookup(restricted, lost), denied);
    await assert.rejects(tenantContext.run(restricted, () => inspectDeadReceiptIndex(lost.eventId)), denied);
  }
  await assert.rejects(run(a, { ...lost, sourceCommandId: race.sourceCommandId }), { errorCode: 'RECEIPT_INDEX_INCONSISTENT' });
  await totals(0);
  console.log('PASS password session, report reader alone, worker, narrowed request, cross-store, cross-tenant and source mismatch');
  const grant = async (action: string) => db.rolePermission.findFirstOrThrow({
    where: { roleId: 'qa-live-role-' + first.actorId, permission: { action, resource: 'reports' } },
    select: { roleId: true, permissionId: true } });
  const read = await grant('read'), manage = await grant('manage');
  const revoke = (tx: Tx, data: typeof manage) => tx.rolePermission.delete({ where: { roleId_permissionId: data } });
  const restore = (data: typeof manage) => db.rolePermission.create({ data });
  async function block(lock: (tx: Tx) => Promise<unknown>, waiting: string,
    after: (tx: Tx) => Promise<unknown>, rejection: object) {
    let action!: Promise<void>;
    await db.$transaction(async tx => {
      await lock(tx);
      action = assert.rejects(run(a, lost), rejection);
      action.catch(() => {}); // joined after releasing the lock
      await until(async () => (await tx.$queryRaw<{ waiting: boolean }[]>`
        SELECT EXISTS(SELECT FROM pg_locks l JOIN pg_stat_activity s ON l.pid=s.pid
          WHERE s.usename='index_runtime' AND NOT l.granted AND pg_backend_pid()=ANY(pg_blocking_pids(l.pid)) AND
            (CASE WHEN ${waiting} IN ('event-row','source-row') THEN l.locktype='transactionid'
              ELSE l.relation::regclass::text=${waiting} END)) AS waiting`)[0].waiting);
      await after(tx);
    });
    await action;
  }
  const hold = (tx: Tx) => tx.$executeRaw`COMMENT ON DATABASE index_recovery_fixture
    IS 'pharmacy-recovery-hold:v1:1111111111111111111111111111111111111111111111111111111111111111'`;
  await block(tx => tx.$executeRaw`LOCK TABLE receipt_posted_events IN ACCESS EXCLUSIVE MODE NOWAIT`,
    'receipt_posted_events', hold, stopped);
  await assert.rejects(run(a, lost), stopped);
  await assert.rejects(lookup(a, lost), stopped);
  await db.$transaction(async tx => {
    await tx.$executeRaw`LOCK TABLE receipt_posted_events IN ACCESS EXCLUSIVE MODE NOWAIT`;
    await tx.$executeRaw`COMMENT ON DATABASE index_recovery_fixture IS NULL`;
  });
  await totals(0);
  console.log('PASS hold committed during barrier wait, fresh blocked submission and lookup, no partial receipt');
  await block(tx => tx.$queryRaw`SELECT event_id FROM receipt_posted_events WHERE event_id=${lost.eventId} FOR UPDATE`,
    'event-row', tx => revoke(tx, manage), denied);
  await assert.rejects(run(a, lost), denied);
  await restore(manage);
  await block(tx => tx.$queryRaw`SELECT id FROM checkout_commands WHERE id=${source.id} FOR UPDATE`,
    'source-row', tx => revoke(tx, read), denied);
  await assert.rejects(inspect(lost), denied);
  await restore(read);
  await block(tx => tx.$executeRaw`LOCK TABLE receipt_posted_index IN SHARE MODE`, 'receipt_posted_index',
    tx => revoke(tx, read), denied);
  await restore(read);
  await block(tx => tx.$executeRaw`LOCK TABLE audit_logs IN SHARE MODE`, 'audit_logs', tx => revoke(tx, manage), denied);
  await restore(manage);
  await totals(0);
  console.log('PASS revocation at event row, original command, projection write and audit write each rolls back everything');
  async function rollback(inject: () => Promise<number>, clear: () => Promise<number>) {
    await inject();
    try { await assert.rejects(run(a, lost), /qa_index_fault/); }
    finally { await clear(); }
    await totals(0);
  }
  await rollback(() => db.$executeRaw`ALTER TABLE receipt_posted_index ADD CONSTRAINT qa_index_fault CHECK(false) NOT VALID`,
    () => db.$executeRaw`ALTER TABLE receipt_posted_index DROP CONSTRAINT qa_index_fault`);
  await rollback(() => db.$executeRaw`ALTER TABLE audit_logs ADD CONSTRAINT qa_index_fault CHECK(false) NOT VALID`,
    () => db.$executeRaw`ALTER TABLE audit_logs DROP CONSTRAINT qa_index_fault`);
  await rollback(() => db.$executeRaw`ALTER TABLE checkout_commands ADD CONSTRAINT qa_index_fault CHECK
      (kind <> 'RECEIPT_INDEX_RECOVERY' OR status <> 'SUCCEEDED') NOT VALID`,
    () => db.$executeRaw`ALTER TABLE checkout_commands DROP CONSTRAINT qa_index_fault`);
  console.log('PASS injected index, audit and final command write failures all leave zero recovery effects');

  await loseReply(db, first, lost);
  const again = await session(first);
  const confirmed = await lookup(again, lost);
  assert(confirmed.status === 'SUCCEEDED');
  assert.equal(confirmed.commandId, lost.commandId);
  const { eventId, sourceCommandId, reason, action, expectedFence } = lost;
  const { commandId, ...payload } = lost;
  const envelope = { ...scope, kind, commandId, payload, payloadVersion: 2, resultVersion: 2,
    expectedRevision: expectedFence, actorId: first.actorId };
  const keys = [...Object.keys(envelope), ...Object.keys(payload)].sort();
  assert.equal(confirmed.payloadHash, createHash('sha256').update(JSON.stringify(envelope, keys)).digest('hex'));
  const originalIndex = await db.receiptPostedIndex.findUniqueOrThrow({ where: { eventId } });
  const audit = await db.auditLog.findUniqueOrThrow({ where: { id: confirmed.result.auditId } });
  const indexedAt = originalIndex.indexedAt.toISOString();
  assert.deepEqual(confirmed.result, { eventId, sourceCommandId, expectedFence, indexedAt, auditId: audit.id });
  assert.deepEqual([audit.tenantId, audit.storeId, audit.userId, audit.commandId, audit.resourceId,
    audit.action, audit.reason, audit.resourceType],
  [tenantId, tenantId, first.actorId, lost.commandId, eventId, action, reason, 'receipt.posted.v1']);
  assert.deepEqual(JSON.parse(audit.oldValue!), { state: 'DEAD', fence: 5, sourceCommandId, indexed: false });
  assert.deepEqual(JSON.parse(audit.newValue!), { state: 'DEAD', fence: 5, sourceCommandId, indexed: true, indexedAt });
  assert.equal((await inspect(lost)).status, 'INDEX_PRESENT');
  await drift(true);
  assert.deepEqual(await lookup(again, lost), confirmed);
  assert.deepEqual(await Promise.all([run(a, lost), run(again, lost)]), [confirmed, confirmed]);
  assert.deepEqual(await lookup(b, lost), unknown);
  assert.deepEqual(await lookup(foreign, lost), unknown);
  await assert.rejects(run(b, lost), conflict);
  await assert.rejects(run(a, { ...lost, reason: 'INDEX_WRITE_RESTORED' }), conflict);
  await assert.rejects(lookup(a, { ...lost, eventId: race.eventId }), conflict);
  await assert.rejects(run(a, { ...lost, commandId: randomUUID() }), already);
  await assert.rejects(run(b, { ...lost, commandId: randomUUID() }), already);
  assert.equal(await renewReceiptLease(worker, expired, 10_000), false);
  assert.equal(await indexReceipt(worker, expired), false);
  assert.deepEqual(await db.receiptPostedIndex.findUnique({ where: { eventId } }), originalIndex);
  await totals(1);
  console.log('PASS SIGKILL after commit, password login, original receipt, concurrent replay, hash and actor restrictions, stale fence');
  await block(tx => tx.$executeRaw`LOCK TABLE checkout_commands IN SHARE MODE`,
    'checkout_commands', tx => revoke(tx, manage), denied);
  await assert.rejects(lookup(a, lost), denied);
  await restore(manage);
  const membership = await db.storeMembership.findFirstOrThrow({ where: { ...scope, userId: first.actorId } });
  await db.storeMembership.update({ where: { id: membership.id }, data: { revokedAt: new Date() } });
  await assert.rejects(lookup(a, lost), denied);
  await assert.rejects(run(a, race), denied);
  await db.storeMembership.update({ where: { id: membership.id }, data: { revokedAt: null } });
  assert.deepEqual(await lookup(again, lost), confirmed);
  await totals(1);
  console.log('PASS replay rechecks authority after command lock and current membership for every read and write');
  const other: Input = { ...race, commandId: randomUUID(), reason: 'INDEX_WRITE_RESTORED' };
  let concurrent!: Promise<PromiseSettledResult<Awaited<ReturnType<typeof run>>>[]>;
  await db.$transaction(async tx => {
    await tx.$queryRaw`SELECT event_id FROM receipt_posted_events WHERE event_id=${race.eventId} FOR UPDATE`;
    concurrent = Promise.allSettled([run(a, race), run(b, other)]);
    await until(async () => (await tx.$queryRaw<{ sessions: number }[]>`
      SELECT count(DISTINCT l.pid)::int AS sessions FROM pg_locks l JOIN pg_stat_activity s ON l.pid=s.pid
      WHERE s.usename='index_runtime' AND NOT l.granted AND l.locktype IN ('transactionid','tuple')`)[0].sessions === 2);
  });
  const outcomes = await concurrent;
  assert.equal(outcomes.filter(o => o.status === 'fulfilled' && o.value.status === 'SUCCEEDED').length, 1);
  assert.equal(outcomes.filter(o => o.status === 'rejected' && o.reason.errorCode === already.errorCode).length, 1);
  const winner = outcomes[0].status === 'fulfilled' ? first : second;
  const winningRequest = winner === first ? race : other;
  const winningTrail = await db.auditLog.findFirstOrThrow({ where: { action, resourceId: race.eventId } });
  assert.equal(winningTrail.commandId, winningRequest.commandId);
  assert.equal(winningTrail.userId, winner.actorId);
  assert.equal(winningTrail.reason, winningRequest.reason);
  assert.equal((await claimReceipt(worker)).status, 'IDLE');
  await totals(2);
  const facts = {
    events: await db.receiptPostedEvent.findMany({ select: { state: true, fence: true }, orderBy: { state: 'asc' } }),
    recoveryCommands: await db.checkoutCommand.count({ where: { kind, status: 'SUCCEEDED' } }),
    audits: await db.auditLog.count({ where: { action } }),
    indices: await db.receiptPostedIndex.count(),
    stockEntries: await db.stockEntry.count(),
    payments: await db.orderPayment.count(),
    originals: await db.receiptOriginalRevision.count(),
    snapshotBefore: before, snapshotAfter: await snapshot(),
  };
  assert.deepEqual(facts.events, [{ state: 'DEAD', fence: 5 }, { state: 'DEAD', fence: 5 }, { state: 'DONE', fence: 1 }]);
  assert.deepEqual([facts.recoveryCommands, facts.audits, facts.indices, facts.stockEntries, facts.payments, facts.originals],
    [2, 2, 3, 3, 1, 1]);
  console.log('PASS facts', JSON.stringify(facts));
  console.log('PASS two operators one winner, original commands, DEAD events, stock, sale, payment, draft and original bytes unchanged');

  // Simulate incomplete restore on the disposable DB after the clean snapshot.
  // Runtime has no DELETE permission. Missing history must not be "repaired".
  const inconsistent = { errorCode: 'RECEIPT_INDEX_INCONSISTENT' };
  const saved = await db.checkoutCommand.findFirstOrThrow({ where: { ...scope, kind, commandId: lost.commandId } });
  const savedResult = saved.result as Prisma.InputJsonObject;
  const contradictory = async () => {
    // All three rows are still present. A count-only inspector would report
    // success, and a fresh command would hide the mismatch as ALREADY_PRESENT.
    await assert.rejects(inspect(lost), inconsistent);
    await assert.rejects(run(b, { ...lost, commandId: randomUUID() }), inconsistent);
    assert.equal(await db.receiptPostedIndex.count({ where: { eventId } }), 1);
    assert.equal(await db.checkoutCommand.count({ where: { kind, commandId: lost.commandId } }), 1);
    assert.equal(await db.auditLog.count({ where: { resourceId: eventId, action } }), 1);
  };
  const auditChanges: Prisma.AuditLogUncheckedUpdateInput[] = [
    { userId: second.actorId }, { commandId: randomUUID() }, { reason: 'INDEX_WRITE_RESTORED' },
    { oldValue: audit.newValue }, { newValue: audit.oldValue },
  ];
  for (const data of auditChanges) {
    const where = { id: audit.id };
    assert.notDeepEqual(await db.auditLog.update({ where, data }), audit);
    await contradictory();
    await assert.rejects(lookup(a, lost), inconsistent);
    await assert.rejects(run(a, lost), inconsistent);
    assert.deepEqual(await db.auditLog.update({ where, data: {
      userId: audit.userId, commandId: audit.commandId, reason: audit.reason,
      oldValue: audit.oldValue, newValue: audit.newValue,
    } }), audit);
  }
  const receiptChanges: Prisma.CheckoutCommandUncheckedUpdateInput[] = [
    { payloadHash: otherSource.payloadHash }, { payloadVersion: 3 }, { resultVersion: 1 },
    { expectedRevision: 4 }, { orderId: sale.id }, { result: { ...savedResult, auditId: randomUUID() } },
    { result: { ...savedResult, indexedAt: '2000-01-01T00:00:00.000Z' } },
    { result: { ...savedResult, sourceCommandId: race.sourceCommandId } }, { result: { ...savedResult, extra: true } },
  ];
  for (const data of receiptChanges) {
    const where = { id: saved.id };
    assert.notDeepEqual(await db.checkoutCommand.update({ where, data }), saved);
    await contradictory();
    await assert.rejects(lookup(a, lost), data.payloadHash ? conflict : inconsistent);
    await assert.rejects(run(a, lost), data.payloadHash ? conflict
      : data.resultVersion ? { errorCode: 'COMMAND_UNKNOWN' } : inconsistent);
    assert.deepEqual(await db.checkoutCommand.update({ where, data: {
      payloadHash: saved.payloadHash, payloadVersion: saved.payloadVersion, resultVersion: saved.resultVersion,
      expectedRevision: saved.expectedRevision, orderId: saved.orderId, result: savedResult,
    } }), saved);
  }
  assert.deepEqual(await lookup(a, lost), confirmed);
  await totals(2);
  console.log('PASS audit and command content drift with all rows present', auditChanges.length, receiptChanges.length);
  // Partial restore: the command and audit agree on the wrong delivery.
  // Keep both original command identities and the original audit contents.
  {
    const evidence = async () => [
      await db.receiptPostedIndex.findMany({ orderBy: { eventId: 'asc' } }),
      await db.auditLog.findMany({ where: { action }, orderBy: { id: 'asc' } }),
      await db.checkoutCommand.findMany({ where: { kind }, orderBy: { id: 'asc' } }),
    ];
    const intact = await evidence();
    assert.deepEqual(await db.receiptPostedIndex.delete({ where: { eventId } }), originalIndex);
    const redirected = { ...savedResult, eventId: race.eventId, sourceCommandId: race.sourceCommandId };
    assert.deepEqual(await db.checkoutCommand.update({ where: { id: saved.id }, data: { result: redirected } }),
      { ...saved, result: redirected });
    assert.deepEqual(await db.auditLog.update({ where: { id: audit.id }, data: { resourceId: race.eventId } }),
      { ...audit, resourceId: race.eventId });
    const damaged = await evidence();
    assert.deepEqual(damaged.map(rows => rows.length), [2, 2, 2]);
    const outcome = async (op: Promise<{ status: string }>) =>
      op.then(value => value.status, (error: { errorCode?: string }) => error.errorCode);
    const states = [
      await outcome(inspect(lost)), await outcome(lookup(a, lost)),
      await outcome(run(a, lost)), await outcome(run(b, { ...lost, commandId: randomUUID() })),
    ];
    const after = await evidence();
    console.log('RECOVERY_LINKED_DRIFT', JSON.stringify({ states, counts: after.map(rows => rows.length) }));
    assert.deepEqual(states, Array(4).fill(inconsistent.errorCode));
    assert.deepEqual(after, damaged);
    assert.equal(await snapshot(), before);
    // A page of unrelated receipts must not hide the original hash. These
    // owner-only rows model a partial restore, never executed by the worker.
    const padding = Array.from({ length: 128 }, (_, i) => ({
      ...saved, id: randomUUID(), result: redirected,
      commandId: '00000000-0000-4000-8000-' + i.toString(16).padStart(12, '0'),
      payloadHash: createHash('sha256').update('unrelated-' + i).digest('hex'),
    }));
    assert.equal((await db.checkoutCommand.createMany({ data: padding })).count, padding.length);
    const paged = await evidence();
    assert.deepEqual(paged.map(rows => rows.length), [2, 2, 130]);
    await assert.rejects(inspect(lost), inconsistent);
    await assert.rejects(run(b, { ...lost, commandId: randomUUID() }), inconsistent);
    assert.deepEqual(await evidence(), paged);
    assert.equal((await db.checkoutCommand.deleteMany({
      where: { ...scope, kind, id: { in: padding.map(row => row.id) } },
    })).count, padding.length);
    assert.deepEqual(await evidence(), damaged);
    console.log('PASS original identity still blocks a misdirected event after 128 unrelated successes');
    await db.checkoutCommand.update({ where: { id: saved.id }, data: { result: savedResult } });
    await db.auditLog.update({ where: { id: audit.id }, data: { resourceId: eventId } });
    await db.receiptPostedIndex.create({ data: originalIndex });
    assert.deepEqual(await evidence(), intact);
    console.log('PASS misdirected receipt and audit cannot hide the original recovery or change either delivery');
  }
  await db.auditLog.update({ where: { id: audit.id }, data: { reason: 'WRONG_REASON' } });
  await assert.rejects(inspect(lost), inconsistent);
  await assert.rejects(lookup(a, lost), inconsistent);
  await assert.rejects(run(a, lost), inconsistent);
  await db.auditLog.delete({ where: { id: audit.id } });
  await assert.rejects(inspect(lost), inconsistent);
  await assert.rejects(lookup(a, lost), inconsistent);
  await assert.rejects(run(a, lost), inconsistent);
  await assert.rejects(run(a, { ...lost, commandId: randomUUID() }), inconsistent);
  await db.receiptPostedIndex.delete({ where: { eventId: race.eventId } });
  await assert.rejects(inspect(race), inconsistent);
  await assert.rejects(run(b, { ...other, commandId: randomUUID() }), inconsistent);
  assert.equal(await db.receiptPostedIndex.count(), 2);
  assert.equal(await db.auditLog.count({ where: { action } }), 1);
  assert.equal(await db.checkoutCommand.count({ where: { kind } }), 2);
  assert.equal(await snapshot(), before);
  await db.receiptPostedIndex.delete({ where: { eventId } });
  await assert.rejects(inspect(lost), inconsistent);
  await assert.rejects(run(a, { ...lost, commandId: randomUUID() }), inconsistent);
  assert.equal(await db.receiptPostedIndex.count(), 1);
  assert.equal(await db.checkoutCommand.count({ where: { kind } }), 2);
  console.log('PASS missing audit, missing index or only the command after partial restore never recreates work');

  // A partial restore can leave a successful command as the only witness.
  // Lose each pointer, substitute the other delivery, or lose both pointers.
  // The immutable command envelope and its intent digest still identify this delivery.
  const { eventId: eventInReceipt, sourceCommandId: sourceInReceipt, ...withoutLinks } = savedResult;
  assert.equal(eventInReceipt, eventId);
  assert.equal(sourceInReceipt, sourceCommandId);
  const damagedLinks: Prisma.InputJsonObject[] = [
    { ...savedResult, eventId: race.eventId },
    { ...withoutLinks, sourceCommandId },
    { ...withoutLinks, eventId },
    { ...savedResult, sourceCommandId: race.sourceCommandId },
    { ...withoutLinks, eventId: race.eventId, sourceCommandId: race.sourceCommandId },
    withoutLinks,
  ];
  for (const result of damagedLinks) {
    const where = { id: saved.id };
    const damaged = await db.checkoutCommand.update({ where, data: { result } });
    assert.notDeepEqual(damaged, saved);
    // Exercise every path before asserting so the failed run also records
    // whether a fresh command was able to project again. Only synthetic facts.
    const outcome = async (op: Promise<{ status: string }>) =>
      op.then(value => value.status, (error: { errorCode?: string }) => error.errorCode);
    const states = [
      await outcome(inspect(lost)), await outcome(lookup(a, lost)),
      await outcome(run(a, lost)), await outcome(run(b, { ...lost, commandId: randomUUID() })),
    ];
    const counts = [await db.receiptPostedIndex.count(), await db.auditLog.count({ where: { action } }),
      await db.checkoutCommand.count({ where: { kind } })];
    console.log('RECOVERY_ORPHAN', JSON.stringify({ states, counts }));
    assert.deepEqual(states, Array(4).fill(inconsistent.errorCode));
    assert.deepEqual(counts, [1, 1, 2]);
    assert.deepEqual(await db.checkoutCommand.findUniqueOrThrow({ where }), damaged);
    assert.equal(await snapshot(), before);
    assert.deepEqual(await db.checkoutCommand.update({ where, data: { result: savedResult } }), saved);
  }
  console.log('PASS six damaged recovery links block inspection, lookup, replay and re-projection without changes');

  // A legitimate all-rejected receipt has an explicit JSON null movement.
  const rejected = await add('entirely-rejected', 1);
  await exhaust(rejected);
  assert.equal((await db.receiptDelivery.findUniqueOrThrow({ where: { id: rejected.eventId } })).movementId, null);
  const rejectedBefore = await snapshot();
  assert.equal((await inspect(rejected)).status, 'AWAITING_RECOVERY');
  const rejection = await run(b, rejected);
  assert.equal(rejection.status, 'SUCCEEDED');
  assert.deepEqual(await lookup(b, rejected), rejection);
  assert.equal(await db.receiptPostedIndex.count({ where: { eventId: rejected.eventId } }), 1);
  assert.equal(await db.auditLog.count({ where: { action, resourceId: rejected.eventId } }), 1);
  assert.equal(await db.stockEntry.count(), facts.stockEntries);
  assert.equal(await snapshot(), rejectedBefore);
  console.log('PASS all-rejected delivery with null movement, one projection, no new stock or changed source data');

  // The owner appends only synthetic extra facts, never disables a trigger
  // or alters an original row. Keep prior proof intact even if a later
  // incomplete restore casts doubt on the delivery behind that proof.
  const sample = await db.inventoryTransaction.findFirstOrThrow({ where: { ...scope,
    sourceType: 'RECEIPT_DELIVERY', sourceId: good.eventId } });
  async function proofState() {
    return {
      baseline: await snapshot(),
      receipts: await db.receiptPostedIndex.findMany({ orderBy: { eventId: 'asc' } }),
      commands: await db.checkoutCommand.findMany({ where: { kind }, orderBy: { id: 'asc' } }),
      audits: await db.auditLog.findMany({ where: { action }, orderBy: { id: 'asc' } }),
    };
  }
  const anomalies = ['rejection-movement', 'duplicate-movement', 'offset-entries', 'duplicate-layer'] as const;
  for (const phase of ['before', 'after'] as const) {
    for (const anomaly of anomalies) {
      const request = await add(phase + '-' + anomaly, anomaly === 'rejection-movement' ? 1 : 0);
      await exhaust(request);
      assert.equal((await inspect(request)).status, 'AWAITING_RECOVERY');
      const indexed = phase === 'after';
      if (indexed) {
        const successful = await run(a, request);
        assert.equal(successful.status, 'SUCCEEDED');
        assert.deepEqual(await lookup(a, request), successful);
      }
      const delivery = await db.receiptDelivery.findUniqueOrThrow({ where: { id: request.eventId } });
      const { movementId } = delivery;
      assert.equal(movementId === null, anomaly === 'rejection-movement');
      if (anomaly === 'rejection-movement' || anomaly === 'duplicate-movement') {
        const row = movementId ? await db.inventoryTransaction.findUniqueOrThrow({ where: { id: movementId } }) : sample;
        await db.$transaction(async tx => {
          await markLedgerWriter(tx);
          await tx.inventoryTransaction.create({ data: { ...row, id: randomUUID(), sourceId: request.eventId,
            referenceId: request.eventId, commandId: request.sourceCommandId, sourceRevision: delivery.approvalId } });
        });
        assert.equal(await db.inventoryTransaction.count({ where: { ...scope, sourceType: 'RECEIPT_DELIVERY',
          sourceId: request.eventId } }), movementId ? 2 : 1);
      } else {
        assert(movementId);
        if (anomaly === 'offset-entries') {
          const row = await db.stockEntry.findFirstOrThrow({ where: { ...scope, movementId } });
          await db.stockEntry.createMany({ data: [-1, 1].map(delta => ({ ...row, id: randomUUID(), delta })) });
          assert.equal(await db.stockEntry.count({ where: { ...scope, movementId } }), 3);
        } else {
          const row = await db.receiptCostLayer.findFirstOrThrow({ where: { ...scope, movementId } });
          await db.receiptCostLayer.create({ data: { ...row, id: randomUUID() } });
          assert.equal(await db.receiptCostLayer.count({ where: { ...scope, movementId } }), 2);
        }
      }
      const partial = await proofState();
      await assert.rejects(inspect(request), ineligible);
      if (indexed) await assert.rejects(lookup(a, request), ineligible);
      else assert.deepEqual(await lookup(a, request), { commandId: request.commandId, status: 'UNKNOWN' });
      await assert.rejects(run(a, request), ineligible);
      await assert.rejects(run(b, { ...request, commandId: randomUUID() }), ineligible);
      assert.equal(await db.receiptPostedIndex.count({ where: { eventId: request.eventId } }), Number(indexed));
      assert.equal(await db.auditLog.count({ where: { action, resourceId: request.eventId } }), Number(indexed));
      assert.equal(await db.checkoutCommand.count({ where: { kind, commandId: request.commandId } }), Number(indexed));
      assert.deepEqual(await proofState(), partial);
    }
    console.log('PASS receipt posting contradictions refused', phase, 'recovery', anomalies.join(','));
  }

  // The line advances and its newer delivery finishes first. A former
  // receiver's access is unrelated to either current operator's authority.
  const line = await write(() => createPurchaseLine({ commandId: randomUUID(), productId: product.id,
    stockLocationId: location.id, orderedQuantity: 2 }));
  const older = await add('first-on-line', 0, line);
  await exhaust(older);
  const newer = await add('second-on-line', 0, { id: line.id, revision: line.revision + 1 });
  const current = await claimReceipt(worker);
  assert(current.status === 'CLAIMED' && current.lease.eventId === newer.eventId);
  assert.equal(await indexReceipt(worker, current.lease), true);
  assert.equal((await db.purchaseLine.findUniqueOrThrow({ where: { id: line.id } })).revision, line.revision + 2);
  const receiver = await db.storeMembership.findFirstOrThrow({ where: { ...scope, userId: writer.actorId } });
  await db.storeMembership.update({ where: { id: receiver.id }, data: { revokedAt: new Date() } });
  await assert.rejects(claimReceipt(worker), denied);
  const olderBefore = await snapshot();
  assert.equal((await inspect(older)).status, 'AWAITING_RECOVERY');
  let simultaneous!: typeof concurrent;
  await db.$transaction(async tx => {
    await tx.$queryRaw`SELECT event_id FROM receipt_posted_events WHERE event_id=${older.eventId} FOR UPDATE`;
    simultaneous = Promise.allSettled([run(a, older), run(again, older)]);
    // One operation waits on the event, the duplicate waits for the same
    // command identity. Neither uncommitted result can be returned early.
    await until(async () => {
      const [pressure] = await tx.$queryRaw<{ sessions: number; direct: number }[]>`
        SELECT count(DISTINCT l.pid)::int AS sessions,
          (count(DISTINCT l.pid) FILTER (WHERE pg_backend_pid()=ANY(pg_blocking_pids(l.pid))))::int AS direct
        FROM pg_locks l JOIN pg_stat_activity s ON l.pid=s.pid
        WHERE s.usename='index_runtime' AND NOT l.granted AND l.locktype='transactionid'`;
      return pressure.sessions === 2 && pressure.direct === 1;
    });
    assert.deepEqual(await lookup(a, older), { commandId: older.commandId, status: 'UNKNOWN' });
    assert.equal(await tx.receiptPostedIndex.count({ where: { eventId: older.eventId } }), 0);
    assert.equal(await tx.auditLog.count({ where: { action, resourceId: older.eventId } }), 0);
  });
  const answers = await simultaneous;
  const proof = await lookup(a, older);
  assert.equal(proof.status, 'SUCCEEDED');
  assert.deepEqual(answers, [{ status: 'fulfilled', value: proof }, { status: 'fulfilled', value: proof }]);
  assert.deepEqual(await lookup(b, older), { commandId: older.commandId, status: 'UNKNOWN' });
  assert.equal((await inspect(older)).status, 'INDEX_PRESENT');
  assert.equal(await db.checkoutCommand.count({ where: { kind, commandId: older.commandId } }), 1);
  assert.equal(await db.receiptPostedIndex.count({ where: { eventId: older.eventId } }), 1);
  assert.equal(await db.auditLog.count({ where: { action, resourceId: older.eventId } }), 1);
  assert.equal((await event(older.eventId)).state, 'DEAD');
  assert.equal((await event(newer.eventId)).state, 'DONE');
  assert.equal(await snapshot(), olderBefore);
  console.log('PASS later delivery first, former receiver, two first submissions with one key, in-flight UNKNOWN and one audited receipt');
}

async function main() {
  if (process.argv[2] === 'lose') {
    const identity = await session(JSON.parse(process.env.INDEX_ACTOR!));
    await tenantContext.run(identity, () => recoverDeadReceiptIndex(JSON.parse(process.env.INDEX_INPUT!)));
    await delay(10_000);
    throw Error('Child must be interrupted before acknowledging');
  }
  runtime.username = 'fixture_owner';
  assert.equal(runtime.href, process.env.INDEX_TEST_OWNER);
  const db = new PrismaClient({ datasourceUrl: runtime.href });
  try { await exercise(db); console.log('PASS index recovery complete'); }
  finally { await db.$disconnect(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => basePrisma.$disconnect());

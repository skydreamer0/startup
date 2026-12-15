// Fresh, socket-only PostgreSQL. The HTTP app runs as the normal restricted user;
// the fixture owner seeds synthetic identities and independently counts effects.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { isolated } from '../../scripts/recovery/owned-postgres-test.mjs';

const report = await isolated(process.argv[2], async ({ cluster, backend }) => {
  const pg = await cluster('recovery');
  const db = 'rc2_checkout_intent';
  const url = (user) => 'postgresql://' + user + '@localhost/' + db + '?host=' + encodeURIComponent(pg.s);
  await pg.create(db);
  await pg.migrate(db);
  await pg.sql(db, 'CREATE ROLE checkout_runtime LOGIN');
  for (const file of ['runtime-grants.sql', 'activate-inventory-ledger.sql']) {
    await pg.run('psql', [
      ...pg.args,
      '-Xq',
      '-v',
      'ON_ERROR_STOP=1',
      '-v',
      'runtime_role=checkout_runtime',
      '-d',
      db,
      '-f',
      join(backend, 'prisma/roles', file),
    ]);
  }
  Object.assign(process.env, {
    NODE_ENV: 'production',
    DATABASE_URL: url('checkout_runtime'),
    JWT_ACCESS_SECRET: randomUUID(),
    JWT_REFRESH_SECRET: randomUUID(),
    PHARMACY_POS_DURABLE_RECOVERY: '1',
  });
  const load = createRequire(join(backend, 'package.json'));
  const { PrismaClient } = load('@prisma/client'),
    owner = new PrismaClient({ datasourceUrl: url('fixture_owner') });
  const { prisma, basePrisma } = load('./src/lib/prisma.ts');
  const { createApp } = load('./src/app.ts');
  const { hashPassword } = load('./src/lib/password.ts');
  const { grantFixtureRole } = load('./src/__tests__/helpers/live-role-fixture.ts');
  const { checkoutPayloadHash } = load('./src/modules/pos/checkout-command.service.ts');
  await load('./src/platform/access/runtime-role.ts').assertRuntimeRole(basePrisma);
  const server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const api = 'http://127.0.0.1:' + server.address().port + '/api/v1/admin';
  async function call(path, token, body, code = 200, headers = {}) {
    const response = await fetch(api + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...headers,
      },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, code, path + ' ' + JSON.stringify(data.error));
    return response.ok ? data.data : data.error; // No active drawer is an explicit null.
  }
  try {
    const t = await owner.tenant.create({ data: { name: 'Synthetic RC2', slug: 'default', plan: 'pro' } });
    await owner.customer.create({ data: { tenantId: t.id, phone: 'WALK_IN' } });
    const user = async (name, grants) => {
      const password = randomUUID();
      const u = await owner.user.create({
        data: {
          tenantId: t.id,
          fullName: name,
          email: name + '@fixture.test',
          passwordHash: await hashPassword(password),
        },
      });
      await grantFixtureRole(owner, t.id, u.id, grants);
      const { accessToken } = await call('/auth/login', null, { email: u.email, password });
      return { id: u.id, token: accessToken };
    };
    const cashier = await user('cashier', ['manage:pos']),
      manager = await user('manager', ['manage:pos', 'manage:shifts']);
    const ct = cashier.token,
      mt = manager.token;
    await owner.$executeRaw`INSERT INTO store_policy_officers(tenant_id,store_id,actor_id,office,source)
      VALUES(${t.id},${t.id},${manager.id},'SUPERVISOR','synthetic')`;
    // Even before policy enrollment, durable checkout requires the actor's own drawer.
    const active = (token) => call('/pos/shift/active', token);
    const { id: shiftId, openedAt } = await owner.shift.create({ data: { tenantId: t.id, staffId: cashier.id } });
    assert.equal(await active(mt), null);
    const colleague = await owner.shift.create({
      data: { tenantId: t.id, staffId: manager.id, openedAt: new Date(openedAt.getTime() + 1) },
    });
    const other = await owner.store.create({ data: { tenantId: t.id, code: 'OTHER', name: 'Synthetic second store' } });
    const elsewhere = await owner.shift.create({
      data: { tenantId: t.id, storeId: other.id, staffId: cashier.id, openedAt: new Date(openedAt.getTime() + 2) },
    });
    assert.equal((await active(ct)).id, shiftId);
    assert.equal((await active(mt)).id, colleague.id);
    const product = await owner.product.create({
      data: { tenantId: t.id, sku: 'RC2', name: 'Synthetic product', retailPrice: 10, costPrice: 1 },
    });
    const scope = { tenantId: t.id, storeId: t.id, actorId: cashier.id };
    await load('./src/lib/tenant.context.ts').tenantContext.run(scope, () =>
      prisma.$transaction((tx) =>
        load('./src/lib/inventory-posting.ts').InventoryPostingService.receiveBatch(tx, {
          productId: product.id,
          batchNumber: 'LOT',
          expiryDate: '2099-01-01T00:00:00Z',
          quantity: 8,
          costPrice: 1,
          status: 'RELEASED',
        }),
      ),
    );
    const payload = (quantity = 1) => ({
      commandId: randomUUID(),
      shiftId,
      paymentMethod: 'CASH',
      cartItems: [{ productId: product.id, quantity }],
    });
    const intent = (p) => ({ commandId: p.commandId, shiftId, payloadVersion: 1, payloadHash: checkoutPayloadHash(p) });
    const initial = (await call('/pos/checkout-context', ct)).checkoutDraftWatermark;
    for (const drawer of [colleague, elsewhere]) {
      const sale = { ...payload(), shiftId: drawer.id };
      const key = { shiftId: drawer.id, payloadVersion: 1, payloadHash: checkoutPayloadHash(sale), payload: sale };
      const path = '/pos/checkout-intents/' + sale.commandId;
      await call('/pos/checkout-intents', ct, { ...key, commandId: sale.commandId, draftWatermark: initial }, 403);
      await call(path, ct, undefined, 404);
      await call(path + '/review', ct, { ...key, reason: 'UNKNOWN' }, 403);
    }
    assert.equal(await owner.checkoutCommand.count(), 0);
    assert.equal(await owner.order.count(), 0);
    assert.equal(await owner.orderPayment.count(), 0);
    assert.equal(await owner.saleBatchAllocation.count(), 0);
    assert.equal((await owner.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity, 8);
    const tickets = new Map();
    const reserve = async (p, watermark = initial, choice = {}) => {
      const row = await call('/pos/checkout-intents', ct, {
        ...intent(p),
        payload: p,
        draftWatermark: watermark,
        ...choice,
      });
      if (row.canSubmit) {
        assert.match(row.reservationToken, /^[a-f0-9]{64}$/);
        tickets.set(row.commandId, row.reservationToken);
      } else assert.equal(row.reservationToken, undefined);
      return row;
    };
    const post = (p, code = 201, reservation = true) =>
      call(
        '/pos/checkout',
        ct,
        p,
        code,
        reservation && tickets.has(p.commandId) ? { 'X-Checkout-Reservation': tickets.get(p.commandId) } : {},
      );
    const lookup = (id) => call('/pos/checkout-intents/' + id, ct);
    const ack = (p) =>
      call('/pos/checkout-intents/' + p.commandId + '/ack', ct, { payloadHash: intent(p).payloadHash });
    const resolve = (p, decision, token = mt, code = 200) =>
      call('/pos/checkout-reviews/' + p.commandId + '/resolve', token, { decision, note: '比對合成金流及原單' }, code);
    assert.equal((await call('/pos/checkout-context', ct)).canReconcileCheckout, false);
    assert.equal((await call('/pos/checkout-context', mt)).canReconcileCheckout, true);
    const old = payload(6);
    assert.equal((await post(old, 409, false)).code, 'CHECKOUT_RELOAD_REQUIRED');
    assert.equal((await lookup(old.commandId)).summary.totalAmount, '60');
    await resolve(old, 'NO_PAYMENT');
    const a = payload(),
      b = payload();
    const reserved = await Promise.all([reserve(a), reserve(b)]);
    assert.equal(reserved[0].commandId, reserved[1].commandId);
    assert.equal(reserved.filter((r) => r.canSubmit).length, 1);
    const p = reserved[0].commandId === a.commandId ? a : b;
    const loser = p.commandId === a.commandId ? b : a;
    assert.equal((await lookup(loser.commandId)).needsIdentification, true);
    assert.equal(reserved.find((r) => !r.canSubmit).needsIdentification, true);
    assert.equal(
      (await call('/pos/checkout-intents/' + loser.commandId + '/identify', ct, { originalCommandId: p.commandId }))
        .commandId,
      p.commandId,
    );
    assert.equal((await lookup(loser.commandId)).needsIdentification, false);
    assert.equal((await reserve(p)).canSubmit, false);
    assert.equal((await lookup(p.commandId)).reservationToken, undefined);
    assert(!JSON.stringify(await call('/pos/checkout-intents', ct)).includes(tickets.get(p.commandId)));
    const journal = await owner.checkoutCommand.findFirstOrThrow({
      where: { kind: 'POS_CHECKOUT_INTENT', commandId: p.commandId },
    });
    assert(!JSON.stringify(journal).includes(tickets.get(p.commandId)));
    await call('/pos/checkout', ct, p, 409, { 'X-Checkout-Reservation': p.commandId });
    await call('/pos/checkout', ct, p, 409, { 'X-Checkout-Reservation': '0'.repeat(64) });
    assert.equal((await lookup(p.commandId)).status, 'PREPARED');
    const racing = await Promise.all(
      [1, 2].map(() =>
        fetch(api + '/pos/checkout', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + ct,
            'Content-Type': 'application/json',
            'X-Checkout-Reservation': tickets.get(p.commandId),
          },
          body: JSON.stringify(p),
        }),
      ),
    );
    assert(racing.some((r) => r.status === 201) && racing.every((r) => [201, 409].includes(r.status)));
    const receipts = await Promise.all(racing.filter((r) => r.status === 201).map(async (r) => (await r.json()).data));
    assert.equal(new Set(receipts.map((r) => r.id)).size, 1);
    const saved = receipts[0];
    assert.deepEqual((await lookup(p.commandId)).result, saved);
    assert.deepEqual(await post(p, 201, false), saved);
    assert.equal((await call('/pos/checkout-intents', ct))[0].result.id, saved.id);
    assert.equal((await call('/pos/checkout-commands/' + p.commandId, mt)).status, 'UNKNOWN');
    await call('/pos/checkout-intents/' + p.commandId, mt, undefined, 404);
    // Conflict survives every client read until a supervisor verifies recorded payment.
    const freshAfterAck = (await ack(p)).checkoutDraftWatermark;
    const delayed = payload();
    const delayedMatch = await reserve(delayed);
    assert.equal(delayedMatch.needsIdentification, true);
    assert.equal(delayedMatch.commandId, p.commandId);
    assert.equal((await reserve(delayed, initial, { distinctFrom: p.commandId })).canSubmit, true);
    await resolve(delayed, 'NO_PAYMENT');
    const fresh = payload();
    const afterDecision = (await call('/pos/checkout-context', ct)).checkoutDraftWatermark;
    assert.equal((await reserve(fresh, afterDecision)).canSubmit, true);
    await resolve(fresh, 'NO_PAYMENT');
    assert.notEqual(freshAfterAck, initial);
    const multiple = payload();
    const alternatives = await reserve(multiple);
    assert.deepEqual(
      new Set(alternatives.possibleOriginals.map((c) => c.commandId)),
      new Set([p.commandId, fresh.commandId, delayed.commandId]),
    );
    assert.equal(
      (await call('/pos/checkout-intents/' + multiple.commandId + '/identify', ct, { originalCommandId: p.commandId }))
        .result.id,
      saved.id,
    );
    await call('/pos/checkout-intents', ct, { ...intent(multiple), payload: multiple, draftWatermark: 'invalid' }, 409);
    const changed = { ...p, paymentMethod: 'CARD' };
    assert.equal((await post(changed, 409, false)).code, 'COMMAND_PAYLOAD_CONFLICT');
    assert.equal((await lookup(p.commandId)).status, 'CONFLICT');
    assert.equal((await call('/pos/checkout-commands/' + p.commandId, ct)).status, 'CONFLICT');
    await resolve(p, 'ORIGINAL_VERIFIED', ct, 403);
    await resolve(p, 'NO_PAYMENT', mt, 409);
    assert.deepEqual((await call('/pos/checkout-reviews', mt))[0].originalOrder.payments, [
      { method: 'CASH', amount: '10' },
    ]);
    assert.equal((await resolve(p, 'ORIGINAL_VERIFIED')).result.id, saved.id);
    assert.equal((await lookup(p.commandId)).decision, 'ORIGINAL_VERIFIED');
    await post(changed, 409);
    assert.equal((await lookup(p.commandId)).status, 'RECONCILED');

    // External outcome uncertain with no committed order. Neither restart, old-client retries,
    // reporting nor review may post a new sale or hold an unrelated cart.
    const uncertain = payload(2);
    await reserve(uncertain);
    const { commandId, ...rest } = intent(uncertain);
    const reportUrl = '/pos/checkout-intents/' + commandId + '/review';
    assert.equal((await call(reportUrl, ct, { ...rest, reason: 'UNKNOWN' })).status, 'UNKNOWN');
    await post(uncertain, 409);
    const normal = payload(3);
    await reserve(normal);
    await post(normal);
    await ack(normal);
    await resolve(uncertain, 'ORIGINAL_VERIFIED', mt, 409);
    assert.equal((await resolve(uncertain, 'PAYMENT_VERIFIED')).status, 'RECONCILED');
    await post(uncertain, 409);
    assert.equal((await call(reportUrl, ct, { ...rest, reason: 'CONFLICT' })).decision, 'PAYMENT_VERIFIED');
    const unpaid = payload(2);
    await reserve(unpaid, (await call('/pos/checkout-context', ct)).checkoutDraftWatermark);
    assert.equal((await resolve(unpaid, 'NO_PAYMENT')).decision, 'NO_PAYMENT');
    await post(unpaid, 409);
    assert.equal((await call('/pos/checkout-intents', ct)).length, 0);
    assert.equal(await owner.order.count(), 2);
    assert.equal(await owner.orderPayment.count(), 2);
    assert.equal(await owner.saleBatchAllocation.count(), 2);
    assert.equal((await owner.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity, 4);
    assert.equal(await owner.auditLog.count({ where: { action: 'POS_CHECKOUT_RECOVERY', userId: manager.id } }), 6);
    // Exercise bytes in the old v1 command format without attributing the former
    // writer to a drawer owner when there was no enrolled cashier policy.
    const historical = payload();
    delete process.env.PHARMACY_POS_DURABLE_RECOVERY;
    const oldOrder = await post(historical, 201, false);
    process.env.PHARMACY_POS_DURABLE_RECOVERY = '1';
    assert.equal((await call('/pos/checkout-commands/' + historical.commandId, ct)).status, 'UNKNOWN');
    const manual = await reserve(historical, (await call('/pos/checkout-context', ct)).checkoutDraftWatermark);
    assert.equal(manual.status, 'CONFLICT');
    assert.equal(manual.result, undefined);
    assert.equal((await resolve(historical, 'ORIGINAL_VERIFIED')).result.id, oldOrder.id);
    assert.equal((await post(historical, 201, false)).id, oldOrder.id);
    assert.equal(await owner.order.count(), 3);
    assert.equal(await owner.orderPayment.count(), 3);
    assert.equal(await owner.saleBatchAllocation.count(), 3);
    assert.equal((await owner.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity, 3);
    assert.equal(await owner.auditLog.count({ where: { action: 'POS_CHECKOUT_RECOVERY', userId: manager.id } }), 7);
    // A never-enrolled store must not post a sale after its shift closes.
    // Force the stock wait and observe the actual blocker before closing.
    const delayedSubmit = payload(3);
    const freshWatermark = (await call('/pos/checkout-context', ct)).checkoutDraftWatermark;
    assert.equal((await reserve(delayedSubmit, freshWatermark)).canSubmit, true);
    const late = payload(2);
    assert.equal((await reserve(late, (await call('/pos/checkout-context', ct)).checkoutDraftWatermark)).canSubmit, true);
    let response;
    await owner.$transaction(async (lock) => {
      await lock.$queryRaw`SELECT id FROM products WHERE id = ${product.id} FOR UPDATE`;
      response = post(late, 409).then(
        () => null,
        (error) => error,
      );
      const deadline = Date.now() + 4000;
      for (;;) {
        const [waiter] = await lock.$queryRaw`
          SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND usename = 'checkout_runtime'
            AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
        if (waiter) break;
        assert.ok(Date.now() < deadline, 'checkout did not wait for the product');
        await new Promise((done) => setTimeout(done, 20));
      }
      const closed = await fetch(api + '/shifts/' + shiftId + '/close', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + mt },
        body: JSON.stringify({ closingCash: 50 }),
      });
      assert.equal(closed.status, 200);
      assert.equal((await closed.json()).data.status, 'CLOSED');
    }, { timeout: 8000 });
    const postError = await response;
    if (postError) throw postError;
    assert.equal(await active(ct), null);
    assert.equal((await active(mt)).id, colleague.id);
    assert.equal((await lookup(late.commandId)).decision, 'POST_REJECTED');
    await post(late, 409);
    // A different tab reserved while open but first submitted after close.
    await post(delayedSubmit, 400);
    assert.equal((await lookup(delayedSubmit.commandId)).decision, 'POST_REJECTED');
    await post(delayedSubmit, 409);
    assert.equal((await post(historical, 201, false)).id, oldOrder.id);
    assert.equal(await owner.order.count(), 3);
    assert.equal(await owner.orderPayment.count(), 3);
    assert.equal(await owner.saleBatchAllocation.count(), 3);
    assert.equal((await owner.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity, 3);
    await owner.$executeRaw`DELETE FROM store_policy_officers WHERE actor_id=${manager.id}`;
    await call('/pos/checkout-reviews', mt, undefined, 403);
    return {
      postgres: await pg.sql(db, 'SHOW server_version'),
      restrictedRuntime: true,
      activeShift: 'own open drawer only, null before open and after close',
      foreignDrawer: 'colleague and other store denied without posting',
      orders: 3,
      payments: 3,
      allocations: 3,
      endingStock: 3,
      reviewDecisions: 7,
      singleUsePermit: 'verified',
      olderUnattributedSale: 'supervisor verified',
      inFlightDraftAfterAck: 'identified',
      equalBasketNewCustomer: 'explicit',
      staleCheckout: 'blocked',
      revokedManager: 'denied',
      shiftClosedDuringStockWait: 'rejected',
      shiftClosedBeforeSubmit: 'rejected',
    };
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await basePrisma.$disconnect();
    await owner.$disconnect();
  }
});
console.log(JSON.stringify({ status: 'PASS', ...report, ownedClusterRemoved: true }));

// Local-only final RC acceptance driver. No existing database, user token, external endpoint, or live store is an input.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, mkdir, mkdtemp, realpath, copyFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createHash, randomBytes, randomUUID as uuid } from 'node:crypto';

// Pass extracted ZIP directories, the independently recorded manifest digest,
// an existing output parent, and the installed Chrome executable.
const [candidateDir, legacyDir, expectedManifest, outputParent, browserPath] = process.argv.slice(2);
assert.equal(
  process.argv.length,
  7,
  'Usage: <candidate-kit> <19fe60d-kit> <candidate-manifest-sha256> <output-parent> <chrome>',
);
assert.match(expectedManifest, /^[a-f0-9]{64}$/);
assert(
  !Object.keys(process.env).some((k) => k === 'DATABASE_URL' || k.startsWith('PG') || k.startsWith('PHARMACY_')),
  'Run with a clean environment',
);
process.umask(0o077);
process.env.PHARMACY_QA_TMPDIR = '/private/tmp';
const checkout = await realpath(candidateDir),
  legacy = await realpath(legacyDir),
  chrome = await realpath(browserPath);
const qa = await mkdtemp(join(await realpath(outputParent), 'business-day-'));
const root = join(checkout, 'systems/enterprise-admin'),
  back = join(root, 'backend'),
  recovery = join(root, 'scripts/recovery');
const bin = join(checkout, 'native-tools/postgres/bin');
assert.equal(await realpath(process.execPath), await realpath(join(checkout, 'native-tools/node/bin/node')));
const systemCheckout = fileURLToPath(new URL('../../', import.meta.url));
const trustedRecovery = join(systemCheckout, 'scripts/recovery');
const exec = promisify(execFile);
for (const [kit, digest] of [
  [checkout, expectedManifest],
  [legacy, 'a808891560aab963f14c7b20c5e1c72feadd7d471166b2c4ad4e9cbd7ba6d492'],
]) {
  const manifest = await readFile(join(kit, 'native-kit.json'));
  assert.equal(createHash('sha256').update(manifest).digest('hex'), digest);
  await exec('/usr/bin/python3', [
    '-IB',
    '-c',
    'import json,pathlib,sys;sys.path.insert(0,sys.argv[1]);import native_seal;k=pathlib.Path(sys.argv[2]);native_seal.verify(k,json.loads((k/"native-kit.json").read_text()))',
    trustedRecovery,
    kit,
  ]);
}
const { sourceSha: sourceSHA, portableTree } = JSON.parse(await readFile(join(checkout, 'native-kit.json'), 'utf8'));
const req = createRequire(join(back, 'package.json')),
  posReq = createRequire(import.meta.url);
const mod = (f) => import(pathToFileURL(join(recovery, f)));
const { withTlsExpiry } = await mod('native-private-https.fixture.mjs');
const { isolated, testEnv } = await mod('owned-postgres-test.mjs');
const uid = () => uuid(),
  password = () => randomBytes(32).toString('base64url');
const res = await isolated(bin, async ({ cluster, base }) => {
  const source = await cluster('source'),
    db = 'ph_rc2_browser',
    owner = 'fixture_owner',
    runtime = 'pharmacy_runtime';
  await source.create(db);
  await source.migrate(db);
  const ownerDsn = (u) => 'postgresql://' + u + '@localhost/' + db + '?host=' + encodeURIComponent(source.s);
  const sql = (f, vars = {}) =>
    source.run(
      'psql',
      [
        ...source.args,
        '-Xq',
        '-v',
        'ON_ERROR_STOP=1',
        '-d',
        db,
        ...Object.entries(vars).flatMap(([k, v]) => ['-v', k + '=' + v]),
        '-f',
        f,
      ],
      { PHARMACY_RUNTIME_PASSWORD: password() },
    );
  for (const f of ['local-compose-login.sql', 'runtime-grants.sql'])
    await sql(join(back, 'prisma/roles', f), { runtime_role: runtime });
  const installSql = join(base, 'install-sql');
  await mkdir(installSql, { mode: 0o700 });
  await copyFile(join(recovery, 'rc1-clean-writer.sql'), join(installSql, 'rc1-clean-writer.sql'));
  await copyFile(
    join(back, 'prisma/roles/activate-inventory-ledger.sql'),
    join(installSql, 'activate-inventory-ledger.sql'),
  );
  await sql(join(installSql, 'rc1-clean-writer.sql'), { runtime_role: runtime });
  const staff = async (f, input, args = []) => {
    const cp = spawn(process.execPath, [join(recovery, f), ...args], {
      cwd: back,
      env: { ...testEnv, DATABASE_URL: ownerDsn(owner) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    cp.stdout.on('data', (x) => (output += x));
    cp.stderr.resume();
    const wait = once(cp, 'close');
    cp.stdin.end(JSON.stringify(input));
    const [exit] = await wait;
    assert.equal(exit, 0, 'Offline setup helper ' + f + ' rejected the generated synthetic input');
    return JSON.parse(output);
  };
  const t = uid(),
    reader = uid(),
    loc = uid(),
    make = (name, profile) => ({ email: name + '@example.test', password: password(), id: uid(), profile });
  const supervisor = make('qa-supervisor', 'SUPERVISOR'),
    cashier = make('qa-cashier', 'CASHIER');
  assert.equal(
    (
      await staff('first-store-admin.cjs', {
        tenantId: t,
        adminId: reader,
        storeName: 'Synthetic QA single store',
        adminName: 'Setup reader',
        adminEmail: 'qa-setup@example.test',
        password: password(),
      })
    ).status,
    'CREATED',
  );
  await sql(join(recovery, 'provision-first-location.sql'), {
    tenant_id: t,
    store_id: t,
    location_id: loc,
    location_code: 'QA',
    location_name: 'QA Shelf',
  });
  for (const [i, s] of [supervisor, cashier].entries()) {
    assert.equal(
      (
        await staff(
          'enroll-store-operator.cjs',
          {
            tenantId: t,
            storeId: t,
            readerId: reader,
            userId: s.id,
            email: s.email,
            fullName: 'Synthetic ' + i,
            password: s.password,
            operationId: uid(),
            profile: s.profile,
            reason: 'isolated combined RC acceptance',
            confirmation: 'ENROLL:' + t + ':' + s.id + ':' + s.profile,
          },
          ['ENROLL'],
        )
      ).status,
      'ENROLLED',
    );
  }
  await sql(join(recovery, 'appoint-store-policy-officer.sql'), {
    tenant_id: t,
    store_id: t,
    actor_id: supervisor.id,
    operation_id: uid(),
    expected_office: 'NONE',
    new_office: 'OWNER',
    reason: 'isolated explicit store officer authority',
  });
  const originals = join(base, 'originals');
  await mkdir(originals, { mode: 0o700 });
  Object.assign(process.env, {
    PHARMACY_POS_DURABLE_RECOVERY: '1',
    NODE_ENV: 'production',
    DATABASE_URL: ownerDsn(runtime),
    JWT_ACCESS_SECRET: password(),
    JWT_REFRESH_SECRET: password(),
    PHARMACY_RECEIPT_ORIGINAL_ROOT: originals,
  });
  for (const key of [
    'PHARMACY_FINANCE_PROFILE',
    'PHARMACY_RETURN_RELEASE_POLICY',
    'PHARMACY_RECOVERY_GENERATION',
    'PHARMACY_RECOVERY_READ_GRANTS',
  ])
    assert.equal(process.env[key], undefined);
  const { createServer } = await import('node:http');
  let handler = (rq, rs) => {
    rs.statusCode = 503;
    rs.end('Starting');
  };
  const server = createServer((rq, rs) => handler(rq, rs));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  Object.assign(process.env, { URL: origin, FRONTEND_URL: origin, CORS_ORIGIN: origin });
  const { basePrisma } = req('./dist/lib/prisma.js'),
    { assertRuntimeRole } = req('./dist/platform/access/runtime-role.js'),
    { prepareRecoveryRuntime } = req('./dist/platform/recovery/runtime-hold.js');
  const express = req('express'),
    app = express(),
    api = req('./dist/app.js').createApp(await prepareRecoveryRuntime(basePrisma, {}));
  await assertRuntimeRole(basePrisma);
  app.use('/api', (rq, rs, next) => {
    rq.url = '/api' + rq.url;
    api(rq, rs, next);
  });
  let legacyStatic = false,
    dropAfterPost = false,
    dropBeforePost = false,
    checkoutRequests = 0;
  // Real socket fault injection before Express dispatch or after its actual response is available.
  const production = app;
  let dropAfterId;
  let budget = 0;
  function route(rq, rs) {
    if (rq.url.startsWith('/api/v1/admin/pos/')) {
      budget++;
      rs.on('finish', () => {
        if (rs.statusCode >= 400)
          console.log('POS response', rq.method, rq.url.replace(/[a-f0-9-]{36}/g, 'id'), rs.statusCode);
      });
    }
    if (rq.method === 'POST' && rq.url === '/api/v1/admin/pos/checkout') {
      checkoutRequests++;
      if (dropBeforePost) {
        rq.socket.destroy();
        return;
      }
      if (dropAfterPost) {
        dropAfterPost = false;
        rs.end = function (body) {
          dropAfterId = JSON.parse(body).data.id;
          rs.flushHeaders();
          rs.write('{', () => rq.socket.destroy());
          return this;
        };
      }
    }
    production(rq, rs);
  }
  const oldPOS = join(legacy, 'systems/enterprise-admin/pos-ui/dist');
  const oldStatic = express.static(oldPOS);
  app.use('/pos', (rq, rs, next) => (legacyStatic ? oldStatic(rq, rs, next) : next()));
  for (const [path, f] of [
    ['/pos', 'pos-ui'],
    ['', 'admin-ui'],
  ]) {
    const dir = join(root, f, 'dist');
    app.use(path || '/', express.static(dir));
    app.get(path ? /^\/pos(?:\/.*)?$/ : /^(?!\/api(?:\/|$)).*/, (rq, rs) => rs.sendFile(join(dir, 'index.html')));
  }
  let browser;
  handler = route;
  try {
    const call = async (path, token, method = 'GET', body, expected = 200) => {
      const r = await fetch(origin + '/api/v1/admin' + path, {
        method,
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          Origin: origin,
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      });
      const resp = await r.json();
      // Never surface raw bodies (could contain keys or private details).
      assert.equal(
        r.status,
        expected,
        method + ' ' + path.replace(/[0-9a-f-]{36}/g, '<fixture>') + ' ' + (resp?.error?.code ?? ''),
      );
      return resp.data;
    };
    browser = await posReq('@playwright/test').chromium.launch({
      executablePath: chrome,
      headless: true,
      args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'],
    });
    const adminCtx = await browser.newContext(),
      admin = await adminCtx.newPage();
    admin.setDefaultTimeout(10000);
    await admin.goto(origin + '/login');
    await admin.locator('#login-email').fill(supervisor.email);
    await admin.locator('#login-password').fill(supervisor.password);
    const al = admin.waitForResponse((r) => r.url() === origin + '/api/v1/admin/auth/login');
    await admin.locator('#login-submit').click();
    let adminToken = (await (await al).json()).data.accessToken;
    await admin.goto(origin + '/store-policy');
    await admin.getByLabel('本次異動原因').fill('Synthetic RC proposal');
    await admin.getByRole('button', { name: '儲存為新提案' }).click();
    const enable = admin.getByRole('button', { name: /核准並啟用/ });
    await enable.waitFor();
    await admin.getByLabel('本次異動原因').fill('Synthetic store owner approval');
    await enable.click();
    await admin.getByText(/^已啟用：/).waitFor();
    const policy = await call('/organization/operating-policy', adminToken);
    assert.equal(policy.active.rules.refund.windowDays, 7);
    assert.equal(policy.active.rules.returns.release, false);
    const posCtx = await browser.newContext(),
      pos = await posCtx.newPage();
    await pos.goto(origin + '/pos/');
    await pos.getByRole('button', { name: /密碼登入/ }).click();
    await pos.getByPlaceholder('電子信箱').fill(cashier.email);
    await pos.locator('input[type=password]').fill(cashier.password);
    const pl = pos.waitForResponse((r) => r.url() === origin + '/api/v1/admin/auth/login');
    await pos.getByRole('button', { name: /登入 →/ }).click();
    assert.equal((await pl).status(), 200);
    await pos.waitForFunction(() => !!localStorage.getItem('pos_accessToken'));
    const cashToken = await pos.evaluate(() => localStorage.getItem('pos_accessToken'));
    const actual = new URL(pos.url()).pathname;
    console.log('POS authorized landing:', actual);
    assert(actual.startsWith('/pos'), 'POS returned to unrelated Admin after login');

    const product = await call(
      '/inventory/products',
      adminToken,
      'POST',
      { sku: 'RC2-SYN', name: '合成藥局商品', costPrice: 5, retailPrice: 10 },
      201,
    );
    const post = (p, b) => call('/inventory/operations/' + p, adminToken, 'POST', b);
    const purchase = await post('purchase-lines', {
      commandId: uid(),
      productId: product.id,
      stockLocationId: loc,
      orderedQuantity: 30,
    });
    const approval = await post('receipt-approvals', {
      commandId: uid(),
      purchaseLineId: purchase.id,
      lineRevision: 1,
      batchNumber: 'SYN-LOT',
      expiryDate: '2099-01-01T00:00:00.000Z',
      delivered: 30,
      released: 30,
      quarantined: 0,
      pending: 0,
      rejected: 0,
      unitCost: '5.0000',
      sourceRevision: 'SYNTHETIC',
    });
    await post('deliveries', { commandId: uid(), approvalId: approval.id });
    const sh = await openDrawerViaAdmin(admin, origin, cashier.id, 100);
    assert.equal((await call('/pos/checkout-context', cashToken)).checkoutRecoveryVersion, 2);
    await pos.goto(origin + '/pos/');
    pos.setDefaultTimeout(6000);
    const card = (p) => p.getByTestId('product-card-' + product.id);
    const add = async (p, qty, touch = false) => {
      for (let i = 0; i < qty; i++) {
        if (touch) await card(p).tap();
        else await card(p).click();
      }
      await p.getByTestId('cart-checkout-button').click();
      await p.getByTestId('payment-tendered-input').fill(String(qty * 10));
    };
    const pay = (p) => p.getByTestId('payment-confirm-button').click();
    const next = async (p) => {
      await p.getByTestId('receipt-next-button').click();
      await p.getByTestId('receipt-modal').waitFor({ state: 'detached' });
    };
    const check = async (count, stock) => {
      assert.equal(await source.sql(db, 'SELECT count(*) FROM orders'), String(count));
      assert.equal(await source.sql(db, 'SELECT count(*) FROM order_payments'), String(count));
      assert.equal(
        await source.sql(db, "SELECT count(*) FROM checkout_commands WHERE kind='POS_CHECKOUT'"),
        String(count),
      );
      assert.equal(await source.sql(db, "SELECT stock_quantity FROM products WHERE sku='RC2-SYN'"), String(stock));
    };
    const login = async (p, who) => {
      await p.goto(origin + '/pos/');
      await p.getByRole('button', { name: /密碼登入/ }).click();
      await p.getByPlaceholder('電子信箱').fill(who.email);
      await p.locator('input[type=password]').fill(who.password);
      await p.getByRole('button', { name: /登入 →/ }).click();
      await p.waitForFunction(() => !!localStorage.getItem('pos_accessToken'));
    };
    const secondCtx = await browser.newContext({ viewport: { width: 1100, height: 850 }, hasTouch: true }),
      second = await secondCtx.newPage();
    await second.goto(origin + '/pos/login');
    const code = second.getByRole('textbox', { name: '員工條碼 / 員工代碼' });
    await code.focus();
    const cdp = await secondCtx.newCDPSession(second);
    let staffPosts = 0;
    second.on('request', (r) => {
      if (r.method() === 'POST' && r.url().endsWith('/pos/staff-login')) staffPosts++;
    });
    await cdp.send('Input.imeSetComposition', { text: '合成店員', selectionStart: 4, selectionEnd: 4 });
    assert.equal(await code.inputValue(), '合成店員');
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 229,
      nativeVirtualKeyCode: 229,
    });
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 229,
      nativeVirtualKeyCode: 229,
    });
    assert.equal(staffPosts, 0);
    await cdp.send('Input.insertText', { text: '合成店員' });
    const staffReply = second.waitForResponse((r) => r.url().endsWith('/pos/staff-login'));
    await second.keyboard.press('Enter');
    assert.equal((await staffReply).status(), 401);
    assert.equal(staffPosts, 1);
    await login(second, cashier);
    // Preload actual installed 19fe60d bytes into a tab sharing storage with the new POS.
    legacyStatic = true;
    const oldTab = await posCtx.newPage();
    await oldTab.goto(origin + '/pos/');
    await add(oldTab, 1);
    legacyStatic = false;
    const rejected = oldTab.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/pos/checkout'),
    );
    await pay(oldTab);
    const rejectedReply = await rejected;
    assert.equal(rejectedReply.status(), 409);
    assert.equal((await rejectedReply.json()).error.code, 'CHECKOUT_RELOAD_REQUIRED');
    await check(0, 30);
    // Refresh installs the new code, which imports the previous tab's frozen command to the server.
    await oldTab.reload();
    await oldTab.getByRole('button', { name: '結束此購物車，保留對帳紀錄' }).click();
    await oldTab
      .getByRole('button', { name: '結束此購物車，保留對帳紀錄' })
      .waitFor({ state: 'hidden', timeout: 5000 })
      .catch(async (err) => {
        console.log('after leave', await oldTab.getByTestId('checkout-recovery').innerText());
        throw err;
      });
    await oldTab.close();
    await pos.reload();
    await card(pos).waitFor();
    await check(0, 30);
    // Local write failure occurs before any submission.
    await add(pos, 2);
    const postsBefore = checkoutRequests;
    await pos.evaluate(() => {
      const store = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k, v) {
        if (k.startsWith('pos-checkout-intent-v1:')) throw new DOMException('Full', 'QuotaExceededError');
        return store.call(this, k, v);
      };
    });
    await pay(pos);
    await pos.getByText(/本次操作未完成/).waitFor();
    assert.equal(checkoutRequests, postsBefore);
    await check(0, 30);
    await pos.reload();
    // Real response lost after commit. A fresh authenticated browser automatically finds the original without local storage.
    await add(pos, 2);
    dropAfterPost = true;
    await pay(pos);
    await pos.getByTestId('receipt-modal').waitFor();
    assert(dropAfterId);
    assert.equal(checkoutRequests, postsBefore + 1);
    await check(1, 28);
    await second.reload();
    await second.getByTestId('receipt-modal').waitFor();
    assert.equal(
      await second.getByTestId('receipt-modal').innerText(),
      await pos.getByTestId('receipt-modal').innerText(),
    );
    await next(pos);
    await next(second);
    await check(1, 28);
    await card(second)
      .getByText(/帳面 28 件/)
      .waitFor();
    // Same cashier on two browser profiles freezes the same cart at the same time. Only one checkout reaches posting.
    // Respect the unchanged per-IP 120/min limit while exercising multiple profiles from one loopback sender.
    const refill = async () => {
      if (budget > 55) {
        console.log('waiting for existing POS budget', budget);
        await new Promise((done) => setTimeout(done, 61500));
        budget = 0;
      }
    };
    await refill();
    const lagCtx = await browser.newContext(),
      lag = await lagCtx.newPage();
    await login(lag, cashier);
    await add(lag, 3);
    const raceStart = checkoutRequests;
    await second.evaluate(() => {
      window.trustedFixtureTouch = false;
      document.addEventListener(
        'touchstart',
        (e) => {
          if (e.isTrusted) window.trustedFixtureTouch = true;
        },
        { once: true },
      );
    });
    await Promise.all([add(pos, 3), add(second, 3, true)]);
    assert(await second.evaluate(() => window.trustedFixtureTouch));
    await Promise.all([pay(pos), pay(second)]);
    const collision = (p) => p.getByRole('button', { name: '另一筆交易，保留本購物車' });
    const winner = await Promise.race(
      [pos, second].map(async (p) => {
        await p.getByTestId('receipt-modal').waitFor();
        return p;
      }),
    );
    const loser = winner === pos ? second : pos;
    await collision(loser).waitFor();
    assert.equal(await loser.getByTestId('receipt-modal').count(), 0);
    assert.equal(checkoutRequests, raceStart + 1);
    await check(2, 25);
    await next(winner);
    await collision(loser).click();
    await loser.getByTestId('cart-checkout-button').click();
    await loser.getByTestId('payment-tendered-input').fill('30');
    await pay(loser);
    // If the winner changed state after the first identification prompt, read back the updated choice.
    await Promise.race([collision(loser).waitFor(), loser.getByTestId('receipt-modal').waitFor()]);
    if (await collision(loser).isVisible()) {
      await collision(loser).click();
      await loser.getByTestId('cart-checkout-button').click();
      await loser.getByTestId('payment-tendered-input').fill('30');
      await pay(loser);
    }
    await next(loser);
    await check(3, 22);
    // Third device froze the identical cart before either reservation and submits only after BOTH were acknowledged.
    await pay(lag);
    await collision(lag).waitFor();
    await check(3, 22);
    const choices = lag.getByRole('button', { name: '同一位顧客的同筆交易，查回原單' });
    assert.equal(await choices.count(), 2);
    await choices.last().click();
    await lag.getByTestId('receipt-modal').waitFor();
    await next(lag);
    await check(3, 22);
    await lagCtx.close();
    // Socket loss before dispatch leaves a reserved intent. Cross-device discovery and supervisor reconciliation remain scoped.
    await refill();
    await add(pos, 4);
    dropBeforePost = true;
    await pay(pos);
    await pos.getByRole('button', { name: '結束此購物車，保留對帳紀錄' }).click();
    dropBeforePost = false;
    await second.reload();
    await second
      .getByText(/已登記，待確認/)
      .first()
      .waitFor();
    assert.equal(await second.getByRole('button', { name: '主管付款對帳' }).count(), 0);
    assert.equal((await call('/pos/checkout-intents', cashToken)).length, 2);
    const outstanding = (await call('/pos/checkout-intents', cashToken)).find((x) => x.status === 'PREPARED');
    await call(
      '/pos/checkout-reviews/' + outstanding.commandId + '/resolve',
      cashToken,
      'POST',
      { decision: 'NO_PAYMENT', note: 'fixture' },
      403,
    );
    await add(second, 5);
    await pay(second);
    await next(second);
    await check(4, 17);
    const managerCtx = await browser.newContext(),
      manager = await managerCtx.newPage();
    await login(manager, supervisor);
    await manager.getByRole('button', { name: '主管付款對帳', exact: true }).click();
    await manager.getByLabel('待對帳交易').selectOption(outstanding.commandId);
    await manager.getByLabel('核對結果').selectOption('NO_PAYMENT');
    await manager.getByLabel('對帳依據').fill('合成對帳：本筆未收款，已核對現金與原單');
    await manager.getByRole('button', { name: '確認並記錄對帳' }).click();
    await manager.getByText('已儲存對帳結果。').waitFor();
    assert.equal((await call('/pos/checkout-intents/' + outstanding.commandId, cashToken)).decision, 'NO_PAYMENT');
    assert.equal(
      await source.sql(
        db,
        "SELECT count(*) FROM audit_logs WHERE command_id='" +
          outstanding.commandId +
          "' AND action='POS_CHECKOUT_RECOVERY' AND reason='合成對帳：本筆未收款，已核對現金與原單'",
      ),
      '1',
    );
    const { checkoutPayloadHash } = req('./dist/modules/pos/checkout-payload-hash.js');
    const payload = {
      commandId: uid(),
      shiftId: sh.id,
      paymentMethod: 'CASH',
      cartItems: [{ productId: product.id, quantity: 6 }],
    };
    const intent = {
      draftWatermark: (await call('/pos/checkout-context', cashToken)).checkoutDraftWatermark,
      payload,
      observedTotal: '60',
      commandId: payload.commandId,
      shiftId: sh.id,
      payloadHash: checkoutPayloadHash(payload),
      payloadVersion: 1,
    };
    await withTlsExpiry(
      { recovery, app },
      async ({ request, dropNextResponseAtExpiry, enable, status, wasResponseHeld }) => {
        const route = '/api/v1/admin/pos/';
        const held = await request('POST', route + 'checkout-intents', cashToken, intent);
        assert(held.body.data.canSubmit);
        await dropNextResponseAtExpiry();
        await assert.rejects(request('POST', route + 'checkout', cashToken, payload, held.body.data.reservationToken), {
          code: 'ECONNRESET',
        });
        assert(wasResponseHeld());
        assert.equal((await status()).status, 'LAN_OFF');
        await check(5, 11);
        await enable();
        const lookup = await request('GET', route + 'checkout-intents/' + payload.commandId, cashToken);
        assert.equal(lookup.body.data.status, 'SUCCEEDED');
        assert.equal(lookup.body.data.payloadHash, intent.payloadHash);
        const original = lookup.body.data.result;
        assert.equal(original.totalAmount, '60');
        assert.equal((await request('POST', route + 'checkout', cashToken, payload)).body.data.id, original.id);
        await check(5, 11);
      },
    );
    await refill();
    const suspended = {
      tenantId: t,
      storeId: t,
      readerId: reader,
      userId: cashier.id,
      profile: 'CASHIER',
      operationId: uid(),
      reason: 'isolated checkout-recovery revocation',
      confirmation: 'SUSPEND:' + t + ':' + cashier.id + ':CASHIER',
    };
    assert.equal((await staff('enroll-store-operator.cjs', suspended, ['SUSPEND'])).status, 'SUSPENDED');
    await call('/pos/checkout-intents/' + payload.commandId, cashToken, 'GET', undefined, 401);
    const denied = pos.waitForResponse((r) => r.url().startsWith(origin + '/api/') && r.status() === 401);
    await pos.reload({ waitUntil: 'domcontentloaded' }).catch((err) => {
      if (!/aborted|interrupted/i.test(String(err))) throw err;
    });
    await denied;
    await pos.waitForURL('**/pos/login');
    assert(await pos.evaluate(() => !localStorage.getItem('pos_accessToken')));
    await manager.reload();
    await manager.getByRole('button', { name: '主管付款對帳', exact: true }).click();
    await manager.getByLabel('待對帳交易').waitFor();
    assert.equal((await call('/pos/checkout-context', adminToken)).canReconcileCheckout, true);
    await check(5, 11);
    await managerCtx.close();
    await secondCtx.close();
    return {
      sourceSHA,
      manifestSHA256: expectedManifest,
      portableTree,
      chrome: browser.version(),
      postgres: await source.sql(db, 'SHOW server_version'),
      legacy: '19fe60d',
      revokedCashierRead401: true,
      supervisorContinues: true,
      chromeCdpComposition: '合成店員',
      trustedTouchEmulation: true,
      crossProfileStock: 28,
      cashierAndSupervisorLogin: true,
      legacyTabRefused: true,
      importedLegacyRecord: true,
      browserStorageFailureBeforePost: true,
      automaticOriginalAfterLostAck: true,
      restoredAcrossProfiles: true,
      simultaneousProfilesOnePost: true,
      unrelatedCartSucceeded: true,
      authorizedReconciliation: true,
      privateTlsExpiryAfterCommit: true,
      sameBasketDifferentCustomer: true,
      delayedAcrossTwoAcknowledgements: true,
      totalOrders: 5,
      totalPayments: 5,
      closingStock: 11,
    };
  } finally {
    if (browser) await browser.close();
    if (server) {
      server.closeAllConnections();
      await new Promise((ok) => server.close(ok));
    }
    await basePrisma.$disconnect();
  }
});
const evidence = { ...res, createdClustersRemoved: true };
await writeFile(join(qa, 'result.json'), JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ output: qa, ...evidence }));
async function openDrawerViaAdmin(admin, origin, employeeId, opening) {
  await admin.goto(origin + '/shifts');
  await admin.getByRole('button', { name: '+ 開班', exact: true }).click();
  await admin.getByPlaceholder('輸入員工 ID').fill(employeeId);
  const form = admin.locator('form').filter({ has: admin.getByPlaceholder('輸入員工 ID') });
  await form.locator('input[type=number]').fill(String(opening));
  const posted = admin.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/shifts'));
  await form.getByRole('button', { name: '確認開班' }).click();
  const r = await posted;
  assert.equal(r.status(), 201, 'genuine supervisor opening assigned staff shift');
  return (await r.json()).data;
}

// Actions-only, synthetic-only exact-head acceptance for Issue #47.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { verifyMigration } from './order-sequence-migration.mjs';
import { verifyIntegratedMigrations } from './integration-migrations.mjs';

export const databaseName = 'checkout_order_sequence_ci';
export const databaseUrl = `postgresql://test@127.0.0.1:55436/${databaseName}`;
const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(backend, '../../..');
const nativeFile = 'src/__tests__/order-sequence.integration.test.ts';
export const commandCases = [
  "'default payment and Unicode note' matches the backend/browser normalization v1 contract",
  "'ordered discounts and split payments' matches the backend/browser normalization v1 contract",
  'returns the same original result to concurrent copies of one command with only one sale',
  'replays the original result before changed shift, price, stock and refund checks',
  'freezes v1 HTTP checkout, replay, lookup and refund receipt fields across additive migrations',
  'returns HTTP 409 for a changed committed payload with no additional writes',
  'normalizes defaults consistently between direct calls and HTTP without merging/reordering lines',
  'isolates lookup and replay by tenant, using only the existing POS permission',
  'chooses one committed payload winner for concurrent different payloads on the same key',
  'allows only one distinct command to buy the last unit',
  'reports an uncommitted claim as UNKNOWN without mistaking it for failure or confirmation',
  'rolls back all writes after an injected CheckoutCommand.createMany failure, then reuses the original command',
  'rolls back all writes after an injected Product.updateMany failure, then reuses the original command',
  'rolls back all writes after an injected ProductBatch.updateMany failure, then reuses the original command',
  'rolls back all writes after an injected Order.create failure, then reuses the original command',
  'rolls back all writes after an injected Order.findFirst failure, then reuses the original command',
  'rolls back all writes after an injected InventoryTransaction.create failure, then reuses the original command',
  'rolls back all writes after an injected SaleBatchAllocation.createMany failure, then reuses the original command',
  'rolls back all writes after an injected CheckoutCommand.updateMany failure, then reuses the original command',
  'rolls back stock, order/items and command when PostgreSQL rejects a payment record',
  'rolls back after a real process crash before commit and recovers in a new process',
  'recovers a committed lost response after the command service process exits and restarts',
  'enforces tenant/order/result identity constraints in PostgreSQL',
  'withholds inconsistent restored receipts without editing a sale or retrying the effect',
];
export const stockCases = [
  "binds the immutable unpaid acknowledgement to one actor, order, price and movement across simultaneous submissions",
  "does not consume an order number, stock, a command key or CRM counters for a changed quote or actor",
  "requires live roles after posting and will not disclose or replay an order across actors in the same store",
  "rejects a batch already expired on the independent DB clock despite an earlier application date",
  "rolls back POS after the last allocation crosses the local expiry boundary",
  "rolls back order after the last allocation crosses the local expiry boundary",
  "retains the original POS response when replayed on the expiry day",
  "bounds the CRM totalSpent increment inside the stock transaction",
  "bounds the CRM purchaseCount increment inside the stock transaction",
  "keeps the four-place sale exact or rolls back every write when an integer CRM aggregate cannot represent it",
  "persists an actual two-lot split for POS and reads it through a fresh DB client",
  "persists an actual two-lot split for order and reads it through a fresh DB client",
  "skips expired, expiry-day, quarantined and blocked batches for POS",
  "skips expired, expiry-day, quarantined and blocked batches for order",
  "rejects QUARANTINE-only stock without leaving any sale writes",
  "rejects BLOCKED-only stock without leaving any sale writes",
  "rejects EXPIRED-only stock without leaving any sale writes",
  "rejects TODAY-only stock without leaving any sale writes",
  "stops expiry-day stock at Taipei midnight rather than UTC midnight",
  "rechecks quarantine eligibility after selection",
  "rechecks midnight eligibility after selection",
  "rolls back POS stock, order, movements and the first allocation when the next allocation fails",
  "rolls back order stock, order, movements and the first allocation when the next allocation fails",
  "defaults unreviewed batches to quarantine and rejects unknown/month-only expiry inputs",
  "preserves referenced zero-stock batches and enforces allocation references and positive quantities in PostgreSQL",
  "warns before expiry through day 30 and omits zero stock and day 31",
  "does not register a refund for an uncollected general order with a real sale allocation",
  "rechecks the first policy activation while a v1 refund waits for the order (revoked=false)",
  "rechecks the first policy activation while a v1 refund waits for the order (revoked=true)",
  "keeps product, lot, OUT movements and allocations unchanged after a money-only refund",
  "rejects repeat refunds without adding stock or replacing the first reason and original discount note",
  "allows only one concurrent refund status transition after both read completed",
  "does not fabricate stock receipt or allocations for a historical untraceable order",
  "rejects a refund from another tenant",
  "rejects refunding pending orders without changing stock",
  "rejects refunding cancelled orders without changing stock",
  "rejects aggregate duplicate demand in POS without partial writes",
  "rejects aggregate duplicate demand in order without partial writes",
  "allows only one buyer of the last unit when POS races POS",
  "allows only one buyer of the last unit when POS races order",
  "shares batch availability between duplicate POS lines while preserving discounts",
  "rolls back stock, batches and movements when order creation fails",
  "rolls back product stock when batches cannot cover the sale",
  "rejects a batch changed after selection without overwriting its new quantity",
  "rolls back an earlier product debit if a later product has insufficient stock",
  "rejects invalid service-level quantity 0",
  "rejects invalid service-level quantity -1",
  "rejects invalid service-level quantity 1.5",
  "rejects invalid service-level quantity 2147483648",
  "rejects a product from another tenant without debiting either tenant",
  "locks multiple products consistently even when carts use opposite order",
];
export const mockCases = [
  "rejects missing-version package and reserved commands before a transaction can claim inventory",
  "throws 400 when shift is not OPEN",
  "throws 400 when product has insufficient stock",
  "creates order with correct totalAmount after discount",
  "uses shift.staffId when salesStaffId not provided",
  "rejects customer IDs outside the current tenant before creating an order",
];

export const suites = {
  native: { file: nativeFile, count: 11 },
  command: { file: 'src/__tests__/checkout-command.integration.test.ts', count: commandCases.length },
  stock: { file: 'src/__tests__/stock-contention.integration.test.ts', count: stockCases.length },
  mock: { file: 'src/__tests__/pos.checkout.test.ts', count: mockCases.length },
};
export const nativeCases = ['allocates distinct numbers to simultaneous different commands on different stock', 'separates simultaneous commands on opposite sides of Taipei midnight', 'reads the numbering date after earlier stock work instead of freezing arrival time', 'replays the immutable number after midnight and changed price and closed shift', 'rolls back a claimed number and all sale effects on late failure', 'allows 99999 once then explicitly rejects overflow without rollback gaps or wrapping', 'isolates counters and permits the same printed number in different tenants', 'database uniqueness rejects another order with the same tenant and number', 'fresh FEFO checks reject an expiring batch after the injected clock crosses midnight', 'reads persisted today orders at both Taipei midnight boundaries', 'isolates persisted today orders by tenant and optional shift'];

export const caseTitles = Object.freeze({ native: nativeCases, command: commandCases, stock: stockCases, mock: mockCases });
for (const tests of Object.values(caseTitles)) Object.freeze(tests);

export function assertConnection(env) {
  // Narrower harness guard: no ambient URL, parameters, password, or alternate DB.
  assert.equal(env.ORDER_SEQUENCE_DATABASE_URL, databaseUrl);
  assert.equal(env.DATABASE_URL, databaseUrl);
}

export function assertService(info, network, container) {
  assert.equal(info.Id, container);
  assert.equal(info.Config.Image, 'postgres:15-alpine');
  assert.equal(info.State.Running, true);
  assert.equal(info.HostConfig.Privileged, false);
  assert.equal(info.HostConfig.NetworkMode, network);
  assert.match(network, /^github_network_[a-f0-9]+$/);
  assert.deepEqual(Object.keys(info.NetworkSettings.Networks), [network]);
  const bindings = { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '55436' }] };
  assert.deepEqual(info.HostConfig.PortBindings, bindings);
  assert.deepEqual(info.NetworkSettings.Ports, bindings);
  assert.ok(info.Config.Env.includes('POSTGRES_USER=test'));
  assert.ok(info.Config.Env.includes(`POSTGRES_DB=${databaseName}`));
  assert.ok(info.Config.Env.includes('POSTGRES_HOST_AUTH_METHOD=trust'));
  assert.equal(info.Config.Env.some(value => /^POSTGRES_PASSWORD=.+/.test(value)), false);
  assert.equal(info.Mounts.some(mount => mount.Type === 'bind'), false);
  return { container, image: info.Image, network, bindings, authentication: 'trust in disposable service only' };
}

export function assertReport(report, kind) {
  const { count, file } = suites[kind];
  assert.equal(report.success, true);
  assert.equal(report.numTotalTests, count);
  assert.equal(report.numPassedTests, count);
  for (const key of ['numFailedTests', 'numPendingTests', 'numTodoTests']) assert.equal(report[key], 0);
  assert.equal(report.testResults.length, 1);
  const suite = report.testResults[0];
  assert.equal(suite.status, 'passed');
  assert.ok(suite.name.endsWith(file));
  assert.equal(suite.assertionResults.length, count);
  // Exact published case inventory: wrong, substituted or duplicate titles must fail
  // in all four suites, even when the successful test count has the right value.
  assert.deepEqual(suite.assertionResults.map(test => test.title).sort(), [...caseTitles[kind]].sort());
  assert.ok(suite.assertionResults.every(test => test.status === 'passed'));
  return suite.assertionResults.map(({ title, status, duration }) => ({ title, status, duration }));
}

export function probeOriginalGuard(source) {
  const start = source.indexOf('// No ambient DB fallback.');
  const end = source.indexOf('const fault =');
  assert.ok(start >= 0 && end > start, 'The original guard must remain identifiable');
  const guard = source.slice(start, end);
  const cases = [
    ['valid exact URL', databaseUrl, databaseUrl, true],
    ...[
      ['localhost rejected', databaseUrl.replace('127.0.0.1', 'localhost')],
      ['password rejected', databaseUrl.replace('test@', 'test:test@')],
      ['missing port rejected', databaseUrl.replace(':55436', '')],
      ['wrong user rejected', databaseUrl.replace('test@', 'postgres@')],
      ['wrong prefix rejected', databaseUrl.replace(databaseName, 'test_db')],
      ['wrong protocol rejected', databaseUrl.replace('postgresql:', 'postgres:')],
    ].map(([name, url]) => [name, url, url, false]),
    ['different URL envs rejected', databaseUrl, `${databaseUrl}_other`, false],
  ];
  return cases.map(([name, optIn, ambient, expected]) => {
    let accepted = true;
    try {
      vm.runInNewContext(guard, { URL, process: { env: {
        ORDER_SEQUENCE_DATABASE_URL: optIn, DATABASE_URL: ambient,
      } } }, { timeout: 1000 });
    } catch { accepted = false; }
    assert.equal(accepted, expected, name);
    return { name, accepted, status: 'passed', scope: 'static original guard; no database connection' };
  });
}

async function main(mode) {
  assert.ok(['preflight', 'run', 'cleanup'].includes(mode));
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
  assert.match(process.version, /^v22\./);
  assert.match(process.env.ORDER_SEQUENCE_QA_HEAD || '', /^[a-f0-9]{40}$/);
  assert.match(process.env.ORDER_SEQUENCE_QA_CONTAINER || '', /^[a-f0-9]{64}$/);
  for (const key of ['GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT']) assert.match(process.env[key] || '', /^\d+$/);
  assertConnection(process.env);
  assert.equal(fs.existsSync(path.join(backend, '.env')), false, 'No ambient backend .env');
  const evidence = path.join(process.env.RUNNER_TEMP, `order-sequence-qa-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`);
  fs.mkdirSync(evidence, { recursive: true });
  const save = (name, value) => fs.writeFileSync(path.join(evidence, name), `${JSON.stringify(value, null, 2)}\n`);
  const read = name => JSON.parse(fs.readFileSync(path.join(evidence, name), 'utf8'));
  const run = (command, args, options = {}) => {
    const result = spawnSync(command, args, { cwd: backend, env: process.env, encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024, ...options });
    assert.equal(result.error, undefined, `${command} failed to finish`);
    assert.equal(result.signal, null, `${command} was interrupted`);
    assert.equal(result.status, 0, `${command} failed: ${result.stderr}`);
    return result.stdout.trim();
  };
  const git = (...args) => run('git', ['-C', root, ...args]);
  assert.equal(git('rev-parse', 'HEAD'), process.env.ORDER_SEQUENCE_QA_HEAD);
  assert.equal(git('status', '--porcelain'), '', 'Exact-head checkout must remain clean');
  const container = process.env.ORDER_SEQUENCE_QA_CONTAINER;
  const info = JSON.parse(run('docker', ['inspect', container]))[0];
  const service = assertService(info, process.env.ORDER_SEQUENCE_QA_NETWORK, container);
  const network = JSON.parse(run('docker', ['network', 'inspect', service.network]))[0];
  assert.equal(network.Driver, 'bridge');
  assert.deepEqual(Object.keys(network.Containers), [container], 'Dedicated job network must contain only its service');
  const identity = {
    head: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}'),
    workflowSha: process.env.GITHUB_SHA, event: process.env.GITHUB_EVENT_NAME,
    runId: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT,
    service, database: databaseName, node: process.version,
  };
  // The maintenance connection is a local socket inside this verified service only.
  const sql = (database, statement) => run('docker', ['exec', container, 'psql', '-X', '-w', '-v', 'ON_ERROR_STOP=1', '-qAt', '-U', 'test', '-d', database, '-c', statement]);
  const tables = () => sql(databaseName, "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename").split('\n').filter(Boolean);
  const counts = () => Object.fromEntries(tables().filter(name => name !== '_prisma_migrations').map(name => {
    assert.match(name, /^[a-z_]+$/);
    return [name, Number(sql(databaseName, `SELECT count(*) FROM public."${name}"`))];
  }));
  const requireZero = value => assert.ok(Object.values(value).every(count => count === 0), 'All business tables must contain zero rows');

  if (mode === 'preflight') {
    assert.equal(fs.existsSync(path.join(evidence, 'ownership.json')), false, 'Never reuse a prior fixture');
    save('source.json', { ...identity, parents: git('cat-file', '-p', 'HEAD').split('\n').filter(line => line.startsWith('parent ')).map(line => line.slice(7)) });
    save('network.json', { service, members: Object.keys(network.Containers), driver: network.Driver });
    const files = ['.github/workflows/ci.yml', ...[...Object.values(suites).map(suite => suite.file), 'src/modules/pos/checkout.service.ts', 'src/modules/pos/order-number.ts', 'src/lib/business-day.ts', 'src/lib/batch-expiry.ts', 'src/lib/inventory-posting.ts', 'src/lib/prisma.ts', 'prisma/schema.prisma', 'prisma/migrations/20261009010000_taipei_order_sequence/migration.sql', 'prisma/diagnostics/preflight-order-numbers.sql', 'package.json', 'package-lock.json', 'scripts/order-sequence-ci.mjs', 'scripts/order-sequence-migration.mjs', 'scripts/integration-migrations.mjs'].map(file => `systems/enterprise-admin/backend/${file}`)];
    save('source-hashes.json', Object.fromEntries(files.map(file => [file, createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex')])));
    save('guard.json', { url: databaseUrl, equalEnvironmentUrls: true, probes: probeOriginalGuard(fs.readFileSync(path.join(backend, nativeFile), 'utf8')) });
    assert.deepEqual(tables(), [], 'Refuse a previously used service database; never reset it');
    save('ownership.json', { ...identity, initialPublicTables: [], syntheticOnly: true });
    console.log('Preflight passed: exact head/tree, loopback-only service, original guard, empty owned DB');
    return;
  }

  assert.deepEqual(read('ownership.json'), { ...identity, initialPublicTables: [], syntheticOnly: true });
  if (mode === 'cleanup') {
    let zero = false;
    try {
      const remaining = counts();
      save('cleanup-counts.json', remaining);
      requireZero(remaining);
      zero = true;
    } finally {
      // Never name an ambient DB: only the empty fixture registered by preflight.
      sql('postgres', `DROP DATABASE "${databaseName}" WITH (FORCE)`);
      assert.equal(sql('postgres', `SELECT count(*) FROM pg_database WHERE datname = '${databaseName}'`), '0');
      save('cleanup.json', { ...identity, businessRowsZero: zero, ownedDatabaseAbsent: true });
    }
    assert.ok(zero);
    const tests = read('tests.json');
    assert.equal(tests.status, 'passed');
    for (const [kind, suite] of Object.entries(suites)) assert.equal(tests[kind].length, suite.count);
    for (const name of ['migration-duplicate.json', 'migration-upgrade.json', 'migration-cleanup.json', 'integration-migrations.json', 'integration-migrations-cleanup.json']) assert.equal(read(name).status, 'passed');
    save('accepted.json', { ...identity, status: 'passed', tests, cleanup: read('cleanup.json'), productionDataUsed: false });
    console.log(`Acceptance passed: ${suites.native.count} native (9 sequence + 2 today-orders) + ${suites.command.count} command + ${suites.stock.count} stock + ${suites.mock.count} mock; upgrade checks; fixture rows zero; owned DB removed`);
    return;
  }

  const requireBackend = createRequire(path.join(backend, 'package.json'));
  const childEnv = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'RUNNER_TEMP', 'CI'].filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  Object.assign(childEnv, { NODE_ENV: 'test', DATABASE_URL: databaseUrl, ORDER_SEQUENCE_DATABASE_URL: databaseUrl, JWT_ACCESS_SECRET: 'synthetic-sequence-access-test-only-000000', JWT_REFRESH_SECRET: 'synthetic-sequence-refresh-test-only-000000' });
  function recorded(name, args) {
    const result = spawnSync(process.execPath, args, { cwd: backend, env: childEnv, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
    fs.writeFileSync(path.join(evidence, `${name}.log`), (result.stdout || '') + (result.stderr || ''));
    save(`${name}-command.json`, { executable: process.execPath, args, status: result.status, signal: result.signal, error: result.error?.message ?? null });
    process.stdout.write(result.stdout || '');
    process.stderr.write(result.stderr || '');
    return result;
  }
  const { PrismaClient } = requireBackend('@prisma/client');
  const db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  try {
    const rows = await db.$queryRaw`SELECT current_database() AS name, current_user AS username, host(inet_server_addr()) AS host, inet_server_port() AS port, version() AS version`;
    save('database-identity.json', rows);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].name, databaseName);
    assert.equal(rows[0].username, 'test');
    assert.equal(rows[0].host, info.NetworkSettings.Networks[service.network].IPAddress);
    assert.equal(rows[0].port, 5432);
    assert.match(rows[0].version, /^PostgreSQL 15\./);
    assert.deepEqual(tables(), [], 'The fixture must still be empty before migration');
    const migrationContext = { backend, save, sql: statement => sql(databaseName, statement), rejectedSql: statement => {
      const result = spawnSync('docker', ['exec', container, 'psql', '-X', '-w', '-v', 'ON_ERROR_STOP=1', '-qAt', '-U', 'test', '-d', databaseName, '-c', statement], { encoding: 'utf8', timeout: 30000 });
      assert.equal(result.error, undefined); assert.equal(result.signal, null); assert.notEqual(result.status, 0);
      return result.stderr;
    } };
    verifyMigration(migrationContext);
    verifyIntegratedMigrations(migrationContext);
    const migration = recorded('migrations', [requireBackend.resolve('prisma/build/index.js'), 'migrate', 'deploy']);
    assert.equal(migration.status, 0, 'Existing migrations must pass');
    const before = counts();
    assert.ok(Object.keys(before).length > 0);
    save('before-test-counts.json', before);
    requireZero(before);
    // No broad seed or deployed server. Original command tests include in-process HTTP and owned worker processes.
    const results = {};
    const errors = [];
    for (const [kind, { file }] of Object.entries(suites)) {
      const outcome = recorded(kind, [path.join(backend, 'node_modules/vitest/vitest.mjs'), 'run', file, '--maxWorkers=1', '--no-file-parallelism', '--reporter=verbose', '--reporter=json', `--outputFile.json=${path.join(evidence, `${kind}.json`)}`]);
      try {
        assert.equal(outcome.status, 0, `${kind} tests must exit successfully`);
        results[kind] = assertReport(read(`${kind}.json`), kind);
      } catch (error) { errors.push(`${kind}: ${error.message}`); }
    }
    save('tests.json', { ...results, status: errors.length ? 'failed' : 'passed', errors });
    assert.deepEqual(errors, [], 'Require every original case to pass; skipped is not acceptance');
  } finally { await db.$disconnect(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv[2]).catch(error => { console.error(error); process.exitCode = 1; });
}

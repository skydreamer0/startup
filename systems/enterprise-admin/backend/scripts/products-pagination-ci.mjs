// Actions-only, synthetic-only acceptance for the #55 pagination and #145 product-update HTTP tests.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

export const databaseName = 'checkout_http_recovery_inventory_pagination_ci';
export const databaseUrl = `postgresql://test@127.0.0.1:55434/${databaseName}`;
const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(backend, '../../..');
const nativeFile = 'src/__tests__/products-pagination.integration.test.ts';
const reconciliationFile = 'src/__tests__/stock-reconciliation-http.integration.test.ts';
const httpFile = 'src/__tests__/product-update-http.integration.test.ts';
const mockFile = 'src/modules/inventory/__tests__/products-pagination.test.ts';
export const expectedCases = {
  reconciliation: ['reports the preserved legacy 9 versus 4 discrepancy with explicit untraced history', 'paginates stable same-name products without duplicates or missing rows', 'isolates concurrent tenant counts and batch totals', 'filters signed quantity differences across the tenant before pagination and preserves the filtered total beyond the last page', 'rejects unauthenticated and unauthorized readers without writes', 'distinguishes invalid pages from valid empty pages without writes'],
  http: ['returns generic HTTP 404 for a missing product without writes', 'returns identical HTTP 404 across tenants and preserves the owner product', 'persists an authorized owner metadata update without changing stock', 'retains authentication and update permission rejection without writes', 'rejects direct stock updates without changing persisted product data'],
  mock: [
    'fills the first low-stock page after filtering and reports the full filtered total',
    'orders equal names by ID across pages regardless of seed order',
    'keeps the full filtered total on the last and beyond-end pages',
    'uses the same field comparison for count and rows and retains relations and low-stock flags',
    'returns all products with lowStock=undefined and keeps defaults',
    'returns all products with lowStock=false and keeps defaults',
  ],
  native: [
    'filters by each row safetyStock before paging and counts all matches on every page',
    'retains supplier/category objects and null relations in the existing data shape',
    'keeps all tenant products and defaults with lowStock=undefined',
    'keeps all tenant products and defaults with lowStock=false',
    'uses name then unique ID with reversed same-name insertion and no duplicate or missing rows',
    'isolates both data and count for concurrent tenant A/B queries',
    'fails closed without a tenant for lowStock=undefined',
    'fails closed without a tenant for lowStock=true',
  ],
};

export function assertConnection(env) {
  // Narrower harness guard: no ambient URL, parameters, password, or alternate DB.
  assert.equal(env.PRODUCT_PAGINATION_DATABASE_URL, databaseUrl);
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
  const bindings = { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '55434' }] };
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
  const names = expectedCases[kind];
  assert.equal(report.success, true);
  assert.equal(report.numTotalTests, names.length);
  assert.equal(report.numPassedTests, names.length);
  for (const key of ['numFailedTests', 'numPendingTests', 'numTodoTests']) assert.equal(report[key], 0);
  assert.equal(report.testResults.length, 1);
  const suite = report.testResults[0];
  assert.equal(suite.status, 'passed');
  assert.ok(suite.name.endsWith(kind === 'reconciliation' ? reconciliationFile : kind === 'http' ? httpFile : kind === 'native' ? nativeFile : mockFile));
  assert.deepEqual(suite.assertionResults.map(test => test.title).sort(), [...names].sort());
  assert.ok(suite.assertionResults.every(test => test.status === 'passed'));
  return suite.assertionResults.map(({ title, status, duration }) => ({ title, status, duration }));
}

// Recheck the saved results at cleanup against the same manifest used at run time.
export function assertSavedCases(tests) {
  assert.equal(tests.status, 'passed');
  for (const [kind, titles] of Object.entries(expectedCases)) {
    const saved = tests[kind];
    assert.deepEqual(saved.map(row => row.title).sort(), [...titles].sort());
    assert.ok(saved.every(row => row.status === 'passed'));
  }
}

export function probeOriginalGuard(source) {
  const start = source.indexOf('// Opt in explicitly:');
  const end = source.indexOf('describe.skipIf(!databaseUrl)');
  assert.ok(start >= 0 && end > start, 'The original guard must remain identifiable');
  const guard = source.slice(start, end);
  const cases = [
    ['valid exact URL', databaseUrl, databaseUrl, true],
    ...[
      ['localhost rejected', databaseUrl.replace('127.0.0.1', 'localhost')],
      ['password rejected', databaseUrl.replace('test@', 'test:test@')],
      ['missing port rejected', databaseUrl.replace(':55434', '')],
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
        PRODUCT_PAGINATION_DATABASE_URL: optIn, DATABASE_URL: ambient,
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
  assert.match(process.env.PAGINATION_QA_HEAD || '', /^[a-f0-9]{40}$/);
  assert.match(process.env.PAGINATION_QA_CONTAINER || '', /^[a-f0-9]{64}$/);
  for (const key of ['GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT']) assert.match(process.env[key] || '', /^\d+$/);
  assertConnection(process.env);
  assert.equal(fs.existsSync(path.join(backend, '.env')), false, 'No ambient backend .env');
  const evidence = path.join(process.env.RUNNER_TEMP, `pagination-qa-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`);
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
  assert.equal(git('rev-parse', 'HEAD'), process.env.PAGINATION_QA_HEAD);
  assert.equal(git('status', '--porcelain'), '', 'Exact-head checkout must remain clean');
  const container = process.env.PAGINATION_QA_CONTAINER;
  const info = JSON.parse(run('docker', ['inspect', container]))[0];
  const service = assertService(info, process.env.PAGINATION_QA_NETWORK, container);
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
  const sql = (database, statement) => run('docker', ['exec', container, 'psql', '-X', '-w', '-v', 'ON_ERROR_STOP=1', '-At', '-U', 'test', '-d', database, '-c', statement]);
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
    const files = ['.github/workflows/ci.yml', ...[nativeFile, mockFile, httpFile, reconciliationFile, 'src/modules/inventory/stock-reconciliation.service.ts', 'src/modules/inventory/stock-reconciliation.controller.ts', 'src/modules/inventory/inventory.routes.ts', 'src/modules/inventory/inventory.service.ts', 'src/lib/prisma.ts', 'prisma/schema.prisma', 'package.json', 'package-lock.json', 'scripts/products-pagination-ci.mjs'].map(file => `systems/enterprise-admin/backend/${file}`)];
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
    assertSavedCases(tests);
    save('accepted.json', { ...identity, status: 'passed', tests, cleanup: read('cleanup.json'), productionDataUsed: false });
    console.log('All named pagination and reconciliation cases passed; fixture rows zero; owned DB removed');
    return;
  }

  const requireBackend = createRequire(path.join(backend, 'package.json'));
  const childEnv = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'RUNNER_TEMP', 'CI'].filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  Object.assign(childEnv, { NODE_ENV: 'test', DATABASE_URL: databaseUrl, PRODUCT_PAGINATION_DATABASE_URL: databaseUrl,
    JWT_ACCESS_SECRET: 'synthetic-product-update-access-not-a-credential',
    JWT_REFRESH_SECRET: 'synthetic-product-update-refresh-not-a-credential' });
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
    const migration = recorded('migrations', [requireBackend.resolve('prisma/build/index.js'), 'migrate', 'deploy']);
    assert.equal(migration.status, 0, 'Existing migrations must pass');
    const before = counts();
    assert.ok(Object.keys(before).length > 0);
    save('before-test-counts.json', before);
    requireZero(before);
    // No broad seed, deployed server or build. Supertest uses ephemeral HTTP for the bounded update suite.
    const results = {};
    const errors = [];
    for (const [kind, file] of [['mock', mockFile], ['native', nativeFile], ['http', httpFile], ['reconciliation', reconciliationFile]]) {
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

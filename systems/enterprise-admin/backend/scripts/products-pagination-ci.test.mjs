// Pure harness controls only. These tests never import Prisma or connect to a DB.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import { assertConnection, assertReport, assertSavedCases, assertService, databaseName, databaseUrl, expectedCases, probeOriginalGuard } from './products-pagination-ci.mjs';

test('harness accepts only equal, exact synthetic URLs', () => {
  const env = { DATABASE_URL: databaseUrl, PRODUCT_PAGINATION_DATABASE_URL: databaseUrl };
  assertConnection(env);
  for (const other of [undefined, `${databaseUrl}?schema=other`, databaseUrl.replace('127.0.0.1', 'localhost'), databaseUrl.replace('test@', 'test:test@'), databaseUrl.replace(':55434', ''), databaseUrl.replace(databaseName, 'test_db')]) {
    assert.throws(() => assertConnection({ ...env, DATABASE_URL: other }));
    assert.throws(() => assertConnection({ DATABASE_URL: other, PRODUCT_PAGINATION_DATABASE_URL: other }));
  }
});

test('original unchanged source guard rejects unsafe connection variants', () => {
  const source = fs.readFileSync(new URL('../src/__tests__/products-pagination.integration.test.ts', import.meta.url), 'utf8');
  assert.equal(probeOriginalGuard(source).length, 8);
});

test('service guard rejects wildcard ports, other networks and external mounts', () => {
  const container = 'a'.repeat(64);
  const network = 'github_network_abc123';
  const info = {
    Id: container, Image: `sha256:${'b'.repeat(64)}`, State: { Running: true },
    Config: { Image: 'postgres:15-alpine', Env: ['POSTGRES_USER=test', `POSTGRES_DB=${databaseName}`, 'POSTGRES_HOST_AUTH_METHOD=trust'] },
    HostConfig: { Privileged: false, NetworkMode: network, PortBindings: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '55434' }] } },
    NetworkSettings: { Networks: { [network]: {} }, Ports: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '55434' }] } },
    Mounts: [],
  };
  assertService(info, network, container);
  for (const mutate of [
    value => { value.HostConfig.PortBindings['5432/tcp'][0].HostIp = '0.0.0.0'; },
    value => { value.NetworkSettings.Ports['5432/tcp'][0].HostIp = '::'; },
    value => { value.HostConfig.PortBindings['5432/tcp'][0].HostPort = '5432'; },
    value => { value.NetworkSettings.Networks.other = {}; },
    value => { value.HostConfig.NetworkMode = 'host'; },
    value => { value.HostConfig.Privileged = true; },
    value => { value.Config.Env.push('POSTGRES_PASSWORD=unexpected'); },
    value => { value.Mounts.push({ Type: 'bind' }); },
    value => { value.Id = 'c'.repeat(64); },
  ]) {
    const unsafe = structuredClone(info);
    mutate(unsafe);
    assert.throws(() => assertService(unsafe, network, container));
  }
});

for (const kind of ['mock', 'native', 'http', 'reconciliation']) test(`${kind} report cannot accept skipped, omitted, failed or substituted cases`, () => {
  const names = expectedCases[kind];
  const report = {
    success: true, numTotalTests: names.length, numPassedTests: names.length,
    numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
    testResults: [{ status: 'passed', name: kind === 'reconciliation' ? '/repo/src/__tests__/stock-reconciliation-http.integration.test.ts' : kind === 'http' ? '/repo/src/__tests__/product-update-http.integration.test.ts' : kind === 'native' ? '/repo/src/__tests__/products-pagination.integration.test.ts' : '/repo/src/modules/inventory/__tests__/products-pagination.test.ts', assertionResults: names.map(title => ({ title, status: 'passed', duration: 1 })) }],
  };
  assert.equal(assertReport(report, kind).length, names.length);
  for (const mutate of [
    value => { value.numPendingTests = 1; },
    value => { value.numTodoTests = 1; },
    value => { value.testResults[0].assertionResults.pop(); },
    value => { value.testResults[0].assertionResults[0].status = 'failed'; },
    value => { value.testResults[0].assertionResults[0].title = 'a different case'; },
    value => { value.numTotalTests += 1; },
    value => { value.testResults[0].name = '/some/other.test.ts'; },
  ]) {
    const invalid = structuredClone(report);
    mutate(invalid);
    assert.throws(() => assertReport(invalid, kind));
  }
});

for (const file of ['product-update-http.integration.test.ts', 'stock-reconciliation-http.integration.test.ts']) test(`${file} rejects non-owned URLs before importing application modules`, () => {
  const source = fs.readFileSync(new URL(`../src/__tests__/${file}`, import.meta.url), 'utf8');
  const guard = source.slice(source.indexOf('const databaseUrl ='), source.indexOf('describe.skipIf'));
  const check = env => vm.runInNewContext(guard, { process: { env } }, { timeout: 1000 });
  check({});
  check({ PRODUCT_PAGINATION_DATABASE_URL: databaseUrl, DATABASE_URL: databaseUrl });
  for (const other of [databaseUrl + '?schema=other', databaseUrl.replace('127.0.0.1', 'localhost'), databaseUrl.replace('test@', 'test:test@'), databaseUrl.replace(':55434', ':5432'), databaseUrl.replace(databaseName, 'production')]) {
    assert.throws(() => check({ PRODUCT_PAGINATION_DATABASE_URL: other, DATABASE_URL: other }));
  }
  assert.throws(() => check({ PRODUCT_PAGINATION_DATABASE_URL: databaseUrl, DATABASE_URL: databaseUrl + '_other' }));
});

test('cleanup accepts the complete current case manifest and rejects missing, substituted or failed results', () => {
  const receipt = { status: 'passed' };
  for (const [kind, titles] of Object.entries(expectedCases)) {
    receipt[kind] = titles.map(title => ({ title, status: 'passed' }));
  }
  assertSavedCases(receipt);
  for (const mutate of [
    rows => rows.pop(),
    rows => { rows[0].title = 'unreviewed substitute'; },
    rows => { rows[0].status = 'failed'; },
  ]) {
    const changed = structuredClone(receipt);
    mutate(changed.reconciliation);
    assert.throws(() => assertSavedCases(changed));
  }
});

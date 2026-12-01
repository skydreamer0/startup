import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

const root = new URL('../../', import.meta.url);
const plan = new URL('systems/enterprise-admin/infrastructure/plans/architecture-v2/', root);
const load = async name => JSON.parse(await readFile(new URL(name, plan), 'utf8'));
const key = row => row.method + ' ' + row.path;

test('all mounted non-GET entries have one effect and a test citation or specific open verification', async () => {
  const [inventory, commands, supplement] = await Promise.all([
    load('source-inventory.json'), load('http-command-inventory.json'), load('http-writers-access-expenses.json'),
  ]);
  assert.deepEqual(commands.source, inventory.productSubject);
  const mounted = inventory.routes.filter(route => route.method !== 'GET');
  assert.deepEqual(commands.entries.map(key).sort(), mounted.map(key).sort());
  const details = new Map(supplement.endpoints.map(entry => [entry.id, entry]));
  for (const entry of commands.entries) {
    const route = mounted.find(route => key(route) === key(entry));
    assert.ok(route.owner && route.destination.length && route.testGroup, key(route));
    if (entry.detail) {
      const detail = details.get(entry.detail);
      assert.equal(key(detail), key(entry));
      assert.ok(detail.explicitWriteSites.length && detail.runtimeTests.requiredCases.length);
      details.delete(entry.detail);
    } else {
      assert.ok(entry.effect?.trim(), key(entry));
      assert.ok(entry.test || entry.remaining?.trim(), key(entry));
    }
    if (!entry.test) continue;
    const { file, case: title } = entry.test;
    assert.match(file, /^systems\/enterprise-admin\/backend\/src\/(?:[\w.-]+\/)*[\w.-]+\.test\.ts$/);
    assert.ok(!file.split('/').includes('..'));
    const contents = await readFile(new URL(file, root), 'utf8');
    assert.ok(contents.includes("it('" + title + "'"), key(entry) + ' names a missing test case');
  }
  assert.equal(details.size, 0);
});

test('bounded runtime outcomes match the frozen routes and distinguish follow-up code', async () => {
  const commands = await load('http-command-inventory.json');
  const reference = 'ar00-v1-http-20261201/writer-outcomes.json';
  const results = JSON.parse(await readFile(new URL('../../verification/architecture-v2/' + reference, plan), 'utf8'));
  assert.deepEqual(results.source, commands.source);
  assert.deepEqual(results.entries.map(key).sort(), commands.entries.filter(entry => entry.outcome === reference).map(key).sort());
  for (const result of results.entries) {
    assert.ok(result.testSource.file && (result.testSource.case || result.testSource.cases?.length), key(result));
    if (result.followUp) {
      assert.equal(result.baseline.status, 'FAIL');
      assert.notEqual(result.baseline.actualHttpStatus, result.baseline.expectedHttpStatus);
      assert.equal(result.baseline.ownedDatabaseRemoved, true);
      assert.equal(result.followUp.status, 'PASS');
      assert.equal(result.followUp.actualHttpStatus, result.baseline.expectedHttpStatus);
      assert.equal(result.followUp.ownedDatabaseRemoved, true);
      assert.equal(result.testSource.head, result.followUp.head);
      assert.notEqual(result.followUp.head, commands.source.head);
    } else {
      assert.equal(result.testSource.head, commands.source.head);
      assert.equal(result.baseline.status, 'PASS');
      assert.equal(result.testSource.cases.length, result.baseline.testCount);
      assert.equal(result.baseline.fixtureEmptyBeforeAndAfter, true);
    }
  }
});

const native = new URL('../../verification/architecture-v2/ar00-v1-http-20261201/', plan);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

test('all mounted commands have specific behavior cases and native overlays match their archived subject', async () => {
  const commands = await load('http-command-inventory.json');
  const runnerHash = sha256(await readFile(new URL('run-owned.py', native)));
  const sources = new Map();
  for (const entry of commands.entries) {
    assert.ok(entry.test || entry.outcome || entry.overlay, key(entry));
    if (!entry.overlay) continue;
    const { evidence, case: name } = entry.overlay;
    assert.match(evidence, /^[a-z-]+-evidence\.json$/);
    if (!sources.has(evidence)) {
      const receipt = JSON.parse(await readFile(new URL(evidence, native), 'utf8'));
      assert.equal(receipt.subject.baseline, commands.source.head);
      assert.equal(receipt.result.status, 'PASS');
      assert.equal(receipt.result.baseline, receipt.subject.baseline);
      assert.equal(receipt.result.suiteSha256, receipt.subject.suiteSha256);
      assert.equal(receipt.subject.runnerSha256, runnerHash);
      assert.match(receipt.subject.suite, /^[a-z-]+\.integration\.test\.ts$/);
      const fixture = await readFile(new URL(receipt.subject.suite, native));
      assert.equal(sha256(fixture), receipt.subject.suiteSha256);
      assert.ok(receipt.runs.length > 0);
      for (const run of receipt.runs) {
        assert.equal(run.initialPublicTables, 0);
        assert.deepEqual(run.cleanup, { ownedDatabaseAbsent: true, postgresStopped: true, ownedDirectoryAbsent: true });
        assert.match(run.vitestReportSha256, /^[a-f0-9]{64}$/);
      }
      sources.set(evidence, new Set(receipt.result.cases));
    }
    assert.ok(sources.get(evidence).delete(name), key(entry));
  }
  for (const names of sources.values()) assert.equal(names.size, 0);
});

test('every frozen write/raw source hit has one effect classification and known route owners', async () => {
  const inventory = await load('source-inventory.json');
  const sites = await load('http-writer-sites.json');
  assert.deepEqual(sites.source, inventory.productSubject);
  const routes = new Set(inventory.routes.map(row => row.method + ' ' + row.path.replace(/^\/api\/v1\/admin/, '')));
  const classified = [];
  for (const group of sites.groups) {
    assert.ok(group.effect && group.routes.length && group.lines.length, group.file);
    assert.ok(['persistence', 'dispatch', 'digest', 'read-or-type'].includes(group.kind), group.file);
    for (const route of group.routes) assert.ok(routes.has(route), route);
    for (const line of group.lines) classified.push(group.file + ':' + line);
  }
  assert.deepEqual(classified.sort(), inventory.writeAndRawCandidates.map(site => site.path + ':' + site.line).sort());
});

test('Phase 1 integration inputs match the reviewed product delta and the frozen source remains identifiable', async () => {
  const [delta, inventory] = await Promise.all([load('phase1-source-delta.json'), load('source-inventory.json')]);
  assert.deepEqual(delta.frozen, inventory.productSubject);
  assert.deepEqual(delta.subject, inventory.currentFilesSubject);
  assert.match(inventory.frozenInventoryRevision, /^[a-f0-9]{40}$/);
  const affected = new Set();
  for (const change of delta.changes) {
    assert.ok(change.owner && change.destination && change.scope && change.tests.length, change.commit);
    assert.match(change.commit, /^[a-f0-9]{40}$/);
    for (const path of change.paths) affected.add(path);
    for (const path of change.tests) assert.ok((await readFile(new URL(path, root))).length, path);
  }
  const productInput = path => /^systems\/enterprise-admin\/(backend|pos-ui|admin-ui|packages)\//.test(path) && !path.endsWith('.md');
  assert.deepEqual([...affected].filter(productInput).sort(), Object.keys(delta.sourceInputs).sort());
  for (const [path, expected] of Object.entries(delta.sourceInputs)) {
    assert.ok(!path.split('/').includes('..'));
    const file = new URL(path, root);
    if (expected === null) await assert.rejects(readFile(file), { code: 'ENOENT' });
    else assert.equal(sha256(await readFile(file)), expected, path);
  }
});

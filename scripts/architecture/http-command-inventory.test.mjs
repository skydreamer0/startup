import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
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

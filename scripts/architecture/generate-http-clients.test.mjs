import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { render, routes, targets } from './generate-http-clients.mjs';

const system = new URL('../../systems/enterprise-admin/', import.meta.url);
const ts = createRequire(fileURLToPath(new URL('backend/package.json', system)))('typescript');
const rows = await routes();

for (const target of ['admin-ui', 'pos-ui']) {
  test(target + ' sends each published method exactly once with relative encoded paths and untouched arguments', async () => {
    const expected = rows.filter(row => targets(row.path, row.method).includes(target));
    const code = readFileSync(new URL(target + '/src/api/contract-client.generated.ts', system), 'utf8');
    assert.equal(code, render(rows, target));
    const wire = [];
    const reply = Object.freeze({ status: 409, data: { success: false, error: {} } });
    const client = Object.fromEntries(['get','put','post','patch','delete'].map(method =>
      [method, (...args) => { wire.push({ method, args }); return reply; }]));
    const { outputText } = ts.transpileModule(code, { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: false,
    } });
    const binding = {};
    runInNewContext(outputText, { exports: binding, require: name => {
      assert.equal(name, './client');
      return { default: client };
    } }, { timeout: 3000 });
    assert.deepEqual(Object.keys(binding).sort(), expected.map(r => r.id).sort());
    const payload = Object.freeze({ commandId: 'pending', literal: ' 0007 ', quantity: '0.1000' });
    const options = Object.freeze({ _retry: true, signal: new AbortController().signal });
    for (const { method, id, path, names } of expected) {
      const params = Object.fromEntries(names.map((name, i) => [name, '合成 ' + i + '%']));
      for (const config of [undefined, options]) {
        const args = names.length ? [params] : [];
        const hasBody = !['get','delete'].includes(method);
        if (hasBody) args.push(payload);
        if (config) args.push(config);
        const result = await binding[id](...args);
        assert.equal(result, reply);
        assert.equal(wire.length, 1, id);
        const sent = wire.shift();
        const url = path.replace(/\{(\w+)\}/g, (_, key) => encodeURIComponent(params[key]));
        assert.equal(sent.method, method);
        assert.equal(sent.args[0], url);
        assert.equal(sent.args.length, 1 + Number(hasBody) + Number(!!config));
        if (hasBody) assert.equal(sent.args[1], payload);
        if (config) assert.equal(sent.args.at(-1), config);
      }
      for (const name of names) {
        for (const value of ['', ' ', '.', '..', 'a/b', 'a?b', 'a#b', 'a\\b']) {
          assert.throws(() => binding[id]({ ...params, [name]: value }, payload, options), /無法識別/);
          assert.equal(wire.length, 0);
        }
      }
    }
  });
}

test('the kiosk never receives the marketing callback or role editor and the admin client cannot submit POS sales', () => {
  const collection = '/inventory/operations/reservations';
  assert.deepEqual(targets(collection, 'get'), ['admin-ui', 'pos-ui']);
  assert.deepEqual(targets(collection + '/{reservationId}', 'get'), ['admin-ui', 'pos-ui']);
  assert.deepEqual(targets(collection, 'post'), ['admin-ui']);
  assert.deepEqual(targets('/inventory/operations/reservation-commands/{commandId}', 'get'), ['admin-ui']);
  assert.deepEqual(targets('/inventory/operations/reservation-replay/{productId}', 'get'), ['admin-ui']);
  assert.deepEqual(targets('/pos/reserved-checkouts', 'post'), ['pos-ui']);
  assert.deepEqual(targets('/line/webhook'), []);
  assert.deepEqual(targets('/users/{id}'), ['admin-ui']);
  assert.deepEqual(targets('/pos/package-checkouts'), ['pos-ui']);
  assert.deepEqual(targets('/auth/login'), ['admin-ui', 'pos-ui']);
});

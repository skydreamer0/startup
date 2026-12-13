import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

test('native Admin can connect only to the existing label helper; native POS remains same-origin', async () => {
    // Exercise the actual SPA policy installation without starting a database,
    // listening on a port, or contacting a label helper or printer.
    const source = await readFile(new URL('./native-serve.mjs', import.meta.url), 'utf8');
    const helperSource = await readFile(new URL('../../admin-ui/src/services/localLabelPrinter.ts', import.meta.url), 'utf8');
    const start = source.indexOf("for(const [base,app]"), end = source.indexOf('// Physical TLS', start);
    assert.ok(start >= 0 && end > start);
    const install = new (Object.getPrototypeOf(async function () {}).constructor)(
        'web', 'root', 'join', 'readFile', 'express', source.slice(start, end),
    );
    const headers = new Map();
    const routes = new Map();
    const staticHandler = Symbol('unused static handler');
    await install({
        use(route, fn) {
            if (fn === staticHandler) return;
            const sender = { set(name, value) { assert.equal(name, 'Content-Security-Policy'); headers.set(route, value); } };
            let continued = false;
            fn({}, sender, () => { continued = true; });
            assert.equal(continued, true);
        },
        get(route, handler) { routes.set(String(route), handler); },
    }, '/owned-synthetic-build', path.join, async () => '<!doctype html>', { static: () => staticHandler });
    assert.deepEqual([...headers.keys()], ['/pos', '/']);
    const directives = value => Object.fromEntries(value.split('; ').map(row => [row.split(' ')[0], row.split(' ').slice(1)]));
    const admin = directives(headers.get('/')), pos = directives(headers.get('/pos'));
    const endpoint = /const BASE = '([^']+)'/.exec(helperSource)?.[1];
    assert.equal(endpoint, 'http://127.0.0.1:8765');
    assert.deepEqual(admin['connect-src'], ["'self'", endpoint]);
    assert.deepEqual(pos['connect-src'], ["'self'"]);
    assert.deepEqual({ ...admin, 'connect-src': pos['connect-src'] }, pos);
    assert.deepEqual(admin['object-src'], ["'none'"]);
    assert.deepEqual(admin['frame-ancestors'], ["'none'"]);
    assert.ok(routes.has('/index.html') && routes.has('/pos/index.html'));
});

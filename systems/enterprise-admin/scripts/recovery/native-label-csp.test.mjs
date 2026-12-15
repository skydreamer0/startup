import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { installNativeSpa } from './native-spa.mjs';

const require = createRequire(new URL('../../backend/package.json', import.meta.url));
const express = require('express');
const fetchLocal = (port, path, method = 'GET') => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, timeout: 2500, agent: false }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => resolve({
            status: res.statusCode, csp: res.headers['content-security-policy'],
            body: Buffer.concat(chunks).toString('utf8'),
        }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(Error('synthetic native Web listener timeout')));
    req.end();
});
const directives = value => Object.fromEntries(value.split('; ').map(row => [row.split(' ')[0], row.split(' ').slice(1)]));

test('real native Express routes grant only Admin documents access to the existing terminal-local helper', { timeout: 8000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'native-spa-policy-'));
    let server;
    try {
        for (const [app, marker] of [['admin-ui', 'ADMIN'], ['pos-ui', 'POS']]) {
            await mkdir(join(root, app, 'dist', 'assets'), { recursive: true });
            await writeFile(join(root, app, 'dist', 'index.html'), `<!doctype html><p>${marker}</p>`);
            await writeFile(join(root, app, 'dist', 'assets', 'test.js'), `// ${marker} asset`);
        }
        const app = express();
        // Native registers the HTTP API forwarder before the SPA; don't start the real API or DB.
        app.use('/api', (_req, res) => res.sendStatus(404));
        await installNativeSpa(app, express, root);
        server = app.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const port = server.address().port;
        const source = await readFile(new URL('../../admin-ui/src/services/localLabelPrinter.ts', import.meta.url), 'utf8');
        const endpoint = /const BASE = '([^']+)'/.exec(source)?.[1];
        assert.equal(endpoint, 'http://127.0.0.1:8765');
        assert.notEqual(port, 8765, 'the fixture must not listen on the helper port');

        const baseline = await fetchLocal(port, '/pos');
        assert.equal(baseline.status, 200);
        assert.match(baseline.body, /<p>POS<\/p>/);
        assert.deepEqual(directives(baseline.csp)['connect-src'], ["'self'"]);

        for (const path of ['/pos/', '/pos/index.html', '/pos/sale/synthetic', '/pos/prototype', '/POS/index.html']) {
            const result = await fetchLocal(port, path);
            assert.equal(result.status, 200, path);
            assert.match(result.body, /<p>POS<\/p>/, path);
            assert.equal(result.csp, baseline.csp, path);
        }
        const adminRoutesSource = await readFile(new URL('../../admin-ui/src/App.tsx', import.meta.url), 'utf8');
        const adminRoutes = [...adminRoutesSource.matchAll(/<Route path="([^"]+)"/g)]
            .map(match => match[1])
            .filter(route => route.startsWith('/') && route !== '/pos' && !route.startsWith('/pos/'))
            .map(route => route.replace(/:[a-zA-Z]+/g, 'synthetic'));
        assert.ok(adminRoutes.length >= 20, 'must cover the actual Admin route list');
        for (const path of ['/', '/index.html', '/inventory?tab=products', ...adminRoutes]) {
            const result = await fetchLocal(port, path);
            assert.equal(result.status, 200, path);
            assert.match(result.body, /<p>ADMIN<\/p>/, path);
            const policy = directives(result.csp);
            assert.deepEqual(policy['connect-src'], ["'self'", endpoint], path);
            assert.deepEqual({ ...policy, 'connect-src': ["'self'"] }, directives(baseline.csp), path);
            assert.deepEqual(policy['object-src'], ["'none'"], path);
            assert.deepEqual(policy['frame-ancestors'], ["'none'"], path);
        }
        for (const [path, expected] of [
            ['/not-a-registered-admin-document', '<p>ADMIN</p>'],
            ['/pos-like-unknown', '<p>ADMIN</p>'],
            ['/assets/test.js', '// ADMIN asset'], ['/pos/assets/test.js', '// POS asset'],
        ]) {
            const result = await fetchLocal(port, path);
            assert.equal(result.status, 200, path);
            assert.ok(result.body.includes(expected), path);
            assert.equal(result.csp, baseline.csp, path);
        }
        for (const [method, path] of [['OPTIONS', '/index.html'], ['POST', '/inventory'],
            ['POST', '/pos'], ['PATCH', '/pos/sale/synthetic'], ['DELETE', '/unknown']]) {
            const result = await fetchLocal(port, path, method);
            assert.equal(result.status, 404, `${method} ${path}`);
            assert.equal(result.body, '', `${method} ${path}`);
            assert.equal(result.csp, baseline.csp, `${method} ${path}`);
        }
        const head = await fetchLocal(port, '/pos/index.html', 'HEAD');
        assert.equal(head.status, 200);
        assert.equal(head.body, '');
        assert.equal(head.csp, baseline.csp);
        const api = await fetchLocal(port, '/api/unknown');
        assert.equal(api.status, 404);
        assert.equal(api.csp, undefined);
    } finally {
        if (server?.listening) {
            const closed = once(server, 'close');
            server.close();
            server.closeAllConnections();
            await closed;
        }
        await rm(root, { recursive: true, force: true });
    }
});

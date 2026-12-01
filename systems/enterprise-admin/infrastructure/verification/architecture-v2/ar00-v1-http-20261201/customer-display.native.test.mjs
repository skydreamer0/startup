import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync, rmSync, mkdtempSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const baseline = '671fedf7f2b2f39ecaf4f63210f439861b6bf8ff';
const posPath = 'systems/enterprise-admin/pos-ui';
const lockPath = 'systems/enterprise-admin/pnpm-lock.yaml';
const ownFile = fileURLToPath(import.meta.url);
const repo = execFileSync('git', ['-C', path.dirname(ownFile), 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const prepared = process.env.AR00_PREPARED_POS;
const executable = process.env.AR00_CHROMIUM;
const output = process.env.AR00_EVIDENCE_DIR;
assert.ok([prepared, executable, output].every(value => value && path.isAbsolute(value)));
mkdirSync(output, { recursive: false });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const command = (file, args, cwd) => execFileSync(file, args, {
  cwd, stdio: 'pipe', timeout: 60000,
  env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C' },
});
const stage = mkdtempSync(path.join(output, 'archive-'));
const product = { id: 'display-product', sku: 'AR00-DISPLAY', name: '客顯合成商品', retailPrice: 20, stockQuantity: 8 };
const reads = {
  '/api/v1/admin/pos/products': [product],
  '/api/v1/admin/pos/categories': [],
  '/api/v1/admin/pos/recommendations': [],
  '/api/v1/admin/pos/reorder-forecast': [],
  '/api/v1/admin/pos/checkout-context': { tenantId: 'display-store', userId: 'display-clerk' },
  '/api/v1/admin/pos/shift/active': { id: 'display-shift', status: 'OPEN', openedAt: '2026-11-07T00:00:00Z', staff: { id: 'display-clerk', fullName: '合成操作員' } },
  '/api/v1/admin/pos/staff': [{ id: 'display-clerk', fullName: '合成操作員' }],
};
const caseName = 'cashier cart broadcasts quantities, totals and confirmed clear to the native customer window';

test(caseName, async () => {
  let browser, server;
  const apiRequests = [];
  try {
    const tar = path.join(stage, 'source.tar');
    command('git', ['archive', '--format=tar', '-o', tar, baseline, posPath, lockPath], repo);
    command('tar', ['-xf', tar], stage);
    const ui = path.join(stage, posPath);
    assert.equal(sha(readFileSync(path.join(stage, lockPath))), sha(readFileSync(path.join(prepared, '../pnpm-lock.yaml'))));
    symlinkSync(path.join(prepared, 'node_modules'), path.join(ui, 'node_modules'), 'dir');
    command(process.execPath, [path.join(prepared, 'node_modules/vite/bin/vite.js'), 'build'], ui);
    const root = path.join(ui, 'dist');
    server = createServer((req, res) => {
      const route = new URL(req.url, 'http://127.0.0.1').pathname;
      if (route.startsWith('/api/')) {
        apiRequests.push(req.method + ' ' + route);
        if (req.method === 'GET' && Object.hasOwn(reads, route)) {
          res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ success: true, data: reads[route] }));
        } else { res.writeHead(405); res.end(); }
        return;
      }
      const file = ['/', '/customer-display'].includes(route) ? 'index.html' : route.slice(1);
      if (req.method !== 'GET' || !/^(?:index\.html|(?:assets|brand)\/[\w.-]+|manifest\.json|favicon\.ico)$/.test(file)) {
        res.writeHead(404); res.end(); return;
      }
      try {
        const bytes = readFileSync(path.join(root, file));
        const contentType = { '.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html', '.png': 'image/png' }[path.extname(file)];
        res.writeHead(200, { 'content-type': contentType ?? 'application/octet-stream' }); res.end(bytes);
      } catch { res.writeHead(404); res.end(); }
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const { chromium, expect } = createRequire(path.join(prepared, 'package.json'))('@playwright/test');
    browser = await chromium.launch({ executablePath: executable, chromiumSandbox: true, headless: true });
    const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, serviceWorkers: 'block' });
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    // Authentication and catalog are bounded fixtures. Cart and customer rendering run as shipped.
    await context.addInitScript(() => {
      if (location.pathname === '/') localStorage.setItem('pos_accessToken', 'synthetic-customer-display');
    });
    const cashier = await context.newPage();
    await cashier.goto(origin);
    const popup = cashier.waitForEvent('popup');
    await cashier.getByTitle('開啟顧客顯示器').click();
    const display = await popup;
    await display.waitForURL(origin + '/customer-display');
    await expect(display.getByText('等待加入商品', { exact: true })).toBeVisible();
    await display.evaluate(() => {
      window.receivedCartMessages = [];
      window.displayObserver = new BroadcastChannel('pos-customer-display');
      window.displayObserver.onmessage = event => window.receivedCartMessages.push(event.data);
    });
    const card = cashier.getByRole('button', { name: /AR00-DISPLAY/ });
    const total = display.getByText('合計', { exact: true }).locator('..');
    for (const quantity of [1, 2]) {
      await card.click();
      await expect(display.getByText(product.name, { exact: true })).toBeVisible();
      await expect(display.getByText('×' + quantity, { exact: true })).toBeVisible();
      await expect(total.getByText('$' + 20 * quantity, { exact: true })).toBeVisible();
    }
    await cashier.getByRole('button', { name: '清空購物車 (F5)' }).click();
    await expect(display.getByText('×2', { exact: true })).toBeVisible();
    await cashier.getByRole('button', { name: '再按一次確認清空' }).click();
    await expect(display.getByText('等待加入商品', { exact: true })).toBeVisible();
    await expect(total.getByText('——', { exact: true })).toBeVisible();
    const messages = await display.evaluate(() => window.receivedCartMessages);
    for (const quantity of [1, 2]) {
      assert.ok(messages.some(message => message.items?.length === 1 && message.items[0].name === product.name &&
        message.items[0].quantity === quantity && message.items[0].unitPrice === 20 &&
        message.items[0].lineTotal === quantity * 20 && message.total === quantity * 20));
    }
    assert.deepEqual(messages.at(-1), { type: 'clear' });
    await context.close();
    assert.ok(apiRequests.includes('GET /api/v1/admin/pos/products'));
    assert.ok(apiRequests.every(entry => entry.startsWith('GET ') && Object.hasOwn(reads, entry.slice(4))), apiRequests.join(', '));
    writeFileSync(path.join(output, 'customer-display.json'), JSON.stringify({ baseline,
      posTree: command('git', ['rev-parse', baseline + ':' + posPath], repo).toString().trim(),
      testSha256: sha(readFileSync(ownFile)), case: caseName, status: 'PASS', browser: browser.version(),
      messages, apiRequests, apiWrites: 0, httpFixture: 'local synthetic GET-only catalog and context',
      physicalCustomerDisplay: 'NOT_RUN' }, null, 2) + '\n');
  } finally {
    await browser?.close();
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    rmSync(stage, { recursive: true, force: true });
  }
});

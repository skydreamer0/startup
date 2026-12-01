import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const system = 'systems/enterprise-admin/';
const paths = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
const inventory = readFileSync(system + 'infrastructure/plans/architecture-v2/non-http-entries.md', 'utf8');
const productSources = paths.filter(p => p.startsWith(system) && /\/(admin-ui|pos-ui)\/(src|public)\//.test(p)
  && /\.[cm]?[jt]sx?$/.test(p) && !p.includes('/__tests__/') && !/\.(test|spec)\./.test(p));

test('direct browser persistence and display-channel callers have a reviewed owner row', () => {
  const effect = /(?:localStorage|sessionStorage)\s*\.\s*(?:setItem|removeItem|clear)\s*\(|indexedDB\s*\.\s*open\s*\(|new\s+BroadcastChannel\s*\(/;
  const writers = productSources.filter(p => effect.test(readFileSync(p, 'utf8')));
  assert.ok(writers.length > 0);
  for (const file of writers) {
    const module = file.includes('/pos-ui/') ? 'POS' : 'Admin';
    const shortPath = file.split('/src/')[1];
    assert.ok(inventory.split('\n').some(row => row.startsWith('| ') && row.includes(module) && row.includes('`' + shortPath + '`')), file);
  }
});

test('a new non-print Python utility must be classified before admission', () => {
  const scripts = paths.filter(p => p.endsWith('.py') && !p.includes('/tests/') && !p.endsWith('.test.py')
    && (p.startsWith('scripts/ocr-evaluation/') || p.startsWith(system + 'backend/scripts/')));
  for (const script of scripts) assert.ok(inventory.includes(script.split('/').at(-1)), script);
});

test('the reviewed SPA roots have no service-worker or web-worker entry', () => {
  const appRoots = [...productSources, ...paths.filter(p => p.startsWith(system)
    && /\/(?:admin-ui|pos-ui)\/(?:vite\.config\.[^/]+|index\.html)$/.test(p))];
  const registration = /serviceWorker\s*\.\s*register\s*\(|new\s+(?:SharedWorker|Worker)\s*\(|VitePWA\s*\(/;
  assert.deepEqual(appRoots.filter(file => registration.test(readFileSync(file, 'utf8'))), []);
});

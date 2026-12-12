// Dated source audit for #37/#187. Reads local Git objects only. No database or ref writes.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest, root } from './verify-plan.mjs';
import { baseline, directory, remote, snapshot, verifySnapshot } from './verify-reconciliation.mjs';

const prefix = 'systems/enterprise-admin/';
const roots = ['admin-ui/src', 'pos-ui/src', 'backend/src', 'packages/contracts/src', 'packages/types/src',
  'backend/prisma', 'backend/scripts/inventory-shadow.mjs', 'scripts/recovery'];
const exclude = /(?:^|\/)(?:__tests__|__mocks__|test|tests|fixtures|e2e)(?:\/|$)|[.-](?:test|spec|ci|native|fixture|smoke)[.-]/;
const marker = /product-lookup|product-identifier|pos-catalog|postingScope|stock|reservat|inventory|product[_-]?batch|sale[_-]?batch|batch[_-]?(?:id|change|trace|expiry)|eligible[_-]?(?:released|quantity)|available[_-]?quantity|reserved[_-]?quantity|on[_-]?hand|sellable|saleable|receipt[_-]?cost|debitSale|recordSale|receive(?:Batch|Delivery)|physical(?:Return|Quantity)|disposition|quarantine|fulfill|reorder|receiving|movement[_-]?id|product[_-]?package|\.product\b|warehouse|location[_-]?id|\.orderItem\b/i;
export function relevant(name, text) {
  if (exclude.test(name) || !/\.(?:[cm]?[jt]sx?|json|prisma|sql|py|ps1|sh)$/.test(name)) return false;
  return name.startsWith('backend/prisma/migrations/') ||
    /^backend\/src\/modules\/(?:inventory|product-batches|catalog|orders|pos|receiving-drafts)\//.test(name) ||
    marker.test(name) || marker.test(text);
}

const git = (args, input) => execFileSync('git', ['--no-replace-objects', ...args], {
  cwd: root, input, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
});

function readRevision(sha, blobs) {
  assert(/^[a-f0-9]{40}$/.test(sha));
  const files = new Map();
  const paths = git(['ls-tree', '-r', '-z', sha, '--', ...roots.map(name => prefix + name)]).toString().split('\0');
  for (const row of paths.filter(Boolean)) {
    const [, id, name] = row.match(/^\d+ blob ([a-f0-9]{40})\t(.+)$/);
    assert(name.startsWith(prefix));
    files.set(name.slice(prefix.length), id);
  }
  const ids = [...new Set(files.values())].filter(id => !blobs.has(id));
  if (ids.length) {
    const raw = git(['cat-file', '--batch'], ids.join('\n') + '\n');
    let offset = 0;
    for (const expected of ids) {
      const end = raw.indexOf(10, offset);
      const [id, type, length] = raw.toString('ascii', offset, end).split(' ');
      assert.equal(id, expected);
      assert.equal(type, 'blob');
      offset = end + 1 + Number(length);
      assert.equal(raw[offset], 10);
      blobs.set(id, raw.toString('utf8', end + 1, offset));
      offset++;
    }
    assert.equal(offset, raw.length);
  }
  return new Map([...files].filter(([name, id]) => relevant(name, blobs.get(id))));
}

const backend = 'backend/src/modules/';
const posting = {
  'orders/order.service.ts': ['debitSale', 'recordSale'],
  'pos/checkout.service.ts': ['debitSale', 'recordSale'],
  'product-batches/product-batches.service.ts': ['receiveBatch'],
  'product-batches/batch-audit.service.ts': ['changeLegacyLotDisposition'],
  'inventory/operations.service.ts': ['lockProduct', 'lockProduct', 'receiveDelivery', 'lockProduct',
    'receiveReturn', 'lockProduct', 'transferDisposition', 'lockProduct', 'disposeReturnedStock'],
};
export function verifyPostingCalls(files, reservations) {
  const calls = {};
  for (const [path, text] of files) {
    if (!path.startsWith('backend/src/')) continue;
    const observed = [...text.matchAll(/\bInventoryPostingService\s*\.\s*(\w+)\s*\(/g)].map(m => m[1]);
    if (observed.length) calls[path] = observed;
  }
  const expected = { ...posting };
  if (reservations) expected['inventory/reservations.service.ts'] = [
    'lockProduct', 'lockProduct', 'changeReservation', 'changeReservation', 'changeReservation',
  ];
  assert.deepEqual(calls, Object.fromEntries(Object.entries(expected).map(([key, value]) => [backend + key, value])),
    'posting callers changed, re-audit the paths');
  return Object.values(calls).flat().length;
}

export function scanRevision(sha, hasReservation, blobs = new Map()) {
  const selected = readRevision(sha, blobs);
  const files = new Map([...selected].map(([key, id]) => [key, blobs.get(id)]));
  const count = verifyPostingCalls(files, hasReservation);
  const migrations = [...files.keys()].filter(p => p.startsWith('backend/prisma/migrations/')).length;
  return { selected, count, migrations, fingerprint: digest(JSON.stringify([...selected])) };
}

const categories = [
  ['共用過帳與讀取', /^backend\/src\/lib\//],
  ['收銀及訂單', /^backend\/src\/modules\/(pos|orders)\//],
  ['批號、庫位、變動、保留及調節', /^backend\/src\/modules\/(inventory|product-batches)\//],
  ['後端其他模組、工作及組裝', /^backend\/src\//],
  ['後台', /^admin-ui\/src\//],
  ['收銀端', /^pos-ui\/src\//],
  ['型別及契約', /^packages\//],
  ['結構移轉', /^backend\/prisma\/migrations\//],
  ['安裝、角色、結構、還原及診斷', /^(backend\/(prisma|scripts)|scripts\/recovery)\//],
];

export function stockView({ candidates }) {
  const blobs = new Map();
  const revisions = [
    { key: '主線', sha: baseline },
    ...candidates.map(p => ({ key: p.lane, sha: p.evidence.subject.sha, source: p.source })),
  ];
  const all = new Map();
  for (const r of revisions) {
    const result = scanRevision(r.sha, ['A', 'E', 'F'].includes(r.key), blobs);
    assert.equal(result.migrations, ['A', 'B', 'C', 'E', 'F', 'H'].includes(r.key) ? 32 : 31);
    all.set(r.sha, result);
  }
  const union = [...new Set([...all.values()].flatMap(r => [...r.selected.keys()]))].sort();
  const lines = ['# 庫存讀寫路徑索引', '',
    '[業務口徑及驗證範圍](inventory.md) · [PR 對照](history.md) · [重跑工具](../../../../../../scripts/architecture/verify-stock-paths.mjs)', '',
    '以固定主線和各個送審版本的 Git 物件比對，共 ' + union.length + ' 個不同路徑。涵蓋相關源碼候選、介面宣告、移轉、安裝與診斷。路徑數和呼叫點均非操作次數。', '',
    '| 版本 | 提交 | 入選檔案 | 遷移 | 直接過帳呼叫 | 路徑及 Git blob 的 SHA-256 |',
    '|---|---|---:|---:|---:|---|'];
  for (const r of revisions) {
    const d = all.get(r.sha);
    lines.push('| ' + r.key + ' | [' + r.sha.slice(0, 10) + '](' + remote + '/tree/' + r.sha + ') | ' +
      d.selected.size + ' | ' + d.migrations + ' | ' + d.count + ' | `' + d.fingerprint + '` |');
  }
  lines.push('', '每個路徑連到本次最早出現的完整來源。後欄只列相對該分支直接基底有差異的候選，含新增與刪除。未列者沿用基底，並非每一版都存在。相依關係見 [PR 對照](history.md)。');
  let classified = 0;
  for (const category of categories) {
    const paths = union.filter(p => categories.find(([, re]) => re.test(p)) === category);
    if (!paths.length) continue;
    classified += paths.length;
    lines.push('', '## ' + category[0] + '（' + paths.length + '）', '',
      '| 相對 systems/enterprise-admin 的位置 | 相對基底有變更 |', '|---|---|');
    for (const name of paths) {
      const first = revisions.find(r => all.get(r.sha).selected.has(name));
      const url = r => remote + '/blob/' + r.sha + '/' + prefix + name;
      const differences = revisions.slice(1).filter(r =>
        all.get(r.sha).selected.get(name) !== all.get(r.source).selected.get(name));
      lines.push('| [`' + name + '`](' + url(first) + ') | ' + (differences.map(r =>
        all.get(r.sha).selected.has(name) ? '[' + r.key + '](' + url(r) + ')' : r.key + ' 移出').join('、') || '—') + ' |');
    }
  }
  assert.equal(classified, union.length);
  return lines.join('\n') + '\n';
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  assert(args.length === 0 || (args.length === 1 && args[0] === '--write'), 'unknown option');
  const data = snapshot();
  verifySnapshot(data);
  const view = stockView(data);
  const name = join(directory, 'stock-paths.md');
  if (args.length) writeFileSync(name, view);
  assert.equal(readFileSync(name, 'utf8'), view, 'stock audit changed');
  console.log('Checked ' + (data.candidates.length + 1) + ' Git revisions and their posting call sites.');
}

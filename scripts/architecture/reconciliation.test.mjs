import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { directory, snapshot, verifySnapshot } from './verify-reconciliation.mjs';
import { verifyViews, views } from './render-reconciliation.mjs';
import { relevant, verifyPostingCalls } from './verify-stock-paths.mjs';

const reference = snapshot();

test('dated reconciliation is offline and keeps the original ledger separate', () => {
  verifySnapshot(reference);
  assert.equal(reference.evidence.length, 4);
  assert.equal(reference.candidates.length, 10);
  assert.deepEqual(reference.status.entries.filter(r => r.verification === 'MASTER_COMPLETE').map(r => r.id),
    ['AR-00', 'AR-01']);
  assert.equal(reference.status.entries[2].issueState, 'CLOSED');
  assert.equal(reference.status.entries[2].verification, 'NOT_COMPLETE');
});

test('both human views match the same work items, checks, receipts and source PRs', () => {
  verifyViews(reference);
  const output = views(reference);
  assert.equal(output['acceptance.md'].match(/^## AR-\d\d$/gm).length, 24);
  assert.equal(output['acceptance.md'].match(/^\| (?:AC\d\d|TOOLS|CONTEXT) \|/gm).length, 106);
  assert.equal(output['history.md'].match(/^\| \[#\d+\]/gm).length, 52);
  assert.equal(output['history.md'].match(/^\| \[[A-J]\]\(receipts\//gm).length, 10);
});

test('stock links include the repository-relative project prefix and the original version', () => {
  const text = readFileSync(join(directory, 'stock-paths.md'), 'utf8');
  const links = [...text.matchAll(/\/blob\/([0-9a-f]{40})\/([^)]+)\)/g)];
  const versions = [reference.status.base, ...reference.candidates.map(c => c.evidence.subject.sha)];
  assert.equal(new Set(links.map(m => m[2])).size, 247);
  for (const [, sha, path] of links) {
    assert(versions.includes(sha));
    assert(path.startsWith('systems/enterprise-admin/'));
  }
  assert(!views(reference)['acceptance.md'].includes('/commit/b6ceab9'));
});

const find = (d, id = 'A') => d.candidates.find(p => p.lane === id);
const modify = [
  ['different valid intermediate tree', d => { d.integration.assembly.sources[2].tree = d.mainline.baseline.tree; }],
  ['different run year', d => { d.integration.runs[0].started = '2020-12-12T15:21:06Z'; }],
  ['plausible changed start on same day', d => { d.integration.runs[0].started = '2026-12-12T15:20:06Z'; }],
  ['wrong scope on integration', d => { d.integration.checkIds.push('AR-17-AC01'); }],
  ['extra check within the right task', d => { find(d).evidence.checkIds.push('AR-11-AC04'); }],
  ['a different PR workflow with a valid URL', d => { find(d).ci.run = find(d, 'B').ci.run; }],
  ['changed owner', d => { d.status.entries[4].owner = d.status.entries[11].owner + '代理'; }],
  ['replaced historical subject', d => { d.mainline.merged[0].prHead = d.status.base; }],
  ['local rehearsal promoted to release', d => { d.integration.localOnly = false; }],
  ['unknown integration check', d => { d.integration.checkIds.push('AR-23-AC00'); }],
  ['whole-program approval assumed', d => { d.integration.checkIds.push('AR-23-AC01'); }],
  ['source changed after rehearsal', d => { d.integration.assembly.sources[4].base = '1'.repeat(40); }],
  ['unexpected product change during assembly', d => { d.integration.assembly.testChanges.push('src/app.ts'); }],
  ['combined run dropped', d => { d.integration.runs.pop(); }],
  ['combined group linked to different log', d => { d.integration.runs[2].sha256 = '3'.repeat(64); }],
  ['upgrade review omitted', d => { delete d.integration.review.upgrade; }],
  ['closed issue promoted to full acceptance', d => { d.status.entries[2].implementation = 'MASTER_COMPLETE'; }],
  ['draft promoted to merged work', d => { find(d).state = 'MERGED'; }],
  ['old requirement treated as accepted', d => { d.requirements.requirements[0].verification = 'PASS'; }],
  ['missing work package', d => { d.status.entries.pop(); }],
  ['unowned work', d => { d.status.entries[9].owner = ' '; }],
  ['duplicate lane', d => { d.candidates[1].lane = 'A'; }],
  ['decision approval substituted', d => { d.manifest.decisions[0].status = 'APPROVED'; }],
  ['gate activated in local overlay', d => { d.status.entries[11].activation = 'READY'; }],
  ['ledger overwritten by candidate', d => { d.evidence.push(find(d).evidence); }],
  ['forged original ledger digest', d => { d.status.ledgerSha256 = 'a'.repeat(64); }],
  ['missing upstream', d => { d.upstream.compared.pop(); }],
  ['changed upstream pin', d => { d.upstream.compared[0].revision = 'b'.repeat(40); }],
  ['upstream license bytes substituted', d => { d.upstream.newDigests[0].sha256 = 'a'.repeat(64); }],
  ['foreign upstream URL', d => { d.upstream.newDigests[0].source = 'https://example.invalid'; }],
  ['duplicate upstream object', d => { d.upstream.compared[1] = d.upstream.compared[0]; }],
  ['unknown PR in task', d => { d.status.entries[7].merged.push(291); }],
  ['duplicated merge', d => { d.mainline.merged[1] = d.mainline.merged[0]; }],
  ['foundation tree differs', d => { d.mainline.merged.find(p => p.pr === 247).tree = '0'.repeat(40); }],
  ['path counts cannot exceed original changes', d => { d.mainline.merged[0].stillSameAtBaseline += 1000; }],
  ['receipt absent from own task', d => { d.status.entries[11].candidates = ['F']; }],
  ['evidence refers to another task', d => { find(d).evidence.checkIds = ['AR-12-AC01']; }],
  ['different stacked source', d => { find(d, 'H').source = d.status.base; }],
  ['missing review', d => { delete find(d).evidence.review; }],
  ['self review', d => { find(d).evidence.review.reviewer = find(d).evidence.executor; }],
  ['stale review', d => { find(d).evidence.review.sha = d.status.base; }],
  ['dirty checkout', d => { find(d).evidence.subject.dirty = true; }],
  ['failed checks inside a PASS', d => { find(d).evidence.exitCode = 1; }],
  ['receipt name changed', d => { find(d).evidence.artifacts[0].uri = 'receipts/B.txt'; }],
  ['altered receipt hash', d => { find(d).evidence.artifacts[0].sha256 = 'a'.repeat(64); }],
  ['private artifact switched', d => { const f = find(d).evidence.artifacts[1];
    f.sha256 = 'a'.repeat(64); f.uri = 'urn:sha256:' + f.sha256; }],
  ['private artifact omitted', d => { find(d).evidence.artifacts.pop(); }],
  ['limitation removed', d => { find(d).evidence.limitations.pop(); }],
  ['scope inflated', d => { find(d).evidence.scope += ' Unrestricted rollout'; }],
  ['stale CI', d => { find(d).ci.head = d.status.base; }],
  ['CI on a different base', d => { find(d, 'E').ci.base = d.status.base; }],
  ['missing hosted check', d => { find(d).ci.passed.pop(); }],
  ['skipped counted as passed', d => { const { ci } = find(d); ci.passed.push(ci.skipped.pop()); }],
  ['unresolved hosted check', d => { find(d).ci.other.push('pending'); }],
  ['substituted workflow URL', d => { find(d).ci.run += '/another/1'; }],
];
for (const [name, mutate] of modify) test('rejects ' + name, () => {
  const data = structuredClone(reference);
  mutate(data);
  assert.throws(() => verifySnapshot(data), assert.AssertionError);
});

test('source inventory separates read candidates and fixtures', () => {
  assert(relevant('backend/src/other.ts', 'const result = row.eligibleReleasedQuantity'));
  assert(relevant('backend/src/modules/pos/product-lookup.service.ts', ''));
  assert(relevant('backend/prisma/migrations/change/migration.sql', 'SELECT 1'));
  assert(relevant('admin-ui/src/page.tsx', 'quantity - reservedQuantity'));
  assert(!relevant('backend/src/__tests__/posting.ts', 'stock'));
  assert(!relevant('backend/src/other.test.ts', 'stock'));
  assert(!relevant('backend/src/other.ts', 'const pi = 3.14'));
});

test('a different posting caller and an omitted reservation write are detected', () => {
  const src = new Map();
  const declare = (p, methods) => src.set('backend/src/modules/' + p + '.ts',
    methods.split(' ').map(method => 'InventoryPostingService.' + method + '(args)').join('\n'));
  declare('orders/order.service', 'debitSale recordSale');
  declare('pos/checkout.service', 'debitSale recordSale');
  declare('product-batches/product-batches.service', 'receiveBatch');
  declare('product-batches/batch-audit.service', 'changeLegacyLotDisposition');
  declare('inventory/operations.service', 'lockProduct lockProduct receiveDelivery lockProduct receiveReturn ' +
    'lockProduct transferDisposition lockProduct disposeReturnedStock');
  assert.equal(verifyPostingCalls(src, false), 15);
  assert.throws(() => verifyPostingCalls(src, true), /posting callers/);
  declare('inventory/reservations.service', 'lockProduct lockProduct changeReservation changeReservation changeReservation');
  assert.equal(verifyPostingCalls(src, true), 20);
  declare('analytics/unexpected.service', 'debitSale');
  assert.throws(() => verifyPostingCalls(src, true), /posting callers/);
});

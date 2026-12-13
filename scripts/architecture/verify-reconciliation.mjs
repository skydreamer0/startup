// Reconcile a dated snapshot without assigning tasks or modifying the AR ledger.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest, loadPlan, planDir, readJson, root, validateEvidence, verifyManifest } from './verify-plan.mjs';

export const directory = join(root, planDir, 'reconciliation');
export const baseline = '535e64b2703ff50d46bb77bc79241201bcb41ab6';
export const remote = 'https://github.com/skydreamer0/startup';
const sha = /^[0-9a-f]{40}$/;
const fullDigest = /^[0-9a-f]{64}$/;
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const unique = values => Array.isArray(values) && values.length === new Set(values).size;
const kinds = ['MASTER_COMPLETE', 'PARTIAL_MERGED', 'CANDIDATE', 'DESIGN_ONLY', 'NOT_STARTED'];
const foundations = [247, 250, 256, 257, 258, 259, 260, 261, 266, 269, 270, 297, 298];
const repositories = ['frappe/erpnext', 'odoo/odoo', 'medusajs/medusa', 'vendurehq/vendure',
  'openboxes/openboxes', 'opensourcepos/opensourcepos', 'msupply-foundation/open-msupply'];
const sources = { E: 'A', F: 'A', H: 'C', J: 'D' };
const tasks = { A: '11', B: '12', C: '13', D: '16', E: '11', F: '11', G: '02', H: '13', I: '14', J: '16' };
const skipped = ['RC.1 archived source clean boot smoke', 'final-alpine'];
const common = [
  'Agent Context Validation', 'Backend CI', 'Admin UI CI', 'POS UI CI',
  'Backend CI worker', 'Admin UI CI worker', 'POS UI CI worker', 'CI change plan',
  'GitGuardian Security Checks', 'Dependency Review',
  'Batch audit PostgreSQL acceptance', 'Checkout abort retry PostgreSQL acceptance',
  'Exact SKU PostgreSQL and current POS browser acceptance', 'Exact-head POS dialog Chrome acceptance',
  'Inventory FEFO trace PostgreSQL acceptance', 'Order sequence PostgreSQL acceptance',
  'Private receiving PostgreSQL acceptance', 'Product pagination PostgreSQL acceptance',
];
const extra = ['CodeQL', 'Analyze (actions)', 'Analyze (javascript-typescript)', 'Analyze (python)'];

export function snapshot() {
  const json = name => readJson(join(directory, name + '.json'));
  return { ...loadPlan(), requirements: readJson(join(root, planDir, 'requirements.json')), status: json('status'), mainline: json('mainline'),
    upstream: json('upstream'), candidates: json('candidates'), integration: json('integration') };
}

function verifySources(upstream) {
  assert.equal(upstream.compared.length, 25);
  assert.equal(upstream.newDigests.length, 14);
  assert.equal(upstream.originalIndexSha256, 'dff30b058395f873f19f56e21f0b2a536b6d3a07c78e8235cc8f087430922dda');
  const pins = [...upstream.compared, ...upstream.newDigests];
  assert(unique(pins.map(f => f.source)), 'duplicate upstream path');
  const primary = new Set(upstream.compared.map(f => f.revision));
  assert.equal(primary.size, 7);
  assert.equal(pins.filter(f => primary.has(f.revision)).length, 30);
  assert.equal(new Set(pins.map(f => f.revision)).size, 10);
  for (const p of pins) {
    assert(repositories.includes(p.repository) && sha.test(p.revision), 'unrecognized revision');
    assert(p.path.split('/').every(part => /^[\w.-]+$/.test(part) && !['.', '..'].includes(part)));
    assert.equal(p.source, 'https://github.com/' + p.repository + '/blob/' + p.revision + '/' + p.path);
    assert(fullDigest.test(p.sha256) && Number.isSafeInteger(p.bytes) && p.bytes > 0);
    assert(pins.some(f => f.repository === p.repository && f.revision === p.revision &&
      /^license(\.txt|\.md)?$/i.test(f.path)), 'missing license at revision');
  }
  for (const name of repositories) assert(upstream.compared.some(f => f.repository === name));
  // Freeze the original comparison and the later reference-only set independently of local paths.
  const pinned = '3b13a5babd94d6fe6e3a35d6537a89a06f28f5d082dee885c31e16fe33256197';
  assert.equal(digest(JSON.stringify(upstream, null, 2) + '\n'), pinned, 'upstream snapshot changed');
  assert.equal(digest(readFileSync(join(directory, 'upstream.json'))), pinned, 'upstream file changed');
}

function verifyMainline({ baseline: base, merged, absorbed, separate }) {
  assert.equal(base.sha, baseline);
  assert.equal(base.tree, '241047475a50be4326f9cb3da3ab6386547ae93d');
  assert(merged.length === 52 && unique(merged.map(p => p.pr)) && unique(merged.map(p => p.merge)));
  for (const p of merged) {
    assert.equal(p.url, remote + '/pull/' + p.pr);
    assert([p.prHead, p.headTree, p.merge, p.tree].every(id => sha.test(id)));
    assert(Number.isInteger(p.changedPaths) && Number.isInteger(p.stillSameAtBaseline));
    assert(p.changedPaths > 0 && p.stillSameAtBaseline >= 0 && p.stillSameAtBaseline <= p.changedPaths);
  }
  for (const n of foundations) {
    const p = merged.find(r => r.pr === n);
    assert(p && p.headTree === p.tree, 'missing or mismatched foundation #' + n);
  }
  assert.deepEqual(absorbed.map(p => [p.pr, p.via]), [[262, 260], [263, 259], [264, 258]]);
  for (const p of absorbed) {
    assert(p.record.startsWith(remote + '/pull/' + p.pr + '#issuecomment-') && sha.test(p.head));
    assert(!merged.some(r => r.pr === p.pr));
  }
  assert.equal(separate.pr, 291);
  assert.equal(separate.state, 'DRAFT');
  assert.equal(separate.head, 'd40d5c570f147a29f3519f77695d29d2fbc063eb');
  assert(!merged.some(r => r.pr === separate.pr));
}

function verifyCandidate(p, data) {
  const { lane, pr, source, evidence: e, ci } = p;
  const task = data.manifest.tasks.find(t => t.id === 'AR-' + tasks[lane]);
  assert(task && e.taskId === task.id, 'wrong task for ' + lane);
  assert.equal(p.state, 'DRAFT');
  assert(nonempty(p.title));
  assert(Number.isInteger(pr) && pr > 304 && !data.mainline.merged.some(r => r.pr === pr));
  const parent = data.candidates.find(r => r.lane === sources[lane]);
  assert.equal(source, parent ? parent.evidence.subject.sha : baseline, 'wrong candidate base');
  assert.deepEqual(validateEvidence(e), []);
  assert.equal(e.result, 'PASS');
  assert.equal(e.id, 'PTR-' + lane + '-' + e.subject.sha.slice(0, 12));
  assert.equal(e.review?.result, 'PASS', 'independent review missing');
  assert.equal(e.review.sha, e.subject.sha, 'stale review');
  assert.notEqual(e.executor, e.review.reviewer, 'self-review');
  assert(unique(e.checkIds) && e.checkIds.every(id => task.requiredChecks.some(v => v.id === id)));
  assert(e.limitations.length > 0 && e.limitations.every(nonempty));
  assert(e.artifacts.length >= 5 && unique(e.artifacts.map(f => f.uri)));
  const [capture, ...privateFiles] = e.artifacts;
  assert.equal(capture.uri, 'receipts/' + lane + '.txt');
  const bytes = readFileSync(join(directory, capture.uri));
  assert.equal(digest(bytes), capture.sha256, 'receipt digest mismatch');
  const receipt = bytes.toString('utf8');
  const receiptLines = new Set(receipt.split('\n'));
  for (const id of ['PTR ' + lane + ' · ' + task.id + ' · Draft #' + pr + ' · ' + p.title,
    'Head   ' + e.subject.sha, 'Tree   ' + e.subject.tree, e.command, 'Base   ' + source,
    '執行　' + e.executor + '　　獨立代理　' + e.review.reviewer + '　　紀錄　' + e.recordedAt,
    '範圍　' + e.scope, '限制　' + e.limitations.join(' ')])
    assert(receiptLines.has(id), 'receipt identity mismatch');
  const privateDigests = [...receipt.matchAll(/(?:SHA-256 |  )([0-9a-f]{64})$/gm)].map(m => m[1]);
  assert.deepEqual(privateDigests.sort(), privateFiles.map(f => f.sha256).sort(), 'private capture mismatch');
  assert(!/\/Users\/|\/private\/|postgresql:\/\/|Bearer |@example\./i.test(receipt));
  for (const f of privateFiles) assert.equal(f.uri, 'urn:sha256:' + f.sha256);
  assert.equal(ci.head, e.subject.sha, 'stale CI');
  assert.equal(ci.base, source, 'stale CI base');
  assert.equal(ci.run, remote + '/actions/runs/' + ci.run.split('/').at(-1));
  assert(/^\d+$/.test(ci.run.split('/').at(-1)));
  assert(Number.isFinite(Date.parse(ci.observed)) && ci.observed.endsWith('Z'));
  assert(Date.parse(ci.observed) >= Date.parse(e.recordedAt), 'CI observation predates review');
  assert.deepEqual(ci.other, [], 'incomplete or failed checks in dated snapshot');
  assert.deepEqual(ci.skipped, skipped, 'skips must stay separate');
  assert.deepEqual(ci.passed, [...common, ...(parent ? [] : extra)].sort(), 'unexpected CI set');
  assert(data.status.entries.find(r => r.id === task.id).candidates.includes(lane));
}

function verifyIntegration({ integration: x, candidates, manifest }) {
  const { assembly: a, receipt } = x;
  assert.equal(x.localOnly, true, 'local rehearsal only');
  assert.equal(a.baseline, baseline);
  assert.equal(a.sources.map(s => s.lane).join(''), 'ABCDEFGIHJ');
  for (const s of a.sources) {
    const c = candidates.find(p => p.lane === s.lane);
    assert.equal(s.head, c.evidence.subject.sha);
    assert.equal(s.base, c.source);
    assert(sha.test(s.tree));
    assert.deepEqual(s.conflicts, s.lane === 'H' ? ['systems/enterprise-admin/ROADMAP.md'] : []);
  }
  assert.equal(a.sources.at(-1).tree, a.assembledTree);
  assert.equal(a.assembledTree, '60c9e360b92ed1923559915b93c28e00681e032e');
  assert.deepEqual(a.testChanges, ['reservation-admin-native.mjs', 'reservation-cell.ts',
    'reservation-native.mjs', 'reservation-two-desks.mjs'].map(path => 'systems/enterprise-admin/backend/scripts/' + path));
  assert.equal(a.sha256, '73b28eee74ad03249dc4c690246c65b5e686de2fc1861d8014ec69e75502aa44');
  assert.equal(a.verifiedCommit, '4094d2eef077e49def2b51ef09b5f1cf1c9eb982');
  assert.equal(a.verifiedTree, '8fc6de4492357c85a6e407605a8816ddb9beebed');
  assert.equal(a.changedPaths, 174);
  assert.equal(receipt.uri, 'receipts/integrated.txt');
  const bytes = readFileSync(join(directory, receipt.uri));
  assert.equal(digest(bytes), receipt.sha256);
  const body = bytes.toString('utf8').split('\n');
  assert(body.includes('Head   ' + a.verifiedCommit) && body.includes('Tree   ' + a.verifiedTree));
  assert.deepEqual(x.runs.map(r => r.group), [
    'admin-ui-build', 'pos-ui-build', 'two-desks', 'settled', 'mixed', 'split', 'contested', 'wave2',
    'policy', 'workspace', 'modules', 'recover-index', 'originals', 'fixture-types', 'fixture-lint',
    'api-types', 'migration-reader', 'admin-ui-types', 'pos-ui-types', 'pos-readonly', 'boundaries',
    'boundary-tests', 'compatible', 'context',
  ]);
  let previous = 0;
  for (const r of x.runs) {
    assert.equal(r.started.slice(0, 10), r.finished.slice(0, 10));
    assert(Date.parse(r.started) >= previous && Date.parse(r.finished) >= Date.parse(r.started));
    previous = Date.parse(r.finished);
    assert(fullDigest.test(r.sha256) && body.includes('PASS ' + r.group + ' ' + r.finished + ' ' + r.sha256));
  }
  assert.deepEqual(x.manifests.map(m => m.name), ['assembly', 'native', 'mixed-refund', 'upgrade', 'sql-proof']);
  for (const m of x.manifests) {
    assert(Number.isSafeInteger(m.count) && m.count > 0 && fullDigest.test(m.sha256));
    assert(body.includes(m.name + ' ' + m.count + ' ' + m.sha256));
  }
  for (const key of ['combined', 'upgrade']) {
    assert(fullDigest.test(x.review[key]) && body.includes('review ' + key + ' ' + x.review[key]));
  }
  const ids = new Set(manifest.tasks.flatMap(t => t.requiredChecks.map(v => v.id)));
  assert(unique(x.checkIds) && x.checkIds.every(id => ids.has(id)));
  assert(x.checkIds.includes('AR-02-AC03') && !x.checkIds.some(id => id.startsWith('AR-23-')));
}

export function verifySnapshot(data) {
  const { manifest, evidence, status, mainline, upstream, candidates } = data;
  assert.deepEqual(verifyManifest(manifest, evidence), []);
  assert.equal(status.base, baseline);
  for (const [file, key] of [['manifest', 'manifestSha256'], ['evidence', 'ledgerSha256']]) {
    assert.equal(status[key], digest(readFileSync(join(root, planDir, file + '.json'))));
    assert.deepEqual(data[file], readJson(join(root, planDir, file + '.json')));
  }
  assert.equal(status.manifestSha256, '1bcec793da0674ebca2b1574653c225176b813f3b164d02a2950276328512f1f');
  assert.equal(status.ledgerSha256, '14ff2d7a28dacffec87b876b2320c93df3e158f91b86703fbdd60037286dd0dc');
  const reqFile = join(root, planDir, 'requirements.json');
  assert.equal(digest(readFileSync(reqFile)), 'dacbec247773bedd30e6292098be68b775c32fbd423b99d6235698a7781e6576');
  assert.deepEqual(data.requirements, readJson(reqFile));
  const records = data.requirements.requirements;
  assert(records.length === 235 && records.every(r => r.verification === 'NOT_RUN'));
  assert.equal(digest(readFileSync(join(directory, 'receipts/frozen.txt'))),
    '42587f18fb75003a78958dced68d44b18adb5ee341962f7ddfc03f6c6a01664d', 'historical results');
  verifyMainline(mainline);
  verifySources(upstream);
  assert.deepEqual(candidates.map(c => c.lane).sort(), Object.keys(tasks));
  assert(unique(candidates.map(c => c.pr)) && unique(candidates.map(c => c.evidence.subject.sha)));
  assert.equal(status.entries.length, 24);
  assert.equal(status.asOf, '2026-12-12');
  assert.deepEqual(manifest.tasks.filter(t => t.status === 'complete').map(t => t.id), ['AR-00', 'AR-01']);
  assert.equal(manifest.tasks.flatMap(t => t.requiredChecks).length, 106);
  for (const [i, row] of status.entries.entries()) {
    const task = manifest.tasks[i];
    assert.equal(row.id, task.id);
    assert.equal(row.issue, task.issue);
    assert.equal(row.issueState, i < 3 ? 'CLOSED' : 'OPEN');
    assert([row.owner, row.title, row.scope, row.remaining].every(nonempty), 'missing owner, scope or gap');
    assert.equal(row.activation, 'BLOCKED');
    assert.equal(row.activation, task.activation);
    assert.equal(row.verification, task.status === 'complete' ? 'MASTER_COMPLETE' : 'NOT_COMPLETE');
    assert(kinds.includes(row.implementation));
    assert.equal(row.implementation === 'MASTER_COMPLETE', row.verification === 'MASTER_COMPLETE');
    assert(unique(row.merged) && row.merged.every(n => mainline.merged.some(p => p.pr === n)));
    assert(unique(row.candidates) && row.candidates.every(id => candidates.some(c => c.lane === id)));
    if (row.implementation === 'DESIGN_ONLY') assert.equal(row.merged.length, 0);
    if (row.implementation === 'MASTER_COMPLETE') {
      assert(row.merged.length);
      assert.equal(row.candidates.length, 0);
    }
    if (row.implementation === 'CANDIDATE') assert(row.candidates.length);
    if (row.implementation === 'PARTIAL_MERGED') assert(row.merged.length);
  }
  for (const p of candidates) verifyCandidate(p, data);
  verifyIntegration(data);
  assert(manifest.decisions.every(d => d.status === 'UNAPPROVED'));
  assert(manifest.activationGates.every(g => g.status === 'NOT_RUN'));
  // These are dated review inputs, including optional fields the human views
  // do not print. Keep the semantic checks above for specific diagnostics.
  // Changing a source, attribution or observation requires a new review.
  const pins = {
    mainline: 'cb638e1a349a85467330d38763acba1453b0ccbbf09371a82ef6526e99458b2b',
    integration: '5169e2e2f17414153b5f3afd085efd04ed6cc1ed9a7fba1217b1630cc132231f',
    status: 'fd8eb6b5ae01cd248b227afd25836aeb0a14df92c28cfdc97691921a777a0adc',
    candidates: 'fdab9b3d703b6b0ceaedeb80bb28e09e0a3302fd5ae3989b4fe7d4303b9554b5',
  };
  for (const [name, expected] of Object.entries(pins)) {
    assert.equal(digest(JSON.stringify(data[name], null, 2) + '\n'), expected, name + ' snapshot changed');
    assert.equal(digest(readFileSync(join(directory, name + '.json'))), expected, name + ' file changed');
  }
}

// Full Git history is optional for readers of an archive. These modes never fetch or write refs.
const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args], {
  cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
  env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
});
const tree = id => git('rev-parse', '--verify', id + '^{tree}').trim();
const changed = (a, b) => new Set(git('diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', a, b)
  .split('\0').filter(Boolean));

export function verifyHistory({ mainline, status }) {
  assert.equal(tree(baseline), mainline.baseline.tree);
  for (const [name, expected] of [['manifest', status.manifestSha256], ['evidence', status.ledgerSha256]])
    assert.equal(digest(git('show', baseline + ':' + planDir + '/' + name + '.json')), expected);
  for (const p of mainline.merged) {
    git('merge-base', '--is-ancestor', p.merge, baseline);
    assert.equal(tree(p.merge), p.tree, 'merge tree #' + p.pr);
    const paths = changed(p.merge + '^1', p.merge);
    const since = changed(p.merge, baseline);
    assert.equal(p.changedPaths, paths.size, 'path count #' + p.pr);
    assert.equal(p.stillSameAtBaseline, [...paths].filter(name => !since.has(name)).length, 'baseline #' + p.pr);
  }
}

export const archivedTools = 'b6ceab9ea87b027610f9cf7b4a5e043220107da1';
const correspondingTree = '8d277c732ec5dc2834bbbd2606f4a298ae2d6605';

function verifyLedgerFiles(evidence) {
  // The original AR-00 tools commit is unavailable. Check another commit with
  // the same tree, never substitute that commit as the tested or merged SHA.
  const early = evidence.filter(e => e.subject.sha === archivedTools);
  assert.equal(early.length, 2);
  for (const e of early) assert.equal(tree(correspondingTree), e.subject.tree);
  let count = 0;
  for (const e of evidence) {
    for (const f of e.artifacts) {
      const [id, ...fragments] = f.uri.startsWith(remote + '/blob/')
        ? f.uri.slice((remote + '/blob/').length).split('/') : [baseline, f.uri];
      assert(sha.test(id) && fragments.length > 0);
      const name = fragments.join('/');
      assert((name.startsWith('systems/enterprise-admin/') || name.startsWith('scripts/architecture/')) && !name.includes('..'));
      assert.equal(digest(git('cat-file', 'blob', id + ':' + name)), f.sha256, 'ledger artifact ' + name);
      count++;
    }
  }
  assert.equal(count, 23);
}

export function verifySubjects({ mainline, candidates, evidence }) {
  verifyLedgerFiles(evidence);
  // PR tips can disappear from a fresh clone even when the merge commit exists.
  for (const p of mainline.merged) assert.equal(tree(p.prHead), p.headTree, 'PR tree #' + p.pr);
  for (const p of candidates) {
    const { subject } = p.evidence;
    assert.equal(tree(subject.sha), subject.tree);
    assert.equal(git('merge-base', p.source, subject.sha).trim(), p.source);
    assert.notEqual(p.source, subject.sha);
  }
}

// Explicit network opt-in. Exact public file URLs only, without credentials, redirects or execution.
export async function verifyRemoteFiles({ upstream }) {
  verifySources(upstream);
  for (const f of [...upstream.compared, ...upstream.newDigests]) {
    const url = ['https://raw.githubusercontent.com', f.repository, f.revision, f.path].join('/');
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
    assert.equal(response.status, 200, f.source);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.length, f.bytes, f.source);
    assert.equal(digest(bytes), f.sha256, f.source);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const flags = process.argv.slice(2);
  assert(flags.every(f => ['--history', '--subjects', '--upstream'].includes(f)), 'unknown option');
  const data = snapshot();
  verifySnapshot(data);
  if (flags.includes('--history')) verifyHistory(data);
  if (flags.includes('--subjects')) verifySubjects(data);
  if (flags.includes('--upstream')) await verifyRemoteFiles(data);
  console.log('Snapshot checked', { baseline, optionalChecks: flags, merged: data.mainline.merged.length,
    drafts: data.candidates.length, tasks: data.status.entries.length,
    masterComplete: data.status.entries.filter(t => t.verification === 'MASTER_COMPLETE').map(t => t.id),
    compared: data.upstream.compared.length, firstDigests: data.upstream.newDigests.length });
}

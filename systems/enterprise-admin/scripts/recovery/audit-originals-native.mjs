// Disposable, socket-only PostgreSQL. No external connection, image root or database input.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs, { cp, link, lstat, mkdir, readFile, readdir, rename, symlink, truncate, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isolated, testEnv } from './owned-postgres-test.mjs';
import { capture, pgTools, restoreHeld } from './ready-snapshot.mjs';
import { auditOriginals } from './audit-originals.mjs';

const run = promisify(execFile);
const [bin, sourceSha] = process.argv.slice(2);
assert.match(sourceSha ?? '', /^[a-f0-9]{40}$/);
const hash = b => createHash('sha256').update(b).digest('hex');
const nameOf = (tenant, id) => hash(JSON.stringify(['original.v1', tenant, tenant, id])) + '.original';
const privateText = 'DO_NOT_RETURN_DRAFT_OR_OCR_NOTES';
const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const file = (path, data = bytes) => writeFile(path, data, { mode: 0o600, flag: 'wx' });
const cli = async (script, args, expectedExit = 0) => {
  const tool = fileURLToPath(new URL('./' + script, import.meta.url));
  const result = await run(process.execPath, [tool, ...args], { env: testEnv, timeout: 60_000 }).catch(error => error);
  assert.equal(result.code ?? 0, expectedExit, result.stderr + result.stdout);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
};

async function treeFingerprint(dir) {
  const rows = [];
  for (const name of (await readdir(dir)).sort()) {
    const path = join(dir, name);
    const stat = await lstat(path, { bigint: true });
    // No following links or evaluating FIFO contents in the test oracle either.
    const digest = stat.isFile() && stat.size < 1024n ? hash(await readFile(path)) : null;
    rows.push([name, stat.ino, stat.nlink, stat.mode, stat.size, stat.ctimeNs, stat.mtimeNs, digest].join(':'));
  }
  return hash(JSON.stringify(rows));
}

const result = await isolated(bin, async ({ base, cluster }) => {
  const src = await cluster('source'), restored = await cluster('restore'), older = await cluster('older');
  const role = 'fixture_owner', db = 'ph_restore_fixture', pg = socket => pgTools(bin, socket, role);
  const objects = join(base, 'objects'), originals = join(base, 'restored'), bundle = join(base, 'backup');
  await mkdir(objects, { mode: 0o700 });
  await src.create(db);
  await src.migrate(db);
  const withOCR = await src.sql(db, "SELECT to_regclass('public.receipt_ocr_jobs') IS NOT NULL") === 't';
  const records = [];
  for (let i = 0; i < 2; i++) {
    const tenant = randomUUID(), owner = randomUUID(), draft = randomUUID();
    await src.sql(db, `INSERT INTO tenants(id,name,slug) VALUES('${tenant}','Fixture','isolated-${i}');
      INSERT INTO users(id,tenant_id,email,password_hash,full_name,updated_at)
        VALUES('${owner}','${tenant}','isolated-${i}@example.test','unused','Synthetic',now());
      INSERT INTO receiving_drafts(id,tenant_id,owner_id,title,revision,payload,updated_at)
        VALUES('${draft}','${tenant}','${owner}','${privateText}',2,'{}',now());
      INSERT INTO receiving_draft_revisions(draft_id,tenant_id,owner_id,revision,payload)
        SELECT '${draft}','${tenant}','${owner}',revision,'{}' FROM generate_series(1,2) revision`);
    for (const state of i ? ['READY'] : ['READY', 'READY', 'STAGED']) {
      const id = randomUUID(), revision = records.length === 1 ? 2 : 1;
      const name = nameOf(tenant, id);
      records.push({ tenant, owner, draft, id, name });
      await file(join(objects, name));
      await src.sql(db, `INSERT INTO receipt_original_revisions
        (id,tenant_id,store_id,owner_id,draft_id,draft_revision,state,sha256,byte_length,media_type,ready_at)
        VALUES('${id}','${tenant}','${tenant}','${owner}','${draft}',${revision},'${state}',
          '${hash(bytes)}',${bytes.length},'image/png',${state === 'READY' ? 'now()' : 'NULL'})`);
    }
  }
  const [a, b, staged, other] = records;
  if (withOCR) {
    const job = randomUUID();
    await src.sql(db, `INSERT INTO receipt_ocr_jobs(id,tenant_id,store_id,owner_id,asset_id,source_sha256,state,fence)
      VALUES('${job}','${a.tenant}','${a.tenant}','${a.owner}','${a.id}','${hash(bytes)}','DONE',1);
      INSERT INTO receipt_ocr_proposals(job_id,binary_sha256,proposal)
      VALUES('${job}','${'d'.repeat(64)}','{"schema":"receipt-ocr-review/v1","reviewRequired":true,"engine":"apple-vision",
      "engineRevision":3,"notes":"${privateText}","binding":{"draftId":"${a.draft}","revision":1,"assetId":"${a.id}","sha256":"${hash(bytes)}"}}')`);
  }
  const sourceBefore = await treeFingerprint(objects);
  const { manifestSha256, readyOriginals } = await capture({ pg: pg(src.s), db, originals: objects, out: bundle, sourceSha });
  assert.equal(readyOriginals, 3);
  const receipt = await cli('ready-snapshot.mjs', ['restore-held', bin, restored.s, '5432', role, db,
    originals, bundle, sourceSha, manifestSha256, '--issue-original-audit']);
  assert.equal(receipt.mode, 'RECOVERY_HOLD');
  assert.match(receipt.originalAuditSha256, /^[a-f0-9]{64}$/);
  const originalAuditSha256 = receipt.originalAuditSha256;
  const args = { bin, socket: restored.s, port: '5432', role, db, originals, sourceSha, manifestSha256, originalAuditSha256 };
  const command = [bin, args.socket, args.port, role, db, originals, sourceSha, manifestSha256, originalAuditSha256];
  const runAudit = (overrides = {}) => auditOriginals({ ...args, ...overrides });
  const inspect = report => {
    for (const sensitive of [base, privateText, hash(bytes), originalAuditSha256, ...records.flatMap(Object.values)]) {
      assert.ok(!JSON.stringify(report).includes(sensitive), 'Unredacted result');
    }
    for (const key of ['newWritesAllowed', 'externalDispatchAllowed', 'deletionAuthorized']) assert.equal(report[key], false);
    if (report.status === 'INCOMPLETE') {
      assert.ok(!('counts' in report));
      assert.ok(!('samples' in report));
    }
    return report;
  };
  const incomplete = async (override, reason) => {
    const report = inspect(await runAudit(override));
    assert.equal(report.status, 'INCOMPLETE');
    if (reason) assert.equal(report.reason, reason);
  };
  const tables = ['receipt_original_revisions', 'receiving_drafts', 'receiving_draft_revisions',
    ...(withOCR ? ['receipt_ocr_jobs', 'receipt_ocr_proposals'] : [])];
  const database = () => restored.sql(db, tables.map(t =>
    'SELECT encode(sha256(convert_to(jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x))::text,\'UTF8\')),\'hex\') FROM ' + t + ' x'
  ).join(';'));
  const before = await database();
  const clean = await treeFingerprint(originals);
  const matched = inspect(await cli('audit-originals.mjs', command));
  assert.equal(matched.status, 'MATCHED');
  assert.equal(matched.counts.readyVerified, 3);
  assert.equal(matched.counts.stagedAbsent, 1);
  assert.equal(await treeFingerprint(originals), clean);
  assert.equal(await database(), before);
  console.log('PASS same bytes across two tenants and two draft revisions, STAGED intentionally absent');

  const otherRoot = join(base, 'earlier');
  const earlier = await restoreHeld({ pg: pg(older.s), db, originals: otherRoot, sourceSha, manifestSha256, bundle, issueOriginalAudit: true });
  assert.match(earlier.originalAuditSha256, /^[a-f0-9]{64}$/);
  assert.notEqual(earlier.originalAuditSha256, originalAuditSha256);
  await incomplete({ socket: older.s }, 'RECEIPT');
  await incomplete({ originals: otherRoot }, 'RECEIPT');
  await incomplete({ originalAuditSha256: earlier.originalAuditSha256 }, 'RECEIPT');
  await incomplete({ manifestSha256: 'b'.repeat(64) }, 'RECEIPT');
  await incomplete({ sourceSha: 'c'.repeat(40) }, 'RECEIPT');
  await incomplete({ socket: src.s }, 'HOLD');
  await incomplete({ socket: restored.s + ',unavailable' }, 'HOLD');
  await incomplete({ db: 'src' }, 'HOLD');
  assert.equal(inspect(await cli('audit-originals.mjs', command.slice(0, -1), 2)).reason, 'RECEIPT');
  const moved = join(base, 'moved');
  await rename(originals, moved);
  await cp(moved, originals, { recursive: true });
  await incomplete({}, 'RECEIPT');
  await rename(originals, join(base, 'replacement'));
  await rename(moved, originals);
  const pathAlias = join(base, 'alias');
  await symlink(base, pathAlias);
  await incomplete({ originals: join(pathAlias, 'restored') }, 'DIRECTORY');
  await incomplete({ socket: join(pathAlias, 'restore') }, 'DIRECTORY');
  assert.deepEqual(await runAudit(), matched);
  console.log('PASS old, missing and mismatched receipts, source DB, substituted root, linked ancestors and wrong hold generation blocked');

  const session = pg(restored.s).fenceProcess(db);
  const closed = once(session, 'close');
  try {
    const connected = once(session.stdout, 'data');
    session.stdin.write('BEGIN READ ONLY; SELECT 1;\n');
    await connected;
    await incomplete({}, 'HOLD');
  } finally {
    session.stdin.end('ROLLBACK;\n');
    await closed;
  }
  assert.deepEqual(await runAudit(), matched);
  console.log('PASS another active session withholds all findings until the held copy is quiescent');

  // Deterministic scheduling only. Both the replacement and the checked file
  // descriptor are real. The auditor gets no hooks or caller-provided inventory.
  const open = fs.open;
  let raced = false;
  const trap = mock.method(fs, 'open', async (path, ...rest) => {
    if (path === join(originals, a.name)) {
      raced = true;
      await writeFile(path, 'changed after lstat');
    }
    return open(path, ...rest);
  });
  syncBuiltinESMExports();
  try {
    await incomplete({}, 'CHANGED_DURING_AUDIT');
    assert.equal(raced, true);
  } finally {
    trap.mock.restore();
    syncBuiltinESMExports();
  }
  await writeFile(join(originals, a.name), bytes);
  assert.deepEqual(await runAudit(), matched);
  console.log('PASS a file changed between directory scan and open yields no partial classification');

  // Only this disposable held copy is damaged. Leave the originals and archive intact.
  const pathOf = r => join(originals, r.name);
  const replacement = Buffer.from(bytes);
  replacement[7] ^= 1;
  await writeFile(pathOf(a), replacement);
  await truncate(pathOf(b), 8 * 1024 * 1024 + 1);
  await rename(pathOf(other), join(base, 'removed'));
  await file(pathOf(staged), 'partial');
  const stray = () => join(originals, nameOf(a.tenant, randomUUID()));
  await file(stray());
  await file(stray(), '');
  await file(join(originals, privateText));
  const temp = join(originals, '.stage-' + randomUUID());
  await file(temp);
  await link(temp, stray());
  await symlink(join(objects, a.name), stray());
  await mkdir(stray());
  await run('/usr/bin/mkfifo', [stray()]);
  const dirty = await treeFingerprint(originals);
  const findings = inspect(await cli('audit-originals.mjs', command, 1));
  assert.equal(findings.status, 'REVIEW');
  assert.deepEqual(findings.counts, { readyVerified: 0, readyMissing: 1, sizeMismatch: 1, digestMismatch: 1,
    stagedAbsent: 0, stagedPresent: 1, temporary: 1, unexpected: 2, unsafe: 4, unreferencedInCopy: 1 });
  assert.deepEqual(await runAudit(), findings);
  assert.equal(await treeFingerprint(originals), dirty);
  assert.equal(await database(), before);
  assert.equal(await treeFingerprint(objects), sourceBefore);
  console.log('PASS missing, oversized, equal-length change, orphan in copy, incomplete, staged, temp, link, directory and FIFO');
  console.log('PASS redacted, repeatable output, no mutation to held tables, source or held evidence');

  for (let i = 0; i < 24; i++) await file(stray());
  const bounded = inspect(await runAudit());
  assert.equal(bounded.samples.length, 20);
  assert.equal(bounded.counts.unreferencedInCopy, 25);
  await restored.sql(db, `UPDATE receipt_original_revisions SET state='READY', ready_at=now() WHERE id='${staged.id}'`);
  await incomplete({}, 'RECEIPT');
  await restored.sql(db, `UPDATE receipt_original_revisions SET state='STAGED', ready_at=NULL WHERE id='${staged.id}'`);
  await restored.sql(db, `UPDATE receipt_original_revisions SET sha256='${'3'.repeat(64)}' WHERE id='${a.id}'`);
  await incomplete({}, withOCR ? 'OCR_SOURCE' : 'RECEIPT');
  await restored.sql(db, `UPDATE receipt_original_revisions SET sha256='${hash(bytes)}' WHERE id='${a.id}'`);
  assert.deepEqual(await runAudit(), bounded);
  if (withOCR) console.log('PASS #307 real migration, completed OCR proposal unchanged, mismatched source withheld');
  await restored.sql(db, `UPDATE receipt_original_revisions SET state='READY', ready_at='infinity' WHERE id='${staged.id}'`);
  await incomplete({}, 'INVENTORY');
  await restored.sql(db, `UPDATE receipt_original_revisions SET state='STAGED', ready_at=NULL WHERE id='${staged.id}'`);
  await restored.sql(db, `INSERT INTO receipt_original_revisions
    (id,tenant_id,store_id,owner_id,draft_id,draft_revision,state,sha256,byte_length,media_type,ready_at)
    SELECT gen_random_uuid(),'${a.tenant}','${a.tenant}','${a.owner}','${a.draft}',1,'READY',
      '${hash(bytes)}',8388608,'image/png',now() FROM generate_series(1,65)`);
  await incomplete({}, 'LIMIT');
  console.log('PASS state and record drift withheld, sample and byte budgets enforced before hashing');
  return { sourceSha, withOCR, version: await restored.sql(db, 'SHOW server_version'), counts: findings.counts };
});
console.log(JSON.stringify({ ...result, ownedClustersRemoved: 3 }));

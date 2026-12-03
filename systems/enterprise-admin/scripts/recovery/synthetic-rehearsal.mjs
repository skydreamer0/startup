// Test-only backup/restore. No caller-supplied DB URL, dump, store data or
// attachments. Owns both clusters; exposes neither TCP nor an application.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, cpSync, rmSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { checkRestoreEvidence, inspectRestoredCommand } from './check-restore-evidence.mjs';
import { verifyManifest } from './verify-manifest.mjs';

const bin = process.argv[2];
const sourceSha = process.argv[3];
if (!bin || !isAbsolute(bin) || !/^[0-9a-f]{40}$/.test(sourceSha ?? '') ||
    process.argv.length !== 4 || process.getuid?.() === 0) throw new Error('Usage: non-root node synthetic-rehearsal.mjs /absolute/postgresql/bin exactSourceSha');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PG')));
const base = mkdtempSync(join(tmpdir(), 'ar21-'));
const clusterNames = [];
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const dbName = 'ar21_synthetic';
const schemaVersion = 'ar21-synthetic-v1';
const receiptHash = 'a'.repeat(64);
const inDoubtHash = 'b'.repeat(64);
const laterHash = 'c'.repeat(64);
const run = (tool, args) =>
  execFileSync(join(bin, tool), args, { env, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 });
const pgArgs = (socket) => ['-h', socket, '-p', '5432', '-U', 'test'];
const query = (socket, db, sql) =>
  run('psql', [...pgArgs(socket), '-XAt', '-v', 'ON_ERROR_STOP=1', '-d', db, '-c', sql]).trim();
function start(name) {
  const socket = join(base, name);
  const data = join(socket, 'data');
  mkdirSync(socket, { mode: 0o700 });
  // pg_ctl passes -o options through a shell. Refuse paths needing escaping.
  if (!/^\/[\w./-]+$/.test(socket) || socket.length > 85) throw new Error('Use a short private TMPDIR path');
  run('initdb', ['-D', data, '-U', 'test', '--auth-local=trust', '--auth-host=reject', '--no-locale', '-E', 'UTF8']);
  clusterNames.push(data); // Any partially started, owned cluster is still cleaned.
  const log = join(socket, 'postgres.log');
  try {
    run('pg_ctl', ['-D', data, '-w', '-t', '12', '-l', log, '-o', `-h '' -k ${socket}`, 'start']);
  } catch (error) {
    let details;
    try { details = readFileSync(log, 'utf8').slice(-2000); } catch { details = 'postgres.log unavailable'; }
    throw new Error('Owned PostgreSQL start failed: ' + details, { cause: error });
  }
  assert.equal(query(socket, 'postgres', 'SHOW listen_addresses'), '');
  run('createdb', [...pgArgs(socket), '-T', 'template0', dbName]);
  assert.equal(query(socket, dbName, "SELECT count(*) FROM pg_tables WHERE schemaname='public'"), '0');
  return socket;
}

let report;
try {
  const source = start('source');
  const target = start('target');
  const attachment = Buffer.from('synthetic original asset\x00\x01');
  const filePath = 'assets/tenant-a/original.bin';
  const evidencePaths = join(base, 'backup');
  mkdirSync(join(evidencePaths, 'assets', 'tenant-a'), { recursive: true, mode: 0o700 });
  writeFileSync(join(evidencePaths, filePath), attachment, { mode: 0o600, flag: 'wx' });
  query(source, dbName, `
    CREATE TABLE receipt_facts(id text PRIMARY KEY, amount int NOT NULL);
    CREATE TABLE command_facts (tenant text, store text, kind text, id text, payload text, status text,
      result jsonb, payment text REFERENCES receipt_facts(id), PRIMARY KEY (tenant, kind, id));
    CREATE TABLE attachment_refs(path text PRIMARY KEY, tenant text, checksum text, bytes int);
    INSERT INTO receipt_facts VALUES ('receipt-1',60);
    INSERT INTO command_facts VALUES
      ('tenant-a','store-a','CHECKOUT','early','${receiptHash}','SUCCEEDED','{"receipt":"receipt-1"}','receipt-1'),
      ('tenant-a','store-a','PRINT','in-doubt','${inDoubtHash}','PENDING',NULL,NULL);
    INSERT INTO attachment_refs VALUES ('${filePath}','tenant-a','${hash(attachment)}',${attachment.length});
  `);
  // Source is a freshly created, exclusive fixture. Nothing writes to its DB
  // or asset path from this point until both snapshot artifacts are sealed.
  const dump = join(evidencePaths, 'archive.pg');
  const started = performance.now();
  run('pg_dump', [...pgArgs(source), '--format=custom', '--no-acl', '--no-owner', '--file', dump, dbName]);
  const backupMilliseconds = Math.round(performance.now() - started);
  const manifest = { version: 1, sourceSha, schemaVersion, files: [['database', 'archive.pg'], ['asset', filePath]].map(([kind, path]) => {
    const content = readFileSync(join(evidencePaths, path));
    return { kind, path, bytes: content.length, sha256: hash(content) };
  }) };
  writeFileSync(join(evidencePaths, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600, flag: 'wx' });
  // A real side effect after the backup boundary creates a missing local fact
  // in the restore. An unknown command still must never become a new action.
  query(source, dbName, `
    INSERT INTO receipt_facts VALUES ('receipt-after-backup',20);
    INSERT INTO command_facts VALUES
      ('tenant-a','store-a','CHECKOUT','late','${laterHash}','SUCCEEDED','{"receipt":"receipt-after-backup"}','receipt-after-backup');
  `);
  await verifyManifest(evidencePaths, manifest);
  const recovering = performance.now();
  run('pg_restore', [...pgArgs(target), '--no-acl', '--no-owner', '--single-transaction',
    '--exit-on-error', '--dbname', dbName, dump]);
  const restoredAssets = join(base, 'restored');
  mkdirSync(restoredAssets, { mode: 0o700 });
  cpSync(evidencePaths, restoredAssets, { recursive: true, errorOnExist: true, force: false });
  const assetReferences = JSON.parse(query(target, dbName, `SELECT coalesce(json_agg(json_build_object(
    'path',path,'tenantId',tenant,'sha256',checksum,'bytes',bytes)), '[]') FROM attachment_refs`));
  const evidence = await checkRestoreEvidence({ directory: restoredAssets, manifest, expectedSourceSha: sourceSha,
    expectedSchemaVersion: schemaVersion, assetReferences });
  const restoreMilliseconds = Math.round(performance.now() - recovering);
  assert.equal(evidence.mode, 'RECOVERY_HOLD');
  assert.equal(evidence.newWritesAllowed, false);
  assert.equal(evidence.externalDispatchAllowed, false);
  const facts = JSON.parse(query(target, dbName, `SELECT coalesce(json_agg(json_build_object(
    'tenantId',tenant,'storeId',store,'kind',kind,'commandId',id,'payloadHash',payload,'status',status,'result',result)), '[]')
    FROM command_facts`));
  const decide = (kind, commandId, payloadHash) => inspectRestoredCommand({ tenantId: 'tenant-a', storeId:'store-a',
    kind, commandId, payloadHash }, facts.find((fact) => fact.kind === kind && fact.commandId === commandId));
  assert.deepEqual(facts.find((fact) => fact.commandId === 'early')?.result, { receipt: 'receipt-1' });
  const decisions = {
    early: decide('CHECKOUT', 'early', receiptHash),
    conflictingEarly: decide('CHECKOUT', 'early', laterHash),
    later: decide('CHECKOUT', 'late', laterHash),
    inDoubt: decide('PRINT', 'in-doubt', inDoubtHash),
  };
  assert.deepEqual(decisions, { early: 'READ_EXISTING_RESULT', conflictingEarly: 'PAYLOAD_CONFLICT',
    later: 'RECONCILE_REQUIRED', inDoubt: 'RECONCILE_REQUIRED' });
  assert.equal(query(source, dbName, 'SELECT count(*) FROM receipt_facts'), '2');
  assert.equal(query(target, dbName, 'SELECT count(*) FROM receipt_facts'), '1');
  assert.equal(query(target, dbName, 'SELECT sum(amount) FROM receipt_facts'), '60');
  rmSync(join(restoredAssets, filePath));
  await assert.rejects(checkRestoreEvidence({ directory: restoredAssets, manifest, expectedSourceSha: sourceSha,
    expectedSchemaVersion: schemaVersion, assetReferences }), { code: 'ENOENT' });
  report = { status: 'PASS', syntheticOnly: true, server: query(target, dbName, 'SELECT version()'), backupMilliseconds,
    restoreMilliseconds, evidence, decisions, missingAttachmentRejected: true };
} finally {
  const stopErrors = [];
  for (const data of clusterNames.reverse()) {
    try {
      if (readFileSync(join(data, 'postmaster.pid'), 'utf8')) run('pg_ctl', ['-D', data, '-w', '-t', '12', '-m', 'fast', 'stop']);
    } catch (error) {
      if (error.code !== 'ENOENT') stopErrors.push(error);
    }
  }
  if (stopErrors.length) throw new AggregateError(stopErrors, 'Owned cluster shutdown failed; keep its data for diagnosis');
  rmSync(base, { recursive: true, force: true });
}
console.log(JSON.stringify({ ...report, isolatedClustersRemoved: 2 }, null, 2));

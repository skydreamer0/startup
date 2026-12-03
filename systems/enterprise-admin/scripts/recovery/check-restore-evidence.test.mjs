import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkRestoreEvidence, inspectRestoredCommand } from './check-restore-evidence.mjs';

const checksum = (data) => createHash('sha256').update(data).digest('hex');
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ar21-evidence-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const files = [];
  await mkdir(join(directory, 'assets'));
  for (const [kind, path, payload] of [['database', 'db.bin', Buffer.from('synthetic fake dump')],
    ['asset', 'assets/a.png', Buffer.from([1, 2, 3, 4])]]) {
    await writeFile(join(directory, path), payload);
    files.push({ kind, path, bytes: payload.length, sha256: checksum(payload) });
  }
  const expectedSourceSha = '1'.repeat(40);
  const expectedSchemaVersion = 'synthetic-fixture-1';
  const manifest = { version: 1, sourceSha: expectedSourceSha, schemaVersion: expectedSchemaVersion, files };
  const assetReferences = [{ path: files[1].path, sha256: files[1].sha256, bytes: files[1].bytes, tenantId: 'tenant-a' }];
  return { directory, expectedSourceSha, expectedSchemaVersion, manifest, assetReferences };
}

test('valid bytes and snapshot references still cannot release recovery hold', async (t) => {
  const result = await checkRestoreEvidence(await fixture(t));
  assert.equal(result.verifiedFiles, 2);
  assert.equal(result.verifiedAssetReferences, 1);
  assert.equal(result.mode, 'RECOVERY_HOLD');
  assert.equal(result.restoreAuthorized, false);
  assert.equal(result.newWritesAllowed, false);
  assert.equal(result.externalDispatchAllowed, false);
});

test('valid bytes are not enough when snapshot reference inventory is missing or incomplete', async (t) => {
  const f = await fixture(t);
  await assert.rejects(checkRestoreEvidence({ ...f, assetReferences: undefined }), /independent asset reference/);
  await assert.rejects(checkRestoreEvidence({ ...f, assetReferences: [] }), /unreferenced manifest assets/);
  await assert.rejects(checkRestoreEvidence({ ...f, assetReferences: [{ ...f.assetReferences[0], path: 'assets/other.png' }] }), /mismatched snapshot/);
});

test('an attachment must have the exact snapshot hash, length and a single owned reference', async (t) => {
  const f = await fixture(t);
  const [original] = f.assetReferences;
  await assert.rejects(checkRestoreEvidence({ ...f, assetReferences: [{ ...original, sha256: 'a'.repeat(64) }] }), /mismatched snapshot/);
  await assert.rejects(checkRestoreEvidence({ ...f, assetReferences: [{ ...original, bytes: original.bytes + 1 }] }), /mismatched snapshot/);
  await assert.rejects(checkRestoreEvidence({ ...f, assetReferences: [original, { ...original, tenantId: 'tenant-b' }] }), /duplicate/);
  await rm(join(f.directory, original.path));
  await assert.rejects(checkRestoreEvidence(f), { code: 'ENOENT' });
});

test('refuses incompatible source or schema and any bytes tampered after export', async (t) => {
  const f = await fixture(t);
  await assert.rejects(checkRestoreEvidence({ ...f, expectedSourceSha: '9'.repeat(40) }), /source or schema/);
  await assert.rejects(checkRestoreEvidence({ ...f, expectedSchemaVersion: 'other' }), /source or schema/);
  await writeFile(join(f.directory, f.assetReferences[0].path), Buffer.from([1, 9, 3, 4]));
  await assert.rejects(checkRestoreEvidence(f), /integrity mismatch/);
});

test('same scoped, confirmed command can be read; changed body cannot reuse it', () => {
  const id = { tenantId: 'tenant-a', storeId: 'store-a', kind: 'CHECKOUT', commandId: 'cmd-1', payloadHash: '1'.repeat(64) };
  const saved = { ...id, status: 'SUCCEEDED', result: { receipt: 'original' } };
  assert.equal(inspectRestoredCommand(id, saved), 'READ_EXISTING_RESULT');
  assert.equal(inspectRestoredCommand({ ...id, payloadHash: '2'.repeat(64) }, saved), 'PAYLOAD_CONFLICT');
});

test('an absent, pending, unknown or out-of-scope command never becomes a new send', () => {
  const id = { tenantId: 'tenant-a', storeId: 'store-a', kind: 'CHECKOUT', commandId: 'cmd-1', payloadHash: '1'.repeat(64) };
  const saved = { ...id, status: 'SUCCEEDED', result: { receipt: 'original' } };
  for (const candidate of [undefined, { ...saved, status: 'PENDING' }, { ...saved, status: 'UNKNOWN' },
    { ...saved, result: null }, { ...saved, tenantId: 'tenant-b' },
    { ...saved, storeId: 'store-b' }, { ...saved, kind: 'REFUND' }, { ...saved, commandId: 'cmd-2' }]) {
    assert.equal(inspectRestoredCommand(id, candidate), 'RECONCILE_REQUIRED');
  }
  assert.throws(() => inspectRestoredCommand({ ...id, payloadHash: 'invalid' }, saved), /invalid command/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { verifyManifest } from './verify-manifest.mjs';
const entry = (path, kind, text) => ({ path, kind, bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') });
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'recovery-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'assets'));
  await writeFile(join(root, 'db.dump'), 'synthetic');
  await writeFile(join(root, 'assets/photo'), 'image');
  return {root, manifest: {version: 1, sourceSha: 'a'.repeat(40), schemaVersion: 'fixture', files: [entry('db.dump', 'database', 'synthetic'), entry('assets/photo', 'asset', 'image')]}};
}
test('valid isolated artifacts do not authorize restore', async t => { const {root,manifest}=await fixture(t); assert.deepEqual(await verifyManifest(root,manifest),{verifiedFiles:2,sourceSha:'a'.repeat(40),schemaVersion:'fixture',restoreAuthorized:false}); });
test('modified bytes with same size fail', async t => {const {root,manifest}=await fixture(t); await writeFile(join(root,'db.dump'),'corrupted'); await assert.rejects(verifyManifest(root,manifest),/integrity mismatch/);});
test('missing asset fails', async t => {const {root,manifest}=await fixture(t); await rm(join(root,'assets/photo')); await assert.rejects(verifyManifest(root,manifest),/ENOENT/);});
test('traversal and alternate path forms fail', async t => {const {root,manifest}=await fixture(t); for(const path of ['../db.dump','/db.dump','assets/../db.dump','assets\\photo','C:db.dump','assets//photo']) {manifest.files[1].path=path; await assert.rejects(verifyManifest(root,manifest),/unsafe path/);}});
test('case-insensitive duplicate and missing dump fail', async t => {const {root,manifest}=await fixture(t); manifest.files.push({...manifest.files[1],path:'ASSETS/PHOTO'}); await assert.rejects(verifyManifest(root,manifest),/duplicate path/); manifest.files=[manifest.files[1]]; await assert.rejects(verifyManifest(root,manifest),/one database dump/);});
test('symlink escape fails before streaming', async t => {const {root,manifest}=await fixture(t); await rm(join(root,'assets/photo')); await symlink(join(root,'db.dump'),join(root,'assets/photo')); await assert.rejects(verifyManifest(root,manifest),/unexpected file type/);});
test('invalid SHA and oversize file fail', async t => {const {root,manifest}=await fixture(t); await assert.rejects(verifyManifest(root,{...manifest,sourceSha:'short'}),/invalid manifest/); manifest.files[0].bytes=1; await assert.rejects(verifyManifest(root,manifest),/size mismatch/);});

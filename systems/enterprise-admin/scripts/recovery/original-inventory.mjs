// Shared with ready-snapshot. No file enumeration, publication, cleanup or authorization.
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const check = (ok, message) => { if (!ok) throw new Error(message); };
const maxRows = 10_000;
export const maxOriginalBytes = 8 * 1024 * 1024;
export const uuid4 = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;
const sha256 = /^[a-f0-9]{64}$/;
const validId = value => typeof value === 'string' && value.trim() && value.length <= 256;

export async function privateDir(path) {
  check(isAbsolute(path) && process.getuid?.() > 0, 'Private local POSIX directory required');
  const info = await lstat(path);
  check(info.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o077)
    && await realpath(path) === path,'Directory must be canonical, private (0700), owned, and not a link');
}

export function originalName(tenantId, storeId, id) {
  return hash(['original.v1', tenantId, storeId, id]) + '.original';
}

export class Unavailable extends Error {}
export function requireAudit(condition, reason = 'INVENTORY') {
  if (!condition) throw new Unavailable(reason);
}

// Check each component without following links, even when a path was replaced
// since the restore. As for capture, the ancestors and local owner must be trusted.
export async function localDirectory(path) {
  requireAudit(isAbsolute(path) && path === resolve(path), 'DIRECTORY');
  let current = '/';
  for (const part of path.slice(1).split('/')) {
    current = join(current, part);
    requireAudit((await lstat(current)).isDirectory(), 'DIRECTORY');
  }
  await privateDir(path);
  return lstat(path, { bigint: true });
}

const readOnly = `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
 SET LOCAL search_path=pg_catalog;
 SET LOCAL lock_timeout='1s'; SET LOCAL statement_timeout='10s';
 SET LOCAL row_security=off; SET LOCAL TIME ZONE 'UTC'; SET LOCAL DateStyle='ISO, YMD'; `;

// First check the cluster via postgres. Never enumerate a live DB or a role's partial scope.
async function heldMarker(pg, db) {
  requireAudit(/^ph_restore_[a-z0-9_]+$/.test(db) && db.length <= 63, 'HOLD');
  // libpq accepts comma-separated host lists even in a single -h argument.
  requireAudit(!pg.socket.includes(','), 'HOLD');
  await localDirectory(pg.socket);
  const socket = await lstat(join(pg.socket, '.s.PGSQL.' + pg.port));
  requireAudit(socket.isSocket() && socket.uid === process.getuid(), 'HOLD');
  const line = await pg.sql('postgres', readOnly + `
    SELECT json_build_array(datname,shobj_description(oid,'pg_database'))
    FROM pg_database WHERE datname NOT IN ('postgres','template0','template1')
      AND current_setting('listen_addresses')=''
      AND NOT EXISTS (SELECT FROM pg_roles WHERE rolcanlogin AND rolname<>current_user)
      AND NOT EXISTS (SELECT FROM pg_stat_activity WHERE backend_type='client backend'
                       AND pid<>pg_backend_pid())
      AND NOT EXISTS (SELECT FROM pg_prepared_xacts) LIMIT 2`);
  requireAudit(line && !line.includes('\n'), 'HOLD');
  const [name, marker] = JSON.parse(line);
  requireAudit(name === db && /^pharmacy-recovery-hold:v1:[\da-f]{64}$/.test(marker), 'HOLD');
  return marker;
}

// The first query protects the database selection. The second checks that the hold
// still applies inside the database. No OCR payloads are fetched, even with #307.
async function checkSources(pg, db, marker) {
  const [current, hasJobs, migrated] = JSON.parse(await pg.sql(db, readOnly + `
    SELECT json_build_array(shobj_description(oid,'pg_database'),
      to_regclass('public.receipt_ocr_jobs') IS NOT NULL,
      EXISTS (SELECT FROM public._prisma_migrations WHERE finished_at IS NOT NULL
        AND rolled_back_at IS NULL AND migration_name='20261212140000_scoped_local_jobs'))
    FROM pg_database WHERE datname=current_database()`));
  requireAudit(current === marker, 'HOLD');
  requireAudit(hasJobs === migrated, 'OCR_SOURCE');
  if (!hasJobs) return;
  const consistent = await pg.sql(db, readOnly + `SELECT NOT EXISTS (
    SELECT FROM public.receipt_ocr_jobs j LEFT JOIN public.receipt_original_revisions o ON
      (o.id,o.tenant_id,o.store_id,o.owner_id,o.sha256) =
      (j.asset_id,j.tenant_id,j.store_id,j.owner_id,j.source_sha256)
      AND o.state='READY' AND o.media_type='image/png'
    WHERE o.id IS NULL)`);
  requireAudit(consistent === 't', 'OCR_SOURCE');
}

async function references(pg, db) {
  // All tenants, historical draft revisions and both states. A failed join or
  // unexpected state invalidates the entire comparison, never just that record.
  const text = await pg.sql(db, readOnly + `
    SELECT json_build_array(o.tenant_id,o.store_id,o.id,o.sha256,o.byte_length,o.state,
      o.media_type,o.ready_at,o.owner_id,o.draft_id,o.draft_revision,o.created_at,
      d.id IS NOT NULL AND r.draft_id IS NOT NULL AND s.id IS NOT NULL
      AND isfinite(o.created_at) AND (o.ready_at IS NULL OR isfinite(o.ready_at)))
    FROM public.receipt_original_revisions o
    LEFT JOIN public.receiving_drafts d ON (d.id,d.owner_id,d.tenant_id)=(o.draft_id,o.owner_id,o.tenant_id)
    LEFT JOIN public.receiving_draft_revisions r ON (r.draft_id,r.revision,r.owner_id,r.tenant_id)=
      (o.draft_id,o.draft_revision,o.owner_id,o.tenant_id)
    LEFT JOIN public.stores s ON (s.id,s.tenant_id)=(o.store_id,o.tenant_id)
    ORDER BY o.id LIMIT ${maxRows + 1}`);
  const rows = text ? text.split('\n') : [];
  requireAudit(rows.length <= maxRows, 'LIMIT');
  const files = new Map(), ids = new Set();
  let bytes = 0;
  for (const row of rows) {
    const [tenant, store, id, digest, size, state, media, ready, owner, draft, revision, created, linked] = JSON.parse(row);
    requireAudit(linked === true && validId(tenant) && tenant === store && validId(owner)
      && validId(draft) && Number.isInteger(revision) && revision > 0 && created
      && uuid4.test(id) && !ids.has(id) && sha256.test(digest)
      && Number.isSafeInteger(size) && size > 0 && size <= maxOriginalBytes
      && ['image/png', 'image/jpeg'].includes(media)
      && ((state === 'READY' && ready) || (state === 'STAGED' && ready === null)));
    const name = originalName(tenant, store, id);
    requireAudit(!files.has(name));
    files.set(name, { state, digest, size });
    ids.add(id);
    if (state === 'READY') bytes += size;
  }
  requireAudit(bytes <= 512 * 1024 * 1024, 'LIMIT');
  return { files, fingerprint: hash(rows) };
}

export async function inventory({ pg, db, originals, sourceSha, manifestSha256, schemaKey }) {
  requireAudit(/^[a-f0-9]{40}$/.test(sourceSha) && sha256.test(manifestSha256), 'RECEIPT');
  const root = await localDirectory(originals);
  const marker = await heldMarker(pg, db);
  const schema = await schemaKey(pg, db, readOnly);
  await checkSources(pg, db, marker);
  const { files, fingerprint } = await references(pg, db);
  const seal = hash(['original.audit.v1', sourceSha, manifestSha256, schema, db, marker,
    String(root.dev), String(root.ino), String(root.birthtimeNs), fingerprint]);
  return { files, marker, root, seal };
}

// Only invoked by the opt-in path after #271 compared the restored database,
// authenticated manifest and copied READY bytes. The default restore stays unchanged.
export async function issueAuditSeal(options) {
  try {
    const { files, marker, seal } = await inventory(options);
    requireAudit(marker === options.marker);
    const ready = [...files].filter(([, ref]) => ref.state === 'READY');
    requireAudit(ready.length === options.refs.length && ready.every(([name, ref], i) => {
      const expected = options.refs[i];
      return expected.path === 'originals/' + name && expected.sha256 === ref.digest && expected.bytes === ref.size;
    }));
    return seal;
  } catch {
    return null; // No audit evidence. Never expose psql errors, identifiers or paths.
  }
}

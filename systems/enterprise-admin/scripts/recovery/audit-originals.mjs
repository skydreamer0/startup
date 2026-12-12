// Read-only comparison of one already authorized, quiescent #271 held copy.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pgTools, schemaKey } from './ready-snapshot.mjs';
import { inventory, localDirectory, maxOriginalBytes, requireAudit, Unavailable, uuid4 } from './original-inventory.mjs';

const boundary = { scope: 'HELD_COPY_ONLY', deletionAuthorized: false, newWritesAllowed: false, externalDispatchAllowed: false };
const stamp = s => [s.dev, s.ino, s.size, s.nlink, s.mode, s.uid, s.ctimeNs, s.mtimeNs].join('/');
const changed = 'CHANGED_DURING_AUDIT';
const maxEntries = 20_000;
const sampleLimit = 20;

async function list(root, initial) {
  requireAudit(stamp(await localDirectory(root)) === stamp(initial), changed);
  const entries = new Map();
  for await (const entry of await opendir(root)) {
    requireAudit(entries.size < maxEntries, 'LIMIT');
    const name = entry.name;
    requireAudit(!entries.has(name), changed);
    // Only derive paths from exact, canonical local object names. Never recurse.
    const canonical = /^[a-f0-9]{64}\.original$/.test(name);
    entries.set(name, canonical ? await lstat(join(root, name), { bigint: true }) : null);
  }
  requireAudit(stamp(await localDirectory(root)) === stamp(initial), changed);
  return entries;
}

async function digestOf(path, stat, buffer) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    requireAudit(stamp(await fd.stat({ bigint: true })) === stamp(stat), changed);
    const hash = createHash('sha256');
    const size = Number(stat.size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
      requireAudit(bytesRead > 0, changed);
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    requireAudit((await fd.read(buffer, 0, 1, offset)).bytesRead === 0
      && stamp(await fd.stat({ bigint: true })) === stamp(stat), changed);
    return hash.digest('hex');
  } finally {
    await fd.close();
  }
}

async function compare(originals, { root, files, seal }, entries) {
  const counts = { readyVerified: 0, readyMissing: 0, sizeMismatch: 0, digestMismatch: 0,
    stagedAbsent: 0, stagedPresent: 0, temporary: 0, unexpected: 0, unsafe: 0, unreferencedInCopy: 0 };
  const samples = [];
  // Bounded labels help a custodian correlate incidents inside the same isolated
  // copy. Never output a path, database key, original digest, or an unknown name.
  function incident(kind, name) {
    counts[kind]++;
    if (name && samples.length < sampleLimit) {
      const tag = createHash('sha256').update(JSON.stringify(['audit.label.v1', seal, name])).digest('hex').slice(0, 24);
      samples.push({ kind, tag });
    }
  }
  for (const [name, ref] of files) {
    if (entries.has(name)) continue;
    if (ref.state === 'STAGED') counts.stagedAbsent++;
    else incident('readyMissing', name);
  }
  const buffer = Buffer.alloc(64 * 1024);
  for (const name of [...entries.keys()].sort()) {
    const stat = entries.get(name);
    if (!stat) {
      incident(name.startsWith('.stage-') && uuid4.test(name.slice(7)) ? 'temporary' : 'unexpected');
      continue;
    }
    if (!stat.isFile() || stat.dev !== root.dev || stat.uid !== root.uid
        || stat.nlink !== 1n || (stat.mode & 0o077n) !== 0n) {
      incident('unsafe', name);
      continue;
    }
    const ref = files.get(name);
    if (!ref) {
      // No assertion about ownership outside this exact copy. Never read stray bytes.
      if (stat.size > 0n && stat.size <= BigInt(maxOriginalBytes)) incident('unreferencedInCopy', name);
      else incident('unexpected');
    } else if (ref.state === 'STAGED') {
      incident('stagedPresent', name);
    } else if (stat.size !== BigInt(ref.size)) {
      incident('sizeMismatch', name);
    } else if (await digestOf(join(originals, name), stat, buffer) !== ref.digest) {
      incident('digestMismatch', name);
    } else {
      counts.readyVerified++;
    }
  }
  const matched = counts.readyVerified + counts.stagedAbsent === files.size && counts.readyVerified === entries.size;
  return { status: matched ? 'MATCHED' : 'REVIEW', counts, samples };
}

export async function auditOriginals({ bin, socket, port, role, db, originals, sourceSha, manifestSha256, originalAuditSha256 }) {
  try {
    requireAudit(/^[a-f0-9]{64}$/.test(originalAuditSha256), 'RECEIPT');
    const pg = pgTools(bin, socket, role, port);
    const args = { pg, db, originals, sourceSha, manifestSha256, schemaKey };
    const first = await inventory(args);
    requireAudit(first.seal === originalAuditSha256, 'RECEIPT');
    const entries = await list(originals, first.root);
    const report = await compare(originals, first, entries);
    // Never return a subset or classify leftovers when the scope or copy changed.
    const last = await inventory(args);
    requireAudit(last.seal === first.seal, changed);
    const after = await list(originals, first.root);
    requireAudit(after.size === entries.size, changed);
    for (const [name, stat] of entries) {
      requireAudit(after.has(name) && (!stat || stamp(after.get(name)) === stamp(stat)), changed);
    }
    return { ...boundary, ...report };
  } catch (error) {
    return { ...boundary, status: 'INCOMPLETE', reason: error instanceof Unavailable ? error.message : 'UNAVAILABLE' };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [bin, socket, port, role, db, originals, sourceSha, manifestSha256, originalAuditSha256] = process.argv.slice(2);
  const report = await auditOriginals({ bin, socket, port, role, db, originals, sourceSha, manifestSha256,
    originalAuditSha256: process.argv.length === 11 ? originalAuditSha256 : undefined });
  console.log(JSON.stringify(report));
  process.exitCode = { MATCHED: 0, REVIEW: 1, INCOMPLETE: 2 }[report.status];
}

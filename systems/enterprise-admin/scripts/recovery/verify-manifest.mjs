import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { join, relative, isAbsolute } from 'node:path';

const fail = (message) => { throw new Error('Recovery manifest: ' + message); };
const hex = (s, n) => typeof s === 'string' && s.length === n && /^[a-f0-9]+$/.test(s);

// Preparation-only contract; never opens a database or enables a restored writer.
export async function verifyManifest(root, manifest) {
  if (!manifest || manifest.version !== 1 || !hex(manifest.sourceSha, 40) ||
      typeof manifest.schemaVersion !== 'string' || !manifest.schemaVersion.trim() ||
      !Array.isArray(manifest.files) || !manifest.files.length) fail('invalid manifest');
  const base = await realpath(root);
  if (!(await lstat(base)).isDirectory()) fail('root is not a directory');
  const seen = new Set();
  let dumps = 0;
  for (const item of manifest.files) {
    if (!item || !['database', 'asset'].includes(item.kind) ||
        !Number.isSafeInteger(item.bytes) || item.bytes < 0 || !hex(item.sha256, 64) ||
        typeof item.path !== 'string') fail('invalid file record');
    const parts = item.path.split('/');
    if (parts.some(p => !p || p === '.' || p === '..' || /[\\:\x00-\x1f\x7f]/.test(p))) fail('unsafe path');
    const key = item.path.normalize('NFC').toLowerCase();
    if (seen.has(key)) fail('duplicate path');
    seen.add(key);
    if (item.kind === 'database') dumps++;
    if (item.kind === 'database' && item.bytes === 0) fail('empty database dump');
  }
  if (dumps !== 1) fail('expected one database dump');
  // Caller must own an immutable, isolated artifact directory for the whole check.
  for (const item of manifest.files) {
    let target = base;
    const parts = item.path.split('/');
    for (const [i, part] of parts.entries()) {
      target = join(target, part);
      const st = await lstat(target);
      if (st.isSymbolicLink() || (i === parts.length - 1 ? !st.isFile() : !st.isDirectory())) fail('unexpected file type');
    }
    const rel = relative(base, await realpath(target));
    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) fail('outside artifact root');
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of createReadStream(target)) { bytes += chunk.length; hash.update(chunk); if (bytes > item.bytes) fail('size mismatch'); }
    if (bytes !== item.bytes || hash.digest('hex') !== item.sha256) fail('integrity mismatch');
  }
  return { verifiedFiles: seen.size, sourceSha: manifest.sourceSha, schemaVersion: manifest.schemaVersion, restoreAuthorized: false };
}

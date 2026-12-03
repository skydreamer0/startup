import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, realpath, unlink } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import type { FileHandle } from 'node:fs/promises';

export interface OriginalRef {
  readonly tenantId: string;
  readonly storeId: string;
  readonly revisionId: string;
}
export interface OriginalDigest {
  readonly sha256: string;
  readonly byteLength: number;
}
const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const idOk = (s: unknown) => typeof s === 'string' && s.trim().length > 0 && s.length <= 256;
const errno = (e: unknown, code: string) => (e as NodeJS.ErrnoException | null)?.code === code;
const v4 = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/;

// Original references are server-derived. This leaf does not grant access, expose
// paths or mark DB metadata READY. Callers must check ACL/revision and image type
// before use; accept original bytes only, never archive extraction/active previews.
export class LocalOriginalStore {
  private constructor(private readonly root: string, private readonly maxBytes: number) {}

  static async open(root: string, maxBytes: number) {
    if (!isAbsolute(root) || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 64 * 1024 * 1024) {
      throw new Error('INVALID_ORIGINAL_STORE_CONFIGURATION');
    }
    const path = resolve(root);
    const info = await lstat(path);
    // Linux/local POSIX backend: a service-owned, private directory is required.
    // Do not silently treat Windows mode bits as equivalent to an audited ACL.
    if (!process.getuid || !info.isDirectory() || info.uid !== process.getuid()
        || (info.mode & 0o077) !== 0 || await realpath(path) !== path) {
      throw new Error('ORIGINAL_STORE_ROOT_NOT_PRIVATE');
    }
    return new LocalOriginalStore(path, maxBytes);
  }

  private file(ref: OriginalRef) {
    if (!idOk(ref.tenantId) || !idOk(ref.storeId) || !v4.test(ref.revisionId)) throw new Error('INVALID_ORIGINAL_REFERENCE');
    // Hash identity, not content: two merchants (or two revisions) never share
    // the same storage object just because their bytes happen to be identical.
    return join(this.root,sha(JSON.stringify(['original.v1',ref.tenantId,ref.storeId,ref.revisionId]))+'.original');
  }

  async put(ref: OriginalRef, input: Uint8Array): Promise<OriginalDigest> {
    const reference={...ref};
    const destination=this.file(reference);
    if (!(input instanceof Uint8Array) || input.byteLength < 1 || input.byteLength > this.maxBytes) throw new Error('ORIGINAL_SIZE_INVALID');
    const bytes=Buffer.from(input); // Freeze caller-owned bytes before any async I/O.
    const digest={ sha256:sha(bytes), byteLength:bytes.length };
    const temp=join(this.root,'.stage-'+randomUUID());
    const handle=await open(temp,'wx',0o600);
    try {
      try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
      try { await link(temp,destination); } // Atomic publication without replacement.
      catch(e) {
        if (!errno(e,'EEXIST')) throw e;
        await this.read(reference,digest); // only identical, intact replay is allowed
      }
      const dir=await open(this.root,constants.O_RDONLY | constants.O_DIRECTORY);
      try { await dir.sync(); } finally { await dir.close(); }
      return digest; // durable bytes, NOT a committed DB reference
    } finally {
      // A process kill may retain its own .stage-*; never delete another
      // writer's object or remove an existing immutable revision to retry.
      await unlink(temp).catch(e=>{ if (!errno(e,'ENOENT')) throw e; });
    }
  }

  async read(ref: OriginalRef, expected: OriginalDigest): Promise<Buffer> {
    const path=this.file(ref);
    const {byteLength,sha256}=expected;
    if (!Number.isSafeInteger(byteLength) || byteLength < 1 || byteLength > this.maxBytes || !/^[a-f\d]{64}$/.test(sha256)) {
      throw new Error('INVALID_ORIGINAL_DIGEST');
    }
    let handle: FileHandle;
    try { handle=await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch(e) { if(errno(e,'ENOENT')) throw new Error('ORIGINAL_NOT_FOUND'); throw e; }
    try {
      const stat=await handle.stat();
      if (!stat.isFile() || stat.size !== byteLength) throw new Error('ORIGINAL_INTEGRITY_FAILURE');
      // The read stays bounded even if a file grows between fstat and read.
      const buf=Buffer.allocUnsafe(byteLength);
      let n=0;
      while(n<buf.length) {
        const {bytesRead}=await handle.read(buf,n,buf.length-n,n);
        if (!bytesRead) throw new Error('ORIGINAL_INTEGRITY_FAILURE');
        n+=bytesRead;
      }
      const extra=await handle.read(Buffer.alloc(1),0,1,n);
      if (extra.bytesRead || sha(buf)!==sha256) throw new Error('ORIGINAL_INTEGRITY_FAILURE');
      return buf;
    } finally { await handle.close(); }
  }
}

import { AppError } from '../../lib/errors';
import { requireCapability } from '../../platform/access/capabilities';
import { requireRequestScope } from '../../platform/access/request-context';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import { assertDatabaseWriteOpen } from '../../platform/recovery/runtime-hold';
import { LocalOriginalStore, type OriginalDigest } from '../../platform/storage/local-original-store';

const maxBytes = 8 * 1024 * 1024;
const missing = () => new AppError(404, 'Receiving original not found');

export async function readReceivingOriginal(draftId: string, revision: number, assetId: string): Promise<Buffer> {
  const scope = requireRequestScope();
  // Existing draft snapshots don't contain a store ID. Never infer a mapping
  // from a header, token assertion or same-tenant secondary store.
  if (scope.storeId !== scope.tenantId) throw missing();

  const authorizeAndRead = () => withScopedTransaction(scope, async tx => {
    await assertDatabaseWriteOpen(tx);
    await requireCapability(tx, scope, 'read:products');
    await requireCapability(tx, scope, 'read:receipt_originals');
    const [row] = await tx.$queryRaw<(OriginalDigest & {id:string})[]>`
      SELECT id, sha256, byte_length AS "byteLength"
      FROM receipt_original_revisions
      WHERE id=${assetId}::uuid AND draft_id=${draftId}::uuid AND draft_revision=${revision}
        AND tenant_id=${scope.tenantId} AND store_id=${scope.storeId} AND owner_id=${scope.actorId} AND state='READY'`;
    if (!row) throw missing();
    return row;
  });

  const original = await authorizeAndRead();
  const root = process.env.PHARMACY_RECEIPT_ORIGINAL_ROOT;
  if (!root) throw new AppError(503, 'Receiving original storage unavailable', 'ORIGINAL_STORE_UNAVAILABLE');
  let bytes: Buffer;
  try {
    const store = await LocalOriginalStore.open(root, maxBytes);
    bytes = await store.read({tenantId:scope.tenantId, storeId:scope.storeId, revisionId:original.id}, original);
  } catch {
    // Neither filesystem paths, HTTP detail on missing vs corrupt originals,
    // nor bytes from another revision are returned to a caller.
    throw new AppError(503, 'Receiving original storage unavailable', 'ORIGINAL_STORE_UNAVAILABLE');
  }

  // Re-check live authorization and the exact attachment after reading bytes,
  // before giving the response to the caller. This is not a live cutover fence.
  const current = await authorizeAndRead();
  if (current.id !== original.id || current.sha256 !== original.sha256 || current.byteLength !== original.byteLength) throw missing();
  return bytes;
}

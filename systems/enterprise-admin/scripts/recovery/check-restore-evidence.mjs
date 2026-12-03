import { verifyManifest } from './verify-manifest.mjs';

const SHA256 = /^[a-f0-9]{64}$/;
const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '';
const fail = (message) => { throw new Error('Restore evidence: ' + message); };

/**
 * Compare hashes against the independent asset-reference export from the restored
 * PostgreSQL snapshot. Callers must own an immutable isolated bundle while checking.
 * This is an evidence reader, not an authorization or activation boundary.
 */
export async function checkRestoreEvidence({
  directory, manifest, expectedSourceSha, expectedSchemaVersion, assetReferences,
}) {
  if (!nonEmpty(expectedSourceSha) || !nonEmpty(expectedSchemaVersion) ||
      manifest?.sourceSha !== expectedSourceSha || manifest?.schemaVersion !== expectedSchemaVersion) {
    fail('source or schema does not match the approved candidate');
  }
  const verified = await verifyManifest(directory, manifest);
  if (!Array.isArray(assetReferences)) fail('missing independent asset reference inventory');
  const assets = new Map(manifest.files.filter((file) => file.kind === 'asset').map((file) => [file.path, file]));
  for (const reference of assetReferences) {
    if (!reference || !nonEmpty(reference.path) || !nonEmpty(reference.tenantId) ||
        typeof reference.sha256 !== 'string' || !SHA256.test(reference.sha256) || !Number.isSafeInteger(reference.bytes) || reference.bytes < 1) {
      fail('invalid asset reference inventory');
    }
    const asset = assets.get(reference.path);
    if (!asset || asset.sha256 !== reference.sha256 || asset.bytes !== reference.bytes) {
      fail('missing, duplicate or mismatched snapshot asset reference');
    }
    assets.delete(reference.path);
  }
  if (assets.size) fail('unreferenced manifest assets');
  return {
    ...verified, verifiedAssetReferences: assetReferences.length,
    mode: 'RECOVERY_HOLD', newWritesAllowed: false, externalDispatchAllowed: false,
  };
}

/**
 * Read-only comparison against a fact looked up in the restored DB by the
 * existing scoped repository. Facts outside the request scope are not evidence.
 * There is intentionally no execution/resend result in recovery hold.
 */
export function inspectRestoredCommand(identity, fact) {
  const valid = (value) => value && nonEmpty(value.tenantId) && nonEmpty(value.storeId) &&
    nonEmpty(value.kind) && nonEmpty(value.commandId) && typeof value.payloadHash === 'string' && SHA256.test(value.payloadHash);
  if (!valid(identity)) fail('invalid command identity');
  if (!valid(fact) || fact.tenantId !== identity.tenantId || fact.storeId !== identity.storeId ||
      fact.kind !== identity.kind || fact.commandId !== identity.commandId) return 'RECONCILE_REQUIRED';
  if (fact.payloadHash !== identity.payloadHash) return 'PAYLOAD_CONFLICT';
  return fact.status === 'SUCCEEDED' && fact.result != null
    ? 'READ_EXISTING_RESULT' : 'RECONCILE_REQUIRED';
}

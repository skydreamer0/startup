# AR-14 receipt original lifecycle (proposed integration contract)

Applies to receiving evidence only. This is not authorization to store real
prescriptions, accept HTTP uploads, run OCR, or activate a production retention
policy. No schema/endpoint in this slice. The POSIX file leaf stores opaque
original bytes, not READY database records.

| Boundary | Proposed requirement |
|---|---|
| Scope | Obtain tenant/store/actor from authenticated backend; verify current membership, upload/read capability, exact receiving draft owner and immutable source revision. V1 drafts with no store column stay in their canonical primary store. No cross-store guessing. Never accept scope or paths from the client. |
| Identity | Generate a new revision UUID for each replacement. Scope idempotency by tenant/store/owner/draft, request ID and request fingerprint. Same identity + different declared digest, size, source or media type is a conflict. Duplicated content across owners/revisions is not a shared object. |
| STAGED | In a short scoped DB transaction, reserve immutable metadata (asset/revision/source/creator, expected SHA-256 and real byte count, allowed media type) and re-read the existing row on duplicate request. No raw image or clinical text in event payload, URLs or logs. Do not expose bytes, reference or project a STAGED revision. |
| Validate and write | Authenticate **before** receiving bytes; cap streamed input and concurrent uploads. Reject unapproved type, malformed/mislabelled image, oversized pixel/decode budget, archives and active content. A filename or browser MIME is not proof. Never decompress untrusted originals in the store. Read/verify bounded bytes, durably publish the scoped non-replaceable original and compare server hash and byte count with immutable STAGED metadata. This file primitive alone does none of the upstream image checks. |
| READY | In a new scoped transaction revalidate membership, explicit permission, source ownership and approved revision/version. Compare-and-set STAGED → READY against the same digest/version after durable storage. If a notification is needed, write it in this same transaction. Neither path nor existence of a file alone is publish authority. |
| Read/replay | After a matching READY replay, return original metadata only to an authorized caller. Downloads reauthorize scope, read only READY records, pass stored metadata to bounded, no-follow digest-verified read, never auto-serve files by name. A missing or damaged READY blob is an integrity incident; no fallback to another revision or tenant. |
| Restore | If file succeeded but DB update/response failed, keep the original row staged. A reauthorized retry or scoped reconciler can verify the exact original and perform the same CAS; do not mint a new receipt, attachment or OCR request. If no valid bytes exist, remain STAGED. On revocation, do not auto-publish. |
| Garbage collection | Interrupted writes may leave private `.stage-*` objects; unreferenced complete originals may remain after lost DB metadata. Report first. Only retire when the configured grace period and release policy are approved and there are no active writers, references, backups or pending restores. Never infer deletion from filename age alone. |
| Backup pairing | Quiesce mutations or pin a consistent metadata snapshot with referenced bytes retained. Manifest binds root/store layout version, scope, opaque revision, byte count and SHA, DB schema/version and status. Restore to isolation, verify all READY bytes and exact references, keep held until reconciled. No new sharing audience and no raw bytes in metadata exports. |

Storage assumptions: dedicated private canonical service-owned directory under
trusted ancestors, same local filesystem for staging and publication, reliable
atomic link-without-replacement, regular-file and directory fsync. No strong
claim for Windows ACLs, network/FUSE filesystems, abrupt power loss, malicious
same-UID processes or restoration from an inconsistent filesystem snapshot.
The leaf performs no database permission check or public serving.

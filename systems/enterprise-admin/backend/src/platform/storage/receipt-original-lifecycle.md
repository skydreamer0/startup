# AR-14 receipt original lifecycle

Applies to receiving evidence only. This is not authorization to store real
prescriptions, accept HTTP uploads, run OCR, or activate a production retention
policy. The bounded PNG slice below implements part of this contract. The POSIX file leaf stores opaque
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


## RC.1: upload and retrieve against a saved receiving draft

1. Provision the existing POSIX private service-owned image directory and set
   `PHARMACY_RECEIPT_ORIGINAL_ROOT`. The server will not create a public or
   shared directory, follow a symlink or guess a Windows ACL.
2. Apply migrations and the normal runtime role bootstrap, and provision the
   seeded permission catalog. A role administrator must separately assign
   `upload:receipt_originals` or `read:receipt_originals` if authorized.
   Both require `read:products`, current primary store membership, and ownership
   of the exact private draft revision. The new capability is not granted to
   existing roles just by upgrading; no operating policy is approved here.
3. In Admin → 收貨草稿, save the draft, then in「收貨原圖」select a PNG and
   choose「保存原圖」. Confirm the target version. Refreshing does not post stock.
   Use「查詢已保存原圖」to download a READY original; newest 100 first. A new
   UUID creates a separate immutable attachment, not a replacement. Publication
   time is shown; a later attachment is not evidence of an earlier approval.
   Upload requires a secure browser context and tab storage for the retry ID.
4. After an uncertain response, query the saved version first. Selecting the
   same file again in the same tab uses its persisted opaque ID for that draft
   revision and owner. Browser/tab storage loss can lose that ID: do not
   automatically mint a replacement, re-send, or equate equal bytes in a
   different revision with proof of prior attachment. No raw images or names
   are persisted in browser storage. Retrying an intact READY returns metadata,
   never overwrites or repairs a damaged READY file.
5. Accepted in this slice: 8-bit, non-interlaced gray/gray+alpha/RGB/RGBA
   PNG up to 8 MiB, 8192 on either side and 8M pixels, with bounded filtered
   scanline/decompression validation. Palette/interlace, arbitrary embedded
   metadata and JPEG/HEIC camera images are not upload formats yet. No OCR or
   auto-posting; manual receiving remains available without a picture.
6. Two in-flight uploads per backend process; capacity reserved before reading
   the body and kept through durable writes / replay checks. The app checks MIME,
   fixed byte length, total actual bytes, digest, structural CRCs and image
   bounds. A saturated upload returns 503, not a POS-wide retry or outage.
7. Backup: the publication and staging transactions acquire a ROW EXCLUSIVE
   relation lock before rereading authority; files are written outside the DB
   transaction and never replace published bytes. A consistent backup may
   take SHARE on this table to freeze publication, enumerate READY in the same
   snapshot as the DB dump, and retain all referenced originals. No automatic
   orphan cleanup. During Recovery Hold, list, download and upload all remain
   closed, like #270: only specifically authorized original checkout/refund
   receipts, not purchase images, may pass the hold boundary.
8. Reproduce with synthetic data, recent Node 22, generated Prisma client,
   frontend workspace dependencies and a built `admin-ui/dist`. From backend:
   `node scripts/receipt-original-native.mjs "$PG_BIN" "$PG_BIN/psql" "$(git rev-parse HEAD)" "$CHROME"`.
   A new loopback PostgreSQL cluster, restricted runtime login, temporary image
   root and ephemeral Chrome profile are created for the run, not production
   records. Omitting the Chrome argument tests the HTTP slice only, not UI.
   Browser emulation is not physical-device acceptance.

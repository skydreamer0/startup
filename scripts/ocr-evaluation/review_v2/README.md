# AR-15: local OCR candidate → explicit row review (development only)

No OCR engine is selected for Windows. The product allowlist for v2 is empty.
The installed v1 Apple Vision revision 3 interface is unchanged. Nothing here
installs a runtime, grants original-document access or submits a receiving command.

1. Use an already authorized READY PNG and its `receipt-original-binding/v1`
   as described in [the v1 flow](../vision/README.md). For this experiment use
   only synthetic originals. Preserve original bytes; do not hash a deskewed copy.
2. The independently executed local adapter returns a single JSON object:
   `{sourceSha256, engineIdentity, coordinates: "oriented-top-left-normalized", boxes}`.
   Each box uses `{text, confidence, bbox:{x,y,width,height}}` on the original
   oriented **page 1** (after undoing any crop, rotation or deskew). Without a
   proven transform, do not emit the envelope.
3. The inventory is a separately vetted file that locks runtime, engine/model,
   dictionary, options, actual artifacts, licenses and checksums. Apple uses
   OS build, Vision revision and languages, not imaginary private weight hashes.
   `modelManifestSha256` is SHA-256 of the inventory **file bytes**. An identity
   matches only its exact engine ID, version and inventory digest. A digest
   provides consistency, not a signature, execution attestation or permission.
   Never copy an expected digest/version from the observations.
4. For an isolated evaluation only, pass independent expected pins to
   `python3 scripts/ocr-evaluation/review_v2/prepare.py --png SYN.png --binding binding.json --observations SYN.boxes.json --inventory engine.lock.json --expected-engine ENGINE --expected-version VERSION --pinned-inventory-sha256 REVIEWED_SHA256`.
   The CLI reads local files and writes an unsigned v2 proposal to stdout;
   no upload, download, model execution or database access. These evaluation
   options cannot change the separate compiled-in Admin release allowlist.
5. Only an independently approved identity would be accepted by Admin. A v2
   proposal contains separate `rows: [{bbox, fields}]`, never a flat pile of
   fields from multiple products. The parser requires all six distinct aligned
   headers. Cross-column boxes, missing headers and inseparable row bands lead
   to withheld candidates or rows; missing rows count against benchmark recall.
   No fuzzy matches, type conversion or auto-selection, even with confidence 1.
   This first parser may omit wrapped, mixed or poorly aligned rows and is not
   a production-grade page detector. Footer/merged-cell confusion and critical
   cross-row errors must still be measured on untouched holdout templates.
6. In an authorized review, select a **source row**, compare to the highlighted
   original, type and check values, then select a **target draft line**. Changing
   the source row clears notes, checks, focus and the target. The explicit transfer
   can change only unsaved lot, full expiry and document quantity. The source
   reference keeps the original asset/revision/hash plus the oriented source-row
   rectangle (millionths of page); it is not a product ID or actual received count.
   Saving remains a separate operator action. Access is rechecked before applying.

`python3 -m unittest discover -s scripts/ocr-evaluation/tests` includes synthetic
geometry/binding tests, not engine accuracy or target-PC evidence. Vitest tests
inject a **test-only** identity into the real validator; the shipping app cannot
enable it via a file, query string, local storage or settings. Browser file-read
cancellation and scope cleanup are not evidence of durable worker cancellation,
leases, retries or late completion across restarts. Those and Windows 8 GB/POS
gates remain separate; the source-kit packaging allowlist is intentionally unchanged.

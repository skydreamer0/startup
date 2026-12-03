# Existing Admin batch entry: read-only native acceptance

Issue #31; stacked on PR159 head `23d9b0e63f90105c0bce386ae2dd27f057ac16c9`. This is the existing `BatchListPage` form, not PR149's private receiving draft workspace. Product changes are limited to validating its consumed product-choice fields and pagination metadata. No submit/release/stock/price/role policy changes.

## Actual local defect and repair

With the exact base page, a null product row or object-valued name crashes the mounted form; missing/fractional totals and wrong pages become misleading accepted results. The new parser validates identity/labels, safe integer metadata, unique IDs, stable total/limit, and pagination progress before publishing choices. The existing retry/error/cancel behavior is retained. The final actual component suite has 23 cases, with exact base page restored in a separate negative copy: 9 fail and 14 pass. Related receipt/form regression totals 45 passing cases.

## Bounded native contract (not yet executed)

- Five independent contexts: 1440×900 full read lifecycle, 1024×768 cold read/cancel, read-only actor, denied actor, and genuinely empty tenant. Fixed viewport Chromium (`isMobile:false`, `hasTouch:false`).
- Same execution head/tree/run/attempt, prior package status and source hashes must match. Reuse the actual Admin build from that same successful job step; do not rebuild a synthetic page. Record served dist hashes plus current source hashes.
- Three synthetic tenants, four active synthetic actors, 61 owned products and one foreign same-name/SKU sentinel. Two quarantine batches with corresponding IN receipt costs satisfy all existing schema constraints. Login UI is not under test: an ephemeral fixture-issued JWT is private bootstrap data, never an artifact.
- Exact GET allowlist: auth/me, tenants/me/plan, product-batches, inventory/products page 1 or 2. Every real browser/server request has matching ID, owned actor, tenant, path, page, status and response digest. Non-GET, unknown query/path/origin and redirects fail closed. Actual denied reads must return 403; foreign products/batches must not appear.
- Hold actual live page-2 request identities for loading. A cancelled request is never replayed or used as readiness. Only after a genuine page-2 200, separately inject a synthetic 500 or null row. Both original and delivered hashes/statuses are bound. These are presentation faults, not genuine API 500/malformed-response claims.
- Select the later-page product with native select keyboard input, open/cancel with ordinary pointer, retain unsent batch text across retry, restore focus, and keep QUARANTINE / unavailable release choice. No form submit occurs.
- 13 immutable viewport PNGs and five geometry receipts (16 reachable-control observations), actual CJK font proof, exact report cases/no retry. Geometry checks the complete control against viewport/clipping ancestors plus hit test; no new universal 44px/2px requirement is invented.
- Every one of the 33 raw tables must remain deeply equal before/after. End each context, cancel queued work, settle callbacks; drain owned HTTP before snapshot/deleting only proven fixture IDs. Require zero rows and the unchanged subsequent SKU database cleanup receipt. Preserve primary errors when diagnostics/disposal also fail.

## Cost and deadlines

The previous exact-head SKU job took 17m06s with its existing 20-minute job cap. This addition did not change that cap; the job cap was subsequently increased to 30 minutes. It does not change required names, selectors, permissions, dependency lockfiles or old steps. It adds one maximum-three-minute step and one upload. The native process has a 90-second global browser cutoff, zero retries, 64 total actual API-dispatch cap and 550ms pacing (maximum 34.65 seconds of intentional spacing). The normal planned requests total 43: full lifecycle 23, second cold 5, reader 5, denied 6, empty 4. Additional StrictMode/cancellation attempts still count when dispatched, never beyond64. HTTP drain is bounded at20seconds; the remaining step budget covers source/type/collection/seed/postprocess/process cleanup. Total CI time can still hit the job cap if upstream work slows; no runtime or cost saving is asserted. Product rate-limit configuration is unchanged.

## Local controls and limits

94 Node controls cover actual dispatch callbacks, mounted Express routing, request cancellation/primary-error disposal, oracle tampering, and the real exclusive evidence writer plus complete postprocessor. The writer integration uses generated PNG/geometry adapters, not native screenshots. A separate package-only resolution copy has no repository-root node_modules, with dependencies mapped only under backend/POS; all94 pass there. Five actual control mutations fail and are restored.

All16 existing migrations were applied to already-installed PGlite: 12CHECK constraints,63 live foreign keys and9 triggers; the real fixture's88 inserted rows passed, and176 before/after each-row interruption prefixes returned to zero. Eight concrete receipt-cost/quantity/type, product/role foreign-key and stock-unit constraint probes were rejected with their expected SQLSTATE. This is supplemental embedded PostgreSQL with a mapped SQL adapter, not Prisma/PostgreSQL15/browser evidence. An initial local adapter used uuid[] against the schema's TEXT IDs and failed with42883; corrected to text[] without changing product code or schema.

Node24 local product and browser-driver focused typechecks passed; the canonical full backend typecheck is not locally complete because unrelated backend source files and dependencies are not materialized. Five Playwright cases were listed without creating an artifact. Native Node22/Chrome/PG15, originals and exact-head CI remain NOT_RUN until a new head runs naturally and is independently reviewed.

Not covered: receipt posting/unknown POST outcomes/release or financial writes; full batch audit/history; PR149 private drafts; 1366×768,390px or1180px layout; mobile/touch mode,200% zoom, soft keyboard, Safari/iPad/physical devices; new login UI; production data, deployment or merge. Existing successful receipts remain scoped to their original heads. This package cannot close all of #31.

## Focused commands

`node --test pos-ui/e2e/batch-entry-native/*.test.mjs` from enterprise-admin.

`node pos-ui/e2e/batch-entry-native/run.mjs` only in the owned canonical GitHub job after the successful package build/acceptance step. All ownership/environment guards are mandatory; never set them merely to bypass a local environment limitation.

## R2 font observation and diagnostic history

The first natural run39368857226, headce620b4e, passed full Node22 fixture/browser types and reached real Chrome/PG15. All five contexts stopped at the original first-capture Noto Sans CJK glyph assertion. The fallback failure PNGs contain readable Chinese, but the original helper did not preserve the CDP font array, so its precise family versus first-paint cause remains unknown. It was not a cancellation, deployment error or job timeout. The 26 actual GETs settled, all33 raw tables remained equal, and HTTP drain/33zero/process signalCount0/owned database absence were verified. This remains a failed native journey, not acceptance.

R2 changes only this package's capture evidence: wait for document.fonts.ready and two animation frames, then observe the exact target's real platform fonts within a2second acceptance window. This is not an end-to-end timeout: fonts.ready, animation frames and awaited CDP calls remain bounded by the existing60second case/90second global deadlines; a late completed read cannot pass. Require two matching valid observations; preserve the original noncustom Noto Sans CJK positive-glyph gate, expected Chinese text and visible nonzero target. Do not inject CSS or replace the font family. Every successful PNG carries its exact font observations, revalidated by the real postprocessor. A completed but invalid observation window preserves the returned font arrays, computed family and target dimensions in an immutable diagnostic before the existing failure screenshot/cleanup. A CDP exception fails immediately and may have no completed font-array diagnostic. Late reads, serif/custom/zero-glyph/hidden/renamed targets and failed disposal cannot pass.

Local focused validation is40 controls including real CDP-dispatch/capture callbacks with adapters, actual jsdom target evaluation and real exclusive writer/postprocessor. The exact old single-observation callback reproduced two failures under the new readiness/diagnostic expectations. These are control proofs, not the historical native cause. Browser and dependencies resolve, but local sandboxed Chromium cannot start: socket() Operation not permitted; no sandbox bypass was attempted. Package-only dependency resolution, focused types and five-case collection are also checked. Existing product UI, HTTP interception/cancellation/cleanup, selectors, dimensions, financial guards and90second/64request/job caps are unchanged. Across the existing13 captures, the planned observation acceptance windows total at most26seconds; this is not a wall-clock guarantee for awaited font/paint/CDP calls, which retain the original outer deadlines; no extra HTTP request is added. New-head native acceptance remains pending.


## R3 readable-CJK evidence correction

User-approved scope corrects this package's overly narrow Noto-only condition to the original Issue31 readable-CJK requirement. Natural R2 head `abde9ae6` / run39371574856 returned28–29 completed samples in each of five contexts: exact visible Chinese titles, six actual glyphs, `WenQuanYi Zen Hei` / `WenQuanYiZenHei`, noncustom. Both WenQuanYi and Noto were installed; browser-selected face and generic fc-match preference differ. This establishes an actual font-family mismatch, not a first-paint delay or a proven Chinese rendering defect. The30GET/33table-equal/drain/zero/quiet/ownedDB-absent receipts remain valid while that run stays failed.

The new proof has no font-name allowlist. For each actual CDP face, require noncustom positive integral glyph counts totaling the exact six-character title; resolve family and PostScript name to one installed file/index; query that exact face with fc-query; require all six Unicode codepoints in its charset. Only canonical regular files under `/usr/share/fonts/` qualify. Record file bytes/SHA256, face index/family/PostScript aliases, full charset plus charset hash and required codepoints. Hash before/after metadata scanning to reject changed files. The actual runner postprocessor independently rereads the system file/metadata and rejects a forged or stale receipt digest. Every used face must cover the complete target text; mixed partial-coverage fallback is conservatively rejected because CDP does not map each glyph back to a codepoint here. This is file/face provenance, not a claim of package-publisher authentication.

Unknown/ambiguous/missing files, non-system/symlink escape paths, custom fonts, absent/zero/fractional/incomplete glyphs, missing PostScript identity, Latin-only or incomplete/malformed charsets, changed files and forged hashes all fail. Exact title/visibility/rect, two stable observations, readiness, deadlines, immutable diagnostics, PNG/hash/viewport checks and every product/HTTP/DB/cleanup assertion remain. No CSS, fontconfig, installation, dependency, workflow or unrelated Noto gate changes. A family alone is never sufficient. File queries have a5second subprocess timeout inside the unchanged case/global deadlines; the existing2second observation acceptance window still rejects a late completed read and is not an end-to-end timeout. No extra HTTP requests are added.

Focused source/control validation:88 passing checks, also88 with only POS/backend dependency mappings and no repository-root node_modules. A real installed Noto TTC/index3 was scanned and hashed; changing its saved hash was rejected. The observed WenQuanYi identity is tested with synthetic font metadata/bytes locally because this local environment does not have that face; its actual CI file/charset/hash and new-head originals remain pending. CDP/capture tests use response adapters and integration PNGs use generated bytes. This does not claim native glyph rendering. Restoring exact R2 fonts.mjs gives five true assertion failures (missing provenance, incomplete count, missing PostScript, Latin charset, and observed WenQuanYi acceptance); restoring exact R2 run.mjs gives one true assertion failure for accepting a forged file hash. Browser-driver types and five-case collection pass. The existing local sandboxed browser socket denial remains; no bypass or old-head rerun was performed.

On #205 at `53f56096`, the 1440px loading and denied captures recorded all six
expected glyphs and an installed WenQuanYi file with full coverage. The first
loading read and second denied read finished after the two-second deadline.
The capture now attaches to CDP and enables its DOM and CSS domains once during
setup within the same two-second window, which includes session disposal. Every sample still resolves the live node, reads its actual glyphs,
queries the face and hashes the file before and after the query. Session disposal
must succeed before a PNG can be accepted. The controls exercise two live
lookups and two source scans within a single session.

At `ecbda8a` (run 47129163882, artifact 15738070595), the first loading
capture spent 2364 ms without a single collected glyph sample. The checksum-
verified font was installed; the artifact does not show a missing/fallback font
or distinguish the individual pre-sample CDP steps. The first shallow live
`DOM.getDocument` now initializes DOM for the one-time CSS setup, avoiding a
separate `DOM.enable` call and a full document walk per observation. Evidence
also separates attachment, CSS enable, sampling (including CSS enable), and
detachment wall time. The same two seconds still include CDP attach and
successful detach, two fresh live glyph/source snapshots are required, and a
late capture is still rejected. No retry or font substitution was added.

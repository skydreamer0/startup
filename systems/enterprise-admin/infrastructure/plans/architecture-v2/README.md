# Architecture v2 execution baseline (AR-00)

Refs [#180](https://github.com/skydreamer0/startup/issues/180), under the sole
[#37 roadmap](https://github.com/skydreamer0/startup/issues/37#issuecomment-6700557196).
Snapshot `2026-11-07.1`. This is a versioned source/requirements baseline and
read-only scheduling tool, not a second roadmap or operational activation.

AR-00 software acceptance is recorded in the [reviewed evidence ledger](evidence.json) for the product changes through master `21be453`. The [source inventory](source-inventory.md) retains the historical route and write-site subject in `productSubject` and the integrated source inputs in `currentFilesSubject`. The [current delta](phase1-source-delta.json) describes every intervening product change and its tests. The original planning snapshot and dated receipts retain their own subjects.

## Reading later development against this snapshot

The [2026-12-12 reconciliation](reconciliation/README.md) maps the seven upstream
reviews, merged changes, individual candidates and local synthetic trials to the
[24 work packages and 106 checks](reconciliation/acceptance.md) at `535e64b`.
It preserves the original plan and evidence files. Use the issue and PR links
for current status. A candidate result alone cannot change the planner or approve activation.

## Reproducing the AR-00 and AR-01 source reviews

Check out the AR-01 delivery containing the reviewed delta and use full master history, Node 22, and CPython 3.12.x. Supply the full commit SHA for its product and verification drivers. The product snapshot preceding publication of the final delta is `3aaaec779e21783230b1448d626298d718da49e3`.

```sh
bash scripts/architecture/verify-ar00-frozen.sh "$ar01_commit"
node scripts/architecture/verify-product-delta.mjs --subject "$ar01_commit"
node --test scripts/architecture/product-delta.test.mjs
```

The first command reconstructs the exact reviewed #205 publication (PR head `1cd5282`, tree `be5f844`) from the product snapshot `21be453` and the master squash patch. It verifies the tree before running the original planner, HTTP, seed, print and mutation checks. Supplying an AR-01 commit also exercises the original source verifier against that commit’s backend. The output records the expected mismatches.

The second command compares the committed deployment sources with `21be453`. Its [AR-01 delta](ar01-product-delta.json) identifies each changed file by mode and Git blob, names its owner, records its effect, and references named tests. It covers both SPAs, backend code and drivers, database migrations, shared packages, installation and deployment inputs, printing and OCR Python. Test directories, UI E2E, Markdown and CI are outside this comparison. The report gives the actual product subject and ledger commit SHAs and leaves runtime outcomes to that subject’s HTTP, PostgreSQL and browser receipts. These commands serve the frozen AR-01 delivery. Later work runs its own acceptance and the live architecture boundary checks.

## Frozen inputs and ownership (November 7)

- Master: `d703e416952b0e02a8241a86057d248a5c7b4662`, tree `15cf360798d2523ae155dad9c52504b783092c29`.
- Selected integration: [Draft #204](https://github.com/skydreamer0/startup/pull/204), `67e4c43b52eab02f29c3050c2225ae1b91f558e6`, tree `cc5230b00434655a286e2e5b87e0db3187383580`.
- Security stack remains #169 → #173 → #174 → #175. #175 is `aa6aae0154834d106f25c636af4c78b222e7a7dc`, tree `5641f780a238f0eba8a2b2e19464446e8641880e`.
- #178 `182ef155fc8baa350816e1f56a1be5a8fb82e57e` and #179 `43b81a4d5e805ba0c2edaa5411a681b8132252a1` are already represented by #204. Do not replay either implementation.
- Reviewed local integration `daa36a01726bf07756d8fe26dcc0dbcc7f2fab9b` has the same tree as remote #204; a matching tree does not transfer CI identity.
- No existing source PR, author, branch target or issue checkbox is changed. The complete 11-open-PR snapshot and source hashes are in [manifest.json](manifest.json) and [source-snapshot.json](source-snapshot.json). Live readback is required before any later dispatch.

## Use from the repository root

    node scripts/architecture/verify-plan.mjs --check-source
    node scripts/architecture/verify-seed-migrations.mjs
    node --test scripts/architecture/seed-migrations.test.mjs
    node --test scripts/architecture/plan.test.mjs
    node --test systems/enterprise-admin/infrastructure/verification/architecture-v2/ar00-closeout-20261108/gate-acceptance.test.mjs
    node scripts/architecture/plan.mjs
    ./scripts/validate-agent-context.sh
    git diff --check

No install, DB URL, `.env`, network, model, cloud task or application start is
needed. The tools read files and local Git objects and print JSON. They never
fetch, dispatch, merge or deploy. The planner pins the **locally fetched**
`refs/remotes/origin/master` once, then reads both canonical files at that commit.
It prints `masterHead`; confirm its freshness before coordinating work.
With no local master ref it withholds readiness rather than falling back to HEAD,
the worktree, or the frozen historical `manifest.master`.

`--manifest` and `--evidence` supply alternate **verification inputs** only;
they cannot replace the master ledger, dependencies, active locks or readiness.
An alternate `--manifest` cannot be combined with `--check-source`; that switch
compares the checked-in frozen source fingerprints with local runtime files.
Scope statuses are distinct:

- `MASTER_COMPLETE`: master contains the complete task and its independently
  reviewed ledger entry set; this state can satisfy mainline dependencies.
- `CANDIDATE_VERIFIED_PENDING_MASTER`: the candidate satisfies the structural
  completion checks but that exact receipt is not the accepted record on master.
  Candidate and master verified subjects are printed separately if they differ.
- `NOT_COMPLETE`: no complete reviewed acceptance in either input. A focused
  PASS record can still be useful but does not become task completion.

Named fixtures and snapshots still verify structurally. A historical squash
may land an acceptance record without keeping its tested source SHA as a Git
ancestor. The canonical master ledger records acceptance, not a new test of
the master tree; exact integration, CI and review must precede changing that
ledger. This tool does not infer landing from a PR title, a clean worktree,
a passing test output or a matching tree. The existing AR-00 evidence is kept
unchanged. Store activation and rollout gates remain separate.

## 非 HTTP 入口清冊的有界檢查

`source-inventory.json` 以 `kind` 區分套件 script、獨立 Prisma seed hook、
Docker 啟動指令及人工整理的 Python 入口。`--check-source` 重新讀取 backend
`package.json` 與 `Dockerfile`，精確比對 13 個 scripts、1 個 `prisma.seed`
hook，以及目前最終 stage 的 1 個 CMD（保留完整 JSON argv，不以描述替代）。
新增、刪除或改寫來源宣告都必須對應到清冊；每筆入口必須有 owner、effect、
有效 AR destination 及唯一來源指紋，另保留既有 `prisma/seed.ts` 實作指紋。

Docker 解析僅支援已審閱的單行 exec-form 宣告；續行、heredoc、escape directive、
重複啟動指令、stage 繼承或動態 base 等未支援格式會拒絕通過，要求另行審閱。
這不是 Docker builder 或 shell parser，不解析外部 base image 的繼承行為。
Python `curated` 入口仍需人工核對是否完整；此檢查不遍歷命令引用的所有程式，
也不證明完整 writer/data-flow、部署啟用狀態或真實 DB、HTTP、設備行為。
所有命令都是待比對文字，未執行 seed、reset、migration、容器或設備操作。

[本次收尾收據](../../verification/architecture-v2/ar00-closeout-20261108/README.md)
分開記錄候選來源恢復、重新執行測試與獨立審查，不沿用遺失的歷史 log。本切片不把 AR-00 AC01 或任何其他
完整驗收改成 PASS；AR-00、D01–D09、G0–G7 與營運啟用狀態維持原值。

## Seed and startup migration supplement (2026-11-09)

The [mechanical inventory](seed-migration-inventory.json) and
[curated effects map](seed-migration-effects.json) extend the frozen inventory
without rewriting it. They bind the two seed declarations and Docker startup
chain to 25 literal Prisma call sites (22 writes, two reads and disconnect),
the nested OrderItem create, all 16 packaged SQL migrations, schema and migration
lock. The map records model/domain owners, AR check destinations, SQL backfill,
trigger and foreign-key/cascade effects, and 14 inspected test/harness sources.
Domain ownership is not a new worker assignment or a completed AR check.

`verify-seed-migrations.mjs` reads repository files using Node built-ins only.
It enumerates the migration directory and checks source fingerprints, seed call
slices/token body, literal entry chains, source citations and mapping metadata.
It never imports the seed/application, evaluates commands, loads `.env`, installs
packages or contacts a database. Tests mutate isolated temporary source copies.
Run the two commands above separately; this supplement is not automatically
included in `verify-plan.mjs` or newly wired into hosted CI.

The seed lexer supports this reviewed literal syntax, not general TypeScript.
Unsupported client aliases, computed/optional access, additional clients, raw or
transaction calls and complex template expressions require review. SQL effects
are curated, not parsed into a semantic proof. Updating SQL, seed token/call or
semantic-map pins requires review of the changed behavior; coordinated pin edits
cannot prove equivalence. Exact bytes and supported syntax are intentionally
conservative, so harmless formatting can require a reviewed refresh.

Current seed behavior directly resets product/batch quantities and releases
batches, then creates orders/items and OUT movements outside the common posting
transaction. Some reads/selectors are not tenant-scoped. These are recorded
source behavior and acceptance gaps, not endorsed rules or executed incidents.
Docker still runs `prisma migrate deploy` before the server; the health-image
harness overrides its entrypoint and does not prove migration-free restart or
migration/runtime role separation. Existing test assertions are inspected
associations, never new native PASS evidence.

[The bounded receipt](../../verification/architecture-v2/ar00-seed-migrations-20261109/README.md)
separates tooling checks from seed, migration, application, PostgreSQL, HTTP,
hardware and store checks, which remain NOT_RUN. Full AR-00 AC01 is still not
established. Canonical manifest/evidence, original issue checkboxes, decisions,
activation gates and AR-01's dependency are unchanged.

## Records and meaning

- [manifest.json](manifest.json): 24 tasks, engineering dependencies, separate integration dependencies, four substeps, source/new/edit scopes, exclusive locks, acceptance checks, decisions and activation gates.
- [decisions.md](decisions.md): confirmed invariants, actual behavior, defects and undecided policies kept separate.
- [requirements-map.md](requirements-map.md) and [requirements.json](requirements.json): 235 source checklist occurrences, immutable text hashes, accountable AR owners and required acceptance check IDs. Checked source boxes remain historical metadata, never fresh PASS.
- [requirements-sources.json](requirements-sources.json) preserves the original 13 issue bodies as untrusted evidence data. Their body hashes must match the pinned source-snapshot digest; the verifier reconstructs every checklist occurrence and compares exact text, checkbox, line, section, ID and hash.
- [source-inventory.md](source-inventory.md) and [source-inventory.json](source-inventory.json): 122 mounted HTTP endpoints, 33 schema models, reviewed effects/owners, 137 source fingerprints, 96 lexical write/raw candidates and non-HTTP entries. The lexical index is bounded source evidence, not a security/data-flow proof.
- [evidence-schema.json](evidence-schema.json), [evidence.json](evidence.json): versioned result format and new AR acceptance ledger. Existing business evidence remains at its original commit/PR/harness, not copied into a fresh green result. The [bounded AR-00 receipt](../../verification/architecture-v2/ar00-baseline-20261107/README.md) preserves executed logs, hashes and initial failed review controls.

Implementation, exact-source verification and activation are separate. All new
AR work starts NOT_RUN. A policy blocks only its dependent activation, not a
ready isolated contract/test. TEST_ONLY policy profiles cannot silently become
operating defaults. G0–G7, hardware and real-store acceptance remain open.

## Dispatch and refresh contract

At most three workers. `schema-migrations`, `package-locks` and `composition`
have one integration owner. Broad future issue edit scopes are deliberately
conservative; refine the actual vertical slice and locks before dispatch rather
than removing a conflicting lock. Reading another module is not a write lock.
The scheduler reserves locks for both active and suggested tasks and cannot
suggest more than the free slots. It orders integration ancestors first and will
not acquire a lock that an unfinished transitive integration prerequisite needs.
For example AR-09 cannot hold schema locks while waiting on AR-14→AR-13. A
non-overlapping contract slice can still start early after its scope is narrowed.
It does not assign people or authorize edits.

### 門店、金額與庫存交接（#251）

- [AR-03／#183](https://github.com/skydreamer0/startup/issues/183) 先定義
  tenant／門店／庫位與關聯，提交 schema 方案。共用 schema／migration
  只由既有 `integration-owner` 持鎖納入，一次一條寫入工作線。
- [AR-05／#185](https://github.com/skydreamer0/startup/issues/185) 可並行準備
  精確金額與數量的**純函式和合成測例**；在獨立工作樹的非共享路徑草擬，
  不寫 Prisma schema、migration、共用 backend／platform kernel、套件鎖檔，
  不接交易或持久化。準備稿不宣稱正式 AR-05 啟動、鎖已取得、主線依賴通過
  或驗收完成。待門店 schema 凍結並協調後，才在單一整合線接回。
- AR-04 仍依賴 AR-03；AR-06 仍須 AR-02／04／05；AR-07 仍須
  AR-03／05／06。保留原 DAG、共享鎖及同時三人上限，不透過拆票繞過。
- 專案仍在開發，未有正式舊資料；本階段不做正式歷史回填、雙寫或操作
  日用／既有資料庫。繼續用隔離合成資料驗重啟與原 ID 重送，不重扣庫、
  不重複寫入付款紀錄。維持 v1 命令防重鍵與原結果，登入權限和經手人
  銷售歸屬分離，不以銷售歸屬代替認證身分。

A task can be marked complete only with independent reviewed PASS records for
all required checks, full SHA/tree, command/exit, environment, artifact hashes
and limitations, all on one frozen task `verificationSubject` SHA/tree. Evidence
from different heads cannot be assembled into one completion. Format validation cannot prove an artifact is truthful or that
a reviewer actually reviewed it: the human/parent must inspect it. SKIP, FAIL,
BLOCKED and NOT_RUN are not PASS. Completion also checks integration dependencies.
Activation needs the task complete, applicable decision approvals and G gates.
Each PASS gate needs independently reviewed evidence for its exact required checks,
one source SHA/tree and a declared activation scope. A READY task must match that
activation subject/scope; a bare G status toggle is rejected. This still cannot
authenticate the supplied evidence or grant authority. For all activation states,
this is a planning state only, never permission to operate or publish.

For a new source baseline, read live master/PRs and preserve the previous source
IDs/evidence, bump snapshotVersion, reconcile requirements, regenerate the exact
route/model/hash index and review the diff. `--check-source` intentionally fails
if the frozen runtime changes or an endpoint/model/source fingerprint is omitted.
Do not edit hashes merely to conceal an unexplained difference. Changes to files
outside the indexed runtime need their own slice-specific verification.

The current code keeps backend npm and frontend/shared pnpm installation
boundaries. No package, lock, Prisma schema/migration, CI workflow, core assembly,
production data, external service, print transport or deployment is changed here.

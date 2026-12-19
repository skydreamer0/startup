# Enterprise Admin Roadmap

[總票 #37](https://github.com/skydreamer0/startup/issues/37) 集中追蹤待辦與門市驗收。原生主機相容更新依 [NATIVE-HOST.md](scripts/recovery/NATIVE-HOST.md) 與各版本的驗收紀錄。

> This is the engineering status and evidence index for `systems/enterprise-admin`.
> Completed historical phase detail lives in git history, not in working-tree archive files.

**2026-12-13 · Architecture V2 第二階段**　[十二支 Draft、來源及工作包](infrastructure/plans/architecture-v2/reconciliation/phase2/README.md) · [營運決策工作台](infrastructure/plans/architecture-v2/reconciliation/decision-workbench.html) · [版本與寫入隔離規則](infrastructure/adr/adr_037_candidate_evidence_and_writers.md)。#182 保留已關閉事實，AR-02 的四項差額由 [#37](https://github.com/skydreamer0/startup/issues/37#issuecomment-7662581592) 接續。十支及十二支合驗分列，任何候選均未授權正式啟用。

**2026-12-12 · Architecture V2**　[七套開源對照](infrastructure/plans/architecture-v2/reconciliation/upstream.md) · [AR-00～23 與 106 項驗收](infrastructure/plans/architecture-v2/reconciliation/acceptance.md) · [候選依賴與下一批](infrastructure/plans/architecture-v2/reconciliation/README.md) · [合成交易對帳](infrastructure/plans/architecture-v2/reconciliation/integration.md)

原 AR 工單保留驗收依據。以 `535e64b` 核對，AR-00 與 AR-01 有主線完整軟體收據。#182 已關閉，仍需補跨路由驗收。詳見[歷史送審版追溯](infrastructure/plans/architecture-v2/reconciliation/history.md)。

## Current Status

### 2026-12-19｜RC.2 版本與備份辨識

主線 `ed4ffad0` 已納入 [#323](https://github.com/skydreamer0/startup/pull/323) 的退款參數、Admin 原型隔離、錯版提示及依賴修補。#175、#291、#303、#324、#325 已封存，未合併。後續驗收集中在 #37。Architecture V2 與八小時長測維持暫停。

回退後的主機總覽與健康檢查可核對同一安裝的備份收據版本。錯版仍拒絕還原，不選舊備份，不把收據當成可復原時間。跨版接管、新寫入後復原、異機與 Finder 實測仍待驗。

### 2026-12-16｜RC.2 逐層架構稽核

[架構與證據](infrastructure/verification/rc2-layer-audit/README.md) · [維護清單](infrastructure/verification/rc2-layer-audit/MAINTENANCE.md)。
固定 RC2-15 候選 `7dd8b73` 檢查 UI、共用 API、服務邊界、依賴／CI，以及原生執行、資料與回退；本輪只收納證據和維護文件。
同 schema 的合成版本來回不等於現役 `19fe60d` 的跨 schema 遷移，也不等於異機還原或正式換版。依指示暫停 8 小時耐久，不用短測代替。

### 2026-12-16｜RC.2 剩餘 PR 逐支核對

本輪隔離整合以 #318 主線 `94097d956d6e5f65b9fd6363485bc3ed96f0f56b` 為基準。
只納入合成測具與工程文件，不變更依賴版本、資料庫、主機或營業流程。正式主機、
已交付試用版及原始 PR 歷史保持不變；保留 [#37](https://github.com/skydreamer0/startup/issues/37) 作為驗收總票。

| 原 PR • 核對版本 | 本輪處置 | 原 PR 未放行的範圍 |
| --- | --- | --- |
| [#303](https://github.com/skydreamer0/startup/pull/303) • `6465da76` | 保留已承接的原生工具、關班後拒絕及單次收銀許可，不覆蓋新版契約。 | 直合有衝突，只有獨立證實仍缺的功能才另做小範圍整合。 |
| [#291](https://github.com/skydreamer0/startup/pull/291) • `d40d5c57` | Mac mini 既有人工覆核路徑不動。 | Windows 模型與多列人工覆核仍是獨立研究，未選定引擎、未驗目標機，不進 RC.2。 |
| [#175](https://github.com/skydreamer0/startup/pull/175) • `d3f3f17a` | 承接 ZIP 可用性與多表完整讀取合成測試，沿用主線鎖檔。 | 不把 unzipper 從 0.12.5 降至 0.12.3；多工作表串流與直接升級仍須另驗。 |
| [#273](https://github.com/skydreamer0/startup/pull/273) • `cb4c09b2` | 不混入前端套件更新。 | 真正需要的升級另做雙 UI 相容性檢查；保留既有 POS 解碼器。 |
| [#302](https://github.com/skydreamer0/startup/pull/302) • `81535504` | 承接合成 POS 結帳及退款測具補齊庫存餘額。 | 不混入六項後端套件更新；Mac 本機測試不替代原 Alpine 映像驗收。 |

整合候選、同版測試、遠端合併及實際部署分開記錄；本節不宣稱結案、換版或啟用 V2。

### 2026-12-15｜RC.2 收銀候選與歷史 PR 整併

主線基準為 `6e8edae`。它與 [#317](https://github.com/skydreamer0/startup/pull/317)
的送審提交 `a4d1c79` 共用同一棵 Git 樹。10 張開放 PR 中，以下 5 張的提交已全部進入主線，
因此關閉舊草稿，沒有重新合併、刪除分支或部署。舊 PR 的失敗紀錄仍然保留。

| 已承接 PR | 主線保留的功能及核對重點 |
| --- | --- |
| #309、#310 | 後台保留庫存與逐次簽收；POS 依原批分次領取，結果不明時查回原單。 |
| #313 | 收據索引重建使用有稽核紀錄的命令，拒絕矛盾的過帳證據。 |
| #314 | 依可售量試算補貨缺口，保留效期篩選焦點。 |
| #316 | 核對既有包裝結帳及恢復契約，防止新讀寫路徑改變已發布的格式。 |

候選 `fix/pharm-rc2-07-pos-daily` 延續 `7981d3b` 的短橫屏與付款滾輪修正。新增檢查：

- 保留交付必須同時核對錯誤與回應對應的原始請求，才能認定已拒絕；不符時保留待查原單，不另送。
- 付款方式、拆單確認、人員列及班報表列印按鈕取得焦點後，掃碼結尾的 Enter 不執行按鈕動作；
  使用者下一次獨立按 Enter 仍可操作。輸入法組字時按 Escape 不應關閉付款視窗。
- 班報表正在更新、讀取失敗或暫停連線時，不顯示或列印前次快取。成功讀回的零元與小數仍照實顯示。

**尚未收攏的 5 張 PR**：#303 原生主機有部分共用程式，須逐項核對更新、恢復與資料相容性，
不可整支覆蓋主線；#291 的離線 OCR 評估與人工覆核另驗；#175 的封存依賴尚有衝突。
#273 前端、#302 後端依賴升級分開核對鎖檔和同版回歸，不混入本次收銀修正。

本次核對的是程式整合，不是門市放行。候選仍須通過同版審查及四項必要 CI，
實體掃碼器、收據列印與異機還原仍由 [#37](https://github.com/skydreamer0/startup/issues/37) 分別追蹤。

### 2026-12-13｜主線、現役與候選分開核對

| 版本 | 本次核對範圍 |
| --- | --- |
| `master`：`535e64b2` | 主線基準。下方既有紀錄以各自日期和提交為準。 |
| 既有原生安裝：`19fe60d2` | 保持原套件及原資料。不可接手已寫入新版保留、對帳紀錄的資料庫。 |
| [#303](https://github.com/skydreamer0/startup/pull/303)：`6465da76` | 包含 #300 與 #301。這支 PR 的檢查只涵蓋該版本，不代表整合候選已通過。 |
| 原生整合候選：`3a8025fbaab0bc4f4ab37c618e2088427ccab389` | 保留獨立的 Git 與套件身分。含 #305 至 #316 的歷史；#303 並非其 Git 祖先。比主線多六份遷移，不能用相容切版替代試遷、核帳與核准。 |

以表列主線為基準，#303 改動的 95 個路徑中，56 個在整合候選的內容和檔案模式相同，39 個有差異。直接試合有 26 個衝突路徑。這是差異清單，不代表功能缺失或完整承接。結帳防重、斷線復原、掃碼、交班與原生套件仍須逐項比對，保留原 PR 和收據。

Architecture V2 維持凍結。原始清冊、演練與失敗紀錄留在原處，沒有新增營運授權。以 [#37](https://github.com/skydreamer0/startup/issues/37) 追蹤同一版本的 CI、原生實測、資料恢復與裝置缺口。舊版測試、文件修訂或備份校驗均不替新版放行。

### 2026-12-13 財務與經營分析開發線（隔離候選）

[#185](https://github.com/skydreamer0/startup/issues/185)、[#188](https://github.com/skydreamer0/startup/issues/188)、[#192](https://github.com/skydreamer0/startup/issues/192) 沿用原交易、退款及日結。候選新增可追溯出庫成本與已過帳月報，從毛利或排行切換，商品可連回庫存工作台。[#306](https://github.com/skydreamer0/startup/pull/306) 再補逐日收付、舊單缺明細處理及同頁 Excel 匯出。匯出先重驗門市權限與報表內容。請按[驗收矩陣](infrastructure/verification/posted-margin/README.md)核對同一提交。混價估值、全月明細匯出、投影重建、跨模組整合、負載與裝置驗收仍開放。RC.2 交付另由 #303 追蹤。

### 2026-12-11｜RC.2 營業時段與交易恢復候選

Mac mini 目前使用 `19fe60d`。候選分支 `fix/rc2-business-trial` 承接隔離修正 `19c3c3a`，以獨立合成資料、原生 PostgreSQL 和獨立主機 App 驗收。原生入口允許主機管理者設定、續期與收回營業時段。收銀使用伺服器交易紀錄查回原單；付款不明時交由受任主管核對。測試與套件須使用同一提交。版本、CI 與當次驗收結果記在 [#37](https://github.com/skydreamer0/startup/issues/37)。

實體試用先以 4070 Chrome 收銀、Mac mini 主管查庫存及原單，再另約 iPad Safari 操作。入口啟用及指定終端根憑證信任均由管理者明確授權。整機重啟、異機還原及收據／標籤設備各自保留現場驗收項目。[候選主機操作說明](scripts/recovery/NATIVE-HOST.md)

### 2026-12-11 台灣時間｜RC.2 私有區網試用

[#303](https://github.com/skydreamer0/startup/pull/303) 的本次核對 head 為 `19fe60d`，承接 `fc0cd40`，保留 `d140b1b`、RC.1 `ef19396`。同版 Mac Chrome 與 PostgreSQL 已有合成營業日、撤權及同機還原收據。Mac mini 已在真實登入階段實點 AppKit 啟停；以設定讀者及收銀員初始化後無人能辦理進貨，故新合成安裝增設獨立主管與試用政策任命。POS 修正繁中輸入法組字期間誤送登入及觸發快捷鍵。

[終端信任與續期](scripts/recovery/mac-trial-tls/裝置信任與續期.txt) 說明指定終端註冊、固定名稱與 90 日主機憑證。跨裝置試用須在實體 4070 Chrome、iPad Safari 使用預設驗證登入同一門市，實測庫存讀回、輸入法及觸控後在 [#37](https://github.com/skydreamer0/startup/issues/37) 更新決定。真實 iPad 操作由 [#288](https://github.com/skydreamer0/startup/issues/288) 追蹤；整機重啟、[#201 異機還原](https://github.com/skydreamer0/startup/issues/201) 與實體周邊另列。

### 2026-12-09 台灣時間｜版本與證據入口

此為有時間的核對點；接件前仍查目前 master、PR、Issue 與候選 SHA。下方舊階段保留作歷史背景，不能用來覆蓋本節或目前原票。

| 範圍 | 現況 | 尚不可推論 |
| --- | --- | --- |
| RC.1 | 固定來源 `ef19396` 完成限定範圍合成流程驗收及打包；保留原成品與回退依據。 | 不是正式門市或實體設備驗收。 |
| RC.2 後台 | #283、#292–#294 已合併冷色導覽、工作台、部分收貨／OCR 與批次畫面。#290 的登入測試阻礙經 #283 同版驗收後已結案，歷史失敗仍保留。 | 不是全站換版；#288 的真實 iPad/Safari、IME、輔具及門市人員試用仍待驗。 |
| 時間與庫存 | #296 效期查詢、#297 門市庫存唯讀摘要、#298 庫存工作台依序合併；#295 台北月份報表其後合併。主線核對點 `c9d9381`。 | 依同版真 PostgreSQL、瀏覽器及必要 CI 整合；不代表歷史時間資料已遷移、正式門市上線或 iPad／輔具驗收。 |
| OCR | #275 人工覆核、#277 手動帶入未儲存草稿與 #278 來源包已合併。正式方向優先使用 Mac mini 原生 Apple Vision；候選需人工逐欄確認、另存與過帳。 | 並非已有自動主機 OCR 服務。#195 的持久作業、權限及復原仍待驗；Windows 引擎 #291 是暫停的備用研究，不作本路線放行條件。 |
| 主機、終端與恢復 | [ADR-011](infrastructure/adr/adr_011_production_deployment.md) 定錨 Mac mini 原生 Node/PostgreSQL 與門市瀏覽器，Compose 僅備用。舊版 Linux Compose／Mac 原生合成驗收分開保留；同機試用先看 [Mac mini 原生手冊](scripts/recovery/NATIVE-HOST.md)，[LOCAL-RC](scripts/recovery/LOCAL-RC.md) 只供舊 Compose 套件查閱。 | [Mac mini 同版驗收順序、證據與缺口](infrastructure/standards/production_runbook.md#mac-mini-rc2-gates)：原生主機生命週期、LAN HTTPS、多台 POS、重啟／復原、實體設備、真人試用與營運核准仍有門檻。Windows 瀏覽器仍須驗收；WSL2／WinForms／MSI 主機研究暫停，保留歷史證據。 |

**2026-12-12 原圖核對隔離候選**　[#194](https://github.com/skydreamer0/startup/issues/194) AR-14-AC04 沿用 #271 的 Recovery Hold，在指定還原複本內唯讀核對遺失、內容不符、暫存及未引用檔。見 [ADR-035](infrastructure/adr/adr_035_held_original_audit.md)。來源主機未納入備份的檔案、保存政策、清理與正式復原仍待驗。

以 [#37](https://github.com/skydreamer0/startup/issues/37) 與個別 Issue 的原驗收維持唯一待辦；候選、合併、測試、設備與正式啟用分別記錄。[#287](https://github.com/skydreamer0/startup/issues/287) 的報表鍵盤焦點已依 #283 同版 macOS／Linux 證據結案；[#289](https://github.com/skydreamer0/startup/issues/289) 冷快取可靠性仍開放。

### Architecture V2 · AR-16 候選

[#196](https://github.com/skydreamer0/startup/issues/196) 的[效期助理](infrastructure/adr/adr_033_inventory_extension_slot.md)沿用 #297 的門市快照與 #298 的工作台。這個候選涵蓋第一方唯讀模組、版本與相依檢查、門市啟停和故障隔離。預設關閉。仍須獨立審查與同版整合，後續任務、外部整合、裝置與跨終端更新依 #193、#197–199 另驗。

2026-12-12 隔離候選沿用 [#305](https://github.com/skydreamer0/startup/pull/305) 的同一插槽，新增[指定商品的補貨試算](infrastructure/adr/adr_036_replenishment_preview.md)，對應 #192、#196、#199。預設關閉。使用者輸入本次目標，工作台比較查詢當時的本店可售量。門市補貨門檻仍未核定，不產生採購或庫存異動。實機、正式政策與跨終端驗收另追蹤。

### Store-scoped integration（歷史背景）

The scope and migration slice preserves v1 identities and receipts, validates primary-store mapping, and checks membership and isolation with a restricted PostgreSQL login. Unknown historical bins and costs remain explicit. The integration order and same-version verification are tracked on [Roadmap #37](https://github.com/skydreamer0/startup/issues/37) and [PR #258](https://github.com/skydreamer0/startup/pull/258). This earlier checkpoint predates #276's bounded trial policy; do not infer formal store activation.

### V1 Phase 1 integration（歷史背景）

Work started from master `671fedf7`. [#180](https://github.com/skydreamer0/startup/issues/180)
owns the inventory of entry points and dependency graph in [#205](https://github.com/skydreamer0/startup/pull/205).
The schema and posting sequence is #180 → #181 → #182, then #183 → #184 alongside #185.
#186 needs #182/#184/#185. #187 needs #183/#185/#186. Sales (#188) and formal receiving
(#189) can then proceed in parallel. Physical returns (#190) need #187/#188, and day-end
reconciliation (#192) needs the sales facts from #188. Existing-operation pilots and #29
read-only work can proceed while these entry conditions are open.

**2026-12-12 · #191 隔離候選**　接續 #183、#187–#190 已合併的分店過帳和原銷售事實。
[固定批號與庫位的保留](infrastructure/verification/stock-reservations/README.md)已在合成 PG 驗證一般出庫競爭、續期、部分釋放、取消、逾期、7 件分 4 與 3 交付、原命令查回及人工收訖。
保留占用與實物分別重播。此處只記 API 切片。完整訂單履行、B2B、處方授權、實機與上線仍待原工單逐項驗收。

For [#29](https://github.com/skydreamer0/startup/issues/29), the
[opening shadow comparison](infrastructure/verification/inventory-provenance/README.md#compare-two-observations)
checks one product and each lot over a captured interval on an isolated copy. Physical
count confirmation, location/disposition entries, cost layers, writer cutover and the
full 10/8/1/3/refund/return/day-end scenario remain open. The guard for [#175](https://github.com/skydreamer0/startup/pull/175)
tracks archive compatibility independently of the inventory dependency chain.

The POS membership endpoints now use CRM's public operations and the recommendation
endpoints read through analytics. The scoped phone index resolves concurrent member
registrations. Checkout continues to post the order, payment and batch movement in
one transaction. The domain graph and compatibility callers are listed in
[ADR-026](infrastructure/adr/adr_026_backend_domain_boundaries.md).

The [single-store milestone record](https://github.com/skydreamer0/startup/issues/37#issuecomment-7316885806) tracks the merged PRs, the synthetic day and the remaining finance and physical-return steps.

### 2026-12-12｜本機背景工作候選

#193 延續 #266、#269，補上報表寫入等待後的授權與租約重驗。#194、#195 沿用 #270、#272、#275、#277，加入可取消及回收的原圖辨識工作與手動查閱。#198 只先隔離列印意圖的未知結果。見 [ADR-032 與驗收界線](infrastructure/adr/adr_032_scoped_receipt_jobs.md)。此候選預設關閉。#291、真引擎與目標機、實體設備、人工對帳和正式啟用仍各自待驗。

### Architecture v2 execution entry (2026-11-07)

The [approved redesign direction in #37](https://github.com/skydreamer0/startup/issues/37#issuecomment-6700557196)
now has a versioned [AR-00 execution baseline](infrastructure/plans/architecture-v2/README.md):
source/writer inventory, original requirement mapping, decisions, task dependencies,
exclusive ownership and machine-readable evidence. Use that baseline and its live
PR readback before dispatch, rather than adding another completion checklist here.
This is planning/tooling, not completed architecture, new business acceptance or
store activation. The older dated checkpoint below remains historical evidence.

### Stock operations read contract candidate

The [bounded workspace read](infrastructure/verification/stock-workspace/README.md)
continues #182 under #37 for #183, #187, #189 and #191. The existing Admin entry
and verified draft path share a scoped snapshot, explicit window limits and a
legacy adapter. Posting, all-route migration, hardware and store acceptance
remain separate. No activation or permission changes are included.

The [package checkout compatibility check](infrastructure/api/api_spec.md#指定包裝的-pos-結帳與查回)
also covers the published v2 submit and recovery shapes, including mixed
loose and packaged lines. This closes a document comparison gap in #182.
Cross-version recovery and posting still need separate runtime evidence.

### AR-13 收貨報表索引復原候選（2026-12-12）

[#193](https://github.com/skydreamer0/startup/issues/193) AC03 沿用 #266、#269 與 #307 候選的授權和暫停檢查。既有報表管理員可透過內部命令處理耗盡五次的單一收貨事件。原事件與嘗試次數保留，索引、命令結果和稽核同筆提交。見 [ADR-034](infrastructure/adr/adr_034_receipt_index_recovery.md) 與[合成驗收](infrastructure/verification/receipt-index-recovery/README.md)。尚無對外入口、正式授權或外發重播。

### Earlier readback

**Readback: 2026-10-25 UTC, master
[`f8c49a47`](https://github.com/skydreamer0/startup/commit/f8c49a47a5b593bc1eb4caddb63e90bc8eff2b0f).**
This is a repository/status reconciliation, not a new test run or production
acceptance. [#37's 2026-10-22 gap and dispatch index](https://github.com/skydreamer0/startup/issues/37#issuecomment-6331185482)
is the current scope entry. It retains the original AC, M0/M1/M2 and G0–G7;
[#31](https://github.com/skydreamer0/startup/issues/31) owns the UI/workspace AC.
Use current head plus bounded evidence for implementation state, accepted ADRs
for architecture, and API/schema/migrations for contracts. None of these replaces
the latest confirmed user instruction or an action-specific permission gate.

### Already integrated at the 2026-10-25 readback

This historical table is not an exhaustive current list. Later receiving, OCR and
policy integrations are described in the current status above; check live #37 and
the current source before assuming a remaining item below is still absent.

| Slice | Verified merge / existing responsibility | Still outside that delivery |
| ----- | ----------------------------------------- | --------------------------- |
| Split payment / PIN focus | [#88](https://github.com/skydreamer0/startup/pull/88), merged 2026-10-10 as `22b412e4` | Complete money/refund policy and device acceptance. |
| Reviewed product/package lookup | [#142](https://github.com/skydreamer0/startup/pull/142), merged 2026-10-18 as `4577649d`; tenant mapping/revisions and explicit POS selection | All-store unit policy, hardware/FNC1, cold offline and store rollout. The application is no longer SKU-only. |
| Manual ReceivingDraft and camera | [#153](https://github.com/skydreamer0/startup/pull/153), merged 2026-10-21 as `e18a3be4`; private CAS drafts and local camera evidence | Formal receipt posting, original-image/OCR lifecycle, partial receipt and physical-camera acceptance. |
| Subsequent source integration | [#160](https://github.com/skydreamer0/startup/pull/160), merged 2026-10-21 as `2f8768ad`; #154–159 source integration | An old open/Draft source PR does not prove its code is missing. Reconcile its ancestry and actual remaining AC before assigning work. |

At that historical readback, the system had two standalone React/Vite SPAs sharing one Express/Prisma/PG
backend. POS/general sales share the caller-owned inventory posting boundary;
this does not finish all inventory writers. Checkout unknown/conflict stays
frozen, refunds do not receive physical stock, ReceivingDraft is not posting,
and scan/OCR/print cannot change stock. See [CONTEXT](CONTEXT.md) and
[current architecture](../../docs/architecture.md) before starting a slice.

### Earlier remaining scope and evidence gates（歷史背景）

Use #37's existing P1–P12 index instead of creating a second backlog here.
Its independent preparation lanes cover existing UI candidates, writer/quantity
contracts, source/OCR contracts, and operational runbooks. Receiving/Reports files
can be separated; shared schema/posting needs a single integration owner.
Financial policies, actual devices and final-host decisions block only the work
that depends on them, not unrelated read-only preparation or isolated contracts.

The outstanding outcomes include full writer cutover/opening/rebuild and physical
returns (#29), money/refund/historical-cost reconciliation (#30), formal
multi-line/partial receiving and lot→bin→action workflows (#31/#37), source-image/OCR
lifecycle, real scan/print/device acceptance, and final-host backup/restore/capacity.
OCR candidates are not selected; cloud OCR/Vision/LLM/AI APIs remain excluded.
Existing drafts, tests and diagrams are not evidence that these outcomes passed.

At this readback, [#165](https://github.com/skydreamer0/startup/pull/165) has merged
as `e6f7f2b8`: its dependency/security/native-acceptance integration and exact-head
CI, review and bounded native evidence are recorded in that PR. The disjoint
UX journeys and dispatch documentation in [#167](https://github.com/skydreamer0/startup/pull/167)
has merged as `f8c49a47`. The independent [#166](https://github.com/skydreamer0/startup/pull/166)
Dashboard candidate remains open and is not part of this master snapshot. Its live
head, all applicable checks and review records decide subsequent integration.
Do not reuse an old green run for a changed head or infer deployment, physical/store
acceptance or whole-Issue completion from a merge. This documentation update
changes no Issue checkbox, gate or product behavior.

### Historical status checkpoint (preserved)

The following earlier checkpoint records what was known at the time. Its
pending/candidate wording, CI counts and master SHA are historical; use the
current reconciliation above and subsequent PR evidence for today's status.


Camera M0-A continuation (#37/#31/#48) is under bounded software review: explicit
video enable/capture, local pinned decoder, human evidence confirmation and the
existing package lookup handoff. Its exact-head dialog CI plan uses fake Y4M,
synthetic business HTTP and affected screenshots; pending CI is not a pass.
Physical devices/permissions, LAN HTTPS, cold offline assets, 8 GB CPU/RAM,
Safari/iPad and native zoom remain open. No mother issue or G0–G7 gate is closed.


The earlier product and architecture phases are complete. New single-pharmacy reliability and workflow requirements are active below; historical completion does not mean these issues or production acceptance gates are complete.

At that checkpoint this file served as the active status index. Its dated evidence is retained below; requirements remain with the linked Issues and accepted decisions.

Status reconciled on **2026-10-16 (Asia/Taipei)** against merged master [`e46c6bbc`](https://github.com/skydreamer0/startup/commit/e46c6bbc1dd98ff8d5a25b4597373c559fd43427). The last completed baseline [CI 38696834118](https://github.com/skydreamer0/startup/actions/runs/38696834118) passed all nine pipeline jobs at `8390067e`; subsequent #128/#129 post-merge CI is a separate subject and was still running at this checkpoint. Merge dates/times below are UTC unless stated otherwise. Merged code and bounded synthetic acceptance do not establish in-store deployment or complete G0–G7 acceptance. Historical RED/GREEN, skipped and not-run records retain their original execution scope; later results are identified separately.

## Active Backlog

### AR-11 單筆保留交付（#191）

POS 隔離候選在 [保留出庫候選](infrastructure/verification/stock-reservations/README.md) 上接入本人當班、會員與單筆收款。付款回應中斷只查回同一命令。見 [POS 驗收與限制](infrastructure/verification/reserved-pos/README.md)。#188、#199 的完整金流、多終端與實機驗收仍開放。

### Single-Pharmacy Reliability And Delivery

- Merged M0-A evidence slices: [#124](https://github.com/skydreamer0/startup/pull/124)
  supplies the versioned scan contract and keyboard/manual adapters; [#127](https://github.com/skydreamer0/startup/pull/127)
  adds the read-only manual dialog; [#133](https://github.com/skydreamer0/startup/pull/133)
  adds local PNG/JPEG decoding with bundled, exactly pinned ZXing WASM 3.1.2.
  These evidence dialogs do not resolve products, dispatch scans, persist evidence,
  add to carts or post stock. Legacy keyboard timing and matching remain intact.
  This original checkpoint preceded #142/#153: camera acquisition and explicit
  package lookup software later merged as recorded above. True USB/FNC1,
  cold-offline/device CPU/RAM and complete M0/G0–G7 acceptance remain open.
  [#131](https://github.com/skydreamer0/startup/pull/131)/[#132](https://github.com/skydreamer0/startup/pull/132)
  deliver only the synthetic six-field OCR evaluator and its CI contract, not an OCR engine.
  See ADR-022; none of these slices completes M0 or a parent checkbox.

- Earlier delivery order (superseded by the #37 gap index above): finish [#137](https://github.com/skydreamer0/startup/issues/137)
  label-specific acceptance separately; continue #48's single manufacturer/package
  mapping authority and M0-C lookup before OCR expansion. #30 money/refund policy,
  #29 physical-return/reconciliation policy and store-role decisions, #31 workspace
  and device acceptance, and #37 final-host/restore gates remain explicit prerequisites
  for their respective operational use. Do not repeat already merged SKU, category,
  command-recovery, audit or evidence-dialog implementations.

- #48 pre-merge candidate record (now merged through #142 above):
  `codex/product-package-lookup` retains existing
  SKU behavior and adds tenant product/package/revision/identifier persistence,
  admin-reviewed maintenance, complete manufacturer/GTIN lookup and explicit POS
  confirmation with stale-version/unknown-conversion guards. Owner confirmed
  `[from,until)`, permanent retirement/new revision and store-admin authority.
  Shared manual/image evidence can hand off to lookup; observed GS1 fields stay
  read-only proposals. Local Admin 208/POS 582 tests passed. At `1f692f4`, ten
  native PG15 cases and three real-API browser flows passed, with all applicable
  CI/security checks; final viewport-capture review and exact-head evidence are
  recorded in [PR #142](https://github.com/skydreamer0/startup/pull/142).
  Device/offline/store gates stay open;
  this does not complete #48/#31/#37. See the
  [adopted contract and acceptance record](infrastructure/verification/pos-manufacturer-barcode-contract/README.md).

- 2026-10-16 delivery reconciliation: [#128](https://github.com/skydreamer0/startup/pull/128)
  merged as `f91704e4` (mapping gap document only); [#129](https://github.com/skydreamer0/startup/pull/129)
  merged as `e46c6bbc` after independent source/raw-artifact review. Its exact-head
  [native run 38413618188](https://github.com/skydreamer0/startup/actions/runs/38413618188)
  passed 1/0/0, FEFO early/later allocations, 100/131 trace cap, tenant/permission
  denials and 28-table before/after comparisons, with owned-resource cleanup.
  This is GitHub-hosted synthetic PG15 evidence, not local Windows or store acceptance.
  [#63](https://github.com/skydreamer0/startup/issues/63) is closed: the frontend
  [updater run 38696978214](https://github.com/skydreamer0/startup/actions/runs/38696978214)
  succeeded with the existing 4320-minute release-age protection. The separate
  #136 decoder-version conflict is tracked in that dependency PR.

The engineering entry point is [#37](https://github.com/skydreamer0/startup/issues/37). It retains the complete acceptance criteria and consolidated receipt, outflow, evidence/OCR, printing, and deployment work from #32–#36. Consolidation is not completion.

- 2026-10-15 partial medicine/product label bridge for #37: the Windows DL-720W Python/BLE component is vendored as an independent local agent; the admin product editor stores reviewed medicine metadata without fabricating old-row values. The product list renders a 50×30 mm internal medicine identity label with `P1:<SKU>` QR, exact raster hash approval and one-copy idempotent submission. The original CLI hardware acceptance covers English, Traditional Chinese, consecutive labels, reconnect and corrected QR scanning. An initial v1 local API test printed one label with wrong direction. Two numbered direct BLE orientation probes each acknowledged all 12,056 bytes; the operator confirmed probe 2's physical direction. The v2 code adopted that 180° bitmap. The v3 compressed layout added separate Chinese/English/generic name lines, lower-value-only identifiers, print-time actual storage location and a smaller lower-right QR; its QR decoded in software, but the operator found the physical text too small. V4 enlarges text, uses Product.name verbatim and no longer requires strength/dosage form for printing. A v4 preview using the operator's sample data and synthetic SKU/location decoded `P1:TEST-MED-001`; one v4 local API job was submitted to the printer. After the operator requested no visible SKU and larger text, V5 removed SKU from the paper while retaining it in QR; its preview decoded in software and was shown to the operator without another print. V6 moves QR to upper right, places the small location at lower right and enlarges primary text; its preview QR decoded in software and was shown without printing. V7 moves licence above NHI, places the small location to the right of NHI, keeps QR above the divider, and enlarges main text. Its preview QR decoded in software and was shown without printing. V8 places QR immediately above the divider at right while preserving its quiet zone; the preview decoded in software and was shown without printing. V9 independently shrinks the three top names to readable minimums, gives the first row full width, and rejects named overflow rather than clipping. A long-name preview was inspected without printing. V9 physical readability and QR scanning remain unverified. Deployed-origin/browser permission, Code128 decoding, manufacturer-code matching, official-source lookup, internal `P1` scan lookup and batch identity remain open. This does not close #37 or printing acceptance.

- [ ] **PHARM-29**: [#29 — inventory authority and batch traceability](https://github.com/skydreamer0/startup/issues/29). Sale allocations, refund-only registration, reviewed metadata import and initial batch receipts have verified slices. Physical returns, bins, reversal/rebuild, reconciliation and full acceptance remain pending.
  - [x] Second 29A slice: POS and general orders share caller-owned transaction posting for product/batch debits, OUT movements and durable lot allocations. Order/batch detail exposes both trace directions; referenced zero-stock lots cannot be deleted. See ADR-014 and migration `20261006090000_sale_batch_allocations`.
  - Confirmed store policy: Asia/Taipei calendar date; expiry day is unusable. Released positive stock alone qualifies. Existing 30-day advance-warning horizon is retained with store-date boundaries; actionable frontend reminders remain #31 work.
  - 2026-10-06 evidence: full backend 26 files / 187 tests passed, including 31 real PostgreSQL stock cases (16 added in this slice); Prisma generation, build, lint and agent-context validation passed. Synthetic old-schema upgrade preserved product 9 / batch 4, quarantined the old lot, and created zero historical allocations. Preflight reports the discrepancy rather than fixing it silently.
  - Activation constraint: migration defaults old/unreviewed batches to quarantine; review/reconciliation is required before production use. No production migration, real-store G2, physical-return/bin/reversal or all-writer acceptance was performed.
  - [x] Third 29A slice: money-only refund registration no longer adds physical stock or creates IN movements. Conditional tenant-scoped status transition prevents two concurrent refunds; original discount reason is preserved. POS confirmation/toasts/reports describe refund registration (ADR-015).
  - 2026-10-06 refund evidence: 4 failures reproduced before correction; after correction full backend 26 files / 194 tests passed, including 38 real PostgreSQL stock/refund cases. POS unit suite 23 files / 135 tests and production build passed; Chromium E2E 6/6 passed, including checkout → receipt → refund with unchanged API stock. Physical-return receipt/quarantine/partial quantities/retry and financial command/provider execution remain pending.
  - [x] Fourth 29A slice: product Excel confirm is bound to a signed tenant/file-hash/normalized-revision preview. Master-data import preserves existing stock and starts new SKUs at zero; file changes and rejected confirmations require preview again (ADR-016).
  - 2026-10-06 import evidence: backend 27 files / 203 tests passed, including 9 new real PostgreSQL import cases and a sale committed between preview/confirm. Admin UI 6 files / 18 tests, lint and build passed. Actual Chromium admin upload → preview → confirm kept API stock 2 instead of importing file quantity 999. Product/batch editor authority, receipts, physical returns, bins/reversals and real-store G2 remain incomplete.
  - [x] Fifth 29A slice: initial batch receipt atomically increments product projection, creates the lot and records a linked IN movement with original cost. Product/batch quantity edits are rejected; CSV master-data import creates at zero. Batch routes use product catalogue permissions; the receipt form consumes product pages, submits a complete date and shows errors/inspection state (ADR-017).
  - 2026-10-06 receipt evidence: 8 failures reproduced before correction; backend 28 files / 218 tests and Admin UI 7 files / 21 tests passed, with 15 new real PostgreSQL receipt/API cases. Build/lint/Prisma generation passed; schema diff found no drift. Actual Chromium metadata create → receipt → trace → edit showed product 3 / lot 3 / IN 3 and zero page errors. After a real API process restart, receipt provenance and prior order↔lot sale trace remained readable. Synthetic legacy 9 / 4 stays unchanged with no invented receipt links. Production activation and physical-return/bin/reversal/rebuild acceptance remain pending.
  - 2026-10-09 current-schema AC8/G2 preparation (partial): `preflight-inventory-provenance.sql` reports physical projection versus every batch remainder, linked receipt/sale evidence, legacy unknowns and quantity mismatches without writes or fabricated history. Equal balances remain `UNKNOWN_NO_VERIFIED_OPENING_BASELINE`. The original legacy preflight is unchanged. See [reproduction and limits](infrastructure/verification/inventory-provenance/README.md): 18 embedded PGlite SQL regressions passed; two native-only service/concurrency cases are NOT RUN locally. Native PostgreSQL acceptance, historical migration/rollback, opening reconciliation, all-writer cutover and G2 remain incomplete; #29/#37 stay open.
  - Native acceptance wiring follow-up: the existing owned PG15 SKU runner retains its original 5 SKU and 9 category cases, then runs 20 explicit-opt-in provenance cases, including actual Prisma receipt/checkout/refund and two-connection snapshot checks. Exact URL/source/run/service proof, exact SQL/test hashes, zero rows before/after and owned-DB removal are required. No workflow/service/dependency change. New-head native results remain pending; the initial Draft #99 run [37984123961](https://github.com/skydreamer0/startup/actions/runs/37984123961) passed ordinary CI while all 20 provenance cases were unopted/skipped. This does not complete AC8 or G2.
- [ ] **PHARM-30**: [#30 — reliable checkout commands](https://github.com/skydreamer0/startup/issues/30). Durable command identity/recovery, tenant/day unique numbering, bounded abort retry and owned-IPC pre-commit crash slices are merged. Exact money policy/ranges, historical costs/refund reconciliation, multi-tab/full offline behavior and the complete PostgreSQL G1 gate remain pending; the bounded proofs below do not establish general crash or deployment acceptance.
  - Merged bounded command slice ([ADR-018](infrastructure/adr/adr_018_checkout_command_recovery.md) / [PR #44](https://github.com/skydreamer0/startup/pull/44), master `12c415d` at 2026-10-06 13:19 UTC): tenant/kind/commandId claim, payload conflict and immutable original-result lookup share the sale transaction. POS persists a frozen identity/intent before POST, preserves unknown/conflict across refresh and checks the saved payload hash before confirming recovery. Known conflict cannot be downgraded or automatically confirmed by failed/successful queries. Backend 29 files / 239 tests; POS 25 files / 151 tests; synthetic recovery Chromium 8/8 and local synthetic-seeded real API flow 6/6 passed. Command-process crash/restart, rollback injection, RBAC, legacy upgrade evidence and raw UI execution logs are in `infrastructure/verification/checkout-command/README.md`. This does not close #30 or change production gates.
  - [Merged HTTP recovery follow-up #45](https://github.com/skydreamer0/startup/pull/45) (2026-10-06 17:49:56 UTC, `1f7eeb09`): real Chromium → committed checkout with lost response → owned API SIGKILL/new PID → same DB → refresh → GET or identical command/payload POST passed 2/2. Each independent synthetic fixture keeps one order/payment/OUT movement/allocation/command and product/lot 5→3; original order ID/number/JSON and frozen draft recovery match. Evidence, owned process/environment records, screenshots and raw logs are in `infrastructure/verification/checkout-command/http-restart/README.md`; exact head `72eb4713` passed all four jobs in [CI 37506102015](https://github.com/skydreamer0/startup/actions/runs/37506102015) and independent bounded review. The POS job actually executed both recovery cases with pipefail; earlier Draft/pending records are historical. No application behavior, #29 inventory acceptance or production gate was changed; before-commit HTTP kill and broader #30/#31/#37 requirements remain pending.
  - Merged [#104 abort-retry](https://github.com/skydreamer0/startup/pull/104) as `ee362f02`: same command identity/hash, at most three fresh Read Committed transactions after a confirmed abort only; payment records and inventory/order/result effects remain transactional. Native deadlock, server SQLSTATE injection, exhaustion/rollback and same-key resends are isolated from money/refund policy work. [#117](https://github.com/skydreamer0/startup/pull/117), merged as `8385bb4c`, adds owned-IPC pre-commit crash evidence. The Draft wording in the original [abort-retry evidence](infrastructure/verification/checkout-command/abort-retry/README.md) is historical. Neither slice closes PHARM-30 or approves production gates.
  - Subsequent merged #30 slices: Issue #47's numbering implementation was integrated through PR #77/#84; #111 classifies completed split payments; #113 sums stored order totals with Decimal; #114/#115 bound and test Taipei today-order reads. These do not settle end-to-end money precision, rounding/refund allocation, historical cost snapshots, full numeric ranges or financial report reconciliation. Native #116 midnight/resume/device acceptance remains separate from its JSDOM tests.
  - First 29A/30A slice: POS and general-order product demand is aggregated and debited with tenant-scoped balance predicates in their existing transaction. POS duplicate lines share updated batch availability. See ADR-013 and `backend/src/__tests__/stock-contention.integration.test.ts`.
  - 2026-10-06 evidence: real PostgreSQL regressions reproduced 5 failures before the fix. After the fix, all 15 new DB regression cases and the full backend suite passed (26 files / 171 tests); backend Prisma generation, build, lint, and agent-context validation passed. UI E2E and the full G1/G2 gates were not run/completed by this slice.
  - The first slice did not change schema/contracts or batch authority; the second #29 slice above adds those sales-specific pieces. Command/money/adjustment/import acceptance is still incomplete. Keep #29/#30 open.
- [ ] **PHARM-31**: [#31 — batch/POS operation and frontend freshness](https://github.com/skydreamer0/startup/issues/31). Batch receipt permission/error/product-page/date issues are covered by the fifth #29 slice. Broader modal/touch operation, POS pagination/exact scans/freshness and actionable reports remain pending.
  - [Merged #54 — #50A supplier envelope slice](https://github.com/skydreamer0/startup/pull/54) (2026-10-07 05:59:22 UTC, `f7087289`): the existing Supplier[] response is typed/unwrapped once, then consumed directly by product options and supplier rows. Initial synthetic wire-fixture RED: 2 failed / 1 passed; error/visible-selection RED: 2 failed / 3 passed. Original focused 31/31 and full admin 8 files / 52 tests passed with TypeScript/Vite build and admin lint. Coverage distinguishes loading/successful empty/403/500/offline/request failure, zero-submit retry and saved/current supplierId/draft preservation through error/refetch/missing options. Evidence: `infrastructure/verification/admin-suppliers/README.md`. Independent bounded source/browser review and exact-head [CI 37578812597](https://github.com/skydreamer0/startup/actions/runs/37578812597) passed. Browser evidence uses the pinned supplier subject with intercepted synthetic HTTP (see #59/#66 below); real HTTP/DB and full G0 acceptance remain pending. This supplier slice did not change product pagination/#50B, the backend wire contract or #53 scanner code. No gate or parent checkbox is completed.
  - Bounded scanner safety slice ([#53](https://github.com/skydreamer0/startup/pull/53), merged 2026-10-07 05:55:02 UTC as `51d6e1e`): auto-add requires exactly one literal SKU or already-provided barcode match among local/returned candidates. Fuzzy-only, ambiguous, empty and failed lookups do not add. Pending requests lose their intent on user search edits, unmount, clear/hold/recall, checkout pending or authenticated scope changes; entering pending permanently invalidates an earlier request even after unlocking. Ordinary scans/product rerenders preserve each valid scan intent. The barcode listener policy, backend/schema and checkout recovery contract are unchanged.
  - Historical local evidence (2026-10-06): first fuzzy RED and unmount RED each failed one case; rejection RED reported one failure/one unhandled error; final 29-case harness against baseline failed 18 cases with three unhandled errors. Feature POS unit suite passes 25 files / 174 tests; focused scanner/cart/recovery 67/67 and TypeScript/build pass. Raw evidence and reproduction: `infrastructure/verification/pos-scanner/README.md`. At that early checkpoint CI was skipped and browser/native input/hardware/real-store tests were not run; later bounded CI/Chromium evidence is recorded below, without changing this raw history. No full barcode-catalogue support, stock freshness/layout or G0–G7 acceptance is claimed; #31/#37 stay open with their requirements unchanged.
  - Historical blocking checkpoint `8824dd4`: existing user-event typing into focused search reproduced two valid scan lookups but page onChange cancelled the first (1 failed / 29 passed). The earlier 174-test GREEN omitted this path. New source/completion/cancellation correction preserves both scans even when the first reply arrives during the second partial input, with manual edits and draft/pending/scope ABA permanently cancelling stale intents. It preserves the >300ms/Enter/trim/min3 decoder and does not identify scanner hardware. The corrected local checkpoint passed focused 91/91, full POS 25 files / 193 tests and TypeScript/build; raw entries 16–25 retain RED/intermediate/GREEN states. This checkpoint originally awaited independent review in Draft; later bounded source/browser acceptance and merge are recorded above/below. All broader acceptance remains pending; no gate release.
  - Bounded #50B1 [#55](https://github.com/skydreamer0/startup/pull/55), merged 2026-10-07 04:58:25 UTC as `47411bf3`: product low-stock predicate moves before DB pagination; filtered total and name/ID ordering share the existing tenant-scoped delegate. Two mocked RED→GREEN cycles, 6 mocked + 8 real PostgreSQL checks, full backend 31 files / 253 tests, test types/build/lint/context passed; byte-preserved raw and stage/hash relationships are in `infrastructure/verification/products-low-stock-pagination/README.md`. Independent source/raw review and exact-head [CI 37569396460](https://github.com/skydreamer0/startup/actions/runs/37569396460) passed; that CI reported 245 passed / 8 opt-in PostgreSQL skipped, distinct from the original 253-pass native run. UI pagination was delivered separately in #56; parameter policy, cross-update snapshots and all production gates remain open. This backend slice made no schema/UI change and did not close parent issues or deploy.
  - Historical 2026-10-07 bounded browser acceptance for #53/#54: fixed QA #59 at 2031bfe ran all four CI jobs and 13/13 real Chromium cases with synthetic HTTP. All 38 artifact entries, 19 labelled PNGs, 13 clean network/key-event records, raw report and hidden result were read back and verified (run 37578276641, artifact 11463915794). #53 squash merged as 51d6e1e; #54 mainline synchronization preserves all admin UI/shared type blobs from the pinned supplier subject. Earlier CI/browser not-run statements above are historical; hardware, real HTTP/DB, full layout and G0-G7 remain pending.
  - Current browser-evidence delivery: [#66](https://github.com/skydreamer0/startup/pull/66) merged 2026-10-08 04:51:47 UTC as `772289d6`, covering [#59](https://github.com/skydreamer0/startup/pull/59) and [#65](https://github.com/skydreamer0/startup/pull/65), both closed as covered rather than separately merged. Exact head `fa967309` / tree `d93c35ec30fac4fbf7ec3232711f006660dbcf3b` passed four-job Node22 [CI 37729148349](https://github.com/skydreamer0/startup/actions/runs/37729148349). Independent bounded review verified the downloaded 41-file artifact (40 manifest entries), 13 passing cases, 19 PNGs and 13 clean network records. Provenance/fresh-output guards retain the immutable scanner/supplier subjects: this is historical-fixed-subject Chromium with intercepted synthetic HTTP, not latest-master integrated app E2E, physical scanner or production acceptance.
  - Bounded #50B2 [#56](https://github.com/skydreamer0/startup/pull/56), merged 2026-10-07 06:16:43 UTC as `8ccb112e`: ProductListPage has typed product pages, full filtered total, next/previous/last-page bounds, filter reset, guarded loading/error/retry/cache presentation and downward-only recovery when total shrinks. Historical union checkpoint `8c1384e` inherited exact #54/#55 source with both ROADMAP records retained; the UI delta was reviewed separately. The accepted head `4b831f4f` integrated master after #53/#54/#55, preserving the recovered production/test blobs. Seven actual RED→GREEN cycles, focused 49 tests and full admin 9 files / 67 tests, admin build/lint and shared/POS type checks passed. Evidence: `infrastructure/verification/product-ui-pagination/README.md`. The bounded source/evidence review and exact-head [CI 37580004655](https://github.com/skydreamer0/startup/actions/runs/37580004655) passed all four jobs; post-merge [CI 37580644137](https://github.com/skydreamer0/startup/actions/runs/37580644137) also passed. The UI evidence remains JSDOM/synthetic HTTP; product-pagination browser/real HTTP/business acceptance, hardware and parent issue/production gates remain pending. Invalid parameters/max/cross-update snapshots remain separate.
  - Merged #31 read-only batch trace and nullable-order follow-ups (#107/#108/#110): the batch list opens linked receipt movements and latest-100 sale allocations through the existing tenant-scoped detail API, preserves filters/focus and distinguishes unknown history and read failure. Synthetic UI/browser evidence and native API/PG evidence have separate scopes; an Admin browser→real API→PG full journey remains open. See [batch source trace](infrastructure/verification/batch-source-trace/README.md). No opening stock is inferred and no posting occurs; #29/#31/G0–G7 remain incomplete.
  - Merged [#112 product → batches navigation](https://github.com/skydreamer0/startup/pull/112) as `40c3d752`: read-only product-scoped batch list with URL-backed page/low-stock state through return, Back/Forward and reload. The earlier Draft/local-not-run checkpoint in [product batch navigation](infrastructure/verification/product-batch-navigation/README.md) is historical. Real Admin browser/API/DB and whole-workflow acceptance remain separate; this does not complete #31/G0–G7.
  - Merged #125/#126 retain genuine category-tab visibility and reachable checkout controls. #109 is closed/unmerged and superseded by #125; do not retry the retired driver. #125's historical native category 7/7 (46 captures, three real 61-second hidden intervals) and stock 2/2 are recorded in #49. Per-case graceful/forced lifecycle receipts, actual devices and wider POS acceptance remain open. #118/#119 clear/held-draft safeguards and #120/#122 import-dialog ownership are also merged; old exclusion/Draft notes are historical.
- [ ] **PHARM-36**: Production fail-fast, DB readiness, backup/restore and final-host verification remain P0 prerequisites, tracked in the consolidated [#37 deployment backlog](https://github.com/skydreamer0/startup/issues/37) with the full original #36 criteria preserved.

The broader [#48 exact lookup](https://github.com/skydreamer0/startup/issues/48), [#49 POS freshness](https://github.com/skydreamer0/startup/issues/49), #31 and #37 requirements remain open. Only record passed/failed/not-run evidence for the implemented slice. A passing CI or partial fix does not complete G0–G7 or close its parent issue.

**2026-12-12 · #191 Admin 預訂保留候選**　接續 #308，從訂單頁依指定批次與庫位保留一項商品，可續期、部分釋放、取消、逾期釋放、按交付訂單人工收訖及[查回原命令](infrastructure/verification/reservation-admin/README.md)。合成驗收的交付使用受控 POS API。POS 畫面、跨裝置、正式門市與完整 #191 仍待各自驗收。

### Verification And Environment Parity

- [x] **VERIFY-01**: Re-run backend Prisma generation, backend build, and DB-backed tests in an environment that can fetch or provide Prisma engines.
  - Source: `ARCHITECTURE_HEALTH.md` P1-1 / P1-2.
  - Suggested command path: `cd systems/enterprise-admin/backend && pnpm run db:generate && pnpm run build && pnpm run test`.
  - Completion evidence: 2026-06-14 local rerun passed `pnpm run db:generate`, `pnpm run build`, and `pnpm run test` after starting the repo Postgres container, applying migrations, and seeding the DB.

- [x] **VERIFY-02**: Make POS Playwright E2E browser availability deterministic for local/cloud runners.
  - Source: `ARCHITECTURE_HEALTH.md` P1-3 and `infrastructure/standards/test_pyramid.md`.
  - Suggested command path: `cd systems/enterprise-admin/pos-ui && pnpm run test:e2e:install && pnpm run test:e2e`.
  - Completion evidence: 2026-06-14 local rerun passed `pnpm run test:e2e:install` and `pnpm run test:e2e` with backend and POS dev servers running against seeded Postgres. Seed data now includes POS staff code `A001` and product batches aligned with POS checkout stock.

### Maintenance

- [x] **MAINT-DEPS**: Give the standalone backend one npm lock and frontend/shared workspace one pnpm lock; remove redundant UI locks and backend importer. Pin Node 22/npm 11.21.0/pnpm 10.34.6 in CI/Docker. Update Axios/Vitest/Router and vulnerable transitives, retain original licensed shadcn CSS without its CLI, keep the installed Prisma CLI in the runtime image. Both install boundaries audit with zero advisories; existing Admin 67/POS 193 tests and type/build checks verify the bounded maintenance. Policy and CI lock/audit guards: `infrastructure/standards/dependency_management.md`. The bounded maintenance merged in [#61](https://github.com/skydreamer0/startup/pull/61) on 2026-10-07 07:10:03 UTC as `a8de4233`; [post-merge CI 37585682248](https://github.com/skydreamer0/startup/actions/runs/37585682248) passed all four jobs, three Docker builds and the locked Prisma CLI smoke. Backend was 245 passed / 8 existing opt-in pagination skipped, distinct from the original #55 253-pass suite and its 8 native cases; no business gate is changed.
  - Argon2 0.44.0 → 0.45.1 integration [#67](https://github.com/skydreamer0/startup/pull/67) merged 2026-10-08 13:46:45 UTC as `dfe6b3bf`, preserving #66. [#62](https://github.com/skydreamer0/startup/pull/62) is closed/merged and [#64](https://github.com/skydreamer0/startup/pull/64) closed as covered. Exact feature head `44f8863895ac7577853988b91cfe4609e387619f` / tree `e1dfdd2228a94007cd3e9152eb386b6827aa6606` passed [Alpine run 37785360555](https://github.com/skydreamer0/startup/actions/runs/37785360555): 9 baseline checks, 2 mutation controls rejected and 14 real HTTP/PostgreSQL/JWT/stock/refund scenarios in the same final Node22/Alpine image, using only isolated synthetic fixtures. Independent final review accepted that bounded evidence. [Ordinary CI 37785360881](https://github.com/skydreamer0/startup/actions/runs/37785360881) passed four jobs at synthetic merge `9075a52b` with the identical tree: Backend 245 passed / 8 existing opt-in pagination skipped, Admin 67, POS 193 and restart/lost-response 2 passed. See the [current health snapshot](ARCHITECTURE_HEALTH.md#2026-10-08-post-merge-status-refresh) for evidence identities and limits; no real-store deployment or complete G0–G7 acceptance is claimed.

- [x] **MAINT-01**: Triage backend ESLint warning-level type debt by module.
  - Source: `ARCHITECTURE_HEALTH.md` P2-1.
  - Completion evidence: 2026-06-14 backend lint warning inventory was reduced from 17 to 12 by removing unused warning debt; remaining explicit-`any` warnings were converted into scoped cleanup items below.

- [x] **MAINT-02**: Replace JWT/auth explicit `any` usage with typed JWT payload and request-body shapes.
  - Source: `pnpm run lint` warnings in `backend/src/lib/jwt.ts` and `backend/src/modules/auth/auth.controller.ts`.
  - Completion evidence: 2026-06-21 local rerun found no explicit-`any` lint warnings in the auth/JWT files, and backend `pnpm run lint` passed cleanly.

- [x] **MAINT-03**: Replace expenses/reporting explicit `any` usage with Prisma-derived or local DTO result types.
  - Source: `pnpm run lint` warnings in `backend/src/modules/expenses/**`, `backend/src/modules/reports/reports.controller.ts`, and `backend/src/modules/reports/sales-ranking.service.ts`.
  - Completion evidence: 2026-06-21 local rerun found no explicit-`any` lint warnings in expenses/reporting files, and backend `pnpm run lint` passed cleanly.

- [x] **MAINT-04**: Replace users service explicit `any` payloads with typed Prisma update/create inputs.
  - Source: `pnpm run lint` warnings in `backend/src/modules/users/users.service.ts`.
  - Completion evidence: 2026-06-21 local rerun found no explicit-`any` lint warnings in users service, and backend `pnpm run lint` passed cleanly.

## Deferred Decisions

- **Shared UI package**: Do not create `packages/ui/` yet. ADR-012 keeps shared UI extraction deferred until at least three primitives are genuinely reused by both `admin-ui` and `pos-ui` with the same semantic API.
- **Real accounting SDK integration**: QuickBooks/Xero live OAuth and SDK work remains deferred by ADR-009. Current INT-03 status is adapter scaffold + mock provider.
- **TLS/certbot production wiring**: Deployment scaffolding is present, but final TLS setup waits for host and DNS decisions per ADR-011 and `infrastructure/standards/production_runbook.md`.
- **Electronic invoice integration**: POS electronic invoice API remains indefinitely deferred from Phase 9.

## Completed History

Detailed completed execution plans are not kept in the active working tree. If historical implementation detail is needed, use git history around the commit that completed the work instead of reopening deleted plan files.

- `ARCHITECTURE_HEALTH.md` — current architecture health snapshot and verification gaps.
- `infrastructure/adr/` — durable architecture decisions.

## Update Rules

1. Add only active, decision-relevant work to **Active Backlog**.
2. Remove completed execution plans from the working tree unless they are promoted into a durable ADR, standard, or source-of-truth context file.
3. Keep completed implementation detail in git history instead of expanding this file into a historical transcript.
4. Update this file in the same PR when feature status changes.
5. Run `./scripts/validate-agent-context.sh` after context-related edits.

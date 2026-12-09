# Mac mini 中央主機｜維運與發布驗收

**決策入口：[ADR-011](../adr/adr_011_production_deployment.md)。** 本手冊說明如何驗收，不另定架構，也不是門市開站指令。依 [ROADMAP](../../ROADMAP.md) 與 [#37](https://github.com/skydreamer0/startup/issues/37) 追蹤缺口。先看 [Mac mini 放行表](#mac-mini-rc2-gates)；需要同機試用時再看 [LOCAL-RC](../../scripts/recovery/LOCAL-RC.md)。

**目前不能用 iPad 連現有試用站。** 套件只允許主機自己的 loopback；LAN 與 HTTPS 是產品目標，沒有完成或開放。不得改綁位址、放寬 Origin／權限或以 Tunnel 代替驗收。六月 scaffold 的直接部署與覆寫還原指令已從本入口移除；歷史版本仍保存在 git，不能充當門市操作手冊。

## 1. Deployment Topology

The following **bare development scaffold** is shown for identification, not as an install configuration. The guarded trial fixes these bindings (see §11); neither is an approved LAN profile:

| Service | Responsibility | Bare scaffold exposure |
| --- | --- | --- |
| `nginx` | Single HTTP entrypoint and reverse proxy | Host port `80` in the bare scaffold; no TLS listener is enabled. |
| `backend` | Express API and `/health` endpoint | Internal Compose network only, exposed to `nginx` as `backend:3000`. |
| `admin-ui` | Static admin SPA served by nginx | Internal Compose network only, proxied at `/`. |
| `pos-ui` | Static POS SPA served by nginx | Internal Compose network only, proxied at `/pos/`. |
| `postgres` | Application database | Bound to host port `5433` for current scaffold access; never use this profile for a store. The guarded kit removes this publish entirely. |

Nginx route contract:

- `/api/*` proxies to `backend:3000`.
- `/pos` redirects to `/pos/`.
- `/pos/*` proxies to `pos-ui:80` after stripping the `/pos/` prefix.
- `/` proxies to `admin-ui:80`.
- `/health` returns `ok` from the edge proxy.

---

## 2. Secret And Environment Ownership

The example file is an inventory of variable names only; the base Compose file does not inject it. Never use development secrets for a trial or a store. For the guarded local kit use the private, generated key file described in [LOCAL-RC](../../scripts/recovery/LOCAL-RC.md).

| Variable | Owner | Rotation / handling |
| --- | --- | --- |
| `DATABASE_URL` | Platform / DBA owner | Must match the production database credentials. Rotate with DB password rotation and update dependent services together. |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | Platform / DBA owner | Required only when Compose owns Postgres. Do not commit real values. |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | Backend / security owner | Minimum 32 random characters. Rotate by deploying new secrets and forcing user re-login. |
| `JWT_ACCESS_EXPIRES_IN`, `JWT_REFRESH_EXPIRES_IN` | Backend owner | Keep access tokens short-lived; refresh duration follows product security policy. |
| `URL`, `FRONTEND_URL`, `CORS_ORIGIN` | Platform / frontend owner | Use the explicitly approved store-LAN origin (scheme, host and port); keep the loopback trial unchanged. Public DNS and Internet exposure are not required. |
| TLS certificate material | Platform owner | Store outside git. Current Compose file includes certbot placeholders only. |

Do not record real values in git, shell history, screenshots or reports. Separate the owner/migration credential from the restricted runtime and from operator logins; a store owner approves operational roles and policies separately.

## 3. Approved rehearsal entry

For an explicitly authorized **isolated loopback** installation, use [LOCAL-RC](../../scripts/recovery/LOCAL-RC.md), not the bare Compose file or `make prod`. Verify the exact source kit, private secrets and installation target before first install; use the installed witness on later status, stop and resume. Do not start a second stack on a previously occupied target. The release receipt and architecture gates are in §11.

## 4. Migration boundary

Normal bootstrap runs **separate** owner `migrate` then `runtime-grants` jobs before the restricted backend. The backend image starts the HTTP process; it does not migrate at process start. Neither normal bootstrap nor a direct Prisma command may be used to launch a held restore. Stop on a failed migration; capture its identity and forward/backward compatibility on a disposable copy. Do not repeatedly apply it, grant the runtime ownership or edit migration history.

## 5. Rollback decision

### 5.1 Application-only rollback

Retain the last known-good artifact, image digests, config/witness and backup. Use an application-only rollback **only** if the previous API, both SPAs and schema/data/command receipts are proved compatible on an isolated copy. A branch name or the presence of yesterday's image is not that proof.

### 5.2 Incompatible migration or uncertain writes

Quiesce all writers and workers, preserve the current state and identify every terminal's pending/unknown transaction. Restore into a **new, isolated held target**, never over the current volume. Follow [the recovery procedure](../../scripts/recovery/README.md) and §10. No new cash, stock, refund or automatic retry while uncertain; no return to store service without separate authorization.

## 6. Backup and restore boundary

A database dump alone is not a store backup. Use one backup-set identity and one consistency point for PostgreSQL and referenced READY originals, verify byte hashes against the database inventory, retain private configuration/witness and separately recoverable encrypted keys. Keep a controlled copy off the host, verify decryption and rehearse a restore into a new target. Retention, cadence, RPO/RTO and responsible people must be agreed before activation; see §10.2–10.4. The full-store scheduler, restore promotion and tested host-level rollback are **not** established by the recovery scripts.

## 7. Monitoring Checklist

Use this checklist during deploys and as first-response triage.

### 7.1 Service Health

- `nginx` `/health` returns `ok`.
- Backend `/health` is reachable from inside the Compose network.
- `docker compose ps` shows no restart loop.
- `docker compose logs -f nginx backend postgres` has no repeated 5xx, connection, or migration errors.

### 7.2 Error Monitoring

- Track backend 5xx rate and failed auth requests.
- Track nginx upstream errors for `/api/*`, `/pos/*`, and `/` separately.
- Alert when SLO thresholds in `slo_error_budget.md` are breached.

### 7.3 Audit And Security Signals

- Confirm sensitive admin actions still write audit logs after deploy.
- Alert on unusual spikes in failed login attempts.
- Alert on repeated RBAC/permission-denied responses for privileged endpoints.
- Never log passwords, JWT secrets, full payment data, or other sensitive PII.

### 7.4 Rate Limit And Abuse Signals

- Monitor barcode/product lookup spikes from POS clients.
- Monitor analytics/report endpoints for repeated expensive requests.
- Alert when edge/backend rate limit counters approach configured limits.

### 7.5 Data And Database Signals

- Monitor Postgres disk usage, connection count, and restart count.
- Confirm migration completion before accepting write traffic.
- Confirm backup job completion and restore-test cadence.

---

## 8. First Response For Failed Deploys

1. Keep the failing containers running long enough to capture logs unless they are actively damaging data.
2. Capture:

```bash
docker compose ps
docker compose logs --tail=200 nginx backend postgres admin-ui pos-ui
```

3. Classify the failure:
   - **Config/secrets:** env parser errors, CORS mismatch, JWT secret length, wrong configured origin.
   - **Database:** Postgres unhealthy, migration failed, Prisma client/schema mismatch.
   - **Routing:** nginx 404/502, `/pos/` asset path errors, `/api/*` proxy errors.
   - **Build/image:** UI assets missing, backend image build failed, stale image tag.
4. Apply the smallest safe fix or rollback path.
5. Re-run health checks and smoke tests.
6. Record the root cause, command output, and follow-up owner.

---

## 9. Known Gaps And Deferred Hardening

- No store HTTPS profile has been approved. DNS, trusted certificates, origins, access scope and device proof are joint gates (see §11).
- PostgreSQL belongs to the central host on its private Compose network; a hosted/cloud database is not the product target.
- The bare development scaffold publishes port 5433. Do not use it as a live network configuration; the source-kit override removes the database port.
- Roadmap A found that some cloud environments cannot fetch Prisma engines from `binaries.prisma.sh`; production/CI runners must either allow that host or cache the required engines. CI now caches `~/.cache/prisma`, but first-time runners still need network access or a pre-populated cache.
- POS Playwright E2E requires browser installation via `pnpm --filter pos-ui run test:e2e:install` before it can be used as a deploy gate. Cloud runners may receive 403 responses from Playwright CDN downloads; use network allowlisting or a pre-populated browser cache before promoting E2E to a required gate.


---

## 10. 單店本地部署、隔離還原與設備驗收計畫（尚未執行）

### 10.1 邊界與責任

- 沿用 ADR-011 的單套 **Docker Compose + nginx**：店內主機提供 PostgreSQL、backend、admin-ui、pos-ui，收銀端以瀏覽器進入 `/pos/`。這是單店部署目標，不是已裝妥的店內系統；不導入 Electron 或 Tauri，也不移除既有 tenant 隔離。
- 藥局負責人決定可接受的停業／資料損失範圍、核准切換與恢復營業；主機／DB 負責人準備隔離環境、備份、權限與回退方案；現場驗收人員持實際掃碼器／印表機完成操作。執行前填具人名與聯絡方式，不能以「CI 通過」代替任何簽核。
- 本次只整理手冊。不得據此自行啟動主機／資料庫、讀取正式憑證、還原正式資料、調整防火牆／安全權限或部署。另行批准演練時，也只可操作明確指定的隔離目標；正式切換需另外核准。
- **RPO、RTO、備份頻率／保存期限、異地副本位置與演練週期均待人決定**。演練用備份不代表已排程，不能自行推定 RPO=24 小時，更不能承諾 RTO。記錄決定人、目標值、核准日期；尚未決定或未量測時不得標為通過。

### 10.2 備份集：PostgreSQL、原圖與安全設定

每次備份／演練使用唯一 backup-set ID，製作不含敏感值的 manifest，至少包括：

| 範圍 | 必要內容與檢核 | 本次狀態 |
| --- | --- | --- |
| PostgreSQL | PostgreSQL 主版本、備份工具版本、dump 格式、schema/migration 狀態、備份起訖時間與時區、檔案大小／SHA-256、還原所需角色／extension 清單。包含租戶、權限、訂單、付款紀錄、批號／庫存異動、分攤與 checkout command 結果；不要只挑商品資料表。 | 只讀程式庫；未建立或驗證備份 |
| 原圖與其他外部檔案 | 先由資料負責人確認原圖是否存在、真實位置、DB 對應鍵、檔案清單、大小／hash、讀取權限與版本。保留原始檔，不以縮圖／截圖替代。不得猜測 storage path 或把另一專案的圖庫當成本系統資料。 | 裸開發 Compose 沒有原圖卷；受保護套件有 originals volume。正式主機的自動備份／異機還原待驗 |
| 部署設定 | 固定 release commit/tree、每個 image digest、Compose/nginx 設定版本、volume/network 名稱、主機 OS／架構、Node/PostgreSQL 版本與 migration 目錄版本。保留必要離線安裝／映像取得方案，先核授權與來源。 | 僅有 scaffold；未驗最終主機 |
| 安全設定與復原能力 | 記錄秘密保管人、保管系統／版本 ID、取回授權流程、備份加密與解密責任、必要角色及 TLS／DNS／CORS／JWT 設定名稱。真正的 secret、私鑰、DB URL 與密碼分離保管，不能進 repo、公開 PR、截圖或 manifest。復原驗收以授權人確認可取回為準。 | 未讀取秘密或變更安全設定 |
| 收銀端未決狀態 | PostgreSQL 備份不包含瀏覽器 localStorage／IndexedDB 中的待確認 checkout intent。操作人員盤點各收銀端是否 pending/unknown/conflict；不得清瀏覽資料或把憑證／完整瀏覽器 profile 匯入證據。 | 未盤點實機 |

資料一致性必須由 DB 與檔案負責人選定同一恢復點：例如經批准的停寫窗口，或經驗證且涵蓋所有資料源的協調快照。只在不同時間分別複製 DB 與圖片，不足以證明可一致還原。manifest 記錄停寫與恢復點、仍在途／未決交易、檔案差異及處理決定。備份必須有主機外的受控副本；與原機同碟的檔案不能獨自承擔災難復原。

歷史 SQL 範例不是恢復流程；**不要直接還原至正式或既有 DB**。plain SQL 與 custom-format dump 要選相符的還原工具，啟用遇錯即停並保存 exit status；失敗的半成品不可繼續使用。資料、角色、extension 或圖片未完整覆蓋時，先列缺項，不得宣稱成功。

### 10.3 隔離還原演練順序與停止條件

以下均為待批准、待執行步驟，沒有預設可直接複製執行的 restore 指令：

1. **核准與識別**：填演練單（backup-set ID、目的、操作者、目標主機／空白 DB、可操作範圍、清理方式、RPO/RTO 目標）。優先用合成資料跑流程；正式副本只在明確批准、受限環境使用，不能上傳公開服務。
2. **證明隔離後才啟動**：使用獨立 Compose project、獨立空白 volume／DB、隔離網路與無衝突的 loopback port；禁止正式 volume、共享名稱、正式主機 bind mount、正式 DNS／DB URL。只改 project name 並不足夠，原 scaffold 的 `80`／`5433` port 不會自動隔離。保留經遮罩的目標清單，雙人核對；任何指向正式來源或非空目標都停止。
3. **驗備份與啟動順序**：比對 checksum、dump 格式／版本、DB 與原圖恢復點及所需可用容量。先只準備隔離 DB／檔案目標，應用維持停止、切斷外部通知／會計／付款等副作用。不得用 default backend command 偷跑 migration；明確配置並審查不自動 migrate 的演練啟動方式，未做到就停。
4. **授權操作者還原**：依備份格式還原至新的空白目標，遇錯即停；恢復檔案至隔離位置，不覆寫原始備份或正式檔案。記錄開始／結束時間、工具版本、遮罩後輸出／exit status。任何 hash 不合、錯誤、缺檔或版本不相容都保留失敗證據，不接續開站。
5. **靜態對帳**：核 migration 狀態、表／關鍵列數、tenant 所屬、PK/FK、角色／權限、訂單→付款→批號分攤／OUT movement 關係及商品／批號餘額。對原圖逐一比清單/hash，抽驗可開啟與 DB 關聯；未實作或無來源時記 blocked，不以空清單通過。既有歷史庫存落差需原樣標記，不自行改量或補造紀錄。
6. **受控應用驗收**：先啟動備份對應的已知良好版本；若需 migration，以另一個可丟棄副本單獨測試並記錄前後差異。驗 `/`、`/pos/`、API 登入／角色／租戶隔離、只讀查詢及 audit。nginx `/health` 的 `ok` 只證明 edge 存活，不能證明 DB 就緒；API `/health` 也不能代替實際 DB 查詢。合成交易才可測結帳／重試／退款登記，禁止對外實際扣款。
7. **復原一致性**：對備份點前已知 command 查原結果／payloadHash；還原點之後的 pending/unknown 或衝突不得當成「沒成交」重開新單。回復舊 DB 可能失去已成交 command、付款與庫存異動，必須停止自動重送，由負責人對帳所有收銀端與外部付款紀錄後才決定補償。不得刪 command 結果解除卡單。
8. **結案與清理**：量測事故判定→可安全恢復營業的總時間及各階段耗時作為 RTO 證據；以最後可一致恢復交易時間量測資料損失窗口，與 RPO 比較。保留遮罩後證據與失敗項，核准人簽核。清理只限演練自己建立的資源；保留期未到或刪除需另核准時，不自行刪除。演練通過仍不授權正式切換。

### 10.4 Migration 與正式回退決策閘門

- 任何 `make prod`、Compose backend 啟動或 `make migrate` 之前，先確認實際目標、停寫安排、可驗備份集、release/image digest、migration 清單與上版相容性；正常 Compose 依賴會先執行獨立的 migrate／runtime-grants 工作；backend 映像本身只啟動 API。避免兩個 migration 執行者同時跑。
- 只有「未跑 migration」或「已證明新 schema／資料與舊 API、兩個 SPA 均相容」才可選 §5.1。`additive` 名稱本身不是相容證據；ADR-018 的 checkout command 合約需要 backend/POS 配套，不可只降一端。
- 不相容 schema、部分 migration、資料轉換或備份後仍有成交時，停止寫入並保存現況，交負責人選 forward-fix、經審查的反向 migration 或批准的整組還原。Prisma `migrate deploy` 不提供自動 down migration；不得以 reset、改 `_prisma_migrations` 或手改資料來假裝回退成功。
- 整組還原會丟失恢復點後的資料；只有確定損失範圍、原圖一致性、command／付款對帳與補償方案且取得明確批准，才可走 §5.2。先在隔離環境證明相同版本組合可恢復；回復營業由藥局負責人決定。

### 10.5 重開機、斷線與真實硬體驗收

下列每項都要在經批准的店內設備／測試主機上記錄 pass/fail/blocked/not-run，包含設備型號、OS、瀏覽器版本、韌體／驅動、連線方式、測試人與時間。本次全部 **not-run**。

| 場景 | 最低驗收與證據 |
| --- | --- |
| 主機正常重開機 | 有停寫與未決交易盤點後，驗 OS／Docker 自啟、服務啟動次序、volume 不變、路由／實際 DB 查詢與登入可用。裸開發 Compose 無 restart policy；受保護套件的長駐容器設為 unless-stopped，仍不能推定 macOS、Docker 引擎或被刻意停止的服務會自啟。保存 reboot 前後服務與資料對帳；RTO 由量測得出。 |
| 程序中止／斷電 | 只在批准的隔離主機與合成交易測試中斷／UPS 情境；分別覆蓋送出前、提交後回應遺失、主機恢復。查同一 command 原結果，不重複 order/payment/庫存異動。既有 HTTP restart 測試不等於真斷電、磁碟損壞或 UPS 驗收。 |
| 網際網路斷線與店內 LAN／API 中斷 | 分開測外網斷線而 LAN 可用、LAN 中斷、API/DB 不可用。店內主機仍可用不代表離線收銀已完成。ADR-008 的 offline queue 是設計歷史；現有 status/sync 介面存在，但結帳流程未接 `enqueueCheckout`，不得承諾可離線收 50 筆。斷線不得顯示成功；pending/unknown/conflict 保持凍結，恢復後按原 identity 查證。 |
| 實體掃碼器 | 真實 SKU／核准條碼樣本、前導零、連續掃描、中文輸入法、輸入焦點、Enter／Tab 設定、延遲／重複掃描與切單中斷。模糊／多筆／查無不得自動加品；確認畫面數量／庫存與實际 HTTP。合成鍵盤事件或 browser E2E 不證明掃碼器相容，也不保證完整廠商條碼目錄。 |
| 印表機與列印 | 記實際印表機／紙寬／USB或網路方式；驗中文、金額／折扣、長品名、切紙、取消、缺紙、斷線／重連與補印標示。WebUSB 依瀏覽器、secure context 與使用者授權而異；LAN HTTP 不等於 localhost，無 HTTPS 時不可假定可用。`window.print()` fallback 需獨立實機驗紙張／對話框；產生 ESC/POS buffer 或 PDF 不能當作已列印。 |

### 10.6 驗收證據清單與目前結論

演練包至少包含：核准／責任人與目標識別、來源 commit/tree/image digest、backup-set manifest、DB／原圖一致性及 checksum、遮罩後設定與隔離證明、操作時間／exit status、migration 前後狀態、資料對帳報告、API／UI 結果、重開機／硬體結果、RPO/RTO 目標與實測、未決交易處置、失敗／未跑項、獨立覆核及恢復營業簽核。原圖與交易樣本若含個資只在批准的受限位置保存；公開 issue/PR 僅放去識別摘要。

本次結論：只完成文件與靜態來源核對，沒有建立 DB、執行 restore、操作設備或測量 RPO/RTO。`../../ROADMAP.md`、既有 verification 文件與 ADR 的歷史測試紀錄維持原意；本節不完成 G0–G7，也不解除 #37 的正式部署閘門。


<a id="mac-mini-rc2-gates"></a>
## 11. RC.2 Mac mini：證據與下一次實機演練

**證據讀法：實作 ≠ 合成驗收 ≠ 指定硬體同版實測 ≠ 正式營運。** 以下查核點是 `535e64b` 的文件基線，不把不同 SHA 的結果相加，也不宣告新成品驗收。

| 已有來源／證據 | 已證明 | 未證明 |
| --- | --- | --- |
| [#271](https://github.com/skydreamer0/startup/pull/271)、[#274](https://github.com/skydreamer0/startup/pull/274) | 首店初始化、同一恢復點的 PostgreSQL 與 READY 原圖、缺圖不得放行；固定舊版來源套件有 Linux 託管環境冷啟動證據。 | 最終 Mac mini 的 Compose、定時異機備份、完整還原後開店。 |
| [#278](https://github.com/skydreamer0/startup/pull/278)、[Vision 覆核流程](../../../../scripts/ocr-evaluation/vision/README.md) | 本機合成資料測過受限收銀員；套件收錄 Mac Vision revision 3 原始碼／wrapper。由操作人員匯入對應 READY 原圖的候選、覆核，再另存草稿。 | 登入不等於政策核准。Vision 是 macOS 原生伴隨工具，非 Linux 容器服務、瀏覽器內建或常駐 OCR 佇列；沒有自動驗收、寫庫存或過帳。 |
| [#280](https://github.com/skydreamer0/startup/pull/280)、[#284](https://github.com/skydreamer0/startup/pull/284) | Mac AppKit 曾實機顯示表單；安裝、停機建首庫位與啟停另有 Linux 合成 smoke；Windows 試用啟動器有原生測試。 | 不能把 Mac 畫面與 Linux 結果拼成 Mac Compose 實測。WSL2/WinForms/MSI 保留為備用研究，不擋主線；Windows 瀏覽器仍須驗。 |
| RC.2 `c9d9381` 本機試用與封包紀錄 | Apple Silicon 的 Finder 試用入口與同機瀏覽器、合成 PostgreSQL 有該版本紀錄；舊驗收與 RC.1 成品保留。 | 非現場安裝程式、非 Mac mini Compose／LAN 驗收，不證明下一個 SHA 或任何實體 iPad、列印設備通過。 |

**下一次演練順序（全部使用合成資料）：** 先在獨立、獲准的 Apple Silicon 測試環境完成 H1、H2；在另行審查並授權的隔離 LAN 配置才可跑 H3–H5；H6 的還原與 H7 的故障操作均不得碰日用主機或門市。每一列記錄 PASS、FAIL 或 NOT_RUN 與未跑理由。以下為待取得的**同一候選**證據，不是本次已執行的測試。

| 閘門 | 要做的實驗／放行證據 |
| --- | --- |
| H1｜安裝與圖形生命週期 | 固定 source SHA、來源封包 SHA-256、macOS/架構、Docker Engine/Compose、平台及每個實際 image digest。驗證各層為原生 arm64（若有轉譯另記）；由一般操作人員使用圖形入口完成全新安裝、唯讀首帳、首庫位、主管與收銀員，狀態／停止／恢復同一 witness；錯誤金鑰、舊卷、失敗半成品不得被領用。安裝、啟停、更新、備份／還原的圖形操作分別登記；現有入口沒有自動更新或完整圖形化還原。 |
| H2｜健康與資料邊界 | 分別記錄 nginx 存活、Backend **容器內** `/ready`、受限權限的 DB 實查、Admin/POS 真實登入及否決越權。裸 [docker-compose.yml](../../docker-compose.yml) 含開發密碼、HTTP 80 與 DB 5433；[guarded overlay](../../compose.rc1.yaml) 不發布 DB、限制 runtime、持久化原圖且入口只綁 `127.0.0.1:18770`。正常 migration/grants 不可用來啟動 Recovery Hold。 |
| H3｜門市 HTTPS／LAN | 先有核定且獨立於 loopback 試用的安全配置與隔離網段；驗店內 DNS、憑證鏈／信任／有效期及更新、允許的 Origin、受授權網段與拒絕非預期來源。只有預定 HTTPS 入口可達，DB／Backend／Docker socket／原圖檔不可由終端或外網直接存取；原圖只能經具權限的應用讀取。未核准配置、未達該門檻時停在 H2，不向門市開放。 |
| H4｜多終端、多使用者及設備 | 從 Windows 瀏覽器、Mac 瀏覽器和實體 iPad Safari 經同一核准 origin 驗 Admin 與 POS。兩個獨立收銀員同售最後可售批次、購物與退款重試，核對訂單、款項、庫存與稽核，不超賣、不重複；權限撤銷及跨店查詢應拒絕。記錄裝置、帳戶角色、焦點／輸入法、旋轉、掃碼與票據／標籤實物；瀏覽器模擬、PDF 或列印預覽不可當設備驗收。選用周邊橋接的限制依 [設備清單](../../scripts/recovery/TRIAL-DEVICES.md)，非通用終端安裝要求。 |
| H5｜OCR 與低規終端 | 比較同一合成收貨／POS 負載有無主機 Vision 作業時的 CPU、峰值 RAM、POS P95、終端操作時間及錯誤；記錄硬體與並行數，不自訂合格數字。檢查原圖 hash、revision、權限拒絕、候選衝突、手動 Save、取消／遲到結果及資料清理；未有自動工作引擎的案例標不適用／未驗，不得開放自動帶入。 |
| H6｜更新、備份與回退 | 先停寫、盤點全部終端未決命令、取得同一恢復點的 DB＋原圖、私密金鑰／witness 與離機加密副本；將舊版與候選隔離，依 §10 在空白目標比對 hash、登入及原命令回讀、帳與庫存。實測更新中斷、舊版相容、保留新發生的交易與撤權，記錄停業時間／可恢復點。缺檔、證據不合或結果不明一律維持 Hold；禁止原地覆寫／自動解除。 |
| H7｜主機及網路故障、開機 | 分開測 GUI 關閉、主機登入／登出、無人登入、重啟、隔離主機斷電、服務崩潰、外網斷線與 LAN 斷線；記錄 Docker 引擎起來的條件、服務順序、人工停止是否被保留、volume 身分、原 command 回讀及帳務。容器 `unless-stopped` 不等於 macOS 開機可用；不能用一次重開 App、模擬封包或自動啟動設定取代結果。 |
| H8｜門市核准 | 維運人員保存去識別證據、獨立複核與既定 RPO/RTO；藥師或店員實際試用，負責人另行批准啟用與故障後恢復營業。沒有證據不得標為通過；不因本次文件更動自動啟用服務、碰真實資料或改動任何網路設定。 |

同一份驗收收據應記錄完整 commit、archive/image digest、macOS/Engine/Compose、終端 OS/瀏覽器及設備型號、合成租戶與測試時段、步驟、預期/實際結果、遮罩後證據、清理與回退結果。不得把帳密、原圖、病人資料或正式交易放進 PR。分別標註容器／主機原生／真機／正式場域；#37 追蹤狀態，本表只定義證據。

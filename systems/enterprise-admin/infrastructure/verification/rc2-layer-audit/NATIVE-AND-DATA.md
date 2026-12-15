# 藥局 RC.2｜Mac mini、資料庫、備份與可逆更新稽核

基準：正式服務 19fe60d2beeb1b207d724bd47b7890a9b2cb550b；隔離試用／主線 94097d956d6e5f65b9fd6363485bc3ed96f0f56b；本輪工具、文件候選 7dd8b73c8199ccad4cee32ac52e9baeef5624e76（tree 54fd01af6c90f7fa1178996c6da278a887fa07d2）。RC2-16（GEO-43）獨立稽核。以下來源路徑皆相對於 systems/enterprise-admin/。沒有修改執行檔、資料結構或正式設定。

## 1. 執行與資料權責

~~~text
Finder Swift 管理 App
  → 私有 Python 管理器 / operator.lock
     ├→ 同一狀態目錄的 PostgreSQL 15（無 TCP，私有 Unix socket）
     ├→ supervisor + 單一行程世代 guard
     └→ Node 22 同源 loopback /api/v1/admin + /（後台） + /pos/（收銀）
          → 受限 pharmacy_runtime
          → 同一 Prisma 交易綁 tenant / store / actor
          → 命令識別／交易結果 + 原單與支付／庫存／日結
  停機後：程式套件與資料分開 → DB ＋原件冷備 → 封印回執 → 新位置的復原持有副本
~~~

| 層 | 現況及來源 | 判定／依據 |
|---|---|---|
| 原生啟停 | scripts/recovery/TrialLauncher.swift；scripts/recovery/native-host.py:153–209,292–309。管理器核原安裝、綁定回執、API 就緒與 PG 身分後使用本機。native-serve.mjs:11–21,46–56 僅聽 loopback、使用同一個 HTTP 伺服器與封包。 | **隔離通過。** 確切新／舊封包在獨立 19887 可啟停、LAN_OFF、真 API 就緒，不以另外一個埠的 HTTP 200 代算。19fe60d 的 18771 / 94097d9 的 19773 未異動。 |
| 登入自啟／異常 | native-host.py:168–188,198–211,246–282,377–388,603–646。手動啟動最多一個自復額度；核私有世代後才嘗試；人工停止優先。真登入狀態只認該安裝的使用者級工作，不是 macOS 開機服務。 | **現況查核，整機待驗。** 隔離 CLI 停機與再啟已驗，沒有執行整機重啟、遙控重置、故障注入到現役或登入自啟。未知控制器／清理失敗不硬開。 |
| PostgreSQL 與資料路徑 | native-host.py:65–121 私有目錄、local SCRAM、host reject、無 TCP，針對新合成庫才使用擁有者跑 Prisma migrations；日常 Node 不用 owner。backend/src/platform/access/runtime-role.ts 啟動要求資料庫執行角色沒有管理能力、表所有權或不該有的改寫權；不讀既有正式金鑰。 | **隔離通過。** 來回用同一個隔離 PG 身分與 37 項完成 migration；不冒稱 19fe60d 的資料已搬遷或同機明文權限能抵禦同一 OS 帳號。 |
| 權限、模型與交易 | backend/src/lib/prisma.ts:77–121、backend/src/platform/access/database-settings.ts:5–7 為每次交易綁定範圍；Prisma schema 與 DB 角色是雙層保護。backend/src/platform/commands/unit-of-work.ts:64–121、modules/pos/checkout-command.service.ts:68 起，先取得命令識別後再寫原單、支付及庫存分攤。退費與實體退貨分開；application/refund/refund.service.ts:99 起及 modules/daily-settlements/store-day-ledger.ts:45–69 各管原單退款及日帳指紋／關班。 | **隔離代表功能通過。** 相同命令重送只回原單，版本前後重啟後均可正常查。這並非全資料列政策或每種週邊的整套證明。舊格式的權限、寫入門檻不能依畫面或 HTTP 200 推定。 |

## 2. 版本、資料遷移與回退

1. **先判斷是哪一類更新。** native-host.py:663–698 校驗明確操作、舊／新封包 manifest、同一可辨識 PG、Node/PG 工具指紋及全部後端或 SQL 條目位元。須正常停機、沒啟用該安裝登入項、完成冷備及驗證持有副本，才原子改程式指標。backup、程式版本和 DB schema 都有獨立識別。:12–22 寫入後再做父目錄同步，不確定時報 STATE_SYNC_UNCONFIRMED，應先查回，不盲重試。
2. **同相容程式切換 PASS（非 schema 遷移）。** 94097d9／7dd8b73 的 382 個受保護程式檔與工具 manifest 相同。00:55:58–00:56:35 獨立合成 19887：錯誤的新 manifest 先被拒並核三個狀態雜湊不變，再用相同 guard 成功 94097d9 → 7dd8b73 → 94097d9。舊新版各合法售 40，舊程式讀到兩張原單、80 元、庫存 6（初始 10），PG 身分及 37 migrations 不變，所有班已關、未決／付款無單／帳本差異為零；兩份原生冷備的還原持有副本留下。這只證明合法同 schema 程式回退可保留交易。
3. **現役 19fe60d 到 94097d9 不適用。** 只讀封裝 31→37 項，兩個工具相同但資料結構有差異，後端/SQL 新增 89 項（含 6 migrations）並改 128 項。這六項涵蓋銷售成本證據、庫存保留、限定範圍工作、庫位過帳、包裝換算證據版本與庫存移轉成本。不能直接用同庫相容切換器。不要在現役試跑、也不能用舊快照套回把新版交易抹掉。先以合成舊 schema／權限／原件的隔離副本演練可追蹤的升版與新舊讀回；第一個正式資料步驟仍須另准。
4. **npm lock 改動不是相容例外。** RC2-14 的 94097d9 → 8ebb8d85 只改 backend/package-lock.json 保護位元，實測拒絕 REVIEW_DB_AND_POLICY_CHANGE；不要忽略 lock 或替換受保護程式以通過。7dd8b73 更動的是測具與文件、不是那份 lock，不能用其相容證據放行 8ebb8d85。
5. **備份版本提示缺口。** 切回 94097d9 後，最新 receipt 仍屬於回退前的 7dd8b73；本輪合成目錄查到兩者不同，00:59 實際在舊程式停機狀態執行還原驗證，得到 BACKUP_WRONG_INSTALL；沒有復原或改寫舊指標。native-host.py:421–431 正確要求 source／install／system 相同，不能為了讓畫面綠去放寬。保留舊回執，在已回退日用程式建立新冷備後，健康檢查恢復 TREE_VERIFIED；兩單及原件皆可查回。操作手冊最小補強：跨相容版本切換回退後，尤其新交易寫入後，先在返回的程式核對再建立一份目前程式版本的新冷備，舊回執仍保留；畫面分「最新冷備所屬版本／當前程式可用冷備」。不把這個狀態當備份毀損。

## 3. 備份、還原與營運限制

- native-host.py:389–451 受限於正常停機，HMAC 封存相同時間 DB 與原件；拒不安全權限、連結及不相符封包。驗證結果是隔離持有副本（RECOVERY-HOLD，沒有執行中的服務或登入資料），不能直接拿來開店。冷備驗完整性與可取回，不自動代表加密、離機、PITR 或 D08。
- native_dashboard.py:355–357 無受信任 D08 發行者；:394–413 校驗授權來源、範圍、PG 世代；:517–532 結果離線或過期時保持未知。營運計畫中 RPO 5 分鐘、RTO 60 分鐘、保留 30 天是草案目標。未核准轉移金鑰、跨機或真實資料，不能據同機演練標達標。
- **00:59 同機隔離邏輯還原 PASS。** 來回切換後的兩單、80 元、兩班、4 件出庫、庫存 6 與 37 migrations 留在同一 PG 身分，另新增 1 個合成空白原件。新冷備有 1,642 檔／1,670 條目，原封包與持有副本雜湊吻合，不從持有副本啟動；第三份獨立副本用私有 socket、唯讀 PG 查回全部上述數值，並依資料庫對應核原件雜湊。用復原副本的原受限角色只讀查權限：無管理權、角色會員資格或 schema CREATE，退款與稽核不可改寫，migrations 不可增刪改、29 張表強制資料列權限。這些是隔離租戶內的證據，不冒稱各門市的全部權限都已實機驗證。
- 維護前逐台核對待定、重複付款、日結、退貨與未關班，保存程式 ID、封包 SHA、資料比對及來源回讀。切換前只有「可讀回」不等於無人繼續寫；服務停妥、對帳與人工授權分開。故障時保留所有證據，只對本機試用副本採可逆操作。

## 4. 資源、日誌、診斷

- native_dashboard.py:500–532 讀容量、水位、Node/PG 版本與有期限的程式／備份狀態，不將舊 READY 或欠回執當證明；不是 CPU/RSS／磁碟 I/O 的時序監控，也不證明尖峰、設備或真門市。
- native-host.py:87 PG 僅寫私有 pg.log；:191–206,306 丟棄背景 supervisor、guard、Node 的 stdout/stderr，以避免無控匯出；:753–757 只回傳 allowlisted code，沒有敏感內容或隨意路徑。優點是對外保守，缺口是有些 START_UNCONFIRMED／COMMAND_FAILED 無法區別 PG 起不來、Node 自身錯誤或資源不足；未看到此入口管理結構化歷史錯誤或內建日誌輪替，不推論整台機器無日誌。
- **短觀測，非效能門檻：** 本輪備份試用約 00:59:50–52，在隔離服務靜置期間採三點，Node 約 226 MB RSS、PG 封包主行程約 15.7 MB RSS（不含 PG workers、快取或同機其他任務），此三點 CPU 0–0.4%；負載指標開始約 5.64、資料卷約 97.63 GB 可用，測試私有 pg.log 約 6 KB、僅擁有者可讀寫。測量不承諾峰值、完整營業耗用、儲存回收或容量上限。
- 建議設資料最小化的同一安裝狀態紀錄（UTC 時間加 GUI 臺灣時間、階段、退出類型、可關聯的短識別、程式／備份 SHA），加容量與保存期限、適量採樣，不記 JWT、密鑰、客戶、完整 SQL 或付款明細。以隔離錯誤測試驗否決不漏值、日誌量受限，保留復原所需收據。不透過調高資源門檻強跑長測。
- 8h 依 George 最新指示暫停。00:47:47 合成負載開始，00:55:00 自己安全停止，8 時段／32 筆未滿 8h，不重開。兩段因資源護欄而未開的早期短測、後來 126 秒 12 筆短測成功、及後續使用者停止均分開列。整機重啟、真正 iPad／掃碼槍／收據印表機、異機還原、LAN 通行仍待相應設備及授權，不影響已做的隔離驗收。

## 5. 證據定位與建議

- QA RC2-16 B：compatible-switch-result.json、switch-checks/daily.ndjson、postrollback-pointer.json、backup-restore-role-result.json；皆用私有合成資料。
- QA RC2-15 B：build-result.json、update-guard-review.json、smoke-admitted.summary.json、postpone-verified.json。
- 建議先保留正常工作的 19fe60d 和 94097d9，不為此輪工具及文件變更再出日用版。先補跨 schema 的保守維護規格與小型可觀察性，待明確核准才進真正資料和硬體驗收。未使用 Workboard，未增加費用，未更改正式設定。

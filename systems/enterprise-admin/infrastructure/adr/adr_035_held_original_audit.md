# ADR-035 核對 Recovery Hold 複本內的收貨原圖

2026-12-12 提案，限隔離候選。追蹤 [#194](https://github.com/skydreamer0/startup/issues/194) AR-14-AC04、[#201](https://github.com/skydreamer0/startup/issues/201) 及 [#37](https://github.com/skydreamer0/startup/issues/37)。

## 背景

[#267](https://github.com/skydreamer0/startup/pull/267) 的私有檔名來自租戶、門店和原圖版本。相同內容可以分屬不同門店或歷史版本。[#270](https://github.com/skydreamer0/startup/pull/270)、[#272](https://github.com/skydreamer0/startup/pull/272) 依擁有者和指定草稿版次授權。上傳可能留有 `STAGED` 資料或 `.stage-*` 暫存檔。[#271](https://github.com/skydreamer0/startup/pull/271) 用同一個資料庫快照製作備份，只複製 READY 原圖。只看備份檔案清單或某一個帳號可看的原圖，無法確認全庫是否有引用。

## 決策

沿用[既有備份、獨立驗證與受控還原](../../scripts/recovery/README.md#held-original-audit)。獲授權的保管人明確選用 `--issue-original-audit` 時，成功還原並核對 READY 後才產生對版回條。預設備份、還原及舊版清單格式保持原樣。回條綁定來源 SHA、獨立保存的清單 SHA-256、遷移版本、資料庫名稱、Recovery Hold 代次、還原目錄的裝置／inode／建立時間，以及全庫原圖中繼資料。它僅供比對，授權仍依既有維護權限與保管流程。無法產生時回傳 `null`，禁止推論資料完整。

- [清冊](../../scripts/recovery/original-inventory.mjs) 僅使用已隔離的私有 Unix socket 與完整可見的維護身分。每次查詢都在唯讀交易內執行。若 RLS 會過濾資料，`row_security=off` 令查詢失敗。查全部租戶、歷史版本、READY 與 STAGED，核對原始店別、草稿擁有者、不可變版次與狀態。出現其他登入身分、其他使用中連線或不同代次都停止。
- 如有 [#307](https://github.com/skydreamer0/startup/pull/307) 的資料表，同步核對工作與 READY PNG 的租戶、門店、擁有者、版本 ID 及來源摘要。檢查不讀辨識原文、不啟動引擎，也不改變 [#275](https://github.com/skydreamer0/startup/pull/275) 與 [#277](https://github.com/skydreamer0/startup/pull/277) 的人工覆核與草稿流程。
- [檔案核對](../../scripts/recovery/audit-originals.mjs) 前後比對清冊、目錄及檔案狀態。只有符合 READY 的私有一般檔才開啟，比對大小及 SHA-256。遇連結、多重硬連結、特殊檔、非私有檔或不明項目，只記異常。備份原本未帶 STAGED 檔時不算遺失，若出現則留待核對。未完成寫入可能保留的暫存檔另計。
- `unreferencedInCopy` 僅計此複本中符合命名、私有權屬與大小限制，且清冊所有版本皆無引用的一般檔。無從證明檔案內容、真正歸屬、保留期限或其他備份的引用。它和所有其他結果都不許刪除、自動修復、發布、核准、過帳、重送或解除 Hold。

## 可核對範圍

每次最多 10,000 筆原圖、20,000 個目錄項目及 512 MiB READY 內容。單檔沿用 8 MiB，逐檔用 64 KiB 緩衝區。查詢鎖等待 1 秒、執行上限 10 秒。超限、來源或範圍不符、清冊無效或偵測到變動，都只回報 `INCOMPLETE`。摘要只含分類計數及至多 20 個本次複本的識別標記。獲授權的保管人可在本機對已知檔名計算 `SHA256(UTF8(JSON.stringify(["audit.label.v1", originalAuditSha256, name])))` 的前 24 個小寫十六進位字元比對。輸出不含檔名、路徑、租戶、原圖雜湊或辨識內容。

沿用[原圖生命週期](../../backend/src/platform/storage/receipt-original-lifecycle.md)的本機 POSIX、可信祖先目錄及受控帳號假設。須先停止所有寫入，前後核對無法防止同一身分的惡意替換。既有回條缺失時保持未知。此工具僅涵蓋指定還原目錄，來源主機上未入備份的檔案、舊複本重新認證、保存期限及清理政策、實機復原與正式門市資料仍在範圍外。D06、G3、G6、G7 和母票均保持開放。

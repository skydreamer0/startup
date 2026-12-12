# AR-02 共用 HTTP 契約與驗收範圍

沿用 #182 已關閉的基線。#311 提供庫存工作台，#316 接續既有格式。後續的跨版與整合差額追蹤於 #37。下列數目是靜態路由盤點。計算單位為一次掛載的 HTTP 方法與完整路徑，排除自動 HEAD 及中介層。這些數目不能代替動態權限、資料隔離、命令恢復與終端驗收。

| 來源 | 方法數 | 呼叫端及條件 |
|---|---:|---|
| #311 → #316 | 151 | 主路由、登入、讀寫、錯誤、舊收據與包裝交易。保留既有 v1 格式 |
| #305 → #314 | 2 | Admin 只讀效期與補貨試算。停用時不載入設定 |
| #306 | 1 | 同一方法回傳毛利 JSON 或當頁 Excel。匯出須使用同一頁指紋 |
| #307 → #313 | 4 | Admin 原圖工作狀態、排程、取消、人工查閱。排程與取消結果不明先查詢 |
| #308 → #309／#310 | 7 | Admin 保留異動、原鍵查回及帳量比對。清單與單筆詳情供兩端查閱。交付與原交付查回僅供 POS |
| 完整合驗來源 | 165 | 98 GET、51 POST、3 PATCH、8 PUT、5 DELETE |

## 來源與檢查

1. 共用解碼、命令及查詢規格放在 `packages/contracts/src/`。後端受建置目錄限制而使用產生檔，直接修改產生檔會造成檢查失敗。功能分支僅攜帶自身的來源、產物及路由權限表。
2. 從儲存庫根目錄執行 `node scripts/architecture/generate-command-contract.mjs --check`。對已裝入的效期、補貨、毛利及收貨辨識執行 `node scripts/architecture/generate-reader-openapi.mjs --check`。此產生器可在單一功能工作樹根目錄以 #316 上的同一檔案絕對路徑執行。保留契約另沿用 #308 的 `backend/scripts/reservations-openapi.ts`。不得從整合版覆寫個別功能分支。
3. `node scripts/architecture/check-v1-compatibility.mjs` 會檢查既有基線及已裝入的功能。合驗需加 `--all-features`，強制五份來源及文件都存在。新增的 14 個方法及元件分別固定於 `feature-compatibility.json`，產生器不重寫這份基線。改版須逐項審查。
4. `node scripts/architecture/contract-routes.mjs --json` 會按實際掛載順序比對方法、路徑、授權、方案及驗證中介層。角色與資源擁有者仍需在後端存取資料時重新判定。
5. `node scripts/architecture/generate-http-clients.mjs --check` 與 `node scripts/architecture/client-bindings.mjs --check` 分別核對兩端的傳輸方法及入口可達的呼叫位置。僅更新編譯產物不足以證明已接線。網路層回傳 unknown，使用端驗證版本、識別、金額及敏感欄位。結果未明不得自動產生新命令。
6. 同一組合的實測須另記 Git commit、tree、各來源 head、衝突處置、DB 遷移序列及執行收據。只允許隔離的合成資料。舊版寫入端不得和新版共用正式庫。既有歷史證據另存。

`checkout_commands.package_proof_version` 只要求升級後的新包裝交易具備版本與逐行證據。舊版客戶端透過新後端查回既有結果，歷史缺欄保持未知。舊後端的 INSERT 即使意圖重送也可能先觸發新版資料庫檢查。切換前須停止舊寫入者，須另外取得授權。

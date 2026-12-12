# ADR-036 — 在庫存工作台比較本次目標與可售量

隔離候選，接續 [#192](https://github.com/skydreamer0/startup/issues/192)、[#196](https://github.com/skydreamer0/startup/issues/196) 與 [#199](https://github.com/skydreamer0/startup/issues/199)。範圍及未驗項目回到 [#37](https://github.com/skydreamer0/startup/issues/37) 追蹤。

## 決策與限制

[#297](https://github.com/skydreamer0/startup/pull/297) 提供門市快照，[#298](https://github.com/skydreamer0/startup/pull/298) 提供工作台。當前門市門檻與「待補貨」筆數尚未核定，兩者維持 `null`，不從商品主檔推定。使用者先在工作台選商品，再於明細開啟「補貨試算」，手動輸入本次目標可售量。每次開啟都從空白開始。

工作台沿用 [#305](https://github.com/skydreamer0/startup/pull/305) 與 [ADR-033](adr_033_inventory_extension_slot.md) 的第一方唯讀插槽。只把同頁同店已選商品的必要欄位、單位及查詢時間交給元件。試算只比較本次目標與查詢當時的可售量，並列出保留、隔離、封鎖與效期以供人工核對。效期可以和其他狀態重疊。

- 目標必須是以庫存單位表示的非負安全整數，限 1 到 16 位半形數字。可售缺口為 `max(0, 目標可售量 − 快照可售量)`。例如帳面 100 顆，可售 50 顆，保留 30 顆，隔離 20 顆，近效期 100 顆，輸入 60 顆時只顯示缺口 10 顆。
- 已確認可售為零時能試算。未確認、缺單位、帳差、未知原因、狀態矛盾或數量不完整時停止試算，保留原明細供核對。畫面顯示台北查詢時間。每次試算會重驗權限與模組設定，庫存數字仍取自該次清單查詢。
- 依 #297 的互斥範圍分別檢查可售與保留、可售與隔離及封鎖、可售與已到期、已到期與近效期。各組合計都不可高於帳面。只在帳面仍有未到期數量時應有最近未來效期。採逐項扣除上界以免整數溢位，只拒絕矛盾資料，不推算可售量或重判批次效期。
- 不自行換算單位、重算庫存、推估銷售、決定採購量或授予下單權限。無訂單、採購、會計、庫存寫入或額外帳本。輸入與結果只在目前元件記憶體中，皆不寫入網址、瀏覽器儲存區或 API。

## 啟停與失敗處理

`PHARMACY_REPLENISHMENT_PREVIEW` 預設未設定，和 `PHARMACY_EXPIRY_ASSISTANT` 獨立。以下是合成門市範例。設定不能夾帶目標、門檻、程式或其他欄位。

```json
{"storeId":"synthetic-store","enabled":true,"configVersion":1,"config":{}}
```

使用既有註冊表、`inventory.workbench` 插槽、`read:products`、本店範圍及第一代版本契約，無訂閱或資料遷移。開啟與每次試算均以不帶參數的 [GET](../api/api_spec.md#指定商品的補貨試算) 取得不快取的描述。未安裝、停用或不同店設定回傳空設定值 `null`。錯版、額外欄位、權限失敗、五秒逾時或無效回應不顯示舊試算。收到店別不一致或授權錯誤時，主畫面還會重查存取權。

切換商品、查詢、工作階段或快照即卸載試算。收合、頁面隱藏、離線、重新輸入及重驗期間均移除舊結果。取消尚未完成的舊請求，遲到回應不可恢復舊數字。Esc 先收合試算，再從商品明細回原入口。使用效期助理篩選時，即使商品明細仍開著，焦點也留在「狀態」。

移除設定或設為 `enabled: false`，依授權程序讓應用程式重新讀取環境後，後續開啟或試算即停止。現有程序不接收遠端設定推送。畫面保持可見且沒有操作或重新整理時，不保證即時得知另一台終端的停用、撤權或庫存異動。這部分與實機操作、正式補貨政策另驗。

## 驗證

執行 `backend/src/__tests__/expiry-extension.test.ts` 與 `admin-ui/src/pages/Inventory/InventoryWorkbench.test.tsx`，另以鎖定相依、既有 Prisma client 及同版 Admin 建置，在沒有 `.env`、資料庫網址或兩個模組環境變數的隔離工作樹，從 `backend/` 執行下列命令。兩個證據目錄均須為尚未建立的專用路徑。

```sh
node --import tsx scripts/expiry-assistant-native.mjs "$PG15_BIN" "$CHROME" "$NEW_EXPIRY_DIR"
node --import tsx scripts/expiry-assistant-native.mjs "$PG15_BIN" "$CHROME" "$NEW_TRIAL_DIR" --with-replenishment
```

測具使用各自新建的私有 PostgreSQL、受限執行角色、合成九品項與臨時 Chrome 設定。核對原工作台、兩模組獨立啟停、混合庫存、未知與零、身分、焦點、觸控、縮放和前後資料，另驗停用與設定損壞時合成結帳可正常進行。測後移除程序與資料。此驗證不涵蓋正式門市、iPad、4070、Safari 或跨終端即時更新。

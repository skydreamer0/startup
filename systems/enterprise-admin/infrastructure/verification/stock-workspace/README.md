# 庫存過帳工作區讀取驗證

這是 [#37](https://github.com/skydreamer0/startup/issues/37) 下的 [#182](https://github.com/skydreamer0/startup/issues/182) 契約增量，支援 #183、#187、#189、#191。只負責 [GET 工作區](../../api/api_spec.md#庫存過帳工作區讀取)。既有寫入、讀取整體風險的工作台、流水重播、權限設定、資料表及服務啟停皆不變。

## 相容範圍

原始版本為 `535e64b2703ff50d46bb77bc79241201bcb41ab6`。既有 [解碼器副本](../../../packages/contracts/test/fixtures/stock-workspace-535e64b.ts) 只在驗證時使用，後端測試核對原始 SHA-256。新讀者可接舊資料，舊讀者可接新格式。正式收貨與草稿入口使用同一讀者。保留選批依賴餘額 ID、身分、位置、數量、狀態與原始 UTC 效期，這些欄位均保留。頁面只顯示授權可讀的成本與過帳資料。

現有 `stock-posting-native`、`wave2-business-flow.native` 和 `store-trial-journey-fixture` 使用的餘額、已交與已退數量、處置及四位小數成本仍可讀。下方合成流程另驗真實收貨、銷售與退回。這不代表已跑完這些獨立流程，也不代表 POS 或門市已驗收。

## 產生與檢查

使用後端既有 npm 鎖檔、前端 pnpm 工作區及 Node 22。改共用來源後，從儲存庫根目錄執行第一行。其餘為核對。首次凍結的 [相容基準](../../api/stock-workspace-compatibility-baseline.json) 由獨立審查核對，產生器不會改寫它。

```sh
node scripts/architecture/generate-stock-workspace.mjs --write
node scripts/architecture/generate-stock-workspace.mjs --check
node --test scripts/architecture/check-v1-compatibility.test.mjs
node scripts/architecture/check-v1-compatibility.mjs
```

在 backend 執行型別建置、契約測試。在 admin-ui 執行型別、單元測試及 Vite 建置。後端測試依循既有庫存對帳做法，同步核對產物。既有 CI 的 Agent Context Validation 比對基準，Backend CI 執行測試，沒有新增 CI 權限。

```sh
cd systems/enterprise-admin/backend
npm run build
node node_modules/vitest/vitest.mjs run --maxWorkers=1 --no-file-parallelism src/modules/inventory/__tests__/stock-workspace-contract.test.ts
cd ../admin-ui
node node_modules/vitest/vitest.mjs run --maxWorkers=1 --no-file-parallelism src/__tests__/stockWorkspace.test.tsx src/__tests__/stockCommandRecovery.test.tsx
pnpm run build
```

## 實際 API 與建置後的畫面

限乾淨工作樹，不帶 .env 或 DATABASE_URL。從 backend 執行。參數依序為本機 PostgreSQL 15 執行檔目錄、Chrome 執行檔及尚不存在的合成截圖目錄。使用新建私有 Unix socket、受限應用角色及 127.0.0.1 隨機埠。測具只清理自己建立的叢集與 Chrome profiles。

```sh
node --import tsx scripts/stock-workspace-native.mjs "$PG_BIN" "$CHROME" "$NEW_CAPTURE_DIR"
```

- 先用真實登入、錯店、跨租戶、停用庫位、重複參數、帳戶及既有憑證的權限上限驗證拒絕。用合成入庫、銷售、實物退回核對欄位、分攤、成本、批次狀態、台北午夜及原始 UTC。
- 本人核准的原生草稿在交貨前後由舊新讀者分別核對，其他操作者不取得草稿識別碼。草稿版次增加不允許重收，既有授權及寫入路徑負責拒絕。
- 合成資料恰有 100 行與 200 筆餘額，驗證授權快照。只在這個私有叢集暫時鎖住餘額表，在讀取期間插入第 101 行與第 201 筆。前一次應維持舊結果，下次才顯示截斷。檢查同時建立的行依 ID 降冪及餘額依 ID 升冪。
- 以洛杉磯時區開啟建置後的 Admin，實測原訂單篩選及清除、更新、撤權、恢復與觸控重試、草稿前一版已過帳的停用狀態。驗 320、390、768、1024、1366 及原生 200% 縮放。查閱期間不發出業務寫入，核對八類事實筆數不變。
- 紀錄來源與產物雜湊、時間、逐案結果、原始截圖、清理及未測項。合成瀏覽器不能代替 iPad、實體鍵盤或門市驗收。尚未測試跨裝置、離線與所有舊前端成品的混版矩陣。

回退可先還原 Admin 或後端讀取增量，再移除對應的共用變更。保持凍結命令與已過帳資料，未核實時使用原有恢復流程。無需回寫門市資料或重建資料表。

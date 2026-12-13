# AR-11｜POS 保留交付驗收

## 需求與範圍

F 線在 A 線候選 `447e5f775fdccc7af1fd306e8bd0c1e44b151690` 上實作 [#191](https://github.com/skydreamer0/startup/issues/191) 的收銀操作，沿用 [#188](https://github.com/skydreamer0/startup/issues/188) 的付款事實及 [#199](https://github.com/skydreamer0/startup/issues/199) 的失聯與多終端邊界。參閱 [保留出庫](../stock-reservations/README.md)、[ADR-030](../../adr/adr_030_located_reservations.md)、[API](../../api/api_spec.md) 和 [POS MODULE](../../../pos-ui/MODULE.md)。此線沒有直接移植上游程式碼、增設權限、加入資料表或新交易端點。

## 實作與判讀

| 操作 | 核對與停止條件 |
| --- | --- |
| 選取 | 員工本人當日開班、既有會員、空白一般購物車、無折扣與待確認意圖。由收銀工具列開啟「保留交付」。每頁讀取最多 25 筆店內待結清保留，只呈現已選會員的行。看不到本頁資料時仍可翻頁。 |
| 門市與授權 | 清單的租戶、主要門市與操作者須和收銀身分相符。要求 `canUpdate` 和 `canFulfill`。取最新清單與明細第一筆事件比對商品、顧客、版本、批次、庫位、基本單位、期限、價格與餘量。載入失敗、撤權、到期或換班即停止。最終以交易鎖內檢查為準。 |
| 收款 | 輸入一行正整數基本單位，不能超過剩餘量。牌價以萬分之一元整數相乘。沿用 `PaymentModal`，只選單一付款。核對遮罩會員、數量與實收金額後，才可「收款並交付」。更改付款方式或收取金額後要再核對。 |
| 意圖 | POST 前使用原本的 `pos-checkout-intent-v1` 身分鍵。保存 v3 必需欄位、原餘量、已交量、期限及 scope。會員姓名、電話、現金實收、批號與登入資料不進交易紀錄。已有意圖禁止覆寫。支援 Web Locks 時跨同源分頁互斥取得該鍵，不排隊收款。 |
| 核對 | v3 POST 與 GET 都核對人員、原單、當班、顧客、單一商品、單一付款明細、精確金額、原命令、FULFILL、版本、交付量、交付後餘量與累計。GET 另比對 SHA-256。收據不列印、不開錢櫃、不自動簽收。不向一般購物車添加保留品。 |
| 拒絕與失聯 | 僅當首次 POST 的路徑、請求內容與明確的拒絕信封符合已列舉業務錯誤時才解除。例如價格或版本已變，須重新查詢。失聯、拒絕存取、UNKNOWN 都保留原鍵，只能查回。既知內容衝突或錯配收據保留人工查核，即使後來查回成功也不能自動解除。v1 普通與 v2 包裝保留原來的同鍵重送流程。 |

## 隔離重現

使用乾淨的合成工作樹和既有鎖檔所對應的 Node 22、Prisma Client、PostgreSQL 15、Chrome 及 POS Playwright。先確認沒有 `DATABASE_URL` 和後端 `.env`。`PG15_BIN` 指向本機 PostgreSQL 15 工具絕對路徑，`SCREENS` 為本輪尚未建立且父目錄可寫的專用截圖目錄。Mac mini 長測期間由總控依實際負載以低優先級逐項串行執行。

```sh
./scripts/validate-agent-context.sh
node scripts/architecture/check-boundaries.mjs
node scripts/architecture/check-v1-compatibility.mjs
cd systems/enterprise-admin/pos-ui
node node_modules/typescript/bin/tsc --noEmit --pretty false
node node_modules/vitest/vitest.mjs run --maxWorkers=1 --no-file-parallelism \
  src/__tests__/reservedCheckout.test.tsx src/__tests__/useCheckout.test.tsx \
  src/__tests__/checkoutIntent.test.ts src/__tests__/checkoutPayloadHash.test.ts \
  src/__tests__/posApi.test.ts src/__tests__/POSCheckoutPage.*.test.tsx \
  src/__tests__/PaymentModal*.test.tsx src/__tests__/SplitPaymentModal*.test.tsx \
  src/__tests__/ReceiptModal.test.tsx src/__tests__/packageCheckout.test.ts \
  src/__tests__/CustomerLookupPanel*.test.tsx src/__tests__/cartStore.draft.test.ts
node node_modules/vite/bin/vite.js build
cd ../backend
node node_modules/eslint/bin/eslint.js --max-warnings=0 scripts/reserved-pos-native.mjs scripts/reserved-pos-browser.ts
node node_modules/typescript/bin/tsc --noEmit --strict --target ES2020 --module commonjs \
  --lib ES2020,DOM,DOM.Iterable --types node --skipLibCheck --esModuleInterop --resolveJsonModule \
  scripts/reserved-pos-browser.ts src/types/express.d.ts
PHARMACY_QA_TMPDIR=/private/tmp node scripts/reserved-pos-native.mjs "$PG15_BIN" "$SCREENS"
```

[原生測具](../../../backend/scripts/reserved-pos-native.mjs) 只建立測具持有的私有 Unix socket PG 叢集。空庫套用 migration 和既有 runtime grants，僅在該新庫啟用第二代 writer。[資料與服務](../../../backend/scripts/reserved-pos-browser.ts) 透過限定角色的真實 API 建單、收貨、保留及登入。測具擁有者提供合成資料、模擬撤權和交班時序，並讀回原交易核對。唯一 HTTP 接聽位址為 `127.0.0.1` 隨機埠，SPA 入口限流，API 保留原中介層。[Chrome 流程](../../../pos-ui/e2e/reserved-pos/scenario.ts) 阻擋其他來源，停用 WebUSB 和列印，無外部支付或設備。每輪移除叢集及臨時瀏覽器環境。只保留人工檢視所需的合成對話框截圖及紀錄。

| 測試類型 | 成功條件 |
| --- | --- |
| 單元與合成 DOM | 同門市與顧客、分頁、缺單位和逾期、金額上限、v3 雜湊、降版與損毀紀錄、收據欄位錯配、未知結果與已知衝突、換身分後舊回應、既有普通與包裝恢復。 |
| 真實 Chrome、PG 與 API | 初始 7 片全數占用，普通商品卡可售 0 且不可入車。保留版本改變、撤權及同源鍵被占用不送出。收款前一刻交班或改價由 POST 拒絕，訂單、付款、OUT 皆為零。 |
| 丟失成功回應 | 單價 25.0001，首批 4 片應收 100.0004。收 130 找零 29.9996。伺服器已回 201 才丟棄回應。重載與撤權後保留原記錄，由原員工再次登入、GET 原命令取回。仍只有一筆訂單、付款及 OUT，餘量與占用各 3。 |
| 完成及回歸 | 第二批 3 片以另一種單一付款應收 75.0003，原批與庫位餘量及占用皆為 0。兩張收據對應兩次交付，沒有自動 ACK。另售一件普通商品時，只新增一組普通交易。 |
| 操作 | 1366、1024、390、320 CSS px、320 的根字級 200%，數量與付款鍵盤輸入、掃碼尾碼、中文組字、Tab 循環、Esc 返回焦點、觸控選取及操作控制至少 44 px，量測對話框溢位及控件重疊。 |

## 尚未驗證與回退

同一 Git SHA 的 PTR 附來源、精準測試、建置雜湊、Chrome 畫面及已知限制。根字級調整只驗文字放大。iPad／4070、Safari、實體掃描器、原生瀏覽器縮放、跨裝置同時收款、外部金流、實體印單、離線冷啟動及整體 CI 仍須另驗。無 Web Locks 的瀏覽器仍比對原儲存紀錄及伺服器版本，未證明跨分頁原子性。v3 查無結果時須由授權人員核對原命令、班別、訂單、付款與庫存，不得刪除凍結紀錄、換鍵、轉一般收款或擅自補登。

此候選未切換現役。停止採用時保持舊服務及原工作樹，保留待核對意圖及同版查回能力。不得在尚有 v3 未知結果時以看不懂 v3 的舊版解除或改送。

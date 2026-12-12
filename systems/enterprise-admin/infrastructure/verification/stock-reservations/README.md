# #191 保留庫存與交付驗收

庫存線負責單行保留 API、POS 命令與受限清理。來源為 `535e64b2703ff50d46bb77bc79241201bcb41ab6`。參閱 [ADR-030](../../adr/adr_030_located_reservations.md) 和 [API](../../api/api_spec.md)。本表追溯 #183、#187、#188、#189、#190、#191。原型的 SDK 替身與本表的真實 Express／PG 成績分開記錄。

## 讀寫盤點

路徑以 `backend/src` 為根。舊存量、舊承諾和新事件的缺證一律保留。

| 路徑 | 使用的數量及限制 |
| --- | --- |
| `modules/pos/checkout.service.ts`、`modules/orders/order.service.ts` | POS v1、包裝 v2 與一般訂單共同呼叫 `debitSale`、`recordSale`。一般訂單建立當下即減實物，禁止用 pending 訂單代替保留。v3 額外限制唯一餘額。 |
| `lib/inventory-posting.ts`、`lib/sale-stock.ts`、`lib/stock-ledger.ts` | 商品穩定順序扣減、批次與餘額合計核對、庫位條件更新、實物流與分配同交易。普通出庫只能取 quantity − reserved。新占用只走 `changeReservation`。 |
| `modules/inventory/reservations*.ts`、`expire-reservations.ts` | `executeScopedCommand` 保存需求動作與回執。期限由 DB 判定，每次寫入重讀最新版本。限定程序僅傳 EXPIRE。 |
| `modules/product-batches/*` | 首次進貨用 `receiveBatch`。整批狀態經審計與過帳處理，已定位的各處置仍獨立，零量刪除受分配與歷史外鍵約束，不接受直接改量。 |
| `modules/inventory/operations.service.ts`、`modules/receiving-drafts/*` | 草稿和覆核不寫存量。正式到貨用 `receiveDelivery` 並逐次建立成本層。實退依原分配回隔離，放行及移出沿用各自授權與政策。金額退款不增加庫存。 |
| `modules/inventory/{inventory.service,product-packages.service,import-product-metadata,csv.service}.ts`、`modules/excel/*` | 新品零庫存，主檔與包裝只變更資料或單位，CSV／Excel 不直接改存量。 |
| `modules/catalog/pos-catalog.ts`、`modules/pos/product-lookup*`、包裝與 `modules/analytics/pos-recommendations.ts` | 商品、精準 SKU、包裝候選與推薦沿用當店 `eligibleStockByProduct`，推薦排除無可售品項。舊 `inStockOnly` 及 `stockQuantity` 維持帳面量，提交仍需重驗。 |
| `modules/inventory/operations.{workspace,overview}.ts`、`ledger-replay.ts`、`stock-reconciliation*` | 工作台分開帳面、占用、可售、隔離與封鎖。跨店、缺庫位或漂移有缺值。v1 對帳保留 reservedQuantity 與 availableQuantity 的 null 契約，實物與保留重播分查。 |
| `modules/dashboard`、`modules/analytics/product-analytics.service.ts`、`modules/reports`、匯出 | 既有安全量或速度預測採帳面數字，舊估算不作可售、承諾或自動採購依據。歷史成本見 #192。 |
| `prisma/migrations`、`prisma/roles`、seed 和 QA | 維持 #258 的舊資料與原 #259 過帳切換。新表不可變，原存量不回填、不啟用第 2 代 writer。安裝與種子不當日常 writer。盤點、通用移位和調整沖銷仍開放。 |

根目錄 `scripts/architecture/boundary-policy.mjs` 逐檔固定 Prisma 寫入位置及次數，`check-boundaries.mjs` 擴充至保留表和有界 SQL 掃描。對非產品腳本、間接動態程式及人工 SQL 僅能透過另行清查與 DB 權限驗收。此盤點涵蓋當前產品原始碼，不能證明未知舊資料完整。

## 同版重跑

用空白工作樹和 lockfile 安裝後端依賴並產生 Prisma Client。須有 Node 22 和本機 PostgreSQL 15 工具，無 `.env` 或現有資料庫 URL。以下原生指令只建立私人 socket、回環隨機埠、測具持有的短期叢集與角色。套用全部 migration，先驗未切換拒絕，再僅對該合成庫啟用 generation 2。測具使用 Node 非台北時區與 PG 台北時區。不開啟 `TEST_ONLY_V1`，改由測試管理者經登入、提案、核准及撤銷驗證政策。

```sh
node scripts/architecture/check-boundaries.mjs
node --test scripts/architecture/check-boundaries.test.mjs
node scripts/architecture/check-v1-compatibility.mjs
cd systems/enterprise-admin/backend
node_modules/.bin/vitest run --maxWorkers=1 src/modules/inventory/__tests__/reservation.test.ts src/__tests__/reserved-checkout.test.ts src/__tests__/pos.checkout.test.ts src/__tests__/pos.recommendations.test.ts src/__tests__/command-components.test.ts src/platform/recovery/__tests__/runtime-hold.test.ts
PHARMACY_QA_TMPDIR=/private/tmp node scripts/reservation-native.mjs "$PG15_BIN"
```

| 驗收項 | 斷言與證據 |
| --- | --- |
| #187／#191 競爭 | `GUARD` 9 件中 7 保留、2 隔離，可售 0。一般、重複列、包裝和舊訂單皆拒絕。`SHARED` 同一庫位兩筆 3+4，只可正常出庫剩餘 4。`LAST_UNIT` 三種對手各只一方成功。 |
| #188／#191 交付 | `PARTIAL` 7 分 4+3。逐筆串起付款 100、75，單位成本來源 10.0001、訂單、商品、OUT、庫位、分配與事件。更早批次和另一庫位 12.0001 均未動用。此處只驗來源，成本金額需配合 #192 整合驗證。 |
| #189／#190 | 正式收貨切分可售與隔離。錯價回滾，部分取消不回補已交量，實退 1 件進隔離。封鎖批號、停用庫位、已到期批次拒絕交付。 |
| #183／#191 | 同鍵同結果與同鍵異意圖、錯顧客、版本衝突、他人原案、跨店跨租戶、鎖後撤權、不可變修訂、保留及實物重播。舊占用差異原樣保留。 |
| #193／#191 | 續期與舊版本、鎖等待中逾期、復原標記、兩個競爭清理者、26 條分兩次 25+1、重啟後按原鍵讀取。核准前、非本人班別、關班、關帳和撤銷政策均不得再交付。 |
| 清理 | 必須依序看到 `RESERVATION_PASS preflight`、`exercise`、`restart` 及 `RESERVATION_CLEANUP`。最後一件的競爭勝方不固定，因此日結按該輪實際付款逐筆核對。 |

## 逾期與後續限制

`backend/src/modules/inventory/expire-reservations.ts` 可透過既有 tsx 或編譯後的同名入口單次執行。僅接受預先指定的 `PHARMACY_WORKER_TENANT`、`PHARMACY_WORKER_STORE`、`PHARMACY_WORKER_ACTOR`，重驗受限角色、復原狀態及讀寫訂單授權。未安裝排程。退出 2 表示讀到的版本或占用待查，先驗重播。回執確認次數可能包含重送，不可用作已釋出件數。

完整 B2B、多行揀貨、店內移位、處方證據和藥師審核、使用者端原意圖恢復、真實排程、正式舊資料與設備仍需原工單驗收。未核准部署、變更營運政策或切換現役版本。

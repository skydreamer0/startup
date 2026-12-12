# AR-13-AC03｜單一收貨報表索引的人工復原

[ADR-034](../../adr/adr_034_receipt_index_recovery.md) 限定 #193 的內部操作。實作在 [receipt-index-recovery.ts](../../../backend/src/platform/jobs/receipt-index-recovery.ts)。本次沒有提供 HTTP、命令列或工作台入口，也沒有授予任何正式角色權限。原 Worker、OCR、列印和其他外發佇列沿用原有行為。

## 操作契約

呼叫端必須有既有主要門市的密碼登入身分，請求和即時授權均須包含 `read:reports`、`manage:reports`。既有報表讀者或無人值守的 Worker 不具此操作資格。操作核對由已授權人員負責。

1. 指定一筆已知交貨單，以 `inspectDeadReceiptIndex(eventId)` 取得原命令、終止時 fence 及索引狀態。僅受理五次耗盡、無未結租約的同店事件。`INDEX_PRESENT` 表示索引已存在，停止新操作。發現資料矛盾或疑似不完整還原，交由授權人員核對。
2. 釐清中斷原因、確認修復後，保留新產生且相異的命令 UUID 與整個輸入，再明確呼叫一次 `recoverDeadReceiptIndex(input)`。`action` 只接受 `RECOVER_RECEIPT_INDEX`。`reason` 為 `LOCAL_WORKER_RESTORED` 或 `INDEX_WRITE_RESTORED`。`eventId` 和 `sourceCommandId` 來自前一步，`expectedFence` 固定為 5。識別碼為小寫 UUID。無自由文字、登入資料、動態路徑或執行選項。
3. 回覆遺失時，用原登入者、原門市和完全相同的輸入呼叫 `lookupReceiptIndexRecovery(input)`。`SUCCEEDED` 包含原命令、雜湊、版本及原回執。`UNKNOWN` 無法證明失敗。保留證據並核對，不換鍵、不重新收貨、不自動重送。已提交的同鍵同意圖若再次到達，只會讀回原證據。
4. 成功後確認原事件仍為 `DEAD`、fence 5，且恰有一筆對應索引及人工稽核。若另有已處理的健康事件，維持原有 `DONE` 狀態。還原暫停期間不另開查寫入口。

## 隔離重現

在乾淨工作樹內使用既有鎖定版本、Node 22、已生成的 Prisma Client 及 PostgreSQL 15。工作樹不得有後端 `.env`，程序不得帶入 `DATABASE_URL` 或替代 Prisma CLI。`PG_BINDIR` 是本機原生 PG15 工具的絕對目錄。Mac mini 長測期間由總控依負載以低優先級串行安排。

```sh
./scripts/validate-agent-context.sh
node scripts/architecture/check-boundaries.mjs
node scripts/architecture/check-v1-compatibility.mjs
cd systems/enterprise-admin/backend
node node_modules/typescript/bin/tsc --noEmit -p tsconfig.json
node node_modules/typescript/bin/tsc --noEmit --pretty false --strict --target ES2020 --module commonjs --lib ES2020,DOM --types node --skipLibCheck --esModuleInterop --resolveJsonModule src/types/express.d.ts scripts/receipt-index-recovery-fixture.ts src/platform/jobs/receipt-index-recovery.test.ts
node node_modules/eslint/bin/eslint.js --max-warnings=0 src/platform/jobs/receipt-index-recovery.ts src/platform/jobs/receipt-index-recovery.test.ts scripts/receipt-index-recovery-native.mjs scripts/receipt-index-recovery-fixture.ts
node node_modules/vitest/vitest.mjs run --maxWorkers=1 --no-file-parallelism --reporter=verbose src/platform/jobs/receipt-index-recovery.test.ts src/__tests__/checkout-command-retry.test.ts
node scripts/receipt-index-recovery-native.mjs
node scripts/receipt-outbox-native.mjs
node scripts/receipt-outbox-native.mjs --index-order
```

[原生啟動器](../../../backend/scripts/receipt-index-recovery-native.mjs) 只透過既有 `isolated` 建立 Unix socket 私有叢集、套用 migration 與既有受限 runtime。合成原圖使用叢集旁的私有暫存目錄。測試後停機並移除測具持有的資料。[專屬測具](../../../backend/scripts/receipt-index-recovery-fixture.ts) 以合成資料執行既有租戶解析、密碼登入服務、身分中介層與內部操作。測具擁有者只在新庫設置測試資料、變動合成角色、注入故障和觀測。無 HTTP listener。原 Outbox 回歸另建獨立密碼保護的 loopback PG。

| 證據 | 通過條件 |
| --- | --- |
| 輸入和權限 | 嚴格驗證 action、reason、commandId、eventId、sourceCommandId、expectedFence。未登入、員工碼、缺權限上限、個別缺權、跨店、其他租戶、來源錯配都無法操作。 |
| 真實事件 | 採購行、核准、入庫與事件使用原業務交易，兩筆各實際逾時五次後由原領取機制轉 DEAD。READY、到期但仍 RUNNING、已 DONE 均不受理。健康事件仍由原 Worker 索引。 |
| 原命令對版 | 在首次復原前及成功提交後，各自模擬另一張收貨命令的雜湊、預期版本錯誤、錯掛已付款訂單、操作者錯置、結果版本錯值、結果版本變成字串與結果多餘欄位。每種都拒絕核對及提交。未提交的鍵查回維持 UNKNOWN，已提交的鍵不得回覆成功。測具恢復該筆合成原命令後逐項重驗資料摘要。 |
| 舊命令與版本 | 支援原 `receipt.posted.v1` 事件及已提交的 v2 入庫命令。另驗命令或結果改為 1、3，預期版本缺失，以及重算成另一合法操作者雜湊但原入庫流水未變。合併前一列共 13 種前後各驗一次。 |
| 等待與撤權 | 實際觀察 PG 鎖等待。暫停標記於交易等待時提交即停止。事件列、原交貨命令、索引、稽核、同鍵命令鎖各自等待時撤銷報表許可，回應不得成功。取消成員資格後禁止查寫。 |
| 原子性 | 依次讓索引、稽核及命令成功狀態寫入違反測試限制，三次都無殘留。兩個已登入操作者確實同時等候同一個事件，釋放後只有一位成功。 |
| 失聯與去重 | 子程序提交後、收到回執前由測具終止。重新登入用原命令查回，驗證雜湊、原事件、稽核、索引時間與回執。重複到達、變更原因、另一身分、改鍵與過期持有人均無第二次效果。 |
| 原資料 | 兩筆人工復原各一筆成功命令及稽核，加一筆健康事件共三筆索引。比對 17 組資料的前後 SHA-256 及合成原圖位元組。包含原事件、非復原命令、交貨、採購、核准、庫存、批次、成本層、訂單、付款、私人草稿和原圖版本。 |
| 片段遺失 | 完成完整核對後，測具擁有者只在該合成庫模擬稽核內容不合、缺稽核、缺索引、只剩命令。查回或換鍵均不得誤判為可以重新執行。 |
| 全數拒收 | 另建一筆全數拒收，原收貨命令和交貨單的流水均為空值。仍能人工復原一次並查回，不新增庫存流水，原資料保持不變。 |
| 完整列數但內容錯置 | 分別改動五種稽核欄位、九種復原命令證據。每次保持索引、稽核及命令各一筆，驗查核、查回、原鍵和換鍵均不能認定成功或重建。 |
| 亂序與交易中查回 | 同採購行較晚交貨先完成，原收貨人已撤銷資格。核對較早交貨時兩個相同命令首次到達，觀察事件及唯一鍵等待，未提交時查回 UNKNOWN。完成後兩份回應一致、只有一次投影與稽核，原業務摘要不變。 |

以上為重現步驟和通過條件。新增案例的結果須綁定本次候選 SHA，原版通過紀錄只代表原版。

這些測試未涵蓋正式還原切換、門市操作、前端和設備、目標機資源、其他佇列或外部服務。既有原圖只讀取一張庫內合成 PNG 作比對，未執行 OCR。

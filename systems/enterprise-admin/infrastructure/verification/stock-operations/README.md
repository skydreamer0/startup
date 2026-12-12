# 正式收貨及實物作業寫入契約

延續 [#37](https://github.com/skydreamer0/startup/issues/37) 和 [#182](https://github.com/skydreamer0/startup/issues/182)，銜接 [#259](https://github.com/skydreamer0/startup/pull/259)、[#261](https://github.com/skydreamer0/startup/pull/261) 及 [工作區讀取](../stock-workspace/README.md)。相容起點為 `535e64b2703ff50d46bb77bc79241201bcb41ab6`。本頁為可重跑的驗收規格，實際結果須對照同一提交的 PTR。

## 命令與收據

[共用契約](../../../packages/contracts/src/v2/stock-operations.ts) 定義 Admin 表單、六個既有 POST 及補充的唯讀查回。後端使用同步產物。POST 維持原有 HTTP v1 路徑、欄位、拒絕狀態與命令識別碼。既有 `CheckoutCommand` 的 payload 與 result 均沿用版本 2，不建立新帳本。草稿儲存、OCR、私人原圖和人工覆核不會呼叫過帳。

路徑前綴為 `/api/v1/admin/inventory/operations/`。GET `commands/{commandId}?action={操作}` 僅接受一個操作名稱，需 `read:products`、目前本人門店資格和原作業權限。核准的放行數量由後端原核准紀錄決定。未找到本人同店同類成功紀錄、版本不支援或收據不完整時回傳 `UNKNOWN`。所有成功回應使用 `private, no-store`。

| 操作 | 額外授權和不變條件 | 必驗情況 |
| --- | --- | --- |
| `purchase-lines` | `create:products`，本店有效庫位 | 商品、庫位、正整數及原訂購行版次 |
| `receipt-approvals` | `update:products`，正數放行另需 `release:product_batches` | 原行和版次、實到分配合計、四位以內成本字串、包裝轉換、本人已覆核的 rd1 來源 |
| `deliveries` | `create:products`，綁定原核准 | 整批拒收時 `movementId` 可為 null。原命令重送只回同一收據，不能再加數量或事件 |
| `returns` | `read:orders`、`create:products` | 原銷售分配、庫位、觀察批次可為 null，實物待驗隔離 |
| `return-releases` | `update:products`、`release:product_batches`、原放行政策 | 正式環境預設禁止。肯定案例僅在合成測試政策核對 |
| `return-dispositions` | `read:orders`、`update:products`、現行政策與主管任命 | 退供應商條件、數量與證據。舊收據缺少 id 時只採其已驗證流水 ID。撤任後原命令重送和查回都應拒絕 |

查回不接收客戶端身分、庫存資料或放行提示，只投影必需的命令與收據欄位，不含原因、進價、核准人、草稿來源、供應商或處置憑據。既有處置 POST 仍傳回舊版讀者需要的憑據與供應商欄位。錯誤採既有錯誤碼及可選的 `error.command`，Admin 不直接顯示任意伺服器字串。

## Admin 恢復

- [表單](../../../admin-ui/src/pages/Receiving/StockOperationsPage.tsx) 先檢查欄位，再沿用既有每租戶、門店、操作者及分頁的原命令。新送與人工重送不使用 401 自動重發。已確認的輸入或交易拒絕可繼續修正。重送遭拒、讀取失敗、404、網路中斷、收據不符或版本未知時保持凍結。
- [查回用戶端](../../../admin-ui/src/api/stockOperations.ts) 只送 GET。核對操作、命令編號、兩個版本、預期版次、原始資料雜湊及收據來源。雜湊採現有 `unit-of-work.ts` 的鍵排序和 SHA-256，包含登入範圍、操作種類和原命令。UUID 和 trim 由相同 schema 正規化，成本精度字串保留原樣。
- 若舊後端沒有查回路由，404 仍保留資料。查回不自動改為 POST。只有使用者明確選擇「重送原命令」才提交原本的 HTTP body。已知衝突持續鎖定待人工核對。過期的回應不得修改新身分、新表單或已更動的命令。

## 驗證

使用 Node 22 及既有鎖定依賴。依序從儲存庫根目錄、後端、Admin 執行以下窄範圍檢查。產物更新另依既有 API 產生程序，不能據此改寫凍結基準。

```sh
node scripts/architecture/generate-command-contract.mjs --check
node scripts/architecture/generate-operation-openapi.mjs --check
node scripts/architecture/check-v1-compatibility.mjs
cd systems/enterprise-admin/backend
node node_modules/vitest/vitest.mjs run --maxWorkers=1 --no-file-parallelism src/modules/inventory/__tests__/operations.contract.test.ts src/modules/inventory/__tests__/operations.recovery.test.ts
cd ../admin-ui
node node_modules/vitest/vitest.mjs run --maxWorkers=1 --no-file-parallelism src/__tests__/stockOperations.test.ts src/__tests__/stockCommandRecovery.test.tsx src/__tests__/stockWorkspace.test.tsx
```

同版原生驗收只能用新建隔離合成資料庫、本機受限執行角色及獨立瀏覽器設定檔。固定舊版先核准已覆核的草稿行並過帳，再以同庫新版核對雜湊、重送和查回。涵蓋先寫成功後丟失回應、舊版無查回、權限降低、重複及錯誤查詢、衝突、320 CSS px、200% 原生縮放、鍵盤及觸控。比對前後命令、訂購行、核准、實到、事件、實物庫存及流水，另記錄產物雜湊與清理。合成測試不能代表實機、門市政策授權或整體架構驗收。

回退時保留原分頁、原命令和已提交資料，先依已知命令查清結果。禁止以新識別碼再次建立同一未明交易。此增量不需資料表遷移。

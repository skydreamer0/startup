# 33a_RESTful API Spec (Enterprise Standard)

## 1. 架構與協定規範 (Protocol & Standards)
本系統主要以 RESTful 為主，對外提供結構化 JSON API。
- **Base URL**: `/api/v1/admin`
- **Content-Type**: `application/json`
- **認證機制 (Authentication)**: 
  - 核心採用 `Bearer Token` (JWT)。
  - Header 帶入: `Authorization: Bearer <Access_Token>`
- **CORS 策略**: 僅允許特定的 Admin 前端網域存取 (Whitelist)。

## 2. 標準回應格式 (Standard Response Format)
為降低溝通成本，所有 API 無論成功與否，皆遵循以下結構 (`JSend` 變體)：
### Success (2xx)
```json
{
  "success": true,
  "data": {
    "id": "123e4567-e89b-12d3...",
    "key": "value"
  },
  "meta": {
    "page": 1,
    "limit": 20,
    "total": 100
  } // Paging info (Optional)
}
```

### Error (4xx, 5xx)
HTTP Status Code 需精確映射錯誤類別：
- `400 Bad Request`: 參數校驗失敗
- `401 Unauthorized`: 未登入或 Token 過期
- `403 Forbidden`: 登入但權限不足 (RBAC阻擋)
- `404 Not Found`: 資源不存在
- `429 Too Many Requests`: 觸發 Rate Limit
- `500 Internal Server Error`: 伺服器崩潰 (需遮罩 Stack Trace)

```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_FAILED", // 具體錯誤代碼給前端抓取
    "message": "Invalid email format.",
    "details": [ /* Validation array from Joi/Zod */ ] 
  }
}
```

---

## 3. 核心 API 綱要 (Core Endpoints)

### 3.1 身份認證 (Auth)
負責無狀態的登入與 Token 派發。
| Method | Endpoint        | Description                                       | Auth Required |
| ------ | --------------- | ------------------------------------------------- | ------------- |
| `POST` | `/auth/login`   | Email/Password 取回 Access + Refresh Token        | No            |
| `POST` | `/auth/refresh` | 用 Refresh Token 換新的 Access Token              | No            |
| `POST` | `/auth/logout`  | 登出 (Blacklist Token 或清除 Session)             | Yes           |
| `GET`  | `/auth/me`      | 取得當前使用者 Profile 與權限清單 (`permissions`) | Yes           |

### 3.2 使用者管理 (User Management)
資源名稱: `users`
| Method   | Endpoint     | Description                               | Required Permission |
| -------- | ------------ | ----------------------------------------- | ------------------- |
| `GET`    | `/users`     | 獲取使用者列表 (支援分頁、搜尋、狀態過濾) | `users:read`        |
| `GET`    | `/users/:id` | 獲取單一使用者詳細資訊                    | `users:read`        |
| `POST`   | `/users`     | 新增管理員                                | `users:create`      |
| `PUT`    | `/users/:id` | 更新使用者資料                            | `users:update`      |
| `DELETE` | `/users/:id` | 停用/軟刪除使用者                         | `users:delete`      |

### 3.3 角色與權限分配 (Roles & Permissions)
資源名稱: `roles`, `permissions`
| Method | Endpoint                 | Description                      | Required Permission |
| ------ | ------------------------ | -------------------------------- | ------------------- |
| `GET`  | `/roles`                 | 取得所有角色清單                 | `roles:read`        |
| `POST` | `/roles`                 | 創建新自定義角色                 | `roles:create`      |
| `GET`  | `/permissions`           | 取得系統所有定義好的權限節點清單 | `roles:read`        |
| `PUT`  | `/roles/:id/permissions` | 分配/覆蓋該角色下的權限清單      | `roles:update`      |

### 3.4 稽核日誌 (Audit Logs)
資源名稱: `audit_logs`
| Method | Endpoint      | Description                               | Required Permission |
| ------ | ------------- | ----------------------------------------- | ------------------- |
| `GET`  | `/audit-logs` | 查詢全站操作紀錄 (依賴 `created_at` 區間) | `audit_logs:read`   |

### 3.5 客戶管理 (CRM)
資源名稱: `customers`, `interactions`
| Method | Endpoint                        | Description                        | Required Permission |
| ------ | ------------------------------- | ---------------------------------- | ------------------- |
| `GET`  | `/crm/customers`                | 客戶列表 (支援 `?type=new/repeat`) | `customers:read`    |
| `GET`  | `/crm/customers/:id`            | 客戶詳情與互動時間軸               | `customers:read`    |
| `POST` | `/crm/customers`                | 建立新客戶                         | `customers:create`  |
| `PUT`  | `/crm/customers/:id`            | 更新客戶屬性                       | `customers:update`  |
| `POST` | `/crm/customers/:id/interactions` | 新增手動互動紀錄                 | `interactions:write`|

### 3.6 供應鏈與庫存 (Inventory & Suppliers)

`GET /inventory/products?search=<文字>` 以去除首尾空白後的文字對 SKU 或品名作不分大小寫的包含查詢（最多 120 字元），與 lowStock 一起在分頁前套用；沿用 read:products 與租戶隔離。空字串不篩選，非字串或超長回 400。

`GET /inventory/products` 保留 `{ success: true, data: { total, page, limit, data } }`。
預設 `page=1`、`limit=50`；只有 `lowStock=true` 篩選帳面庫存
`stockQuantity <= safetyStock`（包含兩者為 0）。條件在資料庫分頁前套用，
`total` 是目前 tenant 的完整篩選總數，超出末頁仍回該總數與空陣列。
商品依 `name asc, id asc` 排序，保留 supplier/category 與逐筆 `isLowStock`。
這是既有帳量投影的低庫存定義，不代表批次合格可售量；count 與資料查詢
不承諾跨並行庫存更新的同一快照。參數錯誤與上限政策另案處理。
資源名稱: `products`, `suppliers`
| Method | Endpoint                        | Description                                  | Required Permission |
| ------ | ------------------------------- | -------------------------------------------- | ------------------- |
| `GET`  | `/inventory/products`           | 庫存列表 (支援 `?lowStock=true`)             | `products:read`     |
| `POST` | `/inventory/products`           | 新增 SKU (包含安全庫存與成本價)              | `products:create`   |
| `PUT`  | `/inventory/products/:id`       | 變更商品內容                                 | `products:update`   |
| `GET`  | `/inventory/suppliers`          | 供應商列表                                   | `suppliers:read`    |
| `POST` | `/inventory/suppliers`          | 新增供應商                                   | `suppliers:create`  |
| `PUT`  | `/inventory/suppliers/:id`      | 更新供應商評比與狀態                         | `suppliers:update`  |

#### 庫存工作台的效期助理

`GET /api/v1/admin/extensions/near-expiry-assistant` 僅供已認證且具 `read:products` 的使用者讀取目前門市設定。無查詢參數。成功回應的 `data` 包含 `id`（`near-expiry-assistant`）、`slot`（`inventory.workbench`）、`version`（1）、`storeId` 和 `config`。啟用時 `config` 只有整數 `previewLimit`（1–25），未設定、停用或非該門市時為 `null`。回應禁止快取，省略庫存、設定原文及其他門市資訊。

不合法的查詢回 400。驗證及授權錯誤沿用 401／403。設定或相容性驗證失敗回 503 `MODULE_UNAVAILABLE`。前端按[回應契約](../../packages/contracts/src/v2/near-expiry-assistant.ts)及當前門市驗證。清單只讀既有 `/inventory/operations/overview` 的當頁欄位，跨頁統計仍依搜尋及分類範圍。詳細啟停與驗收見 [ADR-033](../adr/adr_033_inventory_extension_slot.md)。

#### 指定商品的補貨試算

`GET /api/v1/admin/extensions/replenishment-preview` 共用上述 `read:products`、本店範圍、禁止快取與 400／401／403／503 契約。無查詢參數。成功回應的 `data` 僅含 `id`（`replenishment-preview`）、`slot`（`inventory.workbench`）、`version`（1）、`storeId` 及 `config`。啟用時 `config` 為空物件，未設定、停用或不同門市時為 `null`。開啟及每次按下試算皆讀取[描述契約](../../packages/contracts/src/v2/replenishment-preview.ts)。不傳入商品、目標或數量。試算沿用已選商品的現有快照，見 [ADR-036](../adr/adr_036_replenishment_preview.md)。

### 3.7 銷售批次追溯（2026-10-06 / ADR-014）

既有路徑與 RBAC 維持，以下是新增的回應欄位及過帳約束：

| 路徑 | 契約 |
| ---- | ---- |
| `POST /pos/checkout`、`POST /orders` | 同一 transaction 扣商品與合格批次，並保存出庫 movement / allocation。沒有合格批次回 `400`，任何寫入失敗全部回滾。 |
| `GET /pos/orders/:orderId`、`GET /orders/:id` | `items[].batchAllocations[]` 提供實扣 `batchId`、`quantity`、`movementId`、`expiryDateAtSale`、`createdAt`，及 `batch: { id, batchNumber, expiryDate }`。舊單空陣列表示尚無可追溯批次。 |
| `GET /product-batches/:id` | 新增 `saleAllocations[]`（最近 100 筆，含 `order: { id, orderNumber, createdAt }`）及 `_count.saleAllocations`；超過 100 筆時明確由 count 辨識截斷。跨租戶資源回 `404`。 |
| `POST /product-batches`、`PATCH /product-batches/:id` | 可接受 `status: RELEASED / QUARANTINE / BLOCKED`，沿用 `manage:inventory`。新增未指定狀態時預設 `QUARANTINE`；遷移舊批次同樣待確認。 |
| `GET /product-batches?expiringSoon=true` | 有剩餘數量且台北日期落在未來 30 天內的批次（含已逾期，供處理），排除零庫存；不等於可售庫存清單。 |
| `DELETE /product-batches/:id` | 有剩餘數量或曾被 sale allocation 引用時回 `400`，保留零庫存出庫歷史。 |

門店採 `Asia/Taipei` 日曆日期；**到期當天即不可出庫**。只有 `RELEASED`、正數庫存且效期日期晚於今天的批次可被 FEFO 選用。扣庫時再次驗證狀態、效期與數量。效期仍要求完整 ISO datetime；未知或僅年月不會推定成任意日期。

這個批次切片沒有提供退款後實體回補、完整庫存共用權威、唯一單號或精確金額承諾；命令恢復另見 §3.11。完整 #29/#30 驗收持續追蹤。

### 3.8 退款登記與實體退回分離（2026-10-06 / ADR-015）

`POST /pos/orders/:orderId/refund` 沿用 `manage:pos`，接受 UUID orderId 及選填 `reason`（trim 後最多 1000 字元）。請求本文限空物件或只含 `reason`。傳入 `amount`、`items`、`restock` 或其他額外欄位時，API 會在修改訂單前回應 `400 VALIDATION_FAILED`。僅完成狀態的訂單可登記退款，回傳資料庫更新後的訂單與明細；保留原折扣備註，追加 `[退款]` 原因。

此操作**不增加商品／批次庫存，不新增 IN movement，不改動出庫 allocation**。只登記全額退款狀態，不代表執行支付平台退款或已收到實體商品。已退款回 `400`；兩請求同時讀到 completed 後競爭更新，只允許一個成功，另一個回 `409`。跨租戶回 `404`。

實體退回需另行追查原批次、驗收、隔離及確認可退數量；目前尚未提供這個過帳 API，不可用退款登記替代收貨。

### 3.9 商品 Excel 覆核匯入（2026-10-06 / ADR-016）

兩端點沿用 starter plan 與 `create:products`，multipart `file` 上限 10 MB：

- `POST /excel/import/products/preview`：回 `created / updated / errors / warnings`，另帶 `fileHash`、`normalizedRevision`、`expiresAt`（Unix milliseconds）及 `previewToken`。預覽有效 15 分鐘，綁定門店、原檔案位元組與解析版本。
- `POST /excel/import/products/confirm`：必須帶同一 `file` 與 `previewToken`。在任何資料寫入前驗證；缺少／無效憑證回 `400`，別門店回 `403`，換檔、解析版本變更或預覽過期回 `409`，需重新預覽。舊客戶端直接 confirm 將被拒絕。

這是**商品資料匯入**：更新名稱、描述、價格與安全庫存；既有 `stockQuantity` 不變，新商品初始庫存為 0。舊檔的庫存欄位不會過帳，preview／confirm 都提供清楚 warnings；收貨與開帳需另一個庫存操作，不會補造批次。

既有逐列錯誤回報保留；預覽的新增／更新數量是當時資料庫的估計。此憑證不是一次性的庫存命令，也未提供 durable result recovery；重試商品資料更新不會增加實體庫存。

### 3.10 批次初次進貨與禁止直接改量（2026-10-06 / ADR-017）

- `POST /product-batches` 使用 `create:products`。接受既有 productId、batchNumber、完整 ISO expiryDate、正整數 quantity（上限 2147483647）、正成本 costPrice、選填 status。同一 transaction 鎖定並增加商品總量、建立批次、寫 IN movement；預設 QUARANTINE。RELEASED 在取得鎖後再次檢查到期當日規則。重複批號回 `409`，庫存不再增加；不是追加同批第二次到貨或 command 結果查詢。
- `GET /product-batches` 與 `GET /product-batches/:id` 使用 `read:products`。明細增加 `receiptMovements`，含實收 quantity、batchId、costPriceAtReceipt；舊 movement 無已知批次時保持 null。
- 商品範圍唯讀列表 `GET /product-batches?productId=<id>` 保留既有批次的有號整數帳量，含零與負數，不因負數排除整筆或整份回應。Admin reader 要求 JavaScript safe integer；NaN、非整數及超出安全範圍仍整份拒絕，商品／租戶識別驗證不放寬。負量以文字警示並保留原值，供 §3.14 對帳追查；負量不是可出庫數，也不授權修帳、補造批次或負量進貨。上述 POST 正整數及禁止直接改量的寫入規則不變。
- `PATCH /product-batches/:id` 使用 `update:products`，可改既有 metadata／status，quantity 欄位回 `400`。`DELETE` 同權限，剩餘量或任何出庫／進貨引用回 `400`。
- `POST /inventory/products` 使用 `create:products`，flat metadata body，新商品 stockQuantity 必為 0（可省略或明確傳 0）；其他值回 `400`。`PUT /inventory/products/:id` 使用 `update:products`，任何 stockQuantity 欄位回 `400`。UI 顯示帳量但不提供數量編輯。
- 商品建立可選填 `englishName`（英文商品名，最多 120 字）、`strength`（規格，40）、`dosageForm`（劑型，40）、`genericName`（學名，120）、`nhiCode`（健保碼，40）、`licenseNumber`（完整藥證字號，120）；均為去前後空白的非空單行字串。更新可用 `null` 清除。商品讀取回傳同名 nullable 欄位；舊商品不補造值。這些欄位是待藥師覆核的店內識別資料。三行藥品標籤要求英文商品名、學名、健保碼、完整藥證、中文品名及符合格式的 SKU 齊全；中文行直接使用商品 `name`，不另附規格或劑型。實際儲位只在列印視窗輸入，不寫入 Product 或批次。QR 固定為 `P1:<SKU>`；詳見 ADR-023。
- `POST /inventory/products/import/csv` 仍跳過既有 SKU；新 SKU 從 0 開始，回 warnings 說明庫存欄位未匯入。

商品總量包括隔離／到期實體庫存，不能當可售承諾。此切片未提供實體退回、multi-bin、調整反向過帳、完整 immutable ledger／rebuild 或正式開帳對帳；父 issue 保持開啟。

### 3.11 POS 結帳命令與結果恢復（Draft / ADR-018）

- `POST /pos/checkout` 必須提供首次提交前產生的 UUID `commandId`；既有 body 業務欄位不變。HTTP 與直接 service 呼叫採相同 Zod defaults，ID 正規化小寫，hash 只含明列業務欄位，不含 commandId、adminPin 或其他認證資訊；明細及付款列保留順序。這是必要 client/server 契約升級，不支援無 key 的舊客戶端結帳。
- 唯一範圍為當前 tenant + `POS_CHECKOUT` + commandId。相同 key／相同正規化 payload 回 `201` 和原始 order JSON（含 items/payments），即使班別已關閉、價格／庫存已改或訂單已退款；不從目前訂單狀態重建結果。相同 key／不同 payload 回 `409 COMMAND_PAYLOAD_CONFLICT`，不新增業務寫入。
- `GET /pos/checkout-commands/:commandId` 沿用 auth + `manage:pos`。回 `{ success: true, data: { commandId, status: "SUCCEEDED", payloadHash: "<正規化 SHA-256>", result: <原 order JSON> } }`；不存在、已 rollback 或尚未提交時回 `200`、`{ commandId, status: "UNKNOWN" }`。UNKNOWN 不代表一定未成交，只能查詢或重送同一 key／原意圖，不能換 key。其他 tenant 的 key 不洩漏結果。UI 比對 frozen payload 的 version-1 hash，吻合才確認；hash 不符保留 conflict 證據。
- PENDING claim、商品／批次扣庫、訂單／付款紀錄、movement／allocation 與 SUCCEEDED/result 同一 transaction。任何階段失敗全部 rollback；未成功的 claim 不永久綁定 key，等待者可接手。普通付款也保存一筆 payment record；沒有新增金流 provider 扣款。
- 機器可讀的 [v1 checkout-context OpenAPI 片段](../../packages/contracts/src/v1/checkout-context.openapi.json) 是此路由共用來源；後端及 POS 解碼器由同一份契約產生，CI 以 `node scripts/architecture/generate-checkout-context.mjs --check` 驗證。這不代表其餘路由已遷移。
- `GET /pos/checkout-context` 同樣要求 auth + `manage:pos`，回當前 `{ tenantId, userId }`。UI 用此穩定身分隔離 browser 意圖，不能用輪替 token 作紀錄 key。v1 保留原 tenant:user 儲存鍵；名稱缺失、空白或含分隔符時不可建立／查回意圖。命令查回只在同一活動身分、原 commandId、原 payloadHash 全部符合時自動確認。其他 command 即使購物車完全相同也不能銷案，未支援的回應狀態應保持凍結。這是瀏覽器操作員邊界；既有 v1 API 的授權仍為 tenant + manage:pos，未宣稱同店後端逐收銀員擁有權。
- UI 首次 POST 前必須成功保存 frozen payload／commandId；unknown 保留草稿與持續可見的恢復入口，refresh 後恢復為 unknown。409 保留證據。確認成功才清對應意圖；不得保存 PIN 或 token 到意圖紀錄。
- 此片不承諾不同 command 的唯一單號、business date、精確金額、歷史成本或退款對帳；不完成 #30/#29/#31/#37 或 G1/G2/G4，也沒有正式部署。

#### 原生 RC.2 交易查回與對帳

原生主機以 `PHARMACY_POS_DURABLE_RECOVERY=1` 啟用以下契約。登入後的 `GET /pos/checkout-context` 回傳 `checkoutRecoveryVersion: 2`、`canReconcileCheckout` 和 `checkoutDraftWatermark`。草稿建立時取得的簽章值綁定店、操作員與 PostgreSQL 快照。客戶端凍結交易時須保存該值，以便發現另一台裝置在此草稿開啟後完成並已讀取的相同購物內容。

| 路由 | 資料與結果 |
| --- | --- |
| `POST /pos/checkout-intents` | 送 `commandId, shiftId, payloadHash, payloadVersion, payload, draftWatermark`，可附 `observedTotal`。伺服器驗證本人班別與完整 payload 的既有正規化 hash。新保留成功才回 `canSubmit: true` 與一次性 `reservationToken`。結帳 POST 以 `X-Checkout-Reservation` 傳該值，body 沿用同一 UUID。查回、清單及重複保留只讀結果；伺服器僅保存票證摘要。第一個 POST 先持久標記 UNKNOWN，於銷售交易中一併提交原單與成功狀態。 |
| `GET /pos/checkout-intents`、`GET /pos/checkout-intents/:commandId` | 僅本人、本店可讀。清除瀏覽器儲存後可列出待辦與未讀成功；成功結果取自原始命令的收據，沿用其 hash。 |
| `POST /pos/checkout-intents/:commandId/identify` | 遇不同 UUID 的同內容候選，保留雙方 ID，回 `submittedCommandId, needsIdentification: true, canSubmit: false`。收銀員確認同一顧客時送 `originalCommandId`，別名成為唯讀連結。確認為另一筆新交易時，以原保留請求加 `distinctFrom`；伺服器再次核對候選集合。 |
| `POST /pos/checkout-intents/:commandId/review`、`/ack` | 前者接受 `shiftId, payloadVersion, payloadHash, reason`，可附原 payload 及顯示金額，匯入遺留 UNKNOWN 或 CONFLICT。後者只接受匹配原單的 `payloadHash`，回下一筆草稿可用的快照。 |
| `GET /pos/checkout-reviews`、`POST /pos/checkout-reviews/:commandId/resolve` | 本店受任主管／負責人以密碼登入，具 `manage:pos` 與 `manage:shifts`，逐案檢查實體付款、商品摘要及原單。送 `decision` 與必填 `note`。有原單時採 `ORIGINAL_VERIFIED`；無原單時可記錄 `NO_PAYMENT`（已確認未收款）或 `PAYMENT_VERIFIED`（已在外部核實收款，仍無系統原單）。三者均保留操作員、理由與原命令；對帳操作無收款、過帳、收據或庫存副作用。 |

保留摘要記載當時的商品／數量、付款方式與金額來源。顯示金額、型錄估算及申報的付款分項均與伺服器原單分欄。舊分頁對新候選送出未保留交易時，伺服器留下可查回的疑義紀錄並要求重載。若舊 ID 已有同操作員的同內容原單，僅取回既存結果。已知衝突或查無原單時禁止自動重送。查回某筆交易不會凍結其他不同內容的交易。

## 4. API 開發防呆規範 (Best Practices)
1. **輸入過濾 (Input Sanitization)**: 所有外部輸入 `body`, `query`, `params` 皆須經 Schema Validator (如 Zod, Class-Validator) 的過濾，防止 SQL Injection 與 XSS。
2. **分頁參數 (Pagination)**: `GET` 列表類型 API 強制支援 `?page=1&limit=20` 或 `cursor`，並限制 最大 `limit` (避免撈取整表拖垮 DB)。
3. **軟刪除判斷**: `GET` List 時預設過濾掉 `deleted_at IS NOT NULL` 的資料。

### 3.12 POS 分類列表

- `GET /pos/categories` 沿用 POS 的 auth + `manage:pos`，只讀取當前 tenant 的 ProductCategory。回 `{ success: true, data: [{ id, name }] }`，按 `name asc, id asc` 排序；無分類回成功空陣列。資料庫失敗維持錯誤回應，不偽裝為空清單。
- 分類列表不依商品搜尋、所選分類、商品數量或前 100 筆商品結果縮減，包含尚無商品的分類。不新增分類寫入、DB schema 或權限。
- POS 分類 query 按 authenticated checkout scope 隔離；搜尋或切換分類不改分類入口。初載、空清單、失敗各有明示，失敗可重試且保留已載入分類；全部商品與搜尋仍可使用。

### 3.13 POS 精準 SKU 查詢

`GET /pos/products/lookup?code=<literal SKU>` 沿用 auth + `manage:pos`。字串完全相符、tenant 隔離、無商品瀏覽上限，回既有 `PosProduct[]` envelope。既有 SKU 契約見 [pos-product-lookup.md](pos-product-lookup.md)。原廠碼／GTIN 使用獨立明確 namespace 的 `/pos/packages/lookup` 與 `/pos/packages/resolve`；商品對照維護使用 `/inventory/products/:productId/packages`。完整生命週期、權限、換算與錯誤契約見 [product-packages.md](product-packages.md)，架構見 ADR-024。


### 3.14 唯讀實體庫存對帳

`GET /inventory/stock-reconciliation?page=1` 沿用 inventory router 的 JWT 認證與
`read:products` 權限；service 必須取得目前 tenant，所有商品、批次及進貨查詢均限制
該 tenant。每列詳細的狀態、批次與進貨聚合範圍限於本頁商品。不接受查詢參數指定其他 tenant。

- `page` 未提供時為 1；提供時必須是無前導零的正十進位整數字串，範圍
  1–1000000。空字串、正負號、小數、空白、重複參數陣列及超限值均拒絕。
  `limit` 固定 50，不能由呼叫者變更。商品依 `name asc, id asc` 排序。
- 選填 `differenceOnly=true` 會先在整個 tenant 比較商品總量與全部批次數量合計，再分頁。
  沒有批次時其合計為 0。正差、負差均列入，所有批次狀態皆計算。
  省略或 `false` 會列出全部商品；其他值、空值或重複參數回 400。
- 成功回 `200`、`{ success: true, data: { total, page, limit, observedAt, expiryCutoff, data: [...] } }`。
  `total` 為目前 tenant 在所選條件下的商品總數；超出末頁仍回該總數及空陣列。
  分頁欄位在內層 `data`，不是頂層 `meta`。
- `observedAt` 是請求計算用時間的 ISO 字串，不是資料庫提交時間；
  `expiryCutoff` 是該時間所在 Asia/Taipei 日期的次日零時，以 ISO UTC 字串表示。
  到期當天已不可售：`expiryDate < expiryCutoff` 歸入 expired，合格量要求
  `expiryDate >= expiryCutoff`。
- 每頁 count、商品與聚合在同一 `RepeatableRead` transaction 中讀取。
  不同頁／不同請求不是同一全目錄快照；`observedAt` 也不是可續讀的快照憑證。

每列欄位：
| 欄位 | 型別與語意 |
| ---- | ---------- |
| `id`, `sku`, `name` | 商品識別字串與名稱 |
| `stockUnitLabel` | 商品既有基本庫存單位標籤，string 或 null |
| `stockQuantity` | 商品既有帳量投影，number |
| `physicalBatchQuantity` | 所有批次 quantity 合計，包含隔離、阻擋、到期、零與負數，number |
| `difference` | `stockQuantity - physicalBatchQuantity`，保留正負號 |
| `batchCount` | 所有批次筆數，包含零／負數批次 |
| `releasedQuantity`, `quarantineQuantity`, `blockedQuantity` | 各狀態 quantity 合計；不再依效期或正數篩選 |
| `expiredQuantity` | 所有狀態中早於 cutoff 的 quantity 合計；與狀態欄重疊，不可再相加 |
| `eligibleReleasedQuantity` | RELEASED、quantity > 0 且 expiryDate >= cutoff 的 quantity 合計 |
| `negativeBatchCount` | quantity < 0 的批次筆數，不是負數量合計 |
| `untracedReceiptCount` | 該商品 type=IN 且 batchId=null 的進貨 movement 筆數，不是進貨量 |
| `reservedQuantity`, `availableQuantity`, `historyComplete` | 固定 null，代表未知，不能解讀為 0、false 或已完成對帳 |

所有數量沿用基本庫存單位，數值／計數以 JSON number 回傳；沒有符合批次的聚合為 0，
但沒有批次／進貨紀錄不代表歷史完整。聚合、累計或差額無法以 JavaScript safe integer
精確表示時，整個請求失敗，不回傳四捨五入結果或局部成功。

錯誤沿用全域 error envelope：
- `400 BAD_REQUEST`：page 格式／範圍或 differenceOnly 值錯誤。
- `401`／`403`：未通過既有認證／讀取權限；不回傳對帳資料。
- `422 VALIDATION_FAILED`：對帳數量或計數超出安全整數範圍。
- 既有 rate limit 與非預期資料庫／伺服器錯誤照常處理，不偽裝為成功空清單。

此端點只執行讀取，不新增、更新或刪除業務資料，不執行管理用 SQL diagnostic，
不修正商品投影、不建立開帳批次、不做庫存過帳／migration。帳量與批次量相等不證明
實體盤點或歷史完整；eligibleReleasedQuantity 不是預留扣除後的 available-to-promise。
既有管理用 provenance preflight、完整 ledger／writer cutover、實體退回、multi-bin
及 #29/#31/#37 的完整 G2 驗收仍是獨立工作。

契約來源：`backend/src/modules/inventory/stock-reconciliation.service.ts`、
`stock-reconciliation.controller.ts`、`inventory.routes.ts`；
mocked 邊界測試及隔離 HTTP/PostgreSQL 測試分別為
`backend/src/modules/inventory/__tests__/stock-reconciliation.test.ts` 與
`backend/src/__tests__/stock-reconciliation-http.integration.test.ts`。



## Shift close and daily settlement confirmation

`PATCH /shifts/:id/close` 與 `POST /daily-settlements/:id/confirm` 沿用
`manage:shifts`、原請求欄位及成功回應。資料不存在或屬於其他 tenant 時回 `404`。
首次讀取已關班／已確認時仍回 `400`；若讀取後狀態改變，條件更新未命中則回
`409 CONFLICT`，不覆寫先完成的交班金額、備註、時間或日結確認時間。
成功關班以讀取時的班別狀態作更新條件；日結確認只更新 `confirmedAt = null`
的資料。兩者均在同一更新條件中限制目前 tenant，其他資料庫錯誤不自動重送。
收到衝突後應重新讀取現況，不將失敗回應視為可另覆寫的授權。

此修正不決定退款歸屬日、付款方式分攤、gross/net、捨入或容差，也不改日結金額。
`settlement-transition.test.ts` 為 mocked persistence 回歸；真 HTTP／PostgreSQL
競爭與付款對帳須另行驗收，不能由此測試宣稱完成。

### Wave 2：交易退款與舊版日結相容（TEST_ONLY）
- 舊版建立日結的總額與支付方式金額接受負值（例如本班無銷售、僅支付前班交易的退款）。單數仍須為非負整數；供應商批次、退貨入庫或退款分攤政策不因這項修正而改變。
- 班別報表的支付方式金額為本班淨額。原班保留實收，退款歸至實際過帳班別與台北營業日；只有現金退款影響實體錢櫃。欠缺或無法核對原始支付事實時須回到核對流程，不依訂單的主要付款方式推猜。
- 月現金流仍是全付款方式的估算：已過帳退款納入過帳月份的營業流出，不另算成原月份退款，也不能當作實體錢櫃金額。無可信退款事實的歷史退款標為待核對。

## Private receiving drafts (candidate, no posting)
All routes below use the existing `/api/v1/admin` mount, authenticated active actor and backend tenant context. No client actor/tenant parameter can choose an owner. Reads require `read:products`; PUT also requires `create:products`. Responses use `{success:true,data:...}` and `Cache-Control: no-store`.

- `GET /receiving-drafts?page=1`: private summaries `{id,title,revision,updatedAt}`, fixed50 page with `{data,total,page,limit,tenantId,ownerId}`. Page is positive integer <=1000000.
- `GET /receiving-drafts/:id`: head `{id,tenantId,ownerId,revision,updatedAt,payload}`; missing or other-owner ID returns404.
- `GET /receiving-drafts/:id/history?page=1`: private revision metadata `{revision,createdAt}[]`, fixed50 descending.
- `GET /receiving-drafts/:id/history/:revision`: immutable payload snapshot in the head response shape. Read-only; no restore/delete endpoint.
- `PUT /receiving-drafts/:id`: `{expectedRevision,payload}`. Expected0 creates a client UUID; otherwise conditional update only the exact actor/tenant/revision. A duplicate create/stale version is409, inaccessible existing ID404. Payload is strict `{title,lines}` with title1..120, at most100 unique UUID lines `{id,fields,reviewed}`; fields retain raw productId/baseUnit/batchNumber/expiryDate/quantity/note and optional orderedQuantity/quarantineQuantity/rejectedQuantity/packageDescription/unitCost/sourceReference. Incomplete fields can be saved unchecked; checked lines require valid full date, nonzero decimal quantity and required identifiers. Unknown keys, invalid payload or nonlocal product reference400.

After unknown PUT response, GET the same ID. Identical payload confirms saved content without another PUT. Otherwise explicitly compare before saving against a newer revision. Only an unsaved expected0 draft with GET404 may retry the same ID. This API never posts receipts, releases stock, converts units or writes accounting entries. The additive schema remains a candidate; production migration is not part of this change.

候選的 [本機辨識工作](receipt-ocr-jobs.md)沿用原圖路徑。由本人查詢、送出或取消，完成後手動開啟建議，所有核准與過帳維持獨立。


### POS 商品實體量與合格批次量

`GET /pos/products` 與 `GET /pos/products/lookup` 的商品資料新增
`eligibleReleasedQuantity` 整數欄位。後端在同一份 PostgreSQL 快照讀取
`stockQuantity` 帳面實體量，以及同租戶、同商品、正數、已放行且晚於台北當日效期的批次餘量合計。
清單的既有 `inStockOnly=true` 仍依帳面量篩選，因此全數隔離的正庫存商品可以被找到。
櫃台可核對例如帳面 10 件、可出庫候選 0 件。掃碼或點選入車時，兩個已知數量取較小值。
舊回應缺少新欄位時顯示合格批次量待查。候選量使用當店合格餘額減保留，排除已停用的庫位。結帳交易內重驗批次、效期、庫位與保留量。歷史無庫位仍依原 POS 規則，不能指派給新保留。

### 單筆預訂保留與分次交付（#191，ADR-030）

以下路徑以 `/api/v1/admin` 為根，`ops` 代表 `/inventory/operations`。UUID 正規化為小寫。每次核對當前使用者、租戶、門市、`read:products`、`read:orders`。數量為正整數基本單位，時間為 UTC 毫秒 ISO 字串。以伺服器的台北日期判斷批次，效期當日禁售。查詢只供目前使用者，不快取。

| 路徑 | 輸入與結果 |
| --- | --- |
| `POST ops/reservations` | 每次含全新 `commandId`、穩定需求行 `reservationId`、`action`、1–500 字 `reason`。原意圖重送沿用同鍵。成功回 200 與凍結的 `commandId, reservationId, revision, action, units, remaining, delivered, expiresAt, orderId`。 |
| `GET ops/reservation-commands/:commandId?action=RESERVE` | 原動作必填，讀取須有該動作權限。同人同店同動作才回 `SUCCEEDED`、`payloadHash`、`resultVersion=2` 和 `result`，否則 `UNKNOWN` 或拒絕。使用既有 `executeScopedCommand` 的排序 JSON 雜湊，含 scope、kind=STOCK_RESERVATION、版本、expectedRevision、commandId、payload，建立時 expectedRevision 為 0。 |
| `GET ops/reservations` | 可傳 `productId`、`state=open\|due\|all`、`after`。預設所有仍占用的項目，含逾期未釋出。回 `scope`、`policy` 權限提示、最多 25 筆 `items` 及下一頁 `after` 或 null。列含商品、基本單位、當前牌價、顧客 ID、批次與效期、庫位、餘量、版本及 `due`。第 2 版加上 `availabilityVersion=2`（保留原 v1 傳輸版本欄位）、`observedAt`（UTC 毫秒）、`filter` 原條件及逐行 `stockEligible`。相同快照用保留 ID 升序及排他游標。 |
| `GET ops/reservations/:reservationId` | 回 `line, history, hasEarlier, beforeRevision`。僅回顯示及逐單核對用欄位，排除操作人、自由文字原因、命令號與內部餘額鍵。版本倒序，最多 100 筆，以 `?beforeRevision=N` 查嚴格小於 N 的記錄。 |
| `GET ops/reservation-replay/:productId` | 僅需 `read:products`。逐餘額回 `stored, rebuilt, difference` 整數字串及 `trailMatches`，不回顧客資料。不一致時 `matches=false`，不自動修復。 |
| `POST /pos/reserved-checkouts` | 另需 `manage:pos`、`update:orders`。嚴格 `payloadVersion:3`、`commandId, reservationId, expectedRevision, customerId, shiftId, paymentMethod, expectedAmount`，`cartItems` 恰一筆 `{productId, quantity}`。金額字串最多整數 8 位、小數 4 位，去除小數尾零後比價及雜湊。無折扣、拆付或包裝換算。201 回原 POS 訂單、付款與 `reservation` 交付回執。 |
| `GET /pos/reserved-checkouts/:commandId` | 同操作者、同門市、同版查回 `SUCCEEDED`、原雜湊與訂單，或 `UNKNOWN`。恢復暫停僅額外授權的 POS_CHECKOUT 原案可查。與 v1/v2 使用同一命令唯一鍵，禁止跨版取件。 |

`RESERVE` 另需 `create:orders` 及 `customerId, productId, batchId, stockLocationId, quantity, expiresAt`。其餘操作另需 `update:orders` 和 `expectedRevision`。續期 `RENEW` 傳更晚的 `expiresAt`，釋放 `RELEASE` 傳 `quantity`，`CANCEL` 或 `EXPIRE` 僅釋放餘數。`ACK` 必須指向本行已交付的 `orderId`，只記收訖。`FULFILL` 僅由已付款的 v3 交易建立。新保留須有已啟用的第 2 代單一過帳機制。

[保留專用 OpenAPI](../../packages/contracts/src/v2/reservations.openapi.json) 的七個操作取自 [庫存](../../packages/contracts/src/v2/reservations.ts)及 [v3 單次交付](../../packages/contracts/src/v2/reserved-checkout.ts) 的執行期契約。Admin 與 POS 共同讀取同一頁資料。查詢權限與欄位投影仍由後端決定。清單沒有授權過帳的效力。

`stockEligible` 只代表該行未到期的保留在快照中仍有同店同批同庫位放行餘額、庫位及門店有效且尚未到台北效期日。它不計算一般可承諾量，也不代替交付授權。封存庫位仍可查歷史、釋放、取消、處理逾期及確認既有收訖。舊版頁面可查，但沒提供這項判定時不引導續期或新交付。查回原回執不再檢查當前庫位或售價。

逾期或狀態衝突 409，權限不足 403，找不到本店明細 404，格式錯誤 400。逾時與不明結果只查原鍵，不能猜測未成交或換鍵。保留狀態改變不重寫已完成的出庫或付款。

### Checkout command version compatibility

The original POS checkout accepts its unversioned v1 payload and explicit integer 1 for version, payloadVersion, resultVersion or schemaVersion. Other values fail validation before
posting. Version markers do not alter the frozen v1 hash. An unreadable or
unsupported local intent keeps its original storage entry and holds submission.
Command HTTP errors, including authentication and validation responses, keep the legacy code/message and add `error.command`,
containing a server-generated requestId, outcome, category and retryability.
Clients can consume the legacy HTTP status when a v1 server or earlier middleware
returns no command metadata. Success decoding checks the envelope, known result version, order identity, amount, and every item before clearing the local intent. Recover an uncertain outcome with the original key.

[OpenAPI command components](../../packages/contracts/src/v2/command.openapi.json)
define the additive error and future decimal wire types. Decimal strings are
canonical, signed, and bounded to 64 characters for transport. Quantity additionally
requires the caller's explicit unit/precision map. Operation-specific approval,
rounding and limits belong to #185. These components do not advertise a v2
posting URL. Run `node scripts/architecture/generate-command-contract.mjs --check`
from repository root to check backend artifacts against shared consumers.

The v1 inventory reconciliation operation is defined in `packages/contracts/src/v1/stock-reconciliation.ts`.
Admin validates each response and its requested page. The backend projects the same public row fields before sending them.
Pages are ordered by product name and ID inside one repeatable-read snapshot. The observation time applies to that request.
Run `node scripts/architecture/generate-stock-reconciliation.mjs --write` from the repository root after a contract change.

For #182 this route directly uses Zod 4.6.7 (MIT), already used in the backend, for runtime validation and its JSON Schema export.
The source is [colinhacks/zod at b500a2e, src/v4/classic/schemas.ts](https://github.com/colinhacks/zod/blob/b500a2ee95134f81d74da7911d7378dd2853d042/packages/zod/src/v4/classic/schemas.ts).

### 庫存過帳工作區讀取

`GET /api/v1/admin/inventory/operations/workspace` 保留原網址和成功外層 `{ success: true, data }`。以 [共用 Zod 來源](../../packages/contracts/src/v2/stock-workspace.ts) 產生 [OpenAPI 3.1](../../packages/contracts/src/v2/stock-workspace.openapi.json) 及後端獨立建置副本。使用現有 Zod 4.6.7（MIT），沒有新增外部移植碼。這次只遷移讀取，沿用 ADR-027 的身分與 ADR-029 的收貨來源及流水界線。

僅接受各一次的選填 UUID `productId`、`orderId`，統一小寫。重複、未知鍵與無效值回 400。未登入回 401。以登入者所屬主店為限，使用同一個 Repeatable Read 快照重新核對有效成員、目前權限與登入憑證允許範圍。缺 `read:products` 或無訂單權限卻指定 `orderId` 回 403。成功回應為 private、no-store。投影不一致時停止回傳資料並回 500。

- `schemaVersion: 2` 為此次讀取格式。`scope` 指明租戶、店與操作者，`filter` 回傳這次的兩個篩選，未指定為 null。`observedAt` 為資料庫交易開始的 UTC 時刻。這是查詢快照，不保證稍後仍能出庫。
- 有效庫位依代碼、ID 由小到大。餘額依 ID 由小到大取前 200 筆。訂購行、出庫分攤、實物退回、成本層及過帳流水各依建立時間、ID 由新到舊取前 100 筆。`hasMore` 為這六組各自授權範圍內是否另有資料。多取的一筆不輸出。庫位全列，核准與交貨依可見訂購行全列，按建立時間與 ID 降冪。分錄依可見流水全列，按 ID 升冪。沒有下一頁參數。不可加總這些資料推估全店帳量或可售數。
- `productId` 選商品及關聯單據。`orderId` 只限出庫分攤及可見分攤的退回紀錄。原分攤的已退數量採該分攤在本店的全部退回。若分攤還有其他資料，清單不涵蓋未顯示分攤的退回。
- 無 `read:orders` 時分攤、退回為空，流水只列 RECEIPT_DELIVERY、INITIAL_RECEIPT、LOT_STATUS_CHANGE、OPENING。有 `create:products`、`update:products` 或 `read:reports` 才可見四位小數字串成本。其餘角色的核准成本為 null，成本層為空。受限制空清單不能視為無交易或零成本。
- 既有 `expiryDate` 為 UTC 時刻，新增 `expiryDay` 為後端依台北日曆計出的日期，未知為 null。新版在兩端以 Asia/Taipei 時區核對時刻與日期是否相符，矛盾時整份拒絕。舊格式若附加效期日則忽略，仍保留原 UTC 欄位。`lotStatus` 與 `disposition` 分別表示批次狀態與餘額處置。保留餘額 ID、店別、批次與庫位代碼供既有窄讀者識別。沒有擴充可售量算法。
- 核准 `sourceRevision` 沿用選填規格，只輸出本人核准的有效 `rd1` 草稿行連結。原核准的 posted 來自同一快照的交貨，未顯示不能用來判斷可再收貨。手輸來源、核准人、原因、註記、命令、其他內部欄位不向讀者轉傳。最後檢查仍在既有命令交易內。
- 讀者丟棄新增的未知欄位。無版本的舊回應仍須通過原身分、篩選及欄位核對，缺少的時標和截斷狀態保持未知。未支援的版本、錯誤範圍與不一致資料不開啟提交，保留原待核命令。重現方式見[測試說明](../verification/stock-workspace/README.md)。

### 門店營業日明細與確認

`GET /api/v1/admin/daily-settlements/v2/store-days/:day?page=1` 需要 read:shifts，從已驗證的門店 scope 選取付款與退款。day 是台北 YYYY-MM-DD；每頁 50 筆，依交易時間、事實種類及識別碼排序。金額為十進位字串，無法對帳的淨現金為 null。日期與篩選同時適用於統計及明細。已結算的查詢固定回傳原快照，changedAfterClose 指示後續差異。

`POST /api/v1/admin/daily-settlements/v2/store-days/:day/close` 接受 `{fingerprint}`，需要 manage:shifts。只有明確啟用 TEST_ONLY_V1 的隔離測試環境可以過帳。資料已改變、先前確認的版本不同或待核對時回 409；相同指紋重送回原快照。庫存異動與日結為不同來源紀錄。

### 已過帳毛利與庫存月報

`GET /api/v1/admin/reports/posted-margin?period=2024-02&sort=margin&page=1&limit=25`

沿用 starter 方案與伺服器已驗證的門市身分。需同時具備 `read:reports`、`read:products`、`read:shifts`。必填台北營業月 `period=YYYY-MM`，不得晚於當月。排序可用 `margin`、`revenue`、`quantity`、`capital` 或 `inactive`，預設毛利遞減，同值按 SKU 和商品 ID，缺值排最後。頁碼 1 至 1,000,000，每頁 1 至 100 項。重複參數、額外門市識別碼和不合法範圍回 400。缺授權回 401 或 403。回應標示 `private, no-store`。

[回應契約](../../packages/contracts/src/v2/posted-margin.ts) 包含 `basis=POSTED_V1`、選取條件、`observedAt`、曆月是否已結束的 `complete`、商品總數、全選取範圍的 `summary` 及本頁 `items`。每次請求讀取一個交易快照。金額、數量、周轉及百分比使用十進位字串。金額精度至四位，毛利率至兩位，周轉至四位。缺證據、未結月指標或分母無效時相關欄位為 `null`。商品欄位只有合計，不回傳成本來源 ID 或外店資料。現行回應只標示 `basis=POSTED_V1`。消費端拒絕混入未約定的 `version`、`schemaVersion`、`resultVersion` 和 `payloadVersion`，也拒絕同時含有成功結果與錯誤的回應。

`quantity` 僅計可連回商品的售出量。同店當月有原單缺少商品行時，無法從零筆可連結銷售判斷有期初期末存量的商品是否整月未售。這類商品及全店的 `inactiveCapital` 為 `null`，保留可確認的庫存資金。已知售出的商品仍可列未售資金 `"0"`。

`store` 提供當前門市的 `name`、`code`。`days` 依台北日期遞增，至多 31 日，只列有交易、未核對原單或關帳的日期。各日提供 `businessDate`、`paid`、`paidBack`、`netCash`、`unresolvedOrders`、`closeStatus`。狀態為 `MATCHED`、`CHANGED` 或 `UNCLOSED`，收付款未解時現金淨額為 `null`。逐日合計和月摘要來自同一筆查詢，不傳日結原始事件。

同一路徑、相同查詢參數可傳入以下兩個標頭，要求下載本頁 Excel。一般 JSON 讀取消費者不需傳入。

```text
Accept: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet
X-Posted-Page: <上次 JSON data.pageFingerprint 的 64 位小寫十六進位值>
```

下載每次重新檢查原讀取權限、重查報表。指紋比對同一讀者、租戶、門市、查詢、本頁商品與全店和逐日摘要，不含觀測時間。比對用途不賦予任何存取權限。缺漏或不合法的標頭組合回 400，資料或範圍改變、空頁回 409 `POSTED_PAGE_CHANGED`。欄位無法完整寫入時回 422。成功回 200、相同 `X-Posted-Page`、上述 XLSX 媒體類型及 `Content-Disposition: attachment`，檔名為 `posted-margin-YYYY-MM-排序-p頁碼.xlsx`。檔內金額與 SKU 以文字保存，未知數值空白，摘要與逐日涵蓋全店，商品只含所選頁面。

`reconciled` 表示收付、原單及既有日結快照核對相符。另看 `matchedDays`、`changedDays`、`unclosedDays`、`unresolvedOrders`、`missingProducts` 和 `stockMismatches` 以區分已關帳、差異與缺證。毛利和資金口徑見 [ADR-031](../adr/adr_031_posted_margin_evidence.md)。舊 `/reports/margin`、`/reports/sales-ranking` 仍為目前成本估算。

`summary.pendingUnpaidOrders` 單獨計算所選台北營業月、同店已出庫但尚無收款紀錄的待處理訂單數。同一張單跨商品、批次及分頁只算一次。此數字與日結的 `unresolvedOrders` 分開，沒有訂單明細、客戶資料或新的讀單權限。即使日結相符，只要仍有這類原單，`reconciled` 就是 `false`，全店收入及毛利為 `null`。

### Version 2 POS partial refunds

The three endpoints under `/api/v1/admin/pos` use the published
[`@pharmasaas/contracts/v2/refund` schema](../../packages/contracts/src/v2/refund.ts).
Each requires live store membership and both `manage:pos` and `register:refund`.

| Method and path | Behavior |
| --- | --- |
| GET `/orders/:orderId/refund-options` | Returns the posted currency and policy, order revision, remaining amount, original line IDs with remaining quantities and net amounts, and original payment IDs, methods and balances. |
| POST `/refund-commands` | Accepts a UUID commandId, payloadVersion 2, expectedRevision, orderId, orderItemId, paymentId, amount, quantity, reason and policyVersion. A 201 carries the original command identity, payload hash, resultVersion 2 and stored receipt. |
| GET `/refund-commands/:commandId` | Recovers that store and actor's original receipt or returns UNKNOWN. Query after an interrupted response and reuse the same frozen ID and payload. |

New posts require `NODE_ENV=test` and `PHARMACY_FINANCE_PROFILE=TEST_ONLY_V1`. A new
checkout in this profile allocates the exact order net in cart order, persists each
line's share at four decimal places, and checks split tenders against the total.
Inputs that exceed the persisted precision are rejected. The v1 sale response
and hash retain their published shape. The refund policy accepts one original
line and one original tender per command, for an entire number of stock units.
The amount must match the selected quantity's share of that line's remaining net
at the same precision and fit the tender's remaining balance. Each success raises
the order revision by one. The posting actor must have exactly one open shift at
the store. The refund records that shift in its fact and receipt. Stale revisions, changed payloads and mismatched
allocations return 409. The financial event records its actual Taipei calendar
date. A refund updates the payment status and leaves stock entries and original
payments intact. A missing policy snapshot requires review. The legacy full-refund
endpoint rejects versioned sales, including after a policy change. These endpoints
record local financial facts. Production policy approval and provider transactions
remain separate gates.

### 指定包裝的 POS 結帳與查回

`POST /pos/package-checkouts` 使用 `payloadVersion=2`。選包裝的明細同時傳入 `packageRevisionId`、正整數 `packageCount` 與基本單位 `quantity`，同一購物車可包含獨立的散裝行。系統在結帳交易內核對換算並保存原版次、包數、單位及比例。已停用或數量不符的版本拒絕整筆交易。`GET /pos/package-checkouts/:commandId` 依原門店與操作員查回，收據沿用原有格式。相同命令重新傳送會回傳原始收據。契約見 `packages/contracts/src/v2/package-checkout.openapi.json`。

包裝結帳與查回共用[獨立相容性基準](package-checkout-compatibility-baseline.json)，取自 [535e64b 的公開契約](https://github.com/skydreamer0/startup/blob/535e64b2703ff50d46bb77bc79241201bcb41ab6/systems/enterprise-admin/packages/contracts/src/v2/package-checkout.openapi.json)。從專案根目錄執行 `node scripts/architecture/check-v1-compatibility.mjs`，核對已發布的操作與元件。`checkout-openapi.ts` 只產生現行規格，不更新此基準。規格檢查無法驗證執行中的庫存換算、重送或跨版付款，需要另外實測。

# 32b_Database Schema Definition

Current batch audit persistence is defined by Prisma `ProductBatchChange`, ADR-020/021
and migration `20261009120000_product_batch_changes`. It is append-only, has no
updated/deleted fields, and restricts tenant/product/batch/actor parent identity
changes or deletion. Its JSONB snapshots and INITIAL_RELEASE nonexistence contract
are documented in `../api/batch_field_audit.md`. No existing stock/history is backfilled.

## 1. 概覽與選型 (Overview & Tech Stack)
- **Primary Database**: PostgreSQL 15+ (符合企業級關聯式查詢與事務 ACID 需求)
- **Cache / Session Store**: Redis 7+ (用於 Token Whitelist/Blacklist、Session 緩存、熱點報表數據)
- **ORM / Query Builder**: Prisma ORM 或 TypeORM (推薦 Prisma以獲得完整 Type-Safety)
- **命名規範**: 
  - Table / Entity: `snake_case` (小寫單數或複數依團隊規範，此處採小寫複數如 `users`)
  - Column: `snake_case` 
  - Primary Key: `id` (使用 `UUIDv4` 或 `ULID` 以防猜測與分散式擴展)

## 2. 核心共同欄位設計 (Common Fields)
以下領域表格原為設計示意；欄位存在與否、是否可更新及資料型別，以實際 migration 為準。不是每張表都有 `created_at`、`updated_at` 或軟刪除欄位，時間戳也**不全是帶時區**。不可變流水／審計表不得套用通用更新或刪除模型。

### RC.2 時間契約：不能只看 Prisma 的 DateTime

建庫核對：原生 PostgreSQL 15、由空庫套用本版所有 migration；[完整欄位型別與預設值](timezone-column-inventory.tsv)來自 `information_schema.columns`，不包含交易資料。`timestamptz` 是時間點；`timestamp without time zone` 只存年月日時分秒；`date` 是日曆標籤，不是午夜時間點。一個日期是否屬於營業日，以 Asia/Taipei 與該業務規則決定，不隨 Node 或資料庫主機所在地改變。

| 實際欄位與儲存型別 | 業務語意／讀寫 | 驗證與界線 |
|---|---|---|
| `product_batches.expiry_date`、`receipt_approvals.expiry_date`、`sale_batch_allocations.expiry_date_at_sale`: timestamp(3) without time zone | 效期是**台北日曆日**；現有欄位保留原 ISO 對應的 UTC 時值。相同印刷日可接收同批號，入庫觀察與原批號都保留原值，出庫快照不覆寫。 | `src/lib/inventory-posting.ts`、`batch-expiry.ts`：到期當天不可售。同日不同時值、不同日拒絕、原單重播及 FEFO 分攤，以真 DB + HTTP 驗。 |
| `orders.created_at`、`inventory_transactions.created_at`、`product_batches.received_at`: timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP | 在測得的 Prisma POS 結帳、正式收貨、庫存異動路徑，讀回值落在實際請求時窗，依 UTC 解讀。POS 訂單日另有專用營業日欄位。 | `scripts/timezone-stock-cell.ts` 同時直接省略 SQL 欄位插入：資料庫預設寫**連線時區牆上時鐘**，Prisma Date 讀回卻當 UTC。不能據此推定歷史曾被這樣寫入，更不可批次校正。新增 raw SQL writer 須明確寫 UTC。 |
| `orders.business_date`（可 null）、`refund_facts.business_date`、`store_day_closes.business_date`: date | 營業日標籤，由核准交易流程寫入；退款歸實際退款日，不反覆歸回銷售日。舊訂單無標籤才依既有日期規則回退。 | `src/lib/business-day.ts`、`src/application/refund/refund.service.ts`、`scripts/store-trial-journey-fixture.ts`；不回填未知歷史。 |
| `shifts.opened_at`、`shifts.closed_at`: timestamp(3) without time zone | 班別開始／結束是時間點；`opened_at` 有資料庫時間預設，`closed_at` 可 null。 | `src/lib/shift-cash-reconciliation.ts` (#286)；班別時間由主流程寫入，raw SQL 半開區間必須使用顯式 UTC 邊界。 |
| `refund_facts.occurred_at`、`store_day_closes.recorded_at`、`stock_entries.created_at`: timestamptz(3) | 正式退款、關帳及庫存流水的實際發生／記錄時間；與營業日標籤並存。 | 已查回 migration 型別；不同營業日的財務與庫存應依對應流程分別衡量。 |
| `daily_settlements.date`: timestamp(3) without time zone | 舊日結紀錄，不與新版 `store_day_closes.business_date` 視為同一來源。 | 型別已查回，不據此認定歷史寫入者、時區或日結金額完整；不要批次重算。 |

參數檢查：Prisma raw template 綁定 JS `Date` 的 `pg_typeof` 是 `timestamp with time zone`。較舊的 UTC 無時區欄位與它直接比較會讓 PostgreSQL 依 session 時區解釋欄位。`eligible-stock.ts`（扣除保留量）、`stock-reconciliation.service.ts`（未扣保留量）只在參數端使用 `::timestamptz AT TIME ZONE 'UTC'`，並保留原欄位及兩種數量定義。不得把這條轉換套到真正的 `timestamptz`、純日期或來源不明的歷史欄位。

從乾淨合成資料庫重產型別清冊的唯讀 SQL：

```sql
SELECT table_name, column_name, data_type, datetime_precision, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'public' AND (data_type LIKE 'timestamp%' OR data_type = 'date')
ORDER BY table_name, column_name;
```

### 本機背景工作（候選）

`20261212140000_scoped_local_jobs` 採 PostgreSQL 15 原生 SQL。`receipt_ocr_jobs` 依原圖與前序去重，以時間區間排除重疊租約。`receipt_ocr_proposals` 按工作保留唯一、唯讀的私人辨識建議。`receipt_device_intents` 保留裝置交付意圖，未知結果禁止重送。三表啟用強制列級隔離，新增時間欄位均為 `timestamptz(3)`，不回填歷史交易。詳見 [ADR-032](../adr/adr_032_scoped_receipt_jobs.md)。

## 3. 核心領域模型 (Core Domains)

### 3.1 身份與權限驗證 (IAM & RBAC)

**Table: `users` (後台管理員/使用者)**
| Column Name             | Type         | Constraints                | Description                                         |
| ----------------------- | ------------ | -------------------------- | --------------------------------------------------- |
| `id`                    | UUID         | PK                         | 唯一識別碼                                          |
| `email`                 | VARCHAR(255) | UNIQUE, NOT NULL           | 登入帳號/信箱                                       |
| `password_hash`         | VARCHAR(255) | NOT NULL                   | 雜湊後密碼 (Argon2 / bcrypt)                        |
| `full_name`             | VARCHAR(100) | NOT NULL                   | 顯示名稱                                            |
| `status`                | VARCHAR(20)  | NOT NULL, DEFAULT 'active' | 狀態: `active`, `suspended`, `pending_verification` |
| `last_login_at`         | TIMESTAMP(3) | NULL                       | 最後登入時間                                        |
| `failed_login_attempts` | INT          | DEFAULT 0                  | 登入失敗次數 (防暴力破解)                           |
| `totp_secret`           | VARCHAR      | NULL                       | 2FA (MFA) 密鑰，企業級標配                          |

**Table: `roles` (角色)**
| Column Name   | Type         | Constraints      | Description                                   |
| ------------- | ------------ | ---------------- | --------------------------------------------- |
| `id`          | UUID         | PK               |                                               |
| `name`        | VARCHAR(50)  | UNIQUE, NOT NULL | 角色代號 (如 `SUPER_ADMIN`, `CONTENT_EDITOR`) |
| `description` | VARCHAR(255) | NULL             | 角色說明                                      |
| `is_system`   | BOOLEAN      | DEFAULT FALSE    | 系統內建角色，不可刪除                        |

**Table: `permissions` (權限節點)**
定義到極細顆粒度 (Fine-grained)，對應 API Route 或 UI Component。
| Column Name   | Type         | Constraints | Description                                        |
| ------------- | ------------ | ----------- | -------------------------------------------------- |
| `id`          | UUID         | PK          |                                                    |
| `action`      | VARCHAR(50)  | NOT NULL    | 動作類型 (如 `read`, `write`, `delete`, `approve`) |
| `resource`    | VARCHAR(50)  | NOT NULL    | 資源名稱 (如 `users`, `products`, `orders`)        |
| `description` | VARCHAR(255) | NULL        | 描述 (如 "Create new products")                    |
*(需有 UNIQUE CONSTRAINT: `action` + `resource`)*

**Table: `role_permissions` (M:N 關聯)**
| Column Name     | Type | Constraints                | Description |
| --------------- | ---- | -------------------------- | ----------- |
| `role_id`       | UUID | PK, FK to `roles.id`       |             |
| `permission_id` | UUID | PK, FK to `permissions.id` |             |

**Table: `user_roles` (M:N 關聯)**
支援單一帳號多重角色。
| Column Name | Type | Constraints          | Description |
| ----------- | ---- | -------------------- | ----------- |
| `user_id`   | UUID | PK, FK to `users.id` |             |
| `role_id`   | UUID | PK, FK to `roles.id` |             |

---

### 3.2 系統安全與審計 (Security & Auditing)

**Table: `audit_logs` (操作日誌)**
用於法規遵循(Compliance)與行為追蹤，寫入後不可改(Immutable)。高流量可考慮拋入 Elasticsearch 或 MongoDB。
| Column Name     | Type        | Constraints                | Description                        |
| --------------- | ----------- | -------------------------- | ---------------------------------- |
| `id`            | UUID        | PK                         |                                    |
| `user_id`       | UUID        | FK to `users.id`, NULLABLE | 觸發者 (若為系統自動觸發則為 NULL) |
| `action`        | VARCHAR(50) | NOT NULL                   | 動作 (如 `UPDATE_USER_ROLE`)       |
| `resource_type` | VARCHAR(50) | NOT NULL                   | 變更的資源類型 (如 `users` Table)  |
| `resource_id`   | UUID        | NOT NULL                   | 被變更的紀錄 ID                    |
| `old_value`     | JSONB       | NULL                       | 變更前資料                         |
| `new_value`     | JSONB       | NULL                       | 變更後資料                         |
| `ip_address`    | INET        | NULL                       | 來源 IP                            |
| `user_agent`    | VARCHAR     | NULL                       | 瀏覽器或 Client 資訊               |
| `created_at`    | TIMESTAMP(3) WITHOUT TIME ZONE | DEFAULT CURRENT_TIMESTAMP | 實際 migration 不含時區；勿用連線時區推定歷史               |

## 4. 索引策略 (Indexing Strategy)
- **Primary / Foreign Keys**: 資料庫通常自動建立，確認關聯查詢效能。
- **Unique Indexes**: `users.email`, `roles.name`, `permissions(action, resource)`。
- **搜尋索引 (B-Tree)**: `audit_logs.created_at`, `audit_logs.user_id` (確保後台查詢日誌效能)。
- **複合索引 (Composite)**: 若有常見過濾條件，例如 `users(status, created_at)`。

## 5. 擴充建議
1. 若支援多租戶 (Multi-tenant B2B 架構)，所有主要資源表皆須加入 `tenant_id` 欄位並建立 Row-Level Security (RLS)。
2. 若涉及複雜組織架構，可導入 `departments` 或 `groups` 表，建立 User -> Group -> Role 的層級繼承授權模組。

## 6. 銷售批次過帳切片（2026-10-06 / ADR-014）

實際 schema 以 `backend/prisma/schema.prisma` 為準；migration 為 `20261006090000_sale_batch_allocations`。

- `product_batches.status` 是 `BatchStockStatus`：`RELEASED`、`QUARANTINE`、`BLOCKED`。既有／未指定批次預設隔離；數量原值保留，需確認後明確釋出。
- `sale_batch_allocations` 保存 tenant、order、order item、product、batch、OUT movement、正整數 quantity、出庫時 expiry snapshot 與 created_at。複合外鍵防止跨租戶、跨商品或錯誤訂單明細連結；一個明細對同一批次只能分攤一次。
- allocation 引用的批次／訂單／明細／movement 採 delete restrict。批次數量歸零仍保留來源追溯；目前不開放 allocation 更正／刪除 API。
- POS 與一般訂單在同一 transaction 寫入商品與批次扣量、訂單、movement 和 allocation。`Product.stockQuantity` 仍代表總實體 projection，包含不可售批次，不是 released availability。
- 舊單不 backfill 不明來源。空 allocation 是「未能追溯」，不可補造 lot。完整 immutable reversal、multi-bin、全 writer 一致性與重建仍在 #29。
- `backend/prisma/diagnostics/preflight-sales-stock.sql` 是只讀的商品／批次差異報表，兼容前後 schema。差異須盤點確認，不能用任意批次補平。

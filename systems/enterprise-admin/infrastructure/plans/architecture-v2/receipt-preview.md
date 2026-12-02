# 分次到貨與庫存 writer 核對

基準為 `09e42ef869af378e445850f7da1e8b3319f5a178`。本切片服務 #183、#187、#189、#190 的設計與 synthetic 驗收。狀態仍由 #37 與 ROADMAP 維護。

## 現行入口與切換邊界

以下路徑相對 backend/src；seed 與 migration 的離線效果另見同目錄 seed-migration-effects.json。

| 現行入口 | 主線行為 | 正式交易切換驗收 |
|---|---|---|
| modules/pos/checkout.service.ts、modules/orders/order.service.ts | 同一交易呼叫 lib/inventory-posting.ts 的 debitSale／recordSale。lib/sale-stock.ts 先鎖商品與扣實物，posting 再按資格與 FEFO 扣批次、寫 OUT 與 allocation。 | 在原 transaction 追加成本來源、庫位與 disposition；最後一件競爭、午夜等待及失敗回滾。 |
| modules/product-batches/product-batches.service.ts | 初次入庫走 receiveBatch，批次、商品與 IN 同交易。重複批號 409。初次放行另外驗權與留理由。 | 核准行、delivery 與 cost layer 落在同一筆交易；同 lot 追加、重送及不同 payload 衝突。 |
| modules/product-batches/batch-audit.service.ts、product-batches.service.ts | STATUS／EXPIRY／COST 經帶原因的批次 audit；一般 PATCH 拒絕。刪除僅限零量且無 posting 引用。 | 保存整批召回與局部 disposition 的區別；老成本、allocation 與流水可重現。 |
| modules/inventory/inventory.service.ts、csv.controller.ts、modules/excel/excel.service.ts | 商品從零建立；一般更新拒絕庫存欄位。CSV／Excel 的主檔匯入不得改既有存量。 | 繼續檢查匯入與主檔更新的存量不變量。 |
| modules/inventory/product-packages.service.ts | 編輯包裝與 stockUnitLabel 時更新商品 metadata；不寫實物數量。 | 核准 revision 與來源單位須可追溯。 |
| modules/receiving-drafts、modules/pos/checkout.service.ts 的 refundOrder | 私人草稿與金流退款各有自己的資料；正式收貨與實物退回須有獨立 command。 | 分清拒收與待驗、已退款與已收回。放行角色與經濟意義由 D01–05 核定。 |
| modules/inventory/stock-reconciliation.service.ts | 唯讀對帳現有商品與批次，合格量共用銷售的 eligibleSaleBatch。 | opening baseline、影子重建、既有差異、歷史未知庫位及未識別批次需保留。 |
| 移位、盤點、實物退回、局部放行 | 待建受控命令。 | 同店移位成對 entry、過時盤點版本拒絕、超退拒絕、未知批次隔離。 |

## 上游來源決定

採用分類為 1 既有套件、2 合法移植、3 參考後重新實作、4 比較後不採用。下表初步觀察的 ERPNext／Odoo／Medusa 對應 3，OpenBoxes baseline 與 Open mSupply inbound 工作流對應 4。收貨／退回領域由本案撰寫；本切片 1、2 各零。下列固定連結包含 repo、SHA 及實際讀過的路徑。

| 來源及授權 | 觀察與採用理由 | 產品位置 |
|---|---|---|
| [ERPNext stock ledger](https://github.com/frappe/erpnext/blob/8e298358239521f7151f24938d3945a594ea7542/erpnext/stock/stock_ledger.py)，GPLv3 | make_sl_entries 將憑證異動交給 stock ledger；重算與 valuation 另有路徑。本案保留來源與成本層，成本演算法待政策確認。 | #187 posting，#189 收貨來源 |
| [Odoo Community stock quant](https://github.com/odoo/odoo/blob/aca92441745ba17c0f07385921a0a81a607f4711/addons/stock/models/stock_quant.py)，LGPLv3 | quant 以 location／lot 組織實物與 reservation，available 另算。本案另要求門店、處置與整批資格。 | availableStockUnits、LotLocation |
| [OpenBoxes ProductInventoryTransactionService](https://github.com/openboxes/openboxes/blob/565c6786e50114dba1dbb25912b661469147707f/grails-app/services/org/pih/warehouse/inventory/ProductInventoryTransactionService.groovy)，EPL-1.0 | baseline 保存來源、facility 與當時可用項目。藥局的 legacy 差異需保留；opening snapshot 要可證明。 | #187 opening／reconcile，尚待 migration |
| [Open mSupply inbound validation](https://github.com/msupply-foundation/open-msupply/blob/e9e03362164360f3d53cd2b3f5cafdb1e9badb70/server/service/src/invoice/inbound_shipment/update/validate.rs)，MSUPPLY OPEN SOURCE LICENSE v2，限制受益群體 | 會核對單據、store、可編輯性與狀態轉移。本案將來源 revision 核對與數量拆分放在領域預覽。 | #189 receipt preview；正式核准仍須交易重驗 |
| [Medusa InventoryLevel](https://github.com/medusajs/medusa/blob/d33ce49461c1a90c2d5a8eb18fa330d1a43cd579/packages/modules/inventory/src/models/inventory-level.ts)，社群 MIT，另有 Enterprise 排除範圍 | 分存 stocked／reserved／incoming、另列 computed available。待到貨不算實物，保留已包含在實物。 | #187 availableStockUnits；#191 reservation 另案 |

### 指定版本與下游位置

| 採用分類與實際原始碼 | 查核與產品位置 |
|---|---|
| 3 參考後重新實作 · [ERPNext Purchase Receipt](https://github.com/frappe/erpnext/blob/9bab8ce692fe3e63094e61a65f9ea0fefd0c0095/erpnext/stock/doctype/purchase_receipt/purchase_receipt.py)，GPLv3 | 原單行與收貨連結，累計實收會使用 conversion_factor。previewReceipt 分開保存 delivery／line／revision／cost layer，未到貨沒有 entry；正式累計與換算屬 #185/#189。 |
| 4 比較後不採用 · [ERPNext stock ledger](https://github.com/frappe/erpnext/blob/9bab8ce692fe3e63094e61a65f9ea0fefd0c0095/erpnext/stock/stock_ledger.py)，GPLv3 | make_sl_entries 處理取消時會呼叫 set_as_cancel 標記舊憑證流水。本案 #187/#190 規格以具來源的反向 entry 更正，沒有採用改寫舊行的機制。正式沖銷仍待實作。 |
| 3 參考後重新實作 · [Odoo Community return picking](https://github.com/odoo/odoo/blob/d2b667470886d1e1d3e33d8a7e146951feda49e2/addons/stock/wizard/stock_picking_return.py)，LGPLv3 | 退回 move 設 origin_returned_move_id 並交換出入位置。previewPhysicalReturn 保存 saleId／allocationId，並將實際辨識 lot 與出貨批號獨立核對。 |
| 4 比較後不採用 · [Odoo Community product_expiry quant](https://github.com/odoo/odoo/blob/d2b667470886d1e1d3e33d8a7e146951feda49e2/addons/product_expiry/models/stock_quant.py)，LGPLv3 | upstream FEFO 以 removal_date、in_date、id 排序。現有 InventoryPostingService 已採本店效期、入庫時間與 id；preview 透過相同效期 cutoff 算資格。未改成本店需要額外管理 removal_date 的策略。 |
| 3 參考後重新實作 · [Open mSupply stock_effect](https://github.com/msupply-foundation/open-msupply/blob/e9e03362164360f3d53cd2b3f5cafdb1e9badb70/server/service/src/invoice/stock_effect.rs)，受限 MSUPPLY OPEN SOURCE LICENSE v2 | stock_effects 依單據類型和前後狀態決定增、減、沖銷或無效果。previewPhysicalReturn 與 previewInspectedRelease 分別表達實物回庫與處置轉換；退款無庫存 entry。未拷貝 match 表。 |

## 證據與缺口

純函式 fixture 驗收計畫 §7 的兩次 delivery。同批第一次 8 件（7 可售、1 隔離），第二次 2 件，各有獨立 delivery 與成本層，測資單位成本分別為 10／12。另驗拒收不入庫、不同庫位、保留量、整批封鎖與到期日切換。這些案例只計算預覽；來源 ID 參照完整性、核准與權限、單據累計與重送，均須由 #183–#186、#187、#189 在同一 PostgreSQL 交易處理。數量沿用現有整數基本單位。金額與來源單位的精確換算沿 #185。

退回與放行純函式另驗 §7 實物序列 8/7/1 → 5/4/1 → 6/4/2 → 8/6/2 → 8/7/1（實物／可售／隔離），並檢查來源 sale allocation、可退餘額、庫位、效期、整批封鎖、檢查許可與仍屬該退回件的隔離量。未知實物批號保留 null，阻止放行；同 lot 另一件待驗庫存仍在隔離。核准旗標僅代表已解析的測試輸入；正式 adapter 必須由後端驗權並讀取已核准檢查紀錄。

本切片沒有 migration 或正式寫入。§7 的正式銷售、部分退款、退回檢查與日結，§8 的跨交易競爭、斷線、原子回滾、持久化重送及設備門檻仍須以正式介面各自驗收。回退本切片可移除預覽與測試、還原 query predicate。

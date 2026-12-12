# 庫存讀寫與過帳核對

[逐檔索引](stock-paths.md) · [保留驗收 A](receipts/A.txt) · [合驗結果](integration.md) · [七套上游](upstream.md)

就現有第二代銷售入口，POS、包裝結帳與一般訂單共用 `InventoryPostingService.debitSale` 和 `recordSale`。**主線已經扣除 `reserved`**。[主線既有扣量](https://github.com/skydreamer0/startup/blob/535e64b2703ff50d46bb77bc79241201bcb41ab6/systems/enterprise-admin/backend/src/lib/inventory-posting.ts#L100-L150) 及 #297 讀取屬已交付範圍。#191 舊原型留下的失敗，發生在另一個版本和獨立資料模型。

[A 的實作](https://github.com/skydreamer0/startup/blob/447e5f775fdccc7af1fd306e8bd0c1e44b151690/systems/enterprise-admin/infrastructure/verification/stock-reservations/README.md) 把每筆承諾連到既有門市、商品、批號、庫位與放行餘額，增加不可變動作紀錄、目前版次、防重、查回與占用重播。一般銷售仍按效期優先，可用量只計一次。保留交付在同一交易中驗證本人、政策、期限、狀態和原位置，解除本次要交的件數後只允許原餘額出庫。任一付款、流水或分配失敗均回滾。沒有引入第二份獨立可售帳。

## 數量的讀者

| 場景 | 讀取與用途 | 限制與實測 |
|---|---|---|
| 商品清冊、舊低庫存篩選、儀表、銷速與匯出 | `stockQuantity` 是商品實物投影。舊 `inStockOnly` 只篩帳面大於零。舊安全量和速度估算仍有讀者。 | 不能用它承諾可售或自動補貨。主檔、儀表與舊推估未全改成工作台口徑。 |
| POS 目錄、精準 SKU、包裝候選 | `pos-catalog` 與 `product-packages.service` 使用 `eligibleStockByProduct`。[主線](https://github.com/skydreamer0/startup/blob/535e64b2703ff50d46bb77bc79241201bcb41ab6/systems/enterprise-admin/backend/src/lib/eligible-stock.ts#L8-L22) 按租戶、門店、放行處置及台北效期日，對合格列加總 `quantity − reserved`。[候選 A](https://github.com/skydreamer0/startup/blob/447e5f775fdccc7af1fd306e8bd0c1e44b151690/systems/enterprise-admin/backend/src/lib/eligible-stock.ts#L8-L24) 新增排除封存庫位。 | 可售與實體量分開。舊無庫位量仍按既有規則處理。新保留只能選已定位的庫位。 |
| 推薦、草稿、購物車 | 主線後端的推薦查詢先篩帳面正數。既有 [#248](https://github.com/skydreamer0/startup/pull/248) 收銀端在選取時重新查詢。[候選 A 的後端](https://github.com/skydreamer0/startup/blob/447e5f775fdccc7af1fd306e8bd0c1e44b151690/systems/enterprise-admin/backend/src/modules/analytics/pos-recommendations.ts#L38-L105) 再排除淨可售為零的商品，推薦資料仍含帳面量。新購物車取已知可售與帳面的較低值，無可售欄位的舊草稿可能只保有帳面上限。 | 在地掛單、舊草稿、前次查詢和畫面都不占用貨。實際結帳一律重新驗證。 |
| #297、#298 庫存工作台 | 一次核對實物、近效期、隔離、封鎖、占用、可售和異常。未能證明的值保留未知。D 讀當頁效期，J 僅對已知可售的選定商品試算。 | 現行查詢的 `safetyStock`、`reorder` 缺乏本店證據。使用者假設目標與公司正式門檻分開。隔離及保留不重複扣除。 |
| 工作區、重播與既有對帳 | G 的工作區以同一快照顯示本次 100／200 筆視窗和截斷。既有 v1 的 `reservedQuantity` 與 `availableQuantity` 保持 null。占用重播另核需求最後版本及餘額。 | 觀測差異保持可見，不用現值修寫歷史。資料缺漏不推論為零。 |
| 歷史月報、日結與訂單 | B 由原單、付款、退款、OUT 分配、實退與庫存流水讀入。占用改變可售量，實體仍在店內。未收款出庫單列。 | 後續進價或主檔調整不變更原單。缺成本或混層不猜測。日結現金與全部付款分別核對。 |

## 能改變事實的入口

| 入口 | 寫入邊界 | 驗收及保留工作 |
|---|---|---|
| POS v1、包裝 v2、一般訂單 | `checkout.service`、`order.service` 的原交易先鎖商品，核對批次與餘額，在放行列扣淨可用量，再記 OUT、庫位流水與逐行分配。一般訂單建立時已扣實物。[候選 A 的出庫](https://github.com/skydreamer0/startup/blob/447e5f775fdccc7af1fd306e8bd0c1e44b151690/systems/enterprise-admin/backend/src/lib/inventory-posting.ts#L116-L130) 加驗有指定庫位的餘額，跳過已封存的庫位。 | 同一庫位 11 件中保留 3＋4 件，POS 1、訂單 1、包裝 2 可出，下一次失敗。保留與 POS、訂單、另一保留競爭末件，各只有一方成功。 |
| 保留、修改與交付 | `reservations.service` 用 `lockProduct`、`changeReservation` 及原命令交易。v3 領貨回到同一 POS。確認只記簽收，不再扣貨。只釋出剩餘額，已交數量不復活。 | A、E、F 驗 7→4＋3、封鎖和停用、回應遺失、跨權限、原鍵查回、原位不同進價及逐次確認。未支援多行信用出庫、派送或處方核准。 |
| 到期 | #191 的明確單次程序按店和操作者查最新到期版本，最多 25 筆，經相同命令處理。每次重驗權限與復原限制。 | 逾時後不能交付，完成釋出前仍保持占用。中斷後由新程序查回，未安裝定時器。 |
| 新批、到貨與追加 | `receiveBatch`、`receiveDelivery`，原採購行、版本與核准連到各自收貨、實物處置、成本層及 Outbox。已拒收數量不進可售。 | #256、#259、#261、#266。草稿、原圖、OCR 與報表索引不能寫庫存。6＋4 與 8＋2 分開驗。 |
| 退回、處置與批號審計 | `receiveReturn` 只按原分配入隔離。`transferDisposition` 及 `disposeReturnedStock` 需另外授權。`changeLegacyLotDisposition` 處理既有批號。 | 金額退款不回補庫存，解除占用不會放行過期或封鎖品。正式試行不允許直接放行。盤點、移位和通用沖銷未交付。 |
| 主檔、匯入、包裝、批次刪改 | 新品從 0 開始，CSV／Excel、商品與包裝修改只可改資料。批次狀態與變更紀錄有獨立審計。刪除限零量且仍受歷史外鍵約束。 | 這些入口保留在寫入白名單，不能用模型名稱推定它們可直接改數量。 |
| 成本與背景工作 | B 的 SQL 在銷售分配寫入時留原成本證據，沒有第二份數量帳。C、H 的收貨索引與後續工作不覆寫交易。I 唯讀還原原圖。 | 索引補建仍須對版，過帳交易與工作重試分離。既有未留證成本不以今日價格回填。 |
| 安裝、種子、角色、移轉及診斷 | `preflight-*`、`inventory-shadow` 為觀測。開帳和 writer 切換是管理動作。建立首庫位不建立餘額。本輪合成庫以外未執行此類變更。 | 未改正式角色、正式資料或 generation。#29 和 #187 仍需舊資料逐路徑切換核銷。 |

## 這份盤點能證明什麼

- [讀寫索引工具](../../../../../../scripts/architecture/verify-stock-paths.mjs) 只讀指定 Git 物件。後端庫存、批號、目錄、訂單、收銀、收貨草稿目錄和移轉完整入選。其他後端、兩個 SPA、共用型別、契約、安裝還原與診斷按庫存、批號、可售、保留、訂單行等字樣挑出可能相關檔案。索引可包含純介面、測試用原型、樣式以外的設計資料及間接讀者。原生 QA 與 fixture 的注入不作產品入口。
- 逐版核對 `InventoryPostingService.<方法>(...)` 的直接呼叫者、方法及次序。主線 15 處，A 與其子分支 20 處，含鎖定及解除占用。每一版位置與內容用 Git blob 和摘要固定。真正比較資料效果仍看 [合驗](integration.md)。
- [既有邊界工具](../../../../../../scripts/architecture/check-boundaries.mjs) 另用 TypeScript 逐檔核對可辨認的 Prisma 寫入、區域別名、SQL 及跨領域依賴。A 追加保留表。讀取索引補上間接讀者及操作入口，無法窮舉任意動態 SQL、第三方程式及人工直連。未將字詞命中或歷史主線收據等同業務落地。

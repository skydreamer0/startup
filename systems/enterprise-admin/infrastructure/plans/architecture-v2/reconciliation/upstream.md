# 七套上游的移植對照

台北 2026-12-12。以主線 [535e64b](https://github.com/skydreamer0/startup/tree/535e64b2703ff50d46bb77bc79241201bcb41ab6) 為基準。先看[各候選與驗收](README.md)，再用[完整上游紀錄](upstream.json)定位檔案。每項列出固定提交、檔案網址、位元組數和 SHA-256。授權欄說明本次採用界線，分發或新增取碼仍須針對實際檔案與用途核定。

**本輪產品分支新增的第三方原始碼為零。** 已合併欄包含本地重寫和功能對照，不能推論每項實作都源自該專案。唯一可核的直接取碼比較為 Medusa 的隔離 step。不能把測具的結果當作完整框架相容或產品已合併。

| 專案與主版本 | 固定版授權與原始檔 | 已合併的本地成果 | 已實作未合併或隔離原型 | 僅設計、未採或尚未開發 |
|---|---|---|---|---|
| **ERPNext** · version-15<br>[`9bab8ce692fe`](https://github.com/frappe/erpnext/tree/9bab8ce692fe3e63094e61a65f9ea0fefd0c0095) | [GPLv3](https://github.com/frappe/erpnext/blob/9bab8ce692fe3e63094e61a65f9ea0fefd0c0095/license.txt)<br>[收貨原行](https://github.com/frappe/erpnext/blob/9bab8ce692fe3e63094e61a65f9ea0fefd0c0095/erpnext/stock/doctype/purchase_receipt/purchase_receipt.py)、[庫存流水](https://github.com/frappe/erpnext/blob/9bab8ce692fe3e63094e61a65f9ea0fefd0c0095/erpnext/stock/stock_ledger.py) | #256、#259 的分次收貨、單據修訂、成本層與不可變過帳。 | B 凍結可證出庫成本，實退沖回原成本。G 維持原收貨單追溯。 | 原地取消與回算估值未採。混層估價、成本更正待決。沒有引入 Frappe。 |
| **Odoo** · Community 19.0<br>[`d2b667470886`](https://github.com/odoo/odoo/tree/d2b667470886d1e1d3e33d8a7e146951feda49e2) | [stock](https://github.com/odoo/odoo/blob/d2b667470886d1e1d3e33d8a7e146951feda49e2/addons/stock/__manifest__.py)、[product_expiry](https://github.com/odoo/odoo/blob/d2b667470886d1e1d3e33d8a7e146951feda49e2/addons/product_expiry/__manifest__.py)、[LGPLv3](https://github.com/odoo/odoo/blob/d2b667470886d1e1d3e33d8a7e146951feda49e2/LICENSE)<br>[效期](https://github.com/odoo/odoo/blob/d2b667470886d1e1d3e33d8a7e146951feda49e2/addons/product_expiry/models/stock_quant.py)、[拆分](https://github.com/odoo/odoo/blob/d2b667470886d1e1d3e33d8a7e146951feda49e2/addons/stock/models/stock_move.py)、[退回](https://github.com/odoo/odoo/blob/d2b667470886d1e1d3e33d8a7e146951feda49e2/addons/stock/wizard/stock_picking_return.py) | #256、#259、#296 的退回原分配、可售篩選與本店 FEFO。 | A 精確占用及交付，D 效期助理及 J 人工補貨試算接既有工作台。 | 未採 removal_date 排序。跨庫位移動、盤點及調整閉環仍缺，未引入 Odoo ORM。 |
| **Medusa** · 公開核心<br>[`6791517b41d3`](https://github.com/medusajs/medusa/tree/6791517b41d3c8e1d39c6abd7763482a03f3a48d) | [MIT](https://github.com/medusajs/medusa/blob/6791517b41d3c8e1d39c6abd7763482a03f3a48d/LICENSE)、[Enterprise 排除](https://github.com/medusajs/medusa/blob/6791517b41d3c8e1d39c6abd7763482a03f3a48d/ENTERPRISE-LICENSE.md)<br>[保留 step](https://github.com/medusajs/medusa/blob/6791517b41d3c8e1d39c6abd7763482a03f3a48d/packages/core/core-flows/src/reservation/steps/create-reservations.ts)、[庫位](https://github.com/medusajs/medusa/blob/6791517b41d3c8e1d39c6abd7763482a03f3a48d/packages/modules/inventory/src/models/inventory-level.ts)、[程序內鎖](https://github.com/medusajs/medusa/blob/6791517b41d3c8e1d39c6abd7763482a03f3a48d/packages/modules/locking/src/providers/in-memory.ts) | #247、#250、#257 取其公開邊界與精度設計，#259、#297 已有庫位餘額與占用讀取。 | A、E、F 的本地命令、保留、分交及人工確認。原始 step 僅留在隔離比較。 | 多行、B2B 與 Rx 授權未完成。未接容器、Workflow SDK 或 Enterprise 模組。 |
| **Vendure** · core<br>[`bdec9209462a`](https://github.com/vendurehq/vendure/tree/bdec9209462ae1cc52692bce472bb1dd23d53d5e) | [GPLv3+ 或商業授權](https://github.com/vendurehq/vendure/blob/bdec9209462ae1cc52692bce472bb1dd23d53d5e/LICENSE.md)、[有限 plugin exception](https://github.com/vendurehq/vendure/blob/bdec9209462ae1cc52692bce472bb1dd23d53d5e/license/plugin-exception.txt)<br>[交易範圍](https://github.com/vendurehq/vendure/blob/bdec9209462ae1cc52692bce472bb1dd23d53d5e/packages/core/src/connection/transactional-connection.ts)、[SQL 佇列](https://github.com/vendurehq/vendure/blob/bdec9209462ae1cc52692bce472bb1dd23d53d5e/packages/core/src/plugin/default-job-queue-plugin/sql-job-queue-strategy.ts) | #259、#260 的單交易協調，#266、#269 的交易型 Outbox 和回收處理。 | C 任務隔離、租約與交接，H 人工復原索引。D 受控清單及效期助理，J 驗第二個擴充。 | 任意外掛執行不在範圍。尚無通用外部傳送與人工對帳。例外條款不能當作搬用 core 的授權。 |
| **OpenBoxes** · 固定提交<br>[`565c6786e501`](https://github.com/openboxes/openboxes/tree/565c6786e50114dba1dbb25912b661469147707f) | [EPL 1.0](https://github.com/openboxes/openboxes/blob/565c6786e50114dba1dbb25912b661469147707f/LICENSE.md)<br>[批號身分](https://github.com/openboxes/openboxes/blob/565c6786e50114dba1dbb25912b661469147707f/grails-app/domain/org/pih/warehouse/inventory/InventoryItem.groovy) | #256、#258、#259 的批次身分、庫位及狀態分離。#297、#298 既有庫存視圖。 | A 分庫位保留與出庫，B 沿分配追成本。 | 跨庫位移位與實盤更正未完成。無 Grails 或 GORM 移植。 |
| **Open Source Point of Sale** · OSPOS<br>[`e5b5279b49b9`](https://github.com/opensourcepos/opensourcepos/tree/e5b5279b49b90c1685466dfc458d4dca68862c68) | [MIT 基礎，另有頁尾保留條款](https://github.com/opensourcepos/opensourcepos/blob/e5b5279b49b90c1685466dfc458d4dca68862c68/LICENSE)<br>[收據範本](https://github.com/opensourcepos/opensourcepos/blob/e5b5279b49b90c1685466dfc458d4dca68862c68/app/Views/sales/receipt_default.php) | #250、#260、#261 有本地原收據、付款與退款。僅列功能對照。 | C 內部列印意圖，F 原交易交付收據。 | 收據欄位與重印流程屬規格參照。未移植 PHP、CSS、頁尾或範本，尚無實體列印驗收。 |
| **Open mSupply** · 固定提交<br>[`e9e033621643`](https://github.com/msupply-foundation/open-msupply/tree/e9e03362164360f3d53cd2b3f5cafdb1e9badb70) | [MSUPPLY OPEN SOURCE LICENSE v2，2026-11，含用途及地域限制](https://github.com/msupply-foundation/open-msupply/blob/e9e03362164360f3d53cd2b3f5cafdb1e9badb70/LICENSE)<br>[庫存狀態轉移](https://github.com/msupply-foundation/open-msupply/blob/e9e03362164360f3d53cd2b3f5cafdb1e9badb70/server/service/src/invoice/stock_effect.rs) | #256、#259 的到貨處置與實物效果由本地實作。 | A 把占用、交付與釋放分開，僅比對狀態意義。 | 未取得直接移植的適用授權依據。未取用 Rust 程式，未建立通用發運同步。 |

## 來源、版次與修改紀錄

1. 重取最初研究索引 25 份固定版檔案，逐位元 SHA-256 與封存值一致。另對 [ADR-026](../../../adr/adr_026_backend_domain_boundaries.md)、[Backend](../../../../backend/MODULE.md)、[收貨研究](../receipt-preview.md) 和[命令來源](../command-upstream-sources.json) 中新增的 14 份引用或授權建立摘要。後者只有本次取回基準，不宣稱歷史檔案比對。39 個路徑與版次組合中，30 個位於本表七個主版本，另 9 個是歷史版參照。
2. [收貨研究](../receipt-preview.md) 也曾對照 ERPNext `8e298358239521f7151f24938d3945a594ea7542`、Odoo `aca92441745ba17c0f07385921a0a81a607f4711`、Medusa `d33ce49461c1a90c2d5a8eb18fa330d1a43cd579`。沿用當時版本與相關授權紀錄，未用較新 SHA 改寫。各版本以 `repository + revision + path` 辨識。
3. 直接取碼的原始 [create-reservations.ts](https://github.com/medusajs/medusa/blob/6791517b41d3c8e1d39c6abd7763482a03f3a48d/packages/core/core-flows/src/reservation/steps/create-reservations.ts) 與 [MIT notice](https://github.com/medusajs/medusa/blob/6791517b41d3c8e1d39c6abd7763482a03f3a48d/LICENSE) 均未修改。只在比較測具增加 SDK 入口替身、兩個資料庫介面及本地交易版本，未將記憶體鎖當成跨程序保障。其餘上游僅取閱或記錄設計，未將外部模組加入本輪產品的 npm／pnpm 依賴。
4. 後續若直接取碼，須在相應 PR 同時留下完整 SHA、原始檔與 notice、採用類型、原檔和修改後雜湊、修改差異、依賴及發布條件、回退方式與同版測試。上游的補償與工作流編號不取代本地過帳交易或持久命令紀錄。

I 為本地原圖還原完整性驗證。與七套上游沒有直接程式碼關係。早期 [Worker 策略分支](https://github.com/skydreamer0/startup/commit/590ecbb0bea92e10cc092e33df2c17ae2452c4fd) 僅為未合併的狀態條件實驗。資料庫租約、交易和索引處理沿用 #266、#269，未重放該分支。

## Medusa 隔離重現範圍

[原 #191 交接](https://github.com/skydreamer0/startup/issues/191#issuecomment-7365693275) 以主線 `57cb0dfb7ef80291c1c2d4a2ce442729b9a8710c`、Node 22.23.5、PostgreSQL 15.20、Prisma 6.19.3 和合成資料執行。下表沿用 2026-12-03 實測結果。本次重算原包 13 件摘要，未重跑舊環境。

| 原型 | 通過 | 失敗 | 限制 |
|---|---:|---:|---|
| 既有銷售扣庫 primitive | 5 | 6 | 沒有完整保留語義 |
| 未改動的 Medusa step 加測試介面 | 8 | 3 | 未用完整 SDK 和服務容器 |
| 本地交易介面 | 10 | 1 | 防重仍未涵蓋舊出庫路徑 |

三者都無法阻擋末件已保留後再售。A 在同一庫存餘額和交易中驗證此負例，另覆蓋 POS、包裝與一般訂單。結果見 [#308](https://github.com/skydreamer0/startup/pull/308)。這些是不同提交各自的覆蓋，未把原型改記為 11/11。

| 封存物件 | SHA-256 |
|---|---|
| 上游 step | `8318f769d34f14eb6ad428aa8a555dc8d866b0591dca402ec8538e8ad2fdd8a1` |
| MIT notice | `cf67cc556c17e0b00dc0c74a3d71db8dec9aae98af747a2503803a640fba9bb5` |
| SDK 測試替身 | `756a230cf6944dd51bb4697354f4158f42c0408b1adf20f355d7481545a5c63c` |
| 三種候選的本地程式 | `e28e3460b1101b8f74c078d9d7c3442fea1d25734c1af8554d7c9ef2de64753f` |
| 原型結果 | `8380ff3168ec825dfd02466f430fb9141e448f2ad18bbd62e7165574a7840a1a` |
| 13 件封存清單 | `6e965133cd7dfe4ae91dd0eda3f1881da26054c9754076820cc99e8704e6d551` |

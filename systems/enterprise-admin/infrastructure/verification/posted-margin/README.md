# 已過帳毛利與庫存核對

本線基底 `535e64b2703ff50d46bb77bc79241201bcb41ab6`，由 Architecture V2 財務線負責。實際驗收版本以候選提交和對應輸出為準。RC.2 #303 與 WB-0067 另行追蹤。

## 沿用來源

| 既有工作 | 實際沿用 |
| --- | --- |
| #257 `57cb0dfb`、#258 `c41deaef` | 十進位契約、店別、成員、歷史欄位與受限執行角色 |
| #259 `7259a864`、#260 `4c5eafb8`（包含 #262 成果） | 入庫成本層、庫存流水、原銷售分配、精確折扣、原付款退款、重送 |
| #261 `cb7a11e3`、#276 `ab763f5b` | 日結快照與試行政策。報表不啟用政策 |
| #295 `c9d9381c`、#297 `9cf75063`、#298 `dfc0dfd8` | 台北報表月份、門市存量檢核與原庫存工作台 |

本次只有本地原始實作。ERPNext 和 Medusa 的參考項與固定版本見[既有來源索引](../../plans/architecture-v2/command-upstream-sources.json)。本線沒有複製上游程式或引入框架。[ADR-031](../../adr/adr_031_posted_margin_evidence.md) 說明本地證據與估價邊界。

## 受控重驗

在獨立工作樹安裝 lockfile 相符的依賴、產生 Prisma Client。測具需要 Node 22、原生 PostgreSQL 15 和可建立私人 Unix socket 的短暫目錄。使用空白環境，不設定既有資料庫 URL，後端工作樹不得有 `.env`。在 `systems/enterprise-admin` 執行以下命令，逐項完成。

```sh
(cd backend && node_modules/.bin/vitest run --maxWorkers=1 src/modules/reports/posted-margin.test.ts src/modules/reports/posted-margin-workbook.test.ts src/modules/reports/readers-tenant-isolation.test.ts)
(cd admin-ui && node_modules/.bin/vitest run --maxWorkers=1 src/__tests__/postedMargin.test.tsx src/__tests__/readerControls.test.tsx src/__tests__/marginReportWarning.test.tsx)
(cd backend && node_modules/.bin/tsc --noEmit)
(cd admin-ui && node_modules/.bin/tsc --noEmit)
(cd backend && node scripts/posted-margin-native.mjs "$PG15_BIN")
```

瀏覽器測具使用同一提交的 Admin 成品、空白合成帳號及短暫瀏覽器設定。`POSTED_BROWSER` 指向本機 Chrome 或 Chromium 可執行檔，`POSTED_EVIDENCE` 須為尚未建立的絕對路徑，父目錄需已存在。

```sh
(cd admin-ui && GOMAXPROCS=1 node_modules/.bin/vite build)
(cd backend && POSTED_BROWSER="$CHROME_BIN" POSTED_EVIDENCE="$NEW_DIRECTORY" node scripts/posted-margin-native.mjs "$PG15_BIN")
```

`isolated` 負責臨時叢集與清理。套用全部 migration、受限角色及既有 ledger 啟動檢查。伺服器只綁定回環隨機埠，瀏覽器阻擋外部資源。僅合成資料可由 fixture owner 建立和刻意改動。API 及 EXPLAIN 皆使用限制角色，API 採 `TEST_ONLY_V1`。故障分支不可指向既有資料庫。印出 `POSTED_MARGIN_PASS` 且程序正常結束才算該輪通過。瀏覽器加驗另需 `POSTED_BROWSER_PASS`、`browser.json`、對應截圖及四組 XLSX 和原頁 JSON。原始標記和完整輸出必須來自相同提交。

在 `POSTED_READ_ONLY` 比對查詢及匯出前後 15 張表的本租戶筆數與 SHA-256，包括原單、行、付款、退款、出庫分配、成本層、庫存異動、流水、實退、商品、批次、餘額、命令、班別、日結。只在隔離的小型合成資料庫執行該整表摘要。產品讀取不執行此摘要。`POSTED_MONTH_BOUNDARY`、`POSTED_BIN_CONTROL`、`POSTED_NO_LINES`、`POSTED_WORKBOOK` 及 `POSTED_SCOPE` 分列月界、庫位、缺商品行、檔案及身分檢查。

## 預期證據與尚未覆蓋項目

| 追蹤 | 核對條件 | 限制 |
| --- | --- | --- |
| #185 AC03、AC04 和 #188 AC03 | 3 件單價 20.0001、折扣 3、成本 10.0001，原毛利 27。後續改售價、商品成本、批次成本及同批新增 12.0001 進價，原出庫證據不變。台北閏月與跨月退款使用非台北主機時區。 | 未重新驗收所有包裝與政策切換組合。 |
| #188 AC01、AC02、AC04、AC05 | 真實 API 登記退 19.0001 後毛利 7.9999，成本不變。另退回 1 件後毛利 18、成本沖回 10.0001、持有資金 140.0013。命令重送不新增事實。舊有合成現金 60 加卡 40 保留收款 100 和現金 60，缺原政策的毛利保持未知。 | 60 加 40 是唯讀歷史測資。新拆付、拆付退款、競爭及外部清算沒有由本線批准或完整複驗。 |
| #192 AC01、AC02 | 已結日逐筆快照相符。改付款使關帳後差異計數增加，合計毛利停止顯示。原單缺少相符退款事實或已退款仍標記已付，商品毛利也停止顯示。跨庫位異價出庫可證總成本 22，部分退回缺單一成本時待核對。混價、缺成本層、舊退款及庫存漂移有負向控制。 | 試算保留未知，不推選 FIFO 或其他估價法。 |
| #192 AC01、AC04 | 合成 2024-02 期初 90、期末 82、銷貨淨成本 8、月周轉 0.093、整月未售 50。三月只退款時現金與毛利均為 -10。再加入台北三月一日 00:00 的實退入隔離流水，沖回 4，毛利 -6、期末資金 86、周轉 -0.0476、整月未售資金 86。原二月資料不動。 | 存入當時流水時間的歷史測資，未模擬跨月鎖等待或更改政策。 |
| #192 AC01、AC02 | 同價 10.0001 在兩個庫位各售一件，出庫 20.0002，實退 1 件沖回 10.0001。異價 10 與 12 的同一分配拆兩次退回，單次皆不可推定價格。舊單只有 13.0001 付款時保留日結，整店成本與毛利缺值。 | 能核對原成本才沖銷，不能從現價補單。 |
| #192 AC01、AC04 | `POSTED_MIXED_NO_LINES` 先核二月原數，再新增同店閏日無行舊單現金 13.0001。日收款變成 33.0001，期末資金 82 不變。TURN 毛利 12、未售 0，IDLE 資金 50、未售待核對，全店未售待核對，三月不變。核 API 分頁、舊指紋拒絕、畫面及 Excel 真零與空白。 | 商品售出量限可連結明細。消費端只接受既有 POSTED_V1 口徑，拒絕混入其他版本標記。 |
| #192 AC04 | 同一門店、台北月份、排序和頁次的報表與 Excel 逐欄比對。檔案含全店和逐日摘要，明細只含本頁。核對高精度文字、前導零、公式外觀的品名、真零和缺值。三項權限逐一撤銷，外店同 SKU、不同讀者、改頁、改排序、改名或金額改變不能沿用舊頁下載。 | 沿用既有查詢、授權和 ExcelJS，未推出全月明細匯出。舊估算保留自身口徑。 |
| #192 日結與待處理出庫 | 關帳後以 `/orders` 新增含兩項商品的未收款出庫。日結仍相符，收付淨額 38.0002。待處理單只增一筆，原商品毛利仍是 18，全店毛利待核對。排除未出庫、已取消、已有支付證據、非本店及其他月份的原單。 | 報表只提供筆數。無讀單權限的帳號無法查訂單，頁面提供文字說明。 |
| #192 AC03、AC05 | 同批原事實重新查詢、匯出及比對來源表摘要。全店合計跨頁一致，受限角色執行 `EXPLAIN ANALYZE`。列出執行耗時供查核。 | 沒有新增持久投影或 worker。未證明刪除重建、故障恢復、大量資料效能或操作服務水準。 |
| Admin | 原毛利與排行入口可切換核對模式。檢查缺值、精度、月份、排序、工作台連結、失權清除、鍵盤水平捲動、下載後焦點、320 至 1440 像素瀏覽器寬度與 320、390 像素下的 32px 文字壓力。 | 需另做原生縮放、獨立審查、實體 iPad／4070、Safari、輔具與門市操作驗收。 |

同版證據另附提交、命令、測試總數、輸出與未跑項目。三張原工單保持開放，正式 D01–D03 與跨模組整合仍需原負責人確認。

# Pharmacy　Architecture V2 移植與驗收對照

**第二階段**　[十二支候選與 24 包接續驗收](phase2/README.md) · [整合來源](phase2/assembly.json) · [106 項條件與 PTR](phase2/scope.json)。下方保留原十支送審版的證據，不將其結果移至第二階段。

**2026-12-12 台北基準。主線只有 AR-00、AR-01 具完整軟體驗收。** 其餘 22 個工作包仍有缺口。十支工程候選均為 Draft。所有工作包仍禁止啟用，9 項營運決策未核准，8 道啟用門檻尚未執行。這份對照補充 [ROADMAP](../../../../ROADMAP.md) 和 [#37](https://github.com/skydreamer0/startup/issues/37)，不改寫[原計畫](../manifest.json)及[證據帳](../evidence.json)。

**2026-12-13 補充**　[繁體中文營運決策工作台](decision-workbench.html) 可另存本機離線開啟。D01～D09 均未核准。預覽、暫存及匯出的討論草稿都不會更動門市設定。從儲存庫根目錄執行 `node scripts/architecture/verify-decision-workbench.mjs` 核對清單及網頁版本，再用 `node --test scripts/architecture/decision-workbench.test.mjs` 核對試算和草稿界線。下表保留原十支候選的來源及結論。

| 要查的問題 | 從這裡開始 |
|---|---|
| 哪些設計可沿用，哪些程式真的取自上游？ | [七套開源專案、版本、授權及取碼](upstream.md) · [39 個固定檔案的來源與摘要](upstream.json) |
| 每個工單由誰負責，依賴及驗收缺什麼？ | [24 包、106 項條件及原工單](acceptance.md) · [判讀與剩餘工作](status.json) · [已關閉 #182 的落差](ar02.md) |
| 哪些已在主線，哪些只在送審分支？ | [52 筆合併與十支送審版](history.md) · [完整合併紀錄](mainline.json) · [每支候選的 SHA、範圍、獨審、CI 與收據](candidates.json) |
| 保留會不會被舊 POS、一般訂單或包裝出庫吃掉？ | [讀寫與過帳入口](inventory.md) · [主線與十支候選的逐檔索引](stock-paths.md) · [保留及競爭測試](receipts/A.txt) |
| 合在一起時，交付、成本、退款和日結能否對平？ | [合成交易、換版與限制](integration.md) · [重建資訊](integration.json) · [同版結果節錄](receipts/integrated.txt) |

以 [535e64b](https://github.com/skydreamer0/startup/tree/535e64b2703ff50d46bb77bc79241201bcb41ab6) 為固定主線，按**工作包主要交付**分類。2 包主線完整，17 包有部分主線成果，3 包核心實作在候選，1 包外部傳送僅設計，1 包全案整合與切換未執行。原型另在上游表列出。封閉工單、相鄰功能、局部 CI 和合驗都不足以將整包標成完成。當前版本已在目標主線的固定證據才由原規劃工具判讀。

## 版本與負責範圍

工作包以[工單表](acceptance.md)指定的職責為單一協調窗口。每一個分支由下表的一位執行者負責。獨審由另一個本地代理檢查固定來源與結果，並在適用處另做反例實驗。這不代表 GitHub 人工批准或營運核准。分支相依表示可重建的差異基底，原計畫的前置與整合依賴另列。

| 送審版 | 執行者 | 直接基底 | 驗收界線及決策 |
|---|---|---|---|
| [A #308](https://github.com/skydreamer0/startup/pull/308) · [收據](receipts/A.txt) | 庫存總控 | 535e64b | 原過帳交易內指定庫存、保留、釋出和分次交付 · [ADR-030](https://github.com/skydreamer0/startup/blob/447e5f775fdccc7af1fd306e8bd0c1e44b151690/systems/enterprise-admin/infrastructure/adr/adr_030_located_reservations.md) |
| [B #306](https://github.com/skydreamer0/startup/pull/306) · [收據](receipts/B.txt) | 財務 | 535e64b | 有證據的單位成本、商品毛利、占用資金、周轉和整月未售 · [ADR-031](https://github.com/skydreamer0/startup/blob/cf00e347824f4fc18c5a2fcd9e8b76a201241071/systems/enterprise-admin/infrastructure/adr/adr_031_posted_margin_evidence.md) |
| [C #307](https://github.com/skydreamer0/startup/pull/307) · [收據](receipts/C.txt) | 背景任務 | 535e64b | 收貨索引、私人原圖離線工作與內部列印意圖 · [ADR-032](https://github.com/skydreamer0/startup/blob/c9dc1199052ae806d973b37b8c52f347389754db/systems/enterprise-admin/infrastructure/adr/adr_032_scoped_receipt_jobs.md) |
| [D #305](https://github.com/skydreamer0/startup/pull/305) · [收據](receipts/D.txt) | 擴充 | 535e64b | 受控清單和首個唯讀近效期模組 · [ADR-033](https://github.com/skydreamer0/startup/blob/9cad3e61070ff240e7d7d82970276163b4f6f885/systems/enterprise-admin/infrastructure/adr/adr_033_inventory_extension_slot.md) |
| [E #309](https://github.com/skydreamer0/startup/pull/309) · [收據](receipts/E.txt) | 後台 | #308 | 既有訂單頁的保留生命週期與逐單簽收 |
| [F #310](https://github.com/skydreamer0/startup/pull/310) · [收據](receipts/F.txt) | 收銀 | #308 | 既有收銀台單一支付分交、失聯查回與人工確認 |
| [G #311](https://github.com/skydreamer0/startup/pull/311) · [收據](receipts/G.txt) | 契約 | 535e64b | 庫存過帳工作區的共用讀取契約、上限與舊讀者 |
| [H #313](https://github.com/skydreamer0/startup/pull/313) · [收據](receipts/H.txt) | 索引復原 | #307 | 人工修復已耗盡重試的本地報表索引 · [ADR-034](https://github.com/skydreamer0/startup/blob/e320174a8006b058d6831fd5f84b2050e41a27a9/systems/enterprise-admin/infrastructure/adr/adr_034_receipt_index_recovery.md) |
| [I #312](https://github.com/skydreamer0/startup/pull/312) · [收據](receipts/I.txt) | 原圖 | 535e64b | 隔離還原資料庫與原圖唯讀一致性檢查 · [ADR-035](https://github.com/skydreamer0/startup/blob/003eed1c90663d102673888925618a6fa2c78626/systems/enterprise-admin/infrastructure/adr/adr_035_held_original_audit.md) |
| [J #314](https://github.com/skydreamer0/startup/pull/314) · [收據](receipts/J.txt) | 財務 | #305 | 手動目標試算與效期篩選焦點修復 · [ADR-036](https://github.com/skydreamer0/startup/blob/a45e044bab9dcddaa99ef1ea9e0c9db37eed93d4/systems/enterprise-admin/infrastructure/adr/adr_036_replenishment_preview.md) |

收據內以 `$PG_BIN` 表示 PostgreSQL 工具目錄，`$CHROME` 為測試瀏覽器路徑，`$OUT` 為全新空白證據位置，`$SHA` 為當列完整提交。I 在 `systems/enterprise-admin`，其餘通常在 `systems/enterprise-admin/backend`。執行前請核對各 PR 的建置、依賴與合成資料條件。原始日誌、獨立審查與畫面保留於私人 QA 目錄。

G 和 H 皆在相鄰位置更新 ROADMAP。若日後整併，保留兩段並重核合併版本。#305 單獨使用仍有篩選失焦，#314 的前置修正與試算分開提交。#291 持續以獨立 OCR 研究追蹤。請勿把排序、候選建立或合驗視為合併授權。

## 接續工作順序

1. **AR-02 優先。** 原規劃器在固定主線只列 AR-02 為可接續。先以 #182、#250、#311 及[換版驗收](integration.md#v1-結帳跨版)補足每個讀寫契約、兩個前端、敏感欄位和故障的同版矩陣。保留已關單事實，差額續記 #37。
2. **AR-03 與 AR-05。** 逐一核定門店、批次、庫位、拆零與精度。AR-04 再核對租戶及權限。三者到位後，依 AR-06、07、08 完成命令交易、全部舊寫入者切換、退款界線與原始金額。測試樣例不可作正式政策。
3. **庫存、財務及背景工作。** 按每包前置接續 AR-09～12，重點是核准版本、盤點與移位、B2B 多行及處方核准、混層成本、匯出和重建。AR-13 在命令底座之後補足工作復原與異序矩陣。AR-14、15 續做原圖與冷機離線辨識。OCR 僅供人工核對，維持明確儲存、核准與過帳分離。
4. **擴充及營運。** AR-16～19 依相依表核對啟停、升降版、未知結果、實際裝置和多終端。AR-20～22 另驗安裝、還原、容量與日結競爭。各項須有同版獨審及操作證據。AR-23 的全案演練和實際啟用需分開決策。

**交付隔離**　現役 `19fe60d`、隔離候選 `432ffcd` 及 [#303](https://github.com/skydreamer0/startup/pull/303)／WB-0067 使用原交付追蹤。WB-0068 只記本輪開發。先前版本的八小時紀錄不延用到其他 SHA。沒有替換、部署、主線合併或門店資料處理。

## 重跑歷史基準的結果

[驗收輸出與雜湊](receipts/frozen.txt) · [凍結版重現方式](../README.md#reproducing-the-ar-00-and-ar-01-source-reviews)

- 同一套驗證資料須配對當時產品。以 Node 22.23.4 和隔離 CPython 3.12.13 由 #205 的主線補丁和原產品重建 `be5f844`，Node 233、門檻測試 17、Python 53 例皆通過。換入 AR-01 後，凍結核對器按預期回報 14 條變動。原帳 4 筆收據所指的 23 份檔案均以完整版本核對 SHA-256。
- [AR-01 初版](https://github.com/skydreamer0/startup/commit/3aaaec779e21783230b1448d626298d718da49e3) 配 [4e2c6b99](https://github.com/skydreamer0/startup/commit/4e2c6b99b448dd0469d6268adce62da5ca41686a) 的差異表，49 個檔案、12 組。[#247 送審末版](https://github.com/skydreamer0/startup/commit/94d9f0aecd80d91fbd684d6dd8c275831be84d49) 用本版差異表為 60 檔、15 組。#250 以 `--ar02` 比較後為 33 檔、2 組。對版差異驗證全部通過，這些指令不執行交易測試。
- **保留兩項失敗。** 單獨把 `plan.test.mjs` 跑在乾淨的 `535e64b` 或本輪文件樹皆為 83/85。凍結的路由、模型、來源指紋、啟動命令與今日產品有別。兩處的 `verify-plan.mjs --check-source` 同樣報 54 條差異。這兩個測試在原版皆通過。最初用現行差異表驗 AR-01 初版還會引用當時尚無的推薦測試，配回各自版本才可重現。沒有覆寫原測試、補造憑證或宣告當前程式符合歷史指紋。

## 如何重核

以 Node 22.23.4 從儲存庫根目錄執行。下列預設命令使用內建函式庫與版本內檔案，不建立資料庫或連線外部服務。只核對這份定期快照，沒有查詢即時的 PR 狀態。

```sh
node scripts/architecture/verify-plan.mjs
node scripts/architecture/verify-reconciliation.mjs
node scripts/architecture/render-reconciliation.mjs
node --test scripts/architecture/reconciliation.test.mjs
```

完整本機 Git 物件可用時，另查祖先、合併及各分支檔案樹。事先具備主線、歷史 PR 末版及未合併分支的提交，否則應跳過相應的選用核對，缺物件會報錯。工具不會主動補抓分支。重新產生人讀表才加 `--write`，任何資料更新都要明確換版並重核。

```sh
node scripts/architecture/verify-reconciliation.mjs --history --subjects
node scripts/architecture/verify-stock-paths.mjs
```

只有主動指定 `node scripts/architecture/verify-reconciliation.mjs --upstream` 才會唯讀重取 39 個固定版公開來源，核對 SHA-256 及長度，不執行其程式。授權按固定版本及檔案核實。收據只公布合成結果節錄，私有物件僅以摘要指認。公開驗證可重算版本內收據，不能驗證未公開的原始檔、實機或現場作業。正式採用前要重查當時的主線、工單、PR、相依版及同版結果。

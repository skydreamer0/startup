# RC.2 逐層架構稽核｜GEO-43

**工程基準：`7dd8b73c8199ccad4cee32ac52e9baeef5624e76`，tree `54fd01af6c90f7fa1178996c6da278a887fa07d2`。**
對照 GitHub `master` `94097d956d6e5f65b9fd6363485bc3ed96f0f56b`、Mac mini 現役
`19fe60d2beeb1b207d724bd47b7890a9b2cb550b`。2026-12-16 臺灣，隔離合成資料、Node 22.23.4。
兩份應用入口仍使用同一套模組化後端。本輪是分層 check 與維護文件，不變更程式、鎖檔、資料格式、現役或既有試用入口。
[原生與資料層稽核](NATIVE-AND-DATA.md)與[維護與驗收清單](MAINTENANCE.md)同屬交付。
已驗只對此版本／場景有效；缺口是維護風險，不自動等於現役故障；待驗不能由歷史 CI、JSDOM 或本機 200 推定。
功能驗收依 [#37](https://github.com/skydreamer0/startup/issues/37)、[既有 ROADMAP](../../../ROADMAP.md)、
[API 契約](../../api/api_spec.md)及已接受 ADR，不另增政策或派工權限。

| 層次 | 判定、來源與本輪證據 | 下次工程怎麼做 |
| --- | --- | --- |
| **呈現與路由** | **雙 SPA 已驗，舊原型仍被打包。** [Admin 路由](../../../admin-ui/src/App.tsx#L45)靜態匯入 POS 預覽／原型；[實際 POS 路由](../../../pos-ui/src/App.tsx#L7)是另一套入口。[原生 SPA](../../../scripts/recovery/native-spa.mjs#L28)先派 `/pos` 再處理 Admin。SHELL-SPLIT 使用兩個已固定 dist，在 loopback 驗 `/receiving` → Admin、`/pos`／`/pos/login`／`/pos/prototype` → POS、API 路徑與非讀取不落入 SPA。Admin 的兩個舊示範元件合計 599 行，已確認標記進了其中一個 Admin JS 資源，POS 不含。 | 這是 Admin 建置與非原生入口可能誤維護的風險，不是正式 POS 路由錯了；不能把整個 bundle 大小當可省量。先確認設計參考是否仍在用，再考慮只在開發載入或留至歷史。本輪不刪。 |
| **前端模組與重複** | **已驗靜態依賴，兩套流程刻意各管各的。** UI-IMPORT-GRAPH 用各自 tsconfig 確認 Admin 121、POS 80 份非測試 TS/TSX（568／364 筆可解析匯入），沒有相互或指向 backend 的深層匯入，跨 app 整檔位元相同 0；記憶體反控能定位兩種錯誤。兩邊共用 [DTO](../../../packages/types/MODULE.md)和[契約](../../../packages/contracts/src/v1/till.ts)。 | 同名 [Admin 包裝維護](../../../admin-ui/src/api/productPackages.ts#L10)是歷程、版本、停用；[POS 查找](../../../pos-ui/src/api/productPackages.ts#L7)是候選查找、選定版次重驗。不是可直接移除的重複。只在同樣語義、同時有測證時抽純函式，不整批共用頁面。 |
| **會話、草稿與收銀** | **已驗選定流程。** [Admin transport](../../../admin-ui/src/api/requestLifecycle.ts#L49)使用會話世代；[AuthCacheBoundary](../../../admin-ui/src/hooks/AuthCacheBoundary.tsx#L5)清快取，401 只同意 GET 在續約後重讀。 [POS transport](../../../pos-ui/src/api/requestLifecycle.ts#L38)清自己的身份而不動其他 app 或待查回單；結帳守門在 [useCheckout](../../../pos-ui/src/hooks/useCheckout.ts)和 [checkoutRecoveryStore](../../../pos-ui/src/store/checkoutRecoveryStore.ts)。UI-AUTH-ADMIN 20/20、UI-RECEIVING 28/28、UI-CASHIER 106/106，含跨會話舊回覆、GET 恢復原草稿、保留原意圖、Enter／組字與班報表。 | POS 的成功讀取新鮮度還由各旅程守門，不能把兩個 API client 換成通用重試。這些是 JSDOM／合成案例，非 POS 全站實機、設備或實體輸入法。 |
| **API／契約** | **正反例已驗，參數解析不對稱。** [app.ts](../../../backend/src/app.ts#L84)掛載同一 `/api/v1/admin`；[POS routes](../../../backend/src/modules/pos/pos.routes.ts#L21)把一般／包裝／保留結帳分路，[收貨草稿 routes](../../../backend/src/modules/receiving-drafts/receiving-drafts.routes.ts#L19)依伺服器身份與權限讀寫。[validate](../../../backend/src/middleware/validate.middleware.ts#L15)寫回 body、另存 query；params 只 parse。API-WIRE 9/9；API-PARAMS 合成 UUID 重現：Schema 得小寫，原 params 仍大寫；無效值回 400、不回顯輸入。鏡像校驗與反控通過。 | [POS controller](../../../backend/src/modules/pos/pos.controller.ts#L68)仍在相關命令正規化。這是新路由容易誤用，不是已證現役訂單故障。改到一條路由時先用有型別的解析結果與回歸驗收；不全局覆寫 Express params。[生成器](../../../../../scripts/architecture/generate-command-contract.mjs#L69)維護獨立 backend 的契約鏡像，不要手改生成檔。 |
| **服務／模組邊界** | **已驗樣本與明確豁免。** [POS 結帳](../../../backend/src/modules/pos/checkout.service.ts#L74)與[一般訂單](../../../backend/src/modules/orders/order.service.ts#L45)都到 [InventoryPostingService](../../../backend/src/lib/inventory-posting.ts#L110)；[命令服務](../../../backend/src/modules/pos/checkout-command.service.ts#L97)同交易保存原鍵及回執。[草稿服務](../../../backend/src/modules/receiving-drafts/receiving-drafts.service.ts#L43)用 actor、tenant 與 revision CAS，不過帳。SERVICE-CAS 12/12、SERVICE-MODULE-TEST 11/11；實際靜態閘通過。 | 0 新違反不等於無耦合：[政策](../../../../../scripts/architecture/boundary-policy.mjs#L13)仍有 CRM／Orders→CSV、Roles→Users 共 4 個命名豁免及 25 個已登錄庫存寫入點。在 #182／#192／#184 有實質需求才換公開入口並清移除的豁免。不另造通用資料層；無法由少數流程推論全部寫入者及資料權限。 |
| **依賴與 CI／發布** | **本機規則已驗。** [依賴規範](../../standards/dependency_management.md)以 backend npm 11.21.0、frontend pnpm 10.34.6 分界；[鎖檔閘](../../../../../scripts/validate-dependency-locks.mjs#L7)拒絕額外 lock。 [CI 分流](../../../../../scripts/ci/plan.mjs#L5)依固定提交父鏈，不信移動的 base；[核心聚合](../../../../../scripts/ci/gate.mjs#L3)要求所選作業成功，只在明確未選時容許 skip。CI-PROOF 54/54。 | 更版才依 owning manifest 與唯一 canonical lock 重建。RC2-14 重複型別候選未採用，不以舊 PR green 放寬版本守門。此稽核新增檔不在 tiny docs whitelist；若之後獲准開 PR，仍跑實際選中的 checks。本地規則通過不是遠端 CI，本輪未啟動。 |
| **主機、資料、備份、資源與日誌** | [原生與資料層稽核](NATIVE-AND-DATA.md)分開列出實際相容切換、退版後備份綁版、資料回讀與權限；也列尚未驗證的整機、周邊和離機。 | 不為文件／測具換正式版；先辨識過渡條件。8 小時耐久依指示暫停，短測不補算。 |

## 對應的可重驗入口

- **UI-AUTH-ADMIN／UI-RECEIVING／UI-CASHIER**：Admin `authTransportHandover`、`authTransportEntry`、`ReceivingDraftPage`，POS `apiClient`、`checkout-input-isolation`、`reservedCheckout`。另外，`native-label-csp.test.mjs` 1/1；SHELL-SPLIT 使用實際兩個 dist，API 是合成 stub，未接門市或標籤 helper。
- **API-WIRE／API-PARAMS／SERVICE-CAS／SERVICE-MODULE-TEST**：`checkout-wire`、`validate.middleware`、合成 UUID 解析對照、`receiving-drafts.service`、`check-boundaries.test.mjs`，實際中介、契約、靜態規則與資料庫替身各自標示；真 DB 證據見原生附錄。
- **CONTRACT-CANON／CONTRACT-DRIFT／DEP-CANON／DEP-EXTRA-LOCK／CI-PROOF**：生成器原樣通過、一條錯鏡像進隔離控制被拒、還原再過；canonical 檢查對額外 Admin lock 反控也拒；`scripts/ci/{plan,workflow}.test.mjs` 是本機規則，不是遠端新回執。

完整 QA 收據保留基準、環境、資料、反例及命令；不向 Git 存放憑證、客戶資料、正式設定或原圖。

## 後續小修：#319、#320、#322（本機候選）

- [#319](https://github.com/skydreamer0/startup/issues/319)：舊 Admin POS 預覽／原型只在開發模式隨原登入保護載入；兩份原型檔保留。正式 Admin dist 不再含原型，Mac 原生仍用既有路由優先交給獨立 POS；Nginx 配置與正式 POS 來源均未修改。
- [#320](https://github.com/skydreamer0/startup/issues/320)：確認舊版 POS 退款登記會在 path UUID 合法但為大寫時錯查不到原單。先用合成資料重現後，單一 controller 改用既有 Schema 解析回傳的 orderId。全域 middleware、退款金額、交易政策、權限和資料表都沒改。其他路徑的 params 使用架構仍依各契約處理，不宣稱全庫遷移。
- [#322](https://github.com/skydreamer0/startup/issues/322)：管理 App 的健康摘要與操作拒絕同時顯示原有 `BACKUP_WRONG_INSTALL` 及保留原備份、確認停寫和停止主機後補當前版冷備的步驟。原備份驗證、拒絕條件、解封與回退流程未改。
- [#321](https://github.com/skydreamer0/startup/issues/321) 的跨 schema 演練仍待另行完成；未放行正式遷移、長時間耐久或現場設備驗收。此處記錄原架構稽核後的小修，不改上方早期基準紀錄。

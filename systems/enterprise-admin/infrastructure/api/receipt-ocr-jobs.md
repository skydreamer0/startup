# 本機收貨辨識工作（候選）

共同路徑為 `/api/v1/admin/receiving-drafts/:id/history/:revision/originals/:assetId/ocr`。沿用 Admin 登入、後端租戶、主要門市、草稿擁有者、`read:products` 與 `read:receipt_originals` 的即時授權及憑證上限。來源限本人 READY PNG。成功回應 HTTP 200、`Cache-Control: private, no-store`，資料在 `{success:true,data}` 的 `data` 內。無路徑、命令、模型或指定擁有者參數。`packages/contracts/src/v2/receipt-ocr.ts` 定義各方法的請求與回覆，`receipt-ocr.openapi.json` 保存公開欄位。四個方法均拒絕額外查詢參數。

| 方法與相對路徑 | 內容與結果 |
|---|---|
| `GET` | 回傳 `{enabled:boolean,job:Job\|null}`。enabled 代表 API 是否允許送件，不代表 Worker 在線。只查詢當前版次最後一筆工作。 |
| `POST` | 嚴格 JSON `{sha256,predecessor}`。sha256 為原圖的 64 位小寫十六進位摘要。首次送出 predecessor 必須是 null。人工重排只可指定同一原圖先前 CANCELLED 或 DEAD 的工作 UUID。相同輸入查回原工作，晚到的舊請求無法產生第二次重排。 |
| `DELETE /:jobId` | 取消本人指定工作，回傳 Job，資料保留。未領取者直接 CANCELLED，執行中先 CANCELLING。重複取消仍可查回。已完成者回應 409。取消不刪除原圖。 |
| `GET /:jobId/proposal` | 限同一原圖的 DONE 工作且草稿版次仍相同。回傳既有 `receipt-ocr-review/v1`，包含 `reviewRequired:true`、原圖繫結及最多 120 個六欄文字片段。 |

`Job` 包含 UUID `id`、`state`、嘗試序號 `fence`（0 至 3）及 `lastError`（null、TIMEOUT、SOURCE_UNAVAILABLE、ENGINE_FAILURE 或 LEASE_EXPIRED）。狀態為 READY、RUNNING、CANCELLING、CANCELLED、STALE、DEAD 或 DONE。查詢、送件與讀取建議都要求當前草稿版次。收到 409 時先回到現行草稿比對。原工作仍可按精確來源取消。

輸入錯誤回應 400。未登入或未授權為 401 或 403。無對應原圖、工作或可讀建議為 404。版次、雜湊、前序或狀態衝突為 409。待處理數達上限為 429。未開放送件或還原暫停為 503。回應遺失時先 GET 查回，不自動改鍵重試。

在「離線 OCR 核對」先查詢主機進度，再由人員決定送出或重排。開啟建議前重新驗證權限與版次。六欄一律從未核對開始，缺值、矛盾或高信心都保留人工判斷。沒有自動儲存、核准、庫存、付款或印表機操作。詳見 [ADR-032](../adr/adr_032_scoped_receipt_jobs.md)。

# RC.2 Mac mini 原生主機｜合成試用與運維邊界
在完整解壓的套件中開 Finder 的 PharmacyHost.app，首次按「環境檢查」→「首次安裝（合成）」→「啟動」。不要單獨搬移已綁定的 App 或原始碼目錄；狀態會核對安裝身分與套件。登入使用主機上受限的合成試用帳號；只有自己在場才顯示。關閉 GUI 不停止主機。按「停止」會停止原安裝並保留資料。這不是實店部署。

* 環境：Apple Silicon、套件準備的 Node 22 與 PostgreSQL 15，無 Docker。開發用 Compose 仍是替代方案。只使用經核對的隨包執行工具；缺檔時保持拒絕，不下載依賴、不接既有 DB。
* 存放：主機使用其使用者私有目錄、SCRAM、只聽私有 Unix socket、受限 API 角色及一個 loopback HTTP origin；後台與收銀使用同一資料根。個人登入管理不是系統管理或未登入開機服務。絕不把 loopback 改綁所有網卡。
* 健康：必須取得此 Node 子程序自己的綁定回執、原 DB 身分／角色及 `/ready`；不能用「該埠有 HTTP 200」冒充。未知狀態不反向殺 PID；停機及資料驗證失敗保持拒絕。
* 登入自啟：預設未啟用。「準備登入啟動」僅產生描述；另經明確同意才註冊目前使用者的 launchd 登入項。人工停止優先；需自行停止後才可啟用或停用。未於真實登入、重啟等設備情境實測時不可視為 H7 通過。
* 停機前對帳：在合成門市停止接單後，趁本機仍就緒按「停機前對帳」。本機維護者使用合成試用主管的範圍。限唯一門市，須核對合成註冊紀錄、在職身分、會員資格、任命及權限。只讀取一次當下的計數，無法凍結後續交易。「未關班」計算尚未關閉的班別，「待確認交易」計算未結案或狀態不明的結帳意圖，「主管註記已收款但無原單」計算主管標為已收款但找不到對應銷售原單的意圖，「原單或付款差異」計算缺單、付款與原單金額不符、主管決議與原單矛盾等交易。各項可能重疊。主管標記不證明實際收到款項，待辦清空也可能還要查收款紀錄。請勿重收或自行補登。即使都是零，仍須逐台核實離線交易、未歸戶舊單、退款、實收與交班，另行核准維護。失敗不代表零筆。此檢查不會自動啟停、改帳、切換版本或取得任何授權。
* 維護：先確認全部櫃台無待定交易，再停止。停機備份將 DB＋原圖放入私有資料夾，以原安裝 HMAC 封存雜湊；不是異機加密備份。「還原至隔離副本」只在新空資料夾驗證全部內容；不回寫舊資料、不解除 Recovery Hold。主機金鑰及離機復原規程需另行驗收。
* 更新／回退：只從另行驗證的新套件啟動管理 App；選前一個套件＋可信帶外取得的新 manifest SHA-256，程式再驗來源、工具與相同 schema、遷移及後端業務／權限程式。切換前建立備份並驗證隔離副本，不修改資料或回復已撤銷的權限。涉及 DB 或政策改動的新版拒絕，另走正式維護審查；此入口不是網路自動更新器。
* 正式網路仍須核准 LAN HTTPS、DNS／憑證、Windows 和 iPad Safari、真人及異機還原。未驗的 H1–H8 依[主機發布矩陣](../../infrastructure/standards/production_runbook.md#mac-mini-rc2-gates)記錄。不要將本機環境合成測試、原生硬體操作、實際門市營運混為一談。

### 免 Terminal 的可攜更新與回退（#303）
本機資料固定在使用者的「資源庫 → Application Support → Pharmacy-Native-RC2」，與程式套件分開。保留舊版整包及其路徑。僅支援本專案完整配發的 Apple Silicon 原生套件，不自動抓取網路版本，也不接受任意 Node/PG 路徑。舊版唯一定錨為已交付 1e84f2b ZIP；更早與自行編譯的版本不自動承接。
1. 從已核對來源拿到完整新 ZIP 和獨立管道的 SHA-256 值；在允許執行前先核對整包。工作人員應預先確認可用的 macOS /usr/bin/python3（本機實測 3.9.6；需要 3.9+ 及可用的 Apple Command Line Tools）及可執行 App 的作業系統政策。現有本機套件採 ad-hoc 簽章、未公證；從網頁重新下載且帶有隔離屬性的 Finder 首次啟動尚須用真正下載流程驗證。若 macOS 阻擋，不要關閉 Gatekeeper、移除隔離或放寬權限；正式配發須使用獲准的簽署/公證流程。
2. 確認櫃台沒有待處理交易、依需要停用舊版的登入啟動；正常停止舊主機。將新程式完整解壓到另一個固定私人資料夾。不要覆蓋先前程式、不要搬資料，也不要按「首次安裝」。
3. 從新套件開啟 PharmacyHost.app，按「切換已驗證版本」、點選原程式所在資料夾，輸入獨立取得的**新 native-kit.json** SHA-256（不同於 ZIP SHA）。兩套實際程式、相依檔、工具位元、資料庫身分、角色與 schema 契約保持相容且冷備份及隔離還原副本都已核對後，系統才切換；維持停機直到按「啟動」。檔案曾被改動時保留舊資料與程式，不自動採認。
4. 需要回退時，正常停止新主機，在新 App 按「回到上一版」。只把程式指向仍保留且通過原雜湊的舊套件，**不把庫存、原圖、訂單、帳號或權限倒回舊備份**。然後從舊套件重新啟動。沒有上一版或指紋不符就保持拒絕，不自動重裝。
5. 「還原至隔離副本」只驗證備份且產生持有副本；不會覆蓋正在使用的資料。改變 DB schema／後端業務權限／Node 或 PG 工具的發行版須另行審查，不能走此相容切換。

**回退後看到 `BACKUP_WRONG_INSTALL`**　先保留最近備份，不要還原或覆蓋。「主機總覽」和「健康與備份檢查」會比對目前程式和最近一份備份收據。只有驗證碼、安裝身分及資料庫身分相符，且兩個版號可以辨別時，才會列出收據上的程式版本。畫面只顯示前 10 碼，供辨識用。看不到版號時請維護者核對原安裝。

最近的收據屬於另一版時，本版的備份及隔離讀回時間仍為未知。系統不會自動挑選更早的備份。確認目前安裝正確，依原程序逐櫃對帳、停寫並停止主機，再按「建立停機備份」和「健康與備份檢查」。隔離還原與異機復原仍須分開驗證。

若顯示 STATE_SYNC_UNCONFIRMED，請保留兩套程式，先核對實際版本與備份，不要盲目重試。已驗證的內容雜湊與單檔原子替換並不代表實體斷電或磁碟故障已實測。

### D08 備份觀測的驗證界線

主機總覽仍只讀取該安裝私人目錄下的 `evidence/d08-v1.json`。一般 v1 合成資料只能呈現警告。另可辨識 `pharmacy.d08.attested.v1` 封裝，驗簽前提是由獨立管道在封印版本中固定核准的來源公鑰與範圍。**本版未登錄任何來源**。本機檔案、環境變數及操作者都不能自行授信。沒有獨立來源、服務失聯、隔離中、資料已滿 30 秒或安裝／PG 系統／主機程式／服務啟動意圖／Postgres 與控制端世代不符，一律不能拿來判定可還原。

`native-d08.test.py` 的測試金鑰只在單次測試記憶體中使用。試用版只受理合成警告，拒收正式觀測；簽章及檢查點摘要無法取代異機證據與資料庫寫入世代對帳。這不會啟動 pgBackRest、停機、改變信任、解除隔離或開放放行。資料庫、WAL、原圖、金鑰及各櫃帳務仍須由獨立設備實測。

### 健康與備份檢查

在對應安裝的主機 App 按「健康與備份檢查」。這項操作會比對整包封印、服務狀態與最近一份停機備份。可在營業中執行，讀取時間隨備份大小增加，核對期間請等候完成再做其他維護。不會停止服務、複製或替換資料。命令列對應 `health-report`。以畫面顯示的服務狀態判斷是否就緒，備份檢查結果另列。

* 新備份在 HMAC 內記錄建立時間，畫面以本機時區顯示。先前沒有時間欄位的備份仍按原格式驗證。發現版本不同、權限或內容異常時，保留原件並查明原因。切換程式後，最近備份可能仍屬於先前版本，請在新版本另做停機備份並驗證隔離副本。
* 「憑證與續期」的「檢查憑證」和開啟主機憑證資料夾前，均會核對目前的主機名稱、簽發鏈、PEM 檔案和私鑰配對。憑證剩餘 14 天內顯示續發提示。若檢查失敗，先關閉入口並保留原檔。該檢查不會安裝根憑證或改變終端信任。
* `19fe60d` 不認識新版保留及對帳紀錄，已核對「未收款」的命令仍可能在舊版過帳。保留後端切換拒絕機制，勿以舊程式接手已寫入新版交易的資料庫。僅在交易協定和後端一致的版本間使用程式回退。跨協定演練只用另建的合成資料。

### 首次安裝中斷

若顯示 `INSTALL_INCOMPLETE_OR_UNKNOWN`，所選的私人目錄已存在，且缺少可核對的 `host.json`。先等候其他已開啟的首次安裝視窗完成，再從**同一套件**按「狀態」。仍顯示此代碼時，保留資料與私有 socket 原貌。若需繼續營業，可回到已驗證安裝的原 App。把套件版本、使用哪個 App、錯誤代碼交給維護者；不要傳送帳密或狀態目錄。維護者須先核對原安裝、程序和磁碟身分，排除仍在寫入，再安排備份及獨立合成試用。現有目錄、未確認的程序及儲存內容均需保留；勿以覆寫、刪鎖、強制停機或重裝處理。未建立完整身分的資料無法自動接手。

### 停機備份的驗證範圍

新版 `native-cold/v2` 在安裝專屬 HMAC 內記錄 PostgreSQL 與原圖的所有相對路徑、檔案或目錄類型、POSIX 權限及檔案 SHA-256，包含空目錄。在還原前及持有副本複製後皆核對。歷史備份只能核對當初簽入的檔案雜湊，目前目錄權限仍須安全；還原顯示 `LEGACY_HASH_COPY_HELD`，需另驗目錄完整性。兩種還原均留在隔離持有狀態。異機啟用、資料庫讀回與主機金鑰託管仍須獨立驗收。

### 主機故障時先做什麼
* 先從完整解壓、固定目錄的 App 開始。若只有 App、被 macOS 移到隔離執行位置、缺少 Apple 系統 Python 3.9+ 或 Command Line Tools，管理器會區分原因並停止；不要把資料搬去迎合程式。下載檔仍須符合組織的簽署規範；app 內檢查不能取代 Apple 平台准入。
* 若只剩資料庫在運轉、管理器顯示 OFFLINE_UNCONFIRMED，先讓所有收銀端停止重試，從原安裝按「停止」、查狀態，再按「啟動」。不得殺不明 PID、建立另一間門市或重新安裝。在舊版 e49f5bc，Supervisor 強殺後，網頁終止但原 PG 可能仍在；此為已重現的舊版結果。本版在原程序與資料庫身分可核對時，最多自動恢復一次；再次失敗會停止重試。若顯示 CLEANUP_UNCONFIRMED，連「啟動／備份／切換版本」也會拒絕，不能將它當作已停機。
* 遇到登入啟動註冊失敗，保持目前人工停止。若 macOS 明確顯示該 job 不存在，且原設定檔及雜湊完整，選「停用登入啟動」可清除本安裝的待定紀錄；無法核對 job、設定曾修改，則拒絕更改。既有 LaunchAgent 是「本人登入」後的模式，不是無人登入開機服務。
* 異卷演練只在新建合成 Apple APFS 私有映像內進行。驗完封存的 HMAC、資料庫身分、原圖、測試資料，再在另一份一次性 PG 副本透過私有 socket、預設唯讀交易查回；未啟動收銀服務，不清除 Recovery Hold。它證明的是「來源主機金鑰仍在時的異卷讀回」，不是失去主機、金鑰、磁碟或電源之後能切換營業。實體異機、離機加密保管與金鑰託管須另行核定；不能拿正式資料試。

### Owned recovery (macOS native, no global daemon)
An explicit Start arms one restart credit for that installation. A same-user private EOF guard inherits the **same existing** supervisor lock before PG starts. On unexpected controller/Node loss, it verifies the original private cluster, stops it, waits for kernel EOF from this generation of Node, and admits at most one recovery. A second loss stays stopped until an operator examines **狀態** and deliberately starts. Manual Stop, rollback and Recovery Hold never grant a restart. An approved login agent remains sole starter if present; no login item is installed automatically. An uncertain identity/cleanup quarantines startup; contact the kit maintainer with the status code, not the state directory or secrets. This is not protection against all processes being killed, storage loss, sabotage by the owning OS account, or OS power loss.

**Supervised maintenance window (not remote permission to run):** identify private synthetic target and baseline original/order and release, verify two independent recoverable copies, stop all writers, record cold backup and its independently held key; ensure operator has console access + a rollback window. With owner's express consent, enable login item from Finder, confirm actual registration and test manual stop vs logged-in restart. Test orderly restart and re-login separately from restart before login (unsupported). Read the same database identity, original hash, order/replay state and service status; ensure one Node and one PG. Disable enrollment and restore baseline. Never reboot a working retail system as a test.

**Second physical host drill (NOT_RUN until separate authorized Mac and escrow exist):** keep source isolated or stopped; use a compatible spare Apple Silicon host with matching PG major/architecture/encoding and approved OS, independently verify trusted program ZIP, database backup HMAC with *separately* escrowed original key, every file and original image before any restore. Transfer only allowed encrypted synthetic recovery material via private media; never put keys or host.json into an Issue, archive for distribution, or ticket. On target first create a held offline data directory distinct from any installation. The current GUI can verify a copy using the original installation key; there is no authorized key-loss/clean-machine activation routine. Use only a disposable copy for read-only PG checks on private Unix sockets, no app side effects. Compare original cluster ID, order/payment, quarantine, originals, authorization, daily close and no outbound replay. If no keys/compatible binaries or a digest differs, stop, never regenerate the evidence; don't initialize over a backup. Keep old host fenced, recovery hold and network closed until a separate operator release. An actual second host, login/reboot, Gatekeeper-notarized distribution and real LAN/physical peripherals do not follow from a local drill.

### 私有 HTTPS 合成試用（與本機模式分開）
預設不監聽 LAN。先在主機準備已獲准、未過期、SAN 涵蓋指定名稱（單一 .local 名稱或私有 IPv4）的 HTTPS 憑證鏈及僅本帳號可讀的對應 PEM 私鑰；瀏覽器須已信任簽發者。管理工具不安裝憑證、不調整系統安全或防火牆，也不假設同網段就可信。若瀏覽器出現憑證警告，停止，不略過。

已有可操作的 RC.2 時，在新套件開啟 **PharmacyCandidate.app**。標題顯示「獨立候選試用」，固定使用 `~/Library/Application Support/Pharmacy-Native-RC2-Candidate` 與本機埠 19773。首次安裝建立新的合成門市。候選帳號、本機網址及備份都來自這個安裝。候選私有 HTTPS 預填埠 8444。原安裝仍由原本的 PharmacyHost.app 管理。

1. 啟動本機服務。在 App 按「開啟私有 HTTPS」，填入實體介面的私有 IPv4、憑證名稱、高埠及明確允許的終端 IPv4，選主機憑證鏈與私鑰。使用日期選擇器指定**主機當地的關閉時間**，核對名稱、終端與日期後開啟。一次最長可設定未來 24 小時，且須在主機憑證效期內。
2. 「複製後台網址」「複製收銀網址」會先查詢正在監聽的入口。每台終端以自己的合成帳號登入。入口開放時段、登入權杖與憑證獨立到期。原生套件的存取權杖預設 15 分鐘、更新權杖 7 天，入口續期維持原來的帳號權限及登入期限。
3. 主機管理視窗每 15 秒更新剩餘時間、關閉時間與目前主機憑證到期日。剩餘 15 分鐘時顯示提醒，並向 macOS 要求使用者注意此視窗。保持視窗開啟可接收提醒。主機管理者按「延長入口」選擇更晚的關閉時間。續期沿用同一批終端及憑證，並核對原授權仍有效。如入口已到期，請重新核對後開啟。
4. 按「關閉私有 HTTPS」可即時關閉。到期、憑證失效、介面遺失、主機停止或服務重新啟動會關閉入口並切斷現有遠端連線。若收銀端送出結帳後失聯，保留該筆交易，重新開啟入口後登入查回原單。付款結果不明時請主管核對付款紀錄，勿再收款。本機仍可處理其他正常交易。更換 Wi-Fi、終端 IP 或憑證前先關閉入口，再重新核准。

命令列與 App 使用同一個主機擁有者控制通道及私有安裝身分。`lan-enable --lan-until <UTC ISO 8601 時刻>` 配合原來的憑證、終端及確認參數可設定絕對關閉時間。舊指令省略該選項時仍開放最多兩小時。`lan-status` 回報 `until`、`remainingSeconds`、`certificateUntil` 及 `revision`。續期時使用 `lan-renew --lan-revision <目前 revision> --lan-until <新 UTC 時刻> --confirm RENEW_PRIVATE_TEST_LAN`。主機及 state 等安裝參數須與目前安裝相符。人工停用使用 `lan-disable`。授權只存在於正在執行的服務中。

「憑證與續期」提供本機專用 Bonjour 名稱、到期日、公開根 SHA-256，以及建立或續發 90 日主機憑證。公開根由指定裝置的管理者比對指紋並註冊。主機使用的私鑰留在使用者的私有目錄。詳見[裝置信任與續期](mac-trial-tls/裝置信任與續期.txt)。

### 試用帳號與收貨覆核

新建合成門市在「檢視試用帳號」列出三個獨立帳號。確認後由主機 App 直接顯示，可手動選取需要的帳號或密碼；登入後關閉該視窗。主管可建立商品、開班、辦理收貨，在此合成門市另獲任命管理試用營業規則。收銀員操作 POS，設定讀者查閱帳號設定。升級保留既有門市的人員與權限。

在後台「收貨」保存私人草稿、保存原圖，從同一版本的原圖列下載 PNG 與「離線辨識用識別檔」。在 Mac 主機 App 按「產生離線 OCR 建議」，先選識別檔，再選 PNG。Finder 會選取產生的 JSON。回到該筆原圖的「離線 OCR 人工核對」選擇建議檔，逐欄對照原圖、勾選已核對、帶入指定行並保存。到貨分配、放行及收貨過帳各自需要明確操作。

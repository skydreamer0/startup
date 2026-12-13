# Windows 11 本機試用安裝

**備用主機研究（暫停）：** 這份既有操作與證據保留供研究，不是門市主機部署指示，也不是任何 Windows 操作終端的安裝前置。正式架構與路線見 [ADR-011](../../infrastructure/adr/adr_011_production_deployment.md) 與 [主機放行表](../../infrastructure/standards/production_runbook.md#mac-mini-rc2-gates)。

Windows 圖形入口透過 `wsl.exe` 呼叫已審查的 Linux 安裝流程。Windows 負責操作視窗與瀏覽器，服務、程式碼和私密金鑰放在 WSL2 Linux 檔案系統及本機 Docker 資料卷。這是 **WSL2 原始碼試用套件**。原生 MSI、離線封裝、門市營運與資料遷移另行驗收。

## 事前準備

1. 使用已準備好的 Windows 11、標準 WSL2 Linux 核心和單一受信任的 Linux 發行版（如 Ubuntu 24.04）。在 Windows PowerShell 用 `wsl.exe --list --verbose` 確認版本欄為 **2**，並記下發行版的精確名稱。以一般 Windows 與 Linux 帳號執行。Linux 使用者的家目錄須在 WSL2 Linux 的 ext4 檔案系統，不能設在 Windows 磁碟掛載點。 [Microsoft WSL 互通與 localhost 文件](https://learn.microsoft.com/en-us/windows/dev-environment/wsl-interop)
2. 請先由裝置管理者在該發行版準備 `/usr/bin/python3`、Node.js **22.12 以上的 22.x** 及 Docker Compose **2.24.4 以上**。Linux Node 和 Docker CLI 須可從 `/usr/local/bin:/usr/bin:/bin` 找到；只在 Linux 互動式終端載入的工具版本管理設定不適用。引擎須能由一般 Linux 使用者透過本機 `/var/run/docker.sock` 使用。若採用既有 Docker Desktop，請開啟 WSL2 引擎並啟用指定發行版的 WSL Integration。保持原先核准的授權、權限和安裝設定。 [Docker WSL2 整合文件](https://docs.docker.com/desktop/features/wsl/)
3. 若要使用圖形介面建立門市、庫位與帳戶，請由裝置管理者在該發行版預先啟用 WSLg GUI，並準備 Linux Python Tk（Ubuntu 套件為 `python3-tk`）。需要 WSLg 的本機 X11 顯示插座。沒有 WSLg 的主機仍可使用 WinForms 安裝、啟動及開啟已驗證的本機服務。 [Microsoft WSL GUI 文件](https://learn.microsoft.com/en-us/windows/wsl/tutorials/gui-apps)
4. 準備受信任的 RC.1 v2 封包 `pharmacy-rc1-<完整提交 SHA>-v2.tar.gz`，由獨立可信管道取得該封包的完整 SHA-256。封包放在本機 Windows 磁碟。從已驗證來源取得同一版本的 `Open-Pharmacy-Windows.ps1` 及同目錄的 `windows-wsl-trial.py`。首次建置需要網路、儲存空間與可信的 Docker 來源。啟動器使用既有 WSL2、Docker 及 Node；裝置安裝、提高權限和更改執行政策由裝置管理者處理。

## 首次安裝及後續啟動

1. 在 Windows 檔案總管對 `Open-Pharmacy-Windows.ps1` 按右鍵「使用 PowerShell 執行」，或在已獲准的 Windows PowerShell 5.1 執行該檔。填入發行版名稱、選取未解壓縮的封包並輸入獨立取得的 SHA-256，然後按 **首次安裝並啟動**。
2. 視窗會在私密 Linux 檔案系統複製並驗證封包，展開受限制的 tar 成員，再依序執行共用安裝器的 `init`、`check` 和 `start`。程式碼位在 `~/.pharmacy-rc1/checkout`。金鑰與原安裝憑證另存於 `~/.pharmacy-rc1/keys` 的 0700 私密目錄下。保護 WSL 磁碟及備份，並依 [共用安裝說明](LOCAL-RC.md) 保存獨立加密備份。啟動器不要求輸入 DB 金鑰或帳戶密碼。若先前安裝留下部分 Docker 資源，保留原資料並依 [復原手冊](README.md) 處理。
3. 後續使用同一發行版與引擎，按 **啟動既有安裝**。共用 `resume` 會在啟動前驗證現有容器、映像、網路、連接埠、資料卷及原安裝憑證。開啟後台或收銀時，視窗會比對 Windows 迴路位址的頁面內容是否與 WSL2 啟動後讀到的內容相符。若比對失敗，請先檢查該安裝機的 WSL2 localhost 轉送與 18770 連接埠。維持 `127.0.0.1`，勿新增 LAN 轉送、Docker TCP 端點或公開連接埠。
4. 首次使用，按 **門市與帳號設定** 開啟同一版本的 Linux 圖形設定視窗。私密金鑰檔路徑與本機 Docker Unix socket 已預填。先建立唯讀門市設定帳戶並安全記下識別碼；依視窗提示先停止服務、設定第一庫位、再啟動既有安裝，最後依已核准的人員授權登記主管與收銀員。密碼在 Linux 的遮罩欄位輸入，透過受保護的 stdin 送給既有設定操作。Windows 視窗不接收密碼。結束後關閉 Linux 設定視窗，回到 Windows 按鈕。關閉 Windows 啟動視窗後，已啟動的服務會繼續執行。
5. 若主機沒有 WSLg 或 Linux Python Tk，圖形設定入口會顯示缺少的條件。這類主機的門市、庫位及帳號設定仍可依 [共用安裝說明](LOCAL-RC.md) 在原 WSL2 發行版完成，使用 `~/.pharmacy-rc1/checkout/systems/enterprise-admin`、該發行版的 `$HOME/.pharmacy-rc1/keys/keys.json` 與 `realpath /var/run/docker.sock` 的結果。

## 驗證範圍

- 本機 Python 或 Ubuntu CI 驗證 SHA-256、受限制的封包展開、路徑、安裝順序和清理負向案例。
- Windows hosted CI 以真實 Windows PowerShell 5.1、WinForms 及原生子程序驗證 argv／UTF-8 stdin 與啟動前的介面狀態。測試用子程序代替 `wsl.exe`，沒有建立發行版、啟動 Docker 或安裝門市資料。Python 測試另核對 WSLg 圖形設定參數與缺少本機插座時的拒絕。
- Windows 11 真正 WSL2／Docker 潔淨安裝、WSLg 設定視窗與帳戶實寫、Windows 迴路轉送、開機重啟、裝置及效能仍待驗。完成時記錄 archive SHA-256、Windows/WSL2/Docker 版本、實際動作與清理結果。

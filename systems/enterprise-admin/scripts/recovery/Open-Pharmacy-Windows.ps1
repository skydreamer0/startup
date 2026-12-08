# Run with Windows PowerShell 5.1 in the signed-in user's normal session.
Set-StrictMode -Version Latest

function New-PharmacyBridgeStartInfo([string]$WslPath, [string]$Distribution, [string]$PythonSource) {
    if ($Distribution -cnotmatch '\A[A-Za-z0-9][A-Za-z0-9._-]{0,63}\z') {
        throw '請輸入已安裝的 WSL2 發行版名稱，例如 Ubuntu-24.04。'
    }
    $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($PythonSource))
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = $WslPath
    # Distribution is an ASCII token and the program contains only fixed syntax and Base64.
    # User paths/digests are UTF-8 JSON on stdin. There is no cmd.exe or Linux shell.
    $start.Arguments = "--distribution $Distribution --cd / --exec /usr/bin/python3 -I -c `"exec(__import__('base64').b64decode('$encoded'))`""
    if ($start.Arguments.Length -gt 30000) { throw 'WSL 啟動程式超出長度限制。' }
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    return $start
}

function Start-PharmacyBridge($StartInfo, [hashtable]$Request) {
    $payload = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $Request -Compress))
    if ($payload.Length -gt 4000) { throw '安裝路徑太長，請移至本機較短路徑後再選取。' }
    $process = [Diagnostics.Process]::Start($StartInfo)
    try {
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        try {
            $process.StandardInput.BaseStream.Write($payload, 0, $payload.Length)
        }
        catch [IO.IOException] {
            # An unavailable distribution can close the pipe before the write.
            # Completion reports only a generic, non-sensitive diagnostic.
        }
        finally { $process.StandardInput.BaseStream.Close() }
        return @{ Process = $process; Output = $stdout; Error = $stderr }
    }
    catch {
        $process.Dispose()
        throw
    }
}

function Read-PharmacyBridgeResult([int]$ExitCode, [string]$Output, [string]$Mode = 'launch') {
    if ($Mode -ceq 'setup' -and $ExitCode -eq 0 -and $Output -cmatch '\AOK SETUP\r?\n?\z') {
        return @{ Setup = $true }
    }
    if ($Mode -cne 'setup' -and $ExitCode -eq 0 -and $Output -cmatch '\AOK ([0-9a-f]{64}) ([0-9a-f]{64})\r?\n?\z') {
        return @{ Admin = $Matches[1]; POS = $Matches[2] }
    }
    $messages = @{
        WSLG = '無法開啟門市與帳號設定。請確認此發行版支援 WSLg 並已安裝 Linux Python Tk。'
        WSL2 = '請使用標準 WSL2 Linux 核心與一般 Linux 使用者。'
        PRIVATE_PATH = '安裝需要 WSL2 Linux 檔案系統與擁有者專用資料夾。'
        NODE = 'WSL2 找不到系統路徑內的 Node.js 22.12 或更新的 22.x 版。'
        DOCKER = '請確認此發行版可經本機 Unix socket 使用 Docker 引擎與 Compose 2.24.4 以上。'
        ARCHIVE_INPUT = '請選取保存在本機磁碟的 RC.1 v2 原始碼封包。'
        ARCHIVE_DIGEST = '封包的 SHA-256 與獨立取得的值不符。'
        ARCHIVE_LAYOUT = '封包結構不符，安裝已停止。'
        EXISTS = '已有不同的來源或已完成的安裝，請使用啟動既有安裝。'
        NO_INSTALLATION = '找不到已完成的安裝，請先使用首次安裝。'
        BUSY = '此 WSL2 發行版正在執行另一個安裝操作。'
        LOCAL_PAGE = '服務啟動後無法在 WSL2 本機讀取後台或收銀頁。'
        START = '首次安裝未完成。若引擎已有部分資源，請依復原手冊處理並保留資料。'
        RESUME = '無法驗證或啟動既有安裝，請依復原手冊檢查原本的引擎與安裝憑證。'
        INIT = '建立私密安裝金鑰失敗。'
        CHECK = '本機 Compose 設定未通過檢查。'
    }
    if ($ExitCode -ne 0 -and $Output -cmatch '\AREFUSED ([A-Z_0-9]+)\r?\n?\z') {
        $code = $Matches[1]
        if ($messages.ContainsKey($code)) { throw $messages[$code] }
    }
    throw '無法完成 WSL2 操作。請確認發行版名稱、Python 3 和 Windows 安裝說明。'
}

function Test-PharmacyLoopback([string]$Address, [string]$Expected) {
    $request = [Net.HttpWebRequest]::Create($Address)
    $request.Proxy = $null
    $request.AllowAutoRedirect = $false
    $request.Timeout = 3500
    $request.ReadWriteTimeout = 3500
    try {
        $response = $request.GetResponse()
        try {
            if ([int]$response.StatusCode -ne 200 -or $response.ContentType -notmatch '^text/html(?:;|$)') { return $false }
            $stream = $response.GetResponseStream()
            $bytes = New-Object IO.MemoryStream
            $hash = [Security.Cryptography.SHA256]::Create()
            try {
                $buffer = New-Object byte[] 8192
                while (($read = $stream.Read($buffer, 0, $buffer.Length)) -gt 0) {
                    if ($bytes.Length + $read -gt 1MB) { return $false }
                    $bytes.Write($buffer, 0, $read)
                }
                $bytes.Position = 0
                $actual = [BitConverter]::ToString($hash.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
                return $actual -ceq $Expected
            }
            finally { $hash.Dispose(); $bytes.Dispose(); $stream.Dispose() }
        }
        finally { $response.Dispose() }
    }
    catch [Net.WebException] { return $false }
    catch [IO.IOException] { return $false }
}

function New-PharmacyWindowsForm {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $form = New-Object Windows.Forms.Form
    $form.Text = 'Pharmacy RC.1 本機試用'
    $form.ClientSize = New-Object Drawing.Size(650, 368)
    $form.StartPosition = 'CenterScreen'
    $form.AutoScaleMode = [Windows.Forms.AutoScaleMode]::Dpi
    $form.FormBorderStyle = [Windows.Forms.FormBorderStyle]::FixedDialog
    $form.MaximizeBox = $false

    function addLabel($text, $x, $y, $width, $height) {
        $label = New-Object Windows.Forms.Label
        $label.Text = $text
        $label.Location = New-Object Drawing.Point($x, $y)
        $label.Size = New-Object Drawing.Size($width, $height)
        $form.Controls.Add($label)
        return $label
    }
    function addTextBox($name, $y, $width) {
        $box = New-Object Windows.Forms.TextBox
        $box.Name = $name
        $box.Location = New-Object Drawing.Point(154, $y)
        $box.Size = New-Object Drawing.Size($width, 23)
        $box.MaxLength = 1024
        $form.Controls.Add($box)
        return $box
    }
    function addButton($name, $text, $x, $y, $width) {
        $button = New-Object Windows.Forms.Button
        $button.Name = $name
        $button.Text = $text
        $button.Location = New-Object Drawing.Point($x, $y)
        $button.Size = New-Object Drawing.Size($width, 40)
        $form.Controls.Add($button)
        return $button
    }

    [void](addLabel '在 Windows 開始安裝。服務、原始碼與私密金鑰保留於所選的 WSL2 Linux 發行版。僅供隔離試用。' 18 14 614 43)
    [void](addLabel 'WSL2 發行版' 18 67 130 23)
    $distro = addTextBox 'Distribution' 63 462
    $distro.Text = 'Ubuntu'
    [void](addLabel 'RC.1 v2 封包' 18 101 130 23)
    $archive = addTextBox 'Archive' 97 365
    $archive.ReadOnly = $true
    $browse = addButton 'Browse' '選擇…' 530 93 86
    $browse.Height = 30
    [void](addLabel '獨立取得的 SHA-256' 18 137 134 24)
    $digest = addTextBox 'Digest' 133 462
    $digest.MaxLength = 64

    $install = addButton 'Install' '首次安裝並啟動' 18 174 148
    $resume = addButton 'Resume' '啟動既有安裝' 176 174 148
    $admin = addButton 'Admin' '開啟後台' 334 174 136
    $pos = addButton 'POS' '開啟收銀' 480 174 136
    $admin.Enabled = $false
    $pos.Enabled = $false
    $setup = addButton 'Setup' '門市與帳號設定' 18 223 170
    $setup.Enabled = $false
    $status = addLabel '請先備妥 Windows 安裝說明中的 WSL2、Docker 與 Node.js。首次安裝需驗證封包。' 18 280 614 74
    $state = @{ Operation = $null; Hashes = $null; Action = $null }
    $timer = New-Object Windows.Forms.Timer
    $timer.Interval = 300

    $distro.Add_TextChanged({
        $state.Hashes = $null
        $admin.Enabled = $false
        $pos.Enabled = $false
        $setup.Enabled = $false
    }.GetNewClosure())
    $browse.Add_Click({
        $dialog = New-Object Windows.Forms.OpenFileDialog
        $dialog.Filter = 'RC.1 v2 (*.tar.gz)|pharmacy-rc1-*-v2.tar.gz'
        try {
            if ($dialog.ShowDialog($form) -eq [Windows.Forms.DialogResult]::OK) { $archive.Text = $dialog.FileName }
        }
        finally { $dialog.Dispose() }
    }.GetNewClosure())
    $bridgeSourcePath = Join-Path $PSScriptRoot 'windows-wsl-trial.py'
    $newBridge = ${function:New-PharmacyBridgeStartInfo}
    $startBridge = ${function:Start-PharmacyBridge}
    $readResult = ${function:Read-PharmacyBridgeResult}
    $testLoopback = ${function:Test-PharmacyLoopback}
    $begin = {
        param($action)
        if ($null -ne $state.Operation) { return }
        try {
            $request = @{ action = $action }
            if ($action -eq 'install') {
                if ($archive.Text -cnotmatch '\A[A-Za-z]:\\' -or $digest.Text -notmatch '\A[0-9a-f]{64}\z') {
                    throw '請選擇本機 v2 封包並填入獨立取得的完整 SHA-256。'
                }
                $request.archive = $archive.Text
                $request.digest = $digest.Text.ToLowerInvariant()
            }
            $source = [IO.File]::ReadAllText($bridgeSourcePath)
            $wsl = Join-Path ([Environment]::GetFolderPath('System')) 'wsl.exe'
            if (-not (Test-Path -LiteralPath $wsl -PathType Leaf)) { throw '找不到 wsl.exe。請先由裝置管理者依文件準備 WSL2。' }
            $start = & $newBridge $wsl ($distro.Text.Trim()) $source
            if ($action -cne 'setup') { $state.Hashes = $null }
            $state.Action = $action
            $setup.Enabled = $false
            $admin.Enabled = $false
            $pos.Enabled = $false
            $state.Operation = & $startBridge $start $request
            $install.Enabled = $false
            $resume.Enabled = $false
            $distro.Enabled = $false
            $browse.Enabled = $false
            $digest.Enabled = $false
            $status.Text = if ($action -ceq 'setup') {
                '正在開啟 WSLg 的門市與帳號設定。完成之後請關閉 Linux 設定視窗。'
            } else {
                '正在驗證並啟動。首次建置需要下載相依元件，請保持視窗開啟。'
            }
            $timer.Start()
        }
        catch { $status.Text = $_.Exception.Message }
    }.GetNewClosure()

    $timer.Add_Tick({
        $operation = $state.Operation
        if (-not ($operation.Process.HasExited -and $operation.Output.IsCompleted -and $operation.Error.IsCompleted)) { return }
        $timer.Stop()
        try {
            $result = & $readResult $operation.Process.ExitCode ($operation.Output.GetAwaiter().GetResult()) $state.Action
            if ($state.Action -ceq 'setup') {
                $status.Text = '已關閉門市與帳號設定。可重新啟動或開啟本機服務。'
            } else {
                $state.Hashes = $result
                $status.Text = 'WSL2 本機服務已通過驗證。首次使用請開啟門市與帳號設定。'
            }
        }
        catch { $status.Text = $_.Exception.Message }
        finally {
            $operation.Process.Dispose()
            $state.Operation = $null
            $state.Action = $null
            $admin.Enabled = $null -ne $state.Hashes
            $pos.Enabled = $null -ne $state.Hashes
            $setup.Enabled = $null -ne $state.Hashes
            $install.Enabled = $true
            $resume.Enabled = $true
            $distro.Enabled = $true
            $browse.Enabled = $true
            $digest.Enabled = $true
        }
    }.GetNewClosure())

    $open = {
        param($name, $path)
        if ($null -eq $state.Hashes) { return }
        $url = 'http://127.0.0.1:18770' + $path
        if (& $testLoopback $url $state.Hashes[$name]) {
            Start-Process -FilePath $url
        }
        else { $status.Text = 'Windows 本機頁面與 WSL2 服務不符。請檢查 localhost 轉送與連接埠，不要在其他頁面登入。' }
    }.GetNewClosure()
    $install.Add_Click({ & $begin 'install' }.GetNewClosure())
    $resume.Add_Click({ & $begin 'resume' }.GetNewClosure())
    $setup.Add_Click({ & $begin 'setup' }.GetNewClosure())
    $admin.Add_Click({ & $open 'Admin' '/' }.GetNewClosure())
    $pos.Add_Click({ & $open 'POS' '/pos/' }.GetNewClosure())
    $form.Add_FormClosing({
        param($sender, $event)
        if ($null -ne $state.Operation) { $event.Cancel = $true }
    }.GetNewClosure())
    $form.Add_FormClosed({ $timer.Dispose() }.GetNewClosure())
    return $form
}

if ($MyInvocation.InvocationName -ne '.') {
    $form = New-PharmacyWindowsForm
    try { [void]$form.ShowDialog() }
    finally { $form.Dispose() }
}

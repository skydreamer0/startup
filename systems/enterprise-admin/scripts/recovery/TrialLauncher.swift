import AppKit
import Foundation

// The original temporary launcher supplies the kit directory. A packaged Finder
// app lives directly beside these scripts; moving the app by itself is not an update.
let explicitRoot = CommandLine.arguments.count >= 2 && CommandLine.arguments[1].hasPrefix("/")
let root = explicitRoot ? URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true) : Bundle.main.bundleURL.resolvingSymlinksInPath().deletingLastPathComponent()
let releasePath = root.appendingPathComponent("local-release.mjs").path

let hostMessages = [
    "NO_CLI": "找不到 Docker；未安裝或啟動任何服務。",
    "CLI_ERROR": "無法執行 Docker；未更改服務。",
    "INVALID_SOCKET": "請選擇本機的 Docker Unix socket。",
    "SOCKET_UNAVAILABLE": "找不到選定的 Docker socket，或目前沒有讀取權限。",
    "ENGINE_UNAVAILABLE": "找得到 Docker，但無法連上選定的本機引擎。",
    "NO_COMPOSE": "找不到可執行的 Docker Compose。",
    "COMPOSE_UNVERIFIED": "無法確認 Compose 版本；請使用已驗證的穩定版。",
    "COMPOSE_TOO_OLD": "需要 Docker Compose 2.24.4 以上版本。",
    "ENGINE_READY": "Docker 與 Compose 可用；尚未檢查藥局服務、帳號或資料。"
]
let healthLabels = ["HEALTHY":"健康探測通過", "STARTING":"啟動中", "UNHEALTHY":"探測失敗", "STOPPED":"已停止", "RUNNING_NO_PROBE":"已執行／無健康探測", "UNKNOWN":"狀態未知"]
let hostServices = ["資料庫","後端","後台","收銀","入口"]
func observedHealth(_ line: String) -> String? {
    let codes = line.components(separatedBy: ",")
    guard codes.count == hostServices.count, codes.allSatisfy({healthLabels[$0] != nil}) else {return nil}
    return zip(hostServices,codes).map { $0.0 + "：" + healthLabels[$0.1]! }.joined(separator: "　")
}
func hostEnvironment() -> [String:String] {
    var env = ProcessInfo.processInfo.environment
    env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:" + NSHomeDirectory() + "/.local/bin:" + (env["PATH"] ?? "")
    return env
}
func diagnoseHost(_ socket: String) -> String {
    let p = Process(); p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    p.arguments = ["node", root.appendingPathComponent("host-preflight.mjs").path, socket]
    p.environment = hostEnvironment(); p.currentDirectoryURL = root
    let out = Pipe(); p.standardInput = FileHandle.nullDevice; p.standardOutput = out; p.standardError = FileHandle.nullDevice
    do { try p.run(); let data = out.fileHandleForReading.readDataToEndOfFile(); p.waitUntilExit()
        let code = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return hostMessages[code] != nil && (code == "ENGINE_READY" ? p.terminationStatus == 0 : p.terminationStatus == 1) ? code : "UNKNOWN"
    } catch { return "UNKNOWN" }
}
let diagFailure = "無法取得診斷。請確認 Node 與完整來源套件位於原處；未啟動服務。"

func alert(_ title: String, _ text: String) {
    let a = NSAlert(); a.messageText = title; a.informativeText = text; a.runModal()
}
func form(_ title: String, _ fields: [(String, String, Bool)], hint: String = "請安全記錄識別碼；中斷後必須使用完全相同的資料重試。") -> [String: String]? {
    let a = NSAlert(); a.messageText = title
    a.informativeText = hint
    a.addButton(withTitle: "繼續"); a.addButton(withTitle: "取消")
    let stack = NSStackView(); stack.orientation = .vertical; stack.alignment = .leading; stack.spacing = 5
    var entries: [(String, NSTextField)] = []
    for (key, value, secret) in fields {
        let row = NSStackView(); row.orientation = .horizontal; row.spacing = 8
        let label = NSTextField(labelWithString: key); label.widthAnchor.constraint(equalToConstant: 150).isActive = true
        let input: NSTextField = secret ? NSSecureTextField(string: value) : NSTextField(string: value)
        input.widthAnchor.constraint(equalToConstant: 330).isActive = true
        row.addArrangedSubview(label); row.addArrangedSubview(input); stack.addArrangedSubview(row)
        entries.append((key, input))
    }
    a.accessoryView = stack
    guard a.runModal() == .alertFirstButtonReturn else { return nil }
    var result: [String: String] = [:]
    for (key, input) in entries { result[key] = input.stringValue; input.stringValue = "" }
    guard result.values.allSatisfy({ !$0.isEmpty }) else { alert("資料不完整", "請填寫所有欄位。若需重試請使用相同識別碼。跟隨安裝說明。\n"); return nil }
    return result
}
func uuid() -> String { UUID().uuidString.lowercased() }
func canonical(_ url: URL) -> URL? {
    guard let path = realpath(url.path, nil) else { return nil }
    defer { free(path) }
    return URL(fileURLWithPath: String(cString: path))
}

final class Controller: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    var keys = NSTextField(string: "")
    var socket = NSTextField(string: NSHomeDirectory() + "/.docker/run/docker.sock")
    var status = NSTextField(labelWithString: "請依序建立金鑰、檢查設定、首次安裝。")
    var buttons: [NSButton] = []
    var busy = false
    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 560), styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
        window.title = "藥局中央主機管理 — 本機試用"
        window.center(); window.delegate = self
        let stack = NSStackView(); stack.orientation = .vertical; stack.alignment = .leading; stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        window.contentView!.addSubview(stack)
        NSLayoutConstraint.activate([stack.leadingAnchor.constraint(equalTo: window.contentView!.leadingAnchor, constant: 20), stack.trailingAnchor.constraint(equalTo: window.contentView!.trailingAnchor, constant: -20), stack.topAnchor.constraint(equalTo: window.contentView!.topAnchor, constant: 20)])
        let heading = NSTextField(labelWithString: "藥局中央主機管理｜限本機試用，尚未核准門市營運")
        heading.font = NSFont.boldSystemFont(ofSize: 18); stack.addArrangedSubview(heading)
        for (label, input, selector) in [("私密金鑰檔", keys, #selector(selectKeys)), ("Docker Unix socket", socket, #selector(selectSocket))] {
            let row = NSStackView(); row.orientation = .horizontal; row.spacing = 8
            let title = NSTextField(labelWithString: label); title.widthAnchor.constraint(equalToConstant: 110).isActive = true
            input.widthAnchor.constraint(equalToConstant: 400).isActive = true
            row.addArrangedSubview(title); row.addArrangedSubview(input)
            let b = NSButton(title: "選擇…", target: self, action: selector); row.addArrangedSubview(b); buttons.append(b)
            if input === keys {
                let create = NSButton(title: "建立私密資料夾…", target: self, action: #selector(createPrivateFolder))
                row.addArrangedSubview(create); buttons.append(create)
            }
            stack.addArrangedSubview(row)
        }
        let labels = [["建立金鑰", "檢查設定", "首次安裝"], ["建立唯讀帳戶", "登記主管", "登記收銀員"], ["已安裝服務狀態", "啟動既有安裝", "停止"], ["開啟後台", "開啟收銀", "安裝說明"], ["設定第一庫位（需先停止）", "檢查 Docker 環境"]]
        for (r, rowLabels) in labels.enumerated() {
            let row = NSStackView(); row.orientation = .horizontal; row.spacing = 8
            for (c, label) in rowLabels.enumerated() {
                let b = NSButton(title: label, target: self, action: #selector(clicked(_:))); b.tag = r * 3 + c
                b.widthAnchor.constraint(equalToConstant: 180).isActive = true
                row.addArrangedSubview(b); buttons.append(b)
            }
            stack.addArrangedSubview(row)
        }
        status.lineBreakMode = .byWordWrapping; status.maximumNumberOfLines = 3; stack.addArrangedSubview(status)
        window.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true)
    }
    @objc func selectKeys() { let p = NSOpenPanel(); p.canChooseFiles = true; p.canChooseDirectories = false; if p.runModal() == .OK, let u = p.url { keys.stringValue = canonical(u)?.path ?? u.path } }
    @objc func createPrivateFolder() {
        let panel = NSOpenPanel(); panel.canChooseFiles = false; panel.canChooseDirectories = true
        panel.message = "選擇安裝檔案以外的資料夾；將建立新的私密子資料夾。"
        guard panel.runModal() == .OK, let chosen = panel.url else { return }
        guard let parent = canonical(chosen) else { alert("路徑不適用", "無法解析所選資料夾。 "); return }
        let target = parent.appendingPathComponent("Pharmacy-RC1-secrets", isDirectory: true)
        let repo = root.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().standardizedFileURL.path
        guard target.path != repo && !target.path.hasPrefix(repo + "/") else { alert("路徑不適用", "請選擇安裝檔案以外的資料夾。"); return }
        do {
            // mkdir creates exactly one new directory and refuses any existing entry or symlink.
            guard mkdir(target.path, 0o700) == 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
            keys.stringValue = target.appendingPathComponent("keys.json").path
            status.stringValue = "已建立新的私密資料夾；請接著建立金鑰。"
        } catch { alert("無法建立資料夾", "名稱已存在或沒有權限。請選擇其他位置；未變更既有資料夾。") }
    }
    @objc func selectSocket() { let p = NSOpenPanel(); if p.runModal() == .OK, let u = p.url { socket.stringValue = canonical(u)?.path ?? u.path } }
    @objc func clicked(_ sender: NSButton) {
        let tag = sender.tag
        if tag == 13 {
            let sock = socket.stringValue
            busy = true; buttons.forEach { $0.isEnabled = false }; status.stringValue = "檢查本機環境中…"
            DispatchQueue.global(qos: .userInitiated).async {
                let result = diagnoseHost(sock)
                DispatchQueue.main.async {
                    self.busy = false; self.buttons.forEach { $0.isEnabled = true }; self.status.stringValue = hostMessages[result] ?? diagFailure
                }
            }
            return
        }
        if (9...11).contains(tag) {
            let value = tag == 9 ? "http://127.0.0.1:18770/" : tag == 10 ? "http://127.0.0.1:18770/pos/" : root.appendingPathComponent("LOCAL-RC.md").absoluteString
            if let u = URL(string: value) { NSWorkspace.shared.open(u) }; return
        }
        guard !keys.stringValue.isEmpty, !socket.stringValue.isEmpty else { alert("缺少路徑", "請指定私密金鑰檔與 Docker socket。") ; return }
        let command = tag == 12 ? "first-location" : ["init", "check", "start", "first-store", "enroll-operator", "enroll-operator", "host-health", "resume", "stop"][tag]
        var payload: [String: String]? = nil
        if tag == 2 {
            let a = NSAlert(); a.messageText = "首次安裝僅限全新、未使用的本機安裝。"; a.addButton(withTitle:"繼續"); a.addButton(withTitle:"取消")
            guard a.runModal() == .alertFirstButtonReturn else { return }
        }
        if tag == 3 {
            guard let f = form("建立唯讀設定帳戶", [("tenantId",uuid(),false),("adminId",uuid(),false),("storeName","",false),("adminName","",false),("adminEmail","",false),("password","",true)]) else { return }
            payload = f
        }
        if tag == 12 {
            guard var f = form("設定第一庫位（安裝需先停止）", [("tenantId","",false),("locationId",uuid(),false),("code","",false),("name","",false)]) else { return }
            f["storeId"] = f["tenantId"]!; payload = f
        }
        if tag == 4 || tag == 5 {
            let profile = tag == 4 ? "SUPERVISOR" : "CASHIER"
            guard var f = form("登記 " + profile, [("tenantId","",false),("readerId","",false),("userId",uuid(),false),("operationId",uuid(),false),("email","",false),("fullName","",false),("password","",true),("reason","",false)]) else { return }
            f["storeId"] = f["tenantId"]!; f["profile"] = profile; f["confirmation"] = "ENROLL:\(f["storeId"]!):\(f["userId"]!):\(profile)"; payload = f
        }
        run(command, payload)
    }
    func run(_ command: String, _ payload: [String: String]?) {
        let key = keys.stringValue, sock = socket.stringValue
        let data: Data
        do { data = try payload.map { try JSONSerialization.data(withJSONObject: $0) } ?? Data() }
        catch { alert("資料錯誤", "無法處理設定資料。"); return }
        busy = true; buttons.forEach { $0.isEnabled = false }; status.stringValue = "執行中，請勿關閉視窗…"
        DispatchQueue.global(qos: .userInitiated).async {
            let p = Process(); p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
            p.arguments = ["node", releasePath, command, key] + (command == "init" ? [] : [sock])
            p.environment = hostEnvironment(); p.currentDirectoryURL = root
            let pipe = Pipe(); p.standardInput = pipe; p.standardOutput = FileHandle.nullDevice; p.standardError = FileHandle.nullDevice
            let out = Pipe()
            if command == "host-health" { p.standardOutput = out }
            var success = false
            var observed: String? = nil
            do {
                try p.run(); try pipe.fileHandleForWriting.write(contentsOf: data); try pipe.fileHandleForWriting.close()
                if command == "host-health" {
                    let data = out.fileHandleForReading.readDataToEndOfFile()
                    observed = observedHealth(String(data:data,encoding:.utf8)?.trimmingCharacters(in:.whitespacesAndNewlines) ?? "")
                }
                p.waitUntilExit(); success = p.terminationStatus == 0
            } catch { try? pipe.fileHandleForWriting.close() }
            DispatchQueue.main.async {
                self.busy = false; self.buttons.forEach { $0.isEnabled = true }
                if command == "host-health" {
                    self.status.stringValue = success ? (observed ?? "狀態格式不明，無法確認。") : "無法核對原安裝身分或狀態；不代表服務已停止。"
                    return
                }
                self.status.stringValue = success ? "完成：\(command)。請依安裝說明繼續。" : "未完成：\(command)。請檢查 Node、Docker、私密路徑與安裝說明。"
            }
        }
    }
}
extension Controller: NSWindowDelegate {
    func windowShouldClose(_ sender: NSWindow) -> Bool { if busy { alert("執行中", "請等待操作完成。"); return false }; NSApp.terminate(nil); return true }
}
// Do not invoke a missing Apple developer-tool shim (can show Apple's installer UI).
// Never remove quarantine, change Gatekeeper/CLT settings or silently select Compose.
let nativeSetupProblems = [
    "TRANSLOCATED_APP":"macOS 暫時隔離執行此 App；請保留整包，向提供方核對可執行的簽署版本。不要改 Gatekeeper。",
    "KIT_NOT_ATTACHED":"找不到同一份完整主機套件。請完整解壓，從 systems/enterprise-admin/scripts/recovery 裡開啟 PharmacyHost.app，不要只搬 App。",
    "APPLE_PYTHON_REQUIRED":"此版需要可用的 Apple 系統 Python 3.9 以上。請由主機管理者確認 Command Line Tools；本程式不會安裝工具。"
]
func nativeSetupIssue(_ scripts:URL,_ bundle:URL) -> String? {
    if bundle.pathComponents.contains("AppTranslocation") {return "TRANSLOCATED_APP"}
    let fm=FileManager.default
    let kit=(0..<4).reduce(scripts) {url,_ in url.deletingLastPathComponent()}
    guard fm.fileExists(atPath:kit.appendingPathComponent("native-kit.json").path),
          fm.isReadableFile(atPath:scripts.appendingPathComponent("native-host.py").path),
          fm.isExecutableFile(atPath:kit.appendingPathComponent("native-tools/node/bin/node").path),
          fm.isExecutableFile(atPath:kit.appendingPathComponent("native-tools/postgres/bin/postgres").path)
    else{return "KIT_NOT_ATTACHED"}
    let env=["PATH":"/usr/bin:/bin","LANG":"C","HOME":NSHomeDirectory()]
    func run(_ path:String,_ args:[String])->(Bool,String) {
        let p=Process(),out=Pipe();p.executableURL=URL(fileURLWithPath:path);p.arguments=args;p.environment=env
        p.standardInput=FileHandle.nullDevice;p.standardOutput=out;p.standardError=FileHandle.nullDevice
        do {try p.run();let data=out.fileHandleForReading.readDataToEndOfFile();p.waitUntilExit()
            return (p.terminationStatus==0,String(data:data,encoding:.utf8)?.trimmingCharacters(in:.whitespacesAndNewlines) ?? "")}
        catch{return(false,"")}
    }
    let (selected,developer)=run("/usr/bin/xcode-select",["-p"])
    let toolPaths=[developer+"/usr/bin/python3",developer+"/Toolchains/XcodeDefault.xctoolchain/usr/bin/python3"]
    guard selected,developer.hasPrefix("/"),toolPaths.contains(where:{fm.isExecutableFile(atPath:$0)}),
          fm.isExecutableFile(atPath:"/usr/bin/python3") else{return "APPLE_PYTHON_REQUIRED"}
    let (ok,_)=run("/usr/bin/python3",["-I","-S","-c","import sys;sys.exit(0 if sys.version_info >= (3,9) else 1)"])
    return ok ? nil:"APPLE_PYTHON_REQUIRED"
}
// Keep trial secrets in the Finder process. Hold the same operator lock used by
// source switches while verifying the installation and reading its pinned file.
func readTrialAccounts(_ state:URL, verify:()->Bool)->[String:String]? {
    guard state.resolvingSymlinksInPath().path==state.path else{return nil}
    let dir=open(state.path,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC)
    guard dir >= 0 else{return nil}
    defer {close(dir)}
    func owned(_ fd:Int32, _ kind:mode_t)->Bool {
        var info=stat()
        guard fstat(fd,&info)==0, info.st_mode & S_IFMT == kind, info.st_uid==getuid(), info.st_mode & 0o077 == 0 else{return false}
        return kind==S_IFDIR || info.st_nlink==1
    }
    var metadata=stat()
    guard owned(dir,S_IFDIR),fstatat(dir,"host.json",&metadata,AT_SYMLINK_NOFOLLOW)==0,
          metadata.st_mode & S_IFMT == S_IFREG else{return nil}
    let lock=openat(dir,"operator.lock",O_RDWR|O_CREAT|O_NONBLOCK|O_NOFOLLOW|O_CLOEXEC,mode_t(0o600))
    guard lock >= 0 else{return nil}
    defer {close(lock)}
    guard owned(lock,S_IFREG), flock(lock,LOCK_SH|LOCK_NB)==0,verify() else{return nil}
    let fd=openat(dir,"trial-accounts.json",O_RDONLY|O_NONBLOCK|O_NOFOLLOW|O_CLOEXEC)
    guard fd >= 0 else{return nil}
    let input=FileHandle(fileDescriptor:fd,closeOnDealloc:true)
    guard owned(fd,S_IFREG), let data=try? input.read(upToCount:32769),
          data.count<=32768,let accounts=try? JSONDecoder().decode([String:String].self,from:data),
          !accounts.isEmpty else{return nil}
    return accounts
}
// A read-only sheet: keep the pre-existing management controls out of this workflow.
// The Python projection never returns live identifiers. Render/export only typed values
// and known labels, never the raw subprocess output, its diagnostics or the LAN grant.
private struct HostSummary: Decodable {
    struct Backup: Decodable {
        let scope, state: String
        let asOf, lastRestorableAt: String?
        let rpoSeconds, rtoSeconds, retentionDays: Int?
        let independentDomain: Bool?
        let operationAllowed: Bool
    }
    let schema, mode, source, health: String
    let observedAt, validUntil, node, postgres, backupSource, lastBackup, lastReadback: String?
    let axes, reasons: [String]
    let localReady, entryActive, entryOff, ledgerComplete: Bool
    let connected, reconciled: [Bool]
    let counts: [String: Int?]
    let dataFreeBytes, backupFreeBytes: Int64?
    let operationAllowed, maintenanceAllowed, releaseAllowed, policyApplied: Bool
    let d08: Backup

    static let axesV2 = ["health","terminals","versions","ledger","resources","candidate","backup","diagnostics"]
    static let healthLabels = [
        "READY_ONLY":"收到 READY，未獨立核對角色、連接埠與資料庫身分",
        "HELD":"復原副本隔離中，不可接手營業", "STOPPED":"本機已停止，不等於全櫃已停寫",
        "OFFLINE":"本機失聯，不能視為已停止", "UNKNOWN":"本機狀態未知", "STALE":"資料已過期"
    ]
    static let actions = [
        "PAYMENT_WITHOUT_ORDER":"有款項未對到原單。保留付款證據，請主管查核，不要再收款。",
        "RECOVERY_HOLD":"復原副本仍在隔離，不可啟用。",
        "INSTALL_IDENTITY":"程式與原安裝不符。請由原版本核對，不要自行換版。",
        "OPERATOR_BUSY":"有其他維運操作，請等它完成再重新讀取。",
        "OBSERVATION_MISSING":"無法查核原安裝或控制鎖，主機狀態未知。請保留原檔，不要重新安裝。",
        "OBSERVATION_CHANGED":"查核期間安裝或執行狀態有變化，請重新讀取。",
        "INSTALL_INCOMPLETE_OR_UNKNOWN":"找不到完整的安裝身分。請保留原有資料，不要重做初始化。",
        "INVALID_SNAPSHOT":"查核證據不完整，主機狀態未知。請核對原安裝。",
        "SNAPSHOT_EXPIRED":"資料已過期，不可沿用。請按「重新讀取」。",
        "VERSION_REVIEW":"尚未證明版本、資料庫與政策相容。保留原版本。",
        "OUTCOME_UNKNOWN":"列印、訊息或背景工作尚未確認。查回原工作，不重送。",
        "ORIGINAL_UNCONFIRMED":"原單待查，不要另開新單。",
        "FUNDS_UNCONFIRMED":"付款或退款待核對，不要再次扣款或退款。",
        "STOCK_HELD":"庫存仍保留，不要自行釋放。",
        "BACKUP_WRONG_INSTALL":"保留原備份，勿還原或覆蓋。請核對目前版本，依停機程序另建並檢查備份。",
        "BACKUP_UNVERIFIED":"尚無可信的停機備份。保留原檔，暫停還原。",
        "READBACK_UNVERIFIED":"尚未確認隔離讀回。不能拿備份完成時間當成可復原時間。",
        "LEDGER_INCOMPLETE":"先核對各櫃原單與收退款。主管清單空白不代表已對帳。",
        "LOCAL_UNCONFIRMED":"先核對同一安裝的主機與資料庫，不要強制重啟。",
        "RECONCILE_TILL":"逐櫃核對帳務與未完成交易。",
        "WAL_GAP":"交易日誌缺段，暫停還原。",
        "IMAGE_GAP":"原圖與清單不符，先保留原件。",
        "BACKUP_SPACE":"備份卷已滿，保留舊備份並請維護者處理。",
        "DATA_FULL":"資料卷已滿，請維護者處理。",
        "D08_TARGET":"復原指標已逾警示值或證據有矛盾。",
        "D08_STALE":"復原證據已過期，請核對最新回報。",
        "D08_BLOCKED":"復原驗證受阻，不能據此還原。",
        "D08_SYNTHETIC":"這是合成演練，不代表門市備份可用。",
        "SCOPE_MISMATCH":"復原回報與本機試用身分不符，未採用。",
        "NOT_INDEPENDENT":"尚未驗證異機復原與獨立保管的金鑰。",
        "WAL_CORRUPT":"交易日誌損毀，請保留原件。",
        "RECON_MISMATCH":"還原後帳務不符，請逐櫃對帳，勿重送。",
        "KEY_UNAVAILABLE":"尚未取得復原金鑰的驗證結果。",
        "KEY_INVALID":"復原金鑰未通過核對。",
        "RETENTION_GAP":"尚未證明可連續復原最近 30 天的資料。"
    ]
    func date(_ raw: String?) -> Date? {
        guard let raw = raw else { return nil }
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime,.withFractionalSeconds]
        return f.date(from: raw)
    }
    static func isVersion(_ value: String) -> Bool {
        value.utf8.count == 10 && value.utf8.allSatisfy { "0123456789abcdef".utf8.contains($0) }
    }
    static func backupVersion(_ other: String?, current: String) -> String? {
        guard let other = other, isVersion(other), isVersion(current), other != current else { return nil }
        return other
    }
    func checked(at now: Date) -> Bool {
        guard schema == "pharmacy.host.summary/v2", axes == Self.axesV2,
              mode == "LOCAL_TRIAL", Self.isVersion(source),
              !operationAllowed, !maintenanceAllowed, !releaseAllowed, !policyApplied, !d08.operationAllowed,
              ["unknown","synthetic"].contains(d08.scope), ["unknown","blocked"].contains(d08.state),
              d08.lastRestorableAt == nil, d08.rpoSeconds == nil, d08.rtoSeconds == nil,
              d08.retentionDays == nil, d08.independentDomain != true,
              connected.count == 3, reconciled.count == 3, Self.healthLabels[health] != nil,
              !entryActive, !entryOff, !localReady, health != "READY", !ledgerComplete,
              !connected.contains(true), !reconciled.contains(true),
              reasons.contains("WRITE_FREEZE_UNPROVEN"),
              let observed = date(observedAt), let expiry = date(validUntil),
              observed <= now, now < expiry, expiry.timeIntervalSince(observed) <= 30 else { return false }
        if reasons.contains("BACKUP_WRONG_INSTALL") {
            guard lastBackup == nil, lastReadback == nil, reasons.contains("BACKUP_UNVERIFIED"),
                  reasons.contains("READBACK_UNVERIFIED") else { return false }
            if backupSource != nil && Self.backupVersion(backupSource, current:source) == nil { return false }
        } else if backupSource != nil { return false }
        if d08.scope == "synthetic" {
            guard let sample = date(d08.asOf), sample <= now, now.timeIntervalSince(sample) < 30,
                  expiry.timeIntervalSince(sample) <= 30 else { return false }
        } else if d08.asOf != nil || d08.state != "unknown" { return false }
        return true
    }
    // This version intentionally accepts only the no-write local adapter, not imported scenarios.
    var nextStep: String {
        for code in reasons {
            if let action = Self.actions[code] { return action }
        }
        return "本次查核沒有足夠證據。請核對原安裝，不要強制啟停。"
    }
    func sections() -> [(String,String)] {
        func when(_ value: String?) -> String {
            guard let d = date(value) else { return "未知" }
            return DateFormatter.localizedString(from:d, dateStyle:.medium, timeStyle:.medium)
        }
        func version(_ value: String?) -> String {
            guard let v = value, v.range(of:"^[0-9]{1,3}(\\.[0-9]{1,3}){1,2}$",options:.regularExpression) != nil
            else { return "未知" }
            return v
        }
        func capacity(_ value: Int64?) -> String {
            guard let v = value, v >= 0 else { return "未知" }
            return ByteCountFormatter.string(fromByteCount:v, countStyle:.file)
        }
        let runtime = "版本 " + source + "　Node " + version(node) + "　PostgreSQL " + version(postgres)
        let mismatch = reasons.contains("BACKUP_WRONG_INSTALL")
        let backup: String
        if mismatch {
            let version = Self.backupVersion(backupSource, current:source).map {
                "最近備份收據標示的程式版本 " + $0 + " 與目前版本 " + source + " 不符。"
            } ?? "最近備份的版本或安裝身分不符。"
            backup = version + "\n不可還原或覆蓋（BACKUP_WRONG_INSTALL）。目前版本的備份與隔離讀回尚未確認。"
        } else {
            backup = "停機封存核對：" + when(lastBackup) + "\n隔離讀回：" + when(lastReadback)
        }
        let d08Label = d08.scope == "synthetic" ? "僅合成演練，觀測於 " + when(d08.asOf) : "尚無可採用的回報"
        let usage = "資料卷可用 " + capacity(dataFreeBytes) + "　備份卷可用 " + capacity(backupFreeBytes)
        let actions = reasons.filter { !mismatch || $0 != "BACKUP_UNVERIFIED" }.compactMap { Self.actions[$0] }
        return [
            ("本機服務", (Self.healthLabels[health] ?? "未知") + "\n來源：本機管理程式　查核時間：" + when(observedAt)),
            ("櫃台與私有入口", "本機 POS、4070、iPad：連線、登入與逐櫃對帳均未知。\n本頁不查詢可能連帶關閉入口的命令；入口開啟也不等於終端已登入。"),
            ("安裝版本", runtime + "\n以上是套件內的工具版本，不代表正在執行的程序已核對。"),
            ("交易與對帳", "未接到全櫃彙總。原單、收退款、庫存、列印與背景工作筆數均未知，不能視為零。"),
            ("儲存空間", usage + "\n兩個目錄可能位於同一磁碟，不代表已有異機備份。"),
            ("停機與換版", "未取得同一世代的停寫回執與候選相容性證明。不可停機、切換或回退。"),
            ("備份與還原", backup + "\n資料庫與原圖共同復原點：未知（" + d08Label + "）。" +
             "\n尚未證明資料損失不超過 5 分鐘、60 分鐘內恢復營業或可回復過去 30 天。"),
            ("異常診斷", actions.isEmpty ? nextStep : actions.joined(separator:"\n"))
        ]
    }
}

private final class HostOverview: NSObject {
    let sheet = NSWindow(contentRect:NSRect(x:0,y:0,width:730,height:510),
                         styleMask:[.titled,.resizable], backing:.buffered, defer:false)
    let title = NSTextField(wrappingLabelWithString:"主機總覽｜唯讀，維護未放行")
    let text = NSTextView()
    let reload = NSButton(), save = NSButton()
    weak var controller: NativeController?
    var latest: HostSummary?
    var generation = 0
    var expiry: Timer?
    var started = Date()

    func present(_ owner: NativeController) {
        controller = owner
        sheet.title = "主機總覽｜合成試用"
        sheet.contentMinSize = NSSize(width:420,height:310)
        sheet.isReleasedWhenClosed = false
        let body = sheet.contentView!
        title.font = .boldSystemFont(ofSize:18)
        let scroll = NSScrollView(frame:NSRect(x:0,y:0,width:680,height:380))
        scroll.hasVerticalScroller = true
        scroll.hasHorizontalScroller = false
        scroll.borderType = .bezelBorder
        text.frame = NSRect(origin:.zero, size:scroll.contentSize)
        text.minSize = NSSize(width:0,height:0)
        text.maxSize = NSSize(width:CGFloat.greatestFiniteMagnitude,height:CGFloat.greatestFiniteMagnitude)
        text.isEditable = false
        text.isSelectable = true
        text.isRichText = true
        text.isVerticallyResizable = true
        text.isHorizontallyResizable = false
        text.autoresizingMask = [.width]
        text.textContainerInset = NSSize(width:10,height:10)
        text.textContainer?.widthTracksTextView = true
        text.textContainer?.containerSize = NSSize(width:scroll.contentSize.width,height:CGFloat.greatestFiniteMagnitude)
        text.setAccessibilityLabel("八項主機查核結果與下一步")
        scroll.documentView = text
        let done = NSButton(title:"關閉", target:self, action:#selector(closeSheet))
        done.keyEquivalent = "\u{1b}"
        reload.title = "重新讀取"
        reload.target = self
        reload.action = #selector(refresh)
        reload.keyEquivalent = "r"
        reload.keyEquivalentModifierMask = [.command]
        save.title = "匯出去識別診斷…"
        save.target = self
        save.action = #selector(exportReport)
        let row = NSStackView(views:[reload,save,done])
        row.spacing = 10
        for v in [title as NSView,scroll,row] {
            v.translatesAutoresizingMaskIntoConstraints = false
            body.addSubview(v)
        }
        NSLayoutConstraint.activate([
            title.topAnchor.constraint(equalTo:body.topAnchor,constant:16),
            title.leadingAnchor.constraint(equalTo:body.leadingAnchor,constant:18),
            title.trailingAnchor.constraint(equalTo:body.trailingAnchor,constant:-18),
            scroll.topAnchor.constraint(equalTo:title.bottomAnchor,constant:12),
            scroll.leadingAnchor.constraint(equalTo:body.leadingAnchor,constant:16),
            scroll.trailingAnchor.constraint(equalTo:body.trailingAnchor,constant:-16),
            scroll.bottomAnchor.constraint(equalTo:row.topAnchor,constant:-12),
            row.leadingAnchor.constraint(greaterThanOrEqualTo:body.leadingAnchor,constant:12),
            row.trailingAnchor.constraint(equalTo:body.trailingAnchor,constant:-16),
            row.bottomAnchor.constraint(equalTo:body.bottomAnchor,constant:-14)
        ])
        sheet.initialFirstResponder = text
        owner.window.beginSheet(sheet) { [weak owner] _ in owner?.overview = nil }
        refresh()
    }

    func clear(_ message: String) {
        latest = nil
        save.isEnabled = false
        expiry?.invalidate()
        text.string = message
        text.font = .systemFont(ofSize:15)
        text.textColor = .labelColor
        text.scrollToBeginningOfDocument(nil)
    }

    @objc func closeSheet() {
        generation += 1
        clear("")
        controller?.window.endSheet(sheet)
    }
    @objc func refresh() {
        guard let owner = controller, reload.isEnabled else { return }
        generation += 1
        let request = generation
        let p = owner.operation("dashboard")
        p.environment = ["PATH":"/usr/bin:/bin", "HOME":NSHomeDirectory(), "LANG":"C",
                         "PYTHONDONTWRITEBYTECODE":"1", "PYTHONNOUSERSITE":"1"]
        p.standardInput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        let output = Pipe()
        p.standardOutput = output
        reload.isEnabled = false
        started = Date()
        clear("正在核對原安裝、備份封存及服務狀態…")
        expiry = Timer.scheduledTimer(withTimeInterval:30,repeats:false) { [weak self] _ in
            self?.clear("主機查核逾時，狀態未知。請等讀取完成再試。")
        }
        DispatchQueue.global(qos:.userInitiated).async { [weak self] in
            let summary: HostSummary? = {
                do {
                    try p.run()
                    let data = output.fileHandleForReading.readDataToEndOfFile()
                    p.waitUntilExit()
                    guard p.terminationStatus == 0, data.count <= 16384 else { return nil }
                    return try JSONDecoder().decode(HostSummary.self, from:data)
                } catch { return nil }
            }()
            DispatchQueue.main.async {
                guard let self = self, self.generation == request else { return }
                self.reload.isEnabled = true
                let now = Date()
                guard let value = summary, value.checked(at:now), now >= self.started,
                      now.timeIntervalSince(self.started) < 30, let deadline = value.date(value.validUntil) else {
                    let problem = summary?.nextStep ?? "讀取失敗，狀態未知。請確認完整套件與安裝身分。"
                    self.clear(problem + "\n\n櫃台連線、版本、交易對帳、磁碟容量、換版條件與可復原時間皆未確認。")
                    return
                }
                self.clear("")
                self.latest = value
                let lines = NSMutableAttributedString(string:"")
                for (title, content) in value.sections() {
                    lines.append(NSAttributedString(string:title + "\n",
                        attributes:[.font:NSFont.boldSystemFont(ofSize:15),.foregroundColor:NSColor.labelColor]))
                    lines.append(NSAttributedString(string:content + "\n\n",
                        attributes:[.font:NSFont.systemFont(ofSize:14),.foregroundColor:NSColor.labelColor]))
                }
                self.text.textStorage?.setAttributedString(lines)
                self.text.scrollToBeginningOfDocument(nil)
                self.save.isEnabled = true
                let ttl = min(deadline.timeIntervalSince(now), 30 - now.timeIntervalSince(self.started))
                let timer = Timer(timeInterval:max(0.01,ttl), repeats:false) { [weak self] _ in
                    self?.clear("資料已過期，不可沿用。請按「重新讀取」。")
                }
                RunLoop.main.add(timer, forMode:.common)
                self.expiry = timer
            }
        }
    }

    @objc func exportReport() {
        guard let value = latest, value.checked(at:Date()), let owner = controller else { return }
        let panel = NSSavePanel()
        panel.title = "儲存去識別診斷"
        panel.nameFieldStringValue = "主機診斷.txt"
        panel.message = "只儲存本頁顯示的查核摘要，不含網址、路徑、帳號、原單或原始日誌。請選本機新檔。"
        panel.canCreateDirectories = false
        panel.beginSheetModal(for:sheet) { [weak self] response in
            guard let self = self, response == .OK, let dest = panel.url, dest.isFileURL else { return }
            let resolved = dest.standardizedFileURL
            let directory = resolved.deletingLastPathComponent()
            let roots = [owner.kit,owner.state].map {
                $0.resolvingSymlinksInPath().standardizedFileURL.path.precomposedStringWithCanonicalMapping.lowercased()
            }
            let folder = directory.path.precomposedStringWithCanonicalMapping.lowercased()
            guard self.latest != nil, value.checked(at:Date()), directory.path == directory.resolvingSymlinksInPath().path,
                  !roots.contains(where:{ folder == $0 || folder.hasPrefix($0 + "/") }),
                  (try? directory.resourceValues(forKeys:[.volumeIsLocalKey]).volumeIsLocal) == true,
                  resolved.pathExtension.lowercased() == "txt" else {
                self.clear("資料已過期或位置不適用。請重新讀取，另選套件與門市資料夾以外的本機文字檔。")
                return
            }
            let report = "合成試用｜唯讀，維護未放行\n\n" +
                value.sections().map { $0.0 + "\n" + $0.1 }.joined(separator:"\n\n")
            let dir = open(directory.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
            guard dir >= 0 else { self.clear("未寫入檔案，請另選資料夾。"); return }
            defer { close(dir) }
            let fd = openat(dir, resolved.lastPathComponent, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, mode_t(0o600))
            guard fd >= 0 else { self.clear("未寫入檔案。請重新讀取後選擇新的檔名。"); return }
            let file = FileHandle(fileDescriptor:fd, closeOnDealloc:true)
            do {
                try file.write(contentsOf:Data(report.utf8))
                try file.close()
                self.clear("已儲存去識別診斷。需要查看最新狀態時，請重新讀取。")
            } catch { self.clear("檔案可能不完整，不要使用。請重新讀取並另存新檔。") }
        }
    }
}

private func backupWrongInstallHint(_ other: String? = nil) -> String {
    let subject = other.map { "備份收據標示的程式版本 " + $0 + " " } ?? "備份版本或安裝身分"
    return subject + "與目前不符（BACKUP_WRONG_INSTALL）。保留原備份，不要還原或覆蓋。\n" +
    "核對目前安裝，確認各櫃台已對帳並停寫、停止主機後，按「建立停機備份」，再按「健康與備份檢查」。"
}

final class NativeController: NSObject, NSApplicationDelegate, NSWindowDelegate {
    fileprivate var overview: HostOverview?
    @objc func presentOverview() {
        guard !busy, !pollInFlight, overview == nil else { return }
        monitorGeneration += 1
        let sheet = HostOverview()
        overview = sheet
        sheet.present(self)
    }
    var window:NSWindow!, result=NSTextField(wrappingLabelWithString:"只在這台 Mac 上管理原生服務；沒有 Docker 也可使用。")
    var buttons:[NSButton]=[], busy=false, origin:URL?
    let manager = FileManager.default
    var kit:URL {root.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()}
    let candidate = Bundle.main.bundleIdentifier == "local.pharmacy.trial.candidate"
    var state:URL {manager.homeDirectoryForCurrentUser.appendingPathComponent(
        candidate ? "Library/Application Support/Pharmacy-Native-RC2-Candidate" : "Library/Application Support/Pharmacy-Native-RC2")}
    let entryLabel=NSTextField(wrappingLabelWithString:"正在查詢私有入口…")
    var grant:[String:Any] = [:], pollInFlight=false, monitorGeneration=0, remindedRevision:String?
    let wireDate:ISO8601DateFormatter = {
        let date=ISO8601DateFormatter();date.formatOptions=[.withInternetDateTime,.withFractionalSeconds];return date
    }()
    func localDate(_ date:Date)->String {
        DateFormatter.localizedString(from:date,dateStyle:.medium,timeStyle:.short)
    }
    func verifyInstall()->Bool {
        let p=operation("check-install")
        p.standardInput=FileHandle.nullDevice;p.standardOutput=FileHandle.nullDevice;p.standardError=FileHandle.nullDevice
        do {try p.run();p.waitUntilExit();if p.terminationStatus==0 {return true}}catch{}
        result.stringValue="這個套件未綁定所選門市。請確認 App 及安裝版本。";return false
    }
    func settlementSummary(_ value:[String:Any])->String {
        guard let numbers=value["counts"] as? [String:NSNumber], numbers.count==4,
              numbers.values.allSatisfy({ CFGetTypeID($0) != CFBooleanGetTypeID() &&
                  ["q","i","s"].contains(String(cString:$0.objCType)) && $0.int64Value <= 9007199254740991 }),
              let fields=value["counts"] as? [String:Int], fields.count==4,
              let open=fields["openShifts"],let pending=fields["pending"],
              let missing=fields["paymentWithoutOrder"],let mismatch=fields["ledgerMismatch"],
              fields.values.allSatisfy({$0>=0}) else {return "無法核對交易。請暫停維護並聯絡主管。"}
        let first="未關班 \(open)　待確認交易 \(pending)　主管註記已收款但無原單 \(missing)　原單或付款差異 \(mismatch)"
        let action:String
        if missing>0 {action="請暫停維護。由主管查對實收與原單，勿再次收款。"}
        else if fields.values.contains(where:{$0>0}) {action="請先核對原單與收款，處理未決交易並確認交班。"}
        else {action="本次四項未見差異。仍需核實各櫃台、離線交易與實收，另行確認停機。"}
        return first+"\n"+action
    }
    func healthSummary(_ value:[String:Any], labels:[String:String])->String {
        let source=String((value["source"] as? String ?? "未知版本").prefix(10))
        let service=labels[value["service"] as? String ?? ""] ?? "服務狀態未確認。"
        let when=(value["backupAt"] as? Int).map {localDate(Date(timeIntervalSince1970:Double($0)))+" "} ?? ""
        let backup:String
        switch value["backup"] as? String {
        case "TREE_VERIFIED":backup=when+"備份的驗證碼、內容、目錄及權限已核對。還原需另行驗證。"
        case "LEGACY_FILES_ONLY":backup="舊備份僅核對檔案。請安排停機建立新版備份。"
        case "NONE":backup="找不到最近備份紀錄。請安排停機備份。"
        case "BACKUP_WRONG_INSTALL":
            let version=HostSummary.backupVersion(value["backupSource"] as? String,current:source)
            backup=backupWrongInstallHint(version)
        default:backup="最近備份未通過驗證。請保留原檔，暫停還原並聯絡維護者。"
        }
        return "版本 "+source+"　"+service+"\n"+backup
    }
    func updateEntry(_ value:[String:Any]) {
        grant=value
        let code=value["status"] as? String
        guard code=="LAN_ON",let until=value["until"] as? String,let end=wireDate.date(from:until),
              let certificate=value["certificateUntil"] as? String,let certEnd=wireDate.date(from:certificate),
              let seconds=value["remainingSeconds"] as? Int else {
            let error=value["code"] as? String
            entryLabel.stringValue=code=="LAN_OFF" ? "私有 HTTPS 已關閉" :
                (error=="START_LOCAL_FIRST" ? "本機服務尚未啟動，無法查詢入口。" : "目前無法確認私有入口狀態。")
            return
        }
        let mins=Int(ceil(Double(seconds)/60))
        let warning=mins<=15 ? "即將到期，請續期或完成進行中的交易。 " : ""
        entryLabel.stringValue="私有 HTTPS 剩餘約 "+String(mins)+" 分鐘，"+localDate(end)+" 關閉。 "+warning+" 主機憑證到期 "+localDate(certEnd)+"。"
        if mins<=15,let revision=value["revision"] as? String,revision != remindedRevision {
            remindedRevision=revision;NSApp.requestUserAttention(.informationalRequest)
        }
    }
    func refreshEntry() {
        guard !busy && !pollInFlight && overview == nil else{return}
        let generation=monitorGeneration,p=operation("lan-status"),out=Pipe()
        p.standardInput=FileHandle.nullDevice;p.standardError=FileHandle.nullDevice;p.standardOutput=out;pollInFlight=true
        DispatchQueue.global().async {
            var snapshot:[String:Any]=[:]
            do {try p.run();let data=out.fileHandleForReading.readDataToEndOfFile();p.waitUntilExit()
                snapshot=(try JSONSerialization.jsonObject(with:data)) as? [String:Any] ?? [:]}catch{}
            let value=snapshot
            DispatchQueue.main.async {self.pollInFlight=false
                if !self.busy && generation==self.monitorGeneration {self.updateEntry(value)}
            }
        }
    }
    func chooseDeadline(_ previous:Date?=nil, certificate:Date?=nil)->Date? {
        let now=Date(),latest=min(now.addingTimeInterval(24*3600),certificate ?? Date.distantFuture)
        let earliest=max(now,previous ?? now).addingTimeInterval(1)
        guard earliest<=latest else {alert("無法延長","請核對目前入口與憑證到期時間。");return nil}
        let a=NSAlert(),picker=NSDatePicker()
        picker.datePickerStyle = .textFieldAndStepper;picker.datePickerElements=[.yearMonthDay,.hourMinute]
        picker.minDate=earliest;picker.maxDate=latest
        picker.dateValue=min(latest,max(earliest,(previous ?? now).addingTimeInterval(8*3600)))
        picker.sizeToFit();a.accessoryView=picker;a.messageText="選擇入口關閉時間"
        a.informativeText="採這台 Mac 的時間（"+TimeZone.current.identifier+"），最長 24 小時。登入工作階段與憑證各自到期。"
        a.addButton(withTitle:"繼續");a.addButton(withTitle:"取消")
        return a.runModal() == .alertFirstButtonReturn ? picker.dateValue : nil
    }
    var tools:[String:String] {
        return ["node":kit.appendingPathComponent("native-tools/node/bin/node").path,"pg":kit.appendingPathComponent("native-tools/postgres/bin").path]
    }
    func operation(_ action:String, _ extra:[String]=[]) -> Process {
        let p=Process(), t=tools
        p.executableURL=URL(fileURLWithPath:"/usr/bin/python3")
        p.arguments=[root.appendingPathComponent("native-host.py").path,action,"--kit",kit.path,"--state",state.path,"--node",t["node"]!,"--pg-bin",t["pg"]!,"--port",candidate ? "19773" : "18771"]+extra
        return p
    }
    func applicationDidFinishLaunching(_ n:Notification) {
        window=NSWindow(contentRect:NSRect(x:0,y:0,width:850,height:460),styleMask:[.titled,.closable,.miniaturizable],backing:.buffered,defer:false)
        window.title=candidate ? "藥局 RC.2｜獨立候選試用" : "藥局 RC.2｜Mac 原生主機";window.delegate=self
        let st=NSStackView(); st.orientation = .vertical; st.alignment = .leading; st.spacing=12
        let title=NSTextField(labelWithString:candidate ? "獨立候選試用｜合成門市" : "門市主機管理｜本機合成試用");title.font = .boldSystemFont(ofSize:21)
        let overviewButton = NSButton(title:"主機總覽（唯讀）", target:self, action:#selector(presentOverview))
        overviewButton.identifier = NSUserInterfaceItemIdentifier("dashboard")
        buttons.append(overviewButton)
        st.addArrangedSubview(NSStackView(views:[title,overviewButton]))
        st.addArrangedSubview(NSTextField(labelWithString:"PostgreSQL 僅限本機私有 socket；關閉本視窗不會停止服務。"))
        let rows=[["環境檢查","首次安裝（合成）","狀態","啟動","停止","健康與備份檢查"],["開啟後台","開啟收銀","檢視試用帳號","產生離線 OCR 建議","停機前對帳"],["建立停機備份","還原至隔離副本","檢查更新","切換已驗證版本","回到上一版"],["準備登入啟動","允許／啟用登入啟動","停用登入啟動"],["開啟私有 HTTPS","延長入口","關閉私有 HTTPS","複製後台網址","複製收銀網址","憑證與續期"]]
        let ops=[["diagnose","init","status","start","stop","health-report"],["admin","pos","credentials","ocr","settlement-check"],["backup","restore-verify","update-check","switch-source","rollback-source"],["login-plan","enable-login","disable-login"],["lan-enable","lan-renew","lan-disable","copy-admin","copy-pos","certificates"]]
        for (i,r) in rows.enumerated(){let row=NSStackView();row.spacing=6
            for (j,text) in r.enumerated(){let b=NSButton(title:text,target:self,action:#selector(clicked(_:)));b.identifier=NSUserInterfaceItemIdentifier(ops[i][j]);row.addArrangedSubview(b);buttons.append(b)}
            st.addArrangedSubview(row)}
        entryLabel.maximumNumberOfLines=2;st.addArrangedSubview(entryLabel)
        result.maximumNumberOfLines=3; st.addArrangedSubview(result);st.translatesAutoresizingMaskIntoConstraints=false
        window.contentView!.addSubview(st)
        NSLayoutConstraint.activate([st.topAnchor.constraint(equalTo:window.contentView!.topAnchor,constant:20),st.leadingAnchor.constraint(equalTo:window.contentView!.leadingAnchor,constant:20),st.trailingAnchor.constraint(lessThanOrEqualTo:window.contentView!.trailingAnchor,constant:-16)])
        if let problem=nativeSetupIssue(root,Bundle.main.bundleURL) {
            result.stringValue=nativeSetupProblems[problem] ?? problem
            buttons.forEach{$0.isEnabled=false};entryLabel.stringValue=""
        } else {
            refreshEntry()
            Timer.scheduledTimer(withTimeInterval:15,repeats:true){[weak self] _ in self?.refreshEntry()}
        }
        window.center();window.makeKeyAndOrderFront(nil);NSApp.activate(ignoringOtherApps:true)
    }
    func confirm(_ s:String)->Bool {let a=NSAlert();a.messageText=s;a.addButton(withTitle:"取消");a.addButton(withTitle:"確認");return a.runModal() == .alertSecondButtonReturn }
    func choose(_ prompt:String,_ dir:Bool)->String? {let p=NSOpenPanel();p.message=prompt;p.canChooseDirectories=dir;p.canChooseFiles = !dir
        return p.runModal() == .OK ? p.url?.resolvingSymlinksInPath().path : nil}
    func showTrialAccounts() {
        guard confirm("只在自己的螢幕顯示合成試用帳號密碼？") else {return}
        guard let accounts=readTrialAccounts(state,verify:verifyInstall) else {
            result.stringValue="無法核對這個安裝的私人試用帳號。請確認 App 版本及門市，並等候維護完成。";return
        }
        let panel=NSAlert()
        panel.messageText="本機合成試用帳號"
        panel.informativeText="選取需要的帳號或密碼登入，使用後關閉此視窗。"
        let fields=NSStackView()
        fields.orientation = .vertical;fields.alignment = .leading;fields.spacing=5
        for email in accounts.keys.sorted() {
            let name=NSTextField(labelWithString:email)
            name.font = .boldSystemFont(ofSize:13);name.isSelectable=true
            fields.addArrangedSubview(name)
            let password=NSTextField(labelWithString:accounts[email] ?? "")
            password.font = .monospacedSystemFont(ofSize:12,weight:.regular);password.isSelectable=true
            fields.addArrangedSubview(password)
        }
        fields.frame.size=fields.fittingSize
        panel.accessoryView=fields
        panel.addButton(withTitle:"關閉")
        panel.runModal()
    }
    func prepareOCRReview() {
        guard verifyInstall() else{return}
        guard manager.fileExists(atPath:state.appendingPathComponent("trial-accounts.json").path) else {
            result.stringValue="請先完成本機合成門市安裝。"; return
        }
        guard let binding=choose("選擇從收貨草稿下載的離線辨識用識別檔（JSON）",false),
              let png=choose("選擇從同一筆收貨草稿下載的 PNG 原圖",false) else { return }
        let process=Process(), output=Pipe()
        process.executableURL=URL(fileURLWithPath:"/usr/bin/python3")
        process.arguments=["-I","-B",kit.appendingPathComponent("scripts/ocr-evaluation/vision/prepare_review.py").path,
                           "--engine",root.appendingPathComponent("VisionOCR").path,"--binding",binding,"--png",png]
        process.standardInput=FileHandle.nullDevice;process.standardError=FileHandle.nullDevice;process.standardOutput=output
        let folder=state.appendingPathComponent("OCR建議",isDirectory:true)
        busy=true;buttons.forEach{$0.isEnabled=false};result.stringValue="Apple Vision 正在本機辨識…"
        DispatchQueue.global(qos:.userInitiated).async {
            var saved:URL?
            do {
                try process.run()
                let data=output.fileHandleForReading.readDataToEndOfFile()
                process.waitUntilExit()
                if process.terminationStatus==0 && !data.isEmpty {
                    try FileManager.default.createDirectory(at:folder,withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])
                    let file=folder.appendingPathComponent("收貨建議-"+UUID().uuidString+".json")
                    try data.write(to:file,options:.withoutOverwriting)
                    saved=file
                }
            } catch {}
            let file=saved
            DispatchQueue.main.async {
                self.busy=false;self.buttons.forEach{$0.isEnabled=true}
                if let file=file {
                    NSWorkspace.shared.activateFileViewerSelecting([file])
                    self.result.stringValue="已在 Finder 選取建議檔。回到同一份原圖的「離線 OCR 人工核對」，選擇此檔並逐欄核對。"
                } else {
                    self.result.stringValue="無法產生建議。請從同一筆草稿版本重新下載識別檔和 PNG 原圖，或手動核對收貨。"
                }
            }
        }
    }
    @objc func clicked(_ b:NSButton) {
        guard !busy, overview == nil, let op=b.identifier?.rawValue else{return}
        if op=="ocr" {prepareOCRReview();return}
        if op=="certificates" {
            let assistant=root.appendingPathComponent("PharmacyTrialCertificates.app")
            if !NSWorkspace.shared.open(assistant) {result.stringValue="找不到私網憑證管理工具，請核對完整主機套件。"}
            return
        }
        if op=="credentials" {showTrialAccounts();return}
        if ["init","stop","enable-login","disable-login","switch-source","rollback-source"].contains(op) && !confirm(["init":"建立全新合成門市、設定讀者、收銀及主管帳號？這位主管管理商品與進貨，並獲任命為此合成門市的營業規則核准人。","stop":"停止主機會讓此試用門市的瀏覽器暫時離線。已核對沒有未決操作？","enable-login":"允許在本人的 Mac 登入帳號加入啟動項目？不是無人登入自啟；手動停止仍有效。","disable-login":"移除這一套已核對的登入項目？","rollback-source":"回到上一個已驗證的程式與工具，不回復資料。請先核對各櫃台無未決交易並停止主機。","switch-source":"只切換至已另行核對的新套件。先確認全部終端無未決交易，主機已停寫。"][op]!) {return}
        var args:[String]=[]
        if op=="lan-enable" {
            let hint="限隔離合成試用。僅開放指定裝置；在指定時間自動關閉，重新啟動後仍關閉。不安裝憑證、不改防火牆。"
            guard let f=form("開啟私有 HTTPS",[("本機私網 IPv4","",false),("憑證名稱或 IP","",false),("HTTPS 連接埠",candidate ? "8444" : "8443",false),("允許的裝置 IP","",false)],hint:hint+" 多台 IP 用逗號分隔。"),
                  let bind=f["本機私網 IPv4"],let name=f["憑證名稱或 IP"],let port=f["HTTPS 連接埠"],let peers=f["允許的裝置 IP"],
                  let cert=choose("選擇已核准的主機憑證鏈（PEM）",false),let key=choose("選擇與憑證相符、僅本帳號可讀的私鑰（PEM）",false),
                  let deadline=chooseDeadline(),confirm("開放 "+name+":"+port+" 給 "+peers+" 至 "+localDate(deadline)+"？請先確認網段、裝置與瀏覽器信任。") else{return}
            args=["--confirm","ENABLE_PRIVATE_TEST_LAN","--lan-name",name,"--lan-bind",bind,"--lan-port",port,"--lan-cert",cert,"--lan-key",key,"--lan-until",wireDate.string(from:deadline)]
            for peer in peers.split(separator:",") {args += ["--lan-peer",peer.trimmingCharacters(in:.whitespacesAndNewlines)]}
        }
        if op=="lan-renew" {
            guard let raw=grant["until"] as? String,let previous=wireDate.date(from:raw),
                  let cert=grant["certificateUntil"] as? String,let certEnd=wireDate.date(from:cert),
                  let revision=grant["revision"] as? String,let active=grant["origin"] as? String else {
                result.stringValue="請先確認私有入口已開啟。";refreshEntry();return
            }
            guard let deadline=chooseDeadline(previous,certificate:certEnd),
                  confirm("維持目前的指定裝置，延長 "+active+" 至 "+localDate(deadline)+"？") else{return}
            args=["--confirm","RENEW_PRIVATE_TEST_LAN","--lan-until",wireDate.string(from:deadline),"--lan-revision",revision]
        }
        if op=="rollback-source" {args=["--confirm","ROLLBACK_VERIFIED_SOURCE"]}
        if op=="switch-source" {
            guard let previous=choose("選擇目前已安裝的舊套件根目錄",true) else{return}
            let a=NSAlert();a.messageText="輸入獨立核對的新套件 native-kit.json SHA-256";let field=NSTextField(frame:NSRect(x:0,y:0,width:470,height:24));a.accessoryView=field;a.addButton(withTitle:"取消");a.addButton(withTitle:"確認");guard a.runModal() == .alertSecondButtonReturn else{return}
            args=["--prior-kit",previous,"--expected-manifest",field.stringValue,"--confirm","SWITCH_VERIFIED_SOURCE"]
        }
        if op=="enable-login" || op=="disable-login"{args=["--confirm","PERSONAL_LOGIN_CHANGE"]}
        let open=op=="admin" || op=="pos"
        let copyURL=op=="copy-admin" || op=="copy-pos"
        monitorGeneration += 1
        let p=operation(open ? "status":copyURL ? "lan-status":op,args)
        let pipe=Pipe();p.standardOutput=pipe;p.standardError=FileHandle.nullDevice;p.standardInput=FileHandle.nullDevice
        busy=true;buttons.forEach{$0.isEnabled=false};result.stringValue="正在處理，請稍候…"
        DispatchQueue.global(qos:.userInitiated).async {
            var value:[String:Any]=[:];do {try p.run();let data=pipe.fileHandleForReading.readDataToEndOfFile();p.waitUntilExit()
                value=(try JSONSerialization.jsonObject(with:data)) as? [String:Any] ?? [:]}catch{}
            DispatchQueue.main.async{
                self.busy=false;self.buttons.forEach{$0.isEnabled=true};let code=value["status"] as? String ?? "REFUSED"
                let labels=["NATIVE_TOOLS_READY":"原生套件、Node 與 PostgreSQL 版本已核對。","INSTALLED_STOPPED":"全新合成門市已建立，目前已停止。","READY":"後端與原資料庫就緒。","STOPPED":"已停止，原資料保留。","COLD_BACKUP_VERIFIED":"已建立並核對停機備份。","VERIFIED_COPY_HELD":"隔離副本的內容、目錄及權限已核對，維持停用。","LEGACY_HASH_COPY_HELD":"舊備份已還原至隔離副本。只能核對原檔雜湊，目錄結構與權限另待驗證。","NO_VERIFIED_UPDATE":"目前沒有已獨立放行的升級套件。","SOURCE_SWITCHED_STOPPED":"已切換版本；請從新套件啟動。","PREVIOUS_PROGRAM_RESTORED_STOPPED":"已回到上一版，資料未回捲。請開舊套件並啟動。","LOGIN_PLAN_ONLY":"已準備登入啟動描述，尚未啟用。","LOGIN_ENABLED_STOP_RETAINED":"已啟用本人登入後啟動；人工停止仍有效。","LOGIN_DISABLED":"已停用登入啟動。","DEGRADED":"健康檢查未通過。","OFFLINE_UNCONFIRMED":"連線或程序狀態不明，尚未證明停止。"]
                self.result.stringValue=labels[code] ?? ("拒絕或未成功："+(value["code"] as? String ?? "未知")+"。不得當作完成。")
                if code=="HEALTH_REPORT" {self.result.stringValue=self.healthSummary(value,labels:labels)}
                if op=="settlement-check" {
                    self.result.stringValue = (code=="SETTLEMENT_SNAPSHOT" && value.count==2 && p.terminationStatus==0)
                        ? self.settlementSummary(value) : "未取得完整對帳結果。請暫停維護，待主機穩定後再查。"
                }
                if code=="LAN_ON" || code=="LAN_OFF" {self.updateEntry(value)} else if op != "settlement-check" {self.refreshEntry()}
                if code=="LAN_ON",let raw=value["origin"] as? String,let u=URL(string:raw),u.scheme=="https",u.host != nil,u.user==nil,u.password==nil{
                    let href=op=="copy-pos" ? u.appendingPathComponent("pos/"):u.appendingPathComponent("")
                    if copyURL {let pb=NSPasteboard.general;pb.clearContents();pb.setString(href.absoluteString,forType:.string)}
                    self.result.stringValue=(copyURL ? "已複製：" : "私有試用入口已開啟：")+href.absoluteString+"　請從已信任憑證的指定終端登入。"
                } else if code=="LAN_OFF" {self.result.stringValue="私有入口已關閉；未複製網址。本機服務不受影響。"}
                let lanErrors=["INSTALL_INCOMPLETE_OR_UNKNOWN":"這個資料夾缺少完整安裝身分。請保留現況、等候進行中的首次安裝，並依 NATIVE-HOST.md「首次安裝中斷」處理。","NEW_INSTALL_ONLY":"首次安裝需要全新資料夾與私有 socket。已有安裝請從原 App 核對狀態。","INVALID_LAN_DEADLINE":"關閉時間需晚於現在，且在 24 小時內。","CERT_EXPIRES_BEFORE_ENTRY":"憑證會先到期，請縮短開放時間或先續發憑證。","LAN_INACTIVE":"入口已關閉。請重新核對指定終端再開放。","RENEW_MUST_EXTEND":"新的到期時間需晚於目前到期時間。","LAN_GRANT_CHANGED":"入口狀態已變更。請重新核對後再續期。","START_LOCAL_FIRST":"請先以本機模式啟動主機。","INTERFACE_CHANGED":"指定 IPv4 不在本機實體介面上；請核對網路。","INVALID_PEER_LIST":"請填入同一網段各台指定裝置的 IP。","INVALID_LAN_NAME":"名稱必須是指定的內網 IP 或本地 .local 名稱。","CERT_NAME_MISMATCH":"網址不在憑證 SAN 列表。","CERT_KEY_MISMATCH":"憑證和私鑰不配對。","INVALID_LEAF":"憑證已過期、尚未生效或無法供 HTTPS 使用。","UNSAFE_PEM":"請選有效 PEM 檔，私鑰須由本帳號持有且不供其他人讀取。","LAN_CONFIG_OR_BIND":"未能讀取憑證或開啟選定的私網連接埠。","LAN_ALREADY_ENABLED":"已開啟；要更改裝置或憑證請先關閉。"]
                if let err=value["code"] as? String,let hint=lanErrors[err]{self.result.stringValue=hint}
                let maintenanceErrors=[
                    "CHECK_REQUIRES_READY":"服務未就緒，無法核對交易。請保留現況並檢查主機狀態。",
                    "CHECK_UNAVAILABLE":"未取得完整對帳結果。請暫停維護，待主機穩定後再查。",
                    "REVIEW_DB_AND_POLICY_CHANGE":"後端交易、權限或資料結構不同。切換已拒絕，請使用原版，另行安排相容性驗收。",
                    "BACKUP_WRONG_INSTALL":backupWrongInstallHint(),
                    "BACKUP_CHANGED":"備份內容或目錄已變更。請保留原檔並改查其他已驗證備份。",
                    "BACKUP_HMAC":"備份驗證碼無法核對。勿更換金鑰或覆寫原檔。",
                    "UNSAFE_BACKUP_ENTRY":"備份檔案權限異常。請保留原檔並交由維護者核對。",
                    "INSTALL_IDENTITY":"這個 App 與門市綁定的版本不符。請從原套件檢查狀態。",
                    "STOP_FIRST":"請先確認所有櫃台無待核對交易，停止主機後再維護。"]
                if let err=value["code"] as? String,let hint=maintenanceErrors[err]{self.result.stringValue=hint}
                let recoveries=["RESTART_ATTEMPTED":"本輪已使用一次自動復原。", "RESTART_MANUALLY":"已停止舊程序；請核對狀態再啟動。", "RECOVERY_LIMIT":"再次異常，已停止自動重試。請先檢查主機。", "CLEANUP_UNCONFIRMED":"無法核對舊程序歸屬。已鎖住啟動，勿自行刪鎖或刪資料。"]
                if let n=value["recovery"] as? String,let h=recoveries[n]{self.result.stringValue += "　"+h}
                if code=="READY",let s=value["origin"] as? String,let u=URL(string:s),u.scheme=="http",u.host=="127.0.0.1",u.port != nil{self.result.stringValue += "　"+s;if open {NSWorkspace.shared.open(op=="pos" ? u.appendingPathComponent("pos/"):u)}}
            }
        }
    }
    func windowShouldClose(_ sender:NSWindow)->Bool {if busy{return false};NSApp.terminate(nil);return true}
}

// Exercise the exact native environment-button command without activating the foreground.
if CommandLine.arguments.count == 2 && CommandLine.arguments[1] == "--diagnose-native" {
    if let problem=nativeSetupIssue(root,Bundle.main.bundleURL) {print("{\"status\":\"REFUSED\",\"code\":\""+problem+"\"}");exit(1)}
    let p=NativeController().operation("diagnose");p.standardInput=FileHandle.nullDevice;p.standardError=FileHandle.nullDevice
    do {try p.run();p.waitUntilExit();exit(p.terminationStatus)}catch{exit(1)}
}
// Exact same read-only path as the environment button; suitable for unattended QA.
if CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--diagnose-compose-fallback" {
    let code = diagnoseHost(CommandLine.arguments[2]); print(code); exit(code == "ENGINE_READY" ? 0 : 1)
}
let app = NSApplication.shared; let controller: NSApplicationDelegate = CommandLine.arguments.contains("--compose-fallback") ? Controller() : NativeController(); app.delegate = controller; app.setActivationPolicy(.regular); app.run()

import AppKit
import Foundation

let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let releasePath = root.appendingPathComponent("local-release.mjs").path

func alert(_ title: String, _ text: String) {
    let a = NSAlert(); a.messageText = title; a.informativeText = text; a.runModal()
}
func form(_ title: String, _ fields: [(String, String, Bool)]) -> [String: String]? {
    let a = NSAlert(); a.messageText = title
    a.informativeText = "請安全記錄識別碼；中斷後必須使用完全相同的資料重試。"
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
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 520), styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
        window.title = "Pharmacy RC.1 — 本機試用"
        window.center(); window.delegate = self
        let stack = NSStackView(); stack.orientation = .vertical; stack.alignment = .leading; stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        window.contentView!.addSubview(stack)
        NSLayoutConstraint.activate([stack.leadingAnchor.constraint(equalTo: window.contentView!.leadingAnchor, constant: 20), stack.trailingAnchor.constraint(equalTo: window.contentView!.trailingAnchor, constant: -20), stack.topAnchor.constraint(equalTo: window.contentView!.topAnchor, constant: 20)])
        let heading = NSTextField(labelWithString: "Pharmacy RC.1 本機試用 — 尚未核准門市營運")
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
        let labels = [["建立金鑰", "檢查設定", "首次安裝"], ["建立唯讀帳戶", "登記主管", "登記收銀員"], ["狀態", "啟動既有安裝", "停止"], ["開啟後台", "開啟收銀", "安裝說明"], ["設定第一庫位（需先停止）"]]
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
        if (9...11).contains(tag) {
            let value = tag == 9 ? "http://127.0.0.1:18770/" : tag == 10 ? "http://127.0.0.1:18770/pos/" : root.appendingPathComponent("LOCAL-RC.md").absoluteString
            if let u = URL(string: value) { NSWorkspace.shared.open(u) }; return
        }
        guard !keys.stringValue.isEmpty, !socket.stringValue.isEmpty else { alert("缺少路徑", "請指定私密金鑰檔與 Docker socket。") ; return }
        let command = tag == 12 ? "first-location" : ["init", "check", "start", "first-store", "enroll-operator", "enroll-operator", "status", "resume", "stop"][tag]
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
            var env = ProcessInfo.processInfo.environment
            env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:" + (env["PATH"] ?? "")
            p.environment = env; p.currentDirectoryURL = root
            let pipe = Pipe(); p.standardInput = pipe; p.standardOutput = FileHandle.nullDevice; p.standardError = FileHandle.nullDevice
            var success = false
            do {
                try p.run(); try pipe.fileHandleForWriting.write(contentsOf: data); try pipe.fileHandleForWriting.close(); p.waitUntilExit(); success = p.terminationStatus == 0
            } catch { try? pipe.fileHandleForWriting.close() }
            DispatchQueue.main.async {
                self.busy = false; self.buttons.forEach { $0.isEnabled = true }
                self.status.stringValue = success ? "完成：\(command)。請依安裝說明繼續。" : "未完成：\(command)。請檢查 Node、Docker、私密路徑與安裝說明。"
            }
        }
    }
}
extension Controller: NSWindowDelegate {
    func windowShouldClose(_ sender: NSWindow) -> Bool { if busy { alert("執行中", "請等待操作完成。"); return false }; NSApp.terminate(nil); return true }
}
let app = NSApplication.shared; let controller = Controller(); app.delegate = controller; app.setActivationPolicy(.regular); app.run()

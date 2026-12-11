import AppKit

final class CertificateAssistant: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private var window: NSWindow!
    private var buttons: [NSButton] = []
    private let status = NSTextField(wrappingLabelWithString: "在指定終端核對根憑證指紋並註冊後，請在原生主機 App 開啟私有 HTTPS。")
    private var busy = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 730, height: 375),
                          styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
        window.title = "藥局試用｜私網憑證"
        window.delegate = self
        let content = NSStackView()
        content.orientation = .vertical
        content.alignment = .leading
        content.spacing = 14
        let title = NSTextField(labelWithString: "主機憑證與裝置信任")
        title.font = .boldSystemFont(ofSize: 21)
        content.addArrangedSubview(title)
        let commands = [[("檢查憑證", "status"), ("建立／續發主機憑證", "issue"), ("裝置信任指引", "guide")],
                        [("顯示公開根憑證", "public"), ("顯示主機憑證資料夾", "host")]]
        for group in commands {
            let row = NSStackView()
            for (label, cmd) in group {
                let button = NSButton(title: label, target: self, action: #selector(choose(_:)))
                button.identifier = NSUserInterfaceItemIdentifier(cmd)
                row.addArrangedSubview(button)
                buttons.append(button)
            }
            content.addArrangedSubview(row)
        }
        status.isSelectable = true
        status.lineBreakMode = .byCharWrapping
        status.maximumNumberOfLines = 0
        content.addArrangedSubview(status)
        let view = window.contentView!
        view.addSubview(content)
        content.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([content.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 20),
                                     content.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -20),
                                     content.topAnchor.constraint(equalTo: view.topAnchor, constant: 20),
                                     status.widthAnchor.constraint(equalTo: content.widthAnchor)])
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc private func choose(_ button: NSButton) {
        guard !busy, let action = button.identifier?.rawValue, let resources = Bundle.main.resourceURL else { return }
        if action == "guide" {
            let file = resources.appendingPathComponent("裝置信任與續期.txt")
            if !NSWorkspace.shared.open(file) { status.stringValue = "無法開啟裝置信任指引。" }
            return
        }
        if action == "issue" {
            let confirm = NSAlert()
            confirm.messageText = "建立這台主機專用的 90 日憑證？"
            confirm.informativeText = "續期前請先關閉私有 HTTPS。新憑證驗證完成後，請在主機 App 重新選取憑證鏈和私鑰。已註冊的終端沿用同一個根憑證。"
            confirm.addButton(withTitle: "取消")
            confirm.addButton(withTitle: "確認")
            guard confirm.runModal() == .alertSecondButtonReturn else { return }
        }
        busy = true
        buttons.forEach { $0.isEnabled = false }
        status.stringValue = "正在核對主機憑證…"
        DispatchQueue.global(qos: .userInitiated).async {
            let process = Process(), output = Pipe()
            process.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
            process.arguments = ["-I", "-B", resources.appendingPathComponent("certificates.py").path, action]
            process.standardInput = FileHandle.nullDevice
            process.standardOutput = output
            process.standardError = output
            var message = "無法啟動主機憑證工具。"
            var ok = false
            do {
                try process.run()
                let data = output.fileHandleForReading.readDataToEndOfFile()
                process.waitUntilExit()
                if let text = String(data: data, encoding: .utf8) {
                    message = text.trimmingCharacters(in: .whitespacesAndNewlines)
                }
                ok = process.terminationStatus == 0
            } catch {}
            DispatchQueue.main.async {
                self.busy = false
                self.buttons.forEach { $0.isEnabled = true }
                self.status.stringValue = message
                if ok && (action == "public" || action == "host") {
                    if !NSWorkspace.shared.open(URL(fileURLWithPath: message, isDirectory: true)) {
                        self.status.stringValue = "無法開啟憑證資料夾。"
                    }
                }
            }
        }
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if busy { return false }
        NSApp.terminate(nil)
        return true
    }
}

let app = NSApplication.shared
let delegate = CertificateAssistant()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()

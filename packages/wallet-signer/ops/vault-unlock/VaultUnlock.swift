import AppKit
import CryptoKit
import Darwin

private enum Result: String {
    case unlocked = "UNLOCKED"
    case already = "ALREADY"
    case denied = "DENIED"
    case unavailable = "UNAVAILABLE"
    case unknown = "UNKNOWN"
}

private struct Enrollment: Decodable {
    let host: String
    let user: String
    let port: Int
    let knownHosts: String
    let identityPublicKey: String

    #if VAULT_UNLOCK_TEST_PROFILE
    static let path = "/Library/Application Support/CoNET Vault Unlock QA/enrollment.json"
    #else
    static let path = "/Library/Application Support/CoNET Vault Unlock/enrollment.json"
    #endif

    static func load() throws -> Self {
        try checkProtectedFile(path)
        let file = try FileHandle(forReadingFrom: URL(fileURLWithPath: path))
        defer { try? file.close() }
        let bytes = try file.read(upToCount: 4097) ?? Data()
        guard !bytes.isEmpty, bytes.count <= 4096 else { throw SessionError.invalid }
        let enrollment = try JSONDecoder().decode(Self.self, from: bytes)
        guard enrollment.host.wholeMatch(of: /[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}/) != nil,
              enrollment.user == "wsunlock",
              (1...65535).contains(enrollment.port) else { throw SessionError.invalid }
        try checkProtectedFile(enrollment.knownHosts)
        try checkProtectedFile(enrollment.identityPublicKey)
        guard enrollment.identityPublicKey.hasSuffix(".pub"), !enrollment.knownHosts.contains("\"") else { throw SessionError.invalid }
        try enrollment.validatePin()
        return enrollment
    }

    private func validatePin() throws {
        let file = try FileHandle(forReadingFrom: URL(fileURLWithPath: knownHosts))
        defer { try? file.close() }
        let bytes = try file.read(upToCount: 2049) ?? Data()
        guard bytes.count <= 2048, let text = String(data: bytes, encoding: .ascii) else { throw SessionError.invalid }
        let lines = text.split(whereSeparator: \.isNewline)
        let fields = lines.first?.split(whereSeparator: \.isWhitespace) ?? []
        let address = port == 22 ? host : "[\(host)]:\(port)"
        guard lines.count == 1, fields.count >= 3, fields[0] == address,
              fields[1] == "ssh-ed25519", Data(base64Encoded: String(fields[2])) != nil else { throw SessionError.invalid }
    }

    private static func checkProtectedFile(_ path: String) throws {
        let allowedRoot = URL(fileURLWithPath: Self.path).deletingLastPathComponent().path + "/"
        let url = URL(fileURLWithPath: path)
        guard path.hasPrefix(allowedRoot), url.standardizedFileURL.path == path else { throw SessionError.invalid }
        var component = url
        while component.path != "/" {
            var info = stat()
            let requiredType = component == url ? S_IFREG : S_IFDIR
            guard lstat(component.path, &info) == 0, info.st_uid == 0,
                  info.st_mode & S_IFMT == requiredType, info.st_mode & 0o022 == 0 else {
                throw SessionError.invalid
            }
            component.deleteLastPathComponent()
        }
    }

    var sshArguments: [String] {
        ["-F", "/dev/null", "-T", "-s", "-p", String(port), "-l", user,
         "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "ConnectionAttempts=1",
         "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=2",
         "-o", "StrictHostKeyChecking=yes", "-o", "HostKeyAlgorithms=ssh-ed25519",
         "-o", "UserKnownHostsFile=\"\(knownHosts)\"", "-o", "GlobalKnownHostsFile=/dev/null",
         "-o", "UpdateHostKeys=no", "-o", "IdentitiesOnly=yes", "-i", identityPublicKey,
         "-o", "PreferredAuthentications=publickey", "-o", "NumberOfPasswordPrompts=0",
         "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no", "-o", "ForwardX11=no",
         "-o", "PermitLocalCommand=no", "-o", "ControlMaster=no", "-o", "ControlPath=none",
         "--", host, "wallet-signer-vault-unlock-v1"]
    }
}

private enum SessionError: Error { case invalid }

private struct Challenge {
    let nonce: String
    let invocation: String
    let pid: String

    var operation: String {
        SHA256.hash(data: Data(nonce.utf8)).prefix(6).map { String(format: "%02x", $0) }.joined()
    }

    init(_ line: String) throws {
        let items = line.split(separator: " ", omittingEmptySubsequences: false)
        guard items.count == 5, items[0] == "WVU1", items[1] == "READY",
              items[2].wholeMatch(of: /[0-9a-f]{64}/) != nil,
              items[3].wholeMatch(of: /[0-9a-f]{32}/) != nil,
              items[4].wholeMatch(of: /[1-9][0-9]{0,9}/) != nil else { throw SessionError.invalid }
        nonce = String(items[2])
        invocation = String(items[3])
        pid = String(items[4])
    }
}

private final class SecretInput: @unchecked Sendable {
    var data: Data
    init(_ string: String) { data = Data(string.utf8) }
    func wipe() { data.resetBytes(in: 0..<data.count) }
    deinit { wipe() }
}

private final class Connection: @unchecked Sendable {
    private let child = Process()
    private let input = Pipe()
    private let output = Pipe()
    private let queue = DispatchQueue(label: "org.conet.vault-unlock.stream")

    func connect(completion: @escaping (Challenge?) -> Void) {
        queue.async {
            do {
                let enrollment = try Enrollment.load()
                self.child.executableURL = URL(fileURLWithPath: "/usr/bin/ssh")
                self.child.arguments = enrollment.sshArguments
                self.child.standardInput = self.input
                self.child.standardOutput = self.output
                self.child.standardError = FileHandle.nullDevice
                guard let agent = self.localAgent() else { throw SessionError.invalid }
                self.child.environment = ["SSH_AUTH_SOCK": agent]
                try self.child.run()
                let challenge = try Challenge(self.readLine(timeout: 15))
                DispatchQueue.main.async { completion(challenge) }
            } catch {
                self.finish()
                DispatchQueue.main.async { completion(nil) }
            }
        }
    }

    func submit(_ password: SecretInput, for challenge: Challenge, completion: @escaping (Result) -> Void) {
        queue.async {
            var payload = Data("WVU1 UNLOCK \(challenge.nonce) \(challenge.invocation) \(password.data.count)\n".utf8)
            payload.append(password.data)
            password.wipe()
            defer {
                payload.resetBytes(in: 0..<payload.count)
                self.finish()
            }
            let result: Result
            do {
                try self.input.fileHandleForWriting.write(contentsOf: payload)
                try self.input.fileHandleForWriting.close()
                let suffix = try self.readLine(timeout: 24)
                let prefix = "WVU1 RESULT "
                result = suffix.hasPrefix(prefix) ? Result(rawValue: String(suffix.dropFirst(prefix.count))) ?? .unknown : .unknown
            } catch {
                result = .unknown
            }
            DispatchQueue.main.async { completion(result) }
        }
    }

    func close() {
        queue.async { self.finish() }
    }

    private func localAgent() -> String? {
        func accepts(_ path: String) -> Bool {
            var info = stat()
            return path.hasPrefix("/") && lstat(path, &info) == 0 && info.st_uid == getuid() && info.st_mode & S_IFMT == S_IFSOCK
        }
        if let inherited = ProcessInfo.processInfo.environment["SSH_AUTH_SOCK"], accepts(inherited) { return inherited }
        if let exported = launchdOutput(["getenv", "SSH_AUTH_SOCK"])?.trimmingCharacters(in: .newlines), accepts(exported) {
            return exported
        }
        guard let registered = launchdOutput(["print", "gui/\(getuid())/com.openssh.ssh-agent"]) else { return nil }
        let listeners = registered.split(whereSeparator: \.isNewline).compactMap { line -> String? in
            guard let entry = line.wholeMatch(of: /\s*path\s*=\s*(\/(?:private\/)?(?:tmp|var\/run)\/com\.apple\.launchd\.[A-Za-z0-9]+\/Listeners)\s*/) else { return nil }
            return String(entry.1)
        }
        guard listeners.count == 1, accepts(listeners[0]) else { return nil }
        return listeners[0]
    }

    private func launchdOutput(_ arguments: [String]) -> String? {
        let launchctl = Process()
        let data = Pipe()
        launchctl.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        launchctl.arguments = arguments
        launchctl.standardOutput = data
        launchctl.standardError = FileHandle.nullDevice
        guard (try? launchctl.run()) != nil else { return nil }
        guard let bytes = try? data.fileHandleForReading.read(upToCount: 8193), bytes.count <= 8192 else {
            if launchctl.isRunning { launchctl.terminate() }
            return nil
        }
        launchctl.waitUntilExit()
        guard launchctl.terminationStatus == 0 else { return nil }
        return String(data: bytes, encoding: .utf8)
    }

    private func finish() {
        try? input.fileHandleForWriting.close()
        try? output.fileHandleForReading.close()
        if child.isRunning { child.terminate() }
    }

    private func readLine(timeout: TimeInterval) throws -> String {
        let deadline = DispatchTime.now().uptimeNanoseconds + UInt64(timeout * 1_000_000_000)
        let fd = output.fileHandleForReading.fileDescriptor
        var line: [UInt8] = []
        while line.count < 192 {
            let now = DispatchTime.now().uptimeNanoseconds
            guard now < deadline else { throw SessionError.invalid }
            var readable = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            let rc = poll(&readable, 1, Int32((deadline - now + 999_999) / 1_000_000))
            if rc < 0 && errno == EINTR { continue }
            guard rc == 1, readable.revents & Int16(POLLIN) != 0 else { throw SessionError.invalid }
            var byte: UInt8 = 0
            let count = Darwin.read(fd, &byte, 1)
            if count < 0 && errno == EINTR { continue }
            guard count == 1 else { throw SessionError.invalid }
            if byte == 10 {
                guard let value = String(bytes: line, encoding: .ascii) else { throw SessionError.invalid }
                return value
            }
            line.append(byte)
        }
        throw SessionError.invalid
    }
}

private final class UnlockWindow: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private var window: NSWindow!
    private let status = NSTextField(wrappingLabelWithString: "连接到已登记的 .77 签字机。首次使用请由设备管理员完成公钥配对。")
    private let passwordLabel = NSTextField(labelWithString: "金库口令")
    private let password = NSSecureTextField()
    private let action = NSButton(title: "连接签字机", target: nil, action: nil)
    private var connection: Connection?
    private var challenge: Challenge?
    private var expiry: Timer?
    private var busy = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 475, height: 255),
                          styleMask: [.titled, .closable], backing: .buffered, defer: false)
        #if VAULT_UNLOCK_TEST_PROFILE
        window.title = "CoNET 签字机金库解锁（隔离 QA）"
        let title = NSTextField(labelWithString: "隔离签字机金库")
        #else
        window.title = "CoNET 签字机金库解锁"
        let title = NSTextField(labelWithString: ".77 签字机金库")
        #endif
        window.delegate = self
        title.font = .boldSystemFont(ofSize: 20)
        status.setAccessibilityIdentifier("vaultUnlockStatus")
        password.setAccessibilityIdentifier("vaultUnlockPassword")
        password.setAccessibilityLabel("金库口令")
        action.setAccessibilityIdentifier("vaultUnlockAction")
        passwordLabel.isHidden = true
        password.isHidden = true
        password.isEnabled = false
        action.target = self
        action.action = #selector(advance)
        action.keyEquivalent = "\r"
        let stack = NSStackView(views: [title, status, passwordLabel, password, action])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        let content = NSView()
        window.contentView = content
        content.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: content.topAnchor, constant: 24),
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -24),
            status.widthAnchor.constraint(equalTo: stack.widthAnchor),
            password.widthAnchor.constraint(equalTo: stack.widthAnchor)
        ])
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc private func advance() {
        guard !busy else { return }
        if let connection, let challenge {
            let entered = SecretInput(password.stringValue)
            password.stringValue = ""
            guard (1...1024).contains(entered.data.count) else {
                status.stringValue = "请输入有效的金库口令。"
                window.makeFirstResponder(password)
                return
            }
            expiry?.invalidate()
            busy = true
            action.isEnabled = false
            hidePassword()
            status.stringValue = "正在确认解锁结果。"
            connection.submit(entered, for: challenge) { [weak self] outcome in
                switch outcome {
                case .unlocked: self?.reset("此签字机实例已解锁。", allowReconnect: false)
                case .already: self?.reset("签字机已处于解锁状态。", allowReconnect: false)
                case .denied: self?.reset("解锁未通过。可重新连接后再试。")
                case .unavailable: self?.reset("解锁入口当前不可用。")
                case .unknown: self?.reset("无法确认结果。请核对当前实例，请求号 \(challenge.operation)。", allowReconnect: false)
                }
            }
            return
        }
        busy = true
        action.isEnabled = false
        status.stringValue = "正在验证本人设备和签字机身份。"
        let connection = Connection()
        self.connection = connection
        connection.connect { [weak self] challenge in
            guard let self else { return }
            self.busy = false
            guard let challenge else { self.reset("无法验证解锁入口。未发送口令。"); return }
            self.challenge = challenge
            self.status.stringValue = "已验证签字机实例 \(challenge.invocation.prefix(8))。请输入本人掌握的金库口令。"
            self.passwordLabel.isHidden = false
            self.password.isHidden = false
            self.password.isEnabled = true
            self.action.title = "解锁金库"
            self.action.isEnabled = true
            self.window.makeFirstResponder(self.password)
            self.expiry = Timer.scheduledTimer(withTimeInterval: 35, repeats: false) { [weak self] _ in
                self?.reset("连接已过期。未发送口令，请重新连接。")
            }
        }
    }

    private func hidePassword() {
        password.stringValue = ""
        password.isEnabled = false
        password.isHidden = true
        passwordLabel.isHidden = true
    }

    private func reset(_ message: String, allowReconnect: Bool = true) {
        expiry?.invalidate()
        connection?.close()
        connection = nil
        challenge = nil
        busy = false
        hidePassword()
        status.stringValue = message
        action.title = "连接签字机"
        action.isEnabled = allowReconnect
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

signal(SIGPIPE, SIG_IGN)
let application = NSApplication.shared
private let controller = UnlockWindow()
application.setActivationPolicy(.regular)
application.delegate = controller
application.run()

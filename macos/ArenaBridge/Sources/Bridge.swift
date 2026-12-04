import Foundation

/// The bridge configuration, read from ~/.arena-bridge/config.json.
struct BridgeConfig {
    var mode = "direct"
    var host = "127.0.0.1"
    var port = 8787
    var publicUrl: String? = nil
    var fixedPublicUrl: String? = nil
    var token: String? = nil
    var localToken: String? = nil
    var device: String? = nil
    var roots: [String] = [] // legacy base-directory setting; never a path allowlist
    var tunnelBin = "ngrok"
    var tunnelDomain: String? = nil
    var requireApproval = true
    var telegramEnabled = false
    var telegramChats: [String] = []
    var installed = false
    var githubRelayEnabled = false
    var githubRelayRepository: String? = nil
    var githubRelayToken: String? = nil

    static var home: URL {
        let env = ProcessInfo.processInfo.environment["ARENA_BRIDGE_HOME"]
        if let env, !env.isEmpty { return URL(fileURLWithPath: env) }
        return FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".arena-bridge")
    }

    static var configURL: URL { home.appendingPathComponent("config.json") }

    /// Persist the GitHub Relay token while preserving every other setting.
    static func saveGitHubRelayToken(_ token: String) throws {
        var raw = (try? JSONSerialization.jsonObject(with: Data(contentsOf: configURL))) as? [String: Any] ?? [:]
        var relay = raw["githubRelay"] as? [String: Any] ?? [:]
        relay["token"] = token.isEmpty ? NSNull() : token
        raw["githubRelay"] = relay
        let data = try JSONSerialization.data(withJSONObject: raw, options: [.prettyPrinted, .sortedKeys])
        try data.write(to: configURL, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: configURL.path)
    }

    static func load() -> BridgeConfig {
        var cfg = BridgeConfig()
        guard let data = try? Data(contentsOf: configURL),
              let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return cfg }
        cfg.mode = raw["mode"] as? String ?? cfg.mode
        cfg.host = raw["host"] as? String ?? cfg.host
        cfg.port = raw["port"] as? Int ?? cfg.port
        cfg.fixedPublicUrl = raw["fixedPublicUrl"] as? String
        cfg.publicUrl = cfg.fixedPublicUrl ?? (raw["publicUrl"] as? String)
        if cfg.publicUrl == nil, let state = try? Data(contentsOf: home.appendingPathComponent("state.json")),
           let stateRaw = try? JSONSerialization.jsonObject(with: state) as? [String: Any] {
            cfg.publicUrl = stateRaw["publicUrl"] as? String
        }
        cfg.token = raw["token"] as? String
        cfg.localToken = raw["localToken"] as? String
        cfg.device = raw["device"] as? String
        cfg.roots = raw["roots"] as? [String] ?? []
        if let tunnel = raw["tunnel"] as? [String: Any] {
            cfg.tunnelBin = tunnel["bin"] as? String ?? cfg.tunnelBin
            cfg.tunnelDomain = tunnel["domain"] as? String
        }
        if let relay = raw["githubRelay"] as? [String: Any] {
            cfg.githubRelayEnabled = relay["enabled"] as? Bool ?? false
            cfg.githubRelayRepository = relay["repository"] as? String
            cfg.githubRelayToken = relay["token"] as? String
        }
        cfg.requireApproval = raw["requireApproval"] as? Bool ?? cfg.requireApproval
        if let tg = raw["telegram"] as? [String: Any] {
            cfg.telegramEnabled = tg["enabled"] as? Bool ?? false
            cfg.telegramChats = tg["chatIds"] as? [String] ?? []
        }
        cfg.installed = FileManager.default.fileExists(
            atPath: FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent("Library/LaunchAgents/ai.arena.bridge.plist").path)
        return cfg
    }
}

/// A pending approval request.
struct Approval: Identifiable {
    let id: String
    let tool: String
    let summary: String
    let created: Date

    static func parse(_ raw: [String: Any]) -> Approval? {
        guard let id = raw["id"] as? String, let tool = raw["tool"] as? String else { return nil }
        var summary = ""
        if let args = raw["args"] as? [String: Any] {
            if let command = args["command"] as? String {
                summary = command.count > 120 ? String(command.prefix(120)) + "…" : command
            } else if !args.isEmpty {
                summary = args.map { "\($0.key): \($0.value)" }.joined(separator: ", ")
                if summary.count > 120 { summary = String(summary.prefix(120)) + "…" }
            }
        }
        let created = Date(timeIntervalSince1970: (raw["createdAt"] as? Double ?? 0) / 1000)
        return Approval(id: id, tool: tool, summary: summary, created: created)
    }
}

/// A file the audit log kept as evidence.
struct Artifact: Identifiable {
    let id: String
    let entry: String
    let name: String
    let kind: String
    let path: String
    let bytes: Int

    var isImage: Bool { name.hasSuffix(".png") || name.hasSuffix(".jpg") || name.hasSuffix(".jpeg") }
    var isTree: Bool { name.hasSuffix(".json") }

    static func parse(_ raw: [String: Any], entry: String = "") -> Artifact? {
        guard let name = raw["name"] as? String else { return nil }
        return Artifact(
            id: name,
            entry: entry,
            name: name,
            kind: raw["kind"] as? String ?? "",
            path: raw["path"] as? String ?? "",
            bytes: raw["bytes"] as? Int ?? 0
        )
    }
}

/// One element of an accessibility tree.
struct AxElement: Identifiable {
    let id: String
    let role: String
    let title: String
    let bounds: String

    /// Read the elements out of a Peekaboo payload.
    static func parse(_ data: Data) -> [AxElement] {
        guard let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [] }
        let payload = (raw["data"] as? [String: Any]) ?? raw
        let list = (payload["ui_elements"] as? [[String: Any]]) ?? []
        return list.compactMap { item in
            guard let identifier = item["id"] as? String else { return nil }
            let role = (item["ax_role"] as? String) ?? (item["role"] as? String) ?? ""
            let title = (item["title"] as? String) ?? (item["label"] as? String) ?? (item["description"] as? String) ?? ""
            var frame = ""
            if let bounds = item["bounds"] as? [String: Any] {
                let x = bounds["x"] as? Int ?? 0
                let y = bounds["y"] as? Int ?? 0
                let w = bounds["width"] as? Int ?? 0
                let h = bounds["height"] as? Int ?? 0
                frame = "\(x),\(y) \(w)×\(h)"
            }
            return AxElement(id: identifier, role: role, title: title, bounds: frame)
        }
    }
}

/// One line of the work log.
struct LogEntry: Identifiable {
    let id: String
    let time: Date
    let clock: String
    let level: String
    let actor: String
    let tool: String
    let status: String
    let duration: String
    let detail: String
    let summary: String
    let source: String
    let artifacts: [Artifact]
    let search: String

    private static let isoFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static let iso = ISO8601DateFormatter()
    private static let clockFormat: DateFormatter = {
        let f = DateFormatter()
        f.locale = .current
        let hour12 = (DateFormatter.dateFormat(fromTemplate: "j", options: 0, locale: .current) ?? "").contains("a")
        f.dateFormat = hour12 ? "hh:mm:ss a" : "HH:mm:ss"
        return f
    }()

    static func parseDate(_ text: String?) -> Date? {
        guard let text else { return nil }
        return isoFractional.date(from: text) ?? iso.date(from: text)
    }

    private static let grouping: NumberFormatter = {
        let f = NumberFormatter()
        f.numberStyle = .decimal
        f.locale = .current
        return f
    }()

    static func rank(_ level: String) -> Int {
        switch level {
        case "notice": return 1
        case "warning": return 2
        case "alert": return 3
        default: return 0
        }
    }

    static func parse(_ raw: [String: Any]) -> LogEntry? {
        guard let id = raw["id"] as? String else { return nil }
        let time = parseDate(raw["ts"] as? String) ?? Date()
        clockFormat.timeZone = .current
        let tool = raw["tool"] as? String ?? raw["kind"] as? String ?? "?"
        let status = raw["status"] as? String ?? ""
        let ms = raw["duration_ms"] as? Int
        let duration = ms.map { (grouping.string(from: NSNumber(value: $0)) ?? "\($0)") + " ms" } ?? ""
        var detail = raw["error"] as? String ?? ""
        let artifacts = (raw["artifacts"] as? [[String: Any]] ?? []).compactMap { Artifact.parse($0, entry: id) }
        if detail.isEmpty, !artifacts.isEmpty {
            detail = artifacts.map(\.name).joined(separator: ", ")
        }
        let summary = (raw["args"] as? [String: Any]).map(summarize) ?? previewText(raw["args_preview"] as? String ?? "")
        return LogEntry(
            id: id,
            time: time,
            clock: clockFormat.string(from: time),
            level: raw["level"] as? String ?? "info",
            actor: raw["actor"] as? String ?? "unknown",
            tool: tool,
            status: status,
            duration: duration,
            detail: detail,
            summary: summary,
            source: sourceText(raw["source"] as? [String: Any]),
            artifacts: artifacts,
            search: [tool, detail, summary, raw["actor"] as? String ?? "unknown", sourceText(raw["source"] as? [String: Any])].joined(separator: " ").lowercased()
        )
    }

    /// The initiator's network location only: reverse-DNS name if available, otherwise IP.
    static func sourceText(_ source: [String: Any]?) -> String {
        guard let source else { return "—" }
        let host = source["host"] as? String ?? ""
        let ip = source["ip"] as? String ?? ""
        if !host.isEmpty, !ip.isEmpty { return "\(host) (\(ip))" }
        if !host.isEmpty { return host }
        if !ip.isEmpty { return ip }
        return "—"
    }

    /// The list sends the start of the parameters as text; show the command without the JSON around it.
    static func previewText(_ preview: String) -> String {
        if ["{}", "[]", "null", ""].contains(preview.trimmingCharacters(in: .whitespaces)) { return "" }
        var text = preview
        if text.hasPrefix("{\"command\":\"") { text = String(text.dropFirst(12)) }
        if text.hasSuffix("\"}") { text = String(text.dropLast(2)) }
        text = text.replacingOccurrences(of: "\\n", with: " ")
        return text.count > 160 ? String(text.prefix(160)) + "…" : text
    }

    /// A one line description of what the call actually asked for.
    static func summarize(_ args: [String: Any]) -> String {
        if let command = args["command"] as? String { return command }
        let interesting = ["url", "path", "app", "window", "text", "selector", "query", "mode", "profile", "element"]
        var parts: [String] = []
        for key in interesting {
            if let value = args[key] { parts.append("\(key)=\(value)") }
        }
        if parts.isEmpty {
            for (key, value) in args.sorted(by: { $0.key < $1.key }) {
                parts.append("\(key)=\(value)")
            }
        }
        let joined = parts.joined(separator: "  ")
        return joined.count > 160 ? String(joined.prefix(160)) + "…" : joined
    }
}

/// Thin client for the local bridge API and the macOS service.
struct Bridge {
    static let serviceLabel = "ai.arena.bridge"

    var config: BridgeConfig { BridgeConfig.load() }

    var baseURL: URL {
        URL(string: "http://\(config.host):\(config.port)")!
    }

    /// One API call. Returns the status code and the decoded JSON body.
    func call(_ path: String, query: [String: String] = [:], method: String = "GET",
              body: [String: Any]? = nil, timeout: TimeInterval = 12, local: Bool = false) async -> (Int, [String: Any]) {
        var components = URLComponents(url: baseURL.appendingPathComponent(path), resolvingAgainstBaseURL: false)!
        if !query.isEmpty {
            components.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) }
        }
        guard let url = components.url else { return (0, [:]) }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = timeout
        let token = local ? config.localToken : config.token
        if let token, !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        }
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            var payload: [String: Any] = [:]
            if let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                payload = json
            }
            return (code, payload)
        } catch {
            return (0, [:])
        }
    }

    /// One API call that returns plain text.
    func callText(_ path: String) async -> (Int, String) {
        var request = URLRequest(url: baseURL.appendingPathComponent(path))
        request.timeoutInterval = 12
        if let token = config.token, !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            return (code, String(data: data, encoding: .utf8) ?? "")
        } catch {
            return (0, "")
        }
    }

    /// The path of the bridge command line tool.
    static func cliPath() -> String? {
        var candidates = [
            FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".local/bin/arena-bridge").path,
            "/opt/homebrew/bin/arena-bridge",
            "/usr/local/bin/arena-bridge",
            "/usr/bin/arena-bridge",
        ]
        if let path = ProcessInfo.processInfo.environment["PATH"] {
            candidates += path.split(separator: ":").map { "\($0)/arena-bridge" }
        }
        return candidates.first { FileManager.default.isExecutableFile(atPath: $0) }
    }

    /// Run the bridge command line tool.
    @discardableResult
    static func run(_ arguments: [String], timeout: TimeInterval = 30) -> (code: Int32, output: String) {
        guard let cli = cliPath() else { return (127, "arena-bridge not found") }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: cli)
        process.arguments = arguments
        // Finder-launched apps don't inherit shell startup files (nvm/fnm/Volta), so
        // /usr/bin/env node in the CLI shebang may otherwise fail even when Node is installed.
        var env = ProcessInfo.processInfo.environment
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        var nodeBins = ["/opt/homebrew/bin", "/usr/local/bin", "\(home)/.volta/bin", "\(home)/.local/share/mise/shims"]
        for root in ["\(home)/.nvm/versions/node", "\(home)/.fnm/node-versions"] {
            if let versions = try? FileManager.default.contentsOfDirectory(atPath: root) {
                for version in versions.sorted().reversed() {
                    let suffix = root.hasSuffix("node-versions") ? "/installation/bin" : "/bin"
                    nodeBins.append("\(root)/\(version)\(suffix)")
                }
            }
        }
        let inherited = env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
        env["PATH"] = (nodeBins + [inherited]).joined(separator: ":")
        process.environment = env
        let file = FileManager.default.temporaryDirectory
            .appendingPathComponent("arena-bridge-\(UUID().uuidString).txt")
        FileManager.default.createFile(atPath: file.path, contents: nil)
        defer { try? FileManager.default.removeItem(at: file) }
        guard let output = try? FileHandle(forWritingTo: file) else {
            return (1, "cannot create output file")
        }
        process.standardOutput = output
        process.standardError = output
        do {
            try process.run()
        } catch {
            try? output.close()
            return (127, error.localizedDescription)
        }
        let deadline = Date().addingTimeInterval(timeout)
        while process.isRunning, Date() < deadline {
            Thread.sleep(forTimeInterval: 0.1)
        }
        if process.isRunning {
            process.terminate()
            Thread.sleep(forTimeInterval: 0.2)
            if process.isRunning { kill(process.processIdentifier, SIGKILL) }
        }
        process.waitUntilExit()
        try? output.close()
        let data = (try? Data(contentsOf: file)) ?? Data()
        let code = process.terminationReason == .uncaughtSignal
            ? 128 + process.terminationStatus
            : process.terminationStatus
        return (code, String(data: data, encoding: .utf8) ?? "")
    }

    // -- the macOS background service ---------------------------------- //

    static var serviceTarget: String { "gui/\(getuid())/\(serviceLabel)" }

    static var plistPath: String {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/LaunchAgents/\(serviceLabel).plist").path
    }

    /// Is the service installed and running?
    static func serviceState() -> (installed: Bool, running: Bool) {
        let installed = FileManager.default.fileExists(atPath: plistPath)
        let text = launchctl(["print", serviceTarget], timeout: 5)?.output ?? ""
        return (installed, text.contains("state = running"))
    }

    @discardableResult
    static func start() -> Bool { load() && kick() }

    @discardableResult
    static func load() -> Bool { launchctl(["bootstrap", "gui/\(getuid())", plistPath])?.code == 0 }

    @discardableResult
    /// Start an unloaded process without killing one that `bootstrap` has just launched.
    /// `-k` here raced RunAtLoad and made launchd throttle the replacement for 10 seconds.
    static func kick() -> Bool { launchctl(["kickstart", serviceTarget])?.code == 0 }

    /// Unloads and loads the service again, then starts it. Used when a plain kick does not answer.
    static func reload() -> Bool {
        stop()
        load()
        return kick()
    }

    /// True while a tunnel process is alive; used to confirm the public address closed.
    /// The pid file of the bridge is exact; the name search only covers bridges too old to write one,
    /// and matches the tunnel binaries themselves, never the command line of the bridge.
    static func tunnelRunning() -> Bool {
        // A fixed URL is served by a user-managed tunnel; it deliberately outlives the bridge API.
        if BridgeConfig.load().fixedPublicUrl != nil { return false }
        let pidFile = BridgeConfig.home.appendingPathComponent("tunnel.pid").path
        if let text = try? String(contentsOfFile: pidFile, encoding: .utf8),
           let pid = Int(text.trimmingCharacters(in: .whitespaces)), pid > 0 {
            let name = processName(pid)
            return name.hasSuffix("cloudflared") || name.hasSuffix("ngrok")
        }
        return !pgrep(["-x", "cloudflared"]).isEmpty || !pgrep(["-x", "ngrok"]).isEmpty
    }

    static func processName(_ pid: Int) -> String {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/ps")
        process.arguments = ["-o", "comm=", "-p", String(pid)]
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        guard (try? process.run()) != nil else { return "" }
        process.waitUntilExit()
        return String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?.trimmingCharacters(in: .whitespaces) ?? ""
    }

    static func pgrep(_ arguments: [String]) -> [String] {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/pgrep")
        process.arguments = arguments
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        guard (try? process.run()) != nil else { return [] }
        process.waitUntilExit()
        return String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?
            .split(separator: "\n").map(String.init) ?? []
    }

    /// Stops the service and, through the bridge command, every process of this bridge:
    /// a raw bootout leaves the tunnel of a SIGKILLed generation open in the cloud.
    @discardableResult
    static func stop() -> Bool {
        if cliPath() != nil { return run(["stop"], timeout: 15).code == 0 }
        guard let result = launchctl(["bootout", serviceTarget]) else { return false }
        return result.code == 0 || result.output.contains("Could not find specified service")
    }

    /// Runs launchctl with a time limit. The output goes to a file, so a stuck command cannot block the app.
    /// Returns nil when the command did not finish in time; the exit code tells failure from success.
    @discardableResult
    static func launchctl(_ arguments: [String], timeout: TimeInterval = 10) -> (code: Int32, output: String)? {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("launchctl-\(UUID().uuidString).txt")
        FileManager.default.createFile(atPath: file.path, contents: nil)
        defer { try? FileManager.default.removeItem(at: file) }
        guard let output = try? FileHandle(forWritingTo: file) else { return nil }
        defer { try? output.close() }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        process.arguments = arguments
        process.standardOutput = output
        process.standardError = output
        guard (try? process.run()) != nil else { return nil }
        let end = Date().addingTimeInterval(timeout)
        while process.isRunning, Date() < end { Thread.sleep(forTimeInterval: 0.1) }
        if process.isRunning {
            kill(process.processIdentifier, SIGKILL)
            process.waitUntilExit()
            return nil
        }
        let text = (try? String(contentsOf: file, encoding: .utf8)) ?? ""
        return (process.terminationStatus, text)
    }
}

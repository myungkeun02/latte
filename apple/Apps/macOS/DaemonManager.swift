import AppKit
import SwiftUI
import Observation
import CoreImage
import CoreImage.CIFilterBuiltins
import StudioCore

/// The local `ax-devstudio` daemon on this Mac: process lifecycle, health monitoring, local desktop token,
/// CLI detection, workspace folder syncing, and iPhone QR pairing.
@MainActor @Observable
final class DaemonManager {
    // MARK: Types

    enum State: Equatable {
        case stopped, starting, running, error(String)

        var label: String {
            switch self {
            case .stopped: "꺼져 있음"
            case .starting: "시작하는 중"
            case .running: "실행 중"
            case .error(let m): m
            }
        }

        var tint: Color {
            switch self {
            case .stopped: .secondary
            case .starting: .orange
            case .running: .green
            case .error: .red
            }
        }

        var symbol: String {
            switch self {
            case .stopped: "power.circle"
            case .starting: "hourglass.circle"
            case .running: "checkmark.circle.fill"
            case .error: "exclamationmark.triangle.fill"
            }
        }

        var isRunning: Bool { self == .running }
    }

    struct CLIStatus: Identifiable, Hashable, Sendable {
        var id: String { binaryName }
        var name: String
        var vendor: Vendor
        var binaryName: String
        var resolvedPath: String?
        var installed: Bool { resolvedPath != nil }
    }

    struct PairingSession: Equatable, Sendable {
        var url: String
        var nonce: String
        var code: String?
        var expiresAt: Date?
        var baseURL: String?
        var mode: RemoteConnectionMode?

        var isLoopbackOnly: Bool { DaemonManager.isLoopbackURL(baseURL) }
    }

    // MARK: Constants

    static let defaultPort = 47620
    static let legacyPorts = [4319]
    static let portKey = "axstudio.daemonPort"
    static let workspaceFoldersKey = "axstudio.workspaceFolders"
    static let relayURLKey = "ax.daemon.relayURL"

    static let knownCLIs: [(name: String, vendor: Vendor, binary: String)] = [
        ("Claude Code", .claude, "claude"),
        ("Codex CLI", .codex, "codex"),
        ("Antigravity", .agy, "agy"),
        ("OpenCode", .opencode, "opencode"),
        ("Gemini CLI", .gemini, "gemini"),
    ]

    // MARK: Observable state

    private(set) var state: State = .stopped
    var port: Int {
        didSet {
            guard port != oldValue else { return }
            UserDefaults.standard.set(port, forKey: Self.portKey)
        }
    }
    private(set) var version: String?
    private(set) var commit: String?
    private(set) var serverId: String?
    private(set) var startedAt: Date?
    private(set) var publicURL: String?
    private(set) var relayURL: String?
    private(set) var relayConnected = false
    var configuredRelayURL: String {
        didSet {
            guard configuredRelayURL != oldValue else { return }
            let trimmed = configuredRelayURL.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { UserDefaults.standard.removeObject(forKey: Self.relayURLKey) }
            else { UserDefaults.standard.set(trimmed, forKey: Self.relayURLKey) }
        }
    }
    private(set) var connectedDeviceCount: Int?
    private(set) var lastCheckedAt: Date?
    private(set) var logTail: String = ""
    private(set) var isManagedByApp = false
    private(set) var hasLocalToken = false
    private(set) var isPreparingLocal = false
    private(set) var localLaunchUnavailable = false

    private(set) var cliStatuses: [CLIStatus] = DaemonManager.knownCLIs.map {
        CLIStatus(name: $0.name, vendor: $0.vendor, binaryName: $0.binary, resolvedPath: nil)
    }
    private(set) var isScanningCLIs = false
    private(set) var didScanCLIs = false

    private(set) var workspaceFolders: [String] {
        didSet { UserDefaults.standard.set(workspaceFolders, forKey: Self.workspaceFoldersKey) }
    }

    private(set) var pairing: PairingSession?
    private(set) var pairingQRImage: NSImage?
    private(set) var pairingError: String?
    private(set) var isCreatingPairing = false
    var pairingMode: RemoteConnectionMode = .relay
    private(set) var tailscaleInfo: TailscaleInfo = TailscaleInfo()
    private(set) var daemonSettings: AppSettingsPayload?

    var baseURL: URL { URL(string: "http://127.0.0.1:\(port)")! }
    var installedCLICount: Int { cliStatuses.filter(\.installed).count }

    // MARK: Private

    @ObservationIgnored private var process: Process?
    @ObservationIgnored private var processGen = 0
    @ObservationIgnored private var stopping = false
    @ObservationIgnored private var monitorTask: Task<Void, Never>?
    @ObservationIgnored private var logLines: [String] = []
    @ObservationIgnored private var utf8Buffer = Data()
    @ObservationIgnored private var cachedLoginPATH: [String]?

    init() {
        let saved = UserDefaults.standard.integer(forKey: Self.portKey)
        port = (1...65535).contains(saved) ? saved : Self.defaultPort
        workspaceFolders = UserDefaults.standard.stringArray(forKey: Self.workspaceFoldersKey) ?? []
        configuredRelayURL = UserDefaults.standard.string(forKey: Self.relayURLKey) ?? ""
        hasLocalToken = Self.readLocalToken() != nil
    }

    // MARK: Health

    private struct Health: Decodable {
        var ok: Bool?
        var server: String?
        var version: String?
        var commit: String?
        var serverId: String?
        var startedAt: String?
    }

    func startMonitoring() {
        guard monitorTask == nil else { return }
        monitorTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.refreshStatus()
                try? await Task.sleep(for: .seconds(10))
            }
        }
    }

    func stopMonitoring() {
        monitorTask?.cancel()
        monitorTask = nil
    }

    @discardableResult
    func refreshStatus() async -> Bool {
        hasLocalToken = Self.readLocalToken() != nil
        lastCheckedAt = .now
        if let h = await Self.probe(port: port) {
            apply(h)
            await refreshAuthenticatedStatus()
            return true
        }
        if process == nil {
            for alt in [Self.defaultPort] + Self.legacyPorts where alt != port {
                if let h = await Self.probe(port: alt) {
                    port = alt
                    apply(h)
                    await refreshAuthenticatedStatus()
                    return true
                }
            }
        }
        if state == .running {
            state = .stopped
            connectedDeviceCount = nil
            publicURL = nil
            relayURL = nil
            relayConnected = false
        }
        return false
    }

    private func apply(_ h: Health) {
        state = .running
        version = h.version
        commit = h.commit
        serverId = h.serverId
        startedAt = h.startedAt.flatMap(AXJSON.parseDate)
    }

    func refreshAuthenticatedStatus() async {
        guard state.isRunning, let client = localClient() else { return }
        guard let st: ServerStatus = try? await client.get("status") else { return }
        if let sid = st.serverId, !sid.isEmpty { serverId = sid }
        if let v = st.serverInfo?.version, !v.isEmpty { version = v }
        if let c = st.serverInfo?.commit, !c.isEmpty { commit = c }
        let pub = st.publicUrl?.trimmingCharacters(in: .whitespacesAndNewlines)
        publicURL = (pub?.isEmpty == false) ? pub : nil
        let relay = st.relayUrl?.trimmingCharacters(in: .whitespacesAndNewlines)
        relayURL = (relay?.isEmpty == false) ? relay : nil
        relayConnected = st.relayConnected ?? false
    }

    var activePublicURL: String? {
        Self.resolveActivePublicURL(
            publicURL: publicURL,
            relayURL: relayURL ?? Self.normalizedRelayURL(configuredRelayURL),
            relayConnected: relayConnected
        )
    }

    var isRelayPending: Bool {
        state.isRunning && !relayConnected && !relayNeedsRestart && (relayURL != nil || Self.normalizedRelayURL(configuredRelayURL) != nil)
    }

    nonisolated static func isLoopbackURL(_ raw: String?) -> Bool {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty,
              let url = URL(string: trimmed),
              let rawHost = url.host()?.lowercased(), !rawHost.isEmpty else { return false }
        let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        return host == "127.0.0.1" || host == "localhost" || host.hasSuffix(".localhost") || host == "::1" || host.hasPrefix("127.")
    }

    nonisolated static func isRelayHostedURL(_ candidate: String, relayURL: String?) -> Bool {
        guard let relayRaw = normalizedRelayURL(relayURL),
              let relayHost = URL(string: relayRaw)?.host()?.lowercased(), !relayHost.isEmpty,
              let candHost = URL(string: candidate)?.host()?.lowercased(), !candHost.isEmpty else { return false }
        return candHost == relayHost || candHost.hasSuffix("." + relayHost)
    }

    nonisolated static func resolveActivePublicURL(publicURL: String?, relayURL: String?, relayConnected: Bool) -> String? {
        let cleanPub = publicURL?.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanRelay = normalizedRelayURL(relayURL)
        if let pub = cleanPub, !pub.isEmpty, !isLoopbackURL(pub) {
            if isRelayHostedURL(pub, relayURL: cleanRelay) && !relayConnected { return nil }
            return pub
        }
        if relayConnected, let relay = cleanRelay, !isLoopbackURL(relay) { return relay }
        return nil
    }

    var relayNeedsRestart: Bool {
        guard state.isRunning else { return false }
        let wanted = Self.normalizedRelayURL(configuredRelayURL)
        let active = Self.normalizedRelayURL(relayURL)
        if !isManagedByApp && wanted == nil { return false }
        return wanted != active
    }

    nonisolated static func normalizedRelayURL(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
        guard let u = URL(string: trimmed),
              let scheme = u.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = u.host(), !host.isEmpty else { return nil }
        return trimmed.hasSuffix("/") ? String(trimmed.dropLast()) : trimmed
    }

    private static func probe(port: Int) async -> Health? {
        guard let url = URL(string: "http://127.0.0.1:\(port)/m/health") else { return nil }
        var r = URLRequest(url: url)
        r.timeoutInterval = 1.5
        r.cachePolicy = .reloadIgnoringLocalCacheData
        guard let (data, response) = try? await URLSession.shared.data(for: r),
              (response as? HTTPURLResponse)?.statusCode == 200,
              let h = try? JSONDecoder().decode(Health.self, from: data),
              h.ok != false else { return nil }
        if let server = h.server, !server.lowercased().contains("ax") { return nil }
        return h
    }

    func refreshDeviceCount() async {
        guard state.isRunning, let client = localClient() else { return }
        guard let v: JSONValue = try? await client.view("devices") else { return }
        connectedDeviceCount = v["devices"]?.array.filter { $0["current"]?.bool != true }.count
    }

    // MARK: Local token & connect

    nonisolated static var tokenCandidates: [URL] {
        let home = FileManager.default.homeDirectoryForCurrentUser
        var dirs: [URL] = []
        if let custom = ProcessInfo.processInfo.environment["AX_STUDIO_HOME"], !custom.isEmpty {
            dirs.append(URL(fileURLWithPath: (custom as NSString).expandingTildeInPath, isDirectory: true))
        }
        dirs.append(home.appending(path: ".ax-devstudio", directoryHint: .isDirectory))
        return dirs.flatMap { [$0.appending(path: "local.token"), $0.appending(path: "desktop.token")] }
    }

    nonisolated static func readLocalToken() -> String? {
        for url in tokenCandidates {
            guard let raw = try? String(contentsOf: url, encoding: .utf8) else { continue }
            let token = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if token.count >= 16 { return token }
        }
        return nil
    }

    func localClient() -> APIClient? {
        guard let token = Self.readLocalToken() else { return nil }
        return APIClient(config: ServerConfig(baseURL: baseURL, token: token, deviceId: "local", deviceName: "이 맥"))
    }

    @discardableResult
    func autoConnectIfAvailable(store: AppStore) async -> Bool {
        if let config = store.config, config.deviceId != "local" { return false }
        guard await refreshStatus(), let token = Self.readLocalToken() else { return false }
        if let config = store.config, config.token == token, config.baseURL == baseURL { return true }
        await store.connectLocal(baseURL: baseURL, token: token)
        await refreshDeviceCount()
        return true
    }

    @discardableResult
    func ensureLocalDaemonRunningAndConnect(store: AppStore) async -> Bool {
        if let config = store.config, config.deviceId != "local" { return false }
        guard !isPreparingLocal else { return false }
        isPreparingLocal = true
        defer { isPreparingLocal = false }

        if !(await refreshStatus()) {
            let searchDirs = await searchDirectories()
            guard let launch = Self.resolveLaunch(port: port, searchDirs: searchDirs, relayURL: configuredRelayURL),
                  !launch.viaNpx else {
                localLaunchUnavailable = true
                return false
            }
            localLaunchUnavailable = false
            await startDaemon()
        }
        guard state.isRunning else { return false }
        localLaunchUnavailable = false

        var token = Self.readLocalToken()
        var attempts = 0
        while token == nil && attempts < 12 {
            try? await Task.sleep(for: .milliseconds(250))
            token = Self.readLocalToken()
            attempts += 1
        }
        hasLocalToken = token != nil
        guard let token else { return false }

        if let config = store.config, config.deviceId != "local" { return false }
        if let config = store.config, config.token == token, config.baseURL == baseURL {
            await refreshDeviceCount()
            return true
        }
        await store.connectLocal(baseURL: baseURL, token: token)
        await refreshDeviceCount()
        return true
    }

    // MARK: Process (race-safe generation guard + UTF-8 streaming)

    func startDaemon() async {
        if await refreshStatus() { return }
        guard process == nil else { return }
        state = .starting
        logLines = []
        utf8Buffer = Data()
        logTail = ""
        let searchDirs = await searchDirectories()
        guard let launch = Self.resolveLaunch(port: port, searchDirs: searchDirs, relayURL: configuredRelayURL) else {
            state = .error("ax-devstudio를 찾지 못했어요")
            appendLog("ax-devstudio, npx, node 중 아무것도 찾지 못했어요. `npm i -g @ax-devstudio/daemon` 후 다시 시도해 주세요.")
            return
        }
        processGen += 1
        let gen = processGen
        let p = Process()
        p.executableURL = launch.executable
        p.arguments = launch.arguments
        var env = ProcessInfo.processInfo.environment
        let existing = env["PATH"].map { $0.split(separator: ":").map(String.init) } ?? []
        env["PATH"] = Self.unique(searchDirs + existing).joined(separator: ":")
        env["NO_COLOR"] = "1"
        if !workspaceFolders.isEmpty { env["AX_WORKSPACE_ROOTS"] = workspaceFolders.joined(separator: ":") }
        p.environment = env
        p.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
        let out = Pipe()
        p.standardOutput = out
        p.standardError = out
        out.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty else { return }
            Task { @MainActor in self?.appendUTF8Chunk(data, generation: gen) }
        }
        p.terminationHandler = { [weak self] proc in
            let code = proc.terminationStatus
            out.fileHandleForReading.readabilityHandler = nil
            Task { @MainActor in self?.processEnded(proc: proc, generation: gen, code: code) }
        }
        appendLog("$ \(([launch.executable.path] + launch.arguments).joined(separator: " "))")
        do {
            try p.run()
        } catch {
            out.fileHandleForReading.readabilityHandler = nil
            state = .error("데몬을 실행하지 못했어요")
            appendLog(error.localizedDescription)
            return
        }
        process = p
        isManagedByApp = true
        stopping = false
        let deadline = Date.now.addingTimeInterval(launch.viaNpx ? 40 : 15)
        while Date.now < deadline {
            try? await Task.sleep(for: .milliseconds(400))
            guard process === p, processGen == gen, p.isRunning else { return }
            if let h = await Self.probe(port: port) {
                apply(h)
                hasLocalToken = Self.readLocalToken() != nil
                await refreshAuthenticatedStatus()
                return
            }
        }
        if process === p && processGen == gen && state == .starting {
            state = .error("데몬이 응답하지 않아요")
        }
    }

    func stopDaemon() {
        guard let p = process else {
            if state.isRunning { appendLog("이 데몬은 앱 밖에서 실행됐어요. 실행한 터미널이나 서비스에서 종료해 주세요.") }
            return
        }
        stopping = true
        processGen += 1
        p.terminate()
        let pid = p.processIdentifier
        DispatchQueue.global().asyncAfter(deadline: .now() + 2) {
            if kill(pid, 0) == 0 { kill(pid, SIGKILL) }
        }
        clearManagedProcessState()
    }

    /// Gracefully stops the managed daemon and waits for process exit before returning (fixes restart race).
    func stopDaemonAndWait() async {
        guard let p = process else {
            if state.isRunning { appendLog("이 데몬은 앱 밖에서 실행됐어요.") }
            return
        }
        stopping = true
        processGen += 1
        p.terminate()
        let deadline = Date.now.addingTimeInterval(2.5)
        while p.isRunning && Date.now < deadline {
            try? await Task.sleep(for: .milliseconds(80))
        }
        if p.isRunning {
            kill(p.processIdentifier, SIGKILL)
            try? await Task.sleep(for: .milliseconds(150))
        }
        clearManagedProcessState()
    }

    private func clearManagedProcessState() {
        process = nil
        isManagedByApp = false
        state = .stopped
        connectedDeviceCount = nil
        publicURL = nil
        relayURL = nil
        relayConnected = false
    }

    func restartDaemon() async {
        if process != nil {
            await stopDaemonAndWait()
        }
        await startDaemon()
    }

    func shutdown() {
        stopMonitoring()
        guard let p = process, p.isRunning else { return }
        stopping = true
        processGen += 1
        p.terminate()
        let deadline = Date.now.addingTimeInterval(1.5)
        while p.isRunning && Date.now < deadline { usleep(50_000) }
        if p.isRunning { kill(p.processIdentifier, SIGKILL) }
        process = nil
    }

    private func processEnded(proc: Process, generation gen: Int, code: Int32) {
        // Ignore late termination callbacks from superseded processes.
        guard proc === self.process && gen == self.processGen else { return }
        process = nil
        isManagedByApp = false
        if stopping {
            stopping = false
            state = .stopped
            return
        }
        let last = logLines.last(where: { !$0.trimmingCharacters(in: .whitespaces).isEmpty }) ?? ""
        let addrInUse = logLines.contains { $0.contains("EADDRINUSE") }
        state = .error(addrInUse ? "포트 \(port)를 다른 프로그램이 쓰고 있어요" : "데몬이 종료됐어요 (코드 \(code))")
        if !last.isEmpty { appendLog("종료: \(last)") }
    }

    /// UTF-8 safe pipe reader: carries trailing incomplete multi-byte sequences across chunk boundaries.
    private func appendUTF8Chunk(_ data: Data, generation gen: Int) {
        guard gen == processGen else { return }
        utf8Buffer.append(data)
        // Find longest valid UTF-8 prefix (at most 3 trailing bytes can be an incomplete UTF-8 sequence).
        var validEnd = utf8Buffer.count
        while validEnd > 0 && (utf8Buffer.count - validEnd) < 4 {
            let slice = utf8Buffer.prefix(validEnd)
            if let text = String(data: slice, encoding: .utf8) {
                utf8Buffer.removeFirst(validEnd)
                appendLog(text)
                return
            }
            validEnd -= 1
        }
        let text = String(decoding: utf8Buffer, as: UTF8.self)
        utf8Buffer.removeAll(keepingCapacity: true)
        appendLog(text)
    }

    private func appendLog(_ text: String) {
        let lines = text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).map(String.init)
        logLines.append(contentsOf: lines.filter { !$0.isEmpty })
        if logLines.count > 200 { logLines.removeFirst(logLines.count - 200) }
        logTail = logLines.suffix(40).joined(separator: "\n")
    }

    /// Writes the current log buffer to `~/.ax-devstudio/daemon-ui.log` and opens it in Console/TextEdit.
    func openLogInEditor() {
        let dir = FileManager.default.homeDirectoryForCurrentUser.appending(path: ".ax-devstudio", directoryHint: .isDirectory)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let file = dir.appending(path: "daemon-ui.log")
        let full = logLines.isEmpty ? logTail : logLines.joined(separator: "\n")
        try? full.write(to: file, atomically: true, encoding: .utf8)
        NSWorkspace.shared.open(file)
    }

    struct Launch {
        var executable: URL
        var arguments: [String]
        var viaNpx: Bool
    }

    nonisolated static func resolveLaunch(port: Int, searchDirs: [String], relayURL: String? = nil) -> Launch? {
        var serve = ["serve", "--port", String(port)]
        if let relay = normalizedRelayURL(relayURL) { serve += ["--relay", relay] }
        let fm = FileManager.default
        if let res = Bundle.main.resourceURL {
            for rel in ["ax-devstudio", "bin/ax-devstudio"] {
                let u = res.appending(path: rel)
                if fm.isExecutableFile(atPath: u.path) { return Launch(executable: u, arguments: serve, viaNpx: false) }
            }
        }
        if let node = which("node", in: searchDirs), let res = Bundle.main.resourceURL {
            for rel in ["daemon/cli.js", "daemon/dist/cli.js", "ax-devstudio.mjs"] {
                let u = res.appending(path: rel)
                if fm.fileExists(atPath: u.path) { return Launch(executable: URL(fileURLWithPath: node), arguments: [u.path] + serve, viaNpx: false) }
            }
        }
        if let node = which("node", in: searchDirs), let monoCli = resolveMonorepoDaemonCLI(fm: fm) {
            return Launch(executable: URL(fileURLWithPath: node), arguments: [monoCli] + serve, viaNpx: false)
        }
        if let bin = which("ax-devstudio", in: searchDirs) {
            return Launch(executable: URL(fileURLWithPath: bin), arguments: serve, viaNpx: false)
        }
        if let npx = which("npx", in: searchDirs) {
            return Launch(
                executable: URL(fileURLWithPath: npx),
                arguments: ["--yes", "--package", "@ax-devstudio/daemon@latest", "ax-devstudio"] + serve,
                viaNpx: true
            )
        }
        return nil
    }

    nonisolated private static func resolveMonorepoDaemonCLI(fm: FileManager) -> String? {
        if let envCli = ProcessInfo.processInfo.environment["AX_DAEMON_CLI"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !envCli.isEmpty, fm.fileExists(atPath: envCli) { return envCli }
        var roots: [URL] = [Bundle.main.bundleURL, URL(fileURLWithPath: fm.currentDirectoryPath, isDirectory: true)]
        #if DEBUG
        roots.append(URL(fileURLWithPath: #filePath).deletingLastPathComponent())
        #endif
        for start in roots {
            var dir = start
            for _ in 0..<7 {
                let candidate = dir.appending(path: "packages/daemon/dist/cli.js").path
                if fm.fileExists(atPath: candidate) { return candidate }
                let parent = dir.deletingLastPathComponent()
                if parent.path == dir.path { break }
                dir = parent
            }
        }
        return nil
    }

    // MARK: CLI detection

    func detectCLIs() async {
        guard !isScanningCLIs else { return }
        isScanningCLIs = true
        defer { isScanningCLIs = false; didScanCLIs = true }
        let dirs = await searchDirectories()
        let known = Self.knownCLIs
        let found: [CLIStatus] = await Task.detached(priority: .userInitiated) {
            known.map { CLIStatus(name: $0.name, vendor: $0.vendor, binaryName: $0.binary, resolvedPath: Self.which($0.binary, in: dirs)) }
        }.value
        cliStatuses = found
    }

    func searchDirectories() async -> [String] {
        if cachedLoginPATH == nil {
            cachedLoginPATH = await Task.detached(priority: .utility) { Self.loginShellPATH() }.value
        }
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        var dirs = [
            "/opt/homebrew/bin", "/usr/local/bin", "\(home)/.local/bin",
            "\(home)/.npm-global/bin", "\(home)/.bun/bin", "\(home)/.volta/bin", "\(home)/Library/pnpm",
        ]
        dirs += Self.nvmBinDirectories(home: home)
        dirs += cachedLoginPATH ?? []
        dirs += (ProcessInfo.processInfo.environment["PATH"] ?? "").split(separator: ":").map(String.init)
        dirs += ["/usr/bin", "/bin"]
        return Self.unique(dirs)
    }

    nonisolated static func nvmBinDirectories(home: String) -> [String] {
        let root = "\(home)/.nvm/versions/node"
        guard let versions = try? FileManager.default.contentsOfDirectory(atPath: root) else { return [] }
        return versions.sorted { $0.compare($1, options: .numeric) == .orderedDescending }.map { "\(root)/\($0)/bin" }
    }

    nonisolated static func loginShellPATH() -> [String] {
        let shell = ProcessInfo.processInfo.environment["SHELL"].flatMap { $0.isEmpty ? nil : $0 } ?? "/bin/zsh"
        let p = Process()
        p.executableURL = URL(fileURLWithPath: shell)
        p.arguments = ["-l", "-c", "printf '%s' \"$PATH\""]
        let out = Pipe()
        p.standardOutput = out
        p.standardError = FileHandle.nullDevice
        p.standardInput = FileHandle.nullDevice
        do { try p.run() } catch { return [] }
        let deadline = Date.now.addingTimeInterval(3)
        while p.isRunning && Date.now < deadline { usleep(30_000) }
        if p.isRunning { p.terminate(); return [] }
        let data = out.fileHandleForReading.readDataToEndOfFile()
        let path = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return path.split(separator: ":").map(String.init).filter { $0.hasPrefix("/") }
    }

    nonisolated static func which(_ binary: String, in dirs: [String]) -> String? {
        let fm = FileManager.default
        for dir in dirs {
            let candidate = (dir as NSString).appendingPathComponent(binary)
            if fm.isExecutableFile(atPath: candidate) { return candidate }
        }
        return nil
    }

    nonisolated static func unique(_ items: [String]) -> [String] {
        var seen = Set<String>()
        return items.filter { !$0.isEmpty && seen.insert($0).inserted }
    }

    // MARK: Workspace folders (synced with daemon settings #27)

    func addFolderViaPanel() {
        let panel = NSOpenPanel()
        panel.title = "워크스페이스 폴더 추가"
        panel.message = "에이전트가 작업할 프로젝트들이 들어 있는 폴더를 골라 주세요 (예: ~/dev)."
        panel.prompt = "추가"
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = true
        panel.directoryURL = FileManager.default.homeDirectoryForCurrentUser
        guard panel.runModal() == .OK else { return }
        addFolders(panel.urls.map(\.path))
    }

    func addFolders(_ paths: [String]) {
        let cleaned = paths.map { ($0 as NSString).standardizingPath }.filter { !$0.isEmpty }
        workspaceFolders = Self.unique(workspaceFolders + cleaned)
        syncWorkspaceFoldersToDaemon()
    }

    func removeFolder(_ path: String) {
        workspaceFolders.removeAll { $0 == path }
        syncWorkspaceFoldersToDaemon()
    }

    private func syncWorkspaceFoldersToDaemon() {
        guard state.isRunning, let client = localClient() else { return }
        let primary = workspaceFolders.first
        let roots = workspaceFolders
        Task {
            var patch: [String: JSONValue] = [
                "workspaceRoot": primary.map { .string($0) } ?? .null,
                "workspaceRoots": .array(roots.map { .string($0) }),
            ]
            if roots.isEmpty { patch["workspaceRoots"] = .array([]) }
            _ = try? await client.post("settings", json: patch, as: JSONValue.self)
        }
    }

    nonisolated static func displayPath(_ path: String) -> String {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        return path.hasPrefix(home) ? "~" + path.dropFirst(home.count) : path
    }

    // MARK: Pairing

    @discardableResult
    func refreshDaemonSettings(using client: APIClient? = nil) async -> AppSettingsPayload? {
        guard let c = localClient() ?? client else { return nil }
        guard let env: ViewEnvelope<AppSettingsPayload> = try? await c.get("settings") else { return nil }
        daemonSettings = env.data
        tailscaleInfo = env.data.tailscale
        return env.data
    }

    func createPairingSession(using client: APIClient?, mode: RemoteConnectionMode? = nil) async {
        guard !isCreatingPairing else { return }
        if let mode { pairingMode = mode }
        let selectedMode = pairingMode
        isCreatingPairing = true
        pairingError = nil
        defer { isCreatingPairing = false }

        guard await refreshStatus() else {
            pairing = nil; pairingQRImage = nil
            pairingError = "로컬 데몬이 꺼져 있어요. 데몬을 시작하거나 터미널에서 `ax-devstudio pair`를 실행해 QR을 만들어 주세요."
            return
        }
        _ = await refreshDaemonSettings(using: client)

        var clients: [APIClient] = []
        if let local = localClient() { clients.append(local) }
        if let client, !clients.contains(where: { $0.config.token == client.config.token }) { clients.append(client) }
        guard !clients.isEmpty else {
            pairingError = "로컬 토큰(~/.ax-devstudio/local.token)을 찾지 못했어요. 데몬을 한 번 시작하면 만들어져요."
            return
        }
        var body: [String: JSONValue] = [
            "name": .string("iPhone"),
            "platform": .string("ios"),
            "mode": .string(selectedMode.rawValue),
        ]
        let fallbackBase: String
        switch selectedMode {
        case .relay:
            let effectivePublic = activePublicURL ?? daemonSettings?.relayPublicUrl ?? daemonSettings?.relayUrl
            if let effectivePublic, !Self.isLoopbackURL(effectivePublic) {
                body["baseUrl"] = .string(effectivePublic)
                fallbackBase = effectivePublic
            } else {
                fallbackBase = baseURL.absoluteString
            }
        case .tailscale:
            fallbackBase = daemonSettings?.tailscaleUrl ?? tailscaleInfo.bestSuggestedURL ?? baseURL.absoluteString
        }

        var lastError: Error?
        for c in clients {
            for path in ["pairing/create", "pair/create"] {
                do {
                    let reply: JSONValue = try await c.post(path, json: body)
                    if let session = Self.parsePairing(reply, fallbackBase: fallbackBase, fallbackMode: selectedMode) {
                        pairing = session
                        pairingQRImage = Self.makeQRImage(from: session.url)
                        return
                    }
                } catch APIError.notFound {
                    continue
                } catch {
                    lastError = error
                    break
                }
            }
        }
        if let local = clients.first, let session = await legacyPair(token: local.config.token) {
            pairing = session
            pairingQRImage = Self.makeQRImage(from: session.url)
            return
        }
        pairing = nil; pairingQRImage = nil
        if case APIError.server(let status, _, _)? = lastError as? APIError, status == 403 {
            pairingError = "이 연결로는 QR을 만들 수 없어요. 맥에서 직접 실행 중인 데몬에서만 만들 수 있어요."
        } else {
            pairingError = "이 데몬은 아직 앱에서 QR 만들기를 지원하지 않아요. 터미널에서 `ax-devstudio pair`를 실행해 주세요."
        }
    }

    private func legacyPair(token: String) async -> PairingSession? {
        guard let url = URL(string: "http://127.0.0.1:\(port)/m/pair") else { return nil }
        var r = URLRequest(url: url)
        r.httpMethod = "POST"
        r.timeoutInterval = 5
        r.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = Data(#"{"platform":"ios"}"#.utf8)
        guard let (data, response) = try? await URLSession.shared.data(for: r),
              (response as? HTTPURLResponse)?.statusCode == 200,
              let v = try? JSONDecoder().decode(JSONValue.self, from: data) else { return nil }
        return Self.parsePairing(v, fallbackBase: activePublicURL ?? baseURL.absoluteString, fallbackMode: pairingMode)
    }

    nonisolated static func parsePairing(_ reply: JSONValue, fallbackBase: String, fallbackMode: RemoteConnectionMode? = nil) -> PairingSession? {
        let root: JSONValue = reply["data"].flatMap { $0.object.isEmpty ? nil : $0 } ?? reply
        let rawURL = root["pairUrl"]?.string ?? root["url"]?.string
        let parsed = rawURL.flatMap { PairLink(string: $0) }
        guard let nonce = root["nonce"]?.string ?? parsed?.nonce, !nonce.isEmpty else { return nil }
        let code = root["code"]?.string ?? root["code"]?.int.map { String(format: "%06d", $0) } ?? parsed?.code
        let base = root["baseUrl"]?.string ?? parsed?.baseURL.absoluteString ?? fallbackBase
        let mode = root["mode"]?.string.flatMap { RemoteConnectionMode(rawValue: $0.lowercased()) } ?? fallbackMode
        let url: String = {
            if let rawURL, parsed != nil { return rawURL }
            var comps = URLComponents()
            comps.scheme = "axstudio"; comps.host = "pair"
            comps.queryItems = [URLQueryItem(name: "u", value: base), URLQueryItem(name: "n", value: nonce)]
                + (code.map { [URLQueryItem(name: "c", value: $0)] } ?? [])
            return comps.string ?? ""
        }()
        guard !url.isEmpty else { return nil }
        let expires: Date? = root["expiresAt"]?.string.flatMap(AXJSON.parseDate)
            ?? root["expiresAt"]?.double.map { $0 > 10_000_000_000 ? Date(timeIntervalSince1970: $0 / 1000) : Date(timeIntervalSince1970: $0) }
        return PairingSession(url: url, nonce: nonce, code: code, expiresAt: expires, baseURL: base, mode: mode)
    }

    func clearPairing() {
        pairing = nil; pairingQRImage = nil; pairingError = nil
    }

    // MARK: QR rendering

    nonisolated static func makeQRImage(from string: String, targetSize: CGFloat = 600) -> NSImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(string.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage else { return nil }
        let context = CIContext(options: [.useSoftwareRenderer: false])
        guard let cg = context.createCGImage(output, from: output.extent.integral) else { return nil }
        let modules = Int(output.extent.width)
        guard modules > 0 else { return nil }
        let quietZone = 2
        let scale = max(1, Int(targetSize) / (modules + quietZone * 2))
        let side = (modules + quietZone * 2) * scale
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: side, pixelsHigh: side,
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
        ), let gc = NSGraphicsContext(bitmapImageRep: rep) else { return nil }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = gc
        gc.imageInterpolation = .none
        gc.shouldAntialias = false
        let ctx = gc.cgContext
        ctx.interpolationQuality = .none
        ctx.setFillColor(NSColor.white.cgColor)
        ctx.fill(CGRect(x: 0, y: 0, width: side, height: side))
        let inset = CGFloat(quietZone * scale)
        ctx.draw(cg, in: CGRect(x: inset, y: inset, width: CGFloat(modules * scale), height: CGFloat(modules * scale)))
        gc.flushGraphics()
        NSGraphicsContext.restoreGraphicsState()
        let image = NSImage(size: NSSize(width: side, height: side))
        image.addRepresentation(rep)
        return image
    }
}

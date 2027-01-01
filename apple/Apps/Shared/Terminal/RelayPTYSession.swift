import Foundation
import SwiftUI
import Observation
import StudioCore
import SwiftTerm
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - State & mode

/// Lifecycle of one PTY-over-WebSocket terminal (`/m/v1/app/dev/pty`).
enum RelayPTYState: Equatable, Sendable {
    case idle
    case connecting
    case connected
    case disconnected(String?)
    case exited(Int?)

    var isLive: Bool {
        switch self {
        case .connecting, .connected: true
        default: false
        }
    }

    var label: String {
        switch self {
        case .idle: "대기"
        case .connecting: "연결하는 중"
        case .connected: "연결됨"
        case .disconnected(let reason): reason.map { "끊김 · \($0)" } ?? "끊김"
        case .exited(let code): code.map { $0 == 0 ? "종료됨" : "종료됨 · 코드 \($0)" } ?? "종료됨"
        }
    }

    var tint: SwiftUI.Color {
        switch self {
        case .idle: .secondary
        case .connecting: .orange
        case .connected: .green
        case .disconnected: .red
        case .exited(let code): (code ?? 0) == 0 ? .secondary : .red
        }
    }

    var symbol: String {
        switch self {
        case .idle: "pause.circle"
        case .connecting: "antenna.radiowaves.left.and.right"
        case .connected: "bolt.horizontal.circle.fill"
        case .disconnected: "bolt.horizontal.circle"
        case .exited: "stop.circle"
        }
    }
}

enum RelayPTYMode: String, CaseIterable, Identifiable, Sendable {
    case shell
    case resume

    var id: String { rawValue }

    var title: String {
        switch self {
        case .shell: "작업 폴더 셸"
        case .resume: "CLI 이어하기"
        }
    }

    var symbol: String {
        switch self {
        case .shell: "folder.badge.gearshape"
        case .resume: "arrow.triangle.2.circlepath.circle"
        }
    }

    var attachMode: DevTerminalBridge.AttachMode {
        switch self {
        case .shell: .shellOnly
        case .resume: .resumeCLI
        }
    }
}

// MARK: - Session

/// Interactive PTY terminal streamed over WebSocket with 25s ping keepalive, send-error reconnect,
/// and output/ready-gated resume command dispatch.
@MainActor @Observable
final class RelayPTYSession: Identifiable {
    let id = UUID()
    let sessionId: String
    private(set) var mode: RelayPTYMode
    private(set) var state: RelayPTYState = .idle
    var title: String?
    private(set) var cols = 100
    private(set) var rows = 32
    private(set) var lastActivity = Date()

    @ObservationIgnored private var history: [UInt8] = []
    private static let historyLimit = 384 * 1024
    @ObservationIgnored private weak var terminalView: SwiftTerm.TerminalView?
    @ObservationIgnored private var socket: URLSessionWebSocketTask?
    @ObservationIgnored private var urlSession: URLSession?
    @ObservationIgnored private var receiveTask: Task<Void, Never>?
    @ObservationIgnored private var pingTask: Task<Void, Never>?
    @ObservationIgnored private var probeTask: Task<Void, Never>?
    @ObservationIgnored private var probeID: UUID?
    @ObservationIgnored private var commandTask: Task<Void, Never>?
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var client: APIClient?
    @ObservationIgnored private var cwd: String?
    @ObservationIgnored private var resumeCommand: String?
    @ObservationIgnored private var sentInitialCommand = false
    @ObservationIgnored private var sawShellReadyOrOutput = false
    @ObservationIgnored private var lastInboundAt: Date = .distantPast
    @ObservationIgnored private var writeCoalescer: PTYWriteCoalescer!

    init(sessionId: String, mode: RelayPTYMode) {
        self.sessionId = sessionId
        self.mode = mode
        self.writeCoalescer = PTYWriteCoalescer { [weak self] bytes in
            self?.terminalView?.feed(byteArray: bytes[...])
        }
    }

    // MARK: Connect

    func connect(client: APIClient, mode: RelayPTYMode? = nil, cwd: String? = nil, resumeCommand: String? = nil) {
        tearDownSocket()
        generation += 1
        let gen = generation
        self.client = client
        if let mode { self.mode = mode }
        if let cwd { self.cwd = cwd }
        if let resumeCommand { self.resumeCommand = resumeCommand }
        sentInitialCommand = false
        sawShellReadyOrOutput = false

        guard let url = Self.socketURL(base: client.config.baseURL, sessionId: sessionId, mode: self.mode, cols: cols, rows: rows, cwd: self.cwd) else {
            state = .disconnected("주소를 만들지 못했어요")
            return
        }
        var request = URLRequest(url: url)
        request.setValue("Bearer \(client.config.token)", forHTTPHeaderField: "Authorization")
        request.setValue(AppIdentity.version, forHTTPHeaderField: "X-App-Version")
        request.setValue(AppIdentity.platform, forHTTPHeaderField: "X-App-Platform")
        client.config.applyAccess(to: &request)
        request.timeoutInterval = 20

        let delegate = RelayPTYSocketDelegate(
            onOpen: { [weak self] in Task { @MainActor in self?.didOpen(generation: gen) } },
            onClose: { [weak self] code, reason in Task { @MainActor in self?.didClose(generation: gen, code: code, reason: reason) } },
            onFailure: { [weak self] status, message in Task { @MainActor in self?.didFail(generation: gen, status: status, message: message) } }
        )
        let configuration = URLSessionConfiguration.default
        configuration.waitsForConnectivity = false
        let session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
        let task = session.webSocketTask(with: request)
        task.maximumMessageSize = 4 * 1024 * 1024
        // The handshake carries the device token: never let a redirect take it to another tenant or host.
        task.delegate = APIRedirectDelegate(baseURL: client.config.baseURL)
        urlSession = session
        socket = task
        state = .connecting
        if !history.isEmpty { append(Array("\r\n\u{1B}[2m── 다시 연결하는 중 ──\u{1B}[0m\r\n".utf8)) }
        task.resume()
        receiveLoop(task: task, generation: gen)
    }

    func reconnect(client: APIClient? = nil, mode: RelayPTYMode? = nil) {
        guard let client = client ?? self.client else {
            state = .disconnected("서버에 연결되어 있지 않아요")
            return
        }
        connect(client: client, mode: mode)
    }

    func disconnect() {
        let wasLive = state.isLive
        tearDownSocket()
        generation += 1
        if wasLive || state == .idle { state = .disconnected(nil) }
    }

    private func tearDownSocket() {
        writeCoalescer.flushNow()
        receiveTask?.cancel(); receiveTask = nil
        pingTask?.cancel(); pingTask = nil
        probeTask?.cancel(); probeTask = nil; probeID = nil
        commandTask?.cancel(); commandTask = nil
        socket?.cancel(with: .normalClosure, reason: nil)
        socket = nil
        urlSession?.invalidateAndCancel()
        urlSession = nil
    }

    /// Decisive foreground probe: sends an immediate WebSocket ping with a 1.5s timeout on LAN/localhost
    /// or 4.0s on Relay, skipping if inbound data arrived within the last 1.5s. Eliminates frozen half-open
    /// iOS sockets after app resume without waiting for the 25s keepalive interval.
    func notifyForeground() {
        guard state == .connected, let task = socket else { return }
        if Date.now.timeIntervalSince(lastInboundAt) < 1.5 { return }
        probeTask?.cancel()
        let gen = generation
        let pid = UUID()
        probeID = pid
        let timeout: Duration = Self.isLocalOrLAN(client?.config.baseURL) ? .milliseconds(1500) : .milliseconds(4000)
        probeTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: timeout)
            guard !Task.isCancelled, let self, self.generation == gen, self.probeID == pid, self.state == .connected else { return }
            self.probeID = nil
            self.probeTask = nil
            self.reconnect()
        }
        task.sendPing { [weak self] err in
            Task { @MainActor [weak self] in
                guard let self, self.generation == gen, self.probeID == pid else { return }
                self.probeID = nil
                self.probeTask?.cancel()
                self.probeTask = nil
                guard self.state == .connected else { return }
                if err != nil {
                    self.reconnect()
                } else {
                    self.lastInboundAt = .now
                }
            }
        }
    }

    static func isLocalOrLAN(_ url: URL?) -> Bool {
        guard let host = url?.host?.lowercased(), !host.isEmpty else { return false }
        if host == "localhost" || host == "::1" || host.hasSuffix(".local") || host.hasPrefix("127.") || host.hasPrefix("10.") || host.hasPrefix("192.168.") {
            return true
        }
        if host.hasPrefix("172.") {
            let parts = host.split(separator: ".")
            if parts.count == 4, let second = Int(parts[1]), (16...31).contains(second) {
                return true
            }
        }
        return false
    }

    static func socketURL(base: URL, sessionId: String, mode: RelayPTYMode, cols: Int, rows: Int, cwd: String?) -> URL? {
        let http = base.appending(path: "m/v1/app/dev/pty", directoryHint: .notDirectory)
        guard var comps = URLComponents(url: http, resolvingAgainstBaseURL: false) else { return nil }
        switch comps.scheme?.lowercased() {
        case "https", "wss": comps.scheme = "wss"
        default: comps.scheme = "ws"
        }
        var items = [
            URLQueryItem(name: "session", value: sessionId),
            URLQueryItem(name: "mode", value: mode.rawValue),
            URLQueryItem(name: "cols", value: String(cols)),
            URLQueryItem(name: "rows", value: String(rows)),
        ]
        if let cwd, !cwd.isEmpty { items.append(URLQueryItem(name: "cwd", value: cwd)) }
        comps.queryItems = items
        return comps.url
    }

    // MARK: Socket events & 25s ping keepalive

    private func startPingLoop(task: URLSessionWebSocketTask, generation gen: Int) {
        pingTask?.cancel()
        pingTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(25))
                guard !Task.isCancelled, let self, self.generation == gen, self.state == .connected else { return }
                let failed: Bool = await withCheckedContinuation { cont in
                    task.sendPing { err in cont.resume(returning: err != nil) }
                }
                if failed {
                    guard self.generation == gen else { return }
                    self.didFail(generation: gen, status: nil, message: "응답 시간이 초과됐어요")
                    return
                }
            }
        }
    }

    private func receiveLoop(task: URLSessionWebSocketTask, generation gen: Int) {
        receiveTask = Task { [weak self] in
            while !Task.isCancelled {
                let message: URLSessionWebSocketTask.Message
                do {
                    message = try await task.receive()
                } catch {
                    guard let self, self.generation == gen else { return }
                    self.didEndReceiving(task: task, error: error)
                    return
                }
                guard let self, self.generation == gen else { return }
                self.handle(message, generation: gen)
            }
        }
    }

    private func didOpen(generation gen: Int) {
        guard gen == generation else { return }
        state = .connected
        let now = Date.now
        lastActivity = now
        lastInboundAt = now
        sendResize()
        if let task = socket { startPingLoop(task: task, generation: gen) }
        // Fallback timer: if a quiet login shell produces neither `ready` nor initial prompt within 1.8s, dispatch resumeCommand.
        guard mode == .resume, !sentInitialCommand, let cmd = resumeCommand, !cmd.isEmpty else { return }
        commandTask?.cancel()
        commandTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(1800))
            guard !Task.isCancelled, let self, self.generation == gen else { return }
            self.dispatchResumeCommandIfNeeded(generation: gen)
        }
    }

    private func notifyShellReadyOrOutput(generation gen: Int) {
        guard !sawShellReadyOrOutput else { return }
        sawShellReadyOrOutput = true
        guard mode == .resume, !sentInitialCommand, let cmd = resumeCommand, !cmd.isEmpty else { return }
        commandTask?.cancel()
        commandTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(150))
            guard !Task.isCancelled, let self, self.generation == gen else { return }
            self.dispatchResumeCommandIfNeeded(generation: gen)
        }
    }

    private func dispatchResumeCommandIfNeeded(generation gen: Int) {
        guard gen == generation, state == .connected, mode == .resume, !sentInitialCommand,
              let command = resumeCommand, !command.isEmpty else { return }
        sentInitialCommand = true
        sendInput(Data((command + "\r").utf8))
    }

    private func didClose(generation gen: Int, code: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        guard gen == generation else { return }
        applyClose(code: code, reason: reason.flatMap { String(data: $0, encoding: .utf8) })
    }

    private func didFail(generation gen: Int, status: Int?, message: String?) {
        guard gen == generation else { return }
        if case .exited = state { return }
        if case .disconnected = state, status == nil { return }
        state = .disconnected(Self.failureMessage(status: status, message: message))
        tearDownSocket()
    }

    private func didEndReceiving(task: URLSessionWebSocketTask, error: Error) {
        if case .exited = state { return }
        if task.closeCode != .invalid {
            applyClose(code: task.closeCode, reason: task.closeReason.flatMap { String(data: $0, encoding: .utf8) })
            return
        }
        let status = Self.httpStatus(from: task, error: error)
        if case .disconnected = state, status == nil { return }
        state = .disconnected(Self.failureMessage(status: status, message: (error as NSError).localizedDescription))
        tearDownSocket()
    }

    nonisolated static func httpStatus(from task: URLSessionTask, error: Error?) -> Int? {
        if let http = task.response as? HTTPURLResponse { return http.statusCode }
        if let nsError = error as NSError? {
            if let resp = nsError.userInfo["NSHTTPURLResponse"] as? HTTPURLResponse { return resp.statusCode }
            if let code = nsError.userInfo["HTTPStatusCode"] as? Int { return code }
        }
        return nil
    }

    private func applyClose(code: URLSessionWebSocketTask.CloseCode, reason: String?) {
        if case .exited = state { tearDownSocket(); return }
        if let reason, reason.hasPrefix("exit:") {
            state = .exited(Int(reason.dropFirst(5)))
            append(Array("\r\n\u{1B}[2m── 셸이 종료됐어요 ──\u{1B}[0m\r\n".utf8))
        } else {
            switch reason {
            case "idle_timeout": state = .disconnected("오래 쓰지 않아 닫았어요")
            case "server_shutdown": state = .disconnected("데몬이 종료됐어요")
            case "pty_spawn_failed": state = .disconnected("셸을 시작하지 못했어요")
            case "pty_error": state = .disconnected("셸 오류")
            default: state = code == .normalClosure || code == .goingAway ? .disconnected(nil) : .disconnected(reason?.isEmpty == false ? reason : "연결이 끊겼어요")
            }
        }
        tearDownSocket()
    }

    static func failureMessage(status: Int?, message: String?) -> String {
        switch status {
        case 401, 403: "인증이 만료되었어요. 기기를 다시 페어링해 주세요."
        case 404: "이 서버는 터미널을 지원하지 않아요"
        case 429: "열린 터미널이 너무 많아요"
        case 502, 503, 504: "맥 데몬에 닿지 않아요."
        default: message?.isEmpty == false ? message! : "연결하지 못했어요"
        }
    }

    private func handle(_ message: URLSessionWebSocketTask.Message, generation gen: Int) {
        let now = Date.now
        lastActivity = now
        lastInboundAt = now
        if probeID != nil {
            probeID = nil
            probeTask?.cancel()
            probeTask = nil
        }
        if state == .connecting { state = .connected }
        switch message {
        case .data(let data):
            append(Array(data))
            if !data.isEmpty { notifyShellReadyOrOutput(generation: gen) }
        case .string(let text):
            if text.hasPrefix("{"), text.utf8.count <= 4096, handleControl(text, generation: gen) { return }
            append(Array(text.utf8))
            if !text.isEmpty { notifyShellReadyOrOutput(generation: gen) }
        @unknown default:
            break
        }
    }

    private func handleControl(_ text: String, generation gen: Int) -> Bool {
        guard let data = text.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = obj["type"] as? String else { return false }
        switch type {
        case "exit":
            let code = (obj["code"] as? NSNumber)?.intValue
            state = .exited(code)
            append(Array("\r\n\u{1B}[2m── 셸이 종료됐어요 ──\u{1B}[0m\r\n".utf8))
            tearDownSocket()
            return true
        case "error":
            let message = obj["message"] as? String
            append(Array("\r\n\u{1B}[31m\(message ?? "터미널 오류")\u{1B}[0m\r\n".utf8))
            state = .disconnected(message)
            tearDownSocket()
            return true
        case "ready":
            notifyShellReadyOrOutput(generation: gen)
            return true
        case "pong", "hello":
            return true
        case "title":
            title = obj["title"] as? String
            return true
        default:
            return false
        }
    }

    // MARK: Output → view

    private func append(_ bytes: [UInt8]) {
        guard !bytes.isEmpty else { return }
        history.append(contentsOf: bytes)
        if history.count > Self.historyLimit {
            var cut = history.count - Self.historyLimit
            if let nl = history[cut...].prefix(4096).firstIndex(of: 0x0A) { cut = nl + 1 }
            history.removeFirst(cut)
        }
        if terminalView != nil {
            writeCoalescer.enqueue(bytes)
        }
    }

    func attach(_ view: SwiftTerm.TerminalView) {
        guard terminalView !== view else { return }
        writeCoalescer.reset()
        terminalView = view
        if !history.isEmpty { view.feed(byteArray: history[...]) }
        let t = view.getTerminal()
        resize(cols: t.cols, rows: t.rows)
    }

    func detach(_ view: SwiftTerm.TerminalView) {
        if terminalView === view {
            writeCoalescer.reset()
            terminalView = nil
        }
    }

    // MARK: Input (with send-error auto-reconnect)

    func sendInput(_ data: Data) {
        guard let socket, state.isLive, !data.isEmpty else { return }
        writeCoalescer.markInteractive()
        let gen = generation
        lastActivity = .now
        socket.send(.data(data)) { [weak self] err in
            guard err != nil else { return }
            Task { @MainActor [weak self] in
                guard let self, self.generation == gen, self.state.isLive else { return }
                self.reconnect()
            }
        }
    }

    func sendText(_ text: String) { sendInput(Data(text.utf8)) }

    func resize(cols: Int, rows: Int) {
        let c = max(20, min(500, cols)), r = max(5, min(200, rows))
        guard c != self.cols || r != self.rows else { return }
        self.cols = c
        self.rows = r
        sendResize()
    }

    private func sendResize() {
        guard let socket, state == .connected else { return }
        let gen = generation
        socket.send(.string(#"{"type":"resize","cols":\#(cols),"rows":\#(rows)}"#)) { [weak self] err in
            guard err != nil else { return }
            Task { @MainActor [weak self] in
                guard let self, self.generation == gen, self.state == .connected else { return }
                self.reconnect()
            }
        }
    }

    func clearScrollback() {
        writeCoalescer.reset()
        history.removeAll()
        terminalView?.feed(text: "\u{1B}[2J\u{1B}[3J\u{1B}[H")
    }
}

/// Adaptive PTY output write coalescer:
/// - Flushes the first chunk after idle immediately for instant interactive response.
/// - Coalesces continuous bulk output at 48ms (flushing immediately above 512 KB).
/// - Drops the flush window to 16ms (60fps) for 180ms after user input (`markInteractive()`).
@MainActor
private final class PTYWriteCoalescer {
    static let bulkWindowMs = 48
    static let interactiveWindowMs = 16
    static let interactiveHoldSeconds: TimeInterval = 0.180
    static let maxBufferBytes = 512 * 1024

    private let onFlush: ([UInt8]) -> Void
    private var buffer: [UInt8] = []
    private var flushTask: Task<Void, Never>?
    private var scheduledWindowMs = 0
    private var lastFlushAt: Date = .distantPast
    private var interactiveUntil: Date = .distantPast

    init(onFlush: @escaping ([UInt8]) -> Void) {
        self.onFlush = onFlush
    }

    func markInteractive(now: Date = .now) {
        interactiveUntil = now.addingTimeInterval(Self.interactiveHoldSeconds)
        if !buffer.isEmpty && scheduledWindowMs > Self.interactiveWindowMs {
            scheduleFlush(windowMs: Self.interactiveWindowMs)
        }
    }

    func enqueue(_ bytes: [UInt8], now: Date = .now) {
        guard !bytes.isEmpty else { return }
        let windowMs = now < interactiveUntil ? Self.interactiveWindowMs : Self.bulkWindowMs
        if buffer.isEmpty && flushTask == nil && now.timeIntervalSince(lastFlushAt) >= Double(windowMs) / 1000.0 {
            lastFlushAt = now
            onFlush(bytes)
            return
        }
        buffer.append(contentsOf: bytes)
        if buffer.count >= Self.maxBufferBytes {
            flushNow(now: now)
            return
        }
        if flushTask == nil || windowMs < scheduledWindowMs {
            scheduleFlush(windowMs: windowMs)
        }
    }

    func flushNow(now: Date = .now) {
        flushTask?.cancel()
        flushTask = nil
        scheduledWindowMs = 0
        guard !buffer.isEmpty else { return }
        let chunk = buffer
        buffer.removeAll(keepingCapacity: true)
        lastFlushAt = now
        onFlush(chunk)
    }

    func reset() {
        flushTask?.cancel()
        flushTask = nil
        scheduledWindowMs = 0
        buffer.removeAll()
    }

    private func scheduleFlush(windowMs: Int) {
        flushTask?.cancel()
        scheduledWindowMs = windowMs
        flushTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(windowMs))
            guard !Task.isCancelled, let self else { return }
            self.flushNow()
        }
    }
}

private final class RelayPTYSocketDelegate: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
    let onOpen: @Sendable () -> Void
    let onClose: @Sendable (URLSessionWebSocketTask.CloseCode, Data?) -> Void
    let onFailure: @Sendable (Int?, String?) -> Void

    init(
        onOpen: @escaping @Sendable () -> Void,
        onClose: @escaping @Sendable (URLSessionWebSocketTask.CloseCode, Data?) -> Void,
        onFailure: @escaping @Sendable (Int?, String?) -> Void
    ) {
        self.onOpen = onOpen; self.onClose = onClose; self.onFailure = onFailure
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) { onOpen() }
    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) { onClose(closeCode, reason) }
    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let error else { return }
        if (error as? URLError)?.code == .cancelled { return }
        if let ws = task as? URLSessionWebSocketTask, ws.closeCode != .invalid {
            onClose(ws.closeCode, ws.closeReason)
            return
        }
        onFailure(RelayPTYSession.httpStatus(from: task, error: error), error.localizedDescription)
    }
}

// MARK: - Store

@MainActor @Observable
final class RelayPTYStore {
    static let shared = RelayPTYStore()
    static let maxSessions = 6

    private(set) var sessions: [String: RelayPTYSession] = [:]
    @ObservationIgnored private var order: [String] = []

    var liveCount: Int { sessions.values.filter { $0.state.isLive }.count }

    func session(for sessionId: String) -> RelayPTYSession? { sessions[sessionId] }

    @discardableResult
    func connect(
        sessionId: String,
        client: APIClient,
        mode: RelayPTYMode,
        cwd: String? = nil,
        resumeCommand: String? = nil,
        forceNew: Bool = false
    ) -> RelayPTYSession {
        touch(sessionId)
        if let existing = sessions[sessionId] {
            if forceNew || !existing.state.isLive || existing.mode != mode {
                existing.connect(client: client, mode: mode, cwd: cwd, resumeCommand: resumeCommand)
            }
            return existing
        }
        let s = RelayPTYSession(sessionId: sessionId, mode: mode)
        sessions[sessionId] = s
        evictIfNeeded(keeping: sessionId)
        s.connect(client: client, mode: mode, cwd: cwd, resumeCommand: resumeCommand)
        return s
    }

    func close(sessionId: String) {
        sessions.removeValue(forKey: sessionId)?.disconnect()
        order.removeAll { $0 == sessionId }
    }

    func closeAll() {
        for s in sessions.values { s.disconnect() }
        sessions.removeAll()
        order.removeAll()
    }

    func notifyAllForeground() {
        for s in sessions.values { s.notifyForeground() }
    }

    func touch(_ sessionId: String) {
        order.removeAll { $0 == sessionId }
        order.append(sessionId)
    }

    private func evictIfNeeded(keeping keep: String) {
        while sessions.count > Self.maxSessions {
            let candidates = order.filter { $0 != keep }
            guard let victim = candidates.first(where: { sessions[$0]?.state.isLive == false }) ?? candidates.first else { return }
            close(sessionId: victim)
        }
    }
}

// MARK: - Terminal theme & persistent font zoom (10...22pt)

enum RelayTerminalTheme {
    static let fontSizeKey = "ax.terminal.fontSize"
    static let defaultFontSize: Double = 12.5
    static let minFontSize: Double = 10
    static let maxFontSize: Double = 22

    static var fontSize: CGFloat { CGFloat(clampedFontSize(UserDefaults.standard.object(forKey: fontSizeKey) as? Double ?? defaultFontSize)) }

    static func clampedFontSize(_ raw: Double) -> Double {
        min(maxFontSize, max(minFontSize, raw))
    }

    static func setFontSize(_ raw: Double) {
        UserDefaults.standard.set(clampedFontSize(raw), forKey: fontSizeKey)
    }

    static func zoomIn() { setFontSize(Double(fontSize) + 1.5) }
    static func zoomOut() { setFontSize(Double(fontSize) - 1.5) }
    static func resetZoom() { setFontSize(defaultFontSize) }

    #if os(macOS)
    static func font(size: CGFloat = fontSize) -> NSFont { NSFont.monospacedSystemFont(ofSize: size, weight: .regular) }
    static var font: NSFont { font(size: fontSize) }
    static let background = NSColor(srgbRed: 0.055, green: 0.066, blue: 0.086, alpha: 1)
    static let foreground = NSColor(srgbRed: 0.84, green: 0.87, blue: 0.92, alpha: 1)
    static let caret = NSColor(srgbRed: 0.42, green: 0.72, blue: 1.0, alpha: 1)
    #else
    static func font(size: CGFloat = fontSize) -> UIFont { UIFont.monospacedSystemFont(ofSize: size, weight: .regular) }
    static var font: UIFont { font(size: fontSize) }
    static let background = UIColor(red: 0.055, green: 0.066, blue: 0.086, alpha: 1)
    static let foreground = UIColor(red: 0.84, green: 0.87, blue: 0.92, alpha: 1)
    static let caret = UIColor(red: 0.42, green: 0.72, blue: 1.0, alpha: 1)
    #endif

    static let swiftUIBackground = SwiftUI.Color(red: 0.055, green: 0.066, blue: 0.086)

    static let ansi: [SwiftTerm.Color] = {
        let hex: [UInt32] = [
            0x1C2128, 0xF07178, 0x8BD49C, 0xE6C384, 0x6CB6FF, 0xC69CF5, 0x5FD7D7, 0xC9D1D9,
            0x6E7681, 0xFF8E94, 0xA8E6B5, 0xF5D89F, 0x98CCFF, 0xD9B8FF, 0x8AE8E8, 0xF0F3F6,
        ]
        return hex.map { v in
            let r = UInt16((v >> 16) & 0xFF), g = UInt16((v >> 8) & 0xFF), b = UInt16(v & 0xFF)
            return SwiftTerm.Color(red: r * 257, green: g * 257, blue: b * 257)
        }
    }()

    static func apply(to view: SwiftTerm.TerminalView) {
        view.nativeBackgroundColor = background
        view.nativeForegroundColor = foreground
        view.caretColor = caret
        view.installColors(ansi)
        view.optionAsMetaKey = true
    }
}

final class RelayTerminalCoordinator: NSObject, TerminalViewDelegate {
    var session: RelayPTYSession
    var appliedFontSize: Double = RelayTerminalTheme.defaultFontSize

    init(session: RelayPTYSession, fontSize: Double) {
        self.session = session
        self.appliedFontSize = fontSize
    }

    func send(source: SwiftTerm.TerminalView, data: ArraySlice<UInt8>) {
        let bytes = Data(data)
        MainActor.assumeIsolated { session.sendInput(bytes) }
    }

    func sizeChanged(source: SwiftTerm.TerminalView, newCols: Int, newRows: Int) {
        MainActor.assumeIsolated { session.resize(cols: newCols, rows: newRows) }
    }

    func setTerminalTitle(source: SwiftTerm.TerminalView, title: String) {
        MainActor.assumeIsolated { session.title = title.isEmpty ? nil : title }
    }

    func hostCurrentDirectoryUpdate(source: SwiftTerm.TerminalView, directory: String?) {}
    func scrolled(source: SwiftTerm.TerminalView, position: Double) {}

    func requestOpenLink(source: SwiftTerm.TerminalView, link: String, params: [String: String]) {
        guard let url = URL(string: link), let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme) else { return }
        #if os(macOS)
        _ = NSWorkspace.shared.open(url)
        #else
        MainActor.assumeIsolated { UIApplication.shared.open(url) }
        #endif
    }

    func bell(source: SwiftTerm.TerminalView) {
        #if os(macOS)
        NSSound.beep()
        #else
        MainActor.assumeIsolated { Haptics.tap() }
        #endif
    }

    func clipboardCopy(source: SwiftTerm.TerminalView, content: Data) {
        guard let text = String(data: content, encoding: .utf8), !text.isEmpty else { return }
        MainActor.assumeIsolated { Clipboard.copy(text) }
    }

    func iTermContent(source: SwiftTerm.TerminalView, content: ArraySlice<UInt8>) {}
    func rangeChanged(source: SwiftTerm.TerminalView, startY: Int, endY: Int) {}
}

#if os(macOS)
struct RelayTerminalView: NSViewRepresentable {
    let session: RelayPTYSession
    @AppStorage(RelayTerminalTheme.fontSizeKey) private var storedFontSize = RelayTerminalTheme.defaultFontSize

    func makeCoordinator() -> RelayTerminalCoordinator {
        RelayTerminalCoordinator(session: session, fontSize: RelayTerminalTheme.clampedFontSize(storedFontSize))
    }

    func makeNSView(context: Context) -> SwiftTerm.TerminalView {
        let size = RelayTerminalTheme.clampedFontSize(storedFontSize)
        let view = SwiftTerm.TerminalView(frame: CGRect(x: 0, y: 0, width: 640, height: 400), font: RelayTerminalTheme.font(size: CGFloat(size)))
        RelayTerminalTheme.apply(to: view)
        view.terminalDelegate = context.coordinator
        session.attach(view)
        DispatchQueue.main.async { view.window?.makeFirstResponder(view) }
        return view
    }

    func updateNSView(_ view: SwiftTerm.TerminalView, context: Context) {
        let size = RelayTerminalTheme.clampedFontSize(storedFontSize)
        if abs(context.coordinator.appliedFontSize - size) > 0.01 {
            context.coordinator.appliedFontSize = size
            view.font = RelayTerminalTheme.font(size: CGFloat(size))
        }
        guard context.coordinator.session !== session else { return }
        context.coordinator.session.detach(view)
        context.coordinator.session = session
        // Clear previous session's terminal buffer before attaching & replaying the new session.
        view.feed(text: "\u{1B}c\u{1B}[3J")
        session.attach(view)
    }

    static func dismantleNSView(_ view: SwiftTerm.TerminalView, coordinator: RelayTerminalCoordinator) {
        view.terminalDelegate = nil
        coordinator.session.detach(view)
    }
}
#else
struct RelayTerminalView: UIViewRepresentable {
    let session: RelayPTYSession
    @AppStorage(RelayTerminalTheme.fontSizeKey) private var storedFontSize = RelayTerminalTheme.defaultFontSize

    func makeCoordinator() -> RelayTerminalCoordinator {
        RelayTerminalCoordinator(session: session, fontSize: RelayTerminalTheme.clampedFontSize(storedFontSize))
    }

    func makeUIView(context: Context) -> SwiftTerm.TerminalView {
        let size = RelayTerminalTheme.clampedFontSize(storedFontSize)
        let view = SwiftTerm.TerminalView(frame: CGRect(x: 0, y: 0, width: 390, height: 400), font: RelayTerminalTheme.font(size: CGFloat(size)))
        RelayTerminalTheme.apply(to: view)
        view.terminalDelegate = context.coordinator
        session.attach(view)
        return view
    }

    func updateUIView(_ view: SwiftTerm.TerminalView, context: Context) {
        let size = RelayTerminalTheme.clampedFontSize(storedFontSize)
        if abs(context.coordinator.appliedFontSize - size) > 0.01 {
            context.coordinator.appliedFontSize = size
            view.font = RelayTerminalTheme.font(size: CGFloat(size))
        }
        guard context.coordinator.session !== session else { return }
        context.coordinator.session.detach(view)
        context.coordinator.session = session
        view.feed(text: "\u{1B}c\u{1B}[3J")
        session.attach(view)
    }

    static func dismantleUIView(_ view: SwiftTerm.TerminalView, coordinator: RelayTerminalCoordinator) {
        view.terminalDelegate = nil
        coordinator.session.detach(view)
    }
}
#endif

// MARK: - Status pill

struct RelayPTYStatusPill: View {
    var state: RelayPTYState
    var mode: RelayPTYMode? = nil

    var body: some View {
        HStack(spacing: 5) {
            Circle()
                .fill(state.tint).frame(width: 6, height: 6)
                .overlay {
                    if state == .connecting {
                        Circle().stroke(state.tint.opacity(0.5), lineWidth: 1.5).scaleEffect(1.9)
                    }
                }
            Text(state.label).lineLimit(1).truncationMode(.tail)
            if let mode, state.isLive {
                Text("· \(mode.title)").foregroundStyle(.secondary).lineLimit(1)
            }
        }
        .font(.caption2.weight(.semibold))
        .padding(.horizontal, 8).padding(.vertical, 4)
        .glassEffect(.regular.tint(state.tint.opacity(0.12)), in: .capsule)
        .animation(.snappy, value: state)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("터미널 \(state.label)")
    }
}

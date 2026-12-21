import SwiftUI
import StudioCore
#if os(macOS)
import AppKit
#endif

/// Chat ↔ Terminal continuity pane:
/// 1) `라이브 로그`: live command/tool execution log extracted from the session transcript (zero-latency, no shell needed).
/// 2) `터미널`: embedded SwiftTerm terminal streamed over PTY-over-WebSocket (`/m/v1/app/dev/pty`) from the local Mac
///    daemon or the Cloud Relay — no SSH setup. One click opens the session's working folder or resumes its CLI conversation
///    (`claude --resume` / `codex resume` / `agy --conversation`).
struct DevTerminalPaneView: View {
    @Environment(DevStore.self) private var dev
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    @Environment(\.horizontalSizeClass) private var sizeClass
    var sessionId: String
    var initialMode: String? = nil
    var onModeChange: ((String) -> Void)? = nil
    var onQuoteToChat: (() -> Void)? = nil

    enum Mode: String, CaseIterable, Identifiable {
        case log = "log"
        case pty = "pty"
        var id: String { rawValue }
        var title: String { self == .log ? "라이브 로그" : "터미널" }
        var symbol: String { self == .log ? "doc.plaintext" : "terminal.fill" }

        /// Accepts the stored layout value, including `"ssh"` saved by older builds.
        init?(stored: String?) {
            switch stored?.lowercased() {
            case "log": self = .log
            case "pty", "ssh", "terminal", "shell": self = .pty
            default: return nil
            }
        }
    }

    enum LogFilter: String, CaseIterable, Identifiable {
        case all, commands, errors
        var id: String { rawValue }
        var title: String {
            switch self {
            case .all: "전체"
            case .commands: "명령어"
            case .errors: "오류"
            }
        }
    }

    @State private var mode: Mode
    @State private var logFilter: LogFilter = .all

    init(
        sessionId: String,
        initialMode: String? = nil,
        onModeChange: ((String) -> Void)? = nil,
        onQuoteToChat: (() -> Void)? = nil
    ) {
        self.sessionId = sessionId
        self.initialMode = initialMode
        self.onModeChange = onModeChange
        self.onQuoteToChat = onQuoteToChat
        _mode = State(initialValue: Mode(stored: initialMode) ?? .log)
    }
    @State private var search = ""
    @State private var expanded: Set<String> = []
    @State private var fullOutputs: [String: DevTool] = [:]
    @State private var loadingTools: Set<String> = []
    @State private var confirmBusyResume = false
    @State private var pendingReplaceAction: (() -> Void)?
    @State private var didInitMode = false
    @State private var nearBottom = true
    @State private var hasUnreadLogs = false
    @State private var cachedLogs: [DevTerminalBridge.LogEntry] = []
    @State private var paneWidth: CGFloat = 420
    @AppStorage("ax.dev.terminalFontSize") private var terminalFontSize: Double = 12.0

    private var isNarrow: Bool { paneWidth < 390 }
    private var isVeryNarrow: Bool { paneWidth < 360 }

    private var logSourceKey: String {
        let turns = session?.turns ?? []
        let toolTotal = turns.reduce(0) { $0 + ($1.tools?.count ?? 0) }
        // Track recent turns (not just turns.last) so assistant tool updates still refresh even after a trailing user turn.
        let recentTools = turns.suffix(10).flatMap { $0.tools ?? [] }
            .map { "\($0.id):\($0.status):\($0.output?.count ?? 0)" }
            .joined(separator: ",")
        return "\(sessionId)|\(turns.count)|\(toolTotal)|\(turns.last?.id ?? "")|\(recentTools)"
    }

    private var session: DevSession? { dev.session(sessionId) }
    private var ptyStore: RelayPTYStore { RelayPTYStore.shared }
    /// The live terminal for this Dev session, if one was opened (kept alive across pane switches).
    private var pty: RelayPTYSession? { ptyStore.session(for: sessionId) }
    private var hasLiveShell: Bool { pty?.state.isLive == true }

    /// Where the terminal runs: the daemon on this Mac, or a remote Mac through the Cloud Relay.
    private var connectionSource: (label: String, symbol: String) {
        guard let base = store.config?.baseURL else { return ("연결 안 됨", "bolt.horizontal.circle") }
        let host = (base.host() ?? "").lowercased()
        if host == "127.0.0.1" || host == "localhost" || host == "::1" { return ("이 맥 데몬", "desktopcomputer") }
        return (host.isEmpty ? "릴레이" : host, "cloud")
    }

    var body: some View {
        VStack(spacing: 0) {
            topBar
            Divider()
            if mode == .log {
                liveLogBody
            } else {
                terminalBody
            }
            Divider()
            cliShortcutFooter
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { _, w in
            if w > 0 { paneWidth = w }
        }
        .onAppear {
            if !didInitMode {
                didInitMode = true
                if let m = Mode(stored: initialMode) { mode = m }
            }
            cachedLogs = DevTerminalBridge.extractLogs(from: session?.turns ?? [])
        }
        .onChange(of: logSourceKey) { _, _ in
            cachedLogs = DevTerminalBridge.extractLogs(from: session?.turns ?? [])
        }
        .onChange(of: sessionId) { _, _ in
            expanded = []
            fullOutputs = [:]
            loadingTools = []
            search = ""
            hasUnreadLogs = false
            if let m = Mode(stored: initialMode) { mode = m }
        }
        .onChange(of: initialMode) { _, next in
            if let m = Mode(stored: next), m != mode { mode = m }
        }
        .onChange(of: mode) { _, m in
            onModeChange?(m.rawValue)
            if m == .pty { ensureTerminal() }
        }
        .confirmationDialog(
            "에이전트가 지금 작업 중이에요",
            isPresented: $confirmBusyResume,
            titleVisibility: .visible
        ) {
            Button(hasLiveShell ? "기존 셸 닫고 CLI 대화 이어하기" : "그래도 새 셸에서 CLI 대화 이어하기", role: .destructive) {
                launch(.resume, forceNew: true)
            }
            Button(hasLiveShell ? "기존 셸 닫고 작업 폴더 셸만 열기" : "작업 폴더 셸만 열기", role: hasLiveShell ? .destructive : nil) {
                launch(.shell, forceNew: true)
            }
            Button("취소", role: .cancel) {}
        } message: {
            if hasLiveShell {
                Text("실행 중인 턴과 동시에 같은 CLI 대화를 열면 충돌할 수 있고, 지금 열린 터미널의 프로세스도 종료돼요.")
            } else {
                Text("실행 중인 턴과 동시에 같은 CLI 대화를 열면 충돌할 수 있어요. 턴이 끝난 뒤 이어하거나 셸만 열어 보세요.")
            }
        }
        .confirmationDialog(
            "열려 있는 터미널을 닫고 새로 열까요?",
            isPresented: Binding(get: { pendingReplaceAction != nil }, set: { if !$0 { pendingReplaceAction = nil } }),
            titleVisibility: .visible
        ) {
            Button("닫고 새로 열기", role: .destructive) {
                let act = pendingReplaceAction
                pendingReplaceAction = nil
                act?()
            }
            Button("취소", role: .cancel) { pendingReplaceAction = nil }
        } message: {
            Text("지금 실행 중인 터미널 프로세스가 종료돼요.")
        }
    }

    // MARK: - Top controls

    private var topBar: some View {
        HStack(spacing: 8) {
            Picker("", selection: $mode) {
                ForEach(Mode.allCases) { m in
                    Text(m.title).tag(m)
                }
            }
            .labelsHidden()
            .pickerStyle(.segmented)
            .frame(maxWidth: 168)

            Spacer(minLength: 4)

            if let s = session {
                Button {
                    switch DevTerminalBridge.launchDecision(isBusy: s.isActivelyBusy(), hasLiveShell: hasLiveShell, forceNew: true, checkBusy: true) {
                    case .confirmBusyFirst:
                        confirmBusyResume = true
                    case .confirmReplaceLiveShell:
                        pendingReplaceAction = { launch(.resume, forceNew: true) }
                    case .launchImmediately:
                        launch(.resume, forceNew: true)
                    }
                } label: {
                    let cliTitle = isVeryNarrow ? "CLI" : (s.attach?.resumable == true ? "CLI 이어하기" : "CLI 열기")
                    Label(cliTitle, systemImage: RelayPTYMode.resume.symbol)
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.glass)
                .controlSize(.small)
                .fixedSize()
                .help("새 터미널을 열어 이 세션의 작업 폴더와 CLI 대화를 바로 이어가요")
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
    }

    // MARK: - Live Terminal / Command Log

    private var filteredLogs: [DevTerminalBridge.LogEntry] {
        let q = search.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return cachedLogs.filter { e in
            switch logFilter {
            case .all: break
            case .commands: if !e.isCommand { return false }
            case .errors: if !e.isError { return false }
            }
            if q.isEmpty { return true }
            return e.toolName.lowercased().contains(q)
                || e.summary.lowercased().contains(q)
                || (e.input?.lowercased().contains(q) == true)
                || (e.output?.lowercased().contains(q) == true)
        }
    }

    private var liveLogBody: some View {
        let entries = filteredLogs
        return VStack(spacing: 0) {
            HStack(spacing: 6) {
                ForEach(LogFilter.allCases) { f in
                    Button {
                        logFilter = f
                    } label: {
                        Text(f.title)
                            .font(.caption2.weight(.semibold))
                            .fixedSize()
                            .padding(.horizontal, 8).padding(.vertical, 4)
                            .background(logFilter == f ? Color.accentColor.opacity(0.22) : Color.primary.opacity(0.06), in: .capsule)
                            .contentShape(.capsule)
                    }
                    .buttonStyle(.plain)
                }
                Spacer(minLength: 4)
                HStack(spacing: 4) {
                    TextField("로그 검색", text: $search)
                        .textFieldStyle(.plain)
                        .font(.caption)
                    if !search.isEmpty {
                        Button { search = "" } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("검색어 지우기")
                    }
                }
                .padding(.horizontal, 8).padding(.vertical, 4)
                .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .frame(minWidth: 88, maxWidth: 160)
                fontControls
            }
            .padding(.horizontal, 10).padding(.vertical, 6)

            if entries.isEmpty {
                VStack(spacing: 10) {
                    Image(systemName: "terminal").font(.system(size: 28)).foregroundStyle(.secondary)
                    Text(logFilter == .errors ? "오류 로그가 없어요" : "아직 실행된 명령·도구 로그가 없어요")
                        .font(.subheadline.weight(.semibold))
                    Text("최근 턴에서 에이전트가 실행한 명령·도구 로그가 실시간으로 쌓여요. 직접 명령을 치려면 위에서 터미널로 전환해 주세요.")
                        .font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
                    Button {
                        mode = .pty
                    } label: {
                        Label("터미널 열기", systemImage: "terminal.fill")
                    }
                    .buttonStyle(.glass).controlSize(.small)
                }
                .padding(24)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 6) {
                            ForEach(entries) { entry in
                                logRow(entry).id(entry.id)
                            }
                        }
                        .padding(10)
                    }
                    .background(Color.black.opacity(0.88))
                    .environment(\.colorScheme, .dark)
                    .onScrollGeometryChange(for: Bool.self) { g in g.visibleRect.maxY >= g.contentSize.height - 120 } action: { _, near in
                        nearBottom = near
                        if near { hasUnreadLogs = false }
                    }
                    .onChange(of: entries.last?.id) { _, lastId in
                        if nearBottom, let lastId {
                            withAnimation(.snappy) { proxy.scrollTo(lastId, anchor: .bottom) }
                        } else if lastId != nil {
                            hasUnreadLogs = true
                        }
                    }
                    .overlay(alignment: .bottomTrailing) {
                        if !nearBottom, let lastId = entries.last?.id {
                            Button {
                                hasUnreadLogs = false
                                withAnimation(.snappy) { proxy.scrollTo(lastId, anchor: .bottom) }
                            } label: {
                                Label(hasUnreadLogs ? "새 로그 ↓" : "맨 아래로", systemImage: "arrow.down")
                                    .font(.caption2.weight(.semibold))
                                    .padding(.horizontal, 10).padding(.vertical, 6)
                            }
                            .buttonStyle(.glassProminent)
                            .controlSize(.small)
                            .padding(12)
                            .transition(.opacity.combined(with: .move(edge: .bottom)))
                            .help("맨 아래 로그로 이동")
                            .accessibilityLabel("맨 아래 로그로 이동")
                        }
                    }
                    .animation(.snappy, value: nearBottom)
                }
            }
        }
    }

    private var fontControls: some View {
        HStack(spacing: 2) {
            Button {
                terminalFontSize = max(9.5, terminalFontSize - 1)
            } label: {
                Text("A-").font(.caption2.weight(.semibold)).frame(minWidth: 22, minHeight: 20)
            }
            .buttonStyle(.glass).controlSize(.mini).fixedSize()
            .disabled(terminalFontSize <= 9.5)
            .accessibilityLabel("글자 작게")
            .help("글자 작게")
            Button {
                terminalFontSize = min(18.0, terminalFontSize + 1)
            } label: {
                Text("A+").font(.caption2.weight(.semibold)).frame(minWidth: 22, minHeight: 20)
            }
            .buttonStyle(.glass).controlSize(.mini).fixedSize()
            .disabled(terminalFontSize >= 18.0)
            .accessibilityLabel("글자 크게")
            .help("글자 크게")
        }
    }

    private func logRow(_ entry: DevTerminalBridge.LogEntry) -> some View {
        let isOpen = expanded.contains(entry.id)
        let isLoadingFull = loadingTools.contains(entry.id)
        let full = fullOutputs[entry.id]
        let shownInput = full?.input ?? entry.input
        let shownOutput = full?.output ?? entry.output
        let monoSize = CGFloat(terminalFontSize - 1.0)
        return VStack(alignment: .leading, spacing: 4) {
            Button {
                if isOpen {
                    expanded.remove(entry.id)
                } else {
                    expanded.insert(entry.id)
                    if fullOutputs[entry.id] == nil && !entry.toolId.isEmpty && !loadingTools.contains(entry.id) {
                        loadingTools.insert(entry.id)
                        Task {
                            defer { loadingTools.remove(entry.id) }
                            if let loaded = await dev.fullTool(sessionId, entry.toolId) {
                                fullOutputs[entry.id] = loaded
                            }
                        }
                    }
                }
            } label: {
                HStack(spacing: 6) {
                    Circle()
                        .fill(entry.status == "running" ? Color.orange : entry.isError ? .red : .green)
                        .frame(width: 6, height: 6)
                    Text(entry.toolName)
                        .font(.system(size: monoSize, weight: .bold, design: .monospaced))
                        .foregroundStyle(entry.isCommand ? .cyan : .purple)
                    Text(entry.summary)
                        .font(.system(size: monoSize, design: .monospaced))
                        .foregroundStyle(.white.opacity(0.9))
                        .lineLimit(isOpen ? nil : 1)
                        .multilineTextAlignment(.leading)
                    Spacer(minLength: 4)
                    if isLoadingFull {
                        ProgressView().controlSize(.mini)
                    }
                    Text(entry.at.formatted(date: .omitted, time: .shortened))
                        .font(.system(size: max(9, monoSize - 1), design: .monospaced))
                        .foregroundStyle(.secondary)
                    Image(systemName: isOpen ? "chevron.down" : "chevron.right")
                        .font(.caption2).foregroundStyle(.secondary)
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)

            if isOpen {
                VStack(alignment: .leading, spacing: 6) {
                    if isLoadingFull && (shownOutput ?? "").isEmpty {
                        HStack(spacing: 6) {
                            ProgressView().controlSize(.mini)
                            Text("전체 출력 불러오는 중…").font(.caption2).foregroundStyle(.secondary)
                        }
                    }
                    if let shownInput, !shownInput.isEmpty {
                        Text("$ " + shownInput)
                            .font(.system(size: monoSize, design: .monospaced))
                            .foregroundStyle(.green.opacity(0.92))
                            .textSelection(.enabled)
                    }
                    if let shownOutput, !shownOutput.isEmpty {
                        Text(shownOutput)
                            .font(.system(size: monoSize, design: .monospaced))
                            .foregroundStyle(entry.isError ? .red.opacity(0.9) : .white.opacity(0.8))
                            .textSelection(.enabled)
                    }
                    HStack(spacing: 8) {
                        if let shownInput, !shownInput.isEmpty {
                            Button("명령 복사", systemImage: "doc.on.doc") {
                                Clipboard.copy(shownInput)
                                store.toast = "명령을 복사했어요."
                            }
                            .buttonStyle(.bordered).controlSize(.mini)
                        }
                        Button("채팅에 인용", systemImage: "text.quote") {
                            let nonEmptyInput = shownInput.flatMap { $0.isEmpty ? nil : $0 }
                            let nonEmptyOutput = shownOutput.flatMap { $0.isEmpty ? nil : $0 }
                            let fence = DevDesignModeFormatter.codeFence(for: (nonEmptyInput ?? "") + (nonEmptyOutput ?? ""))
                            let snippet = [
                                "[터미널 로그 · \(entry.toolName)] \(entry.summary)",
                                nonEmptyInput.map { "\(fence)\n$ \($0)\n\(fence)" },
                                nonEmptyOutput.map { "\(fence)\n\(String($0.prefix(1200)))\n\(fence)" },
                            ].compactMap { $0 }.joined(separator: "\n")
                            dev.injectIntoComposer(sessionId, text: snippet)
                            onQuoteToChat?()
                            store.toast = "로그를 채팅 입력창에 넣었어요."
                        }
                        .buttonStyle(.bordered).controlSize(.mini)
                    }
                }
                .padding(.leading, 12)
                .padding(.top, 2)
            }
        }
        .padding(.horizontal, 8).padding(.vertical, 6)
        .background(Color.white.opacity(entry.isError ? 0.09 : 0.04), in: RoundedRectangle(cornerRadius: 8))
    }

    // MARK: - Embedded PTY-over-WebSocket Terminal

    @ViewBuilder
    private var terminalBody: some View {
        VStack(spacing: 0) {
            terminalToolbar
                .padding(.horizontal, 10).padding(.vertical, 6)

            if let pty {
                RelayTerminalView(session: pty)
                    .id(pty.id)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(RelayTerminalTheme.swiftUIBackground)
                    .overlay(alignment: .bottom) {
                        if !pty.state.isLive && pty.state != .idle {
                            reconnectBanner(pty)
                                .padding(12)
                                .transition(.move(edge: .bottom).combined(with: .opacity))
                        }
                    }
                    .animation(.snappy, value: pty.state)
            } else if store.client == nil {
                terminalPlaceholder(
                    symbol: "bolt.horizontal.circle",
                    title: "서버에 연결되어 있지 않아요",
                    detail: "맥 데몬이나 클라우드 릴레이에 연결하면 이 세션의 작업 폴더에서 바로 셸을 열 수 있어요."
                ) {
                    Button("연결 설정 열기") { router.openFleet(.connection) }
                        .buttonStyle(.glassProminent).controlSize(.small)
                }
            } else if session == nil {
                terminalPlaceholder(symbol: nil, title: "세션 정보를 불러오는 중이에요…", detail: nil) { EmptyView() }
            } else {
                terminalPlaceholder(symbol: nil, title: "터미널을 준비하고 있어요…", detail: nil) { EmptyView() }
                    .task(id: "\(sessionId)|\(store.config?.baseURL.absoluteString ?? "")") { ensureTerminal() }
            }
        }
    }

    private var terminalToolbar: some View {
        HStack(spacing: 6) {
            Group {
                if let pty {
                    RelayPTYStatusPill(state: pty.state, mode: pty.mode)
                } else {
                    RelayPTYStatusPill(state: .idle)
                }
            }
            .fixedSize()
            Label(connectionSource.label, systemImage: connectionSource.symbol)
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .truncationMode(.middle)
                .layoutPriority(-1)
                .help("터미널이 실행되는 곳: \(connectionSource.label)")
            Spacer(minLength: 4)
            Button {
                quoteClipboardOrTerminalContextToChat()
            } label: {
                Image(systemName: "text.quote")
            }
            .buttonStyle(.glass).controlSize(.mini).fixedSize()
            .help("터미널 작업 위치·클립보드 내용을 채팅에 인용")
            .accessibilityLabel("채팅에 인용")
            Button(isNarrow ? "새 셸" : RelayPTYMode.shell.title, systemImage: "folder.badge.plus") {
                if hasLiveShell {
                    pendingReplaceAction = { launch(.shell, forceNew: true) }
                } else {
                    launch(.shell, forceNew: true)
                }
            }
            .buttonStyle(.glass).controlSize(.mini)
            .fixedSize()
            .disabled(store.client == nil || session == nil)
            .help("새 셸을 열어 이 세션의 작업 폴더에서 시작해요")

            if let pty {
                if pty.state.isLive {
                    Button { pty.clearScrollback() } label: { Image(systemName: "eraser") }
                        .buttonStyle(.glass).controlSize(.mini).fixedSize().help("화면 지우기").accessibilityLabel("화면 지우기")
                    Button { pty.disconnect() } label: { Image(systemName: "stop.fill") }
                        .buttonStyle(.glass).controlSize(.mini).fixedSize().help("연결 끊기").accessibilityLabel("연결 끊기")
                } else {
                    Button { pty.reconnect(client: store.client) } label: { Image(systemName: "arrow.clockwise") }
                        .buttonStyle(.glass).controlSize(.mini).fixedSize().help("다시 연결").accessibilityLabel("다시 연결")
                        .disabled(store.client == nil)
                }
            }
        }
    }

    private func reconnectBanner(_ pty: RelayPTYSession) -> some View {
        HStack(spacing: 10) {
            Image(systemName: pty.state.symbol).foregroundStyle(pty.state.tint)
            Text(pty.state.label).font(.caption.weight(.semibold)).lineLimit(2)
            Spacer(minLength: 6)
            Button("다시 연결", systemImage: "arrow.clockwise") { pty.reconnect(client: store.client) }
                .buttonStyle(.glassProminent).controlSize(.small)
                .disabled(store.client == nil)
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
        .glassEffect(.regular, in: .rect(cornerRadius: 16))
        .environment(\.colorScheme, .dark)
    }

    private func terminalPlaceholder<Actions: View>(symbol: String?, title: String, detail: String?, @ViewBuilder actions: () -> Actions) -> some View {
        VStack(spacing: 10) {
            if let symbol {
                Image(systemName: symbol).font(.system(size: 30)).foregroundStyle(.secondary)
            } else {
                ProgressView()
            }
            Text(title).font(.subheadline.weight(.semibold))
            if let detail {
                Text(detail).font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
            }
            actions()
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(RelayTerminalTheme.swiftUIBackground)
        .environment(\.colorScheme, .dark)
    }

    // MARK: - Bottom CLI handoff strip (`ax dev attach`)

    private var cliShortcutFooter: some View {
        let shortcut = DevTerminalBridge.cliShortcutCommand(for: sessionId)
        return HStack(spacing: 6) {
            Image(systemName: "chevron.right.square").font(.caption).foregroundStyle(.secondary)
            Text(shortcut)
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(.secondary)
                .lineLimit(1).truncationMode(.middle)
                .textSelection(.enabled)
                .help(shortcut)
            Spacer(minLength: 4)
            Button {
                Clipboard.copy(shortcut)
                store.toast = "터미널 명령을 복사했어요."
            } label: {
                Label("복사", systemImage: "doc.on.doc").font(.caption2)
            }
            .buttonStyle(.glass).controlSize(.mini)
        }
        .padding(.horizontal, 10).padding(.vertical, 6)
        .help(shortcut)
    }

    private func quoteClipboardOrTerminalContextToChat() {
        #if os(macOS)
        let pasted = NSPasteboard.general.string(forType: .string)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        #else
        let pasted = UIPasteboard.general.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        #endif
        let cwd = session?.attach?.cwd ?? session?.repoPath ?? ""
        let snippet: String
        if !pasted.isEmpty {
            let fence = DevDesignModeFormatter.codeFence(for: pasted)
            snippet = "[터미널 발췌\(cwd.isEmpty ? "" : " · \((cwd as NSString).lastPathComponent)")]\n\(fence)\n\(String(pasted.prefix(1500)))\n\(fence)"
        } else {
            snippet = "[터미널 · \(cwd.isEmpty ? sessionId : cwd)] "
        }
        dev.injectIntoComposer(sessionId, text: snippet)
        onQuoteToChat?()
        store.toast = pasted.isEmpty ? "터미널 경로를 채팅 입력창에 넣었어요." : "복사한 터미널 출력을 채팅 입력창에 넣었어요."
    }

    /// Opens a working-folder shell the first time the terminal tab is shown (an existing terminal is reused as is).
    private func ensureTerminal() {
        guard pty == nil, session != nil, store.client != nil else { return }
        launch(.shell, forceNew: false)
    }

    /// Opens (or replaces, with `forceNew`) this session's terminal over the paired server — local daemon or Cloud Relay.
    private func launch(_ ptyMode: RelayPTYMode, forceNew: Bool) {
        mode = .pty
        guard let client = store.client else {
            store.toast = "서버에 연결되어 있지 않아요."
            return
        }
        guard let s = session else { return }
        let rawCwd = (s.attach?.cwd ?? s.repoPath).trimmingCharacters(in: .whitespacesAndNewlines)
        let cwd = rawCwd.isEmpty ? nil : DevTerminalBridge.stripControlChars(rawCwd)
        let resumeCommand = ptyMode == .resume ? DevTerminalBridge.attachShellCommand(for: s, mode: .resumeCLI) : nil
        if ptyMode == .resume {
            #if os(iOS)
            store.toast = "CLI 대화를 열었어요 · 앱이 백그라운드로 가면 연결이 끊겨요."
            #else
            store.toast = "터미널에서 CLI 대화를 열었어요. 대화 충돌을 막으려면 터미널 작업 중 채팅 전송을 피해 주세요."
            #endif
        }
        ptyStore.connect(sessionId: sessionId, client: client, mode: ptyMode, cwd: cwd, resumeCommand: resumeCommand, forceNew: forceNew)
    }
}

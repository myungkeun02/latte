import SwiftUI
import StudioCore

/// Unified 4-tab inspector & split-pane taxonomy (replaces the old 7-tab duplication).
enum DevPanelTab: String, CaseIterable, Identifiable {
    case diff, preview, terminal, context
    var id: String { rawValue }
    var title: String {
        switch self {
        case .diff: "변경 · Git"
        case .preview: "미리보기"
        case .terminal: "터미널"
        case .context: "컨텍스트"
        }
    }
    var symbol: String {
        switch self {
        case .diff: "plusminus"
        case .preview: "globe"
        case .terminal: "terminal"
        case .context: "square.stack.3d.up"
        }
    }

    /// Maps a persisted `DevPaneKind` (StudioCore) to its unified 4-tab bucket.
    static func from(paneKind: DevPaneKind) -> DevPanelTab? {
        switch paneKind {
        case .chat: nil
        case .diff: .diff
        case .preview, .simulator: .preview
        case .terminal: .terminal
        case .pr, .issues, .sessions: .context
        }
    }

    /// Canonical `DevPaneKind` stored in `DevWorkspaceLayoutStore` for each unified tab.
    var primaryPaneKind: DevPaneKind {
        switch self {
        case .diff: .diff
        case .preview: .preview
        case .terminal: .terminal
        case .context: .pr
        }
    }

    /// All legacy `DevPaneKind` values that collapse into this unified tab.
    var matchingPaneKinds: [DevPaneKind] {
        switch self {
        case .diff: [.diff]
        case .preview: [.preview, .simulator]
        case .terminal: [.terminal]
        case .context: [.pr, .issues, .sessions]
        }
    }
}

enum DevPreviewSubTab: String, CaseIterable, Identifiable {
    case web, simulator
    var id: String { rawValue }
    var title: String { self == .web ? "웹 브라우저" : "iOS 시뮬레이터" }
    var symbol: String { self == .web ? "globe" : "iphone" }
}

enum DevContextSubTab: String, CaseIterable, Identifiable {
    case pr, issues, sessions
    var id: String { rawValue }
    var title: String {
        switch self {
        case .pr: "PR"
        case .issues: "이슈"
        case .sessions: "세션"
        }
    }
}

/// Unified Preview pane: segmented switch between Web Browser Preview and iOS Simulator Mirror.
struct DevUnifiedPreviewPane: View {
    var sessionId: String
    var initialSubTab: DevPreviewSubTab = .web
    var browserController: DevBrowserController? = nil
    var previewURL: String? = nil
    var previewHost: String? = nil
    var onTargetChange: ((_ urlText: String, _ host: String?) -> Void)? = nil
    var onOpenChatPane: (() -> Void)? = nil

    @State private var subTab: DevPreviewSubTab

    init(
        sessionId: String,
        initialSubTab: DevPreviewSubTab = .web,
        browserController: DevBrowserController? = nil,
        previewURL: String? = nil,
        previewHost: String? = nil,
        onTargetChange: ((_ urlText: String, _ host: String?) -> Void)? = nil,
        onOpenChatPane: (() -> Void)? = nil
    ) {
        self.sessionId = sessionId
        self.initialSubTab = initialSubTab
        self.browserController = browserController
        self.previewURL = previewURL
        self.previewHost = previewHost
        self.onTargetChange = onTargetChange
        self.onOpenChatPane = onOpenChatPane
        _subTab = State(initialValue: initialSubTab)
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Picker("미리보기 모드", selection: $subTab) {
                    ForEach(DevPreviewSubTab.allCases) { m in
                        Label(m.title, systemImage: m.symbol).tag(m)
                    }
                }
                .labelsHidden()
                .pickerStyle(.segmented)
                .frame(maxWidth: 260)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 10).padding(.vertical, 6)
            .background(Color.primary.opacity(0.02))
            Divider()
            switch subTab {
            case .web:
                DevBrowserPreviewView(
                    sessionId: sessionId,
                    initialURLText: previewURL,
                    initialHost: previewHost,
                    externalController: browserController,
                    onTargetChange: onTargetChange,
                    onOpenChatPane: onOpenChatPane,
                    onSwitchToSimulator: { withAnimation(.snappy) { subTab = .simulator } }
                )
                .id(sessionId)
            case .simulator:
                DevSimulatorPaneView(sessionId: sessionId, onAttachToChat: onOpenChatPane)
                    .id(sessionId)
            }
        }
        .onChange(of: initialSubTab) { _, next in subTab = next }
        .onChange(of: browserController?.requestedTargetNonce ?? 0) { _, _ in
            if browserController?.requestedTarget != nil && subTab != .web {
                subTab = .web
            }
        }
    }
}

/// Unified Context pane: segmented switch between PR details, Issues, and Subsessions/Usage.
struct DevContextPane: View {
    var sessionId: String
    var initialSubTab: DevContextSubTab = .pr
    var onOpenChangesTab: () -> Void = {}

    @State private var subTab: DevContextSubTab

    init(sessionId: String, initialSubTab: DevContextSubTab = .pr, onOpenChangesTab: @escaping () -> Void = {}) {
        self.sessionId = sessionId
        self.initialSubTab = initialSubTab
        self.onOpenChangesTab = onOpenChangesTab
        _subTab = State(initialValue: initialSubTab)
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Picker("컨텍스트 섹션", selection: $subTab) {
                    ForEach(DevContextSubTab.allCases) { s in Text(s.title).tag(s) }
                }
                .labelsHidden()
                .pickerStyle(.segmented)
                .frame(maxWidth: 240)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 10).padding(.vertical, 6)
            .background(Color.primary.opacity(0.02))
            Divider()
            switch subTab {
            case .pr: PRPanel(sessionId: sessionId, onOpenChangesTab: onOpenChangesTab)
            case .issues: IssuesPanel(sessionId: sessionId)
            case .sessions: SessionsPanel(sessionId: sessionId)
            }
        }
        .onChange(of: initialSubTab) { _, next in subTab = next }
    }
}

struct DevPanel: View {
    var sessionId: String
    @Binding var tab: DevPanelTab
    var previewSubTab: DevPreviewSubTab = .web
    var contextSubTab: DevContextSubTab = .pr
    var browserController: DevBrowserController? = nil
    var previewURL: String? = nil
    var previewHost: String? = nil
    var initialTerminalMode: String? = nil
    var onPreviewTargetChange: ((_ urlText: String, _ host: String?) -> Void)? = nil
    var onTerminalModeChange: ((String) -> Void)? = nil
    var onClosePanel: (() -> Void)? = nil

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 4) {
                ForEach(DevPanelTab.allCases) { t in
                    let selected = tab == t
                    Button { withAnimation(.snappy) { tab = t } } label: {
                        HStack(spacing: 4) {
                            Image(systemName: t.symbol).font(.caption2.weight(.semibold))
                            Text(t.title).font(.caption.weight(selected ? .semibold : .medium)).lineLimit(1)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.horizontal, 8).padding(.vertical, 6)
                        .foregroundStyle(selected ? AnyShapeStyle(Color.accentColor) : AnyShapeStyle(.secondary))
                        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(selected ? Color.accentColor.opacity(0.14) : .clear))
                        .contentShape(.rect(cornerRadius: 8, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .help(t.title)
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
            }
            .padding(.horizontal, 10).padding(.vertical, 8)
            .background(.background)
            Divider()
            switch tab {
            case .diff:
                ChangesPanel(sessionId: sessionId, onOpenPRTab: { tab = .context })
            case .preview:
                DevUnifiedPreviewPane(
                    sessionId: sessionId,
                    initialSubTab: previewSubTab,
                    browserController: browserController,
                    previewURL: previewURL,
                    previewHost: previewHost,
                    onTargetChange: onPreviewTargetChange,
                    onOpenChatPane: onClosePanel
                )
            case .terminal:
                DevTerminalPaneView(
                    sessionId: sessionId,
                    initialMode: initialTerminalMode,
                    onModeChange: onTerminalModeChange,
                    onQuoteToChat: onClosePanel
                )
                .id(sessionId)
            case .context:
                DevContextPane(sessionId: sessionId, initialSubTab: contextSubTab, onOpenChangesTab: { tab = .diff })
            }
        }
        .background(.background)
    }
}

struct ChangesPanel: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(\.openFile) private var openFile
    var sessionId: String
    var onOpenPRTab: () -> Void = {}
    @State private var expandedFiles: Set<String> = []
    @State private var fileFilter = ""
    @State private var loaded = false
    @State private var refreshing = false
    @State private var parsedFiles: [ParsedDiffFile] = []
    @State private var lastParsedPatch: String?
    @State private var visibleAnchors: Set<String> = []

    private var sessionRepoPath: String? {
        let p = dev.session(sessionId)?.repoPath ?? ""
        return p.isEmpty ? nil : p
    }

    var body: some View {
        let diff = dev.diffs[sessionId]
        let allFiles = diff?.files ?? []
        let trimmedFilter = fileFilter.trimmingCharacters(in: .whitespacesAndNewlines)
        let shownFiles = trimmedFilter.isEmpty ? allFiles : allFiles.filter { $0.path.localizedCaseInsensitiveContains(trimmedFilter) }
        let prBadge = dev.session(sessionId)?.pr ?? dev.prs[sessionId]?.first(where: { $0.state == "OPEN" }).map {
            DevPRBadge(number: $0.number, state: $0.state, checks: $0.checks?.state, url: $0.url)
        }

        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 8) {
                        if let pr = prBadge {
                            Button(action: onOpenPRTab) { PRBadge(pr: pr) }
                                .buttonStyle(.plain)
                                .help("컨텍스트 탭에서 PR 상세 보기")
                        }
                        if !allFiles.isEmpty {
                            Text("파일 \(allFiles.count)개").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                        }
                        Spacer(minLength: 4)
                        if !shownFiles.isEmpty {
                            let allOpen = shownFiles.allSatisfy { expandedFiles.contains($0.path) }
                            Button(allOpen ? "모두 접기" : "모두 펼치기") {
                                withAnimation(.snappy) {
                                    if allOpen { expandedFiles.removeAll() }
                                    else { expandedFiles = Set(shownFiles.map(\.path)) }
                                }
                            }
                            .font(.caption2.weight(.semibold)).buttonStyle(.glass).controlSize(.mini)
                        }
                        Button {
                            Task { await manualRefresh() }
                        } label: {
                            if refreshing { ProgressView().controlSize(.mini).frame(width: 14, height: 14) }
                            else { Image(systemName: "arrow.clockwise") }
                        }
                        .buttonStyle(.glass).controlSize(.mini)
                        .disabled(refreshing)
                        .accessibilityLabel("변경 내역 새로고침")
                        .help("변경 내역 새로고침")
                    }

                    GitLoopBar(sessionId: sessionId, git: diff?.git, files: allFiles, onOpenPRTab: onOpenPRTab)
                        .id(sessionId)

                    if let s = dev.session(sessionId)?.gitStatus, !s.isEmpty, diff == nil {
                        CodeBlock(language: "git status", code: s)
                    }
                    if !allFiles.isEmpty {
                        HStack(spacing: 6) {
                            Image(systemName: "magnifyingglass").font(.caption2).foregroundStyle(.secondary)
                            TextField("파일 경로 필터…", text: $fileFilter)
                                .textFieldStyle(.plain).font(.caption)
                            if !fileFilter.isEmpty {
                                Button { fileFilter = "" } label: {
                                    Image(systemName: "xmark.circle.fill").font(.caption2).foregroundStyle(.secondary)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("파일 필터 지우기")
                                .help("파일 필터 지우기")
                            }
                        }
                        .padding(.horizontal, 8).padding(.vertical, 5)
                        .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 8, style: .continuous))

                        if shownFiles.isEmpty {
                            Text("‘\(trimmedFilter)’와 일치하는 변경 파일이 없어요.").font(.caption).foregroundStyle(.secondary)
                        }
                        ForEach(shownFiles) { f in
                            let isExpanded = expandedFiles.contains(f.path)
                            let noteCount = dev.annotations(for: sessionId).filter { $0.filePath == f.path && !$0.resolved }.count
                            HStack(spacing: 6) {
                                Button {
                                    withAnimation(.snappy) {
                                        if isExpanded { expandedFiles.remove(f.path) } else { expandedFiles.insert(f.path) }
                                    }
                                } label: {
                                    HStack(spacing: 6) {
                                        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                                            .font(.system(size: 9, weight: .semibold)).foregroundStyle(.tertiary)
                                        Text(f.status ?? "M").font(.caption.monospaced().bold()).foregroundStyle(color(f.status)).frame(width: 14)
                                        Text(f.path).font(.caption.monospaced()).lineLimit(1).truncationMode(.head)
                                        Spacer(minLength: 4)
                                        if noteCount > 0 { Pill(text: "메모 \(noteCount)", tint: .indigo) }
                                        if let a = f.additions { Text("+\(a)").font(.caption2.monospaced()).foregroundStyle(.green) }
                                        if let d = f.deletions { Text("-\(d)").font(.caption2.monospaced()).foregroundStyle(.red) }
                                    }
                                    .contentShape(.rect)
                                }
                                .buttonStyle(.plain)

                                Button { openFullFile(f.path) } label: {
                                    Image(systemName: "doc.text.magnifyingglass")
                                        .font(.caption2).foregroundStyle(.secondary)
                                        .frame(width: 22, height: 22).contentShape(.rect)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("\(f.path) 전체 파일 보기")
                                .help("전체 파일 보기")
                            }
                            .padding(.vertical, 2)

                            if isExpanded {
                                if let matched = parsedFile(for: f.path) {
                                    AnnotatablePatchView(sessionId: sessionId, parsedFile: matched)
                                } else {
                                    Text(diff?.truncated == true ? "변경이 많아 이 파일의 diff는 생략됐어요." : "이 파일의 텍스트 diff가 없어요 (바이너리 또는 새 빈 파일).")
                                        .font(.caption2).foregroundStyle(.secondary)
                                }
                            }
                        }
                        if diff?.truncated == true { Text("변경이 많아 일부만 보여요").font(.caption).foregroundStyle(.secondary) }
                    } else if !parsedFiles.isEmpty {
                        ForEach(parsedFiles) { pf in
                            VStack(alignment: .leading, spacing: 4) {
                                Text(pf.displayPath).font(.caption.monospaced().weight(.semibold))
                                AnnotatablePatchView(sessionId: sessionId, parsedFile: pf)
                            }
                        }
                    } else if let patch = diff?.patch, !patch.isEmpty {
                        PatchView(patch: patch)
                    } else if diff != nil {
                        EmptyState(title: "바뀐 파일이 없어요", symbol: "checkmark.circle")
                    } else if loaded {
                        VStack(spacing: 10) {
                            EmptyState(title: "변경 내역을 불러오지 못했어요", symbol: "exclamationmark.triangle")
                            Button("다시 시도") { Task { await manualRefresh() } }.buttonStyle(.glass)
                        }
                    } else {
                        ProgressView().frame(maxWidth: .infinity)
                    }
                }
                .padding(12)
            }
            DiffAnnotationBatchBar(sessionId: sessionId, visibleAnchors: visibleAnchors, diffLoaded: diff != nil)
                .id(sessionId)
                .padding(.horizontal, 12)
                .padding(.bottom, 10)
        }
        .task(id: sessionId) {
            loaded = dev.diffs[sessionId] != nil
            reparseIfNeeded(dev.diffs[sessionId]?.patch)
            if expandedFiles.isEmpty, let first = dev.diffs[sessionId]?.files?.first?.path { expandedFiles.insert(first) }
            await dev.loadDiff(sessionId)
            reparseIfNeeded(dev.diffs[sessionId]?.patch)
            if expandedFiles.isEmpty, let first = dev.diffs[sessionId]?.files?.first?.path { expandedFiles.insert(first) }
            if !Task.isCancelled { loaded = true }
        }
        .onChange(of: dev.diffs[sessionId]?.patch) { _, newPatch in reparseIfNeeded(newPatch) }
        .refreshable { await manualRefresh() }
    }

    private func manualRefresh() async {
        refreshing = true
        defer { refreshing = false }
        await dev.loadDiff(sessionId)
        reparseIfNeeded(dev.diffs[sessionId]?.patch)
        loaded = true
    }

    private func openFullFile(_ path: String) {
        guard let resolved = MarkdownView.resolveWorkspacePath(path, baseDirectory: sessionRepoPath) else {
            store.toast = "파일 경로를 열 수 없어요."
            return
        }
        #if os(macOS)
        if FileManager.default.fileExists(atPath: resolved) {
            openFile(.single(.localFile(url: URL(fileURLWithPath: resolved).standardizedFileURL)))
            return
        }
        #endif
        if store.client != nil, let remote = MarkdownView.remoteReadDescriptor(forPath: resolved) {
            openFile(.single(remote))
        } else {
            store.toast = "전체 파일을 불러올 수 없어요."
        }
    }

    private func parsedFile(for path: String) -> ParsedDiffFile? {
        parsedFiles.first { $0.displayPath == path || $0.newPath == path || $0.oldPath == path }
    }

    private func reparseIfNeeded(_ patch: String?) {
        let normalized = patch ?? ""
        guard lastParsedPatch != normalized else { return }
        lastParsedPatch = normalized
        let files = UnifiedDiffParser.parse(normalized)
        parsedFiles = files
        var anchors = Set<String>()
        for f in files {
            for h in f.hunks {
                for l in h.lines {
                    if let n = l.displayLineNumber { anchors.insert("\(f.displayPath)|\(l.side.rawValue)|\(n)") }
                }
            }
        }
        visibleAnchors = anchors
    }

    func color(_ s: String?) -> Color {
        switch s { case "A", "?": .green; case "D": .red; case "R": .purple; default: .orange }
    }
}

struct PatchView: View {
    var patch: String
    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(patch.split(separator: "\n", omittingEmptySubsequences: false).prefix(1500).enumerated()), id: \.offset) { _, line in
                    Text(String(line).isEmpty ? " " : String(line))
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(line.hasPrefix("+") ? Color.green : line.hasPrefix("-") ? .red : line.hasPrefix("@@") ? .purple : .primary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(line.hasPrefix("+") && !line.hasPrefix("+++") ? Color.green.opacity(0.08) : line.hasPrefix("-") && !line.hasPrefix("---") ? Color.red.opacity(0.08) : .clear)
                }
            }
            .padding(8)
            .textSelection(.enabled)
        }
        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.primary.opacity(0.04)))
    }
}

struct PRPanel: View {
    @Environment(DevStore.self) private var dev
    @Environment(\.openURL) private var openURL
    var sessionId: String
    @State private var loaded = false
    @State private var refreshing = false
    @State private var latteQuestion: LatteQuestion?
    var onOpenChangesTab: () -> Void = {}

    var body: some View {
        let prs = dev.prs[sessionId] ?? []
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                prSummaryHeader(prs)
                if dev.prs[sessionId] == nil && !loaded {
                    ProgressView().frame(maxWidth: .infinity).padding(.top, 24)
                } else if dev.prs[sessionId] == nil && loaded {
                    VStack(spacing: 10) {
                        EmptyState(title: "PR을 불러오지 못했어요", symbol: "exclamationmark.triangle")
                        Button("다시 시도") { Task { await manualRefresh() } }.buttonStyle(.glass)
                    }
                } else if prs.isEmpty {
                    VStack(spacing: 10) {
                        EmptyState(title: "열린 PR이 없어요", symbol: "arrow.triangle.pull", detail: "이 세션 브랜치를 커밋·푸시한 뒤 여기서 바로 PR과 CI 상태를 확인할 수 있어요.")
                        Button("변경 · Git 탭에서 커밋 · PR 만들기", systemImage: "plusminus") { onOpenChangesTab() }
                            .buttonStyle(.glass).controlSize(.small)
                    }
                }
                ForEach(prs) { pr in
                    PRCard(pr: pr, sessionId: sessionId, onAskLatte: { ask(about: $0, all: prs) })
                }
            }
            .padding(12)
        }
        .task(id: sessionId) {
            loaded = dev.prs[sessionId] != nil
            while !Task.isCancelled {
                await dev.loadPRs(session: sessionId)
                if !Task.isCancelled { loaded = true }
                try? await Task.sleep(for: .seconds(60))
            }
        }
        .refreshable { await manualRefresh() }
        .latteAsk($latteQuestion)
    }

    private func manualRefresh() async {
        refreshing = true
        defer { refreshing = false }
        await dev.loadPRs(session: sessionId)
        loaded = true
    }

    private func prSummaryHeader(_ prs: [DevPR]) -> some View {
        let open = prs.filter { $0.state == "OPEN" }
        let failing = open.filter { $0.checks?.state == "failure" }.count
        return HStack(spacing: 6) {
            if !prs.isEmpty {
                Pill(text: "열림 \(open.count)", symbol: "arrow.triangle.pull", tint: .green)
                if failing > 0 { Pill(text: "CI 실패 \(failing)", symbol: "xmark.circle.fill", tint: .red) }
            }
            Spacer(minLength: 4)
            if !prs.isEmpty {
                Button { Haptics.tap(); ask(about: nil, all: prs) } label: {
                    Label("라떼에게 묻기", systemImage: "sparkles").font(.caption.weight(.semibold))
                }
                .buttonStyle(.glass).controlSize(.small)
                .help("열린 PR과 체크 현황을 라떼에게 물어봐요")
            }
            Button { Task { await manualRefresh() } } label: {
                if refreshing { ProgressView().controlSize(.mini).frame(width: 14, height: 14) }
                else { Image(systemName: "arrow.clockwise") }
            }
            .buttonStyle(.glass).controlSize(.mini).disabled(refreshing)
            .accessibilityLabel("PR 목록 새로고침")
            .help("PR 목록 새로고침")
        }
    }

    private func ask(about selected: DevPR?, all prs: [DevPR]) {
        let text = selected.map { "PR #\($0.number) 상태를 요약하고, 머지 전에 해결해야 할 체크·리뷰·충돌이 있으면 우선순위대로 알려 줘." }
            ?? "이 세션의 열린 PR과 CI 체크 현황을 요약하고, 실패한 체크가 있으면 원인과 다음 할 일을 알려 줘."
        latteQuestion = LatteQuestion(
            text: text,
            context: Self.latteContext(session: dev.session(sessionId), prs: prs, selected: selected),
            title: selected.map { "PR #\($0.number)" } ?? "PR 현황"
        )
    }

    static func latteContext(session: DevSession?, prs: [DevPR], selected: DevPR?) -> String {
        var lines = ["화면: 개발 세션 PR 패널"]
        if let s = session {
            lines.append("세션: \(s.title) (id \(s.id))")
            if !s.repoName.isEmpty { lines.append("저장소: \(s.repoName)") }
        }
        func describe(_ pr: DevPR) -> String {
            var parts = ["#\(pr.number) \(pr.title)", "상태 \(pr.state)"]
            if let h = pr.headRefName { parts.append("\(h) → \(pr.baseRefName ?? "?")") }
            if let c = pr.checks { parts.append("체크 \(c.state) (통과 \(c.passed ?? 0) · 실패 \(c.failed ?? 0) · 진행 \(c.pending ?? 0))") }
            if let r = pr.reviewDecision, !r.isEmpty { parts.append("리뷰 \(r)") }
            if pr.mergeable == "CONFLICTING" { parts.append("충돌 있음") }
            if pr.isDraft == true { parts.append("초안") }
            return parts.joined(separator: " · ")
        }
        lines.append("PR \(prs.count)개:")
        for pr in prs.prefix(15) { lines.append("- \(describe(pr))") }
        if let pr = selected {
            lines.append("선택한 PR: \(describe(pr))")
            let failed = (pr.checks?.items ?? []).filter { $0.state == "failure" }.map(\.name)
            if !failed.isEmpty { lines.append("실패한 체크: \(failed.joined(separator: ", "))") }
        }
        return lines.joined(separator: "\n")
    }
}

struct PRCard: View {
    @Environment(DevStore.self) private var dev
    @Environment(\.openURL) private var openURL
    var pr: DevPR
    var sessionId: String? = nil
    var onAskLatte: ((DevPR) -> Void)? = nil
    @State private var fixingChecks = false
    @State private var fixSent = false
    @State private var fixError: String?
    private var checksSignature: String {
        guard let c = pr.checks else { return "" }
        let items = (c.items ?? []).map { "\($0.name):\($0.state)" }.joined(separator: ",")
        return "\(c.state)|\(c.failed ?? 0)|\(c.passed ?? 0)|\(items)"
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top) {
                Image(systemName: pr.state == "MERGED" ? "arrow.triangle.merge" : pr.state == "CLOSED" ? "xmark.circle" : "arrow.triangle.pull")
                    .foregroundStyle(pr.state == "MERGED" ? .purple : pr.state == "CLOSED" ? .secondary : .green)
                VStack(alignment: .leading, spacing: 2) {
                    Text(pr.title).font(.subheadline.weight(.semibold))
                    Text("#\(pr.number) · \(pr.headRefName ?? "") → \(pr.baseRefName ?? "")").font(.caption.monospaced()).foregroundStyle(.secondary)
                }
                Spacer()
                if pr.isDraft == true { Pill(text: "초안") }
            }
            TodoFlow(spacing: 6, lineSpacing: 4) {
                if pr.state == "MERGED" { Pill(text: "머지됨", symbol: "arrow.triangle.merge", tint: .purple) }
                else if pr.state == "CLOSED" { Pill(text: "닫힘", symbol: "xmark.circle", tint: .secondary) }
                if let c = pr.checks, ["success", "failure", "pending"].contains(c.state) || pr.state == "OPEN" {
                    Pill(text: checkLabel(c), symbol: c.state == "success" ? "checkmark.circle.fill" : c.state == "failure" ? "xmark.circle.fill" : c.state == "pending" ? "clock.fill" : "minus.circle",
                         tint: c.state == "success" ? .green : c.state == "failure" ? .red : c.state == "pending" ? .orange : .secondary)
                }
                if let r = pr.reviewDecision, !r.isEmpty {
                    Pill(text: r == "APPROVED" ? "승인됨" : r == "CHANGES_REQUESTED" ? "수정 요청" : "리뷰 대기", symbol: "person.crop.circle.badge.checkmark",
                         tint: r == "APPROVED" ? .green : r == "CHANGES_REQUESTED" ? .orange : .secondary)
                }
                if pr.mergeable == "CONFLICTING" { Pill(text: "충돌", symbol: "exclamationmark.triangle.fill", tint: .red) }
                if let a = pr.additions, let d = pr.deletions {
                    Text("+\(a) −\(d)").font(.caption2.monospaced()).foregroundStyle(.secondary).fixedSize()
                }
            }
            if let items = pr.checks?.items, !items.isEmpty {
                VStack(alignment: .leading, spacing: 3) {
                    ForEach(items.prefix(12), id: \.name) { i in
                        HStack(spacing: 6) {
                            Circle().fill(i.state == "success" ? Color.green : i.state == "failure" ? .red : .orange).frame(width: 6, height: 6)
                            if let u = DiffURLSafety.safeWebURL(i.url) {
                                Button { openURL(u) } label: { Text(i.name).font(.caption).lineLimit(1).underline(i.state == "failure") }
                                    .buttonStyle(.plain)
                            } else {
                                Text(i.name).font(.caption).lineLimit(1)
                            }
                        }
                    }
                }
            }
            if let fixError {
                Label(fixError, systemImage: "exclamationmark.triangle").font(.caption2).foregroundStyle(.orange)
            }
            TodoFlow(spacing: 6, lineSpacing: 6) {
                if let u = DiffURLSafety.safeWebURL(pr.url) {
                    Button("GitHub에서 열기", systemImage: "safari") { openURL(u) }.buttonStyle(.glass).controlSize(.small).fixedSize()
                }
                if let onAskLatte {
                    Button("라떼에게 묻기", systemImage: "sparkles") { onAskLatte(pr) }.buttonStyle(.glass).controlSize(.small).fixedSize()
                }
                if let sid = sessionId, pr.state == "OPEN", pr.checks?.state == "failure" {
                    Button(fixSent ? "수정 요청 보냄" : (fixingChecks ? "전송 중…" : "AI로 CI 고치기"), systemImage: "wand.and.stars") {
                        Task {
                            fixingChecks = true; fixError = nil
                            if await dev.gitFixChecks(sid, prNumber: pr.number) { Haptics.success(); fixSent = true }
                            else { fixError = dev.error ?? "CI 수정 요청을 보내지 못했어요." }
                            fixingChecks = false
                        }
                    }
                    .buttonStyle(.glassProminent).tint(.orange).controlSize(.small).fixedSize().disabled(fixingChecks || fixSent)
                }
            }
        }
        .padding(12)
        .card(cornerRadius: 16)
        .onChange(of: checksSignature) { _, _ in fixSent = false }
    }
    func checkLabel(_ c: DevPR.Checks) -> String {
        switch c.state {
        case "success": "체크 통과 \(c.passed ?? 0)"
        case "failure": "실패 \(c.failed ?? 0)"
        case "pending": "진행 중 \(c.pending ?? 0)"
        default: "체크 없음"
        }
    }
}

/// Parent/children of this session and messages to other sessions (on either Mac).
struct SessionsPanel: View {
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    var sessionId: String
    @State private var sending = false

    var body: some View {
        let s = dev.session(sessionId)
        let kids = dev.children(of: sessionId)
        List {
            if let u = dev.usageForSession(sessionId), u.tokens > 0 {
                Section("세션 토큰 사용량") {
                    LabeledContent("총 토큰", value: "\(UsageFormat.compactTokens(u.tokens)) tok")
                    if u.estKrw >= 10 { LabeledContent("API 환산", value: UsageFormat.krw(u.estKrw)) }
                    if u.cacheRead > 0 {
                        let hit = Int((u.cacheRead / max(u.inputTokens + u.cacheRead, 1) * 100).rounded())
                        LabeledContent("캐시 읽기", value: "\(UsageFormat.compactTokens(u.cacheRead)) tok (\(hit)%)")
                    }
                    if u.turns > 0 { LabeledContent("집계된 턴", value: "\(u.turns)턴") }
                }
            }
            let hasOrchSection = s != nil && (s?.orchestration != nil || !kids.isEmpty)
            if let s, hasOrchSection {
                Section("오케스트레이션 트리") {
                    DevOrchestrationCard(coordinator: s, summary: s.orchestration, workers: kids, insideCoordinator: true)
                        .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
                        .listRowBackground(Color.clear)
                        .selectionDisabled(true)
                }
            }
            if let p = s?.parentId {
                Section("상위 세션") {
                    Button { router.devSession = p } label: {
                        if let parent = dev.session(p) { DevSessionRow(session: parent, showRepo: true) } else { Label("상위 세션 열기", systemImage: "arrow.up.left") }
                    }
                    .buttonStyle(.plain)
                }
            }
            if !hasOrchSection {
                Section("하위 세션 \(kids.count)") {
                    ForEach(kids) { k in Button { router.devSession = k.id } label: { DevSessionRow(session: k, showRepo: false) }.buttonStyle(.plain) }
                }
            }
            let messages = (s?.turns ?? []).filter { $0.role == "message" }
            Section("받은 메시지 \(messages.count)") {
                ForEach(messages) { m in
                    VStack(alignment: .leading) {
                        Text(m.from?.title ?? "다른 세션").font(.caption.weight(.semibold))
                        Text(m.text).font(.caption).lineLimit(3)
                    }
                }
            }
            Section {
                Button("다른 세션에 메시지 보내기", systemImage: "paperplane") { sending = true }
            }
        }
        .sheet(isPresented: $sending) { if let s { MessageSheet(from: s) } }
    }
}

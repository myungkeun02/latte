import SwiftUI
import StudioCore

/// #8 Native GitHub Issues (+ optional Linear when token exists in secret store) drawer.
/// One tap creates a worktree session seeded with the issue (or jumps to its already-linked session).
/// Inspired by Orca's GitHub & Linear issue drawers (stablyai/orca, MIT: docs/site/content/docs/review/github.mdx, linear.mdx).
struct IssuesDrawerSheet: View {
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.dismiss) private var dismiss

    @State private var host = "server"
    @State private var selectedRepoPath = ""

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                repoPickerHeader
                Divider()
                if selectedRepoPath.isEmpty {
                    EmptyState(title: "레포를 골라 주세요", symbol: "folder", detail: "레포를 고르면 GitHub 이슈를 불러와 원클릭 작업 트리 세션을 시작할 수 있어요.")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    IssuesBrowserContent(host: host, repoPath: selectedRepoPath, sessionId: nil) { sid in
                        router.devSession = sid
                        dismiss()
                    }
                }
            }
            .navigationTitle("이슈")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("닫기") { dismiss() } }
            }
            .onAppear { syncHostAndRepo() }
            .onChange(of: dev.repos) { _, _ in syncHostAndRepo() }
            .onChange(of: host) { _, _ in
                if !reposForHost.contains(where: { $0.path == selectedRepoPath }) {
                    selectedRepoPath = reposForHost.first?.path ?? ""
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 640, idealWidth: 760, minHeight: 580, idealHeight: 700)
        #endif
    }

    private func syncHostAndRepo() {
        if let onlineHost = dev.hosts.first(where: \.online),
           !dev.hosts.contains(where: { $0.id == host }) {
            host = onlineHost.id
        }
        if reposForHost.contains(where: { $0.path == selectedRepoPath }) { return }
        if let firstOnHost = reposForHost.first {
            selectedRepoPath = firstOnHost.path
        } else if let anyRepo = dev.repos.first {
            // Keep host and repo synchronized so Picker selection always matches a valid tag.
            host = anyRepo.host ?? "server"
            selectedRepoPath = anyRepo.path
        } else {
            selectedRepoPath = ""
        }
    }

    private var reposForHost: [DevRepo] {
        dev.repos.filter { ($0.host ?? "server") == host }
    }

    private var repoPickerHeader: some View {
        HStack(spacing: 10) {
            if dev.hosts.count > 1 && dev.hosts.contains(where: { $0.id == host }) {
                Picker("맥", selection: $host) {
                    ForEach(dev.hosts) { h in Text(h.label).tag(h.id) }
                }
                .pickerStyle(.menu)
                .controlSize(.small)
            }
            if !reposForHost.isEmpty && reposForHost.contains(where: { $0.path == selectedRepoPath }) {
                Picker("레포", selection: $selectedRepoPath) {
                    ForEach(reposForHost) { r in
                        Text(r.name).tag(r.path)
                    }
                }
                .pickerStyle(.menu)
                .controlSize(.small)
            }
            Spacer()
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
    }
}

/// Embedded inside `DevPanel` (`.issues` tab) for the active session's repository.
struct IssuesPanel: View {
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    var sessionId: String

    var body: some View {
        let s = dev.session(sessionId)
        IssuesBrowserContent(
            host: s?.host ?? "server",
            repoPath: s?.repoPath ?? "",
            sessionId: sessionId
        ) { sid in
            router.devSession = sid
        }
    }
}

struct IssuesBrowserContent: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(\.openURL) private var openURL
    var host: String
    var repoPath: String
    var sessionId: String?
    var onOpenSession: (String) -> Void

    enum SourceFilter: String, CaseIterable, Identifiable {
        case all, github, linear
        var id: String { rawValue }
        var label: String {
            switch self { case .all: "전체"; case .github: "GitHub"; case .linear: "Linear" }
        }
    }

    @State private var sourceFilter: SourceFilter = .all
    @State private var issueState = "open"
    @State private var search = ""
    @State private var selectedModel = ""
    @State private var loadingCount = 0
    private var loading: Bool { loadingCount > 0 }
    @State private var startingIssueId: String?
    @State private var expandedIssueId: String?
    @State private var actionError: String?

    private var cacheKey: String {
        sessionId.map { "session:\($0)|\(issueState)" } ?? dev.issuesKey(host: host, repo: repoPath, state: issueState)
    }
    private var list: DevIssueList? { dev.issuesByKey[cacheKey] }
    private var loadError: String? { dev.issuesErrors[cacheKey] }

    private var filteredIssues: [DevIssue] {
        let rows = list?.issues ?? []
        let allowLinear = list?.linearEnabled == true
        return rows.filter { item in
            if allowLinear {
                if sourceFilter == .github && item.isLinear { return false }
                if sourceFilter == .linear && !item.isLinear { return false }
            }
            let q = search.trimmingCharacters(in: .whitespacesAndNewlines)
            if !q.isEmpty {
                let hay = "\(item.identifier) \(item.title) \(item.labels.map(\.name).joined(separator: " ")) \(item.author ?? "")"
                if !hay.localizedCaseInsensitiveContains(q) { return false }
            }
            return true
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            controlsBar
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    if let actionError {
                        HStack(spacing: 6) {
                            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                            Text(actionError).font(.caption)
                            Spacer()
                            Button("닫기") { self.actionError = nil }.buttonStyle(.glass).controlSize(.mini)
                        }
                        .padding(8)
                        .background(Color.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                    if let err = loadError, list != nil {
                        HStack(spacing: 6) {
                            Image(systemName: "wifi.exclamationmark").foregroundStyle(.orange)
                            Text(err).font(.caption)
                            Spacer()
                            Button("다시 시도") { Task { await reload() } }.buttonStyle(.glass).controlSize(.mini)
                        }
                        .padding(8)
                        .background(Color.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                    if let err = list?.githubError, !err.isEmpty {
                        Label(err, systemImage: "exclamationmark.triangle")
                            .font(.caption).foregroundStyle(.orange)
                    }
                    if let lerr = list?.linearError, !lerr.isEmpty {
                        Label(lerr, systemImage: "exclamationmark.triangle")
                            .font(.caption).foregroundStyle(.orange)
                    }
                    if loading && list == nil {
                        ProgressView("이슈를 불러오는 중…")
                            .frame(maxWidth: .infinity).padding(.top, 40)
                    } else if let err = loadError, list == nil {
                        ContentUnavailableView {
                            Label("이슈를 불러오지 못했어요", systemImage: "wifi.exclamationmark")
                        } description: {
                            Text(err)
                        } actions: {
                            Button("다시 시도") { Task { await reload() } }
                                .buttonStyle(.glassProminent)
                        }
                        .padding(.top, 20)
                    } else if filteredIssues.isEmpty {
                        EmptyState(
                            title: emptyTitle,
                            symbol: "tray",
                            detail: list?.linearEnabled == true
                                ? "GitHub과 Linear 이슈를 모두 확인했어요."
                                : "이 레포의 GitHub 이슈가 여기에 표시돼요."
                        )
                    } else {
                        ForEach(filteredIssues) { issue in
                            issueCard(issue)
                        }
                    }
                }
                .padding(12)
            }
            .refreshable { await reload() }
        }
        .task(id: cacheKey) {
            actionError = nil
            expandedIssueId = nil
            if selectedModel.isEmpty || !dev.models.contains(where: { $0.id == selectedModel }) {
                selectedModel = dev.models.first?.id ?? ""
            }
            await reload()
        }
        .onChange(of: dev.models) { _, models in
            if selectedModel.isEmpty || !models.contains(where: { $0.id == selectedModel }) {
                selectedModel = models.first?.id ?? ""
            }
        }
        .onChange(of: list?.linearEnabled) { _, enabled in
            if enabled != true { sourceFilter = .all }
        }
    }

    private var emptyTitle: String {
        if !search.trimmingCharacters(in: .whitespaces).isEmpty { return "찾는 이슈가 없어요" }
        switch issueState {
        case "closed": return "닫힌 이슈가 없어요"
        case "all": return "이슈가 없어요"
        default: return "열린 이슈가 없어요"
        }
    }

    private var controlsBar: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                HStack(spacing: 5) {
                    Image(systemName: "magnifyingglass").font(.caption2).foregroundStyle(.secondary)
                    TextField("이슈 번호, 제목, 라벨 검색", text: $search)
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
                        .help("검색어 지우기")
                    }
                }
                .padding(.horizontal, 8).padding(.vertical, 5)
                .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                Button {
                    Task { await reload() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .buttonStyle(.glass)
                .controlSize(.small)
                .disabled(loading)
                .accessibilityLabel("이슈 새로고침")
                .help("이슈 목록 새로고침")
            }
            // Only show Linear filter when a Linear token exists in the secret store.
            if list?.linearEnabled == true {
                Picker("", selection: $sourceFilter) {
                    ForEach(SourceFilter.allCases) { s in Text(s.label).tag(s) }
                }
                .pickerStyle(.segmented)
            }
            HStack(spacing: 8) {
                Picker("상태", selection: $issueState) {
                    Text("열림").tag("open")
                    Text("닫힘").tag("closed")
                    Text("전체").tag("all")
                }
                .pickerStyle(.menu)
                .controlSize(.small)
                .fixedSize(horizontal: true, vertical: false)
                Spacer()
                if !dev.models.isEmpty, dev.models.contains(where: { $0.id == selectedModel }) {
                    HStack(spacing: 4) {
                        Text("모델").font(.caption2).foregroundStyle(.secondary).lineLimit(1).fixedSize()
                        Picker("AI", selection: $selectedModel) {
                            ForEach(dev.models) { m in Text(m.chipLabel).lineLimit(1).tag(m.id) }
                        }
                        .labelsHidden()
                        .pickerStyle(.menu)
                        .controlSize(.small)
                        .lineLimit(1)
                    }
                }
            }
        }
        .padding(10)
    }

    private func issueCard(_ issue: DevIssue) -> some View {
        let expanded = expandedIssueId == issue.id
        let isStarting = startingIssueId == issue.id
        let hasLinked = issue.linkedSessionId?.isEmpty == false
        let upperState = issue.state.uppercased()
        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: issue.isLinear ? "circle.inset.filled" : "smallcircle.filled.circle")
                    .foregroundStyle(issue.isLinear ? Color.indigo : (upperState == "CLOSED" ? .purple : .green))
                    .padding(.top, 2)
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(issue.identifier).font(.caption.monospaced().weight(.bold)).foregroundStyle(.secondary)
                        Pill(text: issue.isLinear ? "Linear" : "GitHub", tint: issue.isLinear ? .indigo : .secondary)
                        if upperState != "OPEN" {
                            Pill(text: localizedState(issue.state), tint: .purple)
                        }
                        Spacer()
                        if let at = issue.updatedAt {
                            Text(at.shortLabel).font(.caption2).foregroundStyle(.tertiary)
                        }
                    }
                    Button {
                        withAnimation(.snappy) { expandedIssueId = expanded ? nil : issue.id }
                    } label: {
                        Text(issue.title)
                            .font(.subheadline.weight(.semibold))
                            .multilineTextAlignment(.leading)
                            .foregroundStyle(.primary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .buttonStyle(.plain)

                    if !issue.labels.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 4) {
                                ForEach(issue.labels.prefix(6), id: \.name) { l in
                                    Pill(text: l.name, tint: .blue)
                                }
                            }
                        }
                    }
                }
            }

            if expanded, let body = issue.body, !body.isEmpty {
                MarkdownView(text: body, compact: true, baseDirectory: repoPath.isEmpty ? nil : repoPath)
                    .font(.caption)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }

            VStack(alignment: .leading, spacing: 6) {
                TodoFlow(spacing: 6, lineSpacing: 6) {
                    if let sid = sessionId, !sid.isEmpty {
                        Button("현재 채팅에 담기", systemImage: "text.insert") {
                            injectIntoChat(issue, sessionId: sid)
                        }
                        .buttonStyle(.glass)
                        .controlSize(.small)
                        .fixedSize()
                        .help("이슈 내용을 현재 채팅 입력창에 넣어요")
                    }
                    if let linked = issue.linkedSessionId, !linked.isEmpty {
                        Button("연결된 세션 열기", systemImage: "arrow.right.circle.fill") {
                            onOpenSession(linked)
                        }
                        .buttonStyle(.glassProminent)
                        .controlSize(.small)
                        .fixedSize()
                    } else {
                        Button {
                            Task { await startWorktree(for: issue) }
                        } label: {
                            Label(isStarting ? "세션 생성 중…" : "작업 트리 세션 시작", systemImage: "arrow.triangle.branch")
                        }
                        .buttonStyle(.glassProminent)
                        .controlSize(.small)
                        .fixedSize()
                        .disabled(startingIssueId != nil || repoPath.isEmpty)
                    }
                    if let u = DiffURLSafety.safeWebURL(issue.url) {
                        Button("열기", systemImage: "safari") { openURL(u) }
                            .buttonStyle(.glass)
                            .controlSize(.small)
                            .fixedSize()
                    }
                }
                if let branch = issue.suggestedBranch, !branch.isEmpty {
                    Text(branch).font(.caption2.monospaced()).foregroundStyle(.tertiary).lineLimit(1).truncationMode(.middle)
                }
            }
        }
        .padding(12)
        .card(cornerRadius: 16, tint: hasLinked ? .purple : nil)
    }

    private func injectIntoChat(_ issue: DevIssue, sessionId sid: String) {
        var parts = ["[\(issue.identifier)] \(issue.title)"]
        if !issue.url.isEmpty { parts.append(issue.url) }
        if let body = issue.body?.trimmingCharacters(in: .whitespacesAndNewlines), !body.isEmpty {
            parts.append(String(body.prefix(1500)))
        }
        dev.injectIntoComposer(sid, text: parts.joined(separator: "\n"))
        Haptics.tap()
        store.toast = "이슈 \(issue.identifier)를 채팅 입력창에 넣었어요."
    }

    private func localizedState(_ raw: String) -> String {
        switch raw.uppercased() {
        case "CLOSED": "닫힘"
        case "OPEN": "열림"
        default: raw
        }
    }

    private func reload() async {
        loadingCount += 1
        defer { loadingCount = max(0, loadingCount - 1) }
        _ = await dev.loadIssues(host: sessionId == nil ? host : nil, repo: sessionId == nil ? repoPath : nil, sessionId: sessionId, state: issueState)
    }

    private func startWorktree(for issue: DevIssue) async {
        startingIssueId = issue.id
        actionError = nil
        defer { startingIssueId = nil }
        let targetRepo = sessionId.flatMap { dev.session($0)?.repoPath } ?? repoPath
        let targetHost = sessionId.flatMap { dev.session($0)?.host } ?? host
        let chosen = selectedModel.isEmpty ? [] : [selectedModel]
        if let sid = await dev.createFromIssue(host: targetHost, repoPath: targetRepo, issue: issue, models: chosen, worktree: true) {
            Haptics.success()
            onOpenSession(sid)
        } else {
            actionError = dev.error ?? "이슈로 작업 트리 세션을 시작하지 못했어요."
        }
    }
}

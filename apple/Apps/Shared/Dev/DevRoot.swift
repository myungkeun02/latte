import SwiftUI
import StudioCore

/// 개발: every Claude Code, Codex, Antigravity and studio session on both Macs, grouped by repository.
struct DevRoot: View {
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.isActiveTab) private var isActiveTab
    @Environment(\.desktopDetailWidth) private var envDetailWidth
    @Environment(\.isDesktopSplitShell) private var isDesktopSplitShell
    @State private var newSession = false
    @State private var newSessionProject: String?
    @State private var showPrune = false
    @State private var showIssues = false
    @State private var activeFanoutId: String?
    @State private var pendingFanoutId: String?
    @State private var detailWidth: CGFloat = 1000

    private var effectiveDetailWidth: CGFloat { envDetailWidth ?? detailWidth }
    private var useSplit: Bool {
        #if os(macOS)
        true
        #else
        sizeClass == .regular && DesktopLayoutMetrics.devUseSideBySide(detailWidth: effectiveDetailWidth, isMac: false)
        #endif
    }

    var body: some View {
        ZStack {
            if isDesktopSplitShell { desktopDetail }
            else if useSplit { split }
            else { stack }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { w in if envDetailWidth == nil, w > 0 { detailWidth = w } }
        .sheet(isPresented: $newSession, onDismiss: { if let p = pendingFanoutId { pendingFanoutId = nil; activeFanoutId = p } }) {
            NewSessionSheet(opened: { router.devSession = $0 }, openedFanout: { pendingFanoutId = $0 }, initialProjectId: newSessionProject)
        }
        .onChange(of: newSession) { _, open in if !open { newSessionProject = nil } }
        .sheet(isPresented: $showPrune) { WorktreePruneSheet() }
        .sheet(isPresented: $showIssues) { IssuesDrawerSheet() }
        .sheet(item: Binding(get: { activeFanoutId.map(RoomRef.init) }, set: { activeFanoutId = $0?.id })) { DevFanoutCompareView(fanoutId: $0.id) }
        .onChange(of: router.sheetDismissToken) { _, _ in newSession = false; showPrune = false; showIssues = false; activeFanoutId = nil; pendingFanoutId = nil }
        .onAppear { consumePendingNewSession() }
        .onChange(of: isActiveTab) { _, _ in consumePendingNewSession() }
        .onChange(of: router.pendingNewDevSession) { _, _ in consumePendingNewSession() }
        .onChange(of: router.refreshTrigger) { _, _ in guard isActiveTab, router.devSession == nil else { return }; Task { await dev.reload() } }
    }

    private func consumePendingNewSession() {
        guard isActiveTab, router.pendingNewDevSession else { return }
        router.pendingNewDevSession = false; newSession = true
    }

    var stack: some View {
        NavigationStack {
            DevListView(newSession: $newSession, showPrune: $showPrune, showIssues: $showIssues, activeFanoutId: $activeFanoutId, newSessionProject: $newSessionProject, embedded: false)
                .reservesTabBar()
                .navigationDestination(item: Binding(
                    get: { DevListSelectionGuard.validSessionId(router.devSession).map(RoomRef.init) },
                    set: { router.devSession = DevListSelectionGuard.sanitizeSelectionUpdate(candidate: $0?.id, current: router.devSession) }
                )) { ref in
                    DevSessionView(sessionId: ref.id, onOpenFanout: { activeFanoutId = $0 }).id(ref.id)
                }
        }
    }

    var desktopDetail: some View {
        NavigationStack {
            if let id = DevListSelectionGuard.validSessionId(router.devSession) { DevSessionView(sessionId: id, onOpenFanout: { activeFanoutId = $0 }, hasListColumn: false).id(id) }
            else { DevOverview(newSession: $newSession, showPrune: $showPrune, showIssues: $showIssues, activeFanoutId: $activeFanoutId, newSessionProject: $newSessionProject) }
        }.frame(minWidth: 0, maxWidth: .infinity)
    }

    var split: some View {
        HStack(spacing: 0) {
            #if os(macOS)
            DevListView(newSession: $newSession, showPrune: $showPrune, showIssues: $showIssues, activeFanoutId: $activeFanoutId, newSessionProject: $newSessionProject, embedded: true)
                .frame(width: DesktopLayoutMetrics.devListColumnWidth(detailWidth: effectiveDetailWidth, inspectorOpen: router.devInspectorOpen))
            #else
            DevListView(newSession: $newSession, showPrune: $showPrune, showIssues: $showIssues, activeFanoutId: $activeFanoutId, newSessionProject: $newSessionProject, embedded: false, inSplit: true)
                .frame(width: DesktopLayoutMetrics.devListColumnWidth(detailWidth: effectiveDetailWidth, inspectorOpen: router.devInspectorOpen))
            #endif
            Divider()
            NavigationStack {
                if let id = DevListSelectionGuard.validSessionId(router.devSession) { DevSessionView(sessionId: id, onOpenFanout: { activeFanoutId = $0 }, hasListColumn: true).id(id) }
                else { DevOverview(newSession: $newSession, showPrune: $showPrune, showIssues: $showIssues, activeFanoutId: $activeFanoutId, newSessionProject: $newSessionProject) }
            }.frame(minWidth: 0, maxWidth: .infinity)
        }.frame(minWidth: 0, maxWidth: .infinity)
    }
}

// MARK: - Frontier 2-Zone Focus Canvas (DevOverview) (#08)

struct DevOverview: View {
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.usageSceneId) private var usageSceneId
    @Binding var newSession: Bool; @Binding var showPrune: Bool; @Binding var showIssues: Bool
    @Binding var activeFanoutId: String?; @Binding var newSessionProject: String?

    @State private var showProvidersInfo = false
    @State private var quickPrompt = ""
    @State private var target: LaunchTarget?
    @State private var modelId: String?
    @State private var useWorktree = false
    @State private var launching = false
    @State private var launchError: String?
    @FocusState private var promptFocused: Bool

    enum LaunchTarget: Hashable { case project(String), repo(host: String, path: String) }
    private enum FocusItem: Identifiable {
        case ask(DevOwnerAsk), attention(DevAttentionItem), fanout(DevFanoutGroup), working(DevTree.Row)
        var id: String { switch self { case .ask(let a): "ask-\(a.id)"; case .attention(let i): "attn-\(i.id)"; case .fanout(let f): "fan-\(f.id)"; case .working(let r): "w-\(r.id)" } }
    }

    var body: some View {
        ScrollView {
            TimelineView(.periodic(from: .now, by: 30)) { ctx in
                let stats = dev.fleetStats(now: ctx.date)
                let openAsks = dev.effectiveOpenAsks
                let shownAskIds = Set(openAsks.map(\.id))
                let remainingAttn = dev.effectiveAttention.items.filter { !($0.kind == .ownerAsk && $0.refId.map(shownAskIds.contains) == true) }
                let activeFanouts = FanoutMergePolicy.visibleFanouts(dev.fanouts, maxSettled: 1)
                let workingTree = DevTree.workingTrees(in: dev.sessions.filter { !dev.org.isArchived($0.id) }, now: ctx.date)
                let focusItems: [FocusItem] = openAsks.map(FocusItem.ask) + remainingAttn.map(FocusItem.attention) + activeFanouts.map(FocusItem.fanout) + workingTree.rows(collapsed: workingTree.parentIds, now: ctx.date).map(FocusItem.working)

                VStack(alignment: .leading, spacing: 24) {
                    VStack(alignment: .leading, spacing: 14) {
                        headerRow
                        quickLaunchCard
                        statusStrip(stats: stats, working: workingTree.roots.count)
                    }
                    if !focusItems.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack(spacing: 8) {
                                Text("확인 필요 / 진행 중").font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
                                Pill(text: "\(focusItems.count)", tint: (!openAsks.isEmpty || !remainingAttn.isEmpty) ? .orange : .green)
                                Spacer(minLength: 4)
                                if focusItems.count > 4 || !openAsks.isEmpty || !remainingAttn.isEmpty {
                                    Button("모두 보기 →") { router.openInbox() }.font(.caption.weight(.semibold)).buttonStyle(.borderless)
                                }
                            }
                            VStack(spacing: 8) { ForEach(Array(focusItems.prefix(4))) { focusRow($0) } }
                        }
                    }
                }
                .padding(.horizontal, 28).padding(.top, focusItems.isEmpty ? 96 : 56).padding(.bottom, 32)
                .frame(maxWidth: 680, alignment: .leading).frame(maxWidth: .infinity, alignment: .top)
            }
        }
        .onAppear {
            #if os(macOS)
            if !newSession && !showPrune && !showIssues && activeFanoutId == nil { promptFocused = true }
            #endif
        }
        #if os(iOS)
        .navigationTitle("").navigationBarTitleDisplayMode(.inline)
        #else
        .navigationTitle("개발")
        #endif
    }

    private var headerRow: some View {
        let vendors = Vendor.activeHeaderVendors(from: dev.models)
        return HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text("무엇을 만들까요?").font(.title2.weight(.semibold))
            Spacer(minLength: 8)
            Button { showProvidersInfo.toggle() } label: {
                HStack(spacing: 5) {
                    ForEach(vendors, id: \.self) { AgentLogo(vendor: $0, size: 14).help($0.label) }
                    Text("\(vendors.count)개 AI").font(.caption.weight(.medium)).foregroundStyle(.secondary)
                }.padding(.horizontal, 8).padding(.vertical, 4).background(Color.primary.opacity(0.05), in: .capsule)
            }
            .buttonStyle(.plain).accessibilityLabel("사용 가능한 AI: \(vendors.map(\.label).joined(separator: ", "))")
            .popover(isPresented: $showProvidersInfo) {
                VStack(alignment: .leading, spacing: 10) {
                    Text("사용 가능한 AI").font(.headline)
                    ForEach(vendors, id: \.self) { v in
                        let cnt = dev.models.filter { ($0.vendor == .gemini ? .agy : $0.vendor) == v }.count
                        HStack(spacing: 8) { AgentLogo(vendor: v, size: 16); Text(v.label).font(.subheadline); Spacer(minLength: 12); Text(cnt > 0 ? "\(cnt)개 모델" : "연결됨").font(.caption).foregroundStyle(.secondary) }
                    }
                }.padding(14).presentationCompactAdaptation(.popover)
            }
        }
    }

    private var quickLaunchCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            TextField("새 기능 구현, 버그 수정, 리팩토링을 지시해 보세요…", text: $quickPrompt, axis: .vertical)
                .textFieldStyle(.plain).font(.body).lineLimit(3...10).focused($promptFocused)
                #if os(macOS)
                .composerReturnKey(isFocused: promptFocused, send: submitQuickStart)
                #endif
            Divider().opacity(0.35)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { targetMenu; modelMenu; worktreePill; Spacer(minLength: 8); detailButton; startButton }
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 8) { targetMenu; modelMenu; worktreePill }
                    HStack(spacing: 8) { Spacer(minLength: 0); detailButton; startButton }
                }
            }
            if let launchError {
                HStack(spacing: 8) {
                    Label(launchError, systemImage: "exclamationmark.triangle.fill").font(.caption).foregroundStyle(.orange).frame(maxWidth: .infinity, alignment: .leading)
                    Button { withAnimation(.snappy) { self.launchError = nil } } label: { Image(systemName: "xmark").font(.caption2.weight(.bold)).foregroundStyle(.secondary).frame(width: 20, height: 20).contentShape(.rect) }
                        .buttonStyle(.plain).accessibilityLabel("오류 닫기").help("오류 닫기")
                }
            }
        }
        .padding(16)
        .background(.background.secondary, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(promptFocused ? Color.accentColor.opacity(0.5) : Color.primary.opacity(0.09), lineWidth: 1).allowsHitTesting(false))
        .animation(.snappy(duration: 0.18), value: promptFocused)
        .onChange(of: quickPrompt) { _, _ in if launchError != nil { launchError = nil } }
        .onChange(of: target) { _, _ in if launchError != nil { launchError = nil } }
    }

    @ViewBuilder private func focusRow(_ item: FocusItem) -> some View {
        switch item {
        case .ask(let ask): OwnerAskCard(ask: ask, sessionId: DevListSelectionGuard.resolveSessionId(for: ask) ?? "", compact: true, showOpenSession: true)
        case .attention(let attn): DevAttentionRow(item: attn).padding(12).card(cornerRadius: 12, tint: attn.urgent ? .orange : nil)
        case .fanout(let g):
            Button { activeFanoutId = g.id } label: {
                HStack(spacing: 10) {
                    Image(systemName: "rectangle.split.2x1.fill").foregroundStyle(.indigo)
                    VStack(alignment: .leading, spacing: 2) { Text(g.title).font(.subheadline.weight(.semibold)).lineLimit(1); Text("\(g.variants.count)개 에이전트 · \(g.statusLabel)").font(.caption).foregroundStyle(.secondary) }
                    Spacer(); Pill(text: "나란히 비교", tint: .indigo)
                }.padding(12).contentShape(.rect).card(cornerRadius: 12, tint: .indigo)
            }.buttonStyle(.plain).desktopHoverLift(cornerRadius: 12)
        case .working(let r):
            Button { router.devSession = r.id } label: {
                DevSessionRow(session: r.session, showRepo: true, pinned: dev.org.isPinned(r.id), treeWorking: r.isEffectivelyWorking, treePill: DevTreeRowView.pill(for: r), treeWorkingCount: r.workingBelowCount)
                    .padding(.horizontal, 12).padding(.vertical, 6).contentShape(.rect).card(cornerRadius: 12)
            }.buttonStyle(.plain).desktopHoverLift(cornerRadius: 12)
        }
    }

    private var targetMenu: some View {
        let t = resolvedTarget; let isProject: Bool = { if case .project(_)? = t { return true } else { return false } }()
        return Menu {
            Picker("프로젝트 · 레포", selection: Binding<LaunchTarget?>(get: { resolvedTarget }, set: { pick($0) })) {
                if !dev.projects.isEmpty { Section("프로젝트") { ForEach(dev.projects) { Label($0.name, systemImage: "square.stack.3d.up").tag(Optional(LaunchTarget.project($0.id))) } } }
                if !dev.repos.isEmpty { Section("레포") { ForEach(Array(dev.repos.enumerated()), id: \.offset) { _, r in Label(repoLabel(r), systemImage: "folder").tag(Optional(LaunchTarget.repo(host: r.host ?? "server", path: r.path))) } } }
            }.pickerStyle(.inline)
        } label: { pillLabel { Image(systemName: isProject ? "square.stack.3d.up" : "folder").foregroundStyle(.secondary); Text(t.map(shortTargetName) ?? "레포 없음").lineLimit(1) } }
        .menuStyle(.button).buttonStyle(.plain)
        #if os(macOS)
        .menuIndicator(.hidden)
        #endif
        .fixedSize().disabled(dev.projects.isEmpty && dev.repos.isEmpty)
        .help(t.map(targetName) ?? "시작할 프로젝트 또는 레포를 선택하세요").accessibilityLabel("시작할 프로젝트 또는 레포")
    }

    private var modelMenu: some View {
        let m = resolvedModelId.flatMap { dev.model($0) }
        return Menu {
            Picker("모델", selection: Binding<String>(get: { resolvedModelId ?? "" }, set: { modelId = $0 })) { ForEach(dev.models) { Text($0.label).tag($0.id) } }.pickerStyle(.inline)
        } label: { pillLabel { if let m { AgentLogo(vendor: m.vendor, size: 14) }; Text(m?.chipLabel ?? "모델 없음").lineLimit(1) } }
        .menuStyle(.button).buttonStyle(.plain)
        #if os(macOS)
        .menuIndicator(.hidden)
        #endif
        .fixedSize().disabled(dev.models.isEmpty).help(m?.label ?? "함께 일할 AI를 선택하세요").accessibilityLabel("함께 일할 AI")
    }

    private var worktreePill: some View {
        Button { withAnimation(.snappy) { useWorktree.toggle() } } label: {
            HStack(spacing: 5) { Image(systemName: "arrow.triangle.branch"); Text("워크트리") }
                .font(.caption.weight(.semibold)).foregroundStyle(useWorktree ? AnyShapeStyle(Color.accentColor) : AnyShapeStyle(.secondary))
                .padding(.horizontal, 10).padding(.vertical, 6).background(Capsule().fill(useWorktree ? Color.accentColor.opacity(0.16) : Color.primary.opacity(0.06))).contentShape(.capsule)
        }.buttonStyle(.plain).fixedSize().accessibilityValue(useWorktree ? "켜짐" : "꺼짐").help("새 작업 트리에서 작업해요 (main은 그대로)")
    }

    private var detailButton: some View {
        Button("상세…") { if case .project(let pid)? = resolvedTarget { newSessionProject = pid }; newSession = true }
            .font(.caption.weight(.medium)).foregroundStyle(.secondary).buttonStyle(.borderless).fixedSize().help("맥, 여러 AI, 병렬 비교, 첨부 파일까지 정해서 시작해요")
    }

    private var startButton: some View {
        Button(action: submitQuickStart) {
            Group { if launching { ProgressView().controlSize(.small) } else { Image(systemName: "arrow.up").font(.subheadline.weight(.bold)) } }.frame(width: 28, height: 28)
        }
        .buttonStyle(.glassProminent).buttonBorderShape(.circle)
        #if os(iOS)
        .keyboardShortcut(.return, modifiers: .command)
        #endif
        .disabled(!canStart).fixedSize().accessibilityLabel("세션 시작")
        #if os(macOS)
        .help("세션 시작 (↩ 보내기 · ⇧↩ / ⌥↩ / ⌘↩ 줄바꿈)")
        #else
        .help("세션 시작 (⌘↩)")
        #endif
    }

    private func pillLabel<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        HStack(spacing: 5) { content(); Image(systemName: "chevron.down").font(.caption2.weight(.semibold)).foregroundStyle(.tertiary) }
            .font(.caption.weight(.semibold)).padding(.horizontal, 10).padding(.vertical, 6).background(Capsule().fill(Color.primary.opacity(0.06))).contentShape(.capsule)
    }

    private var trimmedPrompt: String { quickPrompt.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var canStart: Bool { !trimmedPrompt.isEmpty && resolvedTarget != nil && resolvedModelId != nil && !launching }
    private var resolvedTarget: LaunchTarget? {
        if let target, isAvailable(target) { return target }
        if let p = dev.projects.first { return .project(p.id) }
        let online = Set(dev.hosts.filter(\.online).map(\.id))
        return (dev.repos.first(where: { online.contains($0.host ?? "server") }) ?? dev.repos.first).map { .repo(host: $0.host ?? "server", path: $0.path) }
    }
    private var resolvedModelId: String? {
        if let modelId, dev.model(modelId) != nil { return modelId }
        if case .project(let pid)? = resolvedTarget, let coord = dev.project(pid)?.roles.coordinator, dev.model(coord) != nil { return coord }
        return dev.models.first?.id
    }
    private func isAvailable(_ t: LaunchTarget) -> Bool {
        switch t { case .project(let id): dev.project(id) != nil; case .repo(let h, let p): dev.repos.contains { ($0.host ?? "server") == h && $0.path == p } }
    }
    private func targetName(_ t: LaunchTarget) -> String {
        switch t { case .project(let id): dev.project(id)?.name ?? "프로젝트"; case .repo(let h, let p): dev.repos.first { ($0.host ?? "server") == h && $0.path == p }.map(repoLabel) ?? (p as NSString).lastPathComponent }
    }
    private func shortTargetName(_ t: LaunchTarget) -> String { let full = targetName(t); return full.count > 24 ? "\(full.prefix(15))…\(full.suffix(7))" : full }
    private func repoLabel(_ r: DevRepo) -> String { guard dev.hosts.count > 1 else { return r.name }; let h = r.host ?? "server"; return "\(r.name) · \(dev.host(h)?.label ?? h)" }
    private func pick(_ t: LaunchTarget?) { target = t; if case .project(let pid)? = t, let p = dev.project(pid) { if dev.model(p.roles.coordinator) != nil { modelId = p.roles.coordinator }; useWorktree = p.worktree } }
    private func submitQuickStart() { Task { await quickStart() } }

    private func quickStart() async {
        guard canStart, let t = resolvedTarget, let model = resolvedModelId else { return }
        let host: String; let repoPath: String; let projectId: String?
        switch t {
        case .project(let pid): guard let p = dev.project(pid) else { return }; host = p.host; repoPath = p.primaryRepo; projectId = p.id
        case .repo(let h, let path): host = h; repoPath = path; projectId = nil
        }
        launching = true; launchError = nil
        if let id = await dev.create(host: host, repoPath: repoPath, prompt: trimmedPrompt, models: [model], images: [], worktree: useWorktree, projectId: projectId) {
            quickPrompt = ""; Haptics.tap(); router.devSession = id
        } else { launchError = dev.error ?? "세션을 만들지 못했어요." }
        launching = false
    }

    private func statusStrip(stats: DevFleetStats, working: Int) -> some View {
        let needs = dev.attentionCount, anomalies = (dev.dailyUsageSnapshot ?? dev.usageSnapshot)?.anomalies.count ?? 0, todayTok = dev.todayTokens
        return HStack(spacing: 12) {
            Label { Text("작업 중 \(working)").monospacedDigit() } icon: { Image(systemName: "bolt.fill") }.foregroundStyle(working > 0 ? AnyShapeStyle(Color.green) : AnyShapeStyle(.secondary))
            Button { router.openInbox() } label: { Label { Text("확인 \(needs)").monospacedDigit() } icon: { Image(systemName: "hand.raised.fill") }.foregroundStyle(needs > 0 ? AnyShapeStyle(Color.orange) : AnyShapeStyle(.secondary)) }
                .buttonStyle(.plain).help("확인 필요 화면 열기")
            if stats.rateLimited + stats.resumable > 0 {
                Label { Text(stats.rateLimited > 0 ? "한도 대기 \(stats.rateLimited)" : "재개 가능 \(stats.resumable)").monospacedDigit() } icon: { Image(systemName: "hourglass") }.foregroundStyle(stats.rateLimited > 0 ? Color.orange : Color.blue)
            }
            Button { router.openUsage(inScene: usageSceneId) } label: {
                HStack(spacing: 4) { if anomalies > 0 { Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.red) }; Text(todayTok > 0 ? "오늘 \(UsageFormat.compactTokens(todayTok))" : "사용량").monospacedDigit() }.foregroundStyle(.secondary)
            }.buttonStyle(.plain).help(anomalies > 0 ? "사용량 경고 \(anomalies)건" : "토큰 사용량 · 한도")
            Spacer(minLength: 4)
            HStack(spacing: 4) {
                Button { showIssues = true } label: { Image(systemName: "smallcircle.filled.circle").frame(width: 24, height: 24).contentShape(.rect) }.help("이슈").accessibilityLabel("이슈")
                Button { showPrune = true } label: { Image(systemName: "scissors").frame(width: 24, height: 24).contentShape(.rect) }.help("워크트리 정리").accessibilityLabel("워크트리 정리")
            }.buttonStyle(.borderless).foregroundStyle(.secondary)
        }.font(.caption).lineLimit(1).padding(.horizontal, 4)
    }
}

// MARK: - DevListView (#24-list)

struct DevListView: View {
    @Environment(AppStore.self) private var store; @Environment(DevStore.self) private var dev; @Environment(Router.self) private var router
    @Environment(\.isActiveTab) private var isActiveTab; @Environment(\.horizontalSizeClass) private var sizeClass; @Environment(\.verticalSizeClass) private var vSizeClass
    @Environment(\.usageSceneId) private var usageSceneId; @Environment(\.openWindow) private var openWindow; @Environment(\.supportsMultiWindow) private var supportsMultiWindow
    @Binding var newSession: Bool; @Binding var showPrune: Bool; @Binding var showIssues: Bool; @Binding var activeFanoutId: String?; @Binding var newSessionProject: String?
    var embedded = false; var inSplit: Bool = false

    @State private var editingProject: DevProject?
    @State private var search = ""; @FocusState private var searchFocused: Bool; @State private var searching = false
    @AppStorage("ax.dev.collapsedFolders") private var collapsedFoldersRaw = ""
    @AppStorage("ax.dev.folderFilter") private var folderFilter = ""
    @AppStorage("ax.dev.collapsedTrees") private var collapsedRaw = ""
    @State private var showArchived = false; @State private var showSnoozed = false
    @State private var naming: Naming?; @State private var pendingDeleteSession: DevSession?
    @State private var show: Show = .all
    @State private var expandedWorkingTrees: Set<String> = []

    enum Show: Hashable { case all, needsYou, live, orchestration, failed }
    struct Naming: Identifiable { var id = UUID(); var title: String; var text: String; var key: String?; var sessions: [String] = []; var renameSession: String? = nil }
    struct RepoGroup { var key: String; var name: String; var custom: Bool; var rows: [DevTree.Row]; var all: [DevSession] }

    private var useInlineSplitChrome: Bool {
        #if os(iOS)
        inSplit
        #else
        false
        #endif
    }
    private var allowDragReorder: Bool {
        #if os(macOS)
        true
        #else
        sizeClass != .compact
        #endif
    }
    private var collapsedFolders: Set<String> { Set(collapsedFoldersRaw.split(separator: "\n").map(String.init)) }
    private func setFolderCollapsed(_ key: String, _ isCollapsed: Bool) {
        var set = collapsedFolders; if isCollapsed { set.insert(key) } else { set.remove(key) }
        collapsedFoldersRaw = set.sorted().joined(separator: "\n")
    }

    var body: some View {
        VStack(spacing: 0) {
            if useInlineSplitChrome { splitInlineHeader; Divider() }
            sessionList
        }
        .sheet(item: $editingProject) { DevProjectEditorSheet(existing: $0) { _ in } }
        .alert(naming?.title ?? "", isPresented: Binding(get: { naming != nil }, set: { if !$0 { naming = nil } })) {
            TextField(naming?.renameSession != nil ? "세션 이름" : "폴더 이름", text: Binding(get: { naming?.text ?? "" }, set: { naming?.text = $0 }))
            Button("저장") {
                guard let n = naming else { return }
                let text = n.text.trimmingCharacters(in: .whitespaces)
                Task {
                    if let sid = n.renameSession { if !text.isEmpty { await dev.rename(sid, title: text) } }
                    else if let key = n.key { await dev.renameFolder(key, text) }
                    else if !text.isEmpty { await dev.createFolder(text, with: n.sessions) }
                }
                naming = nil
            }
            Button("취소", role: .cancel) { naming = nil }
        } message: { if naming?.renameSession == nil, naming?.key != nil { Text("비워 두면 원래 이름으로 돌아가요.") } }
        .task { if !dev.loadedOnce { await dev.reload() }; await refreshAuxiliary(includeUsageChips: false) }
        .task {
            while !Task.isCancelled {
                await dev.loadOrg(); await dev.loadAttention(host: dev.hostFilter); await dev.loadOpenAsks(host: dev.hostFilter); await dev.loadFanouts()
                try? await Task.sleep(for: .seconds(15))
            }
        }
    }

    private func refreshAuxiliary(includeUsageChips: Bool) async {
        let host = dev.hostFilter
        async let a: () = dev.loadAttention(host: host); async let o: () = dev.loadOpenAsks(host: host)
        async let u: () = dev.loadSessionUsage(); async let f: () = dev.loadFanouts()
        if includeUsageChips { async let c: () = dev.loadUsageChips(force: true); _ = await (a, o, u, f, c) } else { _ = await (a, o, u, f) }
    }
    private func reloadAll(includeUsageChips: Bool = false) async {
        async let r: () = dev.reload(); async let org: () = dev.loadOrg(); async let aux: () = refreshAuxiliary(includeUsageChips: includeUsageChips)
        _ = await (r, org, aux)
    }
    private func submitServerSearch() { dev.query = search; Task { await dev.reload() } }

    private var inlineSearchField: some View {
        HStack(spacing: 6) {
            Image(systemName: "magnifyingglass").font(.caption).foregroundStyle(.secondary)
            TextField("세션, 레포, 내용 찾기", text: $search).textFieldStyle(.plain).font(.subheadline).focused($searchFocused).onSubmit(submitServerSearch)
            if !search.isEmpty {
                Button { search = ""; if !dev.query.isEmpty { dev.query = ""; Task { await dev.reload() } } } label: { Image(systemName: "xmark.circle.fill").font(.caption).foregroundStyle(.secondary) }
                    .buttonStyle(.plain).accessibilityLabel("검색어 지우기").help("검색어 지우기")
            }
        }
        .padding(.horizontal, 8).padding(.vertical, 5)
        .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    @ViewBuilder private var moreMenuItems: some View {
        Button("이슈", systemImage: "smallcircle.filled.circle") { showIssues = true }
        Button("토큰 사용량과 한도", systemImage: "chart.bar.xaxis") { router.openUsage(inScene: usageSceneId) }
        Button("새 폴더", systemImage: "folder.badge.plus") { naming = Naming(title: "새 폴더", text: "") }
        Button("워크트리 정리", systemImage: "scissors") { showPrune = true }
        Divider(); Button("새로고침", systemImage: "arrow.clockwise") { Task { await reloadAll() } }
    }

    private var splitInlineHeader: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                Text("개발").font(.title3.bold()); Spacer()
                Button { newSession = true } label: { Image(systemName: "square.and.pencil").font(.body.weight(.semibold)).frame(width: 30, height: 30).background(Color.primary.opacity(0.07), in: .circle) }
                    .buttonStyle(.plain).accessibilityLabel("새 세션").help("새 개발 세션 (⌘N)")
                Menu { moreMenuItems } label: { Image(systemName: "ellipsis").font(.body.weight(.semibold)).frame(width: 30, height: 30).background(Color.primary.opacity(0.07), in: .circle) }
                    .buttonStyle(.plain).accessibilityLabel("더보기").help("개발 목록 메뉴")
            }
            inlineSearchField
        }.padding(.horizontal, 14).padding(.top, 12).padding(.bottom, 10).background(.background)
    }

    @ViewBuilder private var sessionList: some View {
        @Bindable var dev = dev
        let isCompactLandscape: Bool = {
            #if os(iOS)
            sizeClass != .regular && vSizeClass == .compact
            #else
            false
            #endif
        }()
        let attn = dev.effectiveAttention, openAsks = dev.effectiveOpenAsks, shownAskIds = Set(openAsks.map(\.id))
        let remainingAttn = attn.items.filter { !($0.kind == .ownerAsk && $0.refId.map(shownAskIds.contains) == true) }
        let working = workingTree
        let showWorkingSection = show == .all && !working.roots.isEmpty && search.isEmpty && folderFilter.isEmpty
        let showIdleHint = show == .all && search.isEmpty && folderFilter.isEmpty && dev.loadedOnce && !dev.sessions.isEmpty && attn.items.isEmpty && openAsks.isEmpty && working.roots.isEmpty
        let showServerSearchHint = !search.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && dev.nextCursor != nil && search != dev.query

        let baseList = List {
            Section {
                VStack(alignment: .leading, spacing: isCompactLandscape ? 4 : 8) {
                    DevFleetStrip(edge: Self.edge, onSelectNeedsYou: { withAnimation(.snappy) { show = .needsYou } }, onOpenUsage: { router.openUsage(inScene: usageSceneId) })
                    HostHealthStrip(edge: Self.edge)
                    filters
                    if showServerSearchHint {
                        Button(action: submitServerSearch) {
                            HStack(spacing: 6) {
                                Image(systemName: "magnifyingglass").font(.caption2)
                                Text("Enter로 전체 검색 (불러오지 않은 세션 포함)").font(.caption2.weight(.medium))
                                Spacer(minLength: 4); Text("검색").font(.caption2.weight(.semibold))
                            }
                            .foregroundStyle(.tint).padding(.horizontal, 10).padding(.vertical, 6)
                            .background(Color.accentColor.opacity(0.08), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        }.buttonStyle(.plain).padding(.horizontal, Self.edge)
                    }
                    if isCompactLandscape && showIdleHint { Label("지금 진행 중이거나 확인이 필요한 세션은 없어요", systemImage: "checkmark.circle").font(.caption).foregroundStyle(.secondary).padding(.horizontal, Self.edge) }
                }
                .listRowInsets(EdgeInsets(top: isCompactLandscape ? 0 : 4, leading: 0, bottom: isCompactLandscape ? 0 : 4, trailing: 0))
                .listRowBackground(Color.clear).listRowSeparator(.hidden).selectionDisabled(true)
            }.horizontalSectionMarginsZero()

            if let e = dev.error, dev.loadedOnce {
                Section {
                    HStack(spacing: 10) {
                        Image(systemName: "wifi.exclamationmark").foregroundStyle(.orange)
                        VStack(alignment: .leading, spacing: 2) { Text("새 목록을 받지 못했어요").font(.subheadline.weight(.semibold)); Text("마지막으로 받은 목록이에요 · \(e)").font(.caption).foregroundStyle(.secondary).lineLimit(2) }
                        Spacer(); Button("다시 시도") { Task { await dev.reload() } }.buttonStyle(.glass).controlSize(.small)
                    }
                    .selectionDisabled(true)
                }
            }

            switch show {
            case .needsYou:
                if !openAsks.isEmpty {
                    Section {
                        ForEach(openAsks) {
                            OwnerAskCard(ask: $0, sessionId: DevListSelectionGuard.resolveSessionId(for: $0) ?? "", compact: true, showOpenSession: true)
                                .listRowInsets(EdgeInsets(top: 4, leading: 12, bottom: 4, trailing: 12))
                                .listRowBackground(Color.clear).listRowSeparator(.hidden).selectionDisabled(true)
                        }
                    } header: { Label("확인이 필요해요 \(openAsks.count)", systemImage: "questionmark.bubble.fill").foregroundStyle(.teal) }
                }
                Section {
                    ForEach(remainingAttn) { DevAttentionRow(item: $0).selectionDisabled(true) }
                    if remainingAttn.isEmpty && openAsks.isEmpty {
                        EmptyState(title: "지금 확인이 필요한 항목이 없어요", symbol: "checkmark.circle", detail: "에이전트 질문, 권한 승인, PR 머지, 하위 세션 제안, 중단 재개, 한도 대기가 여기에 모여요.").listRowBackground(Color.clear).selectionDisabled(true)
                    }
                } header: {
                    if !remainingAttn.isEmpty || !openAsks.isEmpty {
                        HStack { if !remainingAttn.isEmpty { Label("확인 필요 \(remainingAttn.count)", systemImage: "hand.raised.fill").foregroundStyle(.orange) }; Spacer(); DevAttentionLatteAskButton(compact: true) }
                    }
                }
                if !attn.snoozed.isEmpty {
                    Section(isExpanded: $showSnoozed) { ForEach(attn.snoozed) { DevAttentionRow(item: $0, isSnoozed: true).selectionDisabled(true) } } header: { Label("미뤄 둔 항목 \(attn.snoozed.count)", systemImage: "moon.zzz") }
                }
            case .orchestration:
                let orchGroups = dev.orchestrationGroups.filter { search.isEmpty || matches($0.coordinator) || $0.workers.contains(where: matches) }
                Section {
                    ForEach(orchGroups) { g in
                        DevOrchestrationCard(coordinator: g.coordinator, summary: g.summary, workers: g.workers)
                            .listRowInsets(EdgeInsets(top: 6, leading: 12, bottom: 6, trailing: 12))
                            .listRowBackground(Color.clear).listRowSeparator(.hidden).selectionDisabled(true)
                    }
                    if orchGroups.isEmpty { EmptyState(title: "오케스트레이션 트리가 없어요", symbol: "point.3.connected.trianglepath.dotted").listRowBackground(Color.clear).selectionDisabled(true) }
                } header: { if !orchGroups.isEmpty { Text("코디네이터 → 워커 \(orchGroups.count)") } }
            case .live:
                let live = liveWorkingTree
                Section {
                    ForEach(workingRows(live)) { workingTreeRow($0) }
                    if live.roots.isEmpty { EmptyState(title: "지금 진행 중인 세션이 없어요", symbol: "moon.zzz").listRowBackground(Color.clear).selectionDisabled(true) }
                } header: { if !live.roots.isEmpty { Label("작업 중 \(live.roots.count)", systemImage: "bolt.fill").foregroundStyle(.green) } }
            case .failed:
                let rows = phaseRows
                Section {
                    ForEach(rows) { row($0, showRepo: true, parentTitle: $0.parentId.map(parentTitle)) }
                    if rows.isEmpty { EmptyState(title: "오류로 멈춘 세션이 없어요", symbol: "checkmark.circle").listRowBackground(Color.clear).selectionDisabled(true) }
                } header: { if !rows.isEmpty { Text("오류로 멈춤 \(rows.count)") } }
            case .all:
                if !openAsks.isEmpty && search.isEmpty && folderFilter.isEmpty {
                    Section {
                        ForEach(openAsks.prefix(4)) {
                            OwnerAskCard(ask: $0, sessionId: DevListSelectionGuard.resolveSessionId(for: $0) ?? "", compact: true, showOpenSession: true)
                                .listRowInsets(EdgeInsets(top: 4, leading: 12, bottom: 4, trailing: 12))
                                .listRowBackground(Color.clear).listRowSeparator(.hidden).selectionDisabled(true)
                        }
                        if openAsks.count > 4 { Button("열린 질문 모두 보기 (\(openAsks.count)건)") { withAnimation(.snappy) { show = .needsYou } }.font(.footnote.weight(.semibold)).foregroundStyle(.teal).selectionDisabled(true) }
                    } header: { Label("확인이 필요해요 \(openAsks.count)", systemImage: "questionmark.bubble.fill").foregroundStyle(.teal) }
                }
                if !remainingAttn.isEmpty && search.isEmpty && folderFilter.isEmpty {
                    Section {
                        ForEach(remainingAttn.prefix(5)) { DevAttentionRow(item: $0).selectionDisabled(true) }
                        if remainingAttn.count > 5 { Button("확인 필요 모두 보기 (\(remainingAttn.count)건)") { withAnimation(.snappy) { show = .needsYou } }.font(.footnote.weight(.semibold)).selectionDisabled(true) }
                    } header: {
                        HStack {
                            Label("확인 필요 \(remainingAttn.count)", systemImage: "hand.raised.fill").foregroundStyle(.orange); Spacer()
                            if attn.counts.snoozed > 0 { Button("미룸 \(attn.counts.snoozed)") { withAnimation(.snappy) { show = .needsYou; showSnoozed = true } }.font(.caption2.weight(.semibold)) }
                        }
                    }
                }
                if !pinnedRows.isEmpty && search.isEmpty && folderFilter.isEmpty {
                    Section { ForEach(pinnedRows) { treeRow($0, showRepo: true) } } header: { Label("고정", systemImage: "pin.fill") }
                }
                let activeFanouts = FanoutMergePolicy.visibleFanouts(dev.fanouts, maxSettled: 1)
                if !activeFanouts.isEmpty && search.isEmpty && folderFilter.isEmpty {
                    Section {
                        ForEach(activeFanouts) { g in
                            Button { activeFanoutId = g.id } label: {
                                HStack(spacing: 8) {
                                    Image(systemName: "rectangle.split.2x1.fill").foregroundStyle(.indigo)
                                    VStack(alignment: .leading, spacing: 2) { Text(g.title).font(.subheadline.weight(.semibold)).lineLimit(1); Text("\(g.variants.count)개 에이전트 · \(g.statusLabel)").font(.caption2).foregroundStyle(.secondary) }
                                    Spacer(); Pill(text: "나란히 비교", tint: .indigo)
                                }
                            }.buttonStyle(.plain).selectionDisabled(true)
                        }
                    } header: { Label("병렬 비교 \(activeFanouts.count)", systemImage: "rectangle.split.2x1").foregroundStyle(.indigo) }
                }
                if showWorkingSection { Section { ForEach(workingRows(working)) { workingTreeRow($0) } } header: { Label("작업 중 \(working.roots.count)", systemImage: "bolt.fill").foregroundStyle(.green) } }
                if !isCompactLandscape && showIdleHint { Label("지금 진행 중이거나 확인이 필요한 세션은 없어요", systemImage: "checkmark.circle").font(.footnote).foregroundStyle(.secondary).listRowBackground(Color.clear).selectionDisabled(true) }
                ForEach(groups, id: \.key) { groupSection($0) }
                if !archivedSessions.isEmpty && search.isEmpty {
                    Section(isExpanded: $showArchived) { ForEach(DevTree(archivedSessions).rows(collapsed: collapsedTrees)) { treeRow($0, showRepo: true).opacity(0.7) } } header: { Label("보관함 \(archivedSessions.count)", systemImage: "archivebox") }
                }
            }

            if dev.loadedOnce && dev.nextCursor == nil && search.isEmpty {
                Button { dev.showHidden.toggle(); Task { await dev.reload() } } label: {
                    Label(dev.showHidden ? "숨긴 세션 다시 숨기기" : "숨긴 세션 보기", systemImage: dev.showHidden ? "eye.slash" : "eye").font(.footnote.weight(.semibold)).frame(maxWidth: .infinity)
                }.buttonStyle(.borderless).listRowBackground(Color.clear).selectionDisabled(true)
            }
            if dev.nextCursor != nil { HStack { Spacer(); ProgressView(); Spacer() }.selectionDisabled(true).onAppear { Task { await dev.loadMore() } } }
            emptyListFallbackSections
        }
        #if os(macOS)
        .listStyle(.inset).scrollContentBackground(.hidden).background(.background)
        .safeAreaInset(edge: .top, spacing: 0) { if embedded { embeddedMacHeader } }
        #else
        .scrollContentBackground(inSplit ? .hidden : .automatic).background(inSplit ? AnyShapeStyle(.background) : AnyShapeStyle(Color.clear))
        #endif
        .onChange(of: router.searchTrigger) { _, _ in guard isActiveTab, router.devSession == nil else { return }; if embedded || useInlineSplitChrome { searchFocused = true } else { searching = true } }
        .onChange(of: searching) { _, on in if !on && !search.isEmpty { search = "" } }
        .onSubmit(of: .search) { submitServerSearch() }
        .onChange(of: dev.nextCursor == nil && dev.loadedOnce && !dev.listFiltered, initial: true) { _, done in
            if done, !folderFilter.isEmpty, !dev.sessions.isEmpty, !liveFolderKeys.contains(folderFilter) { folderFilter = "" }
        }
        .onChange(of: search) { _, v in if v.isEmpty && !dev.query.isEmpty { dev.query = ""; Task { await dev.reload() } } }
        .confirmationDialog("‘\(pendingDeleteSession?.title.isEmpty == false ? (pendingDeleteSession?.title ?? "") : "이 세션")’을(를) 지울까요?",
                            isPresented: Binding(get: { pendingDeleteSession != nil }, set: { if !$0 { pendingDeleteSession = nil } }), titleVisibility: .visible) {
            Button("지우기", role: .destructive) {
                guard let target = pendingDeleteSession else { return }; pendingDeleteSession = nil
                Task { if await dev.delete(target.id), router.devSession == target.id { router.devSession = nil } }
            }
            Button("취소", role: .cancel) { pendingDeleteSession = nil }
        } message: { Text("세션 대화 기록이 삭제되며 되돌릴 수 없어요.") }
        .refreshable { await reloadAll(includeUsageChips: true) }
        .overlay { if !dev.loadedOnce && dev.loading { ProgressView("세션을 모으는 중") } }

        if embedded || useInlineSplitChrome {
            #if os(iOS)
            baseList.listStyle(.insetGrouped)
            #else
            baseList
            #endif
        } else {
            #if os(iOS)
            baseList.listStyle(.sidebar).searchable(text: $search, isPresented: $searching, placement: vSizeClass == .compact ? .toolbar : .navigationBarDrawer(displayMode: .automatic), prompt: "세션, 레포, 내용 찾기")
                .navigationTitle("개발").toolbar { listToolbar }
            #else
            baseList.searchable(text: $search, isPresented: $searching, prompt: "세션, 레포, 내용 찾기").navigationTitle("개발").toolbar { listToolbar }
            #endif
        }
    }

    @ViewBuilder private var emptyListFallbackSections: some View {
        if show == .all && dev.loadedOnce && !dev.sessions.isEmpty && !folderFilter.isEmpty && dev.nextCursor == nil && groups.allSatisfy({ $0.rows.isEmpty }) {
            VStack(spacing: 12) {
                EmptyState(title: "이 폴더에 보이는 세션이 없어요", symbol: "folder", detail: search.isEmpty ? nil : "찾는 말도 함께 확인해 주세요.")
                Button("모든 폴더 보기") { folderFilter = "" }.buttonStyle(.borderedProminent)
            }.frame(maxWidth: .infinity).listRowBackground(Color.clear).selectionDisabled(true)
        } else if show == .all && dev.loadedOnce && !dev.sessions.isEmpty && !search.isEmpty && groups.isEmpty {
            VStack(spacing: 12) {
                EmptyState(title: "찾는 세션이 없어요", symbol: "magnifyingglass", detail: "다른 검색어를 입력하거나 Enter로 서버 전체에서 찾아 보세요.")
                HStack(spacing: 8) {
                    Button("서버 전체 검색", action: submitServerSearch).buttonStyle(.glassProminent)
                    Button("검색 지우기") { search = ""; if !dev.query.isEmpty { dev.query = ""; Task { await dev.reload() } } }.buttonStyle(.glass)
                }
            }.frame(maxWidth: .infinity).listRowBackground(Color.clear).selectionDisabled(true)
        }
        if dev.loadedOnce && dev.sessions.isEmpty {
            let narrowed = dev.hostFilter != nil || dev.sourceFilter != nil
            VStack(spacing: 12) {
                EmptyState(title: !search.isEmpty ? "찾는 세션이 없어요" : narrowed ? "이 조건에 맞는 세션이 없어요" : "세션이 없어요",
                           symbol: "chevron.left.forwardslash.chevron.right", detail: search.isEmpty && !narrowed ? "새 세션을 만들어 보세요." : nil)
                if narrowed { Button("필터 지우기") { dev.hostFilter = nil; dev.sourceFilter = nil; Task { await reloadAll() } }.buttonStyle(.borderedProminent) }
            }.frame(maxWidth: .infinity).listRowBackground(Color.clear).selectionDisabled(true)
        }
        if !dev.loadedOnce && !dev.loading, let e = dev.error {
            VStack(spacing: 12) {
                EmptyState(title: "세션 목록을 받지 못했어요", symbol: "wifi.exclamationmark", detail: e)
                Button("다시 시도") { Task { await dev.reload() } }.buttonStyle(.borderedProminent)
            }.frame(maxWidth: .infinity).listRowBackground(Color.clear).selectionDisabled(true)
        }
    }

    var filters: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            GlassEffectContainer(spacing: 6) {
                HStack(spacing: 6) {
                    showChip("전체", .all, count: nil, tint: .accentColor)
                    if dev.attentionCount > 0 || show == .needsYou { showChip("확인 필요", .needsYou, count: dev.attentionCount, tint: .orange) }
                    showChip("진행 중", .live, count: liveCount, tint: .green)
                    let orchCount = dev.orchestrationGroups.count
                    if orchCount > 0 || show == .orchestration { showChip("작업 묶음", .orchestration, count: orchCount, tint: .purple) }
                    if failedCount > 0 || show == .failed { showChip("오류", .failed, count: failedCount, tint: .red) }
                    filterMenu
                }.padding(.trailing, 12)
            }
        }
        .contentMargins(.horizontal, Self.edge, for: .scrollContent)
        .mask(HStack(spacing: 0) { Color.black; LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing).frame(width: 14) })
    }

    private func isInProgress(_ p: DevPhase) -> Bool { p == .working || p == .waitingOnWork || p == .rateLimited }
    var liveCount: Int { liveWorkingTree.roots.count }
    var failedCount: Int { dev.sessions.filter { $0.phase() == .failed && !dev.org.isArchived($0.id) }.count }
    var phaseRows: [DevSession] {
        let by = index
        return dev.sessions.filter { s in let p = s.phase(); return (show == .live ? isInProgress(p) : p == .failed) && matches(s) && !dev.org.isArchived(s.id) && (folderFilter.isEmpty || dev.groupKey(of: s, in: by) == folderFilter) }
            .sorted { a, b in (a.waiting != nil) != (b.waiting != nil) ? (a.waiting != nil) : a.updatedAt > b.updatedAt }
    }

    func showChip(_ label: String, _ value: Show, count: Int?, tint: Color) -> some View {
        Button { withAnimation(.snappy) { show = value } } label: {
            HStack(spacing: 5) { Text(label); if let count { Text("\(count)").monospacedDigit().foregroundStyle(show == value ? AnyShapeStyle(.primary) : AnyShapeStyle(.secondary)) } }
                .font(.caption.weight(.semibold)).padding(.horizontal, 11).padding(.vertical, 6)
        }.buttonStyle(.plain).glassEffect(show == value ? .regular.tint(tint.opacity(0.35)).interactive() : .regular.interactive(), in: .capsule)
    }

    var filterMenu: some View {
        let picked = [dev.showHidden ? "숨긴 세션 포함" : nil, dev.hostFilter.map { dev.host($0)?.label ?? $0 }, dev.sourceFilter.map(Self.sourceName),
                      folderFilter.isEmpty ? nil : (folderChoices.first { $0.key == folderFilter }?.name ?? "폴더")].compactMap { $0 }
        return Menu {
            if dev.hosts.count > 1 {
                Section("맥") {
                    Button { pickHost(nil) } label: { Label("모든 맥", systemImage: dev.hostFilter == nil ? "checkmark" : "desktopcomputer") }
                    ForEach(dev.hosts) { h in Button { pickHost(h.id) } label: { Label("\(h.label)\(h.online ? "" : " (오프라인)")\(h.telemetryMenuSuffix)", systemImage: dev.hostFilter == h.id ? "checkmark" : (h.id == "server" ? "server.rack" : "laptopcomputer")) } }
                }
            }
            Section("어디서 시작했나") {
                let total = dev.counts.isEmpty ? dev.total : dev.counts.values.reduce(0, +)
                Button { pickSource(nil) } label: { Label("모두 \(total)", systemImage: dev.sourceFilter == nil ? "checkmark" : "square.stack") }
                ForEach(["studio", "claude-code", "codex", "antigravity"], id: \.self) { src in
                    Button { pickSource(src) } label: { Label("\(Self.sourceName(src))\(dev.counts[src].map { " \($0)" } ?? "")", systemImage: dev.sourceFilter == src ? "checkmark" : (src == "studio" ? "iphone.and.arrow.forward" : "desktopcomputer")) }
                }
            }
            Section("폴더") {
                Button { folderFilter = "" } label: { Label("모든 폴더", systemImage: folderFilter.isEmpty ? "checkmark" : "folder") }
                ForEach(folderChoices, id: \.key) { f in Button { folderFilter = f.key } label: { Label(f.name, systemImage: folderFilter == f.key ? "checkmark" : (f.custom ? "folder.fill" : "folder")) } }
            }
            Section { Toggle(isOn: Binding(get: { dev.showHidden }, set: { dev.showHidden = $0; Task { await dev.reload() } })) { Label("숨긴 세션 보기", systemImage: "eye") } } footer: { Text("보관했거나 오래된 데스크톱 세션") }
            if !picked.isEmpty { Divider(); Button("필터 모두 지우기", systemImage: "xmark.circle") { folderFilter = ""; dev.hostFilter = nil; dev.sourceFilter = nil; dev.showHidden = false; Task { await reloadAll() } } }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: picked.isEmpty ? "line.3.horizontal.decrease" : "line.3.horizontal.decrease.circle.fill")
                Text(picked.isEmpty ? "필터" : picked.joined(separator: " · ")).lineLimit(1); Image(systemName: "chevron.down").font(.caption2)
            }.font(.caption.weight(.semibold)).padding(.horizontal, 10).padding(.vertical, 6)
        }
        .menuStyle(.button).buttonStyle(.plain)
        .glassEffect(picked.isEmpty ? .regular.interactive() : .regular.tint(.accentColor.opacity(0.35)).interactive(), in: .capsule)
        .accessibilityLabel("필터: 맥, 도구, 폴더")
    }

    func pickHost(_ id: String?) { dev.hostFilter = id; Task { await reloadAll() } }
    func pickSource(_ src: String?) { dev.sourceFilter = src; Task { await dev.reload() } }
    static func sourceName(_ src: String) -> String {
        switch src { case "studio": "앱에서 시작"; case "claude-code": "Claude Code"; case "codex": "Codex"; case "antigravity": "Antigravity"; default: Vendor.from(providerId: src)?.label ?? src }
    }
    #if os(macOS)
    static let edge: CGFloat = 12
    #else
    static let edge: CGFloat = 24
    #endif

    @ToolbarContentBuilder var listToolbar: some ToolbarContent {
        #if os(iOS)
        if sizeClass != .regular && vSizeClass == .compact { ToolbarItem(placement: .topBarLeading) { UsageChipsToolbarButton() } }
        #endif
        ToolbarItem(placement: .primaryAction) { Button { newSession = true } label: { Label("새 세션", systemImage: "square.and.pencil") } }
        ToolbarItem(placement: .secondaryAction) { Button { showIssues = true } label: { Label("이슈", systemImage: "smallcircle.filled.circle") } }
        ToolbarItem(placement: .secondaryAction) { Button { router.openUsage(inScene: usageSceneId) } label: { Label("토큰 사용량과 한도", systemImage: "chart.bar.xaxis") } }
        ToolbarItem(placement: .secondaryAction) { Button { naming = Naming(title: "새 폴더", text: "") } label: { Label("새 폴더", systemImage: "folder.badge.plus") } }
        ToolbarItem(placement: .secondaryAction) { Button { showPrune = true } label: { Label("워크트리 정리", systemImage: "scissors") } }
    }

    var embeddedMacHeader: some View {
        HStack(spacing: 6) {
            inlineSearchField
            Button { newSession = true } label: { Image(systemName: "square.and.pencil") }.buttonStyle(.borderless).accessibilityLabel("새 세션").help("새 세션 (⌘N)")
            Menu { moreMenuItems } label: { Image(systemName: "ellipsis.circle") }
                #if os(macOS)
                .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
                #endif
                .accessibilityLabel("개발 목록 메뉴").help("개발 목록 메뉴")
        }.padding(.horizontal, 12).padding(.vertical, 8).background(.bar).overlay(alignment: .bottom) { Divider() }
    }

    var eligibleSessions: [DevSession] { let by = index; return dev.sessions.filter { !dev.org.isArchived($0.id) && !dev.org.isPinnedTree($0, in: by) } }
    var workingTree: DevTree { DevTree.workingTrees(in: eligibleSessions) }
    var liveWorkingTree: DevTree {
        let by = index
        return DevTree.workingTrees(in: dev.sessions.filter { !dev.org.isArchived($0.id) && matches($0) && (folderFilter.isEmpty || dev.groupKey(of: $0, in: by) == folderFilter) })
    }
    func workingRows(_ tree: DevTree) -> [DevTree.Row] { tree.rows(collapsed: tree.parentIds.subtracting(expandedWorkingTrees)) }
    func toggleWorkingTree(_ id: String) { if expandedWorkingTrees.contains(id) { expandedWorkingTrees.remove(id) } else { expandedWorkingTrees.insert(id) } }
    func workingTreeRow(_ r: DevTree.Row) -> some View { treeRow(r, showRepo: true, onToggle: toggleWorkingTree) }

    var index: [String: DevSession] { Dictionary(dev.sessions.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a }) }
    var collapsedTrees: Set<String> { Set(collapsedRaw.split(separator: "\n").map(String.init)) }
    func toggleTree(_ id: String) { var c = collapsedTrees; if c.remove(id) == nil { c.insert(id) }; collapsedRaw = c.sorted().joined(separator: "\n") }
    func parentTitle(_ id: String) -> String { dev.session(id)?.title ?? "상위 세션" }
    func matches(_ s: DevSession) -> Bool {
        let q = search.lowercased()
        return q.isEmpty || s.title.lowercased().contains(q) || s.repoName.lowercased().contains(q) || s.lastLine.lowercased().contains(q) || (s.branch ?? "").lowercased().contains(q)
    }
    var pinnedRows: [DevTree.Row] { let by = index; return DevTree(dev.sessions.filter { dev.org.isPinnedTree($0, in: by) && !dev.org.isArchived($0.id) }).rows(collapsed: collapsedTrees) }
    var archivedSessions: [DevSession] {
        let by = index
        return dev.sessions.filter { dev.org.isArchived($0.id) && matches($0) && (folderFilter.isEmpty || dev.groupKey(of: $0, in: by) == folderFilter) }.sorted { $0.updatedAt > $1.updatedAt }
    }

    var groups: [RepoGroup] {
        let org = dev.org, idx = index
        let shownWorking = (show == .all && search.isEmpty && folderFilter.isEmpty) ? workingTree.allSessionIds : []
        let list = dev.sessions.filter { s in
            matches(s) && !org.isArchived(s.id) && !shownWorking.contains(s.id) && (!org.isPinnedTree(s, in: idx) || !search.isEmpty || !folderFilter.isEmpty) && (folderFilter.isEmpty || dev.groupKey(of: s, in: idx) == folderFilter)
        }
        var order: [String] = []; var by: [String: [DevSession]] = [:]
        for s in list.sorted(by: { $0.updatedAt > $1.updatedAt }) {
            let k = dev.groupKey(of: s, in: idx); if by[k] == nil { order.append(k) }; by[k, default: []].append(s)
        }
        let folded = search.isEmpty ? collapsedTrees : []
        order = dev.projects.map { "project:" + $0.id }.filter { by[$0] != nil } + order.filter { !$0.hasPrefix("project:") }
        var out = order.map { key in
            let all = by[key] ?? []
            if key.hasPrefix("project:"), let p = dev.project(String(key.dropFirst(8))) {
                var rows = DevTree(all).rows(collapsed: folded)
                if let main = dev.mainSession(ofProject: p.id), let start = rows.firstIndex(where: { $0.id == main.id }), rows[start].depth == 0 {
                    var end = start + 1; while end < rows.count && rows[end].depth > rows[start].depth { end += 1 }
                    let block = Array(rows[start..<end]); rows.removeSubrange(start..<end); rows.insert(contentsOf: block, at: 0)
                }
                return RepoGroup(key: key, name: p.name, custom: false, rows: rows, all: all)
            }
            let fallback = all.first(where: { $0.repoKey == key })?.repoName ?? all.first?.repoName ?? "기타"
            return RepoGroup(key: key, name: org.name(of: key, fallback: fallback.isEmpty ? "기타" : fallback), custom: org.isCustom(key), rows: DevTree(all).rows(collapsed: folded), all: all)
        }
        if search.isEmpty && folderFilter.isEmpty {
            let empty = dev.projects.filter { by["project:" + $0.id] == nil }.map { RepoGroup(key: "project:" + $0.id, name: $0.name, custom: false, rows: [], all: []) }
            out.insert(contentsOf: empty, at: min(out.filter { $0.key.hasPrefix("project:") }.count, out.count))
        }
        if search.isEmpty {
            for f in org.folders where by[f.id] == nil && (folderFilter.isEmpty || folderFilter == f.id) { out.append(RepoGroup(key: f.id, name: f.name, custom: true, rows: [], all: [])) }
        }
        return out
    }

    @ViewBuilder func groupSection(_ g: RepoGroup) -> some View {
        let project: DevProject? = g.key.hasPrefix("project:") ? dev.project(String(g.key.dropFirst(8))) : nil
        Section(isExpanded: Binding(get: { !collapsedFolders.contains(g.key) || !search.isEmpty || !folderFilter.isEmpty }, set: { setFolderCollapsed(g.key, !$0) })) {
            ForEach(g.rows) { treeRow($0, showRepo: g.custom || g.key.hasPrefix("project:")) }
            if g.rows.isEmpty {
                if g.key.hasPrefix("project:") { Label("아직 세션이 없어요. + 를 눌러 이 프로젝트에서 시작하세요.", systemImage: "plus.circle").font(.footnote).foregroundStyle(.secondary).selectionDisabled(true) }
                else { emptyFolderRow(g).selectionDisabled(true) }
            }
        } header: {
            RepoHeader(name: g.name, sessions: g.all, custom: g.custom, project: project, onNew: { newSessionProject = $0; newSession = true }, onEdit: { editingProject = $0 })
                .contextMenu { folderMenu(g) }
                .dropDestination(for: String.self) { ids, _ in
                    guard allowDragReorder else { return false }
                    Task {
                        if g.key.hasPrefix("project:") { await dev.setProject(ids, projectId: String(g.key.dropFirst(8))) }
                        else { await dev.move(ids, to: g.custom ? g.key : (g.key == g.all.first?.repoKey ? nil : g.key)) }
                    }
                    return true
                }
        }
    }

    @ViewBuilder func emptyFolderRow(_ g: RepoGroup) -> some View {
        let holdsHidden = !dev.showHidden && dev.org.assign.values.contains(g.key)
        HStack(spacing: 8) {
            Text(holdsHidden ? "오래 쉬었거나 보관한 세션만 있어요" : "비어 있어요. 세션을 이 폴더로 옮겨 보세요.").font(.footnote).foregroundStyle(.secondary)
            Spacer(minLength: 0)
            if holdsHidden { Button("보기") { dev.showHidden = true; Task { await dev.reload() } }.font(.footnote.weight(.semibold)).buttonStyle(.borderless) }
        }.padding(.vertical, 2)
    }

    var liveFolderKeys: Set<String> { let idx = index; return Set(dev.org.folders.map(\.id)).union(dev.sessions.map { dev.groupKey(of: $0, in: idx) }) }

    var folderChoices: [(key: String, name: String, custom: Bool)] {
        let org = dev.org; var seen = Set<String>()
        var out: [(String, String, Bool)] = dev.projects.map { ("project:" + $0.id, $0.name, false) } + org.folders.map { ($0.id, $0.name, true) }
        for s in dev.sessions.sorted(by: { $0.updatedAt > $1.updatedAt }) where seen.insert(s.repoKey).inserted {
            out.append((s.repoKey, org.name(of: s.repoKey, fallback: s.repoName.isEmpty ? "기타" : s.repoName), false))
        }
        return out.map { (key: $0.0, name: $0.1, custom: $0.2) }
    }

    func row(_ s: DevSession, showRepo: Bool, parentTitle: String? = nil) -> some View {
        actions(DevSessionRow(session: s, showRepo: showRepo, pinned: dev.org.isPinned(s.id), parentTitle: parentTitle), s)
    }

    func treeRow(_ r: DevTree.Row, showRepo: Bool, onToggle: ((String) -> Void)? = nil) -> some View {
        let toggle: (String) -> Void = onToggle ?? { toggleTree($0) }
        return actions(DevTreeRowView(row: r, showRepo: showRepo, pinned: dev.org.isPinned(r.id), parentTitle: r.detachedParent.map(parentTitle),
                                      onToggle: { withAnimation(.snappy) { toggle(r.id) } }, onSelect: { router.devSession = r.id }), r.session, wrapInSelectButton: false)
    }

    @ViewBuilder func actions<V: View>(_ content: V, _ s: DevSession, wrapInSelectButton: Bool = true) -> some View {
        let selected = router.devSession == s.id
        let rowView = Group {
            if wrapInSelectButton { Button { router.devSession = s.id } label: { content.frame(maxWidth: .infinity, alignment: .leading).contentShape(.rect) }.buttonStyle(.plain) }
            else { content }
        }
        let base = rowView
            .listRowBackground(
                RoundedRectangle(cornerRadius: 8, style: .continuous).fill(selected ? Color.accentColor.opacity(0.13) : .clear)
                    .overlay(alignment: .leading) { if selected { RoundedRectangle(cornerRadius: 2).fill(Color.accentColor).frame(width: 3).padding(.vertical, 6) } }
                    .padding(.horizontal, 4)
            ).contextMenu { rowMenu(s) }
        #if os(iOS)
        let withSwipe = base
            .swipeActions(edge: .leading) { Button { Task { await dev.pin(s.id, !dev.org.isPinned(s.id)) } } label: { Label(dev.org.isPinned(s.id) ? "고정 해제" : "고정", systemImage: dev.org.isPinned(s.id) ? "pin.slash" : "pin") }.tint(.orange) }
            .swipeActions(edge: .trailing) { Button { Task { await dev.archive([s.id], !dev.org.isArchived(s.id)) } } label: { Label(dev.org.isArchived(s.id) ? "꺼내기" : "보관", systemImage: dev.org.isArchived(s.id) ? "tray.and.arrow.up" : "archivebox") }.tint(.gray) }
        if allowDragReorder { withSwipe.draggable(s.id) } else { withSwipe }
        #else
        base.draggable(s.id)
        #endif
    }

    @ViewBuilder func folderMenu(_ g: RepoGroup) -> some View {
        Button("이름 바꾸기", systemImage: "pencil") { naming = Naming(title: "폴더 이름 바꾸기", text: g.name, key: g.key) }
        Button("이 폴더만 보기", systemImage: "line.3.horizontal.decrease") { folderFilter = g.key }
        if !g.all.isEmpty { Button("모두 보관", systemImage: "archivebox") { Task { await dev.archive(g.all.map(\.id), true) } } }
        if g.custom { Button("폴더 지우기 (세션은 원래 자리로)", systemImage: "trash", role: .destructive) { if folderFilter == g.key { folderFilter = "" }; Task { await dev.deleteFolder(g.key) } } }
    }

    @ViewBuilder func rowMenu(_ s: DevSession) -> some View {
        Button("열기", systemImage: "arrow.right.circle") { router.devSession = s.id }
        if supportsMultiWindow { Button("새 창에서 열기", systemImage: "macwindow.badge.plus") { openWindow(id: "detached", value: DetachedWindowTarget.devSession(s.id)) } }
        Button("이름 바꾸기", systemImage: "pencil") { naming = Naming(title: "세션 이름 바꾸기", text: s.title, key: nil, renameSession: s.id) }
        if s.parentId == nil && s.confined != true {
            if let pid = dev.projectId(of: s) {
                let isMain = dev.isProjectMain(s)
                Button(isMain ? "메인 세션 해제" : "\(dev.project(pid)?.name ?? "프로젝트") 메인 세션으로 지정", systemImage: isMain ? "star.slash" : "star") {
                    Task { if !(await dev.setProjectMain(pid, sessionId: isMain ? nil : s.id)) { store.toast = dev.error ?? "메인 세션 설정을 바꾸지 못했어요." } }
                }
            } else {
                let sameHostProjects = dev.projects.filter { $0.host == s.host }
                if !sameHostProjects.isEmpty {
                    Menu("프로젝트 메인 세션으로 지정", systemImage: "star") {
                        ForEach(sameHostProjects) { p in Button(p.name, systemImage: "square.stack.3d.up") { Task { if !(await dev.setProjectMain(p.id, sessionId: s.id)) { store.toast = dev.error ?? "메인 세션으로 지정하지 못했어요." } } } }
                    }
                }
            }
        }
        Button(dev.org.isPinned(s.id) ? "고정 해제" : "상단 고정", systemImage: dev.org.isPinned(s.id) ? "pin.slash" : "pin") { Task { await dev.pin(s.id, !dev.org.isPinned(s.id)) } }
        Menu("프로젝트·폴더로 옮기기", systemImage: "folder") {
            let here = dev.groupKey(of: s, in: index)
            ForEach(folderChoices, id: \.key) { f in
                Button {
                    Task {
                        if f.key.hasPrefix("project:") { await dev.setProject([s.id], projectId: String(f.key.dropFirst(8))) }
                        else { await dev.move([s.id], to: f.key == s.repoKey ? nil : f.key) }
                    }
                } label: { Label(f.name, systemImage: here == f.key ? "checkmark" : (f.key.hasPrefix("project:") ? "square.stack.3d.up" : (f.custom ? "folder.fill" : "folder"))) }
            }
            Divider(); Button("새 폴더…", systemImage: "folder.badge.plus") { naming = Naming(title: "새 폴더", text: "", sessions: [s.id]) }
        }
        Button(dev.org.isArchived(s.id) ? "보관함에서 꺼내기" : "보관하기", systemImage: dev.org.isArchived(s.id) ? "tray.and.arrow.up" : "archivebox") { Task { await dev.archive([s.id], !dev.org.isArchived(s.id)) } }
        Divider()
        Button("세션 ID 복사", systemImage: "doc.on.doc") { Clipboard.copy(s.id) }
        if s.canStop { Button("멈추기", systemImage: "stop.fill") { Task { await dev.stop(s.id) } } }
        if s.deletable == true { Button("지우기", systemImage: "trash", role: .destructive) { pendingDeleteSession = s } }
    }
}

// MARK: - Supporting Row & Badge Views

struct RepoHeader: View {
    @Environment(DevStore.self) private var dev
    var name: String; var sessions: [DevSession]; var custom = false; var project: DevProject? = nil
    var onNew: ((String) -> Void)? = nil; var onEdit: ((DevProject) -> Void)? = nil
    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: project != nil ? "square.stack.3d.up.fill" : (custom ? "folder.fill.badge.person.crop" : "folder.fill")).foregroundStyle(.tint)
            Text(name).font(.headline).lineLimit(1).layoutPriority(2)
            if let project {
                let running = sessions.filter(\.isBusy).count
                let groupAskIds = Set(sessions.flatMap { dev.openAsks(for: $0.id).map(\.id) })
                let askCnt = !groupAskIds.isEmpty ? groupAskIds.count : sessions.filter { $0.openAskCount > 0 }.count
                if running == 0 && askCnt == 0 { Text(project.repoNames.joined(separator: " · ")).font(.caption2).foregroundStyle(.secondary).lineLimit(1) }
                if running > 0 { Pill(text: "진행 \(running)", tint: .green) }
                if askCnt > 0 { Pill(text: "질문 \(askCnt)", symbol: "questionmark.bubble.fill", tint: .teal) }
                if dev.projects.contains(where: { $0.mainSessionId != nil }) && project.mainSessionId == nil { Pill(text: "메인 없음", symbol: "star", tint: .orange) }
            } else { ForEach(Array(Set(sessions.map(\.host))).sorted(), id: \.self) { HostBadge(hostId: $0) } }
            Spacer(minLength: 4)
            let prs = sessions.compactMap(\.pr).filter { $0.state == "OPEN" }
            if !prs.isEmpty { Pill(text: "PR \(prs.count)", symbol: "arrow.triangle.pull", tint: .purple) }
            Text("\(sessions.count)").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            if let project {
                Button { onEdit?(project) } label: { Image(systemName: "gearshape") }.buttonStyle(.borderless).accessibilityLabel("프로젝트 설정").help("프로젝트 설정")
                Button { onNew?(project.id) } label: { Image(systemName: "plus.circle.fill") }.buttonStyle(.borderless).accessibilityLabel("이 프로젝트에서 새 세션").help("이 프로젝트에서 새 세션")
            }
        }
    }
}

struct HostBadge: View {
    @Environment(DevStore.self) private var dev; var hostId: String
    var body: some View {
        let h = dev.host(hostId)
        Text(h?.label ?? hostId).font(.caption2.weight(.semibold)).padding(.horizontal, 6).padding(.vertical, 2)
            .foregroundStyle(h?.online == false ? Color.secondary : (hostId == "server" ? Color.indigo : Color.teal))
            .background(Capsule().fill((hostId == "server" ? Color.indigo : Color.teal).opacity(h?.online == false ? 0.06 : 0.14)))
    }
}

struct DevSessionRow: View {
    @Environment(DevStore.self) private var dev
    var session: DevSession; var showRepo: Bool; var pinned = false; var parentTitle: String? = nil
    var treeWorking = false; var treePill: Pill? = nil; var treeWorkingCount: Int = 0; var subStyle = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let fast = session.usageLimit != nil || (session.isMirrored && session.isRunning) || session.updatedAt.timeIntervalSinceNow > -3600
        TimelineView(.periodic(from: .now, by: fast ? 30 : 300)) { ctx in
            content(session.phase(now: ctx.date), label: session.phaseLabel(now: ctx.date), now: ctx.date)
        }
    }

    func content(_ phase: DevPhase, label: String, now: Date) -> some View {
        let askCount = dev.openAskCount(for: session), openAsk = askCount > 0 ? dev.latestOpenAsk(for: session) : nil
        let selfWorking = session.isWorkingLike(now: now), rolledUpLive = treeWorking && phase == .idle
        let live = treeWorking && (phase == .working || rolledUpLive || selfWorking)
        let dotColor: Color = (askCount > 0 && (session.waiting == nil || session.waiting?.isOwnerAsk == true)) ? .teal : (rolledUpLive ? .green : phase.color)
        let stateColor: Color = rolledUpLive ? .green : phase.color

        return HStack(alignment: .top, spacing: subStyle ? 8 : 10) {
            ZStack(alignment: .bottomTrailing) {
                AgentBadge(vendor: session.vendor, size: subStyle ? 26 : 34)
                if phase != .idle || askCount > 0 || rolledUpLive { DevLiveDot(color: dotColor, size: subStyle ? 8 : 10, pulsing: live && !reduceMotion) }
            }
            VStack(alignment: .leading, spacing: subStyle ? 2 : 3) {
                HStack(spacing: 6) {
                    if pinned { Image(systemName: "pin.fill").font(.caption2).foregroundStyle(.orange) }
                    if dev.isProjectMain(session) { Pill(text: "메인", symbol: "star.fill", tint: Color(red: 0.80, green: 0.54, blue: 0.0)) }
                    Text(session.title).font(subStyle ? .subheadline.weight(.medium) : .subheadline.weight(.semibold)).lineLimit(1).layoutPriority(1)
                    if askCount > 0 { Pill(text: askCount > 1 ? "질문 \(askCount)" : "질문", symbol: "questionmark.bubble.fill", tint: .teal) }
                    Spacer(minLength: 4)
                    if subStyle {
                        if selfWorking {
                            HStack(spacing: 4) { ProgressView().controlSize(.mini); Text("작업 중") }.font(.caption2.weight(.semibold)).foregroundStyle(.green)
                                .padding(.horizontal, 7).padding(.vertical, 2).background(Capsule().fill(Color.green.opacity(0.14))).fixedSize().layoutPriority(2)
                        } else if phase == .idle && askCount == 0 { Image(systemName: "checkmark.circle").font(.caption2).foregroundStyle(.tertiary).accessibilityLabel("쉬는 중") }
                    }
                    Text(session.updatedAt.shortLabel).font(.caption2).foregroundStyle(.secondary).monospacedDigit().fixedSize().layoutPriority(2)
                }
                if let parentTitle { Text("↳ \(parentTitle)").font(.caption2).foregroundStyle(.secondary).lineLimit(1) }
                Text(meta).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                if askCount > 0, let ask = openAsk {
                    let prefix = (ask.sessionId != nil && ask.sessionId != session.id) ? "\(ask.askerTitle ?? ask.sessionId.flatMap { dev.session($0)?.title } ?? "하위 세션"): " : ""
                    Text("답변 필요 · \(prefix)\(ask.question)\(askCount > 1 ? " 외 \(askCount - 1)건" : "")").font(.caption.weight(.medium)).foregroundStyle(.teal).lineLimit(1)
                } else if let w = session.waiting {
                    let kindLabel = w.isOwnerAsk ? "에이전트 질문" : (w.isProposal ? "하위 세션 제안" : "허락 요청")
                    Text("확인 필요 · \(kindLabel): \(w.title)\(w.count > 1 ? " 외 \(w.count - 1)건" : "")").font(.caption.weight(.medium)).foregroundStyle(w.isOwnerAsk ? .teal : .orange).lineLimit(1)
                } else {
                    let icon = Text(Image(systemName: rolledUpLive ? "bolt.fill" : phase.symbol)).foregroundStyle(stateColor)
                    let status = Text(" \(rolledUpLive ? "작업 중" : label)").fontWeight(.semibold).foregroundStyle(stateColor)
                    let summary = Text(" · \(session.displayLine)").foregroundStyle(.secondary)
                    Text("\(icon)\(status)\(summary)").font(.caption).lineLimit(1)
                }
                if hasBadges {
                    TodoFlow(spacing: 5, lineSpacing: 4) {
                        mergedSubsessionPill
                        if session.resumable == true && !session.isBusy { Pill(text: "재개 가능", symbol: "arrow.clockwise", tint: .blue) }
                        DevSessionUsageBadge(sessionId: session.id)
                        if session.participants.count > 1 { ParticipantStack(models: session.participants, fallback: session.vendor, size: 16) }
                        if let pr = session.pr { PRBadge(pr: pr) }
                        if let n = session.unreadMessages, n > 0 { Pill(text: "메시지 \(n)", symbol: "envelope.fill", tint: .orange) }
                        if let subs = session.subagents, !subs.isEmpty { Pill(text: "서브에이전트 \(subs.count)", symbol: "person.2") }
                    }
                }
            }
        }.padding(.vertical, 4)
    }

    var meta: String {
        var parts = [dev.host(session.host)?.label ?? session.host, DevListView.sourceName(session.source)]
        if showRepo, !session.repoName.isEmpty { parts.append(session.repoName) }
        if let b = session.branch, !b.isEmpty, b != "main" { parts.append(b) }
        return parts.joined(separator: " · ")
    }
    var work: DevWorkProgress? { dev.workProgress(of: session) }
    @ViewBuilder var mergedSubsessionPill: some View {
        if let treePill, let w = work {
            if treeWorkingCount > 0 { Pill(text: "완료 \(w.done)/\(w.total) · 작업 중 \(treeWorkingCount)", symbol: "arrow.turn.down.right", tint: .green) }
            else if w.done > 0 { Pill(text: "완료 \(w.done)/\(w.total)", symbol: "arrow.turn.down.right", tint: w.failed ? .red : w.busy ? .purple : (w.done == w.total ? .green : .orange)) }
            else { treePill }
        } else if let treePill { treePill }
        else if let w = work { Pill(text: "하위 \(w.done)/\(w.total)", symbol: "point.3.connected.trianglepath.dotted", tint: w.busy ? .purple : w.failed ? .red : w.done < w.total ? .orange : .green) }
    }
    var hasBadges: Bool {
        work != nil || (session.resumable == true && !session.isBusy) || dev.usageForSession(session.id) != nil
            || treePill != nil || session.participants.count > 1 || session.pr != nil || (session.unreadMessages ?? 0) > 0 || !(session.subagents ?? []).isEmpty
    }
}

struct DevTreeRowView: View {
    var row: DevTree.Row; var showRepo: Bool; var pinned: Bool; var parentTitle: String?; var onToggle: () -> Void; var onSelect: (() -> Void)? = nil
    static let column: CGFloat = 18
    static let railOrigin: CGFloat = 16 + 4 + 17 - DevTreeRowView.column / 2

    var body: some View {
        if row.depth == 0 { HStack(alignment: .top, spacing: 4) { disclosure(height: 42); rowContent(subStyle: false) } }
        else {
            let lead = Self.railOrigin + CGFloat(row.depth) * Self.column
            HStack(alignment: .top, spacing: 0) {
                Color.clear.frame(width: lead, height: 1)
                HStack(alignment: .top, spacing: 2) { rowContent(subStyle: true); if row.childCount > 0 { disclosure(height: 34) } }
                    .padding(.leading, 8).padding(.trailing, 4).padding(.vertical, 2)
                    .background(Color.primary.opacity(0.035), in: .rect(cornerRadius: 12, style: .continuous))
            }
            .background(alignment: .topLeading) {
                DevTreeRails(depth: row.depth, ancestorHasNext: row.ancestorHasNext, isLast: row.isLastSibling, origin: Self.railOrigin, column: Self.column, elbowY: 19)
                    .fill(Color.secondary.opacity(0.4)).accessibilityHidden(true)
            }
        }
    }

    @ViewBuilder private func rowContent(subStyle: Bool) -> some View {
        let rv = DevSessionRow(session: row.session, showRepo: showRepo, pinned: pinned, parentTitle: parentTitle, treeWorking: row.isEffectivelyWorking,
                               treePill: Self.pill(for: row), treeWorkingCount: row.workingBelowCount, subStyle: subStyle)
        if let onSelect { Button(action: onSelect) { rv.frame(maxWidth: .infinity, alignment: .leading).contentShape(.rect) }.buttonStyle(.plain) } else { rv }
    }

    private func disclosure(height: CGFloat) -> some View {
        Button(action: onToggle) { Image(systemName: row.collapsed ? "chevron.right" : "chevron.down").font(.caption2.weight(.bold)).foregroundStyle(.secondary).frame(width: 16, height: height).contentShape(.rect) }
            .buttonStyle(.borderless).opacity(row.childCount > 0 ? 1 : 0).disabled(row.childCount == 0)
            .accessibilityLabel(row.collapsed ? "하위 세션 펼치기" : "하위 세션 접기").help(row.collapsed ? "하위 세션 \(row.childCount)개 펼치기" : "하위 세션 접기")
    }

    static func pill(for r: DevTree.Row) -> Pill? {
        guard r.childCount > 0 else { return nil }
        if r.workingBelowCount > 0 { return Pill(text: "하위 \(r.childCount) · 작업 중 \(r.workingBelowCount)", symbol: "arrow.turn.down.right", tint: .green) }
        if r.session.isWorkingLike { return Pill(text: "작업 중 · 하위 \(r.childCount)", symbol: "arrow.turn.down.right", tint: .green) }
        if r.collapsed {
            let w = r.activeBelowCount
            return w > 0 ? Pill(text: "하위 \(r.childCount) · 확인 \(w)", symbol: "arrow.turn.down.right", tint: .orange) : Pill(text: "하위 \(r.childCount)", symbol: "arrow.turn.down.right", tint: .secondary)
        }
        return nil
    }
}

struct DevTreeRails: Shape {
    var depth: Int; var ancestorHasNext: [Bool]; var isLast: Bool; var origin: CGFloat; var column: CGFloat; var elbowY: CGFloat; var lineWidth: CGFloat = 1
    func path(in rect: CGRect) -> Path {
        var p = Path(); guard depth > 0 else { return p }
        let top = rect.minY - 4, bottom = rect.maxY + 4
        func lineX(_ col: Int) -> CGFloat { origin + CGFloat(col) * column + column / 2 - lineWidth / 2 }
        for col in 0..<(depth - 1) where col < ancestorHasNext.count && ancestorHasNext[col] { p.addRect(CGRect(x: lineX(col), y: top, width: lineWidth, height: bottom - top)) }
        let x = lineX(depth - 1), elbow = min(elbowY, rect.midY)
        p.addRect(CGRect(x: x, y: top, width: lineWidth, height: (isLast ? elbow + lineWidth / 2 : bottom) - top))
        p.addRect(CGRect(x: x, y: elbow - lineWidth / 2, width: max(0, origin + CGFloat(depth) * column - x), height: lineWidth))
        return p
    }
}

struct DevLiveDot: View {
    var color: Color; var size: CGFloat = 10; var pulsing = false
    var body: some View {
        let dot = Circle().fill(color).frame(width: size, height: size).overlay(Circle().stroke(.background, lineWidth: 2))
        if pulsing { dot.phaseAnimator([1.0, 0.45]) { v, o in v.opacity(o) } animation: { _ in .easeInOut(duration: 0.9) } } else { dot }
    }
}

struct PRBadge: View {
    var pr: DevPRBadge
    var body: some View { Pill(text: "#\(pr.number)", symbol: symbol, tint: tint) }
    var symbol: String { if pr.state == "MERGED" { return "arrow.triangle.merge" }; switch pr.checks { case "success": return "checkmark.circle.fill"; case "failure": return "xmark.circle.fill"; case "pending": return "clock.fill"; default: return "arrow.triangle.pull" } }
    var tint: Color { if pr.state == "MERGED" { return .purple }; if pr.state == "CLOSED" { return .secondary }; switch pr.checks { case "success": return .green; case "failure": return .red; case "pending": return .orange; default: return .blue } }
}

struct ParticipantStack: View {
    @Environment(DevStore.self) private var dev
    var models: [String]; var fallback: Vendor; var size: CGFloat = 26
    var body: some View {
        let vendors = uniqueVendors
        ZStack(alignment: .leading) { ForEach(Array(vendors.enumerated()), id: \.offset) { i, v in AgentBadge(vendor: v, size: size).offset(x: CGFloat(i) * size * 0.55) } }
            .frame(width: size + CGFloat(max(0, vendors.count - 1)) * size * 0.55, alignment: .leading)
    }
    var uniqueVendors: [Vendor] {
        var out: [Vendor] = []; for m in models { let v = dev.model(m)?.vendor ?? Vendor.of(model: m); if !out.contains(v) { out.append(v) } }
        return out.isEmpty ? [fallback] : out
    }
}

private extension View {
    @ViewBuilder func horizontalSectionMarginsZero() -> some View {
        #if os(iOS)
        self.listSectionMargins(.horizontal, 0)
        #else
        self
        #endif
    }
}

extension DevPhase {
    var color: Color { switch self { case .needsYou: .orange; case .working: .green; case .waitingOnWork: .blue; case .rateLimited: .orange; case .failed: .red; case .idle: .secondary } }
    var symbol: String { switch self { case .needsYou: "hand.raised.fill"; case .working: "bolt.fill"; case .waitingOnWork: "hourglass"; case .rateLimited: "hourglass.badge.exclamationmark"; case .failed: "exclamationmark.triangle.fill"; case .idle: "checkmark.circle" } }
    var detail: String {
        switch self {
        case .needsYou: "에이전트가 답을 기다려요."
        case .working: "에이전트가 일하고 있어요. 보내는 메시지는 대기열에 들어가요."
        case .waitingOnWork: "빌드·검수 같은 작업이 끝나면 에이전트가 알아서 이어서 해요."
        case .rateLimited: "프로바이더 사용 한도에 걸려 리셋을 기다리고 있어요."
        case .failed: "마지막 답이 오류로 끝났어요. 다시 보내면 이어서 해요."
        case .idle: "지금 돌고 있는 작업이 없어요."
        }
    }
}

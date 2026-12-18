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
    /// Project the next new session starts in (set by a project header's "+").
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
            if isDesktopSplitShell {
                // In SplitRoot (Mac & regular iPad), AppSidebar already IS the session tree — render detail directly!
                desktopDetail
            } else if useSplit {
                split
            } else {
                stack
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { w in
            if envDetailWidth == nil, w > 0 { detailWidth = w }
        }
        .sheet(isPresented: $newSession, onDismiss: {
            // Present Fan-out compare only after NewSessionSheet finishes dismissing (avoids iOS sheet race).
            if let pending = pendingFanoutId {
                pendingFanoutId = nil
                activeFanoutId = pending
            }
        }) {
            NewSessionSheet(
                opened: { id in router.devSession = id },
                openedFanout: { fid in pendingFanoutId = fid },
                initialProjectId: newSessionProject
            )
        }
        .onChange(of: newSession) { _, open in if !open { newSessionProject = nil } }
        .sheet(isPresented: $showPrune) { WorktreePruneSheet() }
        .sheet(isPresented: $showIssues) { IssuesDrawerSheet() }
        .sheet(item: Binding(
            get: { activeFanoutId.map(RoomRef.init) },
            set: { activeFanoutId = $0?.id }
        )) { ref in
            DevFanoutCompareView(fanoutId: ref.id)
        }
        .onChange(of: router.sheetDismissToken) { _, _ in
            newSession = false
            showPrune = false
            showIssues = false
            activeFanoutId = nil
            pendingFanoutId = nil
        }
        .onAppear { consumePendingNewSession() }
        .onChange(of: isActiveTab) { _, _ in consumePendingNewSession() }
        .onChange(of: router.pendingNewDevSession) { _, _ in consumePendingNewSession() }
        .onChange(of: router.refreshTrigger) { _, _ in
            // When a session is active, DevSessionView handles ⌘R for that session without firing a duplicate full reload.
            guard isActiveTab, router.devSession == nil else { return }
            Task { await dev.reload() }
        }
    }

    private func consumePendingNewSession() {
        guard isActiveTab, router.pendingNewDevSession else { return }
        router.pendingNewDevSession = false
        newSession = true
    }

    var stack: some View {
        NavigationStack {
            DevListView(newSession: $newSession, showPrune: $showPrune, showIssues: $showIssues, activeFanoutId: $activeFanoutId, newSessionProject: $newSessionProject, embedded: false)
                .reservesTabBar()
                .navigationDestination(item: Binding(get: { router.devSession.map(RoomRef.init) }, set: { router.devSession = $0?.id })) { ref in
                    DevSessionView(sessionId: ref.id, onOpenFanout: { activeFanoutId = $0 }).id(ref.id)
                }
        }
    }

    /// Desktop detail pane when embedded inside `SplitRoot` (left `AppSidebar` already hosts the full session tree).
    var desktopDetail: some View {
        NavigationStack {
            if let id = router.devSession {
                DevSessionView(sessionId: id, onOpenFanout: { activeFanoutId = $0 }, hasListColumn: false).id(id)
            } else {
                DevOverview(newSession: $newSession, showPrune: $showPrune, showIssues: $showIssues, activeFanoutId: $activeFanoutId, newSessionProject: $newSessionProject)
            }
        }
        .frame(minWidth: 0, maxWidth: .infinity)
    }

    /// List + session side by side (no nested split view: it squeezes the detail column on the Mac).
    /// On iPadOS, keep the left DevListView out of a nested NavigationStack so its toolbar/search never hoists over the right pane.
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
                if let id = router.devSession { DevSessionView(sessionId: id, onOpenFanout: { activeFanoutId = $0 }, hasListColumn: true).id(id) }
                else { DevOverview(newSession: $newSession, showPrune: $showPrune, showIssues: $showIssues, activeFanoutId: $activeFanoutId, newSessionProject: $newSessionProject) }
            }
            .frame(minWidth: 0, maxWidth: .infinity)
        }
        .frame(minWidth: 0, maxWidth: .infinity)
    }
}

/// Shown on wide screens before a session is picked: a calm quick-start. One prompt card launches a session, one
/// status line sums up the fleet, and only sections that hold something right now appear below (more than one Mac,
/// open questions, attention items, orchestration trees, fan-out comparisons, working trees).
struct DevOverview: View {
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.usageSceneId) private var usageSceneId
    @Binding var newSession: Bool
    @Binding var showPrune: Bool
    @Binding var showIssues: Bool
    @Binding var activeFanoutId: String?
    @Binding var newSessionProject: String?
    @State private var showProvidersInfo = false
    @State private var quickPrompt = ""
    @State private var target: LaunchTarget?
    @State private var modelId: String?
    @State private var useWorktree = false
    @State private var launching = false
    @State private var launchError: String?
    @FocusState private var promptFocused: Bool

    /// Where a quick-launched session starts: a 개발 탭 project, or a plain repository on one Mac.
    enum LaunchTarget: Hashable {
        case project(String)
        case repo(host: String, path: String)
    }

    var body: some View {
        ScrollView {
            TimelineView(.periodic(from: .now, by: 30)) { ctx in
                let stats = dev.fleetStats(now: ctx.date)
                let attn = dev.effectiveAttention
                let openAsks = dev.effectiveOpenAsks
                let shownAskIds = Set(openAsks.map(\.id))
                let remainingAttn = attn.items.filter { !($0.kind == .ownerAsk && $0.refId.map(shownAskIds.contains) == true) }
                let orchs = dev.orchestrationGroups
                let activeFanouts = FanoutMergePolicy.visibleFanouts(dev.fanouts, maxSettled: 2)
                let workingTree = DevTree.workingTrees(in: dev.sessions.filter { !dev.org.isArchived($0.id) }, now: ctx.date)
                VStack(alignment: .leading, spacing: 28) {
                    hero
                    quickLaunchCard
                    statusStrip(stats: stats, working: workingTree.roots.count)

                    if dev.hosts.count > 1 { hostsSection(stats) }

                    // Open owner questions ("확인이 필요해요") — answer inline or open the session
                    if !openAsks.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            sectionHeader("확인이 필요해요 \(openAsks.count)", symbol: "questionmark.bubble.fill", tint: .teal)
                            ForEach(openAsks.prefix(5)) { ask in
                                OwnerAskCard(ask: ask, sessionId: ask.sessionId ?? "", compact: true, showOpenSession: true)
                            }
                        }
                    }

                    // Unified Needs-You queue (excluding asks already shown inline above)
                    if !remainingAttn.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack {
                                sectionHeader("확인 필요 \(remainingAttn.count)", symbol: "hand.raised.fill", tint: .orange)
                                if attn.counts.snoozed > 0 { Pill(text: "미룸 \(attn.counts.snoozed)", tint: .secondary) }
                                Spacer()
                                if remainingAttn.count > 6 {
                                    Button("모두 보기") { router.openInbox() }
                                        .font(.caption.weight(.semibold)).buttonStyle(.borderless)
                                }
                            }
                            ForEach(remainingAttn.prefix(6)) { item in
                                DevAttentionRow(item: item)
                                    .padding(12)
                                    .card(cornerRadius: 16, tint: item.urgent ? .orange : nil)
                            }
                        }
                    }

                    // Orchestration tree (coordinator → workers)
                    if !orchs.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            sectionHeader("작업 묶음 \(orchs.count)", symbol: "point.3.connected.trianglepath.dotted", tint: .purple)
                            ForEach(orchs.prefix(4)) { g in
                                DevOrchestrationCard(coordinator: g.coordinator, summary: g.summary, workers: g.workers)
                            }
                        }
                    }

                    // Worktree fan-out races: all undecided groups + up to 2 recent settled ones
                    if !activeFanouts.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            sectionHeader("병렬 비교 \(activeFanouts.count)", symbol: "rectangle.split.2x1", tint: .indigo)
                            ForEach(activeFanouts) { g in
                                Button { activeFanoutId = g.id } label: {
                                    HStack(spacing: 10) {
                                        Image(systemName: "rectangle.split.2x1.fill").foregroundStyle(.indigo)
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(g.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                                            Text("\(g.variants.count)개 에이전트 · \(g.statusLabel)").font(.caption).foregroundStyle(.secondary)
                                        }
                                        Spacer()
                                        Pill(text: "나란히 비교", tint: .indigo)
                                    }
                                    .padding(12)
                                    .contentShape(.rect)
                                    .card(cornerRadius: 16, tint: .indigo)
                                }
                                .buttonStyle(.plain)
                                .desktopHoverLift(cornerRadius: 16)
                            }
                        }
                    }

                    // Working trees, main sessions only: a parent counts when it or anything below it works.
                    if !workingTree.roots.isEmpty {
                        let rows = workingTree.rows(collapsed: workingTree.parentIds, now: ctx.date)
                        VStack(alignment: .leading, spacing: 10) {
                            sectionHeader("작업 중 \(workingTree.roots.count)", symbol: "bolt.fill", tint: .green)
                            ForEach(rows.prefix(6)) { r in
                                Button { router.devSession = r.id } label: {
                                    DevSessionRow(session: r.session, showRepo: true, pinned: dev.org.isPinned(r.id),
                                                  treeWorking: r.isEffectivelyWorking, treePill: DevTreeRowView.pill(for: r),
                                                  treeWorkingCount: r.workingBelowCount)
                                        .padding(.horizontal, 12).padding(.vertical, 6)
                                        .contentShape(.rect)
                                        .card(cornerRadius: 16)
                                }
                                .buttonStyle(.plain)
                                .desktopHoverLift(cornerRadius: 16)
                            }
                            if rows.count > 6 {
                                Text("외 \(rows.count - 6)개는 목록의 작업 중에서 볼 수 있어요")
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
                .padding(.horizontal, 28).padding(.top, 48).padding(.bottom, 28)
                .frame(maxWidth: 720, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: .top)
            }
        }
        .onAppear {
            #if os(macOS)
            if !newSession && !showPrune && !showIssues && activeFanoutId == nil {
                promptFocused = true
            }
            #endif
        }
        #if os(iOS)
        // DevListView's splitInlineHeader already displays "개발" on iPad split; suppress a duplicate large bar title here.
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        #else
        .navigationTitle("개발")
        #endif
    }

    // MARK: Hero

    private var hero: some View {
        let vendors = Vendor.activeHeaderVendors(from: dev.models)
        let working = !dev.running.isEmpty
        return HStack(alignment: .center, spacing: 18) {
            ZStack {
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .fill(Color.accentColor.opacity(0.12))
                    .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(Color.accentColor.opacity(0.22), lineWidth: 1))
                Image(systemName: working ? "sparkles" : "terminal.fill")
                    .font(.system(size: 28, weight: .semibold))
                    .foregroundStyle(.tint)
                    .symbolEffect(.pulse, options: .repeating, isActive: working)
            }
            .frame(width: 68, height: 68)
            .glassEffect(.regular, in: .rect(cornerRadius: 18))
            .help(working ? "에이전트 \(dev.running.count)개가 열심히 일하고 있어요" : "새 개발 작업을 기다리고 있어요")

            VStack(alignment: .leading, spacing: 8) {
                Button { showProvidersInfo.toggle() } label: {
                    HStack(spacing: 6) {
                        ForEach(vendors, id: \.self) { v in AgentLogo(vendor: v, size: 16).help(v.label) }
                        Text("멀티모델 하네스 · \(vendors.count)개 프로바이더")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)
                    }
                    .opacity(0.92)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("사용 가능한 AI: \(vendors.map(\.label).joined(separator: ", "))")
                .popover(isPresented: $showProvidersInfo) {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("사용 가능한 AI").font(.headline)
                        ForEach(vendors, id: \.self) { v in
                            let modelCount = dev.models.filter { ($0.vendor == .gemini ? .agy : $0.vendor) == v }.count
                            HStack(spacing: 8) {
                                AgentLogo(vendor: v, size: 18)
                                Text(v.label).font(.subheadline)
                                Spacer(minLength: 12)
                                Text(modelCount > 0 ? "\(modelCount)개 모델" : "연결됨")
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                    .padding(14)
                    .presentationCompactAdaptation(.popover)
                }
                Text("무엇을 만들까요?")
                    .font(.title.weight(.semibold))
                Text(dev.running.isEmpty
                     ? "한 번 지시하면 하위 세션으로 나눠 병렬 작업하고 교차 검수해요."
                     : "지금 에이전트 \(dev.running.count)개가 작업을 진행하고 있어요.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
        }
    }

    // MARK: Quick launch

    private var quickLaunchCard: some View {
        VStack(alignment: .leading, spacing: 14) {
            TextField("새 기능 구현, 버그 수정, 리팩토링을 지시해 보세요…", text: $quickPrompt, axis: .vertical)
                .textFieldStyle(.plain)
                .font(.body)
                .lineLimit(3...10)
                .focused($promptFocused)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) {
                    targetMenu; modelMenu; worktreePill
                    Spacer(minLength: 8)
                    detailButton; startButton
                }
                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 8) { targetMenu; modelMenu; worktreePill }
                    HStack(spacing: 8) { Spacer(minLength: 0); detailButton; startButton }
                }
                VStack(alignment: .leading, spacing: 8) {
                    targetMenu
                    HStack(spacing: 8) { modelMenu; worktreePill }
                    HStack(spacing: 8) { Spacer(minLength: 0); detailButton; startButton }
                }
            }
            if let launchError {
                HStack(spacing: 8) {
                    Label(launchError, systemImage: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundStyle(.orange)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button {
                        withAnimation(.snappy) { self.launchError = nil }
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(.secondary)
                            .frame(width: 20, height: 20)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("오류 닫기")
                }
            }
        }
        .padding(16)
        .glassEffect(.regular, in: .rect(cornerRadius: 22))
        .overlay(
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .strokeBorder(promptFocused ? Color.accentColor.opacity(0.45) : Color.primary.opacity(0.08), lineWidth: 1)
                .allowsHitTesting(false)
        )
        .animation(.snappy(duration: 0.18), value: promptFocused)
        .onChange(of: quickPrompt) { _, _ in if launchError != nil { launchError = nil } }
        .onChange(of: target) { _, _ in if launchError != nil { launchError = nil } }
    }

    private var targetMenu: some View {
        let t = resolvedTarget
        let isProject: Bool = { if case .project(_)? = t { return true } else { return false } }()
        return Menu {
            Picker("프로젝트 · 레포", selection: Binding<LaunchTarget?>(get: { resolvedTarget }, set: { pick($0) })) {
                if !dev.projects.isEmpty {
                    Section("프로젝트") {
                        ForEach(dev.projects) { p in
                            Label(p.name, systemImage: "square.stack.3d.up").tag(Optional(LaunchTarget.project(p.id)))
                        }
                    }
                }
                if !dev.repos.isEmpty {
                    Section("레포") {
                        ForEach(Array(dev.repos.enumerated()), id: \.offset) { _, r in
                            Label(repoLabel(r), systemImage: "folder").tag(Optional(LaunchTarget.repo(host: r.host ?? "server", path: r.path)))
                        }
                    }
                }
            }
            .pickerStyle(.inline)
        } label: {
            pillLabel {
                Image(systemName: isProject ? "square.stack.3d.up" : "folder").foregroundStyle(.secondary)
                Text(t.map(shortTargetName) ?? "레포 없음").lineLimit(1)
            }
        }
        .menuStyle(.button).buttonStyle(.plain)
        #if os(macOS)
        .menuIndicator(.hidden)
        #endif
        .fixedSize()
        .disabled(dev.projects.isEmpty && dev.repos.isEmpty)
        .help(t.map(targetName) ?? "시작할 프로젝트 또는 레포를 선택하세요")
        .accessibilityLabel("시작할 프로젝트 또는 레포")
    }

    private var modelMenu: some View {
        let m = resolvedModelId.flatMap { dev.model($0) }
        return Menu {
            Picker("모델", selection: Binding<String>(get: { resolvedModelId ?? "" }, set: { modelId = $0 })) {
                ForEach(dev.models) { model in Text(model.label).tag(model.id) }
            }
            .pickerStyle(.inline)
        } label: {
            pillLabel {
                if let m { AgentLogo(vendor: m.vendor, size: 14) }
                Text(m?.chipLabel ?? "모델 없음").lineLimit(1)
            }
        }
        .menuStyle(.button).buttonStyle(.plain)
        #if os(macOS)
        .menuIndicator(.hidden)
        #endif
        .fixedSize()
        .disabled(dev.models.isEmpty)
        .help(m?.label ?? "함께 일할 AI를 선택하세요")
        .accessibilityLabel("함께 일할 AI")
    }

    private var worktreePill: some View {
        Button { withAnimation(.snappy) { useWorktree.toggle() } } label: {
            HStack(spacing: 5) {
                Image(systemName: "arrow.triangle.branch")
                Text("워크트리")
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(useWorktree ? AnyShapeStyle(Color.accentColor) : AnyShapeStyle(.secondary))
            .padding(.horizontal, 10).padding(.vertical, 6)
            .background(Capsule().fill(useWorktree ? Color.accentColor.opacity(0.16) : Color.primary.opacity(0.06)))
            .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .fixedSize()
        .accessibilityValue(useWorktree ? "켜짐" : "꺼짐")
        .help("새 작업 트리에서 작업해요 (main은 그대로)")
    }

    private var detailButton: some View {
        Button("상세…") {
            if case .project(let pid)? = resolvedTarget { newSessionProject = pid }
            newSession = true
        }
        .font(.subheadline)
        .buttonStyle(.borderless)
        .fixedSize()
        .help("맥, 여러 AI, 병렬 비교, 첨부 파일까지 정해서 시작해요")
    }

    private var startButton: some View {
        Button { Task { await quickStart() } } label: {
            HStack(spacing: 6) {
                if launching { ProgressView().controlSize(.small) } else { Image(systemName: "arrow.up") }
                Text("시작")
            }
            .padding(.horizontal, 4)
        }
        .buttonStyle(.glassProminent)
        .keyboardShortcut(.return, modifiers: .command)
        .disabled(!canStart)
        .fixedSize()
        .help("세션 시작 (⌘↩)")
    }

    private func pillLabel<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        HStack(spacing: 5) {
            content()
            Image(systemName: "chevron.down").font(.caption2.weight(.semibold)).foregroundStyle(.tertiary)
        }
        .font(.caption.weight(.semibold))
        .padding(.horizontal, 10).padding(.vertical, 6)
        .background(Capsule().fill(Color.primary.opacity(0.06)))
        .contentShape(.capsule)
    }

    private var trimmedPrompt: String { quickPrompt.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var canStart: Bool { !trimmedPrompt.isEmpty && resolvedTarget != nil && resolvedModelId != nil && !launching }

    /// The picked target while it still exists; otherwise the first project, else the first repo on an online Mac.
    private var resolvedTarget: LaunchTarget? {
        if let target, isAvailable(target) { return target }
        if let p = dev.projects.first { return .project(p.id) }
        let online = Set(dev.hosts.filter(\.online).map(\.id))
        if let r = dev.repos.first(where: { online.contains($0.host ?? "server") }) ?? dev.repos.first {
            return .repo(host: r.host ?? "server", path: r.path)
        }
        return nil
    }

    /// The picked model; else a project's coordinator; else the first model the server offers.
    private var resolvedModelId: String? {
        if let modelId, dev.model(modelId) != nil { return modelId }
        if case .project(let pid)? = resolvedTarget, let coord = dev.project(pid)?.roles.coordinator, dev.model(coord) != nil { return coord }
        return dev.models.first?.id
    }

    private func isAvailable(_ t: LaunchTarget) -> Bool {
        switch t {
        case .project(let id): return dev.project(id) != nil
        case .repo(let host, let path): return dev.repos.contains { ($0.host ?? "server") == host && $0.path == path }
        }
    }

    private func targetName(_ t: LaunchTarget) -> String {
        switch t {
        case .project(let id):
            return dev.project(id)?.name ?? "프로젝트"
        case .repo(let host, let path):
            return dev.repos.first { ($0.host ?? "server") == host && $0.path == path }.map(repoLabel) ?? (path as NSString).lastPathComponent
        }
    }

    private func shortTargetName(_ t: LaunchTarget) -> String {
        let full = targetName(t)
        guard full.count > 26 else { return full }
        return "\(full.prefix(16))…\(full.suffix(8))"
    }

    private func repoLabel(_ r: DevRepo) -> String {
        guard dev.hosts.count > 1 else { return r.name }
        let hostId = r.host ?? "server"
        return "\(r.name) · \(dev.host(hostId)?.label ?? hostId)"
    }

    /// Picking a project brings its coordinator AI and its work-tree default, like the full new-session sheet.
    private func pick(_ t: LaunchTarget?) {
        target = t
        if case .project(let pid)? = t, let p = dev.project(pid) {
            if dev.model(p.roles.coordinator) != nil { modelId = p.roles.coordinator }
            useWorktree = p.worktree
        }
    }

    private func quickStart() async {
        guard canStart, let t = resolvedTarget, let model = resolvedModelId else { return }
        let host: String
        let repoPath: String
        let projectId: String?
        switch t {
        case .project(let pid):
            guard let p = dev.project(pid) else { return }
            host = p.host; repoPath = p.primaryRepo; projectId = p.id
        case .repo(let h, let path):
            host = h; repoPath = path; projectId = nil
        }
        launching = true
        launchError = nil
        if let id = await dev.create(host: host, repoPath: repoPath, prompt: trimmedPrompt, models: [model], images: [],
                                     worktree: useWorktree, projectId: projectId) {
            quickPrompt = ""
            Haptics.tap()
            router.devSession = id
        } else {
            launchError = dev.error ?? "세션을 만들지 못했어요."
        }
        launching = false
    }

    // MARK: Status

    /// One quiet line: what works, what waits for the owner, today's tokens; issues and worktree cleanup as icons.
    private func statusStrip(stats: DevFleetStats, working: Int) -> some View {
        let needs = dev.attentionCount
        let latestUsage = dev.dailyUsageSnapshot ?? dev.usageSnapshot
        let anomalies = latestUsage?.anomalies.count ?? 0
        let todayTok = dev.todayTokens
        let workingItem = Label { Text("작업 중 \(working)").monospacedDigit() } icon: { Image(systemName: "bolt.fill") }
            .foregroundStyle(working > 0 ? AnyShapeStyle(Color.green) : AnyShapeStyle(.secondary))
        let needsItem = Button { router.openInbox() } label: {
            Label { Text("확인 필요 \(needs)").monospacedDigit() } icon: { Image(systemName: "hand.raised.fill") }
                .foregroundStyle(needs > 0 ? AnyShapeStyle(Color.orange) : AnyShapeStyle(.secondary))
        }
        .buttonStyle(.plain)
        .help("확인 필요 화면 열기")
        let heldItem = Group {
            if stats.rateLimited + stats.resumable > 0 {
                Label { Text(stats.rateLimited > 0 ? "한도 대기 \(stats.rateLimited)" : "재개 가능 \(stats.resumable)").monospacedDigit() } icon: { Image(systemName: "hourglass") }
                    .foregroundStyle(stats.rateLimited > 0 ? Color.orange : Color.blue)
                    .help("한도 대기 \(stats.rateLimited) · 재개 가능 \(stats.resumable)")
            }
        }
        let usageItem = Button { router.openUsage(inScene: usageSceneId) } label: {
            HStack(spacing: 4) {
                if anomalies > 0 { Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.red) }
                if todayTok > 0 {
                    Text("오늘 \(UsageFormat.compactTokens(todayTok))").monospacedDigit().foregroundStyle(.secondary)
                    Text("·").foregroundStyle(.tertiary)
                }
                Text("사용량 보기").foregroundStyle(.tint)
            }
        }
        .buttonStyle(.plain)
        .help(anomalies > 0 ? "사용량 경고 \(anomalies)건" : "토큰 사용량 · 한도")
        let icons = HStack(spacing: 2) {
            Button { showIssues = true } label: { Image(systemName: "smallcircle.filled.circle").frame(width: 26, height: 26).contentShape(.rect) }
                .help("이슈").accessibilityLabel("이슈")
            Button { showPrune = true } label: { Image(systemName: "scissors").frame(width: 26, height: 26).contentShape(.rect) }
                .help("워크트리 정리").accessibilityLabel("워크트리 정리")
        }
        .buttonStyle(.borderless)
        .foregroundStyle(.secondary)
        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 14) {
                workingItem; needsItem; heldItem; usageItem
                Spacer(minLength: 8)
                icons
            }
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 14) { workingItem; needsItem; heldItem }
                HStack(spacing: 14) { usageItem; Spacer(minLength: 8); icons }
            }
        }
        .font(.subheadline)
        .lineLimit(1)
        .padding(.horizontal, 4)
    }

    // MARK: Sections

    private func sectionHeader(_ title: String, symbol: String, tint: Color) -> some View {
        Label { Text(title).foregroundStyle(.primary) } icon: { Image(systemName: symbol).foregroundStyle(tint) }
            .font(.subheadline.weight(.semibold))
    }

    /// Per-Mac fleet stats and a latency check (only when more than one Mac is connected).
    private func hostsSection(_ stats: DevFleetStats) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                sectionHeader("연결된 맥 \(dev.hosts.count)", symbol: "server.rack", tint: .secondary)
                Spacer(minLength: 8)
                Button {
                    Haptics.tap()
                    Task { await dev.pingHosts(force: true) }
                } label: {
                    Label(dev.pingingHosts ? "점검 중…" : "지연 시간 점검", systemImage: "waveform.path.ecg").lineLimit(1)
                }
                .buttonStyle(.glass).controlSize(.small)
                .fixedSize()
                .disabled(dev.pingingHosts)
                .help("연결된 맥마다 응답 시간을 다시 재요.")
            }
            // Adaptive >=220pt prevents 2/3-col horizontal clipping on 980pt Mac min-width & iPad split-half.
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 220), spacing: 10, alignment: .top)], spacing: 10) {
                ForEach(stats.hostStats) { hs in HostCard(host: hs.host, stat: hs) }
            }
        }
    }
}

struct HostCard: View {
    @Environment(DevStore.self) private var dev
    var host: DevHost
    var stat: DevFleetStats.HostStat? = nil
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            let latencyPill: some View = Group {
                if !host.latencyLabel.isEmpty {
                    Pill(text: host.latencyLabel, tint: host.online ? (host.isDegraded ? .orange : .secondary) : .gray)
                }
            }
            // Keep host.label untruncated (layoutPriority 1); drop latency pill onto a second row on narrow iPad splits.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 6) {
                    Image(systemName: host.id == "server" ? "server.rack" : "laptopcomputer")
                    Text(host.label).font(.headline).lineLimit(1).fixedSize(horizontal: true, vertical: false)
                    Circle().fill(host.healthTint).frame(width: 8, height: 8)
                    Spacer(minLength: 4)
                    latencyPill
                }
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Image(systemName: host.id == "server" ? "server.rack" : "laptopcomputer")
                        Text(host.label).font(.headline).lineLimit(1).layoutPriority(1)
                        Circle().fill(host.healthTint).frame(width: 8, height: 8)
                    }
                    latencyPill
                }
            }
            let total = stat?.total ?? dev.sessions.filter { $0.host == host.id }.count
            // Unify working count source with DevOverview KPI and MacWindowStatusBar (`fleetStats`); show server activeAgents in tooltip.
            let working = stat?.working ?? 0
            let needs = stat?.needsYou ?? 0
            if host.online {
                VStack(alignment: .leading, spacing: 5) {
                    HStack(spacing: 6) {
                        Text("세션 \(total)개").font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        if let up = host.uptimeLabel {
                            Text("· \(up)").font(.caption2).foregroundStyle(.tertiary).lineLimit(1)
                        }
                    }
                    if working > 0 || needs > 0 {
                        HStack(spacing: 6) {
                            if working > 0 { Pill(text: "작업 \(working)", tint: .green) }
                            if needs > 0 { Pill(text: "확인 \(needs)", tint: .orange) }
                        }
                    }
                }
                .help(host.activeAgents.map { "호스트 활성 에이전트 프로세스 \($0)개" } ?? "")
            } else {
                Text("오프라인\(host.lastSeenAt.map { " · \($0.shortLabel)" } ?? "")\(host.lastError.map { " (\($0))" } ?? "")")
                    .font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
        }
        // Equalize card heights across multi-column rows and align all cards to topLeading before applying card chrome.
        .padding(14).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .card(cornerRadius: 18)
    }
}

struct DevListView: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.isActiveTab) private var isActiveTab
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.verticalSizeClass) private var vSizeClass
    @Environment(\.usageSceneId) private var usageSceneId
    @Environment(\.openWindow) private var openWindow
    @Environment(\.supportsMultiWindow) private var supportsMultiWindow
    @Binding var newSession: Bool
    @Binding var showPrune: Bool
    @Binding var showIssues: Bool
    @Binding var activeFanoutId: String?
    @Binding var newSessionProject: String?
    @State private var editingProject: DevProject?
    /// True when embedded in macOS split pane (uses inline header/search instead of competing with detail titlebar).
    var embedded = false
    var inSplit: Bool = false
    @State private var search = ""
    @FocusState private var searchFocused: Bool
    @FocusState private var inlineSearchFocused: Bool
    /// Whether the search field is active. Its ✕ ends the search, and that can leave `search` stale on macOS (the
    /// field shows empty, the list stays filtered), so ending the search clears it here.
    @State private var searching = false
    @State private var collapsed: Set<String> = []
    @AppStorage("ax.dev.folderFilter") private var folderFilter = ""
    @State private var showArchived = false
    @State private var showSnoozed = false
    @State private var naming: Naming?
    @State private var pendingDeleteSession: DevSession?
    /// 전체 (folders) · 확인 필요 (attention queue) · 진행 중 · 오케스트레이션 (coordinator → workers) · 오류.
    @State private var show: Show = .all
    enum Show: Hashable { case all, needsYou, live, orchestration, failed }
    /// Sessions whose sub-sessions are folded away (kept across launches, like the desktop sidebar).
    @AppStorage("ax.dev.collapsedTrees") private var collapsedRaw = ""
    /// Working trees the owner opened in 작업 중 / 진행 중; every other working tree stays folded to its main session.
    @State private var expandedWorkingTrees: Set<String> = []

    /// The name sheet: a new folder (optionally with sessions going in) or a new name for a folder.
    struct Naming: Identifiable { var id = UUID(); var title: String; var text: String; var key: String?; var sessions: [String] = []; var renameSession: String? = nil }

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

    var body: some View {
        VStack(spacing: 0) {
            if useInlineSplitChrome {
                splitInlineHeader
                Divider()
            }
            sessionList
        }
        .sheet(item: $editingProject) { p in DevProjectEditorSheet(existing: p) { _ in } }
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
        } message: {
            if naming?.renameSession == nil, naming?.key != nil { Text("비워 두면 원래 이름으로 돌아가요.") }
        }
        .task {
            if !dev.loadedOnce { await dev.reload() }
            async let a: () = dev.loadAttention(host: dev.hostFilter)
            async let o: () = dev.loadOpenAsks(host: dev.hostFilter)
            async let u: () = dev.loadSessionUsage()
            async let f: () = dev.loadFanouts()
            _ = await (a, o, u, f)
        }
        .task {
            // folders, pins, archive, attention queue, open asks, and fan-out races change on other devices too: keep them current while open
            while !Task.isCancelled {
                await dev.loadOrg()
                await dev.loadAttention(host: dev.hostFilter)
                await dev.loadOpenAsks(host: dev.hostFilter)
                await dev.loadFanouts()
                try? await Task.sleep(for: .seconds(15))
            }
        }
    }

    private var splitInlineHeader: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                Text("개발").font(.title3.bold())
                Spacer()
                Button { newSession = true } label: {
                    Image(systemName: "square.and.pencil")
                        .font(.body.weight(.semibold))
                        .frame(width: 30, height: 30)
                        .background(Color.primary.opacity(0.07), in: .circle)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("새 세션")
                .help("새 개발 세션 (⌘N)")
                Menu {
                    Button { showIssues = true } label: { Label("이슈 보드", systemImage: "tray.full") }
                    Button { router.openUsage(inScene: usageSceneId) } label: { Label("토큰 사용량과 한도", systemImage: "chart.bar.xaxis") }
                    Button { naming = Naming(title: "새 폴더", text: "") } label: { Label("새 폴더", systemImage: "folder.badge.plus") }
                    Button { showPrune = true } label: { Label("워크트리 정리", systemImage: "scissors") }
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.body.weight(.semibold))
                        .frame(width: 30, height: 30)
                        .background(Color.primary.opacity(0.07), in: .circle)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("더보기")
            }
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").font(.footnote).foregroundStyle(.secondary)
                TextField("세션, 레포, 내용 찾기", text: $search)
                    .font(.subheadline)
                    .textFieldStyle(.plain)
                    .focused($inlineSearchFocused)
                    .onSubmit { dev.query = search; Task { await dev.reload() } }
                if !search.isEmpty {
                    Button { search = ""; dev.query = ""; Task { await dev.reload() } } label: {
                        Image(systemName: "xmark.circle.fill").font(.footnote).foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 10).padding(.vertical, 7)
            .background(Color.primary.opacity(0.07), in: .capsule)
        }
        .padding(.horizontal, 14).padding(.top, 12).padding(.bottom, 10)
        .background(.background)
    }

    @ViewBuilder private var sessionList: some View {
        @Bindable var dev = dev
        let isCompactLandscape: Bool = {
            #if os(iOS)
            return sizeClass != .regular && vSizeClass == .compact
            #else
            return false
            #endif
        }()
        let attn = dev.effectiveAttention
        let openAsks = dev.effectiveOpenAsks
        let shownAskIds = Set(openAsks.map(\.id))
        let remainingAttn = attn.items.filter { !($0.kind == .ownerAsk && $0.refId.map(shownAskIds.contains) == true) }
        let working = workingTree
        let showWorkingSection = show == .all && !working.roots.isEmpty && search.isEmpty && folderFilter.isEmpty
        let showIdleHint = show == .all && search.isEmpty && folderFilter.isEmpty && dev.loadedOnce && !dev.sessions.isEmpty && attn.items.isEmpty && openAsks.isEmpty && working.roots.isEmpty
        let baseList = List {
            Section {
                VStack(alignment: .leading, spacing: isCompactLandscape ? 4 : 8) {
                    DevFleetStrip(
                        edge: Self.edge,
                        onSelectNeedsYou: { withAnimation(.snappy) { show = .needsYou } },
                        onOpenUsage: { router.openUsage(inScene: usageSceneId) }
                    )
                    HostHealthStrip(edge: Self.edge)
                    filters
                    if isCompactLandscape && showIdleHint {
                        Label("지금 진행 중이거나 확인이 필요한 세션은 없어요", systemImage: "checkmark.circle")
                            .font(.caption).foregroundStyle(.secondary)
                            .padding(.horizontal, Self.edge)
                    }
                }
                .listRowInsets(EdgeInsets(top: isCompactLandscape ? 0 : 4, leading: 0, bottom: isCompactLandscape ? 0 : 4, trailing: 0))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            }
            .horizontalSectionMarginsZero()
            if let e = dev.error, dev.loadedOnce {
                // the list below is the last one received: say so, and offer a retry
                Section {
                    HStack(spacing: 10) {
                        Image(systemName: "wifi.exclamationmark").foregroundStyle(.orange)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("새 목록을 받지 못했어요").font(.subheadline.weight(.semibold))
                            Text("마지막으로 받은 목록이에요 · \(e)").font(.caption).foregroundStyle(.secondary).lineLimit(2)
                        }
                        Spacer()
                        Button("다시 시도") { Task { await dev.reload() } }.buttonStyle(.glass).controlSize(.small)
                    }
                }
            }
            if show == .needsYou {
                if !openAsks.isEmpty {
                    Section {
                        ForEach(openAsks) { ask in
                            OwnerAskCard(ask: ask, sessionId: ask.sessionId ?? "", compact: true, showOpenSession: true)
                                .listRowInsets(EdgeInsets(top: 4, leading: 12, bottom: 4, trailing: 12))
                                .listRowBackground(Color.clear)
                                .listRowSeparator(.hidden)
                        }
                    } header: {
                        Label("확인이 필요해요 \(openAsks.count)", systemImage: "questionmark.bubble.fill").foregroundStyle(.teal)
                    }
                }
                Section {
                    ForEach(remainingAttn) { item in DevAttentionRow(item: item) }
                    if remainingAttn.isEmpty && openAsks.isEmpty {
                        EmptyState(title: "지금 확인이 필요한 항목이 없어요", symbol: "checkmark.circle",
                                   detail: "에이전트 질문, 권한 승인, PR 머지, 하위 세션 제안, 중단 재개, 한도 대기가 여기에 모여요.")
                            .listRowBackground(Color.clear)
                    }
                } header: {
                    if !remainingAttn.isEmpty || !openAsks.isEmpty {
                        HStack {
                            if !remainingAttn.isEmpty {
                                Label("확인 필요 \(remainingAttn.count)", systemImage: "hand.raised.fill").foregroundStyle(.orange)
                            }
                            Spacer()
                            DevAttentionLatteAskButton(compact: true)
                        }
                    }
                }
                if !attn.snoozed.isEmpty {
                    Section(isExpanded: $showSnoozed) {
                        ForEach(attn.snoozed) { item in DevAttentionRow(item: item, isSnoozed: true) }
                    } header: {
                        Label("미뤄 둔 항목 \(attn.snoozed.count)", systemImage: "moon.zzz")
                    }
                }
            } else if show == .orchestration {
                let groups = dev.orchestrationGroups.filter { g in
                    search.isEmpty || matches(g.coordinator) || g.workers.contains(where: matches)
                }
                Section {
                    ForEach(groups) { g in
                        DevOrchestrationCard(coordinator: g.coordinator, summary: g.summary, workers: g.workers)
                            .listRowInsets(EdgeInsets(top: 6, leading: 12, bottom: 6, trailing: 12))
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    }
                    if groups.isEmpty {
                        EmptyState(title: "오케스트레이션 트리가 없어요", symbol: "point.3.connected.trianglepath.dotted",
                                   detail: "코디네이터 세션이 하위 워커를 만들거나 작업 DAG를 실행하면 여기에 표시돼요.")
                            .listRowBackground(Color.clear)
                    }
                } header: {
                    if !groups.isEmpty { Text("코디네이터 → 워커 \(groups.count)") }
                }
            } else if show == .live {
                // same rollup as 작업 중: one main session per working tree, folded until opened
                let live = liveWorkingTree
                Section {
                    ForEach(workingRows(live)) { r in workingTreeRow(r) }
                    if live.roots.isEmpty {
                        EmptyState(title: "지금 진행 중인 세션이 없어요", symbol: "moon.zzz",
                                   detail: "작업 중이거나 백그라운드·한도 대기 중인 세션이 여기에 모여요.")
                            .listRowBackground(Color.clear)
                    }
                } header: {
                    if !live.roots.isEmpty {
                        Label("작업 중 \(live.roots.count)", systemImage: "bolt.fill").foregroundStyle(.green)
                    }
                }
            } else if show != .all {
                let rows = phaseRows
                Section {
                    ForEach(rows) { s in row(s, showRepo: true, parentTitle: s.parentId.map(parentTitle)) }
                    if rows.isEmpty {
                        EmptyState(title: "오류로 멈춘 세션이 없어요", symbol: "checkmark.circle")
                            .listRowBackground(Color.clear)
                    }
                } header: {
                    if !rows.isEmpty { Text("오류로 멈춤 \(rows.count)") }
                }
            }
            if show == .all && !openAsks.isEmpty && search.isEmpty && folderFilter.isEmpty {
                Section {
                    ForEach(openAsks.prefix(4)) { ask in
                        OwnerAskCard(ask: ask, sessionId: ask.sessionId ?? "", compact: true, showOpenSession: true)
                            .listRowInsets(EdgeInsets(top: 4, leading: 12, bottom: 4, trailing: 12))
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    }
                    if openAsks.count > 4 {
                        Button("열린 질문 모두 보기 (\(openAsks.count)건)") { withAnimation(.snappy) { show = .needsYou } }
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(.teal)
                    }
                } header: {
                    Label("확인이 필요해요 \(openAsks.count)", systemImage: "questionmark.bubble.fill").foregroundStyle(.teal)
                }
            }
            if show == .all && !remainingAttn.isEmpty && search.isEmpty && folderFilter.isEmpty {
                Section {
                    ForEach(remainingAttn.prefix(5)) { item in DevAttentionRow(item: item) }
                    if remainingAttn.count > 5 {
                        Button("확인 필요 모두 보기 (\(remainingAttn.count)건)") { withAnimation(.snappy) { show = .needsYou } }
                            .font(.footnote.weight(.semibold))
                    }
                } header: {
                    HStack {
                        Label("확인 필요 \(remainingAttn.count)", systemImage: "hand.raised.fill").foregroundStyle(.orange)
                        Spacer()
                        if attn.counts.snoozed > 0 {
                            Button("미룸 \(attn.counts.snoozed)") { withAnimation(.snappy) { show = .needsYou; showSnoozed = true } }
                                .font(.caption2.weight(.semibold))
                        }
                    }
                }
            }
            if show == .all && !pinnedRows.isEmpty && search.isEmpty && folderFilter.isEmpty {
                Section {
                    ForEach(pinnedRows) { r in treeRow(r, showRepo: true) }
                } header: { Label("고정", systemImage: "pin.fill") }
            }
            // Active parallel Fan-out comparisons: undecided groups + latest settled one so completed groups never pile up
            let activeFanouts = FanoutMergePolicy.visibleFanouts(dev.fanouts, maxSettled: 1)
            if show == .all && !activeFanouts.isEmpty && search.isEmpty && folderFilter.isEmpty {
                Section {
                    ForEach(activeFanouts) { g in
                        Button { activeFanoutId = g.id } label: {
                            HStack(spacing: 8) {
                                Image(systemName: "rectangle.split.2x1.fill").foregroundStyle(.indigo)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(g.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                                    Text("\(g.variants.count)개 에이전트 · \(g.statusLabel)").font(.caption2).foregroundStyle(.secondary)
                                }
                                Spacer()
                                Pill(text: "나란히 비교", tint: .indigo)
                            }
                        }
                        .buttonStyle(.plain)
                    }
                } header: { Label("병렬 비교 \(activeFanouts.count)", systemImage: "rectangle.split.2x1").foregroundStyle(.indigo) }
            }
            // what moves now, rolled up per tree: a main session shows when it or anything below it works (here or in a
            // desktop app, rate-limited holds, background jobs); its sub-sessions stay folded until opened
            if showWorkingSection {
                Section {
                    ForEach(workingRows(working)) { r in workingTreeRow(r) }
                } header: { Label("작업 중 \(working.roots.count)", systemImage: "bolt.fill").foregroundStyle(.green) }
            }
            if !isCompactLandscape && showIdleHint {
                // nothing waits or runs: say it, so an empty top does not read as "still loading"
                Label("지금 진행 중이거나 확인이 필요한 세션은 없어요", systemImage: "checkmark.circle")
                    .font(.footnote).foregroundStyle(.secondary)
                    .listRowBackground(Color.clear)
            }
            if show == .all { ForEach(groups, id: \.key) { g in groupSection(g) } }
            if show == .all && !archivedSessions.isEmpty && search.isEmpty {
                Section(isExpanded: $showArchived) {
                    ForEach(DevTree(archivedSessions).rows(collapsed: collapsedTrees)) { r in treeRow(r, showRepo: true).opacity(0.7) }
                } header: { Label("보관함 \(archivedSessions.count)", systemImage: "archivebox") }
            }
            if dev.loadedOnce && dev.nextCursor == nil && search.isEmpty {
                // the server hides archived and old desktop sessions unless asked
                Button {
                    dev.showHidden.toggle(); Task { await dev.reload() }
                } label: {
                    Label(dev.showHidden ? "숨긴 세션 다시 숨기기" : "숨긴 세션 보기", systemImage: dev.showHidden ? "eye.slash" : "eye")
                        .font(.footnote.weight(.semibold)).frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderless)
                .listRowBackground(Color.clear)
            }
            if dev.nextCursor != nil {
                HStack { Spacer(); ProgressView(); Spacer() }
                    .onAppear { Task { await dev.loadMore() } }
            }
            // a folder filter that shows nothing (e.g. one kept from another server, whose folder keys differ) never
            // leaves a blank list: it says so and offers every folder (QA 2026-12-04)
            if show == .all && dev.loadedOnce && !dev.sessions.isEmpty && !folderFilter.isEmpty && dev.nextCursor == nil && groups.allSatisfy({ $0.rows.isEmpty }) {
                VStack(spacing: 12) {
                    EmptyState(title: "이 폴더에 보이는 세션이 없어요", symbol: "folder", detail: search.isEmpty ? nil : "찾는 말도 함께 확인해 주세요.")
                    Button("모든 폴더 보기") { folderFilter = "" }.buttonStyle(.borderedProminent)
                }
                .frame(maxWidth: .infinity)
                .listRowBackground(Color.clear)
            } else if show == .all && dev.loadedOnce && !dev.sessions.isEmpty && !search.isEmpty && groups.isEmpty {
                // client-side search before pressing Enter can filter out every visible session (archived section is hidden while searching)
                VStack(spacing: 12) {
                    #if os(macOS)
                    let submitAction = "Enter를"
                    #else
                    let submitAction = "검색을"
                    #endif
                    EmptyState(title: "찾는 세션이 없어요", symbol: "magnifyingglass",
                               detail: "다른 검색어를 입력하거나 \(submitAction) 눌러 서버 전체에서 찾아 보세요.")
                    Button("검색 지우기") {
                        search = ""
                        if !dev.query.isEmpty { dev.query = ""; Task { await dev.reload() } }
                    }.buttonStyle(.glass)
                }
                .frame(maxWidth: .infinity)
                .listRowBackground(Color.clear)
            }
            if dev.loadedOnce && dev.sessions.isEmpty {
                let narrowed = dev.hostFilter != nil || dev.sourceFilter != nil
                VStack(spacing: 12) {
                    EmptyState(title: !search.isEmpty ? "찾는 세션이 없어요" : narrowed ? "이 조건에 맞는 세션이 없어요" : "세션이 없어요",
                               symbol: "chevron.left.forwardslash.chevron.right",
                               detail: search.isEmpty && !narrowed ? "새 세션을 만들어 보세요." : nil)
                    if narrowed {
                        Button("필터 지우기") {
                            dev.hostFilter = nil; dev.sourceFilter = nil
                            let devStore = dev
                            Task {
                                async let r: () = devStore.reload()
                                async let a: () = devStore.loadAttention(host: nil)
                                async let o: () = devStore.loadOpenAsks(host: nil)
                                _ = await (r, a, o)
                            }
                        }.buttonStyle(.borderedProminent)
                    }
                }
                .frame(maxWidth: .infinity)
                .listRowBackground(Color.clear)
            }
            if !dev.loadedOnce && !dev.loading, let e = dev.error {
                VStack(spacing: 12) {
                    EmptyState(title: "세션 목록을 받지 못했어요", symbol: "wifi.exclamationmark", detail: e)
                    Button("다시 시도") { Task { await dev.reload() } }.buttonStyle(.borderedProminent)
                }
                .frame(maxWidth: .infinity)
                .listRowBackground(Color.clear)
            }
        }
        #if os(macOS)
        .listStyle(.inset)
        .scrollContentBackground(.hidden)
        .background(.background)
        .safeAreaInset(edge: .top, spacing: 0) {
            if embedded { embeddedMacHeader }
        }
        #else
        .scrollContentBackground(inSplit ? .hidden : .automatic)
        .background(inSplit ? AnyShapeStyle(.background) : AnyShapeStyle(Color.clear))
        #endif
        .onChange(of: router.searchTrigger) { _, _ in
            guard isActiveTab else { return }
            if embedded { searchFocused = true }
            else if useInlineSplitChrome { inlineSearchFocused = true }
            else { searching = true }
        }
        .onChange(of: searching) { _, on in if !on && !search.isEmpty { search = "" } }
        .onSubmit(of: .search) { dev.query = search; Task { await dev.reload() } }
        // a saved folder that is neither the owner's own folder nor the folder any session now sits in (all pages
        // loaded) is stale: sessions moved into an own folder no longer count for their workspace key. Only on the
        // unfiltered list: a search or source/host filter hides sessions, not folders.
        .onChange(of: dev.nextCursor == nil && dev.loadedOnce && !dev.listFiltered, initial: true) { _, done in
            if done, !folderFilter.isEmpty, !dev.sessions.isEmpty, !liveFolderKeys.contains(folderFilter) { folderFilter = "" }
        }
        .onChange(of: search) { _, v in if v.isEmpty && !dev.query.isEmpty { dev.query = ""; Task { await dev.reload() } } }
        .confirmationDialog(
            "‘\(pendingDeleteSession?.title.isEmpty == false ? (pendingDeleteSession?.title ?? "") : "이 세션")’을(를) 지울까요?",
            isPresented: Binding(get: { pendingDeleteSession != nil }, set: { if !$0 { pendingDeleteSession = nil } }),
            titleVisibility: .visible
        ) {
            Button("지우기", role: .destructive) {
                guard let target = pendingDeleteSession else { return }
                pendingDeleteSession = nil
                Task {
                    if await dev.delete(target.id), router.devSession == target.id {
                        router.devSession = nil
                    }
                }
            }
            Button("취소", role: .cancel) { pendingDeleteSession = nil }
        } message: {
            Text("세션 대화 기록이 삭제되며 되돌릴 수 없어요.")
        }
        .refreshable {
            let devStore = dev
            let hostFilter = devStore.hostFilter
            async let a: () = devStore.reload()
            async let b: () = devStore.loadOrg()
            async let c: () = devStore.loadAttention(host: hostFilter)
            async let o: () = devStore.loadOpenAsks(host: hostFilter)
            async let d: () = devStore.loadSessionUsage()
            async let u: () = devStore.loadUsageChips(force: true)
            async let f: () = devStore.loadFanouts()
            _ = await (a, b, c, o, d, u, f)
        }
        .overlay { if !dev.loadedOnce && dev.loading { ProgressView("세션을 모으는 중") } }
        if embedded || useInlineSplitChrome {
            #if os(iOS)
            baseList.listStyle(.insetGrouped)
            #else
            baseList
            #endif
        } else {
            #if os(iOS)
            // Keep a single structural identity across rotation: portrait uses the standard navigationBarDrawer(.automatic),
            // while iPhone landscape uses `.toolbar` so sessions stay visible above the tab bar without an empty drawer pill.
            baseList
                .listStyle(.sidebar)
                .searchable(
                    text: $search,
                    isPresented: $searching,
                    placement: vSizeClass == .compact ? .toolbar : .navigationBarDrawer(displayMode: .automatic),
                    prompt: "세션, 레포, 내용 찾기"
                )
                .navigationTitle("개발")
                .toolbar { listToolbar }
            #else
            baseList
                .searchable(text: $search, isPresented: $searching, prompt: "세션, 레포, 내용 찾기")
                .navigationTitle("개발")
                .toolbar { listToolbar }
            #endif
        }
    }

    /// One chip row: what to show (전체 · 확인 필요 · 진행 중 · 오케스트레이션 · 오류), then one menu for Mac, tool and folder.
    var filters: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            GlassEffectContainer(spacing: 6) {
                HStack(spacing: 6) {
                    showChip("전체", .all, count: nil, tint: .accentColor)
                        .help("모든 세션을 프로젝트별로 봐요.")
                    if dev.attentionCount > 0 || show == .needsYou {
                        showChip("확인 필요", .needsYou, count: dev.attentionCount, tint: .orange)
                    }
                    showChip("진행 중", .live, count: liveCount, tint: .green)
                        .help("지금 일하거나 확인이 필요한 세션만 봐요.")
                    let orchCount = dev.orchestrationGroups.count
                    if orchCount > 0 || show == .orchestration {
                        showChip("작업 묶음", .orchestration, count: orchCount, tint: .purple)
                            .help("메인 세션과 그 아래 하위 세션을 묶음별로 봐요.")
                    }
                    if failedCount > 0 || show == .failed { showChip("오류", .failed, count: failedCount, tint: .red) }
                    filterMenu
                }
                .padding(.trailing, 12)
            }
        }
        .contentMargins(.horizontal, Self.edge, for: .scrollContent)
        .mask(
            HStack(spacing: 0) {
                Color.black
                LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing)
                    .frame(width: 14)
            }
        )
    }

    /// Active working / waiting-on-work / rate-limited sessions (needsYou has its own dedicated "확인 필요" chip).
    private func isInProgress(_ p: DevPhase) -> Bool { p == .working || p == .waitingOnWork || p == .rateLimited }
    /// Working trees (main sessions), not single sessions: matches the 작업 중 rollup.
    var liveCount: Int { liveWorkingTree.roots.count }
    var failedCount: Int { dev.sessions.filter { $0.phase() == .failed && !dev.org.isArchived($0.id) }.count }

    /// 진행 중 / 오류: flat, newest first, with the search and folder applied.
    var phaseRows: [DevSession] {
        let by = index
        return dev.sessions.filter { s in
            let p = s.phase()
            return (show == .live ? isInProgress(p) : p == .failed) && matches(s) && !dev.org.isArchived(s.id)
                && (folderFilter.isEmpty || dev.groupKey(of: s, in: by) == folderFilter)
        }
        .sorted { a, b in
            // the owner's turn first, then the newest
            let wa = a.waiting != nil, wb = b.waiting != nil
            return wa != wb ? wa : a.updatedAt > b.updatedAt
        }
    }

    func showChip(_ label: String, _ value: Show, count: Int?, tint: Color) -> some View {
        Button { withAnimation(.snappy) { show = value } } label: {
            HStack(spacing: 5) {
                Text(label)
                if let count { Text("\(count)").monospacedDigit().foregroundStyle(show == value ? AnyShapeStyle(.primary) : AnyShapeStyle(.secondary)) }
            }
            .font(.caption.weight(.semibold)).padding(.horizontal, 11).padding(.vertical, 6)
        }
        .buttonStyle(.plain)
        .glassEffect(show == value ? .regular.tint(tint.opacity(0.35)).interactive() : .regular.interactive(), in: .capsule)
    }

    /// Mac, tool and folder in one menu; its label names what is picked.
    var filterMenu: some View {
        let picked = [dev.showHidden ? "숨긴 세션 포함" : nil, dev.hostFilter.map { dev.host($0)?.label ?? $0 }, dev.sourceFilter.map(Self.sourceName),
                      folderFilter.isEmpty ? nil : (folderChoices.first { $0.key == folderFilter }?.name ?? "폴더")].compactMap { $0 }
        return Menu {
            if dev.hosts.count > 1 {
                Section("맥") {
                    Button { pickHost(nil) } label: { Label("모든 맥", systemImage: dev.hostFilter == nil ? "checkmark" : "desktopcomputer") }
                    ForEach(dev.hosts) { h in
                        Button { pickHost(h.id) } label: {
                            Label("\(h.label)\(h.online ? "" : " (오프라인)")", systemImage: dev.hostFilter == h.id ? "checkmark" : (h.id == "server" ? "server.rack" : "laptopcomputer"))
                        }
                    }
                }
            }
            Section("어디서 시작했나") {
                let allSourcesTotal = dev.counts.isEmpty ? dev.total : dev.counts.values.reduce(0, +)
                Button { pickSource(nil) } label: { Label("모두 \(allSourcesTotal)", systemImage: dev.sourceFilter == nil ? "checkmark" : "square.stack") }
                ForEach(["studio", "claude-code", "codex", "antigravity"], id: \.self) { src in
                    Button { pickSource(src) } label: {
                        Label("\(Self.sourceName(src))\(dev.counts[src].map { " \($0)" } ?? "")",
                              systemImage: dev.sourceFilter == src ? "checkmark" : (src == "studio" ? "iphone.and.arrow.forward" : "desktopcomputer"))
                    }
                }
            }
            Section("폴더") {
                Button { folderFilter = "" } label: { Label("모든 폴더", systemImage: folderFilter.isEmpty ? "checkmark" : "folder") }
                ForEach(folderChoices, id: \.key) { f in
                    Button { folderFilter = f.key } label: { Label(f.name, systemImage: folderFilter == f.key ? "checkmark" : (f.custom ? "folder.fill" : "folder")) }
                }
            }
            Section {
                Toggle(isOn: Binding(get: { dev.showHidden }, set: { dev.showHidden = $0; Task { await dev.reload() } })) {
                    Label("숨긴 세션 보기", systemImage: "eye")
                }
            } footer: { Text("보관했거나 오래된 데스크톱 세션") }
            if !picked.isEmpty {
                Divider()
                Button("필터 모두 지우기", systemImage: "xmark.circle") {
                    folderFilter = ""; dev.hostFilter = nil; dev.sourceFilter = nil; dev.showHidden = false
                    Task {
                        async let r: () = dev.reload()
                        async let a: () = dev.loadAttention(host: nil)
                        async let o: () = dev.loadOpenAsks(host: nil)
                        _ = await (r, a, o)
                    }
                }
            }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: picked.isEmpty ? "line.3.horizontal.decrease" : "line.3.horizontal.decrease.circle.fill")
                Text(picked.isEmpty ? "필터" : picked.joined(separator: " · ")).lineLimit(1)
                Image(systemName: "chevron.down").font(.caption2)
            }
            .font(.caption.weight(.semibold)).padding(.horizontal, 10).padding(.vertical, 6)
        }
        .menuStyle(.button).buttonStyle(.plain)
        .glassEffect(picked.isEmpty ? .regular.interactive() : .regular.tint(.accentColor.opacity(0.35)).interactive(), in: .capsule)
        .accessibilityLabel("필터: 맥, 도구, 폴더")
    }

    func pickHost(_ id: String?) {
        dev.hostFilter = id
        Task {
            async let r: () = dev.reload()
            async let a: () = dev.loadAttention(host: id)
            async let o: () = dev.loadOpenAsks(host: id)
            _ = await (r, a, o)
        }
    }
    func pickSource(_ src: String?) { dev.sourceFilter = src; Task { await dev.reload() } }

    /// Where a session was started: in this app, or a desktop app whose conversation is mirrored here.
    static func sourceName(_ src: String) -> String {
        switch src {
        case "studio": "앱에서 시작"
        case "claude-code": "Claude Code"
        case "codex": "Codex"
        case "antigravity": "Antigravity"
        default: Vendor.from(providerId: src)?.label ?? src
        }
    }

    /// Where the list's rows start (section margin + row inset).
    #if os(macOS)
    static let edge: CGFloat = 12
    #else
    static let edge: CGFloat = 24
    #endif

    @ToolbarContentBuilder var listToolbar: some ToolbarContent {
        #if os(iOS)
        // In iPhone landscape (`vSizeClass == .compact`), `iOSCompactUsageBar` is hidden to preserve vertical room;
        // place a single compact usage chip summary in the wide leading nav bar instead of consuming list height.
        if sizeClass != .regular && vSizeClass == .compact {
            ToolbarItem(placement: .topBarLeading) {
                UsageChipsToolbarButton()
            }
        }
        #endif
        ToolbarItem(placement: .primaryAction) {
            Button { newSession = true } label: { Label("새 세션", systemImage: "square.and.pencil") }
        }
        ToolbarItem(placement: .secondaryAction) {
            Button { showIssues = true } label: { Label("이슈", systemImage: "smallcircle.filled.circle") }
        }
        ToolbarItem(placement: .secondaryAction) {
            Button { router.openUsage(inScene: usageSceneId) } label: { Label("토큰 사용량과 한도", systemImage: "chart.bar.xaxis") }
        }
        ToolbarItem(placement: .secondaryAction) {
            Button { naming = Naming(title: "새 폴더", text: "") } label: { Label("새 폴더", systemImage: "folder.badge.plus") }
        }
        ToolbarItem(placement: .secondaryAction) {
            Button { showPrune = true } label: { Label("워크트리 정리", systemImage: "scissors") }
        }
    }

    /// Compact macOS left-column header: search + quick actions without clashing with the open session's window titlebar.
    var embeddedMacHeader: some View {
        HStack(spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").font(.caption).foregroundStyle(.secondary)
                TextField("세션, 레포, 내용 찾기", text: $search)
                    .textFieldStyle(.plain)
                    .font(.subheadline)
                    .focused($searchFocused)
                    .onSubmit { dev.query = search; Task { await dev.reload() } }
                if !search.isEmpty {
                    Button {
                        search = ""
                        if !dev.query.isEmpty { dev.query = ""; Task { await dev.reload() } }
                    } label: {
                        Image(systemName: "xmark.circle.fill").font(.caption).foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 8).padding(.vertical, 5)
            .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 8))
            Button { newSession = true } label: { Image(systemName: "square.and.pencil") }
                .buttonStyle(.borderless).help("새 세션")
            Menu {
                Button("이슈", systemImage: "smallcircle.filled.circle") { showIssues = true }
                Button("토큰 사용량과 한도", systemImage: "chart.bar.xaxis") { router.openUsage(inScene: usageSceneId) }
                Button("새 폴더", systemImage: "folder.badge.plus") { naming = Naming(title: "새 폴더", text: "") }
                Button("워크트리 정리", systemImage: "scissors") { showPrune = true }
                Divider()
                Button("새로고침", systemImage: "arrow.clockwise") {
                    Task {
                        async let a: () = dev.reload()
                        async let b: () = dev.loadOrg()
                        async let c: () = dev.loadAttention(host: dev.hostFilter)
                        async let o: () = dev.loadOpenAsks(host: dev.hostFilter)
                        async let d: () = dev.loadSessionUsage()
                        async let f: () = dev.loadFanouts()
                        _ = await (a, b, c, o, d, f)
                    }
                }
            } label: {
                Image(systemName: "ellipsis.circle")
            }
            #if os(macOS)
            .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
            #endif
            .help("개발 목록 메뉴")
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(.bar)
        .overlay(alignment: .bottom) { Divider() }
    }

    /// Sessions the top 작업 중 section may hold: archived and pinned trees are left out, so nothing shows in both
    /// "고정" and "작업 중".
    var eligibleSessions: [DevSession] {
        let by = index
        return dev.sessions.filter { !dev.org.isArchived($0.id) && !dev.org.isPinnedTree($0, in: by) }
    }

    /// Whole trees where the main session or any sub-session works, waits on background work, or is rate-limited.
    var workingTree: DevTree { DevTree.workingTrees(in: eligibleSessions) }

    /// 진행 중 tab: the same rollup over every non-archived session, with the search and folder applied.
    var liveWorkingTree: DevTree {
        let by = index
        return DevTree.workingTrees(in: dev.sessions.filter { s in
            !dev.org.isArchived(s.id) && matches(s) && (folderFilter.isEmpty || dev.groupKey(of: s, in: by) == folderFilter)
        })
    }

    /// Visible rows of a working tree: every parent stays folded unless the owner opened it.
    func workingRows(_ tree: DevTree) -> [DevTree.Row] {
        tree.rows(collapsed: tree.parentIds.subtracting(expandedWorkingTrees))
    }

    func toggleWorkingTree(_ id: String) {
        if expandedWorkingTrees.contains(id) { expandedWorkingTrees.remove(id) } else { expandedWorkingTrees.insert(id) }
    }

    func workingTreeRow(_ r: DevTree.Row) -> some View {
        treeRow(r, showRepo: true, onToggle: toggleWorkingTree)
    }

    struct RepoGroup { var key: String; var name: String; var custom: Bool; var rows: [DevTree.Row]; var all: [DevSession] }

    var index: [String: DevSession] { Dictionary(dev.sessions.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a }) }
    var collapsedTrees: Set<String> { Set(collapsedRaw.split(separator: "\n").map(String.init)) }
    func toggleTree(_ id: String) {
        var c = collapsedTrees
        if c.remove(id) == nil { c.insert(id) }
        collapsedRaw = c.sorted().joined(separator: "\n")
    }
    func parentTitle(_ id: String) -> String { dev.session(id)?.title ?? "상위 세션" }

    func matches(_ s: DevSession) -> Bool {
        let q = search.lowercased()
        return q.isEmpty || s.title.lowercased().contains(q) || s.repoName.lowercased().contains(q) || s.lastLine.lowercased().contains(q) || (s.branch ?? "").lowercased().contains(q)
    }

    /// Pinned sessions with their sub-sessions, latest activity first.
    var pinnedRows: [DevTree.Row] {
        let by = index
        return DevTree(dev.sessions.filter { dev.org.isPinnedTree($0, in: by) && !dev.org.isArchived($0.id) }).rows(collapsed: collapsedTrees)
    }

    var archivedSessions: [DevSession] {
        let by = index
        return dev.sessions.filter { dev.org.isArchived($0.id) && matches($0) && (folderFilter.isEmpty || dev.groupKey(of: $0, in: by) == folderFilter) }
            .sorted { $0.updatedAt > $1.updatedAt }
    }

    /// Folders: workspaces by default, or the owner's own; folders and their sessions by latest activity.
    /// Each folder is a tree (sub-sessions sit in their parent's folder unless moved); pinned trees and archived
    /// sessions are not repeated inside folders. A session whose parent is elsewhere says "↳ parent".
    var groups: [RepoGroup] {
        let org = dev.org
        let index = index
        // Exclude whole trees already listed in the top "작업 중" section so no row appears twice (and a parent is never
        // split from its sub-sessions).
        let shownWorking = (show == .all && search.isEmpty && folderFilter.isEmpty) ? workingTree.allSessionIds : []
        let list = dev.sessions.filter { s in
            matches(s) && !org.isArchived(s.id) && !shownWorking.contains(s.id)
                && (!org.isPinnedTree(s, in: index) || !search.isEmpty || !folderFilter.isEmpty)
                && (folderFilter.isEmpty || dev.groupKey(of: s, in: index) == folderFilter)
        }
        var order: [String] = []
        var by: [String: [DevSession]] = [:]
        for s in list.sorted(by: { $0.updatedAt > $1.updatedAt }) {
            let k = dev.groupKey(of: s, in: index)
            if by[k] == nil { order.append(k) }
            by[k, default: []].append(s)
        }
        let folded = search.isEmpty ? collapsedTrees : []
        // projects first (in the server's order), then folders by latest activity
        let projectOrder = dev.projects.map { "project:" + $0.id }
        order = projectOrder.filter { by[$0] != nil } + order.filter { !$0.hasPrefix("project:") }
        var out = order.map { key in
            let all = by[key] ?? []
            if key.hasPrefix("project:"), let p = dev.project(String(key.dropFirst(8))) {
                // the main session (and its children) leads the project's list
                var rows = DevTree(all).rows(collapsed: folded)
                if let main = dev.mainSession(ofProject: p.id), let start = rows.firstIndex(where: { $0.id == main.id }), rows[start].depth == 0 {
                    var end = start + 1
                    while end < rows.count && rows[end].depth > rows[start].depth { end += 1 }
                    let block = Array(rows[start..<end])
                    rows.removeSubrange(start..<end)
                    rows.insert(contentsOf: block, at: 0)
                }
                return RepoGroup(key: key, name: p.name, custom: false, rows: rows, all: all)
            }
            let fallback = all.first(where: { $0.repoKey == key })?.repoName ?? all.first?.repoName ?? "기타"
            return RepoGroup(key: key, name: org.name(of: key, fallback: fallback.isEmpty ? "기타" : fallback), custom: org.isCustom(key),
                             rows: DevTree(all).rows(collapsed: folded), all: all)
        }
        // every project shows, even before its first session (its header has the "+")
        if search.isEmpty && folderFilter.isEmpty {
            let empty = dev.projects.filter { by["project:" + $0.id] == nil }
                .map { RepoGroup(key: "project:" + $0.id, name: $0.name, custom: false, rows: [], all: []) }
            out.insert(contentsOf: empty, at: min(out.filter { $0.key.hasPrefix("project:") }.count, out.count))
        }
        // empty folders he made still show (so he can move sessions in)
        if search.isEmpty {
            for f in org.folders where by[f.id] == nil && (folderFilter.isEmpty || folderFilter == f.id) {
                out.append(RepoGroup(key: f.id, name: f.name, custom: true, rows: [], all: []))
            }
        }
        return out
    }

    @ViewBuilder func groupSection(_ g: RepoGroup) -> some View {
        let project: DevProject? = g.key.hasPrefix("project:") ? dev.project(String(g.key.dropFirst(8))) : nil
        Section(isExpanded: Binding(get: { !collapsed.contains(g.key) || !search.isEmpty || !folderFilter.isEmpty },
                                    set: { if $0 { collapsed.remove(g.key) } else { collapsed.insert(g.key) } })) {
            ForEach(g.rows) { r in treeRow(r, showRepo: g.custom || g.key.hasPrefix("project:")) }
            if g.rows.isEmpty {
                if g.key.hasPrefix("project:") {
                    Label("아직 세션이 없어요. + 를 눌러 이 프로젝트에서 시작하세요.", systemImage: "plus.circle")
                        .font(.footnote).foregroundStyle(.secondary)
                } else { emptyFolderRow(g) }
            }
        } header: {
            RepoHeader(name: g.name, sessions: g.all, custom: g.custom,
                       project: project,
                       onNew: { pid in newSessionProject = pid; newSession = true },
                       onEdit: { p in editingProject = p })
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

    /// An own folder with nothing shown in it says why, instead of a bare header: its sessions may only be hidden
    /// (idle for days, or archived), or it is new and waits for sessions to be moved in.
    @ViewBuilder func emptyFolderRow(_ g: RepoGroup) -> some View {
        let holdsHidden = !dev.showHidden && dev.org.assign.values.contains(g.key)
        HStack(spacing: 8) {
            Text(holdsHidden ? "오래 쉬었거나 보관한 세션만 있어요" : "비어 있어요. 세션을 이 폴더로 옮겨 보세요.")
                .font(.footnote).foregroundStyle(.secondary)
            Spacer(minLength: 0)
            if holdsHidden {
                Button("보기") { dev.showHidden = true; Task { await dev.reload() } }
                    .font(.footnote.weight(.semibold)).buttonStyle(.borderless)
            }
        }
        .padding(.vertical, 2)
    }

    /// Folders that hold something now: the owner's own folders and the folder each session sits in.
    var liveFolderKeys: Set<String> {
        let org = dev.org
        let index = index
        return Set(org.folders.map(\.id)).union(dev.sessions.map { dev.groupKey(of: $0, in: index) })
    }

    /// Every folder he can move a session into: his own first, then workspaces.
    var folderChoices: [(key: String, name: String, custom: Bool)] {
        let org = dev.org
        var seen = Set<String>()
        var out: [(String, String, Bool)] = dev.projects.map { ("project:" + $0.id, $0.name, false) }
        out += org.folders.map { ($0.id, $0.name, true) }
        for s in dev.sessions.sorted(by: { $0.updatedAt > $1.updatedAt }) {
            let k = s.repoKey
            if seen.insert(k).inserted { out.append((k, org.name(of: k, fallback: s.repoName.isEmpty ? "기타" : s.repoName), false)) }
        }
        return out.map { (key: $0.0, name: $0.1, custom: $0.2) }
    }

    /// A flat row (작업 중, 확인 필요): a sub-session says whose it is.
    func row(_ s: DevSession, showRepo: Bool, parentTitle: String? = nil) -> some View {
        actions(DevSessionRow(session: s, showRepo: showRepo, pinned: dev.org.isPinned(s.id), parentTitle: parentTitle), s)
    }

    /// A tree row: main sessions with a disclosure chevron, sub-sessions on connector rails (Claude desktop sidebar
    /// style). `onToggle` folds the row's sub-sessions; by default it uses the persisted folder-tree fold state.
    func treeRow(_ r: DevTree.Row, showRepo: Bool, onToggle: ((String) -> Void)? = nil) -> some View {
        let toggle: (String) -> Void = onToggle ?? { toggleTree($0) }
        return actions(
            DevTreeRowView(row: r, showRepo: showRepo, pinned: dev.org.isPinned(r.id),
                           parentTitle: r.detachedParent.map(parentTitle),
                           onToggle: { withAnimation(.snappy) { toggle(r.id) } },
                           onSelect: { router.devSession = r.id }),
            r.session,
            wrapInSelectButton: false
        )
    }

    @ViewBuilder func actions<V: View>(_ content: V, _ s: DevSession, wrapInSelectButton: Bool = true) -> some View {
        let selected = router.devSession == s.id
        let rowView = Group {
            if wrapInSelectButton {
                Button { router.devSession = s.id } label: {
                    content
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
            } else {
                content
            }
        }
        let base = rowView
            .listRowBackground(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(selected ? Color.accentColor.opacity(0.13) : .clear)
                    .overlay(alignment: .leading) {
                        if selected {
                            RoundedRectangle(cornerRadius: 2)
                                .fill(Color.accentColor)
                                .frame(width: 3)
                                .padding(.vertical, 6)
                        }
                    }
                    .padding(.horizontal, 4)
            )
            .contextMenu { rowMenu(s) }
        #if os(iOS)
        let withSwipe = base
            .swipeActions(edge: .leading) {
                Button { Task { await dev.pin(s.id, !dev.org.isPinned(s.id)) } } label: {
                    Label(dev.org.isPinned(s.id) ? "고정 해제" : "고정", systemImage: dev.org.isPinned(s.id) ? "pin.slash" : "pin")
                }.tint(.orange)
            }
            .swipeActions(edge: .trailing) {
                Button { Task { await dev.archive([s.id], !dev.org.isArchived(s.id)) } } label: {
                    Label(dev.org.isArchived(s.id) ? "꺼내기" : "보관", systemImage: dev.org.isArchived(s.id) ? "tray.and.arrow.up" : "archivebox")
                }.tint(.gray)
            }
        if allowDragReorder {
            withSwipe.draggable(s.id)
        } else {
            withSwipe
        }
        #else
        base.draggable(s.id)
        #endif
    }

    @ViewBuilder func folderMenu(_ g: RepoGroup) -> some View {
        Button("이름 바꾸기", systemImage: "pencil") { naming = Naming(title: "폴더 이름 바꾸기", text: g.name, key: g.key) }
        Button("이 폴더만 보기", systemImage: "line.3.horizontal.decrease") { folderFilter = g.key }
        if !g.all.isEmpty {
            Button("모두 보관", systemImage: "archivebox") { Task { await dev.archive(g.all.map(\.id), true) } }
        }
        if g.custom {
            Button("폴더 지우기 (세션은 원래 자리로)", systemImage: "trash", role: .destructive) {
                if folderFilter == g.key { folderFilter = "" }
                Task { await dev.deleteFolder(g.key) }
            }
        }
    }

    @ViewBuilder func rowMenu(_ s: DevSession) -> some View {
        Button("열기", systemImage: "arrow.right.circle") { router.devSession = s.id }
        if supportsMultiWindow {
            Button("새 창에서 열기", systemImage: "macwindow.badge.plus") {
                openWindow(id: "detached", value: DetachedWindowTarget.devSession(s.id))
            }
        }
        Button("이름 바꾸기", systemImage: "pencil") { naming = Naming(title: "세션 이름 바꾸기", text: s.title, key: nil, renameSession: s.id) }
        if s.parentId == nil && s.confined != true {
            if let pid = dev.projectId(of: s) {
                if dev.isProjectMain(s) {
                    Button("메인 세션 해제", systemImage: "star.slash") {
                        Task {
                            if !(await dev.setProjectMain(pid, sessionId: nil)) {
                                store.toast = dev.error ?? "메인 세션을 해제하지 못했어요."
                            }
                        }
                    }
                } else {
                    Button("\(dev.project(pid)?.name ?? "프로젝트") 메인 세션으로 지정", systemImage: "star") {
                        Task {
                            if !(await dev.setProjectMain(pid, sessionId: s.id)) {
                                store.toast = dev.error ?? "메인 세션으로 지정하지 못했어요."
                            }
                        }
                    }
                }
            } else {
                let sameHostProjects = dev.projects.filter { $0.host == s.host }
                if !sameHostProjects.isEmpty {
                    Menu("프로젝트 메인 세션으로 지정", systemImage: "star") {
                        ForEach(sameHostProjects) { p in
                            Button(p.name, systemImage: "square.stack.3d.up") {
                                Task {
                                    if !(await dev.setProjectMain(p.id, sessionId: s.id)) {
                                        store.toast = dev.error ?? "메인 세션으로 지정하지 못했어요."
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        Button(dev.org.isPinned(s.id) ? "고정 해제" : "상단 고정", systemImage: dev.org.isPinned(s.id) ? "pin.slash" : "pin") {
            Task { await dev.pin(s.id, !dev.org.isPinned(s.id)) }
        }
        Menu("프로젝트·폴더로 옮기기", systemImage: "folder") {
            let here = dev.groupKey(of: s, in: index)
            ForEach(folderChoices, id: \.key) { f in
                Button {
                    Task {
                        if f.key.hasPrefix("project:") { await dev.setProject([s.id], projectId: String(f.key.dropFirst(8))) }
                        else { await dev.move([s.id], to: f.key == s.repoKey ? nil : f.key) }
                    }
                } label: {
                    Label(f.name, systemImage: here == f.key ? "checkmark" : (f.key.hasPrefix("project:") ? "square.stack.3d.up" : (f.custom ? "folder.fill" : "folder")))
                }
            }
            Divider()
            Button("새 폴더…", systemImage: "folder.badge.plus") { naming = Naming(title: "새 폴더", text: "", sessions: [s.id]) }
        }
        Button(dev.org.isArchived(s.id) ? "보관함에서 꺼내기" : "보관하기", systemImage: dev.org.isArchived(s.id) ? "tray.and.arrow.up" : "archivebox") {
            Task { await dev.archive([s.id], !dev.org.isArchived(s.id)) }
        }
        Divider()
        Button("세션 ID 복사", systemImage: "doc.on.doc") { Clipboard.copy(s.id) }
        if s.canStop { Button("멈추기", systemImage: "stop.fill") { Task { await dev.stop(s.id) } } }
        if s.deletable == true { Button("지우기", systemImage: "trash", role: .destructive) { pendingDeleteSession = s } }
    }
}

struct RepoHeader: View {
    @Environment(DevStore.self) private var dev
    var name: String
    var sessions: [DevSession]
    var custom = false
    /// Set for a 개발 탭 project group: its header gets "+" (new project session) and ⚙︎ (project settings).
    var project: DevProject? = nil
    var onNew: ((String) -> Void)? = nil
    var onEdit: ((DevProject) -> Void)? = nil
    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: project != nil ? "square.stack.3d.up.fill" : (custom ? "folder.fill.badge.person.crop" : "folder.fill")).foregroundStyle(.tint)
            Text(name).font(.headline).lineLimit(1).layoutPriority(2)
            if let project {
                let running = sessions.filter(\.isBusy).count
                let groupAskIds = Set(sessions.flatMap { dev.openAsks(for: $0.id).map(\.id) })
                let groupAskCount = !groupAskIds.isEmpty ? groupAskIds.count : sessions.filter { $0.openAskCount > 0 }.count
                if running == 0 && groupAskCount == 0 {
                    Text(project.repoNames.joined(separator: " · ")).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                }
                if running > 0 { Pill(text: "진행 \(running)", tint: .green).help("이 프로젝트에서 지금 일하는 세션 \(running)개") }
                if groupAskCount > 0 {
                    Pill(text: "질문 \(groupAskCount)", symbol: "questionmark.bubble.fill", tint: .teal)
                        .help("답변을 기다리는 질문이 \(groupAskCount)건 있어요.")
                }
                // shown once the server keeps main pointers (some project has one), so it never nags before that exists
                if dev.projects.contains(where: { $0.mainSessionId != nil }) && project.mainSessionId == nil {
                    Pill(text: "메인 없음", symbol: "star", tint: .orange)
                        .help("이 프로젝트를 지휘할 메인 세션이 아직 없어요. 메인 세션에게 일을 맡기면 하위 세션으로 나눠 진행해요.")
                }
            }
            if project == nil {
                let hosts = Set(sessions.map(\.host))
                ForEach(Array(hosts).sorted(), id: \.self) { h in HostBadge(hostId: h) }
            }
            Spacer(minLength: 4)
            let prs = sessions.compactMap(\.pr).filter { $0.state == "OPEN" }
            if !prs.isEmpty { Pill(text: "PR \(prs.count)", symbol: "arrow.triangle.pull", tint: .purple).help("열려 있는 PR \(prs.count)개") }
            Text("\(sessions.count)").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                .help("이 묶음의 세션 \(sessions.count)개 (하위 세션 포함)")
            if let project {
                Button { onEdit?(project) } label: { Image(systemName: "gearshape") }
                    .buttonStyle(.borderless).help("프로젝트 설정")
                Button { onNew?(project.id) } label: { Image(systemName: "plus.circle.fill") }
                    .buttonStyle(.borderless).help("이 프로젝트에서 새 세션")
            }
        }
    }
}

struct HostBadge: View {
    @Environment(DevStore.self) private var dev
    var hostId: String
    var body: some View {
        let h = dev.host(hostId)
        Text(h?.label ?? hostId)
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 6).padding(.vertical, 2)
            .foregroundStyle(h?.online == false ? Color.secondary : (hostId == "server" ? Color.indigo : Color.teal))
            .background(Capsule().fill((hostId == "server" ? Color.indigo : Color.teal).opacity(h?.online == false ? 0.06 : 0.14)))
    }
}

/// One session: which tool opened it (logo + name), the AIs taking part, the repo, which Mac, and how long ago.
struct DevSessionRow: View {
    @Environment(DevStore.self) private var dev
    var session: DevSession
    var showRepo: Bool
    var pinned = false
    /// Shown as "↳ parent" when the parent is not right above this row.
    var parentTitle: String? = nil
    /// Tree rollup: true when this session or anything below it works (shown as a green live dot and "작업 중").
    var treeWorking = false
    /// Tree rollup pill (e.g. "하위 3 · 작업 중 1"), built by `DevTreeRowView.pill(for:)`.
    var treePill: Pill? = nil
    /// Exact count of working descendants in the tree (used to merge subsession progress into one single pill).
    var treeWorkingCount: Int = 0
    /// Sub-session style: smaller avatar, lighter title, and an explicit live / idle indicator next to the time.
    var subStyle = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        // Keep a single TimelineView identity across updates: fast 30s cadence for countdowns/recent/mirrored-running rows,
        // gentle 5m cadence for older idle rows so relative timestamps still stay accurate without view identity churn.
        let fast = session.usageLimit != nil || (session.isMirrored && session.isRunning) || session.updatedAt.timeIntervalSinceNow > -3600
        TimelineView(.periodic(from: .now, by: fast ? 30 : 300)) { ctx in
            content(session.phase(now: ctx.date), label: session.phaseLabel(now: ctx.date), now: ctx.date)
        }
    }

    func content(_ phase: DevPhase, label: String, now: Date) -> some View {
        let askCount = dev.openAskCount(for: session)
        let openAsk = askCount > 0 ? dev.latestOpenAsk(for: session) : nil
        let selfWorking = session.isWorkingLike(now: now)
        // a main session that idles while its sub-sessions work still reads as working (needs-you / failed keep their colour)
        let rolledUpLive = treeWorking && phase == .idle
        // pulse only on tree rows (작업 중 / folders), so plain session lists elsewhere stay still
        let live = treeWorking && (phase == .working || rolledUpLive || selfWorking)
        let dotColor: Color = (askCount > 0 && (session.waiting == nil || session.waiting?.isOwnerAsk == true)) ? .teal
            : (rolledUpLive ? .green : phase.color)
        let avatar: CGFloat = subStyle ? 26 : 34
        let stateSymbol = rolledUpLive ? "bolt.fill" : phase.symbol
        let stateLabel = rolledUpLive ? "작업 중" : label
        let stateColor: Color = rolledUpLive ? .green : phase.color
        return HStack(alignment: .top, spacing: subStyle ? 8 : 10) {
            ZStack(alignment: .bottomTrailing) {
                AgentBadge(vendor: session.vendor, size: avatar)
                if phase != .idle || askCount > 0 || rolledUpLive {
                    DevLiveDot(color: dotColor, size: subStyle ? 8 : 10, pulsing: live && !reduceMotion)
                }
            }
            VStack(alignment: .leading, spacing: subStyle ? 2 : 3) {
                HStack(spacing: 6) {
                    if pinned { Image(systemName: "pin.fill").font(.caption2).foregroundStyle(.orange) }
                    if dev.isProjectMain(session) {
                        Pill(text: "메인", symbol: "star.fill", tint: Color(red: 0.80, green: 0.54, blue: 0.0))
                            .help("이 프로젝트의 메인 세션이에요. 지시를 받아 하위 세션에 나눠 맡기고, 검수·병합·배포까지 챙기는 지휘 세션이에요.")
                    }
                    Text(session.title)
                        .font(subStyle ? .subheadline.weight(.medium) : .subheadline.weight(.semibold))
                        .lineLimit(1)
                        .layoutPriority(1)
                    if askCount > 0 {
                        Pill(text: askCount > 1 ? "질문 \(askCount)" : "질문", symbol: "questionmark.bubble.fill", tint: .teal)
                            .help("답변을 기다리는 질문이 \(askCount)건 있어요.")
                    }
                    Spacer(minLength: 4)
                    if subStyle {
                        if selfWorking {
                            HStack(spacing: 4) {
                                ProgressView().controlSize(.mini)
                                Text("작업 중")
                            }
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.green)
                            .padding(.horizontal, 7).padding(.vertical, 2)
                            .background(Capsule().fill(Color.green.opacity(0.14)))
                            .fixedSize()
                            .layoutPriority(2)
                        } else if phase == .idle && askCount == 0 {
                            Image(systemName: "checkmark.circle").font(.caption2).foregroundStyle(.tertiary)
                                .accessibilityLabel("쉬는 중")
                        }
                    }
                    Text(session.updatedAt.shortLabel)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .monospacedDigit()
                        .fixedSize()
                        .layoutPriority(2)
                }
                if let parentTitle {
                    Text("↳ \(parentTitle)").font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                }
                Text(meta).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                if askCount > 0, let ask = openAsk {
                    let fromOther = (ask.sessionId != nil && ask.sessionId != session.id)
                    let childPrefix: String = {
                        guard fromOther else { return "" }
                        let title = ask.askerTitle ?? ask.sessionId.flatMap { dev.session($0)?.title } ?? "하위 세션"
                        return "\(title): "
                    }()
                    Text("답변 필요 · \(childPrefix)\(ask.question)\(askCount > 1 ? " 외 \(askCount - 1)건" : "")")
                        .font(.caption.weight(.medium)).foregroundStyle(.teal).lineLimit(1)
                } else if let w = session.waiting {
                    let kindLabel = w.isOwnerAsk ? "에이전트 질문" : (w.isProposal ? "하위 세션 제안" : "허락 요청")
                    Text("확인 필요 · \(kindLabel): \(w.title)\(w.count > 1 ? " 외 \(w.count - 1)건" : "")")
                        .font(.caption.weight(.medium)).foregroundStyle(w.isOwnerAsk ? .teal : .orange).lineLimit(1)
                } else {
                    // what it does now, in one word, then the last thing it said
                    (Text(Image(systemName: stateSymbol)).foregroundStyle(stateColor) + Text(" \(stateLabel)").fontWeight(.semibold).foregroundStyle(stateColor)
                        + Text(" · \(session.displayLine)").foregroundStyle(.secondary))
                        .font(.caption).lineLimit(1)
                }
                if hasBadges {
                    // wraps instead of running off the row on a 375pt iPhone / narrow split pane (pills never shrink)
                    TodoFlow(spacing: 5, lineSpacing: 4) {
                        // Single deduplicated subsession pill: never show both `↳ 하위 N · 작업 중 M` and `하위 X/Y` side by side.
                        mergedSubsessionPill
                        if session.resumable == true && !session.isBusy {
                            Pill(text: "재개 가능", symbol: "arrow.clockwise", tint: .blue)
                        }
                        DevSessionUsageBadge(sessionId: session.id)
                        if session.participants.count > 1 { ParticipantStack(models: session.participants, fallback: session.vendor, size: 16) }
                        if let pr = session.pr { PRBadge(pr: pr) }
                        if let n = session.unreadMessages, n > 0 { Pill(text: "메시지 \(n)", symbol: "envelope.fill", tint: .orange) }
                        if let subs = session.subagents, !subs.isEmpty { Pill(text: "서브에이전트 \(subs.count)", symbol: "person.2") }
                    }
                }
            }
        }
        .padding(.vertical, 4)
    }

    /// "개발 맥 · Claude Code · repo · branch": omits repo when already grouped under its repo section.
    var meta: String {
        var parts = [dev.host(session.host)?.label ?? session.host, DevListView.sourceName(session.source)]
        if showRepo, !session.repoName.isEmpty { parts.append(session.repoName) }
        if let b = session.branch, !b.isEmpty, b != "main" { parts.append(b) }
        return parts.joined(separator: " · ")
    }
    /// Progress of everything this session runs (nil when it runs nothing).
    var work: DevWorkProgress? { dev.workProgress(of: session) }
    /// One merged subsession pill combining tree rollup + orchestration completion so two "하위 …" badges never collide.
    @ViewBuilder var mergedSubsessionPill: some View {
        if let treePill, let w = work {
            if treeWorkingCount > 0 {
                Pill(
                    text: "완료 \(w.done)/\(w.total) · 작업 중 \(treeWorkingCount)",
                    symbol: "arrow.turn.down.right",
                    tint: .green
                )
                .help("하위 작업 \(w.total)개 중 \(w.done)개 완료 · \(treeWorkingCount)개 작업 중")
            } else if w.done > 0 {
                Pill(
                    text: "완료 \(w.done)/\(w.total)",
                    symbol: "arrow.turn.down.right",
                    tint: w.failed ? .red : w.busy ? .purple : (w.done == w.total ? .green : .orange)
                )
                .help("하위 작업 \(w.total)개 중 \(w.done)개가 끝났어요.")
            } else {
                treePill
            }
        } else if let treePill {
            treePill
        } else if let w = work {
            Pill(
                text: "하위 \(w.done)/\(w.total)",
                symbol: "point.3.connected.trianglepath.dotted",
                tint: w.busy ? .purple : w.failed ? .red : w.done < w.total ? .orange : .green
            )
            .help("이 세션이 맡긴 하위 작업 \(w.total)개 중 \(w.done)개가 끝났어요. 보라: 진행 중 · 주황: 남은 작업 있음 · 빨강: 실패 · 초록: 모두 끝")
        }
    }
    var hasBadges: Bool {
        work != nil || (session.resumable == true && !session.isBusy) || dev.usageForSession(session.id) != nil
            || treePill != nil || session.participants.count > 1 || session.pr != nil || (session.unreadMessages ?? 0) > 0 || !(session.subagents ?? []).isEmpty
    }
}

/// One line of a session tree. A main session (depth 0) gets a disclosure chevron and the tree rollup; a sub-session
/// hangs from connector rails (│ ├ └) inside a lightly tinted container, with a smaller avatar and its own live state.
struct DevTreeRowView: View {
    var row: DevTree.Row
    var showRepo: Bool
    var pinned: Bool
    var parentTitle: String?
    var onToggle: () -> Void
    var onSelect: (() -> Void)? = nil

    /// Width of one rail column; the depth-1 rail sits under the main row's avatar centre.
    static let column: CGFloat = 18
    /// Where the rail grid starts: chevron column (16) + spacing (4) + half the main avatar (17) - half a column.
    static let railOrigin: CGFloat = 16 + 4 + 17 - DevTreeRowView.column / 2

    var body: some View {
        if row.depth == 0 { mainRow } else { subRow }
    }

    private var mainRow: some View {
        HStack(alignment: .top, spacing: 4) {
            disclosure(height: 42)
            rowContent(subStyle: false)
        }
    }

    private var subRow: some View {
        let lead = Self.railOrigin + CGFloat(row.depth) * Self.column
        return HStack(alignment: .top, spacing: 0) {
            Color.clear.frame(width: lead, height: 1)
            HStack(alignment: .top, spacing: 2) {
                rowContent(subStyle: true)
                if row.childCount > 0 { disclosure(height: 34) }
            }
            .padding(.leading, 8).padding(.trailing, 4).padding(.vertical, 2)
            .background(Color.primary.opacity(0.035), in: .rect(cornerRadius: 12, style: .continuous))
        }
        .background(alignment: .topLeading) {
            DevTreeRails(depth: row.depth, ancestorHasNext: row.ancestorHasNext, isLast: row.isLastSibling,
                         origin: Self.railOrigin, column: Self.column, elbowY: 19)
                .fill(Color.secondary.opacity(0.4))
                .accessibilityHidden(true)
        }
    }

    @ViewBuilder
    private func rowContent(subStyle: Bool) -> some View {
        let rowView = DevSessionRow(
            session: row.session,
            showRepo: showRepo,
            pinned: pinned,
            parentTitle: parentTitle,
            treeWorking: row.isEffectivelyWorking,
            treePill: Self.pill(for: row),
            treeWorkingCount: row.workingBelowCount,
            subStyle: subStyle
        )
        if let onSelect {
            Button(action: onSelect) {
                rowView
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
        } else {
            rowView
        }
    }

    private func disclosure(height: CGFloat) -> some View {
        Button(action: onToggle) {
            Image(systemName: row.collapsed ? "chevron.right" : "chevron.down")
                .font(.caption2.weight(.bold)).foregroundStyle(.secondary)
                .frame(width: 16, height: height).contentShape(.rect)
        }
        .buttonStyle(.borderless)
        .opacity(row.childCount > 0 ? 1 : 0).disabled(row.childCount == 0)
        .accessibilityLabel(row.collapsed ? "하위 세션 펼치기" : "하위 세션 접기")
        .help(row.collapsed ? "하위 세션 \(row.childCount)개 펼치기" : "하위 세션 접기")
    }

    /// The tree rollup pill: green when something below works, a neutral count when sub-sessions are folded away,
    /// orange when a folded sub-session waits for the owner.
    static func pill(for r: DevTree.Row) -> Pill? {
        guard r.childCount > 0 else { return nil }
        if r.workingBelowCount > 0 {
            return Pill(text: "하위 \(r.childCount) · 작업 중 \(r.workingBelowCount)", symbol: "arrow.turn.down.right", tint: .green)
        }
        if r.session.isWorkingLike {
            return Pill(text: "작업 중 · 하위 \(r.childCount)", symbol: "arrow.turn.down.right", tint: .green)
        }
        if r.collapsed {
            let waiting = r.activeBelowCount
            return waiting > 0
                ? Pill(text: "하위 \(r.childCount) · 확인 \(waiting)", symbol: "arrow.turn.down.right", tint: .orange)
                : Pill(text: "하위 \(r.childCount)", symbol: "arrow.turn.down.right", tint: .secondary)
        }
        return nil
    }
}

/// Connector rails for a sub-session row, drawn as hairline rectangles so they line up across rows: a full `│` for
/// every ancestor that has a later sibling, then `├` (or `└` for the last sibling) into this row.
struct DevTreeRails: Shape {
    var depth: Int
    var ancestorHasNext: [Bool]
    var isLast: Bool
    var origin: CGFloat
    var column: CGFloat
    /// Height of the elbow (the avatar centre of a sub-session row).
    var elbowY: CGFloat
    var lineWidth: CGFloat = 1

    func path(in rect: CGRect) -> Path {
        var p = Path()
        guard depth > 0 else { return p }
        // reach a little past the row so rails meet the rows above and below despite list row spacing
        let top = rect.minY - 4
        let bottom = rect.maxY + 4
        func lineX(_ col: Int) -> CGFloat { origin + CGFloat(col) * column + column / 2 - lineWidth / 2 }
        for col in 0..<(depth - 1) where col < ancestorHasNext.count && ancestorHasNext[col] {
            p.addRect(CGRect(x: lineX(col), y: top, width: lineWidth, height: bottom - top))
        }
        let x = lineX(depth - 1)
        let elbow = min(elbowY, rect.midY)
        p.addRect(CGRect(x: x, y: top, width: lineWidth, height: (isLast ? elbow + lineWidth / 2 : bottom) - top))
        let armEnd = origin + CGFloat(depth) * column
        p.addRect(CGRect(x: x, y: elbow - lineWidth / 2, width: max(0, armEnd - x), height: lineWidth))
        return p
    }
}

/// A status dot on an avatar; pulses gently while the session (or its tree) works.
struct DevLiveDot: View {
    var color: Color
    var size: CGFloat = 10
    var pulsing = false
    var body: some View {
        let dot = Circle().fill(color).frame(width: size, height: size).overlay(Circle().stroke(.background, lineWidth: 2))
        if pulsing {
            dot.phaseAnimator([1.0, 0.45]) { v, o in v.opacity(o) } animation: { _ in .easeInOut(duration: 0.9) }
        } else {
            dot
        }
    }
}

struct PRBadge: View {
    var pr: DevPRBadge
    var body: some View {
        Pill(text: "#\(pr.number)", symbol: symbol, tint: tint)
    }
    var symbol: String {
        if pr.state == "MERGED" { return "arrow.triangle.merge" }
        switch pr.checks {
        case "success": return "checkmark.circle.fill"
        case "failure": return "xmark.circle.fill"
        case "pending": return "clock.fill"
        default: return "arrow.triangle.pull"
        }
    }
    var tint: Color {
        if pr.state == "MERGED" { return .purple }
        if pr.state == "CLOSED" { return .secondary }
        switch pr.checks {
        case "success": return .green
        case "failure": return .red
        case "pending": return .orange
        default: return .blue
        }
    }
}

/// Overlapping logos of the AIs in a session.
struct ParticipantStack: View {
    @Environment(DevStore.self) private var dev
    var models: [String]
    var fallback: Vendor
    var size: CGFloat = 26
    var body: some View {
        let vendors = uniqueVendors
        ZStack(alignment: .leading) {
            ForEach(Array(vendors.enumerated()), id: \.offset) { i, v in
                AgentBadge(vendor: v, size: size).offset(x: CGFloat(i) * size * 0.55)
            }
        }
        .frame(width: size + CGFloat(max(0, vendors.count - 1)) * size * 0.55, alignment: .leading)
    }
    var uniqueVendors: [Vendor] {
        var out: [Vendor] = []
        for m in models { let v = dev.model(m)?.vendor ?? Vendor.of(model: m); if !out.contains(v) { out.append(v) } }
        return out.isEmpty ? [fallback] : out
    }
}

private extension View {
    /// The filter row runs edge to edge on iOS; macOS lists have no section margins to clear.
    @ViewBuilder func horizontalSectionMarginsZero() -> some View {
        #if os(iOS)
        self.listSectionMargins(.horizontal, 0)
        #else
        self
        #endif
    }
}

extension DevPhase {
    var color: Color {
        switch self {
        case .needsYou: .orange
        case .working: .green
        case .waitingOnWork: .blue
        case .rateLimited: .orange
        case .failed: .red
        case .idle: .secondary
        }
    }
    var symbol: String {
        switch self {
        case .needsYou: "hand.raised.fill"
        case .working: "bolt.fill"
        case .waitingOnWork: "hourglass"
        case .rateLimited: "hourglass.badge.exclamationmark"
        case .failed: "exclamationmark.triangle.fill"
        case .idle: "checkmark.circle"
        }
    }
    /// One sentence for the session screen: what goes on and what the owner can do.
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

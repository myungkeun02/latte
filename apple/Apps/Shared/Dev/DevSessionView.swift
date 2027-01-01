import SwiftUI
import UniformTypeIdentifiers
import StudioCore

/// Coding session workspace: quiet transcript, 3-slot toolbar + Context popover, single-card composer, and unified split/panel workspace.
struct DevSessionView: View {
    @Environment(DevStore.self) private var dev
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    @Environment(\.isActiveTab) private var isActiveTab
    @Environment(\.usageSceneId) private var usageSceneId
    @Environment(\.openWindow) private var openWindow
    @Environment(\.isDetachedWindow) private var isDetachedWindow
    @Environment(\.supportsMultiWindow) private var supportsMultiWindow
    @Environment(\.desktopInspectorWidth) private var desktopInspectorWidth
    @Environment(\.horizontalSizeClass) private var sizeClass

    var sessionId: String
    var onOpenFanout: (String) -> Void = { _ in }
    var hasListColumn: Bool = false

    @State private var panel = false
    #if os(iOS)
    @State private var showWebPreviewSheet = false
    @State private var pendingOpenSimulatorPanel = false
    #endif
    @State private var lastAppliedPanelToken = -1
    @State private var panelTab: DevPanelTab = .diff
    @State private var panelPreviewSub: DevPreviewSubTab = .web
    @State private var panelContextSub: DevContextSubTab = .pr
    #if DEBUG
    @State private var inspectorDetent: PresentationDetent = Router.debugArgValue("-ax.designDemo") != nil ? .large : .medium
    #else
    @State private var inspectorDetent: PresentationDetent = .medium
    #endif
    @State private var workspace: DevSessionWorkspaceState
    @State private var browserController = DevBrowserController()
    @State private var showContextPopover = false
    @State private var activeSheet: SessionSheet?
    @State private var renaming = false
    @State private var newTitle = ""
    @State private var confirmDelete = false
    @State private var loadingEarlier = false
    @State private var suppressAutoFollow = false
    @State private var chatPaneWidth: CGFloat = 600
    @State private var detailWidth: CGFloat = 0
    @State private var nearBottom = true
    @State private var atBottom = true
    @State private var hasUnreadBelow = false
    @State private var userScrolled = false
    @State private var scrollIntentSeq = 0
    @State private var scrollBusy = false
    @State private var followPending = false
    @State private var window = DevTranscriptWindow()
    @State private var keyboardUp = false
    @State private var scrollToAskNonce = 0
    @State private var droppedFiles: [OutgoingFile] = []
    @State private var droppedSkipped = 0
    @State private var latteQuestion: LatteQuestion?
    @State private var showSearch = false
    @State private var searchQuery = ""
    @State private var searchIndex = 0
    @State private var searchJumpNonce = 0
    @FocusState private var searchFocused: Bool

    private enum SessionSheet: Identifiable {
        case fork, message, review, instructions, subagent(DevSubagent)
        var id: String {
            switch self {
            case .fork: "fork"; case .message: "message"; case .review: "review"
            case .instructions: "instructions"; case .subagent(let s): "sub-\(s.id)"
            }
        }
    }

    private let layoutStore: DevWorkspaceLayoutStore

    init(sessionId: String, onOpenFanout: @escaping (String) -> Void = { _ in }, hasListColumn: Bool = false) {
        self.sessionId = sessionId
        self.onOpenFanout = onOpenFanout
        self.hasListColumn = hasListColumn
        let store = DevWorkspaceLayoutStore.shared
        self.layoutStore = store
        _workspace = State(initialValue: store.state(for: sessionId))
    }

    var session: DevSession? { dev.session(sessionId) }
    private static let minSplitWidth: CGFloat = 620

    private var supportsSplitWorkspace: Bool {
        #if os(macOS)
        detailWidth == 0 || detailWidth >= Self.minSplitWidth
        #else
        sizeClass == .regular && detailWidth >= Self.minSplitWidth
        #endif
    }

    private var usesBottomInspector: Bool {
        #if os(macOS)
        false
        #else
        sizeClass == .compact
        #endif
    }

    private var matchingTurnIds: [String] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard showSearch, !q.isEmpty, let turns = session?.turns else { return [] }
        return turns.compactMap { t in
            if t.text.localizedCaseInsensitiveContains(q) { return t.id }
            if let r = t.review, r.summary.localizedCaseInsensitiveContains(q)
                || (r.issues ?? []).contains(where: { $0.detail.localizedCaseInsensitiveContains(q) || ($0.file?.localizedCaseInsensitiveContains(q) == true) }) { return t.id }
            if (t.tools ?? []).contains(where: { $0.name.localizedCaseInsensitiveContains(q) || $0.summary.localizedCaseInsensitiveContains(q) || ($0.output?.localizedCaseInsensitiveContains(q) == true) }) { return t.id }
            return nil
        }
    }

    private var currentSearchTurnId: String? {
        let ids = matchingTurnIds
        return ids.isEmpty ? nil : ids[min(max(searchIndex, 0), ids.count - 1)]
    }

    func waitingOf(_ s: DevSession) -> DevWaiting? { s.waiting ?? dev.sessionSummary(s.id)?.waiting }

    func pendingPermission(_ s: DevSession, _ w: DevWaiting) -> DevPermission? {
        if let p = s.turns?.lazy.compactMap({ $0.permissions?.first { $0.id == w.id } }).first { return p.isPending ? p : nil }
        return DevPermission(id: w.id, tool: "tool", title: w.title)
    }

    func pendingOwnerAsk(_ s: DevSession, _ w: DevWaiting) -> DevOwnerAsk? {
        if let a = s.turns?.lazy.compactMap({ $0.ownerAsks?.first { $0.id == w.id } }).first { return a.isPending ? a : nil }
        if let a = dev.extraAsks(for: s.id).first(where: { $0.id == w.id }) { return a.isPending ? a : nil }
        if let a = dev.openAsks(for: s.id).first(where: { $0.id == w.id }) { return a.isPending ? a : nil }
        if let a = s.latestAsk, a.id == w.id { return a.isPending ? a : nil }
        return DevOwnerAsk(id: w.id, question: w.title, sessionId: s.id, askerTitle: s.title, host: s.host, at: w.since ?? s.updatedAt)
    }

    func isAskRenderedInTranscript(_ s: DevSession, _ askId: String) -> Bool {
        (s.turns?.contains(where: { $0.ownerAsks?.contains(where: { $0.id == askId && $0.isPending }) == true }) == true)
            || dev.extraAsks(for: s.id).contains(where: { $0.id == askId && $0.isPending })
    }

    private var devPanelView: some View {
        DevPanel(
            sessionId: sessionId, tab: $panelTab, previewSubTab: panelPreviewSub, contextSubTab: panelContextSub,
            browserController: browserController, previewURL: workspace.previewURL, previewHost: workspace.previewHost,
            initialTerminalMode: workspace.terminalMode,
            onPreviewTargetChange: { url, host in workspace.previewURL = url; workspace.previewHost = host; layoutStore.save(workspace, for: sessionId) },
            onTerminalModeChange: { mode in workspace.terminalMode = mode; layoutStore.save(workspace, for: sessionId) },
            onClosePanel: { withAnimation { panel = false } }
        )
    }

    var body: some View {
        Group {
            if supportsSplitWorkspace {
                DevSplitWorkspaceView(sessionId: sessionId, workspace: $workspace, browserController: browserController,
                                      onPersist: { layoutStore.save($0, for: sessionId) }) { chatPane }
            } else if usesBottomInspector {
                chatPane.inspector(isPresented: $panel) {
                    devPanelView
                        .inspectorColumnWidth(min: 280, ideal: desktopInspectorWidth, max: 520)
                        .presentationDetents(panelTab == .preview ? [.large] : [.medium, .large], selection: $inspectorDetent)
                        .presentationBackgroundInteraction(.enabled(upThrough: .medium))
                        .presentationBackground(.background)
                }
                .onChange(of: panelTab) { _, next in
                    if next == .preview { inspectorDetent = .large }
                }
            } else {
                chatPane.sheet(isPresented: $panel) {
                    NavigationStack {
                        devPanelView.navigationTitle(session?.title ?? "세션 패널")
                            #if os(iOS)
                            .navigationBarTitleDisplayMode(.inline)
                            #endif
                            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("닫기") { panel = false } } }
                    }
                    #if os(macOS)
                    .frame(minWidth: 520, idealWidth: 640, minHeight: 540, idealHeight: 680)
                    #endif
                }
            }
        }
        .background {
            Color.clear.onGeometryChange(for: CGFloat.self) { $0.size.width } action: { _, w in
                if w > 0, abs(w - detailWidth) > 1 { detailWidth = w; applyDeepLinkedPanelIfNeeded() }
            }
        }
        .onChange(of: supportsSplitWorkspace && workspace.root.leafCount > 1, initial: true) { _, open in
            if router.devInspectorOpen != open { router.devInspectorOpen = open }
        }
        .task(id: sessionId) {
            await dev.open(sessionId)
            if dev.session(sessionId)?.turns == nil, !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1.5))
                if !Task.isCancelled { await dev.open(sessionId) }
            }
        }
        .navigationTitle(session?.title ?? "세션")
        .navigationSubtitle(subtitle)
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        .toolbarVisibility(.hidden, for: .tabBar)
        #endif
        .toolbar { toolbar }
        .dropAttachments(enabled: session.map { dev.host($0.host)?.online != false } ?? false) { added, skipped in
            if !added.isEmpty { droppedFiles.append(contentsOf: added) }
            if skipped > 0 { droppedSkipped += skipped }
        }
        .onChange(of: router.inspectorToggleTrigger) { _, _ in if isActiveTab { toggleInspector() } }
        .onChange(of: router.searchTrigger) { _, _ in
            guard isActiveTab else { return }
            withAnimation(.snappy) { showSearch = true }; searchFocused = true
        }
        .onChange(of: router.refreshTrigger) { _, _ in
            guard isActiveTab else { return }
            Task { await dev.open(sessionId); if panel || workspace.root.contains(.diff) { await dev.loadDiff(sessionId) } }
        }
        .onAppear { applyDeepLinkedPanelIfNeeded() }
        .onChange(of: router.devPanel) { _, _ in applyDeepLinkedPanelIfNeeded() }
        .onChange(of: router.devLayoutNonce) { _, _ in applyRequestedLayout() }
        .latteAsk($latteQuestion)
        .onChange(of: sessionId) { _, next in
            #if os(iOS)
            pendingOpenSimulatorPanel = false
            showWebPreviewSheet = false
            #endif
            browserController.resetForNewSession()
            workspace = layoutStore.state(for: next)
            showSearch = false; searchQuery = ""; searchIndex = 0; hasUnreadBelow = false
            applyDeepLinkedPanelIfNeeded()
        }
        .onDisappear {
            if router.devInspectorOpen { router.devInspectorOpen = false }
            #if os(iOS)
            pendingOpenSimulatorPanel = false
            showWebPreviewSheet = false
            #endif
            browserController.teardownForSheetDismissal()
            dev.close(sessionId)
        }
        .userActivity(Router.devActivity) { a in a.title = session?.title; a.userInfo = ["session": sessionId]; a.isEligibleForHandoff = true }
        #if os(iOS)
        .sheet(isPresented: $showWebPreviewSheet, onDismiss: { cleanupWebPreviewSheet() }) {
            NavigationStack {
                DevBrowserPreviewView(
                    sessionId: sessionId,
                    initialURLText: workspace.previewURL,
                    initialHost: workspace.previewHost,
                    externalController: browserController,
                    onTargetChange: { url, host in
                        workspace.previewURL = url
                        workspace.previewHost = host
                        layoutStore.save(workspace, for: sessionId)
                    },
                    onOpenChatPane: { showWebPreviewSheet = false },
                    onSwitchToSimulator: {
                        pendingOpenSimulatorPanel = true
                        showWebPreviewSheet = false
                    }
                )
                .id("ios-web-preview-\(sessionId)")
                .navigationTitle("웹 미리보기")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("닫기") { showWebPreviewSheet = false }
                    }
                }
            }
            .presentationDetents([.large])
            .presentationDragIndicator(.visible)
        }
        #endif
        .sheet(item: $activeSheet) { item in
            switch item {
            case .fork: if let s = session { ForkSheet(parent: s) { router.devSession = $0 } }
            case .message: if let s = session { MessageSheet(from: s) }
            case .review: if let s = session { ReviewSheet(session: s) }
            case .instructions: InstructionsSheet(sessionId: sessionId)
            case .subagent(let sub): SubagentSheet(sessionId: sessionId, sub: sub)
            }
        }
        .onChange(of: supportsSplitWorkspace) { _, canSplit in
            if canSplit && panel { panel = false }
            #if os(iOS)
            if canSplit {
                pendingOpenSimulatorPanel = false
                if showWebPreviewSheet { showWebPreviewSheet = false }
            }
            #endif
        }
        .onChange(of: router.sheetDismissToken) { _, token in
            activeSheet = nil
            if router.devPanel == nil && lastAppliedPanelToken != token {
                panel = false
                #if os(iOS)
                pendingOpenSimulatorPanel = false
                showWebPreviewSheet = false
                #endif
            }
        }
        .environment(\.openSubagent, OpenSubagentAction { activeSheet = .subagent($0) })
        .environment(\.openDevPreviewURL, OpenDevPreviewURLAction { openPreviewLink($0) })
        .alert("세션 이름", isPresented: $renaming) {
            TextField("이름", text: $newTitle)
            Button("저장") { Task { await dev.rename(sessionId, title: newTitle) } }
            Button("취소", role: .cancel) {}
        }
        .confirmationDialog("이 세션을 지울까요?", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("지우기", role: .destructive) {
                Task {
                    if await dev.delete(sessionId) {
                        RelayPTYStore.shared.close(sessionId: sessionId); layoutStore.reset(for: sessionId); router.devSession = nil
                    } else if dev.error == nil { store.toast = "세션을 지우지 못했어요." }
                }
            }
            Button("취소", role: .cancel) {}
        } message: { Text("세션 대화 기록이 삭제되며 되돌릴 수 없어요.") }
    }

    // MARK: - Chat Pane + Search (#25) + Floating Scroll Pill (#24)

    private var chatPane: some View {
        let isSplit = supportsSplitWorkspace && workspace.root.leafCount > 1
        return Group {
            if isSplit {
                VStack(spacing: 0) {
                    chatTopBar
                    chatScrollBody.frame(maxWidth: .infinity, maxHeight: .infinity)
                    Divider()
                    chatBottomBar.padding(.vertical, 6)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity).clipped()
            } else {
                chatScrollBody
                    .safeAreaBar(edge: .top, spacing: 0) { chatTopBar }
                    .safeAreaBar(edge: .bottom, spacing: 0) { chatBottomBar }
            }
        }
    }

    /// Turns rendered by default; long 500+ turn sessions render the latest `turnWindow` turns and reveal older ones on demand.
    static let turnWindow = DevTranscriptWindow.size

    private func windowStart(_ turns: [DevTurn]) -> Int { window.start(in: turns) }

    private var canRewindow: Bool {
        window.canRewindow(session?.turns ?? [], nearBottom: nearBottom && atBottom, scrollBusy: scrollBusy)
    }

    private struct WindowTrigger: Equatable {
        var sessionId: String
        var count: Int
    }

    private var chatScrollBody: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let s = session {
                        let turns = s.turns ?? []
                        let start = windowStart(turns)
                        let visibleTurns = turns[start...]
                        if start > 0 {
                            revealEarlierButton(turns: turns, start: start, proxy: proxy)
                        } else if s.hasMore == true {
                            loadEarlierButton(turns: turns, proxy: proxy)
                        }
                        let lastAnswer = turns.lastIndex(where: { $0.role == "assistant" })
                        let lastOwner = turns.lastIndex(where: { $0.role == "user" }) ?? -1
                        let canGo = s.isPlanMode && !s.isRunning && dev.host(s.host)?.online != false
                        let matchSet = Set(matchingTurnIds)
                        let currentMatch = currentSearchTurnId
                        let visibleEntries = window.visibleEntries(in: turns)
                        let childSenderIds = dev.childSenders(of: sessionId, in: visibleTurns)
                        ForEach(visibleEntries) { entry in
                            let i = entry.index
                            let t = entry.turn
                            let retryPrompt: String? = t.status == "error" ? turns[..<i].last(where: { $0.role == "user" })?.text : nil
                            let fromChild = t.from.map { childSenderIds.contains($0.sessionId) } ?? false
                            DevTurnRow(
                                turn: t, sessionId: sessionId, isLatest: i == turns.count - 1,
                                showPlanGo: canGo && i == lastAnswer && i > lastOwner && t.status != "error" && (s.clearedAt == nil || t.at > s.clearedAt!),
                                retryPrompt: retryPrompt, isSearchMatch: matchSet.contains(t.id), isCurrentSearchMatch: currentMatch == t.id,
                                fromChild: fromChild
                            )
                            .equatable().id(t.id)
                        }
                        ExtraAskCards(sessionId: sessionId)
                        if s.turns == nil {
                            if let why = dev.openFailed[sessionId] { OpenFailedView(why: why) { Task { await dev.open(sessionId) } } }
                            else { loadingPlaceholder(topPadding: 60) }
                        }
                    } else if let why = dev.openFailed[sessionId] {
                        OpenFailedView(why: why) { Task { await dev.open(sessionId) } }
                    } else {
                        loadingPlaceholder(topPadding: 80)
                    }
                    Color.clear.frame(height: 1).id("end")
                }
                .padding(.horizontal, 16).padding(.top, 10)
                .frame(maxWidth: chatPaneWidth > 0 ? min(chatPaneWidth, 860) : 860)
                .frame(maxWidth: .infinity)
            }
            .frame(minWidth: 0, maxWidth: .infinity)
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { _, w in if w > 0 { chatPaneWidth = w } }
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
            .onScrollGeometryChange(for: CGFloat.self) { g in max(0, g.contentSize.height - g.visibleRect.maxY) } action: { _, dist in
                if dist < 160 && !nearBottom { nearBottom = true; hasUnreadBelow = false }
                else if dist > 260 && nearBottom { nearBottom = false }
            }
            .onScrollGeometryChange(for: Bool.self) { g in
                g.contentSize.height + g.contentInsets.bottom - g.visibleRect.maxY <= 1
            } action: { _, at in
                if atBottom != at { atBottom = at }
            }
            .onScrollPhaseChange { _, phase in
                if phase == .interacting { userScrolled = true; scrollIntentSeq &+= 1 }
                scrollBusy = phase != .idle
                if phase == .idle {
                    if followPending && nearBottom { proxy.scrollTo("end", anchor: .bottom) }
                    followPending = false
                }
            }
            .onChange(of: WindowTrigger(sessionId: sessionId, count: session?.turns?.count ?? 0), initial: true) { old, new in
                let turns = session?.turns ?? []
                let n = turns.count
                guard n > 0 else { window.pin(to: nil); return }
                if n <= Self.turnWindow {
                    window.pin(to: turns.first?.id)
                    return
                }
                if old.sessionId == new.sessionId, old.count > 0, old.count <= Self.turnWindow {
                    window.pin(to: turns.first?.id)
                    return
                }
                if let id = window.startId, turns.contains(where: { $0.id == id }) { return }
                window.pin(to: turns[n - Self.turnWindow].id)
            }
            .onChange(of: canRewindow, initial: true) { _, can in
                if can { window.rewindow(session?.turns ?? [], nearBottom: nearBottom && atBottom, scrollBusy: scrollBusy) }
            }
            .onChange(of: session?.turns?.last?.text.count) { _, _ in if nearBottom { follow(proxy, animated: false) } else { hasUnreadBelow = true } }
            .onChange(of: session?.turns?.last?.id) { _, _ in if nearBottom { follow(proxy, animated: true) } else { hasUnreadBelow = true } }
            .onChange(of: dev.sentNonce[sessionId] ?? 0) { _, _ in
                scrollIntentSeq &+= 1
                nearBottom = true; hasUnreadBelow = false; proxy.scrollTo("end", anchor: .bottom)
            }
            .onScrollGeometryChange(for: CGFloat.self) { $0.contentSize.height } action: { old, new in if abs(new - old) > 1 { follow(proxy, animated: false) } }
            #if os(iOS)
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
                let wasNear = nearBottom; keyboardUp = true
                if wasNear { withAnimation(.snappy) { proxy.scrollTo("end", anchor: .bottom) } }
            }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in keyboardUp = false }
            #endif
            .onChange(of: scrollToAskNonce) { _, _ in
                let targetId: String = {
                    guard let s = session, let w = waitingOf(s) else { return "end" }
                    let turns = s.turns ?? []
                    if let idx = turns.firstIndex(where: { $0.ownerAsks?.contains(where: { $0.id == w.id }) == true }) {
                        let tid = turns[idx].id
                        if idx < windowStart(turns) { window.pin(to: tid) }
                        return tid
                    }
                    let extras = dev.extraAsks(for: sessionId)
                    let pendingExtras = extras.filter(\.isPending)
                    if pendingExtras.count >= 2 && pendingExtras.contains(where: { $0.id == w.id }) { return "ask-batch-pending" }
                    return extras.contains(where: { $0.id == w.id }) ? "ask-\(w.id)" : "end"
                }()
                withAnimation(.snappy) { proxy.scrollTo(targetId, anchor: targetId == "end" ? .bottom : .center) }
            }
            .onChange(of: searchJumpNonce) { _, _ in
                if let id = currentSearchTurnId {
                    let turns = session?.turns ?? []
                    if let idx = turns.firstIndex(where: { $0.id == id }), idx < windowStart(turns) {
                        window.pin(to: id)
                    }
                    nearBottom = false
                    withAnimation(.snappy) { proxy.scrollTo(id, anchor: .center) }
                }
            }
            .onChange(of: searchQuery) { _, _ in searchIndex = 0; if !matchingTurnIds.isEmpty { searchJumpNonce += 1 } }
            .task(id: sessionId) {
                nearBottom = true; userScrolled = false; hasUnreadBelow = false; followPending = false
                window.cancelPrepend()
                for delay in [0, 120, 400] {
                    if delay > 0 { try? await Task.sleep(for: .milliseconds(delay)) }
                    guard !Task.isCancelled, !userScrolled else { return }
                    proxy.scrollTo("end", anchor: .bottom)
                }
            }
            .overlay(alignment: .bottomTrailing) {
                if !nearBottom && (session?.turns?.isEmpty == false) {
                    Button {
                        scrollIntentSeq &+= 1
                        nearBottom = true; hasUnreadBelow = false
                        withAnimation(.snappy) { proxy.scrollTo("end", anchor: .bottom) }
                    } label: {
                        Label(hasUnreadBelow ? "새 응답 ↓" : "맨 아래로", systemImage: "arrow.down")
                            .font(.caption.weight(.semibold)).padding(.horizontal, 12).padding(.vertical, 7)
                    }
                    .buttonStyle(.glassProminent).controlSize(.small)
                    .padding(.trailing, 16).padding(.bottom, 12)
                    .transition(.opacity.combined(with: .move(edge: .bottom)))
                    .accessibilityLabel("맨 아래로 이동").help("최신 응답으로 이동")
                }
            }
            .animation(.snappy, value: nearBottom)
        }
    }

    private func revealEarlierButton(turns: [DevTurn], start: Int, proxy: ScrollViewProxy) -> some View {
        let count = min(start, Self.turnWindow)
        return Button {
            let next = max(0, start - Self.turnWindow)
            let anchorId = turns[start].id
            nearBottom = false
            followPending = false
            let reveal = window.beginPrepend(from: turns[next].id)
            let intent = scrollIntentSeq
            Task {
                await Task.yield()
                if scrollIntentSeq == intent { proxy.scrollTo(anchorId, anchor: .top) }
                try? await Task.sleep(for: .milliseconds(250))
                window.endPrepend(reveal)
            }
        } label: {
            Label("이전 대화 \(count)턴 더 보기", systemImage: "chevron.up.circle").font(.footnote)
        }
        .buttonStyle(.glass).frame(maxWidth: .infinity)
    }

    private func loadEarlierButton(turns: [DevTurn], proxy: ScrollViewProxy) -> some View {
        Button {
            guard !loadingEarlier else { return }
            let anchorId = turns.first?.id
            let countBefore = turns.count
            let firstBefore = turns.first?.id
            nearBottom = false; followPending = false; suppressAutoFollow = true; loadingEarlier = true
            let intent = scrollIntentSeq
            Task {
                await dev.loadEarlier(sessionId)
                let updated = session?.turns ?? []
                var merge: Int?
                if updated.count > countBefore && updated.first?.id != firstBefore {
                    merge = window.beginPrepend(from: updated.first?.id)
                    await Task.yield()
                    if scrollIntentSeq == intent, let anchorId { proxy.scrollTo(anchorId, anchor: .top) }
                }
                try? await Task.sleep(for: .milliseconds(250))
                loadingEarlier = false; suppressAutoFollow = false
                if let merge { window.endPrepend(merge) }
            }
        } label: {
            HStack(spacing: 6) {
                if loadingEarlier { ProgressView().controlSize(.small) }
                Label(loadingEarlier ? "불러오는 중" : "이전 대화 더 보기", systemImage: "chevron.up.circle").font(.footnote)
            }
        }
        .buttonStyle(.glass).frame(maxWidth: .infinity).disabled(loadingEarlier)
    }

    private func loadingPlaceholder(topPadding: CGFloat) -> some View {
        VStack(spacing: 10) { ProgressView(); Text("대화를 불러오는 중…").font(.footnote).foregroundStyle(.secondary) }
            .frame(maxWidth: .infinity).padding(.top, topPadding)
    }

    private func follow(_ proxy: ScrollViewProxy, animated: Bool) {
        guard nearBottom, !loadingEarlier, !suppressAutoFollow, !window.prepending else { return }
        if scrollBusy { followPending = true; return }
        if animated { withAnimation(.snappy) { proxy.scrollTo("end", anchor: .bottom) } } else { proxy.scrollTo("end", anchor: .bottom) }
    }

    // MARK: - Top Bar (Quiet: Search + Live/Actionable Banners Only)

    @ViewBuilder
    private var chatTopBar: some View {
        let hasError = !(dev.error ?? "").isEmpty
        let hasCollab = session?.collab.map { $0.isRunning || $0.status == "needs_owner" || ($0.prUrl != nil && $0.status != "done") } == true
        let hasWorking = session.map { $0.isActivelyBusy() || (waitingOf($0) != nil && $0.collab?.status != "needs_owner") } == true
        let hasResumable = session.map { $0.resumable == true && !$0.isActivelyBusy() } == true
        let hasStatusNote = session.map { $0.isRunning && !($0.statusNote ?? "").isEmpty } == true
        let anyVisible = showSearch || hasError || hasCollab || session?.usageLimit != nil || hasResumable || hasWorking || hasStatusNote || session.flatMap { waitingOf($0) } != nil || session?.live?.isBrowser == true

        if anyVisible {
            VStack(spacing: 6) {
                if showSearch { inlineSearchBar.padding(.horizontal, 12) }
                if let err = dev.error, !err.isEmpty {
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill").font(.caption).foregroundStyle(.red)
                        Text(err).font(.caption.weight(.medium)).lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
                        Button { withAnimation(.snappy) { dev.error = nil } } label: {
                            Image(systemName: "xmark").font(.caption2.weight(.bold)).foregroundStyle(.secondary).frame(width: 22, height: 22).contentShape(.rect)
                        }
                        .buttonStyle(.plain).accessibilityLabel("오류 닫기").help("오류 닫기")
                    }
                    .padding(.horizontal, 12).padding(.vertical, 8)
                    .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.red.opacity(0.10)))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.red.opacity(0.28), lineWidth: 1))
                    .padding(.horizontal, 12)
                }
                if let c = session?.collab, hasCollab { CollabStepper(collab: c, dev: dev).padding(.horizontal, 12) }
                if let s = session, let ul = s.usageLimit { DevUsageLimitBanner(sessionId: sessionId, limit: ul).padding(.horizontal, 12) }
                if session != nil, hasResumable { DevResumableBanner(sessionId: sessionId).padding(.horizontal, 12) }
                if let s = session, hasWorking { WorkingIndicator(session: s, stop: s.canStop ? { Task { await dev.stop(sessionId) } } : nil).padding(.horizontal, 12) }
                if let s = session, hasStatusNote, let note = s.statusNote {
                    HStack(spacing: 6) {
                        Image(systemName: "antenna.radiowaves.left.and.right").font(.caption2).foregroundStyle(.teal)
                        Text(note).font(.caption.weight(.medium)).lineLimit(2)
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 12).padding(.vertical, 6)
                    .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.teal.opacity(0.10)))
                    .padding(.horizontal, 12)
                }
                if let s = session, let w = waitingOf(s) { topWaitingCard(s, w) }
                if let live = session?.live, live.isBrowser { DevBrowserLiveBanner(live: live).padding(.horizontal, 12) }
            }
            .padding(.vertical, 6).frame(maxWidth: .infinity).background(.background).overlay(alignment: .bottom) { Divider() }
        }
    }

    private var inlineSearchBar: some View {
        let count = matchingTurnIds.count
        return HStack(spacing: 6) {
            Image(systemName: "magnifyingglass").font(.caption).foregroundStyle(.secondary)
            TextField("이 세션 대화·도구 출력 검색…", text: $searchQuery)
                .textFieldStyle(.plain).font(.caption).focused($searchFocused).onSubmit { stepSearch(1) }
                #if os(macOS)
                .onKeyPress(.escape) { closeSearch(); return .handled }
                #endif
            if !searchQuery.isEmpty {
                Text(count > 0 ? "\(min(searchIndex + 1, count))/\(count)" : "0/0").font(.caption2.monospacedDigit()).foregroundStyle(count > 0 ? Color.secondary : Color.orange)
                Button { stepSearch(-1) } label: { Image(systemName: "chevron.up").font(.caption2).frame(width: 22, height: 22) }
                    .buttonStyle(.plain).disabled(count == 0).accessibilityLabel("이전 검색 결과").help("이전 결과")
                Button { stepSearch(1) } label: { Image(systemName: "chevron.down").font(.caption2).frame(width: 22, height: 22) }
                    .buttonStyle(.plain).disabled(count == 0).accessibilityLabel("다음 검색 결과").help("다음 결과")
                Button { searchQuery = ""; searchIndex = 0 } label: { Image(systemName: "xmark.circle.fill").font(.caption2).foregroundStyle(.secondary) }
                    .buttonStyle(.plain).accessibilityLabel("검색어 지우기").help("검색어 지우기")
            }
            Button(action: closeSearch) { Image(systemName: "xmark").font(.caption2.weight(.bold)).foregroundStyle(.secondary).frame(width: 22, height: 22) }
                .buttonStyle(.plain).accessibilityLabel("검색 닫기").help("검색 닫기 (Esc)")
        }
        .padding(.horizontal, 10).padding(.vertical, 6)
        .background(.background.secondary, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Color.primary.opacity(0.10), lineWidth: 1))
    }

    private func stepSearch(_ delta: Int) {
        let count = matchingTurnIds.count
        guard count > 0 else { return }
        searchIndex = (searchIndex + delta + count) % count
        searchJumpNonce += 1
    }

    private func closeSearch() { withAnimation(.snappy) { showSearch = false }; searchQuery = ""; searchIndex = 0 }

    @ViewBuilder
    private func topWaitingCard(_ s: DevSession, _ w: DevWaiting) -> some View {
        if w.isOwnerAsk, (!isAskRenderedInTranscript(s, w.id) || (!nearBottom && !keyboardUp)), let ask = pendingOwnerAsk(s, w) {
            let inT = isAskRenderedInTranscript(s, w.id)
            let jump: (() -> Void)? = inT ? { scrollToAskNonce += 1 } : (s.hasMore == true ? { _ = Task { await dev.loadEarlier(sessionId) } } : nil)
            OwnerAskCard(ask: ask, sessionId: ask.sessionId ?? sessionId, viewingSessionId: sessionId, compact: true,
                         jumpLabel: jump != nil ? (inT ? "대화에서 보기" : "이전 대화 불러오기") : nil, onJump: jump).padding(.horizontal, 12)
        } else if !w.isProposal, !w.isOwnerAsk, let p = pendingPermission(s, w) {
            PermissionCard(permission: p, sessionId: sessionId, compact: true).padding(.horizontal, 12)
        }
    }

    @ViewBuilder
    private var chatBottomBar: some View {
        if let s = session {
            if dev.host(s.host)?.online == false {
                Label("\(dev.host(s.host)?.label ?? s.host)이 오프라인이라 지금은 이어서 할 수 없어요", systemImage: "moon.zzz.fill")
                    .font(.footnote).padding(12).glassEffect(.regular, in: .capsule).padding(.bottom, 8)
            } else {
                DevComposer(session: s, compactPlaceholder: chatPaneWidth < 460, openReview: { activeSheet = .review },
                            incomingFiles: $droppedFiles, incomingDropSkipped: $droppedSkipped).id(s.id)
            }
        }
    }

    // MARK: - 3-Slot Frontier Toolbar (#03 & #04)

    var subtitle: String {
        guard let s = session else { return "" }
        let label = waitingOf(s) != nil ? DevPhase.needsYou.label : s.phaseLabel()
        return [label, dev.host(s.host)?.label ?? s.host, DevListView.sourceName(s.source)].joined(separator: " · ")
    }

    private var inspectorIsOpen: Bool { supportsSplitWorkspace ? workspace.root.leafCount > 1 : panel }

    private func toggleInspector() {
        if supportsSplitWorkspace {
            if workspace.root.leafCount > 1 { applyPreset(.singleChat) }
            else { withAnimation(.snappy) { workspace.root = workspace.root.ensuring(.diff, axis: .horizontal, ratio: 0.56) }; layoutStore.save(workspace, for: sessionId) }
        } else { withAnimation(.snappy) { panel.toggle() } }
    }

    @ToolbarContentBuilder var toolbar: some ToolbarContent {
        if session?.canStop == true {
            ToolbarItem(placement: .primaryAction) {
                Button { Task { await dev.stop(sessionId) } } label: {
                    Label("멈추기", systemImage: "stop.fill")
                        #if os(macOS)
                        .labelStyle(.iconOnly)
                        #endif
                }
                .tint(.red).accessibilityLabel("실행 중인 작업 멈추기").help("실행 중인 작업 멈추기")
            }
        }
        // Slot 1: [Session Context Pill] → Popover
        if let s = session {
            ToolbarItem(placement: .primaryAction) {
                Button { showContextPopover.toggle() } label: { sessionContextPillLabel(s) }
                    .buttonStyle(.plain)
                    .accessibilityLabel("세션 정보 및 참여 AI").help("브랜치 · 참여 AI · 토큰 · 하위 세션 정보 열기")
                    .popover(isPresented: $showContextPopover, arrowEdge: .bottom) {
                        SessionContextPopover(
                            session: s,
                            onOpenUsage: { showContextPopover = false; router.openUsage(inScene: usageSceneId) },
                            onOpenFanout: { fid in showContextPopover = false; onOpenFanout(fid) },
                            onAskLatte: { showContextPopover = false; askLatteAboutSession() }
                        ).presentationCompactAdaptation(.popover)
                    }
            }
        }
        // Direct iPhone Web Preview toolbar action
        #if os(iOS)
        if !supportsSplitWorkspace {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    Haptics.tap()
                    openWebPreviewOnIOS()
                } label: {
                    Label("웹 미리보기", systemImage: "globe")
                }
                .accessibilityLabel("웹 미리보기")
                .help("내장 웹 미리보기 열기")
            }
        }
        #endif
        // Slot 2: [Inspector / Split Toggle (⌥⌘I)]
        ToolbarItem(placement: .primaryAction) {
            Menu {
                Section("패널 열기") {
                    ForEach(DevPanelTab.allCases) { tab in Button { openUnifiedTab(tab) } label: { Label(tab.title, systemImage: tab.symbol) } }
                }
                if supportsSplitWorkspace {
                    Section("분할 레이아웃") {
                        ForEach(DevWorkspacePreset.allCases) { preset in
                            Button { applyPreset(preset) } label: {
                                let suffix = Router.devLayoutShortcuts.firstIndex(of: preset).map { "  ⌃⌘\($0 + 1)" } ?? ""
                                Label("\(preset.title)\(suffix)", systemImage: preset.symbol)
                            }
                        }
                    }
                }
            } label: {
                Label("패널", systemImage: inspectorIsOpen ? "sidebar.trailing" : "rectangle.split.2x1")
                    #if os(macOS)
                    .labelStyle(.iconOnly)
                    #endif
            } primaryAction: { toggleInspector() }
            .accessibilityLabel("인스펙터 분할 패널 토글").help("변경 · 미리보기 · 터미널 · 컨텍스트 패널 (⌥⌘I)")
        }
        // Slot 3: [More (⋯)] — clean core actions
        ToolbarItem(placement: .primaryAction) {
            Menu {
                #if os(iOS)
                Button("웹 미리보기", systemImage: "globe") { openWebPreviewOnIOS() }
                #endif
                Button("세션 내 검색 (⌘F)", systemImage: "magnifyingglass") { withAnimation(.snappy) { showSearch = true }; searchFocused = true }
                Button("교차 리뷰 맡기기", systemImage: "checkmark.bubble") { activeSheet = .review }
                Button("하위 세션으로 나누기", systemImage: "arrow.triangle.branch") { activeSheet = .fork }
                Menu("세션 도구", systemImage: "wrench.and.screwdriver") {
                    Button("라떼에게 묻기", systemImage: "sparkles") { askLatteAboutSession() }.disabled(session == nil)
                    Button("다른 세션에 보내기", systemImage: "paperplane") { activeSheet = .message }
                    Button("지침·메모리 보기", systemImage: "doc.text.magnifyingglass") { activeSheet = .instructions }
                    Button("토큰 사용량과 한도", systemImage: "chart.bar.xaxis") { router.openUsage(inScene: usageSceneId) }
                    if session?.resumable == true && session?.isActivelyBusy() == false {
                        Button("중단된 작업 이어서 재개", systemImage: "play.fill") {
                            Task { if !(await dev.resume(sessionId)), dev.error == nil { store.toast = "작업을 재개하지 못했어요." } }
                        }
                    }
                    Divider()
                    if supportsMultiWindow && !isDetachedWindow {
                        Button("새 창에서 열기", systemImage: "macwindow.badge.plus") { openWindow(id: "detached", value: DetachedWindowTarget.devSession(sessionId)) }
                    }
                    Button("터미널 열기", systemImage: "terminal") { workspace.terminalMode = "ssh"; openPaneOrPanel(.terminal, tab: .terminal, ratio: 0.56) }
                    Button("CLI 명령 복사 (ax dev attach)", systemImage: "chevron.right.square") {
                        Clipboard.copy(DevTerminalBridge.cliShortcutCommand(for: sessionId)); store.toast = "ax dev attach 명령을 복사했어요."
                    }
                    Divider()
                    if let s = session, s.parentId == nil, s.confined != true, let pid = dev.projectId(of: s) {
                        let isMain = dev.isProjectMain(s)
                        Button(isMain ? "메인 세션 해제" : "\(dev.project(pid)?.name ?? "프로젝트") 메인 세션으로 지정", systemImage: isMain ? "star.slash" : "star") {
                            Task { if !(await dev.setProjectMain(pid, sessionId: isMain ? nil : s.id)) { store.toast = dev.error ?? "메인 세션 설정을 바꾸지 못했어요." } }
                        }
                    }
                    Button("이름 바꾸기", systemImage: "pencil") { newTitle = session?.title ?? ""; renaming = true }
                    Button("세션 ID 복사", systemImage: "doc.on.doc") { Clipboard.copy(sessionId) }
                }
                if session?.deletable == true {
                    Divider()
                    Button("세션 지우기", systemImage: "trash", role: .destructive) { confirmDelete = true }
                } else {
                    Button("이름 바꾸기", systemImage: "pencil") { newTitle = session?.title ?? ""; renaming = true }
                }
            } label: {
                Label("더보기", systemImage: "ellipsis")
                    #if os(macOS)
                    .labelStyle(.iconOnly)
                    #endif
            }
            .accessibilityLabel("더보기").help("세션 작업 메뉴")
        }
    }

    private func sessionContextPillLabel(_ s: DevSession) -> some View {
        let loc = (s.branch?.isEmpty == false ? s.branch! : s.repoName)
        let modelName = dev.model(s.model)?.chipLabel ?? plainModelName(s.model)
        let tok = dev.usageForSession(s.id).flatMap { $0.tokens > 0 ? UsageFormat.compactTokens($0.tokens) : nil }
        return HStack(spacing: 5) {
            AgentLogo(vendor: s.vendor, size: 13)
            if !loc.isEmpty { Text(loc).lineLimit(1).truncationMode(.middle).frame(maxWidth: 110); Text("·").foregroundStyle(.tertiary) }
            Text(modelName).lineLimit(1).frame(maxWidth: 90)
            if let tok { Text("·").foregroundStyle(.tertiary); Text(tok).monospacedDigit().foregroundStyle(.secondary) }
            if s.orchestration != nil || s.fanout != nil || s.remoteControlURL != nil { Circle().fill(Color.indigo).frame(width: 5, height: 5) }
            Image(systemName: "chevron.down").font(.system(size: 8, weight: .bold)).foregroundStyle(.tertiary)
        }
        .font(.caption.weight(.medium)).padding(.horizontal, 9).padding(.vertical, 5)
        .background(Color.primary.opacity(0.06), in: .capsule)
        .overlay(Capsule().strokeBorder(Color.primary.opacity(0.08), lineWidth: 1))
    }

    // MARK: - Panel / Preset / Web Preview Helpers

    #if os(iOS)
    private func openWebPreviewOnIOS() {
        pendingOpenSimulatorPanel = false
        if supportsSplitWorkspace {
            panelPreviewSub = .web
            if !workspace.root.contains(.preview) && !workspace.root.contains(.simulator) {
                withAnimation(.snappy) {
                    workspace.root = workspace.root.ensuring(.preview, axis: .horizontal, ratio: 0.48)
                }
                layoutStore.save(workspace, for: sessionId)
            }
        } else {
            panel = false
            panelPreviewSub = .web
            showWebPreviewSheet = true
        }
    }

    private func cleanupWebPreviewSheet() {
        showWebPreviewSheet = false
        browserController.teardownForSheetDismissal()
        if pendingOpenSimulatorPanel {
            pendingOpenSimulatorPanel = false
            panelPreviewSub = .simulator
            panelTab = .preview
            inspectorDetent = .large
            withAnimation(.snappy) { panel = true }
        }
    }
    #endif

    @MainActor
    private func openPreviewLink(_ url: URL) -> Bool {
        let defaultHost = session?.host ?? dev.hosts.first?.id ?? "server"
        guard let target = DevPreviewLinkRouter.route(
            url: url,
            defaultHost: defaultHost,
            hubBaseURL: store.client?.config.baseURL
        ) else {
            return false
        }
        if case .proxied(let host, _, _) = target {
            workspace.previewURL = target.displayLabel
            workspace.previewHost = host
            layoutStore.save(workspace, for: sessionId)
        }
        browserController.requestNavigation(to: target)
        Haptics.tap()
        if supportsSplitWorkspace {
            panelPreviewSub = .web
            if !workspace.root.contains(.preview) && !workspace.root.contains(.simulator) {
                withAnimation(.snappy) {
                    workspace.root = workspace.root.ensuring(.preview, axis: .horizontal, ratio: 0.48)
                }
                layoutStore.save(workspace, for: sessionId)
            }
        } else {
            #if os(iOS)
            panel = false
            panelPreviewSub = .web
            showWebPreviewSheet = true
            #else
            panelPreviewSub = .web
            panelTab = .preview
            withAnimation(.snappy) { panel = true }
            #endif
        }
        return true
    }

    private func openUnifiedTab(_ tab: DevPanelTab) {
        if supportsSplitWorkspace {
            withAnimation(.snappy) { workspace.root = workspace.root.ensuring(tab.primaryPaneKind, axis: .horizontal, ratio: 0.54) }
            layoutStore.save(workspace, for: sessionId)
        } else {
            #if os(iOS)
            if tab == .preview {
                openWebPreviewOnIOS()
                return
            }
            #endif
            panelTab = tab
            withAnimation(.snappy) { panel = true }
        }
    }

    private func applyDeepLinkedPanelIfNeeded() {
        guard let req = router.devPanel, !req.isEmpty else { return }
        #if os(macOS)
        if detailWidth == 0 { return }
        #else
        if sizeClass == .regular && detailWidth == 0 { return }
        #endif
        router.devPanel = nil; lastAppliedPanelToken = router.sheetDismissToken
        switch req.lowercased() {
        case "preview":
            panelPreviewSub = .web
            #if os(iOS)
            if !supportsSplitWorkspace { openWebPreviewOnIOS(); return }
            #endif
            openPaneOrPanel(.preview, tab: .preview, ratio: 0.48)
        case "simulator", "sim": panelPreviewSub = .simulator; openPaneOrPanel(.simulator, tab: .preview, ratio: 0.52)
        case "terminal", "ssh":
            if req.lowercased() == "ssh" { workspace.terminalMode = "ssh"; layoutStore.save(workspace, for: sessionId) }
            openPaneOrPanel(.terminal, tab: .terminal, ratio: 0.50)
        case "diff", "changes": openPaneOrPanel(.diff, tab: .diff, ratio: 0.56)
        case "issues": panelContextSub = .issues; openPaneOrPanel(.issues, tab: .context, ratio: 0.56)
        case "pr": panelContextSub = .pr; openPaneOrPanel(.pr, tab: .context, ratio: 0.56)
        case "sessions": panelContextSub = .sessions; openPaneOrPanel(.sessions, tab: .context, ratio: 0.56)
        default: break
        }
    }

    private func openPaneOrPanel(_ kind: DevPaneKind, tab: DevPanelTab, ratio: Double) {
        if supportsSplitWorkspace {
            workspace.root = workspace.root.ensuring(kind, axis: .horizontal, ratio: ratio)
            layoutStore.save(workspace, for: sessionId)
        } else { panelTab = tab; panel = true }
    }

    private func applyPreset(_ preset: DevWorkspacePreset) {
        withAnimation(.snappy) { workspace.root = preset.makeTree() }; layoutStore.save(workspace, for: sessionId)
    }

    private func applyRequestedLayout() {
        guard isActiveTab, let preset = router.devLayoutRequest else { return }
        router.devLayoutRequest = nil
        if supportsSplitWorkspace { applyPreset(preset); return }
        switch preset {
        case .singleChat:
            #if os(iOS)
            pendingOpenSimulatorPanel = false
            showWebPreviewSheet = false
            #endif
            withAnimation { panel = false }
        case .chatPreview, .chatDiffPreview:
            #if os(iOS)
            openWebPreviewOnIOS()
            #else
            panelTab = .preview; withAnimation { panel = true }
            #endif
        case .chatTerminal, .quad: panelTab = .terminal; withAnimation { panel = true }
        case .chatDiff: panelTab = .diff; withAnimation { panel = true }
        }
    }

    private func askLatteAboutSession() {
        guard let s = session else { return }
        latteQuestion = LatteQuestion(
            text: "이 개발 세션이 지금 어디까지 왔는지, 막힌 부분이 있다면 원인과 다음에 할 일을 짧게 정리해 줘.",
            context: Self.latteContext(for: s, waiting: waitingOf(s), hostLabel: dev.host(s.host)?.label ?? s.host),
            title: "세션 요약"
        )
    }

    static func latteContext(for s: DevSession, waiting: DevWaiting?, hostLabel: String) -> String {
        var lines = ["화면: 개발 세션", "세션: \(s.title) (id \(s.id))", "에이전트: \(s.vendor.rawValue) · \(DevListView.sourceName(s.source))", "호스트: \(hostLabel)"]
        if !s.repoName.isEmpty { lines.append("저장소: \(s.repoName)") }
        if let b = s.branch, !b.isEmpty { lines.append("브랜치: \(b)") }
        lines.append("상태: \(waiting != nil ? DevPhase.needsYou.label : s.phaseLabel())")
        if let w = waiting { lines.append("기다리는 확인: \(w.title)") }
        if s.status == "error" || s.lastTurnStatus == "error" { lines.append("최근 오류: \(s.displayLine)") }
        else if !s.lastLine.isEmpty { lines.append("최근 턴: \(s.displayLine)") }
        return lines.joined(separator: "\n")
    }
}

// MARK: - Session Context Popover

struct SessionContextPopover: View {
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.openSubagent) private var openSubagent
    var session: DevSession
    var onOpenUsage: () -> Void = {}
    var onOpenFanout: (String) -> Void = { _ in }
    var onAskLatte: () -> Void = {}

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 6) {
                    Text(session.title).font(.subheadline.weight(.semibold)).lineLimit(2)
                    Spacer(minLength: 4)
                    Button(action: onAskLatte) { Label("라떼", systemImage: "sparkles").font(.caption2.weight(.semibold)) }
                        .buttonStyle(.glass).controlSize(.mini).help("이 세션 상태를 라떼에게 물어봐요")
                }
                TodoFlow(spacing: 6, lineSpacing: 5) {
                    if dev.isProjectMain(session) {
                        Pill(text: dev.project(dev.projectId(of: session)).map { "\($0.name) 메인" } ?? "메인", symbol: "star.fill", tint: Color(red: 0.80, green: 0.54, blue: 0.0))
                    }
                    HostBadge(hostId: session.host)
                    Pill(text: session.sourceLabel, tint: session.vendor.tint)
                    if !session.repoName.isEmpty { Pill(text: session.repoName, symbol: "folder", shrinks: true) }
                    if let b = session.branch, !b.isEmpty { Pill(text: b, symbol: "arrow.triangle.branch", shrinks: true) }
                    if let pr = session.pr, let url = DiffURLSafety.safeWebURL(pr.url) { Link(destination: url) { PRBadge(pr: pr) } }
                    else if let pr = session.pr { PRBadge(pr: pr) }
                    if let issue = session.issueRef, let u = DiffURLSafety.safeWebURL(issue.url) {
                        Link(destination: u) { Pill(text: issue.identifier, symbol: "smallcircle.filled.circle", tint: issue.source == "linear" ? .indigo : .green) }
                    } else if let issue = session.issueRef {
                        Pill(text: issue.identifier, symbol: "smallcircle.filled.circle", tint: issue.source == "linear" ? .indigo : .green)
                    }
                }
                if let u = dev.usageForSession(session.id), u.tokens > 0 {
                    Button(action: onOpenUsage) {
                        HStack(spacing: 6) {
                            Image(systemName: "sparkles").foregroundStyle(.indigo)
                            Text("세션 토큰 \(UsageFormat.compactTokens(u.tokens))")
                            if u.estKrw >= 100 { Text("· \(UsageFormat.krw(u.estKrw))").foregroundStyle(.secondary) }
                            if u.cacheRead > 0 { Text("· 캐시 \(Int((u.cacheRead / max(u.inputTokens + u.cacheRead, 1) * 100).rounded()))%").foregroundStyle(.green) }
                            Spacer(minLength: 4)
                            Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                        }
                        .font(.caption.weight(.semibold)).monospacedDigit()
                        .padding(.horizontal, 10).padding(.vertical, 7)
                        .background(Color.indigo.opacity(0.08), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }.buttonStyle(.plain)
                }
                if let f = session.fanout {
                    Button { onOpenFanout(f.groupId) } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "rectangle.split.2x1.fill").foregroundStyle(.indigo)
                            Text(f.isWinner == true ? "병렬 비교 채택됨 · \(f.variantCount)개" : "병렬 비교 (\(f.variantCount)개 에이전트)").font(.caption.weight(.semibold))
                            Spacer()
                            Text("비교 열기").font(.caption2.weight(.semibold)).foregroundStyle(.indigo)
                        }
                        .padding(.horizontal, 10).padding(.vertical, 7)
                        .background(Color.indigo.opacity(0.10), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }.buttonStyle(.plain)
                }
                if let orch = session.orchestration {
                    DevOrchestrationCard(coordinator: session, summary: orch, workers: dev.children(of: session.id), insideCoordinator: true)
                }
                if session.copyOf != nil {
                    Label(session.copyOf == "antigravity" ? "앱 전용 대화 · Antigravity 앱에는 안 보여요" : "앱 전용 사본 · Claude 데스크톱에는 안 보여요",
                          systemImage: "doc.on.doc").font(.caption).foregroundStyle(.secondary)
                }
                if let url = session.remoteControlURL {
                    Link(destination: url) {
                        Label(session.copyOf == nil ? "Claude 앱에서 이어하기" : "원래 대화는 Claude 앱에서 이어하기", systemImage: "arrow.up.forward.app")
                            .font(.footnote.weight(.semibold)).frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.glassProminent).controlSize(.small)
                }
                Divider().opacity(0.5)
                VStack(alignment: .leading, spacing: 6) {
                    Text("참여 AI").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                    TodoFlow(spacing: 6, lineSpacing: 6) {
                        ForEach(session.participants, id: \.self) { m in
                            Menu {
                                Text(dev.model(m)?.summary ?? m)
                                if session.participants.count > 1 { Button("이 AI 빼기", systemImage: "minus.circle", role: .destructive) { Task { await dev.uninvite(session.id, model: m) } } }
                            } label: {
                                HStack(spacing: 4) {
                                    AgentLogo(vendor: dev.model(m)?.vendor ?? Vendor.of(model: m), size: 13)
                                    Text(dev.model(m)?.chipLabel ?? plainModelName(m)).font(.caption.weight(.semibold))
                                }
                                .padding(.horizontal, 8).padding(.vertical, 4).background(Color.primary.opacity(0.06), in: .capsule)
                            }.menuStyle(.button).buttonStyle(.plain)
                        }
                        Menu {
                            ForEach(dev.models.filter { !session.participants.contains($0.id) }) { m in
                                Button { Task { await dev.invite(session.id, model: m.id) } } label: { Label(m.label, systemImage: "plus") }
                            }
                        } label: {
                            Image(systemName: "plus").font(.caption2.weight(.bold)).frame(width: 24, height: 24).background(Color.primary.opacity(0.06), in: .circle)
                        }
                        .menuStyle(.button).buttonStyle(.plain).accessibilityLabel("이 세션에 AI 추가").help("이 세션에 AI 부르기")
                    }
                }
                if let p = session.parentId {
                    Button { router.devSession = p } label: { Label("상위 세션: \(dev.session(p)?.title ?? "열기")", systemImage: "arrow.up.left").font(.caption).lineLimit(1) }
                        .buttonStyle(.borderless)
                }
                if let subs = session.subagents, !subs.isEmpty {
                    DisclosureGroup {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(subs) { sub in
                                Button { openSubagent(sub) } label: {
                                    HStack(spacing: 6) {
                                        Image(systemName: sub.isRunning ? "circle.dotted" : "checkmark.circle").foregroundStyle(sub.isRunning ? .green : .secondary)
                                        Text(sub.title).lineLimit(1); Spacer()
                                        if let n = sub.turnCount { Text("\(n)턴").foregroundStyle(.secondary) }
                                    }.font(.caption)
                                }.buttonStyle(.borderless)
                            }
                        }.padding(.top, 4)
                    } label: {
                        Label("서브에이전트 \(subs.count)\(subs.contains(where: \.isRunning) ? " · 작업 중" : "")", systemImage: "person.2.wave.2").font(.caption.weight(.semibold))
                    }
                }
                let kids = dev.children(of: session.id)
                if !kids.isEmpty && session.orchestration == nil {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("하위 세션 \(kids.count)").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                        ForEach(kids) { k in ChildSessionLine(session: k) }
                    }
                }
            }
            .padding(14)
        }
        .frame(width: 340).frame(maxHeight: 460)
    }
}

/// Extra asks for this session not already embedded inside a loaded turn, isolated so fleet ask updates don't invalidate the transcript.
private struct ExtraAskCards: View {
    @Environment(DevStore.self) private var dev
    var sessionId: String

    var body: some View {
        let extraAsks = dev.extraAsks(for: sessionId)
        let pendingExtraAsks = extraAsks.filter(\.isPending)
        let settledExtraAsks = extraAsks.filter { !$0.isPending }
        if pendingExtraAsks.count >= 2 {
            OwnerAskBatchCard(asks: pendingExtraAsks, sessionId: sessionId, viewingSessionId: sessionId)
                .id("ask-batch-pending")
        } else {
            ForEach(pendingExtraAsks) { ask in
                OwnerAskCard(ask: ask, sessionId: ask.sessionId ?? sessionId, viewingSessionId: sessionId).id("ask-\(ask.id)")
            }
        }
        ForEach(settledExtraAsks) { ask in
            OwnerAskCard(ask: ask, sessionId: ask.sessionId ?? sessionId, viewingSessionId: sessionId).id("ask-\(ask.id)")
        }
    }
}

// MARK: - Turn Row & Turn View (#30)

struct DevTurnRow: View, Equatable {
    var turn: DevTurn; var sessionId: String; var isLatest: Bool; var showPlanGo: Bool
    var retryPrompt: String? = nil; var isSearchMatch: Bool = false; var isCurrentSearchMatch: Bool = false
    var fromChild: Bool = false
    var body: some View {
        DevTurnView(turn: turn, sessionId: sessionId, isLatest: isLatest, showPlanGo: showPlanGo,
                    retryPrompt: retryPrompt, isSearchMatch: isSearchMatch, isCurrentSearchMatch: isCurrentSearchMatch,
                    fromChild: fromChild)
    }
}

struct DevTurnView: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.openFile) private var openFile
    var turn: DevTurn; var sessionId: String; var isLatest = true; var showPlanGo = false
    var retryPrompt: String? = nil; var isSearchMatch = false; var isCurrentSearchMatch = false
    var fromChild: Bool = false

    @State private var showTools = false; @State private var expanded = false
    @State private var startingPlan = false; @State private var applyingReview = false
    @State private var retrying = false; @State private var copied = false

    var body: some View {
        Group {
            switch turn.role {
            case "user": userTurn
            case "review": reviewTurn
            case "message": messageTurn
            case "system", "tool": SystemNoteView(text: turn.text)
            default: assistantTurn
            }
        }
        .overlay {
            if isSearchMatch {
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .strokeBorder(isCurrentSearchMatch ? Color.accentColor : Color.accentColor.opacity(0.35), lineWidth: isCurrentSearchMatch ? 2 : 1)
                    .allowsHitTesting(false)
            }
        }
    }

    var isCompactionSummary: Bool {
        turn.text.contains("This session is being continued from a previous conversation") || turn.text.hasPrefix("<artifact-content-authored-by-others")
    }

    var cleanUserText: String {
        turn.text
            .replacingOccurrences(of: "<system-reminder>[\\s\\S]*?</system-reminder>", with: "", options: .regularExpression)
            .replacingOccurrences(of: "<[a-z-]+/>", with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    @ViewBuilder var userTurn: some View {
        if turn.selfStarted == true { collapsibleNote(title: "에이전트가 이어서 진행했어요", symbol: "arrow.clockwise.circle", tint: .blue) }
        else if turn.fromReport == true { collapsibleNote(title: "하위 세션 보고를 AI에게 전달했어요", symbol: "arrow.turn.down.right", tint: .secondary) }
        else if isCompactionSummary {
            VStack(alignment: .leading, spacing: 6) {
                Button { withAnimation(.snappy) { expanded.toggle() } } label: {
                    Label("이전 대화 요약 (맥락이 길어져 Claude가 정리함)", systemImage: expanded ? "chevron.up" : "text.badge.checkmark")
                        .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                }.buttonStyle(.plain)
                if expanded { MarkdownView(text: cleanUserText, compact: true).font(.caption) }
            }
            .padding(12).frame(maxWidth: .infinity, alignment: .leading).card(cornerRadius: 12)
        } else { userBubble }
    }

    private func collapsibleNote(title: String, symbol: String, tint: Color) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { withAnimation(.snappy) { expanded.toggle() } } label: {
                Label(title, systemImage: expanded ? "chevron.up" : symbol).font(.caption.weight(.semibold)).foregroundStyle(tint)
            }.buttonStyle(.plain)
            if expanded, !cleanUserText.isEmpty { MarkdownView(text: cleanUserText, compact: true).font(.caption).foregroundStyle(.secondary) }
        }
        .padding(.horizontal, 12).padding(.vertical, 8).frame(maxWidth: .infinity, alignment: .leading)
    }

    var userBubble: some View {
        let devImgs = turn.images ?? [], turnAtts = turn.attachments ?? []
        let imageDescriptors = Self.uniqueDescriptors(devImgs.map(FileDescriptor.from(devImage:)).filter { $0.kind == .image } + turnAtts.filter(\.isImage).map(FileDescriptor.from(attachment:)))
        let fileDescriptors = Self.uniqueDescriptors(devImgs.map(FileDescriptor.from(devImage:)).filter { $0.kind != .image } + turnAtts.filter { !$0.isImage }.map(FileDescriptor.from(attachment:)))
        let text = cleanUserText; let long = text.count > 600
        return HStack {
            Spacer(minLength: 40)
            VStack(alignment: .trailing, spacing: 8) {
                MessageAttachmentGallery(images: imageDescriptors, files: fileDescriptors, alignment: .trailing)
                if !text.isEmpty {
                    Text(long && !expanded ? String(text.prefix(420)) + "…" : text)
                        .textSelection(.enabled).padding(.horizontal, 14).padding(.vertical, 10)
                        .foregroundStyle(.white)
                        .background(RoundedRectangle(cornerRadius: 16, style: .continuous).fill(Color.accentColor.gradient))
                        .frame(maxWidth: 620, alignment: .trailing)
                        .contextMenu {
                            Button("복사", systemImage: "doc.on.doc") { Clipboard.copy(text); store.toast = "메시지를 복사했어요." }
                            Button("입력창에 다시 넣기", systemImage: "arrow.uturn.left") { dev.injectIntoComposer(sessionId, text: text); store.toast = "입력창에 다시 넣었어요." }
                        }
                    if long { Button(expanded ? "접기" : "전체 보기 (\(text.count)자)") { withAnimation(.snappy) { expanded.toggle() } }.font(.caption).buttonStyle(.borderless) }
                }
            }
        }
    }

    static func uniqueDescriptors(_ list: [FileDescriptor]) -> [FileDescriptor] {
        var seen = Set<FileSource>(); return list.filter { seen.insert($0.source).inserted }
    }

    private var isActiveTurn: Bool { guard turn.isRunning else { return false }; return dev.session(sessionId)?.isActivelyBusy() ?? true }

    var assistantTurn: some View {
        VStack(alignment: .leading, spacing: 8) {
            if turn.selfStarted == true { Label("에이전트가 이어서 진행했어요", systemImage: "arrow.clockwise.circle").font(.caption.weight(.semibold)).foregroundStyle(.blue) }
            HStack(spacing: 6) {
                AgentLogo(vendor: turn.resolvedVendor, size: 18)
                Text(dev.model(turn.model ?? "")?.label ?? turn.model.map(plainModelName) ?? turn.resolvedVendor.label).font(.caption.weight(.semibold))
                if let to = turn.to, !to.isEmpty {
                    Image(systemName: "arrow.right").font(.caption2).foregroundStyle(.secondary)
                    ForEach(to, id: \.self) { m in AgentLogo(vendor: dev.model(m)?.vendor ?? Vendor.of(model: m), size: 14) }
                }
                if let r = turn.collabRole { Pill(text: DevCollab.stageLabel(r == "discuss" ? "discuss" : r), tint: r == "review" ? .orange : r == "summary" ? .green : r == "consult" ? .purple : .secondary) }
                if isActiveTurn { ProgressView().controlSize(.mini) }
                if turn.interrupted == true { Pill(text: "중단됨", symbol: "arrow.clockwise.circle", tint: .blue) }
                else if turn.status == "error" { Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.red).font(.caption) }
                Spacer()
                if !turn.text.isEmpty && !isActiveTurn {
                    Button {
                        Clipboard.copy(turn.text); copied = true
                        Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
                    } label: {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc").font(.caption2).foregroundStyle(copied ? .green : .secondary).frame(width: 22, height: 22).contentShape(.rect)
                    }
                    .buttonStyle(.plain).accessibilityLabel("응답 복사").help("응답 복사")
                }
                Text(turn.at.formatted(date: .omitted, time: .shortened)).font(.caption2).foregroundStyle(.tertiary)
            }
            if let parts = turn.parts {
                ForEach(parts) { part in
                    switch part {
                    case .text(let t, _): MarkdownView(text: t, compact: true, baseDirectory: sessionRepoPath, streaming: isActiveTurn)
                    case .tools(let tools): ToolGroup(tools: tools, running: isActiveTurn, sessionId: sessionId)
                    }
                }
            } else {
                if let tools = turn.tools, !tools.isEmpty { ToolsSummary(tools: tools, expanded: $showTools, running: isActiveTurn, sessionId: sessionId) }
                if !turn.text.isEmpty { MarkdownView(text: turn.text, compact: true, baseDirectory: sessionRepoPath, streaming: isActiveTurn) }
            }
            let toolImages = toolOutputImageRefs
            if !toolImages.isEmpty { MarkdownImageGalleryStrip(refs: toolImages, allRefs: toolImages, baseDirectory: sessionRepoPath).padding(.top, 2) }
            if let atts = turn.attachments, !atts.isEmpty {
                MessageAttachmentGallery(images: Self.uniqueDescriptors(atts.filter(\.isImage).map(FileDescriptor.from(attachment:))),
                                         files: Self.uniqueDescriptors(atts.filter { !$0.isImage }.map(FileDescriptor.from(attachment:))), alignment: .leading).padding(.top, 2)
            }
            let perms = turn.permissions ?? []
            let autos = perms.filter(\.isAuto)
            if !autos.isEmpty { AutoAllowedLines(permissions: autos) }
            ForEach(perms.filter { !$0.isAuto }) { p in PermissionCard(permission: p, sessionId: sessionId) }
            ForEach(turn.proposals ?? []) { p in ProposalCard(proposal: p, sessionId: sessionId) }
            let turnAsks = turn.ownerAsks ?? []
            let pendingTurnAsks = turnAsks.filter(\.isPending)
            let settledTurnAsks = turnAsks.filter { !$0.isPending }
            if pendingTurnAsks.count >= 2 {
                OwnerAskBatchCard(asks: pendingTurnAsks, sessionId: sessionId, viewingSessionId: sessionId)
            } else {
                ForEach(pendingTurnAsks) { a in OwnerAskCard(ask: a, sessionId: a.sessionId ?? sessionId, viewingSessionId: sessionId) }
            }
            ForEach(settledTurnAsks) { a in OwnerAskCard(ask: a, sessionId: a.sessionId ?? sessionId, viewingSessionId: sessionId) }
            if turn.text.isEmpty && isActiveTurn && (turn.tools ?? []).isEmpty { Text("생각하는 중…").font(.callout).foregroundStyle(.secondary) }
            if turn.status == "error" && !isActiveTurn {
                Button {
                    guard !retrying else { return }
                    Haptics.tap(); retrying = true
                    let prompt = (retryPrompt?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? "이전 요청을 다시 시도해 주세요."
                    Task { defer { retrying = false }; _ = await dev.send(sessionId, prompt: prompt, targets: [], mode: "each", images: []) }
                } label: {
                    HStack(spacing: 5) {
                        if retrying { ProgressView().controlSize(.mini) } else { Image(systemName: "arrow.clockwise") }
                        Text(retrying ? "재시도 중…" : "다시 시도")
                    }.font(.caption.weight(.semibold))
                }
                .buttonStyle(.glass).controlSize(.small).disabled(retrying).padding(.top, 2)
            }
            if showPlanGo {
                HStack(spacing: 8) {
                    Button {
                        guard !startingPlan else { return }
                        Haptics.tap(); startingPlan = true
                        Task { defer { startingPlan = false }; guard await dev.setMode(sessionId, "auto") else { return }; await dev.send(sessionId, prompt: "좋아요, 이 계획대로 진행해 주세요.", targets: [], mode: "each", images: []) }
                    } label: {
                        HStack(spacing: 6) {
                            if startingPlan { ProgressView().controlSize(.small) } else { Image(systemName: "play.fill") }
                            Text(startingPlan ? "진행 시작 중…" : "이 계획대로 진행")
                        }
                    }
                    .buttonStyle(.glassProminent).disabled(startingPlan).fixedSize()
                    Text("자동 모드로 바꾸고 시작해요").font(.caption).foregroundStyle(.secondary).lineLimit(2)
                }.padding(.top, 2)
            }
            if let d = turn.diffStat, !d.isEmpty { Label(Self.shortStat(d), systemImage: "plusminus").font(.caption2).foregroundStyle(.green) }
            if let u = turn.usage, u.totalTokens > 0 || (u.estKrw ?? 0) >= 10 {
                HStack(spacing: 6) {
                    if u.totalTokens > 0 { Text("\(UsageFormat.compactTokens(Double(u.totalTokens))) tok") }
                    if let hit = u.cacheHitRate { Text("캐시 \(Int((hit * 100).rounded()))%").foregroundStyle(.green) }
                    if let r = u.reasoningTokens, r > 0 { Text("추론 \(UsageFormat.compactTokens(Double(r)))") }
                    if let krw = u.estKrw, krw >= 10 { Text(UsageFormat.krw(krw)) }
                    else if let usd = u.costUsd, usd > 0 { Text(String(format: "$%.3f", usd)) }
                    if let acct = u.account, !acct.isEmpty { Text("· \(acct)") }
                }
                .font(.caption2.monospacedDigit()).foregroundStyle(.tertiary)
            }
        }
        .contextMenu {
            Button("복사", systemImage: "doc.on.doc") { Clipboard.copy(turn.text) }
            if let u = turn.usage {
                Text([u.totalTokens > 0 ? "\(UsageFormat.compactTokens(Double(u.totalTokens))) tok" : nil, u.durationMs.map { "\($0 / 1000)초" }, u.estKrw.map { UsageFormat.krw($0) } ?? u.costUsd.map { String(format: "$%.3f", $0) }].compactMap { $0 }.joined(separator: " · "))
            }
        }
        .padding(.leading, 16).padding(.trailing, 14).padding(.vertical, 14)
        .background(RoundedRectangle(cornerRadius: 16, style: .continuous).fill(.background.secondary))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Color.primary.opacity(0.06), lineWidth: 1))
        .overlay(alignment: .leading) { RoundedRectangle(cornerRadius: 2).fill(turn.resolvedVendor.tint.opacity(0.8)).frame(width: 3).padding(.vertical, 14).padding(.leading, 3) }
    }

    static func shortStat(_ s: String) -> String {
        func num(_ w: String) -> Int? { s.range(of: "(\\d+) \(w)", options: .regularExpression).flatMap { Int(s[$0].split(separator: " ").first ?? "") } }
        let f = num("file"), a = num("insertion"), d = num("deletion")
        return (f == nil && a == nil && d == nil) ? s : [f.map { "파일 \($0)" }, "+\(a ?? 0) −\(d ?? 0)"].compactMap { $0 }.joined(separator: " · ")
    }

    var reviewTurn: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                AgentLogo(vendor: turn.resolvedVendor, size: 18)
                Text("교차 리뷰 · \(dev.model(turn.model ?? "")?.label ?? turn.model.map(plainModelName) ?? "")").font(.caption.weight(.semibold))
                Spacer()
                if let v = turn.review?.verdict {
                    Pill(text: v == "approved" ? "통과" : v == "changes_requested" ? "고칠 점 있음" : "의견",
                         symbol: v == "approved" ? "checkmark.seal.fill" : "exclamationmark.bubble.fill",
                         tint: v == "approved" ? .green : v == "changes_requested" ? .orange : .blue)
                }
            }
            Text(turn.review?.summary ?? turn.text).font(.callout)
            ForEach(Array((turn.review?.issues ?? []).enumerated()), id: \.offset) { _, i in
                HStack(alignment: .top, spacing: 8) {
                    Circle().fill(i.severity == "high" ? Color.red : i.severity == "medium" ? .orange : .yellow).frame(width: 8, height: 8).padding(.top, 6)
                    VStack(alignment: .leading, spacing: 2) {
                        if let f = i.file, !f.isEmpty {
                            Button { openWorkspaceFile(f) } label: {
                                HStack(spacing: 4) { Image(systemName: "doc.text").font(.caption2); Text(f).font(.caption.monospaced()).lineLimit(1).truncationMode(.head).underline() }.foregroundStyle(.tint)
                            }.buttonStyle(.plain).help("\(f) 파일 열기")
                        }
                        Text(i.detail).font(.subheadline)
                    }
                }
            }
            if turn.review?.verdict == "changes_requested" {
                Button {
                    guard !applyingReview else { return }
                    Haptics.tap(); applyingReview = true
                    Task { defer { applyingReview = false }; await dev.applyReview(sessionId, turnId: turn.id) }
                } label: {
                    HStack(spacing: 6) {
                        if applyingReview { ProgressView().controlSize(.small) } else { Image(systemName: "arrow.uturn.left.circle") }
                        Text(applyingReview ? "반영 요청 중…" : "이 리뷰 반영하기")
                    }
                }.buttonStyle(.glassProminent).disabled(applyingReview)
            }
        }
        .padding(14).card(cornerRadius: 16, tint: .orange)
    }

    private func openWorkspaceFile(_ rawPath: String) {
        guard let resolved = MarkdownView.resolveWorkspacePath(rawPath, baseDirectory: sessionRepoPath) else { store.toast = "파일 경로를 열 수 없어요."; return }
        #if os(macOS)
        if FileManager.default.fileExists(atPath: resolved) { openFile(.single(.localFile(url: URL(fileURLWithPath: resolved).standardizedFileURL))); return }
        #endif
        if store.client != nil, let remote = MarkdownView.remoteReadDescriptor(forPath: resolved) { openFile(.single(remote)) }
        else { store.toast = "파일을 열 수 없어요." }
    }

    var messageTurn: some View {
        let senderId = turn.from?.sessionId
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Button { if let senderId { router.devSession = senderId } } label: {
                    HStack(spacing: 5) {
                        Image(systemName: fromChild ? "arrow.turn.left.up" : "arrow.down.left.circle.fill")
                        Text(fromChild ? "하위 세션 보고 · \(turn.from?.title ?? "")" : "\(turn.from?.title ?? "다른 세션")에서 온 메시지").lineLimit(1)
                        if senderId != nil { Image(systemName: "arrow.up.right").font(.caption2).foregroundStyle(.secondary) }
                    }.font(.caption.weight(.semibold)).foregroundStyle(fromChild ? Color.indigo : Color.teal)
                }.buttonStyle(.borderless).disabled(senderId == nil)
                Spacer(minLength: 4)
                Text(turn.at.formatted(date: .omitted, time: .shortened)).font(.caption2).foregroundStyle(.tertiary).monospacedDigit().fixedSize()
            }
            MarkdownView(text: turn.text, compact: true, baseDirectory: sessionRepoPath)
        }
        .padding(14).card(cornerRadius: 16, tint: fromChild ? .indigo : .teal)
    }

    private var sessionRepoPath: String? { let p = dev.session(sessionId)?.repoPath ?? ""; return p.isEmpty ? nil : p }

    private var toolOutputImageRefs: [MarkdownView.InlineImageRef] {
        guard let tools = turn.tools, !tools.isEmpty else { return [] }
        var out: [MarkdownView.InlineImageRef] = []
        var seen = Set(MarkdownView.extractImageRefs(from: turn.text).map(\.rawPath))
        for t in tools {
            for blob in [t.output, t.summary].compactMap({ $0 }) where !blob.isEmpty {
                for ref in MarkdownView.extractImageRefs(from: blob) where seen.insert(ref.rawPath).inserted { out.append(ref) }
            }
        }
        return out
    }
}

// MARK: - Tool Summary, Diff & Working Indicator

struct ToolsSummary: View {
    var tools: [DevTool]; @Binding var expanded: Bool; var running: Bool; var sessionId: String = ""
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { withAnimation(.snappy) { expanded.toggle() } } label: {
                HStack(spacing: 6) {
                    Image(systemName: "wrench.and.screwdriver").font(.caption)
                    Text(summary).font(.caption.weight(.semibold))
                    if running, let last = tools.last(where: { $0.status == "running" }) ?? tools.last { Text("· \(last.summary)").font(.caption).foregroundStyle(.secondary).lineLimit(1) }
                    Spacer(); Image(systemName: expanded ? "chevron.up" : "chevron.down").font(.caption2)
                }.foregroundStyle(.secondary).contentShape(.rect)
            }.buttonStyle(.plain)
            if expanded { ForEach(tools) { ToolRow(tool: $0, sessionId: sessionId) } }
        }
        .padding(10).background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.primary.opacity(0.04)))
    }
    var summary: String {
        let e = tools.filter { $0.symbol == "pencil.line" }.count, c = tools.filter { $0.symbol == "terminal" }.count
        return ["도구 \(tools.count)개", e > 0 ? "수정 \(e)" : nil, c > 0 ? "명령 \(c)" : nil].compactMap { $0 }.joined(separator: " · ")
    }
}

struct ToolGroup: View {
    var tools: [DevTool]; var running: Bool; var sessionId: String; @State private var expanded = false
    var body: some View {
        let quiet = tools.count > 3 && !tools.contains(where: \.isEdit)
        if quiet && !expanded {
            ToolsSummary(tools: tools, expanded: $expanded, running: running && tools.contains { $0.status == "running" }, sessionId: sessionId)
        } else {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(tools) { ToolRow(tool: $0, sessionId: sessionId) }
                if quiet { Button("접기") { withAnimation(.snappy) { expanded = false } }.font(.caption).buttonStyle(.borderless) }
            }.padding(10).background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.primary.opacity(0.04)))
        }
    }
}

struct DiffView: View {
    var diff: String; var limit: Int? = 14; @State private var all = false
    var body: some View {
        let lines = diff.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        let shown = all || limit == nil ? lines : Array(lines.prefix(limit!))
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(shown.enumerated()), id: \.offset) { _, l in
                if l.hasPrefix("@@ ") {
                    Text(String(l.dropFirst(3))).font(.caption2.monospaced().weight(.semibold)).foregroundStyle(.secondary)
                        .lineLimit(1).truncationMode(.head).padding(.horizontal, 8).padding(.vertical, 3)
                } else {
                    let m = l.first ?? " "
                    Text(l.isEmpty ? " " : l).font(.caption.monospaced())
                        .foregroundStyle(m == "-" ? Color.red : m == "+" ? Color.green : Color.secondary)
                        .lineLimit(1).truncationMode(.tail).frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 8).padding(.vertical, 0.5)
                        .background(m == "-" ? Color.red.opacity(0.10) : m == "+" ? Color.green.opacity(0.10) : .clear)
                }
            }
            if !all, let limit, lines.count > limit {
                Button("\(lines.count - limit)줄 더 보기") { withAnimation(.snappy) { all = true } }.font(.caption2).buttonStyle(.borderless).padding(.top, 4).padding(.horizontal, 8)
            }
        }
        .padding(.vertical, 4).background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.primary.opacity(0.03))).clipShape(.rect(cornerRadius: 8)).textSelection(.enabled)
    }
}

struct ToolRow: View {
    @Environment(DevStore.self) private var dev
    var tool: DevTool; var sessionId: String = ""
    @State private var open = false; @State private var full: DevTool?
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button {
                withAnimation { open.toggle() }
                if open, tool.truncated == true, full == nil, !sessionId.isEmpty { Task { full = await dev.fullTool(sessionId, tool.id) } }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: tool.symbol).frame(width: 16).foregroundStyle(.secondary)
                    Text(tool.name).font(.caption.weight(.semibold)).fixedSize()
                    Text(tool.summary).font(.caption.monospaced()).lineLimit(1).truncationMode(.middle).foregroundStyle(.secondary)
                    Spacer(minLength: 4)
                    if tool.status == "running" { ProgressView().controlSize(.mini) }
                    else if tool.status == "error" { Image(systemName: "xmark.circle.fill").foregroundStyle(.red).font(.caption) }
                    if hasDetails { Image(systemName: open ? "chevron.down" : "chevron.right").font(.system(size: 9, weight: .semibold)).foregroundStyle(.tertiary) }
                }.contentShape(.rect)
            }.buttonStyle(.plain)
            if let d = tool.diff, !d.isEmpty, !open { DiffView(diff: d) }
            if open {
                let t = full ?? tool
                if let d = t.diff, !d.isEmpty { DiffView(diff: d, limit: nil) }
                if let i = t.input, !i.isEmpty, t.diff == nil { CodeBlock(language: "입력", code: String(i.prefix(20000))) }
                if let o = t.output, !o.isEmpty { CodeBlock(language: "결과", code: String(o.prefix(30000))) }
                if tool.truncated == true && full == nil { ProgressView().controlSize(.small) }
            }
        }
    }
    private var hasDetails: Bool { !(tool.diff ?? "").isEmpty || !(tool.input ?? "").isEmpty || !(tool.output ?? "").isEmpty || tool.truncated == true }
}

struct WorkingIndicator: View {
    @Environment(DevStore.self) private var dev
    var session: DevSession; var stop: (() -> Void)?
    var body: some View {
        let running = session.turns?.last(where: \.isRunning)
        let tool = running?.tools?.last(where: { $0.status == "running" }) ?? running?.tools?.last
        let waiting = session.waiting ?? dev.sessionSummary(session.id)?.waiting
        HStack(spacing: 10) {
            AgentLogo(vendor: running?.resolvedVendor ?? session.vendor, size: 18)
            VStack(alignment: .leading, spacing: 1) {
                if let waiting {
                    Label(waiting.isOwnerAsk ? "에이전트 질문" : "승인 대기중", systemImage: waiting.isOwnerAsk ? "questionmark.bubble.fill" : "hand.raised.fill")
                        .font(.footnote.weight(.semibold)).foregroundStyle(waiting.isOwnerAsk ? .teal : .orange)
                    Text(waiting.shortLine).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                } else {
                    Text("\(running == nil && session.isMirrored ? session.sourceLabel : (dev.model(running?.model ?? session.model)?.label ?? (running?.resolvedVendor ?? session.vendor).label)) \(session.isMirrored ? "데스크톱에서 작업 중" : "작업 중")\(running?.selfStarted == true ? " · 스스로 이어서" : "")").font(.footnote.weight(.semibold))
                    Text(tool.map { "지금: \(Self.stepName($0)) · \($0.summary)" } ?? (running == nil && session.collab?.isRunning == true ? "다음 단계로 넘어가는 중" : "생각하는 중")).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            Spacer()
            if waiting == nil { Text(running?.at ?? session.updatedAt, style: .timer).font(.caption.monospacedDigit()).foregroundStyle(.secondary) }
            if let stop {
                Button(action: stop) { Image(systemName: "stop.fill") }.buttonStyle(.glass).tint(.red).controlSize(.small).accessibilityLabel("멈추기").help("실행 중인 작업 멈추기")
            } else { Image(systemName: "desktopcomputer").foregroundStyle(.secondary).help("데스크톱 앱에서 돌고 있어요.") }
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(.background.secondary))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(waiting != nil ? Color.orange.opacity(0.35) : Color.primary.opacity(0.08), lineWidth: 1))
    }
    static func stepName(_ t: DevTool) -> String {
        switch t.symbol {
        case "terminal": "명령 실행"; case "pencil.line": "파일 수정"; case "doc.text.magnifyingglass": "파일 읽기"
        case "magnifyingglass": "찾기"; case "globe": "웹 확인"; case "checklist": "할 일 정리"; case "person.2": "하위 에이전트"
        default: t.name
        }
    }
}

struct SubagentSheet: View {
    @Environment(DevStore.self) private var dev
    @Environment(\.dismiss) private var dismiss
    var sessionId: String; var sub: DevSubagent
    @State private var detail: DevSession?; @State private var loaded = false
    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    if let turns = detail?.turns, !turns.isEmpty { ForEach(turns) { DevTurnView(turn: $0, sessionId: sessionId) } }
                    else if loaded { EmptyState(title: "서브에이전트 대화를 불러오지 못했어요", symbol: "person.2.slash") }
                    else { ProgressView().frame(maxWidth: .infinity).padding(.top, 60) }
                }.padding(16)
            }
            .navigationTitle(sub.title)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("닫기") { dismiss() } } }
            .task { detail = await dev.subagent(sessionId, sub.id); loaded = true }
        }
        .fileViewerPresenter().presentationDetents([.large])
    }
}

struct OpenSubagentAction: Sendable {
    private let handler: @MainActor @Sendable (DevSubagent) -> Void
    init(_ handler: @escaping @MainActor @Sendable (DevSubagent) -> Void = { _ in }) { self.handler = handler }
    @MainActor func callAsFunction(_ sub: DevSubagent) { handler(sub) }
}

extension EnvironmentValues { @Entry var openSubagent = OpenSubagentAction() }

// MARK: - CollabMode & Frontier Single-Card DevComposer (#06 + #23)

enum CollabMode: String, CaseIterable, Identifiable {
    case each, relay, discuss, build, ship
    var id: String { rawValue }
    var title: String { switch self { case .each: "각자 답하기"; case .relay: "이어 받기"; case .discuss: "토론"; case .build: "구현 → 검수"; case .ship: "구현 → 검수 → PR" } }
    var symbol: String { switch self { case .each: "square.stack"; case .relay: "arrow.triangle.turn.up.right.diamond"; case .discuss: "bubble.left.and.bubble.right"; case .build: "hammer"; case .ship: "shippingbox" } }
    var detail: String {
        switch self {
        case .each: "같은 지시에 고른 AI들이 차례로 각자 답해요."
        case .relay: "앞 AI의 결과를 다음 AI가 받아 이어 가요."
        case .discuss: "AI들이 서로의 말을 받아 토론하고 결론을 정리해요."
        case .build: "1번 AI가 구현하고 다른 회사 AI가 검수해요."
        case .ship: "구현·검수 통과 후 테스트·커밋·PR까지 진행해요."
        }
    }
    var harness: String? { self == .discuss || self == .build || self == .ship ? rawValue : nil }
}

struct DevComposer: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    var session: DevSession
    var compactPlaceholder = false
    var openReview: () -> Void = {}
    var incomingFiles: Binding<[OutgoingFile]> = .constant([])
    var incomingDropSkipped: Binding<Int> = .constant(0)

    @State private var text = ""; @State private var dropNote: String?; @State private var targets: [String] = []
    @State private var mode: CollabMode = .relay; @State private var files: [OutgoingFile] = []
    @State private var sending = false; @State private var sendError: String?
    @State private var multi = false; @State private var picked: String?
    @State private var fileHits: [String] = []; @State private var fileQuery: Task<Void, Never>?
    @State private var clipboardImage = false; @State private var showOptions = false; @State private var togglingAutoOrch = false
    @State private var suggestionIndex = 0; @State private var suggestionsDismissed = false
    @FocusState private var focused: Bool
    @State private var voice = VoiceInputController()
    @AppStorage(VoiceInputSettings.autoSendKey) private var autoSendVoice = VoiceInputSettings.defaultAutoSend

    var currentModel: String { picked ?? session.model }
    private var currentVendor: Vendor { dev.model(currentModel)?.vendor ?? Vendor.of(model: currentModel) }

    private enum MentionCandidate { case model(DevModel), file(String) }

    private var activeSlashMatches: [Slash] {
        guard !suggestionsDismissed, let q = slashQuery else { return [] }
        return slashCommands.filter { q.isEmpty || $0.name.lowercased().dropFirst().hasPrefix(q) }
    }
    private var activeMentionModels: [DevModel] {
        guard !suggestionsDismissed, let q = mentionQuery?.lowercased() else { return [] }
        return Array(dev.models.filter { q.isEmpty || $0.id.lowercased().contains(q) || $0.label.lowercased().contains(q) || $0.vendor.rawValue.contains(q) }.prefix(6))
    }
    private var activeMentionCandidates: [MentionCandidate] {
        guard !suggestionsDismissed, mentionQuery != nil else { return [] }
        return activeMentionModels.map(MentionCandidate.model) + fileHits.map(MentionCandidate.file)
    }
    private var activeSuggestionCount: Int { !activeSlashMatches.isEmpty ? activeSlashMatches.count : activeMentionCandidates.count }

    private func moveSuggestion(_ delta: Int) -> KeyPress.Result {
        let n = activeSuggestionCount; guard n > 0 else { return .ignored }
        suggestionIndex = (suggestionIndex + delta + n) % n; return .handled
    }

    private func commitSelectedSuggestion() -> Bool {
        if !activeSlashMatches.isEmpty {
            run(activeSlashMatches[min(max(suggestionIndex, 0), activeSlashMatches.count - 1)]); suggestionIndex = 0; return true
        }
        if !activeMentionCandidates.isEmpty {
            switch activeMentionCandidates[min(max(suggestionIndex, 0), activeMentionCandidates.count - 1)] {
            case .model(let m): pick(m); case .file(let f): pickFile(f)
            }
            suggestionIndex = 0; return true
        }
        return false
    }

    var body: some View {
        VStack(spacing: 6) {
            QueuedMessages(session: session)
            if let sendError {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.red)
                    Text(sendError).font(.caption).lineLimit(2); Spacer(minLength: 4)
                    Button { self.sendError = nil } label: { Image(systemName: "xmark").font(.caption2.weight(.semibold)) }
                        .buttonStyle(.plain).foregroundStyle(.secondary).accessibilityLabel("오류 닫기").help("오류 닫기")
                }
                .padding(.horizontal, 10).padding(.vertical, 6)
                .background(Color.red.opacity(0.12), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
            if let dropNote {
                Label(dropNote, systemImage: "exclamationmark.circle").font(.caption).foregroundStyle(.orange)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 6)
            }
            if session.willCopyDesktop { desktopCopyNotice }
            if !activeSlashMatches.isEmpty {
                SlashSuggestions(commands: activeSlashMatches, selectedIndex: suggestionIndex) { run($0) }
            } else if !activeMentionCandidates.isEmpty {
                let mc = activeMentionModels.count
                if !activeMentionModels.isEmpty { MentionSuggestions(models: activeMentionModels, selectedIndex: suggestionIndex < mc ? suggestionIndex : nil) { pick($0) } }
                if !fileHits.isEmpty { FileSuggestions(files: fileHits, selectedIndex: suggestionIndex >= mc ? (suggestionIndex - mc) : nil) { pickFile($0) } }
            }
            #if os(iOS)
            if clipboardImage && files.isEmpty {
                Button { pasteClipboardImage() } label: { Label("복사한 이미지 붙이기", systemImage: "doc.on.clipboard") }
                    .font(.caption).buttonStyle(.glass).frame(maxWidth: .infinity, alignment: .leading)
            }
            #endif

            VStack(alignment: .leading, spacing: 8) {
                if !files.isEmpty { AttachmentTray(files: $files) }
                VoiceStatusBar(voice: voice, canUseServerFallback: store.client != nil && store.capabilities.has("dictation"),
                               onFallbackStart: { startVoice(holdToTalk: false, forceServerFallback: true) })
                TextField(placeholder, text: $text, axis: .vertical)
                    .lineLimit(1...10).font(.body).focused($focused).textFieldStyle(.plain)
                    #if os(macOS)
                    .onKeyPress(.upArrow) { moveSuggestion(-1) }
                    .onKeyPress(.downArrow) { moveSuggestion(1) }
                    .onKeyPress(.tab) { commitSelectedSuggestion() ? .handled : .ignored }
                    .onKeyPress(.escape) { guard activeSuggestionCount > 0 else { return .ignored }; suggestionsDismissed = true; return .handled }
                    .composerReturnKey(isFocused: focused, send: { if !commitSelectedSuggestion() { submit() } })
                    .composerClipboardPaste(isFocused: { focused }) { pasted, skipped in
                        if !pasted.isEmpty { files.append(contentsOf: pasted) }
                        if skipped > 0 { dropNote = OutgoingFile.skippedMessage(count: skipped) }
                    }
                    .onPasteCommand(of: [.fileURL, .png, .tiff, .jpeg]) { attach($0) }
                    #endif
                HStack(spacing: 6) {
                    if multi { multiPill } else { modelChip }
                    modeMenu; optionsButton
                    Spacer(minLength: 4)
                    AttachMenu(files: $files) { dropNote = OutgoingFile.skippedMessage(count: $0) }
                    VoiceMicButton(voice: voice, onStart: { startVoice(holdToTalk: $0) }, onStop: { voice.stop(autoSendTrigger: $0) })
                    Button(action: submit) {
                        Group {
                            if sending { ProgressView().controlSize(.small) }
                            else { Image(systemName: "arrow.up").font(.subheadline.weight(.bold)) }
                        }.frame(width: 30, height: 30)
                    }
                    .buttonStyle(.glassProminent).buttonBorderShape(.circle)
                    .disabled((text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && files.isEmpty) || sending || voice.isBusyFinishing)
                    .accessibilityLabel("보내기")
                    #if os(macOS)
                    .help("보내기 (↩) · 줄바꿈 (⇧↩ / ⌥↩ / ⌘↩)")
                    #else
                    .help("보내기 (⌘↩)").keyboardShortcut(.return, modifiers: .command)
                    #endif
                }
            }
            .padding(.horizontal, 12).padding(.top, 10).padding(.bottom, 8)
            .background(.background.secondary, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(focused ? Color.accentColor.opacity(0.45) : Color.primary.opacity(0.10), lineWidth: 1).allowsHitTesting(false))
            .animation(.snappy(duration: 0.16), value: focused)
        }
        .padding(.horizontal, 12).padding(.bottom, 8).padding(.top, 4)
        .dropAttachments(enabled: true, showOverlay: false) { added, skipped in
            if !added.isEmpty { files.append(contentsOf: added) }
            if skipped > 0 { dropNote = OutgoingFile.skippedMessage(count: skipped) }
        }
        .task(id: dropNote) { guard dropNote != nil else { return }; try? await Task.sleep(for: .seconds(4)); if !Task.isCancelled { dropNote = nil } }
        .onChange(of: slashQuery) { _, _ in suggestionIndex = 0; suggestionsDismissed = false }
        .onChange(of: mentionQuery) { _, q in suggestionIndex = 0; suggestionsDismissed = false; searchFiles(q) }
        .onChange(of: fileHits.count) { _, _ in if activeSuggestionCount > 0, suggestionIndex >= activeSuggestionCount { suggestionIndex = 0 } }
        .animation(.snappy, value: voice.state)
        .composerVoice(voice, text: $text, client: { store.client }, canUseServerFallback: { store.capabilities.has("dictation") },
                       onSubmit: submit, onFocusAfterDictation: { focused = true })
        .onChange(of: incomingFiles.wrappedValue) { _, batch in guard !batch.isEmpty else { return }; files.append(contentsOf: batch); incomingFiles.wrappedValue = [] }
        .onChange(of: incomingDropSkipped.wrappedValue) { _, s in guard s > 0 else { return }; dropNote = OutgoingFile.skippedMessage(count: s); incomingDropSkipped.wrappedValue = 0 }
        .onAppear { restoreDraftFromStore(); drainPendingInjections() }
        .onChange(of: text) { _, next in dev.setComposerDraftText(next, for: session.id) }
        .onChange(of: files) { _, next in dev.setComposerDraftFiles(next.map { DevDraftAttachment(data: $0.data, name: $0.name, contentType: $0.contentType) }, for: session.id) }
        .onChange(of: selectionDraft) { _, next in dev.setComposerDraftSelection(next, for: session.id) }
        .onChange(of: dev.pendingInjections[session.id]?.count ?? 0) { _, _ in drainPendingInjections() }
        #if os(iOS)
        .onChange(of: focused) { _, f in if f { clipboardImage = UIPasteboard.general.hasImages } }
        #endif
    }

    @ViewBuilder private var desktopCopyNotice: some View {
        if let url = session.remoteControlURL {
            HStack(spacing: 8) {
                Link(destination: url) { Label("Claude 앱에서 이어하기", systemImage: "arrow.up.forward.app").font(.caption.weight(.semibold)) }
                    .buttonStyle(.glassProminent).controlSize(.mini)
                Text("여기서 보내면 사본으로 이어가요.").font(.caption2).foregroundStyle(.secondary).lineLimit(1); Spacer(minLength: 0)
            }.padding(.horizontal, 6)
        } else {
            Label(session.source == "antigravity" ? "보내면 앱 전용 새 대화로 이어가요. Antigravity 앱에는 안 보여요." : "보내면 앱 전용 사본으로 이어가요.", systemImage: "doc.on.doc")
                .font(.caption2).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 6)
        }
    }

    private var selectionDraft: DevComposerSelectionDraft { DevComposerSelectionDraft(picked: picked, targets: targets, mode: mode.rawValue, multi: multi) }

    private static func preview(_ data: Data, _ contentType: String) -> PlatformImage? {
        guard contentType.hasPrefix("image/") else { return nil }
        return ImageDownsampler.image(from: data, maxPixel: OutgoingImageEncoder.previewMaxPixel)
    }

    private func restoreDraftFromStore() {
        if text.isEmpty, let saved = dev.composerDraftText[session.id], !saved.isEmpty { text = saved }
        if files.isEmpty, let savedFiles = dev.composerDraftFiles[session.id], !savedFiles.isEmpty {
            files = savedFiles.map { OutgoingFile(data: $0.data, name: $0.name, contentType: $0.contentType, thumbnail: Self.preview($0.data, $0.contentType)) }
        }
        if let sel = dev.composerDraftSelection[session.id] {
            if picked == nil, let p = sel.picked { picked = p }
            if !multi && sel.multi { multi = true }
            if targets.isEmpty && !sel.targets.isEmpty { targets = sel.targets }
            if let m = CollabMode(rawValue: sel.mode) { mode = m }
        }
    }

    private func drainPendingInjections() {
        let items = dev.consumeInjections(for: session.id)
        guard !items.isEmpty else { return }
        for item in items {
            if !item.text.isEmpty { text = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? item.text : (text + "\n\n" + item.text) }
            if let data = item.attachmentData, let name = item.attachmentName, let ct = item.attachmentContentType {
                files.append(OutgoingFile(data: data, name: name, contentType: ct, thumbnail: Self.preview(data, ct)))
            }
        }
        focused = true
    }

    private func setMulti(_ on: Bool) { withAnimation(.snappy) { multi = on; targets = on ? [currentModel] : [] } }

    var modelChip: some View {
        Menu {
            if dev.model(currentModel) == nil, !currentModel.isEmpty { Button {} label: { Label(plainModelName(currentModel), systemImage: "checkmark") } }
            ForEach(dev.models) { m in Button { picked = m.id } label: { Label(m.label, systemImage: m.id == currentModel ? "checkmark" : "cpu") } }
            Divider(); Button("여러 AI에게 맡기기", systemImage: "person.3") { setMulti(true) }
        } label: {
            HStack(spacing: 4) {
                AgentLogo(vendor: currentVendor, size: 13)
                Text(dev.model(currentModel)?.chipLabel ?? plainModelName(currentModel)).lineLimit(1).truncationMode(.tail).frame(maxWidth: 130, alignment: .leading)
                Image(systemName: "chevron.down").font(.system(size: 8, weight: .bold)).foregroundStyle(.tertiary)
            }.controlChip()
        }
        .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
        .help(dev.model(currentModel)?.label ?? plainModelName(currentModel))
        .accessibilityLabel("모델: \(dev.model(currentModel)?.chipLabel ?? plainModelName(currentModel))")
    }

    var multiPill: some View {
        Button { showOptions = true } label: { Label("협업 (\(effectiveTargets.count))", systemImage: "person.3.fill").monospacedDigit().lineLimit(1).controlChip(tint: .accentColor) }
            .buttonStyle(.plain).contextMenu { Button("한 AI로", systemImage: "person") { setMulti(false) } }.help("멀티 AI 협업 설정 열기")
    }

    static let modes: [(String, String, String, String)] = [
        ("auto", "자동", "bolt.fill", "평소 작업은 묻지 않고 진행, 위험한 것만 물어요"),
        ("ask", "모두 묻기", "hand.raised.fill", "파일 수정·명령마다 허락을 받아요"),
        ("plan", "계획만", "list.bullet.clipboard", "읽고 계획만 세워요. 확인 후 진행해요"),
    ]

    var modeMenu: some View {
        let cur = session.approvalMode ?? "auto"
        let m = Self.modes.first { $0.0 == cur } ?? Self.modes[0]
        return Menu {
            ForEach(Self.modes, id: \.0) { x in Button { Task { await dev.setMode(session.id, x.0) } } label: { Label("\(x.1) — \(x.3)", systemImage: x.0 == cur ? "checkmark" : x.2) } }
        } label: { Label(m.1, systemImage: m.2).controlChip(tint: cur == "plan" ? .blue : cur == "ask" ? .orange : nil) }
        .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).help("승인 모드: \(m.1)").accessibilityLabel("승인 모드: \(m.1)")
    }

    private var hasNonDefaultOption: Bool {
        !EffortDisplay.isAuto(session.effort) || (session.parentId == nil && session.isAutoOrchestrateEnabled)
            || (session.contextFill.map { Self.contextPercent($0) >= 80 } ?? false) || multi
    }

    var optionsButton: some View {
        Button { showOptions.toggle() } label: {
            HStack(spacing: 4) {
                Image(systemName: "slider.horizontal.3")
                if hasNonDefaultOption { Circle().fill(Color.accentColor).frame(width: 5, height: 5) }
            }.controlChip(tint: showOptions ? .accentColor : nil)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("옵션 (멀티 AI · 추론 깊이 · 자동 협업 · 맥락)").help("옵션: 멀티 AI · 추론 깊이 · 자동 협업 · 대화 맥락")
        .popover(isPresented: $showOptions, arrowEdge: .top) {
            ViewThatFits(in: .vertical) { optionsContent; ScrollView { optionsContent } }
                .frame(width: 320).presentationCompactAdaptation(.popover)
        }
    }

    private var optionsContent: some View {
        VStack(alignment: .leading, spacing: 16) {
            if session.parentId == nil {
                VStack(alignment: .leading, spacing: 6) {
                    Toggle(isOn: Binding(get: { session.isAutoOrchestrateEnabled }, set: { next in
                        guard !togglingAutoOrch else { return }; togglingAutoOrch = true
                        Task { defer { togglingAutoOrch = false }; await dev.setAutoOrchestrate(sessionId: session.id, enabled: next) }
                    })) {
                        HStack(spacing: 6) {
                            optionHeader("자동 멀티모델 협업", systemImage: "point.3.connected.trianglepath.dotted")
                            if togglingAutoOrch { ProgressView().controlSize(.mini) }
                        }
                    }.toggleStyle(.switch).controlSize(.small).disabled(togglingAutoOrch)
                    Text("작업을 자동으로 하위 세션으로 나누고 다른 회사 모델끼리 교차 검수해요.").font(.caption2).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
            }
            if currentVendor != .agy {
                VStack(alignment: .leading, spacing: 8) {
                    optionHeader("추론 깊이", systemImage: "brain")
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 88), spacing: 6)], spacing: 6) {
                        ForEach(Self.efforts, id: \.1) { e in
                            let sel = EffortDisplay.isAuto(e.0) ? EffortDisplay.isAuto(session.effort) : session.effort == e.0
                            optionButton(e.1, systemImage: EffortDisplay.isAuto(e.0) ? "sparkles" : "brain", selected: sel, tint: EffortDisplay.isAuto(e.0) ? .teal : nil) {
                                Task { await dev.setEffort(session.id, e.0) }
                            }
                        }
                    }
                }
            }
            VStack(alignment: .leading, spacing: 8) {
                Toggle(isOn: Binding(get: { multi }, set: { setMulti($0) })) { optionHeader("멀티 AI 협업", systemImage: "person.3") }.toggleStyle(.switch).controlSize(.small)
                if multi {
                    Picker("협업 방식", selection: $mode) { ForEach(CollabMode.allCases) { Label($0.title, systemImage: $0.symbol).tag($0) } }.pickerStyle(.menu)
                    Text(mode.detail).font(.caption2).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    VStack(alignment: .leading, spacing: 4) {
                        Text("답할 AI").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                        ForEach(chipModels, id: \.self) { m in
                            Toggle(isOn: Binding(get: { targets.contains(m) }, set: { _ in toggle(m) })) {
                                HStack(spacing: 6) {
                                    AgentLogo(vendor: dev.model(m)?.vendor ?? Vendor.of(model: m), size: 14)
                                    Text(dev.model(m)?.chipLabel ?? plainModelName(m)).font(.callout).lineLimit(1)
                                    if let order = targets.firstIndex(of: m), targets.count > 1 {
                                        Text("\(order + 1)").font(.caption2.weight(.bold)).monospacedDigit().foregroundStyle(.white)
                                            .frame(width: 16, height: 16).background(Circle().fill(Color.accentColor))
                                    }
                                }
                            }.toggleStyle(.switch).controlSize(.mini)
                        }
                    }
                }
            }.animation(.snappy, value: multi)
            if let f = session.contextFill {
                let pct = Self.contextPercent(f)
                VStack(alignment: .leading, spacing: 8) {
                    HStack { optionHeader("대화 맥락", systemImage: "gauge.with.dots.needle.50percent"); Spacer(); Text("\(pct)%").font(.caption.weight(.semibold)).monospacedDigit().foregroundStyle(pct >= 80 ? .orange : .secondary) }
                    ProgressView(value: Double(pct), total: 100).tint(pct >= 80 ? .orange : .accentColor)
                    Text("\(f.used / 1000)k / \(f.window / 1000)k").font(.caption2).monospacedDigit().foregroundStyle(.secondary)
                    HStack(spacing: 6) {
                        if currentVendor == .claude { optionButton("/compact", systemImage: "arrow.down.right.and.arrow.up.left", selected: false) { showOptions = false; compact() } }
                        optionButton("/clear", systemImage: "sparkles", selected: false) { showOptions = false; Task { await dev.clearContext(session.id) } }
                    }
                }
            }
        }.padding(16).frame(maxWidth: .infinity, alignment: .leading)
    }

    private func optionHeader(_ title: String, systemImage: String) -> some View { Label(title, systemImage: systemImage).font(.caption.weight(.semibold)).foregroundStyle(.secondary) }

    @ViewBuilder private func optionButton(_ title: String, systemImage: String, selected: Bool, tint: Color? = nil, action: @escaping () -> Void) -> some View {
        let btn = Button(action: action) { Label(title, systemImage: systemImage).font(.caption.weight(.semibold)).lineLimit(1).minimumScaleFactor(0.8).frame(maxWidth: .infinity) }.controlSize(.small)
        if selected { btn.buttonStyle(.glassProminent).tint(tint ?? .accentColor) } else { btn.buttonStyle(.glass) }
    }

    static let efforts: [(String?, String)] = EffortDisplay.choices.map { ($0, EffortDisplay.isAuto($0) ? "자동 (알잘딱)" : EffortDisplay.label($0)) }
    static func contextPercent(_ f: (used: Int, window: Int)) -> Int { f.window > 0 ? min(100, Int((Double(f.used) / Double(f.window) * 100).rounded())) : 0 }
    var chipModels: [String] { session.participants + dev.models.map(\.id).filter { !session.participants.contains($0) }.prefix(4) }

    var placeholder: String {
        if effectiveTargets.count > 1 { return compactPlaceholder ? "\(mode.title) · 지시 입력" : "\(mode.title) · 지시를 적어 주세요" }
        if session.isActivelyBusy() { return compactPlaceholder ? "작업 중 · 대기열 추가" : "작업 중이에요 · 보내면 대기열에 넣어요" }
        if session.isPlanMode { return compactPlaceholder ? "계획 모드 · 지시 입력" : "계획만 세워요 · 무엇을 할지 적어 주세요" }
        return compactPlaceholder ? "지시 입력…" : "지시하기 · / 명령 · @ AI·파일"
    }

    var mentionQuery: String? {
        guard let last = text.split(omittingEmptySubsequences: false, whereSeparator: { $0 == " " || $0.isNewline }).last, last.hasPrefix("@") else { return nil }
        return String(last.dropFirst())
    }

    func searchFiles(_ q: String?) {
        fileQuery?.cancel()
        guard let q, q.count >= 2 else { fileHits = []; return }
        fileQuery = Task {
            try? await Task.sleep(for: .milliseconds(220)); guard !Task.isCancelled else { return }
            let hits = await dev.files(session.id, matching: q)
            if !Task.isCancelled { fileHits = Array(hits.prefix(8)) }
        }
    }

    func pick(_ m: DevModel) { replaceLastWord(with: "@\(m.vendor.rawValue) "); if multi, !targets.contains(m.id) { targets.append(m.id) } }
    func pickFile(_ path: String) { replaceLastWord(with: "@\(path) "); fileHits = [] }
    func replaceLastWord(with w: String) {
        if let cut = text.lastIndex(where: { $0 == " " || $0.isNewline }) { text = String(text[...cut]) + w } else { text = w }
    }

    struct Slash: Identifiable { var id: String { name }; var name: String; var detail: String; var symbol: String; var isRepoPlugin: Bool = false; var argsHint: String? = nil }

    var slashCommands: [Slash] {
        var out: [Slash] = currentVendor == .claude ? [Slash(name: "/compact", detail: "대화를 요약해 맥락을 줄여요", symbol: "arrow.down.right.and.arrow.up.left")] : []
        out += [
            Slash(name: "/clear", detail: "새 대화로 시작 (AI가 앞 대화를 잊어요)", symbol: "sparkles"),
            Slash(name: "/plan", detail: "계획만 세우기 모드", symbol: "list.bullet.clipboard"),
            Slash(name: "/auto", detail: "자동 모드", symbol: "bolt.fill"),
            Slash(name: "/ask", detail: "모든 작업 묻기 모드", symbol: "hand.raised.fill"),
            Slash(name: "/review", detail: "다른 AI에게 교차 리뷰 맡기기", symbol: "checkmark.bubble"),
        ]
        let builtIn = Set(out.map { $0.name.lowercased() })
        for item in RepoSlashCommands.merge(commands: session.plugins?.commands ?? [], excluding: builtIn) {
            out.append(Slash(name: item.name, detail: item.detail, symbol: "puzzlepiece.extension", isRepoPlugin: true, argsHint: item.argsHint))
        }
        return out
    }

    var slashQuery: String? { (text.hasPrefix("/") && !text.contains(" ") && !text.contains("\n")) ? String(text.dropFirst()).lowercased() : nil }

    @discardableResult func run(_ c: Slash) -> Bool {
        Haptics.tap()
        if c.isRepoPlugin {
            switch RepoSlashCommands.resolve(name: c.name, argsHint: c.argsHint, explicitSubmit: false) {
            case .prefill(let draft): text = draft
            case .send(let cmd): send(cmd)
            }
            return true
        }
        switch c.name {
        case "/compact": compact()
        case "/clear": text = ""; Task { await dev.clearContext(session.id) }
        case "/plan": text = ""; Task { await dev.setMode(session.id, "plan") }
        case "/auto": text = ""; Task { await dev.setMode(session.id, "auto") }
        case "/ask": text = ""; Task { await dev.setMode(session.id, "ask") }
        case "/review": text = ""; openReview()
        default: return false
        }
        return true
    }

    #if os(macOS)
    func attach(_ providers: [NSItemProvider]) { OutgoingFile.loadFromPaste(providers) { files.append($0) } }
    #else
    func pasteClipboardImage() {
        clipboardImage = false
        Task {
            let (added, skipped) = await OutgoingFile.fromClipboard()
            if !added.isEmpty { files.append(contentsOf: added); Haptics.tap() }
            if skipped > 0 { dropNote = OutgoingFile.skippedMessage(count: skipped) }
        }
    }
    #endif

    func toggle(_ m: String) { if let i = targets.firstIndex(of: m) { targets.remove(at: i) } else { targets.append(m) } }

    var effectiveTargets: [String] {
        let participants = (dev.session(session.id) ?? session).participants
        let mentioned = Mentions.targets(in: text, models: dev.models, participants: participants)
        if !multi { return mentioned.isEmpty ? (picked.map { [$0] } ?? []) : mentioned }
        return targets + mentioned.filter { !targets.contains($0) }
    }

    func compact() {
        guard let claude = ([currentModel, session.model] + session.participants).first(where: { (dev.model($0)?.vendor ?? Vendor.of(model: $0)) == .claude }) else { return }
        text = ""; sending = true; Haptics.tap()
        Task { await dev.send(session.id, prompt: "/compact", targets: [claude], mode: "each", images: [], collab: nil); sending = false }
    }

    func startVoice(holdToTalk: Bool, forceServerFallback: Bool = false) {
        voice.start(baseText: text, autoSend: autoSendVoice, holdToTalk: holdToTalk, client: { store.client },
                    canUseServerFallback: { store.capabilities.has("dictation") }, onTextChange: { text = $0 },
                    onAutoSend: submit, forceServerFallback: forceServerFallback)
    }

    func submit() {
        guard !sending, !voice.isBusyFinishing else { return }
        if voice.isActive { voice.stopForBackground() }
        let prompt = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if let c = slashCommands.first(where: { $0.name.lowercased() == prompt.lowercased() }) {
            if c.isRepoPlugin { if case .send(let cmd) = RepoSlashCommands.resolve(name: c.name, argsHint: c.argsHint, explicitSubmit: true) { send(cmd) }; return }
            run(c); return
        }
        guard !prompt.isEmpty || !files.isEmpty else { return }
        send(prompt.isEmpty ? "첨부한 파일을 봐 주세요." : prompt)
    }

    private func restoreFailedSend(savedText: String, prompt: String, pending: [OutgoingFile]) {
        text = FanoutMergePolicy.restoredDraftOnFailure(currentDraft: text, savedDraft: savedText, sentPrompt: prompt)
        files = pending + files.filter { c in !pending.contains { $0.id == c.id } }
        sendError = dev.error ?? "보내지 못했어요. 다시 시도해 주세요."; dev.error = nil
    }

    func send(_ prompt: String) {
        let cur = dev.session(session.id) ?? session; let t = effectiveTargets; let saved = text; let pending = files
        sendError = nil; text = ""; files = []; fileHits = []; sending = true; Haptics.tap()
        Task {
            guard let uploaded = await dev.attachAllWithResults(pending.map { DevDraftAttachment(data: $0.data, name: $0.name, contentType: $0.contentType) }) else {
                restoreFailedSend(savedText: saved, prompt: prompt, pending: pending); sending = false; return
            }
            var ids: [String] = []; var optRefs: [DevImageRef] = []
            for (draft, item) in zip(pending, uploaded) {
                let res = item.result; ids.append(res.id)
                if draft.isImage { ImageLoader.shared.seed(res.url, data: draft.data, client: store.client) }
                optRefs.append(DevImageRef(id: res.id, url: res.url, name: res.name ?? draft.name, contentType: res.contentType ?? draft.contentType, size: res.size ?? draft.data.count, kind: draft.isImage ? "image" : "file", localData: draft.data))
            }
            for m in t where !cur.participants.contains(m) { await dev.invite(cur.id, model: m) }
            let sev = t.count > 1
            let ok = await dev.send(cur.id, prompt: prompt, targets: t, mode: sev ? (mode.harness == nil ? mode.rawValue : "relay") : "each",
                                    images: ids, collab: sev ? mode.harness : nil, optimisticImages: optRefs.isEmpty ? nil : optRefs)
            if ok { OutgoingFile.evictPreviewCache(pending) } else { restoreFailedSend(savedText: saved, prompt: prompt, pending: pending) }
            sending = false
        }
    }
}

// MARK: - Suggestion Popups (#23)

struct SlashSuggestions: View {
    var commands: [DevComposer.Slash]; var selectedIndex: Int = 0; var pick: (DevComposer.Slash) -> Void
    var body: some View {
        let rows = VStack(alignment: .leading, spacing: 2) {
            ForEach(Array(commands.enumerated()), id: \.element.id) { idx, c in
                Button { pick(c) } label: {
                    HStack(spacing: 8) {
                        Image(systemName: c.symbol).frame(width: 18).foregroundStyle(idx == selectedIndex ? Color.accentColor : .secondary)
                        Text(c.name).font(.callout.monospaced().weight(.semibold))
                        Text(c.detail).font(.caption).foregroundStyle(.secondary).lineLimit(1); Spacer()
                    }
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .background(idx == selectedIndex ? Color.accentColor.opacity(0.14) : .clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .contentShape(.rect)
                }.buttonStyle(.plain)
            }
        }.padding(4)
        ViewThatFits(in: .vertical) { rows; ScrollView { rows }.frame(height: 220) }
            .frame(maxHeight: 220).glassEffect(.regular, in: .rect(cornerRadius: 12))
    }
}

struct FileSuggestions: View {
    var files: [String]; var selectedIndex: Int? = nil; var pick: (String) -> Void
    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            ForEach(Array(files.enumerated()), id: \.element) { idx, f in
                Button { pick(f) } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "doc.text").foregroundStyle(idx == selectedIndex ? Color.accentColor : .secondary).font(.caption)
                        Text((f as NSString).lastPathComponent).font(.caption.weight(.semibold))
                        Text(f).font(.caption2.monospaced()).foregroundStyle(.secondary).lineLimit(1).truncationMode(.head); Spacer()
                    }
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .background(idx == selectedIndex ? Color.accentColor.opacity(0.14) : .clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .contentShape(.rect)
                }.buttonStyle(.plain)
            }
        }.padding(4).glassEffect(.regular, in: .rect(cornerRadius: 12))
    }
}

struct MentionSuggestions: View {
    var models: [DevModel]; var selectedIndex: Int? = nil; var pick: (DevModel) -> Void
    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(Array(models.enumerated()), id: \.element.id) { idx, m in
                    Button { pick(m) } label: {
                        HStack(spacing: 5) { AgentLogo(vendor: m.vendor, size: 15); Text(m.label).font(.caption.weight(.semibold)) }
                            .padding(.horizontal, 10).padding(.vertical, 6)
                            .overlay(Capsule().strokeBorder(idx == selectedIndex ? Color.accentColor : .clear, lineWidth: 1.5))
                    }
                    .buttonStyle(.plain)
                    .glassEffect(idx == selectedIndex ? .regular.tint(Color.accentColor.opacity(0.22)).interactive() : .regular.interactive(), in: .capsule)
                }
            }.padding(.horizontal, 4)
        }
    }
}

extension View {
    func controlChip(tint: Color? = nil) -> some View {
        self.font(.caption2.weight(.semibold)).foregroundStyle(tint ?? .primary).fixedSize(horizontal: true, vertical: false)
            .padding(.horizontal, 9).padding(.vertical, 5)
            .background((tint ?? Color.primary).opacity(tint == nil ? 0.06 : 0.14), in: .capsule).contentShape(.capsule)
    }
}

// MARK: - CollabStepper, ChildSessionLine, OwnerAskCard, ProposalCard, PermissionCard (#21)

struct CollabStepper: View {
    var collab: DevCollab; var dev: DevStore; @Environment(\.openURL) private var openURL
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                ForEach(collab.members, id: \.self) { m in AgentLogo(vendor: dev.model(m)?.vendor ?? Vendor.of(model: m), size: 16) }
                Text(collab.kind == "discuss" ? "토론 · 라운드 \(collab.round ?? 1)" : collab.kind == "ship" ? "구현 → 검수 → PR" : "구현 → 검수").font(.footnote.weight(.semibold))
                Spacer()
                if collab.status == "needs_owner" { Pill(text: "확인 필요", symbol: "hand.raised.fill", tint: .orange) }
                if let pr = collab.prUrl, let u = URL(string: pr) { Button { openURL(u) } label: { Label("PR", systemImage: "arrow.triangle.pull") }.buttonStyle(.glass).controlSize(.small) }
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 4) {
                    ForEach(Array((collab.steps ?? []).enumerated()), id: \.offset) { i, step in
                        if i > 0 { Image(systemName: "chevron.right").font(.system(size: 9, weight: .bold)).foregroundStyle(.tertiary) }
                        HStack(spacing: 4) { icon(step.status); Text(DevCollab.stageLabel(step.stage)).font(.caption2.weight(.semibold)) }
                            .padding(.horizontal, 7).padding(.vertical, 4).background(bg(step.status), in: .capsule).help(step.detail ?? "")
                    }
                }
            }
            if collab.status == "needs_owner", let reason = collab.steps?.last(where: { $0.status == "failed" })?.detail ?? collab.steps?.last(where: { !($0.detail ?? "").isEmpty })?.detail, !reason.isEmpty {
                Text(reason).font(.caption).foregroundStyle(.secondary).lineLimit(2)
            }
        }
        .padding(12).background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(.background.secondary))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(collab.status == "needs_owner" ? Color.orange.opacity(0.35) : Color.primary.opacity(0.08), lineWidth: 1))
    }
    @ViewBuilder func icon(_ s: String) -> some View {
        switch s { case "running": ProgressView().controlSize(.mini); case "done": Image(systemName: "checkmark.circle.fill").font(.caption2).foregroundStyle(.green); case "failed": Image(systemName: "xmark.circle.fill").font(.caption2).foregroundStyle(.red); case "skipped": Image(systemName: "minus.circle").font(.caption2).foregroundStyle(.secondary); default: Image(systemName: "circle").font(.caption2).foregroundStyle(.tertiary) }
    }
    func bg(_ s: String) -> Color { switch s { case "running": Color.accentColor.opacity(0.18); case "done": Color.green.opacity(0.12); case "failed": Color.red.opacity(0.12); default: Color.primary.opacity(0.05) } }
}

struct ChildSessionLine: View {
    @Environment(DevStore.self) private var dev; @Environment(Router.self) private var router
    var session: DevSession
    var body: some View {
        let p = session.phase(); let st = p == .idle ? (session.updatedAt.shortLabel, Color.secondary) : (p.label, p.color)
        Button { router.devSession = session.id } label: {
            HStack(spacing: 6) {
                AgentLogo(vendor: session.vendor, size: 14); Text(session.title).lineLimit(1); Spacer(minLength: 4)
                if let n = session.unreadMessages, n > 0 { Pill(text: "\(n)", symbol: "envelope.fill", tint: .orange) }
                if let pr = session.pr { PRBadge(pr: pr) }
                let grand = dev.children(of: session.id).count
                if grand > 0 { Text("하위 \(grand)").foregroundStyle(.secondary) }
                Text(st.0).fontWeight(.semibold).foregroundStyle(st.1)
            }.font(.caption)
        }.buttonStyle(.borderless)
    }
}

struct OwnerAskCard: View {
    @Environment(AppStore.self) private var store; @Environment(DevStore.self) private var dev; @Environment(Router.self) private var router
    var ask: DevOwnerAsk; var sessionId: String; var viewingSessionId: String? = nil
    var compact: Bool = false; var showOpenSession: Bool = false; var jumpLabel: String? = nil; var onJump: (() -> Void)? = nil
    @State private var expanded = false

    private var busy: Bool { dev.answeringAskIds.contains(ask.id) }
    private var targetSessionId: String { DevListSelectionGuard.resolveSessionId(for: ask, fallback: sessionId) ?? "" }
    private var draftChoice: String? { dev.askDraft(for: ask.id)?.normalizedChoice }
    private var draftText: String { dev.askDraft(for: ask.id)?.text ?? "" }
    private var draftTextBinding: Binding<String> {
        Binding(
            get: { dev.askDraft(for: ask.id)?.text ?? "" },
            set: { dev.setAskDraftText($0, for: ask.id, sessionId: targetSessionId.isEmpty ? nil : targetSessionId) }
        )
    }
    private var isFromChild: Bool { (viewingSessionId != nil && !targetSessionId.isEmpty && targetSessionId != viewingSessionId) || ask.isFromChild }
    private var askerDisplayTitle: String {
        if let t = ask.askerTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty { return t }
        if let s = dev.session(targetSessionId), !s.title.isEmpty { return s.title }
        return isFromChild ? "하위 세션" : "개발 세션"
    }
    private var parentDisplayTitle: String? {
        if let t = ask.parentTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty { return t }
        if let pid = ask.parentSessionId, let s = dev.session(pid), !s.title.isEmpty { return s.title }
        return nil
    }

    var body: some View { if ask.isPending { pendingCard } else { settledCard } }

    private var pendingCard: some View {
        VStack(alignment: .leading, spacing: compact ? 7 : 10) {
            HStack(spacing: 6) {
                Label(showOpenSession ? askerDisplayTitle : (isFromChild ? "하위 세션 질문" : "확인이 필요해요"), systemImage: "questionmark.bubble.fill")
                    .font(compact ? .caption.weight(.semibold) : .subheadline.weight(.semibold)).foregroundStyle(.teal).lineLimit(1)
                if ask.urgent == true { Pill(text: "긴급", tint: .orange) }
                if showOpenSession, let host = ask.host, dev.hosts.count > 1 { HostBadge(hostId: host) }
                Spacer(minLength: 4)
                if showOpenSession, !targetSessionId.isEmpty {
                    Button { Haptics.tap(); router.openDev(targetSessionId) } label: { HStack(spacing: 3) { Text("열기"); Image(systemName: "chevron.right").font(.caption2) }.font(.caption2.weight(.semibold)).foregroundStyle(.teal) }.buttonStyle(.borderless)
                } else if let jumpLabel, let onJump {
                    Button(jumpLabel, action: onJump).font(.caption2.weight(.semibold)).buttonStyle(.borderless).foregroundStyle(.teal)
                }
                if busy { ProgressView().controlSize(.small) }
            }
            if showOpenSession && isFromChild, let p = parentDisplayTitle {
                HStack(spacing: 4) { Image(systemName: "arrow.turn.down.right").font(.caption2); Text("상위 세션: \(p)").lineLimit(1); if let at = ask.at { Text("· \(at.shortLabel)") } }.font(.caption2).foregroundStyle(.secondary)
            } else if !showOpenSession && isFromChild {
                let canOpen = viewingSessionId != nil && !targetSessionId.isEmpty && targetSessionId != viewingSessionId
                if canOpen {
                    Button { Haptics.tap(); router.openDev(targetSessionId) } label: {
                        HStack(spacing: 5) { Image(systemName: "arrow.turn.down.right").font(.caption2); Text(askerDisplayTitle).font(.caption.weight(.semibold)).lineLimit(1); Image(systemName: "chevron.right").font(.caption2.weight(.semibold)) }
                            .foregroundStyle(.teal).padding(.horizontal, 8).padding(.vertical, 3).background(Capsule().fill(Color.teal.opacity(0.12)))
                    }.buttonStyle(.plain)
                } else {
                    HStack(spacing: 4) { Image(systemName: "arrow.turn.down.right").font(.caption2); Text(askerDisplayTitle).font(.caption.weight(.semibold)).lineLimit(1) }.foregroundStyle(.secondary)
                }
            }
            Text(ask.question).font(compact ? .subheadline.weight(.medium) : .callout.weight(.medium)).foregroundStyle(.primary).lineLimit(compact ? 3 : nil).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            if let opts = ask.options, !opts.isEmpty {
                TodoFlow(spacing: 6, lineSpacing: 6) {
                    ForEach(opts, id: \.self) { opt in
                        let selected = draftChoice == opt
                        Button {
                            sendAnswer(choice: opt, text: draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : draftText)
                        } label: {
                            HStack(spacing: 4) {
                                if selected { Image(systemName: "checkmark").font(.caption2.weight(.bold)) }
                                Text(opt).lineLimit(2).multilineTextAlignment(.leading)
                            }
                        }
                        .buttonStyle(.glassProminent)
                        .tint(.teal)
                        .controlSize(.small)
                    }
                }.disabled(busy)
            }
            if ask.allowsFreeText {
                HStack(spacing: 6) {
                    TextField(draftChoice != nil ? "\(draftChoice!) · 추가 메모 입력…" : "직접 답변 입력…", text: draftTextBinding)
                        .textFieldStyle(.plain).font(compact ? .caption : .callout)
                        .padding(.horizontal, 10).padding(.vertical, compact ? 5 : 6).glassEffect(.regular, in: .rect(cornerRadius: 8))
                        .onSubmit { sendAnswer(choice: draftChoice, text: draftText) }
                    Button("보내기") { sendAnswer(choice: draftChoice, text: draftText) }
                        .buttonStyle(.glass)
                        .controlSize(.small)
                        .disabled(busy || (draftChoice == nil && draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
                }.disabled(busy)
            }
        }
        .padding(compact ? 10 : 12).card(cornerRadius: compact ? 12 : 16, tint: .teal)
    }

    private var settledCard: some View {
        Button { withAnimation(.snappy) { expanded.toggle() } } label: {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Image(systemName: ask.resolvedAnswer != nil ? "checkmark.circle.fill" : "clock").font(.caption).foregroundStyle(ask.resolvedAnswer != nil ? .teal : .secondary)
                    if isFromChild { Text(askerDisplayTitle).font(.caption2.weight(.semibold)).foregroundStyle(.teal).lineLimit(1) }
                    Text(ask.question).font(.caption).lineLimit(expanded ? nil : 1).foregroundStyle(.secondary).multilineTextAlignment(.leading); Spacer(minLength: 4)
                    if let ans = ask.resolvedAnswer { Text(ans).font(.caption2.weight(.semibold)).foregroundStyle(.teal).padding(.horizontal, 7).padding(.vertical, 2).background(Capsule().fill(Color.teal.opacity(0.13))).lineLimit(1) }
                    else { Text("시간 초과").font(.caption2).foregroundStyle(.secondary) }
                    Image(systemName: "chevron.down").font(.caption2).foregroundStyle(.tertiary).rotationEffect(.degrees(expanded ? 180 : 0))
                }
                if expanded {
                    Divider()
                    if let ans = ask.resolvedAnswer { Text("내 답변: \(ans)").font(.caption).foregroundStyle(.primary).textSelection(.enabled) }
                    if let t = ask.answeredAt { Text("답변 시각: \(t.shortLabel)").font(.caption2).foregroundStyle(.tertiary) }
                }
            }
            .padding(.horizontal, 10).padding(.vertical, 8)
            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.teal.opacity(0.06)))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.teal.opacity(0.16), lineWidth: 1))
        }.buttonStyle(.plain)
    }

    private func sendAnswer(choice: String?, text: String?) {
        let c = choice?.trimmingCharacters(in: .whitespacesAndNewlines), t = text?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !busy, (c?.isEmpty == false || t?.isEmpty == false) else { return }
        Haptics.tap()
        Task {
            if await dev.answerAsk(targetSessionId.isEmpty ? nil : targetSessionId, askId: ask.id, choice: c, text: t) {
                dev.clearAskDraft(for: ask.id)
            } else {
                store.toast = dev.lastAskError ?? "답변을 보내지 못했어요. 다시 시도해 주세요."
            }
        }
    }
}

/// Batched multi-question ask card allowing the user to fill choices and custom answers
/// across multiple pending `DevOwnerAsk` items and submit them together in one order-preserving request.
struct OwnerAskBatchCard: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    var asks: [DevOwnerAsk]
    var sessionId: String
    var viewingSessionId: String? = nil

    @State private var validationMessage: String?

    private var draft: DevOwnerAskBatchDraft { dev.askBatchDraft(for: asks) }
    private var busy: Bool { asks.contains { dev.answeringAskIds.contains($0.id) } }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 6) {
                Label("질문 \(asks.count)건 · 한꺼번에 답하기", systemImage: "checklist.checked")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.teal)
                Pill(text: "\(draft.answeredCount)/\(draft.totalCount)", tint: draft.canSubmitAll ? .teal : .secondary)
                Spacer(minLength: 4)
                if busy { ProgressView().controlSize(.small) }
            }

            VStack(alignment: .leading, spacing: 12) {
                ForEach(Array(asks.enumerated()), id: \.element.id) { index, ask in
                    questionRow(ask: ask, index: index)
                    if index < asks.count - 1 {
                        Divider().opacity(0.6)
                    }
                }
            }

            if let validationMessage {
                Label(validationMessage, systemImage: "exclamationmark.triangle.fill")
                    .font(.caption)
                    .foregroundStyle(.orange)
            }

            HStack(spacing: 8) {
                Button {
                    submit(allowPartial: false)
                } label: {
                    Label("모두 보내기 (\(draft.answeredCount)/\(draft.totalCount))", systemImage: "paperplane.fill")
                }
                .buttonStyle(.glassProminent)
                .tint(.teal)
                .controlSize(.small)
                .disabled(busy || !draft.hasAnyAnswer)

                if draft.hasAnyAnswer && !draft.missingRequiredAskIds.isEmpty {
                    Button {
                        submit(allowPartial: true)
                    } label: {
                        Text("입력한 \(draft.answeredCount)건만 보내기")
                    }
                    .buttonStyle(.glass)
                    .controlSize(.small)
                    .disabled(busy)
                }
                Spacer(minLength: 0)
            }
        }
        .padding(12)
        .card(cornerRadius: 16, tint: .teal)
    }

    @ViewBuilder
    private func questionRow(ask: DevOwnerAsk, index: Int) -> some View {
        let entry = draft.answer(for: ask.id)
        let targetSid = DevListSelectionGuard.resolveSessionId(for: ask, fallback: sessionId) ?? ""
        let isFromChild = (viewingSessionId != nil && !targetSid.isEmpty && targetSid != viewingSessionId) || ask.isFromChild
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 6) {
                Text("\(index + 1)")
                    .font(.caption2.weight(.bold).monospacedDigit())
                    .foregroundStyle(entry?.isEmpty == false ? Color.white : Color.teal)
                    .frame(width: 18, height: 18)
                    .background(Circle().fill(entry?.isEmpty == false ? Color.teal : Color.teal.opacity(0.14)))
                if isFromChild, let who = ask.askerTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !who.isEmpty {
                    Button {
                        Haptics.tap()
                        router.openDev(targetSid)
                    } label: {
                        Text(who)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.teal)
                            .lineLimit(1)
                    }
                    .buttonStyle(.plain)
                }
                if ask.urgent == true { Pill(text: "긴급", tint: .orange) }
                Spacer(minLength: 0)
                if entry?.isEmpty == false {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.caption)
                        .foregroundStyle(.teal)
                }
            }

            Text(ask.question)
                .font(.callout.weight(.medium))
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)

            if let opts = ask.options, !opts.isEmpty {
                TodoFlow(spacing: 6, lineSpacing: 6) {
                    ForEach(opts, id: \.self) { opt in
                        let selected = entry?.normalizedChoice == opt
                        Button {
                            Haptics.tap()
                            validationMessage = nil
                            dev.toggleAskDraftChoice(opt, for: ask.id, sessionId: targetSid)
                        } label: {
                            HStack(spacing: 4) {
                                if selected { Image(systemName: "checkmark").font(.caption2.weight(.bold)) }
                                Text(opt).lineLimit(2).multilineTextAlignment(.leading)
                            }
                        }
                        .buttonStyle(.glassProminent)
                        .tint(selected ? .teal : .secondary.opacity(0.45))
                        .controlSize(.small)
                    }
                }
                .disabled(busy)
            }

            if ask.allowsFreeText {
                let textBinding = Binding<String>(
                    get: { dev.askDraft(for: ask.id)?.text ?? "" },
                    set: { newValue in
                        validationMessage = nil
                        dev.setAskDraftText(newValue, for: ask.id, sessionId: targetSid)
                    }
                )
                TextField(
                    entry?.normalizedChoice != nil ? "추가 메모 입력 (선택)…" : "직접 답변 입력…",
                    text: textBinding
                )
                .textFieldStyle(.plain)
                .font(.callout)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .glassEffect(.regular, in: .rect(cornerRadius: 8))
                .disabled(busy)
            }
        }
    }

    private func submit(allowPartial: Bool) {
        guard !busy else { return }
        validationMessage = nil
        do {
            let payload = try draft.buildPayload(
                asks: asks,
                defaultSessionId: sessionId.isEmpty ? nil : sessionId,
                allowPartial: allowPartial
            )
            Haptics.tap()
            Task {
                let outcome = await dev.answerAsks(payload, asks: asks, allowPartial: allowPartial)
                dev.clearAskDrafts(for: outcome.succeededIds)
                if outcome.allSucceeded {
                    Haptics.success()
                } else {
                    let msg = outcome.validationError?.localizedDescription
                        ?? dev.lastAskError
                        ?? "일부 답변을 보내지 못했어요. 다시 시도해 주세요."
                    validationMessage = msg
                    store.toast = msg
                }
            }
        } catch {
            validationMessage = error.localizedDescription
        }
    }
}

struct ProposalCard: View {
    @Environment(DevStore.self) private var dev; @Environment(Router.self) private var router
    var proposal: DevProposal; var sessionId: String
    @State private var title = ""; @State private var model = ""; @State private var fullBrief = false; @State private var busy = false
    var body: some View { if proposal.isPending { pending } else { done } }
    var done: some View {
        HStack(spacing: 6) {
            Image(systemName: "arrow.triangle.branch").font(.caption2).foregroundStyle(.secondary)
            Text(proposal.title).font(.caption).lineLimit(1).foregroundStyle(.secondary); Spacer(minLength: 4)
            if proposal.state == "created", let child = proposal.childId { Button("만들었어요 · 열기") { router.devSession = child }.font(.caption2.weight(.semibold)).buttonStyle(.borderless) }
            else { Text(proposal.state == "declined" ? "만들지 않음" : "답이 없어 만들지 않음").font(.caption2.weight(.semibold)).foregroundStyle(.secondary) }
        }
    }
    var pending: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("하위 세션을 만들까요?", systemImage: "arrow.triangle.branch").font(.subheadline.weight(.semibold)).foregroundStyle(.tint)
            TextField("제목", text: $title).textFieldStyle(.roundedBorder).font(.callout.weight(.semibold))
            Text(proposal.brief).font(.callout).foregroundStyle(.secondary).lineLimit(fullBrief ? nil : 4).textSelection(.enabled)
            if proposal.brief.count > 200 { Button(fullBrief ? "접기" : "전체 보기") { withAnimation(.snappy) { fullBrief.toggle() } }.font(.caption).buttonStyle(.borderless) }
            HStack(spacing: 8) {
                Menu { ForEach(dev.models) { m in Button { model = m.id } label: { Label(m.label, systemImage: m.id == model ? "checkmark" : "cpu") } } } label: {
                    HStack(spacing: 5) {
                        AgentLogo(vendor: dev.model(model)?.vendor ?? Vendor.of(model: model), size: 14)
                        Text(dev.model(model)?.chipLabel ?? plainModelName(model)).lineLimit(1)
                        Image(systemName: "chevron.down").font(.caption2)
                    }.font(.caption.weight(.semibold)).padding(.horizontal, 9).padding(.vertical, 5).glassEffect(.regular.interactive(), in: .capsule)
                }.menuStyle(.button).buttonStyle(.plain)
                Label(proposal.worktree ? "새 브랜치에서" : "같은 폴더에서", systemImage: proposal.worktree ? "arrow.triangle.branch" : "folder").font(.caption).foregroundStyle(.secondary)
            }
            HStack(spacing: 8) {
                Button { decide(true) } label: { Text("만들기").frame(minWidth: 56) }.buttonStyle(.glassProminent)
                Button { decide(false) } label: { Text("만들지 않기") }.buttonStyle(.glass)
                if busy { ProgressView().controlSize(.small) }
            }.disabled(busy)
        }
        .padding(14).frame(maxWidth: .infinity, alignment: .leading).glassEffect(.regular.tint(.accentColor.opacity(0.12)), in: .rect(cornerRadius: 16))
        .onAppear { if title.isEmpty { title = proposal.title }; if model.isEmpty { model = proposal.model } }
    }
    func decide(_ create: Bool) { Haptics.tap(); busy = true; Task { await dev.answer(sessionId, proposal: proposal, create: create, title: title, model: model); busy = false } }
}

/// #21 PermissionCard with busy state, ProgressView, disabled guard, and error feedback.
struct PermissionCard: View {
    @Environment(DevStore.self) private var dev
    var permission: DevPermission; var sessionId: String; var compact = false
    @State private var showDetail = false; @State private var busy = false; @State private var errorText: String?

    var icon: String { switch permission.kind { case "execute": "terminal"; case "edit": "pencil"; case "fetch": "globe"; case "read": "doc.text.magnifyingglass"; default: "hand.raised" } }
    var stateLine: (String, Color) {
        switch permission.state {
        case "allowed": (permission.forSession == true ? "이 세션 동안 허용" : "허용함", .green)
        case "denied": ("거절함", .red); case "expired": ("답이 없어 거절됨", .secondary); default: ("허락을 기다려요", .orange)
        }
    }
    var body: some View { if permission.isPending { pending } else { done } }
    var done: some View {
        HStack(spacing: 6) {
            Image(systemName: icon).font(.caption2).foregroundStyle(.secondary)
            Text(permission.title).font(.caption.monospaced()).lineLimit(1).foregroundStyle(.secondary); Spacer(minLength: 4)
            Text(stateLine.0).font(.caption2.weight(.semibold)).foregroundStyle(stateLine.1)
        }
    }
    var pending: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) { Label("이걸 해도 될까요?", systemImage: "hand.raised.fill").font(.subheadline.weight(.semibold)).foregroundStyle(.orange); Spacer(); if busy { ProgressView().controlSize(.small) } }
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: icon).foregroundStyle(.secondary)
                Text(permission.title).font(.callout.monospaced()).textSelection(.enabled).lineLimit(compact ? 3 : nil).frame(maxWidth: .infinity, alignment: .leading)
            }
            if let r = permission.reason, !r.isEmpty { Label(r, systemImage: "info.circle").font(.caption).foregroundStyle(.secondary).lineLimit(compact ? 2 : nil) }
            if !compact, let d = permission.detail, !d.isEmpty, d != permission.title {
                Button(showDetail ? "자세히 접기" : "자세히 보기") { withAnimation(.snappy) { showDetail.toggle() } }.font(.caption).buttonStyle(.borderless)
                if showDetail { Text(d).font(.caption.monospaced()).foregroundStyle(.secondary).textSelection(.enabled).lineLimit(30) }
            }
            if let errorText { Label(errorText, systemImage: "exclamationmark.triangle.fill").font(.caption).foregroundStyle(.red) }
            ViewThatFits(in: .horizontal) { HStack(spacing: 8) { buttons }; VStack(alignment: .leading, spacing: 8) { buttons } }.disabled(busy)
        }
        .padding(12).frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.orange.opacity(0.10)))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.orange.opacity(0.35)))
    }
    @ViewBuilder var buttons: some View {
        Button { answer("allow") } label: { Text("허용").frame(minWidth: 52) }.buttonStyle(.borderedProminent).tint(.orange)
        Button { answer("allow_session") } label: { Text("이 세션 동안 허용") }.buttonStyle(.bordered)
        Button(role: .destructive) { answer("deny") } label: { Text("거절") }.buttonStyle(.bordered)
    }
    func answer(_ decision: String) {
        guard !busy else { return }
        Haptics.tap(); busy = true; errorText = nil; dev.error = nil
        Task { defer { busy = false }; await dev.answer(sessionId, permission: permission, decision: decision); if let err = dev.error, !err.isEmpty { errorText = err } }
    }
}

struct AutoAllowedLines: View {
    var permissions: [DevPermission]; @State private var showAll = false
    var body: some View {
        let denied = permissions.filter { $0.state == "denied" }.count, allowed = permissions.filter { $0.state == "allowed" }.count
        VStack(alignment: .leading, spacing: 4) {
            Button { withAnimation(.snappy) { showAll.toggle() } } label: {
                HStack(spacing: 5) {
                    Image(systemName: showAll ? "chevron.up" : (denied > 0 ? "xmark.shield" : "checkmark.shield"))
                    Text(Self.summary(allowed: allowed, denied: denied, other: permissions.count - allowed - denied))
                }.font(.caption2.weight(.semibold)).foregroundStyle(denied > 0 ? AnyShapeStyle(Color.orange) : AnyShapeStyle(.secondary))
            }.buttonStyle(.plain).accessibilityHint(showAll ? "접기" : "자세히 보기")
            if showAll {
                ForEach(permissions) { p in
                    HStack(spacing: 0) {
                        Image(systemName: p.state == "denied" ? "xmark.shield" : "checkmark.shield").font(.caption2).padding(.trailing, 5)
                        Text(p.state == "denied" ? "자동 거절 · " : p.state == "allowed" ? "자동 허용 · " : "만료 · ").font(.caption2)
                        Text(p.title).font(.caption2.monospaced()).truncationMode(.middle)
                    }.foregroundStyle(p.state == "denied" ? AnyShapeStyle(Color.orange.opacity(0.8)) : AnyShapeStyle(.tertiary)).lineLimit(1).help(p.reason ?? p.detail ?? p.title)
                }
            }
        }
    }
    static func summary(allowed: Int, denied: Int, other: Int) -> String {
        var parts: [String] = []
        if allowed > 0 { parts.append("자동 허용 \(allowed)건") }
        if denied > 0 { parts.append(parts.isEmpty ? "자동 거절 \(denied)건" : "거절 \(denied)건") }
        if other > 0 { parts.append("만료 \(other)건") }
        return parts.joined(separator: " · ")
    }
}

struct QueuedMessages: View {
    @Environment(DevStore.self) private var dev
    var session: DevSession
    @State private var picked: DevQueuedMessage?; @State private var editing: DevQueuedMessage?
    var body: some View {
        let queue = session.queue ?? []
        if !queue.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                Label("대기 중 \(queue.count)개 · 지금 작업이 끝나면 차례로 보내요", systemImage: "tray.full").font(.caption2.weight(.semibold)).foregroundStyle(.secondary).padding(.horizontal, 6)
                ForEach(Array(queue.enumerated()), id: \.element.id) { i, item in
                    Button { if !item.isLocal { picked = item } } label: {
                        HStack(alignment: .top, spacing: 8) {
                            Text("\(i + 1)").font(.caption2.weight(.bold).monospacedDigit()).foregroundStyle(.secondary).frame(width: 16, height: 16).background(Circle().fill(Color.primary.opacity(0.08)))
                            Text(item.text).font(.footnote).lineLimit(2).multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading)
                            if let n = item.images?.count, n > 0 { Label("\(n)", systemImage: "paperclip").font(.caption2).foregroundStyle(.secondary) }
                            if item.isLocal { ProgressView().controlSize(.mini) } else { Image(systemName: "ellipsis").font(.caption).foregroundStyle(.secondary) }
                        }.padding(.horizontal, 12).padding(.vertical, 8).contentShape(.rect)
                    }.buttonStyle(.plain).glassEffect(.regular.interactive(), in: .rect(cornerRadius: 12))
                }
            }
            .confirmationDialog("대기 중인 메시지", isPresented: Binding(get: { picked != nil }, set: { if !$0 { picked = nil } }), titleVisibility: .visible, presenting: picked) { item in
                Button("바로 실행") { run(item, "now") }; Button("수정") { editing = item }; Button("삭제", role: .destructive) { run(item, "delete") }; Button("취소", role: .cancel) {}
            } message: { item in Text(item.text.count > 120 ? String(item.text.prefix(120)) + "…" : item.text) }
            .sheet(item: $editing) { item in QueuedMessageEditor(item: item) { run(item, "edit", text: $0) } }
        }
    }
    func run(_ item: DevQueuedMessage, _ op: String, text: String? = nil) { Haptics.tap(); Task { await dev.queue(session.id, item: item, op: op, text: text) } }
}

struct QueuedMessageEditor: View {
    @Environment(\.dismiss) private var dismiss
    var item: DevQueuedMessage; var save: (String) -> Void
    @State private var text = ""; @FocusState private var focused: Bool
    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    private func commit() { guard !trimmed.isEmpty else { return }; save(trimmed); dismiss() }
    var body: some View {
        #if os(macOS)
        VStack(alignment: .leading, spacing: 14) {
            Text("대기 메시지 수정").font(.headline)
            TextField("보낼 내용", text: $text, axis: .vertical).lineLimit(4...16).font(.body).textFieldStyle(.plain)
                .focused($focused).composerReturnKey(isFocused: focused, send: commit)
                .padding(.horizontal, 14).padding(.vertical, 10).glassEffect(.regular, in: .rect(cornerRadius: 16))
            Text("지금 작업이 끝나면 이 내용으로 보내요. ↩ 저장 · ⇧↩ / ⌥↩ / ⌘↩ 줄바꿈").font(.caption).foregroundStyle(.secondary)
            HStack { Spacer(); Button("취소") { dismiss() }.keyboardShortcut(.cancelAction); Button("저장", action: commit).buttonStyle(.glassProminent).disabled(trimmed.isEmpty) }
        }.padding(20).frame(minWidth: 460, idealWidth: 520, minHeight: 240).onAppear { text = item.text; focused = true }
        #else
        NavigationStack {
            Form { Section { TextField("메시지", text: $text, axis: .vertical).lineLimit(3...14).focused($focused) } footer: { Text("지금 작업이 끝나면 이 내용으로 보내요.") } }
                .navigationTitle("대기 메시지 수정").navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("취소") { dismiss() } }; ToolbarItem(placement: .confirmationAction) { Button("저장", action: commit).disabled(trimmed.isEmpty) } }
        }.presentationDetents([.medium, .large]).onAppear { text = item.text; focused = true }
        #endif
    }
}

struct SystemNoteView: View {
    @Environment(\.openDevPreviewURL) private var openDevPreviewURL
    let text: String; @State private var open = false
    var body: some View {
        let parts = text.components(separatedBy: "\n\n")
        let head = parts.first ?? text, rest = parts.dropFirst().joined(separator: "\n\n").trimmingCharacters(in: .whitespacesAndNewlines)
        VStack(alignment: .leading, spacing: 6) {
            Text(Self.rich(head)).font(.caption).foregroundStyle(.secondary).tint(.accentColor)
            if !rest.isEmpty {
                let sum = Self.summary(rest)
                if !sum.isEmpty { Text(sum).font(.caption2.monospaced()).foregroundStyle(.secondary) }
                DisclosureGroup(isExpanded: $open) {
                    ScrollView(.horizontal, showsIndicators: false) { Text(rest).font(.caption2.monospaced()).foregroundStyle(.secondary).textSelection(.enabled).fixedSize(horizontal: true, vertical: false) }
                } label: { Text("출력 보기").font(.caption2.weight(.semibold)) }.tint(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 4)
        .environment(\.openURL, OpenURLAction { url in
            if let openDevPreviewURL, openDevPreviewURL(url) { return .handled }
            return .systemAction
        })
    }
    static func rich(_ s: String) -> AttributedString {
        var out = (try? AttributedString(markdown: s, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(s)
        let plain = String(out.characters)
        guard let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue) else { return out }
        for m in detector.matches(in: plain, range: NSRange(plain.startIndex..., in: plain)) {
            guard let url = m.url, url.scheme?.hasPrefix("http") == true, let r = Range(m.range, in: plain),
                  let lo = AttributedString.Index(r.lowerBound, within: out), let hi = AttributedString.Index(r.upperBound, within: out) else { continue }
            let span = lo..<hi
            if out[span].runs.contains(where: { $0.link != nil || $0.inlinePresentationIntent?.contains(.code) == true }) { continue }
            out[span].link = url
        }
        return out
    }
    static func summary(_ s: String) -> String {
        s.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { $0.range(of: #"^(Test Files|Tests|Test Suites|Executed|=+ .*(passed|failed))"#, options: .regularExpression) != nil }
            .prefix(3).joined(separator: "\n")
    }
}

func plainModelName(_ id: String) -> String { ModelDisplayName.plain(id) }

private struct OpenFailedView: View {
    let why: String; let retry: () -> Void
    var body: some View {
        ContentUnavailableView { Label("세션을 열 수 없어요", systemImage: "exclamationmark.bubble") }
            description: { Text(why) } actions: { Button("다시 시도", action: retry).buttonStyle(.glass) }.padding(.top, 60)
    }
}

struct DevBrowserLiveBanner: View {
    @Environment(\.openURL) private var openURL; let live: LiveView
    private var pageURL: URL? { live.url.flatMap { DiffURLSafety.safeWebURL($0) } }
    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "safari").foregroundStyle(.blue)
            VStack(alignment: .leading, spacing: 1) {
                Text(live.why).font(.caption.weight(.semibold))
                if let host = live.url.flatMap({ URL(string: $0)?.host() }) { Text(host).font(.caption2).foregroundStyle(.secondary).lineLimit(1) }
            }; Spacer(minLength: 0)
            if let pageURL { Button { openURL(pageURL) } label: { Label("브라우저에서 열기", systemImage: "safari") }.buttonStyle(.borderedProminent).controlSize(.small) }
        }.padding(.horizontal, 12).padding(.vertical, 8).background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.blue.opacity(0.10)))
    }
}

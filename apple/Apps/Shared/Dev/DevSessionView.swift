import SwiftUI
import UniformTypeIdentifiers
import StudioCore

/// One coding session: the shared transcript of every AI taking part, live tool calls, and the side panel.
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
    @Environment(\.desktopDetailWidth) private var desktopDetailWidth
    @Environment(\.horizontalSizeClass) private var sizeClass
    var sessionId: String
    var onOpenFanout: (String) -> Void = { _ in }
    /// True when rendered beside `DevListView` in `DevRoot.split` (including detached `.section("dev")` windows).
    var hasListColumn: Bool = false
    @State private var panel = false
    @State private var lastAppliedPanelToken = -1
    @State private var panelTab: DevPanelTab = .changes
    #if DEBUG
    @State private var inspectorDetent: PresentationDetent = Router.debugArgValue("-ax.designDemo") != nil ? .large : .medium
    #else
    @State private var inspectorDetent: PresentationDetent = .medium
    #endif
    @State private var workspace: DevSessionWorkspaceState
    @State private var browserController = DevBrowserController()
    @State private var forking = false
    @State private var messaging = false
    @State private var renaming = false
    @State private var newTitle = ""
    @State private var reviewing = false
    @State private var loadingEarlier = false
    @State private var suppressAutoFollow = false
    @State private var confirmDelete = false
    @State private var subagent: DevSubagent?
    @State private var showingInstructions = false
    @State private var chatPaneWidth: CGFloat = 600
    @State private var detailWidth: CGFloat = 0
    @State private var nearBottom = true
    @State private var userScrolled = false
    /// The finger is on the list or it is still coasting: auto-follow must not pull the list while the owner scrolls (it stuttered).
    @State private var scrollBusy = false
    /// The agent wrote while the owner was scrolling near the bottom: catch up once, when the list comes to rest.
    @State private var followPending = false
    @State private var keyboardUp = false
    @State private var scrollToAskNonce = 0
    @State private var droppedFiles: [OutgoingFile] = []
    @State private var droppedSkipped = 0
    @State private var latteQuestion: LatteQuestion?

    private let layoutStore: DevWorkspaceLayoutStore

    init(sessionId: String, onOpenFanout: @escaping (String) -> Void = { _ in }, hasListColumn: Bool = false) {
        self.sessionId = sessionId
        self.onOpenFanout = onOpenFanout
        self.hasListColumn = hasListColumn
        let store = DevWorkspaceLayoutStore.shared
        self.layoutStore = store
        // O(1) in-memory cache lookup so opening a session never flashes single-pane chat or re-decodes JSON on redraws.
        _workspace = State(initialValue: store.state(for: sessionId))
    }

    var session: DevSession? { dev.session(sessionId) }

    /// Minimum detail-column width on iPad to show side-by-side split panes without crushing chat/preview columns.
    private static let minSplitWidth: CGFloat = 620

    /// Free resizable split panes on macOS and wide iPad detail columns (`>= 620pt`);
    /// narrow Mac windows, iPad portrait/Split View, and compact iPhone use the `.inspector` sheet so panes never crush.
    private var supportsSplitWorkspace: Bool {
        #if os(macOS)
        return detailWidth == 0 || detailWidth >= Self.minSplitWidth
        #else
        return sizeClass == .regular && detailWidth >= Self.minSplitWidth
        #endif
    }

    /// What the agent waits for the owner to answer (the detail's, else the list's).
    func waitingOf(_ s: DevSession) -> DevWaiting? {
        s.waiting ?? dev.sessions.first { $0.id == s.id }?.waiting
    }

    /// The waited-for permission: the loaded card when there is one, else one made from `waiting` (answering goes by id).
    /// nil when the loaded card was already answered.
    func pendingPermission(_ s: DevSession, _ w: DevWaiting) -> DevPermission? {
        if let p = s.turns?.lazy.compactMap({ $0.permissions?.first { $0.id == w.id } }).first { return p.isPending ? p : nil }
        return DevPermission(id: w.id, tool: "tool", title: w.title)
    }

    /// The waited-for owner_ask: prefers full card data from loaded turns, extraAsks, latestAsk, or openAsks
    /// before falling back to a minimal card synthesized from `waiting`.
    func pendingOwnerAsk(_ s: DevSession, _ w: DevWaiting) -> DevOwnerAsk? {
        if let a = s.turns?.lazy.compactMap({ $0.ownerAsks?.first { $0.id == w.id } }).first { return a.isPending ? a : nil }
        if let a = dev.extraAsks(for: s.id).first(where: { $0.id == w.id }) { return a.isPending ? a : nil }
        if let a = dev.openAsks(for: s.id).first(where: { $0.id == w.id }) { return a.isPending ? a : nil }
        if let a = s.latestAsk, a.id == w.id { return a.isPending ? a : nil }
        return DevOwnerAsk(id: w.id, question: w.title, sessionId: s.id, askerTitle: s.title, host: s.host, at: w.since ?? s.updatedAt)
    }

    /// True when the pending `owner_ask` card is already rendered inside the transcript (either inside a turn or in `extraAsks`).
    func isAskRenderedInTranscript(_ s: DevSession, _ askId: String) -> Bool {
        if s.turns?.contains(where: { $0.ownerAsks?.contains(where: { $0.id == askId && $0.isPending }) == true }) == true {
            return true
        }
        return dev.extraAsks(for: s.id).contains(where: { $0.id == askId && $0.isPending })
    }

    /// On iPhone (`compact`), `.inspector` presents cleanly as a bottom half/large sheet.
    /// On narrow Mac windows and narrow regular iPad detail columns (`< 620pt`), `.inspector` would split inline and crush chat,
    /// so we present `DevPanel` as a modal `.sheet` instead.
    private var usesBottomInspector: Bool {
        #if os(macOS)
        return false
        #else
        return sizeClass == .compact
        #endif
    }

    private var devPanelView: some View {
        DevPanel(
            sessionId: sessionId,
            tab: $panelTab,
            browserController: browserController,
            previewURL: workspace.previewURL,
            previewHost: workspace.previewHost,
            initialTerminalMode: workspace.terminalMode,
            onPreviewTargetChange: { urlText, host in
                workspace.previewURL = urlText
                workspace.previewHost = host
                layoutStore.save(workspace, for: sessionId)
            },
            onTerminalModeChange: { mode in
                workspace.terminalMode = mode
                layoutStore.save(workspace, for: sessionId)
            },
            onClosePanel: { withAnimation { panel = false } }
        )
    }

    var body: some View {
        Group {
            if supportsSplitWorkspace {
                DevSplitWorkspaceView(
                    sessionId: sessionId,
                    workspace: $workspace,
                    browserController: browserController,
                    onPersist: { layoutStore.save($0, for: sessionId) }
                ) {
                    chatPane
                }
            } else if usesBottomInspector {
                chatPane
                    .inspector(isPresented: $panel) {
                        devPanelView
                            .inspectorColumnWidth(min: 280, ideal: desktopInspectorWidth, max: 520)
                            .presentationDetents([.medium, .large], selection: $inspectorDetent)
                            .presentationBackgroundInteraction(.enabled(upThrough: .medium))
                            .presentationBackground(.background)
                    }
            } else {
                chatPane
                    .sheet(isPresented: $panel) {
                        NavigationStack {
                            devPanelView
                                .navigationTitle(session?.title ?? "세션 패널")
                                #if os(iOS)
                                .navigationBarTitleDisplayMode(.inline)
                                #endif
                                .toolbar {
                                    ToolbarItem(placement: .cancellationAction) {
                                        Button("닫기") { panel = false }
                                    }
                                }
                        }
                        #if os(macOS)
                        .frame(minWidth: 520, idealWidth: 640, minHeight: 540, idealHeight: 680)
                        #endif
                    }
            }
        }
        .background {
            Color.clear.onGeometryChange(for: CGFloat.self) { $0.size.width } action: { _, w in
                if w > 0, abs(w - detailWidth) > 1 {
                    detailWidth = w
                    applyDeepLinkedPanelIfNeeded()
                }
            }
        }
        // Only narrow the left session list when side-by-side split panes are actually open; modal .sheet / bottom .inspector do not consume horizontal width.
        .onChange(of: supportsSplitWorkspace && workspace.root.leafCount > 1, initial: true) { _, open in
            if router.devInspectorOpen != open { router.devInspectorOpen = open }
        }
        // Always load the session at the top level so turns, diffs, logs, and attach info load even if the Chat pane is closed.
        .task(id: sessionId) {
            await dev.open(sessionId)
            // a dead connection right after resume (-1005) fails the first load: try once more before showing the error
            if dev.session(sessionId)?.turns == nil, !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1.5))
                if !Task.isCancelled { await dev.open(sessionId) }
            }
        }
        .navigationTitle(session?.title ?? "세션")
        .navigationSubtitle(subtitle)
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
        .toolbar { toolbar }
        .dropAttachments(enabled: session.map { dev.host($0.host)?.online != false } ?? false) { added, skipped in
            if !added.isEmpty { droppedFiles.append(contentsOf: added) }
            if skipped > 0 { droppedSkipped += skipped }
        }
        .onChange(of: router.inspectorToggleTrigger) { _, _ in
            guard isActiveTab else { return }
            if supportsSplitWorkspace {
                togglePane(.diff)
            } else {
                withAnimation(.snappy) { panel.toggle() }
            }
        }
        .onChange(of: router.refreshTrigger) { _, _ in
            guard isActiveTab else { return }
            Task {
                await dev.open(sessionId)
                if panel || workspace.root.contains(.diff) { await dev.loadDiff(sessionId) }
            }
        }
        #if os(iOS)
        .toolbarVisibility(.hidden, for: .tabBar)
        #endif
        .onAppear {
            applyDeepLinkedPanelIfNeeded()
        }
        .onChange(of: router.devPanel) { _, _ in
            applyDeepLinkedPanelIfNeeded()
        }
        .onChange(of: router.devLayoutNonce) { _, _ in
            applyRequestedLayout()
        }
        .latteAsk($latteQuestion)
        .onChange(of: sessionId) { _, next in
            browserController.resetForNewSession()
            workspace = layoutStore.state(for: next)
            applyDeepLinkedPanelIfNeeded()
        }
        .onDisappear {
            if router.devInspectorOpen { router.devInspectorOpen = false }
            dev.close(sessionId)
        }
        .userActivity(Router.devActivity) { a in
            a.title = session?.title
            a.userInfo = ["session": sessionId]
            a.isEligibleForHandoff = true
        }
        .sheet(isPresented: $forking) { if let s = session { ForkSheet(parent: s) { router.devSession = $0 } } }
        .sheet(isPresented: $messaging) { if let s = session { MessageSheet(from: s) } }
        .sheet(isPresented: $reviewing) { if let s = session { ReviewSheet(session: s) } }
        .sheet(item: $subagent) { sub in SubagentSheet(sessionId: sessionId, sub: sub) }
        .sheet(isPresented: $showingInstructions) { InstructionsSheet(sessionId: sessionId) }
        .onChange(of: supportsSplitWorkspace) { _, canSplit in
            if canSplit && panel { panel = false }
        }
        .onChange(of: router.sheetDismissToken) { _, token in
            forking = false
            messaging = false
            reviewing = false
            showingInstructions = false
            subagent = nil
            if router.devPanel == nil && lastAppliedPanelToken != token { panel = false }
        }
        .environment(\.openSubagent, { subagent = $0 })
        .alert("세션 이름", isPresented: $renaming) {
            TextField("이름", text: $newTitle)
            Button("저장") { Task { await dev.rename(sessionId, title: newTitle) } }
            Button("취소", role: .cancel) {}
        }
        .confirmationDialog("이 세션을 지울까요?", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("지우기", role: .destructive) {
                Task {
                    if await dev.delete(sessionId) {
                        RelayPTYStore.shared.close(sessionId: sessionId)
                        layoutStore.reset(for: sessionId)
                        router.devSession = nil
                    } else if dev.error == nil {
                        store.toast = "세션을 지우지 못했어요."
                    }
                }
            }
            Button("취소", role: .cancel) {}
        } message: {
            Text("세션 대화 기록이 삭제되며 되돌릴 수 없어요.")
        }
    }

    private var chatPane: some View {
        let isSplit = supportsSplitWorkspace && workspace.root.leafCount > 1
        return Group {
            if isSplit {
                // Inside a split leaf, keep top status bar and composer in a plain clipped VStack
                // because SwiftUI's .safeAreaBar extends to the enclosing NavigationSplitView column width.
                VStack(spacing: 0) {
                    chatTopBar
                    chatScrollBody
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    Divider()
                    chatBottomBar
                        .padding(.vertical, 6)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .clipped()
            } else {
                chatScrollBody
                    .safeAreaBar(edge: .top, spacing: 0) { chatTopBar }
                    .safeAreaBar(edge: .bottom, spacing: 0) { chatBottomBar }
            }
        }
    }

    private var chatScrollBody: some View {
        ScrollViewReader { proxy in
            ScrollView {
                // a plain stack: pages are 30 turns, and a lazy one guesses row heights, so landing at the bottom of a
                // session with long turns (bot reviews) stopped below the content and showed an empty screen
                VStack(alignment: .leading, spacing: 14) {
                    if let s = session {
                        SessionHeaderCard(
                            session: s,
                            onOpenUsage: { router.openUsage(inScene: usageSceneId) },
                            onOpenFanout: onOpenFanout
                        )
                        let turns = s.turns ?? []
                        if s.hasMore == true {
                            // everything loaded is shown in full; older pages come from the server on demand
                            Button {
                                guard !loadingEarlier else { return }
                                let anchorId = turns.first?.id
                                nearBottom = false
                                suppressAutoFollow = true
                                loadingEarlier = true
                                Task {
                                    await dev.loadEarlier(sessionId)
                                    loadingEarlier = false
                                    // Yield one layout tick so newly prepended turns measure before restoring scroll anchor.
                                    await Task.yield()
                                    if let anchorId {
                                        proxy.scrollTo(anchorId, anchor: .top)
                                    }
                                    try? await Task.sleep(for: .milliseconds(200))
                                    suppressAutoFollow = false
                                }
                            } label: {
                                HStack(spacing: 6) {
                                    if loadingEarlier { ProgressView().controlSize(.small) }
                                    Label(loadingEarlier ? "불러오는 중" : "이전 대화 더 보기", systemImage: "chevron.up.circle").font(.footnote)
                                }
                            }
                            .buttonStyle(.glass).frame(maxWidth: .infinity).disabled(loadingEarlier)
                        }
                        let lastAnswer = turns.lastIndex(where: { $0.role == "assistant" })
                        let lastOwner = turns.lastIndex(where: { $0.role == "user" }) ?? -1
                        let canGo = s.isPlanMode && !s.isRunning && dev.host(s.host)?.online != false
                        ForEach(Array(turns.enumerated()), id: \.element.id) { i, t in
                            // equatable: while an agent streams, only the changed row re-renders, not every turn on screen
                            DevTurnRow(turn: t, sessionId: sessionId, isLatest: i == turns.count - 1,
                                       showPlanGo: canGo && i == lastAnswer && i > lastOwner && t.status != "error"
                                           && (s.clearedAt == nil || t.at > s.clearedAt!))
                                .equatable()
                                .id(t.id)
                        }
                        let extraAsks = dev.extraAsks(for: sessionId)
                        ForEach(extraAsks) { ask in
                            OwnerAskCard(ask: ask, sessionId: ask.sessionId ?? sessionId, viewingSessionId: sessionId)
                                .id("ask-\(ask.id)")
                        }
                        if s.turns == nil {
                            // only the list's row so far: the conversation is still on its way (desktop sessions take a
                            // second or two to read), so say so instead of an empty screen
                            if let why = dev.openFailed[sessionId] {
                                OpenFailedView(why: why) { Task { await dev.open(sessionId) } }
                            } else {
                                VStack(spacing: 10) {
                                    ProgressView()
                                    Text("대화를 불러오는 중…").font(.footnote).foregroundStyle(.secondary)
                                }
                                .frame(maxWidth: .infinity).padding(.top, 60)
                            }
                        }
                    } else if let why = dev.openFailed[sessionId] {
                        OpenFailedView(why: why) { Task { await dev.open(sessionId) } }
                    } else {
                        VStack(spacing: 10) {
                            ProgressView()
                            Text("대화를 불러오는 중…").font(.footnote).foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity).padding(.top, 80)
                    }
                    Color.clear.frame(height: 1).id("end")
                }
                .padding(.horizontal, 16).padding(.top, 8)
                // Fit the actual pane width (capped at 900) so narrow split leaves never overflow horizontally.
                .frame(maxWidth: chatPaneWidth > 0 ? min(chatPaneWidth, 900) : 900)
                .frame(maxWidth: .infinity)
            }
            .frame(minWidth: 0, maxWidth: .infinity)
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { _, w in
                if w > 0 { chatPaneWidth = w }
            }
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
            // Follow the agent only while at the bottom; hysteresis (160pt / 260pt) prevents top OwnerAskCard flicker near the threshold.
            .onScrollGeometryChange(for: CGFloat.self) { g in max(0, g.contentSize.height - g.visibleRect.maxY) } action: { _, dist in
                if dist < 160 && !nearBottom { nearBottom = true }
                else if dist > 260 && nearBottom { nearBottom = false }
            }
            .onScrollPhaseChange { _, phase in
                if phase == .interacting { userScrolled = true }
                scrollBusy = phase != .idle
                // the owner let go at the bottom while the agent kept writing: catch up once the list rests
                if phase == .idle {
                    if followPending && nearBottom { proxy.scrollTo("end", anchor: .bottom) }
                    followPending = false
                }
            }
            .onChange(of: session?.turns?.last?.text.count) { _, _ in follow(proxy, animated: false) }
            .onChange(of: session?.turns?.last?.id) { _, _ in follow(proxy, animated: true) }
            // The owner pressed send on this screen: land on the new message once, wherever the list was.
            // (Not on any new owner-role turn: automatic turns and the server's copy replacing the bubble must not pull.)
            .onChange(of: dev.sentNonce[sessionId] ?? 0) { _, _ in
                nearBottom = true
                proxy.scrollTo("end", anchor: .bottom)
            }
            // Rows above re-measured or a page was swapped in (send / reconnect): stay pinned to the bottom if we were there.
            .onScrollGeometryChange(for: CGFloat.self) { $0.contentSize.height } action: { old, new in
                if abs(new - old) > 1 { follow(proxy, animated: false) }
            }
            #if os(iOS)
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
                let wasNearBottom = nearBottom
                keyboardUp = true
                if wasNearBottom {
                    withAnimation(.snappy) { proxy.scrollTo("end", anchor: .bottom) }
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
                keyboardUp = false
            }
            #endif
            .onChange(of: scrollToAskNonce) { _, _ in
                if let s = session, let w = waitingOf(s) {
                    if let turnId = s.turns?.first(where: { $0.ownerAsks?.contains(where: { $0.id == w.id }) == true })?.id {
                        withAnimation(.snappy) { proxy.scrollTo(turnId, anchor: .center) }
                    } else if dev.extraAsks(for: sessionId).contains(where: { $0.id == w.id }) {
                        withAnimation(.snappy) { proxy.scrollTo("ask-\(w.id)", anchor: .bottom) }
                    } else {
                        withAnimation(.snappy) { proxy.scrollTo("end", anchor: .bottom) }
                    }
                } else {
                    withAnimation(.snappy) { proxy.scrollTo("end", anchor: .bottom) }
                }
            }
            // opening (or switching to) a session lands on its last turn; jump again once the rows have laid out
            .task(id: sessionId) {
                nearBottom = true
                userScrolled = false
                for delay in [0, 120, 400] {
                    if delay > 0 { try? await Task.sleep(for: .milliseconds(delay)) }
                    // Only stop settling at the bottom if the user actually interacted with scrolling.
                    guard !Task.isCancelled, !userScrolled else { return }
                    proxy.scrollTo("end", anchor: .bottom)
                }
            }
        }
    }

    /// Keep up with the agent only while at the bottom; while the owner scrolls, remember it and catch up when the list rests.
    private func follow(_ proxy: ScrollViewProxy, animated: Bool) {
        guard nearBottom, !loadingEarlier, !suppressAutoFollow else { return }
        if scrollBusy { followPending = true; return }
        if animated { withAnimation(.snappy) { proxy.scrollTo("end", anchor: .bottom) } } else { proxy.scrollTo("end", anchor: .bottom) }
    }

    @ViewBuilder
    private var chatTopBar: some View {
        // stacked, never overlaid: errors & pipeline steps first, the live status under them
        VStack(spacing: 4) {
            if let err = dev.error, !err.isEmpty {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundStyle(.red)
                    Text(err)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.primary)
                        .lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button {
                        withAnimation(.snappy) { dev.error = nil }
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(.secondary)
                            .frame(width: 22, height: 22)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("오류 닫기")
                }
                .padding(.horizontal, 12).padding(.vertical, 8)
                .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.red.opacity(0.10)))
                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.red.opacity(0.28), lineWidth: 1))
                .padding(.horizontal, 12)
                .transition(.opacity.combined(with: .move(edge: .top)))
            }
            if let c = session?.collab, c.isRunning || c.status == "needs_owner" || c.prUrl != nil && c.status != "done" {
                CollabStepper(collab: c, dev: dev).padding(.horizontal, 12)
            }
            if let s = session, let ul = s.usageLimit {
                DevUsageLimitBanner(sessionId: sessionId, limit: ul).padding(.horizontal, 12)
            }
            if let s = session, s.resumable == true && !s.isActivelyBusy() {
                DevResumableBanner(sessionId: sessionId).padding(.horizontal, 12)
            }
            if let s = session, s.isActivelyBusy() || (waitingOf(s) != nil && s.collab?.status != "needs_owner") {
                // a desktop app's session is stopped in that app, not from here
                WorkingIndicator(session: s, stop: s.canStop ? { Task { await dev.stop(sessionId) } } : nil)
                    .padding(.horizontal, 12)
            } else if let s = session, s.collab?.status != "needs_owner" {
                // nothing runs here: say so plainly (skip duplicate banner when CollabStepper already shows needs_owner)
                SessionStatusStrip(session: s).padding(.horizontal, 12)
            }
            if let s = session, s.isRunning, let note = s.statusNote, !note.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "antenna.radiowaves.left.and.right").font(.caption2).foregroundStyle(.teal)
                    Text(note).font(.caption.weight(.medium)).lineLimit(2)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 12).padding(.vertical, 6)
                .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.teal.opacity(0.10)))
                .padding(.horizontal, 12)
            }
            if let s = session, let w = waitingOf(s) {
                topWaitingCard(s, w)
            }
            if let live = session?.live, live.isBrowser {
                DevBrowserLiveBanner(live: live).padding(.horizontal, 12)
            }
        }
        .padding(.top, 4).padding(.bottom, 6)
        .frame(maxWidth: .infinity)
        .background(.background)
        .overlay(alignment: .bottom) { Divider() }
    }

    @ViewBuilder
    private func topWaitingCard(_ s: DevSession, _ w: DevWaiting) -> some View {
        if w.isOwnerAsk, (!isAskRenderedInTranscript(s, w.id) || (!nearBottom && !keyboardUp)), let ask = pendingOwnerAsk(s, w) {
            // Show compact top card only when the question is off-page or scrolled out of view while keyboard is closed (avoids duplicating the inline card).
            let inTranscript = isAskRenderedInTranscript(s, w.id)
            let jumpAction: (() -> Void)? = inTranscript
                ? { scrollToAskNonce += 1 }
                : (s.hasMore == true ? { _ = Task { await dev.loadEarlier(sessionId) } } : nil)
            let jumpLabel = inTranscript ? "대화에서 보기" : "이전 대화 불러오기"
            OwnerAskCard(
                ask: ask,
                sessionId: ask.sessionId ?? sessionId,
                viewingSessionId: sessionId,
                compact: true,
                jumpLabel: jumpAction != nil ? jumpLabel : nil,
                onJump: jumpAction
            )
            .padding(.horizontal, 12)
        } else if !w.isProposal, !w.isOwnerAsk, let p = pendingPermission(s, w) {
            // what it waits for, answerable right here even when the card's turn is not loaded or is a sub-agent's
            PermissionCard(permission: p, sessionId: sessionId, compact: true)
                .padding(.horizontal, 12)
        }
    }

    @ViewBuilder
    private var chatBottomBar: some View {
        if let s = session {
            if dev.host(s.host)?.online == false {
                Label("\(dev.host(s.host)?.label ?? s.host)이 오프라인이라 지금은 이어서 할 수 없어요", systemImage: "moon.zzz.fill")
                    .font(.footnote).padding(12).glassEffect(.regular, in: .capsule).padding(.bottom, 8)
            } else {
                // a fresh box per session: a picked model or AI list never carries over to another session
                DevComposer(
                    session: s,
                    compactPlaceholder: chatPaneWidth < 460,
                    openReview: { reviewing = true },
                    incomingFiles: $droppedFiles,
                    incomingDropSkipped: $droppedSkipped
                ).id(s.id)
            }
        }
    }

    private func applyDeepLinkedPanelIfNeeded() {
        guard let req = router.devPanel, !req.isEmpty else { return }
        // Wait for the initial geometry pass on Mac and regular iPad so narrow vs wide chooses sheet vs split accurately.
        #if os(macOS)
        if detailWidth == 0 { return }
        #else
        if sizeClass == .regular && detailWidth == 0 { return }
        #endif
        router.devPanel = nil
        lastAppliedPanelToken = router.sheetDismissToken
        switch req.lowercased() {
        case "preview":
            if supportsSplitWorkspace {
                workspace.root = workspace.root.ensuring(.preview, axis: .horizontal, ratio: 0.48)
                layoutStore.save(workspace, for: sessionId)
            } else {
                panelTab = .preview
                panel = true
            }
        case "terminal", "ssh":
            if req.lowercased() == "ssh" {
                workspace.terminalMode = "ssh"
                layoutStore.save(workspace, for: sessionId)
            }
            if supportsSplitWorkspace {
                workspace.root = workspace.root.ensuring(.terminal, axis: .horizontal, ratio: 0.50)
                layoutStore.save(workspace, for: sessionId)
            } else {
                panelTab = .terminal
                panel = true
            }
        case "diff", "changes":
            if supportsSplitWorkspace {
                workspace.root = workspace.root.ensuring(.diff, axis: .horizontal, ratio: 0.56)
                layoutStore.save(workspace, for: sessionId)
            } else {
                panelTab = .changes
                panel = true
            }
        case "issues":
            if supportsSplitWorkspace {
                workspace.root = workspace.root.ensuring(.issues, axis: .horizontal, ratio: 0.56)
                layoutStore.save(workspace, for: sessionId)
            } else {
                panelTab = .issues
                panel = true
            }
        case "simulator", "sim":
            if supportsSplitWorkspace {
                workspace.root = workspace.root.ensuring(.simulator, axis: .horizontal, ratio: 0.52)
                layoutStore.save(workspace, for: sessionId)
            } else {
                panelTab = .simulator
                panel = true
            }
        default:
            break
        }
    }

    private func togglePane(_ kind: DevPaneKind) {
        withAnimation(.snappy) { workspace.root = workspace.root.toggling(kind) }
        layoutStore.save(workspace, for: sessionId)
    }

    private func applyPreset(_ preset: DevWorkspacePreset) {
        withAnimation(.snappy) { workspace.root = preset.makeTree() }
        layoutStore.save(workspace, for: sessionId)
    }

    private func openTerminalContinuity(ssh: Bool) {
        if ssh { workspace.terminalMode = "ssh" }
        if supportsSplitWorkspace {
            withAnimation(.snappy) { workspace.root = workspace.root.ensuring(.terminal, axis: .horizontal, ratio: 0.56) }
            layoutStore.save(workspace, for: sessionId)
        } else {
            layoutStore.save(workspace, for: sessionId)
            panelTab = .terminal
            withAnimation { panel = true }
        }
    }

    /// "작업 중 · 개발 맥 · Claude Code"
    var subtitle: String {
        guard let s = session else { return "" }
        let label = waitingOf(s) != nil ? DevPhase.needsYou.label : s.phaseLabel()
        return [label, dev.host(s.host)?.label ?? s.host, DevListView.sourceName(s.source)].joined(separator: " · ")
    }

    /// True when the detail column is wide enough to expose all 4 quick-pane icon toggles beside Latte & overflow menus
    /// without crowding 980–1200pt macOS windows (where sidebar + titlebar share horizontal space).
    private var showExpandedSplitToggles: Bool {
        detailWidth == 0 || detailWidth >= 880
    }

    @ToolbarContentBuilder var toolbar: some ToolbarContent {
        if session?.canStop == true {
            ToolbarItem(placement: .primaryAction) {
                Button { Task { await dev.stop(sessionId) } } label: { Label("멈추기", systemImage: "stop.fill") }
                    .tint(.red)
                    .help("실행 중인 작업 멈추기")
            }
        }
        ToolbarItem(placement: .primaryAction) {
            Button { askLatteAboutSession() } label: {
                Label("라떼에게 묻기", systemImage: "sparkles")
                    #if os(macOS)
                    .labelStyle(.iconOnly)
                    #endif
            }
            .help("이 세션의 상태·최근 오류를 라떼에게 물어봐요")
            .accessibilityLabel("라떼에게 묻기")
            .disabled(session == nil)
        }
        if supportsSplitWorkspace {
            ToolbarItemGroup(placement: .primaryAction) {
                Toggle(isOn: Binding(get: { workspace.root.contains(.diff) }, set: { _ in togglePane(.diff) })) {
                    Label("변경", systemImage: workspace.root.contains(.diff) ? "plusminus.circle.fill" : DevPaneKind.diff.symbol)
                        #if os(macOS)
                        .labelStyle(.iconOnly)
                        #endif
                }
                .toggleStyle(.button)
                .accessibilityLabel("변경 분할 패널")
                .help("변경(Diff) 분할 패널 토글 (⌥⌘I)")

                if showExpandedSplitToggles {
                    Toggle(isOn: Binding(get: { workspace.root.contains(.preview) }, set: { _ in togglePane(.preview) })) {
                        Label("미리보기", systemImage: DevPaneKind.preview.symbol)
                            #if os(macOS)
                            .labelStyle(.iconOnly)
                            #endif
                    }
                    .toggleStyle(.button)
                    .accessibilityLabel("브라우저 미리보기 패널")
                    .help("브라우저 미리보기·디자인 모드 패널 토글")

                    Toggle(isOn: Binding(get: { workspace.root.contains(.simulator) }, set: { _ in togglePane(.simulator) })) {
                        Label("시뮬레이터", systemImage: DevPaneKind.simulator.symbol)
                            #if os(macOS)
                            .labelStyle(.iconOnly)
                            #endif
                    }
                    .toggleStyle(.button)
                    .accessibilityLabel("iOS 시뮬레이터 패널")
                    .help("iOS 시뮬레이터 라이브 패널 토글")

                    Toggle(isOn: Binding(get: { workspace.root.contains(.terminal) }, set: { _ in togglePane(.terminal) })) {
                        Label("터미널", systemImage: workspace.root.contains(.terminal) ? "terminal.fill" : DevPaneKind.terminal.symbol)
                            #if os(macOS)
                            .labelStyle(.iconOnly)
                            #endif
                    }
                    .toggleStyle(.button)
                    .accessibilityLabel("터미널 패널")
                    .help("터미널·로그 패널 토글")
                }

                Menu {
                    Section("분할 레이아웃 프리셋") {
                        ForEach(DevWorkspacePreset.allCases) { preset in
                            Button { applyPreset(preset) } label: {
                                if let idx = Router.devLayoutShortcuts.firstIndex(of: preset) {
                                    Label("\(preset.title)  ⌃⌘\(idx + 1)", systemImage: preset.symbol)
                                } else {
                                    Label(preset.title, systemImage: preset.symbol)
                                }
                            }
                        }
                    }
                    Section("패널 켜기 / 끄기") {
                        ForEach(DevPaneKind.allCases) { kind in
                            Toggle(kind.title, isOn: Binding(
                                get: { workspace.root.contains(kind) },
                                set: { _ in togglePane(kind) }
                            ))
                        }
                    }
                } label: {
                    Label("화면 분할", systemImage: workspace.root.leafCount > 1 ? "square.grid.2x2.fill" : "square.grid.2x2")
                        #if os(macOS)
                        .labelStyle(.iconOnly)
                        #endif
                }
                .accessibilityLabel("화면 분할 및 패널")
                .help("자유 화면 분할 프리셋 · 패널 켜기/끄기 (⌃⌘1…3)")
            }
        } else {
            ToolbarItem(placement: .primaryAction) {
                Button { withAnimation { panel.toggle() } } label: { Label("패널", systemImage: "sidebar.trailing") }
                    .help("변경·PR·미리보기 패널 (⌥⌘I)")
            }
        }
        ToolbarItem(placement: .primaryAction) {
            Menu {
                Button("교차 리뷰 맡기기", systemImage: "checkmark.bubble") { reviewing = true }
                Button("하위 세션으로 나누기", systemImage: "arrow.triangle.branch") { forking = true }
                Button("다른 세션에 보내기", systemImage: "paperplane") { messaging = true }
                Divider()
                // 자동 (default): routine work runs without asking; 모두 묻기: every step; 계획만: read and plan only
                Picker(selection: Binding(get: { session?.approvalMode ?? "auto" },
                                          set: { m in Task { await dev.setMode(sessionId, m) } })) {
                    ForEach(DevComposer.modes, id: \.0) { m in Label(m.1, systemImage: m.2).tag(m.0) }
                } label: {
                    Label("작업 방식", systemImage: "hand.raised")
                }
                Button("지침·메모리 보기", systemImage: "doc.text.magnifyingglass") { showingInstructions = true }
                Button("토큰 사용량과 한도", systemImage: "chart.bar.xaxis") { router.openUsage(inScene: usageSceneId) }
                if session?.resumable == true && session?.isActivelyBusy() == false {
                    Button("중단된 작업 이어서 재개", systemImage: "play.fill") {
                        Task {
                            if !(await dev.resume(sessionId)), dev.error == nil {
                                store.toast = "작업을 재개하지 못했어요."
                            }
                        }
                    }
                }
                Divider()
                if supportsMultiWindow && !isDetachedWindow {
                    Button("새 창에서 열기", systemImage: "macwindow.badge.plus") {
                        openWindow(id: "detached", value: DetachedWindowTarget.devSession(sessionId))
                    }
                }
                Button("터미널 열기", systemImage: "terminal") { openTerminalContinuity(ssh: true) }
                Button("CLI 명령 복사 (ax dev attach)", systemImage: "chevron.right.square") {
                    Clipboard.copy(DevTerminalBridge.cliShortcutCommand(for: sessionId))
                    store.toast = "ax dev attach 명령을 복사했어요."
                }
                Divider()
                if let s = session, s.parentId == nil, s.confined != true, let pid = dev.projectId(of: s) {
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
                }
                Button("이름 바꾸기", systemImage: "pencil") { newTitle = session?.title ?? ""; renaming = true }
                Button("세션 ID 복사", systemImage: "doc.on.doc") { Clipboard.copy(sessionId) }
                if session?.deletable == true {
                    Button("지우기", systemImage: "trash", role: .destructive) {
                        confirmDelete = true
                    }
                }
            } label: {
                Label("더보기", systemImage: "ellipsis")
                    #if os(macOS)
                    .labelStyle(.iconOnly)
                    #endif
            }
            .accessibilityLabel("더보기")
            .help("세션 작업 메뉴")
        }
    }

    // MARK: - Latte inline ask

    /// ⌃⌘1…3 from the menu bar: split presets on wide layouts, the matching panel tab on narrow ones.
    private func applyRequestedLayout() {
        guard isActiveTab, let preset = router.devLayoutRequest else { return }
        router.devLayoutRequest = nil
        if supportsSplitWorkspace {
            applyPreset(preset)
            return
        }
        switch preset {
        case .singleChat:
            withAnimation { panel = false }
        case .chatPreview, .chatDiffPreview:
            panelTab = .preview
            withAnimation { panel = true }
        case .chatTerminal, .quad:
            panelTab = .terminal
            withAnimation { panel = true }
        case .chatDiff:
            panelTab = .changes
            withAnimation { panel = true }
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

    /// What this screen shows, sent to 라떼 as background (never as the owner's own words).
    static func latteContext(for s: DevSession, waiting: DevWaiting?, hostLabel: String) -> String {
        var lines: [String] = [
            "화면: 개발 세션",
            "세션: \(s.title) (id \(s.id))",
            "에이전트: \(s.vendor.rawValue) · \(DevListView.sourceName(s.source))",
            "호스트: \(hostLabel)",
        ]
        if !s.repoName.isEmpty { lines.append("저장소: \(s.repoName)") }
        if let b = s.branch, !b.isEmpty { lines.append("브랜치: \(b)") }
        lines.append("상태: \(waiting != nil ? DevPhase.needsYou.label : s.phaseLabel())")
        if let w = waiting { lines.append("기다리는 확인: \(w.title)") }
        if s.status == "error" || s.lastTurnStatus == "error" {
            lines.append("최근 오류: \(s.displayLine)")
        } else if !s.lastLine.isEmpty {
            lines.append("최근 턴: \(s.displayLine)")
        }
        return lines.joined(separator: "\n")
    }
}

/// Top of the transcript: repo, branch, host, participants (tap to add/remove an AI), PR, parent/children.
struct SessionHeaderCard: View {
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.openSubagent) private var openSubagent
    var session: DevSession
    var onOpenUsage: () -> Void = {}
    var onOpenFanout: (String) -> Void = { _ in }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    if dev.isProjectMain(session) {
                        let projectName = dev.project(dev.projectId(of: session))?.name
                        Pill(text: projectName.map { "\($0) 메인" } ?? "메인", symbol: "star.fill", tint: Color(red: 0.80, green: 0.54, blue: 0.0))
                            .help("이 프로젝트의 메인 세션이에요. 지시를 받아 하위 세션에 나눠 맡겨요.")
                    }
                    HostBadge(hostId: session.host)
                    Pill(text: session.sourceLabel, tint: session.vendor.tint)
                    if !session.repoName.isEmpty { Pill(text: session.repoName, symbol: "folder", shrinks: true) }
                    if let b = session.branch { Pill(text: b, symbol: "arrow.triangle.branch", shrinks: true) }
                    if let pr = session.pr, let url = DiffURLSafety.safeWebURL(pr.url) { Link(destination: url) { PRBadge(pr: pr) } }
                    else if let pr = session.pr { PRBadge(pr: pr) }
                    if let issue = session.issueRef, let u = DiffURLSafety.safeWebURL(issue.url) {
                        Link(destination: u) { Pill(text: issue.identifier, symbol: "smallcircle.filled.circle", tint: issue.source == "linear" ? .indigo : .green) }
                    } else if let issue = session.issueRef {
                        Pill(text: issue.identifier, symbol: "smallcircle.filled.circle", tint: issue.source == "linear" ? .indigo : .green)
                    }
                }
            }
            if let f = session.fanout {
                Button { onOpenFanout(f.groupId) } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "rectangle.split.2x1.fill").foregroundStyle(.indigo)
                        Text(f.isWinner == true ? "병렬 비교 채택됨 · \(f.variantCount)개 비교" : "병렬 비교 실행 (\(f.variantCount)개 에이전트)")
                            .font(.caption.weight(.semibold))
                        Spacer()
                        Text("나란히 비교").font(.caption2.weight(.semibold)).foregroundStyle(.indigo)
                        Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .background(Color.indigo.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
                }
                .buttonStyle(.plain)
            }
            if let u = dev.usageForSession(session.id), u.tokens > 0 {
                Button(action: onOpenUsage) {
                    HStack(spacing: 6) {
                        Image(systemName: "sparkles").foregroundStyle(.indigo)
                        Text("세션 토큰 \(UsageFormat.compactTokens(u.tokens))")
                        if u.estKrw >= 100 { Text("· \(UsageFormat.krw(u.estKrw))").foregroundStyle(.secondary) }
                        if u.cacheRead > 0 {
                            let hit = Int((u.cacheRead / max(u.inputTokens + u.cacheRead, 1) * 100).rounded())
                            Text("· 캐시 \(hit)%").foregroundStyle(.green)
                        }
                        Spacer(minLength: 4)
                        Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                    }
                    .font(.caption.weight(.semibold)).monospacedDigit()
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .background(Color.indigo.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
                }
                .buttonStyle(.plain)
            }
            if let orch = session.orchestration {
                DevOrchestrationCard(coordinator: session, summary: orch, workers: dev.children(of: session.id), insideCoordinator: true)
            }
            if session.copyOf != nil {
                Label(session.copyOf == "antigravity" ? "앱 전용 대화 · Antigravity 앱에는 안 보여요" : "앱 전용 사본 · Claude 데스크톱에는 안 보여요",
                      systemImage: "doc.on.doc").font(.caption).foregroundStyle(.secondary)
            }
            if let url = session.remoteControlURL {
                // Remote Control is on for the desktop conversation: the Claude app continues the very same one
                Link(destination: url) {
                    Label(session.copyOf == nil ? "Claude 앱에서 이어하기" : "원래 대화는 Claude 앱에서 이어하기", systemImage: "arrow.up.forward.app")
                        .font(.footnote.weight(.semibold))
                }
                .buttonStyle(.glassProminent).controlSize(.small)
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(session.participants, id: \.self) { m in
                        Menu {
                            Text(dev.model(m)?.summary ?? m)
                            if session.participants.count > 1 {
                                Button("이 AI 빼기", systemImage: "minus.circle", role: .destructive) { Task { await dev.uninvite(session.id, model: m) } }
                            }
                        } label: {
                            HStack(spacing: 5) {
                                AgentLogo(vendor: dev.model(m)?.vendor ?? Vendor.of(model: m), size: 15)
                                Text(dev.model(m)?.chipLabel ?? plainModelName(m)).font(.caption.weight(.semibold))
                            }
                            .padding(.horizontal, 9).padding(.vertical, 5)
                            .glassEffect(.regular.interactive(), in: .capsule)
                        }
                        .menuStyle(.button).buttonStyle(.plain)
                    }
                    Menu {
                        ForEach(dev.models.filter { !session.participants.contains($0.id) }) { m in
                            Button { Task { await dev.invite(session.id, model: m.id) } } label: { Label(m.label, systemImage: "plus") }
                        }
                    } label: {
                        Image(systemName: "person.badge.plus").padding(6).glassEffect(.regular.interactive(), in: .circle)
                    }
                    .menuStyle(.button).buttonStyle(.plain)
                    .help("이 세션에 AI 부르기")
                }
            }
            if let p = session.parentId {
                Button { router.devSession = p } label: {
                    Label("상위 세션: \(dev.session(p)?.title ?? "열기")", systemImage: "arrow.up.left").font(.caption).lineLimit(1)
                }
                .buttonStyle(.borderless)
            }
            if let subs = session.subagents, !subs.isEmpty {
                DisclosureGroup {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(subs) { sub in
                            Button { openSubagent(sub) } label: {
                                HStack(spacing: 6) {
                                    Image(systemName: sub.isRunning ? "circle.dotted" : "checkmark.circle").foregroundStyle(sub.isRunning ? .green : .secondary)
                                    Text(sub.title).lineLimit(1)
                                    Spacer()
                                    if let n = sub.turnCount { Text("\(n)턴").foregroundStyle(.secondary) }
                                }
                                .font(.caption)
                            }
                            .buttonStyle(.borderless)
                        }
                    }
                    .padding(.top, 4)
                } label: {
                    Label("서브에이전트 \(subs.count)\(subs.contains(where: \.isRunning) ? " · 작업 중" : "")", systemImage: "person.2.wave.2").font(.caption.weight(.semibold))
                }
            }
            let kids = dev.children(of: session.id)
            // When orchestration card is shown above, it already lists workers (`kids`); avoid duplicating them.
            if !kids.isEmpty && session.orchestration == nil {
                VStack(alignment: .leading, spacing: 6) {
                    Text("하위 세션 \(kids.count)").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                    ForEach(kids) { k in ChildSessionLine(session: k) }
                }
            }
        }
        .padding(14)
        .card(cornerRadius: 20)
    }
}

/// One chat row that SwiftUI can skip when its turn did not change (the whole list re-evaluates on every streamed delta).
/// Observation inside DevTurnView still updates the row on its own when what it reads from the store changes.
struct DevTurnRow: View, Equatable {
    var turn: DevTurn
    var sessionId: String
    var isLatest: Bool
    var showPlanGo: Bool

    var body: some View {
        DevTurnView(turn: turn, sessionId: sessionId, isLatest: isLatest, showPlanGo: showPlanGo)
    }
}

struct DevTurnView: View {
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.openFile) private var openFile
    var turn: DevTurn
    var sessionId: String
    var isLatest = true
    /// Plan mode and this is the plan just written: offer to go ahead with it.
    var showPlanGo = false
    @State private var showTools = false
    @State private var expanded = false
    @State private var startingPlan = false
    @State private var applyingReview = false

    var body: some View {
        switch turn.role {
        case "user": userTurn
        case "review": reviewTurn
        case "message": messageTurn
        case "system", "tool": SystemNoteView(text: turn.text)
        default: assistantTurn
        }
    }

    /// Claude Code's own "the session ran out of context" summary arrives as a user line: show it as a folded note.
    var isCompactionSummary: Bool {
        turn.text.contains("This session is being continued from a previous conversation") || turn.text.hasPrefix("<artifact-content-authored-by-others")
    }

    /// Harness tags (<system-reminder>…, <artifact-content-…/>) that are not what the person typed.
    var cleanUserText: String {
        turn.text
            .replacingOccurrences(of: "<system-reminder>[\\s\\S]*?</system-reminder>", with: "", options: .regularExpression)
            .replacingOccurrences(of: "<[a-z-]+/>", with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var compactionNote: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { withAnimation(.snappy) { expanded.toggle() } } label: {
                Label("이전 대화 요약 (맥락이 길어져 Claude가 정리함)", systemImage: expanded ? "chevron.up" : "text.badge.checkmark")
                    .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
            if expanded { MarkdownView(text: cleanUserText, compact: true).font(.caption) }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(cornerRadius: 14)
    }

    @ViewBuilder var userTurn: some View {
        if turn.selfStarted == true { selfStartNote } else if turn.fromReport == true { reportHandoffNote } else if isCompactionSummary { compactionNote } else { userBubble }
    }

    /// The agent went on by itself after background work finished: not the owner's bubble.
    var selfStartNote: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { withAnimation(.snappy) { expanded.toggle() } } label: {
                Label("에이전트가 이어서 진행했어요", systemImage: expanded ? "chevron.up" : "arrow.clockwise.circle")
                    .font(.caption.weight(.semibold)).foregroundStyle(.blue)
            }
            .buttonStyle(.plain)
            if expanded, !cleanUserText.isEmpty { MarkdownView(text: cleanUserText, compact: true).font(.caption).foregroundStyle(.secondary) }
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// The server handed sub-session reports to the AI (in English, agent to agent): a small note, not the owner's bubble.
    var reportHandoffNote: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { withAnimation(.snappy) { expanded.toggle() } } label: {
                Label("하위 세션 보고를 AI에게 전달했어요", systemImage: expanded ? "chevron.up" : "arrow.turn.down.right")
                    .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
            if expanded { MarkdownView(text: cleanUserText, compact: true).font(.caption).foregroundStyle(.secondary) }
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    var userBubble: some View {
        let devImgs = turn.images ?? []
        let turnAtts = turn.attachments ?? []
        let imageDescriptors = Self.uniqueDescriptors(
            devImgs.map(FileDescriptor.from(devImage:)).filter { $0.kind == .image }
                + turnAtts.filter(\.isImage).map(FileDescriptor.from(attachment:))
        )
        let fileDescriptors = Self.uniqueDescriptors(
            devImgs.map(FileDescriptor.from(devImage:)).filter { $0.kind != .image }
                + turnAtts.filter { !$0.isImage }.map(FileDescriptor.from(attachment:))
        )
        let text = cleanUserText
        let long = text.count > 600
        return HStack {
            Spacer(minLength: 40)
            VStack(alignment: .trailing, spacing: 8) {
                MessageAttachmentGallery(images: imageDescriptors, files: fileDescriptors, alignment: .trailing)
                if !text.isEmpty {
                    Text(long && !expanded ? String(text.prefix(420)) + "…" : text)
                        .textSelection(.enabled)
                        .padding(.horizontal, 14).padding(.vertical, 10)
                        .foregroundStyle(.white)
                        .background(RoundedRectangle(cornerRadius: 18, style: .continuous).fill(Color.accentColor.gradient))
                        .frame(maxWidth: 620, alignment: .trailing)
                    if long {
                        Button(expanded ? "접기" : "전체 보기 (\(text.count)자)") { withAnimation(.snappy) { expanded.toggle() } }
                            .font(.caption).buttonStyle(.borderless)
                    }
                }
            }
        }
    }

    static func uniqueDescriptors(_ list: [FileDescriptor]) -> [FileDescriptor] {
        var seen = Set<FileSource>()
        return list.filter { seen.insert($0.source).inserted }
    }

    /// Only spin while the session itself is still actively busy (guards against stale running turns on finished sessions).
    private var isActiveTurn: Bool {
        guard turn.isRunning else { return false }
        guard let s = dev.session(sessionId) else { return true }
        return s.isActivelyBusy()
    }

    var assistantTurn: some View {
        VStack(alignment: .leading, spacing: 8) {
            if turn.selfStarted == true {
                Label("에이전트가 이어서 진행했어요", systemImage: "arrow.clockwise.circle")
                    .font(.caption.weight(.semibold)).foregroundStyle(.blue)
            }
            HStack(spacing: 6) {
                AgentLogo(vendor: turn.resolvedVendor, size: 18)
                Text(dev.model(turn.model ?? "")?.label ?? turn.model.map(plainModelName) ?? turn.resolvedVendor.label).font(.caption.weight(.semibold))
                if let to = turn.to, !to.isEmpty {
                    Image(systemName: "arrow.right").font(.caption2).foregroundStyle(.secondary)
                    ForEach(to, id: \.self) { m in AgentLogo(vendor: dev.model(m)?.vendor ?? Vendor.of(model: m), size: 14) }
                }
                if let r = turn.collabRole { Pill(text: DevCollab.stageLabel(r == "discuss" ? "discuss" : r), tint: r == "review" ? .orange : r == "summary" ? .green : r == "consult" ? .purple : .secondary) }
                if isActiveTurn { ProgressView().controlSize(.mini) }
                if turn.interrupted == true {
                    Pill(text: "중단됨", symbol: "arrow.clockwise.circle", tint: .blue)
                } else if turn.status == "error" {
                    Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.red).font(.caption)
                }
                Spacer()
                Text(turn.at.formatted(date: .omitted, time: .shortened)).font(.caption2).foregroundStyle(.tertiary)
            }
            if let parts = turn.parts {
                // what the AI said and did, in the order it happened
                ForEach(parts) { part in
                    switch part {
                    case .text(let t, _): MarkdownView(text: t, compact: true, baseDirectory: sessionRepoPath, streaming: isActiveTurn)
                    case .tools(let tools): ToolGroup(tools: tools, running: isActiveTurn, sessionId: sessionId)
                    }
                }
            } else {
                if let tools = turn.tools, !tools.isEmpty {
                    ToolsSummary(tools: tools, expanded: $showTools, running: isActiveTurn, sessionId: sessionId)
                }
                if !turn.text.isEmpty { MarkdownView(text: turn.text, compact: true, baseDirectory: sessionRepoPath, streaming: isActiveTurn) }
            }
            let toolImages = toolOutputImageRefs
            if !toolImages.isEmpty {
                MarkdownImageGalleryStrip(refs: toolImages, allRefs: toolImages, baseDirectory: sessionRepoPath)
                    .padding(.top, 2)
            }
            if let atts = turn.attachments, !atts.isEmpty {
                let imgs = Self.uniqueDescriptors(atts.filter(\.isImage).map(FileDescriptor.from(attachment:)))
                let files = Self.uniqueDescriptors(atts.filter { !$0.isImage }.map(FileDescriptor.from(attachment:)))
                MessageAttachmentGallery(images: imgs, files: files, alignment: .leading)
                    .padding(.top, 2)
            }
            let perms = turn.permissions ?? []
            let autos = perms.filter(\.isAuto)
            if !autos.isEmpty { AutoAllowedLines(permissions: autos) }
            ForEach(perms.filter { !$0.isAuto }) { p in PermissionCard(permission: p, sessionId: sessionId) }
            ForEach(turn.proposals ?? []) { p in ProposalCard(proposal: p, sessionId: sessionId) }
            ForEach(turn.ownerAsks ?? []) { a in OwnerAskCard(ask: a, sessionId: a.sessionId ?? sessionId, viewingSessionId: sessionId) }
            if turn.text.isEmpty && isActiveTurn && (turn.tools ?? []).isEmpty {
                Text("생각하는 중…").font(.callout).foregroundStyle(.secondary)
            }
            if showPlanGo {
                HStack(spacing: 8) {
                    Button {
                        guard !startingPlan else { return }
                        Haptics.tap()
                        startingPlan = true
                        Task {
                            defer { startingPlan = false }
                            // still in plan mode if the switch failed: then nothing is sent
                            guard await dev.setMode(sessionId, "auto") else { return }
                            await dev.send(sessionId, prompt: "좋아요, 이 계획대로 진행해 주세요.", targets: [], mode: "each", images: [])
                        }
                    } label: {
                        HStack(spacing: 6) {
                            if startingPlan {
                                ProgressView().controlSize(.small)
                            } else {
                                Image(systemName: "play.fill")
                            }
                            Text(startingPlan ? "진행 시작 중…" : "이 계획대로 진행")
                        }
                    }
                    .buttonStyle(.glassProminent)
                    .disabled(startingPlan)
                    .fixedSize()
                    Text("자동 모드로 바꾸고 시작해요")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
                .padding(.top, 2)
            }
            if let d = turn.diffStat, !d.isEmpty {
                Label(Self.shortStat(d), systemImage: "plusminus").font(.caption2).foregroundStyle(.green)
            }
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
                Text([
                    u.totalTokens > 0 ? "\(UsageFormat.compactTokens(Double(u.totalTokens))) tok" : nil,
                    u.durationMs.map { "\($0 / 1000)초" },
                    u.estKrw.map { UsageFormat.krw($0) } ?? u.costUsd.map { String(format: "$%.3f", $0) },
                ].compactMap { $0 }.joined(separator: " · "))
            }
        }
        .padding(.leading, 16).padding(.trailing, 14).padding(.vertical, 14)
        .background(RoundedRectangle(cornerRadius: 20, style: .continuous).fill(.background.secondary))
        .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(Color.primary.opacity(0.06), lineWidth: 1))
        .overlay(alignment: .leading) {
            RoundedRectangle(cornerRadius: 2)
                .fill(turn.resolvedVendor.tint.opacity(0.8))
                .frame(width: 3)
                .padding(.vertical, 14)
                .padding(.leading, 3)
        }
    }

    /// "2 files changed, 31 insertions(+), 7 deletions(-)" → "파일 2 · +31 −7"
    static func shortStat(_ s: String) -> String {
        func num(_ word: String) -> Int? {
            guard let r = s.range(of: "(\\d+) \(word)", options: .regularExpression) else { return nil }
            return Int(s[r].split(separator: " ").first ?? "")
        }
        let f = num("file"), a = num("insertion"), d = num("deletion")
        if f == nil && a == nil && d == nil { return s }
        return [f.map { "파일 \($0)" }, "+\(a ?? 0) −\(d ?? 0)"].compactMap { $0 }.joined(separator: " · ")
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
                        if let f = i.file { Text(f).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1).truncationMode(.head) }
                        Text(i.detail).font(.subheadline)
                    }
                }
            }
            if turn.review?.verdict == "changes_requested" {
                Button {
                    guard !applyingReview else { return }
                    Haptics.tap()
                    applyingReview = true
                    Task {
                        defer { applyingReview = false }
                        await dev.applyReview(sessionId, turnId: turn.id)
                    }
                } label: {
                    HStack(spacing: 6) {
                        if applyingReview {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "arrow.uturn.left.circle")
                        }
                        Text(applyingReview ? "반영 요청 중…" : "이 리뷰 반영하기")
                    }
                }
                .buttonStyle(.glassProminent)
                .disabled(applyingReview)
            }
        }
        .padding(14)
        .card(cornerRadius: 20, tint: .orange)
    }

    var messageTurn: some View {
        let senderId = turn.from?.sessionId
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Button {
                    if let senderId { router.devSession = senderId }
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: fromChild ? "arrow.turn.left.up" : "arrow.down.left.circle.fill")
                        Text(fromChild ? "하위 세션 보고 · \(turn.from?.title ?? "")" : "\(turn.from?.title ?? "다른 세션")에서 온 메시지")
                            .lineLimit(1)
                        if senderId != nil {
                            Image(systemName: "arrow.up.right")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(fromChild ? Color.indigo : Color.teal)
                }
                .buttonStyle(.borderless)
                .disabled(senderId == nil)
                Spacer(minLength: 4)
                Text(turn.at.formatted(date: .omitted, time: .shortened))
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
                    .monospacedDigit()
                    .fixedSize()
            }
            MarkdownView(text: turn.text, compact: true, baseDirectory: sessionRepoPath)
        }
        .padding(14)
        .card(cornerRadius: 20, tint: fromChild ? .indigo : .teal)
    }

    private var sessionRepoPath: String? {
        let p = dev.session(sessionId)?.repoPath ?? ""
        return p.isEmpty ? nil : p
    }

    /// Generated image paths appearing in tool outputs (excluding any already shown inline in the turn's markdown text).
    private var toolOutputImageRefs: [MarkdownView.InlineImageRef] {
        guard let tools = turn.tools, !tools.isEmpty else { return [] }
        let alreadyInText = Set(MarkdownView.extractImageRefs(from: turn.text).map(\.rawPath))
        var out: [MarkdownView.InlineImageRef] = []
        var seen = alreadyInText
        for t in tools {
            for blob in [t.output, t.summary].compactMap({ $0 }) where !blob.isEmpty {
                for ref in MarkdownView.extractImageRefs(from: blob) {
                    if seen.insert(ref.rawPath).inserted { out.append(ref) }
                }
            }
        }
        return out
    }

    /// A message from one of this session's own sub-sessions (its report).
    var fromChild: Bool {
        guard let id = turn.from?.sessionId else { return false }
        return dev.session(id)?.parentId == sessionId
    }
}

/// "도구 12개 · 수정 3 · 명령 4" with the latest one live; expands to every call.
struct ToolsSummary: View {
    var tools: [DevTool]
    @Binding var expanded: Bool
    var running: Bool
    var sessionId: String = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { withAnimation(.snappy) { expanded.toggle() } } label: {
                HStack(spacing: 6) {
                    Image(systemName: "wrench.and.screwdriver").font(.caption)
                    Text(summary).font(.caption.weight(.semibold))
                    if running, let last = tools.last(where: { $0.status == "running" }) ?? tools.last {
                        Text("· \(last.summary)").font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                    Spacer()
                    Image(systemName: expanded ? "chevron.up" : "chevron.down").font(.caption2)
                }
                .foregroundStyle(.secondary)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            if expanded {
                ForEach(tools) { t in ToolRow(tool: t, sessionId: sessionId) }
            }
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 12).fill(Color.primary.opacity(0.04)))
    }

    var summary: String {
        let edits = tools.filter { $0.symbol == "pencil.line" }.count
        let cmds = tools.filter { $0.symbol == "terminal" }.count
        var parts = ["도구 \(tools.count)개"]
        if edits > 0 { parts.append("수정 \(edits)") }
        if cmds > 0 { parts.append("명령 \(cmds)") }
        return parts.joined(separator: " · ")
    }
}

/// The tool calls made at one point of an answer. Edits always show their changed lines; a run of reads / searches
/// folds into one line once it is long.
struct ToolGroup: View {
    var tools: [DevTool]
    var running: Bool
    var sessionId: String
    @State private var expanded = false

    var body: some View {
        let quiet = tools.count > 3 && !tools.contains(where: \.isEdit)
        if quiet && !expanded {
            ToolsSummary(tools: tools, expanded: $expanded, running: running && tools.contains { $0.status == "running" }, sessionId: sessionId)
        } else {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(tools) { t in ToolRow(tool: t, sessionId: sessionId) }
                if quiet {
                    Button("접기") { withAnimation(.snappy) { expanded = false } }.font(.caption).buttonStyle(.borderless)
                }
            }
            .padding(10)
            .background(RoundedRectangle(cornerRadius: 12).fill(Color.primary.opacity(0.04)))
        }
    }
}

/// Changed lines of an edit: removed in red, added in green, file names as small headers.
struct DiffView: View {
    var diff: String
    /// Lines shown before "더 보기" (nil = all).
    var limit: Int? = 14
    @State private var all = false

    var body: some View {
        let lines = diff.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        let shown = all || limit == nil ? lines : Array(lines.prefix(limit!))
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(shown.enumerated()), id: \.offset) { _, l in line(l) }
            if !all, let limit, lines.count > limit {
                Button("\(lines.count - limit)줄 더 보기") { withAnimation(.snappy) { all = true } }
                    .font(.caption2).buttonStyle(.borderless).padding(.top, 4).padding(.horizontal, 8)
            }
        }
        .padding(.vertical, 4)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.03)))
        .clipShape(.rect(cornerRadius: 8))
        .textSelection(.enabled)
    }

    @ViewBuilder func line(_ l: String) -> some View {
        if l.hasPrefix("@@ ") {
            Text(String(l.dropFirst(3))).font(.caption2.monospaced().weight(.semibold)).foregroundStyle(.secondary)
                .lineLimit(1).truncationMode(.head).padding(.horizontal, 8).padding(.vertical, 3)
        } else {
            let mark = l.first ?? " "
            Text(l.isEmpty ? " " : l)
                .font(.caption.monospaced())
                .foregroundStyle(mark == "-" ? Color.red : mark == "+" ? Color.green : Color.secondary)
                .lineLimit(1).truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 8).padding(.vertical, 0.5)
                .background(mark == "-" ? Color.red.opacity(0.10) : mark == "+" ? Color.green.opacity(0.10) : Color.clear)
        }
    }
}

struct ToolRow: View {
    @Environment(DevStore.self) private var dev
    var tool: DevTool
    var sessionId: String = ""
    @State private var open = false
    @State private var full: DevTool?
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button {
                withAnimation { open.toggle() }
                if open, tool.truncated == true, full == nil, !sessionId.isEmpty {
                    Task { full = await dev.fullTool(sessionId, tool.id) }
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: tool.symbol).frame(width: 16).foregroundStyle(.secondary)
                    Text(tool.name).font(.caption.weight(.semibold)).fixedSize()
                    Text(tool.summary)
                        .font(.caption.monospaced())
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .foregroundStyle(.secondary)
                    Spacer(minLength: 4)
                    if tool.status == "running" { ProgressView().controlSize(.mini) }
                    else if tool.status == "error" { Image(systemName: "xmark.circle.fill").foregroundStyle(.red).font(.caption) }
                    if hasDetails {
                        Image(systemName: open ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(.tertiary)
                    }
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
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

    private var hasDetails: Bool {
        !(tool.diff ?? "").isEmpty || !(tool.input ?? "").isEmpty || !(tool.output ?? "").isEmpty || tool.truncated == true
    }
}

/// Pinned on top while nothing runs: what state the session is in and since when (끝남 · 오류 · 결과 기다리는 중 · 데스크톱에서 진행 중).
struct SessionStatusStrip: View {
    @Environment(DevStore.self) private var dev
    var session: DevSession
    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { ctx in
            let phase = session.phase(now: ctx.date)
            HStack(spacing: 10) {
                Image(systemName: phase.symbol).foregroundStyle(phase.color).frame(width: 20)
                VStack(alignment: .leading, spacing: 1) {
                    Text("\(session.phaseLabel(now: ctx.date)) · 마지막 활동 \(session.updatedAt.shortLabel)").font(.footnote.weight(.semibold))
                    if phase != .idle { Text(phase.detail).font(.caption).foregroundStyle(.secondary).lineLimit(2) }
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 14).padding(.vertical, 8)
            .background(RoundedRectangle(cornerRadius: 18, style: .continuous).fill(.background.secondary))
            .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(phase == .idle ? Color.primary.opacity(0.08) : phase.color.opacity(0.32), lineWidth: 1))
            .accessibilityElement(children: .combine)
        }
    }
}

/// Pinned on top while an agent runs: who, what it's doing right now, how long, and a stop button.
struct WorkingIndicator: View {
    @Environment(DevStore.self) private var dev
    var session: DevSession
    /// nil: this session runs in its own desktop app and is stopped there.
    var stop: (() -> Void)?
    var body: some View {
        let running = session.turns?.last(where: \.isRunning)
        let tool = running?.tools?.last(where: { $0.status == "running" }) ?? running?.tools?.last
        let waiting = session.waiting ?? dev.sessions.first { $0.id == session.id }?.waiting
        HStack(spacing: 10) {
            AgentLogo(vendor: running?.resolvedVendor ?? session.vendor, size: 20)
            VStack(alignment: .leading, spacing: 1) {
                if let waiting {
                    // the agent stopped until the owner answers: no running timer
                    Label(waiting.isOwnerAsk ? "에이전트 질문" : "승인 대기중",
                          systemImage: waiting.isOwnerAsk ? "questionmark.bubble.fill" : "hand.raised.fill")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(waiting.isOwnerAsk ? .teal : .orange)
                    Text(waiting.shortLine).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                } else {
                    Text("\(running == nil && session.isMirrored ? session.sourceLabel : (dev.model(running?.model ?? session.model)?.label ?? (running?.resolvedVendor ?? session.vendor).label)) \(session.isMirrored ? "데스크톱에서 작업 중" : "작업 중")\(running?.selfStarted == true ? " · 스스로 이어서" : "")")
                        .font(.footnote.weight(.semibold))
                    // between two stages of a pipeline no turn runs: say so instead of "생각하는 중"
                    Text(tool.map { "지금: \(Self.stepName($0)) · \($0.summary)" } ?? (running == nil && session.collab?.isRunning == true ? "다음 단계로 넘어가는 중" : "생각하는 중"))
                        .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            Spacer()
            if waiting == nil {
                Text(running?.at ?? session.updatedAt, style: .timer).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            }
            if let stop {
                Button(action: stop) { Image(systemName: "stop.fill") }.buttonStyle(.glass).tint(.red).controlSize(.small)
                    .accessibilityLabel("멈추기")
            } else {
                Image(systemName: "desktopcomputer").foregroundStyle(.secondary).help("데스크톱 앱에서 돌고 있어요. 멈추려면 그 앱에서 멈춰 주세요.")
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 8)
        .background(RoundedRectangle(cornerRadius: 18, style: .continuous).fill(.background.secondary))
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(waiting != nil ? Color.orange.opacity(0.35) : Color.primary.opacity(0.08), lineWidth: 1))
    }

    /// A tool call as a step a person reads: "명령 실행", "파일 수정"…
    static func stepName(_ t: DevTool) -> String {
        switch t.symbol {
        case "terminal": "명령 실행"
        case "pencil.line": "파일 수정"
        case "doc.text.magnifyingglass": "파일 읽기"
        case "magnifyingglass": "찾기"
        case "globe": "웹 확인"
        case "checklist": "할 일 정리"
        case "person.2": "하위 에이전트"
        default: t.name
        }
    }
}

/// A subagent's own transcript, apart from the main conversation.
struct SubagentSheet: View {
    @Environment(DevStore.self) private var dev
    @Environment(\.dismiss) private var dismiss
    var sessionId: String
    var sub: DevSubagent
    @State private var detail: DevSession?
    @State private var loaded = false
    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    if let turns = detail?.turns, !turns.isEmpty {
                        ForEach(turns) { DevTurnView(turn: $0, sessionId: sessionId) }
                    } else if loaded {
                        EmptyState(title: "서브에이전트 대화를 불러오지 못했어요", symbol: "person.2.slash")
                    } else {
                        ProgressView().frame(maxWidth: .infinity).padding(.top, 60)
                    }
                }
                .padding(16)
            }
            .navigationTitle(sub.title)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("닫기") { dismiss() } } }
            .task { detail = await dev.subagent(sessionId, sub.id); loaded = true }
        }
        .fileViewerPresenter()
        .presentationDetents([.large])
    }
}

extension EnvironmentValues {
    @Entry var openSubagent: @MainActor @Sendable (DevSubagent) -> Void = { _ in }
}

/// How several AIs work on one instruction.
enum CollabMode: String, CaseIterable, Identifiable {
    case each, relay, discuss, build, ship
    var id: String { rawValue }
    var title: String {
        switch self {
        case .each: "각자 답하기"
        case .relay: "이어 받기"
        case .discuss: "토론"
        case .build: "구현 → 검수"
        case .ship: "구현 → 검수 → PR"
        }
    }
    var symbol: String {
        switch self {
        case .each: "square.stack"
        case .relay: "arrow.triangle.turn.up.right.diamond"
        case .discuss: "bubble.left.and.bubble.right"
        case .build: "hammer"
        case .ship: "shippingbox"
        }
    }
    var detail: String {
        switch self {
        case .each: "같은 지시에 고른 AI들이 차례로 각자 답해요."
        case .relay: "앞 AI의 결과를 다음 AI가 받아 이어 가요."
        case .discuss: "AI들이 서로의 말을 받아 토론하고, 의견이 모이면 결론을 정리해요."
        case .build: "1번 AI가 구현하고 다른 회사 AI가 검수해요. 고칠 점이 있으면 고쳐서 다시 검수받아요."
        case .ship: "구현과 검수를 통과하면 테스트·커밋·PR까지 해요. merge·배포는 승인 카드를 눌러야 해요."
        }
    }
    /// Server harness kind (nil = plain targets/mode send).
    var harness: String? { self == .discuss || self == .build || self == .ship ? rawValue : nil }
}

/// Prompt box. One AI answers by default (model, thinking depth and mode are one tap away under the field);
/// "여러 AI" brings back the chips for collaboration. `/` opens commands, `@` calls an AI or names a file.
struct DevComposer: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    var session: DevSession
    var compactPlaceholder = false
    var openReview: () -> Void = {}
    var incomingFiles: Binding<[OutgoingFile]> = .constant([])
    var incomingDropSkipped: Binding<Int> = .constant(0)
    @State private var text = ""
    @State private var dropNote: String?
    @State private var targets: [String] = []
    @State private var mode: CollabMode = .relay
    @State private var files: [OutgoingFile] = []
    @State private var sending = false
    @State private var sendError: String?
    @State private var multi = false
    /// The model the next messages go to (nil = the session's own).
    @State private var picked: String?
    @State private var fileHits: [String] = []
    @State private var fileQuery: Task<Void, Never>?
    @State private var clipboardImage = false
    /// The 옵션 popover (thinking depth, approvals, collaboration, context).
    @State private var showOptions = false
    /// Popover for automatic multi-model orchestration & cross-review team.
    @State private var showAutoOrch = false
    @State private var togglingAutoOrch = false
    @FocusState private var focused: Bool
    @State private var voice = VoiceInputController()
    @AppStorage(VoiceInputSettings.autoSendKey) private var autoSendVoice = VoiceInputSettings.defaultAutoSend

    var currentModel: String { picked ?? session.model }

    var body: some View {
        VStack(spacing: 6) {
            QueuedMessages(session: session)
            if let sendError {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.red)
                    Text(sendError).font(.caption).foregroundStyle(.primary).lineLimit(2)
                    Spacer(minLength: 4)
                    Button { self.sendError = nil } label: {
                        Image(systemName: "xmark").font(.caption2.weight(.semibold))
                    }
                    .buttonStyle(.plain).foregroundStyle(.secondary)
                }
                .padding(.horizontal, 10).padding(.vertical, 6)
                .background(Color.red.opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
            }
            AttachmentTray(files: $files)
            if let dropNote {
                Label(dropNote, systemImage: "exclamationmark.circle").font(.caption).foregroundStyle(.orange)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 8)
                    .transition(.opacity)
            }
            if session.willCopyDesktop {
                if let url = session.remoteControlURL {
                    // the same conversation, same context and approvals: the first choice; a copy here is the second
                    VStack(alignment: .leading, spacing: 4) {
                        Link(destination: url) {
                            Label("Claude 앱에서 이어하기 · 같은 대화", systemImage: "arrow.up.forward.app").font(.footnote.weight(.semibold))
                        }
                        .buttonStyle(.glassProminent).controlSize(.small)
                        Label("여기서 보내면 사본으로 따로 이어가요. 데스크톱 대화와는 갈라져요.", systemImage: "doc.on.doc")
                            .font(.caption2).foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 8)
                } else {
                    Label(session.source == "antigravity"
                          ? "보내면 앱 전용 새 대화로 이어가요 (앞 내용은 전달돼요). Antigravity 앱에는 안 보여요."
                          : "보내면 앱 전용 사본으로 이어가요. 같은 대화로 이어가려면 Claude 데스크톱에서 이 세션의 Remote Control을 켜 주세요.",
                          systemImage: "doc.on.doc")
                        .font(.caption2).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 8)
                }
            }
            if let q = slashQuery { SlashSuggestions(query: q, commands: slashCommands) { run($0) } }
            if let q = mentionQuery {
                MentionSuggestions(query: q.lowercased(), models: dev.models) { pick($0) }
                if !fileHits.isEmpty { FileSuggestions(files: fileHits) { pickFile($0) } }
            }
            if multi { targetBar.bleed(12) }
            #if os(iOS)
            if clipboardImage && files.isEmpty {
                Button { pasteClipboardImage() } label: { Label("복사한 이미지 붙이기", systemImage: "doc.on.clipboard") }
                    .font(.caption).buttonStyle(.glass).frame(maxWidth: .infinity, alignment: .leading)
            }
            #endif
            VoiceStatusBar(
                voice: voice,
                canUseServerFallback: store.client != nil && store.capabilities.has("dictation"),
                onFallbackStart: { startVoice(holdToTalk: false, forceServerFallback: true) }
            )
            GlassEffectContainer(spacing: 8) {
                HStack(alignment: .bottom, spacing: 8) {
                    AttachMenu(files: $files) { skipped in
                        dropNote = OutgoingFile.skippedMessage(count: skipped)
                    }
                    TextField(placeholder, text: $text, axis: .vertical)
                        .lineLimit(1...10)
                        .font(.body)
                        .focused($focused)
                        .padding(.horizontal, 14).padding(.vertical, 9)
                        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 20))
                        #if os(macOS)
                        .textFieldStyle(.plain)
                        .composerReturnKey(send: submit)
                        .composerClipboardPaste(isFocused: { focused }) { pasted, skipped in
                            if !pasted.isEmpty { files.append(contentsOf: pasted) }
                            if skipped > 0 { dropNote = OutgoingFile.skippedMessage(count: skipped) }
                        }
                        // an image or a file on the clipboard is attached; plain text pastes as usual
                        .onPasteCommand(of: [.fileURL, .png, .tiff, .jpeg]) { providers in attach(providers) }
                        #endif
                    VoiceMicButton(
                        voice: voice,
                        onStart: { startVoice(holdToTalk: $0) },
                        onStop: { voice.stop(autoSendTrigger: $0) }
                    )
                    Button(action: submit) {
                        Group {
                            if sending { ProgressView().controlSize(.small) } else { Image(systemName: "arrow.up").font(.body.weight(.bold)) }
                        }
                        .frame(width: 36, height: 36)
                    }
                    .buttonStyle(.glassProminent).buttonBorderShape(.circle)
                    .disabled((text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && files.isEmpty) || sending || voice.isBusyFinishing)
                    #if os(iOS)
                    // a hardware keyboard's ↩ is a newline on iPhone/iPad, so ⌘↩ sends there; on the Mac ⌘↩ is a newline
                    .keyboardShortcut(.return, modifiers: .command)
                    #endif
                }
            }
            controls.bleed(12)
        }
        .padding(.horizontal, 12).padding(.bottom, 8).padding(.top, 4)
        .dropAttachments(enabled: true, showOverlay: false) { added, skipped in
            if !added.isEmpty { files.append(contentsOf: added) }
            if skipped > 0 { dropNote = OutgoingFile.skippedMessage(count: skipped) }
        }
        .task(id: dropNote) {
            guard dropNote != nil else { return }
            try? await Task.sleep(for: .seconds(4))
            if !Task.isCancelled { dropNote = nil }
        }
        .onChange(of: mentionQuery) { _, q in searchFiles(q) }
        .animation(.snappy, value: voice.state)
        .composerVoice(
            voice,
            text: $text,
            client: { store.client },
            canUseServerFallback: { store.capabilities.has("dictation") },
            onSubmit: submit,
            onFocusAfterDictation: { focused = true }
        )
        .onChange(of: incomingFiles.wrappedValue) { _, batch in
            guard !batch.isEmpty else { return }
            files.append(contentsOf: batch)
            incomingFiles.wrappedValue = []
        }
        .onChange(of: incomingDropSkipped.wrappedValue) { _, skipped in
            guard skipped > 0 else { return }
            dropNote = OutgoingFile.skippedMessage(count: skipped)
            incomingDropSkipped.wrappedValue = 0
        }
        .onAppear {
            restoreDraftFromStore()
            drainPendingInjections()
        }
        .onChange(of: text) { _, next in
            dev.setComposerDraftText(next, for: session.id)
        }
        .onChange(of: files) { _, next in
            dev.setComposerDraftFiles(
                next.map { DevDraftAttachment(data: $0.data, name: $0.name, contentType: $0.contentType) },
                for: session.id
            )
        }
        .onChange(of: selectionDraft) { _, next in
            dev.setComposerDraftSelection(next, for: session.id)
        }
        .onChange(of: dev.pendingInjections[session.id]?.count ?? 0) { _, _ in drainPendingInjections() }
        #if os(iOS)
        .onChange(of: focused) { _, f in if f { clipboardImage = UIPasteboard.general.hasImages } }
        #endif
    }

    private var selectionDraft: DevComposerSelectionDraft {
        DevComposerSelectionDraft(picked: picked, targets: targets, mode: mode.rawValue, multi: multi)
    }

    private func restoreDraftFromStore() {
        if text.isEmpty, let saved = dev.composerDraftText[session.id], !saved.isEmpty {
            text = saved
        }
        if files.isEmpty, let savedFiles = dev.composerDraftFiles[session.id], !savedFiles.isEmpty {
            files = savedFiles.map { f in
                let thumb = f.contentType.hasPrefix("image/") ? PlatformImage(data: f.data) : nil
                return OutgoingFile(data: f.data, name: f.name, contentType: f.contentType, thumbnail: thumb)
            }
        }
        if let sel = dev.composerDraftSelection[session.id] {
            if picked == nil, let p = sel.picked { picked = p }
            if !multi && sel.multi { multi = true }
            if targets.isEmpty && !sel.targets.isEmpty { targets = sel.targets }
            if let restoredMode = CollabMode(rawValue: sel.mode) { mode = restoredMode }
        }
    }

    private func drainPendingInjections() {
        let items = dev.consumeInjections(for: session.id)
        guard !items.isEmpty else { return }
        for item in items {
            if !item.text.isEmpty {
                if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    text = item.text
                } else {
                    text += "\n\n" + item.text
                }
            }
            if let data = item.attachmentData, let name = item.attachmentName, let ct = item.attachmentContentType {
                let thumb = ct.hasPrefix("image/") ? PlatformImage(data: data) : nil
                files.append(OutgoingFile(data: data, name: name, contentType: ct, thumbnail: thumb))
            }
        }
        focused = true
    }

    // MARK: the row under the field

    /// Model chip, then only the settings that differ from the defaults (progressive disclosure), then 옵션.
    var controls: some View {
        HStack(spacing: 6) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    if multi { multiPill } else { modelChip }
                    if session.parentId == nil { autoOrchestratePill }
                    // non-default approval mode only (계획만 · 모두 묻기); 자동 lives in 옵션
                    if (session.approvalMode ?? "auto") != "auto" { modeMenu }
                    // fixed thinking depth only; 자동 lives in 옵션 (effortMenu already hides itself for Antigravity)
                    if !EffortDisplay.isAuto(session.effort) { effortMenu }
                    if let fill = session.contextFill, Self.contextPercent(fill) >= 80 { contextMeter(fill) }
                }
                .padding(.leading, 4)
                .padding(.trailing, 14)
            }
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            .mask(
                HStack(spacing: 0) {
                    Color.black
                    LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing)
                        .frame(width: 14)
                }
            )
            optionsButton
        }
        .padding(.trailing, 4)
        .animation(.snappy, value: multi)
        .animation(.snappy, value: session.approvalMode)
        .animation(.snappy, value: session.effort)
    }

    private var currentVendor: Vendor { dev.model(currentModel)?.vendor ?? Vendor.of(model: currentModel) }

    private func setMulti(_ on: Bool) {
        withAnimation(.snappy) {
            if on { multi = true; targets = [currentModel] } else { multi = false; targets = [] }
        }
    }

    /// One AI: logo + short name; the menu picks the model (or hands the work to several AIs).
    var modelChip: some View {
        Menu {
            // a session can run a model the server no longer offers (an older Codex, a CLI default): show it checked
            if dev.model(currentModel) == nil, !currentModel.isEmpty {
                Button {} label: { Label(plainModelName(currentModel), systemImage: "checkmark") }
            }
            ForEach(dev.models) { m in
                Button { picked = m.id } label: { Label(m.label, systemImage: m.id == currentModel ? "checkmark" : "cpu") }
            }
            Divider()
            Button("여러 AI에게 맡기기", systemImage: "person.3") { setMulti(true) }
        } label: {
            HStack(spacing: 4) {
                AgentLogo(vendor: currentVendor, size: 13)
                Text(dev.model(currentModel)?.chipLabel ?? plainModelName(currentModel))
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: 150, alignment: .leading)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .controlChip()
        }
        .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
        .help(dev.model(currentModel)?.label ?? plainModelName(currentModel))
        .accessibilityLabel("모델: \(dev.model(currentModel)?.chipLabel ?? plainModelName(currentModel))")
    }

    /// Several AIs: a compact pill; tap opens 옵션 (mode and participants), the context menu goes back to one AI.
    var multiPill: some View {
        Button { showOptions = true } label: {
            Label("협업 · \(mode.title) (\(effectiveTargets.count))", systemImage: "person.3.fill")
                .monospacedDigit()
                .lineLimit(1)
                .controlChip(tint: .accentColor)
        }
        .buttonStyle(.plain)
        .contextMenu {
            Button("한 AI로", systemImage: "person") { setMulti(false) }
        }
    }

    /// Root-session toggle + popover for built-in multi-model auto-orchestration & cross-review.
    var autoOrchestratePill: some View {
        let on = session.isAutoOrchestrateEnabled
        return Button { showAutoOrch.toggle() } label: {
            HStack(spacing: 4) {
                Image(systemName: "point.3.connected.trianglepath.dotted")
                Text("자동 협업")
                Text(on ? "ON" : "OFF")
                    .font(.system(size: 9, weight: .bold))
                    .padding(.horizontal, 4)
                    .padding(.vertical, 1)
                    .background(Capsule().fill(on ? Color.indigo.opacity(0.22) : Color.primary.opacity(0.08)))
            }
            .lineLimit(1)
            .controlChip(tint: on ? .indigo : nil)
        }
        .buttonStyle(.plain)
        .help(on ? "자동 멀티모델 협업 켜짐 · 클릭해서 추천 팀 구성 보기" : "자동 멀티모델 협업 꺼짐 · 클릭해서 켜기")
        .popover(isPresented: $showAutoOrch, arrowEdge: .top) {
            autoOrchestratePopover
                .presentationCompactAdaptation(.popover)
        }
    }

    private var effectiveRecommendedTeam: DevOrchestrationTeam? {
        if let team = session.recommendedTeam { return team }
        if let pid = dev.projectId(of: session), let p = dev.project(pid) {
            return DevOrchestrationTeam(
                coordinator: p.roles.coordinator,
                ui: p.roles.ui,
                backend: p.roles.backend,
                review: p.roles.review
            )
        }
        return nil
    }

    private var autoOrchestratePopover: some View {
        let on = session.isAutoOrchestrateEnabled
        let team = effectiveRecommendedTeam
        return VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                Toggle(isOn: Binding(
                    get: { session.isAutoOrchestrateEnabled },
                    set: { next in
                        guard !togglingAutoOrch else { return }
                        togglingAutoOrch = true
                        Task {
                            defer { togglingAutoOrch = false }
                            await dev.setAutoOrchestrate(sessionId: session.id, enabled: next)
                        }
                    }
                )) {
                    HStack(spacing: 6) {
                        Image(systemName: "point.3.connected.trianglepath.dotted")
                            .foregroundStyle(.indigo)
                        Text("자동 멀티모델 협업")
                            .font(.subheadline.weight(.semibold))
                        if togglingAutoOrch {
                            ProgressView().controlSize(.mini)
                        }
                    }
                }
                .toggleStyle(.switch)
                .controlSize(.small)
                .disabled(togglingAutoOrch)
            }

            Text("작업을 자동으로 하위 세션으로 나누고 다른 회사 모델끼리 교차 검수해요")
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)

            if let team {
                Divider().opacity(0.5)
                VStack(alignment: .leading, spacing: 8) {
                    Text("추천 팀 구성")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)

                    if !team.coordinator.isEmpty {
                        teamRoleRow("지휘자", symbol: "star.fill", tint: .orange, models: [team.coordinator])
                    }
                    if !team.ui.isEmpty {
                        teamRoleRow("UI", symbol: "paintbrush.fill", tint: .pink, models: team.ui)
                    }
                    if !team.backend.isEmpty {
                        teamRoleRow("백엔드", symbol: "server.rack", tint: .blue, models: team.backend)
                    }
                    if !team.review.isEmpty {
                        teamRoleRow("교차 검수", symbol: "checkmark.shield.fill", tint: .green, models: team.review)
                    }
                }
                .opacity(on ? 1.0 : 0.55)
            } else if !dev.models.isEmpty {
                Divider().opacity(0.5)
                let vendors = Vendor.activeHeaderVendors(from: dev.models)
                HStack(spacing: 6) {
                    ForEach(vendors, id: \.self) { v in AgentLogo(vendor: v, size: 15) }
                    Text("연결된 \(vendors.count)개 프로바이더 모델로 자동 배정돼요")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .padding(16)
        .frame(width: 310, alignment: .leading)
    }

    private func teamRoleRow(_ title: String, symbol: String, tint: Color, models: [String]) -> some View {
        HStack(alignment: .top, spacing: 8) {
            HStack(spacing: 4) {
                Image(systemName: symbol)
                    .font(.caption2)
                    .foregroundStyle(tint)
                Text(title)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
            }
            .frame(width: 72, alignment: .leading)

            VStack(alignment: .leading, spacing: 4) {
                ForEach(models, id: \.self) { m in
                    HStack(spacing: 5) {
                        AgentLogo(vendor: dev.model(m)?.vendor ?? Vendor.of(model: m), size: 13)
                        Text(dev.model(m)?.chipLabel ?? plainModelName(m))
                            .font(.caption)
                            .lineLimit(1)
                    }
                }
            }
            Spacer(minLength: 0)
        }
    }

    var optionsButton: some View {
        Button { showOptions.toggle() } label: {
            Label("옵션", systemImage: "slider.horizontal.3")
                .controlChip(tint: showOptions ? .accentColor : nil)
        }
        .buttonStyle(.plain)
        .popover(isPresented: $showOptions, arrowEdge: .top) {
            optionsPanel
                .presentationCompactAdaptation(.popover)
        }
    }

    // MARK: 옵션 popover

    var optionsPanel: some View {
        // grows to its content; scrolls only when the window is too short for it
        ViewThatFits(in: .vertical) {
            optionsContent
            ScrollView { optionsContent }
        }
        .frame(width: 320)
    }

    private var optionsContent: some View {
        VStack(alignment: .leading, spacing: 18) {
            if currentVendor != .agy { effortSection }
            approvalSection
            collabSection
            if let fill = session.contextFill { contextSection(fill) }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func optionHeader(_ title: String, systemImage: String) -> some View {
        Label(title, systemImage: systemImage)
            .font(.caption.weight(.semibold))
            .foregroundStyle(.secondary)
    }

    @ViewBuilder
    private func optionButton(_ title: String, systemImage: String, selected: Bool, tint: Color? = nil, action: @escaping () -> Void) -> some View {
        let button = Button(action: action) {
            Label(title, systemImage: systemImage)
                .font(.caption.weight(.semibold))
                .lineLimit(1).minimumScaleFactor(0.8)
                .frame(maxWidth: .infinity)
        }
        .controlSize(.small)
        if selected {
            button.buttonStyle(.glassProminent).tint(tint ?? .accentColor)
        } else {
            button.buttonStyle(.glass)
        }
    }

    private var effortSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            optionHeader("추론 깊이", systemImage: "brain")
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 88), spacing: 6)], spacing: 6) {
                ForEach(Self.efforts, id: \.1) { e in
                    let selected = EffortDisplay.isAuto(e.0) ? EffortDisplay.isAuto(session.effort) : session.effort == e.0
                    optionButton(e.1, systemImage: EffortDisplay.isAuto(e.0) ? "sparkles" : "brain",
                                 selected: selected, tint: EffortDisplay.isAuto(e.0) ? .teal : nil) {
                        Task { await dev.setEffort(session.id, e.0) }
                    }
                }
            }
        }
    }

    private var approvalSection: some View {
        let cur = session.approvalMode ?? "auto"
        let m = Self.modes.first { $0.0 == cur } ?? Self.modes[0]
        return VStack(alignment: .leading, spacing: 8) {
            optionHeader("승인 모드", systemImage: "checkmark.shield")
            HStack(spacing: 6) {
                ForEach(Self.modes, id: \.0) { x in
                    optionButton(x.1, systemImage: x.2, selected: x.0 == m.0,
                                 tint: x.0 == "plan" ? .blue : x.0 == "ask" ? .orange : nil) {
                        Task { await dev.setMode(session.id, x.0) }
                    }
                }
            }
            Text(m.3).font(.caption2).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }

    private var collabSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            Toggle(isOn: Binding(get: { multi }, set: { setMulti($0) })) {
                optionHeader("멀티 AI 협업", systemImage: "person.3")
            }
            .toggleStyle(.switch).controlSize(.small)
            if multi {
                Picker("협업 방식", selection: $mode) {
                    ForEach(CollabMode.allCases) { m in Label(m.title, systemImage: m.symbol).tag(m) }
                }
                .pickerStyle(.menu)
                Text(mode.detail).font(.caption2).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                VStack(alignment: .leading, spacing: 4) {
                    Text("답할 AI").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                    ForEach(chipModels, id: \.self) { m in
                        let order = targets.firstIndex(of: m)
                        Toggle(isOn: Binding(get: { targets.contains(m) }, set: { _ in toggle(m) })) {
                            HStack(spacing: 6) {
                                AgentLogo(vendor: dev.model(m)?.vendor ?? Vendor.of(model: m), size: 14)
                                Text(dev.model(m)?.chipLabel ?? plainModelName(m)).font(.callout).lineLimit(1)
                                if let order, targets.count > 1 {
                                    Text("\(order + 1)").font(.caption2.weight(.bold)).monospacedDigit().foregroundStyle(.white)
                                        .frame(width: 16, height: 16).background(Circle().fill(Color.accentColor))
                                }
                            }
                        }
                        .toggleStyle(.switch).controlSize(.mini)
                    }
                }
            }
        }
        .animation(.snappy, value: multi)
    }

    private func contextSection(_ f: (used: Int, window: Int)) -> some View {
        let pct = Self.contextPercent(f)
        let claude = currentVendor == .claude
        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                optionHeader("대화 맥락", systemImage: "gauge.with.dots.needle.50percent")
                Spacer()
                Text("\(pct)%").font(.caption.weight(.semibold)).monospacedDigit()
                    .foregroundStyle(pct >= 80 ? .orange : .secondary)
            }
            ProgressView(value: Double(pct), total: 100)
                .tint(pct >= 80 ? .orange : .accentColor)
            Text("\(f.used / 1000)k / \(f.window / 1000)k").font(.caption2).monospacedDigit().foregroundStyle(.secondary)
            HStack(spacing: 6) {
                if claude {
                    optionButton("/compact", systemImage: "arrow.down.right.and.arrow.up.left", selected: false) {
                        showOptions = false
                        compact()
                    }
                }
                optionButton("/clear", systemImage: "sparkles", selected: false) {
                    showOptions = false
                    Task { await dev.clearContext(session.id) }
                }
            }
        }
    }

    static func contextPercent(_ f: (used: Int, window: Int)) -> Int {
        guard f.window > 0 else { return 0 }
        return min(100, Int((Double(f.used) / Double(f.window) * 100).rounded()))
    }

    /// Same words as the model tier chart (가볍게 · 보통 · 깊게 …) so 생각 강도 reads alike everywhere.
    static let efforts: [(String?, String)] = EffortDisplay.choices.map { ($0, EffortDisplay.isAuto($0) ? "자동 (알잘딱)" : EffortDisplay.label($0)) }

    static func effortShortLabel(_ effort: String?) -> String { EffortDisplay.label(effort) }

    @ViewBuilder
    var effortMenu: some View {
        let agy = (dev.model(currentModel)?.vendor ?? Vendor.of(model: currentModel)) == .agy
        // Antigravity selects depth via model name (High · Med · Low), so hide the redundant effort chip to save bar space.
        if !agy {
            Menu {
                ForEach(Self.efforts, id: \.1) { e in
                    Button { Task { await dev.setEffort(session.id, e.0) } } label: {
                        Label(e.1, systemImage: session.effort == e.0 ? "checkmark" : (EffortDisplay.isAuto(e.0) ? "sparkles" : "brain"))
                    }
                }
            } label: {
                // auto gets the chart's 알잘딱 look (sparkles, teal) so it never reads as a fixed level
                let auto = EffortDisplay.isAuto(session.effort)
                Label("생각 \(Self.effortShortLabel(session.effort))", systemImage: auto ? "sparkles" : "brain")
                    .controlChip(tint: auto ? .teal : nil)
            }
            .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
        }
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
            ForEach(Self.modes, id: \.0) { x in
                Button { Task { await dev.setMode(session.id, x.0) } } label: {
                    Label("\(x.1) — \(x.3)", systemImage: x.0 == cur ? "checkmark" : x.2)
                }
            }
        } label: {
            Label(m.1, systemImage: m.2).controlChip(tint: cur == "plan" ? .blue : cur == "ask" ? .orange : nil)
        }
        .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
    }

    func contextMeter(_ f: (used: Int, window: Int)) -> some View {
        let pct = Self.contextPercent(f)
        let claude = currentVendor == .claude
        return Menu {
            Text("대화가 \(pct)% 찼어요 (\(f.used / 1000)k / \(f.window / 1000)k)")
            if claude { Button("대화 요약해서 줄이기 (/compact)", systemImage: "arrow.down.right.and.arrow.up.left") { compact() } }
            Button("새 대화로 시작 (/clear)", systemImage: "sparkles") { Task { await dev.clearContext(session.id) } }
        } label: {
            HStack(spacing: 4) {
                Gauge(value: Double(pct), in: 0...100) {}.gaugeStyle(.accessoryCircularCapacity).scaleEffect(0.32).frame(width: 14, height: 14)
                Text("맥락 \(pct)%").monospacedDigit()
            }
            .controlChip(tint: pct >= 80 ? .orange : nil)
        }
        .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
    }

    // MARK: who answers (several AIs)

    var targetBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                Text("답할 AI").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                if effectiveTargets.count > 1 {
                    Menu {
                        ForEach(CollabMode.allCases) { m in
                            Button { mode = m } label: { Label(m.title, systemImage: mode == m ? "checkmark" : m.symbol) }
                        }
                        Section { Text(mode.detail) }
                    } label: {
                        Label(mode.title, systemImage: mode.symbol)
                            .font(.caption2.weight(.semibold))
                    }
                    .menuStyle(.button).buttonStyle(.bordered).controlSize(.mini)
                }
                ForEach(chipModels, id: \.self) { m in
                    let order = effectiveTargets.firstIndex(of: m)
                    Button { toggle(m) } label: {
                        HStack(spacing: 4) {
                            if let order, effectiveTargets.count > 1 {
                                Text("\(order + 1)").font(.caption2.weight(.bold)).foregroundStyle(.white)
                                    .frame(width: 15, height: 15).background(Circle().fill(Color.accentColor))
                            }
                            AgentLogo(vendor: dev.model(m)?.vendor ?? Vendor.of(model: m), size: 13)
                            Text(dev.model(m)?.chipLabel ?? plainModelName(m)).font(.caption2.weight(.semibold))
                        }
                        .padding(.horizontal, 8).padding(.vertical, 5)
                        .background(order != nil ? Color.accentColor.opacity(0.18) : Color.primary.opacity(0.05), in: .capsule)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 4)
        }
    }

    /// Participants first, then the other models (so any AI can be called in).
    var chipModels: [String] {
        let others = dev.models.map(\.id).filter { !session.participants.contains($0) }
        return session.participants + others.prefix(4)
    }

    var placeholder: String {
        if effectiveTargets.count > 1 { return compactPlaceholder ? "\(mode.title) · 지시 입력" : "\(mode.title) · 지시를 적어 주세요" }
        if session.isActivelyBusy() { return compactPlaceholder ? "작업 중 · 대기열 추가" : "작업 중이에요 · 보내면 대기열에 넣어요" }
        if session.isPlanMode { return compactPlaceholder ? "계획 모드 · 지시 입력" : "계획만 세워요 · 무엇을 할지 적어 주세요" }
        return compactPlaceholder ? "지시 입력…" : "지시하기 · / 명령 · @ AI·파일"
    }

    // MARK: @ (AI or file) and / (commands)

    /// The word being typed after "@", if any.
    var mentionQuery: String? {
        guard let last = text.split(omittingEmptySubsequences: false, whereSeparator: { $0 == " " || $0.isNewline }).last, last.hasPrefix("@") else { return nil }
        return String(last.dropFirst())
    }

    func searchFiles(_ q: String?) {
        fileQuery?.cancel()
        guard let q, q.count >= 2 else { fileHits = []; return }
        fileQuery = Task {
            try? await Task.sleep(for: .milliseconds(220))
            guard !Task.isCancelled else { return }
            let hits = await dev.files(session.id, matching: q)
            if !Task.isCancelled { fileHits = Array(hits.prefix(8)) }
        }
    }

    func pick(_ m: DevModel) {
        replaceLastWord(with: "@\(m.vendor.rawValue) ")
        if multi, !targets.contains(m.id) { targets.append(m.id) }
    }

    func pickFile(_ path: String) {
        replaceLastWord(with: "@\(path) ")
        fileHits = []
    }

    /// Replaces the word being typed (after the last space or line break), keeping every line before it.
    func replaceLastWord(with w: String) {
        if let cut = text.lastIndex(where: { $0 == " " || $0.isNewline }) {
            text = String(text[...cut]) + w
        } else {
            text = w
        }
    }

    struct Slash: Identifiable { var id: String { name }; var name: String; var detail: String; var symbol: String; var isRepoPlugin: Bool = false; var argsHint: String? = nil }

    var slashCommands: [Slash] {
        var out: [Slash] = []
        if (dev.model(currentModel)?.vendor ?? Vendor.of(model: currentModel)) == .claude {
            out.append(Slash(name: "/compact", detail: "대화를 요약해 맥락을 줄여요", symbol: "arrow.down.right.and.arrow.up.left"))
        }
        out += [
            Slash(name: "/clear", detail: "새 대화로 시작 (AI가 앞 대화를 잊어요)", symbol: "sparkles"),
            Slash(name: "/plan", detail: "계획만 세우기 모드", symbol: "list.bullet.clipboard"),
            Slash(name: "/auto", detail: "자동 모드", symbol: "bolt.fill"),
            Slash(name: "/ask", detail: "모든 작업 묻기 모드", symbol: "hand.raised.fill"),
            Slash(name: "/review", detail: "다른 AI에게 교차 리뷰 맡기기", symbol: "checkmark.bubble"),
        ]
        let builtInNames = Set(out.map { $0.name.lowercased() })
        for item in RepoSlashCommands.merge(commands: session.plugins?.commands ?? [], excluding: builtInNames) {
            out.append(Slash(name: item.name, detail: item.detail, symbol: "puzzlepiece.extension", isRepoPlugin: true, argsHint: item.argsHint))
        }
        return out
    }

    var slashQuery: String? {
        guard text.hasPrefix("/"), !text.contains(" "), !text.contains("\n") else { return nil }
        return String(text.dropFirst()).lowercased()
    }

    /// Runs a command; true when it was one (nothing is sent as a message then, except /compact and repo plugin commands).
    @discardableResult
    func run(_ c: Slash) -> Bool {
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

    // MARK: attachments

    #if os(macOS)
    func attach(_ providers: [NSItemProvider]) {
        OutgoingFile.loadFromPaste(providers) { f in
            files.append(f)
        }
    }
    #else
    func pasteClipboardImage() {
        if let img = UIPasteboard.general.image, let jpeg = img.jpegData() { files.append(OutgoingFile(data: jpeg, name: "paste.jpg", contentType: "image/jpeg", thumbnail: img)) }
        clipboardImage = false
    }
    #endif

    // MARK: send

    func toggle(_ m: String) {
        if let i = targets.firstIndex(of: m) { targets.remove(at: i) } else { targets.append(m) }
    }

    var effectiveTargets: [String] {
        // Read live session participants so voice auto-send never uses a stale struct snapshot.
        let participants = (dev.session(session.id) ?? session).participants
        let mentioned = Mentions.targets(in: text, models: dev.models, participants: participants)
        // one AI: an @mention names who answers (the model menu only picks the default)
        if !multi { return mentioned.isEmpty ? (picked.map { [$0] } ?? []) : mentioned }
        var out = targets
        for m in mentioned where !out.contains(m) { out.append(m) }
        return out
    }

    /// `/compact` goes to the Claude of this session alone (never a collaboration, never with attachments).
    func compact() {
        let claude = [currentModel, session.model].first { (dev.model($0)?.vendor ?? Vendor.of(model: $0)) == .claude }
            ?? session.participants.first { (dev.model($0)?.vendor ?? Vendor.of(model: $0)) == .claude }
        guard let claude else { return }
        text = ""
        sending = true
        Haptics.tap()
        Task {
            await dev.send(session.id, prompt: "/compact", targets: [claude], mode: "each", images: [], collab: nil)
            sending = false
        }
    }

    func startVoice(holdToTalk: Bool, forceServerFallback: Bool = false) {
        voice.start(
            baseText: text,
            autoSend: autoSendVoice,
            holdToTalk: holdToTalk,
            client: { store.client },
            canUseServerFallback: { store.capabilities.has("dictation") },
            onTextChange: { updated in text = updated },
            onAutoSend: submit,
            forceServerFallback: forceServerFallback
        )
    }

    func submit() {
        guard !sending, !voice.isBusyFinishing else { return }
        // Manual send immediately stops live dictation and sends the visible draft without async post-tap sends.
        if voice.isActive { voice.stopForBackground() }
        let prompt = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if let c = slashCommands.first(where: { $0.name.lowercased() == prompt.lowercased() }) {
            // Repo plugin commands with optional argsHint must send directly on explicit submit instead of looping back into prefill.
            if c.isRepoPlugin {
                if case .send(let cmd) = RepoSlashCommands.resolve(name: c.name, argsHint: c.argsHint, explicitSubmit: true) {
                    send(cmd)
                }
                return
            }
            run(c); return
        }
        guard !prompt.isEmpty || !files.isEmpty else { return }
        send(prompt.isEmpty ? "첨부한 파일을 봐 주세요." : prompt)
    }

    private func restoreFailedSend(savedText: String, prompt: String, pending: [OutgoingFile]) {
        text = FanoutMergePolicy.restoredDraftOnFailure(currentDraft: text, savedDraft: savedText, sentPrompt: prompt)
        // Keep attachments added during the request as well as the failed batch.
        files = pending + files.filter { current in !pending.contains { $0.id == current.id } }
        sendError = dev.error ?? "보내지 못했어요. 다시 시도해 주세요."
        // Avoid duplicating the same error in the top DevSessionView error banner.
        dev.error = nil
    }

    func send(_ prompt: String) {
        let currentSession = dev.session(session.id) ?? session
        let t = effectiveTargets
        let savedText = text
        let pending = files
        sendError = nil
        text = ""; files = []; fileHits = []
        sending = true
        Haptics.tap()
        Task {
            guard let uploaded = await dev.attachAllWithResults(pending.map {
                DevDraftAttachment(data: $0.data, name: $0.name, contentType: $0.contentType)
            }) else {
                restoreFailedSend(savedText: savedText, prompt: prompt, pending: pending)
                sending = false
                return
            }
            var ids: [String] = []
            var optimisticRefs: [DevImageRef] = []
            for (draft, item) in zip(pending, uploaded) {
                let res = item.result
                ids.append(res.id)
                if draft.isImage {
                    ImageLoader.shared.seed(res.url, data: draft.data)
                }
                optimisticRefs.append(DevImageRef(
                    id: res.id,
                    url: res.url,
                    name: res.name ?? draft.name,
                    contentType: res.contentType ?? draft.contentType,
                    size: res.size ?? draft.data.count,
                    kind: draft.isImage ? "image" : "file",
                    localData: draft.data
                ))
            }
            // An AI not in the session yet is invited first, so it shares the transcript.
            for m in t where !currentSession.participants.contains(m) { await dev.invite(currentSession.id, model: m) }
            let several = t.count > 1
            let ok = await dev.send(
                currentSession.id,
                prompt: prompt,
                targets: t,
                mode: several ? (mode.harness == nil ? mode.rawValue : "relay") : "each",
                images: ids,
                collab: several ? mode.harness : nil,
                optimisticImages: optimisticRefs.isEmpty ? nil : optimisticRefs
            )
            if ok {
                OutgoingFile.evictPreviewCache(pending)
            } else {
                // Preserve user input and attachments on network/server failure without discarding anything typed in flight.
                restoreFailedSend(savedText: savedText, prompt: prompt, pending: pending)
            }
            sending = false
        }
    }
}

/// `/` commands while typing.
struct SlashSuggestions: View {
    var query: String
    var commands: [DevComposer.Slash]
    var pick: (DevComposer.Slash) -> Void
    var body: some View {
        let list = commands.filter { query.isEmpty || $0.name.lowercased().dropFirst().hasPrefix(query) }
        if !list.isEmpty {
            let rows = VStack(alignment: .leading, spacing: 2) {
                ForEach(list) { c in
                    Button { pick(c) } label: {
                        HStack(spacing: 8) {
                            Image(systemName: c.symbol).frame(width: 18).foregroundStyle(.secondary)
                            Text(c.name).font(.callout.monospaced().weight(.semibold))
                            Text(c.detail).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                            Spacer()
                        }
                        .padding(.horizontal, 12).padding(.vertical, 7).contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.vertical, 4)

            // Fit tightly when few commands match; cap at 240pt so ViewThatFits actually falls back to ScrollView when >6 commands exist.
            ViewThatFits(in: .vertical) {
                rows
                ScrollView { rows }.frame(height: 240)
            }
            .frame(maxHeight: 240)
            .glassEffect(.regular, in: .rect(cornerRadius: 16))
        }
    }
}

/// Files of the session's folder while typing "@…".
struct FileSuggestions: View {
    var files: [String]
    var pick: (String) -> Void
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(files, id: \.self) { f in
                Button { pick(f) } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "doc.text").foregroundStyle(.secondary).font(.caption)
                        Text((f as NSString).lastPathComponent).font(.caption.weight(.semibold))
                        Text(f).font(.caption2.monospaced()).foregroundStyle(.secondary).lineLimit(1).truncationMode(.head)
                        Spacer()
                    }
                    .padding(.horizontal, 12).padding(.vertical, 6).contentShape(.rect)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.vertical, 4)
        .glassEffect(.regular, in: .rect(cornerRadius: 16))
    }
}

extension View {
    /// The small capsule buttons under the message field.
    func controlChip(tint: Color? = nil) -> some View {
        self.font(.caption2.weight(.semibold))
            .foregroundStyle(tint ?? .primary)
            .fixedSize(horizontal: true, vertical: false)
            .padding(.horizontal, 9).padding(.vertical, 5)
            .background((tint ?? Color.primary).opacity(tint == nil ? 0.06 : 0.14), in: .capsule)
            .contentShape(.capsule)
    }
}

/// Suggestions while typing "@…".
struct MentionSuggestions: View {
    var query: String
    var models: [DevModel]
    var pick: (DevModel) -> Void
    var body: some View {
        let list = models.filter { query.isEmpty || $0.id.lowercased().contains(query) || $0.label.lowercased().contains(query) || $0.vendor.rawValue.contains(query) }
        if !list.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(list.prefix(6)) { m in
                        Button { pick(m) } label: {
                            HStack(spacing: 5) { AgentLogo(vendor: m.vendor, size: 15); Text(m.label).font(.caption.weight(.semibold)) }
                                .padding(.horizontal, 10).padding(.vertical, 6)
                        }
                        .buttonStyle(.plain)
                        .glassEffect(.regular.interactive(), in: .capsule)
                    }
                }
                .padding(.horizontal, 4)
            }
        }
    }
}


/// Pipeline progress pinned on top: 구현 → 검수 → 수정 → 테스트 → PR → 승인 → 배포 (or 토론 · 라운드 N → 결론).
struct CollabStepper: View {
    var collab: DevCollab
    var dev: DevStore
    @Environment(\.openURL) private var openURL

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                ForEach(collab.members, id: \.self) { m in AgentLogo(vendor: dev.model(m)?.vendor ?? Vendor.of(model: m), size: 16) }
                Text(title).font(.footnote.weight(.semibold))
                Spacer()
                if collab.status == "needs_owner" { Pill(text: "확인 필요", symbol: "hand.raised.fill", tint: .orange) }
                if let pr = collab.prUrl, let u = URL(string: pr) {
                    Button { openURL(u) } label: { Label("PR", systemImage: "arrow.triangle.pull") }.buttonStyle(.glass).controlSize(.small)
                }
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 4) {
                    ForEach(Array((collab.steps ?? []).enumerated()), id: \.offset) { i, step in
                        if i > 0 { Image(systemName: "chevron.right").font(.system(size: 9, weight: .bold)).foregroundStyle(.tertiary) }
                        HStack(spacing: 4) {
                            icon(step.status)
                            Text(DevCollab.stageLabel(step.stage)).font(.caption2.weight(.semibold))
                        }
                        .padding(.horizontal, 7).padding(.vertical, 4)
                        .background(bg(step.status), in: .capsule)
                        .help(step.detail ?? "")
                    }
                }
                .padding(.trailing, 14)
            }
            .mask(
                HStack(spacing: 0) {
                    Color.black
                    LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing)
                        .frame(width: 16)
                }
            )
            if collab.status == "needs_owner",
               let reason = collab.steps?.last(where: { $0.status == "failed" })?.detail ?? collab.steps?.last(where: { !($0.detail ?? "").isEmpty })?.detail,
               !reason.isEmpty {
                Text(reason)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 18, style: .continuous).fill(.background.secondary))
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(collab.status == "needs_owner" ? Color.orange.opacity(0.35) : Color.primary.opacity(0.08), lineWidth: 1))
    }

    var title: String {
        switch collab.kind {
        case "discuss": "토론 · 라운드 \(collab.round ?? 1)"
        case "ship": "구현 → 검수 → PR"
        default: "구현 → 검수"
        }
    }

    @ViewBuilder func icon(_ status: String) -> some View {
        switch status {
        case "running": ProgressView().controlSize(.mini)
        case "done": Image(systemName: "checkmark.circle.fill").font(.caption2).foregroundStyle(.green)
        case "failed": Image(systemName: "xmark.circle.fill").font(.caption2).foregroundStyle(.red)
        case "skipped": Image(systemName: "minus.circle").font(.caption2).foregroundStyle(.secondary)
        default: Image(systemName: "circle").font(.caption2).foregroundStyle(.tertiary)
        }
    }
    func bg(_ status: String) -> Color {
        switch status {
        case "running": Color.accentColor.opacity(0.18)
        case "done": Color.green.opacity(0.12)
        case "failed": Color.red.opacity(0.12)
        default: Color.primary.opacity(0.05)
        }
    }
}


/// A live agent asking to run something: 허용 / 이 세션 동안 허용 / 거절. Answered ones fold into one line.
/// One sub-session in its parent's header: which AI, its state, and its own sub-sessions.
struct ChildSessionLine: View {
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    var session: DevSession

    var body: some View {
        Button { router.devSession = session.id } label: {
            HStack(spacing: 6) {
                AgentLogo(vendor: session.vendor, size: 14)
                Text(session.title).lineLimit(1)
                Spacer(minLength: 4)
                if let n = session.unreadMessages, n > 0 { Pill(text: "\(n)", symbol: "envelope.fill", tint: .orange) }
                if let pr = session.pr { PRBadge(pr: pr) }
                let grand = dev.children(of: session.id).count
                if grand > 0 { Text("하위 \(grand)").foregroundStyle(.secondary) }
                Text(state.0).fontWeight(.semibold).foregroundStyle(state.1)
            }
            .font(.caption)
        }
        .buttonStyle(.borderless)
    }

    var state: (String, Color) {
        let p = session.phase()
        return p == .idle ? (session.updatedAt.shortLabel, .secondary) : (p.label, p.color)
    }
}

/// Interactive card for `ask_owner` (`ax agent ask` / MCP `ask_owner`):
/// 2–4 option buttons + free-text reply; collapses to show the chosen answer once settled.
/// Displays the child session's title when a child session's question is shown in a coordinator or list.
struct OwnerAskCard: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    var ask: DevOwnerAsk
    var sessionId: String
    /// Session currently being viewed (nil when rendered in the dev tab's open-ask list).
    var viewingSessionId: String? = nil
    var compact: Bool = false
    /// When true (dev tab list / overview), shows the asking session title and an "열기" button.
    var showOpenSession: Bool = false
    var jumpLabel: String? = nil
    var onJump: (() -> Void)? = nil
    @State private var reply = ""
    @State private var expanded = false

    private var busy: Bool { dev.answeringAskIds.contains(ask.id) }
    private var targetSessionId: String {
        if let sid = ask.sessionId, !sid.isEmpty { return sid }
        return sessionId
    }
    private var isFromChild: Bool {
        if let viewing = viewingSessionId, !targetSessionId.isEmpty, targetSessionId != viewing { return true }
        return ask.isFromChild
    }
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

    var body: some View {
        if ask.isPending {
            pendingCard
        } else {
            settledCard
        }
    }

    private var pendingCard: some View {
        VStack(alignment: .leading, spacing: compact ? 7 : 10) {
            HStack(spacing: 6) {
                Label(
                    showOpenSession ? askerDisplayTitle : (isFromChild ? "하위 세션 질문" : "확인이 필요해요"),
                    systemImage: "questionmark.bubble.fill"
                )
                .font(compact ? .caption.weight(.semibold) : .subheadline.weight(.semibold))
                .foregroundStyle(.teal)
                .lineLimit(1)
                if ask.urgent == true {
                    Pill(text: "긴급", tint: .orange)
                }
                if showOpenSession, let host = ask.host, dev.hosts.count > 1 {
                    HostBadge(hostId: host)
                }
                Spacer(minLength: 4)
                if showOpenSession, !targetSessionId.isEmpty {
                    Button {
                        Haptics.tap()
                        router.openDev(targetSessionId)
                    } label: {
                        HStack(spacing: 3) {
                            Text("열기")
                            Image(systemName: "chevron.right").font(.caption2)
                        }
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.teal)
                    }
                    .buttonStyle(.borderless)
                } else if let jumpLabel, let onJump {
                    Button(jumpLabel, action: onJump)
                        .font(.caption2.weight(.semibold))
                        .buttonStyle(.borderless)
                        .foregroundStyle(.teal)
                }
                if busy { ProgressView().controlSize(.small) }
            }

            if showOpenSession && isFromChild, let parentTitle = parentDisplayTitle {
                HStack(spacing: 4) {
                    Image(systemName: "arrow.turn.down.right").font(.caption2)
                    Text("상위 세션: \(parentTitle)").lineLimit(1)
                    if let at = ask.at {
                        Text("· \(at.shortLabel)")
                    }
                }
                .font(.caption2)
                .foregroundStyle(.secondary)
            } else if !showOpenSession && isFromChild {
                let canOpenChild = viewingSessionId != nil && !targetSessionId.isEmpty && targetSessionId != viewingSessionId
                if canOpenChild {
                    Button {
                        Haptics.tap()
                        router.openDev(targetSessionId)
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "arrow.turn.down.right").font(.caption2)
                            Text(askerDisplayTitle).font(.caption.weight(.semibold)).lineLimit(1)
                            Image(systemName: "chevron.right").font(.caption2.weight(.semibold))
                        }
                        .foregroundStyle(.teal)
                        .padding(.horizontal, 8).padding(.vertical, 3)
                        .background(Capsule().fill(Color.teal.opacity(0.12)))
                    }
                    .buttonStyle(.plain)
                } else {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.turn.down.right").font(.caption2)
                        Text(askerDisplayTitle).font(.caption.weight(.semibold)).lineLimit(1)
                    }
                    .foregroundStyle(.secondary)
                }
            }

            Text(ask.question)
                .font(compact ? .subheadline.weight(.medium) : .callout.weight(.medium))
                .lineLimit(compact ? 3 : nil)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)

            if let opts = ask.options, !opts.isEmpty {
                // Wrap option pills cleanly onto new lines so long Korean choices never clip off-screen on iPhone.
                OwnerAskOptionFlow(spacing: 6) {
                    ForEach(opts, id: \.self) { opt in
                        Button { sendChoice(opt) } label: {
                            Text(opt)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                        }
                        .buttonStyle(.glassProminent).tint(.teal).controlSize(.small)
                    }
                }
                .disabled(busy)
            }

            if ask.allowsFreeText {
                HStack(spacing: 6) {
                    TextField("직접 답변 입력…", text: $reply)
                        .textFieldStyle(.plain)
                        .font(compact ? .caption : .callout)
                        .padding(.horizontal, 10).padding(.vertical, compact ? 5 : 6)
                        .glassEffect(.regular, in: .rect(cornerRadius: 10))
                        .onSubmit { sendFreeText(reply) }
                    Button("보내기") { sendFreeText(reply) }
                        .buttonStyle(.glass).controlSize(.small)
                        .disabled(busy || reply.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                .disabled(busy)
            }
        }
        .padding(compact ? 10 : 12)
        .card(cornerRadius: compact ? 14 : 16, tint: .teal)
    }

    private var settledCard: some View {
        Button {
            withAnimation(.snappy) { expanded.toggle() }
        } label: {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Image(systemName: ask.resolvedAnswer != nil ? "checkmark.circle.fill" : "clock")
                        .font(.caption)
                        .foregroundStyle(ask.resolvedAnswer != nil ? .teal : .secondary)
                    if isFromChild {
                        Text(askerDisplayTitle)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.teal)
                            .lineLimit(1)
                    }
                    Text(ask.question)
                        .font(.caption)
                        .lineLimit(expanded ? nil : 1)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.leading)
                    Spacer(minLength: 4)
                    if let ans = ask.resolvedAnswer {
                        Text(ans)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.teal)
                            .padding(.horizontal, 7).padding(.vertical, 2)
                            .background(Capsule().fill(Color.teal.opacity(0.13)))
                            .lineLimit(1)
                    } else {
                        Text("시간 초과")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    Image(systemName: "chevron.down")
                        .font(.caption2)
                        .foregroundStyle(.tertiary)
                        .rotationEffect(.degrees(expanded ? 180 : 0))
                }
                if expanded {
                    Divider()
                    if let ans = ask.resolvedAnswer {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("내 답변").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                            Text(ans).font(.caption).foregroundStyle(.primary).textSelection(.enabled)
                        }
                    }
                    if let t = ask.answeredAt {
                        Text("답변 시각: \(t.shortLabel)").font(.caption2).foregroundStyle(.tertiary)
                    }
                }
            }
            .padding(.horizontal, 10).padding(.vertical, 8)
            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.teal.opacity(0.06)))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.teal.opacity(0.16), lineWidth: 1))
        }
        .buttonStyle(.plain)
    }

    private func sendChoice(_ option: String) {
        let trimmed = option.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !busy else { return }
        Haptics.tap()
        Task {
            let ok = await dev.answerAsk(targetSessionId.isEmpty ? nil : targetSessionId, askId: ask.id, choice: trimmed, text: nil)
            if ok {
                reply = ""
            } else {
                store.toast = dev.lastAskError ?? "답변을 보내지 못했어요. 다시 시도해 주세요."
            }
        }
    }

    private func sendFreeText(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !busy else { return }
        Haptics.tap()
        Task {
            let ok = await dev.answerAsk(targetSessionId.isEmpty ? nil : targetSessionId, askId: ask.id, choice: nil, text: trimmed)
            if ok {
                reply = ""
            } else {
                store.toast = dev.lastAskError ?? "답변을 보내지 못했어요. 다시 시도해 주세요."
            }
        }
    }
}

/// Wrapping flow layout for OwnerAskCard option buttons so multi-word choices never truncate horizontally.
private struct OwnerAskOptionFlow: Layout {
    var spacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxW = proposal.width ?? .infinity
        var x: CGFloat = 0, y: CGFloat = 0, rowH: CGFloat = 0, usedW: CGFloat = 0
        for s in subviews {
            let sz = s.sizeThatFits(ProposedViewSize(width: maxW, height: nil))
            if x > 0 && x + sz.width > maxW {
                y += rowH + spacing; x = 0; rowH = 0
            }
            x += sz.width + spacing
            rowH = max(rowH, sz.height)
            usedW = max(usedW, min(maxW, x - spacing))
        }
        return CGSize(width: maxW.isFinite ? maxW : usedW, height: y + rowH)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, rowH: CGFloat = 0
        for s in subviews {
            let sz = s.sizeThatFits(ProposedViewSize(width: bounds.width, height: nil))
            if x > bounds.minX && x + sz.width > bounds.maxX {
                y += rowH + spacing; x = bounds.minX; rowH = 0
            }
            s.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(width: min(sz.width, bounds.width), height: sz.height))
            x += sz.width + spacing
            rowH = max(rowH, sz.height)
        }
    }
}

/// An agent asks to hand a piece of work to a new sub-session. Nothing starts until the owner says so; the title
/// and the AI can be changed first.
struct ProposalCard: View {
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    var proposal: DevProposal
    var sessionId: String
    @State private var title = ""
    @State private var model = ""
    @State private var fullBrief = false
    @State private var busy = false

    var body: some View {
        if proposal.isPending { pending } else { done }
    }

    var done: some View {
        HStack(spacing: 6) {
            Image(systemName: "arrow.triangle.branch").font(.caption2).foregroundStyle(.secondary)
            Text(proposal.title).font(.caption).lineLimit(1).foregroundStyle(.secondary)
            Spacer(minLength: 4)
            if proposal.state == "created", let child = proposal.childId {
                Button("만들었어요 · 열기") { router.devSession = child }.font(.caption2.weight(.semibold)).buttonStyle(.borderless)
            } else {
                Text(proposal.state == "declined" ? "만들지 않음" : "답이 없어 만들지 않음").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
            }
        }
    }

    var pending: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("하위 세션을 만들까요?", systemImage: "arrow.triangle.branch").font(.subheadline.weight(.semibold)).foregroundStyle(.tint)
            TextField("제목", text: $title).textFieldStyle(.roundedBorder).font(.callout.weight(.semibold))
            Text(proposal.brief).font(.callout).foregroundStyle(.secondary).lineLimit(fullBrief ? nil : 4).textSelection(.enabled)
            if proposal.brief.count > 200 {
                Button(fullBrief ? "접기" : "전체 보기") { withAnimation(.snappy) { fullBrief.toggle() } }.font(.caption).buttonStyle(.borderless)
            }
            HStack(spacing: 8) {
                Menu {
                    ForEach(dev.models) { m in
                        Button { model = m.id } label: { Label(m.label, systemImage: m.id == model ? "checkmark" : "cpu") }
                    }
                } label: {
                    HStack(spacing: 5) {
                        AgentLogo(vendor: dev.model(model)?.vendor ?? Vendor.of(model: model), size: 14)
                        Text(dev.model(model)?.chipLabel ?? plainModelName(model)).lineLimit(1)
                        Image(systemName: "chevron.down").font(.caption2)
                    }
                    .font(.caption.weight(.semibold)).padding(.horizontal, 9).padding(.vertical, 5)
                    .glassEffect(.regular.interactive(), in: .capsule)
                }
                .menuStyle(.button).buttonStyle(.plain)
                Label(proposal.worktree ? "새 브랜치에서" : "같은 폴더에서", systemImage: proposal.worktree ? "arrow.triangle.branch" : "folder")
                    .font(.caption).foregroundStyle(.secondary)
            }
            HStack(spacing: 8) {
                Button { decide(true) } label: { Text("만들기").frame(minWidth: 56) }.buttonStyle(.glassProminent)
                Button { decide(false) } label: { Text("만들지 않기") }.buttonStyle(.glass)
                if busy { ProgressView().controlSize(.small) }
            }
            .disabled(busy)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassEffect(.regular.tint(.accentColor.opacity(0.12)), in: .rect(cornerRadius: 18))
        .onAppear { if title.isEmpty { title = proposal.title }; if model.isEmpty { model = proposal.model } }
    }

    func decide(_ create: Bool) {
        Haptics.tap()
        busy = true
        Task {
            await dev.answer(sessionId, proposal: proposal, create: create, title: title, model: model)
            busy = false
        }
    }
}

struct PermissionCard: View {
    @Environment(DevStore.self) private var dev
    var permission: DevPermission
    var sessionId: String
    /// Pinned on top: the title and reason cut to a few lines, no detail (it must never push the screen away).
    var compact = false
    @State private var showDetail = false

    var icon: String {
        switch permission.kind {
        case "execute": "terminal"
        case "edit": "pencil"
        case "fetch": "globe"
        case "read": "doc.text.magnifyingglass"
        default: "hand.raised"
        }
    }

    var stateLine: (String, Color) {
        switch permission.state {
        case "allowed": (permission.forSession == true ? "이 세션 동안 허용" : "허용함", .green)
        case "denied": ("거절함", .red)
        case "expired": ("답이 없어 거절됨", .secondary)
        default: ("허락을 기다려요", .orange)
        }
    }

    var body: some View {
        if permission.isPending { pending } else { done }
    }

    var done: some View {
        HStack(spacing: 6) {
            Image(systemName: icon).font(.caption2).foregroundStyle(.secondary)
            Text(permission.title).font(.caption.monospaced()).lineLimit(1).foregroundStyle(.secondary)
            Spacer(minLength: 4)
            Text(stateLine.0).font(.caption2.weight(.semibold)).foregroundStyle(stateLine.1)
        }
    }

    var pending: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("이걸 해도 될까요?", systemImage: "hand.raised.fill").font(.subheadline.weight(.semibold)).foregroundStyle(.orange)
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: icon).foregroundStyle(.secondary)
                Text(permission.title).font(.callout.monospaced()).textSelection(.enabled).lineLimit(compact ? 3 : nil).frame(maxWidth: .infinity, alignment: .leading)
            }
            if let r = permission.reason, !r.isEmpty {
                Label(r, systemImage: "info.circle").font(.caption).foregroundStyle(.secondary).lineLimit(compact ? 2 : nil)
            }
            if !compact, let d = permission.detail, !d.isEmpty, d != permission.title {
                Button(showDetail ? "자세히 접기" : "자세히 보기") { withAnimation(.snappy) { showDetail.toggle() } }.font(.caption).buttonStyle(.borderless)
                if showDetail { Text(d).font(.caption.monospaced()).foregroundStyle(.secondary).textSelection(.enabled).lineLimit(30) }
            }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { buttons }
                VStack(alignment: .leading, spacing: 8) { buttons }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Color.orange.opacity(0.10)))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Color.orange.opacity(0.35)))
    }

    @ViewBuilder var buttons: some View {
        Button { answer("allow") } label: { Text("허용").frame(minWidth: 52) }.buttonStyle(.borderedProminent).tint(.orange)
        Button { answer("allow_session") } label: { Text("이 세션 동안 허용") }.buttonStyle(.bordered)
        Button(role: .destructive) { answer("deny") } label: { Text("거절") }.buttonStyle(.bordered)
    }

    func answer(_ decision: String) {
        Haptics.tap()
        Task { await dev.answer(sessionId, permission: permission, decision: decision) }
    }
}

/// What auto mode decided without asking (allowed or refused): one folded summary line, each decision inside.
struct AutoAllowedLines: View {
    var permissions: [DevPermission]
    @State private var showAll = false

    var body: some View {
        let denied = permissions.filter { $0.state == "denied" }.count
        let allowed = permissions.filter { $0.state == "allowed" }.count
        VStack(alignment: .leading, spacing: 4) {
            Button { withAnimation(.snappy) { showAll.toggle() } } label: {
                HStack(spacing: 5) {
                    Image(systemName: showAll ? "chevron.up" : (denied > 0 ? "xmark.shield" : "checkmark.shield"))
                    Text(Self.summary(allowed: allowed, denied: denied, other: permissions.count - allowed - denied))
                }
                .font(.caption2.weight(.semibold)).foregroundStyle(denied > 0 ? AnyShapeStyle(Color.orange) : AnyShapeStyle(.secondary))
            }
            .buttonStyle(.plain)
            .accessibilityHint(showAll ? "접기" : "자세히 보기")
            if showAll {
                ForEach(permissions) { p in
                    HStack(spacing: 0) {
                        Image(systemName: p.state == "denied" ? "xmark.shield" : "checkmark.shield").font(.caption2).padding(.trailing, 5)
                        Text(p.state == "denied" ? "자동 거절 · " : p.state == "allowed" ? "자동 허용 · " : "만료 · ").font(.caption2)
                        Text(p.title).font(.caption2.monospaced()).truncationMode(.middle)
                    }
                    .foregroundStyle(p.state == "denied" ? AnyShapeStyle(Color.orange.opacity(0.8)) : AnyShapeStyle(.tertiary))
                    .lineLimit(1)
                    .help(p.reason ?? p.detail ?? p.title)
                }
            }
        }
    }

    /// "자동 허용 4건 · 거절 1건"
    static func summary(allowed: Int, denied: Int, other: Int) -> String {
        var parts: [String] = []
        if allowed > 0 { parts.append("자동 허용 \(allowed)건") }
        if denied > 0 { parts.append(parts.isEmpty ? "자동 거절 \(denied)건" : "거절 \(denied)건") }
        if other > 0 { parts.append("만료 \(other)건") }
        return parts.joined(separator: " · ")
    }
}

/// Messages sent while the agent works: they wait on the server and run in order after the current turn.
/// Tap one for 바로 실행 / 수정 / 삭제.
struct QueuedMessages: View {
    @Environment(DevStore.self) private var dev
    var session: DevSession
    @State private var picked: DevQueuedMessage?
    @State private var editing: DevQueuedMessage?

    var body: some View {
        let queue = session.queue ?? []
        if !queue.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                Label("대기 중 \(queue.count)개 · 지금 작업이 끝나면 차례로 보내요", systemImage: "tray.full")
                    .font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                    .padding(.horizontal, 6)
                ForEach(Array(queue.enumerated()), id: \.element.id) { i, item in
                    Button { if !item.isLocal { picked = item } } label: {
                        HStack(alignment: .top, spacing: 8) {
                            Text("\(i + 1)").font(.caption2.weight(.bold).monospacedDigit()).foregroundStyle(.secondary)
                                .frame(width: 16, height: 16).background(Circle().fill(Color.primary.opacity(0.08)))
                            Text(item.text).font(.footnote).lineLimit(2).multilineTextAlignment(.leading)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            if let n = item.images?.count, n > 0 { Label("\(n)", systemImage: "paperclip").font(.caption2).foregroundStyle(.secondary) }
                            if item.isLocal { ProgressView().controlSize(.mini) } else { Image(systemName: "ellipsis").font(.caption).foregroundStyle(.secondary) }
                        }
                        .padding(.horizontal, 12).padding(.vertical, 8)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 14))
                }
            }
            .confirmationDialog("대기 중인 메시지", isPresented: Binding(get: { picked != nil }, set: { if !$0 { picked = nil } }),
                                titleVisibility: .visible, presenting: picked) { item in
                Button("바로 실행") { run(item, "now") }
                Button("수정") { editing = item }
                Button("삭제", role: .destructive) { run(item, "delete") }
                Button("취소", role: .cancel) {}
            } message: { item in
                Text(item.text.count > 120 ? String(item.text.prefix(120)) + "…" : item.text)
            }
            .sheet(item: $editing) { item in
                QueuedMessageEditor(item: item) { text in run(item, "edit", text: text) }
            }
        }
    }

    func run(_ item: DevQueuedMessage, _ op: String, text: String? = nil) {
        Haptics.tap()
        Task { await dev.queue(session.id, item: item, op: op, text: text) }
    }
}

/// Edits a queued message before it runs.
/// Mac (owner 2026-12-09: "수정 화면이 되게 이상하더라"): the iOS Form split into a "메시지" label and a narrow field, the title
/// never showed and the buttons sank into a bottom bar. The Mac gets its own sheet that looks like the composer.
struct QueuedMessageEditor: View {
    @Environment(\.dismiss) private var dismiss
    var item: DevQueuedMessage
    var save: (String) -> Void
    @State private var text = ""
    @FocusState private var focused: Bool

    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    private func commit() { guard !trimmed.isEmpty else { return }; save(trimmed); dismiss() }

    var body: some View {
        #if os(macOS)
        VStack(alignment: .leading, spacing: 14) {
            Text("대기 메시지 수정").font(.headline)
            TextField("보낼 내용", text: $text, axis: .vertical)
                .lineLimit(4...16)
                .font(.body)
                .textFieldStyle(.plain)
                .focused($focused)
                .composerReturnKey(send: commit)
                .padding(.horizontal, 14).padding(.vertical, 10)
                .glassEffect(.regular, in: .rect(cornerRadius: 16))
            Text("지금 작업이 끝나면 이 내용으로 보내요. ↩ 저장 · ⌘↩ 줄바꿈")
                .font(.caption).foregroundStyle(.secondary)
            HStack {
                Spacer()
                Button("취소") { dismiss() }.keyboardShortcut(.cancelAction)
                Button("저장", action: commit).buttonStyle(.glassProminent).disabled(trimmed.isEmpty)
            }
        }
        .padding(20)
        .frame(minWidth: 460, idealWidth: 520, minHeight: 240)
        .onAppear { text = item.text; focused = true }
        #else
        NavigationStack {
            Form {
                Section {
                    TextField("메시지", text: $text, axis: .vertical).lineLimit(3...14).focused($focused)
                } footer: {
                    Text("지금 작업이 끝나면 이 내용으로 보내요.")
                }
            }
            .navigationTitle("대기 메시지 수정")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("취소") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("저장", action: commit).disabled(trimmed.isEmpty) }
            }
        }
        .presentationDetents([.medium, .large])
        .onAppear { text = item.text; focused = true }
        #endif
    }
}

/// A pipeline / system note: the first paragraph as a sentence (links tappable), anything after it (a test log, a
/// command's output) folded under "출력 보기" with the pass / fail summary lines pulled out.
struct SystemNoteView: View {
    let text: String
    @State private var open = false

    var body: some View {
        let parts = text.components(separatedBy: "\n\n")
        let head = parts.first ?? text
        let rest = parts.dropFirst().joined(separator: "\n\n").trimmingCharacters(in: .whitespacesAndNewlines)
        VStack(alignment: .leading, spacing: 6) {
            Text(Self.rich(head)).font(.caption).foregroundStyle(.secondary).tint(.accentColor)
            if !rest.isEmpty {
                let summary = Self.summary(rest)
                if !summary.isEmpty {
                    Text(summary).font(.caption2.monospaced()).foregroundStyle(.secondary)
                }
                DisclosureGroup(isExpanded: $open) {
                    ScrollView(.horizontal, showsIndicators: false) {
                        Text(rest).font(.caption2.monospaced()).foregroundStyle(.secondary).textSelection(.enabled)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                } label: {
                    Text("출력 보기").font(.caption2.weight(.semibold))
                }
                .tint(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 4)
    }

    /// Markdown (`code`, **bold**) and bare https links made tappable.
    static func rich(_ s: String) -> AttributedString {
        var out = (try? AttributedString(markdown: s, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(s)
        // Links found after Markdown is read, so `**` and a sentence's last period stay out of the address;
        // existing links and `code` spans are left alone.
        let plain = String(out.characters)
        guard let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue) else { return out }
        for m in detector.matches(in: plain, range: NSRange(plain.startIndex..., in: plain)) {
            guard let url = m.url, url.scheme?.hasPrefix("http") == true,
                  let r = Range(m.range, in: plain),
                  let lo = AttributedString.Index(r.lowerBound, within: out),
                  let hi = AttributedString.Index(r.upperBound, within: out) else { continue }
            let span = lo..<hi
            if out[span].runs.contains(where: { $0.link != nil || $0.inlinePresentationIntent?.contains(.code) == true }) { continue }
            out[span].link = url
        }
        return out
    }

    /// "Test Files 45 passed | 5 skipped (50)" style lines from vitest / jest / swift / pytest output.
    static func summary(_ s: String) -> String {
        s.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { $0.range(of: #"^(Test Files|Tests|Test Suites|Executed|=+ .*(passed|failed))"#, options: .regularExpression) != nil }
            .prefix(3).joined(separator: "\n")
    }
}

/// `codex:gpt-6.1-terra` → `Codex · GPT-6.1-Terra`, `opencode:opencode-go/…` → `OpenCode Go · …`,
/// for a model the server's model list does not carry.
func plainModelName(_ id: String) -> String { ModelDisplayName.plain(id) }

/// A session whose conversation could not be read, with a retry.
private struct OpenFailedView: View {
    let why: String
    let retry: () -> Void
    var body: some View {
        ContentUnavailableView {
            Label("세션을 열 수 없어요", systemImage: "exclamationmark.bubble")
        } description: { Text(why) } actions: {
            Button("다시 시도", action: retry).buttonStyle(.glass)
        }
        .padding(.top, 60)
    }
}

/// The session opened a web page for the owner (login, captcha, a result to look at): open it in the browser.
struct DevBrowserLiveBanner: View {
    @Environment(\.openURL) private var openURL
    let live: LiveView

    private var pageURL: URL? {
        live.url.flatMap { DiffURLSafety.safeWebURL($0) }
    }

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "safari").foregroundStyle(.blue)
            VStack(alignment: .leading, spacing: 1) {
                Text(live.why).font(.caption.weight(.semibold))
                if let host = live.url.flatMap({ URL(string: $0)?.host() }) {
                    Text(host).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            Spacer(minLength: 0)
            if let pageURL {
                Button { openURL(pageURL) } label: { Label("브라우저에서 열기", systemImage: "safari") }
                    .buttonStyle(.borderedProminent).controlSize(.small)
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.blue.opacity(0.10)))
    }
}

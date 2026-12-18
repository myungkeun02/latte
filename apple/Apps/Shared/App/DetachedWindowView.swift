import SwiftUI
import StudioCore

/// A standalone secondary window for iPad (Stage Manager / Split View / External Display) and Mac:
/// opens the Latte Control Tower, a dev session, or a section independently from the main window.
struct DetachedWindowView: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(\.openWindow) private var openWindow
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.scenePhase) private var scenePhase
    #if os(macOS)
    @Environment(\.controlActiveState) private var controlActiveState
    #endif
    @Binding var target: DetachedWindowTarget
    @State private var activeTarget: DetachedWindowTarget
    @State private var router = Router()
    @State private var sceneId = UUID()
    #if !os(macOS)
    @State private var showUsageLocal = false
    #endif
    @State private var windowActions = AXWindowActions()
    @State private var inspectorWidth: CGFloat = 360
    @State private var windowWidth: CGFloat = 900
    @State private var pendingQuickOpen: QuickOpenItem.Destination?
    @State private var pairLink: PairLink?

    init(target: Binding<DetachedWindowTarget>) {
        self._target = target
        _activeTarget = State(initialValue: Self.normalized(target.wrappedValue))
    }

    init(target: DetachedWindowTarget) {
        self._target = .constant(target)
        _activeTarget = State(initialValue: Self.normalized(target))
    }

    /// Older windows may restore a removed section key (`terminal`, `approvals`, `more` …): map it onto the four sections.
    private static func normalized(_ t: DetachedWindowTarget) -> DetachedWindowTarget {
        guard case .section(let raw) = t else { return t }
        guard let s = AppSection(sectionKey: raw) else { return .room("") }
        return s == .latte ? .room("") : .section(s.rawValue)
    }

    private var acceptsUsageSheetInThisScene: Bool {
        if let target = router.usageTargetSceneId { return target == sceneId }
        #if os(macOS)
        return UsageMacWindowHelper.isKeyOrSoleMainWindow(controlActiveState)
        #else
        return scenePhase == .active
        #endif
    }

    private func consumeUsageSheetIfEligible() {
        guard router.showUsage, acceptsUsageSheetInThisScene else { return }
        router.showUsage = false
        router.usageTargetSceneId = nil
        #if os(macOS)
        openWindow(id: "usage")
        #else
        showUsageLocal = true
        #endif
    }

    var body: some View {
        Group {
            if store.config == nil {
                PairView(initial: nil)
            } else if activeTarget == .section(AppSection.dev.rawValue) {
                // DevRoot already manages its own NavigationStack(s); never nest inside another NavigationStack.
                DevRoot()
                    .navigationTitle(activeTarget.fallbackTitle)
                    .safeAreaInset(edge: .top, spacing: 0) {
                        HStack {
                            Button { openInMain() } label: {
                                Label("메인 창에서 열기", systemImage: "macwindow").font(.caption.weight(.semibold))
                            }
                            .buttonStyle(.glass)
                            .controlSize(.small)
                            Spacer()
                        }
                        .padding(.horizontal, 12).padding(.vertical, 6)
                    }
            } else {
                NavigationStack {
                    content
                        .toolbar {
                            #if os(iOS)
                            ToolbarItem(placement: .topBarLeading) {
                                Button { openInMain() } label: {
                                    HStack(spacing: 4) {
                                        Image(systemName: "arrow.up.backward.square")
                                        Text("메인 창")
                                            .font(.subheadline.weight(.semibold))
                                    }
                                    .fixedSize()
                                }
                                .accessibilityLabel("메인 창에서 열기")
                                .help("메인 창에서 이 화면 열기")
                            }
                            #else
                            ToolbarItem(placement: .navigation) {
                                Button { openInMain() } label: {
                                    Label("메인 창에서 열기", systemImage: "arrow.up.backward.square")
                                        .labelStyle(.iconOnly)
                                }
                                .accessibilityLabel("메인 창에서 열기")
                                .help("메인 창에서 이 화면 열기")
                            }
                            #endif
                        }
                        #if os(macOS)
                        .toolbarBackgroundVisibility(.visible, for: .windowToolbar)
                        #endif
                }
            }
        }
        .environment(router)
        .environment(\.isDetachedWindow, true)
        .environment(\.supportsMultiWindow, DeviceIdiom.supportsMultiWindow)
        .environment(\.desktopInspectorWidth, inspectorWidth)
        .environment(\.desktopDetailWidth, windowWidth)
        .fileViewerPresenter()
        .environment(\.usageSceneId, sceneId)
        // Defense-in-depth: forward any deep link or Handoff delivered to a detached scene into the main window.
        .onOpenURL { url in
            if let link = PairLink(string: url.absoluteString), url.host == "pair" || url.path.contains("pair") {
                pairLink = link
                router.showPairing = true
                return
            }
            if let mainRouter = mainWindowRouter {
                if let link = mainRouter.handle(url, store: store) {
                    pairLink = link
                    router.showPairing = true
                } else {
                    activateMainWindow()
                }
            } else {
                #if os(iOS)
                PendingRoute.set(url.absoluteString)
                #endif
                activateMainWindow()
            }
        }
        .onContinueUserActivity(Router.roomActivity) { activity in
            if let room = activity.userInfo?["room"] as? String {
                openTargetInMain(.room(room))
            }
        }
        .onContinueUserActivity(Router.devActivity) { activity in
            if let id = activity.userInfo?["session"] as? String {
                openTargetInMain(.devSession(id))
            }
        }
        .onGeometryChange(for: CGFloat.self) { proxy in
            proxy.size.width.rounded()
        } action: { _, w in
            if w > 0, windowWidth != w {
                windowWidth = w
                updateDetachedActionCapabilities()
            }
            let ideal = w <= 0 ? 360 : DesktopLayoutMetrics.inspectorIdealWidth(containerWidth: w)
            if inspectorWidth != ideal { inspectorWidth = ideal }
        }
        .sheet(isPresented: Binding(get: { router.showPairing }, set: { router.showPairing = $0 })) {
            PairView(initial: pairLink)
                .environment(router)
        }
        #if !os(macOS)
        .sheet(
            isPresented: $showUsageLocal,
            onDismiss: {
                router.openUsageSheetIds.remove(sceneId)
                router.usageAnchor = nil
                router.usageOverlays.consumePendingOverlayAfterDismiss(dismissed: .usage)
            }
        ) {
            NavigationStack { UsageScreen(isSheet: true, initialAnchor: router.usageAnchor) }
                .environment(router)
                .environment(\.usageSceneId, sceneId)
                .presentationSizing(.page)
        }
        .onChange(of: showUsageLocal) { _, open in
            if open { router.openUsageSheetIds.insert(sceneId) }
        }
        .onChange(of: router.dismissUsageNonce) { _, _ in
            if showUsageLocal { showUsageLocal = false }
        }
        #endif
        .onChange(of: router.showUsage) { _, requested in
            if requested { consumeUsageSheetIfEligible() }
        }
        .onChange(of: router.usageRequestNonce) { _, _ in consumeUsageSheetIfEligible() }
        .onChange(of: scenePhase) { _, _ in consumeUsageSheetIfEligible() }
        #if os(macOS)
        .onChange(of: controlActiveState) { _, _ in consumeUsageSheetIfEligible() }
        #endif
        .onDisappear {
            if router.usageTargetSceneId == sceneId { router.usageTargetSceneId = nil }
            if router.openUsageSheetIds.remove(sceneId) != nil {
                router.usageOverlays.consumePendingOverlayAfterDismiss(dismissed: .usage)
            }
        }
        .sheet(
            isPresented: Binding(get: { router.showQuickOpen }, set: { router.showQuickOpen = $0 }),
            onDismiss: {
                if let dest = pendingQuickOpen {
                    pendingQuickOpen = nil
                    applyQuickOpen(dest)
                }
            }
        ) {
            QuickOpenSheet(
                canToggleSidebar: false,
                canToggleInspector: windowActions.canToggleInspector,
                canRefresh: windowActions.canRefresh,
                onOpenNewWindow: { newTarget in openWindow(id: "detached", value: newTarget) },
                onNavigate: { dest in
                    pendingQuickOpen = dest
                    return true
                }
            )
            .environment(router)
        }
        .onAppear {
            syncRouterFromActiveTarget()
            wireDetachedWindowActions()
            consumeUsageSheetIfEligible()
        }
        .onChange(of: target) { _, next in
            let n = Self.normalized(next)
            if activeTarget != n { activeTarget = n }
        }
        .onChange(of: activeTarget) { _, next in
            if target != next { target = next }
            syncRouterFromActiveTarget()
            wireDetachedWindowActions()
        }
        .onChange(of: sizeClass) { _, _ in updateDetachedActionCapabilities() }
        .focusedSceneValue(\.axWindowActions, windowActions)
        .onChange(of: router.devSession) { _, _ in syncActiveTargetFromRouter(); updateDetachedActionCapabilities() }
        .onChange(of: router.room) { _, _ in syncActiveTargetFromRouter(); updateDetachedActionCapabilities() }
        .onChange(of: router.section) { _, _ in syncActiveTargetFromRouter(); updateDetachedActionCapabilities() }
        .task {
            await store.start()
            if store.config != nil && dev.sessions.isEmpty {
                await dev.reload()
            }
        }
    }

    private func windowTarget(for section: AppSection) -> DetachedWindowTarget {
        section == .latte ? .room("") : .section(section.rawValue)
    }

    private func wireDetachedWindowActions() {
        windowActions.openQuickOpen = { router.showQuickOpen = true }
        // Keep ⌘1…4 and ⇧⌘L scoped to this detached window (consistent with ⌘K) instead of hijacking the main window.
        windowActions.selectSection = { s in activeTarget = windowTarget(for: s) }
        windowActions.openLatte = {
            activeTarget = .room("")
            router.pendingFocusComposer = true
        }
        windowActions.newPrimaryItem = { handleNewPrimary() }
        windowActions.newDevSession = { handleNewDevSession() }
        windowActions.triggerSearch = { router.searchTrigger += 1 }
        windowActions.triggerRefresh = { router.refreshTrigger += 1 }
        windowActions.toggleSidebar = {}
        windowActions.toggleInspector = { router.inspectorToggleTrigger += 1 }
        windowActions.toggleVoiceInput = { router.voiceInputTrigger += 1 }
        windowActions.applyDevLayout = { preset in
            router.devLayoutRequest = preset
            router.devLayoutNonce += 1
        }
        windowActions.newWindow = DeviceIdiom.supportsMultiWindow ? {
            openWindow(id: "detached", value: DetachedWindowTarget.room(""))
        } : nil
        windowActions.openInNewWindow = DeviceIdiom.supportsMultiWindow ? {
            openWindow(id: "detached", value: router.currentDetachedTarget)
        } : nil
        updateDetachedActionCapabilities()
    }

    private var isCompact: Bool {
        !DeviceIdiom.isMac && sizeClass == .compact
    }

    private func updateDetachedActionCapabilities() {
        let compact = isCompact
        let wide = DesktopLayoutMetrics.useInspectorPanel(isCompactWidth: compact, width: windowWidth, isMac: DeviceIdiom.isMac)
        switch activeTarget {
        case .room:
            windowActions.updateCapabilities(
                section: .latte, isCompact: compact, hasDevSession: false,
                canToggleSidebar: false, supportsSplitWorkspace: false
            )
        case .devSession:
            windowActions.updateCapabilities(
                section: .dev, isCompact: compact, hasDevSession: true, isSingleDevSession: true,
                canToggleSidebar: false, supportsSplitWorkspace: wide
            )
        case .section(let raw):
            windowActions.updateCapabilities(
                section: AppSection(sectionKey: raw) ?? .latte,
                isCompact: compact,
                hasDevSession: router.devSession != nil,
                canToggleSidebar: false,
                supportsSplitWorkspace: wide
            )
        }
    }

    private func handleNewPrimary() {
        if case .room = activeTarget {
            router.pendingFocusComposer = true
        } else {
            handleNewDevSession()
        }
    }

    private func handleNewDevSession() {
        if activeTarget == .section(AppSection.dev.rawValue) {
            router.pendingNewDevSession = true
        } else {
            openNewDevSessionInMain()
        }
    }

    private func applyQuickOpen(_ dest: QuickOpenItem.Destination) {
        switch dest {
        case .room(let id):
            activeTarget = .room(id)
        case .devSession(let id):
            activeTarget = .devSession(id)
        case .section(let key):
            activeTarget = windowTarget(for: AppSection(sectionKey: key) ?? .latte)
        case .action(let kind):
            switch kind {
            case .newDevSession:
                handleNewDevSession()
            case .openLatte:
                activeTarget = .room("")
                router.pendingFocusComposer = true
            case .openApprovals:
                activeTarget = .section(AppSection.inbox.rawValue)
            case .refresh:
                router.refreshTrigger += 1
            case .toggleSidebar:
                break
            case .toggleInspector:
                router.inspectorToggleTrigger += 1
            case .openCurrentInNewWindow:
                openWindow(id: "detached", value: router.currentDetachedTarget)
            }
        }
    }

    @ViewBuilder private var content: some View {
        switch activeTarget {
        case .room(let id):
            RoomView(roomId: id).id(id)
        case .devSession(let id):
            DevSessionView(sessionId: id).id(id)
        case .section(let raw):
            switch AppSection(sectionKey: raw) ?? .latte {
            case .latte: RoomView(roomId: "")
            case .dev: DevRoot()
            case .inbox: InboxView()
            case .fleet: FleetView()
            }
        }
    }

    private var mainWindowRouter: Router? {
        #if os(iOS)
        AppDelegate.router
        #else
        MacDelegate.router
        #endif
    }

    private func openInMain() {
        // Carry the currently selected Dev session over when the detached window is showing `.section("dev")`.
        openTargetInMain(router.currentDetachedTarget)
    }

    private func openNewDevSessionInMain() {
        if let mainRouter = mainWindowRouter {
            mainRouter.openNewDevSession()
        } else {
            #if os(iOS)
            PendingRoute.set("axstudio://dev/")
            #endif
        }
        activateMainWindow()
    }

    private func syncActiveTargetFromRouter() {
        if router.section == .latte {
            let next = DetachedWindowTarget.room(router.room ?? "")
            if activeTarget != next { activeTarget = next }
            return
        }
        let next = DesktopRouteParser.syncDetachedTarget(
            current: activeTarget,
            sectionKey: router.section.rawValue,
            showTerminal: false,
            room: router.room,
            devSession: router.devSession
        )
        if activeTarget != next {
            activeTarget = next
        }
    }

    private func syncRouterFromActiveTarget() {
        switch activeTarget {
        case .room(let id):
            router.open(room: id)
        case .devSession(let id):
            router.open(dev: id)
        case .section(let raw):
            if raw == AppSection.dev.rawValue { router.devSession = nil }
            router.open(sectionKey: raw)
        }
    }

    private func activateMainWindow() {
        #if os(iOS)
        AppDelegate.activateMainWindow(fallbackOpenWindow: openWindow)
        #else
        openWindow(id: "main")
        #endif
    }

    private func openTargetInMain(_ next: DetachedWindowTarget) {
        if let mainRouter = mainWindowRouter {
            switch next {
            case .room(let id): mainRouter.open(room: id)
            case .devSession(let id): mainRouter.open(dev: id)
            case .section(let raw): mainRouter.open(sectionKey: raw)
            }
        } else {
            #if os(iOS)
            PendingRoute.set(next.deepLinkURL)
            #endif
        }
        activateMainWindow()
    }
}

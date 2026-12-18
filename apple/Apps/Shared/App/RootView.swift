import SwiftUI
import StudioCore

/// iPhone: four-tab Liquid Glass bar with a live accessory. iPad / Mac: sidebar split view.
struct RootView: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.scenePhase) private var scenePhase
    #if os(macOS)
    @Environment(\.openWindow) private var openWindow
    @Environment(\.controlActiveState) private var controlActiveState
    #endif
    @State private var sceneId = UUID()
    #if !os(macOS)
    @State private var showUsageLocal = false
    #endif
    @State private var pairLink: PairLink?
    #if DEBUG
    @State private var debugPreview: FileViewerPresentation? = RootView.initialDebugPreview
    private let debugDark: Bool = ProcessInfo.processInfo.arguments.contains("--preview-dark")
    #endif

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

    private func handleURL(_ url: URL) {
        if let link = router.handle(url, store: store) {
            pairLink = link
            if store.config != nil { router.showPairing = true }
        }
        let host = url.host?.lowercased()
        if host == "usage-roster", router.showUsageRoster || router.usageOverlays.pendingOverlay != nil {
            router.usageTargetSceneId = sceneId
        }
    }

    var body: some View {
        Group {
            #if DEBUG
            if let debugPreview {
                NavigationStack {
                    FileViewer(presentation: debugPreview, isModal: false)
                        .id(debugPreview.id)
                }
            } else {
                mainContent
            }
            #else
            mainContent
            #endif
        }
        #if DEBUG
        .preferredColorScheme(debugDark ? .dark : nil)
        #endif
        .fileViewerPresenter()
        .environment(\.usageSceneId, sceneId)
        .onOpenURL { handleURL($0) }
        .onContinueUserActivity(Router.roomActivity) { router.handoff($0) }
        .onContinueUserActivity(Router.devActivity) { router.handoff($0) }
        .sheet(isPresented: Binding(get: { router.showPairing }, set: { router.showPairing = $0 })) {
            PairView(initial: pairLink)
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
                .environment(\.usageSceneId, sceneId)
                .onOpenURL { handleURL($0) }
        }
        .onChange(of: showUsageLocal) { _, open in
            // Removal happens in `onDismiss` and `onDisappear` after dismissal animation finishes.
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
        .onAppear { consumeUsageSheetIfEligible() }
        .onDisappear {
            if router.usageTargetSceneId == sceneId { router.usageTargetSceneId = nil }
            if router.openUsageSheetIds.remove(sceneId) != nil {
                router.usageOverlays.consumePendingOverlayAfterDismiss(dismissed: .usage)
            }
        }
        .overlay(alignment: .top) {
            if store.status?.stopped == true {
                Label("서버가 비상 정지 상태예요. 데몬을 다시 켜면 에이전트가 이어서 작업해요.", systemImage: "exclamationmark.octagon.fill")
                    .font(.footnote.weight(.semibold)).foregroundStyle(.white).lineLimit(2)
                    .padding(.horizontal, 14).padding(.vertical, 8)
                    .frame(maxWidth: .infinity)
                    .background(.red)
            }
        }
        .overlay(alignment: .bottom) {
            if let t = store.toast {
                Text(t).font(.footnote.weight(.semibold)).multilineTextAlignment(.center)
                    .padding(.horizontal, 16).padding(.vertical, 10)
                    .glassEffect(.regular, in: .capsule)
                    .padding(.bottom, 96).padding(.horizontal, 24)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                    .task(id: t) {
                        try? await Task.sleep(for: .seconds(3))
                        withAnimation { if store.toast == t { store.toast = nil } }
                    }
            }
        }
        .animation(.snappy, value: store.toast)
        .task {
            #if DEBUG
            if let raw = Router.debugArgValue("-ax.debugServer"), let url = URL(string: raw) {
                store.seedDebugState(client: APIClient(config: ServerConfig(baseURL: url, token: "debug", deviceId: "debug-device", deviceName: "Debug")))
                return
            }
            #endif
            await store.start()
        }
        .task(id: store.config?.token) {
            let tokenChanged = dev.resetUsageChipsStateIfTokenChanged(store.config?.token)
            if store.config != nil {
                await dev.reload()
                async let a: () = dev.loadAttention()
                async let o: () = dev.loadOpenAsks()
                async let u: () = dev.loadSessionUsage()
                async let c: () = dev.loadUsageChips(force: tokenChanged)
                _ = await (a, o, u, c)
            }
        }
    }

    @ViewBuilder
    private var mainContent: some View {
        if store.config == nil {
            PairView(initial: pairLink)
        } else {
            #if os(macOS)
            SplitRoot()
            #else
            if DesktopLayoutMetrics.shellMode(isMac: false, isCompactWidth: sizeClass == .compact) == .splitSidebar {
                SplitRoot()
            } else {
                TabRoot()
            }
            #endif
        }
    }

    #if DEBUG
    /// Debug-only launch argument (`--preview-file <path>`, `--preview-gallery <p1> <p2> …`, `--preview-dark`) for QA/screenshots.
    private static var initialDebugPreview: FileViewerPresentation? {
        let args = ProcessInfo.processInfo.arguments
        if let idx = args.firstIndex(of: "--preview-file"), idx + 1 < args.count {
            let url = URL(fileURLWithPath: args[idx + 1])
            return .single(.localFile(url: url))
        }
        if let idx = args.firstIndex(of: "--preview-gallery"), idx + 1 < args.count {
            let paths = args[(idx + 1)...].prefix { !$0.hasPrefix("--") }
            let items = paths.map { FileDescriptor.localFile(url: URL(fileURLWithPath: $0)) }
            return items.isEmpty ? nil : .gallery(items, startAt: 0)
        }
        return nil
    }
    #endif
}

/// The screen for one section, shared by the iPhone tabs, the Mac / iPad split view and detached windows.
struct SectionContent: View {
    @Environment(Router.self) private var router
    var section: AppSection

    var body: some View {
        switch section {
        case .latte:
            NavigationStack { RoomView(roomId: router.room ?? "") }
                .id("room-\(router.room ?? "")")
        case .dev:
            // DevRoot manages its own NavigationStack(s); never nest it inside another one.
            DevRoot()
        case .inbox:
            NavigationStack { InboxView() }
        case .fleet:
            NavigationStack { FleetView() }
        }
    }
}

#if os(iOS)
/// iPhone: four tabs (라떼 · 개발 · 확인 필요 · 플릿) on a floating Liquid Glass bar.
struct TabRoot: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.verticalSizeClass) private var vSizeClass
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.usageSceneId) private var usageSceneId
    @State private var loaded: Set<AppSection> = [.dev]
    @State private var keyboardUp = false
    @State private var showQuickOpenLocal = false
    @State private var pendingQuickOpen: QuickOpenItem.Destination?
    @State private var windowActions = AXWindowActions()
    @State private var otherModalId = UUID()
    @State private var showRosterLocal = false
    @State private var rosterModalId = UUID()
    @State private var rosterFocusedFamilyLocal: UsageProviderFamily? = nil

    private var hasActiveModalSheet: Bool { showQuickOpenLocal || showRosterLocal }

    private func consumeCompactRosterIfEligible() {
        guard router.showUsageRoster else { return }
        if let target = router.usageTargetSceneId, target != usageSceneId { return }
        if router.usageTargetSceneId == nil && scenePhase != .active { return }
        router.showUsageRoster = false
        router.usageTargetSceneId = nil
        rosterFocusedFamilyLocal = router.usageRosterFocusedFamily
        showRosterLocal = true
    }

    var body: some View {
        // VStack (not `.safeAreaInset`) so the NavigationStack inline header sits cleanly below the usage bar.
        VStack(spacing: 0) {
            if showUsageBar {
                iOSCompactUsageBar()
                    .transition(.move(edge: .top).combined(with: .opacity))
            }
            ZStack {
                ForEach(AppSection.tabs) { t in
                    if loaded.contains(t) {
                        content(t)
                            .environment(\.isActiveTab, router.section == t && !hasActiveModalSheet)
                            .opacity(router.section == t ? 1 : 0)
                            .allowsHitTesting(router.section == t)
                            .accessibilityHidden(router.section != t)
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .animation(.snappy, value: showUsageBar)
        .environment(\.tabBarInset, showBar ? barHeight : 0)
        .overlay(alignment: .bottom) {
            Group {
                if showBar {
                    VStack(spacing: 8) {
                        if showAccessory {
                            LiveAccessory()
                                .frame(height: 44)
                                .glassEffect(.regular.interactive(), in: .capsule)
                                .padding(.horizontal, 14)
                        }
                        GlassTabBar(selection: Binding(get: { router.section }, set: { select($0) }))
                    }
                    .padding(.bottom, 2)
                    .ignoresSafeArea(.keyboard)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .animation(.snappy, value: showBar)
        }
        .onAppear {
            loaded.insert(router.section)
            if router.showQuickOpen { showQuickOpenLocal = true }
            wireTabWindowActions()
        }
        .onChange(of: router.section) { _, s in
            loaded.insert(s)
            wireTabWindowActions()
        }
        .onChange(of: router.sheetDismissToken) { _, _ in
            if showQuickOpenLocal { showQuickOpenLocal = false }
        }
        .onChange(of: router.showQuickOpen) { _, on in
            if on {
                if showRosterLocal { showRosterLocal = false }
                showQuickOpenLocal = true
            } else if showQuickOpenLocal {
                showQuickOpenLocal = false
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in keyboardUp = true }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in keyboardUp = false }
        .sheet(isPresented: $showQuickOpenLocal, onDismiss: {
            router.openOtherModalIds.remove(otherModalId)
            if router.showQuickOpen { router.showQuickOpen = false }
            if let dest = pendingQuickOpen {
                pendingQuickOpen = nil
                QuickOpenSheet.apply(dest, router: router)
            }
            router.usageOverlays.consumePendingOverlayAfterDismiss(dismissed: .otherModal)
        }) {
            QuickOpenSheet(canToggleSidebar: false, canToggleInspector: windowActions.canToggleInspector, canRefresh: windowActions.canRefresh) { dest in
                pendingQuickOpen = dest
                return true
            }
        }
        .onChange(of: showQuickOpenLocal) { _, open in
            if open { router.openOtherModalIds.insert(otherModalId) }
            wireTabWindowActions()
        }
        .onChange(of: router.dismissOtherModalsNonce) { _, _ in
            if showQuickOpenLocal { showQuickOpenLocal = false }
        }
        .modifier(TabUsageRosterModifier(
            showRosterLocal: $showRosterLocal,
            rosterFocusedFamilyLocal: $rosterFocusedFamilyLocal,
            rosterModalId: rosterModalId,
            otherModalId: otherModalId,
            consumeIfEligible: consumeCompactRosterIfEligible
        ))
        .onChange(of: router.devSession) { _, _ in wireTabWindowActions() }
        .focusedSceneValue(\.axWindowActions, windowActions)
    }

    private struct TabUsageRosterModifier: ViewModifier {
        @Environment(Router.self) private var router
        @Environment(\.scenePhase) private var scenePhase
        @Environment(\.usageSceneId) private var usageSceneId
        @Binding var showRosterLocal: Bool
        @Binding var rosterFocusedFamilyLocal: UsageProviderFamily?
        var rosterModalId: UUID
        var otherModalId: UUID
        var consumeIfEligible: () -> Void

        func body(content: Content) -> some View {
            content
                .background {
                    Color.clear
                        .sheet(
                            isPresented: $showRosterLocal,
                            onDismiss: {
                                router.openCompactRosterSheetIds.remove(rosterModalId)
                                rosterFocusedFamilyLocal = nil
                                router.usageRosterFocusedFamily = nil
                                router.usageOverlays.consumePendingOverlayAfterDismiss(dismissed: .usageRoster)
                            }
                        ) {
                            UsageGlobalRosterSheet(
                                focusedFamily: rosterFocusedFamilyLocal,
                                onOpenDetails: {
                                    // Route through UsageOverlayRouteState so a competing deep link during dismissal cancels handoff.
                                    router.openUsageScreen(inScene: usageSceneId)
                                },
                                onDismiss: { showRosterLocal = false }
                            )
                        }
                }
                .onChange(of: showRosterLocal) { _, open in
                    // Removal happens in `onDismiss` and `onDisappear` after UIKit finishes the dismissal animation.
                    if open { router.openCompactRosterSheetIds.insert(rosterModalId) }
                }
                .onChange(of: router.showUsageRoster) { _, requested in
                    if requested { consumeIfEligible() }
                }
                .onChange(of: router.rosterRequestNonce) { _, _ in consumeIfEligible() }
                .onChange(of: scenePhase) { _, _ in consumeIfEligible() }
                .onChange(of: router.dismissRosterNonce) { _, _ in
                    if showRosterLocal { showRosterLocal = false }
                }
                .onAppear { consumeIfEligible() }
                .onDisappear {
                    if router.usageTargetSceneId == usageSceneId { router.usageTargetSceneId = nil }
                    if router.openOtherModalIds.remove(otherModalId) != nil {
                        router.usageOverlays.consumePendingOverlayAfterDismiss(dismissed: .otherModal)
                    }
                    if router.openCompactRosterSheetIds.remove(rosterModalId) != nil {
                        router.usageOverlays.consumePendingOverlayAfterDismiss(dismissed: .usageRoster)
                    }
                }
        }
    }

    private func wireTabWindowActions() {
        windowActions.openQuickOpen = { router.showQuickOpen = true }
        windowActions.selectSection = { s in
            if s == .latte { router.open(room: "") } else { router.open(section: s) }
        }
        windowActions.openLatte = { router.open(room: ""); router.pendingFocusComposer = true }
        windowActions.newPrimaryItem = { router.triggerNewPrimary() }
        windowActions.newDevSession = { router.openNewDevSession() }
        windowActions.triggerSearch = { router.searchTrigger += 1 }
        windowActions.triggerRefresh = { router.refreshTrigger += 1 }
        windowActions.toggleSidebar = {}
        windowActions.toggleInspector = { router.inspectorToggleTrigger += 1 }
        windowActions.toggleVoiceInput = { router.voiceInputTrigger += 1 }
        windowActions.applyDevLayout = { router.requestDevLayout($0) }
        windowActions.newWindow = nil
        windowActions.openInNewWindow = nil
        windowActions.updateCapabilities(
            section: router.section,
            isCompact: true,
            hasDevSession: router.devSession != nil,
            canToggleSidebar: false,
            supportsSplitWorkspace: false
        )
    }

    var showAccessory: Bool { !dev.running.isEmpty || dev.effectiveAttention.counts.urgent > 0 || !store.connection.isLive }
    var barHeight: CGFloat { showAccessory ? 116 : 64 }

    /// Live usage bar on the 개발 tab (always) and elsewhere when real telemetry or a host warning exists;
    /// hidden on 플릿 (it shows the full dashboard), inside pushed sessions, while typing, and in landscape.
    var showUsageBar: Bool {
        guard showBar, vSizeClass != .compact, router.section != .fleet else { return false }
        if router.section == .dev { return true }
        let bar = dev.usageStatusBar()
        let hasDailyAccounts = !(dev.dailyUsageSnapshot?.byAccount.isEmpty ?? true)
        let hasHostIssue = dev.hosts.contains { !$0.online || $0.isDegraded }
        return !bar.items.isEmpty || bar.todayTokens > 0 || hasDailyAccounts || hasHostIssue
    }

    /// The bar steps aside while typing and inside a pushed dev session (full-height conversation).
    var showBar: Bool {
        if keyboardUp { return false }
        if router.fullHeightScreens > 0 { return false }
        if router.section == .dev && router.devSession != nil { return false }
        return true
    }

    func select(_ t: AppSection) {
        Haptics.tap()
        if t == router.section {
            // Tapping the current tab goes back to its top.
            if t == .dev { router.devSession = nil }
            if t == .latte { router.room = nil }
        }
        loaded.insert(t)
        router.section = t
    }

    @ViewBuilder func content(_ t: AppSection) -> some View {
        switch t {
        case .latte: SectionContent(section: .latte)
        case .dev: SectionContent(section: .dev)
        case .inbox, .fleet: SectionContent(section: t).tabBarMargins()
        }
    }
}

struct GlassTabBar: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Binding var selection: AppSection
    @Namespace private var ns

    var body: some View {
        GlassEffectContainer(spacing: 0) {
            HStack(spacing: 0) {
                ForEach(AppSection.tabs) { t in
                    Button { selection = t } label: {
                        VStack(spacing: 3) {
                            Image(systemName: t.symbol).font(.system(size: 19, weight: .semibold))
                                .overlay(alignment: .topTrailing) {
                                    let n = badge(t)
                                    if n > 0 {
                                        Text(n > 99 ? "99+" : "\(n)").font(.system(size: 10, weight: .bold)).monospacedDigit()
                                            .foregroundStyle(.white).padding(.horizontal, 4).frame(minWidth: 16, minHeight: 16)
                                            .background(Capsule().fill(t == .dev ? Color.green : Color.red)).offset(x: 12, y: -8)
                                    }
                                }
                            Text(t.tabTitle).font(.system(size: 10, weight: .semibold))
                        }
                        .foregroundStyle(selection == t ? Color.accentColor : Color.primary)
                        .frame(maxWidth: .infinity).padding(.vertical, 7)
                        .background {
                            if selection == t { Capsule().fill(Color.primary.opacity(0.08)).matchedGeometryEffect(id: "sel", in: ns) }
                        }
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(t.title)
                    .accessibilityValue(badge(t) > 0 ? "\(badge(t))건" : "")
                }
            }
            .padding(4)
            .glassEffect(.regular.interactive(), in: .capsule)
        }
        .padding(.horizontal, 12)
        .animation(.snappy, value: selection)
    }

    func badge(_ t: AppSection) -> Int {
        switch t {
        case .latte: store.unread("")
        case .dev: dev.running.count
        case .inbox: dev.attentionCount + store.approvalCount
        case .fleet: dev.hosts.filter { !$0.online }.count
        }
    }
}

/// What's live right now, docked above the tab bar: an item needing you, running agents, or the connection state.
struct LiveAccessory: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router

    var body: some View {
        if let urgent = dev.effectiveAttention.items.first(where: \.urgent) {
            Button { router.openInbox() } label: {
                HStack(spacing: 10) {
                    Image(systemName: urgent.kind.symbol).foregroundStyle(.orange).font(.subheadline.weight(.semibold))
                    VStack(alignment: .leading, spacing: 0) {
                        Text("확인 필요 · \(urgent.title)").font(.subheadline.weight(.semibold)).lineLimit(1)
                        Text(urgent.detail).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                    }
                    Spacer()
                    let total = dev.attentionCount
                    if total > 1 { Pill(text: "\(total)", tint: .orange) }
                }
                .padding(.horizontal, 14)
            }
            .buttonStyle(.plain)
        } else if let s = dev.running.first {
            Button { router.openDev(s.id) } label: {
                HStack(spacing: 10) {
                    AgentLogo(vendor: s.vendor, size: 18)
                    VStack(alignment: .leading, spacing: 0) {
                        Text(s.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                        Text(dev.running.count > 1 ? "에이전트 \(dev.running.count)개 작업 중" : (s.lastLine.isEmpty ? "작업 중" : s.displayLine))
                            .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                    }
                    Spacer()
                    ProgressView().controlSize(.small)
                }
                .padding(.horizontal, 14)
            }
            .buttonStyle(.plain)
        } else {
            Button { router.openFleet(.connection) } label: {
                Label(store.connection.label, systemImage: "wifi.exclamationmark").font(.footnote).foregroundStyle(.orange)
            }
            .buttonStyle(.plain)
        }
    }
}
#endif

extension EnvironmentValues {
    /// Height of the floating iPhone tab bar that screens must keep clear at the bottom (0 elsewhere).
    @Entry var tabBarInset: CGFloat = 0
    /// False while this screen sits in a hidden iPhone tab (kept alive, not shown): polling pauses.
    @Entry var isActiveTab = true
    /// macOS-only: opens the in-window iPhone pairing sheet. Nil on iOS/iPadOS (callers fall back to `router.showPairing`).
    @Entry var openMacPairingSheet: (() -> Void)? = nil
    /// True inside `SplitRoot` (Mac & regular iPad), where `AppSidebar` already renders the full Dev session list.
    @Entry var isDesktopSplitShell = false
}

private struct TabBarMargins: ViewModifier {
    @Environment(\.tabBarInset) private var inset
    func body(content: Content) -> some View {
        content.contentMargins(.bottom, inset > 0 ? inset + 12 : 0, for: .scrollContent).contentMargins(.bottom, inset, for: .scrollIndicators)
    }
}

private struct ReservesTabBar: ViewModifier {
    @Environment(\.tabBarInset) private var inset
    func body(content: Content) -> some View {
        // Applied inside the NavigationStack: an inset outside it does not reach the screen's own bottom insets.
        content.safeAreaInset(edge: .bottom, spacing: 0) { Color.clear.frame(height: inset) }
    }
}

extension View {
    /// Keeps the floating tab bar from covering this screen's bottom (composer, last rows).
    func reservesTabBar() -> some View { modifier(ReservesTabBar()) }
    /// For a whole tab's NavigationStack: every scroll view in it — the root and every screen pushed later — ends
    /// above the floating tab bar (content margins travel through the environment; a safe-area inset does not).
    func tabBarMargins() -> some View { modifier(TabBarMargins()) }
}

struct RoomRef: Identifiable, Hashable { var id: String }

/// Sidebar + one detail screen for iPad and Mac.
struct SplitRoot: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.openWindow) private var openWindow
    @Environment(\.supportsMultiWindow) private var supportsMultiWindow
    @State private var columns: NavigationSplitViewVisibility = Self.launchColumns
    @State private var containerWidth: CGFloat = 1200
    @State private var sidebarWidth: CGFloat = 256
    @State private var inspectorWidth: CGFloat = 360
    @State private var lastPreferSidebar: Bool?
    @State private var pendingQuickOpen: QuickOpenItem.Destination?
    @State private var windowActions = AXWindowActions()

    /// Debug builds only: `-ax.sidebar hidden` starts with the sidebar tucked away (full-width detail screenshots).
    static var launchColumns: NavigationSplitViewVisibility {
        #if DEBUG
        UserDefaults.standard.string(forKey: "ax.sidebar") == "hidden" ? .detailOnly : .all
        #else
        .all
        #endif
    }

    private var detailWidth: CGFloat {
        columns == .detailOnly ? containerWidth : max(0, containerWidth - sidebarWidth)
    }

    var body: some View {
        VStack(spacing: 0) {
            NavigationSplitView(columnVisibility: $columns) {
                AppSidebar()
                    .navigationSplitViewColumnWidth(min: 224, ideal: 268, max: 340)
                    .onGeometryChange(for: CGFloat.self) { proxy in
                        proxy.size.width.rounded()
                    } action: { _, w in
                        if w >= 180 && w <= 420 && sidebarWidth != w { sidebarWidth = w }
                    }
            } detail: {
                SectionContent(section: router.section)
                    #if os(macOS)
                    .toolbarBackgroundVisibility(.visible, for: .windowToolbar)
                    #endif
                    .environment(\.isDesktopSplitShell, true)
                    .environment(\.desktopInspectorWidth, inspectorWidth)
                    .environment(\.desktopDetailWidth, detailWidth)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            MacWindowStatusBar()
        }
        .navigationSplitViewStyle(.balanced)
        .onGeometryChange(for: Bool.self) { proxy in
            proxy.size.width <= 0 ? true : DesktopLayoutMetrics.preferPersistentSidebar(containerWidth: proxy.size.width, isMac: DeviceIdiom.isMac)
        } action: { _, prefer in
            if lastPreferSidebar == nil && Self.launchColumns == .detailOnly {
                lastPreferSidebar = prefer
                return
            }
            let isFirst = lastPreferSidebar == nil
            if lastPreferSidebar != prefer {
                lastPreferSidebar = prefer
                columns = prefer ? .all : .detailOnly
                if isFirst && !prefer {
                    // iPadOS UISplitViewController can ignore a synchronous .detailOnly set during its first layout pass.
                    Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(60))
                        if lastPreferSidebar == false { columns = .detailOnly }
                    }
                }
            }
        }
        .onGeometryChange(for: CGFloat.self) { proxy in
            proxy.size.width.rounded()
        } action: { _, w in
            if w > 0, containerWidth != w { containerWidth = w }
            let ideal = w <= 0 ? 360 : DesktopLayoutMetrics.inspectorIdealWidth(containerWidth: w)
            if inspectorWidth != ideal { inspectorWidth = ideal }
        }
        .onChange(of: router.sidebarToggleTrigger) { _, _ in
            withAnimation(.snappy) {
                columns = columns == .detailOnly ? .all : .detailOnly
            }
        }
        .sheet(
            isPresented: Binding(get: { router.showQuickOpen }, set: { router.showQuickOpen = $0 }),
            onDismiss: {
                if let dest = pendingQuickOpen {
                    pendingQuickOpen = nil
                    QuickOpenSheet.apply(dest, router: router) { target in
                        openWindow(id: "detached", value: target)
                    }
                }
            }
        ) {
            QuickOpenSheet(
                canToggleInspector: windowActions.canToggleInspector,
                canRefresh: windowActions.canRefresh,
                onOpenNewWindow: { target in openWindow(id: "detached", value: target) },
                onNavigate: { dest in
                    pendingQuickOpen = dest
                    return true
                }
            )
        }
        .onAppear { wireSplitWindowActions() }
        .onChange(of: router.section) { _, _ in updateSplitActionCapabilities() }
        .onChange(of: router.devSession) { _, _ in updateSplitActionCapabilities() }
        .onChange(of: containerWidth) { _, _ in updateSplitActionCapabilities() }
        .onChange(of: sidebarWidth) { _, _ in updateSplitActionCapabilities() }
        .onChange(of: columns) { _, _ in updateSplitActionCapabilities() }
        .focusedSceneValue(\.axWindowActions, windowActions)
    }

    private func wireSplitWindowActions() {
        windowActions.openQuickOpen = { router.showQuickOpen = true }
        windowActions.selectSection = { s in
            if s == .latte { router.open(room: "") } else { router.open(section: s) }
        }
        windowActions.openLatte = {
            router.open(room: "")
            router.pendingFocusComposer = true
        }
        windowActions.newPrimaryItem = { router.triggerNewPrimary() }
        windowActions.newDevSession = { router.openNewDevSession() }
        windowActions.triggerSearch = { router.searchTrigger += 1 }
        windowActions.triggerRefresh = { router.refreshTrigger += 1 }
        windowActions.toggleSidebar = { router.sidebarToggleTrigger += 1 }
        windowActions.toggleInspector = { router.inspectorToggleTrigger += 1 }
        windowActions.toggleVoiceInput = { router.voiceInputTrigger += 1 }
        windowActions.applyDevLayout = { router.requestDevLayout($0) }
        windowActions.newWindow = supportsMultiWindow ? {
            openWindow(id: "detached", value: DetachedWindowTarget.room(""))
        } : nil
        windowActions.openInNewWindow = supportsMultiWindow ? {
            openWindow(id: "detached", value: router.currentDetachedTarget)
        } : nil
        updateSplitActionCapabilities()
    }

    private func updateSplitActionCapabilities() {
        windowActions.updateCapabilities(
            section: router.section,
            isCompact: false,
            hasDevSession: router.devSession != nil,
            canToggleSidebar: true,
            supportsSplitWorkspace: DesktopLayoutMetrics.useInspectorPanel(isCompactWidth: false, width: detailWidth, isMac: DeviceIdiom.isMac)
        )
    }

    /// Maps the sidebar to the router so deep links, Handoff and notifications land in the right place.
    var selection: Binding<AppSection?> {
        Binding(
            get: { router.section },
            set: { s in
                guard let s, s != router.section else { return }
                if s == .latte { router.open(room: "") } else { router.open(section: s) }
            }
        )
    }
}

private struct TopSearchableModifier: ViewModifier {
    @Environment(Router.self) private var router: Router?
    @Environment(\.isActiveTab) private var isActiveTab
    @Binding var text: String
    var prompt: String?
    var active: Bool = true
    @State private var isPresented = false
    @State private var isVisible = false

    func body(content: Content) -> some View {
        #if os(iOS)
        content
            .searchable(text: $text, isPresented: $isPresented, placement: .navigationBarDrawer(displayMode: .always), prompt: prompt.map { Text($0) })
            .onAppear { isVisible = true }
            .onDisappear { isVisible = false }
            .onChange(of: router?.searchTrigger ?? 0) { _, _ in
                guard isActiveTab, isVisible, active else { return }
                isPresented = true
            }
        #else
        content
            .searchable(text: $text, isPresented: $isPresented, prompt: prompt.map { Text($0) })
            .onAppear { isVisible = true }
            .onDisappear { isVisible = false }
            .onChange(of: router?.searchTrigger ?? 0) { _, _ in
                guard isActiveTab, isVisible, active else { return }
                isPresented = true
            }
        #endif
    }
}

extension View {
    /// Search under the title on iPhone: iOS 26 puts a pushed screen's search field at the bottom, where the floating tab bar covers it.
    /// Also responds to ⌘F (`router.searchTrigger`) on Mac and iPad when the view is topmost and active.
    func topSearchable(text: Binding<String>, prompt: String? = nil, active: Bool = true) -> some View {
        modifier(TopSearchableModifier(text: text, prompt: prompt, active: active))
    }
}

import SwiftUI
import StudioCore
#if os(iOS)
import UIKit
#else
import AppKit
#endif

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
    @Environment(DaemonManager.self) private var daemon: DaemonManager?
    #endif
    @State private var sceneId = UUID()
    #if !os(macOS)
    @State private var showUsageLocal = false
    #endif
    @State private var pairLink: PairLink?
    @State private var restartingDaemon = false
    @State private var calmMachine = CalmConnectionStateMachine()
    @State private var calmDisplay: CalmConnectionStateMachine.DisplayState = .hidden
    @State private var calmTimerTask: Task<Void, Never>?
    @State private var reconnectingNow = false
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
        if url.host?.lowercased() == "usage-roster", router.showUsageRoster || router.usageOverlays.pendingOverlay != nil {
            router.usageTargetSceneId = sceneId
        }
    }

    private var toastBottomPadding: CGFloat {
        #if os(macOS)
        return 38
        #else
        return sizeClass == .compact ? 96 : 28
        #endif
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
        .environment(\.calmConnectionDisplay, calmDisplay)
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
            if open { router.openUsageSheetIds.insert(sceneId) }
        }
        .onChange(of: router.dismissUsageNonce) { _, _ in
            if showUsageLocal { showUsageLocal = false }
        }
        #endif
        .onChange(of: router.showUsage) { _, requested in if requested { consumeUsageSheetIfEligible() } }
        .onChange(of: router.usageRequestNonce) { _, _ in consumeUsageSheetIfEligible() }
        .onChange(of: scenePhase) { _, phase in
            consumeUsageSheetIfEligible()
            syncCalmForeground(phase == .active)
        }
        .onChange(of: store.connection) { _, _ in syncCalmConnection() }
        #if os(macOS)
        .onChange(of: controlActiveState) { _, _ in consumeUsageSheetIfEligible() }
        #endif
        .onAppear {
            consumeUsageSheetIfEligible()
            syncCalmForeground(scenePhase == .active)
            syncCalmConnection()
        }
        .onDisappear {
            calmTimerTask?.cancel()
            calmTimerTask = nil
            if router.usageTargetSceneId == sceneId { router.usageTargetSceneId = nil }
            if router.openUsageSheetIds.remove(sceneId) != nil {
                router.usageOverlays.consumePendingOverlayAfterDismiss(dismissed: .usage)
            }
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            if store.status?.stopped == true {
                emergencyStopBanner
            } else if showTopCalmBanner {
                calmConnectionBanner
                    .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .animation(.snappy(duration: 0.22), value: calmDisplay)
        .overlay(alignment: .bottom) {
            if let t = store.toast {
                Button {
                    withAnimation(.snappy) { store.toast = nil }
                } label: {
                    Text(t)
                        .font(.footnote.weight(.semibold))
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 9)
                        .studioGlassFloating(cornerRadius: 999, interactive: true)
                }
                .buttonStyle(.plain)
                .padding(.bottom, toastBottomPadding)
                .padding(.horizontal, 24)
                .accessibilityLabel(t)
                .accessibilityHint("탭하여 닫기")
                .transition(.move(edge: .bottom).combined(with: .opacity))
                .task(id: t) {
                    announceToast(t)
                    try? await Task.sleep(for: .seconds(3.2))
                    withAnimation(.snappy) { if store.toast == t { store.toast = nil } }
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

    private var showTopCalmBanner: Bool {
        guard store.config != nil, store.status?.stopped != true, calmDisplay.isVisible else { return false }
        #if os(iOS)
        let isCompactTabs = DesktopLayoutMetrics.shellMode(isMac: false, isCompactWidth: sizeClass == .compact) == .compactTabs
        if isCompactTabs && router.devSession == nil { return false }
        #endif
        return true
    }

    private func syncCalmConnection() {
        let now = Date.now
        calmDisplay = calmMachine.update(.from(store.connection), at: now)
        scheduleCalmTimer(after: now)
    }

    private func syncCalmForeground(_ active: Bool) {
        let now = Date.now
        calmDisplay = calmMachine.setForeground(active, at: now)
        scheduleCalmTimer(after: now)
    }

    private func scheduleCalmTimer(after now: Date) {
        calmTimerTask?.cancel()
        calmTimerTask = nil
        guard let next = calmMachine.nextTransitionDate(after: now) else { return }
        let waitSeconds = max(0.05, next.timeIntervalSince(now))
        calmTimerTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(Int((waitSeconds * 1000).rounded(.up))))
            guard !Task.isCancelled else { return }
            let t = Date.now
            calmDisplay = calmMachine.evaluate(at: t)
            scheduleCalmTimer(after: t)
        }
    }

    private var calmConnectionBanner: some View {
        let isAction = calmDisplay.requiresAction
        let tint: Color = isAction ? .red : .orange
        return HStack(spacing: 10) {
            Image(systemName: isAction ? "exclamationmark.triangle.fill" : "wifi.exclamationmark")
                .font(.subheadline.weight(.semibold))
            Text(calmDisplay.message ?? store.connection.label)
                .font(.footnote.weight(.semibold))
                .lineLimit(2)
            Spacer(minLength: 8)
            if isAction {
                Button("연결 설정") {
                    Haptics.tap()
                    router.openFleet(.connection)
                }
                .font(.caption.weight(.semibold))
                .buttonStyle(.borderedProminent)
                .tint(.white.opacity(0.24))
                .controlSize(.small)
            } else {
                Button {
                    Haptics.tap()
                    Task {
                        reconnectingNow = true
                        await store.resume(forceReconnect: true)
                        await dev.reconnectOnForeground()
                        reconnectingNow = false
                    }
                } label: {
                    if reconnectingNow {
                        ProgressView().controlSize(.mini).tint(.white)
                    } else {
                        Text("다시 연결")
                    }
                }
                .font(.caption.weight(.semibold))
                .buttonStyle(.borderedProminent)
                .tint(.white.opacity(0.24))
                .controlSize(.small)
                .disabled(reconnectingNow)
            }
        }
        .foregroundStyle(.white)
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity)
        .background(tint)
    }

    private var emergencyStopBanner: some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.octagon.fill")
                .font(.subheadline.weight(.semibold))
            Text("서버가 비상 정지 상태예요. 데몬을 다시 켜면 에이전트가 이어서 작업해요.")
                .font(.footnote.weight(.semibold))
                .lineLimit(2)
            Spacer(minLength: 8)
            Button("연결 설정") {
                router.openFleet(.connection)
            }
            .font(.caption.weight(.semibold))
            .buttonStyle(.bordered)
            .tint(.white)
            .controlSize(.small)
            #if os(macOS)
            if let daemon, daemon.isManagedByApp {
                Button {
                    Task {
                        restartingDaemon = true
                        await daemon.restartDaemon()
                        await store.resume(forceReconnect: true)
                        restartingDaemon = false
                    }
                } label: {
                    if restartingDaemon {
                        ProgressView().controlSize(.mini).tint(.white)
                    } else {
                        Text("데몬 재시작")
                    }
                }
                .font(.caption.weight(.semibold))
                .buttonStyle(.borderedProminent)
                .tint(.white.opacity(0.24))
                .controlSize(.small)
                .disabled(restartingDaemon)
            }
            #endif
        }
        .foregroundStyle(.white)
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity)
        .background(.red)
    }

    private func announceToast(_ text: String) {
        #if os(iOS)
        UIAccessibility.post(notification: .announcement, argument: text)
        #else
        if let element = NSApp.mainWindow ?? NSApp.keyWindow {
            NSAccessibility.post(
                element: element,
                notification: .announcementRequested,
                userInfo: [
                    .announcement: text,
                    .priority: NSAccessibilityPriorityLevel.medium.rawValue,
                ]
            )
        }
        #endif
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
    private static var initialDebugPreview: FileViewerPresentation? {
        let args = ProcessInfo.processInfo.arguments
        if let idx = args.firstIndex(of: "--preview-file"), idx + 1 < args.count {
            return .single(.localFile(url: URL(fileURLWithPath: args[idx + 1])))
        }
        if let idx = args.firstIndex(of: "--preview-gallery"), idx + 1 < args.count {
            let items = args[(idx + 1)...].prefix { !$0.hasPrefix("--") }.map { FileDescriptor.localFile(url: URL(fileURLWithPath: $0)) }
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
    @Environment(\.calmConnectionDisplay) private var calmConnectionDisplay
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
                                onOpenDetails: { router.openUsageScreen(inScene: usageSceneId) },
                                onDismiss: { showRosterLocal = false }
                            )
                        }
                }
                .onChange(of: showRosterLocal) { _, open in
                    if open { router.openCompactRosterSheetIds.insert(rosterModalId) }
                }
                .onChange(of: router.showUsageRoster) { _, req in if req { consumeIfEligible() } }
                .onChange(of: router.rosterRequestNonce) { _, _ in consumeIfEligible() }
                .onChange(of: scenePhase) { _, _ in consumeIfEligible() }
                .onChange(of: router.dismissRosterNonce) { _, _ in if showRosterLocal { showRosterLocal = false } }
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

    var showAccessory: Bool {
        !dev.running.isEmpty
            || dev.effectiveAttention.counts.urgent > 0
            || store.approvalCount > 0
            || calmConnectionDisplay.isVisible
    }
    var barHeight: CGFloat { showAccessory ? 116 : 64 }

    var showUsageBar: Bool {
        guard showBar, vSizeClass != .compact, router.section != .fleet else { return false }
        if router.section == .dev { return true }
        let bar = dev.usageStatusBar()
        let hasDailyAccounts = !(dev.dailyUsageSnapshot?.byAccount.isEmpty ?? true)
        let hasHostIssue = dev.hosts.contains { !$0.online || $0.isDegraded }
        return !bar.items.isEmpty || bar.todayTokens > 0 || hasDailyAccounts || hasHostIssue
    }

    var showBar: Bool {
        if keyboardUp || router.fullHeightScreens > 0 { return false }
        if router.section == .dev && router.devSession != nil { return false }
        return true
    }

    func select(_ t: AppSection) {
        Haptics.tap()
        if t == router.section {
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

/// Live accessory docked above the iPhone tab bar: urgent attention / approvals, running agents, or offline state.
struct LiveAccessory: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.calmConnectionDisplay) private var calmConnectionDisplay
    @State private var reconnecting = false

    var body: some View {
        let totalNeeds = dev.attentionCount + store.approvalCount
        if let urgent = dev.effectiveAttention.items.first(where: \.urgent) {
            Button { router.openInbox() } label: {
                HStack(spacing: 10) {
                    Image(systemName: urgent.kind.symbol).foregroundStyle(.orange).font(.subheadline.weight(.semibold))
                    VStack(alignment: .leading, spacing: 0) {
                        Text("확인 필요 · \(urgent.title)").font(.subheadline.weight(.semibold)).lineLimit(1)
                        Text(urgent.detail).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                    }
                    Spacer()
                    if totalNeeds > 1 { StudioBadge(text: "\(totalNeeds)", tint: .orange) }
                }
                .padding(.horizontal, 14)
            }
            .buttonStyle(.plain)
        } else if store.approvalCount > 0, let card = store.approvals.first {
            Button { router.openInbox() } label: {
                HStack(spacing: 10) {
                    Image(systemName: "hand.raised.fill").foregroundStyle(.orange).font(.subheadline.weight(.semibold))
                    VStack(alignment: .leading, spacing: 0) {
                        Text("확인 필요 · \(card.summary ?? "결정 요청")").font(.subheadline.weight(.semibold)).lineLimit(1)
                        Text(card.author?.name ?? "라떼").font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                    }
                    Spacer()
                    if totalNeeds > 1 { StudioBadge(text: "\(totalNeeds)", tint: .orange) }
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
        } else if calmConnectionDisplay.isVisible {
            let isAction = calmConnectionDisplay.requiresAction
            HStack(spacing: 10) {
                Image(systemName: isAction ? "exclamationmark.triangle.fill" : "wifi.exclamationmark")
                    .foregroundStyle(isAction ? .red : .orange)
                    .font(.subheadline.weight(.semibold))
                Text(calmConnectionDisplay.message ?? store.connection.label)
                    .font(.footnote.weight(.semibold))
                    .lineLimit(1)
                Spacer(minLength: 4)
                if isAction {
                    Button("연결 설정") {
                        Haptics.tap()
                        router.openFleet(.connection)
                    }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.glass)
                    .controlSize(.mini)
                } else {
                    Button {
                        Haptics.tap()
                        Task {
                            reconnecting = true
                            await store.resume(forceReconnect: true)
                            await dev.reconnectOnForeground()
                            reconnecting = false
                        }
                    } label: {
                        if reconnecting {
                            ProgressView().controlSize(.mini)
                        } else {
                            Text("다시 연결")
                        }
                    }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.glassProminent)
                    .tint(.orange)
                    .controlSize(.mini)
                    .disabled(reconnecting)
                }
            }
            .padding(.horizontal, 14)
        }
    }
}
#endif

extension EnvironmentValues {
    @Entry var tabBarInset: CGFloat = 0
    @Entry var isActiveTab = true
    @Entry var openMacPairingSheet: (() -> Void)? = nil
    @Entry var isDesktopSplitShell = false
    @Entry var calmConnectionDisplay: CalmConnectionStateMachine.DisplayState = .hidden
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
        content.safeAreaInset(edge: .bottom, spacing: 0) { Color.clear.frame(height: inset) }
    }
}

extension View {
    func reservesTabBar() -> some View { modifier(ReservesTabBar()) }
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
                    .navigationSplitViewColumnWidth(min: 224, ideal: 264, max: 340)
                    .onGeometryChange(for: CGFloat.self) { $0.size.width.rounded() } action: { _, w in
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
                    Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(60))
                        if lastPreferSidebar == false { columns = .detailOnly }
                    }
                }
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width.rounded() } action: { _, w in
            if w > 0, containerWidth != w { containerWidth = w }
            let ideal = w <= 0 ? 360 : DesktopLayoutMetrics.inspectorIdealWidth(containerWidth: w)
            if inspectorWidth != ideal { inspectorWidth = ideal }
        }
        .onChange(of: router.sidebarToggleTrigger) { _, _ in
            withAnimation(.snappy) { columns = columns == .detailOnly ? .all : .detailOnly }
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
    func topSearchable(text: Binding<String>, prompt: String? = nil, active: Bool = true) -> some View {
        modifier(TopSearchableModifier(text: text, prompt: prompt, active: active))
    }
}

import SwiftUI
import AppKit
import Network
import UserNotifications
import StudioCore

/// App-lifetime 60s clock for the macOS MenuBarExtra label.
@MainActor
@Observable
final class MenuBarClock {
    private(set) var now = Date()
    @ObservationIgnored private var task: Task<Void, Never>?

    init() {
        task = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(60))
                guard !Task.isCancelled else { return }
                self?.now = Date()
            }
        }
    }

    deinit { task?.cancel() }
}

@main
struct AXMacApp: App {
    @State private var store: AppStore
    @State private var dev: DevStore
    @State private var router: Router
    @State private var daemon: DaemonManager
    @State private var onboarding: OnboardingCoordinator
    @State private var menuBarClock = MenuBarClock()
    @NSApplicationDelegateAdaptor(MacDelegate.self) private var delegate

    init() {
        let s = AppStore()
        let d = DevStore(client: { [weak s] in s?.client }, annotationsCacheURL: DevStore.defaultAnnotationsURL)
        let r = Router(isPrimaryWindow: true)
        let m = DaemonManager()
        let o = OnboardingCoordinator()
        _store = State(initialValue: s)
        _dev = State(initialValue: d)
        _router = State(initialValue: r)
        _daemon = State(initialValue: m)
        _onboarding = State(initialValue: o)
        MacDelegate.store = s
        MacDelegate.dev = d
        MacDelegate.router = r
        MacDelegate.daemon = m
        s.onEvent = { e in MacNotifier.maybeNotify(e, store: s) }
        d.onSessionDone = { session in MacNotifier.maybeNotifySessionDone(session) }
    }

    private var dockBadgeCount: Int { dev.attentionCount + store.approvalCount }

    var body: some Scene {
        Window("Latte", id: "main") {
            RootView()
                .background(MacLaunchTasks())
                .environment(store)
                .environment(dev)
                .environment(router)
                .environment(daemon)
                .environment(onboarding)
                .environment(\.supportsMultiWindow, true)
                .environment(\.openMacPairingSheet, { [onboarding] in onboarding.request(.pair) })
                .frame(minWidth: 980, minHeight: 640)
                .sheet(isPresented: $onboarding.showWelcomeSheet) {
                    WelcomeSheetView()
                        .environment(store).environment(dev).environment(router)
                        .environment(daemon).environment(onboarding)
                }
                .sheet(isPresented: $onboarding.showPairSheet) {
                    PairPhoneSheetView()
                        .environment(store).environment(dev).environment(router)
                        .environment(daemon).environment(onboarding)
                }
                .onAppear {
                    MacDelegate.store = store
                    MacDelegate.dev = dev
                    MacDelegate.router = router
                    MacDelegate.daemon = daemon
                    store.onEvent = { e in MacNotifier.maybeNotify(e, store: store) }
                    dev.onSessionDone = { session in MacNotifier.maybeNotifySessionDone(session) }
                    MacDelegate.syncDockBadge(dockBadgeCount)
                    if let u = PendingRoute.take() { _ = router.handle(u, store: store) }
                }
                .onChange(of: dockBadgeCount) { _, n in MacDelegate.syncDockBadge(n) }
        }
        .defaultSize(width: 1320, height: 860)
        .windowToolbarStyle(.unified)
        .handlesExternalEvents(matching: ["*"])
        .commands {
            AXDesktopCommands(store: store, dev: dev, fallbackRouter: { MacDelegate.router ?? router })
            MacSetupCommands(onboarding: onboarding)
        }

        WindowGroup("Latte 창", id: "detached", for: DetachedWindowTarget.self) { $target in
            DetachedWindowView(target: Binding(
                get: { target ?? .room("") },
                set: { target = $0 }
            ))
            .environment(store).environment(dev).environment(daemon).environment(onboarding)
            .frame(minWidth: 640, minHeight: 480)
        }
        .defaultSize(width: 960, height: 740)
        .windowToolbarStyle(.unified)
        .handlesExternalEvents(matching: [])

        Window("토큰 사용량 · 한도", id: "usage") {
            NavigationStack { UsageScreen(isSheet: false) }
                .environment(store).environment(dev).environment(router)
                .focusedSceneValue(\.axWindowActions, AXWindowActions.disabled)
                .frame(minWidth: 760, idealWidth: 960, minHeight: 620, idealHeight: 760)
                .onDisappear { router.usageAnchor = nil }
        }
        .defaultSize(width: 960, height: 760)
        .handlesExternalEvents(matching: [])

        MenuBarExtra {
            MenuBarPanel()
                .background(MainWindowOpenerRegistrar())
                .environment(store).environment(dev).environment(router)
                .environment(daemon).environment(onboarding)
        } label: {
            let needsYou = dev.attentionCount + store.approvalCount
            let running = dev.running.count
            let bar = dev.usageStatusBar(now: menuBarClock.now)
            let tightPct: String? = (bar.tightest?.level != .ok)
                ? bar.tightest.map { $0.isBlocked ? "한도" : "\($0.usedPercent)%" }
                : nil
            let badgeText: String? = {
                var parts: [String] = []
                if needsYou > 0 { parts.append("!\(needsYou)") }
                else if running > 0 { parts.append("\(running)") }
                if let tightPct { parts.append(tightPct) }
                return parts.isEmpty ? nil : parts.joined(separator: "·")
            }()
            let icon: String = {
                if needsYou > 0 { return "hand.raised.fill" }
                if bar.hasCritical { return "gauge.with.dots.needle.100percent" }
                if bar.hasLimitWarning { return "gauge.with.dots.needle.67percent" }
                return running > 0 ? "bolt.fill" : "chevron.left.forwardslash.chevron.right"
            }()
            if let badgeText {
                Label(badgeText, systemImage: icon)
            } else {
                Label("Latte", systemImage: icon).labelStyle(.iconOnly)
            }
        }
        .menuBarExtraStyle(.window)

        Settings {
            MacSettingsView()
                .environment(store).environment(dev).environment(router)
                .environment(daemon).environment(onboarding)
                .focusedSceneValue(\.axWindowActions, AXWindowActions.disabled)
        }
    }
}

// MARK: - Unified macOS Settings (`⌘,`)

struct MacSettingsView: View {
    var body: some View {
        FleetView(isSettingsWindow: true)
    }
}

// MARK: - Launch

private struct MacLaunchTasks: View {
    @Environment(AppStore.self) private var store
    @Environment(DaemonManager.self) private var daemon
    @Environment(OnboardingCoordinator.self) private var onboarding
    @Environment(\.openWindow) private var openWindow
    @AppStorage("axstudio.onboardingDone") private var onboardingDone = false

    var body: some View {
        Color.clear.frame(width: 0, height: 0)
            .onAppear {
                MacDelegate.openMainWindow = { openWindow(id: "main") }
                MacDelegate.openOnboarding = { step in onboarding.request(step) }
            }
            .task {
                guard !MacDelegate.didRunLaunchTasks else { return }
                MacDelegate.didRunLaunchTasks = true
                #if DEBUG
                if Router.debugArgValue("-ax.debugServer") != nil || UserDefaults.standard.string(forKey: "ax.section") != nil { return }
                #endif
                daemon.startMonitoring()
                if !onboardingDone { onboarding.showWelcomeSheet = true }
                async let connect = daemon.ensureLocalDaemonRunningAndConnect(store: store)
                async let clis: Void = daemon.detectCLIs()
                _ = await connect
                await clis
            }
    }
}

private struct MainWindowOpenerRegistrar: View {
    @Environment(\.openWindow) private var openWindow
    var body: some View {
        Color.clear.frame(width: 0, height: 0)
            .onAppear { MacDelegate.openMainWindow = { openWindow(id: "main") } }
    }
}

private struct MacSetupCommands: Commands {
    var onboarding: OnboardingCoordinator

    var body: some Commands {
        CommandGroup(after: .appSettings) {
            Button("시작하기…") { onboarding.request(.cli) }
            Button("QR로 iPhone 연결…") { onboarding.request(.pair) }
                .keyboardShortcut("p", modifiers: [.command, .shift])
        }
    }
}

// MARK: - App delegate

final class MacDelegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
    @MainActor static var store: AppStore?
    @MainActor static var dev: DevStore?
    @MainActor static var router: Router?
    @MainActor static var daemon: DaemonManager?
    @MainActor static var openMainWindow: (() -> Void)?
    @MainActor static var openOnboarding: ((OnboardingView.Step) -> Void)?
    @MainActor static var didRunLaunchTasks = false
    @MainActor static var keepDaemonOnTerminate = false

    private var wakeObserver: NSObjectProtocol?
    private var pathMonitor: NWPathMonitor?
    private let pathQueue = DispatchQueue(label: "dev.axstudio.mac.nwpath", qos: .utility)
    @MainActor private var lastNetworkSatisfied: Bool?
    @MainActor private var reconnectDebounceTask: Task<Void, Never>?

    @MainActor static func syncDockBadge(_ count: Int) {
        NSApp.dockTile.badgeLabel = count > 0 ? (count > 99 ? "99+" : "\(count)") : nil
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.setNotificationCategories(NotificationIDs.categories)
        #if DEBUG
        switch UserDefaults.standard.string(forKey: "ax.appearance") {
        case "dark": NSApp.appearance = NSAppearance(named: .darkAqua)
        case "light": NSApp.appearance = NSAppearance(named: .aqua)
        default: break
        }
        if let raw = UserDefaults.standard.string(forKey: "ax.windowSize") {
            let parts = raw.lowercased().split(separator: "x").compactMap { Double($0) }
            if parts.count == 2, parts[0] >= 640, parts[1] >= 480 {
                let targetSize = NSSize(width: parts[0], height: parts[1])
                Task { @MainActor in
                    for delay in [150, 500, 1200] {
                        try? await Task.sleep(for: .milliseconds(delay))
                        if let win = NSApp.windows.first(where: { $0.isVisible && $0.canBecomeMain }) {
                            win.setFrame(NSRect(origin: win.frame.origin, size: targetSize), display: true)
                            win.center()
                        }
                    }
                }
            }
        }
        #endif
        center.requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
        startReconnectMonitors()
    }

    @MainActor
    private func startReconnectMonitors() {
        #if DEBUG
        if Router.debugArgValue("-ax.debugServer") != nil || UserDefaults.standard.string(forKey: "ax.section") != nil { return }
        #endif
        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in self?.scheduleReconnect(delay: .seconds(1), forceReconnect: true) }
        }
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let satisfied = path.status == .satisfied
            Task { @MainActor [weak self] in
                guard let self else { return }
                let prev = self.lastNetworkSatisfied
                self.lastNetworkSatisfied = satisfied
                guard satisfied else { return }
                let recovered = (prev == false)
                if recovered || MacDelegate.store?.connection.isLive != true {
                    self.scheduleReconnect(delay: .milliseconds(1200), forceReconnect: recovered)
                }
            }
        }
        monitor.start(queue: pathQueue)
        pathMonitor = monitor
    }

    @MainActor
    private func scheduleReconnect(delay: Duration, forceReconnect: Bool) {
        reconnectDebounceTask?.cancel()
        reconnectDebounceTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled, self != nil else { return }
            guard let store = MacDelegate.store, store.config != nil else { return }
            await MacDelegate.daemon?.refreshStatus()
            if forceReconnect || !store.connection.isLive {
                await store.resume(forceReconnect: forceReconnect)
                await MacDelegate.dev?.reconnectOnForeground()
            }
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    /// Confirms before quitting when coding agents or live PTY terminals are active (#38).
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        MainActor.assumeIsolated {
            let runningAgents = MacDelegate.dev?.running.count ?? 0
            let livePTYs = RelayPTYStore.shared.liveCount
            guard runningAgents > 0 || livePTYs > 0 else { return .terminateNow }

            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = "진행 중인 작업이 있어요"
            var parts: [String] = []
            if runningAgents > 0 { parts.append("실행 중인 에이전트 \(runningAgents)개") }
            if livePTYs > 0 { parts.append("열린 터미널 \(livePTYs)개") }
            alert.informativeText = "\(parts.joined(separator: ", "))가 동작 중이에요. 앱만 닫고 데몬을 백그라운드에서 계속 실행하거나, 모든 작업을 정리하고 종료할 수 있어요."
            alert.addButton(withTitle: "앱만 닫고 데몬 유지")
            alert.addButton(withTitle: "작업 취소 후 종료")
            alert.addButton(withTitle: "취소")

            switch alert.runModal() {
            case .alertFirstButtonReturn:
                MacDelegate.keepDaemonOnTerminate = true
                return .terminateNow
            case .alertSecondButtonReturn:
                MacDelegate.keepDaemonOnTerminate = false
                if let dev = MacDelegate.dev {
                    for s in dev.running where s.canStop {
                        Task { await dev.stop(s.id) }
                    }
                }
                return .terminateNow
            default:
                return .terminateCancel
            }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        if let wakeObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(wakeObserver)
            self.wakeObserver = nil
        }
        pathMonitor?.cancel()
        pathMonitor = nil
        MainActor.assumeIsolated {
            reconnectDebounceTask?.cancel()
            reconnectDebounceTask = nil
            RelayPTYStore.shared.closeAll()
            if !MacDelegate.keepDaemonOnTerminate {
                MacDelegate.daemon?.shutdown()
            }
        }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        Task { @MainActor in
            await MacDelegate.dev?.refreshUsageIfStale(minInterval: 60)
            await MacDelegate.daemon?.refreshStatus()
            if let store = MacDelegate.store, store.config != nil, !store.connection.isLive {
                await store.resume()
                await MacDelegate.dev?.reconnectOnForeground()
            }
        }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .sound])
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        let content = response.notification.request.content
        let info = content.userInfo
        let action = response.actionIdentifier
        let text = (response as? UNTextInputNotificationResponse)?.userText
        let target = NotificationTarget(category: content.categoryIdentifier, userInfo: info)
        let approveId = info["approve"] as? String
        let denyId = info["deny"] as? String
        let devSessionId = (info["devSession"] as? String) ?? (info["sessionId"] as? String)
        let permissionId = (info["permissionId"] as? String) ?? (info["permId"] as? String)

        Task { @MainActor in
            defer { completionHandler() }

            // Interactive notification actions (#44)
            if let decision = NotificationIDs.permissionDecision(for: action),
               let sid = devSessionId, let pid = permissionId, let dev = MacDelegate.dev {
                await dev.answer(sid, permission: DevPermission(id: pid, tool: "tool", title: ""), decision: decision)
                await dev.loadAttention(host: dev.hostFilter)
                return
            }
            if let store = MacDelegate.store {
                switch action {
                case NotificationIDs.cardApprove, NotificationIDs.cardDeny:
                    if case .card(let id) = target.reply {
                        let decision = action == NotificationIDs.cardApprove ? "approve" : "deny"
                        if let opt = action == NotificationIDs.cardApprove ? approveId : denyId, !opt.isEmpty {
                            await store.answerCard(id, ["option": .string(opt)])
                        } else {
                            await store.answerCard(id, ["decision": .string(decision)])
                        }
                        return
                    }
                case NotificationIDs.reply:
                    if let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        switch target.reply {
                        case .card(let id): await store.answerCard(id, ["text": .string(text)]); return
                        case .room(let ch): store.send(text, in: ch); return
                        case nil: break
                        }
                    }
                default:
                    break
                }
            }

            NSApp.activate()
            if let router = MacDelegate.router {
                switch target.route {
                case .devSession(let id): router.openDev(id)
                case .section(let key): router.open(sectionKey: key)
                case .room(let id): router.open(room: id)
                }
            } else {
                PendingRoute.set(target.route.deepLinkURL)
            }
            if let win = NSApp.windows.first(where: { $0.identifier?.rawValue.contains("main") == true && $0.isVisible })
                ?? NSApp.windows.first(where: { $0.canBecomeMain && $0.isVisible }) {
                win.makeKeyAndOrderFront(nil)
            } else {
                MacDelegate.openMainWindow?()
            }
        }
    }
}

@MainActor
enum MacNotifier {
    static func maybeNotify(_ e: AppEvent, store: AppStore) {
        guard !NSApp.isActive else { return }
        guard NotificationPreferences.shouldNotify(event: e) else { return }
        let c = UNMutableNotificationContent()
        switch e.kind {
        case .card:
            c.title = "확인이 필요해요"
            c.categoryIdentifier = NotificationIDs.card
        case .delegation:
            c.title = e.state == "done" ? "작업이 완료됐어요" : "작업 상태를 확인해 주세요"
            c.categoryIdentifier = NotificationIDs.open
        default:
            c.title = e.author?.name ?? store.status?.assistant?.name ?? "라떼"
            c.categoryIdentifier = NotificationIDs.message
        }
        c.body = e.previewLine
        c.threadIdentifier = e.channel ?? "chat"
        var info: [String: Any] = ["channel": e.channel ?? ""]
        if let id = e.cardId { info["cardId"] = id }
        if let opts = e.options {
            if let a = opts.first(where: \.isPrimary)?.id { info["approve"] = a }
            if let d = opts.first(where: \.isDanger)?.id { info["deny"] = d }
        }
        if let sid = e.devSession ?? e.botChannel, !sid.isEmpty { info["devSession"] = sid }
        c.userInfo = info
        c.sound = .default
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "ax-\(e.seq)", content: c, trigger: nil))
    }

    static func maybeNotifySessionDone(_ session: DevSession) {
        guard !NSApp.isActive else { return }
        guard NotificationPreferences.shouldNotifySessionDone() else { return }
        let c = UNMutableNotificationContent()
        c.title = session.status == "error" ? "세션 오류 · \(session.repoName)" : "세션 완료 · \(session.repoName)"
        c.body = session.title.isEmpty ? session.displayLine : "\(session.title) — \(session.displayLine)"
        c.threadIdentifier = session.id
        c.categoryIdentifier = NotificationIDs.open
        c.userInfo = ["devSession": session.id]
        c.sound = .default
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "ax-dev-done-\(session.id)", content: c, trigger: nil))
    }
}

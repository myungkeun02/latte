import SwiftUI
import AppKit
import Network
import UserNotifications
import StudioCore

/// App-lifetime 60s clock for the macOS MenuBarExtra label so closing the main window never stalls expiry updates
/// and opening multiple windows never spawns duplicate loops (TimelineView in MenuBarExtra.label deadlocks on macOS 26+).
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

    var body: some Scene {
        // The one main window: 라떼 · 개발 · 확인 필요 · 플릿 (⌘1…⌘4). A single `Window` so notifications, the menu bar
        // and `axstudio://` links always bring the same window forward instead of stacking duplicates.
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
                // First-launch welcome and iPhone pairing live on the main window as sheets (never a second window).
                .sheet(isPresented: $onboarding.showWelcomeSheet) {
                    WelcomeSheetView()
                        .environment(store)
                        .environment(dev)
                        .environment(router)
                        .environment(daemon)
                        .environment(onboarding)
                }
                .sheet(isPresented: $onboarding.showPairSheet) {
                    PairPhoneSheetView()
                        .environment(store)
                        .environment(dev)
                        .environment(router)
                        .environment(daemon)
                        .environment(onboarding)
                }
                .onAppear {
                    MacDelegate.store = store
                    MacDelegate.dev = dev
                    MacDelegate.router = router
                    MacDelegate.daemon = daemon
                    store.onEvent = { e in MacNotifier.maybeNotify(e, store: store) }
                    dev.onSessionDone = { session in MacNotifier.maybeNotifySessionDone(session) }
                    if let u = PendingRoute.take() { _ = router.handle(u, store: store) }
                }
        }
        .defaultSize(width: 1320, height: 860)
        .windowToolbarStyle(.unified)
        .handlesExternalEvents(matching: ["*"])
        .commands {
            AXDesktopCommands(store: store, dev: dev, fallbackRouter: { MacDelegate.router ?? router })
            MacSetupCommands(onboarding: onboarding)
        }

        // Detached secondary windows (a Dev session, a section or a Latte room on its own).
        WindowGroup("Latte 창", id: "detached", for: DetachedWindowTarget.self) { $target in
            DetachedWindowView(target: Binding(
                get: { target ?? .room("") },
                set: { target = $0 }
            ))
            .environment(store)
            .environment(dev)
            .environment(daemon)
            .environment(onboarding)
            .frame(minWidth: 640, minHeight: 480)
        }
        .defaultSize(width: 960, height: 740)
        .windowToolbarStyle(.unified)
        .handlesExternalEvents(matching: [])

        Window("토큰 사용량 · 한도", id: "usage") {
            NavigationStack { UsageScreen(isSheet: false) }
                .environment(store)
                .environment(dev)
                .environment(router)
                .focusedSceneValue(\.axWindowActions, AXWindowActions.disabled)
                .frame(minWidth: 760, idealWidth: 960, minHeight: 620, idealHeight: 760)
                .onDisappear { router.usageAnchor = nil }
        }
        .defaultSize(width: 960, height: 760)
        .handlesExternalEvents(matching: [])

        MenuBarExtra {
            MenuBarPanel()
                .background(MainWindowOpenerRegistrar())
                .environment(store)
                .environment(dev)
                .environment(router)
                .environment(daemon)
                .environment(onboarding)
        } label: {
            let devBadge = dev.attentionCount > 0 ? dev.attentionCount : dev.running.count
            let n = store.approvalCount + devBadge
            let bar = dev.usageStatusBar(now: menuBarClock.now)
            let badgeText: String? = {
                if let tight = bar.tightest, tight.level != .ok {
                    let pct = tight.isBlocked ? "한도" : "\(tight.usedPercent)%"
                    return n > 0 ? "\(n)·\(pct)" : pct
                }
                return n > 0 ? "\(n)" : nil
            }()
            let icon = bar.hasCritical ? "gauge.with.dots.needle.100percent"
                : bar.hasLimitWarning ? "gauge.with.dots.needle.67percent"
                : dev.attentionCount > 0 ? "hand.raised.fill"
                : (dev.running.isEmpty ? "chevron.left.forwardslash.chevron.right" : "gearshape.2")
            if let badgeText {
                Label(badgeText, systemImage: icon)
            } else {
                Label("Latte", systemImage: icon)
                    .labelStyle(.iconOnly)
            }
        }
        .menuBarExtraStyle(.window)

        Settings {
            MacSettingsView()
                .environment(store)
                .environment(dev)
                .environment(router)
                .environment(daemon)
                .environment(onboarding)
                .focusedSceneValue(\.axWindowActions, AXWindowActions.disabled)
        }
    }
}

// MARK: - Launch

/// First appearance of the main window: register window openers, silently start / connect the local daemon,
/// and show the welcome sheet on first launch.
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
                // screenshot / debug-server launches stay offline and never raise the welcome sheet
                if Router.debugArgValue("-ax.debugServer") != nil || UserDefaults.standard.string(forKey: "ax.section") != nil { return }
                #endif
                daemon.startMonitoring()
                // Shown right away on this window: its status line follows the daemon as it comes up.
                if !onboardingDone { onboarding.showWelcomeSheet = true }
                async let connect = daemon.ensureLocalDaemonRunningAndConnect(store: store)
                async let clis: Void = daemon.detectCLIs()
                _ = await connect
                await clis
            }
    }
}

/// Registers SwiftUI's `openWindow(id: "main")` with `MacDelegate` so clicking a notification reopens a closed main window.
private struct MainWindowOpenerRegistrar: View {
    @Environment(\.openWindow) private var openWindow
    var body: some View {
        Color.clear.frame(width: 0, height: 0)
            .onAppear {
                MacDelegate.openMainWindow = { openWindow(id: "main") }
            }
    }
}

/// App menu: welcome sheet and iPhone pairing (next to Settings…). Both open as sheets on the main window.
private struct MacSetupCommands: Commands {
    var onboarding: OnboardingCoordinator

    var body: some Commands {
        CommandGroup(after: .appSettings) {
            Button("시작하기…") {
                onboarding.request(.cli)
            }
            Button("QR로 iPhone 연결…") {
                onboarding.request(.pair)
            }
            .keyboardShortcut("p", modifiers: [.command, .shift])
        }
    }
}

// MARK: - Settings

/// Settings window: local daemon, workspace folders, coding CLIs and the server connection.
struct MacSettingsView: View {
    var body: some View {
        TabView {
            Tab("일반", systemImage: "gearshape") { GeneralSettingsPane() }
            Tab("워크스페이스", systemImage: "folder") { SettingsPane { WorkspaceFolderList() } }
            Tab("코딩 CLI", systemImage: "terminal") { CLISettingsPane() }
            Tab("연결", systemImage: "link") { ConnectionSettingsPane() }
        }
        .frame(width: 620, height: 520)
    }
}

private struct SettingsPane<Content: View>: View {
    @ViewBuilder var content: Content
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) { content }
                .padding(22)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

private struct GeneralSettingsPane: View {
    @Environment(DaemonManager.self) private var daemon
    @Environment(OnboardingCoordinator.self) private var onboarding
    @AppStorage("axstudio.onboardingDone") private var onboardingDone = false

    var body: some View {
        @Bindable var daemon = daemon
        SettingsPane {
            DaemonStatusCard(showsConnect: true)
            HStack(spacing: 10) {
                Text("데몬 포트").font(.callout)
                TextField("포트", value: $daemon.port, format: .number.grouping(.never))
                    .textFieldStyle(.roundedBorder)
                    .frame(width: 90)
                    .onSubmit { Task { await daemon.refreshStatus() } }
                Text("기본 \(String(DaemonManager.defaultPort))").font(.caption).foregroundStyle(.secondary)
                Spacer()
            }
            CloudRelaySection()
            HStack(spacing: 10) {
                Button("시작 화면 다시 보기", systemImage: "sparkles") {
                    onboarding.request(.cli)
                }
                Button("QR로 iPhone 연결", systemImage: "qrcode") {
                    onboarding.request(.pair)
                }
            }
            .buttonStyle(.glass)
            Toggle("첫 실행 시작 화면을 이미 봤어요", isOn: $onboardingDone)
                .toggleStyle(.checkbox)
                .font(.callout)
                .foregroundStyle(.secondary)
        }
    }
}

private struct CLISettingsPane: View {
    @Environment(DaemonManager.self) private var daemon

    var body: some View {
        SettingsPane {
            HStack {
                Text("이 맥에서 찾은 코딩 CLI").font(.headline)
                Spacer()
                Button("다시 찾기", systemImage: "arrow.clockwise") { Task { await daemon.detectCLIs() } }
                    .buttonStyle(.glass)
                    .disabled(daemon.isScanningCLIs)
            }
            CLIStatusGrid()
        }
        .task { if !daemon.didScanCLIs { await daemon.detectCLIs() } }
    }
}

private struct ConnectionSettingsPane: View {
    @Environment(AppStore.self) private var store
    @Environment(DaemonManager.self) private var daemon
    @State private var confirmUnpair = false

    var body: some View {
        SettingsPane {
            HStack(spacing: 12) {
                ConnectionBadge(size: 10)
                VStack(alignment: .leading, spacing: 2) {
                    Text(store.config.map { $0.deviceId == "local" ? "이 맥의 데몬" : $0.deviceName } ?? "연결 안 됨").font(.headline)
                    Text(store.config?.baseURL.absoluteString ?? "페어링하거나 로컬 데몬에 연결해 주세요.")
                        .font(.caption.monospaced()).foregroundStyle(.secondary).textSelection(.enabled)
                }
                Spacer()
                Text(store.connection.label).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            }
            .padding(16)
            .glassEffect(.regular, in: .rect(cornerRadius: 16))
            relayRow
            if store.config != nil {
                Button("연결 해제", systemImage: "xmark.circle", role: .destructive) { confirmUnpair = true }
                    .buttonStyle(.glass)
                    .confirmationDialog("이 서버와의 연결을 끊을까요?", isPresented: $confirmUnpair) {
                        Button("연결 해제", role: .destructive) { Task { await store.unpair() } }
                        Button("취소", role: .cancel) {}
                    } message: {
                        Text("저장된 토큰과 캐시가 지워져요. 다시 쓰려면 다시 연결해야 해요.")
                    }
            }
        }
        .task { await daemon.refreshStatus() }
    }

    /// The local daemon's Cloud Relay: live badge and the public address iPhones reach it through.
    private var relayRow: some View {
        HStack(spacing: 12) {
            Image(systemName: daemon.relayConnected ? "cloud.fill" : "cloud")
                .font(.title3)
                .foregroundStyle(daemon.relayConnected ? Color.green : Color.secondary)
                .frame(width: 24)
            VStack(alignment: .leading, spacing: 2) {
                Text("클라우드 릴레이").font(.headline)
                Text(daemon.activePublicURL ?? (daemon.isRelayPending ? "Relay 연결 대기 중…" : (daemon.state.isRunning ? "공개 주소 없음 · 같은 네트워크에서만 연결돼요" : "로컬 데몬이 꺼져 있어요")))
                    .font(.caption.monospaced()).foregroundStyle(.secondary)
                    .lineLimit(1).truncationMode(.middle)
                    .textSelection(.enabled)
            }
            Spacer()
            RelayStatusBadge()
        }
        .padding(16)
        .glassEffect(.regular, in: .rect(cornerRadius: 16))
        .help("릴레이 URL은 ‘일반’ 탭에서 바꿀 수 있어요.")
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

    private var wakeObserver: NSObjectProtocol?
    private var pathMonitor: NWPathMonitor?
    private let pathQueue = DispatchQueue(label: "dev.axstudio.mac.nwpath", qos: .utility)
    @MainActor private var lastNetworkSatisfied: Bool?
    @MainActor private var reconnectDebounceTask: Task<Void, Never>?

    func applicationDidFinishLaunching(_ notification: Notification) {
        UNUserNotificationCenter.current().delegate = self
        #if DEBUG
        // screenshot launches: `-ax.appearance dark|light` without touching the system setting
        switch UserDefaults.standard.string(forKey: "ax.appearance") {
        case "dark": NSApp.appearance = NSAppearance(named: .darkAqua)
        case "light": NSApp.appearance = NSAppearance(named: .aqua)
        default: break
        }
        // screenshot launches: `-ax.windowSize 980x640` resizes the main window in-process (no Accessibility needed)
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
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
        startReconnectMonitors()
    }

    @MainActor
    private func startReconnectMonitors() {
        #if DEBUG
        if Router.debugArgValue("-ax.debugServer") != nil || UserDefaults.standard.string(forKey: "ax.section") != nil { return }
        #endif
        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.scheduleReconnect(delay: .seconds(1), forceReconnect: true)
            }
        }
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let satisfied = path.status == .satisfied
            Task { @MainActor [weak self] in
                guard let self else { return }
                let prev = self.lastNetworkSatisfied
                self.lastNetworkSatisfied = satisfied
                guard satisfied else { return }
                let recoveredFromDrop = (prev == false)
                if recoveredFromDrop || MacDelegate.store?.connection.isLive != true {
                    self.scheduleReconnect(delay: .milliseconds(1200), forceReconnect: recoveredFromDrop)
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

    /// The menu bar keeps working with every window closed.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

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
            MacDelegate.daemon?.shutdown()
        }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        // Keep macOS MenuBarExtra & window status bar polling always active; quietly refresh on focus if >=60s elapsed
        // and heal disconnected SSE streams immediately.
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
        let target = NotificationTarget(category: content.categoryIdentifier, userInfo: content.userInfo)
        Task { @MainActor in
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
            completionHandler()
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
        case .delegation:
            c.title = e.state == "done" ? "작업이 완료됐어요" : "작업 상태를 확인해 주세요"
        default:
            c.title = e.author?.name ?? store.status?.assistant?.name ?? "라떼"
        }
        c.body = e.previewLine
        c.threadIdentifier = e.channel ?? "chat"
        var info: [String: Any] = ["channel": e.channel ?? ""]
        if let id = e.cardId { info["cardId"] = id }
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
        c.userInfo = ["devSession": session.id]
        c.sound = .default
        UNUserNotificationCenter.current().add(
            UNNotificationRequest(identifier: "ax-dev-done-\(session.id)", content: c, trigger: nil)
        )
    }
}

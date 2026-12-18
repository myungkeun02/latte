import SwiftUI
import AppKit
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
    }

    var body: some Scene {
        // The one main window: 라떼 · 개발 · 확인 필요 · 플릿 (⌘1…⌘4). A single `Window` so notifications, the menu bar
        // and `axstudio://` links always bring the same window forward instead of stacking duplicates.
        Window("AX DevStudio", id: "main") {
            RootView()
                .background(MacLaunchTasks())
                .environment(store)
                .environment(dev)
                .environment(router)
                .environment(daemon)
                .environment(onboarding)
                .environment(\.supportsMultiWindow, true)
                .frame(minWidth: 980, minHeight: 640)
                .onAppear {
                    MacDelegate.store = store
                    MacDelegate.dev = dev
                    MacDelegate.router = router
                    MacDelegate.daemon = daemon
                    store.onEvent = { e in MacNotifier.maybeNotify(e, store: store) }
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
        WindowGroup("AX DevStudio 창", id: "detached", for: DetachedWindowTarget.self) { $target in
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

        // 3-step setup: CLIs & daemon → workspace folders → iPhone QR. Shown on first launch, from the menu bar and Settings.
        Window("AX DevStudio 시작하기", id: "onboarding") {
            OnboardingView()
                .environment(store)
                .environment(dev)
                .environment(router)
                .environment(daemon)
                .environment(onboarding)
                .focusedSceneValue(\.axWindowActions, AXWindowActions.disabled)
        }
        .windowResizability(.contentSize)
        .windowStyle(.hiddenTitleBar)
        .defaultPosition(.center)
        .restorationBehavior(.disabled)
        .defaultLaunchBehavior(.suppressed)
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
            let text: String = {
                if let tight = bar.tightest, tight.level != .ok {
                    let pct = tight.isBlocked ? "한도" : "\(tight.usedPercent)%"
                    return n > 0 ? "\(n)·\(pct)" : pct
                }
                return n > 0 ? "\(n)" : "AX"
            }()
            let icon = bar.hasCritical ? "gauge.with.dots.needle.100percent"
                : bar.hasLimitWarning ? "gauge.with.dots.needle.67percent"
                : dev.attentionCount > 0 ? "hand.raised.fill"
                : (dev.running.isEmpty ? "chevron.left.forwardslash.chevron.right" : "gearshape.2")
            Label(text, systemImage: icon)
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

/// First appearance of the main window: register window openers, connect to the local daemon when possible,
/// and show onboarding on first launch.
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
                MacDelegate.openOnboarding = { step in
                    onboarding.request(step)
                    openWindow(id: "onboarding")
                }
            }
            .task {
                guard !MacDelegate.didRunLaunchTasks else { return }
                MacDelegate.didRunLaunchTasks = true
                #if DEBUG
                // screenshot / debug-server launches stay offline and never raise the onboarding window
                if Router.debugArgValue("-ax.debugServer") != nil || UserDefaults.standard.string(forKey: "ax.section") != nil { return }
                #endif
                daemon.startMonitoring()
                await daemon.autoConnectIfAvailable(store: store)
                if !onboardingDone {
                    onboarding.request(.cli)
                    openWindow(id: "onboarding")
                }
                await daemon.detectCLIs()
                await daemon.refreshDeviceCount()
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

/// App menu: setup wizard and iPhone pairing (next to Settings…).
private struct MacSetupCommands: Commands {
    var onboarding: OnboardingCoordinator
    @Environment(\.openWindow) private var openWindow

    var body: some Commands {
        CommandGroup(after: .appSettings) {
            Button("시작하기 마법사…") {
                onboarding.request(.cli)
                openWindow(id: "onboarding")
            }
            Button("QR로 iPhone 연결…") {
                onboarding.request(.pair)
                openWindow(id: "onboarding")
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
    @Environment(\.openWindow) private var openWindow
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
                Button("시작하기 마법사 열기", systemImage: "wand.and.stars") {
                    onboarding.request(.cli)
                    openWindow(id: "onboarding")
                }
                Button("QR로 iPhone 연결", systemImage: "qrcode") {
                    onboarding.request(.pair)
                    openWindow(id: "onboarding")
                }
            }
            .buttonStyle(.glass)
            Toggle("시작하기 마법사를 마쳤어요", isOn: $onboardingDone)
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
    }

    /// The menu bar keeps working with every window closed.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationWillTerminate(_ notification: Notification) {
        MainActor.assumeIsolated {
            RelayPTYStore.shared.closeAll()
            MacDelegate.daemon?.shutdown()
        }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        // Keep macOS MenuBarExtra & window status bar polling always active; quietly refresh on focus if >=60s elapsed.
        Task { @MainActor in
            await MacDelegate.dev?.refreshUsageIfStale(minInterval: 60)
            await MacDelegate.daemon?.refreshStatus()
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
        guard e.kind == .card || (e.kind == .message && !e.isOwner && e.to == nil && (e.channel ?? "").isEmpty) else { return }
        let c = UNMutableNotificationContent()
        c.title = e.kind == .card ? "확인이 필요해요" : (e.author?.name ?? store.status?.assistant?.name ?? "라떼")
        c.body = e.previewLine
        c.threadIdentifier = e.channel ?? "chat"
        var info: [String: Any] = ["channel": e.channel ?? ""]
        if let id = e.cardId { info["cardId"] = id }
        c.userInfo = info
        c.sound = .default
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "ax-\(e.seq)", content: c, trigger: nil))
    }
}

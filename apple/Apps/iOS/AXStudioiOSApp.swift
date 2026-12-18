import SwiftUI
import UserNotifications
import WidgetKit
import ActivityKit
import BackgroundTasks
import StudioCore

@main
struct AXiOSApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var store: AppStore
    @State private var dev: DevStore
    @State private var live: LiveActivities

    init() {
        let s = AppStore()
        let d = DevStore(client: { [weak s] in s?.client }, annotationsCacheURL: DevStore.defaultAnnotationsURL)
        let l = LiveActivities()
        l.client = { [weak s] in s?.client }
        d.onSessionsChanged = { [weak s, weak d] sessions in
            guard let d else { return }
            l.sync(sessions: sessions, approvals: s?.approvalCount ?? 0, usageBar: d.usageStatusBar())
        }
        d.onSessionDone = { session in
            Notifier.maybeNotifySessionDone(session)
        }
        s.onEvent = { [weak s] e in
            guard let s else { return }
            Notifier.maybeNotify(e, store: s)
        }
        _store = State(initialValue: s)
        _dev = State(initialValue: d)
        _live = State(initialValue: l)
        AppDelegate.store = s
        AppDelegate.dev = d
        SharedSnapshot.onWrite = { WidgetCenter.shared.reloadAllTimelines() }
    }

    var body: some Scene {
        WindowGroup("AX DevStudio", id: "main") {
            MainWindowScene(store: store, dev: dev, live: live)
        }
        .handlesExternalEvents(matching: ["*"])
        .commands { AXDesktopCommands(store: store, dev: dev, fallbackRouter: { AppDelegate.router }) }
        .backgroundTask(.appRefresh(BackgroundRefresh.identifier)) {
            await BackgroundRefresh.run()
        }

        WindowGroup("AX DevStudio 창", id: "detached", for: DetachedWindowTarget.self) { $target in
            DetachedWindowScene(store: store, dev: dev, live: live, target: Binding(
                get: { target ?? .room("") },
                set: { target = $0 }
            ))
        }
        .handlesExternalEvents(matching: [])
    }
}

// MARK: - Lifecycle

/// Shared foreground resume & Live Activity sync so iPad Stage Manager still reconnects and syncs
/// even when the owner closes the main window and keeps only a detached window open.
@MainActor
private enum AppLifecycleCoordinator {
    private static var wasBackgrounded = false
    private static var hasActiveForeground = false
    private static var lastActiveAt: Date?

    static func handlePhase(_ phase: ScenePhase, store: AppStore, dev: DevStore) {
        let anyActive = phase == .active || UIApplication.shared.connectedScenes.contains { $0.activationState == .foregroundActive }
        dev.setAppActive(anyActive)
        if !anyActive {
            hasActiveForeground = false
        }
        if phase == .background && !anyActive {
            wasBackgrounded = true
            lastActiveAt = nil
            BackgroundRefresh.schedule()
        }
        guard phase == .active else { return }
        // Deduplicate simultaneous scenePhase == .active callbacks across multi-window Stage Manager scenes.
        let now = Date()
        if let last = lastActiveAt, now.timeIntervalSince(last) < 1.0 { return }
        lastActiveAt = now

        // Switching focus between already-foreground Stage Manager scenes only needs a lightweight resume check.
        if hasActiveForeground && !wasBackgrounded {
            Task {
                #if DEBUG
                if Router.debugArgValue("-ax.debugServer") != nil { return }
                #endif
                await store.resume()
            }
            return
        }

        hasActiveForeground = true
        let fromBackground = wasBackgrounded
        wasBackgrounded = false
        handleActive(store: store, dev: dev, fromBackground: fromBackground)
    }

    static func handleActive(store: AppStore, dev: DevStore, fromBackground: Bool = false) {
        Task {
            #if DEBUG
            if Router.debugArgValue("-ax.debugServer") != nil { return }
            #endif
            await store.resume()
            if fromBackground {
                await dev.reconnectOnForeground()
            } else {
                await dev.reload()
                async let a: () = dev.loadAttention(host: dev.hostFilter)
                async let u: () = dev.loadSessionUsage()
                _ = await (a, u)
            }
        }
    }
}

/// Non-observed holder for the hosting `UISceneSession` so `UIViewRepresentable.updateUIView` never mutates SwiftUI `@State`.
private final class WindowSessionHolder {
    weak var session: UISceneSession?
}

private struct DetachedWindowScene: View {
    var store: AppStore
    var dev: DevStore
    var live: LiveActivities
    @Binding var target: DetachedWindowTarget
    @Environment(\.scenePhase) private var phase

    var body: some View {
        DetachedWindowView(target: $target)
            .environment(store)
            .environment(dev)
            .onChange(of: phase) { _, p in
                AppLifecycleCoordinator.handlePhase(p, store: store, dev: dev)
            }
            .onChange(of: store.approvalCount) { _, n in live.sync(sessions: dev.sessions, approvals: n, usageBar: dev.usageStatusBar()) }
    }
}

/// Each iPad Stage Manager / Split View / External Display window owns its own Router so navigating in one window
/// never hijacks another, while registering the active window with AppDelegate for notification deep links.
private struct MainWindowScene: View {
    var store: AppStore
    var dev: DevStore
    var live: LiveActivities
    @State private var router = Router(isPrimaryWindow: true)
    @State private var sessionHolder = WindowSessionHolder()
    @Environment(\.scenePhase) private var phase

    var body: some View {
        RootView()
            .environment(store)
            .environment(dev)
            .environment(router)
            .environment(\.supportsMultiWindow, DeviceIdiom.supportsMultiWindow)
            .background(MainWindowSessionTracker { session in
                sessionHolder.session = session
                AppDelegate.mainWindowSession = session
            })
            .onAppear {
                AppDelegate.store = store
                AppDelegate.dev = dev
                AppDelegate.router = router
                if let session = sessionHolder.session { AppDelegate.mainWindowSession = session }
                // Apply any pending Widget/Shortcut/notification route on cold launch (onChange only fires on later transitions).
                if let u = PendingRoute.take() { _ = router.handle(u, store: store) }
            }
            .onDisappear {
                if AppDelegate.router === router { AppDelegate.router = nil }
            }
            .onChange(of: phase) { _, p in
                if p == .active {
                    AppDelegate.router = router
                    if let session = sessionHolder.session { AppDelegate.mainWindowSession = session }
                    if let u = PendingRoute.take() { _ = router.handle(u, store: store) }
                }
                AppLifecycleCoordinator.handlePhase(p, store: store, dev: dev)
            }
            .onChange(of: store.approvalCount) { _, n in live.sync(sessions: dev.sessions, approvals: n, usageBar: dev.usageStatusBar()) }
            // Pairing (or re-pairing) after launch: send the APNs token we already have to the new server.
            .task(id: store.config?.token) { await AppDelegate.registerPushTokenIfPossible() }
    }
}

// MARK: - App delegate & notifications

/// Notification categories and action identifiers shared with the daemon's push payloads.
enum NotificationIDs {
    static let devPermission = "DEV_PERM"
    static let devAsk = "DEV_ASK"
    static let card = "AX_CARD"
    static let open = "AX_OPEN"
    static let message = "AX_MSG"

    static let permAllow = "DEV_PERM_ALLOW"
    static let permSession = "DEV_PERM_SESSION"
    static let permDeny = "DEV_PERM_DENY"
    static let askReply = "DEV_ASK_REPLY"
    static let cardApprove = "approve"
    static let cardDeny = "deny"
    static let reply = "reply"

    /// `"allow"` | `"allow_session"` | `"deny"` — the decisions `views/devstudio/permission` accepts.
    static func permissionDecision(for action: String) -> String? {
        switch action {
        case permAllow: "allow"
        case permSession: "allow_session"
        case permDeny: "deny"
        default: nil
        }
    }

    static var categories: Set<UNNotificationCategory> {
        let allow = UNNotificationAction(identifier: permAllow, title: "허용", options: [])
        let session = UNNotificationAction(identifier: permSession, title: "세션 동안 허용", options: [])
        let deny = UNNotificationAction(identifier: permDeny, title: "거절", options: [.destructive])
        let askReply = UNTextInputNotificationAction(
            identifier: NotificationIDs.askReply, title: "답변 보내기", options: [],
            textInputButtonTitle: "전송", textInputPlaceholder: "에이전트에게 보낼 답변"
        )
        let approve = UNNotificationAction(identifier: cardApprove, title: "승인", options: [.authenticationRequired])
        let cardDenyAction = UNNotificationAction(identifier: cardDeny, title: "거절", options: [.destructive, .authenticationRequired])
        let reply = UNTextInputNotificationAction(identifier: NotificationIDs.reply, title: "답하기", options: [], textInputButtonTitle: "보내기", textInputPlaceholder: "답장")
        return [
            UNNotificationCategory(identifier: devPermission, actions: [allow, session, deny], intentIdentifiers: [],
                                   hiddenPreviewsBodyPlaceholder: "에이전트가 승인을 기다려요", options: []),
            UNNotificationCategory(identifier: devAsk, actions: [askReply], intentIdentifiers: [],
                                   hiddenPreviewsBodyPlaceholder: "에이전트가 질문했어요", options: []),
            UNNotificationCategory(identifier: card, actions: [approve, cardDenyAction, reply], intentIdentifiers: []),
            UNNotificationCategory(identifier: open, actions: [reply], intentIdentifiers: []),
            UNNotificationCategory(identifier: message, actions: [reply], intentIdentifiers: []),
        ]
    }
}

/// Reads a string from a push payload by trying several keys, at the top level and inside a nested `data` object.
enum NotificationPayload {
    static func string(_ info: [AnyHashable: Any], _ keys: [String]) -> String? {
        let nested = info["data"] as? [AnyHashable: Any]
        for key in keys {
            for source in [info, nested ?? [:]] {
                if let s = source[key] as? String {
                    let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !t.isEmpty { return t }
                } else if let n = source[key] as? NSNumber {
                    return n.stringValue
                }
            }
        }
        return nil
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    @MainActor static weak var store: AppStore?
    @MainActor static weak var dev: DevStore?
    @MainActor static weak var router: Router?
    @MainActor static weak var mainWindowSession: UISceneSession?
    /// Last APNs device token (hex), re-sent when the app pairs with a server after launch.
    @MainActor static var pushToken: String?
    @MainActor private static var registeredFor: String?

    /// Activates the existing main iPad/iPhone scene if open.
    @MainActor @discardableResult static func activateExistingMainWindow() -> Bool {
        if let session = mainWindowSession, UIApplication.shared.openSessions.contains(session) {
            UIApplication.shared.requestSceneSessionActivation(session, userActivity: nil, options: nil, errorHandler: nil)
            return true
        }
        return false
    }

    /// Activates the existing main iPad/iPhone scene instead of spawning a duplicate WindowGroup scene.
    @MainActor static func activateMainWindow(fallbackOpenWindow: OpenWindowAction) {
        if activateExistingMainWindow() { return }
        fallbackOpenWindow(id: "main")
    }

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.setNotificationCategories(NotificationIDs.categories)
        #if DEBUG
        // a screenshot launch (`-ax.section …` or `--preview-*`) on a simulator nobody can tap: no permission alert over the screen,
        // and so no remote-notification registration either (it only follows a granted permission)
        if UserDefaults.standard.string(forKey: "ax.section") != nil
            || ProcessInfo.processInfo.arguments.contains(where: { $0.hasPrefix("--preview-") }) {
            return true
        }
        #endif
        center.requestAuthorization(options: [.alert, .badge, .sound, .providesAppNotificationSettings]) { ok, _ in
            if ok { DispatchQueue.main.async { application.registerForRemoteNotifications() } }
        }
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        let token = deviceToken.map { String(format: "%02x", $0) }.joined()
        Task { @MainActor in
            AppDelegate.pushToken = token
            await AppDelegate.registerPushTokenIfPossible()
        }
    }

    /// `POST push/register` with the APNs token for the paired server (once per server token).
    @MainActor static func registerPushTokenIfPossible() async {
        guard let token = pushToken, let client = store?.client else { return }
        let key = "\(client.config.baseURL.absoluteString)|\(client.config.token)|\(token)"
        guard registeredFor != key else { return }
        #if DEBUG
        let env = "development"
        #else
        let env = "production"
        #endif
        let topic = Bundle.main.bundleIdentifier ?? "dev.axstudio.app"
        let ok: OKResponse? = try? await client.post("push/register", json: ["token": .string(token), "environment": .string(env), "topic": .string(topic)])
        if ok != nil { registeredFor = key }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .list, .sound])
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        let content = response.notification.request.content
        let info = content.userInfo
        let target = NotificationTarget(category: content.categoryIdentifier, userInfo: info)
        let approveId = info["approve"] as? String
        let denyId = info["deny"] as? String
        let action = response.actionIdentifier
        let text = (response as? UNTextInputNotificationResponse)?.userText
        let devSessionId = NotificationPayload.string(info, ["sessionId", "devSession", "session"])
        let permissionId = NotificationPayload.string(info, ["permissionId", "permId", "requestId", "id"])
        let askId = NotificationPayload.string(info, ["askId", "id"])
        let threadId = content.threadIdentifier

        Task { @MainActor in
            defer { completionHandler() }

            // Lock-screen Dev actions talk to the server directly: they must work with no scene (or no store) alive.
            if let decision = NotificationIDs.permissionDecision(for: action) {
                guard let sid = devSessionId, let pid = permissionId else { return }
                await DevLockScreenResponder.answerPermission(sessionId: sid, permissionId: pid, decision: decision, threadId: threadId)
                return
            }
            if action == NotificationIDs.askReply {
                guard let aid = askId, let reply = text?.trimmingCharacters(in: .whitespacesAndNewlines), !reply.isEmpty else { return }
                await DevLockScreenResponder.answerAsk(sessionId: devSessionId, askId: aid, text: reply, threadId: threadId)
                return
            }

            guard let store = AppDelegate.store else {
                if action == UNNotificationDefaultActionIdentifier {
                    PendingRoute.set(target.route.deepLinkURL)
                }
                return
            }
            // Latte card approve / deny / reply only depend on AppStore, so they still run when no main scene is open.
            switch action {
            case NotificationIDs.cardApprove, NotificationIDs.cardDeny:
                guard case .card(let id) = target.reply,
                      let option = action == NotificationIDs.cardApprove ? approveId : denyId,
                      !option.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
                await store.answerCard(id, ["option": .string(option)])
            case NotificationIDs.reply:
                guard let text else { return }
                switch target.reply {
                case .card(let id): await store.answerCard(id, ["text": .string(text)])
                case .room(let channel): store.send(text, in: channel)
                case nil: return
                }
            case UNNotificationDefaultActionIdentifier:
                let urlString = target.route.deepLinkURL
                if let router = AppDelegate.router, let url = URL(string: urlString) {
                    _ = router.handle(url, store: store)
                    // Bring the main scene forward if a detached iPad window was in front.
                    _ = AppDelegate.activateExistingMainWindow()
                } else {
                    PendingRoute.set(urlString)
                }
            default: break
            }
        }
    }
}

/// Answers Dev permission requests and agent questions straight from a notification (lock screen, Notification Center,
/// Apple Watch) with the same JSON `DevStore` sends: `views/devstudio/permission` and `views/devstudio/answerAsk`.
@MainActor
enum DevLockScreenResponder {
    /// The keychain credentials first (readable after first unlock, even with no scene alive), then the live store.
    static func client() -> APIClient? {
        if let config = CredentialStore.load() { return APIClient(config: config) }
        return AppDelegate.store?.client
    }

    static func answerPermission(sessionId: String, permissionId: String, decision: String, threadId: String) async {
        let body: [String: JSONValue] = [
            "sessionId": .string(sessionId),
            "permissionId": .string(permissionId),
            "decision": .string(decision),
        ]
        let ok = await perform("permission", body)
        if ok {
            await AppDelegate.dev?.reload()
        } else {
            postFailure(title: "승인 응답을 보내지 못했어요", sessionId: sessionId, threadId: threadId)
        }
    }

    static func answerAsk(sessionId: String?, askId: String, text: String, threadId: String) async {
        var body: [String: JSONValue] = [
            "askId": .string(askId),
            "text": .string(text),
            "answer": .string(text),
        ]
        if let sessionId { body["sessionId"] = .string(sessionId) }
        let ok = await perform("answerAsk", body)
        if ok {
            await AppDelegate.dev?.reload()
        } else {
            postFailure(title: "답변을 보내지 못했어요", sessionId: sessionId, threadId: threadId)
        }
    }

    /// `POST views/devstudio/<action>`; true when the server took it or it was already answered elsewhere.
    private static func perform(_ action: String, _ body: [String: JSONValue]) async -> Bool {
        guard let client = client() else { return false }
        // Finish the request even if the system suspends the app right after the action is tapped.
        let bg = UIApplication.shared.beginBackgroundTask(withName: "dev.\(action)")
        defer { if bg != .invalid { UIApplication.shared.endBackgroundTask(bg) } }
        do {
            let _: JSONValue = try await client.action("devstudio", action, body)
            return true
        } catch APIError.gone {
            return true
        } catch APIError.decoding {
            // The server accepted it; only the reply shape was unexpected.
            return true
        } catch {
            return false
        }
    }

    private static func postFailure(title: String, sessionId: String?, threadId: String) {
        let c = UNMutableNotificationContent()
        c.title = title
        c.body = "탭해서 앱에서 다시 확인해 주세요."
        c.threadIdentifier = threadId.isEmpty ? (sessionId ?? "dev") : threadId
        c.categoryIdentifier = NotificationIDs.open
        if let sessionId { c.userInfo = ["devSession": sessionId] }
        c.sound = .default
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "dev-fail-\(UUID().uuidString)", content: c, trigger: nil))
    }
}

/// Local notification for live lines while the app is in the background (APNs covers the rest when the server pushes).
@MainActor
enum Notifier {
    static func maybeNotify(_ e: AppEvent, store: AppStore) {
        guard UIApplication.shared.applicationState != .active else { return }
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
        c.categoryIdentifier = e.kind == .card ? NotificationIDs.open : NotificationIDs.message
        c.userInfo = ["channel": e.channel ?? "", "seq": e.seq] as [String: Any]
        if let id = e.cardId { c.userInfo["cardId"] = id }
        if let sid = e.devSession ?? e.botChannel, !sid.isEmpty { c.userInfo["devSession"] = sid }
        c.sound = .default
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "ax-\(e.seq)", content: c, trigger: nil))
    }

    static func maybeNotifySessionDone(_ session: DevSession) {
        guard UIApplication.shared.applicationState != .active else { return }
        guard NotificationPreferences.shouldNotifySessionDone() else { return }
        let c = UNMutableNotificationContent()
        c.title = session.status == "error" ? "세션 오류 · \(session.repoName)" : "세션 완료 · \(session.repoName)"
        c.body = session.title.isEmpty ? session.displayLine : "\(session.title) — \(session.displayLine)"
        c.threadIdentifier = session.id
        c.categoryIdentifier = NotificationIDs.open
        c.userInfo = ["devSession": session.id]
        c.sound = .default
        UNUserNotificationCenter.current().add(
            UNNotificationRequest(identifier: "ax-dev-done-\(session.id)", content: c, trigger: nil)
        )
    }
}

// MARK: - Background refresh

/// `dev.axstudio.app.refresh`: keeps widgets current while the app is closed (sessions, waiting agents).
enum BackgroundRefresh {
    static let identifier = "dev.axstudio.app.refresh"

    static func schedule() {
        let request = BGAppRefreshTaskRequest(identifier: identifier)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        try? BGTaskScheduler.shared.submit(request)
    }

    static func run() async {
        schedule()
        guard let config = CredentialStore.load() else { return }
        let client = APIClient(config: config)
        guard let list: DevStudioList = try? await client.view("devstudio", query: ["limit": "12"]) else { return }
        let ranked = list.sessions.sorted {
            ($0.waiting != nil ? 2 : ($0.isRunning ? 1 : 0), $0.updatedAt) > ($1.waiting != nil ? 2 : ($1.isRunning ? 1 : 0), $1.updatedAt)
        }
        SharedSnapshot.update { s in
            s.dev = ranked.prefix(8).map {
                .init(id: $0.id, title: $0.title, vendor: $0.vendor.rawValue, status: $0.waiting != nil ? "waiting" : $0.status,
                      repo: $0.repoName, host: $0.host, lastLine: $0.waiting?.shortLine ?? $0.displayLine, updatedAt: $0.updatedAt)
            }
        }
        WidgetCenter.shared.reloadAllTimelines()
    }
}

// MARK: - Scene session tracking

/// Captures the hosting `UISceneSession` of `MainWindowScene` so detached windows can focus it without creating duplicates.
private struct MainWindowSessionTracker: UIViewRepresentable {
    var onSession: @MainActor (UISceneSession) -> Void
    func makeUIView(context: Context) -> SessionSpyView {
        let v = SessionSpyView()
        v.onSession = onSession
        return v
    }
    func updateUIView(_ uiView: SessionSpyView, context: Context) {
        uiView.onSession = onSession
        uiView.reportIfReady()
    }
    final class SessionSpyView: UIView {
        var onSession: (@MainActor (UISceneSession) -> Void)?
        private weak var lastSession: UISceneSession?
        override func didMoveToWindow() {
            super.didMoveToWindow()
            reportIfReady()
        }
        func reportIfReady() {
            guard let session = window?.windowScene?.session, session !== lastSession else { return }
            lastSession = session
            onSession?(session)
        }
    }
}

// MARK: - Live Activity

private extension Activity {
    /// Still on screen and updatable: active, or past its stale date (stale is not finished).
    var isOngoing: Bool { activityState == .active || activityState == .stale }
}

/// Starts, updates and ends the agent Live Activity (Dynamic Island) from the 개발 tab's session list.
/// A session waiting for the owner (permission / sub-session proposal) comes first and shows 승인 대기중 with the
/// timer stopped; when the card is answered it goes back to running with the timer.
@MainActor
final class LiveActivities {
    private var current: Activity<AgentActivityAttributes>?
    private var clock = LiveActivityClock()
    private var lastState: AgentActivityAttributes.ContentState?
    /// The server pushes content-state updates over APNs (the phone is usually locked while an agent waits).
    var client: () -> APIClient? = { nil }
    private var tokenWatch: Task<Void, Never>?

    func sync(sessions: [DevSession], approvals: Int, usageBar: UsageStatusBarSnapshot? = nil) {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        #if DEBUG
        // screenshot launches (`-ax.section …`): a push-token Live Activity would raise the notification alert too
        if UserDefaults.standard.string(forKey: "ax.section") != nil { return }
        #endif
        // a pipeline between its stages is still one piece of work: no "끝" card and a new one at every stage
        let running = sessions.filter { $0.isActivelyBusy() || $0.waiting != nil }
            .sorted { ($0.waiting != nil ? 1 : 0, $0.updatedAt) > ($1.waiting != nil ? 1 : 0, $1.updatedAt) }
        // after a relaunch, keep driving the activity already on screen (the one for the session to show, if any)
        if current == nil {
            let live = Activity<AgentActivityAttributes>.activities.filter(\.isOngoing)
            if let a = live.first(where: { $0.attributes.sessionId == running.first?.id }) ?? live.first {
                current = a
                watchToken(a)
            }
        }
        // only one card: any other activity still up (left by an older launch or a lost handle) goes away now
        for a in Activity<AgentActivityAttributes>.activities where a.id != current?.id && a.isOngoing {
            Task { await a.end(nil, dismissalPolicy: .immediate) }
        }
        clock.sync(runningIDs: Set(running.map(\.id)), restoredID: current?.attributes.sessionId,
                   restoredStart: current?.content.state.startedAt)
        if let s = running.first, let start = clock.start(for: s.id) {
            let st = s.activityStatus
            let rl = LiveActivityRateLimit.quantize(usageBar?.preferred(for: s.vendor))
            let state = AgentActivityAttributes.ContentState(title: s.title, vendor: s.vendor.rawValue, status: st.status, line: s.displayLine, tool: nil,
                                                             runningCount: running.count, approvals: approvals, startedAt: start, waitingLine: st.waitingLine,
                                                             rateLimitPct: rl.pct, rateLimitVendor: rl.vendor)
            if let current, current.attributes.sessionId == s.id, current.isOngoing {
                // only when something shown changed (waiting ↔ running, the line, the counts)
                guard state != lastState else { return }
                lastState = state
                Task { await current.update(ActivityContent(state: state, staleDate: .now.addingTimeInterval(600))) }
            } else {
                if let old = current {
                    Task { await old.end(nil, dismissalPolicy: .immediate) }
                    if old.attributes.sessionId != s.id { unregister(old.attributes.sessionId) }
                }
                // a finished card of this same session still on screen is replaced, not stacked
                for a in Activity<AgentActivityAttributes>.activities where a.attributes.sessionId == s.id && a.activityState == .ended {
                    Task { await a.end(nil, dismissalPolicy: .immediate) }
                }
                lastState = state
                let attrs = AgentActivityAttributes(sessionId: s.id, repo: s.repoName, host: s.host)
                let content = ActivityContent(state: state, staleDate: .now.addingTimeInterval(600))
                // push-updatable when the device can take a push token; a plain local activity otherwise
                current = (try? Activity.request(attributes: attrs, content: content, pushType: .token))
                    ?? (try? Activity.request(attributes: attrs, content: content))
                if let current { watchToken(current) }
            }
        } else if let current {
            let id = current.attributes.sessionId
            let s = sessions.first { $0.id == id }
            let state = AgentActivityAttributes.ContentState(title: s?.title ?? "작업", vendor: s?.vendor.rawValue ?? "claude", status: s?.status == "error" ? "error" : "done",
                                                             line: s?.displayLine ?? "끝났어요", tool: nil, runningCount: 0, approvals: approvals,
                                                             startedAt: current.content.state.startedAt)
            Task { await current.end(ActivityContent(state: state, staleDate: nil), dismissalPolicy: .after(.now.addingTimeInterval(20 * 60))) }
            unregister(id)
            self.current = nil
            lastState = nil
        }
    }

    /// Sends each push token of the activity to the server (`POST dev/activity`). Failures (409 no_push, offline) are quiet.
    private func watchToken(_ activity: Activity<AgentActivityAttributes>) {
        tokenWatch?.cancel()
        tokenWatch = Task { [weak self] in
            for await token in activity.pushTokenUpdates {
                guard !Task.isCancelled else { return }
                await self?.register(activity, token: token)
            }
        }
    }

    private func register(_ activity: Activity<AgentActivityAttributes>, token: Data) async {
        guard let client = client() else { return }
        let state = activity.content.state
        let body: [String: JSONValue] = [
            "sessionId": .string(activity.attributes.sessionId),
            "token": .string(token.map { String(format: "%02x", $0) }.joined()),
            "title": .string(state.title), "vendor": .string(state.vendor),
            "startedAt": .number(state.startedAt.timeIntervalSince1970.rounded()),
        ]
        let _: OKResponse? = try? await client.post("dev/activity", json: body)
    }

    /// The app ended the activity (or moved it to another session): the server stops pushing for it.
    private func unregister(_ sessionId: String) {
        tokenWatch?.cancel()
        tokenWatch = nil
        guard let client = client() else { return }
        Task { let _: OKResponse? = try? await client.post("dev/activity/end", json: ["sessionId": .string(sessionId)]) }
    }
}

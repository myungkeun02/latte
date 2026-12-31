import SwiftUI
import StudioCore

/// Top-level navigation: exactly four sections shared by the iPhone tab bar, the Mac / iPad sidebar,
/// ⌘1…⌘4, Quick Open and `axstudio://` deep links (keys match `DesktopNavigationMap`).
enum AppSection: String, CaseIterable, Identifiable, Hashable {
    case latte, dev, inbox, fleet

    var id: String { rawValue }
    static let tabs: [AppSection] = allCases

    var title: String {
        switch self {
        case .latte: "라떼"
        case .dev: "개발"
        case .inbox: "확인 필요"
        case .fleet: "플릿 & 사용량"
        }
    }

    /// Short label for the compact iPhone tab bar.
    var tabTitle: String {
        switch self {
        case .fleet: "플릿"
        default: title
        }
    }

    var symbol: String {
        switch self {
        case .latte: "sparkles"
        case .dev: "chevron.left.forwardslash.chevron.right"
        case .inbox: "tray.full.fill"
        case .fleet: "cpu"
        }
    }

    /// ⌘1…⌘4 key equivalent.
    var shortcutDigit: Character {
        switch self {
        case .latte: "1"
        case .dev: "2"
        case .inbox: "3"
        case .fleet: "4"
        }
    }

    var shortcutLabel: String { "⌘\(shortcutDigit)" }

    /// Resolves a canonical section key or one of its legacy aliases (`home`, `approvals`, `usage`, `more` …).
    init?(sectionKey key: String) {
        if let exact = AppSection(rawValue: key) { self = exact; return }
        switch DesktopRouteParser.parse(host: key, pathId: "") {
        case .section(let canonical):
            guard let s = AppSection(rawValue: canonical) else { return nil }
            self = s
        case .room: self = .latte
        case .dev: self = .dev
        case .usage: self = .fleet
        default: return nil
        }
    }
}

/// Settings categories inside the redesigned Settings / Fleet view (backwards-compatible with legacy `FleetTab` anchors).
enum FleetTab: String, CaseIterable, Identifiable, Hashable {
    case connection, models, usage, general, hosts

    var id: String { rawValue }

    /// The four modern settings categories shown in the sidebar / grouped list.
    static let settingsCategories: [FleetTab] = [.connection, .models, .usage, .general]

    /// Maps legacy tab anchors (`.hosts`) onto one of the 4 modern categories.
    var canonicalCategory: FleetTab {
        switch self {
        case .hosts: .connection
        default: self
        }
    }

    var title: String {
        switch self {
        case .connection, .hosts: "연결 & 원격"
        case .models: "AI 모델 & CLI"
        case .usage: "사용량 & 한도"
        case .general: "일반 & 알림"
        }
    }

    var shortTitle: String { title }

    var subtitle: String {
        switch self {
        case .connection, .hosts: "Cloud Relay · Tailscale · QR 페어링 · 데몬"
        case .models: "CLI 버전 · 멀티모델 오케스트레이션"
        case .usage: "5시간 · 7일 한도 · 오늘 토큰 사용량"
        case .general: "알림 · 워크스페이스 · 단축키 · 앱 정보"
        }
    }

    var symbol: String {
        switch self {
        case .connection, .hosts: "network"
        case .models: "cpu"
        case .usage: "gauge.with.dots.needle.67percent"
        case .general: "slider.horizontal.3"
        }
    }
}

/// Navigation state, including Handoff between Mac and iPhone and deep links.
@MainActor @Observable
final class Router {
    var section: AppSection
    /// Latte room id shown in the 라떼 section (`""` = the Dev-Only Latte Control Tower).
    var room: String?
    var devSession: String?
    /// Optional panel/tab deep-link target (`preview`, `terminal`, `diff`) from `axstudio://dev/<id>?panel=...`.
    var devPanel: String?
    /// Selected settings category inside 설정 & 플릿.
    var fleetTab: FleetTab = .connection
    var showPairing = false
    var usageAnchor: String?
    /// Incremented on route navigation so feature views dismiss any local modal sheets that would block the destination.
    var sheetDismissToken = 0
    /// Overlay state for unified usage screen & per-provider account roster (shared with StudioCore tests).
    var usageOverlays = UsageOverlayRouteState()
    var showUsage: Bool {
        get { usageOverlays.showUsage }
        set { usageOverlays.showUsage = newValue }
    }
    var showUsageRoster: Bool {
        get { usageOverlays.showUsageRoster }
        set { usageOverlays.showUsageRoster = newValue }
    }
    var usageRosterFocusedFamily: UsageProviderFamily? {
        get { usageOverlays.focusedFamily }
        set { usageOverlays.focusedFamily = newValue }
    }
    var dismissUsageNonce: Int { usageOverlays.dismissUsageNonce }
    var dismissRosterNonce: Int { usageOverlays.dismissRosterNonce }
    var dismissOtherModalsNonce: Int { usageOverlays.dismissOtherModalsNonce }
    var usageRequestNonce: Int { usageOverlays.usageRequestNonce }
    var rosterRequestNonce: Int { usageOverlays.rosterRequestNonce }
    /// Tracks open sidebar/status-bar popover instances per window/scene so closing a secondary window
    /// never clears the active window's popover state.
    var openSidebarPopoverIds: Set<UUID> = []
    var isSidebarRosterPopoverOpen: Bool { !openSidebarPopoverIds.isEmpty }
    /// Tracks open per-window/per-scene UsageScreen sheets (macOS + iPadOS multi-scene) so
    /// `axstudio://usage-roster` defers cleanly until dismissal and only one scene presents a sheet.
    var openUsageSheetIds: Set<UUID> = []
    var isLocalUsageSheetOpen: Bool { !openUsageSheetIds.isEmpty }
    /// Tracks open per-scene compact roster sheets (`TabRoot`).
    var openCompactRosterSheetIds: Set<UUID> = []
    var isAnyRosterOpen: Bool { !openSidebarPopoverIds.isEmpty || !openCompactRosterSheetIds.isEmpty }
    /// Tracks open non-usage local modals (e.g. iPhone Quick Open) so deep links dismiss them before presenting.
    var openOtherModalIds: Set<UUID> = []
    var isOtherModalOpen: Bool { !openOtherModalIds.isEmpty }
    /// Optional target scene ID when an in-app button requests a sheet/roster, ensuring only the originating
    /// window/scene opens it on macOS and iPadOS multi-window. Nil for external deep links.
    var usageTargetSceneId: UUID? = nil

    /// iPhone: screens open that need the whole height (terminal, full-screen preview); the floating tab bar steps aside.
    var fullHeightScreens = 0
    /// Desktop / iPad per-window UI command triggers (keeps multi-window / Stage Manager scenes isolated).
    var showQuickOpen = false
    var searchTrigger = 0
    var refreshTrigger = 0
    var inspectorToggleTrigger = 0
    var sidebarToggleTrigger = 0
    var newPrimaryTrigger = 0
    var voiceInputTrigger = 0
    /// Reflects whether `DevSessionView`'s trailing inspector panel is currently open in this window.
    var devInspectorOpen = false
    /// Consumable flags so navigating from another section mounts the target view and still opens/focuses it.
    var pendingNewDevSession = false
    var pendingFocusComposer = false
    /// ⌃⌘1…3: split-workspace preset requested for the active Dev session (consumed by `DevSessionView`).
    var devLayoutRequest: DevWorkspacePreset?
    var devLayoutNonce = 0

    /// Presets bound to ⌃⌘1, ⌃⌘2, ⌃⌘3.
    static let devLayoutShortcuts: [DevWorkspacePreset] = [.singleChat, .chatDiff, .chatDiffPreview]

    init(isPrimaryWindow: Bool = false) {
        self.section = isPrimaryWindow ? Self.launchSection : .latte
        #if DEBUG
        if isPrimaryWindow, let sid = DevListSelectionGuard.validSessionId(Self.debugArgValue("-ax.devSession")) {
            self.section = .dev
            self.devSession = sid
        }
        #endif
    }

    static let roomActivity = "dev.axstudio.latte"
    static let devActivity = "dev.axstudio.dev"

    // MARK: Navigation

    private func beginNavigation() {
        dismissUsageOverlays()
        sheetDismissToken += 1
    }

    func open(section next: AppSection) {
        beginNavigation()
        if next == .latte && section != .latte { room = nil }
        section = next
    }

    /// `""` opens the Latte Control Tower; any other id opens that room inside the 라떼 section.
    func open(room: String) {
        beginNavigation()
        section = .latte
        self.room = room.isEmpty ? nil : room
    }

    func open(dev id: String) {
        guard let validId = DevListSelectionGuard.validSessionId(id) else { return }
        beginNavigation()
        section = .dev
        devSession = validId
    }

    /// Opens a Dev session from anywhere (Inbox, Latte, Fleet, notifications).
    func openDev(_ id: String) { open(dev: id) }

    func openDevList() {
        beginNavigation()
        section = .dev
        devSession = nil
    }

    func openInbox() { open(section: .inbox) }

    func openFleet(_ tab: FleetTab? = nil) {
        if let tab { fleetTab = tab }
        open(section: .fleet)
    }

    /// ⌘N from any section that has no primary "new" item lands on a fresh Dev session sheet.
    func openNewDevSession() {
        beginNavigation()
        section = .dev
        pendingNewDevSession = true
    }

    /// ⌃⌘1…3: applies a split-workspace preset to the Dev session on screen.
    func requestDevLayout(_ preset: DevWorkspacePreset) {
        guard section == .dev, devSession != nil else { return }
        devLayoutRequest = preset
        devLayoutNonce += 1
    }

    func openUsage(anchor: String? = nil, inScene sceneId: UUID? = nil) {
        sheetDismissToken += 1
        usageAnchor = anchor
        openUsageScreen(inScene: sceneId)
    }

    /// Navigate using a canonical section key (`DesktopNavigationMap`) or a legacy alias.
    func open(sectionKey: String) {
        guard let s = AppSection(sectionKey: sectionKey) else { return }
        if s == .latte { open(room: "") } else { open(section: s) }
    }

    /// Current target suitable for "새 창에서 열기" (multi-window / Stage Manager / External Display).
    var currentDetachedTarget: DetachedWindowTarget {
        if section == .latte, let room, !room.isEmpty { return .room(room) }
        return DesktopRouteParser.detachedTarget(sectionKey: section.rawValue, showTerminal: false, room: room, devSession: devSession)
    }

    /// Handles ⌘N for the active screen (shared by SplitRoot and menu-bar fallback when FocusedValue is nil).
    func triggerNewPrimary() {
        switch section {
        case .latte: pendingFocusComposer = true
        case .dev, .inbox, .fleet: openNewDevSession()
        }
    }

    // MARK: Usage overlays

    /// Dismisses all usage sheets, roster popovers/sheets, other modals, and pending handoffs across scenes.
    func dismissUsageOverlays() {
        usageTargetSceneId = nil
        usageOverlays.dismissAllOverlays()
    }

    /// Unified entry point for opening `UsageScreen` as an overlay from buttons (`DevFleetStrip`, `UsageChipsBar`, etc.).
    func openUsageScreen(inScene sceneId: UUID? = nil) {
        usageTargetSceneId = sceneId
        let hasLocalUsageInTarget = sceneId.map { openUsageSheetIds.contains($0) } ?? isLocalUsageSheetOpen
        usageOverlays.applyDeepLinkHost(
            "usage",
            hasActiveLocalRosterPopover: isAnyRosterOpen,
            hasActiveLocalUsageSheet: hasLocalUsageInTarget,
            hasActiveOtherModal: isOtherModalOpen
        )
        if !usageOverlays.showUsage && usageOverlays.pendingOverlay == nil {
            usageTargetSceneId = nil
        }
    }

    /// Unified entry point for opening the account roster sheet/popover from an in-app chip tap.
    func openUsageRoster(family: UsageProviderFamily?, inScene sceneId: UUID? = nil) {
        usageTargetSceneId = sceneId
        let hasLocalUsageInTarget = sceneId.map { openUsageSheetIds.contains($0) } ?? isLocalUsageSheetOpen
        usageOverlays.applyDeepLinkHost(
            "usage-roster",
            hasActiveLocalRosterPopover: isAnyRosterOpen,
            hasActiveLocalUsageSheet: hasLocalUsageInTarget,
            hasActiveOtherModal: isOtherModalOpen
        )
        if !usageOverlays.showUsageRoster && usageOverlays.pendingOverlay == nil {
            usageTargetSceneId = nil
        }
        usageOverlays.focusedFamily = family
    }

    // MARK: Launch

    /// First run lands on 개발. Debug builds only: `-ax.section inbox` opens straight on a screen (screenshots on simulators nobody can tap).
    static var launchSection: AppSection {
        #if DEBUG
        (debugArgValue("-ax.section") ?? UserDefaults.standard.string(forKey: "ax.section"))
            .flatMap { AppSection(sectionKey: $0) } ?? .dev
        #else
        .dev
        #endif
    }

    /// Reads a `-flag value` launch argument strictly from `ProcessInfo.processInfo.arguments` (never persistent UserDefaults).
    static func debugArgValue(_ flag: String) -> String? {
        #if DEBUG
        let args = ProcessInfo.processInfo.arguments
        guard let idx = args.firstIndex(of: flag), idx + 1 < args.count else { return nil }
        return args[idx + 1]
        #else
        return nil
        #endif
    }

    // MARK: Deep links

    /// `axstudio://latte`, `dev/<id>`, `inbox`, `fleet`, `usage`, `usage-roster`, `room/<id>`, `quick-open`, `pair?…`.
    func handle(_ url: URL, store: AppStore) -> PairLink? {
        if let link = PairLink(string: url.absoluteString), url.host == "pair" || url.path.contains("pair") {
            usageTargetSceneId = nil
            usageOverlays.dismissUsageOverlaysOnly()
            sheetDismissToken += 1
            return link
        }
        let id = Self.pathId(url)
        let host = url.host?.lowercased()
        if host == "usage-roster" {
            usageTargetSceneId = nil
            sheetDismissToken += 1
            usageOverlays.applyDeepLinkHost(
                "usage-roster",
                hasActiveLocalRosterPopover: isAnyRosterOpen,
                hasActiveLocalUsageSheet: isLocalUsageSheetOpen,
                hasActiveOtherModal: isOtherModalOpen
            )
            return nil
        }
        switch DesktopRouteParser.parse(host: host, pathId: id) {
        case .room(let roomId):
            open(room: roomId)
        case .dev(let devId):
            let validDevId = DevListSelectionGuard.validSessionId(devId)
            let panel = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "panel" }?.value
            devPanel = validDevId == nil ? nil : panel
            if let validDevId { open(dev: validDevId) } else { openDevList() }
        case .section(let key):
            if key == "fleet", let tab = Self.fleetTab(forHost: host, pathId: id) { fleetTab = tab }
            open(sectionKey: key)
        case .usage(let anchor):
            fleetTab = .usage
            open(section: .fleet)
            usageAnchor = anchor
        case .quickOpen:
            usageTargetSceneId = nil
            usageOverlays.dismissUsageOverlaysOnly()
            showQuickOpen = true
        case .unknown:
            break
        }
        return nil
    }

    /// `axstudio://fleet/hosts`, `axstudio://nodes`, `axstudio://settings` → the matching settings category.
    static func fleetTab(forHost host: String?, pathId: String) -> FleetTab? {
        if let tab = FleetTab(rawValue: pathId.lowercased()) { return tab.canonicalCategory }
        switch host {
        case "nodes": return .connection
        case "settings": return .connection
        case "models": return .models
        default: return nil
        }
    }

    /// Everything after `scheme://host/`, decoded once. Ids such as `build-node/studio:…` carry an encoded `/`,
    /// and a bridged NSURL splits `pathComponents` on it, so read the raw string instead.
    static func pathId(_ url: URL) -> String {
        let s = url.absoluteString
        guard let r = s.range(of: "://") else { return "" }
        var rest = s[r.upperBound...]
        if let q = rest.firstIndex(where: { $0 == "?" || $0 == "#" }) { rest = rest[..<q] }
        guard let slash = rest.firstIndex(of: "/") else { return "" }
        let raw = String(rest[rest.index(after: slash)...])
        return raw.removingPercentEncoding ?? raw
    }

    func handoff(_ activity: NSUserActivity) {
        if activity.activityType == Self.roomActivity, let room = activity.userInfo?["room"] as? String { open(room: room) }
        if activity.activityType == Self.devActivity, let id = DevListSelectionGuard.validSessionId(activity.userInfo?["session"] as? String) { open(dev: id) }
    }
}

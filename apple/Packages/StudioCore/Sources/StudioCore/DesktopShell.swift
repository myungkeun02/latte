import CoreGraphics
import Foundation

/// Pure layout calculations for the Mac / iPad desktop shell across portrait, landscape,
/// Split View (1/3, 1/2), Slide Over, Stage Manager, and external displays.
public enum DesktopLayoutMetrics {
    public enum ShellMode: Equatable, Sendable {
        case compactTabs
        case splitSidebar
    }

    public static func shellMode(isMac: Bool, isCompactWidth: Bool) -> ShellMode {
        if isMac { return .splitSidebar }
        return isCompactWidth ? .compactTabs : .splitSidebar
    }

    /// Keep the primary sidebar persistently visible beside content on landscape iPad, wide Stage Manager,
    /// external displays, and Mac. Narrow regular windows (e.g. iPad 13" 1/2 split ~678pt or 11" portrait ~834pt)
    /// start with detail-first so content isn't crushed by a 260pt sidebar.
    public static func preferPersistentSidebar(containerWidth: CGFloat, isMac: Bool) -> Bool {
        isMac || containerWidth >= 960
    }

    /// Dev split (session list | active session) needs enough detail width for both columns to stay readable
    /// (≥300pt list + ≥560pt session transcript; keeps 13" iPad portrait 776pt in clean 2-column sidebar + stack).
    public static func devUseSideBySide(detailWidth: CGFloat, isMac: Bool) -> Bool {
        isMac || detailWidth >= 860
    }

    /// Responsive list column width inside Dev split: avoids squeezing the transcript on iPad / Mac,
    /// and tightens slightly when the trailing inspector is open on narrower desktop windows.
    public static func devListColumnWidth(detailWidth: CGFloat, inspectorOpen: Bool = false) -> CGFloat {
        if inspectorOpen && detailWidth < 1200 {
            return min(260, max(240, (detailWidth * 0.24).rounded()))
        }
        return min(360, max(280, (detailWidth * 0.34).rounded()))
    }

    /// Default width for the trailing DevPanel (변경·PR·미리보기) on Mac: scales smoothly from 300pt to 480pt
    /// as the window grows, while reserving at least 360pt for the transcript on narrow windows.
    public static func devPanelWidth(detailWidth: CGFloat, hasListColumn: Bool = true) -> CGFloat {
        let list = hasListColumn ? devListColumnWidth(detailWidth: detailWidth, inspectorOpen: true) : 0
        let available = max(0, detailWidth - list)
        let cap = devPanelMaxWidth(detailWidth: detailWidth, hasListColumn: hasListColumn)
        return min(cap, min(480, max(280, (available * 0.38).rounded())))
    }

    /// Maximum draggable width for the trailing DevPanel on Mac: keeps at least 360pt for the transcript column.
    public static func devPanelMaxWidth(detailWidth: CGFloat, hasListColumn: Bool = true) -> CGFloat {
        let list = hasListColumn ? devListColumnWidth(detailWidth: detailWidth, inspectorOpen: true) : 0
        let available = max(0, detailWidth - list)
        return max(280, min(560, (available - 360).rounded()))
    }

    /// KPI grid columns inside DevOverview: 4 on wide desktop/landscape, 2 on portrait/split.
    public static func devOverviewColumns(width: CGFloat) -> Int {
        width >= 680 ? 4 : 2
    }

    /// Inspector column ideal width scales gently up for external displays.
    public static func inspectorIdealWidth(containerWidth: CGFloat) -> CGFloat {
        if containerWidth >= 1400 { return 400 }
        if containerWidth >= 1000 { return 360 }
        return 320
    }

    /// Whether a screen should show a side-by-side inspector panel instead of a modal sheet.
    public static func useInspectorPanel(isCompactWidth: Bool, width: CGFloat, isMac: Bool) -> Bool {
        isMac || (!isCompactWidth && width >= 720)
    }

    /// Pure presentation state for `TodoBoardScreen` detail (trailing inspector on wide iPad/Mac vs modal sheet on compact).
    public struct TodoDetailPresentation: Equatable, Sendable {
        public var showInspector: Bool
        public var showSheet: Bool
        public init(showInspector: Bool, showSheet: Bool) {
            self.showInspector = showInspector
            self.showSheet = showSheet
        }
    }

    public static func todoDetailPresentation(useInspector: Bool, hasSelection: Bool) -> TodoDetailPresentation {
        guard hasSelection else { return TodoDetailPresentation(showInspector: false, showSheet: false) }
        return TodoDetailPresentation(showInspector: useInspector, showSheet: !useInspector)
    }

    /// Pure enablement flags for desktop/iPad menu commands (`⌘N`, `⌘F`, `⌘R`, `⌥⌘S`, `⌥⌘I`) so unsupported shortcuts
    /// are greyed out and hidden from Quick Open across compact tabs, split views, and single-pane detached windows.
    public struct CommandCapabilities: Equatable, Sendable {
        public var canNewItem: Bool
        public var canSearch: Bool
        public var canRefresh: Bool
        public var canToggleSidebar: Bool
        public var canToggleInspector: Bool

        public init(canNewItem: Bool, canSearch: Bool, canRefresh: Bool = true, canToggleSidebar: Bool, canToggleInspector: Bool) {
            self.canNewItem = canNewItem
            self.canSearch = canSearch
            self.canRefresh = canRefresh
            self.canToggleSidebar = canToggleSidebar
            self.canToggleInspector = canToggleInspector
        }

        public static func resolve(
            sectionKey: String,
            showTerminal: Bool,
            isCompact: Bool,
            inRoom: Bool,
            hasDevSession: Bool,
            isSingleDevSession: Bool = false,
            canToggleSidebar: Bool,
            isCalendarWide: Bool,
            useTodoInspector: Bool = true
        ) -> CommandCapabilities {
            let sidebar = isCompact ? false : canToggleSidebar
            if showTerminal {
                return CommandCapabilities(canNewItem: false, canSearch: false, canRefresh: false, canToggleSidebar: sidebar, canToggleInspector: false)
            }
            if isSingleDevSession {
                return CommandCapabilities(canNewItem: false, canSearch: false, canRefresh: true, canToggleSidebar: sidebar, canToggleInspector: true)
            }
            switch sectionKey {
            case "latte":
                return CommandCapabilities(
                    canNewItem: true,
                    canSearch: !isCompact,
                    canRefresh: true,
                    canToggleSidebar: sidebar,
                    canToggleInspector: false
                )
            case "inbox", "fleet":
                return CommandCapabilities(
                    canNewItem: true,
                    canSearch: false,
                    canRefresh: true,
                    canToggleSidebar: sidebar,
                    canToggleInspector: false
                )
            case "home":
                return CommandCapabilities(
                    canNewItem: true,
                    canSearch: !isCompact,
                    canRefresh: true,
                    canToggleSidebar: sidebar,
                    canToggleInspector: !isCompact
                )
            case "rooms":
                return CommandCapabilities(
                    canNewItem: isCompact ? inRoom : true,
                    canSearch: !isCompact,
                    canRefresh: isCompact ? inRoom : true,
                    canToggleSidebar: sidebar,
                    canToggleInspector: !isCompact
                )
            case "dev":
                return CommandCapabilities(
                    canNewItem: true,
                    canSearch: true,
                    canRefresh: true,
                    canToggleSidebar: sidebar,
                    canToggleInspector: hasDevSession
                )
            case "todos":
                return CommandCapabilities(
                    canNewItem: true,
                    canSearch: true,
                    canRefresh: true,
                    canToggleSidebar: sidebar,
                    canToggleInspector: !isCompact && useTodoInspector
                )
            case "calendar":
                return CommandCapabilities(
                    canNewItem: true,
                    canSearch: false,
                    canRefresh: true,
                    canToggleSidebar: sidebar,
                    canToggleInspector: !isCompact && isCalendarWide
                )
            case "ledger", "docs", "mail":
                return CommandCapabilities(
                    canNewItem: false,
                    canSearch: true,
                    canRefresh: true,
                    canToggleSidebar: sidebar,
                    canToggleInspector: false
                )
            case "more":
                return CommandCapabilities(
                    canNewItem: false,
                    canSearch: true,
                    canRefresh: true,
                    canToggleSidebar: sidebar,
                    canToggleInspector: false
                )
            case "approvals":
                return CommandCapabilities(
                    canNewItem: false,
                    canSearch: false,
                    canRefresh: true,
                    canToggleSidebar: sidebar,
                    canToggleInspector: false
                )
            default:
                return CommandCapabilities(
                    canNewItem: false,
                    canSearch: false,
                    canRefresh: false,
                    canToggleSidebar: sidebar,
                    canToggleInspector: false
                )
            }
        }
    }

    /// Pure routing resolution for compact iPhone / 1/3 Split View `TabRoot` when navigating to non-tab sections.
    public struct CompactTabRouteOutcome: Equatable, Sendable {
        public enum Sheet: Equatable, Sendable { case approvals, mail }
        public var selectedTabKey: String
        public var openSheet: Sheet?
        public var showDocs: Bool
        public var showTodos: Bool

        public init(selectedTabKey: String, openSheet: Sheet? = nil, showDocs: Bool = false, showTodos: Bool = false) {
            self.selectedTabKey = selectedTabKey
            self.openSheet = openSheet
            self.showDocs = showDocs
            self.showTodos = showTodos
        }
    }

    public static func resolveCompactTabRoute(targetSectionKey: String, lastTabKey: String) -> CompactTabRouteOutcome {
        let primaryTabs: Set<String> = ["home", "rooms", "ledger", "dev", "calendar", "more"]
        if primaryTabs.contains(targetSectionKey) {
            return CompactTabRouteOutcome(selectedTabKey: targetSectionKey)
        }
        switch targetSectionKey {
        case "approvals":
            return CompactTabRouteOutcome(selectedTabKey: lastTabKey, openSheet: .approvals)
        case "mail":
            return CompactTabRouteOutcome(selectedTabKey: lastTabKey, openSheet: .mail)
        case "docs":
            return CompactTabRouteOutcome(selectedTabKey: "more", showDocs: true, showTodos: false)
        case "todos":
            return CompactTabRouteOutcome(selectedTabKey: "more", showDocs: false, showTodos: true)
        default:
            return CompactTabRouteOutcome(selectedTabKey: lastTabKey)
        }
    }

    /// Pure single-tick decision for compact `TabRoot` combining `section`, `showTerminal`, and `sheetDismissToken`
    /// so opening a modal section (`approvals`/`mail`/`terminal`) is never cancelled by its own `sheetDismissToken` bump
    /// or wiped by the immediate self-reset tick (`router.section = lastTab`) before `onDismiss` runs.
    public enum CompactTabRouteAction: Equatable, Sendable {
        case presentTerminal
        case routeNonTab(CompactTabRouteOutcome)
        case selectPrimaryTab(tabKey: String, dismissSheet: Bool, clearQueuedSheet: Bool)
    }

    public static func resolveCompactTabTick(
        sectionKey: String,
        showTerminal: Bool,
        dismissTokenChanged: Bool,
        lastTabKey: String
    ) -> CompactTabRouteAction {
        if showTerminal {
            return .presentTerminal
        }
        let primaryTabs: Set<String> = ["home", "rooms", "ledger", "dev", "calendar", "more"]
        if !primaryTabs.contains(sectionKey) {
            return .routeNonTab(resolveCompactTabRoute(targetSectionKey: sectionKey, lastTabKey: lastTabKey))
        }
        return .selectPrimaryTab(
            tabKey: sectionKey,
            dismissSheet: dismissTokenChanged,
            clearQueuedSheet: dismissTokenChanged || sectionKey != lastTabKey
        )
    }

    /// True when a section key opens as a modal sheet on compact iPhone (`TabRoot`) rather than switching tabs.
    public static func isCompactModalSection(_ sectionKey: String) -> Bool {
        switch resolveCompactTabTick(
            sectionKey: sectionKey,
            showTerminal: sectionKey == "terminal",
            dismissTokenChanged: false,
            lastTabKey: "home"
        ) {
        case .presentTerminal:
            return true
        case .routeNonTab(let outcome):
            return outcome.openSheet != nil
        case .selectPrimaryTab:
            return false
        }
    }

    /// Calendar right panel width beside the month/week/day grid.
    public static func calendarSideWidth(width: CGFloat) -> CGFloat {
        min(340, max(280, (width * 0.34).rounded()))
    }

    /// Spending left overview column width beside the entries list.
    public static func spendingOverviewWidth(width: CGFloat) -> CGFloat {
        min(400, max(320, (width * 0.40).rounded()))
    }

    /// Docs 3-column (모음 | 목록 | 읽기) vs 2-column (목록 | 읽기) vs compact stack.
    public enum DocsLayout: Equatable, Sendable {
        case compact
        case twoColumn
        case threeColumn
    }

    public static func docsLayout(isCompactWidth: Bool, width: CGFloat) -> DocsLayout {
        if isCompactWidth || width < 640 { return .compact }
        if width >= 1040 { return .threeColumn }
        return .twoColumn
    }
}

/// Target for opening a dedicated secondary window (iPad Stage Manager / Split View / External Display & Mac).
public enum DetachedWindowTarget: Codable, Hashable, Sendable {
    case room(String)
    case devSession(String)
    case section(String)

    public var fallbackTitle: String {
        switch self {
        case .room(let id): id.isEmpty ? "라떼" : id
        case .devSession: "개발 세션"
        case .section(let raw): DesktopNavigationMap.entry(forSectionKey: raw)?.title ?? "AX DevStudio"
        }
    }

    /// Deep-link URL used to hand this target to a newly launched main window via `PendingRoute`.
    public var deepLinkURL: String {
        let enc: (String) -> String = { $0.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "" }
        switch self {
        case .room(let id): return "axstudio://room/\(enc(id))"
        case .devSession(let id): return "axstudio://dev/\(enc(id))"
        case .section(let raw): return "axstudio://\(raw)"
        }
    }
}

/// Canonical desktop sidebar ordering & ⌘1…9 / ⌘0 keyboard shortcuts shared by Mac and iPad.
public struct DesktopNavEntry: Identifiable, Hashable, Sendable {
    public var id: String { key }
    /// Matches `AppSection.rawValue` or `"terminal"`.
    public var key: String
    public var title: String
    public var symbol: String
    /// Single digit character "1"…"9" or "0".
    public var shortcutDigit: String
    public var aliases: [String]
    public var requiredView: String?

    public init(key: String, title: String, symbol: String, shortcutDigit: String, aliases: [String], requiredView: String? = nil) {
        self.key = key
        self.title = title
        self.symbol = symbol
        self.shortcutDigit = shortcutDigit
        self.aliases = aliases
        self.requiredView = requiredView
    }
}

public enum DesktopNavigationMap {
    public static let allEntries: [DesktopNavEntry] = [
        DesktopNavEntry(key: "latte", title: "라떼", symbol: "cup.and.saucer.fill", shortcutDigit: "1", aliases: ["latte", "home", "chat", "control", "컨트롤 타워", "대화"]),
        DesktopNavEntry(key: "dev", title: "개발", symbol: "chevron.left.forwardslash.chevron.right", shortcutDigit: "2", aliases: ["dev", "studio", "code", "세션", "에이전트"]),
        DesktopNavEntry(key: "inbox", title: "확인 필요", symbol: "tray.full.fill", shortcutDigit: "3", aliases: ["inbox", "approvals", "attention", "cards", "승인", "알림"]),
        DesktopNavEntry(key: "fleet", title: "플릿 & 사용량", symbol: "cpu", shortcutDigit: "4", aliases: ["fleet", "usage", "nodes", "settings", "사용량", "노드", "설정"]),
    ]

    public static func visibleEntries(capabilities: Capabilities) -> [DesktopNavEntry] {
        allEntries.filter { entry in
            guard let req = entry.requiredView else { return true }
            return capabilities.hasView(req)
        }
    }

    public static func entry(forSectionKey key: String) -> DesktopNavEntry? {
        allEntries.first { $0.key == key }
    }

    public static func entry(forShortcutDigit digit: String, capabilities: Capabilities) -> DesktopNavEntry? {
        visibleEntries(capabilities: capabilities).first { $0.shortcutDigit == digit }
    }
}

/// Quick Open (⌘K) result item across sections, rooms, dev sessions, and desktop actions.
public struct QuickOpenItem: Identifiable, Hashable, Sendable {
    public enum Category: String, Hashable, Sendable, CaseIterable {
        case section = "화면"
        case room = "방"
        case devSession = "개발 세션"
        case action = "빠른 동작"
    }

    public enum Destination: Hashable, Sendable {
        case section(String)
        case room(String)
        case devSession(String)
        case action(ActionKind)
    }

    public enum ActionKind: String, Hashable, Sendable {
        case newDevSession
        case openLatte
        case openApprovals
        case refresh
        case toggleSidebar
        case toggleInspector
        case openCurrentInNewWindow
    }

    public var id: String
    public var category: Category
    public var title: String
    public var subtitle: String?
    public var symbol: String
    public var badge: String?
    public var shortcutHint: String?
    public var urgent: Bool
    public var destination: Destination

    public init(
        id: String,
        category: Category,
        title: String,
        subtitle: String? = nil,
        symbol: String,
        badge: String? = nil,
        shortcutHint: String? = nil,
        urgent: Bool = false,
        destination: Destination
    ) {
        self.id = id
        self.category = category
        self.title = title
        self.subtitle = subtitle
        self.symbol = symbol
        self.badge = badge
        self.shortcutHint = shortcutHint
        self.urgent = urgent
        self.destination = destination
    }
}

public enum QuickOpenEngine {
    public static func items(
        query: String,
        capabilities: Capabilities,
        channels: [Channel],
        unread: (String) -> Int,
        sessions: [DevSession],
        approvalCount: Int,
        assistantName: String = "라떼",
        canOpenNewWindow: Bool = true,
        canToggleSidebar: Bool = true,
        canToggleInspector: Bool = true,
        canRefresh: Bool = true,
        sidebarShortcutHint: String = "⌥⌘S",
        limit: Int = 30
    ) -> [QuickOpenItem] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        struct Scored {
            var item: QuickOpenItem
            var score: Int
            var tieOrder: Int
        }

        var scored: [Scored] = []
        var order = 0

        // 1. Sections
        for entry in DesktopNavigationMap.visibleEntries(capabilities: capabilities) {
            let title = entry.key == "latte" ? assistantName : entry.title
            let badge: String? = switch entry.key {
            case "inbox": approvalCount > 0 ? "\(approvalCount)" : nil
            case "latte": unread("") > 0 ? "\(unread(""))" : nil
            default: nil
            }
            let haystacks = [title, entry.key] + entry.aliases
            if let s = matchScore(query: q, primary: title, secondary: haystacks) {
                let dest: QuickOpenItem.Destination = entry.key == "latte" ? .room("") : .section(entry.key)
                let item = QuickOpenItem(
                    id: "sec-\(entry.key)",
                    category: .section,
                    title: title,
                    subtitle: nil,
                    symbol: entry.symbol,
                    badge: badge,
                    shortcutHint: "⌘\(entry.shortcutDigit)",
                    urgent: entry.key == "inbox" && approvalCount > 0,
                    destination: dest
                )
                scored.append(Scored(item: item, score: s + (q.isEmpty ? 300 : 10), tieOrder: order))
                order += 1
            }
        }

        // 2. Team Rooms
        for ch in channels where !ch.isMain {
            let u = unread(ch.id)
            let group = ch.groupName.trimmingCharacters(in: .whitespacesAndNewlines)
            let leader = ch.leader?.name.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let subtitle = [group.isEmpty ? nil : group, leader.isEmpty ? nil : leader].compactMap { $0 }.joined(separator: " · ")
            let haystacks = [ch.label, ch.id, ch.groupName, ch.leader?.name ?? ""]
            if let s = matchScore(query: q, primary: ch.label, secondary: haystacks) {
                let item = QuickOpenItem(
                    id: "room-\(ch.id)",
                    category: .room,
                    title: ch.label,
                    subtitle: subtitle.isEmpty ? nil : subtitle,
                    symbol: "bubble.left.and.bubble.right",
                    badge: u > 0 ? "\(u)" : nil,
                    urgent: u > 0,
                    destination: .room(ch.id)
                )
                let boost = u > 0 ? 45 : 0
                scored.append(Scored(item: item, score: s + (q.isEmpty ? 200 + boost : boost), tieOrder: order))
                order += 1
            }
        }

        // 3. Dev Sessions (precompute phase once before sorting, most urgent & recent first)
        let now = Date()
        let phasedSessions = sessions.map { s -> (session: DevSession, phase: DevPhase, rank: Int) in
            let p = s.phase(now: now)
            let rank = p == .needsYou ? 2 : (p.isLive ? 1 : 0)
            return (s, p, rank)
        }
        let sortedSessions = phasedSessions.sorted { a, b in
            if a.rank != b.rank { return a.rank > b.rank }
            return a.session.updatedAt > b.session.updatedAt
        }
        let candidateSessions = q.isEmpty ? Array(sortedSessions.prefix(80)) : sortedSessions
        for entry in candidateSessions {
            let s = entry.session
            let phase = entry.phase
            let subParts = [s.repoName.isEmpty ? nil : s.repoName, s.branch, s.host].compactMap { $0 }
            let haystacks = [s.title, s.repoName, s.branch ?? "", s.host, s.vendor.rawValue]
            if let score = matchScore(query: q, primary: s.title, secondary: haystacks) {
                let badge: String? = switch phase {
                case .needsYou: "확인 필요"
                case .working: "작업 중"
                case .rateLimited: "한도 대기"
                case .failed: "오류"
                default: nil
                }
                let item = QuickOpenItem(
                    id: "dev-\(s.id)",
                    category: .devSession,
                    title: s.title,
                    subtitle: subParts.isEmpty ? nil : subParts.joined(separator: " · "),
                    symbol: phase == .needsYou ? "hand.raised.fill" : "terminal",
                    badge: badge,
                    urgent: phase == .needsYou,
                    destination: .devSession(s.id)
                )
                let boost = phase == .needsYou ? 80 : (phase.isLive ? 50 : 0)
                scored.append(Scored(item: item, score: score + (q.isEmpty ? 150 + boost : boost), tieOrder: order))
                order += 1
            }
        }

        // 4. Quick Actions
        var actions: [(QuickOpenItem.ActionKind, String, String, String, [String])] = [
            (.newDevSession, "새 개발 세션 만들기", "plus.circle.fill", "⌘N", ["new", "session", "dev", "개발", "세션"]),
            (.openLatte, "\(assistantName)에게 바로 말하기", "cup.and.saucer.fill", "⇧⌘L", ["latte", "chat", "대화", "비서"]),
            (.openApprovals, "확인 필요 항목 보기", "tray.full.fill", "⌘3", ["inbox", "approval", "permission", "승인", "권한", "질문"]),
        ]
        if canRefresh {
            actions.append((.refresh, "지금 화면 새로고침", "arrow.clockwise", "⌘R", ["refresh", "reload", "새로고침"]))
        }
        if canToggleInspector {
            actions.append((.toggleInspector, "정보 패널 보기/숨기기", "sidebar.trailing", "⌥⌘I", ["inspector", "panel", "인스펙터", "정보", "패널"]))
        }
        if canToggleSidebar {
            actions.append((.toggleSidebar, "사이드바 보기/숨기기", "sidebar.leading", sidebarShortcutHint, ["sidebar", "사이드바"]))
        }
        if canOpenNewWindow {
            actions.append((.openCurrentInNewWindow, "현재 화면을 새 창에서 열기", "macwindow.badge.plus", "⌥⌘N", ["window", "stage", "새 창", "분할"]))
        }

        for (kind, title, sym, hint, aliases) in actions {
            if let s = matchScore(query: q, primary: title, secondary: [title] + aliases) {
                let item = QuickOpenItem(
                    id: "act-\(kind.rawValue)",
                    category: .action,
                    title: title,
                    subtitle: "빠른 동작",
                    symbol: sym,
                    shortcutHint: hint,
                    destination: .action(kind)
                )
                scored.append(Scored(item: item, score: s + (q.isEmpty ? 100 : 5), tieOrder: order))
                order += 1
            }
        }

        scored.sort { a, b in
            if a.score != b.score { return a.score > b.score }
            return a.tieOrder < b.tieOrder
        }
        return Array(scored.prefix(limit).map(\.item))
    }

    /// Returns nil when query does not match; higher score = better match.
    static func matchScore(query: String, primary: String, secondary: [String]) -> Int? {
        guard !query.isEmpty else { return 1 }
        let p = primary.lowercased()
        if p == query { return 1000 }
        if p.hasPrefix(query) { return 850 }
        if p.contains(query) { return 700 }
        var best: Int?
        for alt in secondary {
            let a = alt.lowercased()
            let candidate: Int?
            if a == query { candidate = 650 }
            else if a.hasPrefix(query) { candidate = 550 }
            else if a.contains(query) { candidate = 450 }
            else if isSubsequence(query, in: a) { candidate = 200 }
            else { candidate = nil }
            if let candidate { best = max(best ?? 0, candidate) }
        }
        if isSubsequence(query, in: p) { best = max(best ?? 0, 300) }
        return best
    }

    static func isSubsequence(_ needle: String, in haystack: String) -> Bool {
        guard !needle.isEmpty else { return true }
        var idx = haystack.startIndex
        for ch in needle {
            guard let found = haystack[idx...].firstIndex(of: ch) else { return false }
            idx = haystack.index(after: found)
        }
        return true
    }
}

/// Parsed deep-link route (`axstudio://...`) shared by `Router.handle(_:store:)` and tested in `StudioCoreTests`.
public enum DesktopDeepLink: Equatable, Sendable {
    case room(String)
    case dev(String?)
    case section(String)
    case usage(String?)
    case quickOpen
    case unknown
}

public enum DesktopRouteParser {
    public static func parse(host: String?, pathId: String) -> DesktopDeepLink {
        switch host {
        case "room": return .room(pathId)
        case "latte", "home": return .section("latte")
        case "dev": return .dev(pathId.isEmpty ? nil : pathId)
        case "inbox", "approvals", "attention": return .section("inbox")
        case "fleet", "nodes", "settings", "more": return .section("fleet")
        case "usage": return .usage(pathId.isEmpty ? nil : pathId)
        case "quick-open": return .quickOpen
        default: return .unknown
        }
    }

    public static func detachedTarget(sectionKey: String, showTerminal: Bool, room: String?, devSession: String?) -> DetachedWindowTarget {
        if showTerminal { return .section("dev") }
        switch sectionKey {
        case "latte", "home": return .room("")
        case "dev":
            if let id = devSession { return .devSession(id) }
            return .section("dev")
        default:
            return .section(sectionKey)
        }
    }

    /// Computes the next `activeTarget` for a detached window when its inner `Router` changes.
    /// Keeps `.section("dev")` intact when `devSession` changes so `DevRoot`'s split list is never unmounted.
    public static func syncDetachedTarget(
        current: DetachedWindowTarget,
        sectionKey: String,
        showTerminal: Bool,
        room: String?,
        devSession: String?
    ) -> DetachedWindowTarget {
        if showTerminal { return .section("terminal") }
        if current == .section("dev") && sectionKey == "dev" {
            return .section("dev")
        }
        return detachedTarget(sectionKey: sectionKey, showTerminal: false, room: room, devSession: devSession)
    }
}

/// In-room ⌘F message search across a room's timeline.
public enum RoomSearchMatcher {
    public static func matchingSeqs(in events: [AppEvent], query: String) -> [Int] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return [] }
        return events.compactMap { e in
            if let text = e.text, text.lowercased().contains(q) { return e.seq }
            if let summary = e.summary, summary.lowercased().contains(q) { return e.seq }
            if let note = e.note, note.lowercased().contains(q) { return e.seq }
            if let threadTitle = e.thread?.title, threadTitle.lowercased().contains(q) { return e.seq }
            if let author = e.author?.name, author.lowercased().contains(q) { return e.seq }
            if let task = e.task, task.lowercased().contains(q) { return e.seq }
            if let atts = e.attachments, atts.contains(where: { $0.name.lowercased().contains(q) }) { return e.seq }
            return nil
        }
    }
}

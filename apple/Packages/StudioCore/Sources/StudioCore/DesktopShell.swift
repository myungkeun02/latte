import CoreGraphics
import Foundation

public enum DesktopLayoutMetrics {
    public enum ShellMode: Equatable, Sendable { case compactTabs, splitSidebar }

    public static func shellMode(isMac: Bool, isCompactWidth: Bool) -> ShellMode {
        (isMac || !isCompactWidth) ? .splitSidebar : .compactTabs
    }
    public static func preferPersistentSidebar(containerWidth: CGFloat, isMac: Bool) -> Bool { isMac || containerWidth >= 960 }
    public static func devUseSideBySide(detailWidth: CGFloat, isMac: Bool) -> Bool { isMac || detailWidth >= 860 }
    public static func devListColumnWidth(detailWidth: CGFloat, inspectorOpen: Bool = false) -> CGFloat {
        (inspectorOpen && detailWidth < 1200)
            ? min(260, max(240, (detailWidth * 0.24).rounded()))
            : min(360, max(280, (detailWidth * 0.34).rounded()))
    }
    public static func devPanelWidth(detailWidth: CGFloat, hasListColumn: Bool = true) -> CGFloat {
        let available = max(0, detailWidth - (hasListColumn ? devListColumnWidth(detailWidth: detailWidth, inspectorOpen: true) : 0))
        return min(devPanelMaxWidth(detailWidth: detailWidth, hasListColumn: hasListColumn), min(480, max(280, (available * 0.38).rounded())))
    }
    public static func devPanelMaxWidth(detailWidth: CGFloat, hasListColumn: Bool = true) -> CGFloat {
        let available = max(0, detailWidth - (hasListColumn ? devListColumnWidth(detailWidth: detailWidth, inspectorOpen: true) : 0))
        return max(280, min(560, (available - 360).rounded()))
    }
    public static func devOverviewColumns(width: CGFloat) -> Int { width >= 680 ? 4 : 2 }
    public static func inspectorIdealWidth(containerWidth: CGFloat) -> CGFloat {
        containerWidth >= 1400 ? 400 : containerWidth >= 1000 ? 360 : 320
    }
    public static func useInspectorPanel(isCompactWidth: Bool, width: CGFloat, isMac: Bool) -> Bool {
        isMac || (!isCompactWidth && width >= 720)
    }
    public static func calendarSideWidth(width: CGFloat) -> CGFloat { min(340, max(280, (width * 0.34).rounded())) }
    public static func spendingOverviewWidth(width: CGFloat) -> CGFloat { min(400, max(320, (width * 0.40).rounded())) }

    public struct CommandCapabilities: Equatable, Sendable {
        public var canNewItem: Bool; public var canSearch: Bool; public var canRefresh: Bool
        public var canToggleSidebar: Bool; public var canToggleInspector: Bool

        public init(canNewItem: Bool, canSearch: Bool, canRefresh: Bool = true, canToggleSidebar: Bool, canToggleInspector: Bool) {
            self.canNewItem = canNewItem; self.canSearch = canSearch; self.canRefresh = canRefresh
            self.canToggleSidebar = canToggleSidebar; self.canToggleInspector = canToggleInspector
        }

        public static func resolve(
            sectionKey: String, showTerminal: Bool, isCompact: Bool, inRoom: Bool, hasDevSession: Bool,
            isSingleDevSession: Bool = false, canToggleSidebar: Bool, isCalendarWide: Bool, useTodoInspector: Bool = true
        ) -> CommandCapabilities {
            let sb = isCompact ? false : canToggleSidebar
            if showTerminal { return .init(canNewItem: false, canSearch: false, canRefresh: false, canToggleSidebar: sb, canToggleInspector: false) }
            if isSingleDevSession { return .init(canNewItem: false, canSearch: false, canRefresh: true, canToggleSidebar: sb, canToggleInspector: true) }
            let (newItem, search, refresh, inspector): (Bool, Bool, Bool, Bool) = switch sectionKey {
            case "latte": (true, !isCompact, true, false)
            case "inbox", "fleet": (true, false, true, false)
            case "home": (true, !isCompact, true, !isCompact)
            case "rooms": (isCompact ? inRoom : true, !isCompact, isCompact ? inRoom : true, !isCompact)
            case "dev": (true, true, true, hasDevSession)
            case "todos": (true, true, true, !isCompact && useTodoInspector)
            case "calendar": (true, false, true, !isCompact && isCalendarWide)
            case "ledger", "docs", "mail", "more": (false, true, true, false)
            case "approvals": (false, false, true, false)
            default: (false, false, false, false)
            }
            return .init(canNewItem: newItem, canSearch: search, canRefresh: refresh, canToggleSidebar: sb, canToggleInspector: inspector)
        }
    }
}

public enum DetachedWindowTarget: Codable, Hashable, Sendable {
    case room(String), devSession(String), section(String)

    public var fallbackTitle: String {
        switch self {
        case .room(let id): id.isEmpty ? "라떼" : id
        case .devSession: "개발 세션"
        case .section(let raw): DesktopNavigationMap.entry(forSectionKey: raw)?.title ?? "AX DevStudio"
        }
    }
    public var deepLinkURL: String {
        let enc: (String) -> String = { $0.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "" }
        return switch self {
        case .room(let id): "axstudio://room/\(enc(id))"
        case .devSession(let id): "axstudio://dev/\(enc(id))"
        case .section(let raw): "axstudio://\(raw)"
        }
    }
}

public struct DesktopNavEntry: Identifiable, Hashable, Sendable {
    public var id: String { key }
    public var key: String; public var title: String; public var symbol: String
    public var shortcutDigit: String; public var aliases: [String]; public var requiredView: String?
    public init(key: String, title: String, symbol: String, shortcutDigit: String, aliases: [String], requiredView: String? = nil) {
        self.key = key; self.title = title; self.symbol = symbol; self.shortcutDigit = shortcutDigit; self.aliases = aliases; self.requiredView = requiredView
    }
}

public enum DesktopNavigationMap {
    public static let allEntries: [DesktopNavEntry] = [
        DesktopNavEntry(key: "latte", title: "라떼", symbol: "sparkles", shortcutDigit: "1", aliases: ["latte", "home", "chat", "control", "컨트롤 타워", "대화"]),
        DesktopNavEntry(key: "dev", title: "개발", symbol: "chevron.left.forwardslash.chevron.right", shortcutDigit: "2", aliases: ["dev", "studio", "code", "세션", "에이전트"]),
        DesktopNavEntry(key: "inbox", title: "확인 필요", symbol: "tray.full.fill", shortcutDigit: "3", aliases: ["inbox", "approvals", "attention", "cards", "승인", "알림"]),
        DesktopNavEntry(key: "fleet", title: "플릿 & 사용량", symbol: "cpu", shortcutDigit: "4", aliases: ["fleet", "usage", "nodes", "settings", "사용량", "노드", "설정"]),
    ]
    public static func visibleEntries(capabilities: Capabilities) -> [DesktopNavEntry] {
        allEntries.filter { $0.requiredView.map(capabilities.hasView) ?? true }
    }
    public static func entry(forSectionKey key: String) -> DesktopNavEntry? { allEntries.first { $0.key == key } }
    public static func entry(forShortcutDigit digit: String, capabilities: Capabilities) -> DesktopNavEntry? {
        visibleEntries(capabilities: capabilities).first { $0.shortcutDigit == digit }
    }
}

public struct QuickOpenItem: Identifiable, Hashable, Sendable {
    public enum Category: String, Hashable, Sendable, CaseIterable {
        case section = "화면", room = "방", devSession = "개발 세션", action = "빠른 동작"
    }
    public enum Destination: Hashable, Sendable { case section(String), room(String), devSession(String), action(ActionKind) }
    public enum ActionKind: String, Hashable, Sendable {
        case newDevSession, openLatte, openApprovals, refresh, toggleSidebar, toggleInspector, openCurrentInNewWindow
    }
    public var id: String; public var category: Category; public var title: String; public var subtitle: String?
    public var symbol: String; public var badge: String?; public var shortcutHint: String?; public var urgent: Bool; public var destination: Destination

    public init(id: String, category: Category, title: String, subtitle: String? = nil, symbol: String,
                badge: String? = nil, shortcutHint: String? = nil, urgent: Bool = false, destination: Destination) {
        self.id = id; self.category = category; self.title = title; self.subtitle = subtitle; self.symbol = symbol
        self.badge = badge; self.shortcutHint = shortcutHint; self.urgent = urgent; self.destination = destination
    }
}

public enum QuickOpenEngine {
    public static func items(
        query: String, capabilities: Capabilities, channels: [Channel], unread: (String) -> Int,
        sessions: [DevSession], approvalCount: Int, assistantName: String = "라떼",
        canOpenNewWindow: Bool = true, canToggleSidebar: Bool = true, canToggleInspector: Bool = true,
        canRefresh: Bool = true, sidebarShortcutHint: String = "⌥⌘S", limit: Int = 30
    ) -> [QuickOpenItem] {
        let q = query.trimmed.lowercased()
        var scored: [(item: QuickOpenItem, score: Int, order: Int)] = []
        func push(_ item: QuickOpenItem, score: Int) { scored.append((item, score, scored.count)) }

        for entry in DesktopNavigationMap.visibleEntries(capabilities: capabilities) {
            let title = entry.key == "latte" ? assistantName : entry.title
            let badge: String? = entry.key == "inbox" ? (approvalCount > 0 ? "\(approvalCount)" : nil)
                : entry.key == "latte" ? (unread("") > 0 ? "\(unread(""))" : nil) : nil
            if let s = matchScore(query: q, primary: title, secondary: [title, entry.key] + entry.aliases) {
                push(QuickOpenItem(id: "sec-\(entry.key)", category: .section, title: title, symbol: entry.symbol, badge: badge,
                                   shortcutHint: "⌘\(entry.shortcutDigit)", urgent: entry.key == "inbox" && approvalCount > 0,
                                   destination: entry.key == "latte" ? .room("") : .section(entry.key)),
                     score: s + (q.isEmpty ? 300 : 10))
            }
        }

        for ch in channels where !ch.isMain {
            let u = unread(ch.id)
            let sub = [ch.groupName.nonEmptyTrimmed, ch.leader?.name.nonEmptyTrimmed].compactMap { $0 }.joined(separator: " · ")
            if let s = matchScore(query: q, primary: ch.label, secondary: [ch.label, ch.id, ch.groupName, ch.leader?.name ?? ""]) {
                let boost = u > 0 ? 45 : 0
                push(QuickOpenItem(id: "room-\(ch.id)", category: .room, title: ch.label, subtitle: sub.isEmpty ? nil : sub,
                                   symbol: "bubble.left.and.bubble.right", badge: u > 0 ? "\(u)" : nil, urgent: u > 0, destination: .room(ch.id)),
                     score: s + (q.isEmpty ? 200 + boost : boost))
            }
        }

        let now = Date()
        let sortedSessions = sessions.map { s -> (DevSession, DevPhase, Int) in
            let p = s.phase(now: now); return (s, p, p == .needsYou ? 2 : (p.isLive ? 1 : 0))
        }.sorted { $0.2 != $1.2 ? $0.2 > $1.2 : $0.0.updatedAt > $1.0.updatedAt }
        for (s, phase, _) in (q.isEmpty ? Array(sortedSessions.prefix(80)) : sortedSessions) {
            if let score = matchScore(query: q, primary: s.title, secondary: [s.title, s.repoName, s.branch ?? "", s.host, s.vendor.rawValue]) {
                let sub = [s.repoName.isEmpty ? nil : s.repoName, s.branch, s.host].compactMap { $0 }.joined(separator: " · ")
                let badge: String? = switch phase {
                case .needsYou: "확인 필요"
                case .working: "작업 중"
                case .rateLimited: "한도 대기"
                case .failed: "오류"
                default: nil
                }
                let boost = phase == .needsYou ? 80 : (phase.isLive ? 50 : 0)
                push(QuickOpenItem(id: "dev-\(s.id)", category: .devSession, title: s.title, subtitle: sub.isEmpty ? nil : sub,
                                   symbol: phase == .needsYou ? "hand.raised.fill" : "terminal", badge: badge,
                                   urgent: phase == .needsYou, destination: .devSession(s.id)),
                     score: score + (q.isEmpty ? 150 + boost : boost))
            }
        }

        var actions: [(QuickOpenItem.ActionKind, String, String, String, [String])] = [
            (.newDevSession, "새 개발 세션 만들기", "plus.circle.fill", "⌘N", ["new", "session", "dev", "개발", "세션"]),
            (.openLatte, "\(assistantName)에게 바로 말하기", "sparkles", "⇧⌘L", ["latte", "chat", "대화", "비서"]),
            (.openApprovals, "확인 필요 항목 보기", "tray.full.fill", "⌘3", ["inbox", "approval", "permission", "승인", "권한", "질문"]),
        ]
        if canRefresh { actions.append((.refresh, "지금 화면 새로고침", "arrow.clockwise", "⌘R", ["refresh", "reload", "새로고침"])) }
        if canToggleInspector { actions.append((.toggleInspector, "정보 패널 보기/숨기기", "sidebar.trailing", "⌥⌘I", ["inspector", "panel", "인스펙터", "정보", "패널"])) }
        if canToggleSidebar { actions.append((.toggleSidebar, "사이드바 보기/숨기기", "sidebar.leading", sidebarShortcutHint, ["sidebar", "사이드바"])) }
        if canOpenNewWindow { actions.append((.openCurrentInNewWindow, "현재 화면을 새 창에서 열기", "macwindow.badge.plus", "⌥⌘N", ["window", "stage", "새 창", "분할"])) }
        for (kind, title, sym, hint, aliases) in actions {
            if let s = matchScore(query: q, primary: title, secondary: [title] + aliases) {
                push(QuickOpenItem(id: "act-\(kind.rawValue)", category: .action, title: title, subtitle: "빠른 동작",
                                   symbol: sym, shortcutHint: hint, destination: .action(kind)),
                     score: s + (q.isEmpty ? 100 : 5))
            }
        }
        return Array(scored.sorted { $0.score != $1.score ? $0.score > $1.score : $0.order < $1.order }.prefix(limit).map(\.item))
    }

    static func matchScore(query: String, primary: String, secondary: [String]) -> Int? {
        guard !query.isEmpty else { return 1 }
        let p = primary.lowercased()
        if p == query { return 1000 }
        if p.hasPrefix(query) { return 850 }
        if p.contains(query) { return 700 }
        var best: Int? = isSubsequence(query, in: p) ? 300 : nil
        for alt in secondary {
            let a = alt.lowercased()
            let cand: Int? = a == query ? 650 : a.hasPrefix(query) ? 550 : a.contains(query) ? 450 : isSubsequence(query, in: a) ? 200 : nil
            if let cand { best = max(best ?? 0, cand) }
        }
        return best
    }

    static func isSubsequence(_ needle: String, in haystack: String) -> Bool {
        var idx = haystack.startIndex
        for ch in needle {
            guard let found = haystack[idx...].firstIndex(of: ch) else { return false }
            idx = haystack.index(after: found)
        }
        return true
    }
}

public enum DesktopDeepLink: Equatable, Sendable { case room(String), dev(String?), section(String), usage(String?), quickOpen, unknown }

public enum DesktopRouteParser {
    public static func parse(host: String?, pathId: String) -> DesktopDeepLink {
        switch host {
        case "room": .room(pathId)
        case "latte", "home": .section("latte")
        case "dev": .dev(pathId.isEmpty ? nil : pathId)
        case "inbox", "approvals", "attention": .section("inbox")
        case "fleet", "nodes", "settings", "more": .section("fleet")
        case "usage": .usage(pathId.isEmpty ? nil : pathId)
        case "quick-open": .quickOpen
        default: .unknown
        }
    }

    public static func detachedTarget(sectionKey: String, showTerminal: Bool, room: String?, devSession: String?) -> DetachedWindowTarget {
        if showTerminal { return .section("dev") }
        switch sectionKey {
        case "latte", "home": return .room("")
        case "dev": return devSession.map(DetachedWindowTarget.devSession) ?? .section("dev")
        default: return .section(sectionKey)
        }
    }

    public static func syncDetachedTarget(current: DetachedWindowTarget, sectionKey: String, showTerminal: Bool, room: String?, devSession: String?) -> DetachedWindowTarget {
        if showTerminal { return .section("terminal") }
        if current == .section("dev") && sectionKey == "dev" { return .section("dev") }
        return detachedTarget(sectionKey: sectionKey, showTerminal: false, room: room, devSession: devSession)
    }
}

public enum RoomSearchMatcher {
    public static func matchingSeqs(in events: [AppEvent], query: String) -> [Int] {
        guard let q = query.nonEmptyTrimmed?.lowercased() else { return [] }
        return events.compactMap { e in
            let fields = [e.text, e.summary, e.note, e.thread?.title, e.author?.name, e.task]
            let hit = fields.contains { $0?.lowercased().contains(q) == true }
                || (e.attachments?.contains { $0.name.lowercased().contains(q) } ?? false)
            return hit ? e.seq : nil
        }
    }
}

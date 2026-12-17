import Foundation

// Small, view-independent rules the 문서 · 할 일 · 메일 screens use to decide what to show.

/// What a search-result list shows while a debounced search runs.
public enum SearchListPhase: Equatable, Sendable {
    /// no query: the normal (non-search) list
    case idle
    /// the query was typed but its answer has not landed yet (debounce or request in flight)
    case searching
    /// the answer for exactly this query came back empty
    case empty
    /// the answer for exactly this query has rows
    case results

    /// `answeredQuery` is the query whose answer `resultCount` belongs to (nil before any answer).
    /// "없어요" only shows for the query on screen — not while typing, and not for the previous query's answer.
    public static func of(query: String, answeredQuery: String?, resultCount: Int) -> SearchListPhase {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if q.isEmpty { return .idle }
        guard let answered = answeredQuery?.trimmingCharacters(in: .whitespacesAndNewlines), answered == q else { return .searching }
        return resultCount == 0 ? .empty : .results
    }
}

public enum DocMarkdown {
    /// Docs start with `# <title>`, which the reader's large title already shows: drop that first heading.
    /// A doc that is only the heading (no newline after it) becomes empty instead of repeating the title.
    public static func dropRepeatedTitle(_ md: String, title: String) -> String {
        let trimmed = md.drop(while: { $0.isNewline })
        let end = trimmed.firstIndex(where: { $0.isNewline }) ?? trimmed.endIndex
        let first = trimmed[..<end].trimmingCharacters(in: .whitespaces)
        let wanted = title.trimmingCharacters(in: .whitespaces)
        guard first.hasPrefix("# "), !wanted.isEmpty, first.dropFirst(2).trimmingCharacters(in: .whitespaces) == wanted else { return md }
        guard end < trimmed.endIndex else { return "" }
        return String(trimmed[trimmed.index(after: end)...])
    }
}

public extension SearchListPhase {
    /// Result rows show (and can be picked) only when they answer the query on screen — never a previous query's
    /// rows while the next search is still running.
    var showsResults: Bool { self == .results }
}

/// "Only the latest request for the thing on screen may write": every load takes a ticket, and an answer is applied
/// only if its ticket is still the newest one *and* it was asked for the key that is selected now. A slow answer
/// for mail A (e.g. the reload after saving A's draft) can then never overwrite mail B's body or reply target.
public struct RequestGate<Key: Equatable & Sendable>: Equatable, Sendable {
    public struct Ticket: Equatable, Sendable {
        public let key: Key
        public let seq: Int
    }

    public private(set) var seq = 0

    public init() {}

    public mutating func begin(_ key: Key) -> Ticket {
        seq += 1
        return Ticket(key: key, seq: seq)
    }

    public func accepts(_ ticket: Ticket, current key: Key) -> Bool {
        ticket.seq == seq && ticket.key == key
    }
}

public enum DocsAreaPick {
    /// The 모음 the docs list should show after the area list changed (cache → server, a refresh, …).
    /// - A real 모음 that still exists stays (the user's choice is kept).
    /// - A 모음 that vanished falls back to 최근 본 문서 when there are recent docs, else to the first 모음.
    /// - 최근 본 문서 with nothing in it (and nothing open) moves to the first 모음, so the list is never blank.
    public static func recover(current: String, recentArea: String, areaIDs: [String], hasRecentDocs: Bool, isReading: Bool) -> String {
        if current == recentArea {
            guard !hasRecentDocs, !isReading, let first = areaIDs.first else { return recentArea }
            return first
        }
        if areaIDs.contains(current) { return current }
        if hasRecentDocs { return recentArea }
        return areaIDs.first ?? recentArea
    }
}

/// A load / sync problem for one shown date range. It only shows for the range it happened in, so a late failure
/// from the range the user just left never sits over the one on screen; each kind retries its own way.
public struct RangeNotice: Equatable, Sendable {
    public enum Kind: Equatable, Sendable {
        /// the saved list could not be read: retry reads the list again
        case load
        /// the Google sync failed (the saved list is still shown): retry syncs again
        case sync
    }

    public var kind: Kind
    public var text: String
    public var range: String

    public init(kind: Kind, text: String, range: String) {
        self.kind = kind; self.text = text; self.range = range
    }

    /// The notice to show for `range`, if it belongs there.
    public static func visible(_ notice: RangeNotice?, range: String) -> RangeNotice? {
        guard let notice, notice.range == range else { return nil }
        return notice
    }

    /// After a `kind` step succeeded for `range`: that step's notice for that range goes; anything else stays.
    public static func cleared(_ notice: RangeNotice?, after kind: Kind, range: String) -> RangeNotice? {
        guard let notice, notice.kind == kind, notice.range == range else { return notice }
        return nil
    }
}

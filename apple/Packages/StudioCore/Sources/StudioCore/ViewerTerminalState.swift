import Foundation

// Small pure helpers behind the 원격 파일 · 구글 드라이브 screens, kept here so they can be unit-tested.

/// What the owner types into 원격 파일 › 더보기 › 경로로 가기, turned into an absolute SFTP path.
///
/// SFTP servers do not expand `~` or resolve paths against the folder on screen, so `~/Documents` or `src` used to
/// open an error page ("그 경로가 없어요"). This resolves `~`, `~/…`, relative names (against the folder being viewed),
/// `.` / `..` and doubled or trailing slashes. Blank input gives `nil` (nothing to open).
public enum RemotePath {
    public static func resolve(_ input: String, home: String, current: String) -> String? {
        let typed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !typed.isEmpty else { return nil }
        let raw: String
        if typed == "~" {
            raw = home
        } else if typed.hasPrefix("~/") {
            raw = home + "/" + typed.dropFirst(2)
        } else if typed.hasPrefix("/") {
            raw = typed
        } else {
            raw = current + "/" + typed
        }
        return normalize(raw)
    }

    /// `/a//b/./c/../d/` → `/a/b/d`; climbing above `/` stays at `/`.
    public static func normalize(_ path: String) -> String {
        var parts: [Substring] = []
        for part in path.split(separator: "/", omittingEmptySubsequences: true) {
            switch part {
            case ".": continue
            case "..": if !parts.isEmpty { parts.removeLast() }
            default: parts.append(part)
            }
        }
        return "/" + parts.joined(separator: "/")
    }
}

/// Clears session folders a previous run left behind (the app was killed or crashed before the preview that owned
/// them went away), so SFTP previews of files with unknown size/date do not pile up in the temporary folder.
public enum EphemeralSweep {
    public struct Item: Equatable, Sendable {
        public var name: String
        public var modified: Date?
        public init(name: String, modified: Date?) {
            self.name = name
            self.modified = modified
        }
    }

    /// Names older than `maxAge`, never one listed in `keep` (a preview that is open right now).
    /// An unknown date counts as old: nothing alive writes a folder without one.
    public static func staleNames(_ items: [Item], now: Date, maxAge: TimeInterval, keep: Set<String> = []) -> [String] {
        items.compactMap { item in
            guard !keep.contains(item.name) else { return nil }
            guard let m = item.modified else { return item.name }
            return now.timeIntervalSince(m) > maxAge ? item.name : nil
        }
    }

    /// Removes the stale children of `root`; returns how many went away. A missing `root` is fine (nothing to do).
    @discardableResult
    public static func sweep(root: URL, now: Date = .now, maxAge: TimeInterval, keep: Set<String> = [],
                             fileManager: FileManager = .default) -> Int {
        guard let children = try? fileManager.contentsOfDirectory(
            at: root, includingPropertiesForKeys: [.contentModificationDateKey], options: [.skipsHiddenFiles]
        ) else { return 0 }
        let items = children.map { url in
            Item(name: url.lastPathComponent,
                 modified: (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate)
        }
        var removed = 0
        for name in staleNames(items, now: now, maxAge: maxAge, keep: keep) {
            if (try? fileManager.removeItem(at: root.appendingPathComponent(name))) != nil { removed += 1 }
        }
        return removed
    }
}

/// Loading / failed for "one thing at a time" lists (a Drive folder, one remote folder): only the newest request
/// may change the flags or show its answer.
///
/// Every `begin` hands out a `Request` with a new, ever-growing id; `finish` / `cancel` act only when that id is still
/// the newest one. Matching on the folder key alone was not enough: a manual refresh of the same folder (or A → B → A)
/// made an older request for "the same" folder look current, so its late failure could replace a fresh listing with
/// "폴더를 열지 못했어요", or its cancellation could stop the spinner of the request still running.
public struct KeyedLoadState<Key: Equatable>: Equatable {
    public struct Request: Equatable {
        public let key: Key
        public let id: UInt64
    }

    public private(set) var key: Key?
    public private(set) var loading = false
    public private(set) var failed = false
    /// Id of the newest request (0: none yet).
    public private(set) var latestID: UInt64 = 0

    public init() {}

    /// A request for `key` starts and becomes the only one whose answer counts. A different key forgets the old
    /// failure; the same key (a retry / refresh) keeps it up until the new answer arrives.
    public mutating func begin(_ key: Key) -> Request {
        latestID &+= 1
        if self.key != key { failed = false }
        self.key = key
        loading = true
        return Request(key: key, id: latestID)
    }

    /// `request` answered. Returns whether it is still the newest request (only then may its result be shown).
    @discardableResult
    public mutating func finish(_ request: Request, failed: Bool) -> Bool {
        guard isLatest(request) else { return false }
        loading = false
        self.failed = failed
        return true
    }

    /// `request` was cancelled: if it is still the newest, its spinner stops; the failure flag stays as it was.
    @discardableResult
    public mutating func cancel(_ request: Request) -> Bool {
        guard isLatest(request) else { return false }
        loading = false
        return true
    }

    public func isLatest(_ request: Request) -> Bool { request.id == latestID && self.key == request.key }

    /// Whether the newest request was for `key` (the thing on screen).
    public func isCurrent(_ key: Key) -> Bool { self.key == key }
}

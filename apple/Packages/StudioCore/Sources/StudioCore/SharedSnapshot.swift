import Foundation

/// What the widgets, controls and the Live Activity read without a network call (app group container).
public struct SharedSnapshot: Codable, Sendable, Hashable {
    public struct Item: Codable, Sendable, Hashable, Identifiable {
        public var id: String
        public var title: String
        public var detail: String
        public var amount: String?
        public init(id: String, title: String, detail: String, amount: String? = nil) { self.id = id; self.title = title; self.detail = detail; self.amount = amount }
    }
    public struct DevItem: Codable, Sendable, Hashable, Identifiable {
        public var id: String
        public var title: String
        public var vendor: String
        public var status: String
        public var repo: String
        public var host: String
        public var lastLine: String
        public var updatedAt: Date
        public init(id: String, title: String, vendor: String, status: String, repo: String, host: String, lastLine: String, updatedAt: Date) {
            self.id = id; self.title = title; self.vendor = vendor; self.status = status; self.repo = repo; self.host = host; self.lastLine = lastLine; self.updatedAt = updatedAt
        }
    }
    public var updatedAt: Date
    public var approvals: [Item]
    public var approvalCount: Int
    public var unread: Int
    public var lastLine: String
    public var dev: [DevItem]
    public var today: [Item]?

    public init(updatedAt: Date, approvals: [Item], approvalCount: Int, unread: Int, lastLine: String, dev: [DevItem], today: [Item]? = nil) {
        self.updatedAt = updatedAt; self.approvals = approvals; self.approvalCount = approvalCount; self.unread = unread
        self.lastLine = lastLine; self.dev = dev; self.today = today
    }

    public static let empty = SharedSnapshot(updatedAt: .distantPast, approvals: [], approvalCount: 0, unread: 0, lastLine: "", dev: [])

    static var url: URL? {
        let group = (Bundle.main.object(forInfoDictionaryKey: "AXAppGroup") as? String) ?? "group.dev.axstudio"
        return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)?.appending(path: "ax-studio-snapshot.json")
    }

    public static var current: SharedSnapshot? {
        guard let url, let data = try? Data(contentsOf: url) else { return nil }
        return try? AXJSON.decoder.decode(SharedSnapshot.self, from: data)
    }

    public static func write(_ s: SharedSnapshot) {
        guard let url, let data = try? AXJSON.encoder.encode(s) else { return }
        try? data.write(to: url, options: .atomic)
        onWrite?()
    }

    public static func update(_ change: (inout SharedSnapshot) -> Void) {
        var s = current ?? .empty
        change(&s)
        s.updatedAt = .now
        write(s)
    }

    /// The app sets this to reload widget timelines.
    nonisolated(unsafe) public static var onWrite: (() -> Void)?
}

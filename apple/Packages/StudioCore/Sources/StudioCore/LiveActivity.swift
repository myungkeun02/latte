import Foundation

/// Track uninterrupted runs even when another session takes over the Dynamic Island.
public struct LiveActivityClock {
    private var starts: [String: Date] = [:]

    public init() {}

    public mutating func sync(runningIDs: Set<String>, restoredID: String? = nil,
                              restoredStart: Date? = nil, now: Date = .now) {
        starts = starts.filter { runningIDs.contains($0.key) }
        for id in runningIDs where starts[id] == nil {
            starts[id] = id == restoredID ? (restoredStart ?? now) : now
        }
    }

    public func start(for id: String) -> Date? { starts[id] }
}

#if canImport(ActivityKit) && os(iOS)
import ActivityKit

/// Dynamic Island / Lock Screen: agents working in the 개발 tab, and approvals waiting.
public struct AgentActivityAttributes: ActivityAttributes {
    public struct ContentState: Codable, Hashable, Sendable {
        public var title: String
        public var vendor: String
        public var status: String          // running | waiting | done | error
        public var line: String
        public var tool: String?
        public var runningCount: Int
        public var approvals: Int
        public var startedAt: Date
        /// status "waiting": what the agent waits for the owner to answer (a permission, or "하위 세션 제안: …").
        /// Optional so states encoded by older builds still decode.
        public var waitingLine: String?
        /// Tightest live provider rate-limit utilization percentage (0..100), optional for backward compatibility.
        public var rateLimitPct: Int?
        public var rateLimitVendor: String?
        public var isWaiting: Bool { status == "waiting" }
        public init(title: String, vendor: String, status: String, line: String, tool: String?, runningCount: Int, approvals: Int, startedAt: Date,
                    waitingLine: String? = nil, rateLimitPct: Int? = nil, rateLimitVendor: String? = nil) {
            self.title = title; self.vendor = vendor; self.status = status; self.line = line; self.tool = tool
            self.runningCount = runningCount; self.approvals = approvals; self.startedAt = startedAt
            self.waitingLine = waitingLine; self.rateLimitPct = rateLimitPct; self.rateLimitVendor = rateLimitVendor
        }
    }
    public var sessionId: String
    public var repo: String
    public var host: String
    public init(sessionId: String, repo: String, host: String) { self.sessionId = sessionId; self.repo = repo; self.host = host }
}
#endif

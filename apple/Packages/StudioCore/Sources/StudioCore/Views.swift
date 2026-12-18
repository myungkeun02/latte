import Foundation

public struct Capabilities: Decodable, Sendable {
    public struct ViewInfo: Decodable, Sendable, Hashable {
        public var name: String
        public var version: Int?
        public var actions: [String]?
        public var ui: String?
        public var title: String?
        public var icon: String?
    }
    public var protocolVersion: Int?
    public var server: String?
    public var local: Bool?
    public var features: [String]
    public var views: [ViewInfo]
    enum CodingKeys: String, CodingKey { case protocolVersion = "protocol", server, local, features, views }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        protocolVersion = try? c.decodeIfPresent(Int.self, forKey: .protocolVersion)
        server = try? c.decodeIfPresent(String.self, forKey: .server)
        local = try? c.decodeIfPresent(Bool.self, forKey: .local)
        features = (try? c.decodeIfPresent([String].self, forKey: .features)) ?? []
        views = (try? c.decodeIfPresent([ViewInfo].self, forKey: .views)) ?? []
    }
    public init() { features = []; views = [] }
    public func has(_ feature: String) -> Bool { features.contains(feature) }
    public func hasView(_ name: String) -> Bool { views.contains { $0.name == name } }
    public func can(_ view: String, _ action: String) -> Bool {
        views.first { $0.name == view }?.actions?.contains(action) ?? false
    }
    public var blockViews: [ViewInfo] { views.filter { $0.ui == "blocks" } }
}

public struct ServerStatus: Decodable, Sendable {
    public struct Assistant: Decodable, Sendable { public var name: String?; public var language: String?; public var timezone: String? }
    public struct ServerVersion: Decodable, Sendable, Hashable { public var version: String?; public var commit: String?; public var committedAt: Date? }
    public struct AppRelease: Decodable, Sendable, Hashable { public var version: String?; public var build: String? }
    public struct LatestApp: Decodable, Sendable, Hashable { public var ios: AppRelease?; public var macos: AppRelease? }
    public var protocolVersion: Int?
    public var assistant: Assistant?
    public var lastSeq: Int?
    public var serverTime: Date?
    public var stopped: Bool?
    public var serverId: String?
    public var local: Bool?
    public var serverInfo: ServerVersion?
    public var latestApp: LatestApp?
    public var publicUrl: String?
    public var relayUrl: String?
    public var relayConnected: Bool?
    enum CodingKeys: String, CodingKey {
        case protocolVersion = "protocol"
        case assistant, lastSeq, serverTime, stopped, serverId, local, server, serverInfo, latestApp
        case publicUrl, relayUrl, relayConnected
    }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        protocolVersion = try? c.decodeIfPresent(Int.self, forKey: .protocolVersion)
        assistant = try? c.decodeIfPresent(Assistant.self, forKey: .assistant)
        lastSeq = try? c.decodeIfPresent(Int.self, forKey: .lastSeq)
        serverTime = try? c.decodeIfPresent(Date.self, forKey: .serverTime)
        stopped = try? c.decodeIfPresent(Bool.self, forKey: .stopped)
        serverId = try? c.decodeIfPresent(String.self, forKey: .serverId)
        local = try? c.decodeIfPresent(Bool.self, forKey: .local)
        // `server` was a plain "ax-devstudio" string in v1 and is an object with the version in v2.
        serverInfo = (try? c.decodeIfPresent(ServerVersion.self, forKey: .serverInfo)) ?? (try? c.decodeIfPresent(ServerVersion.self, forKey: .server))
        latestApp = try? c.decodeIfPresent(LatestApp.self, forKey: .latestApp)
        publicUrl = try? c.decodeIfPresent(String.self, forKey: .publicUrl)
        relayUrl = try? c.decodeIfPresent(String.self, forKey: .relayUrl)
        relayConnected = try? c.decodeIfPresent(Bool.self, forKey: .relayConnected)
    }
}

public struct Channel: Decodable, Sendable, Hashable, Identifiable {
    public var id: String
    public var label: String
    public var kind: String?
    public var group: String?
    public var writable: Bool?
    public var emoji: String?
    public var lead: Person?
    public var bot: Person?
    public var lastSeq: Int?
    public var count: Int?
    public var readSeq: Int?
    public var unread: Int?
    public var lastAt: Date?
    public var preview: String?
    public var lastAuthor: String?

    public var isMain: Bool { id.isEmpty }
    public var canWrite: Bool { writable ?? true }
    public var leader: Person? { lead ?? bot }
    public var groupName: String { group ?? (isMain ? "개인" : "기타") }

    public init(id: String, label: String, group: String? = nil) { self.id = id; self.label = label; self.group = group }
}

public struct ChannelsView: Decodable, Sendable { public var channels: [Channel] }

public struct Bot: Decodable, Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var role: String?
    public var icon: String?
    public var emoji: String?
    public var channel: String?
    public var status: String?
    public var statusText: String?
    public var rank: String?
    public var team: String?
}

public struct BotsView: Decodable, Sendable {
    public struct Group: Decodable, Sendable, Hashable, Identifiable {
        public var id: String
        public var label: String
        public var summary: String?
        public var icon: String?
        public var bots: [Bot]
    }
    public struct Main: Decodable, Sendable { public var name: String?; public var subtitle: String? }
    public var main: Main?
    public var groups: [Group]
    enum CodingKeys: String, CodingKey { case main, groups }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        main = try? c.decodeIfPresent(Main.self, forKey: .main)
        groups = (try? c.decodeIfPresent([Group].self, forKey: .groups)) ?? []
    }
    public func bot(forChannel id: String) -> Bot? { groups.flatMap(\.bots).first { $0.channel == id } }
}

public struct ApprovalsView: Decodable, Sendable { public var cards: [AppEvent] }

public struct UsageView: Decodable, Sendable {
    public struct Row: Decodable, Sendable, Hashable {
        public var calls: Double?
        public var failures: Double?
        public var costUsd: Double?
        public var costKrw: Double?
        public var model: String?
        public var providerId: String?
        public var purpose: String?
        public var label: String?
        public var botId: String?
        public var name: String?
        public var date: String?
    }
    public var period: String?
    public var totals: Row?
    public var byModel: [Row]?
    public var byPurpose: [Row]?
    public var byBot: [Row]?
    public var daily: [Row]?
}

public struct ProvidersView: Decodable, Sendable {
    public struct Provider: Decodable, Sendable, Hashable, Identifiable {
        public var id: String
        public var label: String
        public var connected: Bool?
        public var status: String?
        public var detail: String?
        public var keyHint: String?
        public var models: [String]?
        public var help: String?
    }
    public var providers: [Provider]
}

public struct HealthView: Decodable, Sendable {
    public struct Check: Decodable, Sendable, Hashable, Identifiable { public var id: String; public var label: String; public var status: String; public var detail: String? }
    public var summary: String?
    public var checks: [Check]
}

public struct DevicesView: Decodable, Sendable {
    public struct Device: Decodable, Sendable, Hashable, Identifiable {
        public var id: String
        public var name: String
        public var platform: String?
        public var appVersion: String?
        public var lastSeenAt: Date?
        public var current: Bool?
    }
    public var devices: [Device]
}

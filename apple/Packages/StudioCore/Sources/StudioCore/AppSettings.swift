import Foundation

/// Remote access mode supported by the local daemon and QR pairing.
public enum RemoteConnectionMode: String, Codable, CaseIterable, Identifiable, Sendable {
    case relay
    case tailscale

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .relay: "Cloud Relay"
        case .tailscale: "Tailscale"
        }
    }

    public var shortTitle: String {
        switch self {
        case .relay: "Cloud Relay"
        case .tailscale: "Tailscale"
        }
    }

    public var subtitle: String {
        switch self {
        case .relay: "QR 간편 연결 · VPN 없이 어디서나"
        case .tailscale: "직접 연결 · 같은 Tailnet 내 초저지연"
        }
    }

    public var symbol: String {
        switch self {
        case .relay: "cloud.fill"
        case .tailscale: "network.badge.shield.half.filled"
        }
    }
}

/// Live Tailscale detection snapshot returned by `GET /m/v1/app/settings`.
public struct TailscaleInfo: Codable, Hashable, Sendable {
    public var installed: Bool
    public var running: Bool
    public var dnsName: String?
    public var ip: String?
    public var suggestedHttpsUrl: String?
    public var suggestedHttpUrl: String?
    public var note: String?

    public init(
        installed: Bool = false,
        running: Bool = false,
        dnsName: String? = nil,
        ip: String? = nil,
        suggestedHttpsUrl: String? = nil,
        suggestedHttpUrl: String? = nil,
        note: String? = nil
    ) {
        self.installed = installed
        self.running = running
        self.dnsName = dnsName
        self.ip = ip
        self.suggestedHttpsUrl = suggestedHttpsUrl
        self.suggestedHttpUrl = suggestedHttpUrl
        self.note = note
    }

    enum CodingKeys: String, CodingKey {
        case installed, running, dnsName, ip, suggestedHttpsUrl, suggestedHttpUrl, note
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        installed = (try? c.decodeIfPresent(Bool.self, forKey: .installed)) ?? false
        running = (try? c.decodeIfPresent(Bool.self, forKey: .running)) ?? false
        dnsName = try? c.decodeIfPresent(String.self, forKey: .dnsName)
        ip = try? c.decodeIfPresent(String.self, forKey: .ip)
        suggestedHttpsUrl = try? c.decodeIfPresent(String.self, forKey: .suggestedHttpsUrl)
        suggestedHttpUrl = try? c.decodeIfPresent(String.self, forKey: .suggestedHttpUrl)
        note = try? c.decodeIfPresent(String.self, forKey: .note)
    }

    /// Best suggested Tailscale URL (prefers HTTPS MagicDNS, falls back to direct IP HTTP).
    public var bestSuggestedURL: String? {
        if let https = suggestedHttpsUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !https.isEmpty {
            return https
        }
        if let http = suggestedHttpUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !http.isEmpty {
            return http
        }
        return nil
    }
}

/// Notification flags synced between `@AppStorage` / `UserDefaults` and `/m/v1/app/settings`.
public struct NotificationSettingsPayload: Codable, Hashable, Sendable {
    public var chat: Bool
    public var cards: Bool
    public var sessionDone: Bool

    public init(chat: Bool = true, cards: Bool = true, sessionDone: Bool = true) {
        self.chat = chat
        self.cards = cards
        self.sessionDone = sessionDone
    }

    enum CodingKeys: String, CodingKey { case chat, cards, approvals, sessionDone }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        chat = (try? c.decodeIfPresent(Bool.self, forKey: .chat)) ?? true
        cards = (try? c.decodeIfPresent(Bool.self, forKey: .cards))
            ?? (try? c.decodeIfPresent(Bool.self, forKey: .approvals))
            ?? true
        sessionDone = (try? c.decodeIfPresent(Bool.self, forKey: .sessionDone)) ?? true
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(chat, forKey: .chat)
        try c.encode(cards, forKey: .cards)
        try c.encode(sessionDone, forKey: .sessionDone)
    }
}

/// Settings payload exchanged with `GET /m/v1/app/settings` and `POST /m/v1/app/settings`.
/// Matches the daemon's `{ settings, connection: { mode, relay, tailscale, localUrl } }` shape
/// while also tolerating flat payloads.
public struct AppSettingsPayload: Decodable, Hashable, Sendable {
    public var connectionMode: RemoteConnectionMode
    public var rawConnectionMode: String
    public var relayUrl: String?
    public var relayConfigured: Bool
    public var relayConnected: Bool
    public var relayPublicUrl: String?
    public var relayMachineId: String?
    public var tailscaleUrl: String?
    public var tailscale: TailscaleInfo
    public var localUrl: String?
    public var defaultAutoOrchestrate: Bool
    public var defaultWorktree: Bool
    public var workspaceRoot: String?
    public var notifications: NotificationSettingsPayload
    public var hasAgyImageGen: Bool
    public var imageGenEngine: String
    public var hasGeminiApiKey: Bool
    public var geminiApiKeySource: String
    public var imageModel: String

    public init(
        connectionMode: RemoteConnectionMode = .relay,
        rawConnectionMode: String = "relay",
        relayUrl: String? = nil,
        relayConfigured: Bool = false,
        relayConnected: Bool = false,
        relayPublicUrl: String? = nil,
        relayMachineId: String? = nil,
        tailscaleUrl: String? = nil,
        tailscale: TailscaleInfo = TailscaleInfo(),
        localUrl: String? = nil,
        defaultAutoOrchestrate: Bool = true,
        defaultWorktree: Bool = true,
        workspaceRoot: String? = nil,
        notifications: NotificationSettingsPayload = NotificationSettingsPayload(),
        hasAgyImageGen: Bool = false,
        imageGenEngine: String = "none",
        hasGeminiApiKey: Bool = false,
        geminiApiKeySource: String = "none",
        imageModel: String = "gemini-nano-banana-3"
    ) {
        self.connectionMode = connectionMode
        self.rawConnectionMode = rawConnectionMode
        self.relayUrl = relayUrl
        self.relayConfigured = relayConfigured
        self.relayConnected = relayConnected
        self.relayPublicUrl = relayPublicUrl
        self.relayMachineId = relayMachineId
        self.tailscaleUrl = tailscaleUrl
        self.tailscale = tailscale
        self.localUrl = localUrl
        self.defaultAutoOrchestrate = defaultAutoOrchestrate
        self.defaultWorktree = defaultWorktree
        self.workspaceRoot = workspaceRoot
        self.notifications = notifications
        self.hasAgyImageGen = hasAgyImageGen
        self.imageGenEngine = imageGenEngine
        self.hasGeminiApiKey = hasGeminiApiKey
        self.geminiApiKeySource = geminiApiKeySource
        self.imageModel = imageModel
    }

    private struct NestedSettings: Decodable {
        var connectionMode: String?
        var mode: String?
        var relayUrl: String?
        var tailscaleUrl: String?
        var defaultAutoOrchestrate: Bool?
        var defaultWorktree: Bool?
        var workspaceRoot: String?
        var notifications: NotificationSettingsPayload?
        var notifyChat: Bool?
        var notifyApprovals: Bool?
        var notifyCards: Bool?
        var notifySessionDone: Bool?
        var hasAgyImageGen: Bool?
        var imageGenEngine: String?
        var hasGeminiApiKey: Bool?
        var geminiApiKeySource: String?
        var imageModel: String?
    }

    private struct RelayStatusObj: Decodable {
        var configured: Bool?
        var connected: Bool?
        var url: String?
        var relayUrl: String?
        var publicUrl: String?
        var machineId: String?
    }

    private struct ConnectionObj: Decodable {
        var mode: String?
        var relay: RelayStatusObj?
        var tailscale: TailscaleInfo?
        var localUrl: String?
    }

    enum CodingKeys: String, CodingKey {
        case settings, connection, connectionMode, mode
        case relayUrl, relayConnected, relayPublicUrl, publicUrl, relay
        case tailscaleUrl, tailscale, localUrl
        case defaultAutoOrchestrate, defaultWorktree, workspaceRoot
        case notifications, notifyChat, notifyApprovals, notifyCards, notifySessionDone
        case hasAgyImageGen, imageGenEngine, hasGeminiApiKey, geminiApiKeySource, imageModel
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let nested = try? c.decodeIfPresent(NestedSettings.self, forKey: .settings)
        let conn = try? c.decodeIfPresent(ConnectionObj.self, forKey: .connection)
        let relayObj = conn?.relay ?? (try? c.decodeIfPresent(RelayStatusObj.self, forKey: .relay))

        let modeStr = (
            nested?.connectionMode
            ?? conn?.mode
            ?? (try? c.decodeIfPresent(String.self, forKey: .connectionMode))
            ?? (try? c.decodeIfPresent(String.self, forKey: .mode))
            ?? nested?.mode
            ?? "relay"
        ).lowercased()
        rawConnectionMode = modeStr
        connectionMode = RemoteConnectionMode(rawValue: modeStr) ?? .relay

        relayUrl = nested?.relayUrl
            ?? (try? c.decodeIfPresent(String.self, forKey: .relayUrl))
            ?? relayObj?.relayUrl
        relayConnected = relayObj?.connected
            ?? (try? c.decodeIfPresent(Bool.self, forKey: .relayConnected))
            ?? false
        relayPublicUrl = relayObj?.url
            ?? relayObj?.publicUrl
            ?? (try? c.decodeIfPresent(String.self, forKey: .relayPublicUrl))
            ?? (try? c.decodeIfPresent(String.self, forKey: .publicUrl))
        relayConfigured = relayObj?.configured ?? (relayUrl?.isEmpty == false || relayPublicUrl?.isEmpty == false)
        relayMachineId = relayObj?.machineId

        tailscaleUrl = nested?.tailscaleUrl
            ?? (try? c.decodeIfPresent(String.self, forKey: .tailscaleUrl))
        tailscale = conn?.tailscale
            ?? (try? c.decodeIfPresent(TailscaleInfo.self, forKey: .tailscale))
            ?? TailscaleInfo()
        localUrl = conn?.localUrl ?? (try? c.decodeIfPresent(String.self, forKey: .localUrl))

        defaultAutoOrchestrate = nested?.defaultAutoOrchestrate
            ?? (try? c.decodeIfPresent(Bool.self, forKey: .defaultAutoOrchestrate))
            ?? true
        defaultWorktree = nested?.defaultWorktree
            ?? (try? c.decodeIfPresent(Bool.self, forKey: .defaultWorktree))
            ?? true
        workspaceRoot = nested?.workspaceRoot
            ?? (try? c.decodeIfPresent(String.self, forKey: .workspaceRoot))
        hasAgyImageGen = nested?.hasAgyImageGen
            ?? (try? c.decodeIfPresent(Bool.self, forKey: .hasAgyImageGen))
            ?? false
        imageGenEngine = nested?.imageGenEngine
            ?? (try? c.decodeIfPresent(String.self, forKey: .imageGenEngine))
            ?? (hasAgyImageGen ? "agy" : "none")
        hasGeminiApiKey = nested?.hasGeminiApiKey
            ?? (try? c.decodeIfPresent(Bool.self, forKey: .hasGeminiApiKey))
            ?? false
        geminiApiKeySource = nested?.geminiApiKeySource
            ?? (try? c.decodeIfPresent(String.self, forKey: .geminiApiKeySource))
            ?? "none"
        imageModel = nested?.imageModel
            ?? (try? c.decodeIfPresent(String.self, forKey: .imageModel))
            ?? "gemini-nano-banana-3"

        if let n = nested?.notifications ?? (try? c.decodeIfPresent(NotificationSettingsPayload.self, forKey: .notifications)) {
            notifications = n
        } else {
            let chat = nested?.notifyChat ?? (try? c.decodeIfPresent(Bool.self, forKey: .notifyChat)) ?? true
            let cards = nested?.notifyApprovals
                ?? nested?.notifyCards
                ?? (try? c.decodeIfPresent(Bool.self, forKey: .notifyApprovals))
                ?? (try? c.decodeIfPresent(Bool.self, forKey: .notifyCards))
                ?? true
            let done = nested?.notifySessionDone ?? (try? c.decodeIfPresent(Bool.self, forKey: .notifySessionDone)) ?? true
            notifications = NotificationSettingsPayload(chat: chat, cards: cards, sessionDone: done)
        }
    }
}

/// Shared `@AppStorage` / `UserDefaults` notification preference keys and accessors checked by both macOS and iOS notifiers.
public enum NotificationPreferences {
    public static let chatKey = "ax.notify.chat"
    public static let cardsKey = "ax.notify.cards"
    public static let sessionDoneKey = "ax.notify.sessionDone"

    public static var chatEnabled: Bool {
        get { (UserDefaults.standard.object(forKey: chatKey) as? Bool) ?? true }
        set { UserDefaults.standard.set(newValue, forKey: chatKey) }
    }

    public static var cardsEnabled: Bool {
        get { (UserDefaults.standard.object(forKey: cardsKey) as? Bool) ?? true }
        set { UserDefaults.standard.set(newValue, forKey: cardsKey) }
    }

    public static var sessionDoneEnabled: Bool {
        get { (UserDefaults.standard.object(forKey: sessionDoneKey) as? Bool) ?? true }
        set { UserDefaults.standard.set(newValue, forKey: sessionDoneKey) }
    }

    /// Evaluates whether a live `AppEvent` should raise a local notification given the user's toggles.
    public static func shouldNotify(event: AppEvent, defaults: UserDefaults = .standard) -> Bool {
        let chatOn = (defaults.object(forKey: chatKey) as? Bool) ?? true
        let cardsOn = (defaults.object(forKey: cardsKey) as? Bool) ?? true
        let doneOn = (defaults.object(forKey: sessionDoneKey) as? Bool) ?? true
        switch event.kind {
        case .card:
            return cardsOn
        case .message:
            guard !event.isOwner, event.to == nil, (event.channel ?? "").isEmpty else { return false }
            return chatOn
        case .delegation:
            guard let state = event.state?.lowercased(), state == "done" || state == "failed" || state == "error" else {
                return false
            }
            return doneOn
        default:
            return false
        }
    }

    public static func shouldNotifySessionDone(defaults: UserDefaults = .standard) -> Bool {
        (defaults.object(forKey: sessionDoneKey) as? Bool) ?? true
    }
}

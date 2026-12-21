import Foundation

public enum RemoteConnectionMode: String, Codable, CaseIterable, Identifiable, Sendable {
    case relay, tailscale
    public var id: String { rawValue }
    public var label: String { self == .relay ? "Cloud Relay" : "Tailscale" }
    public var shortTitle: String { label }
    public var subtitle: String { self == .relay ? "QR 간편 연결 · VPN 없이 어디서나" : "직접 연결 · 같은 Tailnet 내 초저지연" }
    public var symbol: String { self == .relay ? "cloud.fill" : "network.badge.shield.half.filled" }
}

public struct TailscaleInfo: Codable, Hashable, Sendable {
    public var installed: Bool; public var running: Bool; public var dnsName: String?; public var ip: String?
    public var suggestedHttpsUrl: String?; public var suggestedHttpUrl: String?; public var note: String?

    public init(installed: Bool = false, running: Bool = false, dnsName: String? = nil, ip: String? = nil,
                suggestedHttpsUrl: String? = nil, suggestedHttpUrl: String? = nil, note: String? = nil) {
        self.installed = installed; self.running = running; self.dnsName = dnsName; self.ip = ip
        self.suggestedHttpsUrl = suggestedHttpsUrl; self.suggestedHttpUrl = suggestedHttpUrl; self.note = note
    }
    enum CodingKeys: String, CodingKey { case installed, running, dnsName, ip, suggestedHttpsUrl, suggestedHttpUrl, note }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        installed = c.decodeBool(.installed); running = c.decodeBool(.running); dnsName = c.decodeLossy(.dnsName)
        ip = c.decodeLossy(.ip); suggestedHttpsUrl = c.decodeLossy(.suggestedHttpsUrl)
        suggestedHttpUrl = c.decodeLossy(.suggestedHttpUrl); note = c.decodeLossy(.note)
    }
    public var bestSuggestedURL: String? { suggestedHttpsUrl?.nonEmptyTrimmed ?? suggestedHttpUrl?.nonEmptyTrimmed }
}

public struct NotificationSettingsPayload: Codable, Hashable, Sendable {
    public var chat: Bool; public var cards: Bool; public var sessionDone: Bool
    public init(chat: Bool = true, cards: Bool = true, sessionDone: Bool = true) { self.chat = chat; self.cards = cards; self.sessionDone = sessionDone }
    enum CodingKeys: String, CodingKey { case chat, cards, approvals, sessionDone }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        chat = c.decodeBool(.chat, default: true)
        cards = c.decodeLossy(.cards) ?? c.decodeLossy(.approvals) ?? true
        sessionDone = c.decodeBool(.sessionDone, default: true)
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(chat, forKey: .chat); try c.encode(cards, forKey: .cards); try c.encode(sessionDone, forKey: .sessionDone)
    }
}

public struct AppSettingsPayload: Decodable, Hashable, Sendable {
    public var connectionMode: RemoteConnectionMode; public var rawConnectionMode: String
    public var relayUrl: String?; public var relayConfigured: Bool; public var relayConnected: Bool
    public var relayPublicUrl: String?; public var relayMachineId: String?
    public var tailscaleUrl: String?; public var tailscale: TailscaleInfo; public var localUrl: String?
    public var defaultAutoOrchestrate: Bool; public var defaultWorktree: Bool; public var workspaceRoot: String?
    public var notifications: NotificationSettingsPayload
    public var hasAgyImageGen: Bool; public var imageGenEngine: String
    public var hasGeminiApiKey: Bool; public var geminiApiKeySource: String; public var imageModel: String

    public init(connectionMode: RemoteConnectionMode = .relay, rawConnectionMode: String = "relay",
                relayUrl: String? = nil, relayConfigured: Bool = false, relayConnected: Bool = false,
                relayPublicUrl: String? = nil, relayMachineId: String? = nil, tailscaleUrl: String? = nil,
                tailscale: TailscaleInfo = TailscaleInfo(), localUrl: String? = nil, defaultAutoOrchestrate: Bool = true,
                defaultWorktree: Bool = true, workspaceRoot: String? = nil, notifications: NotificationSettingsPayload = NotificationSettingsPayload(),
                hasAgyImageGen: Bool = false, imageGenEngine: String = "none", hasGeminiApiKey: Bool = false,
                geminiApiKeySource: String = "none", imageModel: String = "gemini-nano-banana-3") {
        self.connectionMode = connectionMode; self.rawConnectionMode = rawConnectionMode
        self.relayUrl = relayUrl; self.relayConfigured = relayConfigured; self.relayConnected = relayConnected
        self.relayPublicUrl = relayPublicUrl; self.relayMachineId = relayMachineId; self.tailscaleUrl = tailscaleUrl
        self.tailscale = tailscale; self.localUrl = localUrl; self.defaultAutoOrchestrate = defaultAutoOrchestrate
        self.defaultWorktree = defaultWorktree; self.workspaceRoot = workspaceRoot; self.notifications = notifications
        self.hasAgyImageGen = hasAgyImageGen; self.imageGenEngine = imageGenEngine
        self.hasGeminiApiKey = hasGeminiApiKey; self.geminiApiKeySource = geminiApiKeySource; self.imageModel = imageModel
    }

    private struct NestedSettings: Decodable {
        var connectionMode, mode, relayUrl, tailscaleUrl, workspaceRoot, imageGenEngine, geminiApiKeySource, imageModel: String?
        var defaultAutoOrchestrate, defaultWorktree, notifyChat, notifyApprovals, notifyCards, notifySessionDone, hasAgyImageGen, hasGeminiApiKey: Bool?
        var notifications: NotificationSettingsPayload?
    }
    private struct RelayStatusObj: Decodable { var configured, connected: Bool?; var url, relayUrl, publicUrl, machineId: String? }
    private struct ConnectionObj: Decodable { var mode, localUrl: String?; var relay: RelayStatusObj?; var tailscale: TailscaleInfo? }

    enum CodingKeys: String, CodingKey {
        case settings, connection, connectionMode, mode, relayUrl, relayConnected, relayPublicUrl, publicUrl, relay
        case tailscaleUrl, tailscale, localUrl, defaultAutoOrchestrate, defaultWorktree, workspaceRoot
        case notifications, notifyChat, notifyApprovals, notifyCards, notifySessionDone
        case hasAgyImageGen, imageGenEngine, hasGeminiApiKey, geminiApiKeySource, imageModel
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let n: NestedSettings? = c.decodeLossy(.settings), conn: ConnectionObj? = c.decodeLossy(.connection)
        let rObj: RelayStatusObj? = conn?.relay ?? c.decodeLossy(.relay)
        rawConnectionMode = (n?.connectionMode ?? conn?.mode ?? c.decodeLossy(.connectionMode) ?? c.decodeLossy(.mode) ?? n?.mode ?? "relay").lowercased()
        connectionMode = RemoteConnectionMode(rawValue: rawConnectionMode) ?? .relay
        relayUrl = n?.relayUrl ?? c.decodeLossy(.relayUrl) ?? rObj?.relayUrl
        relayConnected = rObj?.connected ?? c.decodeBool(.relayConnected)
        relayPublicUrl = rObj?.url ?? rObj?.publicUrl ?? c.decodeLossy(.relayPublicUrl) ?? c.decodeLossy(.publicUrl)
        relayConfigured = rObj?.configured ?? (relayUrl?.isEmpty == false || relayPublicUrl?.isEmpty == false)
        relayMachineId = rObj?.machineId
        tailscaleUrl = n?.tailscaleUrl ?? c.decodeLossy(.tailscaleUrl)
        tailscale = conn?.tailscale ?? c.decodeLossy(.tailscale) ?? TailscaleInfo()
        localUrl = conn?.localUrl ?? c.decodeLossy(.localUrl)
        defaultAutoOrchestrate = n?.defaultAutoOrchestrate ?? c.decodeBool(.defaultAutoOrchestrate, default: true)
        defaultWorktree = n?.defaultWorktree ?? c.decodeBool(.defaultWorktree, default: true)
        workspaceRoot = n?.workspaceRoot ?? c.decodeLossy(.workspaceRoot)
        hasAgyImageGen = n?.hasAgyImageGen ?? c.decodeBool(.hasAgyImageGen)
        imageGenEngine = n?.imageGenEngine ?? c.decodeLossy(.imageGenEngine) ?? (hasAgyImageGen ? "agy" : "none")
        hasGeminiApiKey = n?.hasGeminiApiKey ?? c.decodeBool(.hasGeminiApiKey)
        geminiApiKeySource = n?.geminiApiKeySource ?? c.decodeString(.geminiApiKeySource, default: "none")
        imageModel = n?.imageModel ?? c.decodeString(.imageModel, default: "gemini-nano-banana-3")
        notifications = n?.notifications ?? c.decodeLossy(.notifications) ?? NotificationSettingsPayload(
            chat: n?.notifyChat ?? c.decodeBool(.notifyChat, default: true),
            cards: n?.notifyApprovals ?? n?.notifyCards ?? c.decodeLossy(.notifyApprovals) ?? c.decodeBool(.notifyCards, default: true),
            sessionDone: n?.notifySessionDone ?? c.decodeBool(.notifySessionDone, default: true))
    }
}

public enum NotificationPreferences {
    public static let chatKey = "ax.notify.chat"
    public static let cardsKey = "ax.notify.cards"
    public static let sessionDoneKey = "ax.notify.sessionDone"

    private static func flag(_ key: String, in defaults: UserDefaults = .standard) -> Bool { (defaults.object(forKey: key) as? Bool) ?? true }
    public static var chatEnabled: Bool { get { flag(chatKey) } set { UserDefaults.standard.set(newValue, forKey: chatKey) } }
    public static var cardsEnabled: Bool { get { flag(cardsKey) } set { UserDefaults.standard.set(newValue, forKey: cardsKey) } }
    public static var sessionDoneEnabled: Bool { get { flag(sessionDoneKey) } set { UserDefaults.standard.set(newValue, forKey: sessionDoneKey) } }

    public static func shouldNotify(event: AppEvent, defaults: UserDefaults = .standard) -> Bool {
        switch event.kind {
        case .card: flag(cardsKey, in: defaults)
        case .message: !event.isOwner && event.to == nil && (event.channel ?? "").isEmpty && flag(chatKey, in: defaults)
        case .delegation:
            event.state.map { ["done", "failed", "error"].contains($0.lowercased()) } == true && flag(sessionDoneKey, in: defaults)
        default: false
        }
    }

    public static func shouldNotifySessionDone(defaults: UserDefaults = .standard) -> Bool { flag(sessionDoneKey, in: defaults) }
}

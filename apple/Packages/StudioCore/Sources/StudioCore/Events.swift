import Foundation

public struct Person: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public var avatar: String?
    public init(id: String, name: String, avatar: String? = nil) { self.id = id; self.name = name; self.avatar = avatar }
}

public struct Choice: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var label: String
}

public struct LinkItem: Codable, Hashable, Sendable {
    public var label: String
    public var url: String
}

public struct Attachment: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public var contentType: String
    public var size: Int?
    public var url: String
    public var isImage: Bool { FileTypeDetector.detect(fileName: name, contentType: contentType) == .image }

    public init(id: String, name: String, contentType: String, size: Int? = nil, url: String) {
        self.id = id; self.name = name; self.contentType = contentType; self.size = size; self.url = url
    }
}

public struct CardOption: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var label: String
    public var tone: String?
    public var detail: String?
    public var isDanger: Bool { tone == "danger" }
    public var isPrimary: Bool { tone == "primary" }
}

public struct CardSelect: Codable, Hashable, Sendable, Identifiable {
    public struct Option: Codable, Hashable, Sendable, Identifiable {
        public var id: String
        public var label: String
        public var description: String?
    }
    public var id: String
    public var placeholder: String?
    public var min: Int?
    public var max: Int?
    public var choices: [Option]
}

public struct CardForm: Codable, Hashable, Sendable {
    public struct Field: Codable, Hashable, Sendable, Identifiable {
        public var id: String
        public var label: String
        public var value: String?
        public var multiline: Bool?
        public var required: Bool?
        public var secret: Bool?
    }
    public var id: String
    public var title: String
    public var fields: [Field]
}

public struct Amount: Codable, Hashable, Sendable {
    public var value: Double
    public var currency: String
    public var formatted: String {
        value.formatted(.currency(code: currency).precision(.fractionLength(currency == "KRW" ? 0 : 2)))
    }
}

public struct ThreadRef: Codable, Hashable, Sendable {
    public var id: String
    public var title: String
    public var start: Bool?
}

public struct RememberOffer: Codable, Hashable, Sendable {
    public var label: String
    public var detail: String?
}

/// The assistant's browser stopped where the owner has to act on the page itself (ax-devstudio #168): open the remote
/// browser screen. `view` is "browser-live"; `reason` login | payment | consent | captcha | other.
public struct LiveView: Codable, Hashable, Sendable {
    public var view: String
    public var reason: String?
    public var url: String?

    public init(view: String, reason: String? = nil, url: String? = nil) { self.view = view; self.reason = reason; self.url = url }

    public var isBrowser: Bool { view == "browser-live" }
    /// One line saying why the owner should open it.
    public var why: String {
        switch reason {
        case "login": "로그인이 필요해요"
        case "payment": "결제 확인이 필요해요"
        case "consent": "동의가 필요해요"
        case "captcha": "사람인지 확인이 필요해요"
        case "check": "확인할 화면이 있어요"
        default: "직접 확인이 필요해요"
        }
    }
}

/// 댓글 (feature `reply`): the line an owner message answers, shown as a quote above it.
public struct ReplyRef: Codable, Hashable, Sendable {
    public var seq: Int
    public var name: String
    public var text: String
    public init(seq: Int, name: String, text: String) { self.seq = seq; self.name = name; self.text = text }
}

/// One line of the server's ordered event log (APP-PROTOCOL v1 + ax-devstudio additions). Flat so new fields never break decoding.
public struct AppEvent: Codable, Hashable, Sendable, Identifiable {
    public enum Kind: String, Sendable { case message, notice, card, cardClosed = "card_closed", delegation, reaction, read, unknown }

    public var type: String
    public var seq: Int
    public var at: Date
    public var channel: String?
    public var author: Person?
    public var to: Person?
    public var links: [LinkItem]?
    public var attachments: [Attachment]?
    public var imageUrl: String?
    public var thread: ThreadRef?
    public var clientId: String?

    // message / notice
    public var role: String?
    public var text: String?
    public var choices: [Choice]?
    public var live: LiveView?
    public var replyTo: ReplyRef?

    // card
    public var cardId: String?
    public var summary: String?
    public var note: String?
    public var effects: [String]?
    public var effectLabels: [String]?
    public var expiresAt: Date?
    public var options: [CardOption]?
    public var selects: [CardSelect]?
    public var form: CardForm?
    public var freeText: Bool?
    public var amount: Amount?
    public var remember: RememberOffer?
    public var p0: Bool?

    // card_closed
    public var state: String?
    public var answer: String?

    // delegation
    public var bot: Person?
    public var botChannel: String?
    public var task: String?

    // reaction
    public var target: Int?
    public var emoji: String?
    public var by: Person?

    // read
    public var upTo: Int?

    public var id: Int { seq }
    public var kind: Kind { Kind(rawValue: type) ?? .unknown }
    public var room: String { channel ?? "" }
    public var isOwner: Bool { kind == .message && role == "owner" }

    public init(type: String, seq: Int, at: Date, channel: String? = nil, role: String? = nil, text: String? = nil) {
        self.type = type; self.seq = seq; self.at = at; self.channel = channel; self.role = role; self.text = text
    }

    enum CodingKeys: String, CodingKey {
        case type, seq, at, channel, author, to, links, attachments, imageUrl, thread, clientId, role, text, choices, live, replyTo
        case cardId, summary, note, effects, effectLabels, expiresAt, options, selects, form, freeText, amount, remember, p0
        case state, answer, bot, botChannel, task, target, emoji, by, upTo
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        type = try c.decode(String.self, forKey: .type)
        seq = try c.decode(Int.self, forKey: .seq)
        at = (try? c.decode(Date.self, forKey: .at)) ?? .now
        func opt<T: Decodable>(_ k: CodingKeys) -> T? { try? c.decodeIfPresent(T.self, forKey: k) }
        channel = opt(.channel); author = opt(.author); to = opt(.to); links = opt(.links); attachments = opt(.attachments)
        imageUrl = opt(.imageUrl); thread = opt(.thread); clientId = opt(.clientId); role = opt(.role); text = opt(.text)
        choices = opt(.choices); live = opt(.live); replyTo = opt(.replyTo); cardId = opt(.cardId); summary = opt(.summary); note = opt(.note); effects = opt(.effects)
        effectLabels = opt(.effectLabels); expiresAt = opt(.expiresAt); options = opt(.options); selects = opt(.selects)
        form = opt(.form); freeText = opt(.freeText); amount = opt(.amount); remember = opt(.remember); p0 = opt(.p0)
        state = opt(.state); answer = opt(.answer); bot = opt(.bot); botChannel = opt(.botChannel); task = opt(.task)
        target = opt(.target); emoji = opt(.emoji); by = opt(.by); upTo = opt(.upTo)
    }

    /// A short single line for lists, widgets and notifications.
    public var previewLine: String {
        switch kind {
        case .message, .notice: (text ?? "").replacingOccurrences(of: "\n", with: " ")
        case .card: summary ?? "결재"
        case .delegation: "\(bot?.name ?? "팀") · \(task ?? "")"
        default: ""
        }
    }
}

public struct EventsPage: Codable, Sendable {
    public var events: [AppEvent]
    public var lastSeq: Int
    public var oldestSeq: Int?
}

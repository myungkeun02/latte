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
    public var kind: String?
    public var isImage: Bool {
        if kind == "image" { return true }
        if kind == "file" { return false }
        return FileTypeDetector.detect(fileName: name, contentType: contentType) == .image
    }

    public init(id: String, name: String, contentType: String, size: Int? = nil, url: String, kind: String? = nil) {
        self.id = id; self.name = name; self.contentType = contentType; self.size = size; self.url = url; self.kind = kind
    }

    enum CodingKeys: String, CodingKey { case id, name, contentType, size, url, kind }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decode(String.self, forKey: .id)) ?? UUID().uuidString
        name = (try? c.decode(String.self, forKey: .name)) ?? "file"
        contentType = (try? c.decodeIfPresent(String.self, forKey: .contentType)) ?? "application/octet-stream"
        size = try? c.decodeIfPresent(Int.self, forKey: .size)
        url = (try? c.decode(String.self, forKey: .url)) ?? ""
        kind = try? c.decodeIfPresent(String.self, forKey: .kind)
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

/// Analytical section inside a rich Latte assistant reply (`MessageEvent.sections`).
public struct LatteSection: Codable, Hashable, Sendable, Identifiable {
    public var heading: String
    public var body: String
    public var id: String { "\(heading)|\(body.prefix(40))" }

    public init(heading: String, body: String) {
        self.heading = heading
        self.body = body
    }
}

/// One row inside a `LatteStructuredCard` (`timeline`, `comparison`, or `checklist`).
/// Decodes leniently so timeline dates, comparison values, and checklist status/done fields all work cleanly.
public struct LatteStructuredItem: Codable, Hashable, Sendable, Identifiable {
    public var label: String
    public var detail: String?
    public var date: String?
    public var value: String?
    public var status: String?
    public var done: Bool?

    public var id: String { "\(label)|\(detail ?? value ?? "")|\(date ?? "")" }

    public init(
        label: String,
        detail: String? = nil,
        date: String? = nil,
        value: String? = nil,
        status: String? = nil,
        done: Bool? = nil
    ) {
        self.label = label
        self.detail = detail
        self.date = date
        self.value = value
        self.status = status
        self.done = done
    }

    enum CodingKeys: String, CodingKey { case label, detail, date, value, status, done }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        label = (try? c.decode(String.self, forKey: .label)) ?? ""
        detail = try? c.decodeIfPresent(String.self, forKey: .detail)
        date = try? c.decodeIfPresent(String.self, forKey: .date)
        value = try? c.decodeIfPresent(String.self, forKey: .value)
        status = try? c.decodeIfPresent(String.self, forKey: .status)
        done = try? c.decodeIfPresent(Bool.self, forKey: .done)
    }

    /// Unified display detail (`detail`, falling back to `value`).
    public var displayDetail: String? {
        if let d = detail, !d.isEmpty { return d }
        if let v = value, !v.isEmpty { return v }
        return nil
    }

    /// Whether a checklist item should be shown as checked.
    public var isChecked: Bool {
        if let done { return done }
        guard let s = status?.lowercased() else { return false }
        return ["done", "completed", "complete", "passed", "pass", "checked", "ok", "true"].contains(s)
    }
}

/// Structured info card attached to a Latte reply (`timeline` | `comparison` | `checklist`).
public struct LatteStructuredCard: Codable, Hashable, Sendable {
    public var kind: String
    public var title: String
    public var items: [LatteStructuredItem]

    public init(kind: String, title: String, items: [LatteStructuredItem]) {
        self.kind = kind
        self.title = title
        self.items = items
    }

    enum CodingKeys: String, CodingKey { case kind, title, items }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = (try? c.decode(String.self, forKey: .kind)) ?? "checklist"
        title = (try? c.decode(String.self, forKey: .title)) ?? ""
        items = (try? c.decodeIfPresent([LatteStructuredItem].self, forKey: .items)) ?? []
    }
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
    public var sections: [LatteSection]?
    public var structuredCard: LatteStructuredCard?
    public var nextActions: [String]?
    public var devSession: String?
    public var workId: String?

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
        case sections, structuredCard, nextActions, devSession, workId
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
        choices = opt(.choices); live = opt(.live); replyTo = opt(.replyTo)
        sections = opt(.sections); structuredCard = opt(.structuredCard); nextActions = opt(.nextActions)
        devSession = opt(.devSession); workId = opt(.workId)
        cardId = opt(.cardId); summary = opt(.summary); note = opt(.note); effects = opt(.effects)
        effectLabels = opt(.effectLabels); expiresAt = opt(.expiresAt); options = opt(.options); selects = opt(.selects)
        form = opt(.form); freeText = opt(.freeText); amount = opt(.amount); remember = opt(.remember); p0 = opt(.p0)
        state = opt(.state); answer = opt(.answer); bot = opt(.bot); botChannel = opt(.botChannel); task = opt(.task)
        target = opt(.target); emoji = opt(.emoji); by = opt(.by); upTo = opt(.upTo)
    }

    /// A short single line for lists, widgets and notifications.
    public var previewLine: String {
        switch kind {
        case .message, .notice:
            let base = (text ?? "").replacingOccurrences(of: "\n", with: " ")
            if !base.isEmpty { return base }
            if let title = structuredCard?.title, !title.isEmpty { return title }
            if let heading = sections?.first?.heading, !heading.isEmpty { return heading }
            return ""
        case .card: return summary ?? "결재"
        case .delegation: return "\(bot?.name ?? "팀") · \(task ?? "")"
        default: return ""
        }
    }
}

public struct EventsPage: Codable, Sendable {
    public var events: [AppEvent]
    public var lastSeq: Int
    public var oldestSeq: Int?
    public var hasMore: Bool?
}

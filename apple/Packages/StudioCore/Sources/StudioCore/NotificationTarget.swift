import Foundation

/// Keep malformed card replies out of chat. The empty channel is a valid, explicit Latte destination.
public struct NotificationTarget: Sendable {
    public enum Reply: Equatable, Sendable {
        case card(String)
        case room(String)
    }

    public let route: DetachedWindowTarget
    public let reply: Reply?

    public init(category: String, userInfo: [AnyHashable: Any]) {
        let channel = userInfo["channel"] as? String
        let card = userInfo["cardId"] as? String
        let isCard = category == "AX_CARD" || category == "AX_OPEN" || userInfo["cardId"] != nil
        let session = userInfo["devSession"] as? String
        if let session, !session.isEmpty {
            route = .devSession(session)
        } else if isCard {
            route = .section("approvals")
        } else {
            route = .room(channel ?? "")
        }

        if let card, !card.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            reply = .card(card)
        } else if !isCard, category == "AX_MSG", let channel {
            reply = .room(channel)
        } else {
            reply = nil
        }
    }
}

import SwiftUI
import UserNotifications

// MARK: - Corner Radius Tokens (Locked 3-tier system)

enum StudioRadius {
    /// Controls, inputs, buttons, pills, compact rows.
    static let control: CGFloat = 8
    /// Content cards, list containers, panels.
    static let card: CGFloat = 12
    /// Floating sheets, overlays, glass bars, command palette.
    static let sheet: CGFloat = 16
}

// MARK: - Surface Modifiers (3-tier hierarchy)

extension View {
    /// Tier 1: Quiet base canvas.
    func studioCanvas() -> some View {
        background(.background)
    }

    /// Tier 2: Crisp solid elevated card with 1px hairline border (replaces heavy nested glass).
    func studioElevated(cornerRadius: CGFloat = StudioRadius.card, tint: Color? = nil) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        return self
            .background(tint.map { AnyShapeStyle($0.opacity(0.06)) } ?? AnyShapeStyle(Color.clear), in: shape)
            .background(.background.secondary, in: shape)
            .overlay(shape.strokeBorder(tint.map { $0.opacity(0.22) } ?? Color.primary.opacity(0.08), lineWidth: 1))
    }

    /// Tier 3: Liquid Glass reserved strictly for floating chrome (tab bars, popovers, toasts, pills).
    func studioGlassFloating(cornerRadius: CGFloat = StudioRadius.sheet, interactive: Bool = false, tint: Color? = nil) -> some View {
        var glass = Glass.regular
        if let tint { glass = glass.tint(tint) }
        if interactive { glass = glass.interactive() }
        return glassEffect(glass, in: .rect(cornerRadius: cornerRadius))
    }
}

// MARK: - Core Primitives

/// Solid hairline-bordered content card (`StudioRadius.card`).
struct StudioCard<Content: View>: View {
    var tint: Color? = nil
    var padding: CGFloat = 14
    var spacing: CGFloat = 12
    @ViewBuilder var content: Content

    init(tint: Color? = nil, padding: CGFloat = 14, spacing: CGFloat = 12, @ViewBuilder content: () -> Content) {
        self.tint = tint
        self.padding = padding
        self.spacing = spacing
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: spacing) { content }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(padding)
            .studioElevated(cornerRadius: StudioRadius.card, tint: tint)
    }
}

/// Interactive selectable/tappable card with hover lift and crisp active border.
struct StudioActionCard<Content: View>: View {
    var selected: Bool = false
    var tint: Color = .accentColor
    var padding: CGFloat = 14
    var action: () -> Void
    @ViewBuilder var content: Content

    init(selected: Bool = false, tint: Color = .accentColor, padding: CGFloat = 14, action: @escaping () -> Void, @ViewBuilder content: () -> Content) {
        self.selected = selected
        self.tint = tint
        self.padding = padding
        self.action = action
        self.content = content()
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: StudioRadius.card, style: .continuous)
        Button(action: action) {
            content
                .padding(padding)
                .frame(maxWidth: .infinity, alignment: .topLeading)
                .contentShape(shape)
        }
        .buttonStyle(.plain)
        .background(selected ? tint.opacity(0.10) : Color.clear, in: shape)
        .background(.background.secondary, in: shape)
        .overlay(shape.strokeBorder(selected ? tint.opacity(0.65) : Color.primary.opacity(0.09), lineWidth: selected ? 1.5 : 1))
        .desktopHoverLift(cornerRadius: StudioRadius.card)
        .opacity(selected ? 1 : 0.92)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// Compact semantic badge with monospaced digits and numeric transition.
struct StudioBadge: View {
    var text: String
    var symbol: String? = nil
    var tint: Color = .secondary
    var filled: Bool = false
    var shrinks: Bool = false

    var body: some View {
        HStack(spacing: 4) {
            if let symbol { Image(systemName: symbol) }
            Text(text).lineLimit(1).truncationMode(.middle)
        }
        .font(.caption2.weight(.semibold))
        .monospacedDigit()
        .contentTransition(.numericText())
        .fixedSize(horizontal: !shrinks, vertical: true)
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .foregroundStyle(filled ? Color.white : tint)
        .background(Capsule().fill(filled ? tint : tint.opacity(0.14)))
    }
}

/// Linear progress meter that preserves warning/critical tint even in unfocused macOS dark-mode windows.
struct StudioMeter: View {
    var ratio: Double
    var tint: Color
    var height: CGFloat = 5

    init(ratio: Double, tint: Color, height: CGFloat = 5) {
        self.ratio = ratio
        self.tint = tint
        self.height = height
    }

    init(percent: Int, tint: Color, height: CGFloat = 5) {
        self.ratio = Double(percent) / 100.0
        self.tint = tint
        self.height = height
    }

    var body: some View {
        let clamped = ratio.isFinite ? min(1, max(0, ratio)) : 0
        GeometryReader { geo in
            let fillWidth = clamped > 0 ? min(geo.size.width, max(height, geo.size.width * clamped)) : 0
            ZStack(alignment: .leading) {
                Capsule().fill(Color.primary.opacity(0.12))
                if fillWidth > 0 {
                    Capsule().fill(tint).frame(width: fillWidth)
                }
            }
        }
        .frame(height: height)
    }
}

/// Unified inline status / warning / error banner.
struct StudioBanner: View {
    var message: String
    var symbol: String = "exclamationmark.triangle.fill"
    var tint: Color = .orange
    var onDismiss: (() -> Void)? = nil

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: symbol)
                .font(.caption.weight(.semibold))
                .foregroundStyle(tint)
            Text(message)
                .font(.caption)
                .foregroundStyle(.primary)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            if let onDismiss {
                Button(action: onDismiss) {
                    Image(systemName: "xmark")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 20, height: 20)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("닫기")
            }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 8)
        .background(tint.opacity(0.10), in: RoundedRectangle(cornerRadius: StudioRadius.control, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: StudioRadius.control, style: .continuous)
                .strokeBorder(tint.opacity(0.22), lineWidth: 0.75)
        )
    }
}

/// Key-value metadata row with optional one-tap copy + transient checkmark feedback.
struct StudioInfoRow: View {
    var title: String
    var value: String
    var copyable: Bool = false
    var actionLabel: String? = nil
    var onAction: (() -> Void)? = nil
    @State private var copied = false

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(title)
                .font(.subheadline)
                .foregroundStyle(.secondary)
            Spacer(minLength: 8)
            Text(value)
                .font(.subheadline.monospaced())
                .multilineTextAlignment(.trailing)
                .lineLimit(1)
                .truncationMode(.middle)
                .textSelection(.enabled)
            if copyable {
                Button {
                    Clipboard.copy(value)
                    Haptics.success()
                    copied = true
                    Task {
                        try? await Task.sleep(for: .seconds(1.4))
                        copied = false
                    }
                } label: {
                    Image(systemName: copied ? "checkmark" : "doc.on.doc")
                        .font(.caption)
                        .foregroundStyle(copied ? .green : .secondary)
                        .contentTransition(.symbolEffect(.replace))
                }
                .buttonStyle(.plain)
                .help("복사")
                .accessibilityLabel("\(title) 복사")
            }
            if let actionLabel, let onAction {
                Button(actionLabel, action: onAction)
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
            }
        }
    }
}

// MARK: - Shared Notification Categories (iOS & macOS)

/// Notification categories and action identifiers shared across iOS and macOS notifiers and push payloads.
enum NotificationIDs {
    static let devPermission = "DEV_PERM"
    static let devAsk = "DEV_ASK"
    static let card = "AX_CARD"
    static let open = "AX_OPEN"
    static let message = "AX_MSG"

    static let permAllow = "DEV_PERM_ALLOW"
    static let permSession = "DEV_PERM_SESSION"
    static let permDeny = "DEV_PERM_DENY"
    static let askReply = "DEV_ASK_REPLY"
    static let cardApprove = "approve"
    static let cardDeny = "deny"
    static let reply = "reply"

    static func permissionDecision(for action: String) -> String? {
        switch action {
        case permAllow: "allow"
        case permSession: "allow_session"
        case permDeny: "deny"
        default: nil
        }
    }

    static var categories: Set<UNNotificationCategory> {
        let allow = UNNotificationAction(identifier: permAllow, title: "허용", options: [])
        let session = UNNotificationAction(identifier: permSession, title: "세션 동안 허용", options: [])
        let deny = UNNotificationAction(identifier: permDeny, title: "거절", options: [.destructive])
        let askReply = UNTextInputNotificationAction(
            identifier: NotificationIDs.askReply, title: "답변 보내기", options: [],
            textInputButtonTitle: "전송", textInputPlaceholder: "에이전트에게 보낼 답변"
        )
        let approve = UNNotificationAction(identifier: cardApprove, title: "승인", options: [.authenticationRequired])
        let cardDenyAction = UNNotificationAction(identifier: cardDeny, title: "거절", options: [.destructive, .authenticationRequired])
        let reply = UNTextInputNotificationAction(identifier: NotificationIDs.reply, title: "답하기", options: [], textInputButtonTitle: "보내기", textInputPlaceholder: "답장")
        return [
            UNNotificationCategory(identifier: devPermission, actions: [allow, session, deny], intentIdentifiers: [],
                                   hiddenPreviewsBodyPlaceholder: "에이전트가 승인을 기다려요", options: []),
            UNNotificationCategory(identifier: devAsk, actions: [askReply], intentIdentifiers: [],
                                   hiddenPreviewsBodyPlaceholder: "에이전트가 질문했어요", options: []),
            UNNotificationCategory(identifier: card, actions: [approve, cardDenyAction, reply], intentIdentifiers: []),
            UNNotificationCategory(identifier: open, actions: [reply], intentIdentifiers: []),
            UNNotificationCategory(identifier: message, actions: [reply], intentIdentifiers: []),
        ]
    }
}

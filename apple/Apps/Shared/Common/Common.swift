import SwiftUI
import StudioCore
#if os(iOS)
import UIKit
typealias PlatformImage = UIImage
#else
import AppKit
typealias PlatformImage = NSImage
#endif

extension Image {
    init(platformImage: PlatformImage) {
        #if os(iOS)
        self.init(uiImage: platformImage)
        #else
        self.init(nsImage: platformImage)
        #endif
    }
}

/// Image cache for server files (they need the device token).
@MainActor
final class ImageLoader {
    static let shared = ImageLoader()
    private let cache = NSCache<NSString, PlatformImage>()

    func cached(_ key: String) -> PlatformImage? { cache.object(forKey: key as NSString) }

    /// Pre-populates the in-memory cache from local bytes so newly uploaded attachments render with zero flicker.
    func seed(_ ref: String, data: Data) {
        guard !ref.isEmpty, let img = PlatformImage(data: data) else { return }
        cache.setObject(img, forKey: ref as NSString)
    }

    func load(_ ref: String, client: APIClient?) async -> PlatformImage? {
        if let hit = cached(ref) { return hit }
        let data: Data?
        if let client { data = try? await client.data(ref) }
        else if let u = URL(string: ref) { data = try? await URLSession.shared.data(from: u).0 }
        else { data = nil }
        guard let data, let img = PlatformImage(data: data) else { return nil }
        cache.setObject(img, forKey: ref as NSString)
        return img
    }

    func evict(_ ref: String) { cache.removeObject(forKey: ref as NSString) }
}

/// Loads `ref` (server-relative or absolute) with the device token.
struct RemoteImage: View {
    @Environment(AppStore.self) private var store
    var ref: String
    var contentMode: ContentMode = .fill
    @State private var image: PlatformImage?
    @State private var failed = false

    var body: some View {
        ZStack {
            if let image {
                Image(platformImage: image).resizable().aspectRatio(contentMode: contentMode)
            } else if failed {
                Image(systemName: "photo.badge.exclamationmark").font(.title2).foregroundStyle(.secondary)
            } else {
                Rectangle().fill(.quaternary).overlay(ProgressView())
            }
        }
        .task(id: ref) {
            image = ImageLoader.shared.cached(ref)
            if image == nil {
                image = await ImageLoader.shared.load(ref, client: store.client)
                failed = image == nil
            }
        }
    }
}

/// Avatar for a person or bot: emoji, SF symbol, or initials.
struct Avatar: View {
    var name: String
    var emoji: String? = nil
    var symbol: String? = nil
    var size: CGFloat = 36
    var tint: Color? = nil

    var body: some View {
        ZStack {
            Circle().fill((tint ?? Self.color(for: name)).gradient.opacity(0.9))
            if let emoji, !emoji.isEmpty {
                Text(emoji).font(.system(size: size * 0.5))
            } else if let symbol {
                Image(systemName: symbol).font(.system(size: size * 0.42, weight: .semibold)).foregroundStyle(.white)
            } else {
                Text(String(name.prefix(1))).font(.system(size: size * 0.44, weight: .semibold)).foregroundStyle(.white)
            }
        }
        .frame(width: size, height: size)
    }

    static func color(for name: String) -> Color {
        let palette: [Color] = [.blue, .indigo, .purple, .pink, .orange, .teal, .green, .mint, .cyan, .brown]
        let h = name.unicodeScalars.reduce(0) { ($0 &* 31 &+ Int($1.value)) & 0xffff }
        return palette[h % palette.count]
    }
}

/// Minimal native Apple SF Symbol badge for the Latte assistant.
struct LatteAvatar: View {
    var size: CGFloat = 30
    var thinking: Bool = false
    var tint: Color = .accentColor

    var body: some View {
        ZStack {
            Circle()
                .fill(tint.opacity(0.14))
                .overlay(Circle().strokeBorder(tint.opacity(0.24), lineWidth: 0.75))
            Image(systemName: "sparkles")
                .font(.system(size: size * 0.48, weight: .semibold))
                .foregroundStyle(tint)
                .symbolEffect(.pulse, options: .repeating, isActive: thinking)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

extension Date {
    /// "방금", "3분 전", "오후 2:10", "어제", "11월 3일".
    var shortLabel: String {
        let s = Date.now.timeIntervalSince(self)
        if s < -60 { return futureLabel }
        if s < 60 { return "방금" }
        if s < 3600 { return "\(Int(s / 60))분 전" }
        let cal = Calendar.current
        if cal.isDateInToday(self) { return formatted(date: .omitted, time: .shortened) }
        if cal.isDateInYesterday(self) { return "어제" }
        if s < 6 * 86400 { return formatted(.dateTime.weekday(.wide)) }
        return formatted(.dateTime.month().day())
    }

    /// A time still to come: "오늘 오후 2:30", "내일 오후 2:30", "월요일 오후 2:30", "12월 20일".
    private var futureLabel: String {
        let cal = Calendar.current
        let time = formatted(date: .omitted, time: .shortened)
        if cal.isDateInToday(self) { return "오늘 \(time)" }
        if cal.isDateInTomorrow(self) { return "내일 \(time)" }
        if timeIntervalSinceNow < 6 * 86400 { return "\(formatted(.dateTime.weekday(.wide))) \(time)" }
        return formatted(.dateTime.month().day())
    }
}

extension View {
    /// Glass surface used for floating cards and chips.
    func glassCard(cornerRadius: CGFloat = 20, interactive: Bool = false, tint: Color? = nil) -> some View {
        var glass = Glass.regular
        if let tint { glass = glass.tint(tint) }
        if interactive { glass = glass.interactive() }
        return self.glassEffect(glass, in: .rect(cornerRadius: cornerRadius))
    }

    /// Content cards: solid, crisp, readable. Liquid Glass stays on floating controls (bars, buttons, chips, composer).
    func card(cornerRadius: CGFloat = 16, tint: Color? = nil) -> some View {
        self
            .background(tint.map { AnyShapeStyle($0.opacity(0.06)) } ?? AnyShapeStyle(Color.clear), in: .rect(cornerRadius: cornerRadius))
            .background(.background.secondary, in: .rect(cornerRadius: cornerRadius))
            .overlay(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous).strokeBorder(Color.primary.opacity(0.07), lineWidth: 1))
    }

    @ViewBuilder
    func `if`<V: View>(_ condition: Bool, transform: (Self) -> V) -> some View {
        if condition { transform(self) } else { self }
    }
}

/// A capsule label like "실행 중", "PR #12". Short labels keep their full width; `shrinks` is for long free text
/// (a branch, a folder) that may be cut in the middle so a row never grows past the screen.
struct Pill: View {
    var text: String
    var symbol: String? = nil
    var tint: Color = .secondary
    var shrinks = false
    var body: some View {
        HStack(spacing: 4) {
            if let symbol { Image(systemName: symbol) }
            Text(text).lineLimit(1).truncationMode(.middle)
        }
        .font(.caption2.weight(.semibold))
        .fixedSize(horizontal: !shrinks, vertical: true)
        .padding(.horizontal, 7).padding(.vertical, 3)
        .foregroundStyle(tint)
        .background(Capsule().fill(tint.opacity(0.14)))
    }
}

struct EmptyState: View {
    var title: String
    var symbol: String
    var detail: String? = nil
    var body: some View {
        ContentUnavailableView {
            Label(title, systemImage: symbol)
        } description: {
            if let detail { Text(detail) }
        }
    }
}

/// A small status dot for the server connection: green when live, orange while (re)connecting, red when unpaired.
struct ConnectionBadge: View {
    @Environment(AppStore.self) private var store
    var size: CGFloat = 8

    var body: some View {
        Circle()
            .fill(tint)
            .frame(width: size, height: size)
            .overlay {
                if case .connecting = store.connection {
                    Circle().stroke(tint.opacity(0.5), lineWidth: 2).scaleEffect(1.8).opacity(0.6)
                }
            }
            .accessibilityLabel(store.connection.label)
            .help(store.connection.label)
    }

    private var tint: Color {
        if store.connection.isLive { return .green }
        if case .unpaired = store.connection { return .red }
        return .orange
    }
}

/// Copies text to the clipboard on both platforms.
enum Clipboard {
    static func copy(_ s: String) {
        #if os(iOS)
        UIPasteboard.general.string = s
        #else
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(s, forType: .string)
        #endif
    }
}

enum Haptics {
    static func tap() {
        #if os(iOS)
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        #endif
    }
    static func voiceStart() {
        #if os(iOS)
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        #endif
    }
    static func voiceStop() {
        #if os(iOS)
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        #endif
    }
    static func voiceCancel() {
        #if os(iOS)
        UINotificationFeedbackGenerator().notificationOccurred(.warning)
        #endif
    }
    static func success() {
        #if os(iOS)
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        #endif
    }
}

extension PlatformImage {
    /// JPEG bytes scaled down so the long side is at most `maxSide` px.
    func jpegData(maxSide: CGFloat = 2048, quality: CGFloat = 0.82) -> Data? {
        #if os(iOS)
        let s = size
        let maxDim = max(s.width, s.height)
        guard maxDim > 0 else { return nil }
        let scale = min(1, maxSide / maxDim)
        let target = CGSize(width: max(1, (s.width * scale).rounded()), height: max(1, (s.height * scale).rounded()))
        let r = UIGraphicsImageRenderer(size: target, format: { let f = UIGraphicsImageRendererFormat(); f.scale = 1; return f }())
        return r.image { _ in draw(in: CGRect(origin: .zero, size: target)) }.jpegData(compressionQuality: quality)
        #else
        var proposed = NSRect(origin: .zero, size: size)
        guard let cg = cgImage(forProposedRect: &proposed, context: nil, hints: nil) else {
            guard let tiff = tiffRepresentation, let rep = NSBitmapImageRep(data: tiff) else { return nil }
            return rep.representation(using: .jpeg, properties: [.compressionFactor: quality])
        }
        let w = CGFloat(cg.width)
        let h = CGFloat(cg.height)
        let maxDim = max(w, h)
        guard maxDim > 0 else { return nil }
        let scale = min(1, maxSide / maxDim)
        if scale >= 1 {
            let rep = NSBitmapImageRep(cgImage: cg)
            return rep.representation(using: .jpeg, properties: [.compressionFactor: quality])
        }
        let targetW = max(1, Int((w * scale).rounded()))
        let targetH = max(1, Int((h * scale).rounded()))
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: targetW,
            pixelsHigh: targetH,
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        ), let gc = NSGraphicsContext(bitmapImageRep: rep) else {
            return NSBitmapImageRep(cgImage: cg).representation(using: .jpeg, properties: [.compressionFactor: quality])
        }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = gc
        gc.imageInterpolation = .high
        let ctx = gc.cgContext
        ctx.interpolationQuality = .high
        ctx.draw(cg, in: CGRect(x: 0, y: 0, width: targetW, height: targetH))
        gc.flushGraphics()
        NSGraphicsContext.restoreGraphicsState()
        return rep.representation(using: .jpeg, properties: [.compressionFactor: quality])
        #endif
    }
}

extension View {
    /// A horizontal chip row inside a padded container: scrolls out to the container's edges (nothing is cut flat at
    /// the padding) while its first chip still lines up with the padded content.
    func bleed(_ inset: CGFloat) -> some View {
        contentMargins(.horizontal, inset, for: .scrollContent).padding(.horizontal, -inset)
    }
}

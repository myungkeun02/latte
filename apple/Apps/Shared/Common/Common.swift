import SwiftUI
import ImageIO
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

/// Bounded, server-scoped in-memory image cache for server & local attachments (100 MB / 250 entries).
@MainActor
final class ImageLoader {
    static let shared = ImageLoader()
    static let maxPixel: CGFloat = 1600
    private let cache = NSCache<NSString, PlatformImage>()

    private init() {
        cache.totalCostLimit = 100 * 1024 * 1024
        cache.countLimit = 250
    }

    static func scope(_ client: APIClient?) -> String {
        client.map { AppStore.cacheScope($0.config) } ?? ""
    }

    private static func key(_ ref: String, scope: String) -> NSString {
        (scope.isEmpty ? ref : "\(scope)|\(ref)") as NSString
    }

    func cached(_ ref: String, client: APIClient? = nil) -> PlatformImage? {
        cache.object(forKey: Self.key(ref, scope: Self.scope(client)))
    }

    func store(_ image: PlatformImage, forKey key: String, client: APIClient? = nil) {
        guard !key.isEmpty else { return }
        cache.setObject(image, forKey: Self.key(key, scope: Self.scope(client)), cost: image.estimatedByteCost)
    }

    /// Pre-populates cache from downsampled local bytes so newly uploaded attachments render with zero flicker.
    func seed(_ ref: String, data: Data, client: APIClient? = nil) {
        guard !ref.isEmpty, let img = ImageDownsampler.image(from: data, maxPixel: Self.maxPixel) else { return }
        store(img, forKey: ref, client: client)
    }

    /// `localData`: bytes just uploaded from this app for `ref`, rendered immediately without a download.
    func load(_ ref: String, client: APIClient?, localData: Data? = nil) async -> PlatformImage? {
        let scope = Self.scope(client)
        let cacheKey = Self.key(ref, scope: scope)
        if let hit = cache.object(forKey: cacheKey) { return hit }
        let px = Self.maxPixel
        if let localData {
            let local = await Task.detached(priority: .userInitiated) { ImageDownsampler.image(from: localData, maxPixel: px) }.value
            if let local {
                cache.setObject(local, forKey: cacheKey, cost: local.estimatedByteCost)
                return local
            }
        }
        let data: Data?
        if let client { data = try? await client.data(ref) }
        else if let u = URL(string: ref) { data = try? await URLSession.shared.data(from: u).0 }
        else { data = nil }
        guard let data,
              let img = await Task.detached(priority: .userInitiated, operation: { ImageDownsampler.image(from: data, maxPixel: px) }).value
        else { return nil }
        cache.setObject(img, forKey: cacheKey, cost: img.estimatedByteCost)
        return img
    }

    func evict(_ ref: String, client: APIClient? = nil) {
        cache.removeObject(forKey: Self.key(ref, scope: Self.scope(client)))
    }
}

/// Decodes images at a bounded pixel dimension via ImageIO so large 48 MP photos never spike RAM.
enum ImageDownsampler {
    static func image(from data: Data, maxPixel: CGFloat) -> PlatformImage? {
        let srcOpts = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let src = CGImageSourceCreateWithData(data as CFData, srcOpts) else {
            return PlatformImage(data: data)
        }
        let thumbOpts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: max(64, Int(maxPixel.rounded())),
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, thumbOpts as CFDictionary) else {
            return PlatformImage(data: data)
        }
        #if os(iOS)
        return UIImage(cgImage: cg)
        #else
        return NSImage(cgImage: cg, size: NSSize(width: cg.width, height: cg.height))
        #endif
    }

    static func image(from url: URL, maxPixel: CGFloat) -> PlatformImage? {
        let srcOpts = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let src = CGImageSourceCreateWithURL(url as CFURL, srcOpts) else {
            return PlatformImage(contentsOfFile: url.path)
        }
        let thumbOpts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: max(64, Int(maxPixel.rounded())),
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, thumbOpts as CFDictionary) else {
            return PlatformImage(contentsOfFile: url.path)
        }
        #if os(iOS)
        return UIImage(cgImage: cg)
        #else
        return NSImage(cgImage: cg, size: NSSize(width: cg.width, height: cg.height))
        #endif
    }
}

/// Coordinates retry state between an enclosing `RemoteImageButton` and its `RemoteImage` without nested buttons.
@MainActor @Observable
final class RemoteImageRetry {
    fileprivate(set) var failed = false
    fileprivate(set) var attempt = 0

    func retry() {
        failed = false
        attempt += 1
    }
}

extension EnvironmentValues {
    @Entry var remoteImageRetry: RemoteImageRetry?
}

/// Single interactive wrapper for a server image: retries on tap if loading failed, otherwise opens the viewer.
struct RemoteImageButton<Label: View>: View {
    var open: () -> Void
    @ViewBuilder var label: () -> Label
    @State private var retry = RemoteImageRetry()

    var body: some View {
        Button {
            if retry.failed { retry.retry() } else { open() }
        } label: {
            label().contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(retry.failed ? "다시 불러오기" : "크게 보기")
        .accessibilityHint(retry.failed ? "눌러서 다시 불러오기" : "눌러서 크게 보기")
        .environment(\.remoteImageRetry, retry)
    }
}

/// Loads `ref` (server-relative or absolute) with the device token. Inside a button, wrap with `RemoteImageButton`.
struct RemoteImage: View {
    @Environment(AppStore.self) private var store
    @Environment(\.remoteImageRetry) private var hostRetry
    var ref: String
    var contentMode: ContentMode = .fill
    var localData: Data? = nil
    @State private var image: PlatformImage?
    @State private var failed = false
    @State private var attempt = 0
    @State private var shownRef = ""
    @State private var shownScope = ""

    var body: some View {
        ZStack {
            if let image = image ?? ImageLoader.shared.cached(ref, client: store.client) {
                Image(platformImage: image).resizable().aspectRatio(contentMode: contentMode)
            } else if failed {
                if hostRetry != nil {
                    failure.frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    Button {
                        attempt += 1
                    } label: {
                        failure
                    }
                    .buttonStyle(.plain)
                    .help("다시 불러오기")
                    .accessibilityHint("눌러서 다시 불러오기")
                }
            } else {
                Rectangle().fill(.quaternary).overlay(ProgressView())
            }
        }
        .task(id: "\(ref)|\(store.connection.isLive)|\(ImageLoader.scope(store.client))|\(attempt)|\(hostRetry?.attempt ?? 0)") {
            let current = ref
            let client = store.client
            let scope = ImageLoader.scope(client)
            if shownScope != scope {
                shownScope = scope
                image = nil
            }
            if shownRef != current {
                shownRef = current
                image = nil
            }
            setFailed(false)
            if let hit = ImageLoader.shared.cached(current, client: client) {
                image = hit
                return
            }
            guard image == nil else { return }
            let loaded = await ImageLoader.shared.load(current, client: client, localData: localData)
            guard !Task.isCancelled, shownRef == current, ImageLoader.scope(store.client) == scope else { return }
            image = loaded
            setFailed(loaded == nil)
        }
    }

    private func setFailed(_ value: Bool) {
        if failed != value { failed = value }
        if let hostRetry, hostRetry.failed != value { hostRetry.failed = value }
    }

    private var failure: some View {
        VStack(spacing: 4) {
            Image(systemName: "photo.badge.exclamationmark").font(.title2)
            Label("다시 시도", systemImage: "arrow.clockwise")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.tint)
        }
        .foregroundStyle(.secondary)
        .padding(6)
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("이미지를 불러오지 못했어요")
    }
}

/// Avatar for a person or bot: emoji, SF symbol, or initials.
struct Avatar: View {
    var name: String, emoji: String? = nil, symbol: String? = nil, size: CGFloat = 36, tint: Color? = nil
    var body: some View {
        ZStack {
            Circle().fill((tint ?? Self.color(for: name)).gradient.opacity(0.9))
            if let emoji, !emoji.isEmpty { Text(emoji).font(.system(size: size * 0.5)) }
            else if let symbol { Image(systemName: symbol).font(.system(size: size * 0.42, weight: .semibold)).foregroundStyle(.white) }
            else { Text(String(name.prefix(1))).font(.system(size: size * 0.44, weight: .semibold)).foregroundStyle(.white) }
        }
        .frame(width: size, height: size)
    }

    static func color(for name: String) -> Color {
        let palette: [Color] = [.blue, .indigo, .purple, .pink, .orange, .teal, .green, .mint, .cyan, .brown]
        return palette[name.unicodeScalars.reduce(0) { ($0 &* 31 &+ Int($1.value)) & 0xffff } % palette.count]
    }
}

/// Minimal native Apple SF Symbol badge for the Latte assistant.
struct LatteAvatar: View {
    var size: CGFloat = 30, thinking: Bool = false, tint: Color = .accentColor
    var body: some View {
        ZStack {
            Circle().fill(tint.opacity(0.14)).overlay(Circle().strokeBorder(tint.opacity(0.24), lineWidth: 0.75))
            Image(systemName: "sparkles").font(.system(size: size * 0.48, weight: .semibold)).foregroundStyle(tint)
                .symbolEffect(.pulse, options: .repeating, isActive: thinking)
        }
        .frame(width: size, height: size).accessibilityHidden(true)
    }
}

extension Date {
    var shortLabel: String {
        let s = Date.now.timeIntervalSince(self)
        if s < -60 { return futureLabel }
        if s < 60 { return "방금" }
        if s < 3600 { return "\(Int(s / 60))분 전" }
        let cal = Calendar.current
        if cal.isDateInToday(self) { return formatted(date: .omitted, time: .shortened) }
        if cal.isDateInYesterday(self) { return "어제" }
        return s < 6 * 86400 ? formatted(.dateTime.weekday(.wide)) : formatted(.dateTime.month().day())
    }

    private var futureLabel: String {
        let cal = Calendar.current, time = formatted(date: .omitted, time: .shortened)
        if cal.isDateInToday(self) { return "오늘 \(time)" }
        if cal.isDateInTomorrow(self) { return "내일 \(time)" }
        return timeIntervalSinceNow < 6 * 86400 ? "\(formatted(.dateTime.weekday(.wide))) \(time)" : formatted(.dateTime.month().day())
    }
}

extension View {
    func glassCard(cornerRadius: CGFloat = 16, interactive: Bool = false, tint: Color? = nil) -> some View {
        var glass = Glass.regular
        if let tint { glass = glass.tint(tint) }
        if interactive { glass = glass.interactive() }
        return self.glassEffect(glass, in: .rect(cornerRadius: cornerRadius))
    }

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

    func bleed(_ inset: CGFloat) -> some View {
        contentMargins(.horizontal, inset, for: .scrollContent).padding(.horizontal, -inset)
    }
}

struct Pill: View {
    var text: String, symbol: String? = nil, tint: Color = .secondary, shrinks = false
    var body: some View {
        HStack(spacing: 4) {
            if let symbol { Image(systemName: symbol) }
            Text(text).lineLimit(1).truncationMode(.middle)
        }
        .font(.caption2.weight(.semibold)).fixedSize(horizontal: !shrinks, vertical: true)
        .padding(.horizontal, 7).padding(.vertical, 3).foregroundStyle(tint).background(Capsule().fill(tint.opacity(0.14)))
    }
}

struct EmptyState: View {
    var title: String, symbol: String, detail: String? = nil
    var body: some View {
        ContentUnavailableView { Label(title, systemImage: symbol) } description: { if let detail { Text(detail) } }
    }
}

struct ConnectionBadge: View {
    @Environment(AppStore.self) private var store
    var size: CGFloat = 8
    var body: some View {
        Circle().fill(tint).frame(width: size, height: size)
            .overlay { if case .connecting = store.connection { Circle().stroke(tint.opacity(0.5), lineWidth: 2).scaleEffect(1.8).opacity(0.6) } }
            .accessibilityLabel(store.connection.label).help(store.connection.label)
    }
    private var tint: Color {
        if store.connection.isLive { return .green }
        if case .unpaired = store.connection { return .red }
        return .orange
    }
}

enum Clipboard {
    static func copy(_ s: String) {
        #if os(iOS)
        UIPasteboard.general.string = s
        #else
        NSPasteboard.general.clearContents(); NSPasteboard.general.setString(s, forType: .string)
        #endif
    }

    static func copyImage(_ image: PlatformImage) {
        #if os(iOS)
        UIPasteboard.general.image = image
        #else
        NSPasteboard.general.clearContents(); NSPasteboard.general.writeObjects([image])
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
    var estimatedByteCost: Int {
        #if os(iOS)
        if let cg = cgImage { return max(1, cg.bytesPerRow * cg.height) }
        return max(1, Int(size.width * scale * size.height * scale * 4))
        #else
        var rect = NSRect(origin: .zero, size: size)
        if let cg = cgImage(forProposedRect: &rect, context: nil, hints: nil) { return max(1, cg.bytesPerRow * cg.height) }
        return max(1, Int(size.width * size.height * 4))
        #endif
    }

    func jpegData(maxSide: CGFloat = 2048, quality: CGFloat = 0.82) -> Data? {
        #if os(iOS)
        let maxDim = max(size.width, size.height)
        guard maxDim > 0 else { return nil }
        let scale = min(1, maxSide / maxDim)
        let target = CGSize(width: max(1, (size.width * scale).rounded()), height: max(1, (size.height * scale).rounded()))
        let fmt = UIGraphicsImageRendererFormat(); fmt.scale = 1
        return UIGraphicsImageRenderer(size: target, format: fmt)
            .image { _ in draw(in: CGRect(origin: .zero, size: target)) }
            .jpegData(compressionQuality: quality)
        #else
        var proposed = NSRect(origin: .zero, size: size)
        guard let cg = cgImage(forProposedRect: &proposed, context: nil, hints: nil) else {
            guard let tiff = tiffRepresentation, let rep = NSBitmapImageRep(data: tiff) else { return nil }
            return rep.representation(using: .jpeg, properties: [.compressionFactor: quality])
        }
        let w = CGFloat(cg.width), h = CGFloat(cg.height), maxDim = max(w, h)
        guard maxDim > 0 else { return nil }
        let scale = min(1, maxSide / maxDim)
        if scale >= 1 { return NSBitmapImageRep(cgImage: cg).representation(using: .jpeg, properties: [.compressionFactor: quality]) }
        let tw = max(1, Int((w * scale).rounded())), th = max(1, Int((h * scale).rounded()))
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: tw, pixelsHigh: th, bitsPerSample: 8, samplesPerPixel: 4,
            hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
        ), let gc = NSGraphicsContext(bitmapImageRep: rep) else {
            return NSBitmapImageRep(cgImage: cg).representation(using: .jpeg, properties: [.compressionFactor: quality])
        }
        NSGraphicsContext.saveGraphicsState(); NSGraphicsContext.current = gc
        gc.imageInterpolation = .high; gc.cgContext.interpolationQuality = .high
        gc.cgContext.draw(cg, in: CGRect(x: 0, y: 0, width: tw, height: th))
        gc.flushGraphics(); NSGraphicsContext.restoreGraphicsState()
        return rep.representation(using: .jpeg, properties: [.compressionFactor: quality])
        #endif
    }
}

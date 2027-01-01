import StudioCore
import Network
import QuickLookThumbnailing
import SwiftUI

/// Tracks metered/cellular or Low Data Mode status so automatic thumbnail prefetching stays on unmetered Wi-Fi/Ethernet.
final class NetworkCostMonitor: @unchecked Sendable {
    static let shared = NetworkCostMonitor()
    private let monitor = NWPathMonitor()
    private let queue = DispatchQueue(label: "dev.axstudio.netcost", qos: .utility)
    private let lock = NSLock()
    private var _isExpensive = true
    private var _isConstrained = false

    private init() {
        monitor.pathUpdateHandler = { [weak self] path in
            self?.lock.withLock {
                self?._isExpensive = path.isExpensive || path.status != .satisfied
                self?._isConstrained = path.isConstrained
            }
        }
        monitor.start(queue: queue)
    }

    var state: (isExpensive: Bool, isConstrained: Bool) { lock.withLock { (_isExpensive, _isConstrained) } }
}

enum ViewerTheme {
    static func tint(for kind: ViewerFileKind) -> Color {
        switch kind {
        case .image: .pink
        case .pdf: .red
        case .presentation: .orange
        case .document: .blue
        case .spreadsheet, .csv: .green
        case .video, .audio: .purple
        case .markdown: .indigo
        case .html: .teal
        case .code: .cyan
        case .archive: .brown
        case .text, .other: .secondary
        }
    }
}

/// Bounded `QLThumbnailGenerator` cache for local & cached files (80 MB / 300 entries).
@MainActor
final class FileThumbnailLoader {
    static let shared = FileThumbnailLoader()
    private let cache = NSCache<NSString, PlatformImage>()

    private init() {
        cache.totalCostLimit = 80 * 1024 * 1024
        cache.countLimit = 300
    }

    func cached(key: String) -> PlatformImage? { cache.object(forKey: key as NSString) }
    func clear() { cache.removeAllObjects() }

    private final class CancelGate: @unchecked Sendable {
        private let lock = NSLock()
        private var cancelled = false
        private var cont: CheckedContinuation<PlatformImage?, Never>?

        func install(_ c: CheckedContinuation<PlatformImage?, Never>) -> Bool {
            let ok = lock.withLock { if cancelled { return false }; cont = c; return true }
            if !ok { c.resume(returning: nil) }
            return ok
        }
        func finish(_ image: PlatformImage?) { lock.withLock { let c = cont; cont = nil; return c }?.resume(returning: image) }
        func cancel() { lock.withLock { cancelled = true; let c = cont; cont = nil; return c }?.resume(returning: nil) }
    }

    func thumbnail(for url: URL, key: String, size: CGSize = CGSize(width: 240, height: 150)) async -> PlatformImage? {
        let cacheKey = "\(key)-\(Int(size.width))x\(Int(size.height))"
        if let hit = cached(key: cacheKey) { return hit }
        guard !Task.isCancelled else { return nil }
        #if os(iOS)
        let scale = UITraitCollection.current.displayScale > 0 ? UITraitCollection.current.displayScale : 2.0
        #else
        let scale = NSScreen.main?.backingScaleFactor ?? 2.0
        #endif
        let req = QLThumbnailGenerator.Request(fileAt: url, size: size, scale: scale, representationTypes: .thumbnail)
        let gate = CancelGate()
        let img: PlatformImage? = await withTaskCancellationHandler {
            await withCheckedContinuation { cont in
                guard gate.install(cont) else { return }
                QLThumbnailGenerator.shared.generateBestRepresentation(for: req) { rep, _ in
                    #if os(iOS)
                    gate.finish(rep?.uiImage)
                    #else
                    gate.finish(rep?.nsImage)
                    #endif
                }
            }
        } onCancel: { QLThumbnailGenerator.shared.cancel(req); gate.cancel() }
        if let img { cache.setObject(img, forKey: cacheKey as NSString, cost: img.estimatedByteCost) }
        return img
    }
}

/// Rich attachment card for non-image files with optional QuickLook preview banner.
struct FileAttachmentCard: View {
    @Environment(AppStore.self) private var store
    @Environment(\.openFile) private var openFile
    var descriptor: FileDescriptor
    var compact: Bool = false

    @State private var thumbnail: PlatformImage?
    @State private var shareURL: URL?
    @State private var preparingShare = false
    @State private var shareTask: Task<Void, Never>?

    private var kind: ViewerFileKind { descriptor.kind }
    private var tint: Color { ViewerTheme.tint(for: kind) }

    var body: some View {
        Button { Haptics.tap(); openFile(.single(descriptor)) } label: {
            VStack(alignment: .leading, spacing: 0) {
                if !compact, let thumbnail {
                    let isDoc = kind == .pdf || kind == .document || kind == .presentation || kind == .spreadsheet
                    ZStack {
                        if isDoc {
                            Color.primary.opacity(0.05)
                            Image(platformImage: thumbnail).resizable().aspectRatio(contentMode: .fit).padding(6)
                        } else {
                            Image(platformImage: thumbnail).resizable().aspectRatio(contentMode: .fill)
                        }
                    }
                    .frame(maxWidth: 240, minHeight: 136, maxHeight: 136).clipped()
                    .overlay(alignment: .bottomTrailing) {
                        Text(descriptor.formatBadge).font(.caption2.weight(.bold)).foregroundStyle(.white)
                            .padding(.horizontal, 7).padding(.vertical, 3).background(tint.opacity(0.9), in: .capsule).padding(8)
                    }
                    Divider()
                }
                HStack(spacing: 10) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 8, style: .continuous).fill(tint.opacity(0.14)).frame(width: 34, height: 34)
                        Image(systemName: kind.symbol).font(.subheadline.weight(.semibold)).foregroundStyle(tint)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        Text(descriptor.name).font(.footnote.weight(.semibold)).foregroundStyle(.primary).lineLimit(1).truncationMode(.middle)
                        HStack(spacing: 5) {
                            Text(descriptor.formatBadge)
                            if let size = descriptor.size, size > 0 { Text("·"); Text(ByteCountFormatter.string(fromByteCount: size, countStyle: .file)) }
                        }
                        .font(.caption2).foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 4)
                    if preparingShare { ProgressView().controlSize(.small) }
                    else { Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).foregroundStyle(.tertiary) }
                }
                .padding(.horizontal, 11).padding(.vertical, 9)
            }
            .frame(maxWidth: compact ? 260 : 240, alignment: .leading)
            .card(cornerRadius: 12, tint: thumbnail == nil ? tint : nil)
            .clipShape(.rect(cornerRadius: 12, style: .continuous))
            .contentShape(.rect(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(.plain).desktopHoverLift(cornerRadius: 12).accessibilityHint("눌러서 앱 안에서 열기")
        .contextMenu {
            Button { openFile(.single(descriptor)) } label: { Label("열기", systemImage: "eye") }
            Button { startPrepareShare() } label: { Label("공유", systemImage: "square.and.arrow.up") }.disabled(preparingShare)
        }
        .sheet(item: $shareURL) { u in
            ShareLink(item: u) { Label("공유", systemImage: "square.and.arrow.up") }.padding().presentationDetents([.height(120)])
        }
        .task(id: descriptor.id) { await loadThumbnailIfEligible() }
        .onDisappear { shareTask?.cancel() }
    }

    private func loadThumbnailIfEligible() async {
        guard !compact, kind.supportsThumbnail else { return }
        let scopedKey = FileCache.scopedKey(for: descriptor, client: store.client)
        if let hit = FileThumbnailLoader.shared.cached(key: "\(scopedKey)-240x136") { thumbnail = hit; return }
        var localURL: URL?
        switch descriptor.source {
        case .local(let u): localURL = u
        case .remote:
            if let hit = await FileCache.shared.cachedURL(forKey: scopedKey, fileName: descriptor.name, touch: false) { localURL = hit }
            else if shouldAutoPrefetch {
                localURL = try? await FileCache.shared.resolve(
                    descriptor, client: store.client, maxBytesOverride: FileThumbnailPolicy.autoPrefetchMaxBytes,
                    allowsExpensiveNetworkAccess: false, allowsConstrainedNetworkAccess: false
                )
            }
        case .data: localURL = try? await FileCache.shared.resolve(descriptor, client: store.client)
        case .macFile: localURL = await FileCache.shared.cachedURL(forKey: scopedKey, fileName: descriptor.name, touch: false)
        }
        guard let localURL, !Task.isCancelled else { return }
        thumbnail = await FileThumbnailLoader.shared.thumbnail(for: localURL, key: scopedKey, size: CGSize(width: 240, height: 136))
    }

    private var shouldAutoPrefetch: Bool {
        let net = NetworkCostMonitor.shared.state
        return FileThumbnailPolicy.shouldAutoPrefetch(kind: kind, size: descriptor.size, isExpensiveNetwork: net.isExpensive, isConstrainedNetwork: net.isConstrained)
    }

    private func startPrepareShare() {
        shareTask?.cancel()
        shareTask = Task {
            preparingShare = true; defer { preparingShare = false }
            do { let u = try await FileCache.shared.resolve(descriptor, client: store.client); if !Task.isCancelled { shareURL = u } }
            catch is CancellationError {}
            catch { store.toast = "공유할 파일을 준비하지 못했어요: \(error.localizedDescription)" }
        }
    }
}

/// Renders an image thumbnail from `.remote`, `.data`, or `.local` with off-main-thread decoding & bounded `ImageLoader` caching.
struct AttachmentImageTile: View {
    var descriptor: FileDescriptor
    var contentMode: ContentMode = .fill
    @State private var decoded: PlatformImage?

    private var localCacheKey: String {
        switch descriptor.source {
        case .local(let u): "tile-local:\(u.path)"
        case .data: "tile-data:\(descriptor.id)"
        case .remote(let r): r
        case .macFile(let p): "tile-mac:\(p)"
        }
    }

    var body: some View {
        switch descriptor.source {
        case .remote(let ref): RemoteImage(ref: ref, contentMode: contentMode)
        case .data, .local:
            Group {
                if let img = decoded ?? ImageLoader.shared.cached(localCacheKey) {
                    Image(platformImage: img).resizable().aspectRatio(contentMode: contentMode)
                } else { placeholder }
            }
            .task(id: localCacheKey) { await decodeLocalIfNeeded() }
        case .macFile: placeholder
        }
    }

    private func decodeLocalIfNeeded() async {
        let key = localCacheKey
        if let hit = ImageLoader.shared.cached(key) { decoded = hit; return }
        let source = descriptor.source
        let px = ImageLoader.maxPixel
        let img = await Task.detached(priority: .userInitiated) { () -> PlatformImage? in
            switch source {
            case .data(let data): ImageDownsampler.image(from: data, maxPixel: px)
            case .local(let url): ImageDownsampler.image(from: url, maxPixel: px)
            case .remote, .macFile: nil
            }
        }.value
        guard !Task.isCancelled, let img else { return }
        ImageLoader.shared.store(img, forKey: key); decoded = img
    }

    private var placeholder: some View {
        Rectangle().fill(.quaternary).overlay(Image(systemName: "photo").font(.title3).foregroundStyle(.secondary))
    }
}

/// Rounded image thumbnail grid + interactive file cards for messages.
struct MessageAttachmentGallery: View {
    @Environment(\.openFile) private var openFile
    var images: [FileDescriptor], files: [FileDescriptor]
    var alignment: HorizontalAlignment = .trailing
    var onTapImage: ((Int, FileDescriptor) -> Void)? = nil

    var body: some View {
        if !images.isEmpty || !files.isEmpty {
            VStack(alignment: alignment, spacing: 6) {
                if !images.isEmpty { imageGrid }
                if !files.isEmpty {
                    VStack(alignment: alignment, spacing: 6) { ForEach(files) { FileAttachmentCard(descriptor: $0, compact: files.count > 1) } }
                }
            }
        }
    }

    @ViewBuilder
    private var imageGrid: some View {
        if images.count == 1, let first = images.first {
            imageButton(for: first, index: 0, width: 220, height: 164, cornerRadius: 16)
        } else {
            let cols = images.count == 2 ? 2 : 3, tileSize: CGFloat = images.count == 2 ? 116 : 94
            LazyVGrid(columns: Array(repeating: GridItem(.fixed(tileSize), spacing: 6), count: cols), alignment: alignment, spacing: 6) {
                ForEach(Array(images.enumerated()), id: \.offset) { idx, desc in
                    imageButton(for: desc, index: idx, width: tileSize, height: tileSize, cornerRadius: 12)
                }
            }
            .fixedSize(horizontal: true, vertical: false)
        }
    }

    private func imageButton(for desc: FileDescriptor, index: Int, width: CGFloat, height: CGFloat, cornerRadius: CGFloat) -> some View {
        AttachmentImageButton(descriptor: desc, width: width, height: height, cornerRadius: cornerRadius) {
            Haptics.tap()
            if let onTapImage { onTapImage(index, desc) } else { openFile(.gallery(images, startAt: index)) }
        }
    }
}

private struct AttachmentImageButton: View {
    var descriptor: FileDescriptor, width: CGFloat, height: CGFloat, cornerRadius: CGFloat, action: () -> Void
    @State private var hovering = false

    private var tileContent: some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        return ZStack(alignment: .bottomTrailing) {
            AttachmentImageTile(descriptor: descriptor, contentMode: .fill)
                .frame(width: width, height: height).background(Color.primary.opacity(0.05))
                .clipped().clipShape(shape)
                .overlay(shape.strokeBorder(hovering ? Color.accentColor.opacity(0.45) : Color.primary.opacity(0.10), lineWidth: hovering ? 1.5 : 1))
            #if os(macOS)
            if hovering {
                Image(systemName: "arrow.up.left.and.arrow.down.right").font(.system(size: 10, weight: .semibold)).foregroundStyle(.white)
                    .padding(5).background(Circle().fill(.black.opacity(0.62))).padding(6)
                    .transition(.opacity.combined(with: .scale(scale: 0.85)))
            }
            #endif
        }
        .contentShape(shape)
    }

    var body: some View {
        Group {
            if case .remote = descriptor.source {
                RemoteImageButton(open: action) { tileContent }
            } else {
                Button(action: action) { tileContent }
                    .buttonStyle(.plain)
                    #if os(macOS)
                    .help("클릭해서 이미지 크게 보기")
                    #endif
                    .accessibilityHint("눌러서 이미지 크게 보기")
            }
        }
        #if os(macOS)
        .onHover { hovering = $0 }.animation(.snappy(duration: 0.16), value: hovering)
        #endif
        .desktopHoverLift(cornerRadius: cornerRadius)
        .accessibilityLabel(descriptor.name)
    }
}

import StudioCore
import Network
import QuickLookThumbnailing
import SwiftUI

/// Tracks whether the active network path is metered/cellular (`isExpensive`) or Low Data Mode (`isConstrained`)
/// so automatic thumbnail prefetching stays strictly on unmetered Wi-Fi/Ethernet.
final class NetworkCostMonitor: @unchecked Sendable {
    static let shared = NetworkCostMonitor()
    private let monitor = NWPathMonitor()
    private let queue = DispatchQueue(label: "dev.axstudio.netcost", qos: .utility)
    private let lock = NSLock()
    // Start conservative (expensive = true) until NWPathMonitor delivers the initial path so cellular never prefetches early.
    private var _isExpensive = true
    private var _isConstrained = false

    private init() {
        monitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            self.lock.lock()
            self._isExpensive = path.isExpensive || path.status != .satisfied
            self._isConstrained = path.isConstrained
            self.lock.unlock()
        }
        monitor.start(queue: queue)
    }

    var state: (isExpensive: Bool, isConstrained: Bool) {
        lock.lock()
        defer { lock.unlock() }
        return (_isExpensive, _isConstrained)
    }
}

/// Visual styling helpers for `ViewerFileKind` shared across chat bubbles, Mac files, Dev turns, and Mail.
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
        case .text: .secondary
        case .archive: .brown
        case .other: .secondary
        }
    }
}

/// Generates and caches QuickLook thumbnails (`QLThumbnailGenerator`) for local or cached files
/// (PDF, PPTX, Keynote, DOCX, XLSX, images, videos).
@MainActor
final class FileThumbnailLoader {
    static let shared = FileThumbnailLoader()
    private let cache = NSCache<NSString, PlatformImage>()

    func cached(key: String) -> PlatformImage? {
        cache.object(forKey: key as NSString)
    }

    func clear() {
        cache.removeAllObjects()
    }

    private final class ThumbnailCancelGate: @unchecked Sendable {
        private let lock = NSLock()
        private var cancelled = false
        private var cont: CheckedContinuation<PlatformImage?, Never>?

        func install(_ c: CheckedContinuation<PlatformImage?, Never>) -> Bool {
            lock.lock()
            if cancelled {
                lock.unlock()
                c.resume(returning: nil)
                return false
            }
            cont = c
            lock.unlock()
            return true
        }

        func finish(_ image: PlatformImage?) {
            lock.lock()
            let c = cont
            cont = nil
            lock.unlock()
            c?.resume(returning: image)
        }

        func cancel() {
            lock.lock()
            cancelled = true
            let c = cont
            cont = nil
            lock.unlock()
            c?.resume(returning: nil)
        }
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

        let req = QLThumbnailGenerator.Request(
            fileAt: url,
            size: size,
            scale: scale,
            representationTypes: .thumbnail
        )
        let gate = ThumbnailCancelGate()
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
        } onCancel: {
            QLThumbnailGenerator.shared.cancel(req)
            gate.cancel()
        }
        if let img {
            cache.setObject(img, forKey: cacheKey as NSString)
        }
        return img
    }
}

/// Rich attachment card used in chat bubbles, Dev turns, and anywhere a non-image file appears.
/// Automatically generates a `QuickLookThumbnailing` preview banner for PDF/PPTX/Office/video files
/// (when local or small enough to prefetch safely into `FileCache`), and opens `FileViewer` on tap.
struct FileAttachmentCard: View {
    @Environment(AppStore.self) private var store
    @Environment(\.openFile) private var openFile
    var descriptor: FileDescriptor
    var compact: Bool = false

    /// Auto-prefetch remote files up to 2 MB on unmetered Wi-Fi only (larger or cellular files wait for tap).
    private static let autoThumbnailMaxBytes: Int64 = FileThumbnailPolicy.autoPrefetchMaxBytes

    @State private var thumbnail: PlatformImage?
    @State private var shareURL: URL?
    @State private var preparingShare = false
    @State private var shareTask: Task<Void, Never>?

    private var kind: ViewerFileKind { descriptor.kind }
    private var tint: Color { ViewerTheme.tint(for: kind) }

    var body: some View {
        Button {
            Haptics.tap()
            openFile(.single(descriptor))
        } label: {
            VStack(alignment: .leading, spacing: 0) {
                if !compact, let thumbnail {
                    let isDocumentThumb = kind == .pdf || kind == .document || kind == .presentation || kind == .spreadsheet
                    ZStack {
                        if isDocumentThumb {
                            Color.primary.opacity(0.05)
                            Image(platformImage: thumbnail)
                                .resizable()
                                .aspectRatio(contentMode: .fit)
                                .padding(6)
                        } else {
                            Image(platformImage: thumbnail)
                                .resizable()
                                .aspectRatio(contentMode: .fill)
                        }
                    }
                    .frame(maxWidth: 240, minHeight: 136, maxHeight: 136)
                    .clipped()
                    .overlay(alignment: .bottomTrailing) {
                        Text(descriptor.formatBadge)
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(tint.opacity(0.9), in: .capsule)
                            .padding(8)
                    }
                    Divider()
                }
                HStack(spacing: 10) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                            .fill(tint.opacity(0.14))
                            .frame(width: 34, height: 34)
                        Image(systemName: kind.symbol)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(tint)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        Text(descriptor.name)
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        HStack(spacing: 5) {
                            Text(descriptor.formatBadge)
                            if let size = descriptor.size, size > 0 {
                                Text("·")
                                Text(ByteCountFormatter.string(fromByteCount: size, countStyle: .file))
                            }
                        }
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 4)
                    if preparingShare {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.tertiary)
                    }
                }
                .padding(.horizontal, 11)
                .padding(.vertical, 9)
            }
            .frame(maxWidth: compact ? 260 : 240, alignment: .leading)
            .card(cornerRadius: 14, tint: thumbnail == nil ? tint : nil)
            .clipShape(.rect(cornerRadius: 14, style: .continuous))
            .contentShape(.rect(cornerRadius: 14, style: .continuous))
        }
        .buttonStyle(.plain)
        .desktopHoverLift(cornerRadius: 14)
        .accessibilityHint("눌러서 앱 안에서 열기")
        .contextMenu {
            Button { openFile(.single(descriptor)) } label: { Label("열기", systemImage: "eye") }
            Button { startPrepareShare() } label: { Label("공유", systemImage: "square.and.arrow.up") }
                .disabled(preparingShare)
        }
        .sheet(item: $shareURL) { u in
            ShareLink(item: u) { Label("공유", systemImage: "square.and.arrow.up") }
                .padding()
                .presentationDetents([.height(120)])
        }
        .task(id: descriptor.id) { await loadThumbnailIfEligible() }
        .onDisappear { shareTask?.cancel() }
    }

    private func loadThumbnailIfEligible() async {
        guard !compact, kind.supportsThumbnail else { return }
        let scopedKey = FileCache.scopedKey(for: descriptor, client: store.client)
        if let hit = FileThumbnailLoader.shared.cached(key: "\(scopedKey)-240x136") {
            thumbnail = hit
            return
        }
        // Always check local or already-cached file first using the server-scoped cache key.
        var localURL: URL?
        switch descriptor.source {
        case .local(let u):
            localURL = u
        case .remote:
            if let hit = await FileCache.shared.cachedURL(forKey: scopedKey, fileName: descriptor.name, touch: false) {
                localURL = hit
            } else if shouldAutoPrefetch {
                localURL = try? await FileCache.shared.resolve(
                    descriptor,
                    client: store.client,
                    maxBytesOverride: Self.autoThumbnailMaxBytes,
                    allowsExpensiveNetworkAccess: false,
                    allowsConstrainedNetworkAccess: false
                )
            }
        case .data:
            localURL = try? await FileCache.shared.resolve(descriptor, client: store.client)
        case .macFile:
            localURL = await FileCache.shared.cachedURL(forKey: scopedKey, fileName: descriptor.name, touch: false)
        }
        guard let localURL, !Task.isCancelled else { return }
        thumbnail = await FileThumbnailLoader.shared.thumbnail(
            for: localURL,
            key: scopedKey,
            size: CGSize(width: 240, height: 136)
        )
    }

    private var shouldAutoPrefetch: Bool {
        let net = NetworkCostMonitor.shared.state
        return FileThumbnailPolicy.shouldAutoPrefetch(
            kind: kind,
            size: descriptor.size,
            isExpensiveNetwork: net.isExpensive,
            isConstrainedNetwork: net.isConstrained
        )
    }

    private func startPrepareShare() {
        shareTask?.cancel()
        shareTask = Task { await prepareShare() }
    }

    private func prepareShare() async {
        preparingShare = true
        defer { preparingShare = false }
        do {
            let u = try await FileCache.shared.resolve(descriptor, client: store.client)
            guard !Task.isCancelled else { return }
            shareURL = u
        } catch is CancellationError {
        } catch {
            store.toast = "공유할 파일을 준비하지 못했어요: \(error.localizedDescription)"
        }
    }
}

/// Renders one image thumbnail from any `FileSource` (`.remote`, `.data`, or `.local`) cleanly.
struct AttachmentImageTile: View {
    var descriptor: FileDescriptor
    var contentMode: ContentMode = .fill

    var body: some View {
        switch descriptor.source {
        case .remote(let ref):
            RemoteImage(ref: ref, contentMode: contentMode)
        case .data(let data):
            if let img = PlatformImage(data: data) {
                Image(platformImage: img)
                    .resizable()
                    .aspectRatio(contentMode: contentMode)
            } else {
                placeholder
            }
        case .local(let url):
            if let img = PlatformImage(contentsOfFile: url.path) {
                Image(platformImage: img)
                    .resizable()
                    .aspectRatio(contentMode: contentMode)
            } else {
                placeholder
            }
        case .macFile:
            placeholder
        }
    }

    private var placeholder: some View {
        Rectangle()
            .fill(.quaternary)
            .overlay(Image(systemName: "photo").font(.title3).foregroundStyle(.secondary))
    }
}

/// Crisp rounded image thumbnail grid/strip + interactive file chips for sent & optimistic messages
/// across Dev sessions and Latte chat. Tapping images opens `ImageGalleryViewer`; tapping files opens `FileViewer`.
struct MessageAttachmentGallery: View {
    @Environment(\.openFile) private var openFile
    var images: [FileDescriptor]
    var files: [FileDescriptor]
    var alignment: HorizontalAlignment = .trailing
    /// Optional custom image-tap handler (e.g. RoomView's room-wide swipeable gallery).
    var onTapImage: ((Int, FileDescriptor) -> Void)? = nil

    var body: some View {
        if !images.isEmpty || !files.isEmpty {
            VStack(alignment: alignment, spacing: 6) {
                if !images.isEmpty {
                    imageGrid
                }
                if !files.isEmpty {
                    VStack(alignment: alignment, spacing: 6) {
                        ForEach(files) { desc in
                            FileAttachmentCard(descriptor: desc, compact: files.count > 1)
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var imageGrid: some View {
        if images.count == 1, let first = images.first {
            imageButton(for: first, index: 0, width: 220, height: 164, cornerRadius: 14)
        } else {
            let cols = images.count == 2 ? 2 : 3
            let tileSize: CGFloat = images.count == 2 ? 116 : 94
            let gridItems = Array(repeating: GridItem(.fixed(tileSize), spacing: 6), count: cols)
            LazyVGrid(columns: gridItems, alignment: alignment, spacing: 6) {
                ForEach(Array(images.enumerated()), id: \.offset) { idx, desc in
                    imageButton(for: desc, index: idx, width: tileSize, height: tileSize, cornerRadius: 12)
                }
            }
            .fixedSize(horizontal: true, vertical: false)
        }
    }

    private func imageButton(for desc: FileDescriptor, index: Int, width: CGFloat, height: CGFloat, cornerRadius: CGFloat) -> some View {
        AttachmentImageButton(
            descriptor: desc,
            width: width,
            height: height,
            cornerRadius: cornerRadius
        ) {
            Haptics.tap()
            if let onTapImage {
                onTapImage(index, desc)
            } else {
                openFile(.gallery(images, startAt: index))
            }
        }
    }
}

private struct AttachmentImageButton: View {
    var descriptor: FileDescriptor
    var width: CGFloat
    var height: CGFloat
    var cornerRadius: CGFloat
    var action: () -> Void
    @State private var hovering = false

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        Button(action: action) {
            ZStack(alignment: .bottomTrailing) {
                AttachmentImageTile(descriptor: descriptor, contentMode: .fill)
                    .frame(width: width, height: height)
                    .background(Color.primary.opacity(0.05))
                    .clipped()
                    .clipShape(shape)
                    .overlay(
                        shape.strokeBorder(
                            hovering ? Color.accentColor.opacity(0.45) : Color.primary.opacity(0.10),
                            lineWidth: hovering ? 1.5 : 1
                        )
                    )
                #if os(macOS)
                if hovering {
                    Image(systemName: "arrow.up.left.and.arrow.down.right")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(.white)
                        .padding(5)
                        .background(Circle().fill(.black.opacity(0.62)))
                        .padding(6)
                        .transition(.opacity.combined(with: .scale(scale: 0.85)))
                }
                #endif
            }
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        #if os(macOS)
        .onHover { hovering = $0 }
        .animation(.snappy(duration: 0.16), value: hovering)
        .help("클릭해서 이미지 크게 보기")
        #endif
        .desktopHoverLift(cornerRadius: cornerRadius)
        .accessibilityLabel(descriptor.name)
        .accessibilityHint("눌러서 이미지 크게 보기")
    }
}

import StudioCore
import ImageIO
import SwiftUI
#if os(iOS)
import UIKit
#else
import AppKit
#endif

/// Targeted refresh signal so forcing refresh on one gallery image never re-downloads siblings on swipe.
struct GalleryRefreshRequest: Equatable {
    var itemID: String
    var nonce: Int
}

/// Full-featured image & multi-image gallery viewer:
/// - Pinch-to-zoom, double-tap 1x ↔ 2.5x, drag-to-pan while zoomed
/// - Animated GIF / WebP playback via ImageIO / AppKit
/// - Swipe between images on iOS (`TabView` `.page`) and arrow buttons / keyboard on macOS
struct ImageGalleryViewer: View {
    var items: [ImageGalleryItem]
    @Binding var selection: Int
    @Binding var zoomPercent: Int
    var refreshRequest: GalleryRefreshRequest? = nil
    var onResolved: (String, URL) -> Void = { _, _ in }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            #if os(iOS)
            TabView(selection: $selection) {
                ForEach(Array(items.enumerated()), id: \.offset) { idx, item in
                    ZoomableImagePage(
                        item: item,
                        isSelected: selection == idx,
                        refreshRequest: refreshRequest,
                        onZoomChanged: { pct in if selection == idx { zoomPercent = pct } },
                        onResolved: { u in onResolved(item.id, u) }
                    )
                    .tag(idx)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            #else
            if items.indices.contains(selection) {
                let item = items[selection]
                ZoomableImagePage(
                    item: item,
                    isSelected: true,
                    refreshRequest: refreshRequest,
                    onZoomChanged: { zoomPercent = $0 },
                    onResolved: { u in onResolved(item.id, u) }
                )
                .id(item.id)
            }
            #endif
        }
        #if os(macOS)
        .overlay(alignment: .bottom) {
            if items.count > 1 || zoomPercent != 100 {
                HStack(spacing: 8) {
                    if items.count > 1 {
                        Text("\(selection + 1) / \(items.count)")
                            .font(.caption.weight(.semibold))
                            .monospacedDigit()
                    }
                    if zoomPercent != 100 {
                        Text("\(zoomPercent)%")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.white.opacity(0.75))
                    }
                }
                .foregroundStyle(.white)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(.ultraThinMaterial, in: .capsule)
                .environment(\.colorScheme, .dark)
                .padding(.bottom, 16)
            }
        }
        #endif
        #if os(macOS)
        .overlay(alignment: .leading) {
            if items.count > 1 && selection > 0 {
                navButton(symbol: "chevron.left", label: "이전 이미지") {
                    withAnimation(.snappy) { selection = max(0, selection - 1) }
                }
                .padding(.leading, 12)
            }
        }
        .overlay(alignment: .trailing) {
            if items.count > 1 && selection < items.count - 1 {
                navButton(symbol: "chevron.right", label: "다음 이미지") {
                    withAnimation(.snappy) { selection = min(items.count - 1, selection + 1) }
                }
                .padding(.trailing, 12)
            }
        }
        #endif
        .onChange(of: selection) { _, _ in zoomPercent = 100 }
    }

    private func navButton(symbol: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.title3.weight(.semibold))
                .foregroundStyle(.white)
                .frame(width: 40, height: 40)
                .background(.ultraThinMaterial, in: Circle())
                .overlay(Circle().strokeBorder(Color.white.opacity(0.18), lineWidth: 1))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .environment(\.colorScheme, .dark)
        .help(label)
        .accessibilityLabel(label)
    }
}

struct ImageGalleryItem: Identifiable, Hashable {
    var id: String
    var descriptor: FileDescriptor
    var localURL: URL?
}

/// One zoomable + pannable image page inside `ImageGalleryViewer`.
private struct ZoomableImagePage: View {
    @Environment(AppStore.self) private var store
    var item: ImageGalleryItem
    var isSelected: Bool
    var refreshRequest: GalleryRefreshRequest?
    var onZoomChanged: (Int) -> Void
    var onResolved: (URL) -> Void

    @State private var localURL: URL?
    @State private var image: PlatformImage?
    @State private var isMultiFrameAnimated = false
    @State private var progress: FileDownloadProgress?
    @State private var failed: String?
    @State private var scale: CGFloat = 1
    @State private var lastScale: CGFloat = 1
    @State private var offset: CGSize = .zero
    @State private var lastOffset: CGSize = .zero
    @State private var loadTask: Task<Void, Never>?
    @State private var loadGeneration = 0
    @State private var lastHandledRefreshNonce = 0

    var body: some View {
        GeometryReader { geo in
            ZStack {
                if let localURL, isMultiFrameAnimated {
                    AnimatedImageView(url: localURL)
                        .frame(width: geo.size.width, height: geo.size.height)
                        .scaleEffect(scale)
                        .offset(offset)
                } else if let image {
                    Image(platformImage: image)
                        .resizable()
                        .aspectRatio(contentMode: .fit)
                        .frame(width: geo.size.width, height: geo.size.height)
                        .scaleEffect(scale)
                        .offset(offset)
                } else if let failed {
                    VStack(spacing: 12) {
                        Image(systemName: "photo.badge.exclamationmark").font(.largeTitle).foregroundStyle(.white.opacity(0.65))
                        Text(failed).font(.callout).foregroundStyle(.white.opacity(0.85)).multilineTextAlignment(.center)
                        Button("다시 시도") { startLoad(forceRefresh: true) }.buttonStyle(.glassProminent)
                    }
                    .environment(\.colorScheme, .dark)
                    .padding(24)
                } else {
                    VStack(spacing: 10) {
                        if let frac = progress?.fraction {
                            ProgressView(value: frac).frame(width: 180).tint(.white)
                        } else {
                            ProgressView().tint(.white)
                        }
                        if let p = progress {
                            Text(byteProgressText(p)).font(.caption).foregroundStyle(.white.opacity(0.7)).monospacedDigit()
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(.rect)
            .gesture(
                MagnifyGesture()
                    .onChanged { value in
                        let next = min(6.0, max(1.0, lastScale * value.magnification))
                        scale = next
                        onZoomChanged(Int((next * 100).rounded()))
                    }
                    .onEnded { _ in
                        if scale < 1.05 {
                            resetZoom()
                        } else {
                            lastScale = scale
                            offset = clamped(offset, in: geo.size, scale: scale)
                            lastOffset = offset
                        }
                    }
            )
            // Only claim drag gestures when zoomed in so 1x swipe switches pages cleanly.
            .simultaneousGesture(
                DragGesture(minimumDistance: 6)
                    .onChanged { value in
                        guard scale > 1.02 else { return }
                        let proposed = CGSize(
                            width: lastOffset.width + value.translation.width,
                            height: lastOffset.height + value.translation.height
                        )
                        offset = clamped(proposed, in: geo.size, scale: scale)
                    }
                    .onEnded { _ in
                        guard scale > 1.02 else { return }
                        lastOffset = offset
                    },
                isEnabled: scale > 1.02
            )
            .onTapGesture(count: 2) {
                withAnimation(.spring(duration: 0.28)) {
                    if scale > 1.1 {
                        resetZoom()
                    } else {
                        scale = 2.5
                        lastScale = 2.5
                        offset = .zero
                        lastOffset = .zero
                        onZoomChanged(250)
                    }
                }
            }
        }
        .onChange(of: isSelected) { _, active in
            if !active && scale > 1 { resetZoom() }
            if active, let localURL { onResolved(localURL) }
        }
        .onChange(of: refreshRequest) { _, req in
            guard let req, req.itemID == item.id, req.nonce > lastHandledRefreshNonce else { return }
            lastHandledRefreshNonce = req.nonce
            startLoad(forceRefresh: true)
        }
        .onAppear { startLoad(forceRefresh: false) }
        .onDisappear { loadTask?.cancel() }
    }

    private func resetZoom() {
        scale = 1
        lastScale = 1
        offset = .zero
        lastOffset = .zero
        onZoomChanged(100)
    }

    private func clamped(_ proposed: CGSize, in size: CGSize, scale: CGFloat) -> CGSize {
        let maxX = max(0, (size.width * (scale - 1)) / 2)
        let maxY = max(0, (size.height * (scale - 1)) / 2)
        return CGSize(
            width: min(maxX, max(-maxX, proposed.width)),
            height: min(maxY, max(-maxY, proposed.height))
        )
    }

    private func startLoad(forceRefresh: Bool) {
        loadTask?.cancel()
        loadGeneration += 1
        let gen = loadGeneration

        if forceRefresh {
            localURL = nil
            image = nil
            isMultiFrameAnimated = false
        }
        failed = nil
        progress = nil

        let desc = item.descriptor
        let client = store.client
        let presetURL = (!forceRefresh ? item.localURL : nil)

        loadTask = Task {
            do {
                let u: URL
                if let presetURL, FileManager.default.fileExists(atPath: presetURL.path) {
                    u = presetURL
                } else {
                    u = try await FileCache.shared.resolve(desc, client: client, forceRefresh: forceRefresh) { p in
                        Task { @MainActor in
                            guard loadGeneration == gen else { return }
                            progress = p
                        }
                    }
                }
                guard !Task.isCancelled, loadGeneration == gen else { return }

                // Inspect frame count off MainActor: only true multi-frame GIF/WebP uses AnimatedImageView,
                // avoiding redundant double-decoding and catching corrupted files cleanly.
                let inspectResult: (multiFrame: Bool, staticImage: PlatformImage?, valid: Bool) = await Task.detached(priority: .userInitiated) {
                    if FileTypeDetector.isAnimatedImage(fileName: desc.name, contentType: desc.contentType),
                       let src = CGImageSourceCreateWithURL(u as CFURL, nil) {
                        let count = CGImageSourceGetCount(src)
                        if count > 1 {
                            return (true, nil, true)
                        }
                    }
                    let img = PlatformImage(contentsOfFile: u.path)
                    return (false, img, img != nil)
                }.value

                guard !Task.isCancelled, loadGeneration == gen else { return }
                if inspectResult.valid {
                    localURL = u
                    isMultiFrameAnimated = inspectResult.multiFrame
                    image = inspectResult.staticImage
                    if isSelected { onResolved(u) }
                } else {
                    failed = "이미지를 열지 못했어요."
                }
            } catch is CancellationError {
            } catch {
                guard loadGeneration == gen else { return }
                failed = error.localizedDescription
            }
        }
    }

    private func byteProgressText(_ p: FileDownloadProgress) -> String {
        let recv = ByteCountFormatter.string(fromByteCount: p.receivedBytes, countStyle: .file)
        if let exp = p.expectedBytes, exp > 0 {
            let total = ByteCountFormatter.string(fromByteCount: exp, countStyle: .file)
            return "\(recv) / \(total)"
        }
        return recv
    }
}

/// Native animated image view (GIF / animated WebP) using `CGImageSource` on iOS and `NSImageView.animates` on macOS.
#if os(iOS)
private struct AnimatedImageView: UIViewRepresentable {
    var url: URL

    func makeUIView(context: Context) -> UIImageView {
        let view = UIImageView()
        view.contentMode = .scaleAspectFit
        view.clipsToBounds = true
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
        load(url, into: view, coordinator: context.coordinator)
        return view
    }

    func updateUIView(_ uiView: UIImageView, context: Context) {
        if context.coordinator.loadedURL != url {
            load(url, into: uiView, coordinator: context.coordinator)
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    private func load(_ url: URL, into view: UIImageView, coordinator: Coordinator) {
        coordinator.decodeTask?.cancel()
        coordinator.loadedURL = url
        coordinator.decodeTask = Task.detached(priority: .userInitiated) {
            let img = Self.decodeAnimated(url: url)
            await MainActor.run {
                guard coordinator.loadedURL == url else { return }
                view.image = img
            }
        }
    }

    final class Coordinator {
        var loadedURL: URL?
        var decodeTask: Task<Void, Never>?
        deinit { decodeTask?.cancel() }
    }

    static func decodeAnimated(url: URL) -> UIImage? {
        guard let src = CGImageSourceCreateWithURL(url as CFURL, nil) else {
            return UIImage(contentsOfFile: url.path)
        }
        let count = CGImageSourceGetCount(src)
        guard count > 1 else { return UIImage(contentsOfFile: url.path) }

        // Enforce a strict 40 MB decoded RGBA byte budget so high-res / long GIFs never trigger iOS jetsam OOM.
        let maxByteBudget = 40 * 1_048_576
        let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any]
        let rawW = max(1, (props?[kCGImagePropertyPixelWidth] as? Int) ?? 640)
        let rawH = max(1, (props?[kCGImagePropertyPixelHeight] as? Int) ?? 480)
        let maxDim = min(960, max(rawW, rawH))
        let scale = min(1.0, Double(maxDim) / Double(max(rawW, rawH)))
        let scaledW = max(1, Int((Double(rawW) * scale).rounded()))
        let scaledH = max(1, Int((Double(rawH) * scale).rounded()))
        let bytesPerFrame = max(1, scaledW * scaledH * 4)
        let maxFrames = min(60, maxByteBudget / bytesPerFrame)

        let thumbOpts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceThumbnailMaxPixelSize: maxDim,
            kCGImageSourceCreateThumbnailWithTransform: true,
        ]
        // If even 2 frames would blow the budget, show the first frame statically.
        if maxFrames < 2 {
            if let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, thumbOpts as CFDictionary) {
                return UIImage(cgImage: cg)
            }
            return UIImage(contentsOfFile: url.path)
        }

        let step = max(1, (count + maxFrames - 1) / maxFrames)
        var frames: [UIImage] = []
        var duration: TimeInterval = 0
        for i in stride(from: 0, to: count, by: step) {
            guard frames.count < maxFrames,
                  let cg = CGImageSourceCreateThumbnailAtIndex(src, i, thumbOpts as CFDictionary) else { continue }
            frames.append(UIImage(cgImage: cg))
            duration += frameDelay(src: src, index: i) * Double(step)
        }
        guard !frames.isEmpty else { return UIImage(contentsOfFile: url.path) }
        if frames.count == 1 { return frames[0] }
        return UIImage.animatedImage(with: frames, duration: max(0.1, duration))
    }

    private static func frameDelay(src: CGImageSource, index: Int) -> TimeInterval {
        guard let props = CGImageSourceCopyPropertiesAtIndex(src, index, nil) as? [CFString: Any] else { return 0.1 }
        if let gif = props[kCGImagePropertyGIFDictionary] as? [CFString: Any] {
            if let unclamped = gif[kCGImagePropertyGIFUnclampedDelayTime] as? Double, unclamped > 0.01 { return unclamped }
            if let delay = gif[kCGImagePropertyGIFDelayTime] as? Double, delay > 0.01 { return delay }
        }
        if let webp = props[kCGImagePropertyWebPDictionary] as? [CFString: Any] {
            if let unclamped = webp[kCGImagePropertyWebPUnclampedDelayTime] as? Double, unclamped > 0.01 { return unclamped }
            if let delay = webp[kCGImagePropertyWebPDelayTime] as? Double, delay > 0.01 { return delay }
        }
        return 0.1
    }
}
#else
private struct AnimatedImageView: NSViewRepresentable {
    var url: URL

    func makeNSView(context: Context) -> NSImageView {
        let view = NSImageView()
        view.imageScaling = .scaleProportionallyUpOrDown
        view.animates = true
        view.canDrawSubviewsIntoLayer = true
        load(url, into: view, coordinator: context.coordinator)
        return view
    }

    func updateNSView(_ nsView: NSImageView, context: Context) {
        if context.coordinator.loadedURL != url {
            load(url, into: nsView, coordinator: context.coordinator)
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    private func load(_ url: URL, into view: NSImageView, coordinator: Coordinator) {
        coordinator.decodeTask?.cancel()
        coordinator.loadedURL = url
        coordinator.decodeTask = Task.detached(priority: .userInitiated) {
            let img = NSImage(contentsOf: url)
            await MainActor.run {
                guard coordinator.loadedURL == url else { return }
                view.image = img
            }
        }
    }

    final class Coordinator {
        var loadedURL: URL?
        var decodeTask: Task<Void, Never>?
        deinit { decodeTask?.cancel() }
    }
}
#endif

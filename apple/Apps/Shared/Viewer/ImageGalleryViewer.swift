import StudioCore
import ImageIO
import SwiftUI
#if os(iOS)
import UIKit
#else
import AppKit
#endif

struct GalleryRefreshRequest: Equatable { var itemID: String; var nonce: Int }
private enum ZoomCommand: Equatable { case zoomIn(UUID), zoomOut(UUID), reset(UUID) }

/// Full-featured image & multi-image gallery viewer with pinch/double-tap/keyboard zoom and GIF/WebP playback.
struct ImageGalleryViewer: View {
    var items: [ImageGalleryItem]
    @Binding var selection: Int
    @Binding var zoomPercent: Int
    var refreshRequest: GalleryRefreshRequest? = nil
    var onResolved: (String, URL) -> Void = { _, _ in }
    @State private var zoomCommand: ZoomCommand?

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            #if os(iOS)
            TabView(selection: $selection) {
                ForEach(Array(items.enumerated()), id: \.offset) { idx, item in
                    ZoomableImagePage(
                        item: item, isSelected: selection == idx, refreshRequest: refreshRequest,
                        zoomCommand: selection == idx ? zoomCommand : nil,
                        onZoomChanged: { if selection == idx { zoomPercent = $0 } },
                        onResolved: { onResolved(item.id, $0) }
                    ).tag(idx)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            #else
            if items.indices.contains(selection) {
                let item = items[selection]
                ZoomableImagePage(
                    item: item, isSelected: true, refreshRequest: refreshRequest, zoomCommand: zoomCommand,
                    onZoomChanged: { zoomPercent = $0 }, onResolved: { onResolved(item.id, $0) }
                ).id(item.id)
            }
            #endif
        }
        #if os(macOS)
        .background {
            Group {
                Button("") { zoomCommand = .zoomIn(UUID()) }.keyboardShortcut("+", modifiers: .command)
                Button("") { zoomCommand = .zoomIn(UUID()) }.keyboardShortcut("=", modifiers: .command)
                Button("") { zoomCommand = .zoomOut(UUID()) }.keyboardShortcut("-", modifiers: .command)
                Button("") { zoomCommand = .reset(UUID()) }.keyboardShortcut("0", modifiers: .command)
            }
            .opacity(0).frame(width: 0, height: 0).allowsHitTesting(false).accessibilityHidden(true)
        }
        .overlay(alignment: .bottom) {
            HStack(spacing: 8) {
                if items.count > 1 {
                    Text("\(selection + 1) / \(items.count)").font(.caption.weight(.semibold)).monospacedDigit()
                    Divider().frame(height: 12).overlay(.white.opacity(0.25))
                }
                Button { zoomCommand = .zoomOut(UUID()) } label: { Image(systemName: "minus").font(.caption.weight(.semibold)).frame(width: 22, height: 22).contentShape(.rect) }
                    .buttonStyle(.plain).disabled(zoomPercent <= 100).accessibilityLabel("축소").help("축소 (⌘-)")
                Button { zoomCommand = .reset(UUID()) } label: { Text("\(zoomPercent)%").font(.caption.monospacedDigit()).frame(minWidth: 40) }
                    .buttonStyle(.plain).accessibilityLabel("원래 크기").help("100%로 맞추기 (⌘0)")
                Button { zoomCommand = .zoomIn(UUID()) } label: { Image(systemName: "plus").font(.caption.weight(.semibold)).frame(width: 22, height: 22).contentShape(.rect) }
                    .buttonStyle(.plain).disabled(zoomPercent >= 600).accessibilityLabel("확대").help("확대 (⌘+)")
            }
            .foregroundStyle(.white).padding(.horizontal, 12).padding(.vertical, 5)
            .background(.ultraThinMaterial, in: .capsule).environment(\.colorScheme, .dark).padding(.bottom, 16)
        }
        .overlay(alignment: .leading) {
            if items.count > 1 && selection > 0 {
                navButton(symbol: "chevron.left", label: "이전 이미지") { withAnimation(.snappy) { selection = max(0, selection - 1) } }.padding(.leading, 12)
            }
        }
        .overlay(alignment: .trailing) {
            if items.count > 1 && selection < items.count - 1 {
                navButton(symbol: "chevron.right", label: "다음 이미지") { withAnimation(.snappy) { selection = min(items.count - 1, selection + 1) } }.padding(.trailing, 12)
            }
        }
        #endif
        .onChange(of: selection) { _, _ in zoomPercent = 100 }
    }

    private func navButton(symbol: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.title3.weight(.semibold)).foregroundStyle(.white).frame(width: 40, height: 40)
                .background(.ultraThinMaterial, in: Circle()).overlay(Circle().strokeBorder(Color.white.opacity(0.18), lineWidth: 1)).contentShape(Circle())
        }
        .buttonStyle(.plain).environment(\.colorScheme, .dark).help(label).accessibilityLabel(label)
    }
}

struct ImageGalleryItem: Identifiable, Hashable { var id: String; var descriptor: FileDescriptor; var localURL: URL? }

private struct ZoomableImagePage: View {
    @Environment(AppStore.self) private var store
    var item: ImageGalleryItem, isSelected: Bool, refreshRequest: GalleryRefreshRequest?, zoomCommand: ZoomCommand?
    var onZoomChanged: (Int) -> Void, onResolved: (URL) -> Void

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
                    AnimatedImageView(url: localURL).frame(width: geo.size.width, height: geo.size.height).scaleEffect(scale).offset(offset)
                } else if let image {
                    Image(platformImage: image).resizable().aspectRatio(contentMode: .fit).frame(width: geo.size.width, height: geo.size.height).scaleEffect(scale).offset(offset)
                } else if let failed {
                    VStack(spacing: 12) {
                        Image(systemName: "photo.badge.exclamationmark").font(.largeTitle).foregroundStyle(.white.opacity(0.65))
                        Text(failed).font(.callout).foregroundStyle(.white.opacity(0.85)).multilineTextAlignment(.center)
                        Button("다시 시도") { startLoad(forceRefresh: true) }.buttonStyle(.glassProminent)
                    }.environment(\.colorScheme, .dark).padding(24)
                } else {
                    VStack(spacing: 10) {
                        if let frac = progress?.fraction { ProgressView(value: frac).frame(width: 180).tint(.white) } else { ProgressView().tint(.white) }
                        if let p = progress { Text(FileViewer.formatProgressBytes(p)).font(.caption).foregroundStyle(.white.opacity(0.7)).monospacedDigit() }
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity).contentShape(.rect)
            .gesture(
                MagnifyGesture()
                    .onChanged { let next = min(6.0, max(1.0, lastScale * $0.magnification)); scale = next; onZoomChanged(Int((next * 100).rounded())) }
                    .onEnded { _ in
                        if scale < 1.05 { resetZoom() }
                        else { lastScale = scale; offset = clamped(offset, in: geo.size, scale: scale); lastOffset = offset }
                    }
            )
            .simultaneousGesture(
                DragGesture(minimumDistance: 6)
                    .onChanged {
                        guard scale > 1.02 else { return }
                        offset = clamped(CGSize(width: lastOffset.width + $0.translation.width, height: lastOffset.height + $0.translation.height), in: geo.size, scale: scale)
                    }
                    .onEnded { _ in if scale > 1.02 { lastOffset = offset } },
                isEnabled: scale > 1.02
            )
            .onTapGesture(count: 2) {
                withAnimation(.spring(duration: 0.28)) { if scale > 1.1 { resetZoom() } else { applyScale(2.5, in: geo.size) } }
            }
            .onChange(of: zoomCommand) { _, cmd in
                guard let cmd else { return }
                withAnimation(.snappy(duration: 0.2)) {
                    switch cmd {
                    case .zoomIn: applyScale(min(6.0, scale * 1.25), in: geo.size)
                    case .zoomOut: applyScale(max(1.0, scale / 1.25), in: geo.size)
                    case .reset: resetZoom()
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
            lastHandledRefreshNonce = req.nonce; startLoad(forceRefresh: true)
        }
        .onAppear { startLoad(forceRefresh: false) }
        .onDisappear { loadTask?.cancel() }
    }

    private func applyScale(_ next: CGFloat, in size: CGSize) {
        if next <= 1.02 { resetZoom(); return }
        scale = next; lastScale = next; offset = clamped(offset, in: size, scale: next); lastOffset = offset
        onZoomChanged(Int((next * 100).rounded()))
    }

    private func resetZoom() { scale = 1; lastScale = 1; offset = .zero; lastOffset = .zero; onZoomChanged(100) }

    private func clamped(_ p: CGSize, in size: CGSize, scale: CGFloat) -> CGSize {
        let maxX = max(0, (size.width * (scale - 1)) / 2), maxY = max(0, (size.height * (scale - 1)) / 2)
        return CGSize(width: min(maxX, max(-maxX, p.width)), height: min(maxY, max(-maxY, p.height)))
    }

    private func startLoad(forceRefresh: Bool) {
        loadTask?.cancel(); loadGeneration += 1
        let gen = loadGeneration
        if forceRefresh { localURL = nil; image = nil; isMultiFrameAnimated = false }
        failed = nil; progress = nil
        let desc = item.descriptor, client = store.client, presetURL = !forceRefresh ? item.localURL : nil

        loadTask = Task {
            do {
                let u: URL
                if let presetURL, FileManager.default.fileExists(atPath: presetURL.path) { u = presetURL }
                else {
                    u = try await FileCache.shared.resolve(desc, client: client, forceRefresh: forceRefresh) { p in
                        Task { @MainActor in if loadGeneration == gen { progress = p } }
                    }
                }
                guard !Task.isCancelled, loadGeneration == gen else { return }
                let inspect = await Task.detached(priority: .userInitiated) { () -> (Bool, PlatformImage?, Bool) in
                    if FileTypeDetector.isAnimatedImage(fileName: desc.name, contentType: desc.contentType),
                       let src = CGImageSourceCreateWithURL(u as CFURL, nil), CGImageSourceGetCount(src) > 1 { return (true, nil, true) }
                    let img = PlatformImage(contentsOfFile: u.path)
                    return (false, img, img != nil)
                }.value
                guard !Task.isCancelled, loadGeneration == gen else { return }
                if inspect.2 {
                    localURL = u; isMultiFrameAnimated = inspect.0; image = inspect.1
                    if isSelected { onResolved(u) }
                } else { failed = "이미지를 열지 못했어요." }
            } catch is CancellationError {}
            catch { if loadGeneration == gen { failed = error.localizedDescription } }
        }
    }
}

private final class AnimatedImageCoordinator {
    var loadedURL: URL?
    var decodeTask: Task<Void, Never>?
    deinit { decodeTask?.cancel() }
}

#if os(iOS)
private struct AnimatedImageView: UIViewRepresentable {
    var url: URL
    func makeUIView(context: Context) -> UIImageView {
        let v = UIImageView(); v.contentMode = .scaleAspectFit; v.clipsToBounds = true
        v.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        v.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
        load(url, into: v, coordinator: context.coordinator); return v
    }
    func updateUIView(_ v: UIImageView, context: Context) { if context.coordinator.loadedURL != url { load(url, into: v, coordinator: context.coordinator) } }
    func makeCoordinator() -> AnimatedImageCoordinator { AnimatedImageCoordinator() }

    private func load(_ url: URL, into view: UIImageView, coordinator: AnimatedImageCoordinator) {
        coordinator.decodeTask?.cancel(); coordinator.loadedURL = url
        coordinator.decodeTask = Task.detached(priority: .userInitiated) {
            let img = Self.decodeAnimated(url: url)
            await MainActor.run { if coordinator.loadedURL == url { view.image = img } }
        }
    }

    static func decodeAnimated(url: URL) -> UIImage? {
        guard let src = CGImageSourceCreateWithURL(url as CFURL, nil), CGImageSourceGetCount(src) > 1 else { return UIImage(contentsOfFile: url.path) }
        let count = CGImageSourceGetCount(src)
        let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any]
        let rawW = max(1, (props?[kCGImagePropertyPixelWidth] as? Int) ?? 640), rawH = max(1, (props?[kCGImagePropertyPixelHeight] as? Int) ?? 480)
        let maxDim = min(960, max(rawW, rawH)), scale = min(1.0, Double(maxDim) / Double(max(rawW, rawH)))
        let bytesPerFrame = max(1, max(1, Int((Double(rawW) * scale).rounded())) * max(1, Int((Double(rawH) * scale).rounded())) * 4)
        let maxFrames = min(60, (40 * 1_048_576) / bytesPerFrame)
        let thumbOpts: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceThumbnailMaxPixelSize: maxDim, kCGImageSourceCreateThumbnailWithTransform: true]
        if maxFrames < 2 { return CGImageSourceCreateThumbnailAtIndex(src, 0, thumbOpts as CFDictionary).map(UIImage.init) ?? UIImage(contentsOfFile: url.path) }
        let step = max(1, (count + maxFrames - 1) / maxFrames)
        var frames: [UIImage] = [], duration: TimeInterval = 0
        for i in stride(from: 0, to: count, by: step) where frames.count < maxFrames {
            guard let cg = CGImageSourceCreateThumbnailAtIndex(src, i, thumbOpts as CFDictionary) else { continue }
            frames.append(UIImage(cgImage: cg)); duration += frameDelay(src: src, index: i) * Double(step)
        }
        if frames.isEmpty { return UIImage(contentsOfFile: url.path) }
        return frames.count == 1 ? frames[0] : UIImage.animatedImage(with: frames, duration: max(0.1, duration))
    }

    private static func frameDelay(src: CGImageSource, index: Int) -> TimeInterval {
        guard let props = CGImageSourceCopyPropertiesAtIndex(src, index, nil) as? [CFString: Any] else { return 0.1 }
        for (dk, uk, k) in [(kCGImagePropertyGIFDictionary, kCGImagePropertyGIFUnclampedDelayTime, kCGImagePropertyGIFDelayTime), (kCGImagePropertyWebPDictionary, kCGImagePropertyWebPUnclampedDelayTime, kCGImagePropertyWebPDelayTime)] {
            if let d = props[dk] as? [CFString: Any] {
                if let u = d[uk] as? Double, u > 0.01 { return u }
                if let t = d[k] as? Double, t > 0.01 { return t }
            }
        }
        return 0.1
    }
}
#else
private struct AnimatedImageView: NSViewRepresentable {
    var url: URL
    func makeNSView(context: Context) -> NSImageView {
        let v = NSImageView(); v.imageScaling = .scaleProportionallyUpOrDown; v.animates = true; v.canDrawSubviewsIntoLayer = true
        load(url, into: v, coordinator: context.coordinator); return v
    }
    func updateNSView(_ v: NSImageView, context: Context) { if context.coordinator.loadedURL != url { load(url, into: v, coordinator: context.coordinator) } }
    func makeCoordinator() -> AnimatedImageCoordinator { AnimatedImageCoordinator() }
    private func load(_ url: URL, into view: NSImageView, coordinator: AnimatedImageCoordinator) {
        coordinator.decodeTask?.cancel(); coordinator.loadedURL = url
        coordinator.decodeTask = Task.detached(priority: .userInitiated) {
            let img = NSImage(contentsOf: url)
            await MainActor.run { if coordinator.loadedURL == url { view.image = img } }
        }
    }
}
#endif

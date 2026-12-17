import SwiftUI
import UniformTypeIdentifiers
import StudioCore
#if os(iOS)
import UIKit
#else
import AppKit
#endif

extension EnvironmentValues {
    /// True when this view lives inside a secondary detached window (Stage Manager / multi-window).
    @Entry var isDetachedWindow = false
    /// True on Mac and iPad (devices that can open independent secondary windows).
    @Entry var supportsMultiWindow = false
    /// Quantized inspector width derived once from the window width (avoids UISplitViewController layout feedback loops).
    @Entry var desktopInspectorWidth: CGFloat = 360
    /// Detail column width derived from the outer split/window container so `DevRoot` never reads transient hoisted widths.
    @Entry var desktopDetailWidth: CGFloat? = nil
}

enum DeviceIdiom {
    static var isMac: Bool {
        #if os(macOS)
        true
        #else
        false
        #endif
    }

    @MainActor
    static var supportsMultiWindow: Bool {
        #if os(macOS)
        true
        #else
        UIDevice.current.userInterfaceIdiom == .pad
        #endif
    }
}

// MARK: - Pointer hover states (iPadOS trackpad/mouse + macOS)

private struct DesktopHoverHighlight: ViewModifier {
    var cornerRadius: CGFloat
    #if os(macOS)
    @State private var hovering = false
    #endif

    func body(content: Content) -> some View {
        #if os(iOS)
        content
            .contentShape(.rect(cornerRadius: cornerRadius))
            .hoverEffect(.highlight)
        #else
        content
            .contentShape(.rect(cornerRadius: cornerRadius))
            .background(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .fill(Color.primary.opacity(hovering ? 0.05 : 0))
            )
            .onHover { hovering = $0 }
        #endif
    }
}

private struct DesktopHoverLift: ViewModifier {
    var cornerRadius: CGFloat
    #if os(macOS)
    @State private var hovering = false
    #endif

    func body(content: Content) -> some View {
        #if os(iOS)
        content
            .contentShape(.rect(cornerRadius: cornerRadius))
            .hoverEffect(.lift)
        #else
        content
            .contentShape(.rect(cornerRadius: cornerRadius))
            .overlay(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .strokeBorder(Color.accentColor.opacity(hovering ? 0.28 : 0), lineWidth: 1.5)
            )
            .onHover { hovering = $0 }
        #endif
    }
}

extension View {
    /// Subtle pointer hover highlight on iPadOS trackpad/mouse and macOS (no-op for iPhone touch).
    func desktopHoverHighlight(cornerRadius: CGFloat = 10) -> some View {
        modifier(DesktopHoverHighlight(cornerRadius: cornerRadius))
    }

    /// Pointer hover lift on cards for iPadOS trackpad/mouse and macOS.
    func desktopHoverLift(cornerRadius: CGFloat = 16) -> some View {
        modifier(DesktopHoverLift(cornerRadius: cornerRadius))
    }
}

// MARK: - Full-pane drag & drop of files and images (iPadOS Photos/Files/Safari + macOS Finder)

private struct DropAttachmentsModifier: ViewModifier {
    var enabled: Bool
    var showOverlay: Bool = true
    var onDropFiles: ([OutgoingFile], Int) -> Void
    @State private var isTargeted = false

    /// Restrict to file URLs, images, and PDFs (never `.plainText` so Dev session row drags don't collide,
    /// and never generic `.data` so multi-GB videos aren't pulled into RAM).
    private static let acceptedTypes: [UTType] = [.fileURL, .image, .pdf]

    func body(content: Content) -> some View {
        content
            .onDrop(of: Self.acceptedTypes, isTargeted: $isTargeted) { providers in
                guard enabled else { return false }
                return handle(providers: providers)
            }
            .overlay {
                if enabled && showOverlay && isTargeted {
                    ZStack {
                        RoundedRectangle(cornerRadius: 20, style: .continuous)
                            .fill(Color.accentColor.opacity(0.08))
                            .overlay(
                                RoundedRectangle(cornerRadius: 20, style: .continuous)
                                    .strokeBorder(Color.accentColor.opacity(0.55), style: StrokeStyle(lineWidth: 2, dash: [8, 6]))
                            )
                            #if os(iOS)
                            .padding(.horizontal, 12)
                            .padding(.top, 56)
                            .padding(.bottom, 12)
                            #else
                            .padding(10)
                            #endif
                        Label("파일이나 이미지를 여기에 놓아 첨부해요", systemImage: "arrow.down.doc.fill")
                            .font(.headline)
                            .padding(.horizontal, 18).padding(.vertical, 12)
                            .glassEffect(.regular, in: .capsule)
                    }
                    .allowsHitTesting(false)
                    .transition(.opacity)
                }
            }
            .animation(.snappy(duration: 0.16), value: enabled && isTargeted)
    }

    private func handle(providers: [NSItemProvider]) -> Bool {
        guard !providers.isEmpty else { return false }
        let matching = providers.filter { provider in
            Self.acceptedTypes.contains { provider.hasItemConformingToTypeIdentifier($0.identifier) }
        }
        guard !matching.isEmpty else { return false }

        Task.detached(priority: .userInitiated) {
            var loaded: [OutgoingFile] = []
            var skipped = 0
            for (index, provider) in matching.enumerated() {
                if let file = await Self.loadFile(from: provider, index: index + 1) {
                    loaded.append(file)
                } else {
                    skipped += 1
                }
            }
            let finalLoaded = loaded
            let finalSkipped = skipped
            await MainActor.run {
                onDropFiles(finalLoaded, finalSkipped)
            }
        }
        return true
    }

    private static func loadFile(from provider: NSItemProvider, index: Int) async -> OutgoingFile? {
        // 1. File URLs (Finder, iPadOS Files app) — OutgoingFile.from(url:) checks file size on disk before reading.
        if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
            if let url = await loadFileURL(provider), let file = OutgoingFile.from(url: url) {
                return file
            }
        }

        // 2. Direct images & PDFs via file representation on disk so oversized items (>12 MB) are rejected before RAM load.
        for ut in [UTType.image, UTType.pdf] where provider.hasItemConformingToTypeIdentifier(ut.identifier) {
            if let file = await loadFromFileRepresentation(provider, type: ut, index: index) {
                return file
            }
        }
        return nil
    }

    private static func loadFromFileRepresentation(_ provider: NSItemProvider, type: UTType, index: Int) async -> OutgoingFile? {
        let rawSuggested = provider.suggestedName
        return await withCheckedContinuation { cont in
            provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
                guard let url else { cont.resume(returning: nil); return }
                // The temporary file is only valid for the duration of this callback: validate size & read here.
                // Allow larger raw image files (e.g. 48MP HEIC/ProRAW from Photos) before JPEG downsampling, then enforce the 12MB cap.
                let maxInputSize = type.conforms(to: .image) ? 50_000_000 : 12_000_000
                let vals = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
                guard vals?.isRegularFile != false, let size = vals?.fileSize, size > 0, size <= maxInputSize,
                      let data = try? Data(contentsOf: url) else {
                    cont.resume(returning: nil)
                    return
                }
                let sanitizedSuggested = rawSuggested.flatMap { raw -> String? in
                    let leaf = URL(fileURLWithPath: raw).lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines)
                    return (leaf.isEmpty || leaf == "." || leaf == ".." || leaf == "/") ? nil : leaf
                }
                if type.conforms(to: .image), let img = PlatformImage(data: data), let jpeg = img.jpegData(), jpeg.count <= 12_000_000 {
                    let base = sanitizedSuggested ?? "image-\(index)"
                    let clean = (base as NSString).deletingPathExtension
                    cont.resume(returning: OutgoingFile(data: jpeg, name: "\(clean.isEmpty ? "image-\(index)" : clean).jpg", contentType: "image/jpeg", thumbnail: img))
                } else if data.count <= 12_000_000 {
                    let ext = type.preferredFilenameExtension ?? url.pathExtension
                    let fallback = ext.isEmpty ? "file-\(index)" : "file-\(index).\(ext)"
                    let base = sanitizedSuggested ?? fallback
                    let name = ((base as NSString).pathExtension.isEmpty && !ext.isEmpty) ? "\(base).\(ext)" : base
                    cont.resume(returning: OutgoingFile(data: data, name: name, contentType: type.preferredMIMEType ?? "application/octet-stream"))
                } else {
                    cont.resume(returning: nil)
                }
            }
        }
    }

    private static func loadFileURL(_ provider: NSItemProvider) async -> URL? {
        await withCheckedContinuation { cont in
            provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, _ in
                if let url = item as? URL {
                    cont.resume(returning: url)
                } else if let data = item as? Data, let url = URL(dataRepresentation: data, relativeTo: nil) {
                    cont.resume(returning: url)
                } else {
                    cont.resume(returning: nil)
                }
            }
        }
    }
}

extension View {
    /// Accepts dragged files and images across a whole conversation pane (iPad Split View / Stage Manager + Mac).
    func dropAttachments(enabled: Bool = true, showOverlay: Bool = true, onDrop: @escaping ([OutgoingFile], Int) -> Void) -> some View {
        modifier(DropAttachmentsModifier(enabled: enabled, showOverlay: showOverlay, onDropFiles: onDrop))
    }
}

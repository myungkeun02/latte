import StudioCore
import QuickLook
import SwiftUI
import UniformTypeIdentifiers
#if os(iOS)
import UIKit
#else
import AppKit
#endif

/// Payload for opening the unified `FileViewer` from anywhere in the app (single file or swipeable gallery).
struct FileViewerPresentation: Identifiable, Hashable {
    var id: String
    var files: [FileDescriptor]
    var initialIndex: Int

    init(files: [FileDescriptor], initialIndex: Int = 0) {
        self.files = files
        self.initialIndex = files.isEmpty ? 0 : min(max(0, initialIndex), files.count - 1)
        self.id = "\(files.map(\.id).joined(separator: "|"))#\(self.initialIndex)"
    }

    static func single(_ file: FileDescriptor) -> FileViewerPresentation {
        FileViewerPresentation(files: [file], initialIndex: 0)
    }

    static func gallery(_ files: [FileDescriptor], startAt index: Int = 0) -> FileViewerPresentation {
        FileViewerPresentation(files: files, initialIndex: index)
    }
}

/// Callable environment action for opening any file (or image gallery) in `FileViewer`.
struct OpenFileAction: Sendable {
    private let handler: @MainActor @Sendable (FileViewerPresentation) -> Void
    init(_ handler: @escaping @MainActor @Sendable (FileViewerPresentation) -> Void = { _ in }) {
        self.handler = handler
    }
    @MainActor func callAsFunction(_ presentation: FileViewerPresentation) {
        handler(presentation)
    }
}

extension EnvironmentValues {
    /// Opens any file (or image gallery) in the universal `FileViewer`.
    @Entry var openFile = OpenFileAction()
}

/// Installs the app-wide `openFile` environment action and presents `FileViewer` modally.
private struct FileViewerPresenterModifier: ViewModifier {
    @State private var presentation: FileViewerPresentation?

    func body(content: Content) -> some View {
        content
            .environment(\.openFile, OpenFileAction { presentation = $0 })
            #if os(iOS)
            .fullScreenCover(item: $presentation) { p in
                NavigationStack {
                    FileViewer(presentation: p, isModal: true)
                        .id(p.id)
                }
            }
            #else
            .sheet(item: $presentation) { p in
                FileViewer(presentation: p, isModal: true)
                    .id(p.id)
                    .frame(minWidth: 780, idealWidth: 960, minHeight: 580, idealHeight: 740)
            }
            #endif
    }
}

extension View {
    /// Enables `\.openFile` for all descendant views.
    func fileViewerPresenter() -> some View { modifier(FileViewerPresenterModifier()) }
}

/// Universal in-app file viewer entry point (macOS + iPhone + iPad).
///
/// Supports images (zoom/pan, GIF/WebP animation, multi-image swipe), PDF (PDFKit with live page counter),
/// PowerPoint/Keynote/Word/Pages/Excel/Numbers (native embedded QuickLook + PPTX slide counter),
/// CSV/TSV (table + raw), Video/Audio (AVKit), Markdown (rendered + raw), Code/JSON/Logs (monospaced
/// syntax-friendly with line numbers, JSON pretty-print, search), HTML/SVG (sandboxed WKWebView + source),
/// and ZIP archives (entry listing).
struct FileViewer: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    var files: [FileDescriptor]
    var isModal: Bool = false
    /// Optional preloaded text (e.g. when pushed from `MacFileViewer` with already-fetched text).
    var preloadedText: String? = nil
    /// Optional remote path (e.g. SFTP) surfaced as "경로 복사" inside the viewer's existing More menu.
    var copyablePath: String? = nil

    @State private var selection: Int
    @State private var localURL: URL?
    @State private var resolvedKind: ViewerFileKind?
    @State private var progress: FileDownloadProgress?
    @State private var loadError: String?
    @State private var loading = false
    @State private var downloadTask: Task<Void, Never>?
    @State private var loadGeneration = 0
    @State private var galleryRefresh: GalleryRefreshRequest?
    @State private var pinnedCacheKey: String?
    @State private var pinTask: Task<Void, Never>?

    // Chrome indicators
    @State private var pdfPage: Int = 0
    @State private var pdfPageCount: Int = 0
    @State private var zoomPercent: Int = 100

    // Export / Open In / QuickLook sheets
    @State private var quickLookURL: URL?
    @State private var exportDocument: ExportedFileDocument?
    @State private var showFileExporter = false
    @State private var statusBanner: String?

    init(file: FileDescriptor, isModal: Bool = false, preloadedText: String? = nil, copyablePath: String? = nil) {
        self.files = [file]
        self.isModal = isModal
        self.preloadedText = preloadedText
        self.copyablePath = copyablePath
        _selection = State(initialValue: 0)
    }

    init(presentation: FileViewerPresentation, isModal: Bool = true, copyablePath: String? = nil) {
        self.files = presentation.files
        self.isModal = isModal
        self.preloadedText = nil
        self.copyablePath = copyablePath
        _selection = State(initialValue: presentation.initialIndex)
    }

    private var current: FileDescriptor {
        if files.indices.contains(selection) { return files[selection] }
        return files.first ?? FileDescriptor(id: "empty", name: "파일", source: .data(Data()))
    }

    private var effectiveKind: ViewerFileKind {
        resolvedKind ?? current.kind
    }

    private var isImageGallery: Bool {
        !files.isEmpty && files.allSatisfy { $0.kind == .image }
    }

    private var usesDarkChrome: Bool {
        isImageGallery || effectiveKind == .image || effectiveKind == .video
    }

    var body: some View {
        ZStack {
            if isImageGallery {
                ImageGalleryViewer(
                    items: files.map { f in
                        ImageGalleryItem(
                            id: f.id,
                            descriptor: f,
                            localURL: f.id == current.id ? localURL : (f.source.localURLIfReady)
                        )
                    },
                    selection: $selection,
                    zoomPercent: $zoomPercent,
                    refreshRequest: galleryRefresh,
                    onResolved: { resolvedId, url in
                        if current.id == resolvedId {
                            localURL = url
                            loading = false
                            loadError = nil
                            updatePinnedKey(for: current)
                        }
                    }
                )
            } else if loading && localURL == nil {
                downloadProgressView
            } else if let loadError, localURL == nil {
                errorView(message: loadError)
            } else if let localURL {
                renderedContent(url: localURL)
            } else {
                ProgressView("준비하는 중")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .navigationTitle(current.name)
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        .toolbarColorScheme(usesDarkChrome ? .dark : nil, for: .navigationBar)
        .toolbarBackground(usesDarkChrome ? Color.black.opacity(0.65) : Color.clear, for: .navigationBar)
        .toolbarBackground(usesDarkChrome ? .visible : .automatic, for: .navigationBar)
        .preferredColorScheme(isModal && usesDarkChrome ? .dark : nil)
        #else
        .navigationSubtitle(subtitleText)
        #endif
        #if os(macOS)
        .safeAreaInset(edge: .top, spacing: 0) {
            if isModal {
                macModalHeaderBar
            }
        }
        #endif
        .toolbar { viewerToolbar }
        .quickLookPreview($quickLookURL)
        .fileExporter(
            isPresented: $showFileExporter,
            document: exportDocument,
            contentType: UTType(filenameExtension: current.fileExtension) ?? .data,
            defaultFilename: current.name
        ) { result in
            switch result {
            case .success:
                showBanner("파일을 저장했어요.")
            case .failure(let err):
                if (err as NSError).code != NSUserCancelledError {
                    showBanner("저장하지 못했어요: \(err.localizedDescription)")
                }
            }
        }
        .modifier(ViewerTopSubtitleInset(text: (!usesDarkChrome ? subtitleText : "")))
        .overlay(alignment: .bottom) {
            if let statusBanner {
                Text(statusBanner)
                    .font(.caption.weight(.semibold))
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .glassEffect(.regular, in: .capsule)
                    .padding(.bottom, 22)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.snappy, value: statusBanner)
        .onChange(of: selection) { _, _ in
            startLoad(forceRefresh: false)
        }
        .onAppear {
            if let u = localURL, FileManager.default.fileExists(atPath: u.path) {
                // Returning from a full-screen modal (Quick Look / export sheet): keep viewer state and re-pin cache entry.
                updatePinnedKey(for: current)
            } else {
                startLoad(forceRefresh: false)
            }
        }
        .onDisappear {
            downloadTask?.cancel()
            releasePinnedKey()
        }
        #if os(macOS)
        .onKeyPress(.leftArrow) {
            guard isImageGallery && selection > 0 else { return .ignored }
            withAnimation(.snappy) { selection -= 1 }
            return .handled
        }
        .onKeyPress(.rightArrow) {
            guard isImageGallery && selection < files.count - 1 else { return .ignored }
            withAnimation(.snappy) { selection += 1 }
            return .handled
        }
        #endif
    }

    // MARK: - Content Router

    @ViewBuilder
    private func renderedContent(url: URL) -> some View {
        switch effectiveKind {
        case .image:
            ImageGalleryViewer(
                items: [ImageGalleryItem(id: current.id, descriptor: current, localURL: url)],
                selection: .constant(0),
                zoomPercent: $zoomPercent,
                refreshRequest: galleryRefresh,
                onResolved: { _, resolved in localURL = resolved }
            )
        case .pdf:
            PDFViewerView(url: url, currentPage: $pdfPage, pageCount: $pdfPageCount)
        case .video, .audio:
            MediaViewerView(url: url, descriptor: current, kind: effectiveKind)
        case .markdown, .csv, .html, .code, .text:
            TextContentViewer(
                url: url,
                descriptor: FileDescriptor(
                    id: current.id,
                    name: current.name,
                    contentType: current.contentType,
                    size: current.size,
                    source: .local(url),
                    kindOverride: effectiveKind
                ),
                preloadedText: preloadedText
            )
        case .archive:
            ArchiveViewerView(url: url, descriptor: current, openQuickLook: { quickLookURL = url })
        case .presentation, .document, .spreadsheet, .other:
            QuickLookViewer(url: url, descriptor: current)
        }
    }

    // MARK: - Loading & Error States

    private var downloadProgressView: some View {
        VStack(spacing: 16) {
            ZStack {
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .fill(ViewerTheme.tint(for: effectiveKind).opacity(0.14))
                    .frame(width: 68, height: 68)
                Image(systemName: effectiveKind.symbol)
                    .font(.system(size: 30, weight: .semibold))
                    .foregroundStyle(ViewerTheme.tint(for: effectiveKind))
            }

            Text(current.name)
                .font(.headline)
                .lineLimit(2)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 24)

            if let frac = progress?.fraction {
                ProgressView(value: frac)
                    .frame(maxWidth: 260)
                Text("\(Int((frac * 100).rounded()))% · \(progressByteLabel)")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
            } else {
                ProgressView()
                Text(progressByteLabel.isEmpty ? "파일을 불러오는 중…" : "불러오는 중 · \(progressByteLabel)")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
            }

            Button("취소", role: .cancel) {
                downloadTask?.cancel()
                loading = false
                if isModal { dismiss() }
                else { loadError = "다운로드를 취소했어요." }
            }
            .buttonStyle(.glass)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func errorView(message: String) -> some View {
        ContentUnavailableView {
            Label("파일을 열지 못했어요", systemImage: "exclamationmark.triangle")
        } description: {
            Text(message)
        } actions: {
            Button("다시 시도") { startLoad(forceRefresh: true) }
                .buttonStyle(.glassProminent)
            if isModal {
                Button("닫기") { dismiss() }
                    .buttonStyle(.glass)
            }
        }
    }

    // MARK: - Toolbar & Actions

    @ToolbarContentBuilder
    private var viewerToolbar: some ToolbarContent {
        #if os(iOS)
        if isModal {
            ToolbarItem(placement: .cancellationAction) {
                Button("닫기", systemImage: "xmark") { dismiss() }
            }
        }
        if isImageGallery && files.count > 1 {
            ToolbarItem(placement: .principal) {
                HStack(spacing: 6) {
                    Text("\(selection + 1) / \(files.count)")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.white)
                        .monospacedDigit()
                    if zoomPercent != 100 {
                        Pill(text: "\(zoomPercent)%", tint: .white)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
                .background(.ultraThinMaterial.opacity(0.6), in: .capsule)
            }
        }
        if let localURL {
            ToolbarItem(placement: .primaryAction) {
                ShareLink(item: localURL) {
                    Label("공유", systemImage: "square.and.arrow.up")
                }
            }
            ToolbarItem(placement: .primaryAction) {
                moreMenu(localURL: localURL)
            }
        }
        #else
        // Non-modal macOS views use window toolbar; modal sheets render `macModalHeaderBar` so both 공유 and 더보기 stay visible.
        if !isModal, let localURL {
            ToolbarItem(placement: .primaryAction) {
                ShareLink(item: localURL) {
                    Label("공유", systemImage: "square.and.arrow.up")
                }
            }
            ToolbarItem(placement: .primaryAction) {
                moreMenu(localURL: localURL)
            }
        }
        #endif
    }

    @ViewBuilder
    private func moreMenu(localURL: URL) -> some View {
        Menu {
            #if os(macOS)
            Button("Finder에 저장…", systemImage: "square.and.arrow.down") { saveWithMacPanel(url: localURL) }
            Button("Finder에서 보기", systemImage: "folder") {
                NSWorkspace.shared.activateFileViewerSelecting([localURL])
            }
            Button("다른 앱으로 열기", systemImage: "arrow.up.forward.app") {
                NSWorkspace.shared.open(localURL)
            }
            #else
            Button("파일 앱에 저장", systemImage: "folder.badge.plus") {
                exportDocument = ExportedFileDocument(url: localURL)
                showFileExporter = true
            }
            Button("다른 앱으로 열기", systemImage: "arrow.up.forward.app") {
                DocumentOpenHelper.openInOtherApp(url: localURL)
            }
            #endif
            Divider()
            Button("Quick Look으로 열기", systemImage: "eye") {
                quickLookURL = localURL
            }
            if let copyablePath {
                Button("경로 복사", systemImage: "doc.on.doc") {
                    Clipboard.copy(copyablePath)
                    showBanner("경로를 복사했어요.")
                }
            }
            if current.source.isServerBacked {
                Button("서버에서 다시 받기", systemImage: "arrow.clockwise") {
                    startLoad(forceRefresh: true)
                }
            }
        } label: {
            Label("더보기", systemImage: "ellipsis.circle")
        }
    }

    #if os(macOS)
    /// Explicit header bar for macOS `.sheet` modal presentations so 공유, 더보기 (Finder/QuickLook/다시 받기), and 닫기 are all accessible.
    private var macModalHeaderBar: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(current.name)
                        .font(.headline)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    if !subtitleText.isEmpty {
                        Text(subtitleText)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 12)
                if let localURL {
                    ShareLink(item: localURL) {
                        Label("공유", systemImage: "square.and.arrow.up")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .fixedSize()

                    moreMenu(localURL: localURL)
                        .menuStyle(.borderedButton)
                        .controlSize(.small)
                        .fixedSize()
                }
                Button("닫기") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .fixedSize()
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(.bar)
            Divider()
        }
    }
    #endif

    // MARK: - Metadata & Loading

    private var subtitleText: String {
        var parts: [String] = [FileTypeDetector.formatBadge(for: current.name, kind: effectiveKind)]
        if let size = actualFileSize, size > 0 {
            parts.append(ByteCountFormatter.string(fromByteCount: size, countStyle: .file))
        }
        #if os(macOS)
        if effectiveKind == .pdf && pdfPageCount > 0 {
            parts.append("\(pdfPage) / \(pdfPageCount)페이지")
        } else if isImageGallery && files.count > 1 {
            parts.append("\(selection + 1) / \(files.count)")
        }
        #else
        if isImageGallery && files.count > 1 {
            parts.append("\(selection + 1) / \(files.count)")
        }
        #endif
        if (isImageGallery || effectiveKind == .image) && zoomPercent != 100 {
            parts.append("\(zoomPercent)%")
        }
        return parts.joined(separator: " · ")
    }

    private var actualFileSize: Int64? {
        if let localURL, let s = try? localURL.resourceValues(forKeys: [.fileSizeKey]).fileSize {
            return Int64(s)
        }
        return current.size
    }

    private var progressByteLabel: String {
        guard let p = progress else { return "" }
        let recv = ByteCountFormatter.string(fromByteCount: p.receivedBytes, countStyle: .file)
        if let exp = p.expectedBytes, exp > 0 {
            let total = ByteCountFormatter.string(fromByteCount: exp, countStyle: .file)
            return "\(recv) / \(total)"
        }
        return recv
    }

    private func startLoad(forceRefresh: Bool) {
        downloadTask?.cancel()
        loadGeneration += 1
        let gen = loadGeneration
        releasePinnedKey()

        localURL = nil
        resolvedKind = nil
        progress = nil
        loadError = nil
        pdfPage = 0
        pdfPageCount = 0

        let target = current
        let client = store.client

        // Fast path for already-local files (including SFTP files stored inside FileCache).
        if case .local(let u) = target.source, FileManager.default.fileExists(atPath: u.path) {
            let rootPath = FileCache.shared.rootURL.standardizedFileURL.path
            let rootPrefix = rootPath.hasSuffix("/") ? rootPath : rootPath + "/"
            if u.standardizedFileURL.path.hasPrefix(rootPrefix) {
                updatePinnedKey(for: target)
            }
            if needsLocalSniff(target) {
                loading = true
                downloadTask = Task {
                    let kind = await Task.detached(priority: .userInitiated) {
                        FileTypeDetector.detectFromLocalFile(url: u, fileName: target.name, contentType: target.contentType)
                    }.value
                    guard !Task.isCancelled, loadGeneration == gen else { return }
                    resolvedKind = kind
                    localURL = u
                    loading = false
                }
            } else {
                resolvedKind = target.kind
                localURL = u
                loading = false
            }
            return
        }

        // Gallery pages own their own download so we never download the same remote image twice.
        if isImageGallery {
            loading = false
            if forceRefresh {
                galleryRefresh = GalleryRefreshRequest(itemID: target.id, nonce: (galleryRefresh?.nonce ?? 0) + 1)
            } else {
                downloadTask = Task {
                    let key = FileCache.scopedKey(for: target, client: client)
                    if let hit = await FileCache.shared.cachedURL(forKey: key, fileName: target.name),
                       !Task.isCancelled, loadGeneration == gen {
                        localURL = hit
                        updatePinnedKey(for: target)
                    }
                }
            }
            return
        }

        loading = true
        downloadTask = Task {
            do {
                let u = try await FileCache.shared.resolve(target, client: client, forceRefresh: forceRefresh) { p in
                    Task { @MainActor in
                        guard loadGeneration == gen else { return }
                        progress = p
                    }
                }
                guard !Task.isCancelled, loadGeneration == gen else { return }
                let detected: ViewerFileKind
                if needsLocalSniff(target) {
                    detected = await Task.detached(priority: .userInitiated) {
                        FileTypeDetector.detectFromLocalFile(url: u, fileName: target.name, contentType: target.contentType)
                    }.value
                    guard !Task.isCancelled, loadGeneration == gen else { return }
                } else {
                    detected = target.kind
                }
                resolvedKind = detected
                localURL = u
                loading = false
                updatePinnedKey(for: target)
            } catch is CancellationError {
                if loadGeneration == gen { loading = false }
            } catch {
                guard loadGeneration == gen else { return }
                loading = false
                loadError = error.localizedDescription
            }
        }
    }

    private func needsLocalSniff(_ descriptor: FileDescriptor) -> Bool {
        if descriptor.kind == .other { return true }
        if descriptor.fileExtension == "ts" && descriptor.contentType == nil { return true }
        return false
    }

    private func updatePinnedKey(for descriptor: FileDescriptor) {
        let nextKey = FileCache.scopedKey(for: descriptor, client: store.client)
        guard nextKey != pinnedCacheKey else { return }
        let previous = pinnedCacheKey
        pinnedCacheKey = nextKey
        enqueueRepin(old: previous, new: nextKey)
    }

    private func releasePinnedKey() {
        guard let previous = pinnedCacheKey else { return }
        pinnedCacheKey = nil
        enqueueRepin(old: previous, new: nil)
    }

    /// Chains pin/unpin operations strictly in FIFO order so a fast swipe or close can never invert actor execution.
    private func enqueueRepin(old: String?, new: String?) {
        let prev = pinTask
        pinTask = Task {
            await prev?.value
            await FileCache.shared.repin(old: old, new: new)
        }
    }

    private func showBanner(_ text: String) {
        statusBanner = text
        Task {
            try? await Task.sleep(for: .seconds(2.4))
            if statusBanner == text { statusBanner = nil }
        }
    }

    #if os(macOS)
    private func saveWithMacPanel(url: URL) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = current.name
        panel.canCreateDirectories = true
        guard panel.runModal() == .OK, let dest = panel.url else { return }
        if Self.isSameFile(url, dest) {
            showBanner("이미 같은 위치에 저장돼 있어요.")
            return
        }
        // Open source handle on the main actor before detaching so cache eviction cannot unlink the data mid-copy.
        let reader: FileHandle
        do {
            reader = try FileHandle(forReadingFrom: url)
        } catch {
            showBanner("저장하지 못했어요: \(error.localizedDescription)")
            return
        }
        // App Sandbox grants write access only to `dest` itself (not its parent folder), so stream chunks directly to `dest`.
        Task.detached(priority: .userInitiated) {
            defer { try? reader.close() }
            guard let stream = OutputStream(url: dest, append: false) else {
                await MainActor.run { showBanner("저장하지 못했어요: 대상 파일을 열 수 없어요.") }
                return
            }
            stream.open()
            defer { stream.close() }
            do {
                if stream.streamStatus == .error || stream.streamError != nil {
                    throw stream.streamError ?? NSError(
                        domain: NSPOSIXErrorDomain,
                        code: Int(EACCES),
                        userInfo: [NSLocalizedDescriptionKey: "대상 파일을 열 수 없어요."]
                    )
                }
                while true {
                    let chunk = try reader.read(upToCount: 256 * 1024) ?? Data()
                    if chunk.isEmpty { break }
                    try chunk.withUnsafeBytes { raw in
                        guard let base = raw.bindMemory(to: UInt8.self).baseAddress else { return }
                        var offset = 0
                        while offset < chunk.count {
                            let written = stream.write(base.advanced(by: offset), maxLength: chunk.count - offset)
                            if written <= 0 {
                                throw stream.streamError ?? NSError(
                                    domain: NSPOSIXErrorDomain,
                                    code: Int(EIO),
                                    userInfo: [NSLocalizedDescriptionKey: "파일을 쓰는 중 오류가 발생했어요."]
                                )
                            }
                            offset += written
                        }
                    }
                }
                await MainActor.run { showBanner("Finder에 저장했어요.") }
            } catch {
                await MainActor.run { showBanner("저장하지 못했어요: \(error.localizedDescription)") }
            }
        }
    }

    /// Detects same-file targets across symlinks, hard links, and case-insensitive APFS paths
    /// so opening `dest` with `O_TRUNC` can never zero out the source file.
    private static func isSameFile(_ src: URL, _ dst: URL) -> Bool {
        if src.resolvingSymlinksInPath().standardizedFileURL == dst.resolvingSymlinksInPath().standardizedFileURL {
            return true
        }
        guard FileManager.default.fileExists(atPath: dst.path) else { return false }
        if let srcID = (try? src.resourceValues(forKeys: [.fileResourceIdentifierKey]))?.fileResourceIdentifier as? NSObject,
           let dstID = (try? dst.resourceValues(forKeys: [.fileResourceIdentifierKey]))?.fileResourceIdentifier as? NSObject,
           srcID.isEqual(dstID) {
            return true
        }
        return false
    }
    #endif
}

private extension FileSource {
    var localURLIfReady: URL? {
        if case .local(let u) = self { return u }
        return nil
    }

    var isServerBacked: Bool {
        switch self {
        case .remote, .macFile: true
        case .local, .data: false
        }
    }
}

private struct ViewerTopSubtitleInset: ViewModifier {
    var text: String
    func body(content: Content) -> some View {
        #if os(iOS)
        content.safeAreaInset(edge: .top) {
            if !text.isEmpty {
                Text(text)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 5)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(.bar)
            }
        }
        #else
        content
        #endif
    }
}

/// `FileDocument` wrapper for SwiftUI `.fileExporter` (saves any cached local file to iOS Files / macOS Finder).
private struct ExportedFileDocument: FileDocument {
    static var readableContentTypes: [UTType] { [.item, .data] }
    static var writableContentTypes: [UTType] { [.item, .data] }
    var url: URL

    init(url: URL) { self.url = url }

    init(configuration: ReadConfiguration) throws {
        throw CocoaError(.fileReadUnsupportedScheme)
    }

    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper {
        // Use lazy reading (`[]`) instead of `.immediate` so large exports do not load 150 MB into RAM.
        try FileWrapper(url: url, options: [])
    }
}

#if os(iOS)
/// Presents the native iOS "Open In…" (`UIDocumentInteractionController`) sheet for opening in Keynote/Excel/etc.
@MainActor
private final class DocumentOpenHelper: NSObject, UIDocumentInteractionControllerDelegate {
    private static var activeHelper: DocumentOpenHelper?
    private var controller: UIDocumentInteractionController?

    static func openInOtherApp(url: URL) {
        guard let scene = UIApplication.shared.connectedScenes
            .compactMap({ $0 as? UIWindowScene })
            .first(where: { $0.activationState == .foregroundActive }),
              let root = scene.windows.first(where: \.isKeyWindow)?.rootViewController else { return }
        var top = root
        while let presented = top.presentedViewController { top = presented }

        let helper = DocumentOpenHelper()
        let controller = UIDocumentInteractionController(url: url)
        controller.delegate = helper
        helper.controller = controller
        activeHelper = helper

        let rect = CGRect(x: top.view.bounds.midX, y: 60, width: 1, height: 1)
        if !controller.presentOpenInMenu(from: rect, in: top.view, animated: true) {
            controller.presentOptionsMenu(from: rect, in: top.view, animated: true)
        }
    }

    func documentInteractionControllerDidDismissOpenInMenu(_ controller: UIDocumentInteractionController) {
        Self.activeHelper = nil
    }

    func documentInteractionControllerDidDismissOptionsMenu(_ controller: UIDocumentInteractionController) {
        Self.activeHelper = nil
    }
}
#endif

import StudioCore
import QuickLook
import SwiftUI
import UniformTypeIdentifiers
#if os(iOS)
import UIKit
#else
import AppKit
#endif

/// Payload for opening `FileViewer` from anywhere in the app (single file or swipeable gallery).
struct FileViewerPresentation: Identifiable, Hashable {
    var id: String
    var files: [FileDescriptor]
    var initialIndex: Int
    var initialLine: Int?

    init(files: [FileDescriptor], initialIndex: Int = 0, initialLine: Int? = nil) {
        self.files = files
        self.initialIndex = files.isEmpty ? 0 : min(max(0, initialIndex), files.count - 1)
        self.initialLine = initialLine
        self.id = "\(files.map(\.id).joined(separator: "|"))#\(self.initialIndex)\(initialLine.map { ":\($0)" } ?? "")"
    }

    static func single(_ file: FileDescriptor, line: Int? = nil) -> FileViewerPresentation {
        FileViewerPresentation(files: [file], initialIndex: 0, initialLine: line)
    }

    static func gallery(_ files: [FileDescriptor], startAt index: Int = 0) -> FileViewerPresentation {
        FileViewerPresentation(files: files, initialIndex: index)
    }
}

struct OpenFileAction: Sendable {
    private let handler: @MainActor @Sendable (FileViewerPresentation) -> Void
    init(_ handler: @escaping @MainActor @Sendable (FileViewerPresentation) -> Void = { _ in }) { self.handler = handler }
    @MainActor func callAsFunction(_ presentation: FileViewerPresentation) { handler(presentation) }
}

extension EnvironmentValues { @Entry var openFile = OpenFileAction() }

private struct FileViewerPresenterModifier: ViewModifier {
    @State private var presentation: FileViewerPresentation?
    func body(content: Content) -> some View {
        content
            .environment(\.openFile, OpenFileAction { presentation = $0 })
            #if os(iOS)
            .fullScreenCover(item: $presentation) { p in NavigationStack { FileViewer(presentation: p, isModal: true).id(p.id) } }
            #else
            .sheet(item: $presentation) { p in
                FileViewer(presentation: p, isModal: true).id(p.id)
                    .frame(minWidth: 780, idealWidth: 960, minHeight: 580, idealHeight: 740)
            }
            #endif
    }
}

extension View { func fileViewerPresenter() -> some View { modifier(FileViewerPresenterModifier()) } }

/// Universal in-app file viewer (macOS + iPhone + iPad).
struct FileViewer: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    var files: [FileDescriptor]
    var isModal: Bool = false
    var preloadedText: String? = nil
    var copyablePath: String? = nil
    var initialLine: Int? = nil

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
    @State private var pdfPage: Int = 0
    @State private var pdfPageCount: Int = 0
    @State private var zoomPercent: Int = 100
    @State private var quickLookURL: URL?
    @State private var exportDocument: ExportedFileDocument?
    @State private var showFileExporter = false
    @State private var statusBanner: String?

    init(file: FileDescriptor, isModal: Bool = false, preloadedText: String? = nil, copyablePath: String? = nil, initialLine: Int? = nil) {
        self.files = [file]; self.isModal = isModal; self.preloadedText = preloadedText
        self.copyablePath = copyablePath; self.initialLine = initialLine
        _selection = State(initialValue: 0)
    }

    init(presentation: FileViewerPresentation, isModal: Bool = true, copyablePath: String? = nil) {
        self.files = presentation.files; self.isModal = isModal; self.preloadedText = nil
        self.copyablePath = copyablePath; self.initialLine = presentation.initialLine
        _selection = State(initialValue: presentation.initialIndex)
    }

    private var current: FileDescriptor {
        files.indices.contains(selection) ? files[selection] : (files.first ?? FileDescriptor(id: "empty", name: "파일", source: .data(Data())))
    }
    private var effectiveKind: ViewerFileKind { resolvedKind ?? current.kind }
    private var isImageGallery: Bool { !files.isEmpty && files.allSatisfy { $0.kind == .image } }
    private var usesDarkChrome: Bool { isImageGallery || effectiveKind == .image || effectiveKind == .video }

    var body: some View {
        ZStack {
            if isImageGallery {
                ImageGalleryViewer(
                    items: files.map { ImageGalleryItem(id: $0.id, descriptor: $0, localURL: $0.id == current.id ? localURL : $0.source.localURLIfReady) },
                    selection: $selection, zoomPercent: $zoomPercent, refreshRequest: galleryRefresh,
                    onResolved: { id, url in
                        guard current.id == id else { return }
                        localURL = url; loading = false; loadError = nil; updatePinnedKey(for: current)
                    }
                )
            } else if loading && localURL == nil { downloadProgressView }
            else if let loadError, localURL == nil { errorView(message: loadError) }
            else if let localURL { renderedContent(url: localURL) }
            else { ProgressView("준비하는 중").frame(maxWidth: .infinity, maxHeight: .infinity) }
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
        .safeAreaInset(edge: .top, spacing: 0) { if isModal { macModalHeaderBar } }
        #endif
        .toolbar { viewerToolbar }
        .quickLookPreview($quickLookURL)
        .fileExporter(
            isPresented: $showFileExporter, document: exportDocument,
            contentType: UTType(filenameExtension: current.fileExtension) ?? .data, defaultFilename: current.name
        ) { result in
            switch result {
            case .success: showBanner("파일을 저장했어요.")
            case .failure(let err):
                if (err as NSError).code != NSUserCancelledError { showBanner("저장하지 못했어요: \(err.localizedDescription)") }
            }
        }
        .modifier(ViewerTopSubtitleInset(text: usesDarkChrome ? "" : subtitleText))
        .overlay(alignment: .bottom) {
            if let statusBanner {
                Text(statusBanner).font(.caption.weight(.semibold))
                    .padding(.horizontal, 14).padding(.vertical, 8).glassEffect(.regular, in: .capsule)
                    .padding(.bottom, 22).transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.snappy, value: statusBanner)
        .onChange(of: selection) { _, _ in startLoad(forceRefresh: false) }
        .onAppear {
            if let u = localURL, FileManager.default.fileExists(atPath: u.path) { updatePinnedKey(for: current) }
            else { startLoad(forceRefresh: false) }
        }
        .onDisappear { downloadTask?.cancel(); releasePinnedKey() }
        #if os(macOS)
        .onKeyPress(.leftArrow) {
            guard isImageGallery && selection > 0 else { return .ignored }
            withAnimation(.snappy) { selection -= 1 }; return .handled
        }
        .onKeyPress(.rightArrow) {
            guard isImageGallery && selection < files.count - 1 else { return .ignored }
            withAnimation(.snappy) { selection += 1 }; return .handled
        }
        #endif
    }

    @ViewBuilder
    private func renderedContent(url: URL) -> some View {
        switch effectiveKind {
        case .image:
            ImageGalleryViewer(
                items: [ImageGalleryItem(id: current.id, descriptor: current, localURL: url)],
                selection: .constant(0), zoomPercent: $zoomPercent, refreshRequest: galleryRefresh,
                onResolved: { _, resolved in localURL = resolved }
            )
        case .pdf: PDFViewerView(url: url, currentPage: $pdfPage, pageCount: $pdfPageCount)
        case .video, .audio: MediaViewerView(url: url, descriptor: current, kind: effectiveKind)
        case .markdown, .csv, .html, .code, .text:
            TextContentViewer(
                url: url,
                descriptor: FileDescriptor(id: current.id, name: current.name, contentType: current.contentType, size: current.size, source: .local(url), kindOverride: effectiveKind),
                preloadedText: preloadedText, initialLine: initialLine
            )
        case .archive: ArchiveViewerView(url: url, descriptor: current, openQuickLook: { quickLookURL = url })
        case .presentation, .document, .spreadsheet, .other: QuickLookViewer(url: url, descriptor: current)
        }
    }

    private var downloadProgressView: some View {
        VStack(spacing: 16) {
            ZStack {
                RoundedRectangle(cornerRadius: 16, style: .continuous).fill(ViewerTheme.tint(for: effectiveKind).opacity(0.14)).frame(width: 68, height: 68)
                Image(systemName: effectiveKind.symbol).font(.system(size: 30, weight: .semibold)).foregroundStyle(ViewerTheme.tint(for: effectiveKind))
            }
            Text(current.name).font(.headline).lineLimit(2).multilineTextAlignment(.center).padding(.horizontal, 24)
            let bytes = progress.map(Self.formatProgressBytes) ?? ""
            if let frac = progress?.fraction {
                ProgressView(value: frac).frame(maxWidth: 260)
                Text("\(Int((frac * 100).rounded()))% · \(bytes)").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            } else {
                ProgressView()
                Text(bytes.isEmpty ? "파일을 불러오는 중…" : "불러오는 중 · \(bytes)").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            }
            Button("취소", role: .cancel) {
                downloadTask?.cancel(); loading = false
                if isModal { dismiss() } else { loadError = "다운로드를 취소했어요." }
            }
            .buttonStyle(.glass)
        }
        .padding(24).frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func errorView(message: String) -> some View {
        ContentUnavailableView {
            Label("파일을 열지 못했어요", systemImage: "exclamationmark.triangle")
        } description: { Text(message) } actions: {
            Button("다시 시도") { startLoad(forceRefresh: true) }.buttonStyle(.glassProminent)
            if isModal { Button("닫기") { dismiss() }.buttonStyle(.glass) }
        }
    }

    @ToolbarContentBuilder
    private var viewerToolbar: some ToolbarContent {
        #if os(iOS)
        if isModal { ToolbarItem(placement: .cancellationAction) { Button("닫기", systemImage: "xmark") { dismiss() } } }
        if isImageGallery && files.count > 1 {
            ToolbarItem(placement: .principal) {
                HStack(spacing: 6) {
                    Text("\(selection + 1) / \(files.count)").font(.subheadline.weight(.semibold)).foregroundStyle(.white).monospacedDigit()
                    if zoomPercent != 100 { Pill(text: "\(zoomPercent)%", tint: .white) }
                }
                .padding(.horizontal, 10).padding(.vertical, 4).background(.ultraThinMaterial.opacity(0.6), in: .capsule)
            }
        }
        if let localURL {
            ToolbarItem(placement: .primaryAction) { ShareLink(item: localURL) { Label("공유", systemImage: "square.and.arrow.up") } }
            ToolbarItem(placement: .primaryAction) { moreMenu(localURL: localURL) }
        }
        #else
        if !isModal, let localURL {
            ToolbarItem(placement: .primaryAction) { ShareLink(item: localURL) { Label("공유", systemImage: "square.and.arrow.up") } }
            ToolbarItem(placement: .primaryAction) { moreMenu(localURL: localURL) }
        }
        #endif
    }

    @ViewBuilder
    private func moreMenu(localURL: URL) -> some View {
        Menu {
            if isImageGallery || effectiveKind == .image {
                Button("이미지 복사", systemImage: "photo.on.rectangle") { copyImage(from: localURL) }
            }
            #if os(macOS)
            Button("Finder에 저장…", systemImage: "square.and.arrow.down") { saveWithMacPanel(url: localURL) }
            Button("Finder에서 보기", systemImage: "folder") { NSWorkspace.shared.activateFileViewerSelecting([localURL]) }
            Button("다른 앱으로 열기", systemImage: "arrow.up.forward.app") { NSWorkspace.shared.open(localURL) }
            #else
            Button("파일 앱에 저장", systemImage: "folder.badge.plus") { exportDocument = ExportedFileDocument(url: localURL); showFileExporter = true }
            Button("다른 앱으로 열기", systemImage: "arrow.up.forward.app") { DocumentOpenHelper.openInOtherApp(url: localURL) }
            #endif
            Divider()
            Button("Quick Look으로 열기", systemImage: "eye") { quickLookURL = localURL }
            if let copyablePath {
                Button("경로 복사", systemImage: "doc.on.doc") { Clipboard.copy(copyablePath); showBanner("경로를 복사했어요.") }
            }
            if current.source.isServerBacked {
                Button("서버에서 다시 받기", systemImage: "arrow.clockwise") { startLoad(forceRefresh: true) }
            }
        } label: { Label("더보기", systemImage: "ellipsis.circle") }
    }

    private func copyImage(from url: URL) {
        Task.detached(priority: .userInitiated) {
            let img = PlatformImage(contentsOfFile: url.path)
            await MainActor.run {
                if let img { Clipboard.copyImage(img); showBanner("이미지를 복사했어요.") }
                else { showBanner("이미지를 복사하지 못했어요.") }
            }
        }
    }

    #if os(macOS)
    private var macModalHeaderBar: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(current.name).font(.headline).lineLimit(1).truncationMode(.middle)
                    if !subtitleText.isEmpty { Text(subtitleText).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
                }
                Spacer(minLength: 12)
                if let localURL {
                    ShareLink(item: localURL) { Label("공유", systemImage: "square.and.arrow.up") }
                        .buttonStyle(.bordered).controlSize(.small).fixedSize()
                    moreMenu(localURL: localURL).menuStyle(.borderedButton).controlSize(.small).fixedSize()
                }
                Button("닫기") { dismiss() }.keyboardShortcut(.cancelAction).buttonStyle(.bordered).controlSize(.small).fixedSize()
            }
            .padding(.horizontal, 16).padding(.vertical, 10).background(.bar)
            Divider()
        }
    }
    #endif

    private var subtitleText: String {
        var parts = [FileTypeDetector.formatBadge(for: current.name, kind: effectiveKind)]
        if let size = actualFileSize, size > 0 { parts.append(ByteCountFormatter.string(fromByteCount: size, countStyle: .file)) }
        #if os(macOS)
        if effectiveKind == .pdf && pdfPageCount > 0 { parts.append("\(pdfPage) / \(pdfPageCount)페이지") }
        else if isImageGallery && files.count > 1 { parts.append("\(selection + 1) / \(files.count)") }
        #else
        if isImageGallery && files.count > 1 { parts.append("\(selection + 1) / \(files.count)") }
        #endif
        if (isImageGallery || effectiveKind == .image) && zoomPercent != 100 { parts.append("\(zoomPercent)%") }
        return parts.joined(separator: " · ")
    }

    private var actualFileSize: Int64? {
        if let localURL, let s = try? localURL.resourceValues(forKeys: [.fileSizeKey]).fileSize { return Int64(s) }
        return current.size
    }

    static func formatProgressBytes(_ p: FileDownloadProgress) -> String {
        let recv = ByteCountFormatter.string(fromByteCount: p.receivedBytes, countStyle: .file)
        if let exp = p.expectedBytes, exp > 0 { return "\(recv) / \(ByteCountFormatter.string(fromByteCount: exp, countStyle: .file))" }
        return recv
    }

    private func startLoad(forceRefresh: Bool) {
        downloadTask?.cancel(); loadGeneration += 1
        let gen = loadGeneration
        releasePinnedKey()
        localURL = nil; resolvedKind = nil; progress = nil; loadError = nil; pdfPage = 0; pdfPageCount = 0
        let target = current, client = store.client

        if case .local(let u) = target.source, FileManager.default.fileExists(atPath: u.path) {
            let root = FileCache.shared.rootURL.standardizedFileURL.path
            if u.standardizedFileURL.path.hasPrefix(root.hasSuffix("/") ? root : root + "/") { updatePinnedKey(for: target) }
            if needsLocalSniff(target) {
                loading = true
                downloadTask = Task {
                    let kind = await Task.detached(priority: .userInitiated) {
                        FileTypeDetector.detectFromLocalFile(url: u, fileName: target.name, contentType: target.contentType)
                    }.value
                    guard !Task.isCancelled, loadGeneration == gen else { return }
                    resolvedKind = kind; localURL = u; loading = false
                }
            } else { resolvedKind = target.kind; localURL = u; loading = false }
            return
        }

        if isImageGallery {
            loading = false
            if forceRefresh {
                galleryRefresh = GalleryRefreshRequest(itemID: target.id, nonce: (galleryRefresh?.nonce ?? 0) + 1)
            } else {
                downloadTask = Task {
                    let key = FileCache.scopedKey(for: target, client: client)
                    if let hit = await FileCache.shared.cachedURL(forKey: key, fileName: target.name), !Task.isCancelled, loadGeneration == gen {
                        localURL = hit; updatePinnedKey(for: target)
                    }
                }
            }
            return
        }

        loading = true
        downloadTask = Task {
            do {
                let u = try await FileCache.shared.resolve(target, client: client, forceRefresh: forceRefresh) { p in
                    Task { @MainActor in if loadGeneration == gen { progress = p } }
                }
                guard !Task.isCancelled, loadGeneration == gen else { return }
                let detected: ViewerFileKind = needsLocalSniff(target)
                    ? await Task.detached(priority: .userInitiated) { FileTypeDetector.detectFromLocalFile(url: u, fileName: target.name, contentType: target.contentType) }.value
                    : target.kind
                guard !Task.isCancelled, loadGeneration == gen else { return }
                resolvedKind = detected; localURL = u; loading = false; updatePinnedKey(for: target)
            } catch is CancellationError { if loadGeneration == gen { loading = false } }
            catch { guard loadGeneration == gen else { return }; loading = false; loadError = error.localizedDescription }
        }
    }

    private func needsLocalSniff(_ d: FileDescriptor) -> Bool { d.kind == .other || (d.fileExtension == "ts" && d.contentType == nil) }

    private func updatePinnedKey(for d: FileDescriptor) {
        let nextKey = FileCache.scopedKey(for: d, client: store.client)
        guard nextKey != pinnedCacheKey else { return }
        let prev = pinnedCacheKey; pinnedCacheKey = nextKey
        enqueueRepin(old: prev, new: nextKey)
    }

    private func releasePinnedKey() {
        guard let prev = pinnedCacheKey else { return }
        pinnedCacheKey = nil; enqueueRepin(old: prev, new: nil)
    }

    private func enqueueRepin(old: String?, new: String?) {
        let prev = pinTask
        pinTask = Task { await prev?.value; await FileCache.shared.repin(old: old, new: new) }
    }

    private func showBanner(_ text: String) {
        statusBanner = text
        Task { try? await Task.sleep(for: .seconds(2.4)); if statusBanner == text { statusBanner = nil } }
    }

    #if os(macOS)
    private func saveWithMacPanel(url: URL) {
        let panel = NSSavePanel(); panel.nameFieldStringValue = current.name; panel.canCreateDirectories = true
        guard panel.runModal() == .OK, let dest = panel.url else { return }
        if Self.isSameFile(url, dest) { showBanner("이미 같은 위치에 저장돼 있어요."); return }
        let reader: FileHandle
        do { reader = try FileHandle(forReadingFrom: url) } catch { showBanner("저장하지 못했어요: \(error.localizedDescription)"); return }
        Task.detached(priority: .userInitiated) {
            let errMsg = Self.streamCopy(reader: reader, to: dest)
            await MainActor.run { showBanner(errMsg ?? "Finder에 저장했어요.") }
        }
    }

    private nonisolated static func streamCopy(reader: FileHandle, to dest: URL) -> String? {
        defer { try? reader.close() }
        guard let stream = OutputStream(url: dest, append: false) else { return "저장하지 못했어요: 대상 파일을 열 수 없어요." }
        stream.open(); defer { stream.close() }
        do {
            if stream.streamStatus == .error || stream.streamError != nil {
                throw stream.streamError ?? NSError(domain: NSPOSIXErrorDomain, code: Int(EACCES), userInfo: [NSLocalizedDescriptionKey: "대상 파일을 열 수 없어요."])
            }
            while let chunk = try reader.read(upToCount: 256 * 1024), !chunk.isEmpty {
                try chunk.withUnsafeBytes { raw in
                    guard let base = raw.bindMemory(to: UInt8.self).baseAddress else { return }
                    var offset = 0
                    while offset < chunk.count {
                        let written = stream.write(base.advanced(by: offset), maxLength: chunk.count - offset)
                        if written <= 0 {
                            throw stream.streamError ?? NSError(domain: NSPOSIXErrorDomain, code: Int(EIO), userInfo: [NSLocalizedDescriptionKey: "파일을 쓰는 중 오류가 발생했어요."])
                        }
                        offset += written
                    }
                }
            }
            return nil
        } catch { return "저장하지 못했어요: \(error.localizedDescription)" }
    }

    private static func isSameFile(_ src: URL, _ dst: URL) -> Bool {
        if src.resolvingSymlinksInPath().standardizedFileURL == dst.resolvingSymlinksInPath().standardizedFileURL { return true }
        guard FileManager.default.fileExists(atPath: dst.path),
              let s = (try? src.resourceValues(forKeys: [.fileResourceIdentifierKey]))?.fileResourceIdentifier as? NSObject,
              let d = (try? dst.resourceValues(forKeys: [.fileResourceIdentifierKey]))?.fileResourceIdentifier as? NSObject else { return false }
        return s.isEqual(d)
    }
    #endif
}

private extension FileSource {
    var localURLIfReady: URL? { if case .local(let u) = self { return u }; return nil }
    var isServerBacked: Bool { switch self { case .remote, .macFile: true; case .local, .data: false } }
}

private struct ViewerTopSubtitleInset: ViewModifier {
    var text: String
    func body(content: Content) -> some View {
        #if os(iOS)
        content.safeAreaInset(edge: .top) {
            if !text.isEmpty {
                Text(text).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    .padding(.horizontal, 14).padding(.vertical, 5).frame(maxWidth: .infinity, alignment: .leading).background(.bar)
            }
        }
        #else
        content
        #endif
    }
}

private struct ExportedFileDocument: FileDocument {
    static var readableContentTypes: [UTType] { [.item, .data] }
    static var writableContentTypes: [UTType] { [.item, .data] }
    var url: URL
    init(url: URL) { self.url = url }
    init(configuration: ReadConfiguration) throws { throw CocoaError(.fileReadUnsupportedScheme) }
    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper { try FileWrapper(url: url, options: []) }
}

#if os(iOS)
@MainActor
private final class DocumentOpenHelper: NSObject, UIDocumentInteractionControllerDelegate {
    private static var activeHelper: DocumentOpenHelper?
    private var controller: UIDocumentInteractionController?

    static func openInOtherApp(url: URL) {
        guard let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first(where: { $0.activationState == .foregroundActive }),
              let root = scene.windows.first(where: \.isKeyWindow)?.rootViewController else { return }
        var top = root; while let p = top.presentedViewController { top = p }
        let helper = DocumentOpenHelper(), controller = UIDocumentInteractionController(url: url)
        controller.delegate = helper; helper.controller = controller; activeHelper = helper
        let rect = CGRect(x: top.view.bounds.midX, y: 60, width: 1, height: 1)
        if !controller.presentOpenInMenu(from: rect, in: top.view, animated: true) {
            controller.presentOptionsMenu(from: rect, in: top.view, animated: true)
        }
    }

    func documentInteractionControllerDidDismissOpenInMenu(_ controller: UIDocumentInteractionController) { Self.activeHelper = nil }
    func documentInteractionControllerDidDismissOptionsMenu(_ controller: UIDocumentInteractionController) { Self.activeHelper = nil }
}
#endif

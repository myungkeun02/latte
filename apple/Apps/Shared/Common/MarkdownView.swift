import SwiftUI
import StudioCore
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Environment action allowing views like `DevSessionView` to intercept local dev / hub preview links
/// tapped inside `MarkdownView` and route them into the built-in `DevBrowserPreviewView`.
struct OpenDevPreviewURLAction: Sendable {
    private let handler: @MainActor @Sendable (URL) -> Bool
    init(_ handler: @escaping @MainActor @Sendable (URL) -> Bool = { _ in false }) { self.handler = handler }
    @MainActor func callAsFunction(_ url: URL) -> Bool { handler(url) }
}

extension EnvironmentValues {
    @Entry var openDevPreviewURL: OpenDevPreviewURLAction? = nil
}

/// Block-level markdown renderer with hoisted regexes, continuous drag-select rich text segments,
/// aligned `Grid` tables, syntax-highlighted code blocks, `:line` workspace file jumps, and inline image gallery previews.
struct MarkdownView: View {
    @Environment(\.openFile) private var openFile
    @Environment(\.openDevPreviewURL) private var openDevPreviewURL
    @Environment(AppStore.self) private var store: AppStore?
    var text: String
    var compact = false
    var baseDirectory: String? = nil
    var streaming = false
    var textColor: Color? = nil
    var continuousSelection = true

    typealias InlineImageRef = MarkdownImageReference

    enum Block: Hashable {
        case heading(Int, String), paragraph(String), bullet([String]), numbered([String])
        case quote(String), code(String, String), rule, table([[String]]), images([InlineImageRef])
    }

    private static let lineSuffixRegex = try? NSRegularExpression(pattern: #":(\d+)(?::\d+)?$"#)

    var body: some View {
        let parsedBlocks = streaming
            ? MarkdownSelectionNormalizer.parseBlocks(text)
            : Self.cachedRichBlocks(text)
        let allImages = parsedBlocks.flatMap { if case .images(let refs) = $0 { return refs }; return [] }
        Group {
            if continuousSelection && !streaming {
                let segments = MarkdownSelectionNormalizer.segmentForContinuousSelection(blocks: parsedBlocks)
                VStack(alignment: .leading, spacing: compact ? 6 : 10) {
                    ForEach(Array(segments.enumerated()), id: \.offset) { _, segment in
                        segmentView(for: segment, allImages: allImages)
                    }
                }
            } else {
                let blocks = parsedBlocks.map(Self.toLegacyBlock)
                VStack(alignment: .leading, spacing: compact ? 6 : 10) {
                    ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in view(for: block, allImages: allImages) }
                }
                .textSelection(.enabled)
            }
        }
        .environment(\.openURL, OpenURLAction { handleLink($0) })
    }

    @ViewBuilder
    private func segmentView(for segment: MarkdownRenderSegment, allImages: [InlineImageRef]) -> some View {
        switch segment {
        case .richText(let proseBlocks):
            let richContent = Self.cachedRichContent(proseBlocks)
            SelectableRichTextView(
                content: richContent,
                compact: compact,
                textColor: textColor,
                onOpenLink: { url in
                    if resolveLink(url) == .systemAction {
                        #if os(macOS)
                        NSWorkspace.shared.open(url)
                        #else
                        UIApplication.shared.open(url)
                        #endif
                    }
                }
            )
        case .code(let lang, let code):
            CodeBlock(language: lang, code: code)
        case .rule:
            Divider()
        case .table(let rows):
            view(for: .table(rows), allImages: allImages)
        case .images(let refs):
            MarkdownImageGalleryStrip(refs: refs, allRefs: allImages.isEmpty ? refs : allImages, baseDirectory: baseDirectory)
        }
    }

    @ViewBuilder
    func view(for block: Block, allImages: [InlineImageRef]) -> some View {
        switch block {
        case .heading(let level, let s):
            Text(Self.inline(s, cache: !streaming))
                .font(level == 1 ? .title2.bold() : level == 2 ? .title3.bold() : .headline)
                .padding(.top, compact ? 2 : 6)
        case .paragraph(let s):
            Text(Self.inline(s, cache: !streaming)).fixedSize(horizontal: false, vertical: true)
        case .bullet(let items):
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("•").foregroundStyle(.secondary)
                        Text(Self.inline(item, cache: !streaming)).fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        case .numbered(let items):
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(items.enumerated()), id: \.offset) { i, item in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("\(i + 1).").monospacedDigit().foregroundStyle(.secondary)
                        Text(Self.inline(item, cache: !streaming)).fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        case .quote(let s):
            HStack(spacing: 10) {
                RoundedRectangle(cornerRadius: 2).fill(.tint.opacity(0.6)).frame(width: 3)
                Text(Self.inline(s, cache: !streaming)).foregroundStyle(.secondary)
            }
        case .code(let lang, let code):
            CodeBlock(language: lang, code: code)
        case .rule:
            Divider()
        case .table(let rows):
            let colCount = rows.map(\.count).max() ?? 0
            ScrollView(.horizontal, showsIndicators: false) {
                Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 6) {
                    ForEach(Array(rows.enumerated()), id: \.offset) { rowIdx, cells in
                        GridRow {
                            ForEach(0..<colCount, id: \.self) { colIdx in
                                Text(Self.inline(colIdx < cells.count ? cells[colIdx] : "", cache: !streaming))
                                    .font(rowIdx == 0 ? .caption.weight(.semibold) : .caption)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        if rowIdx == 0 && rows.count > 1 { Divider().gridCellUnsizedAxes(.horizontal) }
                    }
                }
                .padding(10)
            }
            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(.quaternary.opacity(0.45)))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5))
        case .images(let refs):
            MarkdownImageGalleryStrip(refs: refs, allRefs: allImages.isEmpty ? refs : allImages, baseDirectory: baseDirectory)
        }
    }

    // MARK: - Link & path resolution

    private enum LinkDisposition { case handled, systemAction, discarded }

    @MainActor
    private func resolveLink(_ url: URL) -> LinkDisposition {
        if let openDevPreviewURL, openDevPreviewURL(url) {
            return .handled
        }
        guard url.scheme == nil || url.isFileURL else { return .systemAction }
        guard (url.host ?? "").isEmpty || url.host == "localhost" else { return .discarded }
        let rawPath = url.path(percentEncoded: false)
        let targetLine = Self.extractLineNumber(from: rawPath)
        guard let resolvedPath = Self.resolveWorkspacePath(rawPath, baseDirectory: baseDirectory) else {
            _ = MarkdownLinkOpener.open(url)
            return .handled
        }
        #if os(macOS)
        var isDir: ObjCBool = false
        if FileManager.default.fileExists(atPath: resolvedPath, isDirectory: &isDir) {
            if isDir.boolValue { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: resolvedPath)]); return .handled }
            openFile(.single(.localFile(url: URL(fileURLWithPath: resolvedPath).standardizedFileURL), line: targetLine))
            return .handled
        }
        #endif
        if store?.client != nil, let descriptor = Self.remoteReadDescriptor(forPath: resolvedPath) {
            openFile(.single(descriptor, line: targetLine))
            return .handled
        }
        _ = MarkdownLinkOpener.open(url)
        return .handled
    }

    @MainActor
    private func handleLink(_ url: URL) -> OpenURLAction.Result {
        switch resolveLink(url) {
        case .handled: .handled
        case .systemAction: .systemAction
        case .discarded: .discarded
        }
    }

    static func extractLineNumber(from raw: String) -> Int? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let regex = lineSuffixRegex else { return nil }
        let ns = trimmed as NSString
        guard let match = regex.firstMatch(in: trimmed, range: NSRange(location: 0, length: ns.length)),
              !FileManager.default.fileExists(atPath: trimmed),
              let line = Int(ns.substring(with: match.range(at: 1))), line > 0 else { return nil }
        return line
    }

    static func resolveWorkspacePath(_ raw: String, baseDirectory: String?) -> String? {
        var path = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !path.isEmpty else { return nil }
        if path.hasPrefix("file://"), let u = URL(string: path) { path = u.path(percentEncoded: false) }
        if let regex = lineSuffixRegex {
            let ns = path as NSString
            if let match = regex.firstMatch(in: path, range: NSRange(location: 0, length: ns.length)), !FileManager.default.fileExists(atPath: path) {
                path = ns.substring(to: match.range.location)
            }
        }
        if path.hasPrefix("~/") {
            #if os(macOS)
            path = MarkdownLinkOpener.realHome + path.dropFirst(1)
            #else
            return path
            #endif
        } else if !path.hasPrefix("/") {
            guard let base = baseDirectory, !base.isEmpty else { return nil }
            path = (base.hasSuffix("/") ? String(base.dropLast()) : base) + "/" + (path.hasPrefix("./") ? String(path.dropFirst(2)) : path)
        }
        return URL(fileURLWithPath: path).standardizedFileURL.path
    }

    static func remoteReadDescriptor(forPath path: String) -> FileDescriptor? {
        guard !path.isEmpty else { return nil }
        var allowed = CharacterSet.urlQueryAllowed; allowed.remove(charactersIn: "&=+#")
        guard let encoded = path.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
        let name = (path as NSString).lastPathComponent
        return FileDescriptor(id: "files-read:\(path)", name: name.isEmpty ? "파일" : name, source: .remote(ref: "files/read?path=\(encoded)"))
    }

    static func descriptorForImage(_ ref: InlineImageRef, baseDirectory: String?) -> FileDescriptor? {
        let raw = ref.rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else { return nil }
        let lower = raw.lowercased()
        if lower.hasPrefix("http://") || lower.hasPrefix("https://") || raw.hasPrefix("files/") || raw.hasPrefix("dev/attach/") || raw.hasPrefix("/m/v1/app/") {
            let base = (raw as NSString).lastPathComponent
            return FileDescriptor(id: "md-img:\(raw)", name: base.isEmpty ? (ref.alt.isEmpty ? "image.png" : ref.alt) : base, source: .remote(ref: raw), kindOverride: .image)
        }
        guard let resolved = resolveWorkspacePath(raw, baseDirectory: baseDirectory) else { return nil }
        #if os(macOS)
        if FileManager.default.fileExists(atPath: resolved) { return .localFile(url: URL(fileURLWithPath: resolved).standardizedFileURL) }
        #endif
        if var desc = remoteReadDescriptor(forPath: resolved) { desc.kindOverride = .image; return desc }
        return nil
    }

    static func extractImageRefs(from text: String) -> [InlineImageRef] {
        MarkdownSelectionNormalizer.extractImageRefs(from: text)
    }

    @MainActor static var inlineCache: [String: AttributedString] = [:]
    @MainActor static var blockCache: [String: [Block]] = [:]
    @MainActor static var richBlockCache: [String: [MarkdownTextBlock]] = [:]
    @MainActor static var richContentCache: [[MarkdownTextBlock]: SelectableRichTextContent] = [:]

    @MainActor static func inline(_ s: String, cache: Bool = true) -> AttributedString {
        if cache, let hit = inlineCache[s] { return hit }
        let v = MarkdownSelectionNormalizer.parseInlineAttributed(s)
        if cache { if inlineCache.count > 4000 { inlineCache.removeAll() }; inlineCache[s] = v }
        return v
    }

    @MainActor static func cachedRichBlocks(_ text: String) -> [MarkdownTextBlock] {
        if let hit = richBlockCache[text] { return hit }
        let v = MarkdownSelectionNormalizer.parseBlocks(text)
        if richBlockCache.count > 2000 { richBlockCache.removeAll() }
        richBlockCache[text] = v
        return v
    }

    @MainActor static func cachedRichContent(_ blocks: [MarkdownTextBlock]) -> SelectableRichTextContent {
        if let hit = richContentCache[blocks] { return hit }
        let v = MarkdownSelectionNormalizer.buildSelectableRichText(from: blocks)
        if richContentCache.count > 2000 { richContentCache.removeAll() }
        richContentCache[blocks] = v
        return v
    }

    @MainActor static func cachedParse(_ text: String) -> [Block] {
        if let hit = blockCache[text] { return hit }
        let v = parse(stripTerminalCodes(text))
        if blockCache.count > 2000 { blockCache.removeAll() }
        blockCache[text] = v
        return v
    }

    static func stripTerminalCodes(_ s: String) -> String {
        MarkdownSelectionNormalizer.stripTerminalCodes(s)
    }

    static func parse(_ text: String) -> [Block] {
        MarkdownSelectionNormalizer.parseBlocks(text).map(toLegacyBlock)
    }

    private static func toLegacyBlock(_ block: MarkdownTextBlock) -> Block {
        switch block {
        case .heading(let level, let text): .heading(level, text)
        case .paragraph(let text): .paragraph(text)
        case .bullet(let items): .bullet(items)
        case .numbered(let items): .numbered(items)
        case .quote(let text): .quote(text)
        case .code(let lang, let code): .code(lang, code)
        case .rule: .rule
        case .table(let rows): .table(rows)
        case .images(let refs): .images(refs)
        }
    }
}

struct MarkdownImageGalleryStrip: View {
    @Environment(\.openFile) private var openFile
    var refs: [MarkdownView.InlineImageRef]
    var allRefs: [MarkdownView.InlineImageRef]
    var baseDirectory: String? = nil

    var body: some View {
        let gallery = allRefs.compactMap { MarkdownView.descriptorForImage($0, baseDirectory: baseDirectory) }
        let items = refs.compactMap { r in MarkdownView.descriptorForImage(r, baseDirectory: baseDirectory).map { (r, $0) } }
        if !items.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 10) {
                    ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                        MarkdownInlineImageCard(ref: item.0, descriptor: item.1) {
                            Haptics.tap()
                            if let idx = gallery.firstIndex(where: { $0.id == item.1.id }) { openFile(.gallery(gallery, startAt: idx)) }
                            else { openFile(.single(item.1)) }
                        }
                    }
                }
                .padding(.vertical, 2)
            }
        }
    }
}

private struct MarkdownInlineImageCard: View {
    @Environment(AppStore.self) private var store: AppStore?
    var ref: MarkdownView.InlineImageRef, descriptor: FileDescriptor, onTap: () -> Void
    @State private var image: PlatformImage?
    @State private var failed = false
    @State private var reloadNonce = 0
    @State private var hovering = false

    private static let cardWidth: CGFloat = 220, cardHeight: CGFloat = 148, cornerRadius: CGFloat = 12

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Self.cornerRadius, style: .continuous)
        let caption = ref.alt.isEmpty ? descriptor.name : ref.alt
        Group {
            if failed {
                Button { Haptics.tap(); failed = false; image = nil; reloadNonce += 1 } label: {
                    VStack(spacing: 6) {
                        Image(systemName: "photo.badge.exclamationmark").font(.title3).foregroundStyle(.secondary)
                        Text("이미지를 불러오지 못했어요").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                        if !caption.isEmpty { Text(caption).font(.caption2).foregroundStyle(.tertiary).lineLimit(1).truncationMode(.middle) }
                        Label("다시 시도", systemImage: "arrow.clockwise").font(.caption2.weight(.semibold)).foregroundStyle(.tint)
                    }
                    .padding(12).frame(width: Self.cardWidth, height: Self.cardHeight)
                    .background(Color.primary.opacity(0.04), in: shape).overlay(shape.strokeBorder(Color.primary.opacity(0.10), lineWidth: 1))
                    .contentShape(shape)
                }
                .buttonStyle(.plain).help("클릭해서 이미지 다시 불러오기")
            } else {
                Button(action: onTap) {
                    VStack(alignment: .leading, spacing: 5) {
                        ZStack(alignment: .bottomTrailing) {
                            Group {
                                if let image { Image(platformImage: image).resizable().aspectRatio(contentMode: .fill) }
                                else { Rectangle().fill(Color.primary.opacity(0.05)).overlay(ProgressView().controlSize(.small)) }
                            }
                            .frame(width: Self.cardWidth, height: Self.cardHeight).clipped().clipShape(shape)
                            .overlay(shape.strokeBorder(hovering ? Color.accentColor.opacity(0.45) : Color.primary.opacity(0.10), lineWidth: hovering ? 1.5 : 1))
                            if image != nil {
                                Image(systemName: "arrow.up.left.and.arrow.down.right")
                                    .font(.system(size: 10, weight: .semibold)).foregroundStyle(.white).padding(6)
                                    .background(Circle().fill(.black.opacity(hovering ? 0.72 : 0.45)))
                                    .scaleEffect(hovering ? 1.08 : 1.0).padding(7)
                            }
                        }
                        if !caption.isEmpty {
                            Text(caption).font(.caption2).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                                .frame(maxWidth: Self.cardWidth, alignment: .leading)
                        }
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                #if os(macOS)
                .onHover { hovering = $0 }.animation(.snappy(duration: 0.16), value: hovering)
                #endif
                .desktopHoverLift(cornerRadius: Self.cornerRadius)
                .help("클릭해서 이미지 뷰어로 크게 보기")
                .accessibilityLabel(caption.isEmpty ? "이미지 미리보기" : caption)
                .accessibilityHint("눌러서 이미지 크게 보기")
            }
        }
        .task(id: "\(descriptor.id)#\(reloadNonce)") { await loadThumbnail() }
    }

    @MainActor
    private func loadThumbnail() async {
        switch descriptor.source {
        case .local(let url):
            if let hit = ImageLoader.shared.cached(url.path) { image = hit; return }
            let loaded = await Task.detached(priority: .userInitiated) { FileManager.default.fileExists(atPath: url.path) ? PlatformImage(contentsOfFile: url.path) : nil }.value
            if let loaded { ImageLoader.shared.store(loaded, forKey: url.path); image = loaded } else { failed = true }
        case .remote(let ref):
            if let hit = ImageLoader.shared.cached(ref, client: store?.client) { image = hit; return }
            if let loaded = await ImageLoader.shared.load(ref, client: store?.client) { image = loaded } else { failed = true }
        case .data(let data):
            let loaded = await Task.detached(priority: .userInitiated) { PlatformImage(data: data) }.value
            if let loaded { image = loaded } else { failed = true }
        case .macFile(let path):
            if let remote = MarkdownView.remoteReadDescriptor(forPath: path), case .remote(let ref) = remote.source,
               let loaded = await ImageLoader.shared.load(ref, client: store?.client) { image = loaded } else { failed = true }
        }
    }
}

struct CodeBlock: View {
    var language: String, code: String
    @State private var copied = false
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(language.isEmpty ? "코드" : language).font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                Spacer()
                Button {
                    Clipboard.copy(code); copied = true
                    Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
                } label: { Image(systemName: copied ? "checkmark" : "doc.on.doc").font(.caption) }
                    .buttonStyle(.borderless).accessibilityLabel("코드 복사").help("코드 복사")
            }
            .padding(.horizontal, 12).padding(.top, 8)
            ScrollView(.horizontal, showsIndicators: false) {
                Text(SyntaxHighlighter.highlightBlock(code, language: language))
                    .font(.system(.callout, design: .monospaced)).textSelection(.enabled).padding(12)
            }
        }
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.primary.opacity(0.05)))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(.quaternary, lineWidth: 0.5))
    }
}

/// Opens bare workspace paths and `file://` links with security-scoped folder bookmarking on macOS.
enum MarkdownLinkOpener {
    @MainActor static func open(_ url: URL) -> OpenURLAction.Result {
        guard url.scheme == nil || url.isFileURL else { return .systemAction }
        guard (url.host ?? "").isEmpty || url.host == "localhost" else { return .discarded }
        #if os(macOS)
        var path = url.path(percentEncoded: false)
        if path.hasPrefix("~/") { path = realHome + path.dropFirst(1) }
        if let r = path.range(of: #":\d+(:\d+)?$"#, options: .regularExpression), !FileManager.default.fileExists(atPath: path) { path.removeSubrange(r) }
        guard path.hasPrefix("/") else { return .discarded }
        let file = URL(fileURLWithPath: path).standardizedFileURL
        if !openWithAccess(file) { askForFolder(then: file) }
        return .handled
        #else
        return .discarded
        #endif
    }

    #if os(macOS)
    static var realHome: String {
        if let pw = getpwuid(getuid()), let dir = pw.pointee.pw_dir { return String(cString: dir) }
        return NSHomeDirectory()
    }
    private static let bookmarksKey = "markdownLinkFolderBookmarks"
    private static func key(_ u: URL) -> String { u.standardizedFileURL.resolvingSymlinksInPath().path.lowercased() }
    private static func contains(_ folder: URL, _ file: URL) -> Bool {
        let root = key(folder), f = key(file)
        return f == root || f.hasPrefix(root.hasSuffix("/") ? root : root + "/")
    }

    @MainActor private static func openWithAccess(_ file: URL) -> Bool {
        var stored = UserDefaults.standard.array(forKey: bookmarksKey) as? [Data] ?? []
        defer { UserDefaults.standard.set(stored, forKey: bookmarksKey) }
        for (i, data) in stored.enumerated().reversed() {
            var stale = false
            guard let folder = try? URL(resolvingBookmarkData: data, options: .withSecurityScope, bookmarkDataIsStale: &stale) else {
                stored.remove(at: i); continue
            }
            guard contains(folder, file), folder.startAccessingSecurityScopedResource() else { continue }
            defer { folder.stopAccessingSecurityScopedResource() }
            if stale, let fresh = bookmark(folder) { stored[i] = fresh }
            launch(file, within: folder); return true
        }
        return false
    }

    private static func bookmark(_ folder: URL) -> Data? {
        (try? folder.bookmarkData(options: .withSecurityScope, includingResourceValuesForKeys: nil, relativeTo: nil))
            ?? (try? folder.bookmarkData(options: [.withSecurityScope, .securityScopeAllowOnlyReadAccess], includingResourceValuesForKeys: nil, relativeTo: nil))
    }

    @MainActor private static func askForFolder(then file: URL) {
        let home = URL(fileURLWithPath: realHome), underHome = contains(home, file)
        let panel = NSOpenPanel()
        panel.message = underHome
            ? "macOS 보안 때문에 라떼가 파일을 바로 열 수 없어요. 이 폴더(홈 폴더)를 한 번 허용하면, 그 안의 파일 링크는 다음부터 바로 열려요."
            : "macOS 보안 때문에 라떼가 파일을 바로 열 수 없어요. 이 파일이 든 폴더를 한 번 허용하면, 그 안의 파일 링크는 다음부터 바로 열려요."
        panel.prompt = "허용하고 열기"; panel.canChooseDirectories = true; panel.canChooseFiles = false
        panel.allowsMultipleSelection = false; panel.directoryURL = underHome ? home : file.deletingLastPathComponent()
        guard panel.runModal() == .OK, let folder = panel.url else { return }
        guard contains(folder, file) else { NSWorkspace.shared.activateFileViewerSelecting([file]); return }
        if let data = bookmark(folder) {
            var stored = UserDefaults.standard.array(forKey: bookmarksKey) as? [Data] ?? []
            stored.removeAll { d in var s = false; return (try? URL(resolvingBookmarkData: d, options: .withSecurityScope, bookmarkDataIsStale: &s)).map { key($0) == key(folder) } ?? true }
            stored.append(data); UserDefaults.standard.set(stored, forKey: bookmarksKey)
        }
        launch(file, within: folder)
    }

    @MainActor private static func launch(_ file: URL, within folder: URL) {
        let target = file.standardizedFileURL.resolvingSymlinksInPath()
        let runnable: Set<String> = [
            "app", "command", "sh", "zsh", "bash", "tool", "pkg", "mpkg", "terminal", "workflow", "scpt", "scptd",
            "applescript", "jar", "action", "fileloc", "inetloc", "webloc", "dmg", "mobileconfig", "definition",
        ]
        let v = try? target.resourceValues(forKeys: [.isApplicationKey, .isAliasFileKey, .isExecutableKey, .isDirectoryKey])
        let safe = v != nil && contains(folder, target)
            && !runnable.contains(file.pathExtension.lowercased()) && !runnable.contains(target.pathExtension.lowercased())
            && v?.isApplication != true && v?.isAliasFile != true && !(v?.isDirectory != true && v?.isExecutable == true)
        if !safe || !NSWorkspace.shared.open(target) { NSWorkspace.shared.activateFileViewerSelecting([target]) }
    }
    #endif
}

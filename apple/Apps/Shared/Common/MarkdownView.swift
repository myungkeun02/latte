import SwiftUI
import StudioCore
#if os(macOS)
import AppKit
#endif

/// Small block-level markdown renderer: headings, lists, quotes, fenced code, tables, rules, and inline image previews.
/// Clicking workspace file links opens them in the built-in `FileViewer`; tapping inline images opens `ImageGalleryViewer`.
struct MarkdownView: View {
    @Environment(\.openFile) private var openFile
    @Environment(AppStore.self) private var store: AppStore?
    var text: String
    var compact = false
    /// Optional workspace / repository root used to resolve relative image & file paths.
    var baseDirectory: String? = nil
    /// When true (actively streaming turn), bypasses global `blockCache` / `inlineCache` to prevent O(N²) cache churn.
    var streaming = false

    struct InlineImageRef: Hashable {
        var alt: String
        var rawPath: String
    }

    enum Block: Hashable {
        case heading(Int, String)
        case paragraph(String)
        case bullet([String])
        case numbered([String])
        case quote(String)
        case code(String, String)
        case rule
        case table([String])
        case images([InlineImageRef])
    }

    var body: some View {
        let blocks = streaming ? Self.parse(Self.stripTerminalCodes(text)) : Self.cachedParse(text)
        let allImages = blocks.flatMap { block -> [InlineImageRef] in
            if case .images(let refs) = block { return refs }
            return []
        }
        VStack(alignment: .leading, spacing: compact ? 6 : 10) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                view(for: block, allImages: allImages)
            }
        }
        .textSelection(.enabled)
        .environment(\.openURL, OpenURLAction { handleLink($0) })
    }

    @ViewBuilder
    func view(for block: Block, allImages: [InlineImageRef]) -> some View {
        switch block {
        case .heading(let level, let s):
            Text(Self.inline(s, cache: !streaming)).font(level == 1 ? .title2.bold() : level == 2 ? .title3.bold() : .headline)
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
            ScrollView(.horizontal, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(Array(rows.enumerated()), id: \.offset) { i, row in
                        Text(row).font(.system(.caption, design: .monospaced)).fontWeight(i == 0 ? .semibold : .regular)
                    }
                }
                .padding(10)
            }
            .background(RoundedRectangle(cornerRadius: 10).fill(.quaternary.opacity(0.5)))
        case .images(let refs):
            MarkdownImageGalleryStrip(
                refs: refs,
                allRefs: allImages.isEmpty ? refs : allImages,
                baseDirectory: baseDirectory
            )
        }
    }

    // MARK: - Link handling → Built-in FileViewer

    @MainActor
    private func handleLink(_ url: URL) -> OpenURLAction.Result {
        guard url.scheme == nil || url.isFileURL else { return .systemAction }
        guard (url.host ?? "").isEmpty || url.host == "localhost" else { return .discarded }

        guard let resolvedPath = Self.resolveWorkspacePath(url.path(percentEncoded: false), baseDirectory: baseDirectory) else {
            return MarkdownLinkOpener.open(url)
        }

        #if os(macOS)
        var isDir: ObjCBool = false
        if FileManager.default.fileExists(atPath: resolvedPath, isDirectory: &isDir) {
            if isDir.boolValue {
                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: resolvedPath)])
                return .handled
            }
            let fileURL = URL(fileURLWithPath: resolvedPath).standardizedFileURL
            openFile(.single(.localFile(url: fileURL)))
            return .handled
        }
        #endif

        // Remote daemon fallback (iOS or remote Mac host): open via `/m/v1/app/files/read?path=...` inside FileViewer.
        if store?.client != nil, let descriptor = Self.remoteReadDescriptor(forPath: resolvedPath) {
            openFile(.single(descriptor))
            return .handled
        }

        return MarkdownLinkOpener.open(url)
    }

    /// Resolves `~/`, absolute paths, or relative workspace paths (stripping trailing `:line(:col)`).
    static func resolveWorkspacePath(_ raw: String, baseDirectory: String?) -> String? {
        var path = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !path.isEmpty else { return nil }
        if path.hasPrefix("file://"), let u = URL(string: path) {
            path = u.path(percentEncoded: false)
        }
        if let r = path.range(of: #":\d+(:\d+)?$"#, options: .regularExpression) {
            let candidate = String(path[..<r.lowerBound])
            if !FileManager.default.fileExists(atPath: path) {
                path = candidate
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
            let trimmedBase = base.hasSuffix("/") ? String(base.dropLast()) : base
            let cleanRel = path.hasPrefix("./") ? String(path.dropFirst(2)) : path
            path = trimmedBase + "/" + cleanRel
        }
        return URL(fileURLWithPath: path).standardizedFileURL.path
    }

    /// Builds a `FileDescriptor` backed by the daemon's `GET /m/v1/app/files/read?path=...` endpoint.
    static func remoteReadDescriptor(forPath path: String) -> FileDescriptor? {
        guard !path.isEmpty else { return nil }
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "&=+#")
        guard let encoded = path.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
        let name = (path as NSString).lastPathComponent
        return FileDescriptor(
            id: "files-read:\(path)",
            name: name.isEmpty ? "파일" : name,
            source: .remote(ref: "files/read?path=\(encoded)")
        )
    }

    /// Resolves any image reference (HTTP/HTTPS, server-relative, or local workspace file) into a `FileDescriptor`.
    static func descriptorForImage(_ ref: InlineImageRef, baseDirectory: String?) -> FileDescriptor? {
        let raw = ref.rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else { return nil }
        let lower = raw.lowercased()
        if lower.hasPrefix("http://") || lower.hasPrefix("https://")
            || raw.hasPrefix("files/") || raw.hasPrefix("dev/attach/") || raw.hasPrefix("/m/v1/app/") {
            let base = (raw as NSString).lastPathComponent
            return FileDescriptor(
                id: "md-img:\(raw)",
                name: base.isEmpty ? (ref.alt.isEmpty ? "image.png" : ref.alt) : base,
                source: .remote(ref: raw),
                kindOverride: .image
            )
        }
        guard let resolved = resolveWorkspacePath(raw, baseDirectory: baseDirectory) else { return nil }
        #if os(macOS)
        if FileManager.default.fileExists(atPath: resolved) {
            return .localFile(url: URL(fileURLWithPath: resolved).standardizedFileURL)
        }
        #endif
        if var desc = remoteReadDescriptor(forPath: resolved) {
            desc.kindOverride = .image
            return desc
        }
        return nil
    }

    /// Extracts distinct image paths/URLs from free-form text (used by both Markdown parsing and tool outputs).
    static func extractImageRefs(from text: String) -> [InlineImageRef] {
        var out: [InlineImageRef] = []
        var seen = Set<String>()

        func append(_ alt: String, _ rawPath: String) {
            let cleaned = rawPath
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .trimmingCharacters(in: CharacterSet(charactersIn: "<>\"'`(),;"))
            guard !cleaned.isEmpty, isLikelyImagePath(cleaned), seen.insert(cleaned).inserted else { return }
            out.append(InlineImageRef(alt: alt.trimmingCharacters(in: .whitespacesAndNewlines), rawPath: cleaned))
        }

        // 1. Markdown image syntax: ![alt](target)
        let mdPattern = #"!\[([^\]]*)\]\(([^)\s]+(?:\s+"[^"]*")?)\)"#
        if let regex = try? NSRegularExpression(pattern: mdPattern) {
            let ns = text as NSString
            for m in regex.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
                let alt = ns.substring(with: m.range(at: 1))
                let rawTarget = ns.substring(with: m.range(at: 2))
                // Strip optional markdown title: `path "title"`
                let pathOnly = rawTarget.split(separator: " ", maxSplits: 1).first.map(String.init) ?? rawTarget
                append(alt, pathOnly)
            }
        }

        // 2. Backticked or bare generated image paths (e.g. `/Users/.../shot.png`, `~/out.webp`, `assets/hero.jpg`)
        let pathPattern = #"(?:file://|~/|/|(?:\./)?[A-Za-z0-9._-]+/)[A-Za-z0-9._/@+\-%~]+\.(?:png|jpe?g|webp|gif)\b"#
        if let regex = try? NSRegularExpression(pattern: pathPattern, options: [.caseInsensitive]) {
            let ns = text as NSString
            for m in regex.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
                let candidate = ns.substring(with: m.range)
                // Skip URLs matched mid-path (e.g., `/foo/bar.png` inside `https://example.com/foo/bar.png`)
                if m.range.location >= 2 {
                    let prev = ns.substring(with: NSRange(location: max(0, m.range.location - 8), length: min(8, m.range.location)))
                    if prev.contains("://") && !candidate.hasPrefix("file://") { continue }
                }
                append("", candidate)
            }
        }

        return out
    }

    private static let supportedImageExts: Set<String> = ["png", "jpg", "jpeg", "webp", "gif"]

    private static func isLikelyImagePath(_ path: String) -> Bool {
        let stripped = path.split(separator: "?").first.map(String.init) ?? path
        let ext = (stripped as NSString).pathExtension.lowercased()
        if supportedImageExts.contains(ext) { return true }
        let lower = path.lowercased()
        return lower.hasPrefix("files/") || lower.hasPrefix("dev/attach/")
    }

    @MainActor static var inlineCache: [String: AttributedString] = [:]
    @MainActor static var blockCache: [String: [Block]] = [:]

    @MainActor static func inline(_ s: String, cache: Bool = true) -> AttributedString {
        if cache, let hit = inlineCache[s] { return hit }
        let v = (try? AttributedString(markdown: s, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(s)
        if cache {
            if inlineCache.count > 4000 { inlineCache.removeAll() }
            inlineCache[s] = v
        }
        return v
    }

    /// Parsing is cached: chat rows re-render often while the text never changes.
    @MainActor static func cachedParse(_ text: String) -> [Block] {
        if let hit = blockCache[text] { return hit }
        let v = parse(stripTerminalCodes(text))
        if blockCache.count > 2000 { blockCache.removeAll() }
        blockCache[text] = v
        return v
    }

    /// Terminal colour codes that leak from CLI errors ("\u{1B}[31m…[0m", or "[31m" once ESC was dropped).
    static func stripTerminalCodes(_ s: String) -> String {
        guard s.contains("[") else { return s }
        return s.replacingOccurrences(of: "\u{1B}?\\[[0-9;]{1,6}m", with: "", options: .regularExpression)
    }

    static func parse(_ text: String) -> [Block] {
        var blocks: [Block] = []
        var para: [String] = []
        var bullets: [String] = []
        var numbers: [String] = []
        var table: [String] = []
        var pendingImages: [InlineImageRef] = []
        var inCode = false, codeLang = "", code: [String] = []

        func flushImages() {
            if !pendingImages.isEmpty {
                blocks.append(.images(pendingImages))
                pendingImages = []
            }
        }

        func flush() {
            if !para.isEmpty {
                let joined = para.joined(separator: "\n")
                blocks.append(.paragraph(joined))
                pendingImages.append(contentsOf: extractImageRefs(from: joined))
                para = []
            }
            if !bullets.isEmpty {
                blocks.append(.bullet(bullets))
                for item in bullets { pendingImages.append(contentsOf: extractImageRefs(from: item)) }
                bullets = []
            }
            if !numbers.isEmpty {
                blocks.append(.numbered(numbers))
                for item in numbers { pendingImages.append(contentsOf: extractImageRefs(from: item)) }
                numbers = []
            }
            if !table.isEmpty { blocks.append(.table(table)); table = [] }
            flushImages()
        }

        let standaloneImgRegex = try? NSRegularExpression(pattern: #"^!\[([^\]]*)\]\(([^)\s]+(?:\s+"[^"]*")?)\)$"#)

        for raw in text.components(separatedBy: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.hasPrefix("```") {
                if inCode { blocks.append(.code(codeLang, code.joined(separator: "\n"))); code = []; inCode = false }
                else { flush(); inCode = true; codeLang = String(line.dropFirst(3)) }
                continue
            }
            if inCode { code.append(raw); continue }
            if line.isEmpty { flush(); continue }

            // Standalone markdown image line: render directly as an image block without raw `![alt](...)` text noise.
            if let regex = standaloneImgRegex,
               let match = regex.firstMatch(in: line, range: NSRange(location: 0, length: (line as NSString).length)) {
                let ns = line as NSString
                let alt = ns.substring(with: match.range(at: 1))
                let rawTarget = ns.substring(with: match.range(at: 2))
                let pathOnly = rawTarget.split(separator: " ", maxSplits: 1).first.map(String.init) ?? rawTarget
                flush()
                pendingImages.append(InlineImageRef(alt: alt, rawPath: pathOnly))
                flushImages()
                continue
            }

            if line.hasPrefix("#") {
                flush()
                let level = line.prefix { $0 == "#" }.count
                blocks.append(.heading(min(level, 3), line.drop { $0 == "#" }.trimmingCharacters(in: .whitespaces)))
            } else if line == "---" || line == "***" {
                flush(); blocks.append(.rule)
            } else if line.hasPrefix("- ") || line.hasPrefix("* ") || line.hasPrefix("• ") {
                if !para.isEmpty || !numbers.isEmpty || !table.isEmpty { flush() }
                bullets.append(String(line.dropFirst(2)))
            } else if let dot = line.firstIndex(of: "."), line[..<dot].allSatisfy(\.isNumber), !line[..<dot].isEmpty, line[line.index(after: dot)...].hasPrefix(" ") {
                if !para.isEmpty || !bullets.isEmpty || !table.isEmpty { flush() }
                numbers.append(String(line[line.index(dot, offsetBy: 2)...]))
            } else if line.hasPrefix(">") {
                flush(); blocks.append(.quote(line.dropFirst().trimmingCharacters(in: .whitespaces)))
            } else if line.hasPrefix("|") {
                if !para.isEmpty || !bullets.isEmpty || !numbers.isEmpty { flush() }
                if line.replacingOccurrences(of: "|", with: "").allSatisfy({ "-: ".contains($0) }) { continue }
                table.append(line.split(separator: "|").map { $0.trimmingCharacters(in: .whitespaces) }.joined(separator: "  │  "))
            } else {
                if !bullets.isEmpty || !numbers.isEmpty || !table.isEmpty { flush() }
                para.append(line)
            }
        }
        if inCode { blocks.append(.code(codeLang, code.joined(separator: "\n"))) }
        flush()
        return blocks
    }
}

// MARK: - Inline Generated Image Thumbnails

/// Horizontal strip of crisp inline image previews embedded inside markdown or tool outputs.
/// Tapping any thumbnail opens the full built-in `ImageGalleryViewer` / `FileViewer`.
struct MarkdownImageGalleryStrip: View {
    @Environment(\.openFile) private var openFile
    var refs: [MarkdownView.InlineImageRef]
    var allRefs: [MarkdownView.InlineImageRef]
    var baseDirectory: String? = nil

    var body: some View {
        let resolvedGallery: [(ref: MarkdownView.InlineImageRef, descriptor: FileDescriptor)] = allRefs.compactMap { r in
            guard let d = MarkdownView.descriptorForImage(r, baseDirectory: baseDirectory) else { return nil }
            return (r, d)
        }
        let galleryDescriptors = resolvedGallery.map(\.descriptor)
        let localItems: [(ref: MarkdownView.InlineImageRef, descriptor: FileDescriptor)] = refs.compactMap { r in
            guard let d = MarkdownView.descriptorForImage(r, baseDirectory: baseDirectory) else { return nil }
            return (r, d)
        }

        if !localItems.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 10) {
                    ForEach(Array(localItems.enumerated()), id: \.offset) { _, item in
                        MarkdownInlineImageCard(ref: item.ref, descriptor: item.descriptor) {
                            Haptics.tap()
                            if let idx = galleryDescriptors.firstIndex(where: { $0.id == item.descriptor.id }) {
                                openFile(.gallery(galleryDescriptors, startAt: idx))
                            } else {
                                openFile(.single(item.descriptor))
                            }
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
    var ref: MarkdownView.InlineImageRef
    var descriptor: FileDescriptor
    var onTap: () -> Void
    @State private var image: PlatformImage?
    @State private var failed = false
    @State private var reloadNonce = 0
    @State private var hovering = false

    private static let cardWidth: CGFloat = 220
    private static let cardHeight: CGFloat = 148
    private static let cornerRadius: CGFloat = 12

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Self.cornerRadius, style: .continuous)
        let caption = ref.alt.isEmpty ? descriptor.name : ref.alt
        Group {
            if failed {
                Button {
                    Haptics.tap()
                    failed = false
                    image = nil
                    reloadNonce += 1
                } label: {
                    VStack(spacing: 6) {
                        Image(systemName: "photo.badge.exclamationmark")
                            .font(.title3)
                            .foregroundStyle(.secondary)
                        Text("이미지를 불러오지 못했어요")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                        if !caption.isEmpty {
                            Text(caption)
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        Label("다시 시도", systemImage: "arrow.clockwise")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.tint)
                    }
                    .padding(12)
                    .frame(width: Self.cardWidth, height: Self.cardHeight)
                    .background(Color.primary.opacity(0.04), in: shape)
                    .overlay(shape.strokeBorder(Color.primary.opacity(0.10), lineWidth: 1))
                    .contentShape(shape)
                }
                .buttonStyle(.plain)
                .help("클릭해서 이미지 다시 불러오기")
            } else {
                Button(action: onTap) {
                    VStack(alignment: .leading, spacing: 5) {
                        ZStack(alignment: .bottomTrailing) {
                            Group {
                                if let image {
                                    Image(platformImage: image)
                                        .resizable()
                                        .aspectRatio(contentMode: .fill)
                                } else {
                                    Rectangle()
                                        .fill(Color.primary.opacity(0.05))
                                        .overlay(ProgressView().controlSize(.small))
                                }
                            }
                            .frame(width: Self.cardWidth, height: Self.cardHeight)
                            .clipped()
                            .clipShape(shape)
                            .overlay(
                                shape.strokeBorder(
                                    hovering ? Color.accentColor.opacity(0.45) : Color.primary.opacity(0.10),
                                    lineWidth: hovering ? 1.5 : 1
                                )
                            )

                            if image != nil {
                                Image(systemName: "arrow.up.left.and.arrow.down.right")
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(.white)
                                    .padding(6)
                                    .background(Circle().fill(.black.opacity(hovering ? 0.72 : 0.45)))
                                    .scaleEffect(hovering ? 1.08 : 1.0)
                                    .padding(7)
                            }
                        }
                        if !caption.isEmpty {
                            Text(caption)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                                .frame(maxWidth: Self.cardWidth, alignment: .leading)
                        }
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                #if os(macOS)
                .onHover { hovering = $0 }
                .animation(.snappy(duration: 0.16), value: hovering)
                #endif
                .desktopHoverLift(cornerRadius: Self.cornerRadius)
                .help("클릭해서 이미지 뷰어로 크게 보기")
                .accessibilityLabel(caption.isEmpty ? "이미지 미리보기" : caption)
                .accessibilityHint("눌러서 이미지 크게 보기")
            }
        }
        .task(id: "\(descriptor.id)#\(reloadNonce)") {
            await loadThumbnail()
        }
    }

    @MainActor
    private func loadThumbnail() async {
        switch descriptor.source {
        case .local(let url):
            if let hit = ImageLoader.shared.cached(url.path) {
                image = hit
                return
            }
            let loaded = await Task.detached(priority: .userInitiated) { () -> PlatformImage? in
                guard FileManager.default.fileExists(atPath: url.path) else { return nil }
                return PlatformImage(contentsOfFile: url.path)
            }.value
            if let loaded {
                image = loaded
            } else {
                failed = true
            }
        case .remote(let remoteRef):
            if let hit = ImageLoader.shared.cached(remoteRef) {
                image = hit
                return
            }
            if let loaded = await ImageLoader.shared.load(remoteRef, client: store?.client) {
                image = loaded
            } else {
                failed = true
            }
        case .data(let data):
            if let loaded = PlatformImage(data: data) { image = loaded } else { failed = true }
        case .macFile(let path):
            if let remote = MarkdownView.remoteReadDescriptor(forPath: path),
               case .remote(let remoteRef) = remote.source,
               let loaded = await ImageLoader.shared.load(remoteRef, client: store?.client) {
                image = loaded
            } else {
                failed = true
            }
        }
    }
}

struct CodeBlock: View {
    var language: String
    var code: String
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(language.isEmpty ? "코드" : language).font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                Spacer()
                Button {
                    Clipboard.copy(code); copied = true
                    Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
                } label: {
                    Image(systemName: copied ? "checkmark" : "doc.on.doc").font(.caption)
                }
                .buttonStyle(.borderless)
            }
            .padding(.horizontal, 12).padding(.top, 8)
            ScrollView(.horizontal, showsIndicators: false) {
                Text(code).font(.system(.callout, design: .monospaced)).textSelection(.enabled)
                    .padding(12)
            }
        }
        .background(RoundedRectangle(cornerRadius: 12).fill(Color.primary.opacity(0.05)))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(.quaternary, lineWidth: 0.5))
    }
}

/// Agents write file links as bare paths (`[발표 자료](/Users/…/a.pptx)`, `src/a.swift:42`). Handed to the system as-is,
/// a scheme-less URL fails ("해당 응용 프로그램을 열 수 없습니다 -50", owner 2026-12-15), so open such a path as a file.
/// The Mac app is sandboxed: it may open only what the user handed it, so the first link in a folder asks once for
/// that folder (or the home folder) and keeps a security-scoped bookmark; later links inside it open straight away.
enum MarkdownLinkOpener {
    @MainActor static func open(_ url: URL) -> OpenURLAction.Result {
        guard url.scheme == nil || url.isFileURL else { return .systemAction }
        // only this Mac: `//host/x` or `file://other/x` must not turn into a local path
        guard (url.host ?? "").isEmpty || url.host == "localhost" else { return .discarded }
        #if os(macOS)
        // `path` drops a #fragment / ?query and decodes %XX the same way for both forms
        var path = url.path(percentEncoded: false)
        if path.hasPrefix("~/") { path = realHome + path.dropFirst(1) }
        if let r = path.range(of: #":\d+(:\d+)?$"#, options: .regularExpression), !FileManager.default.fileExists(atPath: path) {
            path.removeSubrange(r) // "file.swift:42" → the file
        }
        guard path.hasPrefix("/") else { return .discarded }
        let file = URL(fileURLWithPath: path).standardizedFileURL
        if !openWithAccess(file) { askForFolder(then: file) }
        return .handled
        #else
        return .discarded // a path on a Mac can't open on the phone
        #endif
    }

    #if os(macOS)
    /// The sandbox's home is the app container; links name the user's real home.
    static var realHome: String {
        if let pw = getpwuid(getuid()), let dir = pw.pointee.pw_dir { return String(cString: dir) }
        return NSHomeDirectory()
    }

    private static let bookmarksKey = "markdownLinkFolderBookmarks"

    /// Same-file test that survives symlinked folders and APFS's case-insensitive names.
    private static func key(_ u: URL) -> String { u.standardizedFileURL.resolvingSymlinksInPath().path.lowercased() }
    private static func contains(_ folder: URL, _ file: URL) -> Bool {
        let root = key(folder), f = key(file)
        return f == root || f.hasPrefix(root.hasSuffix("/") ? root : root + "/")
    }

    /// Opens `file` inside a granted folder. Returns false when no granted folder covers it.
    @MainActor private static func openWithAccess(_ file: URL) -> Bool {
        var stored = UserDefaults.standard.array(forKey: bookmarksKey) as? [Data] ?? []
        defer { UserDefaults.standard.set(stored, forKey: bookmarksKey) }
        for (i, data) in stored.enumerated().reversed() {
            var stale = false
            guard let folder = try? URL(resolvingBookmarkData: data, options: .withSecurityScope, bookmarkDataIsStale: &stale) else {
                stored.remove(at: i) // folder gone: drop it
                continue
            }
            guard contains(folder, file), folder.startAccessingSecurityScopedResource() else { continue }
            defer { folder.stopAccessingSecurityScopedResource() }
            if stale, let fresh = bookmark(folder) { stored[i] = fresh }
            launch(file, within: folder)
            return true
        }
        return false
    }

    private static func bookmark(_ folder: URL) -> Data? {
        (try? folder.bookmarkData(options: .withSecurityScope, includingResourceValuesForKeys: nil, relativeTo: nil))
            ?? (try? folder.bookmarkData(options: [.withSecurityScope, .securityScopeAllowOnlyReadAccess], includingResourceValuesForKeys: nil, relativeTo: nil))
    }

    /// Asks once for a folder that holds `file`, keeps it, then opens the file.
    @MainActor private static func askForFolder(then file: URL) {
        let home = URL(fileURLWithPath: realHome)
        let underHome = contains(home, file)
        // under the home folder one press covers every later link; elsewhere start at the file's own folder
        let start = underHome ? home : file.deletingLastPathComponent()
        let panel = NSOpenPanel()
        panel.message = underHome
            ? "macOS 보안 때문에 라떼가 파일을 바로 열 수 없어요. 이 폴더(홈 폴더)를 한 번 허용하면, 그 안의 파일 링크는 다음부터 바로 열려요."
            : "macOS 보안 때문에 라떼가 파일을 바로 열 수 없어요. 이 파일이 든 폴더를 한 번 허용하면, 그 안의 파일 링크는 다음부터 바로 열려요."
        panel.prompt = "허용하고 열기"
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.directoryURL = start
        guard panel.runModal() == .OK, let folder = panel.url else { return }
        guard contains(folder, file) else {
            // that folder doesn't hold the file: show where it is instead of asking again and again
            NSWorkspace.shared.activateFileViewerSelecting([file])
            return
        }
        if let data = bookmark(folder) {
            var stored = UserDefaults.standard.array(forKey: bookmarksKey) as? [Data] ?? []
            stored.removeAll { d in
                var stale = false
                return (try? URL(resolvingBookmarkData: d, options: .withSecurityScope, bookmarkDataIsStale: &stale)).map { key($0) == key(folder) } ?? true
            }
            stored.append(data)
            UserDefaults.standard.set(stored, forKey: bookmarksKey)
        }
        launch(file, within: folder) // the panel itself granted access for this run
    }

    /// A link never runs something: apps, scripts, installers, aliases and location files are only shown in Finder.
    /// Anything the app can't inspect, or that leads out of the granted folder, is also only shown.
    @MainActor private static func launch(_ file: URL, within folder: URL) {
        let target = file.standardizedFileURL.resolvingSymlinksInPath()
        let runnable: Set<String> = ["app", "command", "sh", "zsh", "bash", "tool", "pkg", "mpkg", "terminal", "workflow", "scpt", "scptd",
                                     "applescript", "jar", "action", "fileloc", "inetloc", "webloc", "dmg", "mobileconfig", "definition"]
        let v = try? target.resourceValues(forKeys: [.isApplicationKey, .isAliasFileKey, .isExecutableKey, .isDirectoryKey])
        let safe = v != nil && contains(folder, target)
            && !runnable.contains(file.pathExtension.lowercased()) && !runnable.contains(target.pathExtension.lowercased())
            && v?.isApplication != true && v?.isAliasFile != true
            && !(v?.isDirectory != true && v?.isExecutable == true)
        if !safe || !NSWorkspace.shared.open(target) {
            NSWorkspace.shared.activateFileViewerSelecting([target])
        }
    }
    #endif
}

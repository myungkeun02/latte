import SwiftUI

/// Small block-level markdown renderer: headings, lists, quotes, fenced code, tables, rules. Inline styles via AttributedString.
struct MarkdownView: View {
    var text: String
    var compact = false

    enum Block: Hashable {
        case heading(Int, String), paragraph(String), bullet([String]), numbered([String]), quote(String), code(String, String), rule, table([String])
    }

    var body: some View {
        VStack(alignment: .leading, spacing: compact ? 6 : 10) {
            ForEach(Array(Self.cachedParse(text).enumerated()), id: \.offset) { _, block in
                view(for: block)
            }
        }
        .textSelection(.enabled)
        .environment(\.openURL, OpenURLAction { MarkdownLinkOpener.open($0) })
    }

    @ViewBuilder
    func view(for block: Block) -> some View {
        switch block {
        case .heading(let level, let s):
            Text(Self.inline(s)).font(level == 1 ? .title2.bold() : level == 2 ? .title3.bold() : .headline)
                .padding(.top, compact ? 2 : 6)
        case .paragraph(let s):
            Text(Self.inline(s)).fixedSize(horizontal: false, vertical: true)
        case .bullet(let items):
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("•").foregroundStyle(.secondary)
                        Text(Self.inline(item)).fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        case .numbered(let items):
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(items.enumerated()), id: \.offset) { i, item in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("\(i + 1).").monospacedDigit().foregroundStyle(.secondary)
                        Text(Self.inline(item)).fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        case .quote(let s):
            HStack(spacing: 10) {
                RoundedRectangle(cornerRadius: 2).fill(.tint.opacity(0.6)).frame(width: 3)
                Text(Self.inline(s)).foregroundStyle(.secondary)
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
        }
    }

    @MainActor static var inlineCache: [String: AttributedString] = [:]
    @MainActor static var blockCache: [String: [Block]] = [:]

    @MainActor static func inline(_ s: String) -> AttributedString {
        if let hit = inlineCache[s] { return hit }
        let v = (try? AttributedString(markdown: s, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(s)
        if inlineCache.count > 4000 { inlineCache.removeAll() }
        inlineCache[s] = v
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
        var inCode = false, codeLang = "", code: [String] = []

        func flush() {
            if !para.isEmpty { blocks.append(.paragraph(para.joined(separator: "\n"))); para = [] }
            if !bullets.isEmpty { blocks.append(.bullet(bullets)); bullets = [] }
            if !numbers.isEmpty { blocks.append(.numbered(numbers)); numbers = [] }
            if !table.isEmpty { blocks.append(.table(table)); table = [] }
        }

        for raw in text.components(separatedBy: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.hasPrefix("```") {
                if inCode { blocks.append(.code(codeLang, code.joined(separator: "\n"))); code = []; inCode = false }
                else { flush(); inCode = true; codeLang = String(line.dropFirst(3)) }
                continue
            }
            if inCode { code.append(raw); continue }
            if line.isEmpty { flush(); continue }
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
            ? "macOS 보안 때문에 AX가 파일을 바로 열 수 없어요. 이 폴더(홈 폴더)를 한 번 허용하면, 그 안의 파일 링크는 다음부터 바로 열려요."
            : "macOS 보안 때문에 AX가 파일을 바로 열 수 없어요. 이 파일이 든 폴더를 한 번 허용하면, 그 안의 파일 링크는 다음부터 바로 열려요."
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

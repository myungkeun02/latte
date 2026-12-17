import StudioCore
import SwiftUI
import WebKit

/// Loads text safely from disk (capping preview size so huge logs never freeze the app) and
/// renders Markdown, CSV/TSV tables, HTML/SVG, or syntax-friendly Code/JSON/Logs.
struct TextContentViewer: View {
    var url: URL
    var descriptor: FileDescriptor
    var preloadedText: String? = nil

    @State private var rawText: String = ""
    @State private var truncated = false
    @State private var totalBytes: Int64 = 0
    @State private var loaded = false
    @State private var loadError: String?

    /// Cap in-app text preview to 3 MB; larger files remain exportable / openable in external apps.
    private static let maxPreviewBytes = 3 * 1_048_576

    var body: some View {
        Group {
            if let loadError {
                EmptyState(title: "텍스트를 읽지 못했어요", symbol: "doc.text.magnifyingglass", detail: loadError)
            } else if !loaded {
                ProgressView("불러오는 중").frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                VStack(spacing: 0) {
                    if truncated {
                        HStack(spacing: 8) {
                            Image(systemName: "scissors").foregroundStyle(.orange)
                            Text("파일이 커서(\(ByteCountFormatter.string(fromByteCount: totalBytes, countStyle: .file))) 앞부분 3MB만 보여 드려요. 전체는 내보내기나 다른 앱으로 열어 보세요.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(.bar)
                        Divider()
                    }
                    switch descriptor.kind {
                    case .markdown:
                        MarkdownDocumentViewer(text: rawText)
                    case .csv:
                        CSVDocumentViewer(text: rawText, isTSV: descriptor.fileExtension == "tsv")
                    case .html:
                        let isSVG = descriptor.fileExtension == "svg"
                            || descriptor.contentType?.lowercased().contains("image/svg") == true
                            || rawText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().hasPrefix("<svg")
                        HTMLDocumentViewer(source: rawText, isSVG: isSVG)
                    default:
                        CodeAndLogViewer(
                            text: rawText,
                            fileName: descriptor.name,
                            contentType: descriptor.contentType
                        )
                    }
                }
            }
        }
        .task(id: url) { await loadText() }
    }

    private func loadText() async {
        if let preloadedText {
            rawText = preloadedText
            truncated = false
            loaded = true
            loadError = nil
            return
        }
        let target = url
        let limit = Self.maxPreviewBytes
        let result: Result<(String, Bool, Int64), Error> = await Task.detached(priority: .userInitiated) {
            do {
                let handle = try FileHandle(forReadingFrom: target)
                defer { try? handle.close() }
                let size = Int64(try handle.seekToEnd())
                try handle.seek(toOffset: 0)
                let slice = try handle.read(upToCount: limit) ?? Data()
                let wasTruncated = size > Int64(limit)
                // Decode UTF-8 (trimming incomplete trailing multibyte scalar when truncated) or BOM-tagged UTF-16.
                let decoded = TextDecoder.decode(slice, wasTruncated: wasTruncated)
                    ?? String(decoding: slice, as: UTF8.self)
                return .success((decoded, wasTruncated, size))
            } catch {
                return .failure(error)
            }
        }.value

        switch result {
        case .success(let (text, wasTruncated, size)):
            rawText = text
            truncated = wasTruncated
            totalBytes = size
            loadError = nil
            loaded = true
        case .failure(let err):
            loadError = err.localizedDescription
            loaded = true
        }
    }
}

// MARK: - Markdown

private struct MarkdownDocumentViewer: View {
    var text: String
    @State private var showRaw = false

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Picker("보기 방식", selection: $showRaw) {
                    Text("렌더링").tag(false)
                    Text("원문").tag(true)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                #if os(macOS)
                .fixedSize()
                #else
                .frame(maxWidth: 190, alignment: .leading)
                #endif
                Spacer()
                Button { Clipboard.copy(text) } label: {
                    Label("복사", systemImage: "doc.on.doc").font(.caption)
                }
                .buttonStyle(.glass)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .background(.bar)
            Divider()

            if showRaw {
                CodeAndLogViewer(text: text, fileName: "document.md", contentType: "text/markdown")
            } else {
                ScrollView {
                    MarkdownView(text: text, compact: false)
                        .padding(20)
                        .frame(maxWidth: 780, alignment: .leading)
                        .frame(maxWidth: .infinity)
                }
            }
        }
    }
}

// MARK: - CSV / TSV

private struct CSVDocumentViewer: View {
    @Environment(\.horizontalSizeClass) private var sizeClass
    var text: String
    var isTSV: Bool
    @State private var asTable = true
    @State private var rows: [[String]] = []

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Picker("보기 방식", selection: $asTable) {
                    Text("표로 보기").tag(true)
                    Text("원문").tag(false)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                #if os(macOS)
                .fixedSize()
                #else
                .frame(maxWidth: 190, alignment: .leading)
                #endif
                Spacer(minLength: 4)
                if !rows.isEmpty {
                    let cols = rows.map(\.count).max() ?? 0
                    HStack(spacing: 6) {
                        Text("\(max(0, rows.count - 1))행 · \(cols)열")
                        #if os(iOS)
                        if asTable && cols > 3 && sizeClass == .compact {
                            Text("옆으로 밀어서 더 보기")
                        }
                        #endif
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
                    .lineLimit(1)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .background(.bar)
            Divider()

            if asTable && !rows.isEmpty {
                CSVTableGrid(rows: rows)
            } else {
                CodeAndLogViewer(text: text, fileName: isTSV ? "data.tsv" : "data.csv", contentType: "text/csv")
            }
        }
        .task(id: text) {
            let src = text
            let sep: Character? = isTSV ? "\t" : nil
            rows = await Task.detached(priority: .userInitiated) {
                CSVParser.parse(src, delimiter: sep, maxRows: 500, maxColumns: 50)
            }.value
        }
    }
}

private struct CSVTableGrid: View {
    @Environment(\.horizontalSizeClass) private var sizeClass
    var rows: [[String]]

    private var columns: Int { min(50, rows.map(\.count).max() ?? 0) }

    /// Detects columns whose non-header non-empty cells are numeric so they align right with thousands separators.
    private var numericColumns: Set<Int> {
        guard rows.count > 1 else { return [] }
        let dataRows = rows.dropFirst().prefix(150)
        var numeric = Set<Int>()
        for c in 0..<columns {
            var seen = 0
            var allNumeric = true
            for r in dataRows where c < r.count {
                let raw = r[c].trimmingCharacters(in: .whitespaces)
                if raw.isEmpty { continue }
                seen += 1
                if Self.parseNumericCell(raw) == nil {
                    allNumeric = false
                    break
                }
            }
            if seen > 0 && allNumeric { numeric.insert(c) }
        }
        return numeric
    }

    private func formattedCell(_ raw: String, rowIdx: Int, isNumericCol: Bool) -> String {
        guard rowIdx > 0, isNumericCol else { return raw }
        let trimmed = raw.trimmingCharacters(in: .whitespaces)
        guard let parsed = Self.parseNumericCell(trimmed) else { return raw }
        // Only insert grouping commas for plain unformatted integers/decimals >= 1000 (keep years/IDs/prefixes intact when prefixed).
        if parsed.hasPrefixOrSuffix || trimmed.contains(",") { return trimmed }
        if abs(parsed.value) >= 1000, let formatted = Self.numberFormatter.string(from: NSNumber(value: parsed.value)) {
            return formatted
        }
        return trimmed
    }

    private struct NumericCell {
        var value: Double
        var hasPrefixOrSuffix: Bool
    }

    private static let numberFormatter: NumberFormatter = {
        let f = NumberFormatter()
        f.numberStyle = .decimal
        f.maximumFractionDigits = 4
        return f
    }()

    private static func parseNumericCell(_ raw: String) -> NumericCell? {
        var s = raw
        var hasAffix = false
        for prefix in ["₩", "$", "€", "£", "¥"] where s.hasPrefix(prefix) {
            s = String(s.dropFirst())
            hasAffix = true
            break
        }
        for suffix in ["%", "원"] where s.hasSuffix(suffix) {
            s = String(s.dropLast())
            hasAffix = true
            break
        }
        let cleaned = s.replacingOccurrences(of: ",", with: "").trimmingCharacters(in: .whitespaces)
        guard !cleaned.isEmpty, let val = Double(cleaned), val.isFinite else { return nil }
        return NumericCell(value: val, hasPrefixOrSuffix: hasAffix)
    }

    private func computeWidths(numericCols: Set<Int>, compact: Bool) -> [CGFloat] {
        let minCol: CGFloat = compact ? 60 : 76
        let charW: CGFloat = compact ? 7.5 : 8.5
        return (0..<columns).map { c in
            let isNum = numericCols.contains(c)
            let longest = rows.prefix(150).enumerated().map { idx, r in
                guard c < r.count else { return 0 }
                return formattedCell(r[c], rowIdx: idx, isNumericCol: isNum).count
            }.max() ?? 0
            return min(240, max(minCol, CGFloat(longest) * charW + 22))
        }
    }

    var body: some View {
        let numericCols = numericColumns
        let colWidths = computeWidths(numericCols: numericCols, compact: sizeClass == .compact)
        let totalTableWidth = 48 + colWidths.reduce(0, +)

        GeometryReader { geo in
            let overflowsHorizontally = totalTableWidth > geo.size.width + 4
            ScrollView([.vertical, .horizontal]) {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(rows.enumerated()), id: \.offset) { rowIdx, row in
                        HStack(spacing: 0) {
                            Text(rowIdx == 0 ? "#" : "\(rowIdx)")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.tertiary)
                                .frame(width: 40, alignment: .trailing)
                                .padding(.trailing, 8)
                            ForEach(0..<columns, id: \.self) { colIdx in
                                let isNum = numericCols.contains(colIdx)
                                let rawCell = colIdx < row.count ? row[colIdx] : ""
                                let display = formattedCell(rawCell, rowIdx: rowIdx, isNumericCol: isNum)
                                Text(display)
                                    .font(rowIdx == 0 ? .caption.weight(.semibold) : (isNum ? .caption.monospacedDigit() : .caption))
                                    .lineLimit(3)
                                    .textSelection(.enabled)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 7)
                                    .frame(width: colWidths[colIdx], alignment: isNum ? .trailing : .leading)
                                    .overlay(alignment: .trailing) {
                                        Rectangle().fill(Color.primary.opacity(0.06)).frame(width: 1)
                                    }
                            }
                        }
                        .background(
                            rowIdx == 0
                                ? Color.accentColor.opacity(0.12)
                                : (rowIdx % 2 == 0 ? Color.primary.opacity(0.03) : .clear)
                        )
                        Divider().opacity(0.5)
                    }
                }
                .padding(.bottom, 16)
            }
            .scrollIndicators(.visible, axes: .horizontal)
            .overlay(alignment: .trailing) {
                if overflowsHorizontally {
                    LinearGradient(
                        colors: [.clear, Color.primary.opacity(0.08)],
                        startPoint: .leading,
                        endPoint: .trailing
                    )
                    .frame(width: 18)
                    .allowsHitTesting(false)
                }
            }
        }
    }
}

// MARK: - HTML / SVG

private struct HTMLDocumentViewer: View {
    var source: String
    var isSVG: Bool
    @State private var showSource = false
    @State private var sandboxFailed = false

    private var securityBadgeText: String {
        if sandboxFailed { return "보안 제한 · 원문" }
        #if os(iOS)
        return "보안 모드"
        #else
        return "스크립트·외부 차단"
        #endif
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Picker("보기 방식", selection: $showSource) {
                    Text(isSVG ? "미리보기" : "웹 보기").tag(false)
                    Text("소스").tag(true)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                #if os(macOS)
                .fixedSize()
                #else
                .frame(maxWidth: 185, alignment: .leading)
                #endif
                Spacer(minLength: 4)
                Label(securityBadgeText, systemImage: "lock.shield")
                    .font(.caption2)
                    .foregroundStyle(sandboxFailed ? .orange : .secondary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .background(.bar)
            Divider()

            if showSource || sandboxFailed {
                CodeAndLogViewer(text: source, fileName: isSVG ? "image.svg" : "page.html", contentType: "text/html")
            } else {
                SandboxedHTMLView(source: source, isSVG: isSVG) {
                    // Fail-closed: if content blocking rules cannot be installed, show source instead of an unprotected WebView.
                    sandboxFailed = true
                    showSource = true
                }
            }
        }
    }
}

/// Renders local HTML or SVG safely inside `WKWebView` with JavaScript disabled, compiled
/// `WKContentRuleList` rules (no `|` alternation, which WebKit's rule engine rejects) blocking all
/// external/local subresources, strict CSP injection, and external navigation blocked.
private enum SafeHTMLPolicy {
    private static let ruleId = "dev.axstudio.block-all-subresources.v1"

    static func makeConfig() -> WKWebViewConfiguration {
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .nonPersistent()
        cfg.defaultWebpagePreferences.allowsContentJavaScript = false
        return cfg
    }

    @MainActor
    static func applyRulesAndLoad(into web: WKWebView, source: String, isSVG: Bool, onFailClosed: @escaping () -> Void) {
        guard let store = WKContentRuleListStore.default() else {
            onFailClosed()
            return
        }
        store.compileContentRuleList(forIdentifier: ruleId, encodedContentRuleList: HTMLSandboxPolicy.blockSubresourcesRuleJSON) { list, error in
            Task { @MainActor in
                guard error == nil, let list else {
                    onFailClosed()
                    return
                }
                web.configuration.userContentController.removeAllContentRuleLists()
                web.configuration.userContentController.add(list)
                if isSVG {
                    web.load(
                        Data(source.utf8),
                        mimeType: "image/svg+xml",
                        characterEncodingName: "utf-8",
                        baseURL: URL(string: "about:blank")!
                    )
                } else {
                    web.loadHTMLString(HTMLSandboxPolicy.injectCSP(into: source), baseURL: nil)
                }
            }
        }
    }
}

#if os(iOS)
private struct SandboxedHTMLView: UIViewRepresentable {
    var source: String
    var isSVG: Bool
    var onFailClosed: () -> Void

    func makeUIView(context: Context) -> WKWebView {
        let web = WKWebView(frame: .zero, configuration: SafeHTMLPolicy.makeConfig())
        web.navigationDelegate = context.coordinator
        // Keep an opaque white paper canvas (like PDF/QuickLook) so HTML/SVG without explicit background remains legible in dark mode.
        web.isOpaque = true
        web.backgroundColor = .white
        web.scrollView.backgroundColor = .white
        SafeHTMLPolicy.applyRulesAndLoad(into: web, source: source, isSVG: isSVG, onFailClosed: onFailClosed)
        return web
    }

    func updateUIView(_ web: WKWebView, context: Context) {
        if context.coordinator.loadedSource != source {
            context.coordinator.loadedSource = source
            SafeHTMLPolicy.applyRulesAndLoad(into: web, source: source, isSVG: isSVG, onFailClosed: onFailClosed)
        }
    }

    func makeCoordinator() -> SafeHTMLNavDelegate { SafeHTMLNavDelegate(loadedSource: source) }
}
#else
private struct SandboxedHTMLView: NSViewRepresentable {
    var source: String
    var isSVG: Bool
    var onFailClosed: () -> Void

    func makeNSView(context: Context) -> WKWebView {
        let web = WKWebView(frame: .zero, configuration: SafeHTMLPolicy.makeConfig())
        web.navigationDelegate = context.coordinator
        SafeHTMLPolicy.applyRulesAndLoad(into: web, source: source, isSVG: isSVG, onFailClosed: onFailClosed)
        return web
    }

    func updateNSView(_ web: WKWebView, context: Context) {
        if context.coordinator.loadedSource != source {
            context.coordinator.loadedSource = source
            SafeHTMLPolicy.applyRulesAndLoad(into: web, source: source, isSVG: isSVG, onFailClosed: onFailClosed)
        }
    }

    func makeCoordinator() -> SafeHTMLNavDelegate { SafeHTMLNavDelegate(loadedSource: source) }
}
#endif

private final class SafeHTMLNavDelegate: NSObject, WKNavigationDelegate {
    var loadedSource: String?
    init(loadedSource: String?) { self.loadedSource = loadedSource }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
    ) {
        // Allow initial in-memory HTML/SVG load (`about:blank`); block external navigation from untrusted attachments.
        if let target = navigationAction.request.url, target.scheme == "about" {
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
        }
    }
}

// MARK: - Code / JSON / Plain Text / Logs

struct CodeAndLogViewer: View {
    var text: String
    var fileName: String
    var contentType: String?

    @State private var showLineNumbers = true
    @State private var wrapLines = true
    @State private var prettyJSON = true
    @State private var searchQuery = ""
    @State private var showSearch = false
    @State private var copied = false
    @State private var preparedText: String = ""
    @State private var preparedLines: [String] = []
    @State private var displayedLines: [(number: Int, text: String)] = []
    @State private var preparedVersion = 0

    private struct PrepareKey: Equatable {
        var text: String
        var shouldFormat: Bool
    }

    private struct FilterKey: Equatable {
        var version: Int
        var query: String
    }

    private var isJSON: Bool { FileTypeDetector.isJSON(fileName: fileName, contentType: contentType) }
    private var isLog: Bool {
        ["log", "err", "out"].contains((fileName as NSString).pathExtension.lowercased())
    }

    var body: some View {
        let totalCount = preparedLines.count
        let lines = displayedLines
        let digitWidth = CGFloat(max(3, String(max(1, totalCount)).count)) * 8.5 + 12
        let highlight = SyntaxHighlighter.isHighlightable(fileName: fileName, contentType: contentType)

        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Text("\(totalCount)줄")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
                if isJSON {
                    Toggle("JSON 정렬", isOn: $prettyJSON)
                        .toggleStyle(.button)
                        .controlSize(.small)
                }
                Spacer()
                Button { withAnimation(.snappy) { showSearch.toggle(); if !showSearch { searchQuery = "" } } } label: {
                    Image(systemName: showSearch ? "magnifyingglass.circle.fill" : "magnifyingglass")
                        .frame(minWidth: 32, minHeight: 32)
                        .contentShape(.rect)
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("내용 찾기")
                .help("내용 찾기")

                Button { showLineNumbers.toggle() } label: {
                    Image(systemName: showLineNumbers ? "list.number" : "text.alignleft")
                        .frame(minWidth: 32, minHeight: 32)
                        .contentShape(.rect)
                }
                .buttonStyle(.borderless)
                .accessibilityLabel(showLineNumbers ? "줄 번호 숨기기" : "줄 번호 보기")
                .help(showLineNumbers ? "줄 번호 숨기기" : "줄 번호 보기")

                Button { wrapLines.toggle() } label: {
                    Image(systemName: wrapLines ? "text.word.spacing" : "arrow.right.to.line")
                        .frame(minWidth: 32, minHeight: 32)
                        .contentShape(.rect)
                }
                .buttonStyle(.borderless)
                .accessibilityLabel(wrapLines ? "가로 스크롤로 보기" : "자동 줄바꿈")
                .help(wrapLines ? "가로 스크롤" : "자동 줄바꿈")

                Button {
                    Clipboard.copy(preparedText.isEmpty ? text : preparedText)
                    copied = true
                    Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
                } label: {
                    Label(copied ? "복사됨" : "복사", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .font(.caption)
                }
                .buttonStyle(.glass)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
            .background(.bar)

            if showSearch {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary).font(.caption)
                    TextField("파일 안에서 찾기", text: $searchQuery)
                        .textFieldStyle(.plain)
                        .font(.callout)
                    if !searchQuery.isEmpty {
                        Text("\(lines.count)건")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.secondary)
                        Button { searchQuery = "" } label: {
                            Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 6)
                .background(.background.secondary)
            }
            Divider()

            Group {
                if wrapLines {
                    ScrollView(.vertical) {
                        codeLines(lines: lines, digitWidth: digitWidth, highlight: highlight)
                    }
                } else {
                    ScrollView([.vertical, .horizontal]) {
                        codeLines(lines: lines, digitWidth: digitWidth, highlight: highlight)
                    }
                }
            }
        }
        .task(id: PrepareKey(text: text, shouldFormat: isJSON && prettyJSON)) {
            let src = text
            let shouldFormat = isJSON && prettyJSON
            let (formatted, splitLines) = await Task.detached(priority: .userInitiated) {
                let out = (shouldFormat ? Self.formatJSON(src) : nil) ?? src
                return (out, out.components(separatedBy: "\n"))
            }.value
            guard !Task.isCancelled else { return }
            preparedText = formatted
            preparedLines = splitLines
            preparedVersion += 1
        }
        .task(id: FilterKey(version: preparedVersion, query: searchQuery)) {
            let q = searchQuery.trimmingCharacters(in: .whitespaces)
            let snapshot = preparedLines
            if !q.isEmpty {
                try? await Task.sleep(for: .milliseconds(120))
                guard !Task.isCancelled else { return }
            }
            let result = await Task.detached(priority: .userInitiated) {
                if q.isEmpty {
                    return snapshot.enumerated().map { ($0.offset + 1, $0.element) }
                }
                return snapshot.enumerated().compactMap { idx, line in
                    line.localizedCaseInsensitiveContains(q) ? (idx + 1, line) : nil
                }
            }.value
            guard !Task.isCancelled else { return }
            displayedLines = result
        }
    }

    private func codeLines(lines: [(number: Int, text: String)], digitWidth: CGFloat, highlight: Bool) -> some View {
        LazyVStack(alignment: .leading, spacing: 2) {
            ForEach(lines, id: \.number) { item in
                HStack(alignment: .top, spacing: 10) {
                    if showLineNumbers {
                        Text("\(item.number)")
                            .font(.system(.caption2, design: .monospaced))
                            .foregroundStyle(.tertiary)
                            .frame(width: digitWidth, alignment: .trailing)
                            .accessibilityHidden(true)
                    }
                    if highlight {
                        Text(SyntaxHighlighter.highlight(line: item.text, isJSON: isJSON, isLog: isLog))
                            .font(.system(.footnote, design: .monospaced))
                            .textSelection(.enabled)
                            .fixedSize(horizontal: !wrapLines, vertical: true)
                    } else {
                        Text(item.text.isEmpty ? " " : item.text)
                            .font(.system(.footnote, design: .monospaced))
                            .textSelection(.enabled)
                            .fixedSize(horizontal: !wrapLines, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 12)
            }
        }
        .padding(.vertical, 10)
    }

    private nonisolated static func formatJSON(_ raw: String) -> String? {
        guard raw.utf8.count <= 1_000_000,
              let data = raw.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data),
              let pretty = try? JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys]),
              let out = String(data: pretty, encoding: .utf8) else { return nil }
        return out
    }
}

/// Fast single-line syntax highlighter for code, JSON, YAML, shell, and log lines.
/// Uses adaptive semantic SwiftUI colors so it looks crisp in both light and dark modes.
private enum SyntaxHighlighter {
    private static let stringRegex = try? NSRegularExpression(pattern: #"\"(?:\\.|[^\"\\])*\"|'(?:\\.|[^'\\])*'"#)
    private static let numberRegex = try? NSRegularExpression(pattern: #"\b\d+(?:\.\d+)?\b"#)
    private static let wordRegex = try? NSRegularExpression(pattern: #"\b[A-Za-z_][A-Za-z0-9_]*\b"#)
    private static let jsonLiteralRegex = try? NSRegularExpression(pattern: #"\b(?:true|false|null)\b"#)

    private static let keywords: Set<String> = [
        "import", "struct", "class", "enum", "actor", "protocol", "extension", "func", "var", "let",
        "return", "if", "else", "guard", "switch", "case", "default", "for", "while", "in", "try",
        "catch", "throw", "throws", "async", "await", "public", "private", "internal", "fileprivate",
        "static", "final", "override", "init", "deinit", "self", "Self", "nil", "true", "false",
        "const", "function", "export", "from", "type", "interface", "def", "None", "True", "False",
        "package", "select", "SELECT", "FROM", "WHERE", "INSERT", "UPDATE", "DELETE", "CREATE", "TABLE",
    ]

    static func isHighlightable(fileName: String, contentType: String?) -> Bool {
        let kind = FileTypeDetector.detect(fileName: fileName, contentType: contentType)
        return kind == .code || kind == .html || (fileName as NSString).pathExtension.lowercased() == "log"
    }

    static func highlight(line: String, isJSON: Bool, isLog: Bool) -> AttributedString {
        guard !line.isEmpty else { return AttributedString(" ") }
        // Fast path for extremely long minified lines.
        guard line.count <= 800 else { return AttributedString(line) }

        var result = AttributedString(line)
        let trimmed = line.trimmingCharacters(in: .whitespaces)

        // Whole-line comments
        if trimmed.hasPrefix("//") || trimmed.hasPrefix("#") || trimmed.hasPrefix("--") {
            result.foregroundColor = .secondary
            return result
        }

        // Log severity tinting (log/err/out files only so code/JSON identifiers like "FAILED" keep normal syntax highlighting)
        if isLog {
            if trimmed.contains("ERROR") || trimmed.contains("FATAL") || trimmed.contains("FAIL") {
                result.foregroundColor = .red
                return result
            }
            if trimmed.contains("WARN") {
                result.foregroundColor = .orange
                return result
            }
        }

        // Strings and JSON keys
        colorMatches(in: &result, source: line, regex: stringRegex) { attr, match, attrRange in
            if isJSON {
                let after = line[match.upperBound...].drop(while: { $0 == " " || $0 == "\t" })
                if after.first == ":" {
                    attr[attrRange].foregroundColor = .blue
                    return
                }
            }
            attr[attrRange].foregroundColor = .green
        }

        // Numbers
        colorMatches(in: &result, source: line, regex: numberRegex) { attr, _, attrRange in
            if attr[attrRange].foregroundColor == nil {
                attr[attrRange].foregroundColor = .orange
            }
        }

        // Keywords (non-JSON)
        if !isJSON {
            colorMatches(in: &result, source: line, regex: wordRegex) { attr, match, attrRange in
                guard attr[attrRange].foregroundColor == nil else { return }
                let word = String(line[match])
                if keywords.contains(word) {
                    attr[attrRange].foregroundColor = .purple
                }
            }
        } else {
            colorMatches(in: &result, source: line, regex: jsonLiteralRegex) { attr, _, attrRange in
                if attr[attrRange].foregroundColor == nil {
                    attr[attrRange].foregroundColor = .purple
                }
            }
        }

        return result
    }

    private static func colorMatches(
        in attr: inout AttributedString,
        source: String,
        regex: NSRegularExpression?,
        apply: (inout AttributedString, Range<String.Index>, Range<AttributedString.Index>) -> Void
    ) {
        guard let regex else { return }
        let nsRange = NSRange(source.startIndex..<source.endIndex, in: source)
        for match in regex.matches(in: source, range: nsRange) {
            guard let strRange = Range(match.range, in: source),
                  let attrRange = Range(strRange, in: attr) else { continue }
            apply(&attr, strRange, attrRange)
        }
    }
}

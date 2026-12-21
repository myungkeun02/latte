import StudioCore
import SwiftUI
import WebKit

/// Loads text safely from disk (capping preview size to 3 MB) and renders Markdown, CSV/TSV, HTML/SVG, or Code/Logs.
struct TextContentViewer: View {
    var url: URL
    var descriptor: FileDescriptor
    var preloadedText: String? = nil
    var initialLine: Int? = nil

    @State private var rawText: String = ""
    @State private var truncated = false
    @State private var totalBytes: Int64 = 0
    @State private var loaded = false
    @State private var loadError: String?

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
                        ViewerInfoBanner(
                            symbol: "scissors",
                            text: "파일이 커서(\(ByteCountFormatter.string(fromByteCount: totalBytes, countStyle: .file))) 앞부분 3MB만 보여 드려요. 전체는 내보내기나 다른 앱으로 열어 보세요."
                        )
                    }
                    switch descriptor.kind {
                    case .markdown:
                        MarkdownDocumentViewer(text: rawText, initialLine: initialLine)
                    case .csv:
                        CSVDocumentViewer(text: rawText, isTSV: descriptor.fileExtension == "tsv", initialLine: initialLine)
                    case .html:
                        let isSVG = descriptor.fileExtension == "svg"
                            || descriptor.contentType?.lowercased().contains("image/svg") == true
                            || rawText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().hasPrefix("<svg")
                        HTMLDocumentViewer(source: rawText, isSVG: isSVG, initialLine: initialLine)
                    default:
                        CodeAndLogViewer(text: rawText, fileName: descriptor.name, contentType: descriptor.contentType, initialLine: initialLine)
                    }
                }
            }
        }
        .task(id: url) { await loadText() }
    }

    private func loadText() async {
        if let preloadedText { rawText = preloadedText; truncated = false; loaded = true; loadError = nil; return }
        let target = url, limit = Self.maxPreviewBytes
        let result: Result<(String, Bool, Int64), Error> = await Task.detached(priority: .userInitiated) {
            do {
                let handle = try FileHandle(forReadingFrom: target)
                defer { try? handle.close() }
                let size = Int64(try handle.seekToEnd())
                try handle.seek(toOffset: 0)
                let slice = try handle.read(upToCount: limit) ?? Data()
                let wasTruncated = size > Int64(limit)
                return .success((TextDecoder.decode(slice, wasTruncated: wasTruncated) ?? String(decoding: slice, as: UTF8.self), wasTruncated, size))
            } catch { return .failure(error) }
        }.value
        switch result {
        case .success(let (text, wasTruncated, size)): rawText = text; truncated = wasTruncated; totalBytes = size; loadError = nil
        case .failure(let err): loadError = err.localizedDescription
        }
        loaded = true
    }
}

private struct ViewerInfoBanner: View {
    var symbol: String, text: String
    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: symbol).foregroundStyle(.orange)
            Text(text).font(.caption).foregroundStyle(.secondary)
        }
        .padding(.horizontal, 14).padding(.vertical, 8).frame(maxWidth: .infinity, alignment: .leading).background(.bar)
        Divider()
    }
}

private struct ViewerModePicker: View {
    var firstLabel: String, secondLabel: String
    @Binding var selection: Bool
    var body: some View {
        Picker("보기 방식", selection: $selection) { Text(firstLabel).tag(false); Text(secondLabel).tag(true) }
            .pickerStyle(.segmented).labelsHidden()
            #if os(macOS)
            .fixedSize()
            #else
            .frame(maxWidth: 190, alignment: .leading)
            #endif
    }
}

// MARK: - Markdown

private struct MarkdownDocumentViewer: View {
    var text: String, initialLine: Int? = nil
    @State private var showRaw = false

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                ViewerModePicker(firstLabel: "렌더링", secondLabel: "원문", selection: $showRaw)
                Spacer()
                Button { Clipboard.copy(text) } label: { Label("복사", systemImage: "doc.on.doc").font(.caption) }.buttonStyle(.glass)
            }
            .padding(.horizontal, 16).padding(.vertical, 8).background(.bar)
            Divider()
            if showRaw {
                CodeAndLogViewer(text: text, fileName: "document.md", contentType: "text/markdown", initialLine: initialLine)
            } else {
                ScrollView {
                    MarkdownView(text: text, compact: false).padding(20).frame(maxWidth: 780, alignment: .leading).frame(maxWidth: .infinity)
                }
            }
        }
        .onAppear { if initialLine != nil { showRaw = true } }
    }
}

// MARK: - CSV / TSV

private struct CSVTableModel: Sendable {
    var formattedRows: [[String]]
    var columns: Int
    var numericColumns: Set<Int>
    var compactWidths: [CGFloat]
    var regularWidths: [CGFloat]
    var wasTruncated: Bool
    static let maxDisplayRows = 500

    static func build(from text: String, isTSV: Bool) -> CSVTableModel {
        let parsed = CSVParser.parse(text, delimiter: isTSV ? "\t" : nil, maxRows: maxDisplayRows + 1, maxColumns: 50)
        let truncated = parsed.count > maxDisplayRows
        let rows = truncated ? Array(parsed.prefix(maxDisplayRows)) : parsed
        let cols = min(50, rows.map(\.count).max() ?? 0)
        guard !rows.isEmpty, cols > 0 else {
            return CSVTableModel(formattedRows: [], columns: 0, numericColumns: [], compactWidths: [], regularWidths: [], wasTruncated: false)
        }
        var numeric = Set<Int>()
        if rows.count > 1 {
            let sample = rows.dropFirst().prefix(150)
            for c in 0..<cols {
                var seen = 0, allNum = true
                for r in sample where c < r.count {
                    let raw = r[c].trimmingCharacters(in: .whitespaces)
                    if raw.isEmpty { continue }
                    seen += 1
                    if parseNumericCell(raw) == nil { allNum = false; break }
                }
                if seen > 0 && allNum { numeric.insert(c) }
            }
        }
        let nf = NumberFormatter(); nf.numberStyle = .decimal; nf.maximumFractionDigits = 4
        let formatted: [[String]] = rows.enumerated().map { rowIdx, row in
            (0..<cols).map { c in
                let raw = c < row.count ? row[c] : ""
                guard rowIdx > 0, numeric.contains(c) else { return raw }
                let trimmed = raw.trimmingCharacters(in: .whitespaces)
                guard let parsed = parseNumericCell(trimmed) else { return raw }
                if parsed.hasAffix || trimmed.contains(",") { return trimmed }
                return abs(parsed.value) >= 1000 ? (nf.string(from: NSNumber(value: parsed.value)) ?? trimmed) : trimmed
            }
        }
        var longest = Array(repeating: 0, count: cols)
        for row in formatted.prefix(150) { for c in 0..<cols { longest[c] = max(longest[c], row[c].count) } }
        return CSVTableModel(
            formattedRows: formatted, columns: cols, numericColumns: numeric,
            compactWidths: longest.map { min(240, max(60, CGFloat($0) * 7.5 + 22)) },
            regularWidths: longest.map { min(240, max(76, CGFloat($0) * 8.5 + 22)) },
            wasTruncated: truncated
        )
    }

    private static func parseNumericCell(_ raw: String) -> (value: Double, hasAffix: Bool)? {
        var s = raw, hasAffix = false
        for prefix in ["₩", "$", "€", "£", "¥"] where s.hasPrefix(prefix) { s = String(s.dropFirst()); hasAffix = true; break }
        for suffix in ["%", "원"] where s.hasSuffix(suffix) { s = String(s.dropLast()); hasAffix = true; break }
        let cleaned = s.replacingOccurrences(of: ",", with: "").trimmingCharacters(in: .whitespaces)
        guard !cleaned.isEmpty, let val = Double(cleaned), val.isFinite else { return nil }
        return (val, hasAffix)
    }
}

private struct CSVDocumentViewer: View {
    @Environment(\.horizontalSizeClass) private var sizeClass
    var text: String, isTSV: Bool, initialLine: Int? = nil
    @State private var showRaw = false
    @State private var model: CSVTableModel?

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                ViewerModePicker(firstLabel: "표로 보기", secondLabel: "원문", selection: $showRaw)
                Spacer(minLength: 4)
                if let model, !model.formattedRows.isEmpty {
                    HStack(spacing: 6) {
                        Text("\(max(0, model.formattedRows.count - 1))\(model.wasTruncated ? "+" : "")행 · \(model.columns)열")
                        #if os(iOS)
                        if !showRaw && model.columns > 3 && sizeClass == .compact { Text("옆으로 밀어서 더 보기") }
                        #endif
                    }
                    .font(.caption).foregroundStyle(.secondary).monospacedDigit().lineLimit(1)
                }
            }
            .padding(.horizontal, 16).padding(.vertical, 8).background(.bar)
            Divider()
            if !showRaw, let model, !model.formattedRows.isEmpty {
                if model.wasTruncated {
                    ViewerInfoBanner(symbol: "tablecells", text: "행이 많아 처음 \(CSVTableModel.maxDisplayRows)행만 표로 보여 드려요. 전체는 원문이나 다른 앱에서 확인해 주세요.")
                }
                CSVTableGrid(model: model)
            } else {
                CodeAndLogViewer(text: text, fileName: isTSV ? "data.tsv" : "data.csv", contentType: "text/csv", initialLine: initialLine)
            }
        }
        .onAppear { if initialLine != nil { showRaw = true } }
        .task(id: text) {
            let src = text, tsv = isTSV
            model = await Task.detached(priority: .userInitiated) { CSVTableModel.build(from: src, isTSV: tsv) }.value
        }
    }
}

private struct CSVTableGrid: View {
    @Environment(\.horizontalSizeClass) private var sizeClass
    var model: CSVTableModel

    var body: some View {
        let colWidths = sizeClass == .compact ? model.compactWidths : model.regularWidths
        let totalTableWidth = 48 + colWidths.reduce(0, +)
        let headerRow = model.formattedRows.first ?? []
        let dataRows = model.formattedRows.count > 1 ? Array(model.formattedRows.dropFirst()) : []

        GeometryReader { geo in
            ScrollView([.vertical, .horizontal]) {
                LazyVStack(alignment: .leading, spacing: 0, pinnedViews: [.sectionHeaders]) {
                    Section {
                        ForEach(Array(dataRows.enumerated()), id: \.offset) { offset, row in
                            tableRow(row, label: "\(offset + 1)", isHeader: false, colWidths: colWidths)
                                .background((offset + 1) % 2 == 0 ? Color.primary.opacity(0.03) : .clear)
                            Divider().opacity(0.5)
                        }
                    } header: {
                        VStack(spacing: 0) {
                            tableRow(headerRow, label: "#", isHeader: true, colWidths: colWidths)
                                .background(.bar).overlay(Color.accentColor.opacity(0.10))
                            Divider()
                        }
                    }
                }
                .padding(.bottom, 16)
            }
            .scrollIndicators(.visible, axes: .horizontal)
            .overlay(alignment: .trailing) {
                if totalTableWidth > geo.size.width + 4 {
                    LinearGradient(colors: [.clear, Color.primary.opacity(0.08)], startPoint: .leading, endPoint: .trailing)
                        .frame(width: 18).allowsHitTesting(false)
                }
            }
        }
    }

    private func tableRow(_ row: [String], label: String, isHeader: Bool, colWidths: [CGFloat]) -> some View {
        HStack(spacing: 0) {
            Text(label).font(.caption2.monospacedDigit()).foregroundStyle(.tertiary)
                .frame(width: 40, alignment: .trailing).padding(.trailing, 8)
            ForEach(0..<model.columns, id: \.self) { c in
                let isNum = model.numericColumns.contains(c)
                Text(c < row.count ? row[c] : "")
                    .font(isHeader ? .caption.weight(.semibold) : (isNum ? .caption.monospacedDigit() : .caption))
                    .lineLimit(3).textSelection(.enabled)
                    .padding(.horizontal, 8).padding(.vertical, 7)
                    .frame(width: colWidths[c], alignment: isNum ? .trailing : .leading)
                    .overlay(alignment: .trailing) { Rectangle().fill(Color.primary.opacity(0.06)).frame(width: 1) }
            }
        }
    }
}

// MARK: - HTML / SVG

private struct HTMLDocumentViewer: View {
    var source: String, isSVG: Bool, initialLine: Int? = nil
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
                ViewerModePicker(firstLabel: isSVG ? "미리보기" : "웹 보기", secondLabel: "소스", selection: $showSource)
                Spacer(minLength: 4)
                Label(securityBadgeText, systemImage: "lock.shield")
                    .font(.caption2).foregroundStyle(sandboxFailed ? .orange : .secondary).lineLimit(1).minimumScaleFactor(0.85)
            }
            .padding(.horizontal, 16).padding(.vertical, 8).background(.bar)
            Divider()
            if showSource || sandboxFailed {
                CodeAndLogViewer(text: source, fileName: isSVG ? "image.svg" : "page.html", contentType: "text/html", initialLine: initialLine)
            } else {
                SandboxedHTMLView(source: source, isSVG: isSVG) { sandboxFailed = true; showSource = true }
            }
        }
        .onAppear { if initialLine != nil { showSource = true } }
    }
}

private enum SafeHTMLPolicy {
    private static let ruleId = "dev.axstudio.block-all-subresources.v1"

    static func makeWebView(delegate: WKNavigationDelegate) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .nonPersistent()
        cfg.defaultWebpagePreferences.allowsContentJavaScript = false
        let web = WKWebView(frame: .zero, configuration: cfg)
        web.navigationDelegate = delegate
        #if os(iOS)
        web.isOpaque = true; web.backgroundColor = .white; web.scrollView.backgroundColor = .white
        #endif
        return web
    }

    @MainActor
    static func applyRulesAndLoad(into web: WKWebView, source: String, isSVG: Bool, onFailClosed: @escaping () -> Void) {
        guard let store = WKContentRuleListStore.default() else { onFailClosed(); return }
        store.compileContentRuleList(forIdentifier: ruleId, encodedContentRuleList: HTMLSandboxPolicy.blockSubresourcesRuleJSON) { list, error in
            Task { @MainActor in
                guard error == nil, let list else { onFailClosed(); return }
                web.configuration.userContentController.removeAllContentRuleLists()
                web.configuration.userContentController.add(list)
                if isSVG {
                    web.load(Data(source.utf8), mimeType: "image/svg+xml", characterEncodingName: "utf-8", baseURL: URL(string: "about:blank")!)
                } else {
                    web.loadHTMLString(HTMLSandboxPolicy.injectCSP(into: source), baseURL: nil)
                }
            }
        }
    }
}

#if os(iOS)
private typealias HTMLPlatformRepresentable = UIViewRepresentable
#else
private typealias HTMLPlatformRepresentable = NSViewRepresentable
#endif

private struct SandboxedHTMLView: HTMLPlatformRepresentable {
    var source: String, isSVG: Bool, onFailClosed: () -> Void
    private func make(_ ctx: Context) -> WKWebView {
        let web = SafeHTMLPolicy.makeWebView(delegate: ctx.coordinator)
        SafeHTMLPolicy.applyRulesAndLoad(into: web, source: source, isSVG: isSVG, onFailClosed: onFailClosed)
        return web
    }
    private func update(_ web: WKWebView, ctx: Context) {
        if ctx.coordinator.loadedSource != source {
            ctx.coordinator.loadedSource = source
            SafeHTMLPolicy.applyRulesAndLoad(into: web, source: source, isSVG: isSVG, onFailClosed: onFailClosed)
        }
    }
    #if os(iOS)
    func makeUIView(context: Context) -> WKWebView { make(context) }
    func updateUIView(_ web: WKWebView, context: Context) { update(web, ctx: context) }
    #else
    func makeNSView(context: Context) -> WKWebView { make(context) }
    func updateNSView(_ web: WKWebView, context: Context) { update(web, ctx: context) }
    #endif
    func makeCoordinator() -> SafeHTMLNavDelegate { SafeHTMLNavDelegate(loadedSource: source) }
}

private final class SafeHTMLNavDelegate: NSObject, WKNavigationDelegate {
    var loadedSource: String?
    init(loadedSource: String?) { self.loadedSource = loadedSource }
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        decisionHandler(navigationAction.request.url?.scheme == "about" ? .allow : .cancel)
    }
}

// MARK: - Code / JSON / Plain Text / Logs

struct CodeAndLogViewer: View {
    var text: String
    var fileName: String
    var contentType: String?
    var initialLine: Int? = nil

    @State private var showLineNumbers = true
    @State private var wrapLines = true
    @State private var prettyJSON = true
    @State private var searchQuery = ""
    @State private var showSearch = false
    @State private var filterOnly = false
    @State private var matchLineNumbers: [Int] = []
    @State private var currentMatchIndex = 0
    @State private var showGoToLine = false
    @State private var goToLineText = ""
    @State private var highlightedLine: Int?
    @State private var scrollTarget: (line: Int, nonce: Int)?
    @State private var didApplyInitialLine = false
    @State private var copied = false
    @State private var preparedText: String = ""
    @State private var preparedLines: [String] = []
    @State private var preparedVersion = 0

    @FocusState private var searchFocused: Bool
    @FocusState private var goToLineFocused: Bool

    private struct PrepareKey: Equatable { var text: String; var shouldFormat: Bool }
    private struct SearchKey: Equatable { var version: Int; var query: String }

    private var isJSON: Bool { FileTypeDetector.isJSON(fileName: fileName, contentType: contentType) }
    private var isLog: Bool { ["log", "err", "out"].contains((fileName as NSString).pathExtension.lowercased()) }
    private var activeQuery: String { searchQuery.trimmingCharacters(in: .whitespaces) }
    private var activeMatchLine: Int? { matchLineNumbers.indices.contains(currentMatchIndex) ? matchLineNumbers[currentMatchIndex] : nil }

    private var visibleLines: [(number: Int, text: String)] {
        if filterOnly && !activeQuery.isEmpty {
            return matchLineNumbers.compactMap { preparedLines.indices.contains($0 - 1) ? ($0, preparedLines[$0 - 1]) : nil }
        }
        return preparedLines.enumerated().map { ($0.offset + 1, $0.element) }
    }

    var body: some View {
        let totalCount = preparedLines.count
        let lines = visibleLines
        let digitWidth = CGFloat(max(3, String(max(1, totalCount)).count)) * 8.5 + 12
        let highlight = SyntaxHighlighter.isHighlightable(fileName: fileName, contentType: contentType)
        let matchSet = Set(matchLineNumbers)

        VStack(spacing: 0) {
            toolbarRow(totalCount: totalCount)
            if showSearch { searchBar }
            if showGoToLine { goToLineBar(maxLine: totalCount) }
            Divider()
            ScrollViewReader { proxy in
                ScrollView(wrapLines ? .vertical : [.vertical, .horizontal]) {
                    codeLines(lines: lines, digitWidth: digitWidth, highlight: highlight, matchSet: matchSet)
                }
                .onChange(of: scrollTarget?.nonce) { _, _ in
                    if let target = scrollTarget?.line { withAnimation(.snappy(duration: 0.2)) { proxy.scrollTo(target, anchor: .center) } }
                }
            }
        }
        .background {
            Group {
                Button("") { openSearch() }.keyboardShortcut("f", modifiers: .command)
                Button("") { openGoToLine() }.keyboardShortcut("l", modifiers: .command)
            }
            .opacity(0).frame(width: 0, height: 0).allowsHitTesting(false).accessibilityHidden(true)
        }
        .task(id: PrepareKey(text: text, shouldFormat: isJSON && prettyJSON)) {
            let src = text, shouldFormat = isJSON && prettyJSON
            let (formatted, splitLines) = await Task.detached(priority: .userInitiated) {
                let out = (shouldFormat ? Self.formatJSON(src) : nil) ?? src
                return (out, out.components(separatedBy: "\n"))
            }.value
            guard !Task.isCancelled else { return }
            preparedText = formatted; preparedLines = splitLines; preparedVersion += 1
            if !didApplyInitialLine, let initialLine, !splitLines.isEmpty {
                didApplyInitialLine = true
                let clamped = min(max(1, initialLine), splitLines.count)
                highlightedLine = clamped; requestScroll(to: clamped)
            }
        }
        .task(id: SearchKey(version: preparedVersion, query: searchQuery)) {
            let q = activeQuery, snapshot = preparedLines
            guard !q.isEmpty else { matchLineNumbers = []; currentMatchIndex = 0; return }
            try? await Task.sleep(for: .milliseconds(120))
            guard !Task.isCancelled else { return }
            let matches = await Task.detached(priority: .userInitiated) {
                snapshot.enumerated().compactMap { $1.localizedCaseInsensitiveContains(q) ? $0 + 1 : nil }
            }.value
            guard !Task.isCancelled else { return }
            matchLineNumbers = matches; currentMatchIndex = 0
            if let first = matches.first { requestScroll(to: first) }
        }
    }

    private func toolbarRow(totalCount: Int) -> some View {
        HStack(spacing: 8) {
            Button { openGoToLine() } label: { Text("\(totalCount)줄").font(.caption.monospacedDigit()).foregroundStyle(.secondary) }
                .buttonStyle(.plain).help("줄 번호로 이동 (⌘L)")
            if isJSON { Toggle("JSON 정렬", isOn: $prettyJSON).toggleStyle(.button).controlSize(.small) }
            Spacer()
            iconToggle(symbol: showSearch ? "magnifyingglass.circle.fill" : "magnifyingglass", label: "내용 찾기", help: "내용 찾기 (⌘F)") {
                if showSearch { closeSearch() } else { openSearch() }
            }
            iconToggle(symbol: showLineNumbers ? "list.number" : "text.alignleft", label: showLineNumbers ? "줄 번호 숨기기" : "줄 번호 보기") {
                showLineNumbers.toggle()
            }
            iconToggle(symbol: wrapLines ? "text.word.spacing" : "arrow.right.to.line", label: wrapLines ? "가로 스크롤로 보기" : "자동 줄바꿈", help: wrapLines ? "가로 스크롤" : "자동 줄바꿈") {
                wrapLines.toggle()
            }
            Button {
                Clipboard.copy(preparedText.isEmpty ? text : preparedText); copied = true
                Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
            } label: { Label(copied ? "복사됨" : "복사", systemImage: copied ? "checkmark" : "doc.on.doc").font(.caption) }
                .buttonStyle(.glass)
        }
        .padding(.horizontal, 14).padding(.vertical, 7).background(.bar)
    }

    private func iconToggle(symbol: String, label: String, help: String? = nil, action: @escaping () -> Void) -> some View {
        Button(action: action) { Image(systemName: symbol).frame(minWidth: 32, minHeight: 32).contentShape(.rect) }
            .buttonStyle(.borderless).accessibilityLabel(label).help(help ?? label)
    }

    private var searchBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary).font(.caption)
            TextField("파일 안에서 찾기", text: $searchQuery).textFieldStyle(.plain).font(.callout)
                .focused($searchFocused).onSubmit { jumpMatch(1) }
            if !activeQuery.isEmpty {
                Text(matchLineNumbers.isEmpty ? "0건" : "\(currentMatchIndex + 1)/\(matchLineNumbers.count)")
                    .font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
                Button { jumpMatch(-1) } label: { Image(systemName: "chevron.up").font(.caption) }
                    .buttonStyle(.plain).disabled(matchLineNumbers.isEmpty).accessibilityLabel("이전 결과").help("이전 결과")
                Button { jumpMatch(1) } label: { Image(systemName: "chevron.down").font(.caption) }
                    .buttonStyle(.plain).disabled(matchLineNumbers.isEmpty).accessibilityLabel("다음 결과").help("다음 결과")
                Toggle(isOn: $filterOnly) {
                    Image(systemName: filterOnly ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease.circle").font(.caption)
                }
                .toggleStyle(.button).buttonStyle(.plain).accessibilityLabel("일치하는 줄만 보기").help("일치하는 줄만 보기")
            }
            Button { closeSearch() } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary) }
                .buttonStyle(.plain).accessibilityLabel("검색 닫기")
        }
        .padding(.horizontal, 14).padding(.vertical, 6).background(.background.secondary)
    }

    private func goToLineBar(maxLine: Int) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "number").foregroundStyle(.secondary).font(.caption)
            TextField("줄 번호 이동 (1–\(max(1, maxLine)))", text: $goToLineText)
                .textFieldStyle(.plain).font(.callout.monospacedDigit())
                .focused($goToLineFocused).onSubmit { commitGoToLine(maxLine: maxLine) }
            Button("이동") { commitGoToLine(maxLine: maxLine) }.buttonStyle(.bordered).controlSize(.mini)
                .disabled(Int(goToLineText.trimmingCharacters(in: .whitespaces)) == nil)
            Button { withAnimation(.snappy) { showGoToLine = false } } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary) }
                .buttonStyle(.plain).accessibilityLabel("줄 이동 닫기")
        }
        .padding(.horizontal, 14).padding(.vertical, 6).background(.background.secondary)
    }

    private func codeLines(lines: [(number: Int, text: String)], digitWidth: CGFloat, highlight: Bool, matchSet: Set<Int>) -> some View {
        let q = activeQuery, activeLine = activeMatchLine
        return LazyVStack(alignment: .leading, spacing: 2) {
            ForEach(lines, id: \.number) { item in
                let isFocused = highlightedLine == item.number || activeLine == item.number
                let hasMatch = !q.isEmpty && matchSet.contains(item.number)
                HStack(alignment: .top, spacing: 10) {
                    if showLineNumbers {
                        Text("\(item.number)").font(.system(.caption2, design: .monospaced))
                            .foregroundStyle(isFocused ? Color.accentColor : .secondary.opacity(0.65))
                            .frame(width: digitWidth, alignment: .trailing).accessibilityHidden(true)
                    }
                    lineText(item.text, highlight: highlight, searchQuery: hasMatch ? q : nil)
                        .font(.system(.footnote, design: .monospaced)).textSelection(.enabled)
                        .fixedSize(horizontal: !wrapLines, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 12).padding(.vertical, isFocused ? 1 : 0)
                .background(isFocused ? Color.accentColor.opacity(0.14) : (hasMatch ? Color.yellow.opacity(0.08) : Color.clear))
                .overlay(alignment: .leading) { if isFocused { Rectangle().fill(Color.accentColor).frame(width: 3) } }
                .id(item.number)
            }
        }
        .padding(.vertical, 10)
    }

    private func lineText(_ line: String, highlight: Bool, searchQuery: String?) -> Text {
        var base = highlight ? SyntaxHighlighter.cachedHighlight(line: line, isJSON: isJSON, isLog: isLog) : AttributedString(line.isEmpty ? " " : line)
        if let searchQuery, !searchQuery.isEmpty { base = SyntaxHighlighter.applySearchHighlight(to: base, line: line, query: searchQuery) }
        return Text(base)
    }

    private func openSearch() { withAnimation(.snappy) { showSearch = true }; Task { @MainActor in searchFocused = true } }
    private func closeSearch() { withAnimation(.snappy) { showSearch = false; searchQuery = ""; filterOnly = false } }
    private func openGoToLine() { withAnimation(.snappy) { showGoToLine = true }; Task { @MainActor in goToLineFocused = true } }
    private func commitGoToLine(maxLine: Int) {
        guard maxLine > 0, let parsed = Int(goToLineText.trimmingCharacters(in: .whitespaces)) else { return }
        let clamped = min(max(1, parsed), maxLine)
        highlightedLine = clamped; requestScroll(to: clamped)
        withAnimation(.snappy) { showGoToLine = false; goToLineText = "" }
    }
    private func jumpMatch(_ delta: Int) {
        guard !matchLineNumbers.isEmpty else { return }
        currentMatchIndex = (currentMatchIndex + delta + matchLineNumbers.count) % matchLineNumbers.count
        requestScroll(to: matchLineNumbers[currentMatchIndex])
    }
    private func requestScroll(to line: Int) { scrollTarget = (line, (scrollTarget?.nonce ?? 0) + 1) }

    private nonisolated static func formatJSON(_ raw: String) -> String? {
        guard raw.utf8.count <= 1_000_000, let data = raw.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data),
              let pretty = try? JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys]) else { return nil }
        return String(data: pretty, encoding: .utf8)
    }
}

/// Fast single-line and fenced-block syntax highlighter shared by `CodeAndLogViewer` and `MarkdownView`.
enum SyntaxHighlighter {
    private final class AttributedBox: NSObject {
        let value: AttributedString
        init(_ value: AttributedString) { self.value = value }
    }
    private static let lineCache: NSCache<NSString, AttributedBox> = { let c = NSCache<NSString, AttributedBox>(); c.countLimit = 5000; return c }()
    private static let blockCache: NSCache<NSString, AttributedBox> = { let c = NSCache<NSString, AttributedBox>(); c.countLimit = 200; return c }()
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

    static func cachedHighlight(line: String, isJSON: Bool, isLog: Bool) -> AttributedString {
        guard !line.isEmpty else { return AttributedString(" ") }
        guard line.count <= 800 else { return AttributedString(line) }
        let key = "\(isJSON ? "J" : "")\(isLog ? "L" : ""):\(line)" as NSString
        if let hit = lineCache.object(forKey: key) { return hit.value }
        let highlighted = highlight(line: line, isJSON: isJSON, isLog: isLog)
        lineCache.setObject(AttributedBox(highlighted), forKey: key)
        return highlighted
    }

    static func highlightBlock(_ code: String, language: String) -> AttributedString {
        guard !code.isEmpty, code.count <= 12_000 else { return AttributedString(code) }
        let lang = language.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let key = "\(lang)#\(code)" as NSString
        if let hit = blockCache.object(forKey: key) { return hit.value }
        let lines = code.components(separatedBy: "\n")
        guard lines.count <= 300 else { return AttributedString(code) }
        let isJSON = lang == "json" || lang == "jsonc", isLog = lang == "log" || lang == "logs"
        var combined = AttributedString()
        for (idx, line) in lines.enumerated() {
            if idx > 0 { combined.append(AttributedString("\n")) }
            combined.append(line.isEmpty ? AttributedString("") : cachedHighlight(line: line, isJSON: isJSON, isLog: isLog))
        }
        blockCache.setObject(AttributedBox(combined), forKey: key)
        return combined
    }

    static func highlight(line: String, isJSON: Bool, isLog: Bool) -> AttributedString {
        guard !line.isEmpty else { return AttributedString(" ") }
        guard line.count <= 800 else { return AttributedString(line) }
        var result = AttributedString(line)
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("//") || trimmed.hasPrefix("#") || trimmed.hasPrefix("--") { result.foregroundColor = .secondary; return result }
        if isLog {
            if trimmed.contains("ERROR") || trimmed.contains("FATAL") || trimmed.contains("FAIL") { result.foregroundColor = .red; return result }
            if trimmed.contains("WARN") { result.foregroundColor = .orange; return result }
        }
        colorMatches(in: &result, source: line, regex: stringRegex) { attr, match, r in
            let isKey = isJSON && line[match.upperBound...].drop(while: { $0 == " " || $0 == "\t" }).first == ":"
            attr[r].foregroundColor = isKey ? .blue : .green
        }
        colorMatches(in: &result, source: line, regex: numberRegex) { attr, _, r in
            if attr[r].foregroundColor == nil { attr[r].foregroundColor = .orange }
        }
        colorMatches(in: &result, source: line, regex: isJSON ? jsonLiteralRegex : wordRegex) { attr, match, r in
            guard attr[r].foregroundColor == nil else { return }
            if isJSON || keywords.contains(String(line[match])) { attr[r].foregroundColor = .purple }
        }
        return result
    }

    static func applySearchHighlight(to attr: AttributedString, line: String, query: String) -> AttributedString {
        guard !query.isEmpty, !line.isEmpty else { return attr }
        var out = attr, cursor = line.startIndex
        while cursor < line.endIndex,
              let range = line.range(of: query, options: [.caseInsensitive, .diacriticInsensitive], range: cursor..<line.endIndex) {
            if let r = Range(range, in: out) { out[r].backgroundColor = .yellow.opacity(0.35) }
            cursor = range.upperBound
        }
        return out
    }

    private static func colorMatches(
        in attr: inout AttributedString, source: String, regex: NSRegularExpression?,
        apply: (inout AttributedString, Range<String.Index>, Range<AttributedString.Index>) -> Void
    ) {
        guard let regex else { return }
        for match in regex.matches(in: source, range: NSRange(source.startIndex..<source.endIndex, in: source)) {
            guard let sr = Range(match.range, in: source), let ar = Range(sr, in: attr) else { continue }
            apply(&attr, sr, ar)
        }
    }
}

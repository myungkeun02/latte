import Foundation

/// Reference to an inline or standalone image parsed from Markdown text.
public struct MarkdownImageReference: Sendable, Hashable {
    public var alt: String
    public var rawPath: String

    public init(alt: String, rawPath: String) {
        self.alt = alt
        self.rawPath = rawPath
    }
}

/// Block-level AST node parsed from Markdown content.
public enum MarkdownTextBlock: Sendable, Hashable {
    case heading(level: Int, text: String)
    case paragraph(String)
    case bullet([String])
    case numbered([String])
    case quote(String)
    case code(language: String, code: String)
    case rule
    case table([[String]])
    case images([MarkdownImageReference])

    /// Whether this block can be merged with adjacent prose blocks into a single continuous selectable text container.
    public var isContinuousProse: Bool {
        switch self {
        case .heading, .paragraph, .bullet, .numbered, .quote:
            true
        case .code, .rule, .table, .images:
            false
        }
    }
}

/// Coalesced rendering segment that groups adjacent prose blocks into one continuous selectable surface
/// while keeping interactive blocks (code, tables, dividers, image strips) distinct.
public enum MarkdownRenderSegment: Sendable, Hashable {
    case richText([MarkdownTextBlock])
    case code(language: String, code: String)
    case rule
    case table([[String]])
    case images([MarkdownImageReference])
}

/// Visual role of a sub-range within a continuous selectable rich text document.
public enum SelectableBlockKind: Sendable, Hashable {
    case heading(Int)
    case paragraph
    case bulletItem
    case numberedItem(Int)
    case quote
}

/// UTF-16 range metadata mapping each logical Markdown block inside a single continuous attributed string.
public struct SelectableBlockRange: Sendable, Hashable {
    public var kind: SelectableBlockKind
    public var utf16Location: Int
    public var utf16Length: Int

    public init(kind: SelectableBlockKind, utf16Location: Int, utf16Length: Int) {
        self.kind = kind
        self.utf16Location = utf16Location
        self.utf16Length = utf16Length
    }

    public var nsRange: NSRange {
        NSRange(location: utf16Location, length: utf16Length)
    }
}

/// Continuous rich text output built from one or more adjacent Markdown prose blocks.
public struct SelectableRichTextContent: Sendable, Equatable {
    public var attributed: AttributedString
    public var plainText: String
    public var blockRanges: [SelectableBlockRange]

    public init(attributed: AttributedString, plainText: String, blockRanges: [SelectableBlockRange]) {
        self.attributed = attributed
        self.plainText = plainText
        self.blockRanges = blockRanges
    }
}

/// Pure-Swift Markdown parsing, continuous-selection segmentation, rich-text assembly, and clipboard copy normalization.
public enum MarkdownSelectionNormalizer {
    private static let supportedImageExts: Set<String> = ["png", "jpg", "jpeg", "webp", "gif"]

    private static let mdImageRegex = try? NSRegularExpression(
        pattern: #"!\[([^\]]*)\]\(([^)\s]+(?:\s+"[^"]*")?)\)"#
    )
    private static let bareImagePathRegex = try? NSRegularExpression(
        pattern: #"(?:file://|~/|/|(?:\./)?[A-Za-z0-9._-]+/)[A-Za-z0-9._/@+\-%~]+\.(?:png|jpe?g|webp|gif)\b"#,
        options: [.caseInsensitive]
    )
    private static let standaloneImgRegex = try? NSRegularExpression(
        pattern: #"^!\[([^\]]*)\]\(([^)\s]+(?:\s+"[^"]*")?)\)$"#
    )
    private static let terminalCodeRegex = try? NSRegularExpression(
        pattern: "\u{1B}?\\[[0-9;]{1,6}m"
    )
    private static let bareHttpURLRegex = try? NSRegularExpression(
        pattern: #"https?://(?:\[[0-9A-Fa-f:]+\](?::\d{1,5})?|[^\s<>)\]"'`]+)(?:[^\s<>)\]"'`]*)"#,
        options: [.caseInsensitive]
    )

    /// Strips ANSI SGR terminal color/formatting escape sequences.
    public static func stripTerminalCodes(_ text: String) -> String {
        guard text.contains("["), let regex = terminalCodeRegex else { return text }
        let ns = text as NSString
        return regex.stringByReplacingMatches(in: text, range: NSRange(location: 0, length: ns.length), withTemplate: "")
    }

    /// Normalizes CRLF, CR, and Unicode line/paragraph separators into `\n`.
    public static func normalizeLineEndings(_ text: String) -> String {
        guard text.contains("\r") || text.contains("\u{2028}") || text.contains("\u{2029}") else { return text }
        return text
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .replacingOccurrences(of: "\u{2028}", with: "\n")
            .replacingOccurrences(of: "\u{2029}", with: "\n")
    }

    /// Extracts Markdown and bare workspace image references from a text snippet.
    public static func extractImageRefs(from text: String) -> [MarkdownImageReference] {
        var out: [MarkdownImageReference] = []
        var seen = Set<String>()

        func append(_ alt: String, _ rawPath: String) {
            let cleaned = rawPath
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .trimmingCharacters(in: CharacterSet(charactersIn: "<>\"'`(),;"))
            guard !cleaned.isEmpty, isLikelyImagePath(cleaned), seen.insert(cleaned).inserted else { return }
            out.append(MarkdownImageReference(alt: alt.trimmingCharacters(in: .whitespacesAndNewlines), rawPath: cleaned))
        }

        let ns = text as NSString
        let fullRange = NSRange(location: 0, length: ns.length)
        if let regex = mdImageRegex {
            for m in regex.matches(in: text, range: fullRange) {
                let rawTarget = ns.substring(with: m.range(at: 2))
                let target = rawTarget.split(separator: " ", maxSplits: 1).first.map(String.init) ?? rawTarget
                append(ns.substring(with: m.range(at: 1)), target)
            }
        }
        if let regex = bareImagePathRegex {
            for m in regex.matches(in: text, range: fullRange) {
                let candidate = ns.substring(with: m.range)
                if m.range.location >= 2 {
                    let prev = ns.substring(with: NSRange(location: max(0, m.range.location - 8), length: min(8, m.range.location)))
                    if prev.contains("://") && !candidate.hasPrefix("file://") { continue }
                }
                append("", candidate)
            }
        }
        return out
    }

    private static func isLikelyImagePath(_ path: String) -> Bool {
        let stripped = path.split(separator: "?").first.map(String.init) ?? path
        if supportedImageExts.contains((stripped as NSString).pathExtension.lowercased()) { return true }
        let lower = path.lowercased()
        return lower.hasPrefix("files/") || lower.hasPrefix("dev/attach/")
    }

    /// Parses Markdown text into block-level AST nodes.
    public static func parseBlocks(_ markdown: String) -> [MarkdownTextBlock] {
        let cleaned = normalizeLineEndings(stripTerminalCodes(markdown))
        var blocks: [MarkdownTextBlock] = []
        var para: [String] = []
        var bullets: [String] = []
        var numbers: [String] = []
        var quotes: [String] = []
        var table: [[String]] = []
        var pendingImages: [MarkdownImageReference] = []
        var inCode = false
        var codeLang = ""
        var code: [String] = []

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
            if !quotes.isEmpty {
                let joined = quotes.joined(separator: "\n")
                blocks.append(.quote(joined))
                pendingImages.append(contentsOf: extractImageRefs(from: joined))
                quotes = []
            }
            if !table.isEmpty {
                blocks.append(.table(table))
                table = []
            }
            flushImages()
        }

        for raw in cleaned.components(separatedBy: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.hasPrefix("```") {
                if inCode {
                    blocks.append(.code(language: codeLang, code: code.joined(separator: "\n")))
                    code = []
                    inCode = false
                } else {
                    flush()
                    inCode = true
                    codeLang = String(line.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                }
                continue
            }
            if inCode {
                code.append(raw)
                continue
            }
            if line.isEmpty {
                flush()
                continue
            }

            if let regex = standaloneImgRegex {
                let ns = line as NSString
                if let match = regex.firstMatch(in: line, range: NSRange(location: 0, length: ns.length)) {
                    let rawTarget = ns.substring(with: match.range(at: 2))
                    let target = rawTarget.split(separator: " ", maxSplits: 1).first.map(String.init) ?? rawTarget
                    flush()
                    pendingImages.append(MarkdownImageReference(alt: ns.substring(with: match.range(at: 1)), rawPath: target))
                    flushImages()
                    continue
                }
            }

            if line.hasPrefix("#") {
                let hashes = line.prefix { $0 == "#" }.count
                let rest = line.dropFirst(hashes)
                if (1...6).contains(hashes), rest.first?.isWhitespace == true {
                    flush()
                    blocks.append(.heading(level: min(hashes, 3), text: rest.trimmingCharacters(in: .whitespaces)))
                    continue
                }
            }

            if line == "---" || line == "***" {
                flush()
                blocks.append(.rule)
            } else if line.hasPrefix("- ") || line.hasPrefix("* ") || line.hasPrefix("• ") {
                if !para.isEmpty || !numbers.isEmpty || !quotes.isEmpty || !table.isEmpty { flush() }
                bullets.append(String(line.dropFirst(2)))
            } else if let dot = line.firstIndex(of: "."),
                      line[..<dot].allSatisfy(\.isNumber),
                      !line[..<dot].isEmpty,
                      line[line.index(after: dot)...].hasPrefix(" ") {
                if !para.isEmpty || !bullets.isEmpty || !quotes.isEmpty || !table.isEmpty { flush() }
                numbers.append(String(line[line.index(dot, offsetBy: 2)...]))
            } else if line.hasPrefix(">") {
                if !para.isEmpty || !bullets.isEmpty || !numbers.isEmpty || !table.isEmpty { flush() }
                quotes.append(line.dropFirst().trimmingCharacters(in: .whitespaces))
            } else if line.hasPrefix("|") {
                if !para.isEmpty || !bullets.isEmpty || !numbers.isEmpty || !quotes.isEmpty { flush() }
                if line.replacingOccurrences(of: "|", with: "").allSatisfy({ "-: ".contains($0) }) { continue }
                var s = line
                if s.hasPrefix("|") { s.removeFirst() }
                if s.hasSuffix("|") { s.removeLast() }
                table.append(s.components(separatedBy: "|").map { $0.trimmingCharacters(in: .whitespaces) })
            } else {
                if !bullets.isEmpty || !numbers.isEmpty || !quotes.isEmpty || !table.isEmpty { flush() }
                para.append(line)
            }
        }
        if inCode {
            blocks.append(.code(language: codeLang, code: code.joined(separator: "\n")))
        }
        flush()
        return blocks
    }

    /// Groups consecutive prose blocks into `.richText` segments so a single native selectable text view
    /// spans across headings, paragraphs, lists, and blockquotes without broken selection boundaries.
    public static func segmentForContinuousSelection(_ markdown: String) -> [MarkdownRenderSegment] {
        segmentForContinuousSelection(blocks: parseBlocks(markdown))
    }

    public static func segmentForContinuousSelection(blocks: [MarkdownTextBlock]) -> [MarkdownRenderSegment] {
        var segments: [MarkdownRenderSegment] = []
        var pendingProse: [MarkdownTextBlock] = []

        func flushProse() {
            guard !pendingProse.isEmpty else { return }
            segments.append(.richText(pendingProse))
            pendingProse = []
        }

        for block in blocks {
            if block.isContinuousProse {
                pendingProse.append(block)
            } else {
                flushProse()
                switch block {
                case .code(let lang, let code):
                    segments.append(.code(language: lang, code: code))
                case .rule:
                    segments.append(.rule)
                case .table(let rows):
                    segments.append(.table(rows))
                case .images(let refs):
                    segments.append(.images(refs))
                case .heading, .paragraph, .bullet, .numbered, .quote:
                    break
                }
            }
        }
        flushProse()
        return segments
    }

    /// Parses inline Markdown syntax while preserving explicit whitespace and line breaks,
    /// and auto-links bare `http://` / `https://` URLs (including `localhost`, `127.0.0.1`, `[::1]`)
    /// outside existing links and inline code spans.
    public static func parseInlineAttributed(_ markdown: String) -> AttributedString {
        var out = (try? AttributedString(
            markdown: markdown,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        )) ?? AttributedString(markdown)
        let plain = String(out.characters)
        guard plain.contains("://"), let regex = bareHttpURLRegex else { return out }
        let ns = plain as NSString
        let matches = regex.matches(in: plain, range: NSRange(location: 0, length: ns.length))
        for match in matches {
            guard var range = Range(match.range, in: plain) else { continue }
            var token = String(plain[range])
            while let last = token.last, ".,;:!?".contains(last) {
                token.removeLast()
                range = range.lowerBound..<plain.index(before: range.upperBound)
            }
            guard !token.isEmpty,
                  let url = URL(string: token),
                  let scheme = url.scheme?.lowercased(),
                  scheme == "http" || scheme == "https",
                  let lo = AttributedString.Index(range.lowerBound, within: out),
                  let hi = AttributedString.Index(range.upperBound, within: out) else {
                continue
            }
            let span = lo..<hi
            let firstCharEnd = out.characters.index(after: lo)
            // Skip inline code spans and URLs already linked from their start (e.g. explicit `[label](url)` or
            // Foundation-autolinked URLs), while overriding broken partial autolinks inside query parameters
            // of unlinked bracketed IPv6 URLs (such as `http://[::1]:8080/app?next=https://example.com`).
            if out[lo..<firstCharEnd].runs.contains(where: { $0.link != nil })
                || out[span].runs.contains(where: { $0.inlinePresentationIntent?.contains(.code) == true }) {
                continue
            }
            out[span].link = url
        }
        return out
    }

    /// Flattens inline Markdown formatting (`**bold**`, `*italic*`, `` `code` ``, `[label](url)`)
    /// into clean plain text suitable for clipboard copy.
    public static func flattenInlineMarkdown(_ markdown: String) -> String {
        String(parseInlineAttributed(markdown).characters)
    }

    /// Assembles multiple adjacent prose blocks into a single continuous `AttributedString` with exact
    /// UTF-16 block range metadata for native macOS/iOS typography and drag-selection rendering.
    public static func buildSelectableRichText(from proseBlocks: [MarkdownTextBlock]) -> SelectableRichTextContent {
        var combined = AttributedString()
        var ranges: [SelectableBlockRange] = []
        var utf16Cursor = 0

        func appendRaw(_ s: String) {
            guard !s.isEmpty else { return }
            combined.append(AttributedString(s))
            utf16Cursor += s.utf16.count
        }

        func appendBlock(_ kind: SelectableBlockKind, prefix: String = "", markdown: String, separator: String) {
            if utf16Cursor > 0 {
                appendRaw(separator)
            }
            let start = utf16Cursor
            if !prefix.isEmpty {
                appendRaw(prefix)
            }
            let inline = parseInlineAttributed(markdown)
            let inlineLength = String(inline.characters).utf16.count
            combined.append(inline)
            utf16Cursor += inlineLength
            ranges.append(SelectableBlockRange(kind: kind, utf16Location: start, utf16Length: utf16Cursor - start))
        }

        for block in proseBlocks {
            switch block {
            case .heading(let level, let text):
                appendBlock(.heading(level), markdown: text, separator: "\n\n")
            case .paragraph(let text):
                appendBlock(.paragraph, markdown: text, separator: "\n\n")
            case .bullet(let items):
                for (index, item) in items.enumerated() {
                    appendBlock(.bulletItem, prefix: "• ", markdown: item, separator: index == 0 ? "\n\n" : "\n")
                }
            case .numbered(let items):
                for (index, item) in items.enumerated() {
                    appendBlock(.numberedItem(index + 1), prefix: "\(index + 1). ", markdown: item, separator: index == 0 ? "\n\n" : "\n")
                }
            case .quote(let text):
                appendBlock(.quote, markdown: text, separator: "\n\n")
            case .code, .rule, .table, .images:
                break
            }
        }

        return SelectableRichTextContent(
            attributed: combined,
            plainText: String(combined.characters),
            blockRanges: ranges
        )
    }

    /// Normalizes a drag-selected text fragment before writing it to the system clipboard.
    /// Converts exotic line separators and non-breaking spaces, strips zero-width artifacts and
    /// trailing per-line spaces, collapses 3+ blank lines, and trims outer blank lines while
    /// preserving meaningful leading indentation.
    public static func normalizeSelectedCopyText(_ rawSelected: String) -> String {
        guard !rawSelected.isEmpty else { return "" }
        var text = normalizeLineEndings(stripTerminalCodes(rawSelected))
        text = text.replacingOccurrences(of: "\u{00A0}", with: " ")
        for invisible in ["\u{200B}", "\u{200C}", "\u{200D}", "\u{FEFF}"] {
            text = text.replacingOccurrences(of: invisible, with: "")
        }

        var lines = text.components(separatedBy: "\n").map { line -> String in
            var end = line.endIndex
            while end > line.startIndex {
                let prev = line.index(before: end)
                if line[prev] == " " || line[prev] == "\t" {
                    end = prev
                } else {
                    break
                }
            }
            return String(line[..<end])
        }

        while let first = lines.first, first.isEmpty { lines.removeFirst() }
        while let last = lines.last, last.isEmpty { lines.removeLast() }

        var collapsed: [String] = []
        collapsed.reserveCapacity(lines.count)
        var consecutiveEmpty = 0
        for line in lines {
            if line.isEmpty {
                consecutiveEmpty += 1
                if consecutiveEmpty <= 1 { collapsed.append("") }
            } else {
                consecutiveEmpty = 0
                collapsed.append(line)
            }
        }

        return collapsed.joined(separator: "\n")
    }

    /// Normalizes an entire Markdown message into clean, readable plain text for full-bubble copy.
    public static func normalizeDocumentForCopy(_ markdown: String) -> String {
        let blocks = parseBlocks(markdown)
        var sections: [String] = []
        sections.reserveCapacity(blocks.count)

        for block in blocks {
            switch block {
            case .heading(_, let text):
                let flat = flattenInlineMarkdown(text)
                if !flat.isEmpty { sections.append(flat) }
            case .paragraph(let text):
                let flat = flattenInlineMarkdown(text)
                if !flat.isEmpty { sections.append(flat) }
            case .bullet(let items):
                let rendered = items.map { "• " + flattenInlineMarkdown($0) }.joined(separator: "\n")
                if !rendered.isEmpty { sections.append(rendered) }
            case .numbered(let items):
                let rendered = items.enumerated().map { "\($0.offset + 1). " + flattenInlineMarkdown($0.element) }.joined(separator: "\n")
                if !rendered.isEmpty { sections.append(rendered) }
            case .quote(let text):
                let rendered = flattenInlineMarkdown(text)
                    .components(separatedBy: "\n")
                    .map { "> " + $0 }
                    .joined(separator: "\n")
                if !rendered.isEmpty { sections.append(rendered) }
            case .code(_, let code):
                let cleanedCode = normalizeLineEndings(stripTerminalCodes(code))
                if !cleanedCode.isEmpty { sections.append(cleanedCode) }
            case .rule:
                sections.append("---")
            case .table(let rows):
                let rendered = rows
                    .map { row in row.map { flattenInlineMarkdown($0) }.joined(separator: "\t") }
                    .joined(separator: "\n")
                if !rendered.isEmpty { sections.append(rendered) }
            case .images(let refs):
                let captions = refs.compactMap { $0.alt.nonEmptyTrimmed }
                if !captions.isEmpty { sections.append(captions.joined(separator: "\n")) }
            }
        }

        return normalizeSelectedCopyText(sections.joined(separator: "\n\n"))
    }
}

/// Immutable parsed Markdown document prepared for continuous drag-select rendering and clipboard copy.
public struct MarkdownSelectableDocument: Sendable, Equatable {
    public var rawMarkdown: String
    public var blocks: [MarkdownTextBlock]
    public var segments: [MarkdownRenderSegment]
    public var copyText: String

    public init(markdown: String) {
        self.rawMarkdown = markdown
        let parsed = MarkdownSelectionNormalizer.parseBlocks(markdown)
        self.blocks = parsed
        self.segments = MarkdownSelectionNormalizer.segmentForContinuousSelection(blocks: parsed)
        self.copyText = MarkdownSelectionNormalizer.normalizeDocumentForCopy(markdown)
    }
}

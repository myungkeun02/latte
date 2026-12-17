import Foundation

/// Unified diff parser, line/range selection rules, hunk extractor, URL safety guard, and inline review comment batcher.
/// Range clamping and batch-send semantics adapted from Orca's Annotate AI Diff
/// (stablyai/orca, MIT: src/renderer/src/components/diff-comments/diff-comment-line-range.ts,
///  docs/site/content/docs/review/annotate-ai-diff.mdx).

public enum DiffURLSafety {
    /// Returns a URL only when its scheme is `http` or `https` (prevents `file://` or `javascript:` links).
    public static func safeWebURL(_ raw: String?) -> URL? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = url.host, !host.isEmpty else { return nil }
        return url
    }
}

public enum DiffLineKind: String, Sendable, Hashable {
    case context, addition, deletion, meta
}

public enum DiffLineSide: String, Codable, Sendable, Hashable {
    case new, old
}

public struct ParsedDiffLine: Sendable, Hashable, Identifiable {
    public var id: Int
    public var hunkIndex: Int
    public var kind: DiffLineKind
    public var oldLine: Int?
    public var newLine: Int?
    public var raw: String
    public var content: String

    public var displayLineNumber: Int? {
        kind == .deletion ? oldLine : (newLine ?? oldLine)
    }

    public var side: DiffLineSide {
        kind == .deletion ? .old : .new
    }

    public var isCommentable: Bool {
        kind != .meta && displayLineNumber != nil
    }
}

public struct ParsedDiffHunk: Sendable, Hashable, Identifiable {
    public var id: Int
    public var filePath: String
    public var header: String
    public var oldStart: Int
    public var oldCount: Int
    public var newStart: Int
    public var newCount: Int
    public var lines: [ParsedDiffLine]
    public var additions: Int
    public var deletions: Int

    public var commentableNewLines: Set<Int> {
        Set(lines.compactMap { $0.side == .new ? $0.newLine : nil })
    }

    public var commentableOldLines: Set<Int> {
        Set(lines.compactMap { $0.side == .old ? $0.oldLine : nil })
    }
}

public struct ParsedDiffFile: Sendable, Hashable, Identifiable {
    public var id: String { displayPath }
    public var oldPath: String
    public var newPath: String
    public var headers: [String]
    public var hunks: [ParsedDiffHunk]

    public var displayPath: String {
        if !newPath.isEmpty && newPath != "/dev/null" { return newPath }
        return oldPath
    }

    public var additions: Int { hunks.reduce(0) { $0 + $1.additions } }
    public var deletions: Int { hunks.reduce(0) { $0 + $1.deletions } }

    /// Builds a valid `git apply`-compatible unified diff containing only the selected hunk indices.
    public func standalonePatch(forHunkIndices indices: Set<Int>) -> String {
        let picked = hunks.filter { indices.contains($0.id) }
        guard !picked.isEmpty else { return "" }
        var out: [String] = headers
        if !out.contains(where: { $0.hasPrefix("--- ") }) {
            out.append("--- \(oldPath == "/dev/null" ? "/dev/null" : "a/\(oldPath)")")
        }
        if !out.contains(where: { $0.hasPrefix("+++ ") }) {
            out.append("+++ \(newPath == "/dev/null" ? "/dev/null" : "b/\(newPath)")")
        }
        for h in picked {
            out.append(h.header)
            for l in h.lines { out.append(l.raw) }
        }
        return out.joined(separator: "\n") + "\n"
    }
}

public enum UnifiedDiffParser {
    private static let hunkHeaderRegex = try! NSRegularExpression(pattern: #"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@"#)

    public static func parse(_ patch: String) -> [ParsedDiffFile] {
        guard !patch.isEmpty else { return [] }
        let normalized = patch.replacingOccurrences(of: "\r\n", with: "\n")
        let rawLines = normalized.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var files: [ParsedDiffFile] = []

        var curOld = ""
        var curNew = ""
        var curHeaders: [String] = []
        var curHunks: [ParsedDiffHunk] = []
        var inFile = false

        var activeHunkHeader: String?
        var activeOldStart = 0, activeOldCount = 0, activeNewStart = 0, activeNewCount = 0
        var activeOldSeen = 0, activeNewSeen = 0
        var activeOldLine = 0, activeNewLine = 0
        var activeLines: [ParsedDiffLine] = []
        var activeAdds = 0, activeDels = 0
        var globalLineId = 0

        func flushHunk() {
            guard let hdr = activeHunkHeader else { return }
            let path = (!curNew.isEmpty && curNew != "/dev/null") ? curNew : curOld
            curHunks.append(ParsedDiffHunk(
                id: curHunks.count,
                filePath: path,
                header: hdr,
                oldStart: activeOldStart,
                oldCount: activeOldCount,
                newStart: activeNewStart,
                newCount: activeNewCount,
                lines: activeLines,
                additions: activeAdds,
                deletions: activeDels
            ))
            activeHunkHeader = nil
            activeLines = []
            activeAdds = 0
            activeDels = 0
            activeOldSeen = 0
            activeNewSeen = 0
        }

        func flushFile() {
            flushHunk()
            guard inFile else { return }
            files.append(ParsedDiffFile(oldPath: curOld, newPath: curNew, headers: curHeaders, hunks: curHunks))
            curOld = ""; curNew = ""; curHeaders = []; curHunks = []; inFile = false
        }

        for line in rawLines {
            if line.hasPrefix("diff --git ") {
                flushFile()
                inFile = true
                curHeaders = [line]
                let rest = String(line.dropFirst("diff --git ".count))
                // Use the last " b/" occurrence as fallback; `---` / `+++` lines below overwrite with exact paths.
                if let range = rest.range(of: " b/", options: .backwards) {
                    curOld = String(rest[..<range.lowerBound]).replacingOccurrences(of: #"^a/"#, with: "", options: .regularExpression)
                    curNew = String(rest[range.upperBound...])
                }
                continue
            }

            // When the previous hunk's line counts are fully consumed, a new `--- ` header starts a new file (plain unified diffs without `diff --git`).
            if activeHunkHeader != nil && activeOldSeen >= activeOldCount && activeNewSeen >= activeNewCount && line.hasPrefix("--- ") {
                flushFile()
            }

            if activeHunkHeader == nil {
                if line.hasPrefix("--- ") {
                    if !inFile { inFile = true }
                    curHeaders.append(line)
                    let p = String(line.dropFirst(4)).trimmingCharacters(in: .whitespaces)
                    curOld = p.hasPrefix("a/") ? String(p.dropFirst(2)) : p
                    continue
                }
                if line.hasPrefix("+++ ") {
                    curHeaders.append(line)
                    let p = String(line.dropFirst(4)).trimmingCharacters(in: .whitespaces)
                    curNew = p.hasPrefix("b/") ? String(p.dropFirst(2)) : p
                    continue
                }
                if line.hasPrefix("rename from ") {
                    curHeaders.append(line)
                    curOld = String(line.dropFirst("rename from ".count))
                    continue
                }
                if line.hasPrefix("rename to ") {
                    curHeaders.append(line)
                    curNew = String(line.dropFirst("rename to ".count))
                    continue
                }
            }

            if line.hasPrefix("@@ "), let parsed = parseHunkHeader(line) {
                if !inFile { inFile = true }
                flushHunk()
                activeHunkHeader = line
                activeOldStart = parsed.oldStart
                activeOldCount = parsed.oldCount
                activeNewStart = parsed.newStart
                activeNewCount = parsed.newCount
                activeOldLine = parsed.oldStart
                activeNewLine = parsed.newStart
                activeOldSeen = 0
                activeNewSeen = 0
                continue
            }

            guard activeHunkHeader != nil else {
                if inFile && !line.isEmpty { curHeaders.append(line) }
                continue
            }

            globalLineId += 1
            let hunkIdx = curHunks.count
            if line.hasPrefix("\\") {
                activeLines.append(ParsedDiffLine(
                    id: globalLineId,
                    hunkIndex: hunkIdx,
                    kind: .meta,
                    oldLine: nil,
                    newLine: nil,
                    raw: line,
                    content: line
                ))
                continue
            }
            // Stop absorbing trailing lines (e.g. git format-patch "-- \n2.45.0" footers) once hunk counts are satisfied.
            guard activeOldSeen < activeOldCount || activeNewSeen < activeNewCount else { continue }
            if line.hasPrefix("+") {
                activeAdds += 1
                activeNewSeen += 1
                activeLines.append(ParsedDiffLine(
                    id: globalLineId,
                    hunkIndex: hunkIdx,
                    kind: .addition,
                    oldLine: nil,
                    newLine: activeNewLine,
                    raw: line,
                    content: String(line.dropFirst())
                ))
                activeNewLine += 1
            } else if line.hasPrefix("-") {
                activeDels += 1
                activeOldSeen += 1
                activeLines.append(ParsedDiffLine(
                    id: globalLineId,
                    hunkIndex: hunkIdx,
                    kind: .deletion,
                    oldLine: activeOldLine,
                    newLine: nil,
                    raw: line,
                    content: String(line.dropFirst())
                ))
                activeOldLine += 1
            } else if line.hasPrefix(" ") || (line.isEmpty && activeOldSeen < activeOldCount && activeNewSeen < activeNewCount) {
                // Preserve empty context lines inside a hunk (trailing whitespace stripped) while ignoring final EOF newline.
                let text = line.hasPrefix(" ") ? String(line.dropFirst()) : ""
                activeOldSeen += 1
                activeNewSeen += 1
                activeLines.append(ParsedDiffLine(
                    id: globalLineId,
                    hunkIndex: hunkIdx,
                    kind: .context,
                    oldLine: activeOldLine,
                    newLine: activeNewLine,
                    raw: line.hasPrefix(" ") ? line : " ",
                    content: text
                ))
                activeOldLine += 1
                activeNewLine += 1
            } else if !line.isEmpty && (activeOldSeen < activeOldCount || activeNewSeen < activeNewCount) {
                activeOldSeen += 1
                activeNewSeen += 1
                activeLines.append(ParsedDiffLine(
                    id: globalLineId,
                    hunkIndex: hunkIdx,
                    kind: .context,
                    oldLine: activeOldLine,
                    newLine: activeNewLine,
                    raw: " " + line,
                    content: line
                ))
                activeOldLine += 1
                activeNewLine += 1
            }
        }

        flushFile()
        return files
    }

    private static func parseHunkHeader(_ line: String) -> (oldStart: Int, oldCount: Int, newStart: Int, newCount: Int)? {
        let ns = line as NSString
        guard let m = hunkHeaderRegex.firstMatch(in: line, range: NSRange(location: 0, length: ns.length)) else { return nil }
        let oldStart = Int(ns.substring(with: m.range(at: 1))) ?? 0
        let oldCount = m.range(at: 2).location != NSNotFound ? (Int(ns.substring(with: m.range(at: 2))) ?? 1) : 1
        let newStart = Int(ns.substring(with: m.range(at: 3))) ?? 0
        let newCount = m.range(at: 4).location != NSNotFound ? (Int(ns.substring(with: m.range(at: 4))) ?? 1) : 1
        return (oldStart, oldCount, newStart, newCount)
    }
}

public struct DiffLineRange: Sendable, Hashable {
    public var startLine: Int
    public var endLine: Int
    public var side: DiffLineSide

    public init(startLine: Int, endLine: Int, side: DiffLineSide = .new) {
        self.startLine = min(startLine, endLine)
        self.endLine = max(startLine, endLine)
        self.side = side
    }

    public static func ordered(_ anchor: Int, _ focus: Int, side: DiffLineSide = .new) -> DiffLineRange {
        DiffLineRange(startLine: min(anchor, focus), endLine: max(anchor, focus), side: side)
    }

    /// Clamps drag/extend selection to contiguous commentable lines inside the same hunk
    /// (adapted from Orca's `clampFocusLineToCommentable`).
    public static func clampFocus(anchor: Int, focus: Int, commentable: Set<Int>) -> Int {
        guard focus != anchor else { return focus }
        let step = focus > anchor ? 1 : -1
        var reachable = anchor
        var line = anchor + step
        while step > 0 ? line <= focus : line >= focus {
            if !commentable.contains(line) { break }
            reachable = line
            line += step
        }
        return reachable
    }

    public func anchorLabel(file: String) -> String {
        let span = startLine == endLine ? "\(startLine)" : "\(startLine)-\(endLine)"
        return side == .old ? "\(file):\(span) (삭제 줄)" : "\(file):\(span)"
    }
}

public struct DiffAnnotation: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var filePath: String
    public var side: DiffLineSide
    public var startLine: Int
    public var endLine: Int
    public var codeExcerpt: String
    public var comment: String
    public var resolved: Bool
    public var sent: Bool
    public var createdAt: Date

    public init(
        id: String = UUID().uuidString,
        filePath: String,
        side: DiffLineSide = .new,
        startLine: Int,
        endLine: Int,
        codeExcerpt: String,
        comment: String,
        resolved: Bool = false,
        sent: Bool = false,
        createdAt: Date = .now
    ) {
        self.id = id
        self.filePath = filePath
        self.side = side
        self.startLine = min(startLine, endLine)
        self.endLine = max(startLine, endLine)
        self.codeExcerpt = codeExcerpt
        self.comment = comment
        self.resolved = resolved
        self.sent = sent
        self.createdAt = createdAt
    }

    public var anchorLabel: String {
        DiffLineRange(startLine: startLine, endLine: endLine, side: side).anchorLabel(file: filePath)
    }
}

public enum DiffAnnotationFormatter {
    /// Composes one line-anchored Markdown batch prompt from unsent & unresolved inline diff comments
    /// (set `includeSent: true` to explicitly re-send unresolved comments).
    public static func formatBatch(_ annotations: [DiffAnnotation], extraNote: String? = nil, includeSent: Bool = false) -> String {
        let active = annotations
            .filter { !$0.resolved && (includeSent || !$0.sent) && !$0.comment.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            .sorted { ($0.filePath, $0.startLine, $0.endLine, $0.createdAt) < ($1.filePath, $1.startLine, $1.endLine, $1.createdAt) }
        guard !active.isEmpty else { return "" }

        var sections: [String] = [
            "아래 인라인 Diff 리뷰 코멘트 \(active.count)건을 한 번에 반영해 주세요. 각 `file:line` 위치를 확인하고 수정한 뒤 테스트로 검증해 주세요."
        ]
        for (idx, item) in active.enumerated() {
            var block = ["\(idx + 1). `\(item.anchorLabel)`"]
            let excerpt = item.codeExcerpt.trimmingCharacters(in: .newlines)
            if !excerpt.isEmpty {
                let clipped = excerpt.split(separator: "\n", omittingEmptySubsequences: false).prefix(12).joined(separator: "\n")
                let fence = markdownFence(for: clipped)
                block.append("\(fence)diff\n\(clipped)\n\(fence)")
            }
            let note = item.comment.trimmingCharacters(in: .whitespacesAndNewlines)
            let quoted = note.split(separator: "\n", omittingEmptySubsequences: false).map { "> \($0)" }.joined(separator: "\n")
            block.append(quoted)
            sections.append(block.joined(separator: "\n"))
        }
        if let extra = extraNote?.trimmingCharacters(in: .whitespacesAndNewlines), !extra.isEmpty {
            sections.append("추가 메모: \(extra)")
        }
        return sections.joined(separator: "\n\n")
    }

    private static func markdownFence(for content: String) -> String {
        var maxRun = 0
        var run = 0
        for ch in content {
            if ch == "`" {
                run += 1
                if run > maxRun { maxRun = run }
            } else {
                run = 0
            }
        }
        return String(repeating: "`", count: max(3, maxRun + 1))
    }
}

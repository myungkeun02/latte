import SwiftUI
import StudioCore

// MARK: - #5A Annotate AI Diff (inline single/multi-line comments → 1-batch send to agent)

/// Interactive unified diff viewer supporting single-line and multi-line hunk annotations.
/// Adapted from Orca's Annotate AI Diff loop (stablyai/orca, MIT: docs/site/content/docs/review/annotate-ai-diff.mdx).
/// Code lines scroll horizontally independently so inline composers and comment cards never clip off-screen.
struct AnnotatablePatchView: View {
    @Environment(DevStore.self) private var dev
    var sessionId: String
    var parsedFile: ParsedDiffFile

    @State private var anchorLine: Int?
    @State private var anchorHunk: Int?
    @State private var anchorSide: DiffLineSide = .new
    @State private var activeRange: DiffLineRange?
    @State private var draftComment = ""
    @State private var editingAnnotationId: String?
    @State private var editDraft = ""
    @State private var latteQuestion: LatteQuestion?
    @State private var softWrap = false
    @State private var containerWidth: CGFloat = 0
    @State private var previousFile: ParsedDiffFile?
    @State private var gutterRects: [Int: [String: GutterLineRect]] = [:]
    @State private var dragOrigin: GutterDragOrigin?
    @State private var recoveredDrafts: [RecoveredDraft] = []
    @State private var recoveryTimerTask: Task<Void, Never>?

    private struct GutterLineRect: Equatable {
        var line: Int
        var side: DiffLineSide
        var minY: CGFloat
        var maxY: CGFloat
    }

    private struct GutterDragOrigin: Equatable {
        var hunkId: Int
        var line: Int
        var side: DiffLineSide
    }

    private struct RecoveredDraft: Identifiable, Equatable {
        let id = UUID()
        let range: DiffLineRange
        let comment: String
        let reason: String
    }

    private var filePath: String { parsedFile.displayPath }
    private var fileAnnotations: [DiffAnnotation] {
        dev.annotations(for: sessionId).filter { $0.filePath == filePath }
    }

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 8) {
            latteAskHeader
            if let recovery = recoveredDrafts.first {
                draftRecoveryBanner(recovery)
            }
            if parsedFile.hunks.isEmpty {
                Text("표시할 변경 블록이 없어요.").font(.caption).foregroundStyle(.secondary)
            } else {
                ForEach(parsedFile.hunks) { hunk in
                    hunkSection(hunk)
                }
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { _, w in
            if w > 0, abs(w - containerWidth) > 1 { containerWidth = w }
        }
        .onAppear { previousFile = parsedFile }
        .onDisappear { recoveryTimerTask?.cancel(); recoveryTimerTask = nil }
        .onChange(of: parsedFile.hunks) { _, _ in
            remapActiveDraftIfNeeded()
        }
        .latteAsk($latteQuestion)
    }

    private func remapActiveDraftIfNeeded() {
        defer { previousFile = parsedFile }
        guard let oldFile = previousFile, let currentRange = activeRange else { return }
        if let remapped = DiffDraftRemapper.remapRange(oldFile: oldFile, newFile: parsedFile, range: currentRange) {
            activeRange = remapped.range
            anchorHunk = remapped.hunkId
            anchorLine = remapped.range.startLine
            anchorSide = remapped.range.side
        } else {
            let trimmed = draftComment.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                enqueueDraftRecovery(range: currentRange, comment: draftComment, reason: "선택한 줄이 변경되어 작성 중이던 메모를 보관했어요.")
            }
            clearSelection()
        }
    }

    private func enqueueDraftRecovery(range: DiffLineRange, comment: String, reason: String) {
        let entry = RecoveredDraft(range: range, comment: comment, reason: reason)
        recoveredDrafts.insert(entry, at: 0)
        scheduleDraftRecoveryDismiss(for: entry.id)
    }

    private func scheduleDraftRecoveryDismiss(for id: UUID) {
        recoveryTimerTask?.cancel()
        recoveryTimerTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(12))
            guard !Task.isCancelled else { return }
            withAnimation(.snappy) {
                recoveredDrafts.removeAll { $0.id == id }
            }
            if let next = recoveredDrafts.first {
                scheduleDraftRecoveryDismiss(for: next.id)
            }
        }
    }

    private func draftRecoveryBanner(_ recovery: RecoveredDraft) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "arrow.uturn.backward.circle.fill")
                .foregroundStyle(.orange)
            Text(recovery.reason)
                .font(.caption2)
                .lineLimit(2)
            Spacer(minLength: 4)
            Button("복원") {
                Haptics.tap()
                restoreDraftRecovery(recovery)
            }
            .buttonStyle(.glassProminent)
            .tint(.orange)
            .controlSize(.mini)
            Button("닫기") {
                dismissDraftRecovery(recovery.id)
            }
            .buttonStyle(.glass)
            .controlSize(.mini)
        }
        .padding(8)
        .background(Color.orange.opacity(0.1), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    private func restoreDraftRecovery(_ recovery: RecoveredDraft) {
        dismissDraftRecovery(recovery.id)
        if let hunk = parsedFile.hunks.first(where: { h in
            let lines = recovery.range.side == .new ? h.commentableNewLines : h.commentableOldLines
            return lines.contains(recovery.range.startLine)
        }) ?? parsedFile.hunks.first,
           let firstCommentable = hunk.lines.first(where: { $0.isCommentable && $0.side == recovery.range.side }) ?? hunk.lines.first(where: \.isCommentable),
           let fallbackLine = firstCommentable.displayLineNumber {
            let validLines = recovery.range.side == .new ? hunk.commentableNewLines : hunk.commentableOldLines
            let targetRange = validLines.contains(recovery.range.startLine)
                ? recovery.range
                : DiffLineRange(startLine: fallbackLine, endLine: fallbackLine, side: firstCommentable.side)
            anchorHunk = hunk.id
            anchorLine = targetRange.startLine
            anchorSide = targetRange.side
            activeRange = targetRange
            draftComment = recovery.comment
        } else {
            let note = DiffAnnotation(
                filePath: filePath,
                side: recovery.range.side,
                startLine: recovery.range.startLine,
                endLine: recovery.range.endLine,
                codeExcerpt: "",
                comment: recovery.comment.trimmingCharacters(in: .whitespacesAndNewlines)
            )
            dev.addAnnotation(note, to: sessionId)
        }
    }

    private func dismissDraftRecovery(_ id: UUID) {
        recoveryTimerTask?.cancel()
        recoveryTimerTask = nil
        withAnimation(.snappy) {
            recoveredDrafts.removeAll { $0.id == id }
        }
        if let next = recoveredDrafts.first {
            scheduleDraftRecoveryDismiss(for: next.id)
        }
    }

    // MARK: Latte inline ask

    private var latteAskHeader: some View {
        let open = fileAnnotations.filter { !$0.resolved }
        return HStack(spacing: 8) {
            Text("+\(parsedFile.additions)").foregroundStyle(.green)
            Text("−\(parsedFile.deletions)").foregroundStyle(.red)
            if !open.isEmpty {
                Pill(text: "코멘트 \(open.count)", symbol: "text.bubble", tint: .orange)
            }
            Spacer(minLength: 4)
            Button {
                withAnimation(.snappy) { softWrap.toggle() }
            } label: {
                Label("줄바꿈", systemImage: "text.word.spacing")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(softWrap ? AnyShapeStyle(Color.accentColor) : AnyShapeStyle(.secondary))
            }
            .buttonStyle(.glass)
            .controlSize(.mini)
            .accessibilityLabel(softWrap ? "자동 줄바꿈 끄기" : "자동 줄바꿈 켜기")
            .help("긴 코드 줄 자동 줄바꿈 토글")
            Button {
                Haptics.tap()
                latteQuestion = LatteQuestion(
                    text: open.isEmpty
                        ? "이 파일의 변경 내용을 리뷰해 줘. 위험한 부분과 빠진 테스트가 있으면 짚어 줘."
                        : "이 파일의 변경 내용과 남은 리뷰 코멘트를 보고, 코멘트별로 어떻게 고치면 좋을지 정리해 줘.",
                    context: latteContext(openNotes: open),
                    title: "변경 리뷰"
                )
            } label: {
                Label("라떼에게 묻기", systemImage: "sparkles")
                    .font(.caption2.weight(.semibold))
            }
            .buttonStyle(.glass)
            .controlSize(.mini)
            .help("이 파일의 변경과 남은 코멘트를 라떼에게 물어봐요")
        }
        .font(.caption2.monospaced().weight(.semibold))
        .padding(.horizontal, 2)
    }

    /// File path, change stats, unresolved annotations and a clipped excerpt of the patch.
    private func latteContext(openNotes: [DiffAnnotation]) -> String {
        var lines: [String] = [
            "화면: 개발 세션 변경(diff) 리뷰",
            "세션: \(dev.session(sessionId)?.title ?? sessionId)",
            "파일: \(filePath)",
            "변경: +\(parsedFile.additions) −\(parsedFile.deletions) · 블록 \(parsedFile.hunks.count)개",
        ]
        if !openNotes.isEmpty {
            lines.append("해결되지 않은 코멘트 \(openNotes.count)개:")
            for note in openNotes.prefix(20) {
                lines.append("- \(note.anchorLabel): \(note.comment)")
            }
        }
        let excerpt = parsedFile.hunks.lazy
            .flatMap { h in [h.header] + h.lines.map(\.raw) }
            .prefix(160)
            .joined(separator: "\n")
        if !excerpt.isEmpty {
            lines.append("변경 발췌:")
            lines.append(excerpt)
        }
        return lines.joined(separator: "\n")
    }

    private func hunkSection(_ hunk: ParsedDiffHunk) -> some View {
        let notesByEnd = Dictionary(grouping: fileAnnotations) { "\($0.side.rawValue):\($0.endLine)" }
        let notedNewLines = Set(fileAnnotations.filter { $0.side == .new }.flatMap { min($0.startLine, $0.endLine)...max($0.startLine, $0.endLine) })
        let notedOldLines = Set(fileAnnotations.filter { $0.side == .old }.flatMap { min($0.startLine, $0.endLine)...max($0.startLine, $0.endLine) })

        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Text(hunk.header)
                    .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                    .foregroundStyle(.purple)
                    .lineLimit(1)
                Spacer()
                if anchorHunk == hunk.id, let r = activeRange {
                    Text(r.anchorLabel(file: filePath))
                        .font(.caption2.monospaced().weight(.semibold))
                        .foregroundStyle(.indigo)
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(Color.purple.opacity(0.08))

            if softWrap {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(hunk.lines) { line in
                        let hasNote = lineHasNote(line, notedNew: notedNewLines, notedOld: notedOldLines)
                        diffLineRow(line, hunk: hunk, hasNote: hasNote, wrapped: true)
                        inlineCards(after: line, hunk: hunk, notesByEnd: notesByEnd)
                    }
                }
            } else {
                // Hunk-level shared horizontal scroll: contiguous code lines scroll together with aligned line numbers,
                // while inline composers and annotation cards stay pinned to the container width.
                let segments = hunkSegments(hunk, notesByEnd: notesByEnd)
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(segments) { seg in
                        if !seg.lines.isEmpty {
                            ScrollView(.horizontal, showsIndicators: true) {
                                VStack(alignment: .leading, spacing: 0) {
                                    ForEach(seg.lines) { line in
                                        let hasNote = lineHasNote(line, notedNew: notedNewLines, notedOld: notedOldLines)
                                        diffLineRow(line, hunk: hunk, hasNote: hasNote, wrapped: false)
                                    }
                                }
                                .frame(minWidth: max(0, containerWidth), alignment: .leading)
                            }
                        }
                        if let trailing = seg.trailingLine {
                            inlineCards(after: trailing, hunk: hunk, notesByEnd: notesByEnd)
                        }
                    }
                }
            }
        }
        .coordinateSpace(name: "diffHunk-\(hunk.id)")
        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.primary.opacity(0.04)))
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    private struct HunkSegment: Identifiable {
        var id: String
        var lines: [ParsedDiffLine]
        var trailingLine: ParsedDiffLine?
    }

    private func lineHasNote(_ line: ParsedDiffLine, notedNew: Set<Int>, notedOld: Set<Int>) -> Bool {
        line.displayLineNumber.map { n in
            line.side == .new ? notedNew.contains(n) : notedOld.contains(n)
        } ?? false
    }

    private func hasTrailingInlineUI(after line: ParsedDiffLine, hunk: ParsedDiffHunk, notesByEnd: [String: [DiffAnnotation]]) -> Bool {
        if let r = activeRange, anchorHunk == hunk.id, line.side == r.side, line.displayLineNumber == r.endLine {
            return true
        }
        if let n = line.displayLineNumber, let notes = notesByEnd["\(line.side.rawValue):\(n)"], !notes.isEmpty {
            return true
        }
        return false
    }

    private func hunkSegments(_ hunk: ParsedDiffHunk, notesByEnd: [String: [DiffAnnotation]]) -> [HunkSegment] {
        var out: [HunkSegment] = []
        var buf: [ParsedDiffLine] = []
        for line in hunk.lines {
            buf.append(line)
            if hasTrailingInlineUI(after: line, hunk: hunk, notesByEnd: notesByEnd) {
                out.append(HunkSegment(id: "s-\(line.id)", lines: buf, trailingLine: line))
                buf = []
            }
        }
        if !buf.isEmpty {
            out.append(HunkSegment(id: "s-tail-\(buf[0].id)", lines: buf, trailingLine: nil))
        }
        return out
    }

    @ViewBuilder
    private func inlineCards(after line: ParsedDiffLine, hunk: ParsedDiffHunk, notesByEnd: [String: [DiffAnnotation]]) -> some View {
        if let r = activeRange, anchorHunk == hunk.id, line.side == r.side, line.displayLineNumber == r.endLine {
            inlineComposer(range: r, hunk: hunk)
        }
        if let n = line.displayLineNumber, let notes = notesByEnd["\(line.side.rawValue):\(n)"] {
            ForEach(notes) { note in
                inlineAnnotationCard(note)
            }
        }
    }

    private func diffLineRow(_ line: ParsedDiffLine, hunk: ParsedDiffHunk, hasNote: Bool, wrapped: Bool) -> some View {
        let inRange = isLineSelected(line, hunkId: hunk.id)
        return HStack(alignment: wrapped ? .top : .center, spacing: 0) {
            if line.isCommentable, let num = line.displayLineNumber {
                Button {
                    tapLine(num, side: line.side, hunk: hunk)
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: inRange ? "checkmark.circle.fill" : (hasNote ? "text.bubble.fill" : "plus.circle"))
                            .font(.system(size: 11))
                            .foregroundStyle(inRange ? Color.indigo : (hasNote ? Color.orange : Color.secondary.opacity(0.7)))
                        Text(line.oldLine.map(String.init) ?? "")
                            .frame(width: 26, alignment: .trailing)
                            .foregroundStyle(.tertiary)
                        Text(line.newLine.map(String.init) ?? "")
                            .frame(width: 26, alignment: .trailing)
                            .foregroundStyle(.secondary)
                    }
                    .font(.system(size: 10, design: .monospaced))
                    .padding(.horizontal, 4)
                    #if os(iOS)
                    .frame(minHeight: 28)
                    #else
                    .frame(minHeight: 22)
                    #endif
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .onGeometryChange(for: CGRect.self) { proxy in
                    proxy.frame(in: .named("diffHunk-\(hunk.id)"))
                } action: { _, rect in
                    guard rect.height > 0 else { return }
                    let key = "\(line.side.rawValue):\(num)"
                    let next = GutterLineRect(line: num, side: line.side, minY: rect.minY, maxY: rect.maxY)
                    if gutterRects[hunk.id]?[key] != next {
                        gutterRects[hunk.id, default: [:]][key] = next
                    }
                }
                .gesture(gutterDragGesture(line: num, side: line.side, hunk: hunk))
                .accessibilityLabel("줄 \(num)에 인라인 코멘트 달기")
                .help("클릭하거나 드래그해 줄 \(num)에 인라인 코멘트 달기")
            } else {
                Spacer().frame(width: 72)
            }

            if wrapped {
                Text(line.raw.isEmpty ? " " : line.raw)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(lineColor(line.kind))
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.vertical, 3)
                    .padding(.trailing, 8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
            } else {
                Text(line.raw.isEmpty ? " " : line.raw)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(lineColor(line.kind))
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                    .padding(.vertical, 3)
                    .padding(.trailing, 12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
            }
        }
        .background(inRange ? Color.indigo.opacity(0.18) : lineBackground(line.kind))
    }

    private func inlineComposer(range: DiffLineRange, hunk: ParsedDiffHunk) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "text.bubble.fill").foregroundStyle(.indigo)
                Text(range.anchorLabel(file: filePath))
                    .font(.caption.monospaced().weight(.semibold))
                    .lineLimit(1)
                Spacer(minLength: 4)
                Text("줄 번호 드래그·탭으로 범위 확장")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            TextField("이 줄에 남길 리뷰 메모를 적어 주세요…", text: $draftComment, axis: .vertical)
                .textFieldStyle(.roundedBorder)
                .font(.caption)
                .lineLimit(2...5)
                .onSubmit { saveDraft(range: range, hunk: hunk) }
            HStack(spacing: 8) {
                Button("메모 저장", systemImage: "checkmark") {
                    saveDraft(range: range, hunk: hunk)
                }
                .buttonStyle(.glassProminent)
                .controlSize(.small)
                .disabled(draftComment.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                Button("취소") { clearSelection() }
                    .buttonStyle(.glass)
                    .controlSize(.small)
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.indigo.opacity(0.08))
        .overlay(Rectangle().frame(height: 1).foregroundStyle(Color.indigo.opacity(0.25)), alignment: .top)
    }

    private func inlineAnnotationCard(_ note: DiffAnnotation) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: note.resolved ? "checkmark.circle.fill" : "text.bubble.fill")
                    .font(.caption)
                    .foregroundStyle(note.resolved ? .green : .orange)
                Text(note.anchorLabel)
                    .font(.caption2.monospaced().weight(.semibold))
                    .lineLimit(1)
                    .truncationMode(.head)
                if note.sent {
                    Pill(text: "전송됨", tint: .blue)
                }
                if note.resolved {
                    Pill(text: "해결됨", tint: .green)
                }
                Spacer(minLength: 4)
                Button {
                    dev.toggleResolveAnnotation(note.id, in: sessionId)
                } label: {
                    Text(note.resolved ? "다시 열기" : "해결")
                        .font(.caption2.weight(.semibold))
                }
                .buttonStyle(.glass)
                .controlSize(.mini)
                Button {
                    editingAnnotationId = note.id
                    editDraft = note.comment
                } label: {
                    Image(systemName: "pencil").font(.caption2)
                        .frame(minWidth: 28, minHeight: 28)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("코멘트 수정")
                Button(role: .destructive) {
                    dev.removeAnnotation(note.id, in: sessionId)
                } label: {
                    Image(systemName: "trash").font(.caption2).foregroundStyle(.secondary)
                        .frame(minWidth: 28, minHeight: 28)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("코멘트 삭제")
            }
            if editingAnnotationId == note.id {
                HStack(spacing: 6) {
                    TextField("메모 수정", text: $editDraft, axis: .vertical)
                        .textFieldStyle(.roundedBorder)
                        .font(.caption)
                    Button("저장") {
                        let clean = editDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !clean.isEmpty && clean != note.comment {
                            dev.updateAnnotation(note.id, in: sessionId, comment: clean)
                        }
                        editingAnnotationId = nil
                    }
                    .buttonStyle(.glassProminent)
                    .controlSize(.mini)
                    Button("취소") {
                        editingAnnotationId = nil
                    }
                    .buttonStyle(.glass)
                    .controlSize(.mini)
                }
            } else {
                Text(note.comment)
                    .font(.caption)
                    .foregroundStyle(note.resolved ? .secondary : .primary)
                    .strikethrough(note.resolved)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(note.resolved ? Color.green.opacity(0.06) : Color.orange.opacity(0.09))
        .overlay(Rectangle().frame(width: 3).foregroundStyle(note.resolved ? Color.green : Color.orange), alignment: .leading)
    }

    private func gutterDragGesture(line: Int, side: DiffLineSide, hunk: ParsedDiffHunk) -> some Gesture {
        DragGesture(minimumDistance: 6, coordinateSpace: .named("diffHunk-\(hunk.id)"))
            .onChanged { value in
                if dragOrigin == nil {
                    dragOrigin = GutterDragOrigin(hunkId: hunk.id, line: line, side: side)
                    anchorLine = line
                    anchorHunk = hunk.id
                    anchorSide = side
                    activeRange = DiffLineRange(startLine: line, endLine: line, side: side)
                }
                guard let origin = dragOrigin, origin.hunkId == hunk.id else { return }
                let targetLine = hitTestGutterLine(y: value.location.y, hunkId: hunk.id, side: origin.side) ?? origin.line
                let commentable = origin.side == .new ? hunk.commentableNewLines : hunk.commentableOldLines
                let clamped = DiffLineRange.clampFocus(anchor: origin.line, focus: targetLine, commentable: commentable)
                let nextRange = DiffLineRange.ordered(origin.line, clamped, side: origin.side)
                if activeRange != nextRange {
                    activeRange = nextRange
                }
            }
            .onEnded { _ in
                dragOrigin = nil
                Haptics.tap()
            }
    }

    private func hitTestGutterLine(y: CGFloat, hunkId: Int, side: DiffLineSide) -> Int? {
        guard let map = gutterRects[hunkId] else { return nil }
        let candidates = map.values.filter { $0.side == side }.sorted { $0.minY < $1.minY }
        guard !candidates.isEmpty else { return nil }
        if let exact = candidates.first(where: { y >= $0.minY && y <= $0.maxY }) {
            return exact.line
        }
        if let first = candidates.first, y < first.minY { return first.line }
        if let last = candidates.last, y > last.maxY { return last.line }
        return candidates.min(by: { abs(($0.minY + $0.maxY) * 0.5 - y) < abs(($1.minY + $1.maxY) * 0.5 - y) })?.line
    }

    private func tapLine(_ lineNumber: Int, side: DiffLineSide, hunk: ParsedDiffHunk) {
        if let a = anchorLine, anchorHunk == hunk.id, anchorSide == side {
            if a == lineNumber && activeRange?.startLine == lineNumber && activeRange?.endLine == lineNumber {
                clearSelection()
                return
            }
            let commentable = side == .new ? hunk.commentableNewLines : hunk.commentableOldLines
            let clamped = DiffLineRange.clampFocus(anchor: a, focus: lineNumber, commentable: commentable)
            activeRange = DiffLineRange.ordered(a, clamped, side: side)
        } else {
            anchorLine = lineNumber
            anchorHunk = hunk.id
            anchorSide = side
            activeRange = DiffLineRange(startLine: lineNumber, endLine: lineNumber, side: side)
            draftComment = ""
        }
    }

    private func saveDraft(range: DiffLineRange, hunk: ParsedDiffHunk) {
        let trimmed = draftComment.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let excerpt = hunk.lines
            .filter { line in
                guard line.side == range.side, let n = line.displayLineNumber else { return false }
                return n >= range.startLine && n <= range.endLine
            }
            .map(\.raw)
            .joined(separator: "\n")
        let note = DiffAnnotation(
            filePath: filePath,
            side: range.side,
            startLine: range.startLine,
            endLine: range.endLine,
            codeExcerpt: excerpt,
            comment: trimmed
        )
        dev.addAnnotation(note, to: sessionId)
        Haptics.tap()
        clearSelection()
    }

    private func clearSelection() {
        anchorLine = nil
        anchorHunk = nil
        activeRange = nil
        draftComment = ""
    }

    private func isLineSelected(_ line: ParsedDiffLine, hunkId: Int) -> Bool {
        guard anchorHunk == hunkId, let r = activeRange, line.side == r.side, let n = line.displayLineNumber else { return false }
        return n >= r.startLine && n <= r.endLine
    }

    private func lineColor(_ kind: DiffLineKind) -> Color {
        switch kind {
        case .addition: .green
        case .deletion: .red
        case .meta: .purple
        case .context: .primary
        }
    }

    private func lineBackground(_ kind: DiffLineKind) -> Color {
        switch kind {
        case .addition: Color.green.opacity(0.08)
        case .deletion: Color.red.opacity(0.08)
        default: .clear
        }
    }
}

/// Sticky bottom bar collecting unsent inline diff comments into one batch send, with expandable list
/// so orphaned comments (whose lines changed or committed) can still be reviewed, resolved, or cleared.
struct DiffAnnotationBatchBar: View {
    @Environment(DevStore.self) private var dev
    var sessionId: String
    var visibleAnchors: Set<String> = []
    var diffLoaded: Bool = false
    @State private var targetModel = ""
    @State private var sending = false
    @State private var showList = false
    @State private var confirmClearAll = false
    @State private var toastMessage: String?
    @State private var toastError = false
    @State private var recoveryQueue: [FailedSubmitRecovery] = []
    @State private var recoveryDismissTask: Task<Void, Never>?

    private struct FailedSubmitRecovery: Identifiable, Equatable {
        let id = UUID()
        let annotations: [DiffAnnotation]
        let targetModel: String
        let includeSent: Bool
        let reason: String
    }

    var body: some View {
        let all = dev.annotations(for: sessionId)
        let unsent = all.filter { !$0.resolved && !$0.sent }
        let sentOpen = all.filter { !$0.resolved && $0.sent }
        if !all.isEmpty || !recoveryQueue.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                if let failed = recoveryQueue.first {
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(.orange)
                        VStack(alignment: .leading, spacing: 1) {
                            Text("코멘트 \(failed.annotations.count)건 전송 실패")
                                .font(.caption2.weight(.semibold))
                            Text(failed.reason)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .lineLimit(2)
                        }
                        Spacer(minLength: 4)
                        Button("복원") {
                            Haptics.tap()
                            restoreFailedSubmit(failed)
                        }
                        .buttonStyle(.glassProminent)
                        .tint(.orange)
                        .controlSize(.mini)
                        Button("닫기") {
                            dismissRecovery(failed.id)
                        }
                        .buttonStyle(.glass)
                        .controlSize(.mini)
                    }
                    .padding(8)
                    .background(Color.orange.opacity(0.1), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }

                if !all.isEmpty {
                    HStack(spacing: 6) {
                        Image(systemName: "text.bubble.fill").foregroundStyle(unsent.isEmpty ? .green : .indigo)
                        Text(statusTitle(total: all.count, unsent: unsent.count, sentOpen: sentOpen.count))
                            .font(.caption.weight(.semibold))
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        Button {
                            withAnimation(.snappy) { showList.toggle() }
                        } label: {
                            Label(showList ? "접기" : "목록 (\(all.count))", systemImage: showList ? "chevron.down" : "chevron.up")
                                .font(.caption2.weight(.semibold))
                        }
                        .buttonStyle(.glass)
                        .controlSize(.mini)
                    }
                }

                if let toastMessage {
                    HStack(spacing: 6) {
                        Image(systemName: toastError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                            .foregroundStyle(toastError ? .orange : .green)
                        Text(toastMessage).font(.caption2)
                        Spacer()
                    }
                }

                if showList {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(all) { note in
                                let anchorKey = "\(note.filePath)|\(note.side.rawValue)|\(note.endLine)"
                                let outdated = (diffLoaded || !visibleAnchors.isEmpty) && !visibleAnchors.contains(anchorKey)
                                HStack(alignment: .top, spacing: 6) {
                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 4) {
                                            Text(note.anchorLabel).font(.caption2.monospaced().weight(.semibold)).lineLimit(1)
                                            if note.sent { Pill(text: "전송됨", tint: .blue) }
                                            if outdated { Pill(text: "줄 변경됨", tint: .secondary) }
                                            if note.resolved { Pill(text: "해결됨", tint: .green) }
                                        }
                                        Text(note.comment).font(.caption2).foregroundStyle(.secondary).lineLimit(2)
                                    }
                                    Spacer(minLength: 4)
                                    Button(note.resolved ? "열기" : "해결") {
                                        dev.toggleResolveAnnotation(note.id, in: sessionId)
                                    }
                                    .buttonStyle(.glass).controlSize(.mini)
                                    Button(role: .destructive) {
                                        dev.removeAnnotation(note.id, in: sessionId)
                                    } label: {
                                        Image(systemName: "trash").font(.caption2)
                                            .frame(minWidth: 28, minHeight: 28)
                                            .contentShape(.rect)
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel("코멘트 삭제")
                                }
                                .padding(6)
                                .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 8))
                            }
                        }
                    }
                    .frame(maxHeight: 160)

                    HStack(spacing: 8) {
                        if !unsent.isEmpty || !sentOpen.isEmpty {
                            Button("모두 해결") { dev.resolveAllAnnotations(for: sessionId) }
                                .buttonStyle(.glass).controlSize(.mini)
                        }
                        Button("모두 비우기", role: .destructive) { confirmClearAll = true }
                            .buttonStyle(.glass).controlSize(.mini)
                        Spacer()
                    }
                }

                if !unsent.isEmpty || !sentOpen.isEmpty {
                    let participants = dev.session(sessionId)?.participants ?? []
                    HStack(spacing: 8) {
                        if participants.count > 1 {
                            Picker("대상 AI", selection: $targetModel) {
                                Text("기본 AI").tag("")
                                ForEach(participants, id: \.self) { m in
                                    Text(dev.model(m)?.chipLabel ?? m).tag(m)
                                }
                            }
                            .pickerStyle(.menu)
                            .controlSize(.small)
                        }
                        Spacer()
                        if !unsent.isEmpty {
                            Button {
                                Task { await submitBatch(includeSent: false) }
                            } label: {
                                Label(sending ? "보내는 중…" : "미전송 \(unsent.count)건 한 번에 보내기", systemImage: "paperplane.fill")
                            }
                            .buttonStyle(.glassProminent)
                            .tint(.indigo)
                            .controlSize(.small)
                            .disabled(sending)
                        } else if !sentOpen.isEmpty {
                            Button {
                                Task { await submitBatch(includeSent: true) }
                            } label: {
                                Label(sending ? "보내는 중…" : "미해결 \(sentOpen.count)건 다시 보내기", systemImage: "arrow.clockwise")
                            }
                            .buttonStyle(.glass)
                            .controlSize(.small)
                            .disabled(sending)
                        }
                    }
                    .onChange(of: participants) { _, next in
                        if !targetModel.isEmpty && !next.contains(targetModel) { targetModel = "" }
                    }
                }
            }
            .padding(10)
            .card(cornerRadius: 12, tint: unsent.isEmpty ? .green : .indigo)
            .onDisappear { recoveryDismissTask?.cancel(); recoveryDismissTask = nil }
            .confirmationDialog("인라인 코멘트 모두 비우기", isPresented: $confirmClearAll, titleVisibility: .visible) {
                Button("모두 삭제 (\(all.count)건)", role: .destructive) {
                    dev.clearAnnotations(for: sessionId)
                }
                Button("취소", role: .cancel) {}
            } message: {
                Text(unsent.isEmpty ? "저장된 인라인 코멘트 \(all.count)건을 모두 지워요." : "아직 보내지 않은 코멘트 \(unsent.count)건을 포함해 총 \(all.count)건을 모두 지워요.")
            }
        }
    }

    private func statusTitle(total: Int, unsent: Int, sentOpen: Int) -> String {
        if unsent > 0 && sentOpen > 0 { return "미전송 \(unsent)건 · 전송됨 \(sentOpen)건" }
        if unsent > 0 { return "미전송 코멘트 \(unsent)건 대기 중" }
        if sentOpen > 0 { return "전송된 코멘트 \(sentOpen)건 확인 대기 중" }
        return "인라인 코멘트 \(total)건 모두 해결됨"
    }

    private func submitBatch(includeSent: Bool) async {
        sending = true
        let all = dev.annotations(for: sessionId)
        let attempted = includeSent ? all.filter { !$0.resolved } : all.filter { !$0.resolved && !$0.sent }
        let participants = dev.session(sessionId)?.participants ?? []
        let validTarget = !targetModel.isEmpty && participants.contains(targetModel) ? targetModel : ""
        let targets = validTarget.isEmpty ? [] : [validTarget]
        let ok = await dev.sendDiffAnnotations(sessionId, targets: targets, includeSent: includeSent)
        sending = false
        if ok {
            Haptics.success()
            toastMessage = "에이전트에게 보냈어요."
            toastError = false
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(2.5))
                if toastMessage == "에이전트에게 보냈어요." { toastMessage = nil }
            }
        } else {
            let reason = dev.error ?? "연결을 확인해 주세요."
            toastMessage = nil
            toastError = false
            if !attempted.isEmpty {
                let entry = FailedSubmitRecovery(
                    annotations: attempted,
                    targetModel: validTarget,
                    includeSent: includeSent,
                    reason: reason
                )
                recoveryQueue.insert(entry, at: 0)
                scheduleRecoveryDismiss(for: entry.id)
            } else {
                toastMessage = reason
                toastError = true
            }
        }
    }

    private func scheduleRecoveryDismiss(for id: UUID) {
        recoveryDismissTask?.cancel()
        recoveryDismissTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(12))
            guard !Task.isCancelled else { return }
            withAnimation(.snappy) {
                recoveryQueue.removeAll { $0.id == id }
            }
            if let next = recoveryQueue.first {
                scheduleRecoveryDismiss(for: next.id)
            }
        }
    }

    private func restoreFailedSubmit(_ entry: FailedSubmitRecovery) {
        dismissRecovery(entry.id)
        let existingIds = Set(dev.annotations(for: sessionId).map(\.id))
        for note in entry.annotations where !existingIds.contains(note.id) {
            var restored = note
            restored.sent = false
            restored.resolved = false
            dev.addAnnotation(restored, to: sessionId)
        }
        targetModel = entry.targetModel
        withAnimation(.snappy) { showList = true }
        toastMessage = "코멘트 \(entry.annotations.count)건을 복원했어요."
        toastError = false
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(2.5))
            if toastMessage == "코멘트 \(entry.annotations.count)건을 복원했어요." { toastMessage = nil }
        }
    }

    private func dismissRecovery(_ id: UUID) {
        recoveryDismissTask?.cancel()
        recoveryDismissTask = nil
        withAnimation(.snappy) {
            recoveryQueue.removeAll { $0.id == id }
        }
        if let next = recoveryQueue.first {
            scheduleRecoveryDismiss(for: next.id)
        }
    }
}

// MARK: - #5B Commit / Push / PR / CI Status Loop Bar

struct GitLoopBar: View {
    @Environment(DevStore.self) private var dev
    @Environment(\.openURL) private var openURL
    var sessionId: String
    var git: DevGitStatus?
    var files: [DevDiff.File] = []
    var onOpenPRTab: () -> Void

    enum ComposerMode: String, CaseIterable, Identifiable {
        case commit, push, pr
        var id: String { rawValue }
        var label: String {
            switch self { case .commit: "커밋"; case .push: "푸시"; case .pr: "PR 만들기" }
        }
    }

    @State private var expanded = false
    @State private var filesExpanded = false
    @State private var mode: ComposerMode = .commit
    @State private var commitMessage = ""
    @State private var prTitle = ""
    @State private var prBody = ""
    @State private var prBase = ""
    @State private var prDraft = false
    @State private var busy = false
    @State private var banner: String?
    @State private var bannerError = false
    @State private var hookFailure: DevGitCommitResult?
    @State private var behindRemote = false
    @State private var confirmForcePush = false
    @State private var createdPrUrl: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "arrow.triangle.branch").font(.caption).foregroundStyle(.secondary)
                Text(git?.branch.isEmpty == false ? git!.branch : (dev.session(sessionId)?.branch ?? "브랜치"))
                    .font(.caption.monospaced().weight(.semibold))
                    .lineLimit(1)
                    .truncationMode(.middle)
                if let g = git {
                    if g.ahead > 0 { Pill(text: "↑\(g.ahead)", tint: .blue) }
                    if g.behind > 0 { Pill(text: "↓\(g.behind)", tint: .orange) }
                    if g.totalDirty > 0 { Pill(text: "변경 \(g.totalDirty)", tint: .orange) }
                }
                Spacer()
                Button {
                    withAnimation(.snappy) {
                        expanded.toggle()
                        if expanded {
                            pickSmartDefaultMode()
                            if (git?.untracked ?? 0) > 0 { filesExpanded = true }
                        }
                    }
                } label: {
                    Label(expanded ? "접기" : smartActionLabel, systemImage: expanded ? "chevron.up" : "paperplane.circle")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.glass)
                .controlSize(.small)
            }

            if let banner {
                HStack(spacing: 6) {
                    Image(systemName: bannerError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                        .foregroundStyle(bannerError ? .orange : .green)
                    Text(banner).font(.caption).lineLimit(3)
                    Spacer()
                    if let url = DiffURLSafety.safeWebURL(createdPrUrl) {
                        Button("열기") { openURL(url) }.buttonStyle(.glass).controlSize(.mini)
                    }
                }
                .padding(8)
                .background((bannerError ? Color.orange : Color.green).opacity(0.1), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }

            if let hf = hookFailure {
                VStack(alignment: .leading, spacing: 6) {
                    Label("pre-commit 훅이 실패했어요", systemImage: "exclamationmark.octagon.fill")
                        .font(.caption.weight(.semibold)).foregroundStyle(.red)
                    if let out = hf.output, !out.isEmpty {
                        ScrollView {
                            Text(out).font(.system(size: 10.5, design: .monospaced))
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .textSelection(.enabled)
                        }
                        .frame(maxHeight: 120)
                        .padding(6)
                        .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 8))
                    }
                    HStack(spacing: 8) {
                        Button("AI로 고치기", systemImage: "wand.and.stars") {
                            let prompt = hf.fixPrompt ?? "방금 실패한 pre-commit 훅 오류를 수정해 주세요:\n\(hf.output ?? "")"
                            Task {
                                busy = true
                                let ok = await dev.send(sessionId, prompt: prompt, targets: [], mode: "each", images: [])
                                busy = false
                                if ok {
                                    hookFailure = nil
                                    setBanner("훅 수정 요청을 에이전트에게 보냈어요.", error: false)
                                } else {
                                    setBanner(dev.error ?? "수정 요청을 보내지 못했어요.", error: true)
                                }
                            }
                        }
                        .buttonStyle(.glassProminent).tint(.orange).controlSize(.small).disabled(busy)
                        Button("닫기") { hookFailure = nil }.buttonStyle(.glass).controlSize(.small)
                    }
                }
                .padding(8)
                .background(Color.red.opacity(0.08), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }

            if expanded {
                Picker("", selection: $mode) {
                    ForEach(ComposerMode.allCases) { m in Text(m.label).tag(m) }
                }
                .pickerStyle(.segmented)

                switch mode {
                case .commit: commitView
                case .push: pushView
                case .pr: prView
                }
            }
        }
        .padding(10)
        .card(cornerRadius: 12)
        .confirmationDialog("안전 강제 푸시", isPresented: $confirmForcePush, titleVisibility: .visible) {
            Button("안전 강제 푸시 진행", role: .destructive) {
                Task { await runPush(forceWithLease: true) }
            }
            Button("취소", role: .cancel) {}
        } message: {
            let b = (git?.branch.isEmpty == false ? git!.branch : dev.session(sessionId)?.branch) ?? ""
            let branchLabel = b.isEmpty ? "원격 브랜치" : "원격 브랜치(\(b))"
            Text("\(branchLabel)의 기존 커밋을 로컬 히스토리로 덮어써요(--force-with-lease). 다른 사람이 푸시한 커밋이 있으면 자동으로 중단돼요.")
        }
    }

    private func setBanner(_ message: String, error: Bool, prUrl: String? = nil) {
        banner = message
        bannerError = error
        createdPrUrl = prUrl
    }

    private var smartActionLabel: String {
        guard let g = git else { return "커밋 · PR" }
        if g.totalDirty > 0 { return "커밋" }
        if g.ahead > 0 || g.upstream == nil { return "푸시" }
        return "PR"
    }

    private func pickSmartDefaultMode() {
        guard let g = git else { return }
        if g.totalDirty > 0 { mode = .commit }
        else if g.ahead > 0 || g.upstream == nil { mode = .push }
        else { mode = .pr }
    }

    private var commitView: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let g = git, g.totalDirty > 0 {
                Text("스테이지 예정: 수정 \(g.staged + g.unstaged)개 · 새 파일 \(g.untracked)개\(g.untracked > 0 ? " (추적되지 않은 새 파일 포함)" : "")")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            if !files.isEmpty {
                DisclosureGroup("브랜치 변경 파일 (\(files.count)개 보기)", isExpanded: $filesExpanded) {
                    VStack(alignment: .leading, spacing: 2) {
                        ForEach(files) { f in
                            Text("\(f.status ?? "M")  \(f.path)")
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, 4)
                }
                .font(.caption2)
                .foregroundStyle(.secondary)
            }
            TextField("커밋 메시지 (예: feat: 인라인 Diff 리뷰 추가)", text: $commitMessage, axis: .vertical)
                .textFieldStyle(.roundedBorder)
                .font(.caption)
                .lineLimit(2...4)
            HStack(spacing: 8) {
                Button("초안 채우기", systemImage: "sparkles") {
                    Task {
                        busy = true
                        if let d = await dev.gitDraft(sessionId, kind: "commit") {
                            commitMessage = d.body.isEmpty ? d.title : "\(d.title)\n\n\(d.body)"
                        } else {
                            setBanner(dev.error ?? "초안을 불러오지 못했어요.", error: true)
                        }
                        busy = false
                    }
                }
                .buttonStyle(.glass).controlSize(.small).disabled(busy)
                Spacer()
                Button("스테이지 & 커밋", systemImage: "checkmark.circle") {
                    Task {
                        busy = true
                        hookFailure = nil
                        if let r = await dev.gitCommit(sessionId, message: commitMessage, stageAll: true) {
                            if r.committed {
                                Haptics.success()
                                let shaNote = (r.sha?.isEmpty == false) ? " (\(r.sha!))" : ""
                                setBanner("커밋 완료\(shaNote) · 이제 푸시할 수 있어요.", error: false)
                                commitMessage = ""
                                mode = .push
                            } else if r.hookFailed == true {
                                hookFailure = r
                            } else {
                                setBanner(r.output?.isEmpty == false ? r.output! : "커밋할 변경 사항이 없어요.", error: true)
                            }
                        } else {
                            setBanner(dev.error ?? "커밋하지 못했어요.", error: true)
                        }
                        busy = false
                    }
                }
                .buttonStyle(.glassProminent)
                .controlSize(.small)
                .disabled(busy || commitMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
    }

    private var pushView: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("작업 브랜치를 `origin`에 푸시해요. main/master 직접 푸시는 막고, 안전 강제 푸시는 확인 후에만 진행해요.")
                .font(.caption2).foregroundStyle(.secondary)
            let pushBtn = Button("푸시", systemImage: "arrow.up.circle.fill") {
                Task { await runPush(forceWithLease: false) }
            }
            .buttonStyle(.glassProminent).controlSize(.small).lineLimit(1).fixedSize().disabled(busy)
            let forceBtn = Button("안전 강제 푸시", systemImage: "exclamationmark.arrow.trianglehead.2.clockwise.rotate.90") {
                confirmForcePush = true
            }
            .buttonStyle(.glass).tint(.orange).controlSize(.small).lineLimit(1).fixedSize().disabled(busy)
            let prTabBtn = Button("PR 탭 보기") { onOpenPRTab() }
                .buttonStyle(.glass).controlSize(.small).lineLimit(1).fixedSize()

            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) {
                    pushBtn
                    if behindRemote { forceBtn }
                    Spacer(minLength: 4)
                    prTabBtn
                }
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 8) {
                        pushBtn
                        Spacer(minLength: 4)
                        prTabBtn
                    }
                    if behindRemote { forceBtn }
                }
            }
        }
    }

    private func runPush(forceWithLease: Bool) async {
        busy = true
        if let r = await dev.gitPush(sessionId, forceWithLease: forceWithLease) {
            if r.pushed {
                Haptics.success()
                behindRemote = false
                setBanner("\(r.branch) 브랜치를 푸시했어요.", error: false)
                mode = .pr
            } else {
                behindRemote = r.behindRemote == true
                setBanner(
                    r.behindRemote == true
                        ? "원격 브랜치가 달라 일반 푸시가 거부됐어요. 히스토리를 정리했다면 안전 강제 푸시를 사용해 보세요."
                        : (r.output ?? "푸시에 실패했어요."),
                    error: true
                )
            }
        } else {
            setBanner(dev.error ?? "푸시하지 못했어요.", error: true)
        }
        busy = false
    }

    private var prView: some View {
        VStack(alignment: .leading, spacing: 8) {
            TextField("PR 제목", text: $prTitle)
                .textFieldStyle(.roundedBorder).font(.caption)
            HStack(spacing: 8) {
                Text("대상")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                TextField("비우면 기본 브랜치", text: $prBase)
                    .textFieldStyle(.roundedBorder).font(.caption.monospaced())
                    .frame(maxWidth: 150)
                Toggle("초안(Draft)", isOn: $prDraft).font(.caption)
            }
            TextField("PR 설명", text: $prBody, axis: .vertical)
                .textFieldStyle(.roundedBorder).font(.caption).lineLimit(3...6)
            HStack(spacing: 8) {
                Button("초안 채우기", systemImage: "sparkles") {
                    Task {
                        busy = true
                        if let d = await dev.gitDraft(sessionId, kind: "pr") {
                            prTitle = d.title
                            prBody = d.body
                            prBase = d.base
                        } else {
                            setBanner(dev.error ?? "PR 초안을 불러오지 못했어요.", error: true)
                        }
                        busy = false
                    }
                }
                .buttonStyle(.glass).controlSize(.small).disabled(busy)
                Spacer()
                Button("PR 만들기", systemImage: "arrow.triangle.pull") {
                    Task {
                        busy = true
                        if let pr = await dev.gitCreatePr(sessionId, title: prTitle, body: prBody, base: prBase, draft: prDraft) {
                            Haptics.success()
                            let label = pr.number > 0 ? "#\(pr.number) PR을 만들었어요." : "PR을 만들었어요."
                            setBanner("\(label) PR 탭에서 CI 상태를 확인할 수 있어요.", error: false, prUrl: pr.url)
                            expanded = false
                        } else {
                            setBanner(dev.error ?? "PR을 만들지 못했어요. 먼저 푸시했는지 확인해 주세요.", error: true)
                        }
                        busy = false
                    }
                }
                .buttonStyle(.glassProminent)
                .controlSize(.small)
                .disabled(busy || prTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
    }
}

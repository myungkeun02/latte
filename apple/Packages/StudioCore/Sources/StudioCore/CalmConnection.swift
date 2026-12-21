import Foundation

// MARK: - Calm Connection State Machine

/// Suppresses brief transient connection blips so status chrome stays calm and flicker-free:
/// - Waits `revealDelay` (5s) of *foreground* time before revealing a transient disconnect.
/// - Pauses the reveal timer while backgrounded so background suspension never burns the grace window.
/// - Holds a revealed banner for at least `minVisible` (2s) to prevent rapid flashing.
/// - Requires `healthyHold` (1s) of stable health on reconnect before dismissing a visible banner or resetting grace time.
/// - Immediately surfaces actionable errors (`authFailed`, `pairingRequired`, `manualDisconnect`).
public struct CalmConnectionStateMachine: Sendable {
    public enum RawState: Equatable, Sendable {
        case healthy
        case transient(String)
        case authFailed(String)
        case pairingRequired(String)
        case manualDisconnect(String)

        public static func from(_ connection: ConnectionState, manual: Bool = false) -> RawState {
            switch connection {
            case .live:
                return .healthy
            case .unpaired, .locked:
                return .pairingRequired(connection.label)
            case .connecting, .reconnecting:
                return .transient(connection.label)
            case .offline(let message):
                if manual {
                    return .manualDisconnect(message)
                }
                if Self.looksLikeAuthFailure(message) {
                    return .authFailed(message)
                }
                return .transient(message)
            }
        }

        private static func looksLikeAuthFailure(_ message: String) -> Bool {
            let lower = message.lowercased()
            return lower.contains("인증")
                || lower.contains("해제")
                || lower.contains("페어링")
                || lower.contains("다시 연결해")
                || lower.contains("unauthorized")
                || lower.contains("401")
                || lower.contains("403")
        }
    }

    public enum ImmediateKind: Equatable, Sendable {
        case authFailed
        case pairingRequired
        case manualDisconnect
    }

    public enum DisplayState: Equatable, Sendable {
        case hidden
        case reconnecting(String)
        case immediate(ImmediateKind, String)

        public var isVisible: Bool {
            if case .hidden = self { return false }
            return true
        }

        public var message: String? {
            switch self {
            case .hidden: nil
            case .reconnecting(let msg), .immediate(_, let msg): msg
            }
        }

        public var requiresAction: Bool {
            if case .immediate = self { return true }
            return false
        }
    }

    public let revealDelay: TimeInterval
    public let minVisible: TimeInterval
    public let healthyHold: TimeInterval

    public private(set) var rawState: RawState = .healthy
    public private(set) var displayState: DisplayState = .hidden
    public private(set) var isForeground: Bool
    public private(set) var hasBeenHealthy: Bool = false

    private var accumulatedTransientForeground: TimeInterval = 0
    private var transientSegmentStart: Date?
    private var visibleSince: Date?
    private var healthySince: Date?

    public init(
        revealDelay: TimeInterval = 5.0,
        minVisible: TimeInterval = 2.0,
        healthyHold: TimeInterval = 1.0,
        initiallyForeground: Bool = true
    ) {
        self.revealDelay = max(0, revealDelay)
        self.minVisible = max(0, minVisible)
        self.healthyHold = max(0, healthyHold)
        self.isForeground = initiallyForeground
    }

    @discardableResult
    public mutating func update(_ raw: RawState, at now: Date = .now) -> DisplayState {
        // First advance timers up to `now` under the previous state.
        _ = evaluate(at: now)

        let previous = rawState
        rawState = raw

        switch raw {
        case .healthy:
            hasBeenHealthy = true
            pauseTransientClock(at: now)
            if healthySince == nil && (displayState.isVisible || accumulatedTransientForeground > 0) {
                healthySince = now
            }

        case .transient(let message):
            healthySince = nil
            if case .reconnecting = displayState {
                displayState = .reconnecting(message)
            } else if case .immediate = displayState {
                // Transitioning from immediate error to transient retry keeps banner visible without flicker.
                displayState = .reconnecting(message)
                if visibleSince == nil { visibleSince = now }
            } else {
                // Hidden, waiting for revealDelay foreground time.
                if isForeground && transientSegmentStart == nil {
                    transientSegmentStart = now
                }
                if case .transient = previous {
                    // Already counting; keep accumulated time.
                }
            }

        case .authFailed(let message):
            enterImmediate(.authFailed, message: message, at: now)

        case .pairingRequired(let message):
            enterImmediate(.pairingRequired, message: message, at: now)

        case .manualDisconnect(let message):
            enterImmediate(.manualDisconnect, message: message, at: now)
        }

        return evaluate(at: now)
    }

    @discardableResult
    public mutating func setForeground(_ foreground: Bool, at now: Date = .now) -> DisplayState {
        _ = evaluate(at: now)
        guard foreground != isForeground else { return displayState }
        if foreground {
            isForeground = true
            if case .transient = rawState, !displayState.isVisible, transientSegmentStart == nil {
                transientSegmentStart = now
            }
        } else {
            pauseTransientClock(at: now)
            isForeground = false
        }
        return evaluate(at: now)
    }

    @discardableResult
    public mutating func evaluate(at now: Date = .now) -> DisplayState {
        switch rawState {
        case .healthy:
            if displayState.isVisible {
                if let hSince = healthySince {
                    let minDismiss = (visibleSince ?? hSince).addingTimeInterval(minVisible)
                    let holdDismiss = hSince.addingTimeInterval(healthyHold)
                    let dismissAt = max(minDismiss, holdDismiss)
                    if now >= dismissAt {
                        displayState = .hidden
                        visibleSince = nil
                        healthySince = nil
                        accumulatedTransientForeground = 0
                        transientSegmentStart = nil
                    }
                } else {
                    healthySince = now
                }
            } else if accumulatedTransientForeground > 0 {
                if let hSince = healthySince {
                    if now >= hSince.addingTimeInterval(healthyHold) {
                        accumulatedTransientForeground = 0
                        transientSegmentStart = nil
                        healthySince = nil
                    }
                } else {
                    healthySince = now
                }
            }

        case .transient(let message):
            if !displayState.isVisible {
                let elapsed = currentTransientForegroundElapsed(at: now)
                if elapsed >= revealDelay {
                    displayState = .reconnecting(message)
                    visibleSince = now
                    accumulatedTransientForeground = revealDelay
                    transientSegmentStart = nil
                }
            } else if case .reconnecting = displayState {
                displayState = .reconnecting(message)
            }

        case .authFailed(let message):
            displayState = .immediate(.authFailed, message)

        case .pairingRequired(let message):
            displayState = .immediate(.pairingRequired, message)

        case .manualDisconnect(let message):
            displayState = .immediate(.manualDisconnect, message)
        }

        return displayState
    }

    /// Returns the next wall-clock timestamp at which `evaluate(at:)` would transition state, or `nil` if steady.
    public func nextTransitionDate(after now: Date = .now) -> Date? {
        switch rawState {
        case .healthy:
            if displayState.isVisible, let hSince = healthySince {
                let minDismiss = (visibleSince ?? hSince).addingTimeInterval(minVisible)
                let holdDismiss = hSince.addingTimeInterval(healthyHold)
                let dismissAt = max(minDismiss, holdDismiss)
                return dismissAt > now ? dismissAt : now
            }
            if !displayState.isVisible, accumulatedTransientForeground > 0, let hSince = healthySince {
                let resetAt = hSince.addingTimeInterval(healthyHold)
                return resetAt > now ? resetAt : now
            }
            return nil

        case .transient:
            guard !displayState.isVisible, isForeground, let segStart = transientSegmentStart else { return nil }
            let remaining = max(0, revealDelay - accumulatedTransientForeground)
            let revealAt = segStart.addingTimeInterval(remaining)
            return revealAt > now ? revealAt : now

        case .authFailed, .pairingRequired, .manualDisconnect:
            return nil
        }
    }

    private mutating func enterImmediate(_ kind: ImmediateKind, message: String, at now: Date) {
        healthySince = nil
        pauseTransientClock(at: now)
        displayState = .immediate(kind, message)
        if visibleSince == nil {
            visibleSince = now
        }
    }

    private mutating func pauseTransientClock(at now: Date) {
        if let segStart = transientSegmentStart {
            accumulatedTransientForeground += max(0, now.timeIntervalSince(segStart))
            transientSegmentStart = nil
        }
    }

    private func currentTransientForegroundElapsed(at now: Date) -> TimeInterval {
        if isForeground, let segStart = transientSegmentStart {
            return accumulatedTransientForeground + max(0, now.timeIntervalSince(segStart))
        }
        return accumulatedTransientForeground
    }
}

// MARK: - Edit-Resilient Diff Draft Remapper

/// Remaps an in-progress diff comment line range across background edits using common-prefix / common-suffix alignment
/// so active review drafts stay pinned to the exact code lines when agents modify surrounding lines.
public enum DiffDraftRemapper {
    /// Remaps a 1-based `DiffLineRange` from `oldLines` onto `newLines`.
    /// Returns `nil` when `newLines` is empty or the selected lines were completely deleted with no replacement.
    public static func remapRange(
        oldLines: [String],
        newLines: [String],
        range: DiffLineRange
    ) -> DiffLineRange? {
        let oldCount = oldLines.count
        let newCount = newLines.count
        guard oldCount > 0, newCount > 0 else { return nil }
        guard range.startLine <= oldCount, range.endLine >= 1 else { return nil }

        let start = max(0, range.startLine - 1)
        let end = min(oldCount - 1, range.endLine - 1)
        guard start <= end else { return nil }

        let minCount = min(oldCount, newCount)
        var prefix = 0
        while prefix < minCount && oldLines[prefix] == newLines[prefix] {
            prefix += 1
        }

        let maxSuffix = minCount - prefix
        var suffix = 0
        while suffix < maxSuffix && oldLines[oldCount - 1 - suffix] == newLines[newCount - 1 - suffix] {
            suffix += 1
        }

        let oldMidEnd = oldCount - suffix
        let newMidEnd = newCount - suffix
        let delta = newCount - oldCount

        // Entire range lies in the unchanged prefix (edits occurred strictly below).
        if end < prefix {
            return DiffLineRange(startLine: start + 1, endLine: end + 1, side: range.side)
        }

        // Entire range lies in the unchanged suffix (edits occurred strictly above).
        if start >= oldMidEnd {
            let mappedStart = start + delta
            let mappedEnd = end + delta
            guard mappedStart >= 0, mappedEnd < newCount, mappedStart <= mappedEnd else { return nil }
            return DiffLineRange(startLine: mappedStart + 1, endLine: mappedEnd + 1, side: range.side)
        }

        // Pure deletion of the changed middle region.
        if newMidEnd == prefix {
            // Range was strictly inside the deleted span -> nothing survived.
            if start >= prefix && end < oldMidEnd {
                return nil
            }
            let mappedStart: Int = start < prefix ? start : prefix
            let mappedEnd: Int = end >= oldMidEnd ? (end + delta) : (prefix - 1)
            let clampedStart = max(0, min(newCount - 1, mappedStart))
            let clampedEnd = max(0, min(newCount - 1, mappedEnd))
            guard clampedStart <= clampedEnd else { return nil }
            return DiffLineRange(startLine: clampedStart + 1, endLine: clampedEnd + 1, side: range.side)
        }

        // Range overlaps a non-empty replaced middle [prefix, newMidEnd).
        let mappedStart: Int
        if start < prefix {
            mappedStart = start
        } else {
            mappedStart = min(prefix + (start - prefix), newMidEnd - 1)
        }

        let mappedEnd: Int
        if end >= oldMidEnd {
            mappedEnd = end + delta
        } else {
            let shifted = end + delta
            mappedEnd = max(mappedStart, min(newMidEnd - 1, max(prefix, shifted)))
        }

        let clampedStart = max(0, min(newCount - 1, mappedStart))
        let clampedEnd = max(clampedStart, min(newCount - 1, mappedEnd))
        return DiffLineRange(startLine: clampedStart + 1, endLine: clampedEnd + 1, side: range.side)
    }

    /// Remaps an active diff line range across updated `ParsedDiffFile` hunks, returning both the updated
    /// file line range and its target hunk ID.
    public static func remapRange(
        oldFile: ParsedDiffFile,
        newFile: ParsedDiffFile,
        range: DiffLineRange
    ) -> (range: DiffLineRange, hunkId: Int)? {
        struct Entry {
            let line: Int
            let hunkId: Int
            let content: String
        }

        func entries(in file: ParsedDiffFile, side: DiffLineSide) -> [Entry] {
            var out: [Entry] = []
            for hunk in file.hunks {
                for line in hunk.lines where line.isCommentable && line.side == side {
                    if let num = line.displayLineNumber {
                        out.append(Entry(line: num, hunkId: hunk.id, content: line.content))
                    }
                }
            }
            return out
        }

        let oldEntries = entries(in: oldFile, side: range.side)
        let newEntries = entries(in: newFile, side: range.side)
        guard !oldEntries.isEmpty, !newEntries.isEmpty else { return nil }

        guard let iStart = oldEntries.firstIndex(where: { $0.line >= range.startLine }),
              let iEnd = oldEntries.lastIndex(where: { $0.line <= range.endLine }),
              iStart <= iEnd else {
            return nil
        }

        let indexRange = DiffLineRange(startLine: iStart + 1, endLine: iEnd + 1, side: range.side)
        guard let remappedIdx = remapRange(
            oldLines: oldEntries.map(\.content),
            newLines: newEntries.map(\.content),
            range: indexRange
        ) else {
            return nil
        }

        let startIdx = remappedIdx.startLine - 1
        var endIdx = remappedIdx.endLine - 1
        let targetHunkId = newEntries[startIdx].hunkId
        // Keep selection contained within a single hunk for inline composer anchoring.
        if newEntries[endIdx].hunkId != targetHunkId {
            while endIdx > startIdx && newEntries[endIdx].hunkId != targetHunkId {
                endIdx -= 1
            }
        }
        let remapped = DiffLineRange(
            startLine: newEntries[startIdx].line,
            endLine: newEntries[endIdx].line,
            side: range.side
        )
        return (remapped, targetHunkId)
    }
}

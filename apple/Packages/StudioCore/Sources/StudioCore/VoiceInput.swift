import Foundation

/// UserDefaults keys and timing defaults for chat / Dev voice input.
public enum VoiceInputSettings {
    /// "말 끝나면 바로 보내기" — off by default so the owner can review/edit before sending.
    public static let autoSendKey = "ax.voice.autoSend"
    public static let defaultAutoSend = false
    /// Quiet pause after the last recognized word before auto-send triggers.
    public static let defaultSilenceInterval: TimeInterval = 1.8
    /// Number of vertical bars rendered in the live waveform indicator.
    public static let waveformBarCount = 16
    /// Safety cap for a single dictation session across on-device and server engines.
    public static let maxRecordingDuration: TimeInterval = 180
}

/// Which speech engine is serving the active dictation session.
public enum VoiceEngineKind: String, Sendable, Equatable {
    /// iOS/macOS 26+ SpeechAnalyzer (SpeechTranscriber / DictationTranscriber), fully on-device.
    case speechAnalyzer
    /// SFSpeechRecognizer with `requiresOnDeviceRecognition = true`, fully on-device.
    case speechRecognizer
    /// Existing server-side `POST dictation` fallback when on-device STT is unavailable.
    case serverFallback

    public var label: String {
        switch self {
        case .speechAnalyzer, .speechRecognizer: "온디바이스"
        case .serverFallback: "서버 받아쓰기"
        }
    }

    public var isOnDevice: Bool { self != .serverFallback }

    /// On-device engines emit partial text live into the composer; server fallback transcribes on stop.
    public var streamsLive: Bool { self != .serverFallback }
}

/// Permission denial surfaced to the composer with a direct link to Settings.
public enum VoicePermissionIssue: String, Sendable, Equatable {
    case microphone
    case speechRecognition

    public var message: String {
        switch self {
        case .microphone:
            "마이크 권한이 꺼져 있어요. 설정에서 AX의 마이크를 켜 주세요."
        case .speechRecognition:
            "음성 인식 권한이 꺼져 있어요. 설정에서 AX의 음성 인식을 켜 주세요."
        }
    }
}

/// Lifecycle state of a single composer's voice input session.
public enum VoiceInputState: Sendable, Equatable {
    case idle
    case preparing
    case listening(engine: VoiceEngineKind)
    /// Draining trailing audio/results after stop was requested; prevents re-entrant stops.
    case finalizing(engine: VoiceEngineKind)
    case transcribing
    case denied(VoicePermissionIssue)
    case error(String)

    public var isActive: Bool {
        switch self {
        case .preparing, .listening, .finalizing, .transcribing: true
        case .idle, .denied, .error: false
        }
    }

    public var isListening: Bool {
        if case .listening = self { return true }
        return false
    }

    public var isFinalizing: Bool {
        if case .finalizing = self { return true }
        return false
    }

    public var isBusyFinishing: Bool {
        switch self {
        case .finalizing, .transcribing: true
        default: false
        }
    }

    public var engine: VoiceEngineKind? {
        switch self {
        case .listening(let engine), .finalizing(let engine): engine
        default: nil
        }
    }
}

/// Coordinates microphone ownership across composer voice input and the meeting recorder (`ParityRecorder`)
/// so starting one never breaks or hijacks the other's audio session.
/// Uses a weak reference for `meetingOwner` so popping `RecordingsScreen` mid-recording can never leave
/// `meetingRecordingActive` stuck `true`.
@MainActor
public final class AudioInputCoordinator {
    public static let shared = AudioInputCoordinator()
    private weak var meetingOwner: AnyObject?
    private var voiceOwnerId: UUID?
    private var stopVoiceHandler: (() -> Void)?

    public init() {}

    public var meetingRecordingActive: Bool { meetingOwner != nil }
    public var isAnyInputActive: Bool { meetingOwner != nil || voiceOwnerId != nil }

    public func beginMeetingRecording(owner: AnyObject) {
        meetingOwner = owner
        if let stop = stopVoiceHandler {
            voiceOwnerId = nil
            stopVoiceHandler = nil
            stop()
        }
    }

    public func endMeetingRecording(owner: AnyObject) {
        if meetingOwner === owner {
            meetingOwner = nil
        }
    }

    /// Claims exclusive microphone access for a composer. Returns nil if a meeting recording is in flight.
    public func claimVoiceInput(stop: @escaping () -> Void) -> UUID? {
        guard !meetingRecordingActive else { return nil }
        if let prev = stopVoiceHandler {
            voiceOwnerId = nil
            stopVoiceHandler = nil
            prev()
        }
        let id = UUID()
        voiceOwnerId = id
        stopVoiceHandler = stop
        return id
    }

    public func isVoiceOwner(_ id: UUID?) -> Bool {
        guard let id else { return false }
        return voiceOwnerId == id
    }

    public func releaseVoiceInput(_ id: UUID?) {
        guard let id, voiceOwnerId == id else { return }
        voiceOwnerId = nil
        stopVoiceHandler = nil
    }
}

/// Merges live partial and finalized speech results onto whatever draft was already in the composer.
/// Spacing rules adapted from Orca (`src/shared/speech/dictation/dictation-transcript.ts` and
/// `dictation-transcript-spacing.ts`, MIT): Korean Hangul and Latin insert a space between segments,
/// while punctuation, opening/closing brackets, and Han/Kana join directly.
public struct VoiceTranscriptMerger: Sendable, Equatable {
    public private(set) var baseText: String
    public private(set) var committed: String = ""
    public private(set) var tentative: String = ""
    public private(set) var revision: Int = 0

    public init(baseText: String = "") {
        self.baseText = baseText
    }

    /// Text spoken in the current voice session (finalized + live partial).
    public var spokenText: String {
        Self.join(committed, tentative.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    /// Full composer text: pre-existing draft + spoken text with natural spacing.
    public var mergedText: String {
        Self.join(baseText, spokenText)
    }

    public var hasSpokenContent: Bool {
        !spokenText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Accepts an incremental result (`SpeechAnalyzer` / `SpeechTranscriber`): final chunks append to
    /// `committed`, volatile chunks replace `tentative`. Returns true when the visible spoken text changed.
    @discardableResult
    public mutating func acceptIncremental(text: String, isFinal: Bool) -> Bool {
        let before = spokenText
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if isFinal {
            if !trimmed.isEmpty {
                committed = Self.join(committed, trimmed)
            }
            tentative = ""
        } else {
            tentative = trimmed
        }
        let after = spokenText
        if after != before {
            revision += 1
            return true
        }
        return false
    }

    /// Accepts a cumulative result (`SFSpeechRecognizer`), where each `formattedString` spans the full task.
    /// Replaces rather than appending so repeated `isFinal` callbacks never duplicate the sentence; if `isFinal`
    /// arrives with an empty string (a known Apple SpeechRecognizer quirk), promotes `tentative` to `committed`.
    @discardableResult
    public mutating func acceptCumulative(text: String, isFinal: Bool) -> Bool {
        let before = spokenText
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if isFinal {
            if !trimmed.isEmpty {
                committed = trimmed
            } else {
                let fallback = tentative.trimmingCharacters(in: .whitespacesAndNewlines)
                if !fallback.isEmpty {
                    committed = fallback
                }
            }
            tentative = ""
        } else if !trimmed.isEmpty {
            committed = ""
            tentative = trimmed
        }
        let after = spokenText
        if after != before {
            revision += 1
            return true
        }
        return false
    }

    /// Appends a completed server transcription result into `committed`.
    @discardableResult
    public mutating func acceptServerResult(_ text: String) -> Bool {
        acceptIncremental(text: text, isFinal: true)
    }

    /// Updates `baseText` when the user edits the draft during `.transcribing` so neither their edit
    /// nor the in-flight server transcription is lost.
    public mutating func rebase(to newBaseText: String) {
        baseText = newBaseText
    }

    /// Promotes any remaining tentative words into committed text when stopping.
    public mutating func commitTentative() {
        let trimmed = tentative.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            committed = Self.join(committed, trimmed)
        }
        tentative = ""
    }

    /// Joins two text segments with a space only when needed.
    public static func join(_ lhs: String, _ rhs: String) -> String {
        guard !lhs.isEmpty else { return rhs }
        guard !rhs.isEmpty else { return lhs }
        guard let prev = lhs.unicodeScalars.last, let next = rhs.unicodeScalars.first else {
            return lhs + rhs
        }
        if joinsWithoutSpace(previous: prev, next: next) {
            return lhs + rhs
        }
        return lhs + " " + rhs
    }

    private static func joinsWithoutSpace(previous: UnicodeScalar, next: UnicodeScalar) -> Bool {
        if CharacterSet.whitespacesAndNewlines.contains(previous)
            || CharacterSet.whitespacesAndNewlines.contains(next) {
            return true
        }
        if noSpaceBefore.contains(next) || noSpaceAfter.contains(previous) {
            return true
        }
        if isUnspacedCJK(previous) || isUnspacedCJK(next) {
            return true
        }
        return false
    }

    private static let noSpaceBefore = CharacterSet(charactersIn: ",.;:!?%)}\u{005D}\u{201D}\u{2019}\u{00BB}\u{3002}\u{FF0C}\u{3001}\u{FF01}\u{FF1F}\u{FF1B}\u{FF1A}\u{FF09}")
    private static let noSpaceAfter = CharacterSet(charactersIn: "({\u{005B}\u{FF08}\u{300A}\u{300C}\u{300E}\u{201C}\u{2018}\u{00AB}\u{201E}")

    /// Han / Hiragana / Katakana do not space between words; Korean Hangul does and returns false.
    private static func isUnspacedCJK(_ scalar: UnicodeScalar) -> Bool {
        let v = scalar.value
        return (0x3000...0x30FF).contains(v)   // CJK symbols, Hiragana, Katakana
            || (0x3400...0x4DBF).contains(v)   // CJK Unified Ideographs Extension A
            || (0x4E00...0x9FFF).contains(v)   // CJK Unified Ideographs
            || (0xF900...0xFAFF).contains(v)   // CJK Compatibility Ideographs
            || (0xFF00...0xFF9F).contains(v)   // Fullwidth / Halfwidth forms
    }
}

/// Tracks post-speech silence for the optional "말 끝나면 바로 보내기" auto-send mode.
/// Timing uses wall-clock timestamps (`now`), not audio buffer cadence (adapted from Orca's
/// `src/shared/speech/dictation/dictation-silence-stop.ts`, MIT), so a stalled stream still settles.
public struct VoiceAutoSendTracker: Sendable, Equatable {
    public enum Tick: Sendable, Equatable {
        case idle
        case waiting(remaining: TimeInterval)
        case shouldSend
    }

    public var enabled: Bool
    public var silenceInterval: TimeInterval
    public private(set) var hasSpeech: Bool = false
    public private(set) var lastSpeechAt: Date?
    public private(set) var triggered: Bool = false

    public init(enabled: Bool = VoiceInputSettings.defaultAutoSend, silenceInterval: TimeInterval = VoiceInputSettings.defaultSilenceInterval) {
        self.enabled = enabled
        self.silenceInterval = max(0.3, silenceInterval)
    }

    public mutating func noteSpeech(at now: Date) {
        hasSpeech = true
        lastSpeechAt = now
        triggered = false
    }

    public mutating func reset() {
        hasSpeech = false
        lastSpeechAt = nil
        triggered = false
    }

    public mutating func tick(at now: Date, hasContent: Bool) -> Tick {
        guard enabled, hasSpeech, hasContent, !triggered, let lastSpeechAt else { return .idle }
        let elapsed = now.timeIntervalSince(lastSpeechAt)
        if elapsed + 0.001 >= silenceInterval {
            triggered = true
            return .shouldSend
        }
        return .waiting(remaining: max(0, silenceInterval - elapsed))
    }
}

/// Pure, deterministic state machine for voice dictation inside any composer.
/// Every async callback carries its `generation` token so stale events after stop/cancel/restart are dropped.
public struct VoiceInputMachine: Sendable, Equatable {
    public struct FinishResult: Sendable, Equatable {
        public let text: String
        public let spokenText: String
        public let shouldAutoSend: Bool

        /// True when dictated text remains in the draft for review/editing rather than auto-sending.
        public var shouldFocusDraft: Bool {
            !shouldAutoSend && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    public private(set) var state: VoiceInputState = .idle
    public private(set) var generation: Int = 0
    public private(set) var merger = VoiceTranscriptMerger()
    public private(set) var autoSend = VoiceAutoSendTracker()
    public private(set) var level: Double = 0
    public private(set) var waveform: [Double] = Array(repeating: 0, count: VoiceInputSettings.waveformBarCount)
    public private(set) var startedAt: Date?
    public private(set) var holdToTalk: Bool = false
    /// Latched when entering `.finalizing` so duplicate stop taps cannot overwrite an auto-send trigger.
    public private(set) var pendingAutoSend: Bool = false
    /// Last full draft string pushed to the composer, used to detect manual edits while dictating.
    public private(set) var lastDeliveredText: String = ""

    public init() {}

    /// Starts preparing a new dictation session, capturing the composer's current draft as `baseText`.
    @discardableResult
    public mutating func beginPreparing(
        baseText: String,
        autoSend enabled: Bool,
        silenceInterval: TimeInterval = VoiceInputSettings.defaultSilenceInterval,
        holdToTalk: Bool = false
    ) -> Int {
        generation += 1
        state = .preparing
        merger = VoiceTranscriptMerger(baseText: baseText)
        autoSend = VoiceAutoSendTracker(enabled: enabled, silenceInterval: silenceInterval)
        level = 0
        waveform = Array(repeating: 0, count: VoiceInputSettings.waveformBarCount)
        startedAt = nil
        self.holdToTalk = holdToTalk
        pendingAutoSend = false
        lastDeliveredText = baseText
        return generation
    }

    @discardableResult
    public mutating func didStartListening(generation: Int, engine: VoiceEngineKind, at now: Date) -> Bool {
        guard generation == self.generation, state == .preparing else { return false }
        state = .listening(engine: engine)
        startedAt = now
        return true
    }

    public mutating func setAutoSend(enabled: Bool, at now: Date = .now) {
        let wasEnabled = autoSend.enabled
        autoSend.enabled = enabled
        // Turning auto-send ON mid-dictation after a long pause starts a fresh countdown instead of firing immediately.
        if enabled && !wasEnabled && autoSend.hasSpeech {
            autoSend.noteSpeech(at: now)
        }
    }

    public mutating func setHoldToTalk(_ hold: Bool) {
        holdToTalk = hold
    }

    /// Disables latched auto-send (e.g. when app backgrounds during server `.transcribing` so results
    /// land safely in the draft instead of sending while the user is away).
    public mutating func clearPendingAutoSend() {
        pendingAutoSend = false
    }

    /// Rebases `baseText` while `.transcribing` when the user edits the draft, preserving both their
    /// manual typing and the incoming server transcription, and disabling auto-send for safety.
    @discardableResult
    public mutating func rebaseTranscribingDraft(to currentText: String) -> Bool {
        guard state == .transcribing else { return false }
        merger.rebase(to: currentText)
        lastDeliveredText = currentText
        pendingAutoSend = false
        return true
    }

    /// Returns true if the composer text diverged from what this machine last emitted while any voice phase
    /// (`.preparing`, `.listening`, `.finalizing`, `.transcribing`) is active, so manual edits are never overwritten.
    public func didUserEditExternally(_ currentText: String) -> Bool {
        state.isActive && currentText != lastDeliveredText
    }

    /// Streams an incremental result from `SpeechAnalyzer`; also accepted while `.finalizing` to drain tail words.
    @discardableResult
    public mutating func receiveIncremental(generation: Int, text: String, isFinal: Bool, at now: Date) -> String? {
        guard generation == self.generation, state.engine == .speechAnalyzer else { return nil }
        let changed = merger.acceptIncremental(text: text, isFinal: isFinal)
        if changed && merger.hasSpokenContent && state.isListening {
            autoSend.noteSpeech(at: now)
        }
        lastDeliveredText = merger.mergedText
        return lastDeliveredText
    }

    /// Streams a cumulative result from `SFSpeechRecognizer`; also accepted while `.finalizing` to drain tail words.
    @discardableResult
    public mutating func receiveCumulative(generation: Int, text: String, isFinal: Bool, at now: Date) -> String? {
        guard generation == self.generation, state.engine == .speechRecognizer else { return nil }
        let changed = merger.acceptCumulative(text: text, isFinal: isFinal)
        if changed && merger.hasSpokenContent && state.isListening {
            autoSend.noteSpeech(at: now)
        }
        lastDeliveredText = merger.mergedText
        return lastDeliveredText
    }

    /// Pushes a normalized microphone level (`0...1`) into the rolling waveform bar buffer.
    @discardableResult
    public mutating func receiveLevel(generation: Int, normalized: Double) -> Bool {
        guard generation == self.generation, state.isListening else { return false }
        let clamped = normalized.isFinite ? min(1, max(0, normalized)) : 0
        level = clamped
        if waveform.count >= VoiceInputSettings.waveformBarCount {
            waveform.removeFirst()
        }
        waveform.append(clamped)
        return true
    }

    /// Transitions `.listening(engine)` -> `.finalizing(engine)` exactly once per generation, latching `allowAutoSend`.
    /// Callers pass `allowAutoSend: true` only for intentional silence triggers or normal hold-to-talk release,
    /// never for gesture cancellations, recognizer errors, or time limits.
    @discardableResult
    public mutating func beginFinalizing(generation: Int, allowAutoSend: Bool) -> VoiceEngineKind? {
        guard generation == self.generation, case .listening(let engine) = state else { return nil }
        state = .finalizing(engine: engine)
        pendingAutoSend = allowAutoSend
        level = 0
        return engine
    }

    /// Transitions a server-fallback session from recording/finalizing to waiting for server transcription.
    @discardableResult
    public mutating func beginTranscribing(generation: Int) -> Bool {
        guard generation == self.generation else { return false }
        switch state {
        case .listening(.serverFallback), .finalizing(.serverFallback):
            state = .transcribing
            level = 0
            return true
        default:
            return false
        }
    }

    /// Evaluates the post-speech silence timer. Never fires while hold-to-talk is held or on non-streaming fallback.
    public mutating func tickSilence(at now: Date) -> VoiceAutoSendTracker.Tick {
        guard case .listening(let engine) = state, engine.streamsLive, !holdToTalk else { return .idle }
        return autoSend.tick(at: now, hasContent: merger.hasSpokenContent)
    }

    /// Returns true once an active listening session reaches or exceeds the recording duration cap.
    public func hasExceededMaxDuration(at now: Date, limit: TimeInterval = VoiceInputSettings.maxRecordingDuration) -> Bool {
        guard state.isListening, let startedAt else { return false }
        return now.timeIntervalSince(startedAt) >= limit
    }

    /// Completes the active session and returns the final merged text and whether to auto-send.
    public mutating func finish(generation: Int, serverText: String? = nil, autoSendIfEnabled: Bool? = nil) -> FinishResult? {
        guard generation == self.generation, state.isActive else { return nil }
        if let serverText {
            merger.acceptServerResult(serverText)
        } else {
            merger.commitTentative()
        }
        let text = merger.mergedText
        let spoken = merger.spokenText
        let allowAutoSend = autoSendIfEnabled ?? pendingAutoSend
        let shouldSend = allowAutoSend
            && autoSend.enabled
            && merger.hasSpokenContent
            && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        self.generation += 1
        state = .idle
        level = 0
        waveform = Array(repeating: 0, count: VoiceInputSettings.waveformBarCount)
        startedAt = nil
        holdToTalk = false
        pendingAutoSend = false
        lastDeliveredText = text
        autoSend.reset()
        return FinishResult(text: text, spokenText: spoken, shouldAutoSend: shouldSend)
    }

    /// Cancels the active session and returns the original `baseText` so dictated words are discarded.
    @discardableResult
    public mutating func cancel() -> String {
        let restored = merger.baseText
        generation += 1
        state = .idle
        level = 0
        waveform = Array(repeating: 0, count: VoiceInputSettings.waveformBarCount)
        startedAt = nil
        holdToTalk = false
        pendingAutoSend = false
        lastDeliveredText = restored
        autoSend.reset()
        merger = VoiceTranscriptMerger(baseText: restored)
        return restored
    }

    /// Records a permission denial (mic or speech recognition) and invalidates the current generation.
    @discardableResult
    public mutating func deny(generation: Int, issue: VoicePermissionIssue) -> Bool {
        guard generation == self.generation else { return false }
        self.generation += 1
        state = .denied(issue)
        level = 0
        waveform = Array(repeating: 0, count: VoiceInputSettings.waveformBarCount)
        startedAt = nil
        holdToTalk = false
        pendingAutoSend = false
        autoSend.reset()
        return true
    }

    /// Records a runtime error, preserving any already-transcribed text so partial work is not lost.
    @discardableResult
    public mutating func fail(generation: Int, message: String) -> String? {
        guard generation == self.generation else { return nil }
        merger.commitTentative()
        let preserved = merger.mergedText
        self.generation += 1
        state = .error(message)
        level = 0
        waveform = Array(repeating: 0, count: VoiceInputSettings.waveformBarCount)
        startedAt = nil
        holdToTalk = false
        pendingAutoSend = false
        lastDeliveredText = preserved
        autoSend.reset()
        return preserved
    }

    /// Clears a `.denied` or `.error` notice back to `.idle`.
    public mutating func dismissNotice() {
        switch state {
        case .denied, .error: state = .idle
        default: break
        }
    }
}

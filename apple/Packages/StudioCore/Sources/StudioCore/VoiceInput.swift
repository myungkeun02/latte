import Foundation

public enum VoiceInputSettings {
    public static let autoSendKey = "ax.voice.autoSend"
    public static let defaultAutoSend = false
    public static let defaultSilenceInterval: TimeInterval = 1.8
    public static let waveformBarCount = 16
    public static let maxRecordingDuration: TimeInterval = 180
}

public enum VoiceEngineKind: String, Sendable, Equatable {
    case speechAnalyzer, speechRecognizer, serverFallback
    public var label: String { self == .serverFallback ? "서버 받아쓰기" : "온디바이스" }
    public var isOnDevice: Bool { self != .serverFallback }
    public var streamsLive: Bool { self != .serverFallback }
}

public enum VoicePermissionIssue: String, Sendable, Equatable {
    case microphone, speechRecognition
    public var message: String {
        self == .microphone
            ? "마이크 권한이 꺼져 있어요. 설정에서 AX의 마이크를 켜 주세요."
            : "음성 인식 권한이 꺼져 있어요. 설정에서 AX의 음성 인식을 켜 주세요."
    }
}

public enum VoiceInputState: Sendable, Equatable {
    case idle, preparing, listening(engine: VoiceEngineKind), finalizing(engine: VoiceEngineKind), transcribing, denied(VoicePermissionIssue), error(String)

    public var isActive: Bool {
        switch self { case .preparing, .listening, .finalizing, .transcribing: true; default: false }
    }
    public var isListening: Bool { if case .listening = self { return true }; return false }
    public var isFinalizing: Bool { if case .finalizing = self { return true }; return false }
    public var isBusyFinishing: Bool {
        switch self { case .finalizing, .transcribing: true; default: false }
    }
    public var engine: VoiceEngineKind? {
        switch self { case .listening(let e), .finalizing(let e): e; default: nil }
    }
}

@MainActor
public final class AudioInputCoordinator {
    public static let shared = AudioInputCoordinator()
    private weak var meetingOwner: AnyObject?
    private var voiceOwnerId: UUID?
    private var stopVoiceHandler: (() -> Void)?

    public init() {}
    public var meetingRecordingActive: Bool { meetingOwner != nil }
    public var isAnyInputActive: Bool { meetingOwner != nil || voiceOwnerId != nil }

    private func preemptVoice() {
        guard let stop = stopVoiceHandler else { return }
        voiceOwnerId = nil; stopVoiceHandler = nil; stop()
    }

    public func beginMeetingRecording(owner: AnyObject) { meetingOwner = owner; preemptVoice() }
    public func endMeetingRecording(owner: AnyObject) { if meetingOwner === owner { meetingOwner = nil } }

    public func claimVoiceInput(stop: @escaping () -> Void) -> UUID? {
        guard !meetingRecordingActive else { return nil }
        preemptVoice()
        let id = UUID(); voiceOwnerId = id; stopVoiceHandler = stop
        return id
    }

    public func isVoiceOwner(_ id: UUID?) -> Bool { id != nil && voiceOwnerId == id }
    public func releaseVoiceInput(_ id: UUID?) {
        guard let id, voiceOwnerId == id else { return }
        voiceOwnerId = nil; stopVoiceHandler = nil
    }
}

public struct VoiceTranscriptMerger: Sendable, Equatable {
    public private(set) var baseText: String
    public private(set) var committed = ""
    public private(set) var tentative = ""
    public private(set) var revision = 0

    public init(baseText: String = "") { self.baseText = baseText }
    public var spokenText: String { Self.join(committed, tentative.trimmed) }
    public var mergedText: String { Self.join(baseText, spokenText) }
    public var hasSpokenContent: Bool { !spokenText.trimmed.isEmpty }

    private mutating func finalizeChange(before: String) -> Bool {
        guard spokenText != before else { return false }
        revision += 1; return true
    }

    @discardableResult
    public mutating func acceptIncremental(text: String, isFinal: Bool) -> Bool {
        let before = spokenText, trimmed = text.trimmed
        if isFinal {
            if !trimmed.isEmpty { committed = Self.join(committed, trimmed) }
            tentative = ""
        } else { tentative = trimmed }
        return finalizeChange(before: before)
    }

    @discardableResult
    public mutating func acceptCumulative(text: String, isFinal: Bool) -> Bool {
        let before = spokenText, trimmed = text.trimmed
        if isFinal {
            if let value = trimmed.nonEmptyTrimmed ?? tentative.nonEmptyTrimmed { committed = value }
            tentative = ""
        } else if !trimmed.isEmpty {
            committed = ""; tentative = trimmed
        }
        return finalizeChange(before: before)
    }

    @discardableResult
    public mutating func acceptServerResult(_ text: String) -> Bool { acceptIncremental(text: text, isFinal: true) }
    public mutating func rebase(to newBaseText: String) { baseText = newBaseText }
    public mutating func commitTentative() {
        if let t = tentative.nonEmptyTrimmed { committed = Self.join(committed, t) }
        tentative = ""
    }

    public static func join(_ lhs: String, _ rhs: String) -> String {
        guard !lhs.isEmpty else { return rhs }
        guard !rhs.isEmpty else { return lhs }
        guard let prev = lhs.unicodeScalars.last, let next = rhs.unicodeScalars.first else { return lhs + rhs }
        return joinsWithoutSpace(previous: prev, next: next) ? (lhs + rhs) : "\(lhs) \(rhs)"
    }

    private static let noSpaceBefore = CharacterSet(charactersIn: ",.;:!?%)}\u{005D}\u{201D}\u{2019}\u{00BB}\u{3002}\u{FF0C}\u{3001}\u{FF01}\u{FF1F}\u{FF1B}\u{FF1A}\u{FF09}")
    private static let noSpaceAfter = CharacterSet(charactersIn: "({\u{005B}\u{FF08}\u{300A}\u{300C}\u{300E}\u{201C}\u{2018}\u{00AB}\u{201E}")

    private static func joinsWithoutSpace(previous: UnicodeScalar, next: UnicodeScalar) -> Bool {
        CharacterSet.whitespacesAndNewlines.contains(previous) || CharacterSet.whitespacesAndNewlines.contains(next)
            || noSpaceBefore.contains(next) || noSpaceAfter.contains(previous)
            || isUnspacedCJK(previous) || isUnspacedCJK(next)
    }

    private static func isUnspacedCJK(_ scalar: UnicodeScalar) -> Bool {
        let v = scalar.value
        return (0x3000...0x30FF).contains(v) || (0x3400...0x4DBF).contains(v) || (0x4E00...0x9FFF).contains(v)
            || (0xF900...0xFAFF).contains(v) || (0xFF00...0xFF9F).contains(v)
    }
}

public struct VoiceAutoSendTracker: Sendable, Equatable {
    public enum Tick: Sendable, Equatable { case idle, waiting(remaining: TimeInterval), shouldSend }
    public var enabled: Bool; public var silenceInterval: TimeInterval
    public private(set) var hasSpeech = false; public private(set) var lastSpeechAt: Date?; public private(set) var triggered = false

    public init(enabled: Bool = VoiceInputSettings.defaultAutoSend, silenceInterval: TimeInterval = VoiceInputSettings.defaultSilenceInterval) {
        self.enabled = enabled; self.silenceInterval = max(0.3, silenceInterval)
    }
    public mutating func noteSpeech(at now: Date) { hasSpeech = true; lastSpeechAt = now; triggered = false }
    public mutating func reset() { hasSpeech = false; lastSpeechAt = nil; triggered = false }
    public mutating func tick(at now: Date, hasContent: Bool) -> Tick {
        guard enabled, hasSpeech, hasContent, !triggered, let lastSpeechAt else { return .idle }
        let elapsed = now.timeIntervalSince(lastSpeechAt)
        if elapsed + 0.001 >= silenceInterval { triggered = true; return .shouldSend }
        return .waiting(remaining: max(0, silenceInterval - elapsed))
    }
}

public struct VoiceInputMachine: Sendable, Equatable {
    public struct FinishResult: Sendable, Equatable {
        public let text: String; public let spokenText: String; public let shouldAutoSend: Bool
        public var shouldFocusDraft: Bool { !shouldAutoSend && !text.trimmed.isEmpty }
    }

    public private(set) var state: VoiceInputState = .idle
    public private(set) var generation = 0
    public private(set) var merger = VoiceTranscriptMerger()
    public private(set) var autoSend = VoiceAutoSendTracker()
    public private(set) var level: Double = 0
    public private(set) var waveform = Array(repeating: 0.0, count: VoiceInputSettings.waveformBarCount)
    public private(set) var startedAt: Date?
    public private(set) var holdToTalk = false
    public private(set) var pendingAutoSend = false
    public private(set) var lastDeliveredText = ""

    public init() {}

    private mutating func resetSession(to newState: VoiceInputState, deliveredText: String? = nil) {
        generation += 1; state = newState; level = 0
        waveform = Array(repeating: 0, count: VoiceInputSettings.waveformBarCount)
        startedAt = nil; holdToTalk = false; pendingAutoSend = false
        if let deliveredText { lastDeliveredText = deliveredText }
        autoSend.reset()
    }

    @discardableResult
    public mutating func beginPreparing(baseText: String, autoSend enabled: Bool, silenceInterval: TimeInterval = VoiceInputSettings.defaultSilenceInterval,
                                        holdToTalk: Bool = false) -> Int {
        resetSession(to: .preparing, deliveredText: baseText)
        merger = VoiceTranscriptMerger(baseText: baseText)
        autoSend = VoiceAutoSendTracker(enabled: enabled, silenceInterval: silenceInterval)
        self.holdToTalk = holdToTalk
        return generation
    }

    @discardableResult
    public mutating func didStartListening(generation: Int, engine: VoiceEngineKind, at now: Date) -> Bool {
        guard generation == self.generation, state == .preparing else { return false }
        state = .listening(engine: engine); startedAt = now; return true
    }

    public mutating func setAutoSend(enabled: Bool, at now: Date = .now) {
        let wasEnabled = autoSend.enabled; autoSend.enabled = enabled
        if enabled && !wasEnabled && autoSend.hasSpeech { autoSend.noteSpeech(at: now) }
    }

    public mutating func setHoldToTalk(_ hold: Bool) { holdToTalk = hold }
    public mutating func clearPendingAutoSend() { pendingAutoSend = false }

    @discardableResult
    public mutating func rebaseTranscribingDraft(to currentText: String) -> Bool {
        guard state == .transcribing else { return false }
        merger.rebase(to: currentText); lastDeliveredText = currentText; pendingAutoSend = false; return true
    }

    public func didUserEditExternally(_ currentText: String) -> Bool { state.isActive && currentText != lastDeliveredText }

    private mutating func receiveTranscript(generation: Int, expected: VoiceEngineKind, at now: Date, accept: (inout VoiceTranscriptMerger) -> Bool) -> String? {
        guard generation == self.generation, state.engine == expected else { return nil }
        if accept(&merger) && merger.hasSpokenContent && state.isListening { autoSend.noteSpeech(at: now) }
        lastDeliveredText = merger.mergedText
        return lastDeliveredText
    }

    @discardableResult
    public mutating func receiveIncremental(generation: Int, text: String, isFinal: Bool, at now: Date) -> String? {
        receiveTranscript(generation: generation, expected: .speechAnalyzer, at: now) { $0.acceptIncremental(text: text, isFinal: isFinal) }
    }

    @discardableResult
    public mutating func receiveCumulative(generation: Int, text: String, isFinal: Bool, at now: Date) -> String? {
        receiveTranscript(generation: generation, expected: .speechRecognizer, at: now) { $0.acceptCumulative(text: text, isFinal: isFinal) }
    }

    @discardableResult
    public mutating func receiveLevel(generation: Int, normalized: Double) -> Bool {
        guard generation == self.generation, state.isListening else { return false }
        let clamped = normalized.isFinite ? min(1, max(0, normalized)) : 0
        level = clamped
        if waveform.count >= VoiceInputSettings.waveformBarCount { waveform.removeFirst() }
        waveform.append(clamped)
        return true
    }

    @discardableResult
    public mutating func beginFinalizing(generation: Int, allowAutoSend: Bool) -> VoiceEngineKind? {
        guard generation == self.generation, case .listening(let engine) = state else { return nil }
        state = .finalizing(engine: engine); pendingAutoSend = allowAutoSend; level = 0
        return engine
    }

    @discardableResult
    public mutating func beginTranscribing(generation: Int) -> Bool {
        guard generation == self.generation, state == .listening(engine: .serverFallback) || state == .finalizing(engine: .serverFallback) else { return false }
        state = .transcribing; level = 0; return true
    }

    public mutating func tickSilence(at now: Date) -> VoiceAutoSendTracker.Tick {
        guard case .listening(let engine) = state, engine.streamsLive, !holdToTalk else { return .idle }
        return autoSend.tick(at: now, hasContent: merger.hasSpokenContent)
    }

    public func hasExceededMaxDuration(at now: Date, limit: TimeInterval = VoiceInputSettings.maxRecordingDuration) -> Bool {
        guard state.isListening, let startedAt else { return false }
        return now.timeIntervalSince(startedAt) >= limit
    }

    public mutating func finish(generation: Int, serverText: String? = nil, autoSendIfEnabled: Bool? = nil) -> FinishResult? {
        guard generation == self.generation, state.isActive else { return nil }
        if let serverText { merger.acceptServerResult(serverText) } else { merger.commitTentative() }
        let text = merger.mergedText, spoken = merger.spokenText
        let shouldSend = (autoSendIfEnabled ?? pendingAutoSend) && autoSend.enabled && merger.hasSpokenContent && !text.trimmed.isEmpty
        resetSession(to: .idle, deliveredText: text)
        return FinishResult(text: text, spokenText: spoken, shouldAutoSend: shouldSend)
    }

    @discardableResult
    public mutating func cancel() -> String {
        let restored = merger.baseText
        resetSession(to: .idle, deliveredText: restored)
        merger = VoiceTranscriptMerger(baseText: restored)
        return restored
    }

    @discardableResult
    public mutating func deny(generation: Int, issue: VoicePermissionIssue) -> Bool {
        guard generation == self.generation else { return false }
        resetSession(to: .denied(issue))
        return true
    }

    @discardableResult
    public mutating func fail(generation: Int, message: String) -> String? {
        guard generation == self.generation else { return nil }
        merger.commitTentative()
        let preserved = merger.mergedText
        resetSession(to: .error(message), deliveredText: preserved)
        return preserved
    }

    public mutating func dismissNotice() {
        switch state { case .denied, .error: state = .idle; default: break }
    }
}

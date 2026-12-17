import Foundation
import AVFoundation
import Speech
import StudioCore
#if os(iOS)
import UIKit
#else
import AppKit
#endif

/// Deduplicates background on-device Korean model warmups across taps and composers.
private actor OnDeviceAssetWarmupGate {
    static let shared = OnDeviceAssetWarmupGate()
    private var inFlight: Set<String> = []

    func tryBegin(_ key: String) -> Bool {
        inFlight.insert(key).inserted
    }

    func end(_ key: String) {
        inFlight.remove(key)
    }
}

/// Real-time Korean voice dictation controller for chat and Dev composers.
/// Engine priority (on-device first, works offline; never sends audio to Apple's network servers):
/// 1. `SpeechAnalyzer` + `SpeechTranscriber` (or `DictationTranscriber` with `.punctuation`) on iOS/macOS 26+
///    — asset readiness & converter setup adapted from Orca (`mobile/packages/expo-two-way-audio/ios/OnDeviceSpeechSession.swift`, MIT)
/// 2. `SFSpeechRecognizer(locale: "ko-KR")` with `requiresOnDeviceRecognition = true` when supported
/// 3. Existing AX server `POST dictation` fallback when on-device STT is unavailable
@MainActor @Observable
final class VoiceInputController {
    // Granular observed UI state: 15Hz `waveform` ticks only re-render `VoiceWaveformView`,
    // not the surrounding `Composer` / `DevComposer`.
    private(set) var state: VoiceInputState = .idle
    private(set) var waveform: [Double] = Array(repeating: 0, count: VoiceInputSettings.waveformBarCount)
    private(set) var holdToTalk: Bool = false
    private(set) var autoSendEnabled: Bool = VoiceInputSettings.defaultAutoSend
    private(set) var autoSendCountdown: TimeInterval?
    /// Incremented only when dictation finishes normally into a non-empty draft (not cancel, background, error, or auto-send).
    private(set) var finishedToDraftCount: Int = 0

    var isActive: Bool { state.isActive }
    var isListening: Bool { state.isListening }
    var isBusyFinishing: Bool { state.isBusyFinishing }

    /// Called whenever live partial/final results or cancel update the composer draft.
    @ObservationIgnored var onTextChange: ((String) -> Void)?
    /// Called when "말 끝나면 바로 보내기" triggers after post-speech silence (or intentional hold-release).
    @ObservationIgnored var onAutoSend: (() -> Void)?

    @ObservationIgnored private var machine = VoiceInputMachine()
    @ObservationIgnored private var claimId: UUID?
    @ObservationIgnored private var audioEngine: AVAudioEngine?
    @ObservationIgnored private var audioEngineStartedAt: Date?
    @ObservationIgnored nonisolated(unsafe) private var engineConfigObserver: NSObjectProtocol?
    @ObservationIgnored private var analyzer: SpeechAnalyzer?
    @ObservationIgnored private var analyzerInput: AsyncStream<AnalyzerInput>.Continuation?
    @ObservationIgnored private var analyzerCollector: Task<Void, Never>?
    @ObservationIgnored private var sfRecognizer: SFSpeechRecognizer?
    @ObservationIgnored private var sfRequest: SFSpeechAudioBufferRecognitionRequest?
    @ObservationIgnored private var sfTask: SFSpeechRecognitionTask?
    @ObservationIgnored private var sfTaskEnded = false
    @ObservationIgnored private var sfFinalWaiter: CheckedContinuation<Void, Never>?
    @ObservationIgnored private var fallbackRecorder: AVAudioRecorder?
    @ObservationIgnored private var fallbackURL: URL?
    @ObservationIgnored private var fallbackStartedAt: Date?
    @ObservationIgnored private var fallbackPeakDb: Float = -160
    @ObservationIgnored private var fallbackMeterTask: Task<Void, Never>?
    @ObservationIgnored private var fallbackUploadTask: Task<Void, Never>?
    @ObservationIgnored private var silenceTask: Task<Void, Never>?
    @ObservationIgnored private var startTask: Task<Void, Never>?
    @ObservationIgnored private var stopTask: Task<Void, Never>?
    @ObservationIgnored private var observersInstalled = false
    @ObservationIgnored nonisolated(unsafe) private var observers: [NSObjectProtocol] = []
    @ObservationIgnored private var serverClientProvider: (() -> APIClient?)?
    @ObservationIgnored private var serverDictationAllowed: (() -> Bool)?

    private static let koreanLocaleId = "ko-KR"
    private static let analyzerFinalizeTimeout: Duration = .milliseconds(1500)
    private static let analyzerDrainTimeout: Duration = .milliseconds(900)
    private static let sfFinalizeTimeout: Duration = .milliseconds(900)

    init() {}

    deinit {
        if let engineConfigObserver { NotificationCenter.default.removeObserver(engineConfigObserver) }
        for o in observers { NotificationCenter.default.removeObserver(o) }
    }

    // MARK: - UI sync

    private func syncStateFromMachine() {
        if state != machine.state { state = machine.state }
        if holdToTalk != machine.holdToTalk { holdToTalk = machine.holdToTalk }
        if autoSendEnabled != machine.autoSend.enabled { autoSendEnabled = machine.autoSend.enabled }
    }

    private func syncWaveformFromMachine() {
        waveform = machine.waveform
    }

    // MARK: - Public controls

    func syncAutoSend(_ enabled: Bool) {
        machine.setAutoSend(enabled: enabled, at: .now)
        autoSendEnabled = enabled
        if !enabled { autoSendCountdown = nil }
    }

    /// Converts a hold-to-talk session interrupted during `.preparing` (e.g. first-time permission alert) into tap mode.
    func convertHoldToTap() {
        machine.setHoldToTalk(false)
        syncStateFromMachine()
    }

    /// Detects manual edits to the composer text field during any active phase (`.preparing`, `.listening`,
    /// `.finalizing`, `.transcribing`) so typed characters are never silently overwritten by a late callback.
    /// During `.transcribing`, rebases `baseText` so neither the user's edit nor the incoming server result is lost.
    func handleExternalDraftChange(_ currentText: String) {
        guard machine.didUserEditExternally(currentText) else { return }
        if machine.rebaseTranscribingDraft(to: currentText) {
            return
        }
        let gen = machine.generation
        let claim = claimId
        startTask?.cancel(); startTask = nil
        stopTask?.cancel(); stopTask = nil
        fallbackUploadTask?.cancel(); fallbackUploadTask = nil
        teardownAllEngines(cancelAnalyzer: true)
        _ = machine.finish(generation: gen, autoSendIfEnabled: false)
        releaseClaimAndDeactivateIfUnused(claim)
        syncStateFromMachine()
        syncWaveformFromMachine()
    }

    /// Starts Korean dictation, capturing `baseText` so partial results merge onto the draft and cancel restores it.
    func start(
        baseText: String,
        autoSend: Bool,
        holdToTalk: Bool = false,
        client: @escaping () -> APIClient?,
        canUseServerFallback: @escaping () -> Bool,
        onTextChange: ((String) -> Void)? = nil,
        onAutoSend: (() -> Void)? = nil,
        forceServerFallback: Bool = false
    ) {
        guard !machine.state.isActive else { return }
        ensureLifecycleObservers()
        if let onTextChange { self.onTextChange = onTextChange }
        // Always store `onAutoSend` so toggling auto-send ON mid-dictation works;
        // screens that forbid auto-send (e.g. approval cards) pass `nil`, and `VoiceInputMachine.finish`
        // still enforces `autoSend.enabled`.
        self.onAutoSend = onAutoSend
        serverClientProvider = client
        serverDictationAllowed = canUseServerFallback

        guard let claim = AudioInputCoordinator.shared.claimVoiceInput(stop: { [weak self] in
            self?.stopForBackground()
        }) else {
            let g = machine.beginPreparing(baseText: baseText, autoSend: autoSend, holdToTalk: holdToTalk)
            _ = machine.fail(generation: g, message: "다른 녹음이 진행 중이에요. 녹음을 끝낸 뒤 말해 주세요.")
            syncStateFromMachine()
            Haptics.voiceCancel()
            return
        }
        claimId = claim

        let gen = machine.beginPreparing(baseText: baseText, autoSend: autoSend, holdToTalk: holdToTalk)
        autoSendCountdown = nil
        syncStateFromMachine()
        syncWaveformFromMachine()
        Haptics.voiceStart()

        startTask?.cancel()
        startTask = Task { [weak self] in
            await self?.runStart(generation: gen, claim: claim, forceServerFallback: forceServerFallback)
        }
    }

    /// Stops recording and keeps the transcribed text in the composer (or auto-sends only when `autoSendTrigger`
    /// is true — i.e. post-speech silence or intentional hold-to-talk release).
    /// Idempotent while `.finalizing` or `.transcribing` so repeated taps never corrupt continuations or discard audio.
    func stop(autoSendTrigger: Bool = false) {
        let gen = machine.generation
        let claim = claimId

        switch machine.state {
        case .preparing:
            startTask?.cancel(); startTask = nil
            teardownAllEngines(cancelAnalyzer: true)
            let restored = machine.cancel()
            releaseClaimAndDeactivateIfUnused(claim)
            syncStateFromMachine()
            syncWaveformFromMachine()
            onTextChange?(restored)
            Haptics.voiceStop()

        case .listening:
            guard let engine = machine.beginFinalizing(generation: gen, allowAutoSend: autoSendTrigger) else { return }
            startTask?.cancel(); startTask = nil
            silenceTask?.cancel(); silenceTask = nil
            autoSendCountdown = nil
            syncStateFromMachine()
            Haptics.voiceStop()
            switch engine {
            case .speechAnalyzer:
                stopTask = Task { [weak self] in
                    await self?.finishSpeechAnalyzer(generation: gen, claim: claim)
                }
            case .speechRecognizer:
                stopTask = Task { [weak self] in
                    await self?.finishSpeechRecognizer(generation: gen, claim: claim)
                }
            case .serverFallback:
                stopTask = Task { [weak self] in
                    await self?.finishServerFallback(generation: gen, claim: claim)
                }
            }

        case .finalizing, .transcribing:
            // Already draining/transcribing: ignore duplicate stop taps (explicit Cancel still discards).
            return

        default:
            return
        }
    }

    /// Cancels dictation and discards any words spoken during this session, restoring the pre-existing draft.
    func cancel() {
        let claim = claimId
        startTask?.cancel(); startTask = nil
        stopTask?.cancel(); stopTask = nil
        fallbackUploadTask?.cancel(); fallbackUploadTask = nil
        teardownAllEngines(cancelAnalyzer: true)
        let restored = machine.cancel()
        releaseClaimAndDeactivateIfUnused(claim)
        syncStateFromMachine()
        syncWaveformFromMachine()
        onTextChange?(restored)
        Haptics.voiceCancel()
    }

    /// Called when the app backgrounds, tab switches, audio hardware changes, or a call interrupts audio.
    /// Stops live recording cleanly without auto-sending, keeping any words already recognized.
    /// If already `.transcribing` (mic already released, server upload in flight), lets the upload finish
    /// into the draft (with auto-send cleared) instead of discarding a completed recording.
    func stopForBackground() {
        guard machine.state.isActive else { return }
        if machine.state == .transcribing {
            machine.clearPendingAutoSend()
            return
        }
        let gen = machine.generation
        let claim = claimId
        startTask?.cancel(); startTask = nil
        stopTask?.cancel(); stopTask = nil
        fallbackUploadTask?.cancel(); fallbackUploadTask = nil
        teardownAllEngines(cancelAnalyzer: true)
        let result = machine.finish(generation: gen, autoSendIfEnabled: false)
        releaseClaimAndDeactivateIfUnused(claim)
        syncStateFromMachine()
        syncWaveformFromMachine()
        if let result {
            onTextChange?(result.text)
        }
    }

    /// Called when the composer view is torn down: stops all work (including any in-flight upload)
    /// and clears view callbacks so the controller never retains a dismissed composer.
    func stopOnDisappear() {
        if machine.state.isActive {
            let gen = machine.generation
            let claim = claimId
            startTask?.cancel(); startTask = nil
            stopTask?.cancel(); stopTask = nil
            fallbackUploadTask?.cancel(); fallbackUploadTask = nil
            teardownAllEngines(cancelAnalyzer: true)
            _ = machine.finish(generation: gen, autoSendIfEnabled: false)
            releaseClaimAndDeactivateIfUnused(claim)
            syncStateFromMachine()
            syncWaveformFromMachine()
        }
        onTextChange = nil
        onAutoSend = nil
        serverClientProvider = nil
        serverDictationAllowed = nil
    }

    func dismissNotice() {
        machine.dismissNotice()
        syncStateFromMachine()
    }

    /// Opens the OS Settings pane for microphone or speech recognition permissions.
    static func openSettings(for issue: VoicePermissionIssue) {
        #if os(iOS)
        if let url = URL(string: UIApplication.openSettingsURLString) {
            UIApplication.shared.open(url)
        }
        #else
        let pane = issue == .microphone ? "Privacy_Microphone" : "Privacy_SpeechRecognition"
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)") {
            NSWorkspace.shared.open(url)
        }
        #endif
    }

    // MARK: - Startup & engine resolution

    private func runStart(generation gen: Int, claim: UUID, forceServerFallback: Bool) async {
        // 1. Microphone permission
        let micOK = await AVAudioApplication.requestRecordPermission()
        guard !Task.isCancelled, gen == machine.generation else { return }
        guard micOK else {
            if machine.deny(generation: gen, issue: .microphone) {
                releaseClaimAndDeactivateIfUnused(claim)
                syncStateFromMachine()
                Haptics.voiceCancel()
            }
            return
        }

        // 2. Optional direct server fallback (when user opted into it after speech auth denial)
        if forceServerFallback {
            await startServerFallback(generation: gen, claim: claim)
            return
        }

        // 3. Speech recognition permission (whitelist `.authorized` so restricted/unknown states fail closed)
        let speechStatus = await requestSpeechAuthorization()
        guard !Task.isCancelled, gen == machine.generation else { return }
        guard speechStatus == .authorized else {
            if machine.deny(generation: gen, issue: .speechRecognition) {
                releaseClaimAndDeactivateIfUnused(claim)
                syncStateFromMachine()
                Haptics.voiceCancel()
            }
            return
        }

        // 4. Tier 1: iOS/macOS 26+ SpeechAnalyzer (SpeechTranscriber -> DictationTranscriber), strictly on-device
        if await tryStartSpeechAnalyzer(generation: gen, claim: claim) {
            return
        }
        guard !Task.isCancelled, gen == machine.generation else { return }

        // 5. Tier 2: SFSpeechRecognizer Korean strictly on-device (requiresOnDeviceRecognition = true)
        if tryStartOnDeviceSpeechRecognizer(generation: gen, claim: claim) {
            return
        }
        guard !Task.isCancelled, gen == machine.generation else { return }

        // 6. Tier 3: Existing AX server transcription fallback when on-device STT is unavailable
        if canUseServerFallbackNow() {
            await startServerFallback(generation: gen, claim: claim)
            return
        }

        if let preserved = machine.fail(generation: gen, message: "지금은 음성 인식을 쓸 수 없어요. 한국어 온디바이스 모델이 설치되거나 서버에 연결되면 바로 돼요.") {
            releaseClaimAndDeactivateIfUnused(claim)
            syncStateFromMachine()
            onTextChange?(preserved)
            Haptics.voiceCancel()
        }
    }

    private func requestSpeechAuthorization() async -> SFSpeechRecognizerAuthorizationStatus {
        let current = SFSpeechRecognizer.authorizationStatus()
        guard current == .notDetermined else { return current }
        return await withCheckedContinuation { cont in
            SFSpeechRecognizer.requestAuthorization { status in
                cont.resume(returning: status)
            }
        }
    }

    private func canUseServerFallbackNow() -> Bool {
        serverClientProvider?() != nil && (serverDictationAllowed?() ?? false)
    }

    // MARK: - Tier 1: SpeechAnalyzer (SpeechTranscriber / DictationTranscriber)

    private enum AnalyzerChoice {
        case speech(SpeechTranscriber)
        case dictation(DictationTranscriber)

        var module: any SpeechModule {
            switch self {
            case .speech(let t): t
            case .dictation(let t): t
            }
        }
    }

    private func tryStartSpeechAnalyzer(generation gen: Int, claim: UUID) async -> Bool {
        guard let choice = await resolveSpeechAnalyzerChoice() else { return false }
        guard !Task.isCancelled, gen == machine.generation else { return false }

        do {
            try activateAudioSession()
        } catch {
            return false
        }

        let engine = AVAudioEngine()
        let hintFormat = engine.inputNode.outputFormat(forBus: 0)
        guard hintFormat.sampleRate > 0, hintFormat.channelCount > 0 else {
            deactivateAudioSessionIfUnused(ignoring: claim)
            return false
        }

        let module = choice.module
        guard let analyzerFormat = await SpeechAnalyzer.bestAvailableAudioFormat(
            compatibleWith: [module],
            considering: hintFormat
        ) else {
            if gen == machine.generation { deactivateAudioSessionIfUnused(ignoring: claim) }
            return false
        }
        guard !Task.isCancelled, gen == machine.generation else {
            return false
        }

        let (stream, inputContinuation) = AsyncStream.makeStream(of: AnalyzerInput.self)
        let speechAnalyzer = SpeechAnalyzer(modules: [module])

        // Start SpeechAnalyzer BEFORE inspecting the live input format, installing the audio tap, or
        // starting AVAudioEngine so Bluetooth HFP route shifts across `await` never mismatch the tap format
        // (which throws an uncatchable Obj-C NSException) and early results never race `.preparing`.
        do {
            try await speechAnalyzer.start(inputSequence: stream)
        } catch {
            inputContinuation.finish()
            await speechAnalyzer.cancelAndFinishNow()
            if gen == machine.generation { deactivateAudioSessionIfUnused(ignoring: claim) }
            return false
        }

        guard !Task.isCancelled, gen == machine.generation else {
            inputContinuation.finish()
            await speechAnalyzer.cancelAndFinishNow()
            return false
        }

        // Read the live hardware format, build the converter, install the tap, and start the engine
        // synchronously with no `await` in between.
        let inputNode = engine.inputNode
        let liveFormat = inputNode.outputFormat(forBus: 0)
        guard liveFormat.sampleRate > 0, liveFormat.channelCount > 0 else {
            inputContinuation.finish()
            await speechAnalyzer.cancelAndFinishNow()
            if gen == machine.generation { deactivateAudioSessionIfUnused(ignoring: claim) }
            return false
        }

        var converter: AVAudioConverter?
        if analyzerFormat != liveFormat {
            guard let resampler = AVAudioConverter(from: liveFormat, to: analyzerFormat) else {
                inputContinuation.finish()
                await speechAnalyzer.cancelAndFinishNow()
                if gen == machine.generation { deactivateAudioSessionIfUnused(ignoring: claim) }
                return false
            }
            // Keep leading frames; default priming trims the start of converted buffers (learned from Orca).
            resampler.primeMethod = .none
            converter = resampler
        }

        let relay = VoiceAudioTapRelay(
            converter: converter,
            onAnalyzerInput: { inputContinuation.yield($0) },
            onLevel: { [weak self] level in
                Task { @MainActor [weak self] in
                    guard let self, self.machine.receiveLevel(generation: gen, normalized: level) else { return }
                    self.syncWaveformFromMachine()
                }
            }
        )

        inputNode.installTap(onBus: 0, bufferSize: 1024, format: liveFormat) { buffer, _ in
            relay.handleAnalyzerBuffer(buffer)
        }

        do {
            engine.prepare()
            try engine.start()
        } catch {
            inputNode.removeTap(onBus: 0)
            engine.stop()
            inputContinuation.finish()
            await speechAnalyzer.cancelAndFinishNow()
            if gen == machine.generation { deactivateAudioSessionIfUnused(ignoring: claim) }
            return false
        }

        attachAudioEngine(engine)
        self.analyzer = speechAnalyzer
        self.analyzerInput = inputContinuation
        _ = machine.didStartListening(generation: gen, engine: .speechAnalyzer, at: .now)
        syncStateFromMachine()

        switch choice {
        case .speech(let transcriber):
            self.analyzerCollector = makeCollector(results: transcriber.results, generation: gen, claim: claim) { $0.text }
        case .dictation(let transcriber):
            self.analyzerCollector = makeCollector(results: transcriber.results, generation: gen, claim: claim) { $0.text }
        }
        startSilenceWatcher(generation: gen)
        return true
    }

    private func makeCollector<Results: AsyncSequence & Sendable>(
        results: Results,
        generation gen: Int,
        claim: UUID,
        extract: @escaping @Sendable (Results.Element) -> AttributedString
    ) -> Task<Void, Never> where Results.Element: SpeechModuleResult {
        Task { [weak self] in
            do {
                for try await item in results {
                    if Task.isCancelled { break }
                    let words = String(extract(item).characters)
                    let final = item.isFinal
                    await MainActor.run { [weak self] in
                        guard let self,
                              let merged = self.machine.receiveIncremental(generation: gen, text: words, isFinal: final, at: .now)
                        else { return }
                        self.onTextChange?(merged)
                    }
                }
                // Stream ended cleanly on its own (e.g. OS session limit) while still listening: stop cleanly.
                if !Task.isCancelled {
                    await MainActor.run { [weak self] in
                        guard let self, gen == self.machine.generation, self.machine.state.isListening else { return }
                        self.stop(autoSendTrigger: false)
                    }
                }
            } catch {
                if !Task.isCancelled {
                    await MainActor.run { [weak self] in
                        guard let self, gen == self.machine.generation, self.machine.state.isListening else { return }
                        self.teardownAllEngines(cancelAnalyzer: true)
                        if let preserved = self.machine.fail(generation: gen, message: "음성 인식이 중단됐어요. 다시 눌러서 이어 말할 수 있어요.") {
                            self.releaseClaimAndDeactivateIfUnused(claim)
                            self.syncStateFromMachine()
                            self.syncWaveformFromMachine()
                            self.onTextChange?(preserved)
                        }
                    }
                }
            }
        }
    }

    private func resolveSpeechAnalyzerChoice() async -> AnalyzerChoice? {
        var speechAssetPending = false
        if SpeechTranscriber.isAvailable {
            let locales = await SpeechTranscriber.supportedLocales
            if let locale = Self.bestKoreanLocale(from: locales) {
                let transcriber = SpeechTranscriber(locale: locale, preset: .progressiveTranscription)
                let status = await AssetInventory.status(forModules: [transcriber])
                if status == .installed, !(await transcriber.availableCompatibleAudioFormats).isEmpty {
                    return .speech(transcriber)
                }
                if status == .supported || status == .downloading {
                    speechAssetPending = true
                    if status == .supported {
                        Self.warmOnDeviceAssets(key: "speech:\(locale.identifier(.bcp47))", locale: locale, module: transcriber)
                    }
                }
            }
        }

        let dictationLocales = await DictationTranscriber.supportedLocales
        if let locale = Self.bestKoreanLocale(from: dictationLocales) {
            let transcriber = DictationTranscriber(
                locale: locale,
                contentHints: [.shortForm],
                transcriptionOptions: [.punctuation],
                reportingOptions: [.volatileResults, .frequentFinalization],
                attributeOptions: []
            )
            let status = await AssetInventory.status(forModules: [transcriber])
            if status == .installed, !(await transcriber.availableCompatibleAudioFormats).isEmpty {
                return .dictation(transcriber)
            }
            // Only warm DictationTranscriber when SpeechTranscriber is not already downloading/supported,
            // avoiding downloading two large Korean models at once.
            if status == .supported && !speechAssetPending {
                Self.warmOnDeviceAssets(key: "dictation:\(locale.identifier(.bcp47))", locale: locale, module: transcriber)
            }
        }
        return nil
    }

    private static func bestKoreanLocale(from supported: [Locale]) -> Locale? {
        let ko = supported.filter { $0.language.languageCode?.identifier == "ko" }
        return ko.first(where: { $0.region?.identifier == "KR" }) ?? ko.first
    }

    /// Reserves and downloads on-device Korean assets in the background (deduplicated) so future dictations run on-device.
    /// Never evicts already-reserved locales when the per-app reservation cap is full.
    private static func warmOnDeviceAssets(key: String, locale: Locale, module: any SpeechModule) {
        Task.detached(priority: .utility) {
            guard await OnDeviceAssetWarmupGate.shared.tryBegin(key) else { return }
            defer { Task { await OnDeviceAssetWarmupGate.shared.end(key) } }
            do {
                let reserved = await AssetInventory.reservedLocales
                let already = reserved.contains(where: { $0.identifier(.bcp47) == locale.identifier(.bcp47) })
                if !already {
                    guard reserved.count < AssetInventory.maximumReservedLocales else { return }
                    try await AssetInventory.reserve(locale: locale)
                }
                if let request = try await AssetInventory.assetInstallationRequest(supporting: [module]) {
                    try await request.downloadAndInstall()
                }
            } catch {
                // Non-fatal: current dictation falls back to SFSpeechRecognizer or server transcription.
            }
        }
    }

    private func finishSpeechAnalyzer(generation gen: Int, claim: UUID?) async {
        guard !Task.isCancelled, gen == machine.generation else { return }
        stopAudioEngineOnly()
        let activeAnalyzer = analyzer
        let activeInput = analyzerInput
        let activeCollector = analyzerCollector
        analyzer = nil
        analyzerInput = nil
        analyzerCollector = nil

        activeInput?.finish()

        // Ensure cancellation (from cancel/background/manual-edit) immediately cancels both analyzer and collector,
        // and guard `finalizeAndFinishThroughEndOfInput()` with a bounded timeout so `.finalizing` can never hang.
        // Use `try await Task.sleep` inside `do/catch` so cancelling a timeout never runs its expiration body.
        await withTaskCancellationHandler {
            if let activeAnalyzer {
                let finalizeTimeout = Task {
                    do {
                        try await Task.sleep(for: Self.analyzerFinalizeTimeout)
                        guard !Task.isCancelled else { return }
                        await activeAnalyzer.cancelAndFinishNow()
                    } catch {
                        return
                    }
                }
                try? await activeAnalyzer.finalizeAndFinishThroughEndOfInput()
                finalizeTimeout.cancel()
            }
            guard !Task.isCancelled, gen == self.machine.generation else {
                activeCollector?.cancel()
                return
            }
            if let activeCollector {
                let drainTimeout = Task {
                    do {
                        try await Task.sleep(for: Self.analyzerDrainTimeout)
                        guard !Task.isCancelled else { return }
                        activeCollector.cancel()
                    } catch {
                        return
                    }
                }
                await activeCollector.value
                drainTimeout.cancel()
            }
        } onCancel: {
            activeCollector?.cancel()
            if let activeAnalyzer {
                Task { await activeAnalyzer.cancelAndFinishNow() }
            }
        }

        guard !Task.isCancelled, gen == machine.generation else { return }
        completeFinish(generation: gen, claim: claim, serverText: nil)
    }

    // MARK: - Tier 2: SFSpeechRecognizer (strictly on-device)

    private func tryStartOnDeviceSpeechRecognizer(generation gen: Int, claim: UUID) -> Bool {
        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: Self.koreanLocaleId)),
              recognizer.isAvailable,
              recognizer.supportsOnDeviceRecognition else {
            return false
        }

        do {
            try activateAudioSession()
        } catch {
            return false
        }

        let engine = AVAudioEngine()
        let inputNode = engine.inputNode
        let inputFormat = inputNode.outputFormat(forBus: 0)
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
            deactivateAudioSessionIfUnused(ignoring: claim)
            return false
        }

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.addsPunctuation = true
        request.taskHint = .dictation
        request.requiresOnDeviceRecognition = true

        let relay = VoiceAudioTapRelay(
            converter: nil,
            onSFBuffer: { request.append($0) },
            onLevel: { [weak self] level in
                Task { @MainActor [weak self] in
                    guard let self, self.machine.receiveLevel(generation: gen, normalized: level) else { return }
                    self.syncWaveformFromMachine()
                }
            }
        )

        inputNode.installTap(onBus: 0, bufferSize: 1024, format: inputFormat) { buffer, _ in
            relay.handleSFBuffer(buffer)
        }

        sfTaskEnded = false
        let requestId = ObjectIdentifier(request)
        let task = recognizer.recognitionTask(with: request) { [weak self] result, error in
            let text = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal ?? false
            let hasError = error != nil
            Task { @MainActor [weak self] in
                // Match both the active `sfRequest` and engine so a cancelled recognitionTask callback after
                // a failed `engine.start()` can never tear down a Tier-3 `serverFallback` on the same generation.
                guard let self,
                      gen == self.machine.generation,
                      let activeRequest = self.sfRequest,
                      ObjectIdentifier(activeRequest) == requestId,
                      self.machine.state.engine == .speechRecognizer else { return }
                if let text, let merged = self.machine.receiveCumulative(generation: gen, text: text, isFinal: isFinal, at: .now) {
                    self.onTextChange?(merged)
                }
                if isFinal || hasError {
                    self.sfTaskEnded = true
                    self.resumeSFFinalWaiter()
                }
                // Natural task completion while listening (e.g. Apple's utterance/time limit):
                // cleanly finalize without auto-sending instead of leaving the audio engine spinning.
                if isFinal, self.machine.state.isListening {
                    self.stop(autoSendTrigger: false)
                    return
                }
                if hasError, !isFinal, self.machine.state.isListening {
                    if self.machine.merger.hasSpokenContent {
                        self.stop(autoSendTrigger: false)
                    } else {
                        self.teardownAllEngines(cancelAnalyzer: true)
                        if let preserved = self.machine.fail(generation: gen, message: "말소리를 인식하지 못했어요. 다시 눌러서 말해 주세요.") {
                            self.releaseClaimAndDeactivateIfUnused(claim)
                            self.syncStateFromMachine()
                            self.syncWaveformFromMachine()
                            self.onTextChange?(preserved)
                        }
                    }
                }
            }
        }

        do {
            engine.prepare()
            try engine.start()
        } catch {
            inputNode.removeTap(onBus: 0)
            engine.stop()
            request.endAudio()
            task.cancel()
            deactivateAudioSessionIfUnused(ignoring: claim)
            return false
        }

        attachAudioEngine(engine)
        self.sfRecognizer = recognizer
        self.sfRequest = request
        self.sfTask = task
        _ = machine.didStartListening(generation: gen, engine: .speechRecognizer, at: .now)
        syncStateFromMachine()
        startSilenceWatcher(generation: gen)
        return true
    }

    private func resumeSFFinalWaiter() {
        if let waiter = sfFinalWaiter {
            sfFinalWaiter = nil
            waiter.resume()
        }
    }

    private func finishSpeechRecognizer(generation gen: Int, claim: UUID?) async {
        guard !Task.isCancelled, gen == machine.generation else { return }
        stopAudioEngineOnly()
        let activeTask = sfTask
        let activeRequest = sfRequest
        activeRequest?.endAudio()

        // Skip waiting if the task already ended naturally (`isFinal` or `error` already arrived).
        if activeTask != nil && !sfTaskEnded {
            activeTask?.finish()
            let timeout = Task { @MainActor [weak self] in
                do {
                    try await Task.sleep(for: Self.sfFinalizeTimeout)
                    guard !Task.isCancelled, let self, self.machine.generation == gen else { return }
                    self.resumeSFFinalWaiter()
                } catch {
                    return
                }
            }
            await withTaskCancellationHandler {
                await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                    if Task.isCancelled || self.machine.generation != gen || self.sfTaskEnded {
                        cont.resume()
                    } else {
                        self.resumeSFFinalWaiter()
                        self.sfFinalWaiter = cont
                    }
                }
            } onCancel: {
                Task { @MainActor [weak self] in
                    guard let self, self.machine.generation == gen else { return }
                    self.resumeSFFinalWaiter()
                }
            }
            timeout.cancel()
        }

        guard !Task.isCancelled, gen == machine.generation else { return }
        if sfTask === activeTask { sfTask?.cancel(); sfTask = nil }
        if sfRequest === activeRequest { sfRequest = nil }
        sfRecognizer = nil
        sfTaskEnded = false
        completeFinish(generation: gen, claim: claim, serverText: nil)
    }

    // MARK: - Tier 3: Existing AX server transcription fallback (`POST dictation`)

    private func startServerFallback(generation gen: Int, claim: UUID) async {
        guard canUseServerFallbackNow() else {
            if let preserved = machine.fail(generation: gen, message: "서버에 연결되어 있지 않아 받아쓰기를 쓸 수 없어요.") {
                releaseClaimAndDeactivateIfUnused(claim)
                syncStateFromMachine()
                onTextChange?(preserved)
            }
            return
        }

        do {
            try activateAudioSession()
        } catch {
            if let preserved = machine.fail(generation: gen, message: "마이크를 켜지 못했어요.") {
                releaseClaimAndDeactivateIfUnused(claim)
                syncStateFromMachine()
                onTextChange?(preserved)
            }
            return
        }

        let url = FileManager.default.temporaryDirectory
            .appending(path: "voice-fallback-\(UUID().uuidString.prefix(8)).m4a")
        Self.cleanupStaleFallbackFiles(excluding: url.lastPathComponent)
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: 16_000,
            AVNumberOfChannelsKey: 1,
            AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue,
        ]
        do {
            let recorder = try AVAudioRecorder(url: url, settings: settings)
            recorder.isMeteringEnabled = true
            guard recorder.record() else {
                try? FileManager.default.removeItem(at: url)
                if let preserved = machine.fail(generation: gen, message: "녹음을 시작하지 못했어요.") {
                    releaseClaimAndDeactivateIfUnused(claim)
                    syncStateFromMachine()
                    onTextChange?(preserved)
                }
                return
            }
            fallbackRecorder = recorder
            fallbackURL = url
            fallbackStartedAt = .now
            fallbackPeakDb = -160
        } catch {
            try? FileManager.default.removeItem(at: url)
            if let preserved = machine.fail(generation: gen, message: "녹음을 시작하지 못했어요.") {
                releaseClaimAndDeactivateIfUnused(claim)
                syncStateFromMachine()
                onTextChange?(preserved)
            }
            return
        }

        _ = machine.didStartListening(generation: gen, engine: .serverFallback, at: .now)
        syncStateFromMachine()
        fallbackMeterTask?.cancel()
        fallbackMeterTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(70))
                guard !Task.isCancelled else { break }
                self?.pollFallbackMeter(generation: gen)
            }
        }
    }

    private func pollFallbackMeter(generation gen: Int) {
        guard let r = fallbackRecorder, gen == machine.generation else { return }
        r.updateMeters()
        let db = r.averagePower(forChannel: 0)
        fallbackPeakDb = max(fallbackPeakDb, r.peakPower(forChannel: 0))
        let normalized = db.isFinite ? Double(max(0, min(1, (db + 55) / 47))) : 0
        if machine.receiveLevel(generation: gen, normalized: normalized) {
            syncWaveformFromMachine()
        }
        if let started = fallbackStartedAt, Date.now.timeIntervalSince(started) >= VoiceInputSettings.maxRecordingDuration {
            stop(autoSendTrigger: false)
        }
    }

    /// Removes orphaned server-fallback temp recordings left behind by an earlier crash (older than 10 min
    /// so any concurrent `.transcribing` upload from another composer is never touched).
    private static func cleanupStaleFallbackFiles(excluding keepName: String) {
        Task.detached(priority: .utility) {
            let fm = FileManager.default
            let dir = fm.temporaryDirectory
            let cutoff = Date.now.addingTimeInterval(-600)
            guard let items = try? fm.contentsOfDirectory(
                at: dir,
                includingPropertiesForKeys: [.contentModificationDateKey],
                options: .skipsHiddenFiles
            ) else { return }
            for item in items where item.lastPathComponent.hasPrefix("voice-fallback-")
                && item.pathExtension == "m4a"
                && item.lastPathComponent != keepName {
                let modified = (try? item.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                if modified < cutoff {
                    try? fm.removeItem(at: item)
                }
            }
        }
    }

    private func finishServerFallback(generation gen: Int, claim: UUID?) async {
        guard !Task.isCancelled, gen == machine.generation else { return }
        fallbackMeterTask?.cancel()
        fallbackMeterTask = nil
        let recorder = fallbackRecorder
        let url = fallbackURL
        let started = fallbackStartedAt
        // Refresh peak meter once right before stopping so short utterances aren't falsely flagged silent.
        if let recorder {
            recorder.updateMeters()
            fallbackPeakDb = max(fallbackPeakDb, recorder.peakPower(forChannel: 0))
        }
        let peak = fallbackPeakDb
        fallbackRecorder = nil
        fallbackURL = nil
        fallbackStartedAt = nil
        recorder?.stop()
        // Release microphone claim and audio session right after stopping recording; HTTP upload needs no mic,
        // so starting a meeting recording or switching tabs during upload will not conflict or lose the recording.
        releaseClaimAndDeactivateIfUnused(claim)

        guard let url, let started else {
            if let preserved = machine.fail(generation: gen, message: "녹음 파일을 찾지 못했어요.") {
                syncStateFromMachine()
                onTextChange?(preserved)
            }
            return
        }

        let duration = Date.now.timeIntervalSince(started)
        if duration < 0.4 {
            try? FileManager.default.removeItem(at: url)
            if let preserved = machine.fail(generation: gen, message: "너무 짧아요. 조금 더 말한 뒤 멈춰 주세요.") {
                syncStateFromMachine()
                onTextChange?(preserved)
            }
            return
        }
        if peak < -55 {
            try? FileManager.default.removeItem(at: url)
            if let preserved = machine.fail(generation: gen, message: "마이크 소리가 들어오지 않아요. 조금 더 가까이에서 말해 주세요.") {
                syncStateFromMachine()
                onTextChange?(preserved)
            }
            return
        }

        guard machine.beginTranscribing(generation: gen),
              let client = serverClientProvider?() else {
            try? FileManager.default.removeItem(at: url)
            if let preserved = machine.fail(generation: gen, message: "받아쓰기 서버에 연결하지 못했어요.") {
                syncStateFromMachine()
                onTextChange?(preserved)
            }
            return
        }
        syncStateFromMachine()

        fallbackUploadTask = Task { [weak self] in
            defer {
                try? FileManager.default.removeItem(at: url)
            }
            guard !Task.isCancelled else { return }
            #if os(iOS)
            let bgBox = BackgroundTaskBox()
            bgBox.id = UIApplication.shared.beginBackgroundTask(withName: "AXVoiceDictationUpload") { [weak self] in
                // UIKit invokes expirationHandler synchronously on the main thread and requires
                // `endBackgroundTask` before returning.
                MainActor.assumeIsolated {
                    bgBox.end()
                    guard let self else { return }
                    self.fallbackUploadTask?.cancel()
                    if self.machine.generation == gen, self.machine.state == .transcribing,
                       let preserved = self.machine.fail(generation: gen, message: "백그라운드 시간이 지나 받아쓰기가 중단됐어요. 다시 시도해 주세요.") {
                        self.syncStateFromMachine()
                        self.onTextChange?(preserved)
                    }
                }
            }
            defer {
                bgBox.end()
            }
            #endif
            // Read audio bytes off the main actor.
            let data = await Task.detached(priority: .userInitiated) {
                try? Data(contentsOf: url)
            }.value
            guard !Task.isCancelled else { return }
            guard let data else {
                await MainActor.run { [weak self] in
                    guard let self, gen == self.machine.generation else { return }
                    if let preserved = self.machine.fail(generation: gen, message: "녹음 파일을 읽지 못했어요.") {
                        self.syncStateFromMachine()
                        self.onTextChange?(preserved)
                    }
                }
                return
            }
            do {
                let answer = try await client.dictate(data)
                guard !Task.isCancelled else { return }
                let words = (answer.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                await MainActor.run { [weak self] in
                    guard let self, gen == self.machine.generation else { return }
                    if words.isEmpty {
                        if let preserved = self.machine.fail(generation: gen, message: answer.message ?? "말소리를 찾지 못했어요. 조금 더 크게 말해 주세요.") {
                            self.syncStateFromMachine()
                            self.onTextChange?(preserved)
                        }
                    } else {
                        self.completeFinish(generation: gen, claim: nil, serverText: words)
                    }
                }
            } catch {
                guard !Task.isCancelled else { return }
                await MainActor.run { [weak self] in
                    guard let self, gen == self.machine.generation else { return }
                    let msg = (error as? LocalizedError)?.errorDescription ?? "잠시 후 다시 해 주세요."
                    if let preserved = self.machine.fail(generation: gen, message: msg) {
                        self.syncStateFromMachine()
                        self.onTextChange?(preserved)
                    }
                }
            }
        }
        await fallbackUploadTask?.value
    }

    // MARK: - Silence watcher & completion

    private func startSilenceWatcher(generation gen: Int) {
        silenceTask?.cancel()
        silenceTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(150))
                guard !Task.isCancelled, let self, gen == self.machine.generation else { break }
                if self.machine.hasExceededMaxDuration(at: .now) {
                    self.autoSendCountdown = nil
                    self.stop(autoSendTrigger: false)
                    return
                }
                switch self.machine.tickSilence(at: .now) {
                case .idle:
                    if self.autoSendCountdown != nil { self.autoSendCountdown = nil }
                case .waiting(let remaining):
                    self.autoSendCountdown = remaining
                case .shouldSend:
                    self.autoSendCountdown = nil
                    self.stop(autoSendTrigger: true)
                    return
                }
            }
        }
    }

    private func completeFinish(generation gen: Int, claim: UUID?, serverText: String?) {
        guard let result = machine.finish(generation: gen, serverText: serverText) else {
            return
        }
        releaseClaimAndDeactivateIfUnused(claim)
        syncStateFromMachine()
        syncWaveformFromMachine()
        onTextChange?(result.text)
        if !result.spokenText.isEmpty {
            Haptics.success()
        }
        if result.shouldAutoSend {
            onAutoSend?()
        } else if result.shouldFocusDraft {
            finishedToDraftCount &+= 1
        }
    }

    // MARK: - Audio & lifecycle helpers

    private func activateAudioSession() throws {
        #if os(iOS)
        let s = AVAudioSession.sharedInstance()
        try s.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetoothHFP, .duckOthers])
        try s.setActive(true)
        #endif
    }

    /// Deactivates `AVAudioSession` only when no meeting recording and no other active voice owner holds the mic.
    private func deactivateAudioSessionIfUnused(ignoring claim: UUID? = nil) {
        #if os(iOS)
        let coord = AudioInputCoordinator.shared
        guard !coord.meetingRecordingActive else { return }
        if coord.isAnyInputActive, !coord.isVoiceOwner(claim) { return }
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        #endif
    }

    private func releaseClaimAndDeactivateIfUnused(_ claim: UUID?) {
        if let claim, claimId == claim {
            claimId = nil
        }
        AudioInputCoordinator.shared.releaseVoiceInput(claim)
        #if os(iOS)
        guard !AudioInputCoordinator.shared.isAnyInputActive else { return }
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        #endif
    }

    private func attachAudioEngine(_ engine: AVAudioEngine) {
        if let obs = engineConfigObserver {
            NotificationCenter.default.removeObserver(obs)
            engineConfigObserver = nil
        }
        audioEngine = engine
        audioEngineStartedAt = .now
        // Stop cleanly if audio hardware changes (AirPods / Bluetooth / USB mic connected or removed).
        // Ignore transient notifications in the first 500ms only while the engine is still running;
        // if AVAudioEngine already stopped itself (e.g. HFP 48kHz -> 16kHz switch), stop immediately.
        let engineId = ObjectIdentifier(engine)
        engineConfigObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: engine,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self,
                      let active = self.audioEngine,
                      ObjectIdentifier(active) == engineId else { return }
                if active.isRunning,
                   let started = self.audioEngineStartedAt,
                   Date.now.timeIntervalSince(started) < 0.5 {
                    return
                }
                self.stopForBackground()
            }
        }
    }

    private func stopAudioEngineOnly() {
        if let obs = engineConfigObserver {
            NotificationCenter.default.removeObserver(obs)
            engineConfigObserver = nil
        }
        audioEngineStartedAt = nil
        if let engine = audioEngine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
            audioEngine = nil
        }
    }

    private func teardownAudio() {
        stopAudioEngineOnly()
        fallbackMeterTask?.cancel(); fallbackMeterTask = nil
        if let r = fallbackRecorder {
            r.stop()
            fallbackRecorder = nil
        }
        if let u = fallbackURL {
            try? FileManager.default.removeItem(at: u)
            fallbackURL = nil
        }
        fallbackStartedAt = nil
    }

    private func teardownAllEngines(cancelAnalyzer: Bool) {
        silenceTask?.cancel(); silenceTask = nil
        autoSendCountdown = nil
        teardownAudio()
        analyzerInput?.finish(); analyzerInput = nil
        analyzerCollector?.cancel(); analyzerCollector = nil
        if let activeAnalyzer = analyzer {
            analyzer = nil
            if cancelAnalyzer {
                Task { await activeAnalyzer.cancelAndFinishNow() }
            }
        }
        resumeSFFinalWaiter()
        sfRequest?.endAudio(); sfRequest = nil
        sfTask?.cancel(); sfTask = nil
        sfRecognizer = nil
        sfTaskEnded = false
    }

    private func ensureLifecycleObservers() {
        guard !observersInstalled else { return }
        observersInstalled = true
        #if os(iOS)
        let interruption = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  AVAudioSession.InterruptionType(rawValue: raw) == .began else { return }
            MainActor.assumeIsolated { self?.stopForBackground() }
        }
        let bg = NotificationCenter.default.addObserver(
            forName: UIApplication.didEnterBackgroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            // Run synchronously on main queue so audio engine/session teardown finishes before iOS suspends the process.
            MainActor.assumeIsolated { self?.stopForBackground() }
        }
        observers = [interruption, bg]
        #else
        // On macOS, stop on app hide (not resign-active) so users can read another reference window side-by-side while dictating.
        let hide = NotificationCenter.default.addObserver(
            forName: NSApplication.didHideNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.stopForBackground() }
        }
        observers = [hide]
        #endif
    }

    #if DEBUG
    /// Launch-arg preview helper (`-axVoicePreview listening|autosend|denied`) for Simulator visual verification.
    func applyDebugPreviewIfRequested(into text: inout String) {
        let args = ProcessInfo.processInfo.arguments
        guard let idx = args.firstIndex(of: "-axVoicePreview"), idx + 1 < args.count else { return }
        let mode = args[idx + 1]
        guard state == .idle else { return }
        switch mode {
        case "listening":
            let g = machine.beginPreparing(baseText: text, autoSend: false)
            _ = machine.didStartListening(generation: g, engine: .speechAnalyzer, at: .now)
            let samples: [Double] = [0.18, 0.35, 0.62, 0.48, 0.85, 0.72, 0.40, 0.90, 0.65, 0.52, 0.78, 0.44, 0.30, 0.68, 0.55, 0.25]
            for s in samples { _ = machine.receiveLevel(generation: g, normalized: s) }
            if let merged = machine.receiveIncremental(generation: g, text: "라떼야 오늘 오후 회의 일정 정리해서 알려 줘.", isFinal: false, at: .now) {
                text = merged
            }
            syncStateFromMachine()
            syncWaveformFromMachine()
        case "autosend":
            let g = machine.beginPreparing(baseText: text, autoSend: true)
            _ = machine.didStartListening(generation: g, engine: .speechAnalyzer, at: .now)
            let samples: [Double] = [0.10, 0.14, 0.22, 0.16, 0.12, 0.08, 0.06, 0.09, 0.05, 0.07, 0.04, 0.05, 0.03, 0.04, 0.03, 0.02]
            for s in samples { _ = machine.receiveLevel(generation: g, normalized: s) }
            if let merged = machine.receiveIncremental(generation: g, text: "네, 바로 진행해 주세요.", isFinal: true, at: .now) {
                text = merged
            }
            autoSendCountdown = 1.2
            syncStateFromMachine()
            syncWaveformFromMachine()
        case "denied":
            let g = machine.beginPreparing(baseText: text, autoSend: false)
            _ = machine.deny(generation: g, issue: .speechRecognition)
            syncStateFromMachine()
        default:
            break
        }
    }
    #endif
}

/// CoreAudio tap relay: converts PCM for `SpeechAnalyzer` / forwards to `SFSpeechRecognizer` and computes
/// throttled RMS levels off the main thread.
private final class VoiceAudioTapRelay: @unchecked Sendable {
    private let converter: AVAudioConverter?
    private let onAnalyzerInput: ((AnalyzerInput) -> Void)?
    private let onSFBuffer: ((AVAudioPCMBuffer) -> Void)?
    private let onLevel: (Double) -> Void
    private let lock = NSLock()
    private var lastLevelTime: CFAbsoluteTime = 0

    init(
        converter: AVAudioConverter?,
        onAnalyzerInput: ((AnalyzerInput) -> Void)? = nil,
        onSFBuffer: ((AVAudioPCMBuffer) -> Void)? = nil,
        onLevel: @escaping (Double) -> Void
    ) {
        self.converter = converter
        self.onAnalyzerInput = onAnalyzerInput
        self.onSFBuffer = onSFBuffer
        self.onLevel = onLevel
    }

    func handleAnalyzerBuffer(_ buffer: AVAudioPCMBuffer) {
        emitLevelIfDue(buffer)
        guard let onAnalyzerInput else { return }
        if let converter {
            if let converted = Self.convert(buffer, with: converter) {
                onAnalyzerInput(AnalyzerInput(buffer: converted))
            }
        } else if let copy = Self.copy(buffer) {
            onAnalyzerInput(AnalyzerInput(buffer: copy))
        }
    }

    func handleSFBuffer(_ buffer: AVAudioPCMBuffer) {
        emitLevelIfDue(buffer)
        onSFBuffer?(buffer)
    }

    private func emitLevelIfDue(_ buffer: AVAudioPCMBuffer) {
        let now = CFAbsoluteTimeGetCurrent()
        let shouldEmit = lock.withLock { () -> Bool in
            guard now - lastLevelTime >= 0.065 else { return false }
            lastLevelTime = now
            return true
        }
        guard shouldEmit else { return }
        onLevel(Self.rmsLevel(buffer))
    }

    private static func rmsLevel(_ buffer: AVAudioPCMBuffer) -> Double {
        let frames = Int(buffer.frameLength)
        guard frames > 0 else { return 0 }
        var sum: Double = 0
        if let ch = buffer.floatChannelData?[0] {
            for i in 0..<frames {
                let s = Double(ch[i])
                sum += s * s
            }
        } else if let ch = buffer.int16ChannelData?[0] {
            let scale = 1.0 / Double(Int16.max)
            for i in 0..<frames {
                let s = Double(ch[i]) * scale
                sum += s * s
            }
        } else if let ch = buffer.int32ChannelData?[0] {
            let scale = 1.0 / Double(Int32.max)
            for i in 0..<frames {
                let s = Double(ch[i]) * scale
                sum += s * s
            }
        } else {
            return 0
        }
        let rms = sqrt(sum / Double(frames))
        let db = 20 * log10(max(rms, 1e-7))
        return max(0, min(1, (db + 55) / 47))
    }

    private static func copy(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard buffer.frameLength > 0,
              let copy = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: buffer.frameLength) else {
            return nil
        }
        copy.frameLength = buffer.frameLength
        let channelCount = Int(buffer.format.channelCount)
        let frames = Int(buffer.frameLength)
        let interleaved = buffer.format.isInterleaved
        if let src = buffer.floatChannelData, let dst = copy.floatChannelData {
            if interleaved {
                dst[0].update(from: src[0], count: frames * channelCount)
            } else {
                for c in 0..<channelCount {
                    dst[c].update(from: src[c], count: frames)
                }
            }
            return copy
        }
        if let src = buffer.int16ChannelData, let dst = copy.int16ChannelData {
            if interleaved {
                dst[0].update(from: src[0], count: frames * channelCount)
            } else {
                for c in 0..<channelCount {
                    dst[c].update(from: src[c], count: frames)
                }
            }
            return copy
        }
        if let src = buffer.int32ChannelData, let dst = copy.int32ChannelData {
            if interleaved {
                dst[0].update(from: src[0], count: frames * channelCount)
            } else {
                for c in 0..<channelCount {
                    dst[c].update(from: src[c], count: frames)
                }
            }
            return copy
        }
        return nil
    }

    private static func convert(_ buffer: AVAudioPCMBuffer, with converter: AVAudioConverter) -> AVAudioPCMBuffer? {
        guard buffer.frameLength > 0,
              buffer.format == converter.inputFormat,
              buffer.format.sampleRate > 0,
              converter.outputFormat.sampleRate > 0 else {
            return nil
        }
        let ratio = converter.outputFormat.sampleRate / buffer.format.sampleRate
        let scaled = (Double(buffer.frameLength) * ratio).rounded(.up)
        guard scaled.isFinite, scaled > 0, scaled < Double(AVAudioFrameCount.max - 16) else {
            return nil
        }
        // Add small headroom for non-integer resampling ratios (e.g. 44.1kHz -> 16kHz).
        let capacity = AVAudioFrameCount(scaled) + 16
        guard let output = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: capacity) else {
            return nil
        }
        var consumed = false
        var error: NSError?
        let status = converter.convert(to: output, error: &error) { _, inputStatus in
            if consumed {
                inputStatus.pointee = .noDataNow
                return nil
            }
            consumed = true
            inputStatus.pointee = .haveData
            return buffer
        }
        guard status != .error, output.frameLength > 0 else { return nil }
        return output
    }
}

#if os(iOS)
@MainActor
private final class BackgroundTaskBox {
    var id: UIBackgroundTaskIdentifier = .invalid
    func end() {
        guard id != .invalid else { return }
        let current = id
        id = .invalid
        UIApplication.shared.endBackgroundTask(current)
    }
}
#endif

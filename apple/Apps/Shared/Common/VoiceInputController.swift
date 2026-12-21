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
    func tryBegin(_ key: String) -> Bool { inFlight.insert(key).inserted }
    func end(_ key: String) { inFlight.remove(key) }
}

/// Real-time Korean voice dictation controller (on-device first: `SpeechAnalyzer` -> `SFSpeechRecognizer` -> server fallback).
@MainActor @Observable
final class VoiceInputController {
    private(set) var state: VoiceInputState = .idle
    private(set) var waveform: [Double] = Array(repeating: 0, count: VoiceInputSettings.waveformBarCount)
    private(set) var holdToTalk: Bool = false
    private(set) var autoSendEnabled: Bool = VoiceInputSettings.defaultAutoSend
    private(set) var autoSendCountdown: TimeInterval?
    /// Incremented only when dictation finishes normally into a non-empty draft.
    private(set) var finishedToDraftCount: Int = 0

    var isActive: Bool { state.isActive }
    var isListening: Bool { state.isListening }
    var isBusyFinishing: Bool { state.isBusyFinishing }

    @ObservationIgnored var onTextChange: ((String) -> Void)?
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

    // MARK: - Shared helpers

    private func syncUI(waveform includeWaveform: Bool = false) {
        if state != machine.state { state = machine.state }
        if holdToTalk != machine.holdToTalk { holdToTalk = machine.holdToTalk }
        if autoSendEnabled != machine.autoSend.enabled { autoSendEnabled = machine.autoSend.enabled }
        if includeWaveform { waveform = machine.waveform }
    }

    private func cancelTasksAndTeardown() {
        startTask?.cancel(); startTask = nil
        stopTask?.cancel(); stopTask = nil
        fallbackUploadTask?.cancel(); fallbackUploadTask = nil
        teardownAllEngines(cancelAnalyzer: true)
    }

    private func failSession(
        generation gen: Int,
        claim: UUID? = nil,
        message: String,
        teardown: Bool = false,
        haptic: Bool = false,
        syncWaveform: Bool = false
    ) {
        if teardown { teardownAllEngines(cancelAnalyzer: true) }
        guard let preserved = machine.fail(generation: gen, message: message) else { return }
        if let claim { releaseClaimAndDeactivateIfUnused(claim) }
        syncUI(waveform: syncWaveform)
        onTextChange?(preserved)
        if haptic { Haptics.voiceCancel() }
    }

    private func denySession(generation gen: Int, claim: UUID, issue: VoicePermissionIssue) {
        guard machine.deny(generation: gen, issue: issue) else { return }
        releaseClaimAndDeactivateIfUnused(claim)
        syncUI()
        Haptics.voiceCancel()
    }

    private func beginListening(
        generation gen: Int,
        engine: VoiceEngineKind,
        audioEngine: AVAudioEngine? = nil,
        watchSilence: Bool = true
    ) {
        if let audioEngine { attachAudioEngine(audioEngine) }
        _ = machine.didStartListening(generation: gen, engine: engine, at: .now)
        syncUI()
        if watchSilence { startSilenceWatcher(generation: gen) }
    }

    private func startAudioTapEngine(
        _ engine: AVAudioEngine,
        format: AVAudioFormat,
        generation gen: Int,
        onBuffer: @escaping @Sendable (AVAudioPCMBuffer) -> Void
    ) -> Bool {
        let relay = VoiceAudioTapRelay(onBuffer: onBuffer) { [weak self] level in
            Task { @MainActor [weak self] in
                guard let self, self.machine.receiveLevel(generation: gen, normalized: level) else { return }
                self.waveform = self.machine.waveform
            }
        }
        let inputNode = engine.inputNode
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in relay.handle(buffer) }
        do {
            engine.prepare()
            try engine.start()
            return true
        } catch {
            inputNode.removeTap(onBus: 0)
            engine.stop()
            return false
        }
    }

    private static func scheduleTimeout(_ duration: Duration, action: @escaping @Sendable () async -> Void) -> Task<Void, Never> {
        Task {
            do {
                try await Task.sleep(for: duration)
                if !Task.isCancelled { await action() }
            } catch {}
        }
    }

    // MARK: - Public controls

    func syncAutoSend(_ enabled: Bool) {
        machine.setAutoSend(enabled: enabled, at: .now)
        autoSendEnabled = enabled
        if !enabled { autoSendCountdown = nil }
    }

    func convertHoldToTap() {
        machine.setHoldToTalk(false)
        syncUI()
    }

    func handleExternalDraftChange(_ currentText: String) {
        guard machine.didUserEditExternally(currentText) else { return }
        if machine.rebaseTranscribingDraft(to: currentText) { return }
        let gen = machine.generation, claim = claimId
        cancelTasksAndTeardown()
        _ = machine.finish(generation: gen, autoSendIfEnabled: false)
        releaseClaimAndDeactivateIfUnused(claim)
        syncUI(waveform: true)
    }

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
        self.onAutoSend = onAutoSend
        serverClientProvider = client
        serverDictationAllowed = canUseServerFallback

        guard let claim = AudioInputCoordinator.shared.claimVoiceInput(stop: { [weak self] in self?.stopForBackground() }) else {
            let g = machine.beginPreparing(baseText: baseText, autoSend: autoSend, holdToTalk: holdToTalk)
            _ = machine.fail(generation: g, message: "다른 녹음이 진행 중이에요. 녹음을 끝낸 뒤 말해 주세요.")
            syncUI()
            Haptics.voiceCancel()
            return
        }
        claimId = claim
        let gen = machine.beginPreparing(baseText: baseText, autoSend: autoSend, holdToTalk: holdToTalk)
        autoSendCountdown = nil
        syncUI(waveform: true)
        Haptics.voiceStart()

        startTask?.cancel()
        startTask = Task { [weak self] in
            await self?.runStart(generation: gen, claim: claim, forceServerFallback: forceServerFallback)
        }
    }

    func stop(autoSendTrigger: Bool = false) {
        let gen = machine.generation, claim = claimId
        switch machine.state {
        case .preparing:
            startTask?.cancel(); startTask = nil
            teardownAllEngines(cancelAnalyzer: true)
            let restored = machine.cancel()
            releaseClaimAndDeactivateIfUnused(claim)
            syncUI(waveform: true)
            onTextChange?(restored)
            Haptics.voiceStop()
        case .listening:
            guard let engine = machine.beginFinalizing(generation: gen, allowAutoSend: autoSendTrigger) else { return }
            startTask?.cancel(); startTask = nil
            silenceTask?.cancel(); silenceTask = nil
            autoSendCountdown = nil
            syncUI()
            Haptics.voiceStop()
            stopTask = Task { [weak self] in
                switch engine {
                case .speechAnalyzer: await self?.finishSpeechAnalyzer(generation: gen, claim: claim)
                case .speechRecognizer: await self?.finishSpeechRecognizer(generation: gen, claim: claim)
                case .serverFallback: await self?.finishServerFallback(generation: gen, claim: claim)
                }
            }
        default:
            return
        }
    }

    func cancel() {
        let claim = claimId
        cancelTasksAndTeardown()
        let restored = machine.cancel()
        releaseClaimAndDeactivateIfUnused(claim)
        syncUI(waveform: true)
        onTextChange?(restored)
        Haptics.voiceCancel()
    }

    func stopForBackground() {
        guard machine.state.isActive else { return }
        if machine.state == .transcribing { machine.clearPendingAutoSend(); return }
        let gen = machine.generation, claim = claimId
        cancelTasksAndTeardown()
        let result = machine.finish(generation: gen, autoSendIfEnabled: false)
        releaseClaimAndDeactivateIfUnused(claim)
        syncUI(waveform: true)
        if let result { onTextChange?(result.text) }
    }

    func stopOnDisappear() {
        if machine.state.isActive {
            let gen = machine.generation, claim = claimId
            cancelTasksAndTeardown()
            _ = machine.finish(generation: gen, autoSendIfEnabled: false)
            releaseClaimAndDeactivateIfUnused(claim)
            syncUI(waveform: true)
        }
        onTextChange = nil; onAutoSend = nil; serverClientProvider = nil; serverDictationAllowed = nil
    }

    func dismissNotice() { machine.dismissNotice(); syncUI() }

    static func openSettings(for issue: VoicePermissionIssue) {
        #if os(iOS)
        if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
        #else
        let pane = issue == .microphone ? "Privacy_Microphone" : "Privacy_SpeechRecognition"
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)") { NSWorkspace.shared.open(url) }
        #endif
    }

    // MARK: - Startup & engine resolution

    private func runStart(generation gen: Int, claim: UUID, forceServerFallback: Bool) async {
        let micOK = await AVAudioApplication.requestRecordPermission()
        guard !Task.isCancelled, gen == machine.generation else { return }
        guard micOK else { denySession(generation: gen, claim: claim, issue: .microphone); return }
        if forceServerFallback { await startServerFallback(generation: gen, claim: claim); return }

        let speechStatus = await requestSpeechAuthorization()
        guard !Task.isCancelled, gen == machine.generation else { return }
        guard speechStatus == .authorized else { denySession(generation: gen, claim: claim, issue: .speechRecognition); return }

        if await tryStartSpeechAnalyzer(generation: gen, claim: claim) { return }
        guard !Task.isCancelled, gen == machine.generation else { return }
        if tryStartOnDeviceSpeechRecognizer(generation: gen, claim: claim) { return }
        guard !Task.isCancelled, gen == machine.generation else { return }
        if canUseServerFallbackNow() { await startServerFallback(generation: gen, claim: claim); return }

        failSession(
            generation: gen, claim: claim,
            message: "지금은 음성 인식을 쓸 수 없어요. 한국어 온디바이스 모델이 설치되거나 서버에 연결되면 바로 돼요.",
            haptic: true
        )
    }

    private func requestSpeechAuthorization() async -> SFSpeechRecognizerAuthorizationStatus {
        let current = SFSpeechRecognizer.authorizationStatus()
        guard current == .notDetermined else { return current }
        return await withCheckedContinuation { cont in SFSpeechRecognizer.requestAuthorization { cont.resume(returning: $0) } }
    }

    private func canUseServerFallbackNow() -> Bool {
        serverClientProvider?() != nil && (serverDictationAllowed?() ?? false)
    }

    // MARK: - Tier 1: SpeechAnalyzer

    private enum AnalyzerChoice {
        case speech(SpeechTranscriber), dictation(DictationTranscriber)
        var module: any SpeechModule { switch self { case .speech(let t): t; case .dictation(let t): t } }
    }

    private func tryStartSpeechAnalyzer(generation gen: Int, claim: UUID) async -> Bool {
        guard let choice = await resolveSpeechAnalyzerChoice(), !Task.isCancelled, gen == machine.generation,
              (try? activateAudioSession()) != nil else { return false }

        let engine = AVAudioEngine()
        let hintFormat = engine.inputNode.outputFormat(forBus: 0)
        guard hintFormat.sampleRate > 0, hintFormat.channelCount > 0,
              let analyzerFormat = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [choice.module], considering: hintFormat)
        else {
            if gen == machine.generation { deactivateAudioSessionIfUnused(ignoring: claim) }
            return false
        }
        guard !Task.isCancelled, gen == machine.generation else { return false }

        let (stream, inputContinuation) = AsyncStream.makeStream(of: AnalyzerInput.self)
        let speechAnalyzer = SpeechAnalyzer(modules: [choice.module])
        func abortAnalyzer() async {
            inputContinuation.finish()
            await speechAnalyzer.cancelAndFinishNow()
            if gen == machine.generation { deactivateAudioSessionIfUnused(ignoring: claim) }
        }

        // Start analyzer before inspecting live format & installing tap so route changes across `await` cannot mismatch.
        do { try await speechAnalyzer.start(inputSequence: stream) } catch { await abortAnalyzer(); return false }
        guard !Task.isCancelled, gen == machine.generation else {
            inputContinuation.finish(); await speechAnalyzer.cancelAndFinishNow(); return false
        }

        let liveFormat = engine.inputNode.outputFormat(forBus: 0)
        guard liveFormat.sampleRate > 0, liveFormat.channelCount > 0 else { await abortAnalyzer(); return false }

        var converter: AVAudioConverter?
        if analyzerFormat != liveFormat {
            guard let resampler = AVAudioConverter(from: liveFormat, to: analyzerFormat) else { await abortAnalyzer(); return false }
            resampler.primeMethod = .none
            converter = resampler
        }

        let activeConverter = converter
        let started = startAudioTapEngine(engine, format: liveFormat, generation: gen) { buffer in
            if let activeConverter {
                if let converted = VoiceAudioTapRelay.convert(buffer, with: activeConverter) {
                    inputContinuation.yield(AnalyzerInput(buffer: converted))
                }
            } else if let copy = VoiceAudioTapRelay.copy(buffer) {
                inputContinuation.yield(AnalyzerInput(buffer: copy))
            }
        }
        guard started else { await abortAnalyzer(); return false }

        analyzer = speechAnalyzer; analyzerInput = inputContinuation
        beginListening(generation: gen, engine: .speechAnalyzer, audioEngine: engine)
        switch choice {
        case .speech(let t): analyzerCollector = makeCollector(results: t.results, generation: gen, claim: claim) { $0.text }
        case .dictation(let t): analyzerCollector = makeCollector(results: t.results, generation: gen, claim: claim) { $0.text }
        }
        return true
    }

    private func makeCollector<Results: AsyncSequence & Sendable>(
        results: Results, generation gen: Int, claim: UUID,
        extract: @escaping @Sendable (Results.Element) -> AttributedString
    ) -> Task<Void, Never> where Results.Element: SpeechModuleResult {
        Task { [weak self] in
            do {
                for try await item in results {
                    if Task.isCancelled { break }
                    let words = String(extract(item).characters), final = item.isFinal
                    await MainActor.run { [weak self] in
                        guard let self, let merged = self.machine.receiveIncremental(generation: gen, text: words, isFinal: final, at: .now) else { return }
                        self.onTextChange?(merged)
                    }
                }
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
                        self.failSession(generation: gen, claim: claim, message: "음성 인식이 중단됐어요. 다시 눌러서 이어 말할 수 있어요.", teardown: true, syncWaveform: true)
                    }
                }
            }
        }
    }

    private func resolveSpeechAnalyzerChoice() async -> AnalyzerChoice? {
        var speechPending = false
        if SpeechTranscriber.isAvailable, let locale = Self.bestKoreanLocale(from: await SpeechTranscriber.supportedLocales) {
            let t = SpeechTranscriber(locale: locale, preset: .progressiveTranscription)
            switch await Self.checkModule(t, formats: await t.availableCompatibleAudioFormats, locale: locale, keyPrefix: "speech", allowWarm: true) {
            case .ready: return .speech(t)
            case .pending: speechPending = true
            case .unavailable: break
            }
        }
        if let locale = Self.bestKoreanLocale(from: await DictationTranscriber.supportedLocales) {
            let t = DictationTranscriber(
                locale: locale, contentHints: [.shortForm], transcriptionOptions: [.punctuation],
                reportingOptions: [.volatileResults, .frequentFinalization], attributeOptions: []
            )
            if await Self.checkModule(t, formats: await t.availableCompatibleAudioFormats, locale: locale, keyPrefix: "dictation", allowWarm: !speechPending) == .ready {
                return .dictation(t)
            }
        }
        return nil
    }

    private enum ModuleReadiness { case ready, pending, unavailable }

    private static func checkModule(
        _ module: any SpeechModule, formats: [AVAudioFormat], locale: Locale, keyPrefix: String, allowWarm: Bool
    ) async -> ModuleReadiness {
        let status = await AssetInventory.status(forModules: [module])
        if status == .installed, !formats.isEmpty { return .ready }
        if status == .supported || status == .downloading {
            if status == .supported && allowWarm { warmOnDeviceAssets(key: "\(keyPrefix):\(locale.identifier(.bcp47))", locale: locale, module: module) }
            return .pending
        }
        return .unavailable
    }

    private static func bestKoreanLocale(from supported: [Locale]) -> Locale? {
        let ko = supported.filter { $0.language.languageCode?.identifier == "ko" }
        return ko.first(where: { $0.region?.identifier == "KR" }) ?? ko.first
    }

    private static func warmOnDeviceAssets(key: String, locale: Locale, module: any SpeechModule) {
        Task.detached(priority: .utility) {
            guard await OnDeviceAssetWarmupGate.shared.tryBegin(key) else { return }
            defer { Task { await OnDeviceAssetWarmupGate.shared.end(key) } }
            do {
                let reserved = await AssetInventory.reservedLocales
                if !reserved.contains(where: { $0.identifier(.bcp47) == locale.identifier(.bcp47) }) {
                    guard reserved.count < AssetInventory.maximumReservedLocales else { return }
                    try await AssetInventory.reserve(locale: locale)
                }
                if let req = try await AssetInventory.assetInstallationRequest(supporting: [module]) {
                    try await req.downloadAndInstall()
                }
            } catch {}
        }
    }

    private func finishSpeechAnalyzer(generation gen: Int, claim: UUID?) async {
        guard !Task.isCancelled, gen == machine.generation else { return }
        stopAudioEngineOnly()
        let activeAnalyzer = analyzer, activeInput = analyzerInput, activeCollector = analyzerCollector
        analyzer = nil; analyzerInput = nil; analyzerCollector = nil
        activeInput?.finish()

        await withTaskCancellationHandler {
            if let activeAnalyzer {
                let t = Self.scheduleTimeout(Self.analyzerFinalizeTimeout) { await activeAnalyzer.cancelAndFinishNow() }
                try? await activeAnalyzer.finalizeAndFinishThroughEndOfInput()
                t.cancel()
            }
            guard !Task.isCancelled, gen == self.machine.generation else { activeCollector?.cancel(); return }
            if let activeCollector {
                let t = Self.scheduleTimeout(Self.analyzerDrainTimeout) { activeCollector.cancel() }
                await activeCollector.value
                t.cancel()
            }
        } onCancel: {
            activeCollector?.cancel()
            if let activeAnalyzer { Task { await activeAnalyzer.cancelAndFinishNow() } }
        }

        guard !Task.isCancelled, gen == machine.generation else { return }
        completeFinish(generation: gen, claim: claim, serverText: nil)
    }

    // MARK: - Tier 2: SFSpeechRecognizer (strictly on-device)

    private func tryStartOnDeviceSpeechRecognizer(generation gen: Int, claim: UUID) -> Bool {
        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: Self.koreanLocaleId)),
              recognizer.isAvailable, recognizer.supportsOnDeviceRecognition,
              (try? activateAudioSession()) != nil else { return false }

        let engine = AVAudioEngine()
        let inputFormat = engine.inputNode.outputFormat(forBus: 0)
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
            deactivateAudioSessionIfUnused(ignoring: claim)
            return false
        }

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.addsPunctuation = true
        request.taskHint = .dictation
        request.requiresOnDeviceRecognition = true

        sfTaskEnded = false
        let requestId = ObjectIdentifier(request)
        let task = recognizer.recognitionTask(with: request) { [weak self] result, error in
            let text = result?.bestTranscription.formattedString, isFinal = result?.isFinal ?? false, hasError = error != nil
            Task { @MainActor [weak self] in
                guard let self, gen == self.machine.generation,
                      let activeReq = self.sfRequest, ObjectIdentifier(activeReq) == requestId,
                      self.machine.state.engine == .speechRecognizer else { return }
                if let text, let merged = self.machine.receiveCumulative(generation: gen, text: text, isFinal: isFinal, at: .now) {
                    self.onTextChange?(merged)
                }
                if isFinal || hasError { self.sfTaskEnded = true; self.resumeSFFinalWaiter() }
                if isFinal, self.machine.state.isListening { self.stop(autoSendTrigger: false); return }
                if hasError, !isFinal, self.machine.state.isListening {
                    if self.machine.merger.hasSpokenContent { self.stop(autoSendTrigger: false) }
                    else { self.failSession(generation: gen, claim: claim, message: "말소리를 인식하지 못했어요. 다시 눌러서 말해 주세요.", teardown: true, syncWaveform: true) }
                }
            }
        }

        guard startAudioTapEngine(engine, format: inputFormat, generation: gen, onBuffer: { request.append($0) }) else {
            request.endAudio(); task.cancel()
            deactivateAudioSessionIfUnused(ignoring: claim)
            return false
        }

        sfRecognizer = recognizer; sfRequest = request; sfTask = task
        beginListening(generation: gen, engine: .speechRecognizer, audioEngine: engine)
        return true
    }

    private func resumeSFFinalWaiter() {
        if let waiter = sfFinalWaiter { sfFinalWaiter = nil; waiter.resume() }
    }

    private func finishSpeechRecognizer(generation gen: Int, claim: UUID?) async {
        guard !Task.isCancelled, gen == machine.generation else { return }
        stopAudioEngineOnly()
        let activeTask = sfTask, activeRequest = sfRequest
        activeRequest?.endAudio()

        if activeTask != nil && !sfTaskEnded {
            activeTask?.finish()
            let timeout = Self.scheduleTimeout(Self.sfFinalizeTimeout) { [weak self] in
                await MainActor.run { if let self, self.machine.generation == gen { self.resumeSFFinalWaiter() } }
            }
            await withTaskCancellationHandler {
                await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                    if Task.isCancelled || self.machine.generation != gen || self.sfTaskEnded { cont.resume() }
                    else { self.resumeSFFinalWaiter(); self.sfFinalWaiter = cont }
                }
            } onCancel: {
                Task { @MainActor [weak self] in if let self, self.machine.generation == gen { self.resumeSFFinalWaiter() } }
            }
            timeout.cancel()
        }

        guard !Task.isCancelled, gen == machine.generation else { return }
        if sfTask === activeTask { sfTask?.cancel(); sfTask = nil }
        if sfRequest === activeRequest { sfRequest = nil }
        sfRecognizer = nil; sfTaskEnded = false
        completeFinish(generation: gen, claim: claim, serverText: nil)
    }

    // MARK: - Tier 3: Server dictation fallback (`POST dictation`)

    private func startServerFallback(generation gen: Int, claim: UUID) async {
        guard canUseServerFallbackNow() else { failSession(generation: gen, claim: claim, message: "서버에 연결되어 있지 않아 받아쓰기를 쓸 수 없어요."); return }
        guard (try? activateAudioSession()) != nil else { failSession(generation: gen, claim: claim, message: "마이크를 켜지 못했어요."); return }

        let url = FileManager.default.temporaryDirectory.appending(path: "voice-fallback-\(UUID().uuidString.prefix(8)).m4a")
        Self.cleanupStaleFallbackFiles(excluding: url.lastPathComponent)
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 16_000,
            AVNumberOfChannelsKey: 1, AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue,
        ]
        guard let recorder = try? AVAudioRecorder(url: url, settings: settings),
              { recorder.isMeteringEnabled = true; return recorder.record() }() else {
            try? FileManager.default.removeItem(at: url)
            failSession(generation: gen, claim: claim, message: "녹음을 시작하지 못했어요.")
            return
        }
        fallbackRecorder = recorder; fallbackURL = url; fallbackStartedAt = .now; fallbackPeakDb = -160
        beginListening(generation: gen, engine: .serverFallback, watchSilence: false)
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
        if machine.receiveLevel(generation: gen, normalized: normalized) { waveform = machine.waveform }
        if let started = fallbackStartedAt, Date.now.timeIntervalSince(started) >= VoiceInputSettings.maxRecordingDuration {
            stop(autoSendTrigger: false)
        }
    }

    private static func cleanupStaleFallbackFiles(excluding keepName: String) {
        Task.detached(priority: .utility) {
            let fm = FileManager.default, cutoff = Date.now.addingTimeInterval(-600)
            guard let items = try? fm.contentsOfDirectory(
                at: fm.temporaryDirectory, includingPropertiesForKeys: [.contentModificationDateKey], options: .skipsHiddenFiles
            ) else { return }
            for item in items where item.lastPathComponent.hasPrefix("voice-fallback-")
                && item.pathExtension == "m4a" && item.lastPathComponent != keepName {
                let modified = (try? item.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                if modified < cutoff { try? fm.removeItem(at: item) }
            }
        }
    }

    private func finishServerFallback(generation gen: Int, claim: UUID?) async {
        guard !Task.isCancelled, gen == machine.generation else { return }
        fallbackMeterTask?.cancel(); fallbackMeterTask = nil
        let recorder = fallbackRecorder, url = fallbackURL, started = fallbackStartedAt
        if let recorder { recorder.updateMeters(); fallbackPeakDb = max(fallbackPeakDb, recorder.peakPower(forChannel: 0)) }
        let peak = fallbackPeakDb
        fallbackRecorder = nil; fallbackURL = nil; fallbackStartedAt = nil
        recorder?.stop()
        releaseClaimAndDeactivateIfUnused(claim)

        guard let url, let started else { failSession(generation: gen, message: "녹음 파일을 찾지 못했어요."); return }
        func failCleanup(_ msg: String) { try? FileManager.default.removeItem(at: url); failSession(generation: gen, message: msg) }
        if Date.now.timeIntervalSince(started) < 0.4 { failCleanup("너무 짧아요. 조금 더 말한 뒤 멈춰 주세요."); return }
        if peak < -55 { failCleanup("마이크 소리가 들어오지 않아요. 조금 더 가까이에서 말해 주세요."); return }
        guard machine.beginTranscribing(generation: gen), let client = serverClientProvider?() else {
            failCleanup("받아쓰기 서버에 연결하지 못했어요."); return
        }
        syncUI()

        fallbackUploadTask = Task { [weak self] in
            defer { try? FileManager.default.removeItem(at: url) }
            guard !Task.isCancelled else { return }
            #if os(iOS)
            let bgBox = BackgroundTaskBox()
            bgBox.id = UIApplication.shared.beginBackgroundTask(withName: "AXVoiceDictationUpload") { [weak self] in
                MainActor.assumeIsolated {
                    bgBox.end()
                    guard let self else { return }
                    self.fallbackUploadTask?.cancel()
                    if self.machine.generation == gen, self.machine.state == .transcribing {
                        self.failSession(generation: gen, message: "백그라운드 시간이 지나 받아쓰기가 중단됐어요. 다시 시도해 주세요.")
                    }
                }
            }
            defer { bgBox.end() }
            #endif

            let data = await Task.detached(priority: .userInitiated) { try? Data(contentsOf: url) }.value
            guard !Task.isCancelled else { return }
            guard let data else {
                await MainActor.run { if let self, gen == self.machine.generation { self.failSession(generation: gen, message: "녹음 파일을 읽지 못했어요.") } }
                return
            }
            do {
                let answer = try await client.dictate(data)
                guard !Task.isCancelled else { return }
                let words = (answer.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                await MainActor.run { [weak self] in
                    guard let self, gen == self.machine.generation else { return }
                    if words.isEmpty { self.failSession(generation: gen, message: answer.message ?? "말소리를 찾지 못했어요. 조금 더 크게 말해 주세요.") }
                    else { self.completeFinish(generation: gen, claim: nil, serverText: words) }
                }
            } catch {
                guard !Task.isCancelled else { return }
                await MainActor.run { [weak self] in
                    guard let self, gen == self.machine.generation else { return }
                    self.failSession(generation: gen, message: (error as? LocalizedError)?.errorDescription ?? "잠시 후 다시 해 주세요.")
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
                    self.autoSendCountdown = nil; self.stop(autoSendTrigger: false); return
                }
                switch self.machine.tickSilence(at: .now) {
                case .idle: if self.autoSendCountdown != nil { self.autoSendCountdown = nil }
                case .waiting(let remaining): self.autoSendCountdown = remaining
                case .shouldSend: self.autoSendCountdown = nil; self.stop(autoSendTrigger: true); return
                }
            }
        }
    }

    private func completeFinish(generation gen: Int, claim: UUID?, serverText: String?) {
        guard let result = machine.finish(generation: gen, serverText: serverText) else { return }
        releaseClaimAndDeactivateIfUnused(claim)
        syncUI(waveform: true)
        onTextChange?(result.text)
        if !result.spokenText.isEmpty { Haptics.success() }
        if result.shouldAutoSend { onAutoSend?() }
        else if result.shouldFocusDraft { finishedToDraftCount &+= 1 }
    }

    // MARK: - Audio & lifecycle helpers

    private func activateAudioSession() throws {
        #if os(iOS)
        let s = AVAudioSession.sharedInstance()
        try s.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetoothHFP, .duckOthers])
        try s.setActive(true)
        #endif
    }

    private func deactivateAudioSessionIfUnused(ignoring claim: UUID? = nil) {
        #if os(iOS)
        let coord = AudioInputCoordinator.shared
        guard !coord.meetingRecordingActive, !(coord.isAnyInputActive && !coord.isVoiceOwner(claim)) else { return }
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        #endif
    }

    private func releaseClaimAndDeactivateIfUnused(_ claim: UUID?) {
        if let claim, claimId == claim { claimId = nil }
        AudioInputCoordinator.shared.releaseVoiceInput(claim)
        #if os(iOS)
        guard !AudioInputCoordinator.shared.isAnyInputActive else { return }
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        #endif
    }

    private func attachAudioEngine(_ engine: AVAudioEngine) {
        if let obs = engineConfigObserver { NotificationCenter.default.removeObserver(obs); engineConfigObserver = nil }
        audioEngine = engine; audioEngineStartedAt = .now
        let engineId = ObjectIdentifier(engine)
        engineConfigObserver = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, let active = self.audioEngine, ObjectIdentifier(active) == engineId else { return }
                if active.isRunning, let started = self.audioEngineStartedAt, Date.now.timeIntervalSince(started) < 0.5 { return }
                self.stopForBackground()
            }
        }
    }

    private func stopAudioEngineOnly() {
        if let obs = engineConfigObserver { NotificationCenter.default.removeObserver(obs); engineConfigObserver = nil }
        audioEngineStartedAt = nil
        if let engine = audioEngine { engine.inputNode.removeTap(onBus: 0); engine.stop(); audioEngine = nil }
    }

    private func teardownAllEngines(cancelAnalyzer: Bool) {
        silenceTask?.cancel(); silenceTask = nil; autoSendCountdown = nil
        stopAudioEngineOnly()
        fallbackMeterTask?.cancel(); fallbackMeterTask = nil
        fallbackRecorder?.stop(); fallbackRecorder = nil
        if let u = fallbackURL { try? FileManager.default.removeItem(at: u); fallbackURL = nil }
        fallbackStartedAt = nil
        analyzerInput?.finish(); analyzerInput = nil
        analyzerCollector?.cancel(); analyzerCollector = nil
        if let activeAnalyzer = analyzer {
            analyzer = nil
            if cancelAnalyzer { Task { await activeAnalyzer.cancelAndFinishNow() } }
        }
        resumeSFFinalWaiter()
        sfRequest?.endAudio(); sfRequest = nil
        sfTask?.cancel(); sfTask = nil
        sfRecognizer = nil; sfTaskEnded = false
    }

    private func ensureLifecycleObservers() {
        guard !observersInstalled else { return }
        observersInstalled = true
        let nc = NotificationCenter.default
        #if os(iOS)
        let interruption = nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
            guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  AVAudioSession.InterruptionType(rawValue: raw) == .began else { return }
            MainActor.assumeIsolated { self?.stopForBackground() }
        }
        let bg = nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.stopForBackground() }
        }
        observers = [interruption, bg]
        #else
        observers = [nc.addObserver(forName: NSApplication.didHideNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.stopForBackground() }
        }]
        #endif
    }

    #if DEBUG
    func applyDebugPreviewIfRequested(into text: inout String) {
        let args = ProcessInfo.processInfo.arguments
        guard let idx = args.firstIndex(of: "-axVoicePreview"), idx + 1 < args.count, state == .idle else { return }
        let mode = args[idx + 1]
        if mode == "denied" {
            let g = machine.beginPreparing(baseText: text, autoSend: false)
            _ = machine.deny(generation: g, issue: .speechRecognition); syncUI(); return
        }
        guard mode == "listening" || mode == "autosend" else { return }
        let isAuto = (mode == "autosend")
        let g = machine.beginPreparing(baseText: text, autoSend: isAuto)
        _ = machine.didStartListening(generation: g, engine: .speechAnalyzer, at: .now)
        let samples = isAuto
            ? [0.10, 0.14, 0.22, 0.16, 0.12, 0.08, 0.06, 0.09, 0.05, 0.07, 0.04, 0.05, 0.03, 0.04, 0.03, 0.02]
            : [0.18, 0.35, 0.62, 0.48, 0.85, 0.72, 0.40, 0.90, 0.65, 0.52, 0.78, 0.44, 0.30, 0.68, 0.55, 0.25]
        for s in samples { _ = machine.receiveLevel(generation: g, normalized: s) }
        let sampleText = isAuto ? "네, 바로 진행해 주세요." : "라떼야 오늘 오후 회의 일정 정리해서 알려 줘."
        if let merged = machine.receiveIncremental(generation: g, text: sampleText, isFinal: isAuto, at: .now) { text = merged }
        if isAuto { autoSendCountdown = 1.2 }
        syncUI(waveform: true)
    }
    #endif
}

/// CoreAudio tap relay: emits throttled RMS levels and forwards PCM buffers to the active speech tier.
private final class VoiceAudioTapRelay: @unchecked Sendable {
    private let onBuffer: (AVAudioPCMBuffer) -> Void
    private let onLevel: (Double) -> Void
    private let lock = NSLock()
    private var lastLevelTime: CFAbsoluteTime = 0

    init(onBuffer: @escaping (AVAudioPCMBuffer) -> Void, onLevel: @escaping (Double) -> Void) {
        self.onBuffer = onBuffer
        self.onLevel = onLevel
    }

    func handle(_ buffer: AVAudioPCMBuffer) {
        let now = CFAbsoluteTimeGetCurrent()
        let due = lock.withLock { () -> Bool in
            guard now - lastLevelTime >= 0.065 else { return false }
            lastLevelTime = now; return true
        }
        if due { onLevel(Self.rmsLevel(buffer)) }
        onBuffer(buffer)
    }

    private static func rmsLevel(_ buffer: AVAudioPCMBuffer) -> Double {
        let frames = Int(buffer.frameLength)
        guard frames > 0 else { return 0 }
        var sum = 0.0
        if let ch = buffer.floatChannelData?[0] {
            for i in 0..<frames { let s = Double(ch[i]); sum += s * s }
        } else if let ch = buffer.int16ChannelData?[0] {
            let scale = 1.0 / Double(Int16.max)
            for i in 0..<frames { let s = Double(ch[i]) * scale; sum += s * s }
        } else if let ch = buffer.int32ChannelData?[0] {
            let scale = 1.0 / Double(Int32.max)
            for i in 0..<frames { let s = Double(ch[i]) * scale; sum += s * s }
        } else { return 0 }
        let db = 20 * log10(max(sqrt(sum / Double(frames)), 1e-7))
        return max(0, min(1, (db + 55) / 47))
    }

    static func copy(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard buffer.frameLength > 0, let out = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: buffer.frameLength) else { return nil }
        out.frameLength = buffer.frameLength
        let ch = Int(buffer.format.channelCount), frames = Int(buffer.frameLength), interleaved = buffer.format.isInterleaved
        func blit<T>(_ s: UnsafePointer<UnsafeMutablePointer<T>>, _ d: UnsafePointer<UnsafeMutablePointer<T>>) -> AVAudioPCMBuffer {
            if interleaved { d[0].update(from: s[0], count: frames * ch) } else { for c in 0..<ch { d[c].update(from: s[c], count: frames) } }
            return out
        }
        if let s = buffer.floatChannelData, let d = out.floatChannelData { return blit(s, d) }
        if let s = buffer.int16ChannelData, let d = out.int16ChannelData { return blit(s, d) }
        if let s = buffer.int32ChannelData, let d = out.int32ChannelData { return blit(s, d) }
        return nil
    }

    static func convert(_ buffer: AVAudioPCMBuffer, with converter: AVAudioConverter) -> AVAudioPCMBuffer? {
        guard buffer.frameLength > 0, buffer.format == converter.inputFormat,
              buffer.format.sampleRate > 0, converter.outputFormat.sampleRate > 0 else { return nil }
        let scaled = (Double(buffer.frameLength) * (converter.outputFormat.sampleRate / buffer.format.sampleRate)).rounded(.up)
        guard scaled.isFinite, scaled > 0, scaled < Double(AVAudioFrameCount.max - 16),
              let output = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: AVAudioFrameCount(scaled) + 16) else { return nil }
        var consumed = false, error: NSError?
        let status = converter.convert(to: output, error: &error) { _, inputStatus in
            if consumed { inputStatus.pointee = .noDataNow; return nil }
            consumed = true; inputStatus.pointee = .haveData; return buffer
        }
        return status != .error && output.frameLength > 0 ? output : nil
    }
}

#if os(iOS)
@MainActor
private final class BackgroundTaskBox {
    var id: UIBackgroundTaskIdentifier = .invalid
    func end() {
        guard id != .invalid else { return }
        let current = id; id = .invalid
        UIApplication.shared.endBackgroundTask(current)
    }
}
#endif

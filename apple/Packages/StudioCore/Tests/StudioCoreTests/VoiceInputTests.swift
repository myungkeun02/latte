import XCTest
@testable import StudioCore

final class VoiceInputTests: XCTestCase {

    // MARK: - Text merging & spacing

    func testMergeIncrementalPartialsAndFinalsIntoEmptyDraft() {
        var merger = VoiceTranscriptMerger(baseText: "")
        XCTAssertTrue(merger.acceptIncremental(text: "오늘", isFinal: false))
        XCTAssertEqual(merger.mergedText, "오늘")
        XCTAssertTrue(merger.acceptIncremental(text: "오늘 일정", isFinal: false))
        XCTAssertEqual(merger.mergedText, "오늘 일정")
        XCTAssertTrue(merger.acceptIncremental(text: "오늘 일정 알려 줘.", isFinal: true))
        XCTAssertEqual(merger.committed, "오늘 일정 알려 줘.")
        XCTAssertEqual(merger.tentative, "")
        XCTAssertEqual(merger.mergedText, "오늘 일정 알려 줘.")

        // Second sentence appends cleanly with a single space.
        XCTAssertTrue(merger.acceptIncremental(text: "오후에", isFinal: false))
        XCTAssertEqual(merger.mergedText, "오늘 일정 알려 줘. 오후에")
        XCTAssertTrue(merger.acceptIncremental(text: "오후에 회의 있어?", isFinal: true))
        XCTAssertEqual(merger.mergedText, "오늘 일정 알려 줘. 오후에 회의 있어?")
    }

    func testMergePreservesBaseDraftAndHandlesSpacingRules() {
        // Existing Hangul text gets a space before spoken Korean.
        var m1 = VoiceTranscriptMerger(baseText: "라떼야")
        m1.acceptIncremental(text: "메일 확인해 줘.", isFinal: true)
        XCTAssertEqual(m1.mergedText, "라떼야 메일 확인해 줘.")

        // Trailing space or newline does not double-space.
        var m2 = VoiceTranscriptMerger(baseText: "라떼야\n")
        m2.acceptIncremental(text: "정리해 줘", isFinal: true)
        XCTAssertEqual(m2.mergedText, "라떼야\n정리해 줘")

        // Punctuation binds directly without inserting an awkward space.
        XCTAssertEqual(VoiceTranscriptMerger.join("확인했어요", "?"), "확인했어요?")
        XCTAssertEqual(VoiceTranscriptMerger.join("(", "테스트"), "(테스트")
        XCTAssertEqual(VoiceTranscriptMerger.join("hello", "world"), "hello world")
        // Unspaced CJK (Japanese/Chinese) joins without space; Hangul does space.
        XCTAssertEqual(VoiceTranscriptMerger.join("東京", "天気"), "東京天気")
        XCTAssertEqual(VoiceTranscriptMerger.join("서울", "날씨"), "서울 날씨")
    }

    func testCumulativeRecognizerEmptyFinalPromotesTentativeAndRepeatedFinalsNeverDuplicate() {
        var merger = VoiceTranscriptMerger(baseText: "참고:")
        XCTAssertTrue(merger.acceptCumulative(text: "내일", isFinal: false))
        XCTAssertEqual(merger.mergedText, "참고: 내일")
        XCTAssertTrue(merger.acceptCumulative(text: "내일 오전 10시 미팅 잡아 줘.", isFinal: false))
        XCTAssertEqual(merger.mergedText, "참고: 내일 오전 10시 미팅 잡아 줘.")
        // Duplicate partial reports no change.
        XCTAssertFalse(merger.acceptCumulative(text: "내일 오전 10시 미팅 잡아 줘.", isFinal: false))
        // Repeated full-utterance isFinal callbacks must replace, never append "문장. 문장.".
        XCTAssertFalse(merger.acceptCumulative(text: "내일 오전 10시 미팅 잡아 줘.", isFinal: true))
        XCTAssertFalse(merger.acceptCumulative(text: "내일 오전 10시 미팅 잡아 줘.", isFinal: true))
        XCTAssertEqual(merger.committed, "내일 오전 10시 미팅 잡아 줘.")
        XCTAssertEqual(merger.mergedText, "참고: 내일 오전 10시 미팅 잡아 줘.")

        // Known SFSpeechRecognizer quirk: empty formattedString on isFinal promotes tentative instead of dropping.
        var m2 = VoiceTranscriptMerger(baseText: "")
        XCTAssertTrue(m2.acceptCumulative(text: "회의록 정리해 줘.", isFinal: false))
        XCTAssertFalse(m2.acceptCumulative(text: "", isFinal: true))
        XCTAssertEqual(m2.committed, "회의록 정리해 줘.")
        XCTAssertEqual(m2.tentative, "")
        XCTAssertEqual(m2.mergedText, "회의록 정리해 줘.")
    }

    func testServerFallbackResultMergesOntoBaseDraft() {
        var merger = VoiceTranscriptMerger(baseText: "메모:")
        XCTAssertTrue(merger.acceptServerResult("  점심 약속 취소해 줘. "))
        XCTAssertEqual(merger.mergedText, "메모: 점심 약속 취소해 줘.")
    }

    // MARK: - Auto-send silence timer

    func testAutoSendIsOffByDefault() {
        XCTAssertFalse(VoiceInputSettings.defaultAutoSend)
        var tracker = VoiceAutoSendTracker()
        let t0 = Date(timeIntervalSince1970: 1_000)
        tracker.noteSpeech(at: t0)
        XCTAssertEqual(tracker.tick(at: t0.addingTimeInterval(10), hasContent: true), .idle)
    }

    func testAutoSendSilenceCountdownResetsOnNewSpeechAndFiresOnce() {
        var tracker = VoiceAutoSendTracker(enabled: true, silenceInterval: 1.8)
        let t0 = Date(timeIntervalSince1970: 2_000)

        // No speech yet -> idle.
        XCTAssertEqual(tracker.tick(at: t0.addingTimeInterval(5), hasContent: false), .idle)

        tracker.noteSpeech(at: t0)
        if case .waiting(let remaining) = tracker.tick(at: t0.addingTimeInterval(0.8), hasContent: true) {
            XCTAssertEqual(remaining, 1.0, accuracy: 0.01)
        } else {
            XCTFail("Expected waiting countdown")
        }

        // New speech resets the silence clock.
        let t1 = t0.addingTimeInterval(1.2)
        tracker.noteSpeech(at: t1)
        if case .waiting(let remaining) = tracker.tick(at: t1.addingTimeInterval(1.0), hasContent: true) {
            XCTAssertEqual(remaining, 0.8, accuracy: 0.01)
        } else {
            XCTFail("Expected reset countdown")
        }

        // After silenceInterval passes -> fires once, then stays idle.
        XCTAssertEqual(tracker.tick(at: t1.addingTimeInterval(1.8), hasContent: true), .shouldSend)
        XCTAssertEqual(tracker.tick(at: t1.addingTimeInterval(2.5), hasContent: true), .idle)
    }

    func testEnablingAutoSendAfterLongSilenceStartsFreshCountdown() {
        var m = VoiceInputMachine()
        let t0 = Date(timeIntervalSince1970: 2_500)
        let gen = m.beginPreparing(baseText: "", autoSend: false, silenceInterval: 1.8)
        XCTAssertTrue(m.didStartListening(generation: gen, engine: .speechAnalyzer, at: t0))
        _ = m.receiveIncremental(generation: gen, text: "잠깐 멈춘 문장", isFinal: false, at: t0)

        // 5 seconds pass with auto-send OFF; user then toggles auto-send ON at t0 + 5s.
        let tToggle = t0.addingTimeInterval(5.0)
        m.setAutoSend(enabled: true, at: tToggle)
        // Must NOT fire immediately: starts a fresh 1.8s countdown from tToggle.
        if case .waiting(let remaining) = m.tickSilence(at: tToggle.addingTimeInterval(0.2)) {
            XCTAssertEqual(remaining, 1.6, accuracy: 0.01)
        } else {
            XCTFail("Expected fresh countdown instead of immediate auto-send")
        }
        XCTAssertEqual(m.tickSilence(at: tToggle.addingTimeInterval(1.8)), .shouldSend)
    }

    // MARK: - State machine

    func testStateMachineFullLifecycleAndAutoSendOffKeepsEditableText() {
        var m = VoiceInputMachine()
        let t0 = Date(timeIntervalSince1970: 3_000)

        let gen = m.beginPreparing(baseText: "기존 글", autoSend: false)
        XCTAssertEqual(m.state, .preparing)
        XCTAssertTrue(m.didStartListening(generation: gen, engine: .speechAnalyzer, at: t0))
        XCTAssertEqual(m.state, .listening(engine: .speechAnalyzer))

        let merged = m.receiveIncremental(generation: gen, text: "추가 말", isFinal: false, at: t0.addingTimeInterval(0.5))
        XCTAssertEqual(merged, "기존 글 추가 말")
        // Auto-send is OFF, so silence never fires.
        XCTAssertEqual(m.tickSilence(at: t0.addingTimeInterval(10)), .idle)

        XCTAssertEqual(m.beginFinalizing(generation: gen, allowAutoSend: false), .speechAnalyzer)
        let result = m.finish(generation: gen)
        XCTAssertEqual(result?.text, "기존 글 추가 말")
        XCTAssertEqual(result?.spokenText, "추가 말")
        XCTAssertEqual(result?.shouldAutoSend, false)
        XCTAssertEqual(m.state, .idle)
    }

    func testFinalizingBlocksDuplicateStopAndPreservesLatchedAutoSendAndTailWords() {
        var m = VoiceInputMachine()
        let t0 = Date(timeIntervalSince1970: 3_500)

        let gen = m.beginPreparing(baseText: "", autoSend: true, silenceInterval: 1.5)
        XCTAssertTrue(m.didStartListening(generation: gen, engine: .speechRecognizer, at: t0))
        _ = m.receiveCumulative(generation: gen, text: "이거 바로", isFinal: false, at: t0.addingTimeInterval(0.2))

        // First stop (from silence timer) latches allowAutoSend = true and enters .finalizing.
        XCTAssertEqual(m.beginFinalizing(generation: gen, allowAutoSend: true), .speechRecognizer)
        XCTAssertEqual(m.state, .finalizing(engine: .speechRecognizer))
        XCTAssertTrue(m.pendingAutoSend)

        // Duplicate stop while finalizing is rejected and does NOT clear pendingAutoSend.
        XCTAssertNil(m.beginFinalizing(generation: gen, allowAutoSend: false))
        XCTAssertTrue(m.pendingAutoSend)
        // Level updates are ignored while finalizing, but trailing final words are still accepted.
        XCTAssertFalse(m.receiveLevel(generation: gen, normalized: 0.7))
        XCTAssertEqual(m.receiveCumulative(generation: gen, text: "이거 바로 보내 줘.", isFinal: true, at: t0.addingTimeInterval(0.4)), "이거 바로 보내 줘.")

        // Finish uses the latched pendingAutoSend and rejects a second finish.
        let r = m.finish(generation: gen)
        XCTAssertEqual(r?.text, "이거 바로 보내 줘.")
        XCTAssertEqual(r?.shouldAutoSend, true)
        XCTAssertNil(m.finish(generation: gen))
    }

    func testHoldToTalkAutoSendsOnlyOnIntentionalReleaseNotOnCancellationOrError() {
        var m = VoiceInputMachine()
        let t0 = Date(timeIntervalSince1970: 4_000)

        // Intentional hold-to-talk release passes allowAutoSend: true -> auto-sends when enabled.
        let g1 = m.beginPreparing(baseText: "", autoSend: true, silenceInterval: 1.5, holdToTalk: true)
        XCTAssertTrue(m.didStartListening(generation: g1, engine: .speechAnalyzer, at: t0))
        _ = m.receiveIncremental(generation: g1, text: "테스트", isFinal: false, at: t0.addingTimeInterval(0.2))
        XCTAssertEqual(m.tickSilence(at: t0.addingTimeInterval(5.0)), .idle)
        XCTAssertEqual(m.beginFinalizing(generation: g1, allowAutoSend: true), .speechAnalyzer)
        let r1 = m.finish(generation: g1)
        XCTAssertEqual(r1?.shouldAutoSend, true)
        XCTAssertEqual(r1?.text, "테스트")

        // System gesture cancellation / recognizer error / time limit during hold passes allowAutoSend: false
        // -> must NOT auto-send partial unfinished text.
        let g2 = m.beginPreparing(baseText: "", autoSend: true, silenceInterval: 1.5, holdToTalk: true)
        XCTAssertTrue(m.didStartListening(generation: g2, engine: .speechRecognizer, at: t0))
        _ = m.receiveCumulative(generation: g2, text: "말하다 끊긴", isFinal: false, at: t0.addingTimeInterval(0.2))
        XCTAssertEqual(m.beginFinalizing(generation: g2, allowAutoSend: false), .speechRecognizer)
        let r2 = m.finish(generation: g2)
        XCTAssertEqual(r2?.shouldAutoSend, false)
        XCTAssertEqual(r2?.text, "말하다 끊긴")

        // Tap mode triggers after silence interval.
        let g3 = m.beginPreparing(baseText: "", autoSend: true, silenceInterval: 1.5, holdToTalk: false)
        XCTAssertTrue(m.didStartListening(generation: g3, engine: .speechRecognizer, at: t0))
        _ = m.receiveCumulative(generation: g3, text: "바로 보내 줘.", isFinal: false, at: t0.addingTimeInterval(0.3))
        XCTAssertEqual(m.tickSilence(at: t0.addingTimeInterval(1.8)), .shouldSend)
        XCTAssertEqual(m.beginFinalizing(generation: g3, allowAutoSend: true), .speechRecognizer)
        let r3 = m.finish(generation: g3)
        XCTAssertEqual(r3?.shouldAutoSend, true)
        XCTAssertEqual(r3?.text, "바로 보내 줘.")
    }

    func testManualEditDetectionAcrossPreparingListeningFinalizingAndTranscribing() {
        var m = VoiceInputMachine()
        let t0 = Date(timeIntervalSince1970: 4_500)

        // During .preparing: typing manually is detected so first partial won't overwrite it.
        let g1 = m.beginPreparing(baseText: "초안", autoSend: false)
        XCTAssertFalse(m.didUserEditExternally("초안"))
        XCTAssertTrue(m.didUserEditExternally("초안 직접 타이핑"))
        _ = m.finish(generation: g1, autoSendIfEnabled: false)
        // After stopping on manual edit, stale finish returns nil.
        XCTAssertNil(m.finish(generation: g1, serverText: "늦게 온 서버 텍스트"))

        // During .listening and .finalizing
        let g2 = m.beginPreparing(baseText: "안녕", autoSend: false)
        XCTAssertTrue(m.didStartListening(generation: g2, engine: .speechAnalyzer, at: t0))
        let merged = m.receiveIncremental(generation: g2, text: "라떼야", isFinal: false, at: t0.addingTimeInterval(0.3))
        XCTAssertEqual(merged, "안녕 라떼야")
        XCTAssertFalse(m.didUserEditExternally("안녕 라떼야"))
        XCTAssertTrue(m.didUserEditExternally("안녕 라떼야 수정"))

        // During .transcribing (server fallback upload in flight): rebasing preserves both user's manual
        // edit and the incoming server result, while disabling auto-send for safety.
        let g3 = m.beginPreparing(baseText: "메모", autoSend: true)
        XCTAssertTrue(m.didStartListening(generation: g3, engine: .serverFallback, at: t0))
        XCTAssertEqual(m.beginFinalizing(generation: g3, allowAutoSend: true), .serverFallback)
        XCTAssertTrue(m.beginTranscribing(generation: g3))
        XCTAssertFalse(m.didUserEditExternally("메모"))
        XCTAssertTrue(m.didUserEditExternally("메모 수동 입력"))
        XCTAssertTrue(m.rebaseTranscribingDraft(to: "메모 수동 입력"))
        let r3 = m.finish(generation: g3, serverText: "서버에서 온 말.")
        XCTAssertEqual(r3?.text, "메모 수동 입력 서버에서 온 말.")
        XCTAssertEqual(r3?.shouldAutoSend, false)

        // Backgrounding during .transcribing keeps the upload alive but clears pending auto-send.
        let g4 = m.beginPreparing(baseText: "", autoSend: true)
        XCTAssertTrue(m.didStartListening(generation: g4, engine: .serverFallback, at: t0))
        XCTAssertEqual(m.beginFinalizing(generation: g4, allowAutoSend: true), .serverFallback)
        XCTAssertTrue(m.beginTranscribing(generation: g4))
        m.clearPendingAutoSend()
        XCTAssertEqual(m.state, .transcribing)
        let r4 = m.finish(generation: g4, serverText: "백그라운드 전환 중 도착한 글.")
        XCTAssertEqual(r4?.text, "백그라운드 전환 중 도착한 글.")
        XCTAssertEqual(r4?.shouldAutoSend, false)
    }

    func testCancelDiscardsSpokenTextAndDropsStaleCallbacks() {
        var m = VoiceInputMachine()
        let t0 = Date(timeIntervalSince1970: 5_000)

        let gen = m.beginPreparing(baseText: "원래 있던 초안", autoSend: false)
        XCTAssertTrue(m.didStartListening(generation: gen, engine: .speechAnalyzer, at: t0))
        _ = m.receiveIncremental(generation: gen, text: "취소할 말", isFinal: true, at: t0.addingTimeInterval(0.4))
        XCTAssertEqual(m.merger.mergedText, "원래 있던 초안 취소할 말")

        let restored = m.cancel()
        XCTAssertEqual(restored, "원래 있던 초안")
        XCTAssertEqual(m.state, .idle)

        // Stale callbacks from the cancelled generation are dropped.
        XCTAssertNil(m.receiveIncremental(generation: gen, text: "늦게 온 말", isFinal: true, at: t0.addingTimeInterval(1.0)))
        XCTAssertFalse(m.receiveLevel(generation: gen, normalized: 0.8))
        XCTAssertNil(m.beginFinalizing(generation: gen, allowAutoSend: true))
        XCTAssertNil(m.finish(generation: gen))
    }

    func testServerFallbackTransitionsFinalizingToTranscribingAndRespectsAutoSendRule() {
        var m = VoiceInputMachine()
        let t0 = Date(timeIntervalSince1970: 6_000)

        // Tap-to-stop (allowAutoSend = false) keeps text editable even when autoSend setting is ON.
        let g1 = m.beginPreparing(baseText: "", autoSend: true)
        XCTAssertTrue(m.didStartListening(generation: g1, engine: .serverFallback, at: t0))
        XCTAssertEqual(m.tickSilence(at: t0.addingTimeInterval(5)), .idle)
        XCTAssertEqual(m.beginFinalizing(generation: g1, allowAutoSend: false), .serverFallback)
        XCTAssertTrue(m.beginTranscribing(generation: g1))
        XCTAssertEqual(m.state, .transcribing)
        // Duplicate stop while transcribing is ignored.
        XCTAssertNil(m.beginFinalizing(generation: g1, allowAutoSend: false))
        let r1 = m.finish(generation: g1, serverText: "서버에서 받아쓴 글이에요.")
        XCTAssertEqual(r1?.text, "서버에서 받아쓴 글이에요.")
        XCTAssertEqual(r1?.shouldAutoSend, false)

        // Hold-to-talk intentional release passes allowAutoSend: true -> auto-sends when autoSend setting is ON.
        let g2 = m.beginPreparing(baseText: "", autoSend: true, holdToTalk: true)
        XCTAssertTrue(m.didStartListening(generation: g2, engine: .serverFallback, at: t0))
        XCTAssertEqual(m.beginFinalizing(generation: g2, allowAutoSend: true), .serverFallback)
        XCTAssertTrue(m.beginTranscribing(generation: g2))
        let r2 = m.finish(generation: g2, serverText: "바로 전송해 줘.")
        XCTAssertEqual(r2?.shouldAutoSend, true)
        XCTAssertEqual(m.state, .idle)
    }

    func testPermissionDenialAndErrorPreserveDraftAndDismissCleanly() {
        var m = VoiceInputMachine()
        let g1 = m.beginPreparing(baseText: "안녕", autoSend: false)
        XCTAssertTrue(m.deny(generation: g1, issue: .speechRecognition))
        XCTAssertEqual(m.state, .denied(.speechRecognition))
        XCTAssertTrue(VoicePermissionIssue.speechRecognition.message.contains("음성 인식"))
        XCTAssertTrue(VoicePermissionIssue.microphone.message.contains("마이크"))
        m.dismissNotice()
        XCTAssertEqual(m.state, .idle)

        let g2 = m.beginPreparing(baseText: "안녕", autoSend: false)
        XCTAssertTrue(m.didStartListening(generation: g2, engine: .speechAnalyzer, at: .now))
        _ = m.receiveIncremental(generation: g2, text: "반가워", isFinal: false, at: .now)
        let preserved = m.fail(generation: g2, message: "인식이 끊겼어요.")
        XCTAssertEqual(preserved, "안녕 반가워")
        XCTAssertEqual(m.state, .error("인식이 끊겼어요."))
        m.dismissNotice()
        XCTAssertEqual(m.state, .idle)
    }

    func testWaveformRollingBufferClampsInvalidValues() {
        var m = VoiceInputMachine()
        let gen = m.beginPreparing(baseText: "", autoSend: false)
        XCTAssertTrue(m.didStartListening(generation: gen, engine: .speechAnalyzer, at: .now))
        XCTAssertTrue(m.receiveLevel(generation: gen, normalized: -0.5))
        XCTAssertEqual(m.level, 0)
        XCTAssertTrue(m.receiveLevel(generation: gen, normalized: 2.3))
        XCTAssertEqual(m.level, 1)
        XCTAssertTrue(m.receiveLevel(generation: gen, normalized: .nan))
        XCTAssertEqual(m.level, 0)
        for i in 0..<25 {
            XCTAssertTrue(m.receiveLevel(generation: gen, normalized: Double(i) / 25.0))
        }
        XCTAssertEqual(m.waveform.count, VoiceInputSettings.waveformBarCount)
    }

    // MARK: - AudioInputCoordinator mutual exclusion

    @MainActor
    func testAudioInputCoordinatorMutualExclusionAndWeakMeetingOwner() {
        final class DummyRecorder {}
        let coord = AudioInputCoordinator()
        var firstStopped = false
        var secondStopped = false

        // First voice claim succeeds.
        let claim1 = coord.claimVoiceInput { firstStopped = true }
        XCTAssertNotNil(claim1)
        XCTAssertTrue(coord.isVoiceOwner(claim1))
        XCTAssertTrue(coord.isAnyInputActive)

        // Second voice claim stops the first and takes ownership; stale release does not clear claim2.
        let claim2 = coord.claimVoiceInput { secondStopped = true }
        XCTAssertTrue(firstStopped)
        XCTAssertNotNil(claim2)
        XCTAssertFalse(coord.isVoiceOwner(claim1))
        XCTAssertTrue(coord.isVoiceOwner(claim2))
        coord.releaseVoiceInput(claim1)
        XCTAssertTrue(coord.isVoiceOwner(claim2))

        // Starting meeting recording stops active voice input and blocks new voice claims.
        var owner: DummyRecorder? = DummyRecorder()
        coord.beginMeetingRecording(owner: owner!)
        XCTAssertTrue(secondStopped)
        XCTAssertTrue(coord.meetingRecordingActive)
        XCTAssertNil(coord.claimVoiceInput {})

        // When the meeting owner deallocates without calling endMeetingRecording, flag auto-clears.
        owner = nil
        XCTAssertFalse(coord.meetingRecordingActive)
        XCTAssertFalse(coord.isAnyInputActive)
        let claim3 = coord.claimVoiceInput {}
        XCTAssertNotNil(claim3)
        coord.releaseVoiceInput(claim3)
        XCTAssertFalse(coord.isAnyInputActive)
    }

    func testFinishResultFocusFlagMaxDurationAndHoldToTapConversion() {
        var m = VoiceInputMachine()
        let t0 = Date(timeIntervalSince1970: 7_000)

        // Hold-to-talk started during .preparing can convert to tap mode (e.g. first-run permission prompt).
        let g1 = m.beginPreparing(baseText: "", autoSend: true, silenceInterval: 1.5, holdToTalk: true)
        XCTAssertFalse(m.hasExceededMaxDuration(at: t0.addingTimeInterval(500)))
        m.setHoldToTalk(false)
        XCTAssertTrue(m.didStartListening(generation: g1, engine: .speechAnalyzer, at: t0))
        XCTAssertFalse(m.holdToTalk)
        XCTAssertFalse(m.hasExceededMaxDuration(at: t0.addingTimeInterval(179.9)))
        XCTAssertTrue(m.hasExceededMaxDuration(at: t0.addingTimeInterval(180.0)))

        // With hold converted to tap mode, silence timer works normally.
        _ = m.receiveIncremental(generation: g1, text: "권한 허용 후 말하기", isFinal: false, at: t0.addingTimeInterval(1.0))
        XCTAssertEqual(m.tickSilence(at: t0.addingTimeInterval(2.5)), .shouldSend)
        XCTAssertEqual(m.beginFinalizing(generation: g1, allowAutoSend: false), .speechAnalyzer)
        // Not listening anymore -> max duration check is false.
        XCTAssertFalse(m.hasExceededMaxDuration(at: t0.addingTimeInterval(500)))

        // Finished to draft (not auto-sent, non-empty) -> shouldFocusDraft is true.
        let rDraft = m.finish(generation: g1)
        XCTAssertEqual(rDraft?.shouldAutoSend, false)
        XCTAssertEqual(rDraft?.shouldFocusDraft, true)

        // Auto-sent result -> shouldFocusDraft is false (composer is about to submit & clear).
        let g2 = m.beginPreparing(baseText: "", autoSend: true)
        XCTAssertTrue(m.didStartListening(generation: g2, engine: .speechAnalyzer, at: t0))
        _ = m.receiveIncremental(generation: g2, text: "바로 보내기", isFinal: true, at: t0)
        XCTAssertEqual(m.beginFinalizing(generation: g2, allowAutoSend: true), .speechAnalyzer)
        let rAuto = m.finish(generation: g2)
        XCTAssertEqual(rAuto?.shouldAutoSend, true)
        XCTAssertEqual(rAuto?.shouldFocusDraft, false)

        // Empty result -> shouldFocusDraft is false.
        let g3 = m.beginPreparing(baseText: "   ", autoSend: false)
        XCTAssertTrue(m.didStartListening(generation: g3, engine: .speechAnalyzer, at: t0))
        let rEmpty = m.finish(generation: g3)
        XCTAssertEqual(rEmpty?.shouldFocusDraft, false)
    }

    func testEngineSpecificCallbacksDropMismatchedEngineEvents() {
        var m = VoiceInputMachine()
        let t0 = Date(timeIntervalSince1970: 7_500)

        // When listening with serverFallback, stale SFSpeechRecognizer / SpeechAnalyzer events on the same generation are dropped.
        let g1 = m.beginPreparing(baseText: "", autoSend: false)
        XCTAssertTrue(m.didStartListening(generation: g1, engine: .serverFallback, at: t0))
        XCTAssertNil(m.receiveCumulative(generation: g1, text: "stale sf", isFinal: false, at: t0))
        XCTAssertNil(m.receiveIncremental(generation: g1, text: "stale analyzer", isFinal: false, at: t0))
        XCTAssertEqual(m.merger.mergedText, "")

        // When listening with speechAnalyzer, cumulative events are dropped; incremental succeeds.
        let g2 = m.beginPreparing(baseText: "", autoSend: false)
        XCTAssertTrue(m.didStartListening(generation: g2, engine: .speechAnalyzer, at: t0))
        XCTAssertNil(m.receiveCumulative(generation: g2, text: "wrong engine", isFinal: false, at: t0))
        XCTAssertEqual(m.receiveIncremental(generation: g2, text: "정상 인식", isFinal: false, at: t0), "정상 인식")
    }
}

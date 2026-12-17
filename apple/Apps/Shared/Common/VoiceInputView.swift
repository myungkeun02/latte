import SwiftUI
import StudioCore
#if os(macOS)
import AppKit
#endif

extension Notification.Name {
    /// Posted by the Mac menu command (⌘⇧M) to toggle dictation in the currently active key-window composer.
    static let toggleVoiceInput = Notification.Name("ax.toggleVoiceInput")
}

/// Live audio-level waveform bars shown while listening.
/// Reads `voice.waveform` directly so 15Hz meter ticks only re-render this view, not `VoiceStatusBar`.
struct VoiceWaveformView: View {
    var voice: VoiceInputController

    var body: some View {
        HStack(alignment: .center, spacing: 2.5) {
            ForEach(Array(voice.waveform.enumerated()), id: \.offset) { _, level in
                let clamped = max(0, min(1, level))
                let height = 4 + CGFloat(clamped) * 16
                Capsule()
                    .fill(clamped > 0.08 ? Color.red : Color.red.opacity(0.35))
                    .frame(width: 3, height: height)
                    .animation(.spring(response: 0.14, dampingFraction: 0.78), value: clamped)
            }
        }
        .frame(height: 22)
        .accessibilityHidden(true)
    }
}

/// Compact Liquid Glass status strip rendered above the composer field while voice input is active,
/// finalizing, transcribing, denied, or reporting an error.
struct VoiceStatusBar: View {
    var voice: VoiceInputController
    var canUseServerFallback: Bool
    var showAutoSendToggle: Bool = true
    var onFallbackStart: () -> Void
    @AppStorage(VoiceInputSettings.autoSendKey) private var autoSend = VoiceInputSettings.defaultAutoSend

    var body: some View {
        switch voice.state {
        case .idle:
            EmptyView()

        case .preparing:
            HStack(spacing: 10) {
                ProgressView().controlSize(.small)
                Text("마이크 준비 중…").font(.footnote.weight(.semibold))
                Spacer(minLength: 4)
                Button("취소") { voice.cancel() }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.borderless)
                    .foregroundStyle(.secondary)
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            .glassEffect(.regular, in: .rect(cornerRadius: 16))
            .transition(.move(edge: .bottom).combined(with: .opacity))

        case .listening(let engine):
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    Circle()
                        .fill(Color.red)
                        .frame(width: 8, height: 8)
                    VoiceWaveformView(voice: voice)
                    Spacer(minLength: 4)
                    Button {
                        voice.cancel()
                    } label: {
                        Label("취소", systemImage: "xmark")
                            .labelStyle(.titleAndIcon)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("음성 입력 취소하고 버리기")

                    Button {
                        voice.stop()
                    } label: {
                        Label("완료", systemImage: "checkmark")
                            .labelStyle(.titleAndIcon)
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 8).padding(.vertical, 4)
                            .background(Color.red.opacity(0.14), in: .capsule)
                            .foregroundStyle(.red)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("음성 입력 멈추기")
                }

                HStack(spacing: 6) {
                    Text(listeningCaption(engine: engine))
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .monospacedDigit()
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if showAutoSendToggle {
                        Button {
                            let next = !voice.autoSendEnabled
                            autoSend = next
                            voice.syncAutoSend(next)
                            Haptics.tap()
                        } label: {
                            let on = voice.autoSendEnabled
                            Label(on ? "바로 보내기 켜짐" : "바로 보내기", systemImage: on ? "bolt.fill" : "bolt.slash")
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 7).padding(.vertical, 3)
                                .foregroundStyle(on ? Color.accentColor : Color.secondary)
                                .background((on ? Color.accentColor : Color.primary).opacity(on ? 0.14 : 0.06), in: .capsule)
                        }
                        .buttonStyle(.plain)
                        .help("말 끝나면 바로 보내기 (켜면 잠깐 멈출 때 자동 전송)")
                    }
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            .glassEffect(.regular.tint(.red.opacity(0.12)), in: .rect(cornerRadius: 16))
            .transition(.move(edge: .bottom).combined(with: .opacity))

        case .finalizing:
            HStack(spacing: 10) {
                ProgressView().controlSize(.small)
                Text("받아쓰기 마무리 중…").font(.footnote.weight(.semibold))
                Spacer(minLength: 4)
                Button("취소") { voice.cancel() }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.borderless)
                    .foregroundStyle(.secondary)
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            .glassEffect(.regular, in: .rect(cornerRadius: 16))
            .transition(.move(edge: .bottom).combined(with: .opacity))

        case .transcribing:
            HStack(spacing: 10) {
                ProgressView().controlSize(.small)
                Text("말한 내용을 글로 바꾸는 중…").font(.footnote.weight(.semibold))
                Spacer(minLength: 4)
                Button("취소") { voice.cancel() }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.borderless)
                    .foregroundStyle(.secondary)
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            .glassEffect(.regular, in: .rect(cornerRadius: 16))
            .transition(.move(edge: .bottom).combined(with: .opacity))

        case .denied(let issue):
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "mic.slash.fill").foregroundStyle(.orange).padding(.top, 2)
                    Text(issue.message)
                        .font(.caption)
                        .foregroundStyle(.primary)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                    Button { voice.dismissNotice() } label: {
                        Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("닫기")
                }
                HStack(spacing: 8) {
                    Button {
                        VoiceInputController.openSettings(for: issue)
                    } label: {
                        Label("설정 열기", systemImage: "gear")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.glassProminent)
                    .controlSize(.small)

                    if issue == .speechRecognition && canUseServerFallback {
                        Button {
                            onFallbackStart()
                        } label: {
                            Label("서버 받아쓰기 쓰기", systemImage: "waveform")
                                .font(.caption.weight(.semibold))
                        }
                        .buttonStyle(.glass)
                        .controlSize(.small)
                    }
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 10)
            .glassEffect(.regular.tint(.orange.opacity(0.12)), in: .rect(cornerRadius: 16))
            .transition(.move(edge: .bottom).combined(with: .opacity))

        case .error(let message):
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                Text(message).font(.caption).foregroundStyle(.primary).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                Button { voice.dismissNotice() } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("닫기")
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            .glassEffect(.regular.tint(.orange.opacity(0.10)), in: .rect(cornerRadius: 16))
            .transition(.move(edge: .bottom).combined(with: .opacity))
        }
    }

    private func listeningCaption(engine: VoiceEngineKind) -> String {
        if voice.holdToTalk {
            return "\(engine.label) · 누른 채 말하고 손을 떼면 멈춰요"
        }
        if let rem = voice.autoSendCountdown {
            return String(format: "%.1f초 뒤 바로 보내요", max(0.1, rem))
        }
        if engine == .serverFallback {
            return "서버 받아쓰기 · 말한 뒤 완료를 눌러 주세요"
        }
        return "\(engine.label) · 듣는 중"
    }
}

/// Circular Liquid Glass microphone button for composers.
/// - iPhone/iPad: tap toggles start/stop; press-and-hold records while held and stops on release.
///   Uses `@GestureState` so system gesture cancellations (alerts, Control Center, swipes) always reset cleanly.
/// - Mac: click toggles start/stop; shortcut is ⌘⇧M (via AXCommands).
struct VoiceMicButton: View {
    var voice: VoiceInputController
    var compact: Bool = false
    var allowAutoSend: Bool = true
    var showShortcutHint: Bool = true
    var onStart: (_ holdToTalk: Bool) -> Void
    /// Parameter is `true` only on intentional hold-to-talk release (never on tap stop or gesture cancellation).
    var onStop: (_ allowAutoSend: Bool) -> Void

    #if os(macOS)
    @AppStorage(VoiceInputSettings.autoSendKey) private var autoSend = VoiceInputSettings.defaultAutoSend
    #endif
    #if os(iOS)
    @GestureState private var gesturePressing = false
    @State private var didStartHold = false
    @State private var handledNormalEnd = false
    @State private var draggedAway = false
    @State private var holdTask: Task<Void, Never>?
    #endif

    #if os(iOS)
    // Match the outer diameter of `.buttonStyle(.glass).buttonBorderShape(.circle)` around a 36pt label.
    private var diameter: CGFloat { compact ? 36 : 46 }
    #else
    private var diameter: CGFloat { compact ? 32 : 36 }
    #endif

    var body: some View {
        #if os(iOS)
        let drag = DragGesture(minimumDistance: 0)
            .updating($gesturePressing) { _, state, _ in
                state = true
            }
            .onChanged { value in
                // Cancel pending hold if the user is scrolling/dragging away from the mic button.
                if !didStartHold && hypot(value.translation.width, value.translation.height) > 22 {
                    draggedAway = true
                    holdTask?.cancel()
                    holdTask = nil
                }
            }
            .onEnded { value in
                handledNormalEnd = true
                holdTask?.cancel()
                holdTask = nil
                let wasHold = didStartHold
                let movedAway = draggedAway
                didStartHold = false
                draggedAway = false
                guard !voice.isBusyFinishing else { return }
                if wasHold {
                    onStop(true)
                } else if !movedAway && isInsideHitArea(value.location) {
                    if voice.isActive {
                        onStop(false)
                    } else {
                        onStart(false)
                    }
                }
            }

        micGlyph
            .frame(width: diameter, height: diameter)
            .foregroundStyle(voice.isListening ? Color.white : Color.primary)
            .glassEffect(
                voice.isListening ? .regular.tint(.red).interactive() : .regular.interactive(),
                in: .circle
            )
            .scaleEffect(gesturePressing && !draggedAway ? 1.1 : 1.0)
            .animation(.snappy(duration: 0.16), value: gesturePressing)
            .contentShape(.circle)
            .if(compact) { $0.simultaneousGesture(drag) }
            .if(!compact) { $0.highPriorityGesture(drag) }
            .onChange(of: gesturePressing) { _, nowPressing in
                if nowPressing {
                    handledNormalEnd = false
                    didStartHold = false
                    draggedAway = false
                    guard !voice.isActive else { return }
                    holdTask?.cancel()
                    holdTask = Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(220))
                        guard !Task.isCancelled, gesturePressing, !draggedAway, !voice.isActive else { return }
                        didStartHold = true
                        onStart(true)
                    }
                } else {
                    holdTask?.cancel()
                    holdTask = nil
                    if !handledNormalEnd {
                        // System cancelled the gesture (e.g. permission prompt, Control Center, notification).
                        let wasHold = didStartHold
                        didStartHold = false
                        draggedAway = false
                        if wasHold && voice.isActive {
                            if voice.state == .preparing {
                                // First-time mic/speech permission alert cancels the hold gesture; keep going in tap mode.
                                voice.convertHoldToTap()
                            } else {
                                onStop(false)
                            }
                        }
                    }
                }
            }
            .accessibilityElement()
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel(voice.isActive ? "음성 입력 멈추기" : "음성으로 말하기")
            .accessibilityHint("눌러서 시작하거나 멈춰요. 길게 누른 채 말하고 손을 떼면 멈춰요.")
            .accessibilityAction {
                guard !voice.isBusyFinishing else { return }
                if voice.isActive { onStop(false) } else { onStart(false) }
            }
            .onDisappear {
                holdTask?.cancel()
                holdTask = nil
                didStartHold = false
                handledNormalEnd = false
                draggedAway = false
            }
        #else
        Group {
            if voice.isListening {
                Button { onStop(false) } label: {
                    micGlyph.frame(width: diameter, height: diameter)
                }
                .buttonStyle(.glassProminent)
                .tint(.red)
                .buttonBorderShape(.circle)
            } else {
                Button {
                    guard !voice.isBusyFinishing else { return }
                    if voice.isActive { onStop(false) } else { onStart(false) }
                } label: {
                    micGlyph.frame(width: diameter, height: diameter)
                }
                .buttonStyle(.glass)
                .buttonBorderShape(.circle)
                .disabled(voice.isBusyFinishing)
            }
        }
        .accessibilityLabel(voice.isActive ? "음성 입력 멈추기" : "음성으로 말하기")
        .help(helpText)
        .if(allowAutoSend) { view in
            view.contextMenu {
                Toggle("말 끝나면 바로 보내기", isOn: $autoSend)
            }
        }
        #endif
    }

    #if os(iOS)
    private func isInsideHitArea(_ p: CGPoint) -> Bool {
        let pad: CGFloat = 14
        return p.x >= -pad && p.x <= diameter + pad && p.y >= -pad && p.y <= diameter + pad
    }
    #else
    private var helpText: String {
        let base = voice.isActive ? "음성 입력 멈추기" : "음성으로 말하기"
        return showShortcutHint ? "\(base) (⌘⇧M)" : base
    }
    #endif

    @ViewBuilder private var micGlyph: some View {
        switch voice.state {
        case .preparing, .finalizing, .transcribing:
            ProgressView().controlSize(.small)
        case .listening:
            Image(systemName: "stop.fill").font(compact ? .footnote.weight(.bold) : .body.weight(.bold))
        default:
            Image(systemName: "mic.fill").font(compact ? .subheadline.weight(.semibold) : .body.weight(.semibold))
        }
    }
}

/// Wires a `VoiceInputController` to a composer's `$text`, auto-send setting, manual-edit protection,
/// background lifecycle, and Mac key-window keyboard shortcut (⌘⇧M).
struct ComposerVoiceLifecycle: ViewModifier {
    var voice: VoiceInputController
    @Binding var text: String
    var client: () -> APIClient?
    var canUseServerFallback: () -> Bool
    var onSubmit: () -> Void
    var onFocusAfterDictation: (() -> Void)? = nil
    var enableShortcut: Bool = true
    var allowAutoSend: Bool = true

    @AppStorage(VoiceInputSettings.autoSendKey) private var autoSend = VoiceInputSettings.defaultAutoSend
    @State private var isVisible = false
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.isActiveTab) private var isActiveTab
    @Environment(Router.self) private var router: Router?
    #if os(macOS)
    @Environment(\.appearsActive) private var appearsActive
    #endif

    func body(content: Content) -> some View {
        content
            .onAppear {
                isVisible = true
                voice.syncAutoSend(allowAutoSend ? autoSend : false)
                voice.onTextChange = { updated in text = updated }
                voice.onAutoSend = allowAutoSend ? { onSubmit() } : nil
                #if DEBUG
                voice.applyDebugPreviewIfRequested(into: &text)
                #endif
            }
            .onChange(of: autoSend) { _, on in
                voice.syncAutoSend(allowAutoSend ? on : false)
            }
            .onChange(of: text) { _, newValue in
                voice.handleExternalDraftChange(newValue)
            }
            .onChange(of: voice.finishedToDraftCount) { _, _ in
                // Focus the text field only when dictation finished normally into a visible, foreground composer.
                guard isVisible, isActiveTab, scenePhase == .active else { return }
                #if os(macOS)
                guard appearsActive else { return }
                #endif
                guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
                onFocusAfterDictation?()
            }
            .onChange(of: scenePhase) { _, phase in
                // Stop only on actual `.background`: iOS permission alerts transition to `.inactive` while
                // `.preparing`, and phone/Siri interruptions are handled by AVAudioSession.interruptionNotification.
                if phase == .background {
                    voice.stopForBackground()
                }
            }
            .onChange(of: isActiveTab) { _, active in
                if !active { voice.stopForBackground() }
            }
            #if os(macOS)
            .onChange(of: appearsActive) { _, active in
                // Pause auto-send while looking at another window so silence never fires a message unseen;
                // returning starts a fresh countdown when auto-send is enabled.
                guard voice.isActive else { return }
                voice.syncAutoSend(active && allowAutoSend ? autoSend : false)
            }
            #endif
            .onDisappear {
                isVisible = false
                voice.stopOnDisappear()
            }
            .onReceive(NotificationCenter.default.publisher(for: .toggleVoiceInput)) { _ in
                handleVoiceShortcut()
            }
            .onChange(of: router?.voiceInputTrigger ?? 0) { _, _ in
                handleVoiceShortcut()
            }
    }

    private func handleVoiceShortcut() {
        guard enableShortcut, isVisible, isActiveTab else { return }
        #if os(macOS)
        // Only respond in the active key window when no modal sheet is covering the composer.
        guard appearsActive,
              let keyWindow = NSApp.keyWindow,
              keyWindow.attachedSheet == nil,
              keyWindow.sheetParent == nil else { return }
        #endif
        guard !voice.isBusyFinishing else { return }
        if voice.isActive {
            voice.stop(autoSendTrigger: false)
        } else {
            voice.start(
                baseText: text,
                autoSend: allowAutoSend ? autoSend : false,
                holdToTalk: false,
                client: client,
                canUseServerFallback: canUseServerFallback,
                onTextChange: { updated in text = updated },
                onAutoSend: allowAutoSend ? onSubmit : nil
            )
        }
    }
}

extension View {
    func composerVoice(
        _ voice: VoiceInputController,
        text: Binding<String>,
        client: @escaping () -> APIClient?,
        canUseServerFallback: @escaping () -> Bool,
        onSubmit: @escaping () -> Void,
        onFocusAfterDictation: (() -> Void)? = nil,
        enableShortcut: Bool = true,
        allowAutoSend: Bool = true
    ) -> some View {
        modifier(ComposerVoiceLifecycle(
            voice: voice,
            text: text,
            client: client,
            canUseServerFallback: canUseServerFallback,
            onSubmit: onSubmit,
            onFocusAfterDictation: onFocusAfterDictation,
            enableShortcut: enableShortcut,
            allowAutoSend: allowAutoSend
        ))
    }
}

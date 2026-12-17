import AVFAudio
import AVKit
import StudioCore
import SwiftUI

/// Native AVKit media viewer: `VideoPlayer` for video files and a dedicated control deck for audio files.
struct MediaViewerView: View {
    var url: URL
    var descriptor: FileDescriptor
    var kind: ViewerFileKind

    var body: some View {
        if kind == .audio {
            AudioPlayerView(url: url, title: descriptor.name, size: descriptor.size)
        } else {
            VideoViewerView(url: url)
        }
    }
}

@discardableResult
private func configurePlaybackAudioSession() -> Bool {
    #if os(iOS)
    let session = AVAudioSession.sharedInstance()
    // Do not hijack an active recording session (.playAndRecord / .record).
    guard session.category != .playAndRecord && session.category != .record else { return false }
    try? session.setCategory(.playback, mode: .default)
    try? session.setActive(true)
    return true
    #else
    return false
    #endif
}

private func deactivatePlaybackAudioSessionIfNeeded(_ didActivate: Bool) {
    #if os(iOS)
    guard didActivate else { return }
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    #endif
}

private struct VideoViewerView: View {
    var url: URL
    @State private var player: AVPlayer?
    @State private var statusObservation: NSKeyValueObservation?
    @State private var playbackFailed = false
    @State private var didActivateAudioSession = false

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if playbackFailed {
                ContentUnavailableView {
                    Label("재생할 수 없는 형식이에요", systemImage: "film.stack")
                        .foregroundStyle(.white)
                } description: {
                    Text("이 형식은 앱 안에서 재생할 수 없어요. 더보기 메뉴에서 다른 앱으로 열어 보세요.")
                        .foregroundStyle(.white.opacity(0.75))
                }
            } else if let player {
                #if os(macOS)
                MacAVPlayerView(player: player)
                #else
                VideoPlayer(player: player)
                #endif
            } else {
                ProgressView().tint(.white)
            }
        }
        .onAppear {
            playbackFailed = false
            didActivateAudioSession = configurePlaybackAudioSession()
            let item = AVPlayerItem(url: url)
            let p = AVPlayer(playerItem: item)
            statusObservation = item.observe(\.status, options: [.initial, .new]) { observed, _ in
                if observed.status == .failed {
                    Task { @MainActor in playbackFailed = true }
                }
            }
            player = p
            p.play()
        }
        .onDisappear {
            statusObservation?.invalidate()
            statusObservation = nil
            player?.pause()
            player = nil
            deactivatePlaybackAudioSessionIfNeeded(didActivateAudioSession)
            didActivateAudioSession = false
        }
    }
}

private struct AudioPlayerView: View {
    var url: URL
    var title: String
    var size: Int64?

    @State private var player: AVPlayer?
    @State private var isPlaying = false
    @State private var currentTime: Double = 0
    @State private var duration: Double = 0
    @State private var rate: Float = 1.0
    @State private var isScrubbing = false
    @State private var timeObserver: Any?
    @State private var endObserver: NSObjectProtocol?
    @State private var statusObservation: NSKeyValueObservation?
    @State private var playbackFailed = false
    @State private var didActivateAudioSession = false

    private let rates: [Float] = [1.0, 1.25, 1.5, 2.0]

    var body: some View {
        Group {
            if playbackFailed {
                ContentUnavailableView {
                    Label("재생할 수 없는 형식이에요", systemImage: "waveform.slash")
                } description: {
                    Text("이 형식은 앱 안에서 재생할 수 없어요. 더보기 메뉴에서 다른 앱으로 열어 보세요.")
                }
            } else {
                VStack(spacing: 24) {
                    Spacer(minLength: 12)

                    ZStack {
                        Circle()
                            .fill(Color.accentColor.opacity(0.14))
                            .frame(width: 124, height: 124)
                        Image(systemName: isPlaying ? "waveform" : "music.note")
                            .font(.system(size: 46, weight: .semibold))
                            .foregroundStyle(Color.accentColor)
                            .symbolEffect(.variableColor.iterative, isActive: isPlaying)
                    }

                    VStack(spacing: 6) {
                        Slider(
                            value: Binding(
                                get: { min(max(0, currentTime), max(duration, 0.1)) },
                                set: { newVal in
                                    currentTime = newVal
                                    seek(to: newVal)
                                }
                            ),
                            in: 0...max(duration, 0.1),
                            onEditingChanged: { editing in isScrubbing = editing }
                        )
                        HStack {
                            Text(Self.formatTime(currentTime))
                            Spacer()
                            Text(duration > 0 ? Self.formatTime(duration) : "--:--")
                        }
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: 420)
                    .padding(.horizontal, 24)

                    HStack(spacing: 28) {
                        Button { skip(by: -15) } label: {
                            Image(systemName: "gobackward.15").font(.title2)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("15초 뒤로")

                        Button { togglePlay() } label: {
                            Image(systemName: isPlaying ? "pause.circle.fill" : "play.circle.fill")
                                .font(.system(size: 56))
                                .foregroundStyle(Color.accentColor)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(isPlaying ? "일시 정지" : "재생")

                        Button { skip(by: 15) } label: {
                            Image(systemName: "goforward.15").font(.title2)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("15초 앞으로")
                    }

                    Button {
                        cycleRate()
                    } label: {
                        Text(rate == 1.0 ? "1x 배속" : String(format: "%.2gx 배속", rate))
                            .font(.caption.weight(.semibold))
                            .monospacedDigit()
                    }
                    .buttonStyle(.glass)

                    Spacer(minLength: 12)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .onAppear { setupPlayer() }
        .onDisappear { teardownPlayer() }
    }

    private func setupPlayer() {
        teardownPlayer()
        playbackFailed = false
        let item = AVPlayerItem(url: url)
        let p = AVPlayer(playerItem: item)
        player = p

        statusObservation = item.observe(\.status, options: [.initial, .new]) { observed, _ in
            if observed.status == .failed {
                Task { @MainActor in
                    isPlaying = false
                    playbackFailed = true
                }
            }
        }

        Task {
            if let loaded = try? await item.asset.load(.duration) {
                let sec = CMTimeGetSeconds(loaded)
                if sec.isFinite && sec > 0 { duration = sec }
            }
        }

        let interval = CMTime(seconds: 0.25, preferredTimescale: 600)
        timeObserver = p.addPeriodicTimeObserver(forInterval: interval, queue: .main) { time in
            Task { @MainActor in
                guard !isScrubbing else { return }
                let sec = CMTimeGetSeconds(time)
                if sec.isFinite { currentTime = sec }
            }
        }

        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { _ in
            Task { @MainActor in
                isPlaying = false
                currentTime = 0
                p.seek(to: .zero)
            }
        }
    }

    private func teardownPlayer() {
        if let obs = timeObserver, let p = player {
            p.removeTimeObserver(obs)
        }
        if let endObserver {
            NotificationCenter.default.removeObserver(endObserver)
        }
        statusObservation?.invalidate()
        statusObservation = nil
        timeObserver = nil
        endObserver = nil
        player?.pause()
        player = nil
        isPlaying = false
        deactivatePlaybackAudioSessionIfNeeded(didActivateAudioSession)
        didActivateAudioSession = false
    }

    private func togglePlay() {
        guard let player else { return }
        if isPlaying {
            player.pause()
            isPlaying = false
        } else {
            if !didActivateAudioSession { didActivateAudioSession = configurePlaybackAudioSession() }
            player.rate = rate
            isPlaying = true
        }
    }

    private func seek(to seconds: Double) {
        let t = CMTime(seconds: max(0, seconds), preferredTimescale: 600)
        player?.seek(to: t)
    }

    private func skip(by delta: Double) {
        let target = min(max(0, currentTime + delta), max(duration, 0))
        currentTime = target
        seek(to: target)
    }

    private func cycleRate() {
        if let idx = rates.firstIndex(of: rate) {
            rate = rates[(idx + 1) % rates.count]
        } else {
            rate = 1.0
        }
        if isPlaying { player?.rate = rate }
    }

    private static func formatTime(_ sec: Double) -> String {
        guard sec.isFinite, sec >= 0 else { return "0:00" }
        let total = Int(sec.rounded(.down))
        let h = total / 3600
        let m = (total % 3600) / 60
        let s = total % 60
        if h > 0 { return String(format: "%d:%02d:%02d", h, m, s) }
        return String(format: "%d:%02d", m, s)
    }
}

#if os(macOS)
/// Direct AppKit `AVPlayerView` wrapper on macOS to avoid `_AVKit_SwiftUI` runtime demangling crashes.
private struct MacAVPlayerView: NSViewRepresentable {
    var player: AVPlayer

    func makeNSView(context: Context) -> AVPlayerView {
        let view = AVPlayerView()
        view.controlsStyle = .inline
        view.showsFullScreenToggleButton = true
        view.player = player
        return view
    }

    func updateNSView(_ nsView: AVPlayerView, context: Context) {
        if nsView.player !== player {
            nsView.player = player
        }
    }
}
#endif

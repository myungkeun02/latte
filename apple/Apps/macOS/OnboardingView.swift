import SwiftUI
import AppKit
import Observation
import StudioCore

/// Which onboarding step to show; shared by the menu bar, Settings and the onboarding window.
@MainActor @Observable
final class OnboardingCoordinator {
    var step: OnboardingView.Step = .cli
    /// Bumped on every external request so an already open window still jumps to `step`.
    private(set) var requestNonce = 0

    func request(_ step: OnboardingView.Step) {
        self.step = step
        requestNonce += 1
    }
}

/// Three-step Liquid Glass setup: coding CLIs & local daemon → workspace folders → iPhone pairing QR.
struct OnboardingView: View {
    enum Step: Int, CaseIterable, Identifiable {
        case cli, folders, pair

        var id: Int { rawValue }

        var title: String {
            switch self {
            case .cli: "CLI 감지 & 로컬 데몬"
            case .folders: "워크스페이스 폴더"
            case .pair: "iPhone 연결"
            }
        }

        var shortTitle: String {
            switch self {
            case .cli: "CLI · 데몬"
            case .folders: "폴더"
            case .pair: "iPhone"
            }
        }

        var subtitle: String {
            switch self {
            case .cli: "이 맥에 설치된 코딩 CLI를 찾고, 에이전트를 실행할 로컬 데몬을 켜요."
            case .folders: "에이전트가 작업할 프로젝트들이 들어 있는 폴더를 알려 주세요."
            case .pair: "iPhone으로 QR을 찍으면 어디서든 세션을 보고 승인하고 답할 수 있어요."
            }
        }

        var symbol: String {
            switch self {
            case .cli: "terminal"
            case .folders: "folder"
            case .pair: "iphone.gen3"
            }
        }
    }

    @Environment(AppStore.self) private var store
    @Environment(DaemonManager.self) private var daemon
    @Environment(OnboardingCoordinator.self) private var coordinator
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openWindow) private var openWindow
    @AppStorage("axstudio.onboardingDone") private var onboardingDone = false

    var body: some View {
        VStack(spacing: 0) {
            header
                .padding(.horizontal, 28)
                .padding(.top, 24)
                .padding(.bottom, 18)
            Divider().opacity(0.5)
            ScrollView {
                Group {
                    switch coordinator.step {
                    case .cli: CLIAndDaemonStep()
                    case .folders: WorkspaceFoldersStep()
                    case .pair: PairPhoneStep()
                    }
                }
                .padding(.horizontal, 28)
                .padding(.vertical, 22)
                .frame(maxWidth: .infinity, alignment: .leading)
                .transition(.asymmetric(insertion: .move(edge: .trailing).combined(with: .opacity),
                                        removal: .move(edge: .leading).combined(with: .opacity)))
                .id(coordinator.step)
            }
            .scrollBounceBehavior(.basedOnSize)
            Divider().opacity(0.5)
            footer
                .padding(.horizontal, 28)
                .padding(.vertical, 16)
        }
        .frame(width: 680, height: 640)
        .background(.background.secondary)
        .animation(.snappy, value: coordinator.step)
        .task {
            daemon.startMonitoring()
            await daemon.refreshStatus()
            if !daemon.didScanCLIs { await daemon.detectCLIs() }
        }
    }

    // MARK: Header

    private var header: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 14) {
                Image(nsImage: NSApp.applicationIconImage)
                    .resizable()
                    .frame(width: 52, height: 52)
                    .shadow(color: .black.opacity(0.15), radius: 6, y: 3)
                VStack(alignment: .leading, spacing: 3) {
                    Text("AX DevStudio 시작하기").font(.title2.weight(.bold))
                    Text(coordinator.step.subtitle).font(.callout).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
            }
            stepIndicator
        }
    }

    private var stepIndicator: some View {
        GlassEffectContainer(spacing: 8) {
            HStack(spacing: 8) {
                ForEach(Step.allCases) { s in
                    let isCurrent = s == coordinator.step
                    let isDone = s.rawValue < coordinator.step.rawValue
                    Button { coordinator.step = s } label: {
                        HStack(spacing: 7) {
                            ZStack {
                                Circle().fill(isCurrent ? Color.accentColor : isDone ? Color.green : Color.secondary.opacity(0.25))
                                if isDone {
                                    Image(systemName: "checkmark").font(.system(size: 10, weight: .bold)).foregroundStyle(.white)
                                } else {
                                    Text("\(s.rawValue + 1)").font(.system(size: 11, weight: .bold)).foregroundStyle(isCurrent ? .white : .secondary)
                                }
                            }
                            .frame(width: 20, height: 20)
                            Text(s.shortTitle).font(.callout.weight(isCurrent ? .semibold : .regular))
                                .foregroundStyle(isCurrent ? .primary : .secondary)
                        }
                        .padding(.horizontal, 12).padding(.vertical, 7)
                        .frame(maxWidth: .infinity)
                        .contentShape(.capsule)
                    }
                    .buttonStyle(.plain)
                    .glassEffect(isCurrent ? .regular.interactive().tint(Color.accentColor.opacity(0.15)) : .regular.interactive(), in: .capsule)
                    .accessibilityLabel("\(s.rawValue + 1)단계 \(s.title)")
                    .accessibilityAddTraits(isCurrent ? .isSelected : [])
                }
            }
        }
    }

    // MARK: Footer

    private var footer: some View {
        HStack(spacing: 10) {
            if coordinator.step != .cli {
                Button("이전", systemImage: "chevron.left") { move(-1) }
                    .buttonStyle(.glass)
                    .keyboardShortcut(.leftArrow, modifiers: .command)
            }
            Spacer()
            if coordinator.step != .pair {
                Button("나중에 하기") { finish() }
                    .buttonStyle(.borderless)
                    .foregroundStyle(.secondary)
                Button { move(1) } label: {
                    Label("다음", systemImage: "chevron.right").labelStyle(.titleAndIcon)
                }
                .buttonStyle(.glassProminent)
                .keyboardShortcut(.defaultAction)
            } else {
                Button { finish() } label: {
                    Label("시작하기", systemImage: "arrow.right.circle.fill")
                }
                .buttonStyle(.glassProminent)
                .controlSize(.large)
                .keyboardShortcut(.defaultAction)
            }
        }
        .controlSize(.large)
    }

    private func move(_ delta: Int) {
        guard let next = Step(rawValue: coordinator.step.rawValue + delta) else { return }
        coordinator.step = next
    }

    private func finish() {
        onboardingDone = true
        Task { await daemon.autoConnectIfAvailable(store: store) }
        openWindow(id: "main")
        NSApp.activate()
        dismiss()
    }
}

// MARK: - Step 1 · CLIs & daemon

private struct CLIAndDaemonStep: View {
    @Environment(DaemonManager.self) private var daemon

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    SectionLabel(title: "코딩 CLI", symbol: "terminal")
                    Spacer()
                    if daemon.didScanCLIs {
                        Text("\(daemon.installedCLICount)/\(daemon.cliStatuses.count)개 설치됨")
                            .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                    }
                    Button {
                        Task { await daemon.detectCLIs() }
                    } label: {
                        if daemon.isScanningCLIs {
                            ProgressView().controlSize(.small)
                        } else {
                            Label("다시 찾기", systemImage: "arrow.clockwise")
                        }
                    }
                    .buttonStyle(.glass)
                    .controlSize(.small)
                    .disabled(daemon.isScanningCLIs)
                }
                CLIStatusGrid()
                if daemon.didScanCLIs && daemon.installedCLICount == 0 {
                    Label("설치된 CLI가 없어요. 예: `npm i -g @anthropic-ai/claude-code` 또는 `npm i -g @openai/codex` 로 설치한 뒤 다시 찾아 주세요.",
                          systemImage: "info.circle")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            VStack(alignment: .leading, spacing: 10) {
                SectionLabel(title: "로컬 데몬", symbol: "server.rack")
                DaemonStatusCard(showsConnect: true)
            }
        }
    }
}

/// Detected coding CLIs as glass cards with an installed / missing badge and the resolved path.
struct CLIStatusGrid: View {
    @Environment(DaemonManager.self) private var daemon

    var body: some View {
        GlassEffectContainer(spacing: 10) {
            LazyVGrid(columns: [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)], spacing: 10) {
                ForEach(daemon.cliStatuses) { cli in
                    HStack(spacing: 10) {
                        AgentLogo(vendor: cli.vendor, size: 26)
                            .opacity(cli.installed ? 1 : 0.45)
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(cli.name).font(.callout.weight(.semibold)).lineLimit(1)
                                Spacer(minLength: 4)
                                if !daemon.didScanCLIs || daemon.isScanningCLIs {
                                    ProgressView().controlSize(.mini)
                                } else {
                                    Pill(text: cli.installed ? "설치됨" : "없음",
                                         symbol: cli.installed ? "checkmark" : "minus",
                                         tint: cli.installed ? .green : .secondary)
                                }
                            }
                            Text(cli.resolvedPath.map(DaemonManager.displayPath) ?? "\(cli.binaryName) 을(를) 찾지 못했어요")
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                                .help(cli.resolvedPath ?? cli.binaryName)
                                .textSelection(.enabled)
                        }
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .glassEffect(.regular, in: .rect(cornerRadius: 14))
                }
            }
        }
    }
}

/// The local daemon's live state with start / check / restart / stop and one-click local connect.
struct DaemonStatusCard: View {
    @Environment(AppStore.self) private var store
    @Environment(DaemonManager.self) private var daemon
    var showsConnect = true
    @State private var showLog = false
    @State private var connecting = false

    private var isConnectedLocally: Bool {
        store.config?.deviceId == "local" && store.config?.baseURL == daemon.baseURL
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 12) {
                ZStack {
                    Circle().fill(daemon.state.tint.opacity(0.16)).frame(width: 40, height: 40)
                    if daemon.state == .starting {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: daemon.state.symbol).font(.title3).foregroundStyle(daemon.state.tint)
                    }
                }
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text("ax-devstudio").font(.headline.monospaced())
                        Text(daemon.state.label).font(.callout.weight(.semibold)).foregroundStyle(daemon.state.tint).lineLimit(2)
                    }
                    Text(detailLine).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                        .textSelection(.enabled)
                }
                Spacer(minLength: 8)
                controls
            }

            if showsConnect {
                Divider().opacity(0.5)
                connectRow
            }

            if !daemon.logTail.isEmpty {
                DisclosureGroup(isExpanded: $showLog) {
                    ScrollView {
                        Text(daemon.logTail)
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .textSelection(.enabled)
                    }
                    .frame(maxHeight: 120)
                    .padding(8)
                    .background(.black.opacity(0.06), in: .rect(cornerRadius: 8))
                } label: {
                    Text("데몬 로그").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                }
            }
        }
        .padding(16)
        .glassEffect(.regular, in: .rect(cornerRadius: 18))
    }

    private var detailLine: String {
        var parts = ["127.0.0.1:\(daemon.port)"]
        if let v = daemon.version { parts.append("v\(v)") }
        if let c = daemon.commit, !c.isEmpty { parts.append(String(c.prefix(7))) }
        if let relay = daemon.relayURL { parts.append("릴레이 \(URL(string: relay)?.host() ?? relay)") }
        if let n = daemon.connectedDeviceCount { parts.append("기기 \(n)대") }
        return parts.joined(separator: " · ")
    }

    @ViewBuilder
    private var controls: some View {
        HStack(spacing: 6) {
            switch daemon.state {
            case .running:
                Button("상태 확인", systemImage: "arrow.clockwise") {
                    Task { await daemon.refreshStatus(); await daemon.refreshDeviceCount() }
                }
                .labelStyle(.iconOnly)
                .help("상태 확인")
                if daemon.isManagedByApp {
                    Button("재시작", systemImage: "arrow.triangle.2.circlepath") { Task { await daemon.restartDaemon() } }
                        .labelStyle(.iconOnly).help("데몬 재시작")
                    Button("중지", systemImage: "stop.fill") { daemon.stopDaemon() }
                        .labelStyle(.iconOnly).help("데몬 중지")
                }
            case .starting:
                Button("상태 확인") { Task { await daemon.refreshStatus() } }
            case .stopped, .error:
                Button("상태 확인") { Task { await daemon.refreshStatus() } }
                Button("데몬 시작", systemImage: "play.fill") { Task { await daemon.startDaemon() } }
                    .buttonStyle(.glassProminent)
            }
        }
        .buttonStyle(.glass)
        .controlSize(.regular)
    }

    @ViewBuilder
    private var connectRow: some View {
        HStack(spacing: 10) {
            if isConnectedLocally {
                Label(store.connection.isLive ? "이 맥의 데몬에 연결됐어요" : "이 맥의 데몬에 연결하는 중 · \(store.connection.label)",
                      systemImage: store.connection.isLive ? "checkmark.seal.fill" : "bolt.horizontal.circle")
                    .font(.callout.weight(.medium))
                    .foregroundStyle(store.connection.isLive ? .green : .orange)
            } else if let config = store.config {
                Label("다른 서버에 연결돼 있어요 · \(config.baseURL.host() ?? config.baseURL.absoluteString)", systemImage: "cloud")
                    .font(.callout).foregroundStyle(.secondary).lineLimit(1)
                Spacer()
                connectButton(title: "이 맥으로 전환")
            } else {
                Label(daemon.hasLocalToken ? "데몬이 켜지면 바로 연결할 수 있어요" : "데몬을 한 번 시작하면 로컬 토큰이 만들어져요",
                      systemImage: "key.horizontal")
                    .font(.callout).foregroundStyle(.secondary)
                Spacer()
                connectButton(title: "이 맥에 연결")
            }
            if isConnectedLocally { Spacer() }
        }
    }

    private func connectButton(title: String) -> some View {
        Button {
            connecting = true
            Task {
                defer { connecting = false }
                if !daemon.state.isRunning { await daemon.startDaemon() }
                guard daemon.state.isRunning, let token = DaemonManager.readLocalToken() else { return }
                await store.connectLocal(baseURL: daemon.baseURL, token: token)
                await daemon.refreshDeviceCount()
            }
        } label: {
            if connecting {
                ProgressView().controlSize(.small)
            } else {
                Label(title, systemImage: "link")
            }
        }
        .buttonStyle(.glassProminent)
        .disabled(connecting || daemon.state == .starting)
    }
}

// MARK: - Step 2 · Workspace folders

private struct WorkspaceFoldersStep: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            SectionLabel(title: "프로젝트 폴더", symbol: "folder.badge.gearshape")
            WorkspaceFolderList()
            Label("고른 폴더 아래의 Git 저장소를 새 세션의 작업 폴더로 고를 수 있어요. 폴더는 언제든 설정에서 바꿀 수 있어요.",
                  systemImage: "info.circle")
                .font(.caption).foregroundStyle(.secondary)
        }
    }
}

/// Workspace roots as glass list cards, with suggestions for common developer folders.
struct WorkspaceFolderList: View {
    @Environment(DaemonManager.self) private var daemon

    private var suggestions: [String] {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        return ["dev", "Developer", "Projects", "code", "src", "workspace", "GitHub"]
            .map { "\(home)/\($0)" }
            .filter { path in
                var isDir: ObjCBool = false
                return FileManager.default.fileExists(atPath: path, isDirectory: &isDir) && isDir.boolValue
                    && !daemon.workspaceFolders.contains(path)
            }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            GlassEffectContainer(spacing: 8) {
                VStack(spacing: 8) {
                    if daemon.workspaceFolders.isEmpty {
                        HStack(spacing: 12) {
                            Image(systemName: "folder.badge.questionmark").font(.title2).foregroundStyle(.secondary)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("아직 추가한 폴더가 없어요").font(.callout.weight(.semibold))
                                Text("예: ~/dev 처럼 저장소들이 모여 있는 폴더를 추가해 주세요.").font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                        }
                        .padding(14)
                        .glassEffect(.regular, in: .rect(cornerRadius: 14))
                    }
                    ForEach(daemon.workspaceFolders, id: \.self) { path in
                        HStack(spacing: 12) {
                            Image(systemName: "folder.fill").font(.title3).foregroundStyle(.blue)
                            VStack(alignment: .leading, spacing: 2) {
                                Text((path as NSString).lastPathComponent).font(.callout.weight(.semibold))
                                Text(DaemonManager.displayPath(path)).font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                            }
                            Spacer()
                            Button {
                                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
                            } label: { Image(systemName: "magnifyingglass") }
                                .buttonStyle(.borderless).help("Finder에서 보기")
                            Button(role: .destructive) {
                                withAnimation(.snappy) { daemon.removeFolder(path) }
                            } label: { Image(systemName: "xmark.circle.fill") }
                                .buttonStyle(.borderless).foregroundStyle(.secondary).help("목록에서 빼기")
                        }
                        .padding(.horizontal, 14).padding(.vertical, 11)
                        .glassEffect(.regular, in: .rect(cornerRadius: 14))
                        .transition(.opacity.combined(with: .scale(scale: 0.97)))
                    }
                }
            }
            HStack(spacing: 8) {
                Button("폴더 추가…", systemImage: "plus") {
                    withAnimation(.snappy) { daemon.addFolderViaPanel() }
                }
                .buttonStyle(.glassProminent)
                ForEach(suggestions.prefix(3), id: \.self) { path in
                    Button(DaemonManager.displayPath(path), systemImage: "plus.circle") {
                        withAnimation(.snappy) { daemon.addFolders([path]) }
                    }
                    .buttonStyle(.glass)
                    .help("\(path) 추가")
                }
            }
            .controlSize(.regular)
        }
        .animation(.snappy, value: daemon.workspaceFolders)
    }
}

// MARK: - Step 3 · iPhone pairing

private struct PairPhoneStep: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            SectionLabel(title: "QR로 연결", symbol: "qrcode")
            PairingQRCard()
        }
    }
}

/// Live pairing QR (pixel-exact), the 6-digit code with copy, expiry countdown and refresh.
struct PairingQRCard: View {
    @Environment(AppStore.self) private var store
    @Environment(DaemonManager.self) private var daemon
    @State private var copied = false

    var body: some View {
        HStack(alignment: .top, spacing: 22) {
            qr
            VStack(alignment: .leading, spacing: 14) {
                instructions
                if let code = daemon.pairing?.code {
                    codeBox(code)
                }
                if let expires = daemon.pairing?.expiresAt {
                    if expires > .now {
                        HStack(spacing: 4) {
                            Image(systemName: "timer")
                            Text(timerInterval: Date.now...expires, countsDown: true).monospacedDigit()
                            Text("후 만료")
                        }
                        .font(.caption).foregroundStyle(.secondary)
                    } else {
                        Label("만료됐어요 · 새로 만들어 주세요", systemImage: "timer").font(.caption).foregroundStyle(.orange)
                    }
                }
                if daemon.pairing?.isLoopbackOnly == true {
                    Label("지금 링크는 이 맥 안에서만 열려요. iPhone에서 쓰려면 클라우드 릴레이(`ax-devstudio serve --relay …`)나 Tailscale 주소로 데몬을 실행해 주세요.",
                          systemImage: "exclamationmark.triangle")
                        .font(.caption).foregroundStyle(.orange)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let error = daemon.pairingError {
                    // Markdown so `ax-devstudio pair` renders as code.
                    Label { Text(LocalizedStringKey(error)) } icon: { Image(systemName: "info.circle") }
                        .font(.caption).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
                HStack(spacing: 8) {
                    Button {
                        Task { await daemon.createPairingSession(using: store.client) }
                    } label: {
                        Label(daemon.pairing == nil ? "QR 만들기" : "QR 새로 만들기", systemImage: "arrow.clockwise")
                    }
                    .buttonStyle(.glass)
                    .disabled(daemon.isCreatingPairing)
                    if !daemon.state.isRunning {
                        Button("데몬 시작", systemImage: "play.fill") {
                            Task {
                                await daemon.startDaemon()
                                if daemon.state.isRunning { await daemon.createPairingSession(using: store.client) }
                            }
                        }
                        .buttonStyle(.glassProminent)
                    }
                    if let url = daemon.pairing?.url {
                        Button("링크 복사", systemImage: "link") { Clipboard.copy(url) }
                            .buttonStyle(.glass)
                    }
                }
                .controlSize(.regular)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(18)
        .glassEffect(.regular, in: .rect(cornerRadius: 20))
        .task {
            if daemon.pairing == nil || (daemon.pairing?.expiresAt ?? .distantFuture) < .now {
                await daemon.createPairingSession(using: store.client)
            }
        }
        // Refresh right when the offer expires while this card is on screen.
        .task(id: daemon.pairing?.nonce) {
            guard let expires = daemon.pairing?.expiresAt else { return }
            let wait = expires.timeIntervalSinceNow
            guard wait > 0 else { return }
            try? await Task.sleep(for: .seconds(wait + 0.5))
            guard !Task.isCancelled else { return }
            await daemon.createPairingSession(using: store.client)
        }
    }

    private var qr: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 18, style: .continuous).fill(.white)
            if let image = daemon.pairingQRImage {
                Image(nsImage: image)
                    .interpolation(.none)
                    .antialiased(false)
                    .resizable()
                    .aspectRatio(1, contentMode: .fit)
                    .padding(6)
                    .accessibilityLabel("iPhone 연결 QR 코드")
                    .transition(.opacity)
            } else if daemon.isCreatingPairing {
                ProgressView().controlSize(.large).tint(.black)
            } else {
                VStack(spacing: 6) {
                    Image(systemName: "qrcode").font(.system(size: 44, weight: .light)).foregroundStyle(.black.opacity(0.25))
                    Text("QR 없음").font(.caption).foregroundStyle(.black.opacity(0.4))
                }
            }
        }
        .frame(width: 220, height: 220)
        .shadow(color: .black.opacity(0.12), radius: 10, y: 4)
        .animation(.snappy, value: daemon.pairing?.nonce)
    }

    private var instructions: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("iPhone에서 연결하기").font(.headline)
            step(1, "iPhone에 AX DevStudio를 설치해요.")
            step(2, "카메라나 앱의 ‘QR 스캔’으로 왼쪽 코드를 찍어요.")
            step(3, "앱에 아래 6자리 코드가 채워지면 ‘연결’을 눌러요.")
        }
    }

    private func step(_ n: Int, _ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text("\(n)").font(.caption.weight(.bold)).monospacedDigit()
                .frame(width: 18, height: 18)
                .background(Circle().fill(Color.accentColor.opacity(0.15)))
            Text(text).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }

    private func codeBox(_ code: String) -> some View {
        let spaced = code.count == 6 ? "\(code.prefix(3)) \(code.suffix(3))" : code
        return HStack(spacing: 10) {
            Text(spaced)
                .font(.system(size: 30, weight: .bold, design: .rounded))
                .monospacedDigit()
                .kerning(3)
                .textSelection(.enabled)
                .accessibilityLabel("연결 코드 \(code.map { String($0) }.joined(separator: " "))")
            Button {
                Clipboard.copy(code)
                copied = true
                Task {
                    try? await Task.sleep(for: .seconds(1.6))
                    copied = false
                }
            } label: {
                Label(copied ? "복사됨" : "복사", systemImage: copied ? "checkmark" : "doc.on.doc")
                    .contentTransition(.symbolEffect(.replace))
            }
            .buttonStyle(.glass)
            .controlSize(.small)
        }
        .padding(.horizontal, 14).padding(.vertical, 8)
        .glassEffect(.regular.tint(Color.accentColor.opacity(0.08)), in: .rect(cornerRadius: 14))
    }
}

// MARK: - Shared bits

private struct SectionLabel: View {
    var title: String
    var symbol: String

    var body: some View {
        Label(title, systemImage: symbol)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(.secondary)
    }
}

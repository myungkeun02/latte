import SwiftUI
import AppKit
import Observation
import StudioCore

/// Drives the in-window welcome and iPhone pairing sheets of the main window (no separate onboarding window).
/// Shared by the launch tasks, the menu bar, the app menu and Settings.
@MainActor @Observable
final class OnboardingCoordinator {
    var showWelcomeSheet = false
    var showPairSheet = false
    var preferredPairingMode: RemoteConnectionMode?

    /// Opens the iPhone pairing sheet pre-selected to the given connection mode (`relay` or `tailscale`).
    func requestPair(mode: RemoteConnectionMode? = nil) {
        preferredPairingMode = mode
        request(.pair)
    }

    /// Brings the main window forward and shows the matching sheet: `.pair` → iPhone pairing, otherwise the welcome sheet.
    func request(_ step: OnboardingView.Step) {
        MacDelegate.openMainWindow?()
        NSApp.activate()
        switch step {
        case .pair:
            guard !showPairSheet else { return }
            if showWelcomeSheet {
                // Let the welcome sheet finish dismissing before the next sheet is presented on the same window.
                showWelcomeSheet = false
                Task { @MainActor [weak self] in
                    try? await Task.sleep(for: .milliseconds(350))
                    self?.showPairSheet = true
                }
            } else {
                showPairSheet = true
            }
        case .cli, .folders:
            guard !showWelcomeSheet else { return }
            if showPairSheet {
                showPairSheet = false
                Task { @MainActor [weak self] in
                    try? await Task.sleep(for: .milliseconds(350))
                    self?.showWelcomeSheet = true
                }
            } else {
                showWelcomeSheet = true
            }
        }
    }
}

/// Namespace for the setup entry points that menus, Settings and `MacDelegate.openOnboarding` can request.
enum OnboardingView {
    enum Step: Int, CaseIterable, Identifiable {
        case cli, folders, pair
        var id: Int { rawValue }
    }
}

// MARK: - Welcome sheet

/// First-launch welcome: one calm glass screen. The local daemon is started and connected automatically in the
/// background; port, relay and logs stay in Settings.
struct WelcomeSheetView: View {
    @Environment(AppStore.self) private var store
    @Environment(DaemonManager.self) private var daemon
    @Environment(OnboardingCoordinator.self) private var coordinator
    @Environment(\.dismiss) private var dismiss
    @AppStorage("axstudio.onboardingDone") private var onboardingDone = false

    private static let featuredVendors: [Vendor] = [.claude, .codex, .gemini, .opencode]

    private var featuredCLIs: [DaemonManager.CLIStatus] {
        Self.featuredVendors.compactMap { v in daemon.cliStatuses.first { $0.vendor == v } }
    }

    private var isScanning: Bool { !daemon.didScanCLIs || daemon.isScanningCLIs }

    var body: some View {
        VStack(spacing: 0) {
            Spacer(minLength: 8)
            ZStack {
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .fill(Color.accentColor.opacity(0.14))
                    .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(Color.accentColor.opacity(0.24), lineWidth: 1))
                Image(systemName: "terminal.fill")
                    .font(.system(size: 30, weight: .semibold))
                    .foregroundStyle(.tint)
            }
            .frame(width: 68, height: 68)
            .glassEffect(.regular, in: .rect(cornerRadius: 18))
            .accessibilityHidden(true)
            Text("Latte")
                .font(.title.weight(.semibold))
                .padding(.top, 14)
            Text("맥과 iPhone에서 AI 개발 세션을 한곳에.")
                .font(.callout)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .padding(.top, 4)

            cliPills.padding(.top, 22)
            statusLine.padding(.top, 14)

            Spacer(minLength: 16)

            Button(action: finish) {
                Text("바로 시작하기")
                    .font(.body.weight(.semibold))
                    .frame(maxWidth: 240)
            }
            .buttonStyle(.glassProminent)
            .controlSize(.extraLarge)
            .keyboardShortcut(.defaultAction)

            secondaryRow.padding(.top, 12)
        }
        .padding(.horizontal, 32)
        .padding(.top, 20)
        .padding(.bottom, 22)
        .frame(minWidth: 490, maxWidth: 490, minHeight: 420)
        .animation(.snappy, value: daemon.state)
        .animation(.snappy, value: daemon.isPreparingLocal)
        .animation(.snappy, value: daemon.didScanCLIs)
        .task {
            if !daemon.didScanCLIs { await daemon.detectCLIs() }
        }
    }

    // MARK: CLI pills

    private var cliPills: some View {
        GlassEffectContainer(spacing: 8) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) {
                    ForEach(featuredCLIs) { cli in cliPillItem(cli) }
                }
                .fixedSize(horizontal: true, vertical: false)

                TodoFlow(spacing: 8, lineSpacing: 8) {
                    ForEach(featuredCLIs) { cli in cliPillItem(cli) }
                }
            }
        }
    }

    private func cliPillItem(_ cli: DaemonManager.CLIStatus) -> some View {
        HStack(spacing: 6) {
            AgentLogo(vendor: cli.vendor, size: 15)
                .opacity(cli.installed || isScanning ? 1 : 0.4)
            Text(cli.vendor.label)
                .font(.callout.weight(.medium))
                .foregroundStyle(cli.installed || isScanning ? .primary : .tertiary)
                .lineLimit(1)
            if isScanning {
                ProgressView().controlSize(.mini)
            } else if cli.installed {
                Image(systemName: "checkmark.circle.fill")
                    .font(.caption)
                    .foregroundStyle(.green)
                    .transition(.scale.combined(with: .opacity))
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .glassEffect(.regular, in: .capsule)
        .help(cli.resolvedPath.map(DaemonManager.displayPath) ?? "\(cli.name) 미설치")
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(cli.vendor.label) \(cli.installed ? "설치됨" : (isScanning ? "확인 중" : "설치 안 됨"))")
    }

    // MARK: Status

    private var isConnectedLocally: Bool {
        store.config?.deviceId == "local" && daemon.state.isRunning
    }

    private var statusLine: some View {
        Group {
            if let config = store.config, config.deviceId != "local" {
                HStack(spacing: 7) {
                    Circle().fill(store.connection.isLive ? Color.green : Color.orange).frame(width: 7, height: 7)
                    Text("\(config.deviceName)에 연결됨")
                }
            } else if isConnectedLocally {
                HStack(spacing: 7) {
                    Circle().fill(Color.green).frame(width: 7, height: 7)
                        .shadow(color: .green.opacity(0.6), radius: 3)
                    Text("로컬 데몬 자동 연결됨")
                }
            } else if daemon.isPreparingLocal || daemon.state == .starting {
                HStack(spacing: 7) {
                    ProgressView().controlSize(.mini)
                    Text("로컬 데몬 준비 중…")
                }
            } else if daemon.localLaunchUnavailable {
                HStack(spacing: 7) {
                    Image(systemName: "info.circle")
                    Text("로컬 데몬이 아직 설치되지 않았어요 · 설정에서 언제든 준비할 수 있어요")
                }
            } else {
                HStack(spacing: 7) {
                    Circle().fill(Color.secondary.opacity(0.5)).frame(width: 7, height: 7)
                    Text("로컬 데몬은 설정에서 언제든 켤 수 있어요")
                }
            }
        }
        .font(.caption)
        .foregroundStyle(.secondary)
        .multilineTextAlignment(.center)
        .lineLimit(2)
        .fixedSize(horizontal: false, vertical: true)
    }

    // MARK: Secondary actions

    private var secondaryRow: some View {
        HStack(spacing: 12) {
            Button {
                daemon.addFolderViaPanel()
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "folder.badge.plus")
                    Text("작업 폴더 추가")
                    if !daemon.workspaceFolders.isEmpty {
                        Text("\(daemon.workspaceFolders.count)")
                            .font(.caption2.weight(.bold))
                            .monospacedDigit()
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(Color.accentColor.opacity(0.18)))
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .contentShape(.rect)
            }
            .desktopHoverHighlight(cornerRadius: 8)
            Button {
                onboardingDone = true
                coordinator.request(.pair)
            } label: {
                Label("iPhone 연결", systemImage: "iphone.gen3")
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .contentShape(.rect)
            }
            .desktopHoverHighlight(cornerRadius: 8)
        }
        .buttonStyle(.borderless)
        .font(.callout)
        .foregroundStyle(.secondary)
    }

    private func finish() {
        onboardingDone = true
        dismiss()
    }
}

// MARK: - iPhone pairing sheet

/// Focused iPhone pairing sheet: header, close button, Cloud Relay | Tailscale mode selector, and live QR card.
struct PairPhoneSheetView: View {
    @Environment(AppStore.self) private var store
    @Environment(DaemonManager.self) private var daemon
    @Environment(OnboardingCoordinator.self) private var onboarding
    @Environment(\.dismiss) private var dismiss
    @State private var selectedMode: RemoteConnectionMode = .relay

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                Image(systemName: "iphone.gen3")
                    .font(.title3)
                    .foregroundStyle(.secondary)
                Text("iPhone 연결").font(.title3.weight(.semibold))
                Spacer()
                Button {
                    dismiss()
                } label: {
                    Image(systemName: "xmark")
                        .font(.callout.weight(.semibold))
                        .frame(width: 22, height: 22)
                }
                .buttonStyle(.glass)
                .buttonBorderShape(.circle)
                .keyboardShortcut(.cancelAction)
                .help("닫기")
                .accessibilityLabel("닫기")
            }

            // Compact dual-mode selector right above the QR code: Cloud Relay vs. Tailscale.
            HStack(spacing: 10) {
                Picker("연결 방식", selection: $selectedMode) {
                    ForEach(RemoteConnectionMode.allCases) { mode in
                        Label(mode.shortTitle, systemImage: mode.symbol).tag(mode)
                    }
                }
                .labelsHidden()
                .pickerStyle(.segmented)
                .frame(maxWidth: 280)

                Spacer(minLength: 8)

                if selectedMode == .tailscale {
                    let ts = daemon.tailscaleInfo
                    Pill(
                        text: ts.running ? (ts.dnsName ?? ts.ip ?? "Tailscale 연결됨") : (ts.installed ? "Tailscale 꺼짐" : "Tailscale 미설치"),
                        symbol: ts.running ? "checkmark.circle.fill" : "exclamationmark.triangle",
                        tint: ts.running ? .green : .orange,
                        shrinks: true
                    )
                } else {
                    RelayStatusBadge()
                }
            }

            if selectedMode == .tailscale && !daemon.tailscaleInfo.running {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "info.circle.fill").foregroundStyle(.orange)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(daemon.tailscaleInfo.installed
                             ? "이 맥에서 Tailscale이 아직 실행 중이 아니에요. Tailscale을 켜고 다시 시도하거나 Cloud Relay 모드를 선택해 주세요."
                             : "이 맥에 Tailscale이 설치되어 있지 않아요. Tailscale을 설치하거나 VPN 없이 바로 연결되는 Cloud Relay를 사용해 보세요.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                        if let note = daemon.tailscaleInfo.note, !note.isEmpty {
                            Text(note)
                                .font(.caption2.monospaced())
                                .foregroundStyle(.tertiary)
                                .textSelection(.enabled)
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.orange.opacity(0.09), in: .rect(cornerRadius: 12))
            }

            PairingQRCard(mode: selectedMode)
        }
        .padding(22)
        .frame(width: 620)
        .task {
            let settings = await daemon.refreshDaemonSettings(using: store.client)
            let initial = onboarding.preferredPairingMode ?? settings?.connectionMode ?? daemon.pairingMode
            onboarding.preferredPairingMode = nil
            if selectedMode != initial {
                selectedMode = initial
            }
            daemon.pairingMode = initial
            if daemon.pairing == nil || daemon.pairing?.mode != initial || (daemon.pairing?.expiresAt ?? .distantFuture) < .now {
                await daemon.createPairingSession(using: store.client, mode: initial)
            }
        }
        .onChange(of: selectedMode) { _, newMode in
            daemon.pairingMode = newMode
            Task { await daemon.createPairingSession(using: store.client, mode: newMode) }
        }
        // A QR made before the relay came up only carries the local address: remake it once the public URL changes.
        .onChange(of: daemon.activePublicURL) { old, new in
            guard selectedMode == .relay, old != new, new != nil, daemon.state.isRunning, !daemon.isCreatingPairing else { return }
            Task { await daemon.createPairingSession(using: store.client, mode: .relay) }
        }
    }
}

// MARK: - Settings building blocks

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
                        Text("Latte 데몬").font(.headline)
                        Text(daemon.state.label).font(.callout.weight(.semibold)).foregroundStyle(daemon.state.tint).lineLimit(2)
                        if daemon.state.isRunning { RelayStatusBadge() }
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
        if daemon.state.isRunning {
            if let relay = daemon.relayURL {
                let host = URL(string: relay)?.host() ?? relay
                parts.append(daemon.relayConnected ? "릴레이 \(host)" : "릴레이 \(host) 연결 중")
            } else if let pub = daemon.activePublicURL, let host = URL(string: pub)?.host(),
                      !["127.0.0.1", "localhost", "::1"].contains(host) {
                parts.append("공개 \(host)")
            } else {
                parts.append("로컬 전용")
            }
        }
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
                            } label: {
                                Image(systemName: "magnifyingglass")
                                    .frame(width: 24, height: 24)
                                    .contentShape(.rect)
                            }
                            .buttonStyle(.borderless)
                            .desktopHoverHighlight(cornerRadius: 6)
                            .help("Finder에서 보기")
                            Button(role: .destructive) {
                                withAnimation(.snappy) { daemon.removeFolder(path) }
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .frame(width: 24, height: 24)
                                    .contentShape(.rect)
                            }
                            .buttonStyle(.borderless)
                            .foregroundStyle(.secondary)
                            .desktopHoverHighlight(cornerRadius: 6)
                            .help("목록에서 빼기")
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

// MARK: - iPhone pairing QR

/// Live pairing QR (pixel-exact), the 6-digit code with copy, expiry countdown and refresh.
struct PairingQRCard: View {
    @Environment(AppStore.self) private var store
    @Environment(DaemonManager.self) private var daemon
    var mode: RemoteConnectionMode? = nil
    @State private var copied = false
    @State private var copiedLink = false

    private var activeMode: RemoteConnectionMode { mode ?? daemon.pairing?.mode ?? daemon.pairingMode }

    var body: some View {
        HStack(alignment: .top, spacing: 22) {
            qr
            VStack(alignment: .leading, spacing: 12) {
                instructions
                if let targetURL = daemon.pairing?.baseURL, !targetURL.isEmpty {
                    HStack(spacing: 6) {
                        Pill(text: activeMode.shortTitle, symbol: activeMode.symbol, tint: activeMode == .tailscale ? .indigo : .blue)
                        Text(targetURL)
                            .font(.caption.monospaced())
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .textSelection(.enabled)
                            .help("iPhone이 연결할 주소: \(targetURL)")
                    }
                }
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
                    Label(
                        activeMode == .tailscale
                            ? "Tailscale 주소를 찾지 못해 로컬 주소로 생성됐어요. Tailscale을 켜거나 설정에서 Tailscale URL을 지정해 주세요."
                            : "지금 링크는 이 맥 안에서만 열려요. iPhone에서 쓰려면 설정 › 연결 & 원격에서 Cloud Relay URL을 설정하거나 Tailscale 모드로 전환해 주세요.",
                        systemImage: "exclamationmark.triangle"
                    )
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
                        Task { await daemon.createPairingSession(using: store.client, mode: activeMode) }
                    } label: {
                        Label(daemon.pairing == nil ? "QR 만들기" : "QR 새로 만들기", systemImage: "arrow.clockwise")
                    }
                    .buttonStyle(.glass)
                    .disabled(daemon.isCreatingPairing)
                    if !daemon.state.isRunning {
                        Button("데몬 시작", systemImage: "play.fill") {
                            Task {
                                await daemon.startDaemon()
                                if daemon.state.isRunning { await daemon.createPairingSession(using: store.client, mode: activeMode) }
                            }
                        }
                        .buttonStyle(.glassProminent)
                    }
                    if let url = daemon.pairing?.url {
                        Button {
                            Clipboard.copy(url)
                            copiedLink = true
                            Task {
                                try? await Task.sleep(for: .seconds(1.6))
                                copiedLink = false
                            }
                        } label: {
                            Label(copiedLink ? "링크 복사됨" : "링크 복사", systemImage: copiedLink ? "checkmark" : "link")
                                .contentTransition(.symbolEffect(.replace))
                        }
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
            if mode == nil, (daemon.pairing == nil || (daemon.pairing?.expiresAt ?? .distantFuture) < .now) {
                await daemon.createPairingSession(using: store.client, mode: activeMode)
            }
        }
        // Refresh right when the offer expires while this card is on screen.
        .task(id: daemon.pairing?.nonce) {
            guard let expires = daemon.pairing?.expiresAt else { return }
            let wait = expires.timeIntervalSinceNow
            guard wait > 0 else { return }
            try? await Task.sleep(for: .seconds(wait + 0.5))
            guard !Task.isCancelled else { return }
            await daemon.createPairingSession(using: store.client, mode: activeMode)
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
            step(1, "iPhone에 Latte를 설치해요.")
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

// MARK: - Cloud Relay

/// Live Cloud Relay state of the local daemon: connected, connecting / needs restart, or local only.
struct RelayStatusBadge: View {
    @Environment(DaemonManager.self) private var daemon

    private enum Status {
        case connected, needsRestart, connecting, configured, localOnly

        var label: String {
            switch self {
            case .connected: "릴레이 연결됨"
            case .needsRestart: "재시작 필요"
            case .connecting: "릴레이 연결 중"
            case .configured: "릴레이 설정됨"
            case .localOnly: "로컬 전용"
            }
        }

        var symbol: String {
            switch self {
            case .connected: "cloud.fill"
            case .needsRestart: "arrow.triangle.2.circlepath"
            case .connecting: "icloud.and.arrow.up"
            case .configured: "cloud"
            case .localOnly: "desktopcomputer"
            }
        }

        var tint: Color {
            switch self {
            case .connected: .green
            case .needsRestart, .connecting: .orange
            case .configured, .localOnly: .secondary
            }
        }
    }

    private var status: Status {
        let configured = DaemonManager.normalizedRelayURL(daemon.configuredRelayURL) != nil
        if daemon.relayConnected { return .connected }
        if daemon.relayNeedsRestart && (configured || daemon.relayURL != nil) { return .needsRestart }
        if daemon.state.isRunning && (configured || daemon.relayURL != nil) { return .connecting }
        if configured { return .configured }
        return .localOnly
    }

    var body: some View {
        let s = status
        Pill(text: s.label, symbol: s.symbol, tint: s.tint)
            .contentTransition(.symbolEffect(.replace))
            .animation(.snappy, value: s.label)
            .accessibilityLabel("클라우드 릴레이 상태: \(s.label)")
    }
}

/// Optional Cloud Relay URL for the daemon (`--relay`), its live status, and a one-click apply & restart.
struct CloudRelaySection: View {
    @Environment(DaemonManager.self) private var daemon
    /// Runs after a successful apply & restart (e.g. regenerate the pairing QR so it carries the relay URL).
    var onApplied: (@MainActor () async -> Void)? = nil
    @State private var draft = ""
    @State private var applying = false
    @State private var copied = false
    @State private var savedHint = false

    private var trimmedDraft: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var draftIsValid: Bool { trimmedDraft.isEmpty || DaemonManager.normalizedRelayURL(trimmedDraft) != nil }
    private var hasUnsavedEdit: Bool { trimmedDraft != daemon.configuredRelayURL.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Label("클라우드 릴레이 URL", systemImage: "cloud").font(.callout.weight(.semibold))
                if savedHint {
                    Label("저장됨", systemImage: "checkmark.circle.fill")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.green)
                        .transition(.opacity.combined(with: .scale(scale: 0.92)))
                }
                Spacer(minLength: 8)
                RelayStatusBadge()
            }
            .animation(.snappy, value: savedHint)

            HStack(spacing: 8) {
                TextField("https://relay.example.com (선택 사항)", text: $draft)
                    .textFieldStyle(.roundedBorder)
                    .font(.callout.monospaced())
                    .autocorrectionDisabled()
                    .onSubmit(save)
                if !draft.isEmpty {
                    Button {
                        draft = ""
                        save()
                    } label: { Image(systemName: "xmark.circle.fill") }
                        .buttonStyle(.borderless)
                        .foregroundStyle(.secondary)
                        .help("릴레이 URL 지우기 (로컬 전용)")
                        .accessibilityLabel("릴레이 URL 지우기")
                }
                Button("저장", action: save)
                    .buttonStyle(.glass)
                    .disabled(!hasUnsavedEdit || !draftIsValid)
            }

            if !draftIsValid {
                Label("http:// 또는 https:// 로 시작하는 주소를 입력해 주세요.", systemImage: "exclamationmark.circle")
                    .font(.caption).foregroundStyle(.red)
            }

            if let url = daemon.activePublicURL {
                HStack(spacing: 6) {
                    Image(systemName: daemon.relayConnected ? "globe" : "network").foregroundStyle(.secondary)
                    Text(url)
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .textSelection(.enabled)
                    Button {
                        Clipboard.copy(url)
                        copied = true
                        Task {
                            try? await Task.sleep(for: .seconds(1.4))
                            copied = false
                        }
                    } label: {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc").contentTransition(.symbolEffect(.replace))
                    }
                    .buttonStyle(.borderless)
                    .help("공개 주소 복사")
                    Spacer(minLength: 0)
                }
            } else if daemon.isRelayPending {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.mini)
                    Text("Relay 연결 대기 중…")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            applyRow
        }
        .padding(16)
        .glassEffect(.regular, in: .rect(cornerRadius: 18))
        .onAppear { draft = daemon.configuredRelayURL }
        .onChange(of: daemon.configuredRelayURL) { _, new in
            if !hasUnsavedEdit || draft.isEmpty { draft = new }
        }
    }

    @ViewBuilder
    private var applyRow: some View {
        if daemon.relayNeedsRestart && !hasUnsavedEdit {
            if daemon.isManagedByApp {
                HStack(spacing: 10) {
                    Label("데몬을 다시 시작하면 새 릴레이 설정이 적용돼요.", systemImage: "info.circle")
                        .font(.caption).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 8)
                    Button(action: applyAndRestart) {
                        if applying {
                            ProgressView().controlSize(.small)
                        } else {
                            Label("적용 및 재시작", systemImage: "arrow.triangle.2.circlepath")
                        }
                    }
                    .buttonStyle(.glassProminent)
                    .disabled(applying)
                }
            } else {
                Label("이 데몬은 앱 밖에서 실행됐어요. 실행한 터미널에서 `ax-devstudio serve --relay <URL>`로 다시 실행해 주세요.",
                      systemImage: "terminal")
                    .font(.caption).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
        } else if !daemon.state.isRunning, DaemonManager.normalizedRelayURL(daemon.configuredRelayURL) != nil {
            Label("데몬을 시작하면 이 릴레이에 연결해요.", systemImage: "info.circle")
                .font(.caption).foregroundStyle(.secondary)
        } else if DaemonManager.normalizedRelayURL(daemon.configuredRelayURL) == nil && daemon.relayURL == nil {
            Label("비워 두면 이 맥과 같은 네트워크(또는 Tailscale)에서만 iPhone이 연결돼요.", systemImage: "info.circle")
                .font(.caption).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func save() {
        guard draftIsValid else { return }
        daemon.configuredRelayURL = trimmedDraft
        draft = trimmedDraft
        withAnimation(.snappy) { savedHint = true }
        Task {
            try? await Task.sleep(for: .seconds(1.8))
            withAnimation(.snappy) { savedHint = false }
        }
    }

    private func applyAndRestart() {
        applying = true
        Task {
            defer { applying = false }
            await daemon.restartDaemon()
            await daemon.refreshStatus()
            // The relay tunnel usually comes up a moment after the daemon answers health checks.
            for _ in 0..<4 where !daemon.relayConnected && DaemonManager.normalizedRelayURL(daemon.configuredRelayURL) != nil {
                try? await Task.sleep(for: .seconds(1))
                await daemon.refreshStatus()
            }
            await onApplied?()
        }
    }
}

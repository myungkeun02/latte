import SwiftUI
import AppKit
import Observation
import StudioCore

/// Drives the in-window welcome and iPhone pairing sheets of the main window.
@MainActor @Observable
final class OnboardingCoordinator {
    var showWelcomeSheet = false
    var showPairSheet = false
    var preferredPairingMode: RemoteConnectionMode?

    func requestPair(mode: RemoteConnectionMode? = nil) {
        preferredPairingMode = mode
        request(.pair)
    }

    func request(_ step: OnboardingView.Step) {
        MacDelegate.openMainWindow?()
        NSApp.activate()
        switch step {
        case .pair:
            guard !showPairSheet else { return }
            if showWelcomeSheet {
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

enum OnboardingView {
    enum Step: Int, CaseIterable, Identifiable {
        case cli, folders, pair
        var id: Int { rawValue }
    }
}

// MARK: - Welcome sheet

struct WelcomeSheetView: View {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    @Environment(DaemonManager.self) private var daemon
    @Environment(OnboardingCoordinator.self) private var coordinator
    @Environment(\.dismiss) private var dismiss
    @AppStorage("axstudio.onboardingDone") private var onboardingDone = false
    @State private var copiedInstallCmd = false

    private static let featuredVendors: [Vendor] = [.claude, .codex, .gemini, .opencode]
    private static let installCommand = "npm i -g @ax-devstudio/daemon"

    private var featuredCLIs: [DaemonManager.CLIStatus] {
        Self.featuredVendors.compactMap { v in daemon.cliStatuses.first { $0.vendor == v } }
    }
    private var isScanning: Bool { !daemon.didScanCLIs || daemon.isScanningCLIs }

    var body: some View {
        VStack(spacing: 0) {
            Spacer(minLength: 8)
            ZStack {
                RoundedRectangle(cornerRadius: StudioRadius.sheet, style: .continuous)
                    .fill(Color.accentColor.opacity(0.14))
                    .overlay(RoundedRectangle(cornerRadius: StudioRadius.sheet, style: .continuous).strokeBorder(Color.accentColor.opacity(0.24), lineWidth: 1))
                Image(systemName: "terminal.fill")
                    .font(.system(size: 30, weight: .semibold)).foregroundStyle(.tint)
            }
            .frame(width: 68, height: 68)
            .accessibilityHidden(true)

            Text("Latte").font(.title.weight(.semibold)).padding(.top, 14)
            Text("맥과 iPhone에서 AI 개발 세션을 한곳에.")
                .font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center).padding(.top, 4)

            cliPills.padding(.top, 20)
            statusLine.padding(.top, 14)

            if daemon.localLaunchUnavailable {
                HStack(spacing: 8) {
                    Button {
                        Clipboard.copy(Self.installCommand)
                        copiedInstallCmd = true
                        Task {
                            try? await Task.sleep(for: .seconds(1.8))
                            copiedInstallCmd = false
                        }
                    } label: {
                        Label(copiedInstallCmd ? "설치 명령 복사됨" : "설치 명령 복사",
                              systemImage: copiedInstallCmd ? "checkmark" : "doc.on.doc")
                            .contentTransition(.symbolEffect(.replace))
                    }
                    .buttonStyle(.glass).controlSize(.small)

                    Button {
                        onboardingDone = true
                        dismiss()
                        router.showPairing = true
                    } label: {
                        Label("다른 서버 연결", systemImage: "network")
                    }
                    .buttonStyle(.glass).controlSize(.small)
                }
                .padding(.top, 10)
            }

            Spacer(minLength: 16)

            Button(action: finish) {
                Text("바로 시작하기").font(.body.weight(.semibold)).frame(maxWidth: 240)
            }
            .buttonStyle(.glassProminent).controlSize(.extraLarge).keyboardShortcut(.defaultAction)

            secondaryRow.padding(.top, 12)
        }
        .padding(.horizontal, 32).padding(.top, 20).padding(.bottom, 22)
        .frame(minWidth: 490, maxWidth: 490, minHeight: 420)
        .animation(.snappy, value: daemon.state)
        .animation(.snappy, value: daemon.isPreparingLocal)
        .animation(.snappy, value: daemon.didScanCLIs)
        .task { if !daemon.didScanCLIs { await daemon.detectCLIs() } }
    }

    private var cliPills: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) { ForEach(featuredCLIs) { cliPillItem($0) } }.fixedSize(horizontal: true, vertical: false)
            TodoFlow(spacing: 8, lineSpacing: 8) { ForEach(featuredCLIs) { cliPillItem($0) } }
        }
    }

    private func cliPillItem(_ cli: DaemonManager.CLIStatus) -> some View {
        HStack(spacing: 6) {
            AgentLogo(vendor: cli.vendor, size: 15).opacity(cli.installed || isScanning ? 1 : 0.4)
            Text(cli.vendor.label).font(.callout.weight(.medium))
                .foregroundStyle(cli.installed || isScanning ? .primary : .tertiary).lineLimit(1)
            if isScanning { ProgressView().controlSize(.mini) }
            else if cli.installed { Image(systemName: "checkmark.circle.fill").font(.caption).foregroundStyle(.green) }
        }
        .padding(.horizontal, 10).padding(.vertical, 5)
        .background(Capsule().fill(Color.primary.opacity(0.06)))
        .help(cli.resolvedPath.map(DaemonManager.displayPath) ?? "\(cli.name) 미설치")
    }

    private var isConnectedLocally: Bool { store.config?.deviceId == "local" && daemon.state.isRunning }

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
                    Text("로컬 데몬 미설치 · `\(Self.installCommand)` 또는 다른 서버에 연결하세요")
                }
            } else {
                HStack(spacing: 7) {
                    Circle().fill(Color.secondary.opacity(0.5)).frame(width: 7, height: 7)
                    Text("로컬 데몬은 설정에서 언제든 켤 수 있어요")
                }
            }
        }
        .font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center).lineLimit(2)
        .fixedSize(horizontal: false, vertical: true)
    }

    private var secondaryRow: some View {
        HStack(spacing: 12) {
            Button { daemon.addFolderViaPanel() } label: {
                HStack(spacing: 5) {
                    Image(systemName: "folder.badge.plus")
                    Text("작업 폴더 추가")
                    if !daemon.workspaceFolders.isEmpty {
                        StudioBadge(text: "\(daemon.workspaceFolders.count)", tint: .accentColor)
                    }
                }
                .padding(.horizontal, 10).padding(.vertical, 5).contentShape(.rect)
            }
            .desktopHoverHighlight(cornerRadius: StudioRadius.control)

            Button {
                onboardingDone = true
                coordinator.request(.pair)
            } label: {
                Label("iPhone 연결", systemImage: "iphone.gen3")
                    .padding(.horizontal, 10).padding(.vertical, 5).contentShape(.rect)
            }
            .desktopHoverHighlight(cornerRadius: StudioRadius.control)
        }
        .buttonStyle(.borderless).font(.callout).foregroundStyle(.secondary)
    }

    private func finish() {
        onboardingDone = true
        dismiss()
    }
}

// MARK: - iPhone pairing sheet (auto-confirms & closes when paired #45)

struct PairPhoneSheetView: View {
    @Environment(AppStore.self) private var store
    @Environment(DaemonManager.self) private var daemon
    @Environment(OnboardingCoordinator.self) private var onboarding
    @Environment(\.dismiss) private var dismiss
    @State private var selectedMode: RemoteConnectionMode = .relay

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                Image(systemName: "iphone.gen3").font(.title3).foregroundStyle(.secondary)
                Text("iPhone 연결").font(.title3.weight(.semibold))
                Spacer()
                Button { dismiss() } label: {
                    Image(systemName: "xmark").font(.callout.weight(.semibold)).frame(width: 22, height: 22)
                }
                .buttonStyle(.glass).buttonBorderShape(.circle)
                .keyboardShortcut(.cancelAction).help("닫기").accessibilityLabel("닫기")
            }

            HStack(spacing: 10) {
                Picker("연결 방식", selection: $selectedMode) {
                    ForEach(RemoteConnectionMode.allCases) { mode in
                        Label(mode.shortTitle, systemImage: mode.symbol).tag(mode)
                    }
                }
                .labelsHidden().pickerStyle(.segmented).frame(maxWidth: 280)

                Spacer(minLength: 8)

                if selectedMode == .tailscale {
                    let ts = daemon.tailscaleInfo
                    StudioBadge(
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
                StudioBanner(
                    message: daemon.tailscaleInfo.installed
                        ? "이 맥에서 Tailscale이 꺼져 있어요. Tailscale을 켜거나 Cloud Relay 모드를 선택해 주세요."
                        : "이 맥에 Tailscale이 설치되어 있지 않아요. VPN 없이 바로 연결되는 Cloud Relay를 사용해 보세요.",
                    symbol: "info.circle.fill",
                    tint: .orange
                )
            }

            PairingQRCard(mode: selectedMode) {
                dismiss()
            }
        }
        .padding(22)
        .frame(width: 620)
        .task {
            let settings = await daemon.refreshDaemonSettings(using: store.client)
            let initial = onboarding.preferredPairingMode ?? settings?.connectionMode ?? daemon.pairingMode
            onboarding.preferredPairingMode = nil
            if selectedMode != initial { selectedMode = initial }
            daemon.pairingMode = initial
            if daemon.pairing == nil || daemon.pairing?.mode != initial || (daemon.pairing?.expiresAt ?? .distantFuture) < .now {
                await daemon.createPairingSession(using: store.client, mode: initial)
            }
        }
        .onChange(of: selectedMode) { _, newMode in
            daemon.pairingMode = newMode
            Task { await daemon.createPairingSession(using: store.client, mode: newMode) }
        }
        .onChange(of: daemon.activePublicURL) { old, new in
            guard selectedMode == .relay, old != new, new != nil, daemon.state.isRunning, !daemon.isCreatingPairing else { return }
            Task { await daemon.createPairingSession(using: store.client, mode: .relay) }
        }
    }
}

// MARK: - Shared Setup Building Blocks (reused by FleetView & Onboarding)

struct DaemonLogBox: View {
    @Environment(DaemonManager.self) private var daemon
    var logText: String
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ScrollView {
                Text(logText)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
            }
            .frame(maxHeight: 130)
            .padding(8)
            .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: StudioRadius.control, style: .continuous))

            HStack(spacing: 8) {
                Button {
                    Clipboard.copy(logText)
                    copied = true
                    Task {
                        try? await Task.sleep(for: .seconds(1.5))
                        copied = false
                    }
                } label: {
                    Label(copied ? "복사됨" : "로그 복사", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .contentTransition(.symbolEffect(.replace))
                }
                .buttonStyle(.glass).controlSize(.mini)

                Button {
                    daemon.openLogInEditor()
                } label: {
                    Label("로그 열기", systemImage: "arrow.up.forward.app")
                }
                .buttonStyle(.glass).controlSize(.mini)
            }
        }
    }
}

struct CLIStatusGrid: View {
    @Environment(DaemonManager.self) private var daemon

    var body: some View {
        LazyVGrid(columns: [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)], spacing: 10) {
            ForEach(daemon.cliStatuses) { cli in
                HStack(spacing: 10) {
                    AgentLogo(vendor: cli.vendor, size: 22).opacity(cli.installed ? 1 : 0.45)
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(cli.name).font(.callout.weight(.semibold)).lineLimit(1)
                            Spacer(minLength: 4)
                            if !daemon.didScanCLIs || daemon.isScanningCLIs {
                                ProgressView().controlSize(.mini)
                            } else {
                                StudioBadge(text: cli.installed ? "설치됨" : "없음",
                                            symbol: cli.installed ? "checkmark" : "minus",
                                            tint: cli.installed ? .green : .secondary)
                            }
                        }
                        Text(cli.resolvedPath.map(DaemonManager.displayPath) ?? "\(cli.binaryName) 을(를) 찾지 못했어요")
                            .font(.system(size: 10.5, design: .monospaced)).foregroundStyle(.secondary)
                            .lineLimit(1).truncationMode(.middle)
                            .help(cli.resolvedPath ?? cli.binaryName).textSelection(.enabled)
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .studioElevated(cornerRadius: StudioRadius.control)
            }
        }
    }
}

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
        VStack(alignment: .leading, spacing: 8) {
            if daemon.workspaceFolders.isEmpty {
                Text("추가된 작업 폴더가 없어요. 예: ~/dev").font(.caption).foregroundStyle(.secondary)
            } else {
                VStack(spacing: 6) {
                    ForEach(daemon.workspaceFolders, id: \.self) { path in
                        HStack(spacing: 10) {
                            Image(systemName: "folder.fill").font(.callout).foregroundStyle(.blue)
                            VStack(alignment: .leading, spacing: 1) {
                                Text((path as NSString).lastPathComponent).font(.callout.weight(.semibold))
                                Text(DaemonManager.displayPath(path))
                                    .font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary)
                                    .lineLimit(1).truncationMode(.middle)
                            }
                            Spacer()
                            Button {
                                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
                            } label: {
                                Image(systemName: "magnifyingglass").frame(width: 22, height: 22).contentShape(.rect)
                            }
                            .buttonStyle(.borderless).desktopHoverHighlight(cornerRadius: 6).help("Finder에서 보기")

                            Button(role: .destructive) {
                                withAnimation(.snappy) { daemon.removeFolder(path) }
                            } label: {
                                Image(systemName: "xmark.circle.fill").frame(width: 22, height: 22).contentShape(.rect)
                            }
                            .buttonStyle(.borderless).foregroundStyle(.secondary)
                            .desktopHoverHighlight(cornerRadius: 6).help("목록에서 빼기")
                        }
                        .padding(.horizontal, 10).padding(.vertical, 8)
                        .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: StudioRadius.control, style: .continuous))
                    }
                }
            }
            HStack(spacing: 8) {
                Button("폴더 추가…", systemImage: "plus") { withAnimation(.snappy) { daemon.addFolderViaPanel() } }
                    .buttonStyle(.glassProminent)
                ForEach(suggestions.prefix(3), id: \.self) { path in
                    Button(DaemonManager.displayPath(path), systemImage: "plus.circle") {
                        withAnimation(.snappy) { daemon.addFolders([path]) }
                    }
                    .buttonStyle(.glass).help("\(path) 추가")
                }
            }
            .controlSize(.small)
        }
        .animation(.snappy, value: daemon.workspaceFolders)
    }
}

// MARK: - iPhone pairing QR (with 2s device-count auto-confirm polling #45)

struct PairingQRCard: View {
    @Environment(AppStore.self) private var store
    @Environment(DaemonManager.self) private var daemon
    var mode: RemoteConnectionMode? = nil
    var onPaired: (() -> Void)? = nil
    @State private var copied = false
    @State private var copiedLink = false
    @State private var pairedConfirmed = false

    private var activeMode: RemoteConnectionMode { mode ?? daemon.pairing?.mode ?? daemon.pairingMode }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if pairedConfirmed {
                StudioBanner(message: "새 기기가 연결됐어요! 잠시 후 창을 닫아요.", symbol: "checkmark.circle.fill", tint: .green)
                    .transition(.move(edge: .top).combined(with: .opacity))
            }

            HStack(alignment: .top, spacing: 20) {
                qr
                VStack(alignment: .leading, spacing: 10) {
                    instructions
                    if let targetURL = daemon.pairing?.baseURL, !targetURL.isEmpty {
                        HStack(spacing: 6) {
                            StudioBadge(text: activeMode.shortTitle, symbol: activeMode.symbol, tint: activeMode == .tailscale ? .indigo : .blue)
                            Text(targetURL).font(.caption.monospaced()).foregroundStyle(.secondary)
                                .lineLimit(1).truncationMode(.middle).textSelection(.enabled)
                        }
                    }
                    if let code = daemon.pairing?.code { codeBox(code) }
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
                                ? "Tailscale 주소를 찾지 못해 로컬 주소로 생성됐어요."
                                : "로컬 전용 주소예요. 밖에서 연결하려면 Cloud Relay 또는 Tailscale을 설정해 주세요.",
                            systemImage: "exclamationmark.triangle"
                        )
                        .font(.caption).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
                    }
                    if let error = daemon.pairingError {
                        Label { Text(LocalizedStringKey(error)) } icon: { Image(systemName: "info.circle") }
                            .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                    }
                    HStack(spacing: 8) {
                        Button { Task { await daemon.createPairingSession(using: store.client, mode: activeMode) } } label: {
                            Label(daemon.pairing == nil ? "QR 만들기" : "새로 만들기", systemImage: "arrow.clockwise")
                        }
                        .buttonStyle(.glass).disabled(daemon.isCreatingPairing)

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
                                Task { try? await Task.sleep(for: .seconds(1.6)); copiedLink = false }
                            } label: {
                                Label(copiedLink ? "링크 복사됨" : "링크 복사", systemImage: copiedLink ? "checkmark" : "link")
                                    .contentTransition(.symbolEffect(.replace))
                            }
                            .buttonStyle(.glass)
                        }
                    }
                    .controlSize(.small)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(16)
        .studioElevated(cornerRadius: StudioRadius.card)
        .animation(.snappy, value: pairedConfirmed)
        .task {
            if mode == nil, (daemon.pairing == nil || (daemon.pairing?.expiresAt ?? .distantFuture) < .now) {
                await daemon.createPairingSession(using: store.client, mode: activeMode)
            }
        }
        // Poll device count every 2s while QR is visible to auto-confirm & close once iPhone pairs (#45).
        .task(id: daemon.pairing?.nonce) {
            guard daemon.pairing != nil else { return }
            await daemon.refreshDeviceCount()
            let baseline = daemon.connectedDeviceCount ?? 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(2))
                guard !Task.isCancelled else { return }
                await daemon.refreshDeviceCount()
                if let current = daemon.connectedDeviceCount, current > baseline {
                    pairedConfirmed = true
                    store.toast = "새 기기가 연결됐어요!"
                    try? await Task.sleep(for: .milliseconds(1100))
                    guard !Task.isCancelled else { return }
                    onPaired?()
                    return
                }
            }
        }
        .task(id: daemon.pairing?.expiresAt) {
            guard let expires = daemon.pairing?.expiresAt else { return }
            let wait = expires.timeIntervalSinceNow
            guard wait > 0 else { return }
            try? await Task.sleep(for: .seconds(wait + 0.5))
            guard !Task.isCancelled, !pairedConfirmed else { return }
            await daemon.createPairingSession(using: store.client, mode: activeMode)
        }
    }

    private var qr: some View {
        ZStack {
            RoundedRectangle(cornerRadius: StudioRadius.card, style: .continuous).fill(.white)
            if let image = daemon.pairingQRImage {
                Image(nsImage: image).interpolation(.none).antialiased(false).resizable().aspectRatio(1, contentMode: .fit)
                    .padding(6).accessibilityLabel("iPhone 연결 QR 코드")
            } else if daemon.isCreatingPairing {
                ProgressView().controlSize(.large).tint(.black)
            } else {
                VStack(spacing: 6) {
                    Image(systemName: "qrcode").font(.system(size: 40, weight: .light)).foregroundStyle(.black.opacity(0.25))
                    Text("QR 없음").font(.caption).foregroundStyle(.black.opacity(0.4))
                }
            }
        }
        .frame(width: 210, height: 210)
        .shadow(color: .black.opacity(0.10), radius: 8, y: 3)
        .animation(.snappy, value: daemon.pairing?.nonce)
    }

    private var instructions: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text("iPhone에서 연결하기").font(.headline)
            step(1, "iPhone에 Latte를 설치해요.")
            step(2, "카메라나 앱의 ‘QR 스캔’으로 왼쪽 코드를 찍어요.")
            step(3, "연결되면 이 창이 자동으로 닫혀요.")
        }
    }

    private func step(_ n: Int, _ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text("\(n)").font(.caption.weight(.bold)).monospacedDigit()
                .frame(width: 18, height: 18).background(Circle().fill(Color.accentColor.opacity(0.15)))
            Text(text).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }

    private func codeBox(_ code: String) -> some View {
        let spaced = code.count == 6 ? "\(code.prefix(3)) \(code.suffix(3))" : code
        return HStack(spacing: 10) {
            Text(spaced)
                .font(.system(size: 28, weight: .bold, design: .rounded)).monospacedDigit().kerning(3).textSelection(.enabled)
                .accessibilityLabel("연결 코드 \(code.map { String($0) }.joined(separator: " "))")
            Button {
                Clipboard.copy(code)
                copied = true
                Task { try? await Task.sleep(for: .seconds(1.6)); copied = false }
            } label: {
                Label(copied ? "복사됨" : "복사", systemImage: copied ? "checkmark" : "doc.on.doc")
                    .contentTransition(.symbolEffect(.replace))
            }
            .buttonStyle(.glass).controlSize(.small)
        }
        .padding(.horizontal, 12).padding(.vertical, 7)
        .background(Color.accentColor.opacity(0.08), in: RoundedRectangle(cornerRadius: StudioRadius.control, style: .continuous))
    }
}

// MARK: - Cloud Relay Status Badge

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
        StudioBadge(text: s.label, symbol: s.symbol, tint: s.tint)
            .contentTransition(.symbolEffect(.replace))
            .animation(.snappy, value: s.label)
            .accessibilityLabel("클라우드 릴레이 상태: \(s.label)")
    }
}

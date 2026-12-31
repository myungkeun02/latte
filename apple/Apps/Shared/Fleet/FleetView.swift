import SwiftUI
import StudioCore
#if os(macOS)
import AppKit
#endif

/// Unified Settings & Fleet screen across macOS Settings window (`⌘,`), desktop main window (`⌘4`), iPad, and iPhone.
/// - Zero double sidebars: macOS Settings uses native toolbar tabs; main window uses a crisp top category bar;
///   compact iPhone uses an inset grouped list with deep-link navigation destination.
struct FleetView: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.usageSceneId) private var usageSceneId

    /// True when hosted inside the native macOS `Settings` window (`⌘,`).
    var isSettingsWindow: Bool = false

    @State private var settings = AppSettingsPayload()
    @State private var settingsLoaded = false
    @State private var loadingSettings = false
    @State private var savingSettings = false
    @State private var settingsError: String?
    @State private var settingsSavedHint: String?
    @State private var savedHintTask: Task<Void, Never>?
    @State private var containerWidth: CGFloat = 800
    @State private var pushedCategory: FleetTab?

    @AppStorage(NotificationPreferences.chatKey) private var notifyChat = true
    @AppStorage(NotificationPreferences.cardsKey) private var notifyCards = true
    @AppStorage(NotificationPreferences.sessionDoneKey) private var notifySessionDone = true

    private var isCompact: Bool {
        if isSettingsWindow { return false }
        #if os(macOS)
        return containerWidth > 0 && containerWidth < 520
        #else
        return sizeClass == .compact || (containerWidth > 0 && containerWidth < 520)
        #endif
    }

    private var activeCategory: FleetTab { router.fleetTab.canonicalCategory }

    private var categorySelection: Binding<FleetTab> {
        Binding(
            get: { router.fleetTab.canonicalCategory },
            set: { next in
                Haptics.tap()
                withAnimation(.snappy(duration: 0.16)) { router.fleetTab = next }
            }
        )
    }

    var body: some View {
        Group {
            #if os(macOS)
            if isSettingsWindow {
                nativeSettingsTabLayout
            } else if isCompact {
                compactListLayout
            } else {
                topBarDetailLayout
            }
            #else
            if isCompact {
                compactListLayout
            } else {
                topBarDetailLayout
            }
            #endif
        }
        .navigationTitle("설정")
        .onGeometryChange(for: CGFloat.self) { $0.size.width.rounded() } action: { _, w in
            if w > 0, containerWidth != w { containerWidth = w }
        }
        .task {
            await loadSettings()
            await dev.loadUsageChips(force: false)
        }
        .onChange(of: router.refreshTrigger) { _, _ in
            Task {
                await loadSettings()
                await dev.pingHosts(force: true)
                await dev.loadUsageChips(force: true)
            }
        }
    }

    // MARK: - macOS Native Settings Window (`⌘,`)

    #if os(macOS)
    private var nativeSettingsTabLayout: some View {
        TabView(selection: categorySelection) {
            ForEach(FleetTab.settingsCategories) { category in
                Tab(category.title, systemImage: category.symbol, value: category) {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 16) {
                            categoryHeader(category)
                            if let settingsError {
                                StudioBanner(message: settingsError, tint: .orange) { self.settingsError = nil }
                            }
                            detailContent(for: category)
                        }
                        .padding(22)
                        .frame(maxWidth: 740, alignment: .leading)
                        .frame(maxWidth: .infinity, alignment: .topLeading)
                    }
                }
            }
        }
        .frame(minWidth: 680, idealWidth: 740, minHeight: 540, idealHeight: 640)
    }
    #endif

    // MARK: - Desktop / iPad Top Category Bar + Spacious Detail (Zero Double Sidebar)

    private var topBarDetailLayout: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                HStack(spacing: 4) {
                    ForEach(FleetTab.settingsCategories) { category in
                        let selected = activeCategory == category
                        Button {
                            Haptics.tap()
                            withAnimation(.snappy(duration: 0.16)) { router.fleetTab = category }
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: category.symbol)
                                    .font(.caption.weight(.semibold))
                                Text(category.title)
                                    .font(.callout.weight(selected ? .semibold : .medium))
                                    .lineLimit(1)
                            }
                            .foregroundStyle(selected ? Color.accentColor : .secondary)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6)
                            .background(
                                RoundedRectangle(cornerRadius: StudioRadius.control, style: .continuous)
                                    .fill(selected ? Color.accentColor.opacity(0.14) : Color.clear)
                            )
                            .contentShape(.rect(cornerRadius: StudioRadius.control))
                        }
                        .buttonStyle(.plain)
                        .desktopHoverHighlight(cornerRadius: StudioRadius.control)
                        .accessibilityAddTraits(selected ? .isSelected : [])
                    }
                }
                Spacer(minLength: 8)
                if let hint = settingsSavedHint {
                    StudioBadge(text: hint, symbol: "checkmark.circle.fill", tint: .green)
                        .transition(.scale(scale: 0.92).combined(with: .opacity))
                }
                if loadingSettings || savingSettings {
                    ProgressView().controlSize(.small)
                }
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 8)
            .background(.bar)

            Divider().opacity(0.6)

            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    categoryHeader(activeCategory)
                    if let settingsError {
                        StudioBanner(message: settingsError, tint: .orange) { self.settingsError = nil }
                    }
                    detailContent(for: activeCategory)
                }
                .padding(.horizontal, containerWidth < 700 ? 18 : 26)
                .padding(.vertical, 20)
                .frame(maxWidth: 780, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: .topLeading)
            }
            .refreshable {
                await loadSettings()
                await dev.pingHosts(force: true)
                await dev.loadUsageChips(force: true)
            }
        }
        .animation(.snappy, value: settingsSavedHint)
    }

    // MARK: - Compact iPhone Grouped List Layout (honors `router.fleetTab` deep links)

    private var compactListLayout: some View {
        List {
            Section {
                HStack(spacing: 10) {
                    ConnectionBadge(size: 10)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(store.connection.label).font(.subheadline.weight(.semibold))
                        Text(store.config?.baseURL.absoluteString ?? "서버에 연결되지 않았어요")
                            .font(.caption.monospaced()).foregroundStyle(.secondary)
                            .lineLimit(1).truncationMode(.middle)
                    }
                    Spacer()
                    StudioBadge(
                        text: settings.connectionMode.shortTitle,
                        symbol: settings.connectionMode.symbol,
                        tint: settings.connectionMode == .tailscale ? .indigo : .blue
                    )
                }
                .padding(.vertical, 2)
            }

            Section("설정 카테고리") {
                ForEach(FleetTab.settingsCategories) { category in
                    Button {
                        Haptics.tap()
                        router.fleetTab = category
                        pushedCategory = category
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: category.symbol)
                                .font(.body.weight(.semibold)).foregroundStyle(.tint)
                                .frame(width: 28, height: 28)
                                .background(Color.accentColor.opacity(0.12), in: .rect(cornerRadius: StudioRadius.control))
                            VStack(alignment: .leading, spacing: 2) {
                                Text(category.title).font(.body.weight(.medium)).foregroundStyle(.primary)
                                Text(category.subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                            }
                            Spacer(minLength: 4)
                            Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                        }
                        .padding(.vertical, 3)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        #if os(iOS)
        .listStyle(.insetGrouped)
        #endif
        .navigationDestination(item: $pushedCategory) { category in
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if let settingsError {
                        StudioBanner(message: settingsError, tint: .orange) { self.settingsError = nil }
                    }
                    detailContent(for: category)
                }
                .padding(.horizontal, 16).padding(.vertical, 14)
            }
            .navigationTitle(category.title)
            .toolbar {
                if let hint = settingsSavedHint {
                    ToolbarItem(placement: .primaryAction) {
                        StudioBadge(text: hint, symbol: "checkmark.circle.fill", tint: .green)
                    }
                }
            }
            .refreshable {
                await loadSettings()
                await dev.pingHosts(force: true)
                await dev.loadUsageChips(force: true)
            }
        }
        .onAppear {
            if router.fleetTab != .connection || router.usageAnchor != nil {
                pushedCategory = router.fleetTab.canonicalCategory
            }
        }
        .onChange(of: router.fleetTab) { _, next in
            let canonical = next.canonicalCategory
            if pushedCategory != canonical { pushedCategory = canonical }
        }
        .refreshable {
            await loadSettings()
            await dev.pingHosts(force: true)
        }
    }

    // MARK: - Category Routing

    private func categoryHeader(_ category: FleetTab) -> some View {
        HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(category.title).font(.title3.weight(.bold))
                Text(category.subtitle).font(.caption).foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            if isSettingsWindow, let hint = settingsSavedHint {
                StudioBadge(text: hint, symbol: "checkmark.circle.fill", tint: .green)
            }
            Button {
                Task {
                    await loadSettings()
                    if category == .connection { await dev.pingHosts(force: true) }
                    if category == .usage { await dev.loadUsageChips(force: true) }
                }
            } label: {
                if loadingSettings { ProgressView().controlSize(.small) }
                else { Label("새로고침", systemImage: "arrow.clockwise") }
            }
            .buttonStyle(.glass).controlSize(.small)
            .disabled(loadingSettings)
        }
    }

    @ViewBuilder
    private func detailContent(for category: FleetTab) -> some View {
        switch category.canonicalCategory {
        case .connection, .hosts:
            ConnectionSettingsCategoryView(settings: $settings, saving: savingSettings) { await patchSettings($0) }
        case .models:
            ModelsAndCLISettingsCategoryView(settings: $settings, saving: savingSettings) { await patchSettings($0) }
        case .usage:
            UsageSettingsCategoryView(usageSceneId: usageSceneId)
        case .general:
            GeneralAndNotificationsCategoryView(
                settings: $settings,
                notifyChat: $notifyChat,
                notifyCards: $notifyCards,
                notifySessionDone: $notifySessionDone,
                saving: savingSettings
            ) { await patchSettings($0) }
        }
    }

    // MARK: - Settings API Sync

    private func loadSettings() async {
        guard let client = store.client else { return }
        loadingSettings = true
        defer { loadingSettings = false }
        do {
            let env = try await client.get("settings", as: ViewEnvelope<AppSettingsPayload>.self)
            settings = env.data
            settingsLoaded = true
            settingsError = nil
            notifyChat = env.data.notifications.chat
            notifyCards = env.data.notifications.cards
            notifySessionDone = env.data.notifications.sessionDone
        } catch APIError.notFound {
            settingsLoaded = true
        } catch is CancellationError {
            return
        } catch {
            if !settingsLoaded { settingsError = error.localizedDescription }
        }
    }

    @discardableResult
    private func patchSettings(_ patch: [String: JSONValue]) async -> Bool {
        guard let client = store.client else { return false }
        savingSettings = true
        settingsError = nil
        defer { savingSettings = false }
        do {
            let env = try await client.post("settings", json: patch, as: ViewEnvelope<AppSettingsPayload>.self)
            settings = env.data
            notifyChat = env.data.notifications.chat
            notifyCards = env.data.notifications.cards
            notifySessionDone = env.data.notifications.sessionDone
            showSavedHint("저장됨")
            return true
        } catch APIError.notFound {
            showSavedHint("로컬 저장됨")
            return true
        } catch is CancellationError {
            return false
        } catch {
            settingsError = error.localizedDescription
            return false
        }
    }

    private func showSavedHint(_ text: String) {
        savedHintTask?.cancel()
        withAnimation(.snappy) { settingsSavedHint = text }
        savedHintTask = Task {
            try? await Task.sleep(for: .seconds(2.2))
            guard !Task.isCancelled else { return }
            withAnimation(.snappy) { settingsSavedHint = nil }
        }
    }
}

// MARK: - Shared Setup Card (reused by FleetView & Onboarding)

struct QRPairingActionCard: View {
    @Environment(Router.self) private var router
    @Environment(\.openMacPairingSheet) private var openMacPairingSheet
    #if os(macOS)
    @Environment(DaemonManager.self) private var daemon: DaemonManager?
    @Environment(OnboardingCoordinator.self) private var onboarding: OnboardingCoordinator?
    #endif

    var mode: RemoteConnectionMode

    var body: some View {
        let actionButton = Button {
            #if os(macOS)
            daemon?.pairingMode = mode
            if let onboarding { onboarding.requestPair(mode: mode) }
            else if let open = openMacPairingSheet { open() }
            else { router.showPairing = true }
            #else
            router.showPairing = true
            #endif
        } label: {
            #if os(macOS)
            Label("QR 열기", systemImage: "qrcode")
            #else
            Label("서버 페어링", systemImage: "qrcode.viewfinder")
            #endif
        }
        .buttonStyle(.glassProminent)
        .controlSize(.regular)

        return StudioCard(tint: mode == .tailscale ? .indigo : .blue) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) { header; Spacer(minLength: 8); actionButton.fixedSize() }
                VStack(alignment: .leading, spacing: 10) { header; actionButton }
            }
        }
    }

    private var header: some View {
        HStack(spacing: 12) {
            Image(systemName: "qrcode")
                .font(.title3).foregroundStyle(.tint)
                .frame(width: 34, height: 34)
                .background(Color.accentColor.opacity(0.12), in: .rect(cornerRadius: StudioRadius.control))
            VStack(alignment: .leading, spacing: 2) {
                Text("iPhone · iPad QR 페어링").font(.headline)
                Text("현재 선택된 **\(mode.shortTitle)** 방식으로 페어링 QR을 만들거나 다른 서버에 연결해요.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

// MARK: - Category 1: 연결 & 원격 (Connection & Remote)

private struct ConnectionSettingsCategoryView: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    #if os(macOS)
    @Environment(DaemonManager.self) private var daemon: DaemonManager?
    #endif

    @Binding var settings: AppSettingsPayload
    var saving: Bool
    var onPatch: ([String: JSONValue]) async -> Bool

    @State private var relayDraft = ""
    @State private var tailscaleDraft = ""
    @State private var reconnecting = false
    @State private var restartingDaemon = false
    @State private var applyingRelayRestart = false
    @State private var testingHealth = false
    @State private var healthResult: (ok: Bool, text: String)?
    @State private var confirmUnpair = false
    @State private var showDaemonLog = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 8) {
                Text("원격 연결 방식").font(.headline)
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .top, spacing: 10) {
                        modeCard(.relay)
                        modeCard(.tailscale)
                    }
                    VStack(spacing: 10) {
                        modeCard(.relay)
                        modeCard(.tailscale)
                    }
                }
            }

            if settings.connectionMode == .relay {
                relayConfigCard
            } else {
                tailscaleConfigCard
            }

            QRPairingActionCard(mode: settings.connectionMode)
            daemonControlCard
            hostsAndDevicesSection
        }
        .onAppear { syncDrafts() }
        .onChange(of: settings.relayUrl) { _, _ in syncDrafts() }
        .onChange(of: settings.tailscaleUrl) { _, _ in syncDrafts() }
        .task {
            await dev.pingHosts()
            #if os(macOS)
            await daemon?.refreshStatus()
            #endif
        }
        .confirmationDialog("서버 연결을 해제할까요?", isPresented: $confirmUnpair, titleVisibility: .visible) {
            Button("연결 해제", role: .destructive) { Task { await store.unpair() } }
            Button("취소", role: .cancel) {}
        } message: {
            Text("이 기기의 인증 정보와 캐시가 삭제돼요. 다시 쓰려면 새로 페어링해야 해요.")
        }
    }

    private func syncDrafts() {
        #if os(macOS)
        relayDraft = settings.relayUrl ?? daemon?.configuredRelayURL ?? ""
        #else
        relayDraft = settings.relayUrl ?? ""
        #endif
        tailscaleDraft = settings.tailscaleUrl ?? ""
    }

    private var macRelayConnected: Bool {
        #if os(macOS)
        return daemon?.relayConnected == true
        #else
        return false
        #endif
    }

    private func modeCard(_ mode: RemoteConnectionMode) -> some View {
        let selected = settings.connectionMode == mode
        let tint: Color = mode == .tailscale ? .indigo : .blue
        let statusDot: Color = {
            if mode == .relay {
                return (settings.relayConnected || macRelayConnected) ? .green : (settings.relayConfigured ? .orange : .secondary.opacity(0.45))
            }
            let ts = settings.tailscale
            return ts.running ? .green : (ts.installed ? .orange : .secondary.opacity(0.45))
        }()
        let statusText: String = {
            if mode == .relay {
                return (settings.relayConnected || macRelayConnected) ? "릴레이 연결됨" : (settings.relayConfigured ? "릴레이 설정됨" : "릴레이 미설정")
            }
            let ts = settings.tailscale
            return ts.running ? (ts.dnsName ?? ts.ip ?? "실행 중") : (ts.installed ? "설치됨 · 꺼짐" : "미설치")
        }()

        return StudioActionCard(selected: selected, tint: tint) {
            selectMode(mode)
        } content: {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Image(systemName: mode.symbol)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(selected ? tint : .secondary)
                        .frame(width: 28, height: 28)
                        .background((selected ? tint.opacity(0.16) : Color.primary.opacity(0.06)), in: .rect(cornerRadius: StudioRadius.control))
                    Spacer(minLength: 4)
                    if selected {
                        StudioBadge(text: "사용 중", symbol: "checkmark.circle.fill", tint: tint, filled: true)
                    } else {
                        Text("선택").font(.caption2.weight(.medium)).foregroundStyle(.secondary)
                    }
                }
                Text(mode == .relay ? "Cloud Relay" : "Tailscale (직접 연결)")
                    .font(.headline).foregroundStyle(selected ? .primary : .secondary)
                Text(mode == .relay ? "QR 간편 연결 · Tailscale 없이 어디서나 iPhone에서 즉시 접속" : "같은 Tailnet 내 초저지연 직접 연결 · 릴레이 서버를 거치지 않아요")
                    .font(.caption).foregroundStyle(selected ? .secondary : .tertiary)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 5) {
                    Circle().fill(statusDot).frame(width: 6, height: 6)
                    Text(statusText).font(.caption2.weight(.medium)).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                }
            }
        }
    }

    private func selectMode(_ mode: RemoteConnectionMode) {
        Haptics.tap()
        let prev = settings.connectionMode
        settings.connectionMode = mode
        #if os(macOS)
        daemon?.pairingMode = mode
        #endif
        Task {
            if !(await onPatch(["connectionMode": .string(mode.rawValue)])) {
                settings.connectionMode = prev
            }
        }
    }

    private func isValidOptionalURL(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return true }
        guard let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"),
              let host = url.host(), !host.isEmpty else { return false }
        return true
    }

    // MARK: Relay Config Card

    private var relayConfigCard: some View {
        let trimmed = relayDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        let saved = (settings.relayUrl ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let dirty = trimmed != saved
        let valid = isValidOptionalURL(trimmed)

        return StudioCard {
            HStack(spacing: 8) {
                Label("Cloud Relay 설정", systemImage: "cloud").font(.subheadline.weight(.semibold))
                Spacer()
                #if os(macOS)
                if daemon != nil { RelayStatusBadge() }
                else { relayPill }
                #else
                relayPill
                #endif
            }

            HStack(spacing: 8) {
                TextField("https://relay.example.com", text: $relayDraft)
                    .textFieldStyle(.roundedBorder)
                    .font(.callout.monospaced())
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never).keyboardType(.URL)
                    #endif
                    .onSubmit { if dirty && valid && !saving { saveRelayDraft() } }
                if !relayDraft.isEmpty {
                    Button { relayDraft = "" } label: {
                        Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain).accessibilityLabel("릴레이 주소 지우기")
                }
                Button("저장") { saveRelayDraft() }
                    .buttonStyle(.glassProminent).controlSize(.small)
                    .disabled(saving || !dirty || !valid)
            }

            if !valid {
                StudioBanner(message: "http:// 또는 https:// 로 시작하는 올바른 주소를 입력해 주세요.", tint: .red)
            }

            if let pub = settings.relayPublicUrl, !pub.isEmpty {
                StudioInfoRow(title: "릴레이 공개 주소", value: pub, copyable: true)
            }

            #if os(macOS)
            if let daemon, daemon.relayNeedsRestart {
                HStack(spacing: 10) {
                    Image(systemName: "arrow.triangle.2.circlepath.circle.fill").foregroundStyle(.orange)
                    Text(daemon.isManagedByApp
                         ? "데몬을 재시작하면 새 릴레이 설정이 적용돼요."
                         : "외부 데몬은 `ax-devstudio serve --relay <URL>`로 다시 실행해 주세요.")
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 6)
                    if daemon.isManagedByApp {
                        Button {
                            applyingRelayRestart = true
                            Task {
                                defer { applyingRelayRestart = false }
                                await daemon.restartDaemon()
                                await daemon.refreshStatus()
                                for _ in 0..<4 where !daemon.relayConnected && DaemonManager.normalizedRelayURL(daemon.configuredRelayURL) != nil {
                                    try? await Task.sleep(for: .seconds(1))
                                    await daemon.refreshStatus()
                                }
                                await store.resume(forceReconnect: true)
                            }
                        } label: {
                            if applyingRelayRestart { ProgressView().controlSize(.small) }
                            else { Label("적용 및 재시작", systemImage: "arrow.triangle.2.circlepath") }
                        }
                        .buttonStyle(.glassProminent).controlSize(.small)
                        .disabled(applyingRelayRestart)
                    }
                }
                .padding(10)
                .background(Color.orange.opacity(0.09), in: RoundedRectangle(cornerRadius: StudioRadius.control, style: .continuous))
            }
            #endif
        }
    }

    private var relayPill: some View {
        let live = settings.relayConnected || macRelayConnected
        return StudioBadge(
            text: live ? "연결됨" : (settings.relayConfigured ? "대기 중" : "로컬 전용"),
            symbol: live ? "checkmark.circle.fill" : "cloud",
            tint: live ? .green : .secondary
        )
    }

    private func saveRelayDraft() {
        let trimmed = relayDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isValidOptionalURL(trimmed) else { return }
        #if os(macOS)
        daemon?.configuredRelayURL = trimmed
        #endif
        Task {
            _ = await onPatch([
                "connectionMode": .string("relay"),
                "relayUrl": trimmed.isEmpty ? .null : .string(trimmed),
            ])
        }
    }

    // MARK: Tailscale Config Card (#45 one-click suggested apply + /m/health connection test)

    private var tailscaleConfigCard: some View {
        let ts = settings.tailscale
        let trimmed = tailscaleDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        let saved = (settings.tailscaleUrl ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let dirty = trimmed != saved
        let valid = isValidOptionalURL(trimmed)
        let probeCandidate = !trimmed.isEmpty ? trimmed : (ts.bestSuggestedURL ?? "")

        return StudioCard {
            HStack(spacing: 8) {
                Label("Tailscale 직접 연결", systemImage: "network.badge.shield.half.filled")
                    .font(.subheadline.weight(.semibold))
                Spacer()
                StudioBadge(
                    text: ts.running ? "실행 중" : (ts.installed ? "꺼짐" : "미설치"),
                    symbol: ts.running ? "checkmark.circle.fill" : "exclamationmark.triangle",
                    tint: ts.running ? .green : .orange
                )
            }

            VStack(alignment: .leading, spacing: 6) {
                StudioInfoRow(title: "설치 상태", value: ts.installed ? "설치됨" : "미설치")
                if let dns = ts.dnsName, !dns.isEmpty { StudioInfoRow(title: "MagicDNS", value: dns, copyable: true) }
                if let ip = ts.ip, !ip.isEmpty { StudioInfoRow(title: "Tailscale IP", value: ip, copyable: true) }
                if let https = ts.suggestedHttpsUrl, !https.isEmpty {
                    StudioInfoRow(title: "권장 HTTPS", value: https, copyable: true, actionLabel: saved == https ? "적용됨" : "적용") {
                        applySuggestedTailscale(https)
                    }
                }
                if let http = ts.suggestedHttpUrl, !http.isEmpty {
                    StudioInfoRow(title: "직접 HTTP", value: http, copyable: true, actionLabel: saved == http ? "적용됨" : "적용") {
                        applySuggestedTailscale(http)
                    }
                }
            }

            if let note = ts.note, !note.isEmpty {
                Text(note).font(.caption2.monospaced()).foregroundStyle(.secondary).textSelection(.enabled)
                    .padding(8).frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.primary.opacity(0.05), in: .rect(cornerRadius: StudioRadius.control))
            }

            Divider().opacity(0.5)

            Text("커스텀 Tailscale URL (선택 사항)").font(.caption.weight(.semibold)).foregroundStyle(.secondary)

            HStack(spacing: 8) {
                TextField("https://my-mac.tail1234.ts.net 또는 http://100.x.y.z:47620", text: $tailscaleDraft)
                    .textFieldStyle(.roundedBorder).font(.callout.monospaced()).autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never).keyboardType(.URL)
                    #endif
                    .onSubmit { if dirty && valid && !saving { saveTailscaleDraft() } }
                if !tailscaleDraft.isEmpty {
                    Button { tailscaleDraft = "" } label: {
                        Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain).accessibilityLabel("Tailscale 주소 지우기")
                }
                Button("저장") { saveTailscaleDraft() }
                    .buttonStyle(.glassProminent).controlSize(.small)
                    .disabled(saving || !dirty || !valid)
            }

            if !valid {
                StudioBanner(message: "http:// 또는 https:// 로 시작하는 올바른 주소를 입력해 주세요.", tint: .red)
            }

            HStack(spacing: 10) {
                Button {
                    Task { await testTailscaleHealth(probeCandidate) }
                } label: {
                    if testingHealth { ProgressView().controlSize(.small) }
                    else { Label("연결 테스트 (/m/health)", systemImage: "antenna.radiowaves.left.and.right") }
                }
                .buttonStyle(.glass).controlSize(.small)
                .disabled(testingHealth || probeCandidate.isEmpty || !isValidOptionalURL(probeCandidate))

                if let res = healthResult {
                    Label(res.text, systemImage: res.ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(res.ok ? .green : .orange)
                        .lineLimit(2)
                }
            }
        }
    }

    private func applySuggestedTailscale(_ url: String) {
        Haptics.tap()
        tailscaleDraft = url
        saveTailscaleDraft()
    }

    private func saveTailscaleDraft() {
        let trimmed = tailscaleDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isValidOptionalURL(trimmed) else { return }
        Task {
            _ = await onPatch([
                "connectionMode": .string("tailscale"),
                "tailscaleUrl": trimmed.isEmpty ? .null : .string(trimmed),
            ])
        }
    }

    private func testTailscaleHealth(_ raw: String) async {
        let clean = raw.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: "\(clean)/m/health") else {
            healthResult = (false, "올바른 URL이 아니에요")
            return
        }
        testingHealth = true
        healthResult = nil
        defer { testingHealth = false }
        let start = Date()
        var req = URLRequest(url: url)
        req.timeoutInterval = 4
        req.cachePolicy = .reloadIgnoringLocalCacheData
        do {
            let (data, response) = try await URLSession.shared.data(for: req)
            let ms = Int(Date().timeIntervalSince(start) * 1000)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if status == 200 {
                let ver = (try? JSONDecoder().decode(JSONValue.self, from: data))?["version"]?.string
                healthResult = (true, "연결 성공 · \(ms)ms\(ver.map { " · v\($0)" } ?? "")")
            } else {
                healthResult = (false, "HTTP \(status) 응답 (\(ms)ms)")
            }
        } catch {
            healthResult = (false, "연결 실패: \(error.localizedDescription)")
        }
    }

    // MARK: Local Daemon Status & Controls (Unified macOS + iOS)

    private var daemonControlCard: some View {
        StudioCard {
            HStack(spacing: 8) {
                ConnectionBadge(size: 10)
                Text("로컬 데몬 · 연결 상태").font(.headline)
                Spacer()
                StudioBadge(text: store.connection.label, tint: store.connection.isLive ? .green : .orange)
            }

            Divider().opacity(0.5)

            if let config = store.config {
                StudioInfoRow(title: "서버 주소", value: config.baseURL.absoluteString, copyable: true)
                StudioInfoRow(title: "이 기기", value: config.deviceName)
            } else {
                Text("아직 서버에 연결되지 않았어요.").font(.subheadline).foregroundStyle(.secondary)
            }
            if let localURL = settings.localUrl, !localURL.isEmpty {
                StudioInfoRow(title: "로컬 주소", value: localURL, copyable: true)
            }
            if let v = store.status?.serverInfo?.version, !v.isEmpty {
                StudioInfoRow(title: "데몬 버전", value: "v\(v)")
            }

            #if os(macOS)
            if let daemon {
                HStack(spacing: 10) {
                    Text("데몬 포트").font(.subheadline).foregroundStyle(.secondary)
                    Spacer()
                    TextField(
                        "포트",
                        value: Binding(get: { daemon.port }, set: { daemon.port = $0 }),
                        format: .number.grouping(.never)
                    )
                        .textFieldStyle(.roundedBorder)
                        .font(.subheadline.monospacedDigit())
                        .frame(width: 84)
                        .onSubmit { Task { await daemon.refreshStatus() } }
                    Text("기본 \(String(DaemonManager.defaultPort))").font(.caption2).foregroundStyle(.tertiary)
                }
                StudioInfoRow(title: "로컬 데몬", value: "\(daemon.state.label) (127.0.0.1:\(daemon.port))")
            }
            #endif

            TodoFlow(spacing: 8, lineSpacing: 8) {
                Button {
                    Task {
                        reconnecting = true
                        await store.resume(forceReconnect: true)
                        await dev.reconnectOnForeground()
                        reconnecting = false
                    }
                } label: {
                    HStack(spacing: 6) {
                        if reconnecting { ProgressView().controlSize(.small) }
                        Label("다시 연결", systemImage: "arrow.clockwise")
                    }
                }
                .buttonStyle(.glassProminent)
                .disabled(reconnecting || store.config == nil)

                #if os(macOS)
                if let daemon {
                    if !daemon.state.isRunning {
                        Button {
                            Task {
                                await daemon.startDaemon()
                                if daemon.state.isRunning { _ = await daemon.ensureLocalDaemonRunningAndConnect(store: store) }
                            }
                        } label: { Label("데몬 시작", systemImage: "play.fill") }
                        .buttonStyle(.glass)
                        .disabled(daemon.state == .starting)
                    } else if daemon.isManagedByApp {
                        Button {
                            Task {
                                restartingDaemon = true
                                await daemon.restartDaemon()
                                await store.resume(forceReconnect: true)
                                restartingDaemon = false
                            }
                        } label: {
                            if restartingDaemon { ProgressView().controlSize(.small) }
                            else { Label("데몬 재시작", systemImage: "arrow.triangle.2.circlepath") }
                        }
                        .buttonStyle(.glass)
                        .disabled(restartingDaemon)

                        Button { daemon.stopDaemon() } label: {
                            Label("중지", systemImage: "stop.fill")
                        }
                        .buttonStyle(.glass)
                    }
                }
                #endif

                Button(role: .destructive) { confirmUnpair = true } label: {
                    Label("서버 재설정", systemImage: "xmark.circle")
                }
                .buttonStyle(.glass).tint(.red)
                .disabled(store.config == nil)
            }
            .controlSize(.small)

            #if os(macOS)
            if let daemon, !daemon.logTail.isEmpty {
                Divider().opacity(0.5)
                DisclosureGroup(isExpanded: $showDaemonLog) {
                    DaemonLogBox(logText: daemon.logTail)
                        .padding(.top, 6)
                } label: {
                    Text("데몬 로그").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                }
            }
            #endif
        }
    }

    // MARK: Hosts & Paired Devices

    private var hostsAndDevicesSection: some View {
        let stats = dev.fleetStats()
        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("호스트 & 페어링된 기기").font(.headline)
                if stats.totalHosts > 0 {
                    StudioBadge(text: "\(stats.onlineHosts)/\(stats.totalHosts) 온라인", tint: stats.onlineHosts == stats.totalHosts ? .green : .orange)
                }
                Spacer()
                Button { Task { await dev.pingHosts(force: true) } } label: {
                    if dev.pingingHosts { ProgressView().controlSize(.small) }
                    else { Label("다시 점검", systemImage: "arrow.triangle.2.circlepath") }
                }
                .buttonStyle(.glass).controlSize(.small)
                .disabled(dev.pingingHosts)
            }

            ForEach(stats.hostStats) { stat in
                SettingsHostCard(stat: stat, repos: dev.repos.filter { ($0.host ?? "server") == stat.host.id })
            }

            PairedDevicesSection()
        }
    }
}

// MARK: - Category 2: AI 모델 & CLI

private struct ModelsAndCLISettingsCategoryView: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    #if os(macOS)
    @Environment(DaemonManager.self) private var daemon: DaemonManager?
    #endif

    @Binding var settings: AppSettingsPayload
    var saving: Bool
    var onPatch: ([String: JSONValue]) async -> Bool

    @State private var refreshingModels = false
    @State private var geminiKeyDraft = ""
    @State private var showLocalPaths = false

    private var featuredModels: [DevModel] {
        var out: [DevModel] = []
        var seenVendors = Set<Vendor>()
        for m in dev.models where seenVendors.insert(m.vendor).inserted { out.append(m) }
        for m in dev.models where !out.contains(where: { $0.id == m.id }) && out.count < 6 { out.append(m) }
        return out
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            CliUpdatesSection()

            #if os(macOS)
            if let daemon {
                StudioCard {
                    DisclosureGroup(isExpanded: $showLocalPaths) {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack {
                                Text("설치된 바이너리 경로").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                                Spacer()
                                Button("다시 찾기", systemImage: "arrow.clockwise") { Task { await daemon.detectCLIs() } }
                                    .buttonStyle(.glass).controlSize(.mini).disabled(daemon.isScanningCLIs)
                            }
                            CLIStatusGrid()
                        }
                        .padding(.top, 8)
                    } label: {
                        HStack(spacing: 8) {
                            Label("이 맥의 CLI 경로", systemImage: "terminal").font(.subheadline.weight(.semibold))
                            StudioBadge(text: "\(daemon.installedCLICount)/\(daemon.cliStatuses.count)", tint: .secondary)
                        }
                    }
                }
                .task { if !daemon.didScanCLIs { await daemon.detectCLIs() } }
            }
            #endif

            StudioCard {
                let agyReady = settings.hasAgyImageGen
                let anyReady = agyReady || settings.hasGeminiApiKey
                HStack(spacing: 8) {
                    Image(systemName: "wand.and.stars").font(.title3).foregroundStyle(.tint)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("이미지 · 로고 자동 생성 (Nano Banana 3)").font(.headline)
                        Text(agyReady
                             ? "설치된 Antigravity(`agy`) 로그인 계정으로 별도 API 키 없이 이미지를 생성해요."
                             : "이미지 생성 요청 시 Nano Banana 3(\(settings.imageModel))를 호출해요.")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 0)
                    StudioBadge(text: agyReady ? "agy 연동됨" : (anyReady ? "API 키 연동됨" : "설정 필요"),
                                symbol: anyReady ? "checkmark.circle.fill" : "key.fill",
                                tint: anyReady ? .green : .orange)
                }

                Divider().opacity(0.5)

                DisclosureGroup(agyReady ? "선택: agy 미사용 시 Gemini API 키 폴백" : "Gemini API 키 설정") {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 8) {
                            SecureField(settings.hasGeminiApiKey ? "새 Gemini API 키로 교체" : "Gemini API 키 입력 (선택)", text: $geminiKeyDraft)
                                .textFieldStyle(.roundedBorder).font(.callout.monospaced())
                            Button("저장") {
                                let trimmed = geminiKeyDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                                guard !trimmed.isEmpty else { return }
                                Task {
                                    if await onPatch(["geminiApiKey": .string(trimmed)]) { geminiKeyDraft = "" }
                                }
                            }
                            .buttonStyle(.glassProminent).controlSize(.small)
                            .disabled(saving || geminiKeyDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                            if settings.geminiApiKeySource == "settings" {
                                Button("삭제", role: .destructive) { Task { _ = await onPatch(["geminiApiKey": .null]) } }
                                    .buttonStyle(.glass).controlSize(.small).disabled(saving)
                            }
                        }
                        Text("키는 ~/.ax-devstudio/settings.json (0600)에만 보관돼요.").font(.caption2).foregroundStyle(.tertiary)
                    }
                    .padding(.top, 6)
                }
                .font(.caption.weight(.medium))
            }

            StudioCard {
                HStack(spacing: 8) {
                    Image(systemName: "point.3.connected.trianglepath.dotted").font(.title3).foregroundStyle(.tint)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("멀티모델 오케스트레이션 & 워크트리 기본 정책").font(.headline)
                        Text("새 개발 세션과 라떼 위임 작업의 기본 협업 · 격리 정책을 설정해요.").font(.caption).foregroundStyle(.secondary)
                    }
                }

                Divider().opacity(0.5)

                Toggle(isOn: Binding(
                    get: { settings.defaultAutoOrchestrate },
                    set: { next in
                        let prev = settings.defaultAutoOrchestrate
                        settings.defaultAutoOrchestrate = next
                        Task {
                            if !(await onPatch(["defaultAutoOrchestrate": .bool(next)])) {
                                settings.defaultAutoOrchestrate = prev
                            }
                        }
                    }
                )) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("자동 멀티모델 오케스트레이션 · 교차 검수").font(.subheadline.weight(.medium))
                        Text("복잡한 작업을 모델별 전문 역할로 분담하고, 완료 후 교차 리뷰해요.").font(.caption).foregroundStyle(.secondary)
                    }
                }
                .disabled(saving)

                Divider().opacity(0.4)

                Toggle(isOn: Binding(
                    get: { settings.defaultWorktree },
                    set: { next in
                        let prev = settings.defaultWorktree
                        settings.defaultWorktree = next
                        Task {
                            if !(await onPatch(["defaultWorktree": .bool(next)])) {
                                settings.defaultWorktree = prev
                            }
                        }
                    }
                )) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("새 세션 기본 Git Worktree 격리").font(.subheadline.weight(.medium))
                        Text("main 브랜치를 건드리지 않고 독립 작업 트리에서 안전하게 구현해요.").font(.caption).foregroundStyle(.secondary)
                    }
                }
                .disabled(saving)

                Divider().opacity(0.5)

                HStack {
                    Text("사용 가능한 팀 모델").font(.subheadline.weight(.semibold))
                    Text("\(dev.models.count)개").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                    Spacer()
                    Button { Task { await refreshModels() } } label: {
                        if refreshingModels { ProgressView().controlSize(.small) }
                        else { Label("새로고침", systemImage: "arrow.clockwise") }
                    }
                    .buttonStyle(.glass).controlSize(.small).disabled(refreshingModels)
                }

                if featuredModels.isEmpty {
                    Text("설치된 AI CLI가 감지되면 팀 모델 목록이 표시돼요.").font(.caption).foregroundStyle(.secondary)
                } else {
                    TodoFlow(spacing: 8, lineSpacing: 8) {
                        ForEach(featuredModels) { model in
                            HStack(spacing: 6) {
                                AgentLogo(vendor: model.vendor, size: 15)
                                Text(model.label).font(.caption.weight(.medium)).lineLimit(1)
                            }
                            .padding(.horizontal, 10).padding(.vertical, 5)
                            .background(Color.primary.opacity(0.06), in: .capsule)
                        }
                    }
                }
            }
        }
    }

    private func refreshModels() async {
        guard let client = store.client else { return }
        refreshingModels = true
        defer { refreshingModels = false }
        _ = try? await client.action("devstudio", "refreshModels", [:], as: JSONValue.self)
        await dev.reload()
    }
}

// MARK: - Category 3: 사용량 & 한도

private struct UsageSettingsCategoryView: View {
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    var usageSceneId: UUID?

    private var todayReport: UsageReport? { dev.dailyUsageSnapshot ?? dev.usageSnapshot }

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { ctx in
            let bar = dev.usageStatusBar(now: ctx.date)
            VStack(alignment: .leading, spacing: 14) {
                StudioCard {
                    HStack {
                        Label("오늘 사용량 요약", systemImage: "chart.bar.fill").font(.headline)
                        Spacer(minLength: 8)
                        Button { router.openUsage(anchor: nil, inScene: usageSceneId) } label: {
                            Label("상세 보기", systemImage: "arrow.up.right.square")
                        }
                        .buttonStyle(.glassProminent).controlSize(.small)
                    }

                    HStack(spacing: 10) {
                        statTile("오늘 토큰", UsageFormat.compactTokens(dev.todayTokens), .indigo)
                        statTile("예상 비용", UsageFormat.krw(todayReport?.todayWindow?.estKrw ?? todayReport?.estKrw ?? 0), .blue)
                        if let hit = todayReport?.cacheHitRate {
                            statTile("캐시 적중률", "\(Int((hit * 100).rounded()))%", .green)
                        }
                    }
                }

                StudioCard {
                    HStack {
                        Label("5시간 · 7일 한도 현황", systemImage: "gauge.with.dots.needle.67percent").font(.headline)
                        Spacer()
                        Button { Task { await dev.loadUsageChips(force: true) } } label: {
                            if dev.refreshingUsage { ProgressView().controlSize(.small) }
                            else { Label("새로고침", systemImage: "arrow.clockwise") }
                        }
                        .buttonStyle(.glass).controlSize(.small).disabled(dev.refreshingUsage)
                    }

                    if bar.items.isEmpty {
                        Text("아직 수집된 구독 한도 정보가 없어요. Claude Code, Codex 또는 Gemini 세션을 실행하면 자동으로 표시돼요.")
                            .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    } else {
                        VStack(spacing: 10) {
                            ForEach(bar.items) { item in
                                VStack(alignment: .leading, spacing: 5) {
                                    HStack(spacing: 6) {
                                        AgentLogo(vendor: item.vendor, size: 16)
                                        Text(item.shortName).font(.subheadline.weight(.semibold))
                                        Text(item.windowLabel).font(.caption).foregroundStyle(.secondary)
                                        Spacer(minLength: 6)
                                        if let reset = item.resetCompact(now: ctx.date) {
                                            Text(reset == "곧" ? "곧 리셋" : "\(reset) 후 리셋")
                                                .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                                        }
                                        Text(item.isBlocked ? "한도 도달" : "\(item.usedPercent)%")
                                            .font(.subheadline.weight(.bold).monospacedDigit())
                                            .foregroundStyle(item.level == .ok ? Color.primary : item.level.tint)
                                    }
                                    StudioMeter(percent: item.usedPercent, tint: item.level.barTint, height: 6)
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private func statTile(_ title: String, _ value: String, _ tint: Color) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.caption).foregroundStyle(.secondary)
            Text(value).font(.title3.weight(.bold).monospacedDigit()).foregroundStyle(tint).lineLimit(1).minimumScaleFactor(0.8)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(11)
        .background(tint.opacity(0.08), in: .rect(cornerRadius: StudioRadius.control))
    }
}

// MARK: - Category 4: 일반 & 알림

private struct GeneralAndNotificationsCategoryView: View {
    @Environment(AppStore.self) private var store
    #if os(macOS)
    @Environment(DaemonManager.self) private var daemon: DaemonManager?
    @Environment(OnboardingCoordinator.self) private var onboarding: OnboardingCoordinator?
    #endif

    @Binding var settings: AppSettingsPayload
    @Binding var notifyChat: Bool
    @Binding var notifyCards: Bool
    @Binding var notifySessionDone: Bool
    var saving: Bool
    var onPatch: ([String: JSONValue]) async -> Bool

    @State private var workspaceDraft = ""

    private static let shortcuts: [(keys: String, title: String)] = [
        ("⌘1 … ⌘4", "라떼 · 개발 · 확인 필요 · 설정 전환"),
        ("⌘K", "빠른 열기 (Command Palette)"),
        ("⌘N", "새 개발 세션 시작"),
        ("⌘,", "설정 창 열기 (macOS)"),
        ("⌘F", "현재 화면/대화 검색"),
        ("⌥⌘I", "변경(Diff) 분할 패널 토글"),
        ("⌃⌘1 … 3", "단일 · 채팅+Diff · 3분할 레이아웃"),
        ("⇧⌘P", "QR로 iPhone 연결"),
        ("⌘R", "현재 화면 새로고침"),
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            StudioCard {
                Label("알림 설정", systemImage: "bell.badge").font(.headline)
                Text("앱이 백그라운드에 있을 때 로컬 알림을 받을 이벤트를 선택해요.").font(.caption).foregroundStyle(.secondary)
                Divider().opacity(0.5)

                rollbackToggle(title: "라떼 채팅 응답 알림", detail: "라떼 컨트롤 타워에 새 메시지가 도착하면 알려드려요.", binding: $notifyChat, patchKey: "notifyChat")
                Divider().opacity(0.4)
                rollbackToggle(title: "권한 승인 · 결정 카드 알림", detail: "에이전트가 실행 승인이나 의사결정을 기다릴 때 알려드려요.", binding: $notifyCards, patchKey: "notifyApprovals")
                Divider().opacity(0.4)
                rollbackToggle(title: "개발 세션 완료 알림", detail: "코딩 에이전트 세션이 완료되거나 오류가 나면 알려드려요.", binding: $notifySessionDone, patchKey: "notifySessionDone")
            }

            StudioCard {
                let trimmedWS = workspaceDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                let savedWS = (settings.workspaceRoot ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let wsDirty = trimmedWS != savedWS
                Label("워크스페이스 폴더", systemImage: "folder").font(.headline)
                Text("새 레포지토리 탐색과 에이전트 작업 기본 경로로 사용돼요.").font(.caption).foregroundStyle(.secondary)

                HStack(spacing: 8) {
                    TextField("~/dev", text: $workspaceDraft)
                        .textFieldStyle(.roundedBorder).font(.callout.monospaced()).autocorrectionDisabled()
                        #if os(iOS)
                        .textInputAutocapitalization(.never)
                        #endif
                        .onSubmit { if wsDirty && !saving { saveWorkspaceDraft() } }
                    #if os(macOS)
                    Button("폴더 선택…") { pickWorkspaceFolder() }.buttonStyle(.glass).controlSize(.small)
                    #endif
                    Button("저장") { saveWorkspaceDraft() }
                        .buttonStyle(.glassProminent).controlSize(.small)
                        .disabled(saving || !wsDirty)
                }

                #if os(macOS)
                if daemon != nil {
                    Divider().opacity(0.4)
                    WorkspaceFolderList()
                }
                #endif
            }

            #if os(macOS)
            if let onboarding {
                StudioCard {
                    Label("온보딩 & 페어링", systemImage: "sparkles").font(.headline)
                    HStack(spacing: 8) {
                        Button("시작 화면 다시 보기", systemImage: "sparkles") { onboarding.request(.cli) }
                        Button("QR로 iPhone 연결", systemImage: "qrcode") { onboarding.request(.pair) }
                    }
                    .buttonStyle(.glass).controlSize(.small)
                }
            }
            #endif

            StudioCard {
                Label("키보드 단축키", systemImage: "keyboard").font(.headline)
                VStack(spacing: 7) {
                    ForEach(Array(Self.shortcuts.enumerated()), id: \.offset) { idx, item in
                        if idx > 0 { Divider().opacity(0.4) }
                        HStack {
                            Text(item.title).font(.subheadline)
                            Spacer(minLength: 12)
                            Text(item.keys)
                                .font(.caption.monospaced().weight(.semibold))
                                .padding(.horizontal, 7).padding(.vertical, 2)
                                .background(Color.primary.opacity(0.08), in: .rect(cornerRadius: 6))
                        }
                    }
                }
            }

            StudioCard {
                Label("앱 정보", systemImage: "info.circle").font(.headline)
                VStack(spacing: 6) {
                    StudioInfoRow(title: "앱 버전", value: "\(AppIdentity.marketingVersion) (Build \(AppIdentity.build))")
                    if let commit = AppIdentity.commit { StudioInfoRow(title: "커밋", value: String(commit.prefix(8))) }
                    if let serverVer = store.status?.serverInfo?.version, !serverVer.isEmpty {
                        StudioInfoRow(title: "연결된 데몬", value: "v\(serverVer)")
                    }
                    StudioInfoRow(title: "플랫폼", value: AppIdentity.platform)
                }
            }
        }
        .onAppear { workspaceDraft = settings.workspaceRoot ?? "" }
        .onChange(of: settings.workspaceRoot) { _, new in workspaceDraft = new ?? "" }
    }

    private func rollbackToggle(title: String, detail: String, binding: Binding<Bool>, patchKey: String) -> some View {
        Toggle(isOn: Binding(
            get: { binding.wrappedValue },
            set: { next in
                let prev = binding.wrappedValue
                binding.wrappedValue = next
                Task {
                    if !(await onPatch([patchKey: .bool(next)])) {
                        binding.wrappedValue = prev
                    }
                }
            }
        )) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.subheadline.weight(.medium))
                Text(detail).font(.caption).foregroundStyle(.secondary)
            }
        }
        .disabled(saving)
    }

    private func saveWorkspaceDraft() {
        let trimmed = workspaceDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        Task { _ = await onPatch(["workspaceRoot": trimmed.isEmpty ? .null : .string(trimmed)]) }
    }

    #if os(macOS)
    private func pickWorkspaceFolder() {
        let panel = NSOpenPanel()
        panel.title = "기본 워크스페이스 루트 폴더 선택"
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = true
        if panel.runModal() == .OK, let path = panel.url?.path {
            workspaceDraft = path
            daemon?.addFolders([path])
            Task { _ = await onPatch(["workspaceRoot": .string(path)]) }
        }
    }
    #endif
}

// MARK: - Host Card & Paired Devices (#35 revoke + rename)

private struct SettingsHostCard: View {
    var stat: DevFleetStats.HostStat
    var repos: [DevRepo]

    var body: some View {
        let host = stat.host
        StudioCard {
            HStack(spacing: 10) {
                Circle().fill(!host.online ? Color.red : (host.isDegraded ? .orange : .green)).frame(width: 9, height: 9)
                VStack(alignment: .leading, spacing: 2) {
                    Text(host.label).font(.headline)
                    HStack(spacing: 6) {
                        Text(host.latencyLabel)
                        if let up = host.uptimeLabel { Text("· \(up)") }
                        if host.isDegraded { Text("· 응답이 느려요").foregroundStyle(.orange) }
                    }
                    .font(.caption).foregroundStyle(.secondary)
                    if host.online {
                        HostTelemetryText(host: host)
                    }
                }
                .help([host.activeAgents.map { "호스트 활성 에이전트 프로세스 \($0)개" }, host.telemetryDetail]
                    .compactMap { $0 }.joined(separator: "\n"))
                Spacer(minLength: 4)
            }
            if host.online {
                HStack(spacing: 6) {
                    StudioBadge(text: "세션 \(stat.total)", symbol: "rectangle.stack", tint: .secondary)
                    if stat.working > 0 { StudioBadge(text: "작업 중 \(stat.working)", symbol: "bolt.fill", tint: .blue) }
                    if stat.needsYou > 0 { StudioBadge(text: "확인 필요 \(stat.needsYou)", symbol: "hand.raised.fill", tint: .orange) }
                    if stat.rateLimited > 0 { StudioBadge(text: "한도 대기 \(stat.rateLimited)", symbol: "hourglass", tint: .purple) }
                }
            } else {
                Label(host.lastSeenAt.map { "마지막 연결 \($0.shortLabel)" } ?? "오프라인이에요", systemImage: "wifi.slash")
                    .font(.caption).foregroundStyle(.secondary)
            }
            if !repos.isEmpty {
                Divider().opacity(0.5)
                VStack(alignment: .leading, spacing: 5) {
                    ForEach(repos.prefix(5)) { repo in
                        HStack(spacing: 6) {
                            Image(systemName: "folder").foregroundStyle(.secondary).font(.caption)
                            Text(repo.name).font(.subheadline).lineLimit(1)
                            if let b = repo.branch, !b.isEmpty { Text(b).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
                            Spacer(minLength: 4)
                            if let d = repo.dirtyCount, d > 0 { StudioBadge(text: "변경 \(d)", tint: .orange) }
                        }
                    }
                    if repos.count > 5 { Text("외 \(repos.count - 5)개 저장소").font(.caption).foregroundStyle(.tertiary) }
                }
            }
        }
    }
}

private struct PairedDevicesSection: View {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    @State private var devices: [DevicesView.Device]?
    @State private var failed = false
    @State private var deviceError: String?
    @State private var pendingRevoke: DevicesView.Device?
    @State private var renamingDevice: DevicesView.Device?
    @State private var renameDraft = ""
    @State private var busyDeviceId: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("페어링된 기기").font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
            if let deviceError {
                StudioBanner(message: deviceError, tint: .orange) { self.deviceError = nil }
            }
            if let devices {
                if devices.isEmpty {
                    Text("페어링된 기기가 없어요.").font(.subheadline).foregroundStyle(.secondary)
                } else {
                    ForEach(devices) { d in
                        StudioCard(padding: 12, spacing: 0) {
                            HStack(spacing: 10) {
                                Image(systemName: symbol(d.platform))
                                    .font(.title3)
                                    .foregroundStyle(d.current == true ? Color.accentColor : .secondary)
                                    .frame(width: 26)
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Text(d.name).font(.subheadline.weight(.semibold)).lineLimit(1)
                                        if d.current == true { StudioBadge(text: "이 기기", tint: .accentColor) }
                                    }
                                    Text(detail(d)).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                                }
                                Spacer(minLength: 4)
                                if d.current != true {
                                    if busyDeviceId == d.id {
                                        ProgressView().controlSize(.small)
                                    } else {
                                        Menu {
                                            Button("이름 변경…", systemImage: "pencil") {
                                                renameDraft = d.name
                                                renamingDevice = d
                                            }
                                            Divider()
                                            Button("연결 해제", systemImage: "xmark.circle", role: .destructive) {
                                                pendingRevoke = d
                                            }
                                        } label: {
                                            Image(systemName: "ellipsis.circle")
                                                .font(.body).foregroundStyle(.secondary)
                                                .frame(width: 26, height: 26).contentShape(.rect)
                                        }
                                        .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
                                        .desktopHoverHighlight(cornerRadius: 6)
                                        .accessibilityLabel("\(d.name) 관리")
                                    }
                                }
                            }
                        }
                    }
                }
            } else if failed {
                Label("기기 목록을 불러오지 못했어요", systemImage: "exclamationmark.triangle")
                    .font(.subheadline).foregroundStyle(.secondary)
            } else {
                ProgressView().frame(maxWidth: .infinity).padding(.vertical, 8)
            }
        }
        .task { await load() }
        .onChange(of: router.refreshTrigger) { _, _ in Task { await load() } }
        .confirmationDialog(
            "‘\(pendingRevoke?.name ?? "이 기기")’의 연결을 해제할까요?",
            isPresented: Binding(get: { pendingRevoke != nil }, set: { if !$0 { pendingRevoke = nil } }),
            titleVisibility: .visible
        ) {
            Button("연결 해제", role: .destructive) {
                guard let d = pendingRevoke else { return }
                pendingRevoke = nil
                Task { await revoke(d) }
            }
            Button("취소", role: .cancel) { pendingRevoke = nil }
        } message: {
            Text("해당 기기의 접근 토큰이 즉시 만료돼요.")
        }
        .alert("기기 이름 변경", isPresented: Binding(get: { renamingDevice != nil }, set: { if !$0 { renamingDevice = nil } })) {
            TextField("기기 이름", text: $renameDraft)
            Button("저장") {
                guard let d = renamingDevice else { return }
                let nextName = renameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                renamingDevice = nil
                if !nextName.isEmpty { Task { await rename(d, to: nextName) } }
            }
            Button("취소", role: .cancel) { renamingDevice = nil }
        }
    }

    private func load() async {
        guard let client = store.client else { return }
        do {
            devices = try await client.view("devices", as: DevicesView.self).devices
            failed = false
        } catch {
            if devices == nil { failed = true }
        }
    }

    private func revoke(_ d: DevicesView.Device) async {
        guard let client = store.client else { return }
        busyDeviceId = d.id
        deviceError = nil
        defer { busyDeviceId = nil }
        let payload: [String: JSONValue] = ["id": .string(d.id), "deviceId": .string(d.id)]
        do {
            _ = try await client.action("devices", "revoke", payload, as: JSONValue.self)
            devices?.removeAll { $0.id == d.id }
            Haptics.success()
        } catch APIError.notFound {
            do {
                _ = try await client.post("devices/revoke", json: payload, as: JSONValue.self)
                devices?.removeAll { $0.id == d.id }
                Haptics.success()
            } catch {
                deviceError = "이 데몬 버전에서는 원격 기기 해제를 아직 지원하지 않아요."
            }
        } catch {
            deviceError = error.localizedDescription
        }
    }

    private func rename(_ d: DevicesView.Device, to name: String) async {
        guard let client = store.client else { return }
        busyDeviceId = d.id
        deviceError = nil
        defer { busyDeviceId = nil }
        let payload: [String: JSONValue] = ["id": .string(d.id), "deviceId": .string(d.id), "name": .string(name)]
        do {
            _ = try await client.action("devices", "rename", payload, as: JSONValue.self)
            await load()
            Haptics.success()
        } catch APIError.notFound {
            do {
                _ = try await client.post("devices/rename", json: payload, as: JSONValue.self)
                await load()
                Haptics.success()
            } catch {
                deviceError = "이 데몬 버전에서는 기기 이름 변경을 아직 지원하지 않아요."
            }
        } catch {
            deviceError = error.localizedDescription
        }
    }

    private func symbol(_ platform: String?) -> String {
        switch platform?.lowercased() {
        case "ios", "iphone": "iphone"
        case "ipados", "ipad": "ipad"
        case "macos", "mac": "laptopcomputer"
        default: "desktopcomputer"
        }
    }

    private func detail(_ d: DevicesView.Device) -> String {
        var parts: [String] = []
        if let p = d.platform, !p.isEmpty { parts.append(p) }
        if let v = d.appVersion, !v.isEmpty { parts.append("v\(v)") }
        if let s = d.lastSeenAt { parts.append(d.current == true ? "지금 사용 중" : s.shortLabel) }
        return parts.joined(separator: " · ")
    }
}

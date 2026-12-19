import SwiftUI
import StudioCore
#if os(macOS)
import AppKit
#endif

/// Modern macOS System Settings / Linear-inspired Settings & Fleet screen.
/// - macOS / iPad (regular width): Left category sidebar (~195pt) + spacious right detail ScrollView with Liquid Glass cards.
/// - Compact iPhone: Native grouped List pushing each category cleanly (zero cramped top segmented bar).
struct FleetView: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.usageSceneId) private var usageSceneId

    @State private var settings = AppSettingsPayload()
    @State private var settingsLoaded = false
    @State private var loadingSettings = false
    @State private var savingSettings = false
    @State private var settingsError: String?
    @State private var settingsSavedHint: String?
    @State private var savedHintTask: Task<Void, Never>?
    @State private var containerWidth: CGFloat = 800

    @AppStorage(NotificationPreferences.chatKey) private var notifyChat = true
    @AppStorage(NotificationPreferences.cardsKey) private var notifyCards = true
    @AppStorage(NotificationPreferences.sessionDoneKey) private var notifySessionDone = true

    private var isCompact: Bool {
        #if os(macOS)
        return containerWidth > 0 && containerWidth < 560
        #else
        return sizeClass == .compact || (containerWidth > 0 && containerWidth < 560)
        #endif
    }

    private var settingsSidebarWidth: CGFloat {
        containerWidth > 0 && containerWidth < 700 ? 176 : 198
    }

    private var activeCategory: FleetTab {
        router.fleetTab.canonicalCategory
    }

    var body: some View {
        Group {
            if isCompact {
                compactListLayout
            } else {
                sidebarDetailLayout
            }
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

    // MARK: - Regular Width (macOS / iPad) Sidebar + Detail Layout

    private var sidebarDetailLayout: some View {
        HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    ConnectionBadge(size: 8)
                    Text(store.connection.label)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                    if loadingSettings || savingSettings {
                        ProgressView().controlSize(.mini)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.top, 14)
                .padding(.bottom, 8)

                ForEach(FleetTab.settingsCategories) { category in
                    let selected = activeCategory == category
                    Button {
                        Haptics.tap()
                        withAnimation(.snappy(duration: 0.18)) {
                            router.fleetTab = category
                        }
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: category.symbol)
                                .font(.callout.weight(.medium))
                                .foregroundStyle(selected ? Color.accentColor : .secondary)
                                .frame(width: 20)
                            Text(category.title)
                                .font(.callout.weight(selected ? .semibold : .regular))
                                .foregroundStyle(selected ? .primary : .secondary)
                                .lineLimit(1)
                                .minimumScaleFactor(0.9)
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 9)
                        .contentShape(.rect(cornerRadius: 11))
                        .background(
                            RoundedRectangle(cornerRadius: 11, style: .continuous)
                                .fill(selected ? Color.accentColor.opacity(0.15) : Color.clear)
                                .overlay(
                                    RoundedRectangle(cornerRadius: 11, style: .continuous)
                                        .strokeBorder(selected ? Color.accentColor.opacity(0.24) : Color.clear, lineWidth: 0.75)
                                )
                                .overlay(alignment: .leading) {
                                    if selected {
                                        RoundedRectangle(cornerRadius: 2)
                                            .fill(Color.accentColor)
                                            .frame(width: 3)
                                            .padding(.vertical, 7)
                                    }
                                }
                        )
                    }
                    .buttonStyle(.plain)
                    .desktopHoverHighlight(cornerRadius: 11)
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }

                Spacer(minLength: 12)
            }
            .padding(.horizontal, 10)
            .frame(width: settingsSidebarWidth)
            .frame(maxHeight: .infinity, alignment: .top)
            .background(.background.secondary.opacity(0.45))

            Divider()

            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    categoryHeader(activeCategory)
                    if let settingsError {
                        statusBanner(settingsError, isError: true)
                    }
                    detailContent(for: activeCategory)
                }
                .padding(.horizontal, containerWidth < 700 ? 18 : 26)
                .padding(.vertical, 22)
                .frame(maxWidth: 780, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: .topLeading)
            }
            .refreshable {
                await loadSettings()
                await dev.pingHosts(force: true)
                await dev.loadUsageChips(force: true)
            }
        }
    }

    // MARK: - Compact iPhone Grouped List Layout

    private var compactListLayout: some View {
        List {
            Section {
                HStack(spacing: 10) {
                    ConnectionBadge(size: 10)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(store.connection.label).font(.subheadline.weight(.semibold))
                        Text(store.config?.baseURL.absoluteString ?? "서버에 연결되지 않았어요")
                            .font(.caption.monospaced())
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    Spacer()
                    Pill(
                        text: settings.connectionMode.shortTitle,
                        symbol: settings.connectionMode.symbol,
                        tint: settings.connectionMode == .tailscale ? .indigo : .blue
                    )
                }
                .padding(.vertical, 2)
            }

            Section("설정 카테고리") {
                ForEach(FleetTab.settingsCategories) { category in
                    NavigationLink {
                        ScrollView {
                            VStack(alignment: .leading, spacing: 16) {
                                if let settingsError {
                                    statusBanner(settingsError, isError: true)
                                }
                                detailContent(for: category)
                            }
                            .padding(.horizontal, 16)
                            .padding(.vertical, 14)
                        }
                        .navigationTitle(category.title)
                        .toolbar {
                            if let hint = settingsSavedHint {
                                ToolbarItem(placement: .primaryAction) {
                                    savedHintPill(hint)
                                        .transition(.scale(scale: 0.92).combined(with: .opacity))
                                }
                            }
                        }
                        .refreshable {
                            await loadSettings()
                            await dev.pingHosts(force: true)
                            await dev.loadUsageChips(force: true)
                        }
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: category.symbol)
                                .font(.body.weight(.semibold))
                                .foregroundStyle(.tint)
                                .frame(width: 28, height: 28)
                                .background(Color.accentColor.opacity(0.12), in: .rect(cornerRadius: 8))
                            VStack(alignment: .leading, spacing: 2) {
                                Text(category.title).font(.body.weight(.medium))
                                Text(category.subtitle)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                        }
                        .padding(.vertical, 3)
                    }
                }
            }
        }
        #if os(iOS)
        .listStyle(.insetGrouped)
        #endif
        .refreshable {
            await loadSettings()
            await dev.pingHosts(force: true)
        }
    }

    // MARK: - Category Routing

    private func categoryHeader(_ category: FleetTab) -> some View {
        HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                Text(category.title).font(.title2.weight(.bold))
                Text(category.subtitle).font(.callout).foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            if let hint = settingsSavedHint {
                savedHintPill(hint)
                    .transition(.scale(scale: 0.92).combined(with: .opacity))
            }
            Button {
                Task {
                    await loadSettings()
                    if category == .connection { await dev.pingHosts(force: true) }
                    if category == .usage { await dev.loadUsageChips(force: true) }
                }
            } label: {
                if loadingSettings {
                    ProgressView().controlSize(.small)
                } else {
                    Label("새로고침", systemImage: "arrow.clockwise")
                }
            }
            .buttonStyle(.glass)
            .controlSize(.small)
            .disabled(loadingSettings)
        }
        .animation(.snappy, value: settingsSavedHint)
    }

    private func savedHintPill(_ text: String) -> some View {
        HStack(spacing: 4) {
            Image(systemName: "checkmark.circle.fill")
                .font(.caption.weight(.semibold))
            Text(text)
                .font(.caption.weight(.semibold))
        }
        .foregroundStyle(.green)
        .padding(.horizontal, 9)
        .padding(.vertical, 4)
        .background(Capsule().fill(Color.green.opacity(0.14)))
        .accessibilityLabel(text)
    }

    @ViewBuilder
    private func detailContent(for category: FleetTab) -> some View {
        switch category.canonicalCategory {
        case .connection, .hosts:
            ConnectionSettingsCategoryView(
                settings: $settings,
                saving: savingSettings,
                onPatch: { patch in await patchSettings(patch) }
            )
        case .models:
            ModelsAndCLISettingsCategoryView(
                settings: $settings,
                saving: savingSettings,
                onPatch: { patch in await patchSettings(patch) }
            )
        case .usage:
            UsageSettingsCategoryView(usageSceneId: usageSceneId)
        case .general:
            GeneralAndNotificationsCategoryView(
                settings: $settings,
                notifyChat: $notifyChat,
                notifyCards: $notifyCards,
                notifySessionDone: $notifySessionDone,
                saving: savingSettings,
                onPatch: { patch in await patchSettings(patch) }
            )
        }
    }

    private func statusBanner(_ message: String, isError: Bool) -> some View {
        HStack(spacing: 8) {
            Image(systemName: isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                .foregroundStyle(isError ? .orange : .green)
            Text(message).font(.caption).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            Button { settingsError = nil } label: { Image(systemName: "xmark").font(.caption2) }
                .buttonStyle(.plain)
                .foregroundStyle(.secondary)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background((isError ? Color.orange : Color.green).opacity(0.1), in: .rect(cornerRadius: 12))
    }

    // MARK: - Settings API Sync (`GET / POST /m/v1/app/settings`)

    private func loadSettings() async {
        guard let client = store.client else { return }
        loadingSettings = true
        defer { loadingSettings = false }
        do {
            let env = try await client.get("settings", as: ViewEnvelope<AppSettingsPayload>.self)
            settings = env.data
            settingsLoaded = true
            settingsError = nil
            // Sync server notification preferences into local @AppStorage keys when present.
            notifyChat = env.data.notifications.chat
            notifyCards = env.data.notifications.cards
            notifySessionDone = env.data.notifications.sessionDone
        } catch APIError.notFound {
            // Older daemon without /m/v1/app/settings: keep local state quietly.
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
            withAnimation(.snappy) {
                settingsSavedHint = nil
            }
        }
    }
}

// MARK: - Shared Liquid Glass Settings Card

private struct SettingsGlassCard<Content: View>: View {
    var tint: Color? = nil
    let content: Content

    init(tint: Color? = nil, @ViewBuilder content: () -> Content) {
        self.tint = tint
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) { content }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(18)
            .glassCard(cornerRadius: 20, tint: tint)
    }
}

// MARK: - Category 1: 연결 & 원격 (Connection & Remote)

private struct ConnectionSettingsCategoryView: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.openMacPairingSheet) private var openMacPairingSheet
    #if os(macOS)
    @Environment(DaemonManager.self) private var daemon: DaemonManager?
    @Environment(OnboardingCoordinator.self) private var onboarding: OnboardingCoordinator?
    #endif

    @Binding var settings: AppSettingsPayload
    var saving: Bool
    var onPatch: ([String: JSONValue]) async -> Bool

    @State private var relayDraft = ""
    @State private var tailscaleDraft = ""
    @State private var reconnecting = false
    @State private var restartingDaemon = false
    @State private var confirmUnpair = false

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            // 1) Interactive 2-Card Connection Mode Picker
            VStack(alignment: .leading, spacing: 10) {
                Text("원격 연결 방식").font(.headline)

                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .top, spacing: 12) {
                        relayModeCard(minWidth: 230)
                        tailscaleModeCard(minWidth: 230)
                    }
                    VStack(spacing: 12) {
                        relayModeCard(minWidth: nil)
                        tailscaleModeCard(minWidth: nil)
                    }
                }
            }

            // 2) Active Mode URL Configuration
            if settings.connectionMode == .relay {
                relayConfigCard
            } else {
                tailscaleConfigCard
            }

            // 3) iPhone / iPad QR Pairing Card
            qrPairingCard

            // 4) Local Daemon Status & Controls
            daemonControlCard

            // 5) Connected Hosts & Paired Devices
            hostsAndDevicesSection
        }
        .onAppear { syncDrafts() }
        .onChange(of: settings.relayUrl) { _, _ in syncDrafts() }
        .onChange(of: settings.tailscaleUrl) { _, _ in syncDrafts() }
        .task { await dev.pingHosts() }
        .confirmationDialog("서버 연결을 해제할까요?", isPresented: $confirmUnpair, titleVisibility: .visible) {
            Button("연결 해제", role: .destructive) { Task { await store.unpair() } }
            Button("취소", role: .cancel) {}
        } message: {
            Text("이 기기의 인증 정보와 캐시가 삭제돼요. 다시 쓰려면 새로 페어링해야 해요.")
        }
    }

    private func syncDrafts() {
        relayDraft = settings.relayUrl ?? ""
        tailscaleDraft = settings.tailscaleUrl ?? ""
    }

    private func relayModeCard(minWidth: CGFloat?) -> some View {
        let selected = settings.connectionMode == .relay
        let relayLive = settings.relayConnected || macRelayConnected
        return Button {
            selectMode(.relay)
        } label: {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                            .fill(selected ? Color.blue.opacity(0.18) : Color.primary.opacity(0.06))
                        Image(systemName: "cloud.fill")
                            .font(.body.weight(.semibold))
                            .foregroundStyle(selected ? Color.blue : .secondary)
                    }
                    .frame(width: 32, height: 32)
                    Spacer(minLength: 4)
                    if selected {
                        HStack(spacing: 4) {
                            Image(systemName: "checkmark.circle.fill")
                            Text("사용 중")
                        }
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Capsule().fill(Color.blue))
                    } else {
                        Label("선택", systemImage: "circle")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(Capsule().strokeBorder(Color.primary.opacity(0.16), lineWidth: 1))
                    }
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text("Cloud Relay")
                        .font(.headline)
                        .foregroundStyle(selected ? .primary : .secondary)
                    Text("QR 간편 연결 · Tailscale 없이 어디서나 iPhone에서 즉시 접속")
                        .font(.caption)
                        .foregroundStyle(selected ? .secondary : .tertiary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
                HStack(spacing: 6) {
                    Circle()
                        .fill(relayLive ? Color.green : (settings.relayConfigured ? Color.orange : Color.secondary.opacity(0.45)))
                        .frame(width: 7, height: 7)
                    Text(relayLive ? "릴레이 연결됨" : (settings.relayConfigured ? "릴레이 설정됨" : "릴레이 미설정"))
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(selected ? .secondary : .tertiary)
                }
            }
            .frame(minWidth: minWidth, maxWidth: .infinity, minHeight: 136, alignment: .topLeading)
            .padding(16)
            .contentShape(.rect(cornerRadius: 18))
        }
        .buttonStyle(.plain)
        .glassCard(cornerRadius: 18, interactive: true, tint: selected ? Color.blue.opacity(0.16) : nil)
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(selected ? Color.blue.opacity(0.65) : Color.primary.opacity(0.08), lineWidth: selected ? 1.75 : 1)
        )
        .desktopHoverLift(cornerRadius: 18)
        .opacity(selected ? 1 : 0.88)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func tailscaleModeCard(minWidth: CGFloat?) -> some View {
        let selected = settings.connectionMode == .tailscale
        let ts = settings.tailscale
        return Button {
            selectMode(.tailscale)
        } label: {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                            .fill(selected ? Color.indigo.opacity(0.18) : Color.primary.opacity(0.06))
                        Image(systemName: "network.badge.shield.half.filled")
                            .font(.body.weight(.semibold))
                            .foregroundStyle(selected ? Color.indigo : .secondary)
                    }
                    .frame(width: 32, height: 32)
                    Spacer(minLength: 4)
                    if selected {
                        HStack(spacing: 4) {
                            Image(systemName: "checkmark.circle.fill")
                            Text("사용 중")
                        }
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Capsule().fill(Color.indigo))
                    } else {
                        Label("선택", systemImage: "circle")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(Capsule().strokeBorder(Color.primary.opacity(0.16), lineWidth: 1))
                    }
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text("Tailscale (직접 연결)")
                        .font(.headline)
                        .foregroundStyle(selected ? .primary : .secondary)
                    Text("같은 Tailnet 내 초저지연 직접 연결 · 릴레이 서버를 거치지 않아요")
                        .font(.caption)
                        .foregroundStyle(selected ? .secondary : .tertiary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
                HStack(spacing: 6) {
                    Circle()
                        .fill(ts.running ? Color.green : (ts.installed ? Color.orange : Color.secondary.opacity(0.45)))
                        .frame(width: 7, height: 7)
                    Text(ts.running ? (ts.dnsName ?? ts.ip ?? "실행 중") : (ts.installed ? "설치됨 · 꺼짐" : "미설치"))
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(selected ? .secondary : .tertiary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
            .frame(minWidth: minWidth, maxWidth: .infinity, minHeight: 136, alignment: .topLeading)
            .padding(16)
            .contentShape(.rect(cornerRadius: 18))
        }
        .buttonStyle(.plain)
        .glassCard(cornerRadius: 18, interactive: true, tint: selected ? Color.indigo.opacity(0.16) : nil)
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(selected ? Color.indigo.opacity(0.65) : Color.primary.opacity(0.08), lineWidth: selected ? 1.75 : 1)
        )
        .desktopHoverLift(cornerRadius: 18)
        .opacity(selected ? 1 : 0.88)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private var macRelayConnected: Bool {
        #if os(macOS)
        return daemon?.relayConnected == true
        #else
        return false
        #endif
    }

    private func selectMode(_ mode: RemoteConnectionMode) {
        Haptics.tap()
        settings.connectionMode = mode
        #if os(macOS)
        daemon?.pairingMode = mode
        #endif
        Task {
            _ = await onPatch(["connectionMode": .string(mode.rawValue)])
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
        return SettingsGlassCard {
            HStack(spacing: 8) {
                Label("Cloud Relay 설정", systemImage: "cloud").font(.subheadline.weight(.semibold))
                Spacer()
                Pill(
                    text: (settings.relayConnected || macRelayConnected) ? "연결됨" : (settings.relayConfigured ? "대기 중" : "로컬 전용"),
                    symbol: (settings.relayConnected || macRelayConnected) ? "checkmark.circle.fill" : "cloud",
                    tint: (settings.relayConnected || macRelayConnected) ? .green : .secondary
                )
            }

            HStack(spacing: 8) {
                TextField("https://relay.example.com", text: $relayDraft)
                    .textFieldStyle(.roundedBorder)
                    .font(.callout.monospaced())
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    .keyboardType(.URL)
                    #endif
                    .onSubmit {
                        if dirty && valid && !saving { saveRelayDraft() }
                    }
                if !relayDraft.isEmpty {
                    Button {
                        relayDraft = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(.secondary)
                            .frame(width: 22, height: 22)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .help("입력 지우기")
                    .accessibilityLabel("릴레이 주소 지우기")
                }
                Button("저장") { saveRelayDraft() }
                    .buttonStyle(.glassProminent)
                    .controlSize(.small)
                    .disabled(saving || !dirty || !valid)
            }

            if !valid {
                Label("http:// 또는 https:// 로 시작하는 올바른 주소를 입력해 주세요.", systemImage: "exclamationmark.circle")
                    .font(.caption)
                    .foregroundStyle(.red)
            }

            if let pub = settings.relayPublicUrl, !pub.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "globe").foregroundStyle(.secondary).font(.caption)
                    Text(pub)
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .textSelection(.enabled)
                    Spacer(minLength: 4)
                    Button {
                        Clipboard.copy(pub)
                        Haptics.success()
                    } label: { Image(systemName: "doc.on.doc").font(.caption) }
                        .buttonStyle(.plain)
                        .foregroundStyle(.secondary)
                        .help("릴레이 공개 주소 복사")
                }
            }
        }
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

    // MARK: Tailscale Config Card

    private var tailscaleConfigCard: some View {
        let ts = settings.tailscale
        let trimmed = tailscaleDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        let saved = (settings.tailscaleUrl ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let dirty = trimmed != saved
        let valid = isValidOptionalURL(trimmed)
        return SettingsGlassCard {
            HStack(spacing: 8) {
                Label("Tailscale 직접 연결", systemImage: "network.badge.shield.half.filled")
                    .font(.subheadline.weight(.semibold))
                Spacer()
                Pill(
                    text: ts.running ? "실행 중" : (ts.installed ? "꺼짐" : "미설치"),
                    symbol: ts.running ? "checkmark.circle.fill" : "exclamationmark.triangle",
                    tint: ts.running ? .green : .orange
                )
            }

            VStack(alignment: .leading, spacing: 6) {
                infoRow("설치 상태", ts.installed ? "설치됨" : "미설치")
                if let dns = ts.dnsName, !dns.isEmpty {
                    infoRow("MagicDNS", dns, copyable: true)
                }
                if let ip = ts.ip, !ip.isEmpty {
                    infoRow("Tailscale IP", ip, copyable: true)
                }
                if let https = ts.suggestedHttpsUrl, !https.isEmpty {
                    infoRow("권장 HTTPS", https, copyable: true)
                }
                if let http = ts.suggestedHttpUrl, !http.isEmpty {
                    infoRow("직접 HTTP", http, copyable: true)
                }
            }

            if let note = ts.note, !note.isEmpty {
                Text(note)
                    .font(.caption2.monospaced())
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.primary.opacity(0.05), in: .rect(cornerRadius: 8))
            }

            Divider().opacity(0.5)

            Text("커스텀 Tailscale URL (선택 사항)")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)

            HStack(spacing: 8) {
                TextField("https://my-mac.tail1234.ts.net 또는 http://100.x.y.z:47620", text: $tailscaleDraft)
                    .textFieldStyle(.roundedBorder)
                    .font(.callout.monospaced())
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    .keyboardType(.URL)
                    #endif
                    .onSubmit {
                        if dirty && valid && !saving { saveTailscaleDraft() }
                    }
                if !tailscaleDraft.isEmpty {
                    Button {
                        tailscaleDraft = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(.secondary)
                            .frame(width: 22, height: 22)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .help("입력 지우기")
                    .accessibilityLabel("Tailscale 주소 지우기")
                }
                Button("저장") { saveTailscaleDraft() }
                    .buttonStyle(.glassProminent)
                    .controlSize(.small)
                    .disabled(saving || !dirty || !valid)
            }

            if !valid {
                Label("http:// 또는 https:// 로 시작하는 올바른 주소를 입력해 주세요.", systemImage: "exclamationmark.circle")
                    .font(.caption)
                    .foregroundStyle(.red)
            }
        }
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

    // MARK: QR Pairing Card

    private var qrPairingCard: some View {
        let mode = settings.connectionMode
        let qrActionButton = Button {
            #if os(macOS)
            daemon?.pairingMode = mode
            if let onboarding {
                onboarding.requestPair(mode: mode)
            } else if let open = openMacPairingSheet {
                open()
            } else {
                router.showPairing = true
            }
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

        return SettingsGlassCard(tint: mode == .tailscale ? Color.indigo.opacity(0.06) : Color.blue.opacity(0.06)) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) {
                    qrPairingHeader(mode: mode)
                    Spacer(minLength: 8)
                    qrActionButton.fixedSize()
                }
                VStack(alignment: .leading, spacing: 12) {
                    qrPairingHeader(mode: mode)
                    qrActionButton
                }
            }
        }
    }

    private func qrPairingHeader(mode: RemoteConnectionMode) -> some View {
        HStack(spacing: 12) {
            Image(systemName: "qrcode")
                .font(.title2)
                .foregroundStyle(.tint)
                .frame(width: 38, height: 38)
                .background(Color.accentColor.opacity(0.12), in: .rect(cornerRadius: 10))
            VStack(alignment: .leading, spacing: 2) {
                Text("iPhone · iPad QR 페어링").font(.headline)
                Text("현재 선택된 **\(mode.shortTitle)** 방식으로 페어링 QR을 만들거나 다른 서버에 연결해요.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    // MARK: Local Daemon Status & Controls

    private var daemonControlCard: some View {
        SettingsGlassCard {
            HStack(spacing: 8) {
                ConnectionBadge(size: 10)
                Text("로컬 데몬 · 연결 상태").font(.headline)
                Spacer()
                Pill(
                    text: store.connection.label,
                    tint: store.connection.isLive ? .green : .orange
                )
            }

            Divider().opacity(0.5)

            if let config = store.config {
                infoRow("서버 주소", config.baseURL.absoluteString, copyable: true)
                infoRow("이 기기", config.deviceName)
            } else {
                Text("아직 서버에 연결되지 않았어요.").font(.subheadline).foregroundStyle(.secondary)
            }
            if let localURL = settings.localUrl, !localURL.isEmpty {
                infoRow("로컬 주소", localURL, copyable: true)
            }
            if let v = store.status?.serverInfo?.version, !v.isEmpty {
                infoRow("데몬 버전", "v\(v)")
            }
            #if os(macOS)
            if let daemon {
                infoRow("로컬 데몬", "\(daemon.state.label) (127.0.0.1:\(daemon.port))")
            }
            #endif

            GlassEffectContainer(spacing: 8) {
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
                    if let daemon, daemon.isManagedByApp {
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
                    }
                    #endif

                    Button(role: .destructive) { confirmUnpair = true } label: {
                        Label("서버 재설정", systemImage: "xmark.circle")
                    }
                    .buttonStyle(.glass)
                    .tint(.red)
                    .disabled(store.config == nil)
                }
                .controlSize(.regular)
            }
            .padding(.top, 2)
        }
    }

    // MARK: Hosts & Paired Devices

    private var hostsAndDevicesSection: some View {
        let stats = dev.fleetStats()
        return VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("호스트 & 페어링된 기기").font(.headline)
                if stats.totalHosts > 0 {
                    Pill(
                        text: "\(stats.onlineHosts)/\(stats.totalHosts) 온라인",
                        tint: stats.onlineHosts == stats.totalHosts ? .green : .orange
                    )
                }
                Spacer()
                Button { Task { await dev.pingHosts(force: true) } } label: {
                    if dev.pingingHosts { ProgressView().controlSize(.small) }
                    else { Label("다시 점검", systemImage: "arrow.triangle.2.circlepath") }
                }
                .buttonStyle(.glass)
                .controlSize(.small)
                .disabled(dev.pingingHosts)
            }

            if !stats.hostStats.isEmpty {
                ForEach(stats.hostStats) { stat in
                    SettingsHostCard(
                        stat: stat,
                        repos: dev.repos.filter { ($0.host ?? "server") == stat.host.id }
                    )
                }
            }

            PairedDevicesSection()
        }
    }

    private func infoRow(_ title: String, _ value: String, copyable: Bool = false) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text(title).font(.subheadline).foregroundStyle(.secondary)
            Spacer(minLength: 10)
            Text(value)
                .font(.subheadline.monospaced())
                .multilineTextAlignment(.trailing)
                .lineLimit(1)
                .truncationMode(.middle)
                .textSelection(.enabled)
            if copyable {
                Button { Clipboard.copy(value); Haptics.success() } label: {
                    Image(systemName: "doc.on.doc").font(.caption)
                }
                .buttonStyle(.plain)
                .foregroundStyle(.secondary)
                .accessibilityLabel("복사")
            }
        }
    }
}

// MARK: - Category 2: AI 모델 & CLI (Models & CLIs)

private struct ModelsAndCLISettingsCategoryView: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev

    @Binding var settings: AppSettingsPayload
    var saving: Bool
    var onPatch: ([String: JSONValue]) async -> Bool

    @State private var refreshingModels = false
    @State private var geminiKeyDraft = ""

    private var featuredModels: [DevModel] {
        // Pick up to 6 distinct models prioritizing different vendors for multi-model team preview.
        var out: [DevModel] = []
        var seenVendors = Set<Vendor>()
        for m in dev.models {
            if seenVendors.insert(m.vendor).inserted {
                out.append(m)
            }
        }
        for m in dev.models where !out.contains(where: { $0.id == m.id }) && out.count < 6 {
            out.append(m)
        }
        return out
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            CliUpdatesSection()

            SettingsGlassCard {
                let agyReady = settings.hasAgyImageGen
                let anyReady = agyReady || settings.hasGeminiApiKey
                HStack(spacing: 8) {
                    Image(systemName: "wand.and.stars")
                        .font(.title3)
                        .foregroundStyle(.tint)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("이미지 · 로고 자동 생성 (Nano Banana 3)").font(.headline)
                        Text(
                            agyReady
                                ? "설치된 Antigravity(`agy`) 로그인 계정으로 별도 API 키 없이 Nano Banana 3 이미지를 자동 생성해요."
                                : "이미지·로고·아이콘 생성 요청 시 Nano Banana 3(\(settings.imageModel))를 호출해 인라인 렌더링해요."
                        )
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 0)
                    Pill(
                        text: agyReady ? "agy 연동됨" : (anyReady ? "API 키 연동됨" : "설정 필요"),
                        symbol: anyReady ? "checkmark.circle.fill" : "key.fill",
                        tint: anyReady ? .green : .orange
                    )
                }

                Divider().opacity(0.5)

                DisclosureGroup(agyReady ? "선택: agy 미사용 시 Gemini API 키 폴백" : "Gemini API 키 설정 (agy 미설치 환경)") {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 8) {
                            SecureField(
                                settings.hasGeminiApiKey
                                    ? "새 Gemini API 키로 교체 (저장됨: \(settings.geminiApiKeySource == "env" ? "환경 변수" : "로컬 설정"))"
                                    : "Gemini API 키 입력 (선택)",
                                text: $geminiKeyDraft
                            )
                            .textFieldStyle(.roundedBorder)
                            .font(.callout.monospaced())

                            Button("저장") {
                                let trimmed = geminiKeyDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                                guard !trimmed.isEmpty else { return }
                                Task {
                                    if await onPatch(["geminiApiKey": .string(trimmed)]) {
                                        geminiKeyDraft = ""
                                    }
                                }
                            }
                            .buttonStyle(.glassProminent)
                            .controlSize(.small)
                            .disabled(saving || geminiKeyDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                            if settings.geminiApiKeySource == "settings" {
                                Button("삭제", role: .destructive) {
                                    Task { _ = await onPatch(["geminiApiKey": .null]) }
                                }
                                .buttonStyle(.glass)
                                .controlSize(.small)
                                .disabled(saving)
                            }
                        }
                        Text("`agy`가 로그인되어 있으면 API 키 없이 자동 동작해요. 키는 ~/.ax-devstudio/settings.json (0600)에만 보관돼요.")
                            .font(.caption2)
                            .foregroundStyle(.tertiary)
                    }
                    .padding(.top, 6)
                }
                .font(.caption.weight(.medium))
            }

            SettingsGlassCard {
                HStack(spacing: 8) {
                    Image(systemName: "point.3.connected.trianglepath.dotted")
                        .font(.title3)
                        .foregroundStyle(.tint)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("기본 멀티모델 오케스트레이션 & 교차 검수 하네스").font(.headline)
                        Text("새 개발 세션과 라떼 위임 작업의 기본 자동 협업 · 격리 정책을 설정해요.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }

                Divider().opacity(0.5)

                Toggle(isOn: Binding(
                    get: { settings.defaultAutoOrchestrate },
                    set: { newValue in
                        settings.defaultAutoOrchestrate = newValue
                        Task { _ = await onPatch(["defaultAutoOrchestrate": .bool(newValue)]) }
                    }
                )) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("자동 멀티모델 오케스트레이션 · 교차 검수").font(.subheadline.weight(.medium))
                        Text("복잡한 작업을 모델별 전문 역할로 분담하고, 완료 후 다른 모델이 자동으로 교차 리뷰해요.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                .disabled(saving)

                Divider().opacity(0.4)

                Toggle(isOn: Binding(
                    get: { settings.defaultWorktree },
                    set: { newValue in
                        settings.defaultWorktree = newValue
                        Task { _ = await onPatch(["defaultWorktree": .bool(newValue)]) }
                    }
                )) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("새 세션 기본 Git Worktree 격리").font(.subheadline.weight(.medium))
                        Text("main 브랜치를 건드리지 않고 독립 작업 트리에서 안전하게 구현해요.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                .disabled(saving)

                Divider().opacity(0.5)

                HStack {
                    Text("사용 가능한 팀 모델").font(.subheadline.weight(.semibold))
                    Text("\(dev.models.count)개").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                    Spacer()
                    Button {
                        Task { await refreshModels() }
                    } label: {
                        if refreshingModels {
                            ProgressView().controlSize(.small)
                        } else {
                            Label("모델 목록 새로고침", systemImage: "arrow.clockwise")
                        }
                    }
                    .buttonStyle(.glass)
                    .controlSize(.small)
                    .disabled(refreshingModels)
                }

                if featuredModels.isEmpty {
                    Text("설치된 AI CLI가 감지되면 추천 팀 모델 목록이 여기에 표시돼요.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                } else {
                    TodoFlow(spacing: 8, lineSpacing: 8) {
                        ForEach(featuredModels) { model in
                            HStack(spacing: 6) {
                                AgentLogo(vendor: model.vendor, size: 15)
                                Text(model.label)
                                    .font(.caption.weight(.medium))
                                    .lineLimit(1)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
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

// MARK: - Category 3: 사용량 & 한도 (Usage & Limits)

private struct UsageSettingsCategoryView: View {
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    var usageSceneId: UUID?

    private var todayReport: UsageReport? {
        dev.dailyUsageSnapshot ?? dev.usageSnapshot
    }

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { ctx in
            let bar = dev.usageStatusBar(now: ctx.date)
            VStack(alignment: .leading, spacing: 16) {
                // Today's Token & Cost Hero Summary
                SettingsGlassCard {
                    HStack {
                        Label("오늘 사용량 요약", systemImage: "chart.bar.fill").font(.headline)
                        Spacer(minLength: 8)
                        Button {
                            router.openUsage(anchor: nil, inScene: usageSceneId)
                        } label: {
                            Label("상세 보기", systemImage: "arrow.up.right.square")
                        }
                        .buttonStyle(.glassProminent)
                        .controlSize(.small)
                    }

                    HStack(spacing: 10) {
                        statTile(
                            title: "오늘 토큰",
                            value: UsageFormat.compactTokens(dev.todayTokens),
                            tint: .indigo
                        )
                        statTile(
                            title: "예상 비용",
                            value: UsageFormat.krw(todayReport?.todayWindow?.estKrw ?? todayReport?.estKrw ?? 0),
                            tint: .blue
                        )
                        if let hit = todayReport?.cacheHitRate {
                            statTile(
                                title: "캐시 적중률",
                                value: "\(Int((hit * 100).rounded()))%",
                                tint: .green
                            )
                        }
                    }
                }

                // 5h / 7d Rate Limit Windows Summary
                SettingsGlassCard {
                    HStack {
                        Label("5시간 · 7일 한도 현황", systemImage: "gauge.with.dots.needle.67percent")
                            .font(.headline)
                        Spacer()
                        Button {
                            Task { await dev.loadUsageChips(force: true) }
                        } label: {
                            if dev.refreshingUsage { ProgressView().controlSize(.small) }
                            else { Label("새로고침", systemImage: "arrow.clockwise") }
                        }
                        .buttonStyle(.glass)
                        .controlSize(.small)
                        .disabled(dev.refreshingUsage)
                    }

                    if bar.items.isEmpty {
                        Text("아직 수집된 구독 한도 정보가 없어요. Claude Code, Codex 또는 Gemini 세션을 실행하면 5시간 · 7일 한도가 자동으로 표시돼요.")
                            .font(.callout)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    } else {
                        VStack(spacing: 12) {
                            ForEach(bar.items) { item in
                                VStack(alignment: .leading, spacing: 5) {
                                    HStack(spacing: 6) {
                                        AgentLogo(vendor: item.vendor, size: 16)
                                        Text(item.shortName).font(.subheadline.weight(.semibold))
                                        Text(item.windowLabel).font(.caption).foregroundStyle(.secondary)
                                        Spacer(minLength: 6)
                                        if let reset = item.resetCompact(now: ctx.date) {
                                            Text(reset == "곧" ? "곧 리셋" : "\(reset) 후 리셋")
                                                .font(.caption.monospacedDigit())
                                                .foregroundStyle(.secondary)
                                        }
                                        Text(item.isBlocked ? "한도 도달" : "\(item.usedPercent)%")
                                            .font(.subheadline.weight(.bold).monospacedDigit())
                                            .foregroundStyle(item.level == .ok ? Color.primary : item.level.tint)
                                    }
                                    RateLimitMeterBar(percent: item.usedPercent, tint: item.level.barTint, height: 6)
                                }
                            }
                        }
                    }

                    Divider().opacity(0.5)

                    Button {
                        router.openUsage(anchor: nil, inScene: usageSceneId)
                    } label: {
                        HStack {
                            Label("상세 사용량 창 열기", systemImage: "chart.xyaxis.line")
                                .font(.callout.weight(.semibold))
                            Spacer()
                            Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .desktopHoverHighlight(cornerRadius: 10)
                }
            }
        }
    }

    private func statTile(title: String, value: String, tint: Color) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.caption).foregroundStyle(.secondary)
            Text(value)
                .font(.title3.weight(.bold).monospacedDigit())
                .foregroundStyle(tint)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(tint.opacity(0.08), in: .rect(cornerRadius: 14))
    }
}

// MARK: - Category 4: 일반 & 알림 (General & Notifications)

private struct GeneralAndNotificationsCategoryView: View {
    @Environment(AppStore.self) private var store

    @Binding var settings: AppSettingsPayload
    @Binding var notifyChat: Bool
    @Binding var notifyCards: Bool
    @Binding var notifySessionDone: Bool
    var saving: Bool
    var onPatch: ([String: JSONValue]) async -> Bool

    @State private var workspaceDraft = ""

    private static let shortcuts: [(keys: String, title: String)] = [
        ("⌘1 … ⌘4", "라떼 · 개발 · 확인 필요 · 설정 전환"),
        ("⌘K", "빠른 열기 (Quick Open)"),
        ("⌘N", "새 개발 세션 시작"),
        ("⌘F", "현재 대화 검색"),
        ("⌥⌘I", "변경(Diff) 분할 패널 토글"),
        ("⌃⌘1 … 3", "단일 · 채팅+Diff · 3분할 레이아웃"),
        ("⇧⌘P", "QR로 iPhone 연결"),
        ("⌘R", "현재 화면 새로고침"),
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            // 1) Working Notification Toggles
            SettingsGlassCard {
                Label("알림 설정", systemImage: "bell.badge").font(.headline)
                Text("앱이 백그라운드에 있을 때 로컬 알림을 받을 이벤트를 선택해요.")
                    .font(.caption)
                    .foregroundStyle(.secondary)

                Divider().opacity(0.5)

                Toggle(isOn: Binding(
                    get: { notifyChat },
                    set: { newValue in
                        notifyChat = newValue
                        Task { _ = await onPatch(["notifyChat": .bool(newValue)]) }
                    }
                )) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("라떼 채팅 응답 알림").font(.subheadline.weight(.medium))
                        Text("라떼 컨트롤 타워에 새 메시지가 도착하면 알려드려요.").font(.caption).foregroundStyle(.secondary)
                    }
                }
                .disabled(saving)

                Divider().opacity(0.4)

                Toggle(isOn: Binding(
                    get: { notifyCards },
                    set: { newValue in
                        notifyCards = newValue
                        Task { _ = await onPatch(["notifyApprovals": .bool(newValue)]) }
                    }
                )) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("권한 승인 · 결정 카드 알림").font(.subheadline.weight(.medium))
                        Text("에이전트가 실행 승인이나 의사결정을 기다릴 때 즉시 알려드려요.").font(.caption).foregroundStyle(.secondary)
                    }
                }
                .disabled(saving)

                Divider().opacity(0.4)

                Toggle(isOn: Binding(
                    get: { notifySessionDone },
                    set: { newValue in
                        notifySessionDone = newValue
                        Task { _ = await onPatch(["notifySessionDone": .bool(newValue)]) }
                    }
                )) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("개발 세션 완료 알림").font(.subheadline.weight(.medium))
                        Text("실행 중이던 코딩 에이전트 세션이 완료되거나 오류가 나면 알려드려요.").font(.caption).foregroundStyle(.secondary)
                    }
                }
                .disabled(saving)
            }

            // 2) Default Workspace Root Folder
            SettingsGlassCard {
                let trimmedWS = workspaceDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                let savedWS = (settings.workspaceRoot ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let wsDirty = trimmedWS != savedWS
                Label("기본 워크스페이스 루트 폴더", systemImage: "folder").font(.headline)
                Text("새 레포지토리 탐색과 워크스페이스 기본 경로로 사용돼요.")
                    .font(.caption)
                    .foregroundStyle(.secondary)

                HStack(spacing: 8) {
                    TextField("~/dev", text: $workspaceDraft)
                        .textFieldStyle(.roundedBorder)
                        .font(.callout.monospaced())
                        .autocorrectionDisabled()
                        #if os(iOS)
                        .textInputAutocapitalization(.never)
                        #endif
                        .onSubmit {
                            if wsDirty && !saving { saveWorkspaceDraft() }
                        }

                    #if os(macOS)
                    Button("폴더 선택…") { pickWorkspaceFolder() }
                        .buttonStyle(.glass)
                        .controlSize(.small)
                    #endif

                    Button("저장") { saveWorkspaceDraft() }
                        .buttonStyle(.glassProminent)
                        .controlSize(.small)
                        .disabled(saving || !wsDirty)
                }
            }

            // 3) Keyboard Shortcuts Cheatsheet
            SettingsGlassCard {
                Label("키보드 단축키", systemImage: "keyboard").font(.headline)
                VStack(spacing: 8) {
                    ForEach(Array(Self.shortcuts.enumerated()), id: \.offset) { idx, item in
                        if idx > 0 { Divider().opacity(0.4) }
                        HStack {
                            Text(item.title).font(.subheadline)
                            Spacer(minLength: 12)
                            Text(item.keys)
                                .font(.caption.monospaced().weight(.semibold))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(Color.primary.opacity(0.08), in: .rect(cornerRadius: 6))
                        }
                    }
                }
            }

            // 4) App Version & Build Info
            SettingsGlassCard {
                Label("앱 정보", systemImage: "info.circle").font(.headline)
                VStack(spacing: 6) {
                    versionRow("앱 버전", "\(AppIdentity.marketingVersion) (Build \(AppIdentity.build))")
                    if let commit = AppIdentity.commit {
                        versionRow("커밋", String(commit.prefix(8)))
                    }
                    if let serverVer = store.status?.serverInfo?.version, !serverVer.isEmpty {
                        versionRow("연결된 데몬", "v\(serverVer)")
                    }
                    versionRow("플랫폼", AppIdentity.platform)
                }
            }
        }
        .onAppear { workspaceDraft = settings.workspaceRoot ?? "" }
        .onChange(of: settings.workspaceRoot) { _, new in
            workspaceDraft = new ?? ""
        }
    }

    private func saveWorkspaceDraft() {
        let trimmed = workspaceDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        Task {
            _ = await onPatch(["workspaceRoot": trimmed.isEmpty ? .null : .string(trimmed)])
        }
    }

    private func versionRow(_ title: String, _ value: String) -> some View {
        HStack {
            Text(title).font(.subheadline).foregroundStyle(.secondary)
            Spacer()
            Text(value).font(.subheadline.monospaced()).textSelection(.enabled)
        }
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
            Task { _ = await onPatch(["workspaceRoot": .string(path)]) }
        }
    }
    #endif
}

// MARK: - Host Card & Paired Devices (kept clean inside Connection category)

private struct SettingsHostCard: View {
    var stat: DevFleetStats.HostStat
    var repos: [DevRepo]

    var body: some View {
        let host = stat.host
        SettingsGlassCard {
            HStack(spacing: 10) {
                Circle().fill(dotColor).frame(width: 10, height: 10)
                    .accessibilityLabel(host.online ? (host.isDegraded ? "느림" : "온라인") : "오프라인")
                VStack(alignment: .leading, spacing: 2) {
                    Text(host.label).font(.headline)
                    HStack(spacing: 6) {
                        Text(host.latencyLabel)
                        if let up = host.uptimeLabel { Text("· \(up)") }
                        if host.isDegraded { Text("· 응답이 느려요").foregroundStyle(.orange) }
                    }
                    .font(.caption).foregroundStyle(.secondary)
                }
                Spacer(minLength: 4)
            }

            if host.online {
                HStack(spacing: 6) {
                    Pill(text: "세션 \(stat.total)", symbol: "rectangle.stack", tint: .secondary)
                    if stat.working > 0 { Pill(text: "작업 중 \(stat.working)", symbol: "bolt.fill", tint: .blue) }
                    if stat.needsYou > 0 { Pill(text: "확인 필요 \(stat.needsYou)", symbol: "hand.raised.fill", tint: .orange) }
                    if stat.rateLimited > 0 { Pill(text: "한도 대기 \(stat.rateLimited)", symbol: "hourglass", tint: .purple) }
                }
            } else {
                Label(offlineDetail, systemImage: "wifi.slash").font(.caption).foregroundStyle(.secondary)
            }

            if !repos.isEmpty {
                Divider().opacity(0.5)
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(repos.prefix(5)) { repo in
                        HStack(spacing: 6) {
                            Image(systemName: "folder").foregroundStyle(.secondary).font(.caption)
                            Text(repo.name).font(.subheadline).lineLimit(1)
                            if let b = repo.branch, !b.isEmpty {
                                Text(b).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                            }
                            Spacer(minLength: 4)
                            if let d = repo.dirtyCount, d > 0 {
                                Pill(text: "변경 \(d)", tint: .orange)
                            }
                        }
                    }
                    if repos.count > 5 {
                        Text("외 \(repos.count - 5)개 저장소").font(.caption).foregroundStyle(.tertiary)
                    }
                }
            }
        }
    }

    private var dotColor: Color {
        let h = stat.host
        if !h.online { return .red }
        return h.isDegraded ? .orange : .green
    }

    private var offlineDetail: String {
        if let seen = stat.host.lastSeenAt { return "마지막 연결 \(seen.shortLabel)" }
        return "오프라인이에요"
    }
}

private struct PairedDevicesSection: View {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    @State private var devices: [DevicesView.Device]?
    @State private var failed = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("페어링된 기기").font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
            if let devices {
                if devices.isEmpty {
                    Text("페어링된 기기가 없어요.").font(.subheadline).foregroundStyle(.secondary)
                } else {
                    ForEach(devices) { d in
                        SettingsGlassCard {
                            HStack(spacing: 10) {
                                Image(systemName: symbol(d.platform))
                                    .font(.title3)
                                    .foregroundStyle(d.current == true ? Color.accentColor : .secondary)
                                    .frame(width: 28)
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Text(d.name).font(.subheadline.weight(.semibold)).lineLimit(1)
                                        if d.current == true { Pill(text: "이 기기", tint: .accentColor) }
                                    }
                                    Text(detail(d)).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                                }
                                Spacer(minLength: 0)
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

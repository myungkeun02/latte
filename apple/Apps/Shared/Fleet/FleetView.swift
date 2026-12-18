import SwiftUI
import StudioCore

/// 플릿 & 사용량: token usage and limits, connected hosts and paired devices, and the server connection.
struct FleetView: View {
    @Environment(Router.self) private var router

    var body: some View {
        let tab = Binding<FleetTab>(get: { router.fleetTab }, set: { router.fleetTab = $0 })
        VStack(spacing: 0) {
            Picker("보기", selection: tab) {
                ForEach(FleetTab.allCases) { t in
                    Label(t.shortTitle, systemImage: t.symbol).tag(t)
                }
            }
            .labelsHidden()
            .pickerStyle(.segmented)
            .frame(maxWidth: 520)
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity)

            switch router.fleetTab {
            case .usage:
                UsageScreen(isSheet: false, initialAnchor: router.usageAnchor, embedded: true)
            case .hosts:
                FleetHostsTab()
            case .connection:
                FleetConnectionTab()
            }
        }
        .navigationTitle("플릿 & 사용량")
    }
}

// MARK: - Shared card

private struct FleetCard<Content: View>: View {
    let content: Content
    init(@ViewBuilder content: () -> Content) { self.content = content() }
    var body: some View {
        VStack(alignment: .leading, spacing: 10) { content }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(14)
            .glassEffect(.regular, in: .rect(cornerRadius: 20))
    }
}

// MARK: - Hosts & devices

private struct FleetHostsTab: View {
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router

    var body: some View {
        let stats = dev.fleetStats()
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    Text("호스트").font(.headline)
                    if stats.totalHosts > 0 {
                        Pill(text: "\(stats.onlineHosts)/\(stats.totalHosts) 온라인", tint: stats.onlineHosts == stats.totalHosts ? .green : .orange)
                    }
                    Spacer()
                    Button { Task { await dev.pingHosts(force: true) } } label: {
                        if dev.pingingHosts { ProgressView().controlSize(.small) }
                        else { Label("다시 점검", systemImage: "arrow.triangle.2.circlepath") }
                    }
                    .buttonStyle(.glass).controlSize(.small)
                    .disabled(dev.pingingHosts)
                }

                if stats.hostStats.isEmpty {
                    EmptyState(title: "연결된 호스트가 없어요", symbol: "desktopcomputer", detail: "서버에 호스트가 연결되면 여기에 나타나요.")
                        .frame(maxWidth: .infinity)
                } else {
                    ForEach(stats.hostStats) { stat in
                        FleetHostCard(stat: stat, repos: repos(for: stat.host))
                    }
                }

                CliUpdatesSection()

                PairedDevicesSection()
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 20)
            .frame(maxWidth: 760)
            .frame(maxWidth: .infinity)
        }
        .refreshable { await dev.pingHosts(force: true) }
        .task { await dev.pingHosts() }
        .onChange(of: router.refreshTrigger) { _, _ in Task { await dev.pingHosts(force: true) } }
    }

    private func repos(for host: DevHost) -> [DevRepo] {
        dev.repos.filter { ($0.host ?? "server") == host.id }
    }
}

private struct FleetHostCard: View {
    var stat: DevFleetStats.HostStat
    var repos: [DevRepo]

    var body: some View {
        let host = stat.host
        FleetCard {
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
                Divider()
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(repos.prefix(6)) { repo in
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
                    if repos.count > 6 {
                        Text("외 \(repos.count - 6)개 저장소").font(.caption).foregroundStyle(.tertiary)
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

/// Read-only list of devices paired with the server; the current device is highlighted.
private struct PairedDevicesSection: View {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    @State private var devices: [DevicesView.Device]?
    @State private var failed = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("페어링된 기기").font(.headline).padding(.top, 8)
            if let devices {
                if devices.isEmpty {
                    Text("페어링된 기기가 없어요.").font(.subheadline).foregroundStyle(.secondary)
                } else {
                    ForEach(devices) { d in
                        FleetCard {
                            HStack(spacing: 10) {
                                Image(systemName: symbol(d.platform))
                                    .font(.title3)
                                    .foregroundStyle(d.current == true ? Color.accentColor : .secondary)
                                    .frame(width: 30)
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
                ProgressView().frame(maxWidth: .infinity).padding()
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

// MARK: - Connection

private struct FleetConnectionTab: View {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    @State private var confirmUnpair = false
    @State private var reconnecting = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                FleetCard {
                    HStack(spacing: 8) {
                        ConnectionBadge(size: 10)
                        Text(store.connection.label).font(.headline)
                        Spacer()
                    }
                    if let config = store.config {
                        Divider()
                        row("서버 주소", config.baseURL.absoluteString, copyable: true)
                        row("이 기기", config.deviceName)
                        row("페어링한 날", config.pairedAt.formatted(date: .abbreviated, time: .shortened))
                    } else {
                        Text("아직 서버에 연결되지 않았어요.").font(.subheadline).foregroundStyle(.secondary)
                    }
                    if let v = store.status?.serverInfo?.version, !v.isEmpty {
                        row("서버 버전", v)
                    }
                    if let local = store.status?.local ?? store.capabilities.local {
                        row("데몬", local ? "이 기기에서 실행 중 (로컬)" : "원격 서버")
                    }
                }

                GlassEffectContainer(spacing: 10) {
                    VStack(spacing: 10) {
                        Button {
                            Task {
                                reconnecting = true
                                await store.resume()
                                reconnecting = false
                            }
                        } label: {
                            HStack {
                                if reconnecting { ProgressView().controlSize(.small) }
                                Label("다시 연결", systemImage: "arrow.clockwise")
                            }
                            .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.glassProminent)
                        .disabled(reconnecting || store.config == nil)

                        Button { router.showPairing = true } label: {
                            Label("다른 서버와 다시 페어링", systemImage: "qrcode.viewfinder").frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.glass)

                        Button(role: .destructive) { confirmUnpair = true } label: {
                            Label("연결 해제", systemImage: "xmark.circle").frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.glass)
                        .tint(.red)
                        .disabled(store.config == nil)
                    }
                    .controlSize(.large)
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 20)
            .frame(maxWidth: 560)
            .frame(maxWidth: .infinity)
        }
        .confirmationDialog("서버 연결을 해제할까요?", isPresented: $confirmUnpair, titleVisibility: .visible) {
            Button("연결 해제", role: .destructive) { Task { await store.unpair() } }
            Button("취소", role: .cancel) {}
        } message: {
            Text("이 기기의 인증 정보와 캐시가 삭제돼요. 다시 쓰려면 새로 페어링해야 해요.")
        }
    }

    private func row(_ title: String, _ value: String, copyable: Bool = false) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title).font(.subheadline).foregroundStyle(.secondary)
            Spacer(minLength: 12)
            Text(value).font(.subheadline).multilineTextAlignment(.trailing).textSelection(.enabled)
            if copyable {
                Button { Clipboard.copy(value); Haptics.success() } label: { Image(systemName: "doc.on.doc") }
                    .buttonStyle(.plain).foregroundStyle(.secondary)
                    .accessibilityLabel("복사")
            }
        }
    }
}

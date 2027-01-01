import SwiftUI
import StudioCore

extension RateLimitBarItem.Level {
    var tint: Color {
        switch self {
        case .ok: .secondary
        case .warning: .orange
        case .critical: .red
        }
    }
    var barTint: Color {
        switch self {
        case .ok: .indigo
        case .warning: .orange
        case .critical: .red
        }
    }
}

extension DevHost {
    var statusTint: Color {
        switch statusLevel {
        case .healthy: .green
        case .offline: .gray
        case .warning: .orange
        case .critical: .red
        }
    }
    var loadTint: Color {
        switch loadPressure {
        case .high?: .red
        case .busy?: .orange
        default: .secondary
        }
    }
    /// " · 부하 2.2/11 · 여유 5.6GB" after a host's name in a menu; empty without telemetry.
    var telemetryMenuSuffix: String { telemetryLabel.map { " · \($0)" } ?? "" }
}

/// "부하 2.2/11 · 여유 5.6GB", each part tinted only while it is under pressure. Draws nothing without telemetry.
struct HostTelemetryText: View {
    var host: DevHost
    /// Only the parts under pressure (tight rows).
    var alertsOnly = false

    var body: some View {
        let load = !alertsOnly || host.loadPressure == .high ? host.loadLabel : nil
        let memory = !alertsOnly || host.isLowMemory ? host.freeMemLabel : nil
        if load != nil || memory != nil {
            HStack(spacing: 3) {
                if let load { Text(load).foregroundStyle(host.loadTint) }
                if load != nil, memory != nil { Text("·").foregroundStyle(.tertiary) }
                if let memory { Text(memory).foregroundStyle(host.isLowMemory ? Color.red : .secondary) }
            }
            .font(.caption2.monospacedDigit())
            .lineLimit(1)
            .minimumScaleFactor(0.8)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(host.telemetryDetail ?? "")
        }
    }
}

/// Thin compatibility alias over `StudioMeter` so every rate-limit bar shares one implementation.
struct RateLimitMeterBar: View {
    var percent: Int
    var tint: Color
    var height: CGFloat = 5

    var body: some View {
        StudioMeter(percent: percent, tint: tint, height: height)
    }
}

/// Ultra-slim 24pt bottom status bar for Mac and iPad windows (the single usage/status chrome on desktop).
/// Left: connection dot + host health + active work / attention count.
/// Right: tightest provider quota chips (opens `UsageRosterPopoverView`) + anomaly / today tokens.
struct MacWindowStatusBar: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.usageSceneId) private var usageSceneId
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        TimelineView(UsageTickSchedule(active: scenePhase == .active)) { ctx in
            let latestReport = dev.dailyUsageSnapshot ?? dev.usageSnapshot
            let todayTokens = dev.todayTokens
            let anomalyCount = latestReport?.anomalies.count ?? 0
            let onlineHosts = dev.hosts.filter(\.online).count
            let totalHosts = dev.hosts.count
            let degraded = dev.hosts.contains(where: \.isDegraded)
            let stats = dev.fleetStats(now: ctx.date)
            let activeWorkCount = stats.working + stats.waitingOnWork
            let needsCount = dev.attentionCount + store.approvalCount
            let dotTint: Color = {
                if !store.connection.isLive { return .orange }
                if totalHosts > 0 && (onlineHosts < totalHosts || degraded) { return .orange }
                return .green
            }()

            VStack(spacing: 0) {
                Divider().opacity(0.6)
                HStack(spacing: 8) {
                    // Left: connection + host status + active / attention counts
                    HStack(spacing: 8) {
                        Button { router.openFleet(.connection) } label: {
                            HStack(spacing: 5) {
                                Circle().fill(dotTint).frame(width: 6, height: 6)
                                if !store.connection.isLive {
                                    Text(store.connection.label)
                                        .foregroundStyle(.orange)
                                } else if totalHosts > 0 {
                                    Text("맥 \(onlineHosts)/\(totalHosts)")
                                        .foregroundStyle(.secondary)
                                    let worstRemote = dev.hosts
                                        .filter { $0.id != "server" && $0.online && $0.latencyMs != nil }
                                        .max { ($0.isDegraded ? 1 : 0, $0.latencyMs ?? 0) < ($1.isDegraded ? 1 : 0, $1.latencyMs ?? 0) }
                                    if let remote = worstRemote, remote.latencyMs != nil {
                                        Text(remote.latencyLabel)
                                            .foregroundStyle(remote.isDegraded ? AnyShapeStyle(Color.orange) : AnyShapeStyle(.tertiary))
                                    }
                                } else {
                                    Text("연결됨").foregroundStyle(.secondary)
                                }
                            }
                            .font(.caption2.weight(.medium)).monospacedDigit().lineLimit(1)
                            .padding(.horizontal, 4).padding(.vertical, 2)
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .desktopHoverHighlight(cornerRadius: 5)
                        .help("연결 상태 · \(store.connection.label)")

                        if activeWorkCount > 0 {
                            Button { router.openDevList() } label: {
                                HStack(spacing: 3) {
                                    Image(systemName: "bolt.fill").foregroundStyle(.green)
                                    Text("작업 \(activeWorkCount)")
                                }
                                .font(.caption2.weight(.semibold)).monospacedDigit().lineLimit(1)
                                .padding(.horizontal, 4).padding(.vertical, 2)
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .desktopHoverHighlight(cornerRadius: 5)
                        }

                        if needsCount > 0 {
                            Button { router.openInbox() } label: {
                                HStack(spacing: 3) {
                                    Image(systemName: "hand.raised.fill")
                                    Text("확인 \(needsCount)")
                                }
                                .font(.caption2.weight(.semibold)).monospacedDigit().foregroundStyle(.orange).lineLimit(1)
                                .padding(.horizontal, 4).padding(.vertical, 2)
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .desktopHoverHighlight(cornerRadius: 5)
                        }
                    }
                    .fixedSize(horizontal: true, vertical: false)

                    // Right: provider quota chips (opens UsageRosterPopoverView) + alerts + today tokens
                    HStack(spacing: 6) {
                        UsageChipsBar(style: .statusBar)
                            .frame(minWidth: 72, maxWidth: .infinity)
                        if anomalyCount > 0 {
                            Button { router.openUsage(inScene: usageSceneId) } label: {
                                HStack(spacing: 3) {
                                    Image(systemName: "exclamationmark.triangle.fill")
                                    Text("경고 \(anomalyCount)")
                                }
                                .font(.caption2.weight(.semibold)).foregroundStyle(.red).lineLimit(1)
                                .padding(.horizontal, 4).padding(.vertical, 2)
                                .fixedSize(horizontal: true, vertical: false)
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .desktopHoverHighlight(cornerRadius: 5)
                            .help("사용량 경고 자세히 보기")
                        }
                        if todayTokens > 0 {
                            Button { router.openUsage(inScene: usageSceneId) } label: {
                                Text("오늘 \(UsageFormat.compactTokens(todayTokens))")
                                    .font(.caption2.weight(.medium)).monospacedDigit().foregroundStyle(.secondary).lineLimit(1)
                                    .padding(.horizontal, 4).padding(.vertical, 2)
                                    .fixedSize(horizontal: true, vertical: false)
                                    .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .desktopHoverHighlight(cornerRadius: 5)
                            .help("토큰 사용량과 한도 대시보드 열기")
                        }
                    }
                    .frame(minWidth: 0, maxWidth: .infinity, alignment: .trailing)
                }
                .padding(.horizontal, 12)
                .frame(height: 24)
                .background(.bar)
            }
        }
    }
}

#if os(iOS)
/// Compact always-visible live rate-limit / usage strip for iPhone using shared `UsageChipsBar`.
struct iOSCompactUsageBar: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.usageSceneId) private var usageSceneId
    @State private var barWidth: CGFloat = 0

    var body: some View {
        let onlineHosts = dev.hosts.filter(\.online).count
        let totalHosts = dev.hosts.count
        let degradedHost = dev.hosts.contains(where: \.isDegraded)
        let todayTokens = dev.todayTokens
        let showTodayPill = todayTokens > 0 && barWidth >= 380
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                UsageChipsBar(style: .compactHeader, showLeadingTitle: false)
                if showTodayPill {
                    Button {
                        Haptics.tap()
                        router.openUsage(inScene: usageSceneId)
                    } label: {
                        Text("오늘 \(UsageFormat.compactTokens(todayTokens))")
                            .font(.caption2.weight(.semibold)).monospacedDigit().foregroundStyle(.indigo).lineLimit(1)
                            .padding(.horizontal, 7).padding(.vertical, 4).frame(minHeight: 28)
                            .background(Capsule().fill(Color.indigo.opacity(0.10)))
                            .fixedSize(horizontal: true, vertical: false)
                            .padding(.vertical, 6).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("오늘 사용량 \(UsageFormat.compactTokens(todayTokens)) 토큰, 자세히 보기")
                }
                if totalHosts > 0 {
                    Button {
                        Haptics.tap()
                        router.openDevList()
                    } label: {
                        HStack(spacing: 4) {
                            Circle()
                                .fill(!store.connection.isLive ? Color.secondary : ((onlineHosts < totalHosts || degradedHost) ? Color.orange : Color.green))
                                .frame(width: 6, height: 6)
                            Text("\(onlineHosts)/\(totalHosts)")
                                .font(.caption2.weight(.semibold)).monospacedDigit().foregroundStyle(.secondary).lineLimit(1)
                        }
                        .padding(.horizontal, 7).padding(.vertical, 4).frame(minHeight: 28)
                        .background(Capsule().fill(Color.primary.opacity(0.06)))
                        .fixedSize(horizontal: true, vertical: false)
                        .padding(.vertical, 6).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("연결된 맥 \(onlineHosts)/\(totalHosts)")
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 1)
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { w in
                if abs(w - barWidth) > 1 { barWidth = w }
            }
            Divider()
        }
        .background(.bar)
    }
}
#endif

/// Interactive host health & latency strip usable on iPhone, iPad, and Mac.
struct HostHealthStrip: View {
    @Environment(DevStore.self) private var dev
    @Environment(\.horizontalSizeClass) private var sizeClass
    var edge: CGFloat = 0

    /// How much CPU/RAM telemetry the chips carry; the first level that fits every host wins.
    private enum Telemetry { case full, alerts, none }

    private var shouldShow: Bool {
        guard !dev.hosts.isEmpty else { return false }
        if sizeClass != .compact { return true }
        return dev.hostFilter != nil || dev.hosts.contains { $0.statusLevel != .healthy }
    }

    var body: some View {
        if shouldShow {
            let workingByHost = Dictionary(dev.fleetStats().hostStats.map { ($0.host.id, $0.working) }, uniquingKeysWith: { a, _ in a })
            HStack(spacing: 6) {
                // Telemetry gives way before any host chip collapses.
                ViewThatFits(in: .horizontal) {
                    if dev.hosts.contains(where: { $0.telemetryLabel != nil }) {
                        hostChipsRow(maxVisible: dev.hosts.count, workingByHost: workingByHost, telemetry: .full)
                        hostChipsRow(maxVisible: dev.hosts.count, workingByHost: workingByHost, telemetry: .alerts)
                    }
                    hostChipsRow(maxVisible: dev.hosts.count, workingByHost: workingByHost)
                    hostChipsRow(maxVisible: 2, workingByHost: workingByHost)
                    hostChipsRow(maxVisible: 1, workingByHost: workingByHost)
                }
                .padding(.leading, edge)

                Spacer(minLength: 4)

                Button {
                    Haptics.tap()
                    Task { await dev.pingHosts(force: true) }
                } label: {
                    HStack(spacing: 3) {
                        if dev.pingingHosts { ProgressView().controlSize(.mini) }
                        else { Image(systemName: "waveform.path.ecg").font(.caption2) }
                        Text("점검").font(.caption2.weight(.semibold)).lineLimit(1)
                    }
                    .padding(.horizontal, 8).padding(.vertical, 4)
                    .foregroundStyle(.secondary)
                    .background(Capsule().fill(Color.primary.opacity(0.06)))
                }
                .buttonStyle(.plain)
                .disabled(dev.pingingHosts)
                .fixedSize()
                .padding(.trailing, edge)
            }
        }
    }

    private func toggleHostFilter(_ hostId: String) {
        Haptics.tap()
        let next: String? = dev.hostFilter == hostId ? nil : hostId
        dev.hostFilter = next
        Task {
            async let r: () = dev.reload()
            async let a: () = dev.loadAttention(host: next)
            async let o: () = dev.loadOpenAsks(host: next)
            _ = await (r, a, o)
        }
    }

    private func hostChipsRow(maxVisible: Int, workingByHost: [String: Int], telemetry: Telemetry = .none) -> some View {
        let ordered = DevHost.stripOrder(dev.hosts, selected: dev.hostFilter)
        let shown = Array(ordered.prefix(maxVisible))
        let hidden = max(0, ordered.count - shown.count)
        return HStack(spacing: 6) {
            ForEach(shown) { h in
                let selected = dev.hostFilter == h.id
                let working = workingByHost[h.id] ?? 0
                Button { toggleHostFilter(h.id) } label: {
                    HStack(spacing: 5) {
                        if selected {
                            // Takes the dot's place, so it has to carry the pressure tint too.
                            Image(systemName: "checkmark.circle.fill").font(.caption2)
                                .foregroundStyle(h.hasResourcePressure ? h.statusTint : .accentColor)
                        } else {
                            Circle().fill(h.statusTint).frame(width: 7, height: 7)
                        }
                        Text(h.label).font(.caption2.weight(.semibold)).lineLimit(1)
                        if !h.latencyLabel.isEmpty {
                            Text(h.latencyLabel).font(.caption2.monospacedDigit())
                                .foregroundStyle(h.isDegraded ? .orange : .secondary)
                        }
                        if telemetry != .none { HostTelemetryText(host: h, alertsOnly: telemetry == .alerts) }
                        if working > 0 {
                            Text("· 일 \(working)").font(.caption2.weight(.bold)).monospacedDigit().foregroundStyle(.green)
                        }
                    }
                    .padding(.horizontal, 8).padding(.vertical, 4)
                    .background(Capsule().fill(selected ? Color.accentColor.opacity(0.16) : Color.primary.opacity(0.06)))
                }
                .buttonStyle(.plain)
                .help("\(h.label)\(h.statusLevel == .offline ? " (연결 끊김)" : "")\(h.latencyLabel.isEmpty ? "" : " · 응답 시간 \(h.latencyLabel)")\(h.telemetryDetail.map { " · \($0)" } ?? "")\(working > 0 ? " · 작업 중인 메인 세션 \(working)개" : "")\n누르면 이 맥의 세션만 봐요\(selected ? " (다시 누르면 전체)" : "").")
                // The label replaces the chip's texts, so what it leaves out goes into the value.
                .accessibilityLabel(h.chipAccessibilityLabel)
                .accessibilityValue([
                    h.statusLevel == .offline || h.latencyLabel.isEmpty ? nil : "응답 시간 \(h.latencyLabel)",
                    working > 0 ? "작업 중인 메인 세션 \(working)개" : nil,
                ].compactMap { $0 }.joined(separator: ", "))
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
            if hidden > 0 {
                Menu {
                    ForEach(Array(ordered.dropFirst(maxVisible))) { h in
                        Button { toggleHostFilter(h.id) } label: {
                            Label("\(h.label)\(h.latencyLabel.isEmpty ? "" : " · \(h.latencyLabel)")\(h.telemetryMenuSuffix)",
                                  systemImage: dev.hostFilter == h.id ? "checkmark" : "server.rack")
                        }
                    }
                } label: {
                    Text("맥 +\(hidden)")
                        .font(.caption2.weight(.semibold)).monospacedDigit().foregroundStyle(.secondary)
                        .padding(.horizontal, 7).padding(.vertical, 4)
                        .background(Capsule().fill(Color.primary.opacity(0.06)))
                }
                .buttonStyle(.plain)
                .help("다른 맥 \(hidden)대 보기")
            }
        }
        .fixedSize(horizontal: true, vertical: false)
    }
}

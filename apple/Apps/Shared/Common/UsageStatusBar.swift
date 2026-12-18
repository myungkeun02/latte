import SwiftUI
import StudioCore

// Stream C (#9 + #6): Always-visible live rate-limit / usage status bars (Mac menu bar + window status bar,
// iOS compact header) and cross-platform host health/latency strip.
// Inspired by Orca's status-bar usage roster (stablyai/orca, MIT: docs/site/content/docs/agents/usage-tracking.mdx).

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
    var healthTint: Color {
        switch resolvedHealth {
        case "healthy": .green
        case "degraded": .orange
        default: .gray
        }
    }
}

/// Custom capsule meter that always preserves warning/critical tint even in unfocused macOS popovers & bars
/// (system linear ProgressView drops its tint to gray when its window is inactive on macOS).
struct RateLimitMeterBar: View {
    var percent: Int
    var tint: Color
    var height: CGFloat = 5

    var body: some View {
        let clamped = max(0, min(100, percent))
        GeometryReader { geo in
            let fillWidth = max(clamped > 0 ? height : 0, geo.size.width * CGFloat(clamped) / 100.0)
            ZStack(alignment: .leading) {
                Capsule().fill(Color.primary.opacity(0.12))
                Capsule().fill(tint).frame(width: min(geo.size.width, fillWidth))
            }
        }
        .frame(height: height)
    }
}

/// Always-visible bottom status bar for Mac and iPad windows: host health/latency, active agents,
/// live provider rate-limit meters (tightest first), and today's tokens. Tapping usage opens UsageScreen.
struct MacWindowStatusBar: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.usageSceneId) private var usageSceneId
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        // Keep 30s local UI ticks active on visible windows even when unfocused (e.g. second monitor).
        TimelineView(UsageTickSchedule(active: scenePhase == .active)) { ctx in
            // Keep today's tokens & anomaly count consistent with the adjacent 60s daily UsageChipsBar and menu bar.
            let latestReport = dev.dailyUsageSnapshot ?? dev.usageSnapshot
            let todayTokens = dev.todayTokens
            let anomalyCount = latestReport?.anomalies.count ?? 0
            let onlineHosts = dev.hosts.filter(\.online).count
            let totalHosts = dev.hosts.count
            let degraded = dev.hosts.contains(where: \.isDegraded)
            let worstHostTint: Color = onlineHosts < totalHosts ? .orange : (degraded ? .orange : .green)
            let stats = dev.fleetStats(now: ctx.date)
            let activeWorkCount = stats.working + stats.waitingOnWork

            VStack(spacing: 0) {
                Divider()
                HStack(spacing: 10) {
                    // Left: host health/latency + active agents (unified with DevOverview fleetStats; SplitRoot sidebar already shows connection badge)
                    HStack(spacing: 8) {
                        if totalHosts > 0 {
                            Button {
                                router.openFleet(.hosts)
                            } label: {
                                HStack(spacing: 5) {
                                    // Drive host status dot strictly from host health (sidebar shows connection state separately).
                                    Circle().fill(worstHostTint).frame(width: 7, height: 7)
                                    Text("맥 \(onlineHosts)/\(totalHosts)")
                                        .font(.caption2.weight(.semibold)).monospacedDigit().lineLimit(1)
                                    let worstRemote = dev.hosts
                                        .filter { $0.id != "server" && $0.online && $0.latencyMs != nil }
                                        .max { ($0.isDegraded ? 1 : 0, $0.latencyMs ?? 0) < ($1.isDegraded ? 1 : 0, $1.latencyMs ?? 0) }
                                    if let remote = worstRemote, remote.latencyMs != nil {
                                        Text(remote.latencyLabel)
                                            .font(.caption2.monospacedDigit()).lineLimit(1)
                                            .foregroundStyle(remote.isDegraded ? .orange : .secondary)
                                    }
                                }
                                .padding(.horizontal, 5).padding(.vertical, 2)
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .desktopHoverHighlight(cornerRadius: 6)
                            .help("설정 › 연결에서 호스트 상태 보기 (⌘4)")

                            Button {
                                Task { await dev.pingHosts(force: true) }
                            } label: {
                                Image(systemName: dev.pingingHosts ? "antenna.radiowaves.left.and.right" : "arrow.clockwise")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .frame(width: 18, height: 18)
                                    .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .desktopHoverHighlight(cornerRadius: 5)
                            .disabled(dev.pingingHosts)
                            .help("호스트 지연 시간 다시 점검")

                            if !store.connection.isLive {
                                HStack(spacing: 4) {
                                    Circle().fill(.orange).frame(width: 6, height: 6)
                                    Text(store.connection.label).font(.caption2.weight(.medium)).foregroundStyle(.orange).lineLimit(1)
                                }
                            }
                        } else if !store.connection.isLive {
                            HStack(spacing: 5) {
                                Circle().fill(.orange).frame(width: 7, height: 7)
                                Text(store.connection.label)
                                    .font(.caption2.weight(.semibold)).foregroundStyle(.secondary).lineLimit(1)
                            }
                        } else {
                            HStack(spacing: 5) {
                                Circle().fill(.green).frame(width: 7, height: 7)
                                Text("연결됨")
                                    .font(.caption2.weight(.medium)).foregroundStyle(.secondary).lineLimit(1)
                            }
                        }

                        if activeWorkCount > 0 {
                            Button {
                                router.openDevList()
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: "bolt.fill").font(.caption2).foregroundStyle(.green)
                                    Text("작업 \(activeWorkCount)").font(.caption2.weight(.semibold)).monospacedDigit().lineLimit(1)
                                }
                                .padding(.horizontal, 5).padding(.vertical, 2)
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .desktopHoverHighlight(cornerRadius: 6)
                        }
                        if dev.attentionCount > 0 {
                            Button {
                                router.openInbox()
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: "hand.raised.fill").font(.caption2).foregroundStyle(.orange)
                                    Text("확인 \(dev.attentionCount)").font(.caption2.weight(.semibold)).monospacedDigit().foregroundStyle(.orange).lineLimit(1)
                                }
                                .padding(.horizontal, 5).padding(.vertical, 2)
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .desktopHoverHighlight(cornerRadius: 6)
                        }
                    }
                    .fixedSize(horizontal: true, vertical: false)

                    // Right: shared per-provider usage chips (click → popover roster) + anomaly/today summary kept in one right cluster
                    HStack(spacing: 8) {
                        UsageChipsBar(style: .statusBar)
                            .frame(minWidth: 72, maxWidth: .infinity)
                        if anomalyCount > 0 {
                            Button { router.openUsage(inScene: usageSceneId) } label: {
                                HStack(spacing: 3) {
                                    Image(systemName: "exclamationmark.triangle.fill").font(.caption2)
                                    Text("경고 \(anomalyCount)").font(.caption2.weight(.semibold)).lineLimit(1)
                                }
                                .foregroundStyle(.red)
                                .padding(.horizontal, 5).padding(.vertical, 2)
                                .fixedSize(horizontal: true, vertical: false)
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .desktopHoverHighlight(cornerRadius: 6)
                            .help("사용량 경고 자세히 보기")
                        }
                        if todayTokens > 0 {
                            Button { router.openUsage(inScene: usageSceneId) } label: {
                                HStack(spacing: 3) {
                                    Image(systemName: "chart.bar.xaxis").font(.caption2).foregroundStyle(.indigo)
                                    Text("오늘 \(UsageFormat.compactTokens(todayTokens))")
                                        .font(.caption2.weight(.semibold)).monospacedDigit().lineLimit(1)
                                }
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 5).padding(.vertical, 2)
                                .fixedSize(horizontal: true, vertical: false)
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .desktopHoverHighlight(cornerRadius: 6)
                            .help("토큰 사용량과 한도 대시보드 열기")
                        }
                    }
                    .frame(minWidth: 0, maxWidth: .infinity, alignment: .trailing)
                }
                .padding(.horizontal, 14)
                .frame(minHeight: 30)
                .padding(.vertical, 2)
                .background(.bar)
            }
        }
    }
}

/// Live rate-limit & usage section embedded inside the macOS MenuBarExtra popover.
struct MenuBarUsageSection: View {
    @Environment(DevStore.self) private var dev
    var onOpenUsage: () -> Void

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { ctx in
            let bar = dev.usageStatusBar(now: ctx.date)
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Label("실시간 한도 · 사용량", systemImage: "gauge.with.dots.needle.67percent")
                        .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                    Spacer()
                    if dev.todayTokens > 0 {
                        Text("오늘 \(UsageFormat.compactTokens(dev.todayTokens))")
                            .font(.caption2.weight(.semibold)).monospacedDigit().foregroundStyle(.indigo)
                    }
                    Button("자세히", action: onOpenUsage).font(.caption2.weight(.semibold)).buttonStyle(.borderless)
                }
                if bar.items.isEmpty {
                    Button(action: onOpenUsage) {
                        HStack {
                            Text("사용량 대시보드에서 계정 한도를 확인해 보세요")
                                .font(.caption).foregroundStyle(.secondary)
                            Spacer()
                            Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                        }
                    }
                    .buttonStyle(.plain)
                } else {
                    ForEach(bar.items.prefix(4)) { item in
                        Button(action: onOpenUsage) {
                            VStack(alignment: .leading, spacing: 3) {
                                HStack(spacing: 6) {
                                    AgentLogo(vendor: item.vendor, size: 14)
                                    Text(item.shortName).font(.caption.weight(.semibold)).lineLimit(1)
                                    Text(item.windowLabel).font(.caption2).foregroundStyle(.tertiary)
                                    Spacer()
                                    if let reset = item.resetCompact(now: ctx.date) {
                                        Text(reset == "곧" ? "곧 리셋" : "\(reset) 후 리셋")
                                            .font(.caption2.monospacedDigit()).foregroundStyle(.secondary).lineLimit(1)
                                    }
                                    Text(item.isBlocked ? "한도 도달" : "\(item.usedPercent)%")
                                        .font(.caption.weight(.bold)).monospacedDigit()
                                        .foregroundStyle(item.level == .ok ? Color.primary : item.level.tint)
                                }
                                RateLimitMeterBar(percent: item.usedPercent, tint: item.level.barTint, height: 5)
                            }
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                    }
                }
                if !dev.hosts.isEmpty {
                    HStack(spacing: 6) {
                        ForEach(dev.hosts.prefix(3)) { h in
                            HStack(spacing: 4) {
                                Circle().fill(h.healthTint).frame(width: 6, height: 6)
                                Text(h.label).font(.caption2).lineLimit(1)
                                Text(h.latencyLabel).font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
                            }
                            .padding(.horizontal, 6).padding(.vertical, 2)
                            .background(Capsule().fill(Color.primary.opacity(0.05)))
                        }
                        Spacer(minLength: 0)
                    }
                }
            }
        }
        .task {
            await dev.loadUsageChips(force: false)
            await dev.refreshUsageIfStale(minInterval: 60)
        }
    }
}

/// One crisp line at the top of the sidebar footer: the two tightest providers (`Claude 42% · Codex 18%`) with a
/// subtle dot when a limit runs warm (≥70%) or critical (≥90% or blocked), else today's tokens. Tap opens usage.
struct SidebarMiniUsageBar: View {
    @Environment(DevStore.self) private var dev
    @Environment(\.scenePhase) private var scenePhase
    var action: () -> Void

    var body: some View {
        TimelineView(UsageTickSchedule(active: scenePhase == .active)) { ctx in
            let snapshot = dev.usageStatusBar(now: ctx.date)
            let top = Self.topProviders(snapshot.items)
            let todayTokens = dev.todayTokens
            Button(action: action) {
                HStack(spacing: 5) {
                    Image(systemName: "gauge.with.dots.needle.67percent")
                        .font(.caption2)
                        .foregroundStyle(snapshot.hasCritical ? .red : (snapshot.hasLimitWarning ? .orange : .secondary))
                    if top.isEmpty {
                        Text(todayTokens > 0 ? "오늘 \(UsageFormat.compactTokens(todayTokens))" : "사용량 · 한도")
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    } else {
                        ViewThatFits(in: .horizontal) {
                            providerRow(Array(top.prefix(2)))
                            providerRow(Array(top.prefix(1)), extraCount: max(0, top.count - 1))
                            Text(todayTokens > 0 ? "오늘 \(UsageFormat.compactTokens(todayTokens))" : "사용량 · 한도")
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: 2)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 8, weight: .semibold))
                        .foregroundStyle(.tertiary)
                }
                .font(.caption2.weight(.medium))
                .monospacedDigit()
                .lineLimit(1)
                .padding(.horizontal, 6)
                .padding(.vertical, 4)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .desktopHoverHighlight(cornerRadius: 6)
            .help("토큰 사용량과 한도 대시보드 열기")
            .accessibilityLabel(Self.accessibilityText(top: top, todayTokens: todayTokens))
            .animation(.snappy, value: top)
        }
    }

    private func providerRow(_ items: [RateLimitBarItem], extraCount: Int = 0) -> some View {
        HStack(spacing: 5) {
            ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
                if idx > 0 {
                    Text(verbatim: "·").foregroundStyle(.tertiary)
                }
                provider(item)
            }
            if extraCount > 0 {
                Text("+\(extraCount)")
                    .foregroundStyle(.tertiary)
                    .fixedSize()
            }
        }
        .fixedSize(horizontal: true, vertical: false)
    }

    private func provider(_ item: RateLimitBarItem) -> some View {
        let tint = Self.tint(item)
        return HStack(spacing: 3) {
            if let tint {
                Circle().fill(tint).frame(width: 5, height: 5)
            }
            Text(verbatim: item.vendor.label).foregroundStyle(.secondary)
            Text(verbatim: item.isBlocked ? "한도" : "\(item.usedPercent)%")
                .foregroundStyle(tint ?? .primary)
                .contentTransition(.numericText())
        }
        .fixedSize(horizontal: true, vertical: false)
    }

    /// Tightest reading per provider (items arrive tightest first; Gemini and agy share one quota), at most two.
    static func topProviders(_ items: [RateLimitBarItem]) -> [RateLimitBarItem] {
        var seen: Set<Vendor> = []
        var out: [RateLimitBarItem] = []
        for item in items {
            let key: Vendor = item.vendor == .gemini ? .agy : item.vendor
            guard seen.insert(key).inserted else { continue }
            out.append(item)
            if out.count == 2 { break }
        }
        return out
    }

    /// Red when critical (≥90% or blocked), orange when warm (≥70%), nil while comfortable.
    static func tint(_ item: RateLimitBarItem) -> Color? {
        if item.isBlocked || item.usedPercent >= 90 || item.level == .critical { return .red }
        if item.usedPercent >= 70 || item.level == .warning { return .orange }
        return nil
    }

    private static func accessibilityText(top: [RateLimitBarItem], todayTokens: Double) -> String {
        if top.isEmpty {
            return todayTokens > 0 ? "오늘 사용량 \(UsageFormat.compactTokens(todayTokens)) 토큰, 자세히 보기" : "사용량과 한도 보기"
        }
        let parts = top.map { "\($0.vendor.label) \($0.isBlocked ? "한도 도달" : "\($0.usedPercent)퍼센트")" }
        return parts.joined(separator: ", ") + ", 자세히 보기"
    }
}

#if os(iOS)
/// Compact always-visible live rate-limit / usage strip for iPhone using shared `UsageChipsBar` (tap chip → account roster sheet).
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
                            .font(.caption2.weight(.semibold))
                            .monospacedDigit()
                            .foregroundStyle(.indigo)
                            .lineLimit(1)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 4)
                            .frame(minHeight: 28)
                            .background(Capsule().fill(Color.indigo.opacity(0.10)))
                            .fixedSize(horizontal: true, vertical: false)
                            .padding(.vertical, 6)
                            .contentShape(Rectangle())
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
                                .font(.caption2.weight(.semibold))
                                .monospacedDigit()
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                        .padding(.horizontal, 7)
                        .padding(.vertical, 4)
                        .frame(minHeight: 28)
                        .background(Capsule().fill(Color.primary.opacity(0.06)))
                        .fixedSize(horizontal: true, vertical: false)
                        .padding(.vertical, 6)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("연결된 맥 \(onlineHosts)/\(totalHosts)")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 1)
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

    /// On compact iPhone widths, only show HostHealthStrip when a host is degraded/offline or a host filter is active
    /// so the first Dev session sits higher above the fold (iOSCompactUsageBar already shows n/m online status).
    private var shouldShow: Bool {
        guard !dev.hosts.isEmpty else { return false }
        if sizeClass != .compact { return true }
        return dev.hostFilter != nil || dev.hosts.contains { !$0.online || $0.isDegraded }
    }

    var body: some View {
        if shouldShow {
            let workingByHost = Dictionary(dev.fleetStats().hostStats.map { ($0.host.id, $0.working) }, uniquingKeysWith: { a, _ in a })
            HStack(spacing: 6) {
                // Fit all host chips cleanly when space allows; collapse overflow into a "+N" pill instead of clipping mid-word.
                ViewThatFits(in: .horizontal) {
                    hostChipsRow(maxVisible: dev.hosts.count, workingByHost: workingByHost)
                    hostChipsRow(maxVisible: 2, workingByHost: workingByHost)
                    hostChipsRow(maxVisible: 1, workingByHost: workingByHost)
                }
                .padding(.leading, edge)

                Spacer(minLength: 4)

                // Keep the ping button pinned on the trailing edge so it never clips off-screen on iPhone.
                Button {
                    Haptics.tap()
                    Task { await dev.pingHosts(force: true) }
                } label: {
                    HStack(spacing: 3) {
                        if dev.pingingHosts {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: "waveform.path.ecg").font(.caption2)
                        }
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

    private func hostChipsRow(maxVisible: Int, workingByHost: [String: Int]) -> some View {
        // Keep the active filter host (or any degraded/offline host) visible first with deterministic tie-breaker so chips never jitter.
        let ordered = dev.hosts.sorted { a, b in
            let aPri = (dev.hostFilter == a.id ? 2 : 0) + ((!a.online || a.isDegraded) ? 1 : 0)
            let bPri = (dev.hostFilter == b.id ? 2 : 0) + ((!b.online || b.isDegraded) ? 1 : 0)
            if aPri != bPri { return aPri > bPri }
            return a.label < b.label
        }
        let shown = Array(ordered.prefix(maxVisible))
        let hidden = max(0, ordered.count - shown.count)
        return HStack(spacing: 6) {
            ForEach(shown) { h in
                let selected = dev.hostFilter == h.id
                let working = workingByHost[h.id] ?? 0
                Button {
                    Haptics.tap()
                    let next: String? = selected ? nil : h.id
                    dev.hostFilter = next
                    Task {
                        async let r: () = dev.reload()
                        async let a: () = dev.loadAttention(host: next)
                        _ = await (r, a)
                    }
                } label: {
                    HStack(spacing: 5) {
                        if selected {
                            Image(systemName: "checkmark.circle.fill").font(.caption2).foregroundStyle(Color.accentColor)
                        } else {
                            Circle().fill(h.healthTint).frame(width: 7, height: 7)
                        }
                        Text(h.label).font(.caption2.weight(.semibold)).lineLimit(1)
                        if !h.latencyLabel.isEmpty {
                            Text(h.latencyLabel)
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(h.isDegraded ? .orange : .secondary)
                        }
                        // Unify working count with DevOverview/HostCard/MacWindowStatusBar (`fleetStats`); server activeAgents goes in `.help`.
                        if working > 0 {
                            Text("· 일 \(working)").font(.caption2.weight(.bold)).monospacedDigit().foregroundStyle(.green)
                        }
                    }
                    .padding(.horizontal, 8).padding(.vertical, 4)
                    .background(
                        Capsule().fill(selected ? Color.accentColor.opacity(0.16) : Color.primary.opacity(0.06))
                    )
                }
                .buttonStyle(.plain)
                .help("\(h.label)\(h.online ? "" : " (연결 끊김)")\(h.latencyLabel.isEmpty ? "" : " · 응답 시간 \(h.latencyLabel)")\(working > 0 ? " · 일하는 세션 \(working)개" : "")\n누르면 이 맥의 세션만 봐요\(selected ? " (다시 누르면 전체)" : "").")
            }
            if hidden > 0 {
                let overflow = ordered.dropFirst(maxVisible)
                Menu {
                    ForEach(Array(overflow)) { h in
                        Button {
                            let next: String? = dev.hostFilter == h.id ? nil : h.id
                            dev.hostFilter = next
                            Task {
                                async let r: () = dev.reload()
                                async let a: () = dev.loadAttention(host: next)
                                _ = await (r, a)
                            }
                        } label: {
                            Label("\(h.label)\(h.latencyLabel.isEmpty ? "" : " · \(h.latencyLabel)")", systemImage: dev.hostFilter == h.id ? "checkmark" : "server.rack")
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

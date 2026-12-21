import SwiftUI
import AppKit
import StudioCore

/// Menu bar popover: connection + local daemon, inline approve/deny, live sessions with inline stop, provider limits, quick actions.
struct MenuBarPanel: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(DaemonManager.self) private var daemon
    @Environment(OnboardingCoordinator.self) private var onboarding
    @Environment(\.openWindow) private var openWindow
    @Environment(\.openSettings) private var openSettings
    @State private var busyPermKey: String?
    @State private var stoppingSessionId: String?

    private var activeSessions: [DevSession] {
        let waiting = dev.sessions.filter { $0.waiting != nil }.sorted { $0.updatedAt > $1.updatedAt }
        let waitingIds = Set(waiting.map(\.id))
        let running = dev.running.filter { !waitingIds.contains($0.id) }.sorted { $0.updatedAt > $1.updatedAt }
        return Array((waiting + running).prefix(4))
    }

    private var needsYouCount: Int { dev.attentionCount + store.approvalCount }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            header
            if needsYouCount > 0 { attentionBanner }
            sessionsSection
            MenuBarLimitMeters(onOpenUsage: openUsage)
            Divider().opacity(0.6)
            footer
        }
        .padding(14)
        .frame(width: 344)
        .task {
            daemon.startMonitoring()
            await dev.loadUsageChips(force: false)
            await dev.refreshUsageIfStale(minInterval: 60)
        }
    }

    // MARK: Header

    private var header: some View {
        HStack(spacing: 10) {
            ZStack {
                RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Color.accentColor.opacity(0.14))
                Image(systemName: "terminal.fill").font(.system(size: 11, weight: .semibold)).foregroundStyle(.tint)
            }
            .frame(width: 24, height: 24)
            VStack(alignment: .leading, spacing: 2) {
                Text("Latte").font(.headline)
                HStack(spacing: 5) {
                    ConnectionBadge(size: 7)
                    Text(store.connection.label).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            Spacer(minLength: 6)
            daemonControl
        }
    }

    private var daemonControl: some View {
        HStack(spacing: 6) {
            HStack(spacing: 5) {
                Circle().fill(daemon.state.tint).frame(width: 7, height: 7)
                Text("데몬").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
            }
            .padding(.horizontal, 8).padding(.vertical, 4)
            .background(Capsule().fill(Color.primary.opacity(0.06)))
            .help("로컬 데몬 · \(daemon.state.label)\(daemon.version.map { " · v\($0)" } ?? "")")

            switch daemon.state {
            case .running:
                if daemon.isManagedByApp {
                    Button { Task { await daemon.restartDaemon() } } label: {
                        Image(systemName: "arrow.triangle.2.circlepath")
                    }
                    .help("데몬 재시작")
                }
            case .starting:
                ProgressView().controlSize(.small)
            case .stopped, .error:
                Button { Task { await startAndConnect() } } label: {
                    Image(systemName: "play.fill")
                }
                .help("데몬 시작")
            }
        }
        .buttonStyle(.glass)
        .controlSize(.small)
    }

    // MARK: Attention (with inline approve/deny for permissions #44)

    private var attentionBanner: some View {
        let items = dev.effectiveAttention.items
        let first = items.first(where: \.urgent) ?? items.first
        return VStack(alignment: .leading, spacing: 8) {
            Button {
                if let first, items.count == 1, !first.sessionId.isEmpty, !first.sessionId.hasPrefix("trigger:"), first.kind != .botTrigger {
                    openMain { router.openDev(first.sessionId) }
                } else {
                    openMain { router.openInbox() }
                }
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: "hand.raised.fill")
                        .font(.callout.weight(.semibold)).foregroundStyle(.white)
                        .frame(width: 26, height: 26)
                        .background(Circle().fill(.orange.gradient))
                    VStack(alignment: .leading, spacing: 1) {
                        Text("확인 필요 \(needsYouCount)건").font(.callout.weight(.semibold))
                        Text(first.map { "\($0.title) · \($0.detail)" } ?? "결정 카드가 기다리고 있어요")
                            .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)

            if let first, first.kind == .permission, let ref = first.refId {
                HStack(spacing: 6) {
                    Button { decidePermission(first, ref: ref, decision: "allow") } label: {
                        HStack(spacing: 4) {
                            if busyPermKey == "allow" { ProgressView().controlSize(.mini) }
                            Text("허용")
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.glassProminent).tint(.orange)

                    Button(role: .destructive) { decidePermission(first, ref: ref, decision: "deny") } label: {
                        HStack(spacing: 4) {
                            if busyPermKey == "deny" { ProgressView().controlSize(.mini) }
                            Text("거절")
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.glass)
                }
                .controlSize(.small)
                .disabled(busyPermKey != nil)
            }
        }
        .padding(10)
        .studioElevated(cornerRadius: StudioRadius.card, tint: .orange)
    }

    private func decidePermission(_ item: DevAttentionItem, ref: String, decision: String) {
        Task {
            busyPermKey = decision
            await dev.answer(item.sessionId, permission: DevPermission(id: ref, tool: "tool", title: item.detail), decision: decision)
            await dev.loadAttention(host: dev.hostFilter)
            busyPermKey = nil
        }
    }

    // MARK: Sessions (with inline stop action #44)

    private var sessionsSection: some View {
        let sessions = activeSessions
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("활성 세션").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                Spacer()
                if !dev.running.isEmpty {
                    Text("작업 중 \(dev.running.count)").font(.caption2.weight(.semibold)).foregroundStyle(.green)
                }
            }
            if sessions.isEmpty {
                StudioActionCard(padding: 10) {
                    openMain { router.openNewDevSession() }
                } content: {
                    HStack(spacing: 8) {
                        Image(systemName: "moon.zzz").foregroundStyle(.secondary)
                        Text("쉬는 중 · 새 개발 세션 시작").font(.callout).foregroundStyle(.secondary)
                        Spacer()
                        Image(systemName: "plus.circle").foregroundStyle(.secondary)
                    }
                }
            } else {
                VStack(spacing: 6) {
                    ForEach(sessions) { s in
                        HStack(spacing: 6) {
                            Button { openMain { router.openDev(s.id) } } label: { SessionRow(session: s) }
                                .buttonStyle(.plain)
                            if s.canStop {
                                Button {
                                    Task {
                                        stoppingSessionId = s.id
                                        await dev.stop(s.id)
                                        stoppingSessionId = nil
                                    }
                                } label: {
                                    if stoppingSessionId == s.id {
                                        ProgressView().controlSize(.mini)
                                    } else {
                                        Image(systemName: "stop.circle.fill")
                                            .font(.callout).foregroundStyle(.red.opacity(0.85))
                                    }
                                }
                                .buttonStyle(.plain)
                                .padding(.trailing, 8)
                                .disabled(stoppingSessionId == s.id)
                                .help("이 세션 멈추기")
                                .accessibilityLabel("\(s.title) 멈추기")
                            }
                        }
                        .studioElevated(cornerRadius: StudioRadius.card)
                        .desktopHoverLift(cornerRadius: StudioRadius.card)
                    }
                }
            }
        }
    }

    // MARK: Footer

    private var footer: some View {
        VStack(spacing: 8) {
            if isLoopbackOnly { relayHint }
            HStack(spacing: 8) {
                Button { openMain { onboarding.request(.pair) } } label: {
                    Label("iPhone QR 연결", systemImage: "qrcode").lineLimit(1).minimumScaleFactor(0.9).frame(maxWidth: .infinity)
                }
                .buttonStyle(.glass)
                Button { openMain { onboarding.request(.cli) } } label: {
                    Label("시작 화면", systemImage: "sparkles").lineLimit(1).minimumScaleFactor(0.9).frame(maxWidth: .infinity)
                }
                .buttonStyle(.glass)
            }
            HStack(spacing: 8) {
                Button { openMain {} } label: {
                    Label("Latte 열기", systemImage: "macwindow").lineLimit(1).frame(maxWidth: .infinity)
                }
                .buttonStyle(.glassProminent).keyboardShortcut("o", modifiers: .command)

                Button {
                    NSApp.activate()
                    openSettings()
                } label: { Image(systemName: "gearshape") }
                .buttonStyle(.glass).help("설정 열기 (⌘,)").accessibilityLabel("설정 열기")

                Button { NSApp.terminate(nil) } label: { Label("종료", systemImage: "power") }
                    .buttonStyle(.glass).keyboardShortcut("q", modifiers: .command)
            }
        }
        .controlSize(.regular)
        .labelStyle(.titleAndIcon)
    }

    private var isLoopbackOnly: Bool {
        daemon.state.isRunning && daemon.activePublicURL == nil && !daemon.isRelayPending
    }

    private var relayHint: some View {
        Button {
            router.fleetTab = .connection
            NSApp.activate()
            openSettings()
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "cloud")
                Text("원격 연결 설정 (Relay · Tailscale)…")
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").imageScale(.small)
            }
            .font(.caption).foregroundStyle(.secondary)
            .padding(.horizontal, 8).padding(.vertical, 5).contentShape(.rect)
        }
        .buttonStyle(.plain).desktopHoverHighlight(cornerRadius: StudioRadius.control)
    }

    private func openMain(_ then: () -> Void) {
        then()
        openWindow(id: "main")
        NSApp.activate()
    }

    private func openUsage() {
        openWindow(id: "usage")
        NSApp.activate()
    }

    private func startAndConnect() async {
        await daemon.startDaemon()
        if daemon.state.isRunning { await daemon.ensureLocalDaemonRunningAndConnect(store: store) }
    }
}

private struct SessionRow: View {
    var session: DevSession

    private var badge: (text: String, symbol: String, tint: Color) {
        if session.waiting != nil { return ("대기", "hand.raised.fill", .orange) }
        switch session.status {
        case "reviewing": return ("리뷰 중", "eye", .purple)
        case "error": return ("오류", "exclamationmark.triangle.fill", .red)
        default: return ("작업 중", "bolt.fill", .green)
        }
    }

    var body: some View {
        HStack(spacing: 9) {
            AgentLogo(vendor: session.vendor, size: 18)
            VStack(alignment: .leading, spacing: 1) {
                Text(session.title).font(.callout.weight(.medium)).lineLimit(1)
                HStack(spacing: 4) {
                    Text(session.repoName)
                    if let branch = session.branch, !branch.isEmpty {
                        Image(systemName: "arrow.triangle.branch").imageScale(.small)
                        Text(branch).truncationMode(.middle)
                    }
                }
                .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                if let w = session.waiting {
                    Text(w.shortLine).font(.caption2).foregroundStyle(.orange).lineLimit(1)
                }
            }
            Spacer(minLength: 4)
            StudioBadge(text: badge.text, symbol: badge.symbol, tint: badge.tint)
        }
        .padding(.leading, 10).padding(.trailing, 6).padding(.vertical, 8)
        .contentShape(.rect)
    }
}

private struct MenuBarLimitMeters: View {
    @Environment(DevStore.self) private var dev
    var onOpenUsage: () -> Void

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { ctx in
            let bar = dev.usageStatusBar(now: ctx.date)
            VStack(alignment: .leading, spacing: 7) {
                HStack {
                    Text("한도 · 사용량").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                    Spacer()
                    if dev.todayTokens > 0 {
                        Text("오늘 \(UsageFormat.compactTokens(dev.todayTokens))")
                            .font(.caption2.weight(.semibold)).monospacedDigit().foregroundStyle(.indigo)
                    }
                    Button("자세히", action: onOpenUsage).font(.caption2.weight(.semibold)).buttonStyle(.borderless)
                }
                if bar.items.isEmpty {
                    Text("아직 한도 정보가 없어요. 에이전트가 한 번 실행되면 채워져요.").font(.caption).foregroundStyle(.secondary)
                } else {
                    StudioActionCard(padding: 10, action: onOpenUsage) {
                        VStack(spacing: 7) {
                            ForEach(bar.items.prefix(4)) { item in
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 5) {
                                        AgentLogo(vendor: item.vendor, size: 13)
                                        Text(item.shortName).font(.caption.weight(.semibold)).lineLimit(1)
                                        Text(item.windowLabel).font(.caption2).foregroundStyle(.tertiary)
                                        Spacer(minLength: 4)
                                        if let reset = item.resetCompact(now: ctx.date) {
                                            Text(reset == "곧" ? "곧 리셋" : "\(reset) 후")
                                                .font(.caption2.monospacedDigit()).foregroundStyle(.secondary).lineLimit(1)
                                        }
                                        Text(item.isBlocked ? "한도" : "\(item.usedPercent)%")
                                            .font(.caption.weight(.bold)).monospacedDigit()
                                            .foregroundStyle(item.level == .ok ? Color.primary : item.level.tint)
                                    }
                                    StudioMeter(percent: item.usedPercent, tint: item.level.barTint, height: 4)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

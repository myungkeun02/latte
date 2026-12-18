import SwiftUI
import StudioCore

// Orca-parity Dev Studio fleet views: fleet overview strip, unified Needs-You attention queue
// (with snooze/dismiss & quick actions), coordinator → workers orchestration tree,
// usage-limit countdown & fallback banner, crash-cut resume banner, per-session usage badge,
// and orphan worktree cleanup sheet.

// MARK: - Per-session usage badge

struct DevSessionUsageBadge: View {
    @Environment(DevStore.self) private var dev
    var sessionId: String

    var body: some View {
        if let u = dev.usageForSession(sessionId), u.tokens > 0 {
            let text = u.estKrw >= 100
                ? "\(UsageFormat.compactTokens(u.tokens)) · \(UsageFormat.krw(u.estKrw))"
                : "\(UsageFormat.compactTokens(u.tokens)) tok"
            Pill(text: text, symbol: "sparkles", tint: .indigo)
        }
    }
}

// MARK: - Compact fleet status bar (iPhone & Mac list header)

struct DevFleetStrip: View {
    @Environment(DevStore.self) private var dev
    @Environment(\.horizontalSizeClass) private var sizeClass
    var edge: CGFloat = 0
    var onSelectNeedsYou: () -> Void
    var onOpenUsage: () -> Void

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { ctx in
            let stats = dev.fleetStats(now: ctx.date)
            let openAskCount = dev.effectiveOpenAsks.count
            let anomalies = dev.usageSnapshot?.anomalies ?? []
            let bp = dev.usageSnapshot?.burnRate?.backpressureLevel
            let isCompact = sizeClass == .compact
            let hasSignal = (stats.working + stats.waitingOnWork) > 0
                || openAskCount > 0
                || stats.needsYou > 0
                || stats.rateLimited > 0
                || stats.activeOrchestrations > 0
                || !anomalies.isEmpty
                || bp == "critical" || bp == "tight"
            // Status bars (iOSCompactUsageBar / MacWindowStatusBar) already display online Macs and today's tokens;
            // keep DevFleetStrip focused on active work/attention/warning signals so the list stays uncluttered.
            if !isCompact || hasSignal {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        if openAskCount > 0 {
                            Button(action: onSelectNeedsYou) {
                                fleetPill(label: "질문 \(openAskCount)", symbol: "questionmark.bubble.fill", tint: .teal)
                                    .help("답변을 기다리는 질문이 \(openAskCount)건 있어요.")
                            }
                            .buttonStyle(.plain)
                        }
                        if stats.working + stats.waitingOnWork > 0 {
                            fleetPill(label: "일하는 중 \(stats.working + stats.waitingOnWork)", symbol: "bolt.fill", tint: .green)
                                .help("지금 AI가 일하고 있는 세션 수예요 (백그라운드 작업을 기다리는 세션 포함).")
                        }
                        if stats.needsYou > 0 {
                            Button(action: onSelectNeedsYou) {
                                fleetPill(label: "확인 \(stats.needsYou)", symbol: "hand.raised.fill", tint: .orange)
                                    .help("확인이 필요한 세션이에요. 누르면 모아 봐요.")
                            }
                            .buttonStyle(.plain)
                        }
                        if stats.rateLimited > 0 {
                            fleetPill(label: "한도 대기 \(stats.rateLimited)", symbol: "hourglass.badge.exclamationmark", tint: .orange)
                                .help("AI 사용 한도에 걸려 풀리기를 기다리는 세션이에요.")
                        }
                        if stats.activeOrchestrations > 0 {
                            fleetPill(label: "작업 묶음 \(stats.activeOrchestrations)", symbol: "point.3.connected.trianglepath.dotted", tint: .purple)
                                .help("메인 세션이 일을 나눠 여러 하위 세션에 맡긴 묶음 중 지금 진행 중인 수예요.")
                        }
                        if !anomalies.isEmpty || bp == "critical" || bp == "tight" {
                            Button(action: onOpenUsage) {
                                if let first = anomalies.first {
                                    fleetPill(label: "사용량 경고 \(anomalies.count)", symbol: first.symbol, tint: first.isCritical ? .red : .orange)
                                } else {
                                    fleetPill(label: bp == "critical" ? "한도 긴급" : "한도 주의", symbol: "gauge.with.dots.needle.100percent", tint: bp == "critical" ? .red : .orange)
                                }
                            }
                            .buttonStyle(.plain)
                            .help("AI 사용량이 평소보다 많거나 한도에 가까워요. 누르면 사용량 화면을 열어요.")
                        }
                    }
                }
                .contentMargins(.horizontal, edge, for: .scrollContent)
            }
        }
    }

    private func fleetPill(label: String, symbol: String, tint: Color) -> some View {
        HStack(spacing: 4) {
            Image(systemName: symbol).font(.caption2)
            Text(label).font(.caption2.weight(.semibold)).monospacedDigit()
        }
        .padding(.horizontal, 8).padding(.vertical, 4)
        .foregroundStyle(tint)
        .background(Capsule().fill(tint.opacity(0.13)))
    }
}

// MARK: - Unified Needs-You Attention Row

struct DevAttentionRow: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.openURL) private var openURL
    var item: DevAttentionItem
    var isSnoozed = false
    @State private var busy = false

    var body: some View {
        let session = dev.session(item.sessionId)
        let isVirtualTrigger = item.kind == .botTrigger || item.sessionId.hasPrefix("trigger:")
        let rowHeader = HStack(alignment: .top, spacing: 10) {
            Image(systemName: item.kind.symbol)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(kindColor)
                .frame(width: 28, height: 28)
                .background(Circle().fill(kindColor.opacity(0.15)))
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Pill(text: item.kind.label, tint: kindColor)
                    if item.urgent {
                        Circle().fill(.red).frame(width: 6, height: 6).accessibilityLabel("긴급")
                    }
                    if let host = item.host { HostBadge(hostId: host) }
                    Spacer(minLength: 4)
                    Text(item.at.shortLabel).font(.caption2).foregroundStyle(.tertiary)
                }
                Text(item.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                Text(item.detail).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                if let until = item.snoozedUntil, isSnoozed {
                    Label("미뤄 둠 · \(until.shortLabel)까지", systemImage: "moon.zzz")
                        .font(.caption2).foregroundStyle(.tertiary)
                } else if let repo = item.repoName, !repo.isEmpty {
                    Text(repo).font(.caption2).foregroundStyle(.tertiary).lineLimit(1)
                }
            }
        }
        .contentShape(.rect)

        VStack(alignment: .leading, spacing: 8) {
            if isVirtualTrigger {
                rowHeader
            } else {
                Button { router.openDev(item.sessionId) } label: { rowHeader }
                    .buttonStyle(.plain)
            }

            // Quick actions + snooze/dismiss controls
            HStack(spacing: 6) {
                if isSnoozed {
                    Button("다시 보기", systemImage: "bell.badge") {
                        Haptics.tap()
                        Task { await dev.unsnoozeAttention(item) }
                    }
                    .buttonStyle(.glass).controlSize(.small)
                } else {
                    quickActions(session: session)
                    Spacer(minLength: 4)
                    Menu {
                        Section("나중에 다시 알림") {
                            Button("15분 뒤", systemImage: "clock") { snooze(15) }
                            Button("1시간 뒤", systemImage: "clock") { snooze(60) }
                            Button("4시간 뒤", systemImage: "clock") { snooze(240) }
                            Button("내일 (24시간)", systemImage: "sunrise") { snooze(1440) }
                        }
                        Divider()
                        Button("이 항목 숨기기", systemImage: "eye.slash") {
                            Haptics.tap()
                            Task { await dev.dismissAttention(item) }
                        }
                    } label: {
                        Image(systemName: "ellipsis.circle").font(.subheadline).foregroundStyle(.secondary)
                    }
                    .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
                    .accessibilityLabel("미루기 또는 숨기기")
                }
            }
            .padding(.leading, 38)
            .disabled(busy)
        }
        .padding(.vertical, 4)
    }

    @ViewBuilder private func quickActions(session: DevSession?) -> some View {
        switch item.kind {
        case .permission:
            if let ref = item.refId {
                Button("허용") {
                    Haptics.tap()
                    Task {
                        busy = true
                        await dev.answer(item.sessionId, permission: DevPermission(id: ref, tool: "tool", title: item.detail), decision: "allow")
                        await dev.loadAttention(host: dev.hostFilter)
                        busy = false
                    }
                }
                .buttonStyle(.glassProminent).tint(.orange).controlSize(.small)
                Button("세션 동안 허용") {
                    Haptics.tap()
                    Task {
                        busy = true
                        await dev.answer(item.sessionId, permission: DevPermission(id: ref, tool: "tool", title: item.detail), decision: "allow_session")
                        await dev.loadAttention(host: dev.hostFilter)
                        busy = false
                    }
                }
                .buttonStyle(.glass).controlSize(.small)
                .help("이 세션이 끝날 때까지 같은 도구를 다시 묻지 않아요")
                Button("거절", role: .destructive) {
                    Task {
                        busy = true
                        await dev.answer(item.sessionId, permission: DevPermission(id: ref, tool: "tool", title: item.detail), decision: "deny")
                        await dev.loadAttention(host: dev.hostFilter)
                        busy = false
                    }
                }
                .buttonStyle(.glass).controlSize(.small)
            }
        case .proposal:
            if let ref = item.refId {
                Button("만들기") {
                    Haptics.tap()
                    Task {
                        busy = true
                        await dev.answer(item.sessionId, proposalId: ref, create: true)
                        await dev.loadAttention(host: dev.hostFilter)
                        busy = false
                    }
                }
                .buttonStyle(.glassProminent).controlSize(.small)
                Button("만들지 않기") {
                    Task {
                        busy = true
                        await dev.answer(item.sessionId, proposalId: ref, create: false)
                        await dev.loadAttention(host: dev.hostFilter)
                        busy = false
                    }
                }
                .buttonStyle(.glass).controlSize(.small)
            }
        case .interrupted:
            Button("이어서 재개", systemImage: "play.fill") {
                Haptics.tap()
                Task {
                    busy = true
                    await dev.resume(item.sessionId)
                    busy = false
                }
            }
            .buttonStyle(.glassProminent).tint(.blue).controlSize(.small)
        case .usageLimit:
            if let fallback = session?.usageLimit?.fallbackModel {
                Button("대체 모델로 전환", systemImage: "arrow.triangle.swap") {
                    Haptics.tap()
                    Task {
                        busy = true
                        await dev.continueWithFallback(item.sessionId, model: fallback)
                        router.openDev(item.sessionId)
                        busy = false
                    }
                }
                .buttonStyle(.glassProminent).tint(.indigo).controlSize(.small)
            } else {
                Button("열기") { router.openDev(item.sessionId) }
                    .buttonStyle(.glass).controlSize(.small)
            }
        case .ownerAsk:
            Button { router.openDev(item.sessionId) } label: {
                HStack(spacing: 5) {
                    Image(systemName: "text.bubble.fill")
                    Text("답변하기")
                }
            }
            .buttonStyle(.glassProminent).tint(.teal).controlSize(.small)
        case .botTrigger:
            if let ref = item.refId, store.capabilities.can("bots", "answerTrigger") {
                Button("작업 시작 승인") {
                    Haptics.tap()
                    Task {
                        busy = true
                        defer { busy = false }
                        let out = await answerTriggerProposal(id: ref, decision: "approve")
                        if out.ok, let sid = out.sessionId, !sid.isEmpty { router.openDev(sid) }
                    }
                }
                .buttonStyle(.glassProminent).tint(.indigo).controlSize(.small)
                .disabled(busy)
                Button("거절", role: .destructive) {
                    Task {
                        busy = true
                        defer { busy = false }
                        _ = await answerTriggerProposal(id: ref, decision: "deny")
                    }
                }
                .buttonStyle(.glass).controlSize(.small)
                .disabled(busy)
            } else {
                Label("승인 권한이 필요해요", systemImage: "lock.fill")
                    .font(.caption2).foregroundStyle(.secondary)
            }
        case .mergeApproval, .botWork, .collabBlocked:
            if let pr = item.prUrl, let u = URL(string: pr) {
                Button("PR 보기", systemImage: "safari") { openURL(u) }
                    .buttonStyle(.glass).controlSize(.small)
            }
            Button("세션 열기") { router.openDev(item.sessionId) }
                .buttonStyle(.glassProminent).controlSize(.small)
        default:
            Button("열기") { router.openDev(item.sessionId) }
                .buttonStyle(.glass).controlSize(.small)
        }
    }

    private func snooze(_ minutes: Int) {
        Haptics.tap()
        Task { await dev.snoozeAttention(item, minutes: minutes) }
    }

    private func answerTriggerProposal(id: String, decision: String) async -> (ok: Bool, sessionId: String?) {
        guard let client = store.client else { return (false, nil) }
        do {
            let res: JSONValue = try await client.post("views/bots/answerTrigger", json: ["id": .string(id), "decision": .string(decision)])
            store.toast = decision == "approve" ? "작업을 시작했어요." : "요청을 거절했어요."
            await dev.loadAttention(host: dev.hostFilter)
            let sid = decision == "approve" ? res["proposal"]?["sessionId"]?.string : nil
            return (true, sid)
        } catch {
            store.lastError = error.localizedDescription
            return (false, nil)
        }
    }

    private var kindColor: Color {
        switch item.kind {
        case .permission: .orange
        case .ownerAsk: .teal
        case .botTrigger: .indigo
        case .mergeApproval: .purple
        case .proposal: .blue
        case .collabBlocked: .orange
        case .botWork: .indigo
        case .interrupted: .cyan
        case .error: .red
        case .usageLimit: .orange
        case .unknown: .secondary
        }
    }
}

// MARK: - Attention → 라떼 inline ask

/// "라떼에게 묻기" for the attention queue: sends pending permissions, open owner asks and failing sessions
/// as background so 라떼 can triage what to answer first — without leaving the screen.
struct DevAttentionLatteAskButton: View {
    @Environment(DevStore.self) private var dev
    var compact = false
    @State private var question: LatteQuestion?

    var body: some View {
        Button {
            Haptics.tap()
            question = LatteQuestion(
                text: "확인이 필요한 항목들을 급한 순서대로 정리하고, 각각 어떻게 답하면 좋을지 추천해 줘.",
                context: Self.latteContext(dev: dev),
                title: "확인 필요 정리"
            )
        } label: {
            if compact {
                LatteCorgiAvatar(size: 16, animated: false)
                    .accessibilityLabel("라떼에게 묻기")
            } else {
                HStack(spacing: 5) {
                    LatteCorgiAvatar(size: 15, animated: false)
                    Text("라떼에게 묻기").font(.caption.weight(.semibold))
                }
            }
        }
        .buttonStyle(.glass)
        .controlSize(.small)
        .help("권한 승인·에이전트 질문·오류 세션을 라떼가 우선순위대로 정리해 줘요")
        .latteAsk($question)
    }

    /// Pending permissions, open owner asks and failing sessions, one line each.
    @MainActor
    static func latteContext(dev: DevStore, now: Date = .now) -> String {
        let attention = dev.effectiveAttention.items
        let asks = dev.effectiveOpenAsks
        let permissions = attention.filter { $0.kind == .permission }
        let others = attention.filter { $0.kind != .permission && $0.kind != .ownerAsk }
        let failing = dev.sessions.filter { $0.phase(now: now) == .failed && !dev.org.isArchived($0.id) }

        var lines = ["화면: 확인 필요 (Attention)"]
        func sessionLabel(_ id: String, fallback: String) -> String {
            let s = dev.session(id)
            let repo = s.map { $0.repoName.isEmpty ? "" : " · \($0.repoName)" } ?? ""
            return "\(s?.title ?? fallback)\(repo)"
        }
        if !permissions.isEmpty {
            lines.append("권한 승인 대기 \(permissions.count)건:")
            for p in permissions.prefix(15) { lines.append("- [\(sessionLabel(p.sessionId, fallback: p.title))] \(p.detail)") }
        }
        if !asks.isEmpty {
            lines.append("에이전트 질문 \(asks.count)건:")
            for a in asks.prefix(15) {
                let opts = (a.options ?? []).isEmpty ? "" : " (선택지: \((a.options ?? []).joined(separator: " / ")))"
                let who = sessionLabel(a.sessionId ?? "", fallback: a.askerTitle ?? "개발 세션")
                lines.append("- [\(who)]\(a.urgent == true ? " 긴급" : "") \(a.question)\(opts)")
            }
        }
        if !others.isEmpty {
            lines.append("그 밖의 확인 \(others.count)건:")
            for i in others.prefix(15) { lines.append("- \(i.kind.label) · [\(sessionLabel(i.sessionId, fallback: i.title))] \(i.detail)") }
        }
        if !failing.isEmpty {
            lines.append("오류로 멈춘 세션 \(failing.count)개:")
            for s in failing.prefix(10) { lines.append("- \(s.title)\(s.repoName.isEmpty ? "" : " · \(s.repoName)"): \(s.displayLine)") }
        }
        if lines.count == 1 { lines.append("지금 확인이 필요한 항목은 없어요.") }
        return lines.joined(separator: "\n")
    }
}

// MARK: - Orchestration Coordinator → Workers Card & Tree

struct DevOrchestrationCard: View {
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    var coordinator: DevSession
    var summary: DevOrchestrationSummary?
    var workers: [DevSession]
    /// When shown inside the coordinator session itself, tapping the coordinator header toggles expansion instead of navigating.
    var insideCoordinator = false
    @State private var expanded = true

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Button {
                    if insideCoordinator { withAnimation(.snappy) { expanded.toggle() } }
                    else { router.devSession = coordinator.id }
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "point.3.connected.trianglepath.dotted")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(statusColor)
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                if dev.isProjectMain(coordinator) {
                                    Pill(text: "메인", symbol: "star.fill", tint: Color(red: 0.80, green: 0.54, blue: 0.0))
                                }
                                Text(summary?.objective.isEmpty == false ? summary!.objective : coordinator.title)
                                    .font(.subheadline.weight(.semibold)).lineLimit(1)
                                if let s = summary {
                                    Pill(text: s.statusLabel, tint: statusColor)
                                }
                            }
                            Text(subtitleLine).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                        }
                        Spacer(minLength: 4)
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)

                if hasExpandableContent {
                    Button { withAnimation(.snappy) { expanded.toggle() } } label: {
                        Image(systemName: expanded ? "chevron.up" : "chevron.down")
                            .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                            .frame(width: 24, height: 24)
                    }
                    .buttonStyle(.plain)
                }
            }

            if let s = summary, s.total > 0 {
                orchestrationProgressBar(s)
                HStack(spacing: 8) {
                    Text("완료 \(s.done)/\(s.total)").foregroundStyle(.green)
                    if s.active > 0 { Text("진행 \(s.active)").foregroundStyle(.blue) }
                    if s.failed > 0 { Text("실패 \(s.failed)").foregroundStyle(.red) }
                    if s.blocked > 0 { Text("차단 \(s.blocked)").foregroundStyle(.orange) }
                    Spacer()
                    Text("\(Int((s.progress * 100).rounded()))%").monospacedDigit().foregroundStyle(.secondary)
                }
                .font(.caption2.weight(.semibold))
            }

            if expanded {
                if !tasks.isEmpty {
                    let workerMap = DevOrchestrationGroup.indexWorkers(workers)
                    let keyedTasks = tasks.enumerated().map { (offset, task) in
                        (key: task.id.isEmpty ? "#\(offset)" : "\(task.id)#\(offset)", task: task)
                    }
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(keyedTasks, id: \.key) { item in
                            orchestrationTaskRow(item.task, workerMap: workerMap)
                        }
                    }
                }
                let untracked = DevOrchestrationGroup.untrackedWorkers(tasks: tasks, workers: workers)
                if !untracked.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(untracked) { w in
                            workerRow(w)
                        }
                    }
                }
            }
        }
        .padding(12)
        .card(cornerRadius: 16, tint: summary?.isRunning == true ? .purple : nil)
    }

    private var tasks: [DevOrchestrationTask] { summary?.tasks ?? [] }
    private var hasExpandableContent: Bool { !tasks.isEmpty || !workers.isEmpty }

    @ViewBuilder
    private func orchestrationTaskRow(_ task: DevOrchestrationTask, workerMap: [String: DevSession]) -> some View {
        let workerSid = task.normalizedWorkerSessionId
        let worker = workerSid.flatMap { workerMap[$0] ?? dev.session($0) }
        let displayBranch = [task.branch, worker?.branch]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first { !$0.isEmpty && $0 != "main" }
        let tint = taskStatusColor(task)
        let workerPhase = worker?.phase()
        let workerAlertBadge: (text: String, tint: Color)? = {
            guard let worker, let phase = workerPhase else { return nil }
            if phase == .needsYou || phase == .rateLimited { return (worker.phaseLabel(), phase.color) }
            if worker.resumable == true && phase != .working && phase != .waitingOnWork { return (worker.phaseLabel(), .cyan) }
            if phase == .failed && !task.isFailed { return (worker.phaseLabel(), .red) }
            return nil
        }()
        let showIdBadge = !task.id.isEmpty && !task.title.isEmpty && task.id != task.title
        let shortId = task.id.count > 12 ? String(task.id.prefix(11)) + "…" : task.id
        let hasUsageBadge = workerSid.flatMap { dev.usageForSession($0) }.map { $0.tokens > 0 } ?? false
        let hasBadgeRow = workerAlertBadge != nil || task.retryLabel != nil || hasUsageBadge
        let content = VStack(alignment: .leading, spacing: 4) {
            // Row 1: keep narrow-sidebar safe (only icon, capped id, title with layoutPriority, status, chevron)
            HStack(spacing: 6) {
                Image(systemName: task.statusIcon)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(tint)
                if showIdBadge {
                    Text(shortId)
                        .font(.caption2.monospaced().weight(.semibold))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                        .padding(.horizontal, 5).padding(.vertical, 1)
                        .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 4))
                }
                Text(task.title.isEmpty ? (task.id.isEmpty ? "작업" : task.id) : task.title)
                    .font(.caption.weight(.semibold))
                    .lineLimit(1)
                    .layoutPriority(1)
                Spacer(minLength: 4)
                HStack(spacing: 3) {
                    Circle().fill(tint).frame(width: 6, height: 6)
                    Text(task.statusLabel)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(tint)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }
                if workerSid != nil {
                    Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                }
            }

            // Row 2: badges (urgent/resumable/failed worker phase, retry count, usage) separated so row 1 never overflows
            if hasBadgeRow {
                HStack(spacing: 5) {
                    if let badge = workerAlertBadge {
                        Pill(text: badge.text, tint: badge.tint, shrinks: true)
                    }
                    if let retry = task.retryLabel {
                        Pill(text: retry, tint: task.isFailed ? .red : .orange)
                    }
                    if let sid = workerSid {
                        DevSessionUsageBadge(sessionId: sid)
                    }
                    Spacer(minLength: 0)
                }
            }

            // Row 3: dependencies & branch
            if task.depsLabel != nil || displayBranch != nil {
                HStack(spacing: 6) {
                    if let deps = task.depsLabel {
                        Label(deps, systemImage: "arrow.triangle.branch")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    if let b = displayBranch {
                        Text(b).font(.caption2.monospaced()).foregroundStyle(.tertiary).lineLimit(1).truncationMode(.middle)
                    }
                    Spacer(minLength: 0)
                }
            }

            if let err = task.error, !err.isEmpty {
                Text(err)
                    .font(.caption2)
                    .foregroundStyle(task.isBlocked ? .orange : .red)
                    .lineLimit(2)
            }
        }
        .padding(.horizontal, 8).padding(.vertical, 6)
        .background(Color.primary.opacity(0.03), in: RoundedRectangle(cornerRadius: 10))
        .contentShape(.rect)

        if let sid = workerSid {
            Button { router.devSession = sid } label: { content }
                .buttonStyle(.plain)
        } else {
            content
        }
    }

    private func workerRow(_ w: DevSession) -> some View {
        Button { router.devSession = w.id } label: {
            HStack(spacing: 8) {
                Image(systemName: "arrow.turn.down.right").font(.caption2).foregroundStyle(.tertiary)
                AgentLogo(vendor: w.vendor, size: 16)
                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 5) {
                        Text(w.title).font(.caption.weight(.semibold)).lineLimit(1)
                        if let b = w.branch, !b.isEmpty, b != "main" {
                            Text(b).font(.caption2.monospaced()).foregroundStyle(.tertiary).lineLimit(1).truncationMode(.middle)
                        }
                    }
                    Text(w.displayLine).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer(minLength: 4)
                DevSessionUsageBadge(sessionId: w.id)
                let p = w.phase()
                HStack(spacing: 3) {
                    Circle().fill(p.color).frame(width: 7, height: 7)
                    Text(w.phaseLabel()).font(.caption2.weight(.semibold)).foregroundStyle(p.color)
                }
            }
            .padding(.horizontal, 8).padding(.vertical, 6)
            .background(Color.primary.opacity(0.03), in: RoundedRectangle(cornerRadius: 10))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
    }

    private func taskStatusColor(_ task: DevOrchestrationTask) -> Color {
        switch task.status {
        case "completed": .green
        case "dispatched": .blue
        case "ready": .teal
        case "failed": .red
        case "blocked": .orange
        default: .secondary
        }
    }

    private func orchestrationProgressBar(_ s: DevOrchestrationSummary) -> some View {
        let total = max(Double(s.total), 1)
        return GeometryReader { g in
            HStack(spacing: 2) {
                if s.done > 0 {
                    Capsule().fill(Color.green.gradient).frame(width: max(4, g.size.width * Double(s.done) / total))
                }
                if s.active > 0 {
                    Capsule().fill(Color.blue.gradient).frame(width: max(4, g.size.width * Double(s.active) / total))
                }
                if s.failed > 0 {
                    Capsule().fill(Color.red.gradient).frame(width: max(4, g.size.width * Double(s.failed) / total))
                }
                if s.blocked > 0 {
                    Capsule().fill(Color.orange.gradient).frame(width: max(4, g.size.width * Double(s.blocked) / total))
                }
                Spacer(minLength: 0)
            }
            .background(Capsule().fill(Color.primary.opacity(0.08)))
        }
        .frame(height: 6)
    }

    private var subtitleLine: String {
        var parts: [String] = []
        // Avoid repeating coordinator.title when it is already shown as the card heading (no orchestration objective).
        if let obj = summary?.objective, !obj.isEmpty, obj != coordinator.title {
            parts.append(coordinator.title)
        } else if !coordinator.repoName.isEmpty {
            parts.append(coordinator.repoName)
        }
        if !workers.isEmpty { parts.append("워커 \(workers.count)개") }
        let active = workers.filter { $0.phase().isLive }.count
        if active > 0 { parts.append("\(active)개 활성") }
        return parts.joined(separator: " · ")
    }

    private var statusColor: Color {
        switch summary?.status {
        case "running": .purple
        case "completed": .green
        case "failed": .red
        case "stopped": .orange
        default: coordinator.phase().color
        }
    }
}

// MARK: - Usage-Limit Countdown & Fallback Banner (in DevSessionView)

struct DevUsageLimitBanner: View {
    @Environment(DevStore.self) private var dev
    var sessionId: String
    var limit: DevUsageLimitState
    @State private var busy = false

    var body: some View {
        TimelineView(.periodic(from: .now, by: 15)) { ctx in
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "hourglass.badge.exclamationmark")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.orange)
                        .padding(.top, 1)
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(limit.compactLabel(now: ctx.date)).font(.footnote.weight(.bold)).foregroundStyle(.orange)
                            if limit.autoContinue {
                                Pill(text: "자동 재개 \(limit.attempts)/\(limit.maxAttempts)", tint: .orange)
                            } else {
                                Pill(text: "수동 확인 필요", tint: .red)
                            }
                            Spacer(minLength: 4)
                            if let resetsAt = limit.resetsAt {
                                Text("리셋 \(resetsAt.shortLabel)").font(.caption2).foregroundStyle(.secondary)
                            }
                        }
                        if !limit.reason.isEmpty {
                            Text(limit.reason).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                        }
                        if let fr = limit.fallbackReason, !fr.isEmpty {
                            Text(fr).font(.caption2).foregroundStyle(.tertiary).lineLimit(1)
                        }
                    }
                }
                HStack(spacing: 8) {
                    if let fb = limit.fallbackModel, !fb.isEmpty {
                        Button {
                            Haptics.tap()
                            Task {
                                busy = true
                                await dev.continueWithFallback(sessionId, model: fb)
                                busy = false
                            }
                        } label: {
                            Label("\(dev.model(fb)?.chipLabel ?? plainModelName(fb))로 이어가기", systemImage: "arrow.triangle.swap")
                                .font(.caption.weight(.semibold))
                        }
                        .buttonStyle(.glassProminent).tint(.indigo).controlSize(.small)
                    }
                    Button {
                        Haptics.tap()
                        Task {
                            busy = true
                            await dev.send(sessionId, prompt: "계속 진행해 주세요.", targets: [], mode: "each", images: [])
                            busy = false
                        }
                    } label: {
                        Label("지금 다시 시도", systemImage: "arrow.clockwise")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.glass).controlSize(.small)
                    if busy { ProgressView().controlSize(.mini) }
                }
                .disabled(busy)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .glassEffect(.regular.tint(.orange.opacity(0.16)), in: .rect(cornerRadius: 18))
        }
    }
}

// MARK: - Crash-Cut Resumable Banner (in DevSessionView)

struct DevResumableBanner: View {
    @Environment(DevStore.self) private var dev
    var sessionId: String
    @State private var busy = false

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "arrow.clockwise.circle.fill").foregroundStyle(.blue).font(.title3)
            VStack(alignment: .leading, spacing: 2) {
                Text("중단된 작업을 이어서 재개할 수 있어요").font(.footnote.weight(.semibold))
                Text("서버 재시작으로 멈춘 지점부터 문맥을 유지해 이어가요.").font(.caption).foregroundStyle(.secondary).lineLimit(2)
            }
            Spacer(minLength: 4)
            Button {
                Haptics.tap()
                Task {
                    busy = true
                    await dev.resume(sessionId)
                    busy = false
                }
            } label: {
                if busy { ProgressView().controlSize(.small) }
                else { Label("이어서 재개", systemImage: "play.fill").font(.caption.weight(.semibold)) }
            }
            .buttonStyle(.glassProminent).controlSize(.small)
            .disabled(busy)
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
        .glassEffect(.regular.tint(.blue.opacity(0.14)), in: .rect(cornerRadius: 18))
    }
}

// MARK: - Orphan Worktree Cleanup Sheet (`POST views/devstudio/pruneWorktrees`)

struct WorktreePruneSheet: View {
    @Environment(DevStore.self) private var dev
    @Environment(\.dismiss) private var dismiss
    @State private var host = "server"
    @State private var repoPath = ""
    @State private var force = false
    @State private var running = false
    @State private var result: DevPruneWorktreesResult?
    @State private var error: String?

    var hostRepos: [DevRepo] {
        dev.repos.filter { ($0.host ?? "server") == host }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("세션이 지워진 뒤 남아 있는 깨끗한 `.ax-worktrees` 폴더와 브랜치 메타데이터를 안전하게 정리해요. 커밋 안 된 변경이나 푸시 안 된 커밋이 있는 워크트리는 기본적으로 건너뛰어요.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                if dev.hosts.count > 1 {
                    Picker("맥", selection: $host) {
                        ForEach(dev.hosts) { h in
                            Text(h.label + (h.online ? "" : " (오프라인)")).tag(h.id)
                        }
                    }
                    .pickerStyle(.segmented)
                    .onChange(of: host) { _, _ in
                        repoPath = hostRepos.first?.path ?? ""
                        result = nil
                    }
                }
                Section("레포 선택") {
                    if hostRepos.isEmpty {
                        Text("이 맥에서 찾은 레포가 없어요.").foregroundStyle(.secondary)
                    } else {
                        ForEach(hostRepos) { r in
                            Button { repoPath = r.path; result = nil } label: {
                                HStack {
                                    Image(systemName: repoPath == r.path ? "checkmark.circle.fill" : "folder")
                                        .foregroundStyle(repoPath == r.path ? Color.accentColor : .secondary)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(r.name).font(.subheadline.weight(.medium))
                                        Text(r.path).font(.caption2.monospaced()).foregroundStyle(.secondary).lineLimit(1).truncationMode(.head)
                                    }
                                    Spacer()
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                Section {
                    Toggle("변경/미푸시 워크트리도 강제 정리", isOn: $force)
                } footer: {
                    Text("끄고 실행하는 것을 권장해요. 강제 정리는 커밋되지 않은 임시 작업을 지울 수 있어요.")
                }
                if let res = result {
                    Section("정리 결과") {
                        LabeledContent("정리됨", value: "\(res.removed.count)개")
                        ForEach(res.removed, id: \.self) { p in
                            Label(URL(fileURLWithPath: p).lastPathComponent, systemImage: "checkmark.circle.fill")
                                .font(.caption.monospaced()).foregroundStyle(.green)
                        }
                        if !res.skipped.isEmpty {
                            LabeledContent("보호됨 (건너뜀)", value: "\(res.skipped.count)개")
                            ForEach(res.skipped) { s in
                                HStack {
                                    Text(URL(fileURLWithPath: s.path).lastPathComponent).font(.caption.monospaced())
                                    Spacer()
                                    Pill(text: s.reasonLabel, tint: .orange)
                                }
                            }
                        }
                        if res.removed.isEmpty && res.skipped.isEmpty {
                            Text("남아 있는 고아 워크트리가 없어요.").font(.footnote).foregroundStyle(.secondary)
                        }
                    }
                }
                if let error {
                    Section { Label(error, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange).font(.footnote) }
                }
            }
            .formStyle(.grouped)
            .navigationTitle("워크트리 정리")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("닫기") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await runPrune() }
                    } label: {
                        if running { ProgressView().controlSize(.small) } else { Text("정리 실행") }
                    }
                    .disabled(repoPath.isEmpty || running)
                }
            }
            .onAppear {
                if let online = dev.hosts.first(where: \.online) { host = online.id }
                if repoPath.isEmpty { repoPath = hostRepos.first?.path ?? "" }
            }
        }
        #if os(macOS)
        .frame(minWidth: 480, minHeight: 460)
        #endif
    }

    private func runPrune() async {
        running = true
        error = nil
        if let res = await dev.pruneWorktrees(host: host, repoPath: repoPath, force: force) {
            result = res
            Haptics.success()
        } else {
            error = dev.error ?? "워크트리를 정리하지 못했어요."
        }
        running = false
    }
}

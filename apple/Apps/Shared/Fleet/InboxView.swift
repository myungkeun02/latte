import SwiftUI
import StudioCore

/// 확인 필요: one inbox for everything that waits on the owner — tool permissions, agent questions,
/// Latte decision cards, merge approvals, proposals, interrupted sessions, errors and usage limits.
struct InboxView: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @State private var loaded = false
    @State private var refreshing = false

    var body: some View {
        let items = dev.effectiveAttention.items
        let asks = dev.effectiveOpenAsks
        let askIds = Set(asks.map(\.id))
        let permissions = items.filter { $0.kind == .permission }
        let others = items.filter { item in
            if item.kind == .permission { return false }
            if item.kind == .ownerAsk, let ref = item.refId, askIds.contains(ref) { return false }
            return true
        }
        let cards = store.approvals
        let total = permissions.count + asks.count + cards.count + others.count

        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                if total == 0 {
                    if loaded {
                        allClear
                    } else {
                        ProgressView("확인할 항목을 불러오는 중…")
                            .frame(maxWidth: .infinity, minHeight: 280)
                    }
                } else {
                    summary(total: total, permissions: permissions.count, asks: asks.count, cards: cards.count, others: others.count)

                    if !permissions.isEmpty {
                        sectionHeader("권한 승인", symbol: "hand.raised.fill", count: permissions.count, tint: .orange)
                        ForEach(permissions) { InboxPermissionRow(item: $0) }
                    }
                    if !asks.isEmpty {
                        sectionHeader("에이전트 질문", symbol: "questionmark.bubble.fill", count: asks.count, tint: .teal)
                        ForEach(asks) { InboxAskRow(ask: $0) }
                    }
                    if !cards.isEmpty {
                        sectionHeader("라떼 결정 카드", symbol: "sparkles", count: cards.count, tint: .indigo)
                        ForEach(cards) { card in
                            CardView(card: card, compact: true, showRoom: false)
                        }
                    }
                    if !others.isEmpty {
                        sectionHeader("그 밖에 확인할 것", symbol: "bell.badge.fill", count: others.count, tint: .indigo)
                        ForEach(others) { InboxAttentionRow(item: $0) }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .frame(maxWidth: 760)
            .frame(maxWidth: .infinity)
        }
        .navigationTitle("확인 필요")
        .toolbar {
            if total > 0 {
                ToolbarItem(placement: .primaryAction) {
                    DevAttentionLatteAskButton(compact: true)
                }
            }
            ToolbarItem(placement: .primaryAction) {
                Button { Task { await reload() } } label: {
                    if refreshing { ProgressView().controlSize(.small) }
                    else { Label("새로고침", systemImage: "arrow.clockwise") }
                }
                .disabled(refreshing)
            }
        }
        .refreshable { await reload() }
        .task { await reload() }
        .onChange(of: router.refreshTrigger) { _, _ in Task { await reload() } }
    }

    private func reload() async {
        refreshing = true
        async let a: () = dev.loadAttention(host: dev.hostFilter)
        async let o: () = dev.loadOpenAsks(host: dev.hostFilter)
        async let c: () = store.reloadApprovals()
        _ = await (a, o, c)
        refreshing = false
        loaded = true
    }

    // MARK: Pieces

    private func summary(total: Int, permissions: Int, asks: Int, cards: Int, others: Int) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("\(total)건이 답을 기다려요").font(.title2.weight(.bold))
            GlassEffectContainer(spacing: 8) {
                TodoFlow(spacing: 8, lineSpacing: 8) {
                    if permissions > 0 { chip("권한 \(permissions)", "hand.raised.fill", .orange) }
                    if asks > 0 { chip("질문 \(asks)", "questionmark.bubble.fill", .teal) }
                    if cards > 0 { chip("결정 \(cards)", "sparkles", .indigo) }
                    if others > 0 { chip("기타 \(others)", "bell.badge.fill", .indigo) }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func chip(_ text: String, _ symbol: String, _ tint: Color) -> some View {
        Label(text, systemImage: symbol)
            .font(.caption.weight(.semibold))
            .foregroundStyle(tint)
            .padding(.horizontal, 10).padding(.vertical, 6)
            .glassEffect(.regular.tint(tint.opacity(0.12)), in: .capsule)
    }

    private func sectionHeader(_ title: String, symbol: String, count: Int, tint: Color) -> some View {
        HStack(spacing: 6) {
            Image(systemName: symbol).foregroundStyle(tint)
            Text(title).font(.headline)
            Text("\(count)").font(.subheadline.monospacedDigit()).foregroundStyle(.secondary)
            Spacer(minLength: 0)
        }
        .padding(.top, 6)
    }

    private var allClear: some View {
        VStack(spacing: 16) {
            Image(systemName: "checkmark")
                .font(.system(size: 38, weight: .semibold))
                .foregroundStyle(.green)
                .frame(width: 96, height: 96)
                .glassEffect(.regular.tint(.green.opacity(0.14)), in: .circle)
            Text("모든 에이전트가 순조롭게 작업 중이에요")
                .font(.title3.weight(.semibold))
                .multilineTextAlignment(.center)
            Text("승인이나 답변이 필요하면 여기에 바로 알려 드릴게요.")
                .font(.subheadline).foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Button { router.openDevList() } label: {
                Label("개발 세션 보기", systemImage: "chevron.left.forwardslash.chevron.right")
            }
            .buttonStyle(.glass)
            .padding(.top, 4)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 72)
    }
}

// MARK: - Shared building blocks

/// Rounded Liquid Glass container used by every inbox row.
private struct InboxCard<Content: View>: View {
    var tint: Color
    let content: Content

    init(tint: Color = .secondary, @ViewBuilder content: () -> Content) {
        self.tint = tint
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) { content }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(14)
            .glassEffect(.regular.tint(tint.opacity(0.08)), in: .rect(cornerRadius: 20))
    }
}

private func inboxIsVirtual(_ sessionId: String?, kind: DevAttentionKind? = nil) -> Bool {
    guard let sessionId, !sessionId.isEmpty else { return true }
    return sessionId.hasPrefix("trigger:") || kind == .botTrigger
}

private extension DevAttentionKind {
    var inboxTint: Color {
        switch self {
        case .permission, .collabBlocked, .usageLimit: .orange
        case .ownerAsk: .teal
        case .botTrigger, .botWork: .indigo
        case .mergeApproval: .purple
        case .proposal: .blue
        case .interrupted: .cyan
        case .error: .red
        case .unknown: .secondary
        }
    }
}

private struct InboxOpenSessionButton: View {
    @Environment(Router.self) private var router
    var sessionId: String?
    var prominent = false

    var body: some View {
        if !inboxIsVirtual(sessionId), let sessionId {
            if prominent {
                Button { Haptics.tap(); router.openDev(sessionId) } label: {
                    Label("세션 열기", systemImage: "arrow.up.right.square")
                }
                .buttonStyle(.glassProminent).controlSize(.small)
            } else {
                Button { Haptics.tap(); router.openDev(sessionId) } label: {
                    Label("세션 열기", systemImage: "arrow.up.right.square")
                }
                .buttonStyle(.glass).controlSize(.small)
            }
        }
    }
}

private struct InboxItemHeader: View {
    @Environment(DevStore.self) private var dev
    var item: DevAttentionItem

    var body: some View {
        let tint = item.kind.inboxTint
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: item.kind.symbol)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(tint)
                .frame(width: 30, height: 30)
                .background(Circle().fill(tint.opacity(0.15)))
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Pill(text: item.kind.label, tint: tint)
                    if item.urgent {
                        Circle().fill(.red).frame(width: 6, height: 6).accessibilityLabel("긴급")
                    }
                    if let host = item.host, !host.isEmpty {
                        Pill(text: dev.host(host)?.label ?? host, tint: .secondary)
                    }
                    Spacer(minLength: 4)
                    Text(item.at.shortLabel).font(.caption2).foregroundStyle(.tertiary)
                }
                Text(item.title).font(.subheadline.weight(.semibold)).lineLimit(2)
                if !item.detail.isEmpty {
                    Text(item.detail).font(.caption).foregroundStyle(.secondary).lineLimit(3)
                }
                if let repo = item.repoName, !repo.isEmpty {
                    Text(repo).font(.caption2).foregroundStyle(.tertiary).lineLimit(1)
                }
            }
        }
    }
}

// MARK: - Permission

private struct InboxPermissionRow: View {
    @Environment(DevStore.self) private var dev
    var item: DevAttentionItem
    @State private var busy = false

    var body: some View {
        InboxCard(tint: .orange) {
            InboxItemHeader(item: item)
            TodoFlow(spacing: 6, lineSpacing: 6) {
                if let ref = item.refId {
                    Button("허용") { decide(ref, "allow") }
                        .buttonStyle(.glassProminent).tint(.orange)
                    Button("세션 동안 허용") { decide(ref, "allow_session") }
                        .buttonStyle(.glass)
                    Button("거절", role: .destructive) { decide(ref, "deny") }
                        .buttonStyle(.glass)
                }
                InboxOpenSessionButton(sessionId: item.sessionId)
            }
            .controlSize(.small)
            .disabled(busy)
        }
    }

    private func decide(_ ref: String, _ decision: String) {
        Haptics.tap()
        Task {
            busy = true
            await dev.answer(item.sessionId, permission: DevPermission(id: ref, tool: "tool", title: item.detail), decision: decision)
            await dev.loadAttention(host: dev.hostFilter)
            busy = false
        }
    }
}

// MARK: - Owner ask

private struct InboxAskRow: View {
    @Environment(DevStore.self) private var dev
    var ask: DevOwnerAsk
    @State private var text = ""

    var body: some View {
        let answering = dev.answeringAskIds.contains(ask.id)
        InboxCard(tint: .teal) {
            HStack(spacing: 6) {
                Image(systemName: "questionmark.bubble.fill").foregroundStyle(.teal)
                Pill(text: "에이전트 질문", tint: .teal)
                if ask.urgent == true {
                    Circle().fill(.red).frame(width: 6, height: 6).accessibilityLabel("긴급")
                }
                if let host = ask.host, !host.isEmpty {
                    Pill(text: dev.host(host)?.label ?? host, tint: .secondary)
                }
                Spacer(minLength: 4)
                if let at = ask.at { Text(at.shortLabel).font(.caption2).foregroundStyle(.tertiary) }
            }
            if let who = ask.askerTitle, !who.isEmpty {
                Text(who).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Text(ask.question).font(.subheadline).fixedSize(horizontal: false, vertical: true)

            if let options = ask.options, !options.isEmpty {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 120), spacing: 8, alignment: .leading)], alignment: .leading, spacing: 8) {
                    ForEach(options, id: \.self) { option in
                        Button { send(choice: option) } label: {
                            Text(option).lineLimit(2).multilineTextAlignment(.leading)
                        }
                        .buttonStyle(.glass).controlSize(.small)
                    }
                }
                .disabled(answering)
            }

            if ask.allowsFreeText {
                HStack(spacing: 8) {
                    TextField("직접 답변하기", text: $text, axis: .vertical)
                        .lineLimit(1...3)
                        .textFieldStyle(.plain)
                        .onSubmit { send(text: text) }
                    Button { send(text: text) } label: {
                        if answering { ProgressView().controlSize(.small) }
                        else { Image(systemName: "arrow.up.circle.fill").font(.title3) }
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(.teal)
                    .disabled(answering || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityLabel("답변 보내기")
                }
                .padding(.horizontal, 12).padding(.vertical, 8)
                .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 14))
            }

            HStack {
                Spacer(minLength: 0)
                InboxOpenSessionButton(sessionId: ask.sessionId)
            }
        }
    }

    private func send(choice: String? = nil, text: String? = nil) {
        Haptics.tap()
        Task {
            let ok = await dev.answerAsk(ask.sessionId, askId: ask.id, choice: choice, text: text)
            if ok {
                self.text = ""
                Haptics.success()
            }
            await dev.loadAttention(host: dev.hostFilter)
            await dev.loadOpenAsks(host: dev.hostFilter)
        }
    }
}

// MARK: - Other attention items

private struct InboxAttentionRow: View {
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.openURL) private var openURL
    var item: DevAttentionItem
    @State private var busy = false

    var body: some View {
        InboxCard(tint: item.kind.inboxTint) {
            InboxItemHeader(item: item)
            HStack(alignment: .top, spacing: 6) {
                TodoFlow(spacing: 6, lineSpacing: 6) {
                    actions
                }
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
                    Image(systemName: "ellipsis.circle")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .frame(width: 24, height: 24)
                        .contentShape(.rect)
                }
                .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
                .desktopHoverHighlight(cornerRadius: 6)
                .accessibilityLabel("미루기 또는 숨기기")
            }
            .controlSize(.small)
            .disabled(busy)
        }
    }

    @ViewBuilder private var actions: some View {
        switch item.kind {
        case .proposal:
            if let ref = item.refId {
                Button("만들기") { run { _ = await dev.answer(item.sessionId, proposalId: ref, create: true) } }
                    .buttonStyle(.glassProminent)
                Button("만들지 않기") { run { _ = await dev.answer(item.sessionId, proposalId: ref, create: false) } }
                    .buttonStyle(.glass)
            }
            InboxOpenSessionButton(sessionId: item.sessionId)
        case .interrupted:
            Button { run { _ = await dev.resume(item.sessionId) } } label: {
                Label("이어서 재개", systemImage: "play.fill")
            }
            .buttonStyle(.glassProminent).tint(.cyan)
            InboxOpenSessionButton(sessionId: item.sessionId)
        case .mergeApproval, .botWork, .collabBlocked:
            if let pr = item.prUrl, let url = URL(string: pr) {
                Button { openURL(url) } label: { Label("PR 보기", systemImage: "safari") }
                    .buttonStyle(.glass)
            }
            InboxOpenSessionButton(sessionId: item.sessionId, prominent: true)
        case .botTrigger:
            Button { router.openDevList() } label: { Label("개발 탭에서 확인", systemImage: "arrow.up.right.square") }
                .buttonStyle(.glass)
        default:
            InboxOpenSessionButton(sessionId: item.sessionId, prominent: item.kind == .ownerAsk)
        }
    }

    private func run(_ work: @escaping () async -> Void) {
        Haptics.tap()
        Task {
            busy = true
            await work()
            await dev.loadAttention(host: dev.hostFilter)
            busy = false
        }
    }

    private func snooze(_ minutes: Int) {
        Haptics.tap()
        Task { await dev.snoozeAttention(item, minutes: minutes) }
    }
}

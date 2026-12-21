import SwiftUI
import StudioCore

/// 확인 필요: unified inbox for permissions, agent questions, Latte decision cards, and attention alerts.
/// Freezes row order during an inbox visit and retains handled items dimmed in place so rows never jump under the cursor.
struct InboxView: View {
    private enum Filter: String, Hashable { case all, permissions, asks, cards, others }

    private enum TriageRow: Identifiable {
        case permission(DevAttentionItem)
        case ask(DevOwnerAsk)
        case card(AppEvent)
        case other(DevAttentionItem)

        var id: String {
            switch self {
            case .permission(let item): "perm:\(item.id)"
            case .ask(let ask): "ask:\(ask.id)"
            case .card(let card): "card:\(card.id)"
            case .other(let item): "other:\(item.id)"
            }
        }

        var bucket: Filter {
            switch self {
            case .permission: .permissions
            case .ask: .asks
            case .card: .cards
            case .other: .others
            }
        }

        var isNews: Bool {
            if case .other = self { return true }
            return false
        }

        var sessionId: String? {
            switch self {
            case .permission(let i), .other(let i): i.sessionId
            case .ask(let a): a.sessionId
            case .card(let c): c.devSession ?? c.botChannel
            }
        }

        var attentionItem: DevAttentionItem? {
            switch self {
            case .permission(let i), .other(let i): i
            default: nil
            }
        }
    }

    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @State private var loaded = false
    @State private var refreshing = false
    @State private var filter: Filter = .all
    @State private var visitRanks: [String: Int] = [:]
    @State private var keptHandledIDs: Set<String> = []
    @State private var cachedRows: [String: TriageRow] = [:]
    @State private var cursorID: String?
    @FocusState private var listFocused: Bool

    var body: some View {
        let items = dev.effectiveAttention.items
        let asks = dev.effectiveOpenAsks
        let askIds = Set(asks.map(\.id))
        let livePermissions = items.filter { $0.kind == .permission }.map(TriageRow.permission)
        let liveAsks = asks.map(TriageRow.ask)
        let liveCards = store.approvals.map(TriageRow.card)
        let liveOthers = items.filter { item in
            if item.kind == .permission { return false }
            if item.kind == .ownerAsk, let ref = item.refId, askIds.contains(ref) { return false }
            return true
        }.map(TriageRow.other)

        let liveAll = livePermissions + liveAsks + liveCards + liveOthers
        let liveIDs = liveAll.map(\.id)

        let displayedPermissions = frozenRows(live: livePermissions, bucket: .permissions)
        let displayedAsks = frozenRows(live: liveAsks, bucket: .asks)
        let displayedCards = frozenRows(live: liveCards, bucket: .cards)
        let displayedOthers = frozenRows(live: liveOthers, bucket: .others)

        let liveTotal = livePermissions.count + liveAsks.count + liveCards.count + liveOthers.count
        let displayedTotal = displayedPermissions.count + displayedAsks.count + displayedCards.count + displayedOthers.count
        let effectiveFilter: Filter = {
            switch filter {
            case .permissions where displayedPermissions.isEmpty: .all
            case .asks where displayedAsks.isEmpty: .all
            case .cards where displayedCards.isEmpty: .all
            case .others where displayedOthers.isEmpty: .all
            default: filter
            }
        }()

        let visibleRows: [TriageRow] = {
            var out: [TriageRow] = []
            if effectiveFilter == .all || effectiveFilter == .permissions { out.append(contentsOf: displayedPermissions) }
            if effectiveFilter == .all || effectiveFilter == .asks { out.append(contentsOf: displayedAsks) }
            if effectiveFilter == .all || effectiveFilter == .cards { out.append(contentsOf: displayedCards) }
            if effectiveFilter == .all || effectiveFilter == .others { out.append(contentsOf: displayedOthers) }
            return out
        }()

        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if let activeHost = dev.hostFilter {
                        HStack(spacing: 8) {
                            Image(systemName: "line.3.horizontal.decrease.circle.fill").foregroundStyle(Color.accentColor)
                            Text("호스트 필터: \(dev.host(activeHost)?.label ?? activeHost)")
                                .font(.caption.weight(.semibold))
                            Spacer()
                            Button {
                                Haptics.tap()
                                dev.hostFilter = nil
                                resetVisitState()
                                Task { await reload() }
                            } label: {
                                Label("전체 보기", systemImage: "xmark.circle.fill").font(.caption.weight(.semibold))
                            }
                            .buttonStyle(.borderless)
                        }
                        .padding(.horizontal, 12).padding(.vertical, 8)
                        .studioElevated(cornerRadius: StudioRadius.control, tint: .accentColor)
                    }

                    if displayedTotal == 0 {
                        if loaded {
                            allClear
                        } else {
                            ProgressView("확인할 항목을 불러오는 중…")
                                .frame(maxWidth: .infinity, minHeight: 280)
                        }
                    } else {
                        summary(
                            total: liveTotal,
                            permissions: livePermissions.count,
                            asks: liveAsks.count,
                            cards: liveCards.count,
                            others: liveOthers.count,
                            active: effectiveFilter
                        )

                        if !displayedPermissions.isEmpty && (effectiveFilter == .all || effectiveFilter == .permissions) {
                            sectionHeader("권한 승인", symbol: "hand.raised.fill", count: livePermissions.count, tint: .orange)
                            ForEach(displayedPermissions) { row in
                                triageRowView(row)
                            }
                        }
                        if !displayedAsks.isEmpty && (effectiveFilter == .all || effectiveFilter == .asks) {
                            sectionHeader("에이전트 질문", symbol: "questionmark.bubble.fill", count: liveAsks.count, tint: .teal)
                            ForEach(displayedAsks) { row in
                                triageRowView(row)
                            }
                        }
                        if !displayedCards.isEmpty && (effectiveFilter == .all || effectiveFilter == .cards) {
                            sectionHeader("라떼 결정 카드", symbol: "sparkles", count: liveCards.count, tint: .indigo)
                            ForEach(displayedCards) { row in
                                triageRowView(row)
                            }
                        }
                        if !displayedOthers.isEmpty && (effectiveFilter == .all || effectiveFilter == .others) {
                            sectionHeader("그 밖에 확인할 것", symbol: "bell.badge.fill", count: liveOthers.count, tint: .indigo)
                            ForEach(displayedOthers) { row in
                                triageRowView(row)
                            }
                        }

                        if DeviceIdiom.supportsMultiWindow {
                            keyboardLegend(hasNews: !liveOthers.isEmpty)
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .frame(maxWidth: 760)
                .frame(maxWidth: .infinity)
            }
            .focusable()
            .focused($listFocused)
            .focusEffectDisabled()
            .onKeyPress(phases: .down) { press in
                handleTriageKey(press, visibleRows: visibleRows, liveNews: liveOthers)
            }
            .onChange(of: cursorID) { _, id in
                guard let id else { return }
                withAnimation(.snappy(duration: 0.14)) {
                    proxy.scrollTo(id, anchor: .center)
                }
            }
        }
        .navigationTitle("확인 필요")
        .toolbar {
            if liveTotal > 0 {
                ToolbarItem(placement: .primaryAction) { DevAttentionLatteAskButton(compact: true) }
            }
            ToolbarItem(placement: .primaryAction) {
                Button {
                    resetVisitState()
                    Task { await reload() }
                } label: {
                    if refreshing { ProgressView().controlSize(.small) }
                    else { Label("새로고침", systemImage: "arrow.clockwise") }
                }
                .disabled(refreshing)
            }
        }
        .refreshable {
            resetVisitState()
            await reload()
        }
        .onAppear {
            resetVisitState()
            syncVisitFreeze(liveAll)
            if DeviceIdiom.isMac { listFocused = true }
        }
        .onChange(of: filter) { _, _ in
            resetVisitState()
            syncVisitFreeze(liveAll)
        }
        .onChange(of: liveIDs) { _, _ in
            syncVisitFreeze(liveAll)
        }
        .task { await reload() }
        .onChange(of: router.refreshTrigger) { _, _ in
            resetVisitState()
            Task { await reload() }
        }
    }

    private func frozenRows(live: [TriageRow], bucket: Filter) -> [TriageRow] {
        var combined: [String: TriageRow] = [:]
        var arrivalOrder: [String: Int] = [:]
        for (idx, row) in live.enumerated() {
            combined[row.id] = row
            arrivalOrder[row.id] = idx
        }
        for id in keptHandledIDs where combined[id] == nil {
            if let cached = cachedRows[id], cached.bucket == bucket {
                combined[id] = cached
            }
        }
        return combined.values.sorted { a, b in
            let ra = visitRanks[a.id] ?? Int.max
            let rb = visitRanks[b.id] ?? Int.max
            if ra != rb { return ra < rb }
            return (arrivalOrder[a.id] ?? Int.max) < (arrivalOrder[b.id] ?? Int.max)
        }
    }

    private func syncVisitFreeze(_ liveAll: [TriageRow]) {
        let liveSet = Set(liveAll.map(\.id))
        // Retain items that disappeared mid-visit dimmed in place so rows never jump under the cursor.
        for existingID in visitRanks.keys where !liveSet.contains(existingID) && cachedRows[existingID] != nil {
            keptHandledIDs.insert(existingID)
        }
        var nextRank = (visitRanks.values.max() ?? -1) + 1
        for row in liveAll {
            cachedRows[row.id] = row
            if visitRanks[row.id] == nil {
                visitRanks[row.id] = nextRank
                nextRank += 1
            }
        }
    }

    private func resetVisitState() {
        visitRanks.removeAll()
        keptHandledIDs.removeAll()
        cachedRows.removeAll()
        cursorID = nil
    }

    @ViewBuilder
    private func triageRowView(_ row: TriageRow) -> some View {
        let isHandled = keptHandledIDs.contains(row.id)
        let isSelected = cursorID == row.id
        Group {
            switch row {
            case .permission(let item):
                InboxPermissionRow(item: item, onHandled: { keptHandledIDs.insert(row.id) })
            case .ask(let ask):
                InboxAskRow(ask: ask, onHandled: { keptHandledIDs.insert(row.id) })
            case .card(let card):
                CardView(card: card, compact: true, showRoom: false)
            case .other(let item):
                InboxAttentionRow(item: item, onHandled: { keptHandledIDs.insert(row.id) })
            }
        }
        .opacity(isHandled ? 0.45 : 1.0)
        .overlay(alignment: .topTrailing) {
            if isHandled {
                StudioBadge(text: "처리됨", tint: .secondary)
                    .padding(8)
                    .allowsHitTesting(false)
            }
        }
        .overlay {
            RoundedRectangle(cornerRadius: StudioRadius.card, style: .continuous)
                .strokeBorder(isSelected ? Color.accentColor : Color.clear, lineWidth: 2)
                .allowsHitTesting(false)
        }
        .simultaneousGesture(TapGesture().onEnded { cursorID = row.id })
        .id(row.id)
    }

    private func handleTriageKey(_ press: KeyPress, visibleRows: [TriageRow], liveNews: [TriageRow]) -> KeyPress.Result {
        if press.key == .escape && press.modifiers.contains(.shift) {
            // Shift+Esc: clear News items while preserving To-do approvals/asks/cards.
            let newsItems = liveNews.compactMap(\.attentionItem)
            let newsRowIDs = Set(cachedRows.values.filter(\.isNews).map(\.id)).union(liveNews.map(\.id))
            for id in newsRowIDs {
                keptHandledIDs.remove(id)
                cachedRows.removeValue(forKey: id)
                visitRanks.removeValue(forKey: id)
            }
            if let cur = cursorID, newsRowIDs.contains(cur) {
                cursorID = visibleRows.first(where: { !$0.isNews })?.id
            }
            if !newsItems.isEmpty {
                Haptics.tap()
                Task {
                    for item in newsItems {
                        await dev.dismissAttention(item)
                    }
                }
            }
            return .handled
        }

        guard !press.modifiers.contains(.command),
              !press.modifiers.contains(.control),
              !press.modifiers.contains(.option),
              !visibleRows.isEmpty else {
            return .ignored
        }

        let key = press.characters.lowercased()

        if press.key == .downArrow || key == "j" {
            if let cur = cursorID, let idx = visibleRows.firstIndex(where: { $0.id == cur }) {
                cursorID = visibleRows[min(visibleRows.count - 1, idx + 1)].id
            } else {
                cursorID = visibleRows.first?.id
            }
            return .handled
        }

        if press.key == .upArrow || key == "k" {
            if let cur = cursorID, let idx = visibleRows.firstIndex(where: { $0.id == cur }) {
                cursorID = visibleRows[max(0, idx - 1)].id
            } else {
                cursorID = visibleRows.last?.id
            }
            return .handled
        }

        guard let target = visibleRows.first(where: { $0.id == cursorID }) ?? visibleRows.first else {
            return .ignored
        }
        cursorID = target.id

        if press.key == .return {
            openRow(target)
            return .handled
        }

        if key == "u" {
            Haptics.tap()
            if keptHandledIDs.contains(target.id) {
                keptHandledIDs.remove(target.id)
            } else {
                keptHandledIDs.insert(target.id)
            }
            return .handled
        }

        if key == "e" {
            Haptics.tap()
            keptHandledIDs.insert(target.id)
            if let item = target.attentionItem {
                Task { await dev.dismissAttention(item) }
            }
            return .handled
        }

        if key == "x" {
            Haptics.tap()
            keptHandledIDs.insert(target.id)
            if let item = target.attentionItem {
                Task { await dev.snoozeAttention(item, minutes: 60) }
            }
            return .handled
        }

        return .ignored
    }

    private func openRow(_ row: TriageRow) {
        Haptics.tap()
        switch row {
        case .permission(let item), .other(let item):
            if !inboxIsVirtual(item.sessionId, kind: item.kind) {
                router.openDev(item.sessionId)
            } else {
                router.openDevList()
            }
        case .ask(let ask):
            if let sid = ask.sessionId, !inboxIsVirtual(sid) {
                router.openDev(sid)
            }
        case .card(let card):
            if let sid = card.devSession, !sid.isEmpty {
                router.openDev(sid)
            } else {
                router.open(room: card.channel ?? "")
            }
        }
    }

    private func keyboardLegend(hasNews: Bool) -> some View {
        HStack(spacing: 12) {
            Text("J/K 이동").font(.caption2.monospaced())
            Text("↩ 열기").font(.caption2.monospaced())
            Text("E 숨기기").font(.caption2.monospaced())
            Text("X 1시간 미루기").font(.caption2.monospaced())
            Text("U 읽음 토글").font(.caption2.monospaced())
            if hasNews {
                Text("⇧Esc 알림 비우기").font(.caption2.monospaced())
            }
        }
        .foregroundStyle(.tertiary)
        .padding(.top, 4)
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

    private func summary(total: Int, permissions: Int, asks: Int, cards: Int, others: Int, active: Filter) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("\(total)건이 답을 기다려요").font(.title2.weight(.bold))
            TodoFlow(spacing: 8, lineSpacing: 8) {
                if active != .all {
                    filterChip("전체 \(total)", "tray.full", .secondary, target: .all, active: false)
                }
                if permissions > 0 { filterChip("권한 \(permissions)", "hand.raised.fill", .orange, target: .permissions, active: active == .permissions) }
                if asks > 0 { filterChip("질문 \(asks)", "questionmark.bubble.fill", .teal, target: .asks, active: active == .asks) }
                if cards > 0 { filterChip("결정 \(cards)", "sparkles", .indigo, target: .cards, active: active == .cards) }
                if others > 0 { filterChip("기타 \(others)", "bell.badge.fill", .indigo, target: .others, active: active == .others) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .animation(.snappy(duration: 0.18), value: filter)
    }

    private func filterChip(_ text: String, _ symbol: String, _ tint: Color, target: Filter, active: Bool) -> some View {
        Button {
            Haptics.tap()
            withAnimation(.snappy(duration: 0.18)) {
                filter = (filter == target) ? .all : target
            }
        } label: {
            Label(text, systemImage: symbol)
                .font(.caption.weight(.semibold))
                .foregroundStyle(active ? Color.white : tint)
                .padding(.horizontal, 10).padding(.vertical, 6)
                .background(Capsule().fill(active ? tint : tint.opacity(0.14)))
                .overlay(Capsule().strokeBorder(active ? Color.clear : tint.opacity(0.24), lineWidth: 0.75))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    private func sectionHeader(_ title: String, symbol: String, count: Int, tint: Color) -> some View {
        HStack(spacing: 6) {
            Image(systemName: symbol).foregroundStyle(tint)
            Text(title).font(.headline)
            Text("\(count)").font(.subheadline.monospacedDigit()).foregroundStyle(.secondary)
            Spacer(minLength: 0)
        }
        .padding(.top, 4)
    }

    private var allClear: some View {
        VStack(spacing: 14) {
            Image(systemName: "checkmark")
                .font(.system(size: 36, weight: .semibold)).foregroundStyle(.green)
                .frame(width: 84, height: 84)
                .background(Circle().fill(Color.green.opacity(0.12)))
            Text("모든 에이전트가 순조롭게 작업 중이에요").font(.title3.weight(.semibold)).multilineTextAlignment(.center)
            Text("승인이나 답변이 필요하면 여기에 바로 알려 드릴게요.")
                .font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center)
            Button { router.openDevList() } label: {
                Label("개발 세션 보기", systemImage: "chevron.left.forwardslash.chevron.right")
            }
            .buttonStyle(.glass).padding(.top, 4)
        }
        .frame(maxWidth: .infinity).padding(.vertical, 72)
    }
}

// MARK: - Shared building blocks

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
            Button { Haptics.tap(); router.openDev(sessionId) } label: {
                Label("세션 열기", systemImage: "arrow.up.right.square")
            }
            .if(prominent) { $0.buttonStyle(.glassProminent) }
            .if(!prominent) { $0.buttonStyle(.glass) }
            .controlSize(.small)
        }
    }
}

private struct InboxItemHeader: View {
    @Environment(DevStore.self) private var dev
    var item: DevAttentionItem
    @State private var expandedDetail = false

    private var canExpandDetail: Bool {
        item.detail.count > 100 || item.detail.contains("\n")
    }

    var body: some View {
        let tint = item.kind.inboxTint
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: item.kind.symbol)
                .font(.subheadline.weight(.semibold)).foregroundStyle(tint)
                .frame(width: 28, height: 28)
                .background(Circle().fill(tint.opacity(0.14)))
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    StudioBadge(text: item.kind.label, tint: tint)
                    if item.urgent { Circle().fill(.red).frame(width: 6, height: 6).accessibilityLabel("긴급") }
                    if let host = item.host, !host.isEmpty {
                        StudioBadge(text: dev.host(host)?.label ?? host, tint: .secondary)
                    }
                    Spacer(minLength: 4)
                    Text(item.at.shortLabel).font(.caption2).foregroundStyle(.tertiary)
                }
                Text(item.title).font(.subheadline.weight(.semibold)).lineLimit(2)
                if !item.detail.isEmpty {
                    if expandedDetail {
                        Text(item.detail)
                            .font(.caption.monospaced())
                            .foregroundStyle(.primary)
                            .textSelection(.enabled)
                            .padding(8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: StudioRadius.control, style: .continuous))
                    } else {
                        Text(item.detail)
                            .font(item.kind == .permission ? .caption.monospaced() : .caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(3)
                    }
                    if canExpandDetail {
                        Button {
                            withAnimation(.snappy(duration: 0.18)) { expandedDetail.toggle() }
                        } label: {
                            Label(expandedDetail ? "접기" : "전체 명령 보기", systemImage: expandedDetail ? "chevron.up" : "chevron.down")
                                .font(.caption2.weight(.semibold))
                        }
                        .buttonStyle(.borderless)
                    }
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
    var onHandled: (() -> Void)? = nil
    @State private var busyAction: String?
    @State private var actionError: String?

    var body: some View {
        StudioCard(tint: .orange, padding: 14, spacing: 10) {
            InboxItemHeader(item: item)
            if let actionError {
                StudioBanner(message: actionError, tint: .red) { self.actionError = nil }
            }
            TodoFlow(spacing: 6, lineSpacing: 6) {
                if let ref = item.refId {
                    actionButton("허용", key: "allow", prominent: true, tint: .orange) { decide(ref, "allow") }
                    actionButton("세션 동안 허용", key: "allow_session", prominent: false) { decide(ref, "allow_session") }
                    actionButton("거절", key: "deny", prominent: false, role: .destructive) { decide(ref, "deny") }
                }
                InboxOpenSessionButton(sessionId: item.sessionId)
            }
            .controlSize(.small)
            .disabled(busyAction != nil)
        }
    }

    private func actionButton(_ label: String, key: String, prominent: Bool, tint: Color? = nil, role: ButtonRole? = nil, action: @escaping () -> Void) -> some View {
        Button(role: role, action: action) {
            HStack(spacing: 4) {
                if busyAction == key { ProgressView().controlSize(.mini) }
                Text(label)
            }
        }
        .if(prominent) { $0.buttonStyle(.glassProminent) }
        .if(!prominent) { $0.buttonStyle(.glass) }
        .if(tint != nil) { $0.tint(tint) }
    }

    private func decide(_ ref: String, _ decision: String) {
        Haptics.tap()
        Task {
            busyAction = decision
            actionError = nil
            await dev.answer(item.sessionId, permission: DevPermission(id: ref, tool: "tool", title: item.detail), decision: decision)
            if let err = dev.error, !err.isEmpty {
                actionError = err
            } else {
                onHandled?()
            }
            await dev.loadAttention(host: dev.hostFilter)
            busyAction = nil
        }
    }
}

// MARK: - Owner ask

private struct InboxAskRow: View {
    @Environment(DevStore.self) private var dev
    var ask: DevOwnerAsk
    var onHandled: (() -> Void)? = nil
    @State private var text = ""
    @State private var sendError: String?

    var body: some View {
        let answering = dev.answeringAskIds.contains(ask.id)
        StudioCard(tint: .teal, padding: 14, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "questionmark.bubble.fill").foregroundStyle(.teal)
                StudioBadge(text: "에이전트 질문", tint: .teal)
                if ask.urgent == true { Circle().fill(.red).frame(width: 6, height: 6).accessibilityLabel("긴급") }
                if let host = ask.host, !host.isEmpty {
                    StudioBadge(text: dev.host(host)?.label ?? host, tint: .secondary)
                }
                Spacer(minLength: 4)
                if let at = ask.at { Text(at.shortLabel).font(.caption2).foregroundStyle(.tertiary) }
            }
            if let who = ask.askerTitle, !who.isEmpty {
                Text(who).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Text(ask.question).font(.subheadline).fixedSize(horizontal: false, vertical: true)

            if let sendError {
                StudioBanner(message: sendError, tint: .red) { self.sendError = nil }
            }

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
                        .lineLimit(1...3).textFieldStyle(.plain)
                        .onSubmit { send(text: text) }
                    Button { send(text: text) } label: {
                        if answering { ProgressView().controlSize(.small) }
                        else { Image(systemName: "arrow.up.circle.fill").font(.title3) }
                    }
                    .buttonStyle(.plain).foregroundStyle(.teal)
                    .disabled(answering || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityLabel("답변 보내기")
                }
                .padding(.horizontal, 12).padding(.vertical, 8)
                .studioGlassFloating(cornerRadius: StudioRadius.card, interactive: true)
            }

            HStack {
                Spacer(minLength: 0)
                InboxOpenSessionButton(sessionId: ask.sessionId)
            }
        }
    }

    private func send(choice: String? = nil, text: String? = nil) {
        Haptics.tap()
        sendError = nil
        Task {
            let ok = await dev.answerAsk(ask.sessionId, askId: ask.id, choice: choice, text: text)
            if ok {
                self.text = ""
                Haptics.success()
                onHandled?()
            } else {
                sendError = dev.lastAskError ?? "답변을 보내지 못했어요. 다시 시도해 주세요."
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
    var onHandled: (() -> Void)? = nil
    @State private var busyAction: String?
    @State private var actionError: String?

    var body: some View {
        StudioCard(tint: item.kind.inboxTint, padding: 14, spacing: 10) {
            InboxItemHeader(item: item)
            if let actionError {
                StudioBanner(message: actionError, tint: .red) { self.actionError = nil }
            }
            HStack(alignment: .top, spacing: 6) {
                TodoFlow(spacing: 6, lineSpacing: 6) { actions }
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
                        onHandled?()
                        Task { await dev.dismissAttention(item) }
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                        .font(.subheadline).foregroundStyle(.secondary)
                        .frame(width: 24, height: 24).contentShape(.rect)
                }
                .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
                .desktopHoverHighlight(cornerRadius: 6)
                .accessibilityLabel("미루기 또는 숨기기")
            }
            .controlSize(.small)
            .disabled(busyAction != nil)
        }
    }

    @ViewBuilder private var actions: some View {
        switch item.kind {
        case .proposal:
            if let ref = item.refId {
                Button { run("create") { _ = await dev.answer(item.sessionId, proposalId: ref, create: true); return dev.error == nil } } label: {
                    HStack(spacing: 4) {
                        if busyAction == "create" { ProgressView().controlSize(.mini) }
                        Text("만들기")
                    }
                }
                .buttonStyle(.glassProminent)
                Button { run("skip") { _ = await dev.answer(item.sessionId, proposalId: ref, create: false); return dev.error == nil } } label: {
                    HStack(spacing: 4) {
                        if busyAction == "skip" { ProgressView().controlSize(.mini) }
                        Text("만들지 않기")
                    }
                }
                .buttonStyle(.glass)
            }
            InboxOpenSessionButton(sessionId: item.sessionId)
        case .interrupted:
            Button { run("resume") { await dev.resume(item.sessionId) } } label: {
                HStack(spacing: 4) {
                    if busyAction == "resume" { ProgressView().controlSize(.mini) }
                    else { Image(systemName: "play.fill") }
                    Text("이어서 재개")
                }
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

    private func run(_ key: String, _ work: @escaping () async -> Bool) {
        Haptics.tap()
        Task {
            busyAction = key
            actionError = nil
            let ok = await work()
            if !ok {
                actionError = dev.error ?? "요청을 처리하지 못했어요. 다시 시도해 주세요."
            } else {
                onHandled?()
            }
            await dev.loadAttention(host: dev.hostFilter)
            busyAction = nil
        }
    }

    private func snooze(_ minutes: Int) {
        Haptics.tap()
        onHandled?()
        Task { await dev.snoozeAttention(item, minutes: minutes) }
    }
}

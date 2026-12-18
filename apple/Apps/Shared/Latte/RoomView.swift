import SwiftUI
import StudioCore

/// The Latte control tower: a focused chat with the assistant about your dev work.
/// `roomId == ""` is the main case; other ids (deep links) render the same timeline + composer.
/// Above the timeline sit the running dev sessions and a callout when something needs you.
struct RoomView: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(\.openFile) private var openFile
    @Environment(Router.self) private var router
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.isActiveTab) private var isActiveTab
    @Environment(\.openWindow) private var openWindow
    @Environment(\.isDetachedWindow) private var isDetachedWindow
    @Environment(\.supportsMultiWindow) private var supportsMultiWindow
    @Environment(\.tabBarInset) private var tabBarInset
    var roomId: String
    @State private var loadingOlder = false
    @State private var hasMoreOlder = true
    /// How many of the newest lines are drawn; older ones come with "이전 대화 더 보기".
    @State private var window = 120
    @State private var showSearch = false
    @State private var searchQuery = ""
    @State private var matchIndex = 0
    @State private var cachedSearchMatches: [Int] = []
    @FocusState private var searchFocused: Bool
    @State private var droppedFiles: [OutgoingFile] = []
    @State private var droppedSkipped = 0
    /// Follow new lines only while the owner is at the bottom, not while reading older ones.
    @State private var nearBottom = true
    @State private var openImageHandler: @MainActor @Sendable (String) -> Void = { _ in }

    private var isDesktopShell: Bool {
        #if os(macOS)
        true
        #else
        sizeClass == .regular
        #endif
    }

    /// Exclude superseded `delegation(started)` lines that are never rendered so search matches visible rows only.
    private var searchableEvents: [AppEvent] {
        let events = store.timeline(roomId)
        var finished = Set<String>()
        for e in events where e.kind == .delegation && e.state != "started" {
            finished.insert("\(e.botChannel ?? "")|\(e.task ?? "")")
        }
        return events.filter { e in
            !(e.kind == .delegation && e.state == "started" && finished.contains("\(e.botChannel ?? "")|\(e.task ?? "")"))
        }
    }

    private func recomputeSearchMatches() {
        guard showSearch else {
            if !cachedSearchMatches.isEmpty { cachedSearchMatches = [] }
            return
        }
        cachedSearchMatches = RoomSearchMatcher.matchingSeqs(in: searchableEvents, query: searchQuery)
    }

    var body: some View {
        let matches = cachedSearchMatches
        let activeSeq: Int? = matches.isEmpty ? nil : matches[min(max(0, matchIndex), matches.count - 1)]
        ScrollViewReader { proxy in
            VStack(spacing: 0) {
                if showSearch {
                    roomSearchBar(matches: matches, proxy: proxy)
                        .transition(.move(edge: .top).combined(with: .opacity))
                }
                if roomId.isEmpty {
                    LatteSessionStrip()
                }
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 10) {
                    if store.timeline(roomId).count > window || (hasMoreOlder && store.timeline(roomId).count > 20) {
                        Button {
                            guard !loadingOlder else { return }
                            let anchorId = items.list.first?.id
                            loadingOlder = true
                            Task {
                                defer { loadingOlder = false }
                                if store.timeline(roomId).count > window {
                                    window += 150
                                } else {
                                    let loaded = await store.loadOlder(roomId)
                                    hasMoreOlder = loaded
                                    if loaded { window += 150 }
                                }
                                await Task.yield()
                                if let anchorId {
                                    proxy.scrollTo(anchorId, anchor: .top)
                                }
                            }
                        } label: {
                            HStack(spacing: 6) {
                                if loadingOlder { ProgressView().controlSize(.small) }
                                Label(loadingOlder ? "불러오는 중" : "이전 대화 더 보기", systemImage: "arrow.up.circle").font(.footnote)
                            }
                        }
                        .buttonStyle(.glass)
                        .frame(maxWidth: .infinity)
                        .disabled(loadingOlder)
                    }
                    let built = items
                    if roomId.isEmpty {
                        if store.timeline(roomId).count <= 2 {
                            LatteWelcomeHeader(
                                name: assistantName,
                                canWrite: channel?.canWrite ?? true,
                                isThinking: awaitingReplySince != nil || store.latteTyping
                            ) { prompt in
                                Haptics.tap()
                                store.send(prompt, in: roomId)
                            }
                        }
                    } else if built.list.isEmpty && !store.pending.contains(where: { $0.channel == roomId }) {
                        EmptyRoomHint(name: channel?.label ?? roomId, canWrite: channel?.canWrite ?? true)
                    }
                    ForEach(built.list) { item in
                        let highlighted = activeSeq.map { itemContains($0, in: item) } ?? false
                        row(item, openChoices: built.openChoices, nextActionsSeq: built.nextActionsSeq)
                            .id(item.id)
                            .padding(.vertical, highlighted ? 4 : 0)
                            .background(highlighted ? Color.accentColor.opacity(0.12) : Color.clear, in: .rect(cornerRadius: 14))
                    }
                    ForEach(store.pending.filter { $0.channel == roomId }) { p in
                        PendingBubble(p: p).id(p.id)
                    }
                    if let since = awaitingReplySince {
                        TypingIndicator(roomId: roomId, since: since).id("typing")
                    }
                    Color.clear.frame(height: 1).id("bottom")
                }
                .padding(.horizontal, 14)
                .padding(.top, 8)
                .frame(maxWidth: 820)
                .frame(maxWidth: .infinity)
            }
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
            .scrollEdgeEffectStyle(.soft, for: .all)
            .onScrollGeometryChange(for: Bool.self) { g in g.visibleRect.maxY >= g.contentSize.height - 200 } action: { _, near in nearBottom = near }
            .overlay(alignment: .bottomTrailing) {
                // Reading older lines: one tap back to the newest.
                if !nearBottom {
                    Button { withAnimation(.snappy) { proxy.scrollTo("bottom", anchor: .bottom) } } label: {
                        Image(systemName: "arrow.down").font(.body.weight(.semibold)).frame(width: 36, height: 36)
                    }
                    .buttonStyle(.glass)
                    .buttonBorderShape(.circle)
                    .accessibilityLabel("맨 아래로")
                    .help("최근 대화로 내려가기")
                    .padding(.trailing, 16).padding(.bottom, 10)
                    .transition(.scale.combined(with: .opacity))
                }
            }
            .animation(.snappy, value: nearBottom)
            .onChange(of: store.timeline(roomId).last?.seq) { _, _ in
                if nearBottom { withAnimation(.snappy) { proxy.scrollTo("bottom", anchor: .bottom) } }
                store.markRead(roomId)
                if showSearch { recomputeSearchMatches() }
            }
            .onChange(of: store.timeline(roomId).count) { _, _ in
                if showSearch { recomputeSearchMatches() }
            }
            .onChange(of: store.pending.filter { $0.channel == roomId }.count) { old, new in
                if new > old {
                    withAnimation(.snappy) { proxy.scrollTo("bottom", anchor: .bottom) }
                }
            }
            .onChange(of: awaitingReplySince) { _, since in
                if since != nil && nearBottom {
                    withAnimation(.snappy) { proxy.scrollTo("bottom", anchor: .bottom) }
                }
            }
            .onChange(of: showSearch) { _, on in
                if on { recomputeSearchMatches() } else { cachedSearchMatches = [] }
            }
            .onChange(of: searchQuery) { _, _ in
                recomputeSearchMatches()
                let nextIndex = max(0, cachedSearchMatches.count - 1)
                if matchIndex != nextIndex {
                    matchIndex = nextIndex
                } else if let seq = cachedSearchMatches.last {
                    jumpTo(seq: seq, proxy: proxy)
                }
            }
                .onChange(of: matchIndex) { _, newIndex in
                    guard !cachedSearchMatches.isEmpty else { return }
                    let seq = cachedSearchMatches[min(max(0, newIndex), cachedSearchMatches.count - 1)]
                    jumpTo(seq: seq, proxy: proxy)
                }
            }
            .animation(.snappy(duration: 0.2), value: showSearch)
        }
        .safeAreaBar(edge: .bottom, spacing: 0) {
            Group {
                if channel?.canWrite ?? true {
                    Composer(roomId: roomId,
                             placeholder: roomId.isEmpty ? "\(assistantName)에게 개발 일 맡기기" : "\(channel?.label ?? roomId)에 메시지 보내기",
                             incomingFiles: $droppedFiles,
                             incomingDropSkipped: $droppedSkipped)
                } else {
                    Label("읽기 전용 방이에요", systemImage: "eye").font(.footnote).foregroundStyle(.secondary)
                        .padding(10).glassEffect(.regular, in: .capsule).padding(.bottom, 8)
                }
            }
            .padding(.bottom, tabBarInset)
        }
        .dropAttachments(enabled: channel?.canWrite ?? true) { added, skipped in
            if !added.isEmpty { droppedFiles.append(contentsOf: added) }
            if skipped > 0 { droppedSkipped += skipped }
        }
        .navigationTitle(title)
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #else
        .navigationSubtitle(macSubtitle)
        #endif
        .toolbar {
            #if os(iOS)
            ToolbarItem(placement: .principal) { RoomHeader(roomId: roomId) }
            #endif
            if roomId.isEmpty {
                ToolbarItem(placement: .primaryAction) {
                    let pendingCount = store.approvalCount + dev.attentionCount
                    Button { router.openInbox() } label: {
                        HStack(spacing: 4) {
                            Image(systemName: pendingCount > 0 ? "tray.full" : "tray")
                            if pendingCount > 0 {
                                Text("\(pendingCount)")
                                    .font(.subheadline.weight(.semibold))
                                    .monospacedDigit()
                            }
                        }
                    }
                    .accessibilityLabel(pendingCount > 0 ? "확인 필요 \(pendingCount)건" : "확인 필요")
                    .help("확인 필요 열기 (⌘3)")
                    .tint(pendingCount > 0 ? .orange : .secondary)
                }
            }
            if isDesktopShell {
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        withAnimation(.snappy) {
                            showSearch.toggle()
                            if showSearch { searchFocused = true } else { searchQuery = "" }
                        }
                    } label: {
                        Label("대화 찾기", systemImage: "magnifyingglass")
                    }
                    .help("이 방에서 찾기 (⌘F)")
                }
                if supportsMultiWindow && !isDetachedWindow {
                    ToolbarItem(placement: .primaryAction) {
                        Button {
                            openWindow(id: "detached", value: DetachedWindowTarget.room(roomId))
                        } label: {
                            Label("새 창에서 열기", systemImage: "macwindow.badge.plus")
                        }
                        .help("새 창에서 열기 (⌥⌘N)")
                    }
                }
            }
        }
        .onAppear {
            store.markRead(roomId)
            if channel?.canWrite == false && router.pendingFocusComposer {
                router.pendingFocusComposer = false
            }
            refreshOpenImageHandler()
        }
        .onChange(of: roomId) { _, _ in
            hasMoreOlder = true
            store.markRead(roomId)
            refreshOpenImageHandler()
        }
        .onChange(of: router.pendingFocusComposer) { _, pending in
            if pending && channel?.canWrite == false {
                router.pendingFocusComposer = false
            }
        }
        .onChange(of: router.searchTrigger) { _, _ in
            guard isActiveTab, isDesktopShell else { return }
            withAnimation(.snappy) {
                showSearch = true
                searchFocused = true
            }
        }
        .onChange(of: router.refreshTrigger) { _, _ in
            guard isActiveTab else { return }
            Task { await store.refreshRooms() }
        }
        .userActivity(Router.roomActivity) { a in
            a.title = title
            a.userInfo = ["room": roomId]
            a.isEligibleForHandoff = true
        }
        .environment(\.openImage, openImageHandler)
    }

    private func refreshOpenImageHandler() {
        openImageHandler = { ref in
            let gallery = roomImageDescriptors
            if let idx = gallery.firstIndex(where: { $0.source == .remote(ref: ref) }) {
                openFile(.gallery(gallery, startAt: idx))
            } else {
                openFile(.single(.from(imageRef: ref)))
            }
        }
    }

    /// All images visible in this room's timeline so tapping any image lets the owner swipe across them.
    var roomImageDescriptors: [FileDescriptor] {
        var out: [FileDescriptor] = []
        var seen = Set<String>()
        for e in store.timeline(roomId).suffix(window) {
            for a in (e.attachments ?? []) where a.isImage {
                if seen.insert(a.url).inserted { out.append(.from(attachment: a)) }
            }
            if let img = e.imageUrl, seen.insert(img).inserted {
                out.append(.from(imageRef: img))
            }
        }
        return out
    }

    private func itemContains(_ seq: Int, in item: Item) -> Bool {
        switch item {
        case .event(let e): return e.seq == seq
        case .repeated(let list): return list.contains { $0.seq == seq }
        case .day: return false
        }
    }

    private func jumpTo(seq: Int, proxy: ScrollViewProxy) {
        let all = store.timeline(roomId)
        var needsLayoutYield = false
        if let idx = all.firstIndex(where: { $0.seq == seq }) {
            let needed = all.count - idx + 20
            if needed > window { window = needed; needsLayoutYield = true }
        }
        let scrollNow = {
            let targetId = items.list.first { itemContains(seq, in: $0) }?.id ?? "e-\(seq)"
            withAnimation(.snappy) { proxy.scrollTo(targetId, anchor: .center) }
        }
        if needsLayoutYield {
            Task { @MainActor in
                await Task.yield()
                scrollNow()
            }
        } else {
            scrollNow()
        }
    }

    private func roomSearchBar(matches: [Int], proxy: ScrollViewProxy) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .foregroundStyle(.primary.opacity(0.65))
                TextField("이 방의 대화 찾기", text: $searchQuery)
                    .textFieldStyle(.plain)
                    .focused($searchFocused)
                    .onSubmit {
                        guard !matches.isEmpty else { return }
                        matchIndex = (matchIndex - 1 + matches.count) % matches.count
                    }
                    .onKeyPress(.escape) {
                        withAnimation(.snappy) { showSearch = false; searchQuery = "" }
                        return .handled
                    }
                if !searchQuery.isEmpty {
                    Text(matches.isEmpty ? "0개" : "\(min(matchIndex + 1, matches.count)) / \(matches.count)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                    Button {
                        guard !matches.isEmpty else { return }
                        matchIndex = (matchIndex - 1 + matches.count) % matches.count
                    } label: { Image(systemName: "chevron.up").foregroundStyle(.primary.opacity(0.75)) }
                    .buttonStyle(.plain)
                    .disabled(matches.isEmpty)
                    .desktopHoverHighlight(cornerRadius: 6)
                    Button {
                        guard !matches.isEmpty else { return }
                        matchIndex = (matchIndex + 1) % matches.count
                    } label: { Image(systemName: "chevron.down").foregroundStyle(.primary.opacity(0.75)) }
                    .buttonStyle(.plain)
                    .disabled(matches.isEmpty)
                    .desktopHoverHighlight(cornerRadius: 6)
                }
                Button {
                    withAnimation(.snappy) { showSearch = false; searchQuery = "" }
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(.primary.opacity(0.6))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("검색 닫기")
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            .background(Color.primary.opacity(0.06), in: .capsule)
            .overlay(Capsule().strokeBorder(.separator.opacity(0.45), lineWidth: 0.5))
            .padding(.horizontal, 16).padding(.vertical, 8)
            .frame(maxWidth: 820)
            .frame(maxWidth: .infinity)
            Divider()
        }
        .background(.bar)
    }

    var channel: Channel? { store.channels.first { $0.id == roomId } }

    /// Mac window subtitle: who leads the room and what they're doing, or the connection.
    var macSubtitle: String {
        if roomId.isEmpty { return "개발 컨트롤 타워 · \(store.connection.label)" }
        return channel?.groupName ?? ""
    }

    /// When the owner's last line still has no answer: show "답을 쓰는 중" until one arrives (up to 5 minutes).
    var awaitingReplySince: Date? {
        if store.pending.contains(where: { $0.channel == roomId && !$0.failed }) { return nil } // "보내는 중" shows instead
        let tl = store.timeline(roomId)
        guard let lastOwner = tl.last(where: { $0.isOwner }) else { return nil }
        let answered = tl.contains { $0.seq > lastOwner.seq && !$0.isOwner && ($0.kind == .message || $0.kind == .card || $0.kind == .delegation) }
        guard !answered, Date.now.timeIntervalSince(lastOwner.at) < 300 else { return nil }
        return lastOwner.at
    }
    var assistantName: String { store.status?.assistant?.name ?? "라떼" }
    var title: String { roomId.isEmpty ? assistantName : (channel?.label ?? roomId) }

    // MARK: rows

    enum Item: Identifiable {
        case day(Date)
        case event(AppEvent)
        case repeated([AppEvent])
        var id: String {
            switch self {
            case .day(let d): "day-\(Int(d.timeIntervalSince1970))"
            case .event(let e): "e-\(e.seq)"
            case .repeated(let list): "r-\(list.first?.seq ?? 0)"
            }
        }
    }

    /// Day dividers plus the newest `window` lines; repeated notices fold into one. One pass.
    var items: (list: [Item], openChoices: Set<Int>, nextActionsSeq: Int?) {
        var out: [Item] = []
        var lastDay: Date?
        let events = store.timeline(roomId).suffix(window)
        let openChoices = Self.openChoices(Array(events))
        let nextActionsSeq = (channel?.canWrite ?? true) ? Self.nextActionsSeq(Array(events)) : nil
        // A finished delegation replaces its "started" line: the owner sees the result, not the bookkeeping.
        var finished = Set<String>()
        for e in events where e.kind == .delegation && e.state != "started" { finished.insert("\(e.botChannel ?? "")|\(e.task ?? "")") }
        for e in events {
            if e.kind == .delegation, e.state == "started", finished.contains("\(e.botChannel ?? "")|\(e.task ?? "")") { continue }
            let day = Calendar.current.startOfDay(for: e.at)
            if day != lastDay { out.append(.day(day)); lastDay = day }
            // The same notice again (e.g. hourly "메모리 보호 중"): fold into the previous line.
            if let last = out.last, Self.sameNotice(last, e) {
                switch last {
                case .event(let prev): out[out.count - 1] = .repeated([prev, e])
                case .repeated(let list): out[out.count - 1] = .repeated(list + [e])
                default: break
                }
                continue
            }
            out.append(.event(e))
        }
        return (out, openChoices, nextActionsSeq)
    }

    /// The assistant line whose `nextActions` chips stay tappable: the newest assistant message,
    /// as long as the owner has not written anything since (a reply or a chip tap retires them).
    static func nextActionsSeq(_ events: [AppEvent]) -> Int? {
        guard let last = events.last(where: { $0.kind == .message }), !last.isOwner,
              last.nextActions?.contains(where: { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) == true
        else { return nil }
        return last.seq
    }

    /// Lines whose buttons still work: the newest line, and every question from the last 48 hours not answered yet
    /// (several questions can arrive at once and only the last one used to be answerable). An answer names
    /// its question (`replyTo`); older answers without it close the nearest open question that offered that label.
    static func openChoices(_ events: [AppEvent], now: Date = .now) -> Set<Int> {
        var open: [Int] = []
        var labels: [Int: Set<String>] = [:]
        for e in events where e.kind == .message {
            if e.isOwner {
                if let r = e.replyTo, labels[r.seq] != nil { open.removeAll { $0 == r.seq }; continue }
                if let t = e.text, let i = open.lastIndex(where: { labels[$0]?.contains(t) == true }) { open.remove(at: i) }
                continue
            }
            guard let cs = e.choices, !cs.isEmpty else { continue }
            labels[e.seq] = Set(cs.map(\.label)).union(["이걸로 할게요"])
            open.append(e.seq)
        }
        var result = Set(open.filter { s in events.first { $0.seq == s }.map { now.timeIntervalSince($0.at) < 48 * 3600 } ?? false })
        if let last = events.last(where: { $0.kind == .message }), last.choices?.isEmpty == false, !last.isOwner { result.insert(last.seq) }
        return result
    }

    /// Two lines by the same speaker that open the same way (≥ 12 chars) count as a repeat of one alert.
    static func sameNotice(_ item: Item, _ e: AppEvent) -> Bool {
        let prev: AppEvent
        switch item {
        case .event(let p): prev = p
        case .repeated(let list): guard let p = list.last else { return false }; prev = p
        default: return false
        }
        guard !e.isOwner, !prev.isOwner, e.kind == prev.kind, e.choices?.isEmpty != false, prev.choices?.isEmpty != false, e.kind == .message || e.kind == .notice,
              e.author?.id == prev.author?.id, let a = prev.text, let b = e.text, a.count >= 12, b.count >= 12 else { return false }
        return a.prefix(14) == b.prefix(14)
    }

    @ViewBuilder
    func row(_ item: Item, openChoices: Set<Int>, nextActionsSeq: Int?) -> some View {
        switch item {
        case .day(let d):
            Text(d.formatted(.dateTime.month().day().weekday(.wide)))
                .font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                .padding(.horizontal, 10).padding(.vertical, 4)
                .background(.background.secondary, in: .capsule)
                .frame(maxWidth: .infinity).padding(.vertical, 6)
        case .repeated(let list):
            RepeatedFold(events: list, roomId: roomId)
        case .event(let e):
            EventRow(event: e, roomId: roomId, showChoices: openChoices.contains(e.seq), showNextActions: nextActionsSeq == e.seq)
        }
    }
}

/// A non-main room with no lines yet.
private struct EmptyRoomHint: View {
    var name: String
    var canWrite: Bool
    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: "bubble.left.and.bubble.right.fill")
                .font(.system(size: 40)).foregroundStyle(Color.accentColor)
            Text("아직 대화가 없어요").font(.headline)
            Text(canWrite ? "\(name)에 첫 메시지를 아래에 적어 보세요." : "새 소식이 오면 여기에 보여요.")
                .font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center)
        }
        .frame(maxWidth: 360)
        .frame(maxWidth: .infinity)
        .padding(.top, 120)
    }
}

/// Welcome header of the control tower: what Latte can do for your dev work, with one-tap starter prompts.
struct LatteWelcomeHeader: View {
    var name: String
    var canWrite: Bool
    var isThinking: Bool = false
    var onPrompt: (String) -> Void

    struct Starter: Identifiable {
        var symbol: String
        var text: String
        var id: String { text }
    }

    static let starters: [Starter] = [
        Starter(symbol: "rectangle.stack", text: "진행 중인 세션과 확인 필요한 요청 요약해줘"),
        Starter(symbol: "arrow.triangle.pull", text: "열린 PR과 테스트 실패 현황 알려줘"),
        Starter(symbol: "plus.rectangle.on.folder", text: "새 기능 브랜치로 에이전트 세션 열어줘"),
        Starter(symbol: "gauge.with.dots.needle.50percent", text: "오늘 토큰 사용량과 한도 상태 알려줘"),
    ]

    var body: some View {
        VStack(spacing: 18) {
            LatteAvatar(size: 56, thinking: isThinking)
                .padding(8)
                .glassEffect(.regular, in: .circle)
            VStack(spacing: 5) {
                Text("\(name) 컨트롤 타워").font(.title3.weight(.semibold))
                Text("에이전트 세션, PR, 테스트, 사용량까지 한곳에서 물어보고 맡겨 보세요.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if canWrite {
                GlassEffectContainer(spacing: 8) {
                    VStack(spacing: 8) {
                        ForEach(Self.starters) { s in
                            Button { onPrompt(s.text) } label: {
                                HStack(spacing: 10) {
                                    Image(systemName: s.symbol)
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(.tint)
                                        .frame(width: 18)
                                    Text(s.text)
                                        .font(.subheadline)
                                        .foregroundStyle(.primary)
                                        .multilineTextAlignment(.leading)
                                        .fixedSize(horizontal: false, vertical: true)
                                    Spacer(minLength: 6)
                                    Image(systemName: "arrow.up.right")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(.tertiary)
                                }
                                .padding(.horizontal, 14)
                                .padding(.vertical, 10)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(.rect(cornerRadius: 14))
                            }
                            .buttonStyle(.plain)
                            .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 14))
                            .desktopHoverLift(cornerRadius: 14)
                        }
                    }
                }
            }
        }
        .frame(maxWidth: 440)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 32)
    }
}

/// Top strip of the control tower: running dev sessions (up to three) and a callout when something needs you.
struct LatteSessionStrip: View {
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router

    var body: some View {
        let running = dev.running
        let attention = dev.attentionCount
        if !running.isEmpty || attention > 0 {
            VStack(alignment: .leading, spacing: 8) {
                if attention > 0 {
                    Button { Haptics.tap(); router.openInbox() } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "hand.raised.fill").foregroundStyle(.orange)
                            Text("확인이 필요한 요청 \(attention)건").font(.subheadline.weight(.semibold))
                            Spacer(minLength: 0)
                            Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
                        }
                        .padding(.horizontal, 14).padding(.vertical, 9)
                        .contentShape(.capsule)
                    }
                    .buttonStyle(.plain)
                    .glassEffect(.regular.tint(.orange.opacity(0.18)).interactive(), in: .capsule)
                    .desktopHoverHighlight(cornerRadius: 999)
                    .accessibilityLabel("확인이 필요한 요청 \(attention)건, 확인 필요 열기")
                }
                if !running.isEmpty {
                    HStack {
                        Text("진행 중인 세션").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                        Text("\(running.count)").font(.caption.monospacedDigit()).foregroundStyle(.tertiary)
                        Spacer(minLength: 0)
                        Button("모두 보기") { router.openDevList() }
                            .font(.caption.weight(.semibold))
                            .buttonStyle(.borderless)
                    }
                    .padding(.horizontal, 4)
                    ForEach(Array(running.prefix(3))) { s in
                        LatteDevSessionCard(session: s, compact: true)
                    }
                }
            }
            .padding(.horizontal, 14).padding(.top, 8).padding(.bottom, 6)
            .frame(maxWidth: 820)
            .frame(maxWidth: .infinity)
            .animation(.snappy, value: running.map(\.id))
        }
    }
}

/// One dev session as a sleek card: vendor logo, title, repo · branch, a live phase pill. Tap opens the session.
struct LatteDevSessionCard: View {
    @Environment(Router.self) private var router
    var session: DevSession
    var compact = false

    var body: some View {
        Button { Haptics.tap(); router.openDev(session.id) } label: {
            TimelineView(.periodic(from: .now, by: 20)) { ctx in
                let phase = session.phase(now: ctx.date)
                HStack(alignment: .center, spacing: 12) {
                    AgentLogo(vendor: session.vendor, size: compact ? 22 : 28)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(session.title.isEmpty ? "제목 없는 세션" : session.title)
                            .font(.subheadline.weight(.semibold)).lineLimit(1)
                        HStack(spacing: 6) {
                            Label(session.repoName, systemImage: "folder").labelStyle(.titleAndIcon)
                            if let b = session.branch, !b.isEmpty {
                                Label(b, systemImage: "arrow.triangle.branch").labelStyle(.titleAndIcon)
                            }
                        }
                        .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        if !compact, !session.lastLine.isEmpty {
                            Text(session.lastLine).font(.caption).foregroundStyle(.tertiary).lineLimit(2)
                        }
                    }
                    Spacer(minLength: 8)
                    Pill(text: phase.label, symbol: phase.symbol, tint: phase.color)
                    Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                }
                .padding(.horizontal, 12).padding(.vertical, compact ? 9 : 12)
            }
        }
        .buttonStyle(.plain)
        .card(cornerRadius: 16)
        .desktopHoverLift(cornerRadius: 16)
        .accessibilityElement(children: .combine)
        .accessibilityHint("세션 열기")
    }
}

/// A delegation line in the timeline: the dev session card when one can be resolved, a compact status line otherwise.
struct LatteDelegationEntry: View {
    @Environment(DevStore.self) private var dev
    var event: AppEvent

    var body: some View {
        if let id = event.botChannel, let s = dev.session(id) {
            LatteDevSessionCard(session: s)
        } else {
            HStack(spacing: 10) {
                ZStack {
                    Circle().fill(tint.opacity(0.16)).frame(width: 28, height: 28)
                    if event.state == "started" { ProgressView().controlSize(.small) }
                    else { Image(systemName: event.state == "done" ? "checkmark" : "xmark").font(.caption.bold()).foregroundStyle(tint) }
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(event.bot?.name ?? "에이전트") · \(stateLabel)").font(.caption.weight(.semibold)).foregroundStyle(tint)
                    if let t = event.task, !t.isEmpty { Text(t).font(.subheadline).lineLimit(2) }
                    if let s = event.summary, !s.isEmpty { Text(s).font(.footnote).foregroundStyle(.secondary).lineLimit(3) }
                }
                Spacer(minLength: 0)
            }
            .padding(12)
            .background(.background.secondary, in: .rect(cornerRadius: 16))
        }
    }
    var stateLabel: String { event.state == "started" ? "작업 중" : event.state == "done" ? "완료" : "실패" }
    var tint: Color { event.state == "started" ? .blue : event.state == "done" ? .green : .red }
}

extension EnvironmentValues {
    @Entry var openImage: @MainActor @Sendable (String) -> Void = { _ in }
}

/// Title area (iOS): assistant avatar or room name, with the connection state.
struct RoomHeader: View {
    @Environment(AppStore.self) private var store
    var roomId: String
    var body: some View {
        let channel = store.channels.first { $0.id == roomId }
        HStack(spacing: 8) {
            if roomId.isEmpty {
                LatteAvatar(size: 28, thinking: store.latteTyping)
            } else {
                Avatar(name: channel?.label ?? roomId, emoji: channel?.emoji, size: 28, tint: nil)
            }
            VStack(alignment: .leading, spacing: 0) {
                Text(roomId.isEmpty ? (store.status?.assistant?.name ?? "라떼") : (channel?.label ?? roomId)).font(.headline).lineLimit(1)
                Text(roomId.isEmpty ? "개발 컨트롤 타워 · \(store.connection.label)" : (channel?.groupName ?? ""))
                    .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
            }
        }
    }
}

/// Any event in a room.
struct EventRow: View {
    var event: AppEvent
    var roomId: String
    var showChoices: Bool
    var showNextActions = false

    var body: some View {
        switch event.kind {
        case .message: MessageBubble(event: event, roomId: roomId, showChoices: showChoices, showNextActions: showNextActions)
        case .notice: NoticeRow(event: event)
        case .card: CardView(card: event, compact: false)
        case .delegation: LatteDelegationEntry(event: event)
        default: EmptyView()
        }
    }
}

struct MessageBubble: View {
    @Environment(AppStore.self) private var store
    @Environment(\.openImage) private var openImage
    var event: AppEvent
    var roomId: String
    var showChoices = false
    var showNextActions = false

    var body: some View {
        let mine = event.isOwner
        HStack(alignment: .bottom, spacing: 8) {
            if mine { Spacer(minLength: 48) }
            if !mine {
                if roomId.isEmpty && event.author == nil {
                    LatteAvatar(size: 30)
                } else {
                    Avatar(name: speaker, emoji: speakerEmoji, size: 30, tint: nil)
                }
            }
            VStack(alignment: mine ? .trailing : .leading, spacing: 6) {
                if !mine {
                    HStack(spacing: 4) {
                        Text(speaker).font(.caption.weight(.semibold))
                        if let to = event.to {
                            Image(systemName: "arrow.right").font(.caption2).foregroundStyle(.secondary)
                            Text(to.name).font(.caption).foregroundStyle(.secondary)
                        }
                        Text(event.at.formatted(date: .omitted, time: .shortened)).font(.caption2).foregroundStyle(.tertiary)
                    }
                }
                if let r = event.replyTo { ReplyQuote(reply: r) }
                if let t = event.thread, t.start == true {
                    Label(t.title, systemImage: "rectangle.stack").font(.caption2.weight(.semibold)).foregroundStyle(.tint)
                }
                if mine {
                    MessageAttachmentGallery(images: imageDescriptors, files: fileDescriptors, alignment: .trailing) { _, desc in
                        if case .remote(let ref) = desc.source { openImage(ref) }
                    }
                }
                let resolved = resolvedContent
                if let text = resolved.text, !text.isEmpty {
                    MarkdownView(text: text, compact: true)
                        .padding(.horizontal, 15).padding(.vertical, 11)
                        .foregroundStyle(mine ? Color.white : Color.primary)
                        .background(bubbleShape.fill(mine ? AnyShapeStyle(Color.accentColor.gradient) : AnyShapeStyle(.background.secondary)))
                        .overlay {
                            if !mine {
                                bubbleShape.stroke(Color.primary.opacity(0.07), lineWidth: 0.75)
                            }
                        }
                        .contextMenu { menu }
                }
                if !mine {
                    if let sections = resolved.sections?.filter({ !$0.body.isEmpty || !$0.heading.isEmpty }), !sections.isEmpty {
                        LatteSectionsView(sections: sections)
                    }
                    if let card = resolved.structuredCard, !card.items.isEmpty {
                        LatteStructuredCardView(card: card)
                    }
                    if let id = event.devSession, !id.isEmpty {
                        LatteDevSessionLink(sessionId: id)
                    }
                    MessageAttachmentGallery(images: imageDescriptors, files: fileDescriptors, alignment: .leading) { _, desc in
                        if case .remote(let ref) = desc.source { openImage(ref) }
                    }
                }
                if let links = event.links, !links.isEmpty {
                    ForEach(links, id: \.url) { l in
                        if let u = URL(string: l.url) { Link(destination: u) { Label(l.label, systemImage: "link").font(.footnote) }.buttonStyle(.glass) }
                    }
                }
                if let choices = event.choices, !choices.isEmpty, showChoices {
                    ChoiceChips(choices: choices, roomId: roomId)
                        .padding(.top, 2)
                }
                if !mine, showNextActions, let actions = resolved.nextActions {
                    let clean = actions.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
                    if !clean.isEmpty {
                        LatteNextActionChips(actions: clean, roomId: roomId,
                                             enabled: store.channels.first { $0.id == roomId }?.canWrite ?? true)
                            .padding(.top, 2)
                            .transition(.opacity.combined(with: .scale(scale: 0.97, anchor: .topLeading)))
                    }
                }
                if let r = store.reactions[event.seq], !r.isEmpty {
                    Text(r.joined()).font(.caption).padding(.horizontal, 6).padding(.vertical, 2).background(.background.secondary, in: .capsule)
                }
            }
            .frame(maxWidth: mine ? 520 : 680, alignment: mine ? .trailing : .leading)
            .layoutPriority(1)
            if !mine { Spacer(minLength: 24) }
        }
    }

    /// Defensive fallback: if an assistant reply ever arrives with a JSON-encoded payload in `text`
    /// (e.g. `{"text":..., "sections":..., "structuredCard":..., "nextActions":...}`), decode it into structured UI
    /// so raw JSON never leaks into a chat bubble.
    private struct InlineLatteEnvelope: Decodable {
        var text: String?
        var reply: String?
        var message: String?
        var sections: [LatteSection]?
        var structuredCard: LatteStructuredCard?
        var nextActions: [String]?
    }

    private var resolvedContent: (text: String?, sections: [LatteSection]?, structuredCard: LatteStructuredCard?, nextActions: [String]?) {
        if event.isOwner {
            return (event.text, event.sections, event.structuredCard, event.nextActions)
        }
        if let raw = event.text?.trimmingCharacters(in: .whitespacesAndNewlines),
           raw.hasPrefix("{"), raw.hasSuffix("}"),
           let data = raw.data(using: .utf8),
           let parsed = try? AXJSON.decoder.decode(InlineLatteEnvelope.self, from: data),
           (parsed.text != nil || parsed.reply != nil || parsed.message != nil || parsed.sections != nil || parsed.structuredCard != nil) {
            return (
                parsed.text ?? parsed.reply ?? parsed.message,
                event.sections ?? parsed.sections,
                event.structuredCard ?? parsed.structuredCard,
                event.nextActions ?? parsed.nextActions
            )
        }
        return (event.text, event.sections, event.structuredCard, event.nextActions)
    }

    var bubbleShape: some Shape { RoundedRectangle(cornerRadius: 20, style: .continuous) }
    var speaker: String { event.author?.name ?? (roomId.isEmpty ? (store.status?.assistant?.name ?? "라떼") : (store.channels.first { $0.id == roomId }?.leader?.name ?? "에이전트")) }
    var speakerEmoji: String? {
        if let id = event.author?.id { return store.bots?.groups.flatMap(\.bots).first { $0.id == id }?.emoji }
        return nil
    }
    var images: [Attachment] { (event.attachments ?? []).filter(\.isImage) }
    var files: [Attachment] { (event.attachments ?? []).filter { !$0.isImage } }
    var imageDescriptors: [FileDescriptor] {
        var list = images.map(FileDescriptor.from(attachment:))
        if let img = event.imageUrl, !img.isEmpty, !list.contains(where: { $0.source == .remote(ref: img) }) {
            list.append(.from(imageRef: img))
        }
        return list
    }
    var fileDescriptors: [FileDescriptor] { files.map(FileDescriptor.from(attachment:)) }

    @ViewBuilder var menu: some View {
        if !event.isOwner && store.capabilities.has("reply") && (store.channels.first { $0.id == roomId }?.canWrite ?? true) {
            Button("댓글 달기", systemImage: "arrowshape.turn.up.left") { Haptics.tap(); store.startReply(to: event, name: speaker, in: roomId) }
        }
        Button("복사", systemImage: "doc.on.doc") { Clipboard.copy(resolvedContent.text ?? event.text ?? "") }
        if store.capabilities.has("reactions") {
            Menu("반응", systemImage: "face.smiling") {
                ForEach(["👍", "❤️", "😂", "🎉", "🙏", "👀"], id: \.self) { e in Button(e) { store.react(event.seq, emoji: e) } }
            }
        }
    }
}

/// 댓글: the line an owner message answers, above the owner's bubble (and in the composer while writing).
struct ReplyQuote: View {
    var reply: ReplyRef
    var body: some View {
        HStack(alignment: .top, spacing: 6) {
            Image(systemName: "arrowshape.turn.up.left.fill").font(.caption2).foregroundStyle(.tint)
            VStack(alignment: .leading, spacing: 1) {
                Text("\(reply.name)에게 댓글").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                Text(reply.text).font(.caption).foregroundStyle(.secondary).lineLimit(2)
            }
        }
        .padding(.horizontal, 10).padding(.vertical, 6)
        .overlay(alignment: .leading) { Capsule().fill(.tint).frame(width: 3).padding(.vertical, 4) }
        .background(.background.secondary, in: .rect(cornerRadius: 12))
        .frame(maxWidth: 320, alignment: .leading)
    }
}

struct ChoiceChips: View {
    @Environment(AppStore.self) private var store
    var choices: [Choice]
    var roomId: String
    var body: some View {
        GlassEffectContainer(spacing: 6) {
            TodoFlow(spacing: 6, lineSpacing: 6) {
                ForEach(choices) { c in
                    Button {
                        Haptics.tap()
                        store.choose(c, in: roomId)
                    } label: {
                        Text(c.label)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .buttonStyle(.glass)
                    .controlSize(.small)
                }
            }
        }
    }
}

// MARK: - Rich Latte replies

/// Analytical `sections` of a Latte reply: one compact card, each section a subtle heading over its Markdown body.
struct LatteSectionsView: View {
    var sections: [LatteSection]

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(sections.enumerated()), id: \.offset) { i, s in
                if i > 0 { Divider().opacity(0.6).padding(.vertical, 12) }
                VStack(alignment: .leading, spacing: 6) {
                    if !s.heading.isEmpty {
                        HStack(spacing: 7) {
                            Capsule().fill(.tint).frame(width: 3, height: 13)
                            Text(s.heading)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(.primary)
                                .textCase(nil)
                        }
                        .accessibilityAddTraits(.isHeader)
                    }
                    if !s.body.isEmpty {
                        MarkdownView(text: s.body, compact: true)
                    }
                }
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(cornerRadius: 18)
    }
}

/// A `structuredCard` attached to a Latte reply: timeline, comparison or checklist (unknown kinds read as a checklist).
struct LatteStructuredCardView: View {
    var card: LatteStructuredCard

    private enum Kind { case timeline, comparison, checklist }

    private var kind: Kind {
        switch card.kind.lowercased() {
        case "timeline": .timeline
        case "comparison": .comparison
        default: .checklist
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            header
            switch kind {
            case .timeline: timeline
            case .comparison: comparison
            case .checklist: checklist
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(cornerRadius: 18, tint: .accentColor)
    }

    private var header: some View {
        HStack(spacing: 8) {
            Image(systemName: symbol)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(.tint)
                .frame(width: 26, height: 26)
                .background(Color.accentColor.opacity(0.12), in: .circle)
            Text(card.title.isEmpty ? fallbackTitle : card.title)
                .font(.subheadline.weight(.semibold))
                .lineLimit(2)
            Spacer(minLength: 6)
            if kind == .checklist {
                let done = card.items.filter(\.isChecked).count
                Pill(text: "\(done)/\(card.items.count)", symbol: done == card.items.count ? "checkmark" : nil,
                     tint: done == card.items.count ? .green : .secondary)
                    .monospacedDigit()
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    private var symbol: String {
        switch kind {
        case .timeline: "calendar.day.timeline.leading"
        case .comparison: "rectangle.split.2x1"
        case .checklist: "checklist"
        }
    }

    private var fallbackTitle: String {
        switch kind {
        case .timeline: "타임라인"
        case .comparison: "비교"
        case .checklist: "체크리스트"
        }
    }

    // MARK: timeline

    private var timeline: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(card.items.enumerated()), id: \.offset) { i, item in
                let isLast = i == card.items.count - 1
                VStack(alignment: .leading, spacing: 3) {
                    if let date = item.date, !date.isEmpty {
                        Text(date)
                            .font(.caption2.monospaced().weight(.medium))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 6).padding(.vertical, 2)
                            .background(Color.primary.opacity(0.06), in: .capsule)
                    }
                    Text(item.label).font(.subheadline.weight(.semibold)).fixedSize(horizontal: false, vertical: true)
                    if let d = item.displayDetail {
                        Text(d).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(.leading, 22)
                .padding(.bottom, isLast ? 0 : 14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(alignment: .topLeading) {
                    ZStack(alignment: .top) {
                        if !isLast {
                            Rectangle().fill(Color.accentColor.opacity(0.25)).frame(width: 2).padding(.top, 14)
                        }
                        Circle()
                            .fill(Color.accentColor)
                            .frame(width: 9, height: 9)
                            .overlay(Circle().strokeBorder(Color.accentColor.opacity(0.25), lineWidth: 3).padding(-3))
                            .padding(.top, 5)
                    }
                    .frame(width: 12)
                    .frame(maxHeight: .infinity, alignment: .top)
                }
                .accessibilityElement(children: .combine)
            }
        }
    }

    // MARK: comparison

    private var comparison: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(card.items.enumerated()), id: \.offset) { i, item in
                if i > 0 { Divider().opacity(0.5) }
                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    Text(item.label)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    VStack(alignment: .trailing, spacing: 3) {
                        Text(item.displayDetail ?? "—")
                            .font(.subheadline.weight(.semibold))
                            .multilineTextAlignment(.trailing)
                        if let s = item.status, !s.isEmpty { Pill(text: s, tint: statusTint(s, checked: item.isChecked)) }
                    }
                    .frame(maxWidth: .infinity, alignment: .trailing)
                }
                .fixedSize(horizontal: false, vertical: true)
                .padding(.vertical, 8)
                .accessibilityElement(children: .combine)
            }
        }
    }

    // MARK: checklist

    private var checklist: some View {
        VStack(alignment: .leading, spacing: 9) {
            ForEach(Array(card.items.enumerated()), id: \.offset) { _, item in
                HStack(alignment: .firstTextBaseline, spacing: 9) {
                    Image(systemName: item.isChecked ? "checkmark.circle.fill" : "circle")
                        .font(.body)
                        .foregroundStyle(item.isChecked ? AnyShapeStyle(Color.green) : AnyShapeStyle(.secondary))
                        .contentTransition(.symbolEffect(.replace))
                    VStack(alignment: .leading, spacing: 2) {
                        Text(item.label)
                            .font(.subheadline)
                            .foregroundStyle(item.isChecked ? .secondary : .primary)
                            .fixedSize(horizontal: false, vertical: true)
                        if let d = item.displayDetail {
                            Text(d).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    Spacer(minLength: 6)
                    if let s = item.status, !s.isEmpty {
                        Pill(text: s, tint: statusTint(s, checked: item.isChecked))
                    }
                }
                .accessibilityElement(children: .combine)
                .accessibilityValue(Text(item.isChecked ? "완료" : "미완료"))
            }
        }
    }

    private func statusTint(_ status: String, checked: Bool) -> Color {
        if checked { return .green }
        switch status.lowercased() {
        case "failed", "fail", "error", "blocked", "실패": return .red
        case "running", "in_progress", "in-progress", "pending", "진행 중": return .orange
        default: return .secondary
        }
    }
}

/// `devSession` on a Latte reply: the live session card when known, a compact link pill otherwise.
struct LatteDevSessionLink: View {
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    var sessionId: String

    var body: some View {
        if let s = dev.session(sessionId) {
            LatteDevSessionCard(session: s, compact: true)
        } else {
            Button { Haptics.tap(); router.openDev(sessionId) } label: {
                HStack(spacing: 7) {
                    Image(systemName: "terminal").font(.caption.weight(.semibold)).foregroundStyle(.tint)
                    Text("개발 세션 열기").font(.footnote.weight(.semibold))
                    Text(String(sessionId.prefix(8))).font(.caption2.monospaced()).foregroundStyle(.secondary)
                    Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                }
                .padding(.horizontal, 12).padding(.vertical, 7)
                .contentShape(.capsule)
            }
            .buttonStyle(.plain)
            .glassEffect(.regular.interactive(), in: .capsule)
            .accessibilityLabel("개발 세션 열기")
            .help("이 답변과 연결된 개발 세션 열기")
        }
    }
}

/// `nextActions` on the newest Latte reply: wrapping glass chips that send the action as the owner's next line.
struct LatteNextActionChips: View {
    @Environment(AppStore.self) private var store
    var actions: [String]
    var roomId: String
    var enabled = true
    @State private var sent: String?

    var body: some View {
        GlassEffectContainer(spacing: 6) {
            TodoFlow(spacing: 6, lineSpacing: 6) {
                ForEach(Array(actions.enumerated()), id: \.offset) { _, action in
                    Button {
                        guard enabled, sent == nil else { return }
                        Haptics.tap()
                        sent = action
                        store.sendNextAction(action, in: roomId)
                    } label: {
                        Label(action, systemImage: sent == action ? "checkmark" : "arrow.turn.down.right")
                            .font(.footnote.weight(.medium))
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.horizontal, 12).padding(.vertical, 7)
                            .contentShape(.capsule)
                    }
                    .buttonStyle(.plain)
                    .glassEffect(sent == action ? .regular.tint(Color.accentColor.opacity(0.2)).interactive() : .regular.interactive(), in: .capsule)
                    .opacity(sent != nil && sent != action ? 0.5 : 1)
                    .accessibilityHint("이 요청을 \(roomId.isEmpty ? "라떼" : "이 방")에 보내기")
                }
            }
        }
        .disabled(!enabled || sent != nil)
        .animation(.snappy, value: sent)
    }
}

extension URL: @retroactive Identifiable { public var id: String { absoluteString } }

struct NoticeRow: View {
    var event: AppEvent
    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: icon).foregroundStyle(tint)
            VStack(alignment: .leading, spacing: 2) {
                MarkdownView(text: event.text ?? "", compact: true).font(.footnote)
                Text(event.at.formatted(date: .omitted, time: .shortened)).font(.caption2).foregroundStyle(.tertiary)
            }
            Spacer(minLength: 0)
        }
        .padding(12)
        .background(tint.opacity(0.07), in: .rect(cornerRadius: 16))
    }
    var icon: String {
        switch event.channel {
        case "장애": "exclamationmark.triangle.fill"
        case "브리핑": "sun.max.fill"
        case "로그": "list.bullet.rectangle"
        default: "info.circle.fill"
        }
    }
    var tint: Color { event.channel == "장애" ? .red : event.channel == "브리핑" ? .orange : .secondary }
}

struct PendingBubble: View {
    @Environment(AppStore.self) private var store
    var p: PendingMessage

    private var pendingDescriptors: (images: [FileDescriptor], files: [FileDescriptor]) {
        if let atts = p.attachments, !atts.isEmpty {
            let all = atts.map { att in
                FileDescriptor(
                    id: "pending-\(p.id)-\(att.id)",
                    name: att.name,
                    contentType: att.contentType,
                    size: Int64(att.data.count),
                    source: .data(att.data)
                )
            }
            return (all.filter { $0.kind == .image }, all.filter { $0.kind != .image })
        }
        if let d = p.imageData {
            let desc = FileDescriptor(
                id: "pending-\(p.id)-image",
                name: "image.jpg",
                contentType: "image/jpeg",
                size: Int64(d.count),
                source: .data(d)
            )
            return ([desc], [])
        }
        return ([], [])
    }

    var body: some View {
        let grouped = pendingDescriptors
        let trimmed = p.text.trimmingCharacters(in: .whitespacesAndNewlines)
        HStack {
            Spacer(minLength: 48)
            VStack(alignment: .trailing, spacing: 6) {
                if !grouped.images.isEmpty || !grouped.files.isEmpty {
                    MessageAttachmentGallery(images: grouped.images, files: grouped.files, alignment: .trailing)
                        .opacity(0.82)
                }
                if let r = p.replyTo { ReplyQuote(reply: r) }
                if !trimmed.isEmpty {
                    Text(p.text).padding(.horizontal, 14).padding(.vertical, 10)
                        .foregroundStyle(.white)
                        .background(RoundedRectangle(cornerRadius: 20, style: .continuous).fill(Color.accentColor.opacity(0.6)))
                }
                if p.failed {
                    Button("다시 보내기", systemImage: "arrow.clockwise") { store.retry(p) }.font(.caption).foregroundStyle(.red)
                } else {
                    Label("보내는 중", systemImage: "clock").font(.caption2).foregroundStyle(.secondary)
                }
            }
        }
    }
}


/// "라떼가 답을 쓰는 중…" with the time it has taken, until the answer arrives.
struct TypingIndicator: View {
    @Environment(AppStore.self) private var store
    var roomId: String
    var since: Date
    @State private var phase = 0.0

    var body: some View {
        HStack(alignment: .bottom, spacing: 8) {
            if roomId.isEmpty {
                LatteAvatar(size: 30, thinking: true)
            } else {
                Avatar(name: who, emoji: nil, size: 30, tint: nil)
            }
            HStack(spacing: 8) {
                HStack(spacing: 4) {
                    ForEach(0..<3) { i in
                        Circle().fill(.secondary).frame(width: 7, height: 7)
                            .opacity(0.35 + 0.65 * max(0, sin(phase + Double(i) * 0.9)))
                    }
                }
                TimelineView(.periodic(from: since, by: 1)) { ctx in
                    Text("\(label) · \(Int(ctx.date.timeIntervalSince(since)))초").font(.footnote).foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, 14).padding(.vertical, 11)
            .background(.background.secondary, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            Spacer(minLength: 32)
        }
        .onAppear { withAnimation(.linear(duration: 1.2).repeatForever(autoreverses: false)) { phase = .pi * 2 } }
        .accessibilityLabel(label)
    }

    var who: String {
        roomId.isEmpty ? (store.status?.assistant?.name ?? "라떼") : (store.channels.first { $0.id == roomId }?.leader?.name ?? "에이전트")
    }
    var label: String { roomId.isEmpty ? "\(who)가 답을 쓰는 중" : "\(who) · 확인하는 중" }
}


/// "같은 알림 6번 · 마지막 5:52": shows the newest of a run of repeated alerts, the rest on tap.
struct RepeatedFold: View {
    var events: [AppEvent]
    var roomId: String
    @State private var open = false
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let last = events.last { EventRow(event: last, roomId: roomId, showChoices: false) }
            Button { withAnimation(.snappy) { open.toggle() } } label: {
                Label("같은 알림 \(events.count)번 · 처음 \(events.first?.at.formatted(date: .omitted, time: .shortened) ?? "")", systemImage: open ? "chevron.up" : "square.stack.3d.down.right")
                    .font(.caption).foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
            .padding(.leading, 40)
            if open {
                ForEach(events.dropLast()) { e in EventRow(event: e, roomId: roomId, showChoices: false).opacity(0.7) }
            }
        }
    }
}

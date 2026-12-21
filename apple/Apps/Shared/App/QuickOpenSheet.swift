import SwiftUI
import StudioCore
#if os(macOS)
import AppKit
#endif

/// ⌘K Command Palette for Mac & iPad: jump to any screen, session, settings category, host filter, or session action.
struct QuickOpenSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.dismiss) private var dismiss
    @Environment(\.supportsMultiWindow) private var supportsMultiWindow
    @Environment(\.usageSceneId) private var usageSceneId
    @Environment(\.openMacPairingSheet) private var openMacPairingSheet
    #if os(macOS)
    @Environment(\.openSettings) private var openSettings
    #endif

    var canToggleSidebar: Bool = true
    var canToggleInspector: Bool = true
    var canRefresh: Bool = true
    var onOpenNewWindow: ((DetachedWindowTarget) -> Void)?
    var onNavigate: ((QuickOpenItem.Destination) -> Bool)?

    @State private var query = ""
    @State private var selectedIndex = 0
    @State private var results: [PaletteEntry] = []
    @State private var didActivate = false
    @FocusState private var queryFocused: Bool
    #if os(macOS)
    @State private var previousFocus = PreviousFocusHolder()

    private final class PreviousFocusHolder {
        weak var window: NSWindow?
        weak var responder: NSResponder?
    }
    #endif

    private enum PaletteAction: Hashable {
        case core(QuickOpenItem.Destination)
        case settingsCategory(FleetTab)
        case filterHost(String?)
        case stopActiveSession(String)
        case archiveActiveSession(String)
        case togglePinActiveSession(String)
        case openUsage
        case openPairing
    }

    private struct PaletteEntry: Identifiable, Hashable {
        var id: String
        var group: String
        var title: String
        var subtitle: String?
        var symbol: String
        var badge: String?
        var shortcutHint: String?
        var urgent: Bool = false
        var sessionId: String? = nil
        var action: PaletteAction
    }

    private var trimmedQuery: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// Only structural fields trigger list recomputation; volatile busy/waiting ticks stay isolated inside
    /// `QuickOpenLiveStatusDot` so streaming agents never stutter the palette.
    private var refreshSignature: Int {
        var h = Hasher()
        h.combine(query)
        h.combine(store.approvalCount)
        h.combine(store.unread(""))
        h.combine(dev.attentionCount)
        h.combine(dev.hostFilter)
        h.combine(router.devSession)
        h.combine(canToggleSidebar)
        h.combine(canToggleInspector)
        h.combine(canRefresh)
        h.combine(dev.hosts.count)
        h.combine(dev.sessions.count)
        for s in dev.sessions {
            h.combine(s.id); h.combine(s.title); h.combine(s.repoName); h.combine(s.branch)
        }
        return h.finalize()
    }

    private func refreshResults() {
        let q = trimmedQuery.lowercased()
        var entries: [PaletteEntry] = []
        var prioritizedSessionIds: Set<String> = []

        // On empty query, prioritize recent active sessions at top with ⌘1…9 direct jump badges.
        if q.isEmpty {
            let now = Date()
            let recent = dev.sessions
                .map { s -> (DevSession, Int) in
                    let p = s.phase(now: now)
                    return (s, p == .needsYou ? 2 : (p.isLive ? 1 : 0))
                }
                .sorted { $0.1 != $1.1 ? $0.1 > $1.1 : $0.0.updatedAt > $1.0.updatedAt }
                .prefix(9)
            for (idx, pair) in recent.enumerated() {
                let s = pair.0
                prioritizedSessionIds.insert(s.id)
                let sub = [s.repoName.isEmpty ? nil : s.repoName, s.branch, s.host]
                    .compactMap { $0 }.joined(separator: " · ")
                entries.append(PaletteEntry(
                    id: "recent-dev-\(s.id)",
                    group: "최근 활성 세션",
                    title: s.title,
                    subtitle: sub.isEmpty ? nil : sub,
                    symbol: "terminal",
                    badge: nil,
                    shortcutHint: "⌘\(idx + 1)",
                    urgent: false,
                    sessionId: s.id,
                    action: .core(.devSession(s.id))
                ))
            }
        }

        let core = QuickOpenEngine.items(
            query: query,
            capabilities: store.capabilities,
            channels: [],
            unread: { store.unread($0) },
            sessions: dev.sessions,
            approvalCount: store.approvalCount + dev.attentionCount,
            assistantName: store.status?.assistant?.name ?? "라떼",
            canOpenNewWindow: supportsMultiWindow && onOpenNewWindow != nil,
            canToggleSidebar: canToggleSidebar,
            canToggleInspector: canToggleInspector,
            canRefresh: canRefresh,
            sidebarShortcutHint: DeviceIdiom.isMac ? "⌃⌘S" : "⌥⌘S"
        )
        let reservedDigits: Set<String> = (q.isEmpty && !prioritizedSessionIds.isEmpty)
            ? Set((1...min(9, prioritizedSessionIds.count)).map { "⌘\($0)" })
            : []
        for item in core {
            if case .devSession(let sid) = item.destination {
                if prioritizedSessionIds.contains(sid) { continue }
                entries.append(PaletteEntry(
                    id: item.id,
                    group: item.category.rawValue,
                    title: item.title,
                    subtitle: item.subtitle,
                    symbol: "terminal",
                    badge: nil,
                    shortcutHint: item.shortcutHint,
                    urgent: false,
                    sessionId: sid,
                    action: .core(item.destination)
                ))
            } else {
                let hint = item.shortcutHint.flatMap { reservedDigits.contains($0) ? nil : $0 }
                entries.append(PaletteEntry(
                    id: item.id,
                    group: item.category.rawValue,
                    title: item.title,
                    subtitle: item.subtitle,
                    symbol: item.symbol,
                    badge: item.badge,
                    shortcutHint: hint,
                    urgent: item.urgent,
                    action: .core(item.destination)
                ))
            }
        }

        // Session-context commands when a dev session is active
        if let sid = router.devSession, let active = dev.session(sid) {
            var sessionCmds: [(PaletteEntry, [String])] = [
                (PaletteEntry(
                    id: "cmd-pin-\(sid)",
                    group: "현재 세션",
                    title: dev.org.isPinned(sid) ? "현재 세션 고정 해제" : "현재 세션 상단 고정",
                    subtitle: active.title,
                    symbol: dev.org.isPinned(sid) ? "pin.slash" : "pin",
                    action: .togglePinActiveSession(sid)
                ), ["pin", "고정", "상단"]),
                (PaletteEntry(
                    id: "cmd-archive-\(sid)",
                    group: "현재 세션",
                    title: "현재 세션 보관하기",
                    subtitle: active.title,
                    symbol: "archivebox",
                    action: .archiveActiveSession(sid)
                ), ["archive", "보관"]),
            ]
            if active.canStop {
                sessionCmds.insert((PaletteEntry(
                    id: "cmd-stop-\(sid)",
                    group: "현재 세션",
                    title: "현재 세션 멈추기",
                    subtitle: active.title,
                    symbol: "stop.circle.fill",
                    urgent: true,
                    action: .stopActiveSession(sid)
                ), ["stop", "cancel", "멈추기", "중지"]), at: 0)
            }
            for (entry, aliases) in sessionCmds where matches(q, title: entry.title, subtitle: entry.subtitle, aliases: aliases) {
                entries.append(entry)
            }
        }

        // Quick utility commands (Usage & QR Pairing)
        let extras: [(PaletteEntry, [String])] = [
            (PaletteEntry(id: "cmd-usage", group: "빠른 동작", title: "토큰 사용량 · 한도 대시보드", subtitle: "5시간 · 7일 한도 및 차트", symbol: "gauge.with.dots.needle.67percent", action: .openUsage),
             ["usage", "quota", "limit", "token", "사용량", "한도", "토큰"]),
            (PaletteEntry(id: "cmd-pair", group: "빠른 동작", title: "iPhone QR 페어링 열기", subtitle: "Cloud Relay · Tailscale QR", symbol: "qrcode", shortcutHint: "⇧⌘P", action: .openPairing),
             ["pair", "qr", "iphone", "페어링", "연결"]),
        ]
        for (entry, aliases) in extras where matches(q, title: entry.title, subtitle: entry.subtitle, aliases: aliases) {
            entries.append(entry)
        }

        // Settings categories
        for tab in FleetTab.settingsCategories {
            let entry = PaletteEntry(
                id: "settings-\(tab.rawValue)",
                group: "설정",
                title: "설정 › \(tab.title)",
                subtitle: tab.subtitle,
                symbol: tab.symbol,
                shortcutHint: tab == .connection && DeviceIdiom.isMac ? "⌘," : nil,
                action: .settingsCategory(tab)
            )
            if matches(q, title: entry.title, subtitle: entry.subtitle, aliases: ["settings", "설정", tab.rawValue, tab.title]) {
                entries.append(entry)
            }
        }

        // Hosts filter
        if !dev.hosts.isEmpty {
            if dev.hostFilter != nil {
                let clearEntry = PaletteEntry(
                    id: "host-all",
                    group: "호스트",
                    title: "모든 호스트 보기 (필터 해제)",
                    subtitle: "현재 필터 해제",
                    symbol: "server.rack",
                    action: .filterHost(nil)
                )
                if matches(q, title: clearEntry.title, subtitle: clearEntry.subtitle, aliases: ["host", "all", "호스트", "전체"]) {
                    entries.append(clearEntry)
                }
            }
            for h in dev.hosts {
                let isSelected = dev.hostFilter == h.id
                let entry = PaletteEntry(
                    id: "host-\(h.id)",
                    group: "호스트",
                    title: h.label,
                    subtitle: h.online ? (h.latencyLabel.isEmpty ? "온라인" : "온라인 · \(h.latencyLabel)") : "오프라인",
                    symbol: isSelected ? "checkmark.circle.fill" : "server.rack",
                    badge: isSelected ? "필터 중" : (h.online ? nil : "오프라인"),
                    urgent: !h.online,
                    action: .filterHost(isSelected ? nil : h.id)
                )
                if matches(q, title: h.label, subtitle: entry.subtitle, aliases: ["host", "mac", "호스트", "맥", h.id]) {
                    entries.append(entry)
                }
            }
        }

        results = entries
        if selectedIndex >= results.count { selectedIndex = max(0, results.count - 1) }
    }

    private func matches(_ q: String, title: String, subtitle: String?, aliases: [String]) -> Bool {
        guard !q.isEmpty else { return true }
        if title.lowercased().contains(q) { return true }
        if let sub = subtitle, sub.lowercased().contains(q) { return true }
        return aliases.contains { $0.lowercased().contains(q) }
    }

    var body: some View {
        let items = results
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "magnifyingglass")
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(.secondary)
                TextField("화면 · 세션 · 설정 · 호스트 · 명령 찾기", text: $query)
                    .font(.title3)
                    .textFieldStyle(.plain)
                    .focused($queryFocused)
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    #endif
                    .onSubmit { activateSelected(in: items) }
                    .onKeyPress(.return, phases: .down) { handleOptionReturn($0, in: items) }
                    .onKeyPress(phases: .down) { handleCommandDigit($0, in: items) }
                if !query.isEmpty {
                    Button { query = "" } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(.secondary)
                            .frame(width: 22, height: 22).contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("검색어 지우기")
                }
                Button("닫기") { dismiss() }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 7).padding(.vertical, 3)
                    .background(Color.primary.opacity(0.07), in: .rect(cornerRadius: 6))
                    .desktopHoverHighlight(cornerRadius: 6)
            }
            .padding(.horizontal, 16).padding(.vertical, 14)

            Divider()

            if items.isEmpty {
                ContentUnavailableView(
                    "일치하는 항목이 없어요",
                    systemImage: "magnifyingglass",
                    description: Text("세션 제목, 저장소, 설정 카테고리, 호스트 이름으로 찾아보세요.")
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 3) {
                            ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
                                if trimmedQuery.isEmpty && (idx == 0 || items[idx - 1].group != item.group) {
                                    Text(item.group)
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(.secondary)
                                        .padding(.horizontal, 12)
                                        .padding(.top, idx == 0 ? 8 : 12)
                                        .padding(.bottom, 2)
                                }
                                Button { activate(item) } label: {
                                    row(item, selected: idx == selectedIndex)
                                }
                                .buttonStyle(.plain)
                                .onHover { hovering in
                                    if hovering { selectedIndex = idx }
                                }
                                .id(item.id)
                            }
                        }
                        .padding(.horizontal, 10)
                        .padding(.bottom, 12)
                    }
                    .onChange(of: selectedIndex) { _, i in
                        if items.indices.contains(i) {
                            withAnimation(.snappy(duration: 0.12)) { proxy.scrollTo(items[i].id, anchor: .center) }
                        }
                    }
                }
            }

            Divider()

            HStack(spacing: 14) {
                keyHint("↑↓", "이동")
                keyHint("↩", "열기")
                if !items.isEmpty { keyHint("⌘1…9", "바로 열기") }
                if supportsMultiWindow && onOpenNewWindow != nil { keyHint("⌥↩", "새 창") }
                Spacer()
                Text("\(items.count)개").font(.caption2.monospacedDigit()).foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 16).padding(.vertical, 9)
            .background(.bar)
        }
        #if os(macOS)
        .frame(minWidth: 480, idealWidth: 560, minHeight: 420, idealHeight: 520)
        #else
        .frame(maxWidth: .infinity, minHeight: 460, maxHeight: .infinity)
        .presentationSizing(.form)
        #endif
        .onAppear {
            #if os(macOS)
            if let hostWindow = NSApp.keyWindow?.sheetParent ?? NSApp.mainWindow ?? NSApp.keyWindow {
                previousFocus.window = hostWindow
                previousFocus.responder = hostWindow.firstResponder
            }
            #endif
            refreshResults()
            queryFocused = true
        }
        .onDisappear {
            #if os(macOS)
            restoreFocusIfCancelled()
            #endif
        }
        .onChange(of: query) { _, _ in selectedIndex = 0 }
        .onChange(of: refreshSignature) { _, _ in refreshResults() }
        .onKeyPress(.downArrow) {
            guard !items.isEmpty else { return .ignored }
            selectedIndex = (selectedIndex + 1) % items.count
            return .handled
        }
        .onKeyPress(.upArrow) {
            guard !items.isEmpty else { return .ignored }
            selectedIndex = (selectedIndex - 1 + items.count) % items.count
            return .handled
        }
        .onKeyPress(.escape) {
            dismiss()
            return .handled
        }
        .onKeyPress(.return, phases: .down) { handleOptionReturn($0, in: items) }
        .onKeyPress(phases: .down) { handleCommandDigit($0, in: items) }
    }

    private func row(_ item: PaletteEntry, selected: Bool) -> some View {
        HStack(spacing: 10) {
            Image(systemName: item.symbol)
                .font(.body.weight(.semibold))
                .foregroundStyle(item.urgent ? Color.orange : (selected ? Color.accentColor : Color.secondary))
                .frame(width: 24)
            VStack(alignment: .leading, spacing: 1) {
                Text(item.title)
                    .font(.body.weight(selected ? .semibold : .regular))
                    .lineLimit(1)
                let subText: String? = trimmedQuery.isEmpty
                    ? item.subtitle
                    : [item.group, item.subtitle].compactMap { $0 }.joined(separator: " · ")
                if let sub = subText {
                    Text(sub).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            Spacer(minLength: 8)
            if let sid = item.sessionId {
                QuickOpenLiveStatusDot(sessionId: sid)
            } else if let badge = item.badge {
                StudioBadge(text: badge, tint: item.urgent ? .orange : .accentColor)
            }
            if let hint = item.shortcutHint {
                Text(hint)
                    .font(.caption2.monospaced().weight(.semibold))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 6).padding(.vertical, 2)
                    .background(Color.primary.opacity(0.06), in: .rect(cornerRadius: 6))
            }
        }
        .padding(.horizontal, 10).padding(.vertical, 7)
        .background(
            RoundedRectangle(cornerRadius: StudioRadius.control, style: .continuous)
                .fill(selected ? Color.accentColor.opacity(0.14) : Color.clear)
        )
        .contentShape(.rect(cornerRadius: StudioRadius.control))
    }

    private func keyHint(_ key: String, _ label: String) -> some View {
        HStack(spacing: 4) {
            Text(key)
                .font(.caption2.monospaced().weight(.semibold))
                .padding(.horizontal, 5).padding(.vertical, 2)
                .background(Color.primary.opacity(0.08), in: .rect(cornerRadius: 5))
            Text(label).font(.caption2).foregroundStyle(.secondary)
        }
    }

    private func activateSelected(in items: [PaletteEntry]) {
        guard items.indices.contains(selectedIndex) else { return }
        activate(items[selectedIndex])
    }

    private func handleCommandDigit(_ press: KeyPress, in items: [PaletteEntry]) -> KeyPress.Result {
        guard press.modifiers.contains(.command),
              !press.modifiers.contains(.shift),
              !press.modifiers.contains(.option),
              !press.modifiers.contains(.control),
              let digit = Int(press.characters),
              (1...9).contains(digit) else { return .ignored }
        let idx = digit - 1
        guard items.indices.contains(idx) else { return .ignored }
        activate(items[idx])
        return .handled
    }

    #if os(macOS)
    private func restoreFocusIfCancelled() {
        guard !didActivate, let window = previousFocus.window, let responder = previousFocus.responder else { return }
        DispatchQueue.main.async {
            if window.isVisible {
                window.makeFirstResponder(responder)
            }
        }
    }
    #endif

    private func handleOptionReturn(_ press: KeyPress, in items: [PaletteEntry]) -> KeyPress.Result {
        guard press.modifiers.contains(.option),
              items.indices.contains(selectedIndex),
              let openNew = onOpenNewWindow,
              case .core(let dest) = items[selectedIndex].action,
              let target = detachedTarget(for: dest) else { return .ignored }
        didActivate = true
        openNew(target)
        dismiss()
        return .handled
    }

    private func detachedTarget(for dest: QuickOpenItem.Destination) -> DetachedWindowTarget? {
        switch dest {
        case .room(let id): .room(id)
        case .devSession(let id): .devSession(id)
        case .section(let key): .section(key)
        case .action: nil
        }
    }

    private func activate(_ item: PaletteEntry) {
        didActivate = true
        switch item.action {
        case .core(let dest):
            if let onNavigate, onNavigate(dest) {
                dismiss()
                return
            }
            Self.apply(dest, router: router, onOpenNewWindow: onOpenNewWindow)
            dismiss()
        case .settingsCategory(let tab):
            router.fleetTab = tab
            dismiss()
            #if os(macOS)
            openSettings()
            #else
            router.openFleet(tab)
            #endif
        case .filterHost(let hostId):
            dev.hostFilter = hostId
            Task {
                async let r: () = dev.reload()
                async let a: () = dev.loadAttention(host: hostId)
                async let o: () = dev.loadOpenAsks(host: hostId)
                _ = await (r, a, o)
            }
            router.openDevList()
            dismiss()
        case .stopActiveSession(let sid):
            dismiss()
            Task { await dev.stop(sid) }
        case .archiveActiveSession(let sid):
            if router.devSession == sid { router.devSession = nil }
            dismiss()
            Task { await dev.archive([sid], true) }
        case .togglePinActiveSession(let sid):
            let next = !dev.org.isPinned(sid)
            dismiss()
            Task { await dev.pin(sid, next) }
        case .openUsage:
            dismiss()
            router.openUsage(inScene: usageSceneId)
        case .openPairing:
            dismiss()
            if let open = openMacPairingSheet { open() } else { router.showPairing = true }
        }
    }

    @MainActor
    static func apply(
        _ destination: QuickOpenItem.Destination,
        router: Router,
        onOpenNewWindow: ((DetachedWindowTarget) -> Void)? = nil
    ) {
        switch destination {
        case .section(let key):
            router.open(sectionKey: key)
        case .room(let id):
            router.open(room: id)
        case .devSession(let id):
            router.open(dev: id)
        case .action(let kind):
            switch kind {
            case .newDevSession:
                router.openNewDevSession()
            case .openLatte:
                router.open(room: "")
                router.pendingFocusComposer = true
            case .openApprovals:
                router.openInbox()
            case .refresh:
                router.refreshTrigger += 1
            case .toggleSidebar:
                router.sidebarToggleTrigger += 1
            case .toggleInspector:
                router.inspectorToggleTrigger += 1
            case .openCurrentInNewWindow:
                onOpenNewWindow?(router.currentDetachedTarget)
            }
        }
    }
}

/// Isolated live status dot & badge for a session row so fast streaming/busy ticks only re-render this tiny view.
private struct QuickOpenLiveStatusDot: View {
    @Environment(DevStore.self) private var dev
    let sessionId: String

    var body: some View {
        if let session = dev.session(sessionId) {
            let phase = session.phase()
            if phase != .idle {
                HStack(spacing: 5) {
                    Circle()
                        .fill(tint(for: phase))
                        .frame(width: 7, height: 7)
                    if let text = badge(for: phase) {
                        StudioBadge(text: text, tint: tint(for: phase))
                    }
                }
            }
        }
    }

    private func tint(for phase: DevPhase) -> Color {
        switch phase {
        case .needsYou: .orange
        case .working, .waitingOnWork: .green
        case .rateLimited: .yellow
        case .failed: .red
        case .idle: .secondary
        }
    }

    private func badge(for phase: DevPhase) -> String? {
        switch phase {
        case .needsYou: "확인 필요"
        case .working: "작업 중"
        case .rateLimited: "한도 대기"
        case .failed: "오류"
        case .waitingOnWork, .idle: nil
        }
    }
}

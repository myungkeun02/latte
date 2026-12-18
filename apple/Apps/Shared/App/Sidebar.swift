import SwiftUI
import StudioCore

/// Unified session-first developer sidebar (Claude Desktop / Cursor / Codex layout) for Mac & iPad SplitRoot:
/// - Top: prominent `+ 새 세션` CTA, compact 라떼 assistant shortcut, and conditional `확인 필요` row
/// - Middle: searchable full Dev Session Tree (`작업 중` + `세션`, default-collapsed with `>` chevrons & subtle selection highlight)
/// - Bottom: mini usage meter + connection dot + `설정 · CLI` + iPhone QR + `⌘K` Quick Open
struct AppSidebar: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.openWindow) private var openWindow
    @Environment(\.supportsMultiWindow) private var supportsMultiWindow
    @Environment(\.usageSceneId) private var usageSceneId
    @Environment(\.openMacPairingSheet) private var openMacPairingSheet

    /// Root sessions whose subsessions are expanded in `작업 중` and `세션` (all start collapsed).
    @State private var expandedWorking: Set<String> = []
    @State private var expandedSessions: Set<String> = []
    @State private var search = ""
    @State private var pendingDeleteSession: DevSession?
    @FocusState private var searchFocused: Bool

    var body: some View {
        VStack(spacing: 0) {
            topControls
            Divider().opacity(0.6)
            sessionTreeList
            footer
        }
        .navigationTitle("Latte")
        .onChange(of: router.searchTrigger) { _, _ in
            if router.section == .dev { searchFocused = true }
        }
        .onChange(of: search) { _, next in
            if next.isEmpty && !dev.query.isEmpty {
                dev.query = ""
                Task { await dev.reload() }
            }
        }
        .confirmationDialog(
            "‘\(pendingDeleteSession?.title.isEmpty == false ? (pendingDeleteSession?.title ?? "") : "이 세션")’을(를) 지울까요?",
            isPresented: Binding(get: { pendingDeleteSession != nil }, set: { if !$0 { pendingDeleteSession = nil } }),
            titleVisibility: .visible
        ) {
            Button("지우기", role: .destructive) {
                guard let target = pendingDeleteSession else { return }
                pendingDeleteSession = nil
                Task {
                    if await dev.delete(target.id), router.devSession == target.id {
                        router.devSession = nil
                    }
                }
            }
            Button("취소", role: .cancel) { pendingDeleteSession = nil }
        } message: {
            Text("세션 대화 기록이 삭제되며 되돌릴 수 없어요.")
        }
    }

    // MARK: Top Controls

    private var topControls: some View {
        VStack(spacing: 8) {
            // Prominent primary CTA: + 새 세션
            Button {
                Haptics.tap()
                router.openNewDevSession()
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "plus")
                        .font(.subheadline.weight(.bold))
                    Text("새 세션")
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Text("⌘N")
                        .font(.caption2.monospaced())
                        .opacity(0.75)
                        .fixedSize()
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity)
                .contentShape(.rect)
            }
            .buttonStyle(.glassProminent)
            .help("새 개발 세션 시작 (⌘N)")

            // Compact 라떼 assistant shortcut row
            latteShortcutRow

            // Compact 확인 필요 row ONLY when something needs the owner
            if inboxCount > 0 {
                inboxShortcutRow
            }

            // Lightweight session search field
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(.caption)
                    .foregroundStyle(searchFocused ? Color.accentColor : .secondary)
                TextField("세션, 레포 찾기", text: $search)
                    .textFieldStyle(.plain)
                    .font(.callout)
                    .focused($searchFocused)
                    .onSubmit {
                        dev.query = search
                        Task { await dev.reload() }
                    }
                    .onKeyPress(.escape) {
                        if !search.isEmpty {
                            search = ""
                        }
                        searchFocused = false
                        return .handled
                    }
                if !search.isEmpty {
                    Button {
                        search = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .frame(width: 20, height: 20)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .help("검색어 지우기")
                    .accessibilityLabel("검색 지우기")
                }
            }
            .padding(.leading, 9)
            .padding(.trailing, search.isEmpty ? 9 : 4)
            .padding(.vertical, 6)
            .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(searchFocused ? Color.accentColor.opacity(0.45) : Color.primary.opacity(0.07), lineWidth: searchFocused ? 1 : 0.5)
            )
        }
        .padding(.horizontal, 12)
        .padding(.top, 10)
        .padding(.bottom, 10)
    }

    private var latteShortcutRow: some View {
        let selected = router.section == .latte
        let unread = store.unread("")
        let assistantName = store.status?.assistant?.name ?? "라떼"
        return Button {
            Haptics.tap()
            router.open(room: "")
        } label: {
            HStack(spacing: 8) {
                LatteAvatar(size: 22, thinking: store.latteTyping)
                VStack(alignment: .leading, spacing: 0) {
                    Text(assistantName)
                        .font(.callout.weight(.semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    Text(store.latteTyping ? "생각하는 중…" : "AI 어시스턴트")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                if unread > 0 {
                    countBadge(unread, tint: .accentColor)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(sidebarSelectionBackground(selected: selected))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .desktopHoverHighlight(cornerRadius: 10)
        .help("\(assistantName) 컨트롤 타워 (⌘1)")
        .contextMenu { sectionMenu(.latte) }
    }

    private var inboxShortcutRow: some View {
        let selected = router.section == .inbox
        return Button {
            Haptics.tap()
            router.openInbox()
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "hand.raised.fill")
                    .font(.callout.weight(.semibold))
                    .foregroundStyle(.orange)
                    .frame(width: 22)
                Text("확인 필요")
                    .font(.callout.weight(.semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                countBadge(inboxCount, tint: .orange)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(sidebarSelectionBackground(selected: selected, tint: .orange))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .desktopHoverHighlight(cornerRadius: 10)
        .help("확인 필요 \(inboxCount)건 (⌘3)")
        .contextMenu { sectionMenu(.inbox) }
    }

    // MARK: Session Tree List

    private var sessionTreeList: some View {
        let working = workingTree
        let idle = nonWorkingTree(excluding: search.isEmpty ? working.allSessionIds : [])
        return List {
            if !working.roots.isEmpty {
                Section {
                    ForEach(working.rows(collapsed: working.parentIds.subtracting(expandedWorking))) { row in
                        sessionRow(row, isWorkingSection: true)
                    }
                } header: {
                    HStack(spacing: 5) {
                        Image(systemName: "bolt.fill").font(.caption2).foregroundStyle(.green)
                        Text("작업 중 \(working.roots.count)").monospacedDigit()
                    }
                }
            }

            Section {
                if idle.roots.isEmpty && working.roots.isEmpty {
                    if !dev.loadedOnce && dev.loading {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text("세션 불러오는 중…").font(.caption).foregroundStyle(.secondary)
                        }
                        .listRowBackground(Color.clear)
                    } else {
                        Text(search.isEmpty ? "열린 세션이 없어요" : "찾는 세션이 없어요")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .listRowBackground(Color.clear)
                    }
                } else {
                    ForEach(idle.rows(collapsed: search.isEmpty ? idle.parentIds.subtracting(expandedSessions) : [])) { row in
                        sessionRow(row, isWorkingSection: false)
                    }
                }
                if dev.nextCursor != nil {
                    HStack {
                        Spacer()
                        ProgressView().controlSize(.small)
                        Spacer()
                    }
                    .listRowBackground(Color.clear)
                    .onAppear { Task { await dev.loadMore() } }
                }
            } header: {
                HStack(spacing: 5) {
                    Text(search.isEmpty ? "세션" : "검색 결과")
                    if !idle.roots.isEmpty {
                        Text("\(idle.roots.count)").monospacedDigit().foregroundStyle(.tertiary)
                    }
                    Spacer()
                    Button {
                        router.openDevList()
                    } label: {
                        Image(systemName: "house")
                            .font(.caption2)
                            .foregroundStyle(router.section == .dev && router.devSession == nil ? Color.accentColor : Color.secondary)
                    }
                    .buttonStyle(.plain)
                    .help("개발 홈 보기")
                }
            }
        }
        .listStyle(.sidebar)
        .scrollContentBackground(.hidden)
        .animation(.snappy, value: expandedWorking)
        .animation(.snappy, value: expandedSessions)
    }

    private func sessionRow(_ row: DevTree.Row, isWorkingSection: Bool) -> some View {
        let s = row.session
        let selected = router.section == .dev && router.devSession == s.id
        let askCount = dev.openAskCount(for: s)
        return HStack(spacing: 5) {
            disclosure(row, isWorkingSection: isWorkingSection)
            Button {
                Haptics.tap()
                router.openDev(s.id)
            } label: {
                HStack(spacing: 7) {
                    AgentLogo(vendor: s.vendor, size: row.isSubsession ? 13 : 16)
                    VStack(alignment: .leading, spacing: 1) {
                        HStack(spacing: 4) {
                            if dev.org.isPinned(s.id) {
                                Image(systemName: "pin.fill")
                                    .font(.system(size: 8))
                                    .foregroundStyle(.orange)
                            }
                            Text(s.title)
                                .font(row.isSubsession ? .caption : .callout.weight(selected ? .semibold : .regular))
                                .foregroundStyle(row.isSubsession ? .secondary : .primary)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                        if !row.isSubsession {
                            let subtitle = sessionSubtitle(s)
                            if !subtitle.isEmpty {
                                Text(subtitle)
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                            }
                        }
                    }
                    .layoutPriority(1)
                    Spacer(minLength: 4)
                    if askCount > 0 {
                        Image(systemName: "questionmark.bubble.fill")
                            .font(.caption2)
                            .foregroundStyle(.teal)
                            .help("응답 대기 중인 질문 \(askCount)건")
                    }
                    // Single crisp subsession rollup badge (never duplicated)
                    if row.collapsed {
                        if row.workingBelowCount > 0 {
                            Text("+\(row.workingBelowCount)")
                                .font(.caption2.weight(.semibold)).monospacedDigit()
                                .foregroundStyle(.green)
                                .padding(.horizontal, 5).padding(.vertical, 1)
                                .background(Capsule().fill(Color.green.opacity(0.14)))
                                .fixedSize()
                                .help("하위 세션 \(row.childCount)개 중 \(row.workingBelowCount)개 작업 중")
                        } else if row.childCount > 0 {
                            Text("\(row.childCount)")
                                .font(.caption2.weight(.medium)).monospacedDigit()
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 5).padding(.vertical, 1)
                                .background(Capsule().fill(Color.primary.opacity(0.06)))
                                .fixedSize()
                                .help("하위 세션 \(row.childCount)개")
                        }
                    }
                    statusIndicator(s, rolledUpWorking: row.isEffectivelyWorking)
                }
                .padding(.vertical, row.isSubsession ? 1.5 : 3)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
        }
        .padding(.leading, CGFloat(min(row.depth, 3)) * 12)
        .desktopHoverHighlight(cornerRadius: 10)
        .listRowBackground(
            sidebarSelectionBackground(selected: selected)
                .padding(.horizontal, 4)
        )
        .contextMenu { sessionMenu(s) }
    }

    private func sessionSubtitle(_ s: DevSession) -> String {
        var parts: [String] = []
        if !s.repoName.isEmpty { parts.append(s.repoName) }
        if let b = s.branch, !b.isEmpty, b != "main" { parts.append(b) }
        return parts.joined(separator: " · ")
    }

    /// Subtle custom selection highlight that keeps colored badges and status text 100% legible in Light & Dark mode.
    private func sidebarSelectionBackground(selected: Bool, tint: Color = .accentColor) -> some View {
        RoundedRectangle(cornerRadius: 10, style: .continuous)
            .fill(selected ? tint.opacity(0.15) : .clear)
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(selected ? tint.opacity(0.24) : .clear, lineWidth: 0.75)
            )
            .overlay(alignment: .leading) {
                if selected {
                    RoundedRectangle(cornerRadius: 2)
                        .fill(tint)
                        .frame(width: 3)
                        .padding(.vertical, 6)
                }
            }
    }

    /// Chevron on a main session with subsessions; a matching spacer keeps titles aligned elsewhere.
    @ViewBuilder
    private func disclosure(_ row: DevTree.Row, isWorkingSection: Bool) -> some View {
        if row.childCount > 0 {
            Button {
                withAnimation(.snappy) {
                    if isWorkingSection {
                        if expandedWorking.contains(row.id) { expandedWorking.remove(row.id) }
                        else { expandedWorking.insert(row.id) }
                    } else {
                        if expandedSessions.contains(row.id) { expandedSessions.remove(row.id) }
                        else { expandedSessions.insert(row.id) }
                    }
                }
            } label: {
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .rotationEffect(.degrees(row.collapsed ? 0 : 90))
                    .frame(width: 12, height: 18)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .help(row.collapsed ? "하위 세션 \(row.childCount)개 펼치기" : "하위 세션 접기")
            .accessibilityLabel(row.collapsed ? "하위 세션 펼치기" : "하위 세션 접기")
        } else {
            Color.clear.frame(width: 12, height: 18)
        }
    }

    /// Live state at a glance: pulsing green dot while working, orange hand when waiting, nothing when idle (saves width).
    @ViewBuilder
    private func statusIndicator(_ s: DevSession, rolledUpWorking: Bool) -> some View {
        let phase = s.phase()
        let effectiveWorking = rolledUpWorking && phase == .idle
        if effectiveWorking || phase != .idle {
            Group {
                if effectiveWorking {
                    Image(systemName: "circle.fill")
                        .font(.system(size: 6))
                        .foregroundStyle(.green)
                        .symbolEffect(.pulse, options: .repeating)
                } else {
                    switch phase {
                    case .needsYou:
                        Image(systemName: "hand.raised.fill").font(.caption2).foregroundStyle(.orange)
                    case .working:
                        Image(systemName: "circle.fill")
                            .font(.system(size: 6))
                            .foregroundStyle(.green)
                            .symbolEffect(.pulse, options: .repeating)
                    case .waitingOnWork:
                        ProgressView().controlSize(.mini)
                    case .rateLimited:
                        Image(systemName: "hourglass").font(.caption2).foregroundStyle(.orange)
                    case .failed:
                        Image(systemName: "exclamationmark.circle.fill").font(.caption2).foregroundStyle(.red)
                    case .idle:
                        EmptyView()
                    }
                }
            }
            .frame(minWidth: 10)
            .help(effectiveWorking ? "하위 세션 작업 중" : phase.label)
            .accessibilityLabel(effectiveWorking ? "하위 세션 작업 중" : phase.label)
        }
    }

    // MARK: Context Menus

    @ViewBuilder
    private func sectionMenu(_ s: AppSection) -> some View {
        if supportsMultiWindow {
            Button("새 창에서 열기", systemImage: "macwindow.badge.plus") {
                openWindow(id: "detached", value: s == .latte ? DetachedWindowTarget.room("") : .section(s.rawValue))
            }
        }
        Button("링크 복사", systemImage: "link") {
            Clipboard.copy("axstudio://\(s.rawValue)")
        }
    }

    @ViewBuilder
    private func sessionMenu(_ s: DevSession) -> some View {
        if supportsMultiWindow {
            Button("새 창에서 열기", systemImage: "macwindow.badge.plus") {
                openWindow(id: "detached", value: DetachedWindowTarget.devSession(s.id))
            }
        }
        Button(dev.org.isPinned(s.id) ? "고정 해제" : "상단 고정", systemImage: dev.org.isPinned(s.id) ? "pin.slash" : "pin") {
            Task { await dev.pin(s.id, !dev.org.isPinned(s.id)) }
        }
        Button("보관하기", systemImage: "archivebox") {
            Task { await dev.archive([s.id], true) }
        }
        Divider()
        Button("링크 복사", systemImage: "link") {
            Clipboard.copy(DetachedWindowTarget.devSession(s.id).deepLinkURL)
        }
        if s.canStop {
            Button("멈추기", systemImage: "stop.fill") { Task { await dev.stop(s.id) } }
        }
        if s.deletable == true {
            Button("지우기", systemImage: "trash", role: .destructive) {
                pendingDeleteSession = s
            }
        }
    }

    // MARK: Footer

    private var footer: some View {
        let settingsSelected = router.section == .fleet
        return VStack(spacing: 0) {
            Divider()
            SidebarMiniUsageBar { router.openUsage(inScene: usageSceneId) }
                .padding(.horizontal, 8).padding(.top, 5).padding(.bottom, 2)
            HStack(spacing: 4) {
                Button { router.openFleet(.connection) } label: {
                    HStack(spacing: 5) {
                        ConnectionBadge(size: 7)
                        Image(systemName: "gearshape")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(settingsSelected ? Color.accentColor : .secondary)
                        Text("설정 · CLI")
                            .font(.caption.weight(settingsSelected ? .semibold : .medium))
                            .foregroundStyle(settingsSelected ? Color.accentColor : .secondary)
                            .lineLimit(1)
                            .minimumScaleFactor(0.9)
                    }
                    .padding(.horizontal, 6)
                    .padding(.vertical, 4)
                    .background(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .fill(settingsSelected ? Color.accentColor.opacity(0.14) : Color.clear)
                    )
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .help("설정 · CLI · 연결 (\(AppSection.fleet.shortcutLabel)) · \(store.connection.label)")
                .desktopHoverHighlight(cornerRadius: 7)

                Spacer(minLength: 4)

                Button(action: openPairing) {
                    Image(systemName: "qrcode")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                        .frame(width: 24, height: 22)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .fixedSize()
                .help("iPhone 연결 (⇧⌘P)")
                .accessibilityLabel("iPhone 연결")
                .desktopHoverHighlight(cornerRadius: 6)

                Button { router.showQuickOpen = true } label: {
                    HStack(spacing: 2) {
                        Image(systemName: "command").font(.caption2)
                        Text("K").font(.caption2.monospaced().weight(.semibold))
                    }
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 6).padding(.vertical, 3)
                    .background(Color.primary.opacity(0.07), in: .rect(cornerRadius: 6))
                }
                .buttonStyle(.plain)
                .fixedSize()
                .help("빠른 열기 (⌘K)")
                .accessibilityLabel("빠른 열기")
                .desktopHoverHighlight(cornerRadius: 6)
            }
            .padding(.horizontal, 10).padding(.top, 2).padding(.bottom, 8)
        }
        .background(.bar)
    }

    private func openPairing() {
        if let open = openMacPairingSheet { open() } else { router.showPairing = true }
    }

    private func countBadge(_ n: Int, tint: Color) -> some View {
        Text(n > 99 ? "99+" : "\(n)")
            .font(.caption2.weight(.bold)).monospacedDigit()
            .foregroundStyle(.white)
            .padding(.horizontal, 6).padding(.vertical, 1)
            .background(Capsule().fill(tint))
            .contentTransition(.numericText())
    }

    // MARK: Data

    private var visibleSessions: [DevSession] {
        let q = search.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return dev.sessions.filter { s in
            guard !dev.org.isArchived(s.id) else { return false }
            guard !q.isEmpty else { return true }
            return s.title.lowercased().contains(q)
                || s.repoName.lowercased().contains(q)
                || (s.branch ?? "").lowercased().contains(q)
                || s.lastLine.lowercased().contains(q)
        }
    }

    /// Root trees where the main session or any subsession is working, newest activity first.
    private var workingTree: DevTree {
        DevTree.workingTrees(in: visibleSessions)
    }

    /// All non-working root trees (pinned roots lifted to the top).
    private func nonWorkingTree(excluding workingIds: Set<String>) -> DevTree {
        let remaining = visibleSessions.filter { !workingIds.contains($0.id) }
        let tree = DevTree(remaining)
        let pinned = tree.roots.filter { dev.org.isPinned($0.id) }
        let rest = tree.roots.filter { !dev.org.isPinned($0.id) }
        return DevTree(roots: pinned + rest)
    }

    private var inboxCount: Int {
        dev.attentionCount + store.approvalCount
    }
}

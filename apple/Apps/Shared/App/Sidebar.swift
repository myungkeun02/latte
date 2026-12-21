import SwiftUI
import StudioCore

/// Linear-style session-first developer sidebar for Mac & iPad SplitRoot:
/// - Top: prominent `+ 새 세션` CTA, compact 라떼 & always-visible `확인 필요` rows, collapsible search (`⌘F`)
/// - Middle: full Dev Session Tree (`작업 중` + `세션`, default-collapsed with `>` chevrons)
/// - Bottom: ultra-clean single-row footer (connection dot + Settings + QR + `⌘K`, zero duplicate usage bar)
struct AppSidebar: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.openWindow) private var openWindow
    @Environment(\.supportsMultiWindow) private var supportsMultiWindow
    @Environment(\.openMacPairingSheet) private var openMacPairingSheet
    #if os(macOS)
    @Environment(\.openSettings) private var openSettings
    #endif

    @State private var expandedWorking: Set<String> = []
    @State private var expandedSessions: Set<String> = []
    @State private var showSearch = false
    @State private var search = ""
    @State private var pendingDeleteSession: DevSession?
    @State private var archivedUndo: (id: String, title: String)?
    @State private var undoTask: Task<Void, Never>?
    @FocusState private var searchFocused: Bool

    var body: some View {
        VStack(spacing: 0) {
            topControls
            Divider().opacity(0.6)
            sessionTreeList
            if let undo = archivedUndo {
                undoArchiveBar(undo)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
            footer
        }
        .navigationTitle("Latte")
        .animation(.snappy(duration: 0.18), value: showSearch)
        .animation(.snappy(duration: 0.18), value: archivedUndo?.id)
        .onChange(of: router.searchTrigger) { _, _ in
            if router.section == .dev {
                withAnimation(.snappy(duration: 0.18)) { showSearch = true }
                searchFocused = true
            }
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
        VStack(spacing: 6) {
            Button {
                Haptics.tap()
                router.openNewDevSession()
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "plus").font(.subheadline.weight(.bold))
                    Text("새 세션").font(.subheadline.weight(.semibold)).lineLimit(1)
                    Spacer(minLength: 4)
                    Text("⌘N").font(.caption2.monospaced()).opacity(0.75).fixedSize()
                }
                .padding(.horizontal, 8).padding(.vertical, 6)
                .frame(maxWidth: .infinity)
                .contentShape(.rect)
            }
            .buttonStyle(.glassProminent)
            .help("새 개발 세션 시작 (⌘N)")

            latteShortcutRow
            inboxShortcutRow

            if showSearch {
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
                            collapseSearch()
                            return .handled
                        }
                    Button {
                        if !search.isEmpty { search = "" } else { collapseSearch() }
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .frame(width: 20, height: 20)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .help(search.isEmpty ? "검색 닫기" : "검색어 지우기")
                    .accessibilityLabel(search.isEmpty ? "검색 닫기" : "검색 지우기")
                }
                .padding(.leading, 9).padding(.trailing, 4).padding(.vertical, 5)
                .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: StudioRadius.control, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: StudioRadius.control, style: .continuous)
                        .strokeBorder(searchFocused ? Color.accentColor.opacity(0.45) : Color.primary.opacity(0.08), lineWidth: searchFocused ? 1 : 0.5)
                )
                .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 10)
        .padding(.bottom, 8)
    }

    private func collapseSearch() {
        search = ""
        searchFocused = false
        withAnimation(.snappy(duration: 0.18)) { showSearch = false }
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
                LatteAvatar(size: 20, thinking: store.latteTyping)
                Text(assistantName)
                    .font(.callout.weight(selected ? .semibold : .medium))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                if store.latteTyping {
                    Text("생각 중…").font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer(minLength: 4)
                if unread > 0 { StudioBadge(text: unread > 99 ? "99+" : "\(unread)", tint: .accentColor, filled: true) }
            }
            .padding(.horizontal, 8).padding(.vertical, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(sidebarSelectionBackground(selected: selected))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .desktopHoverHighlight(cornerRadius: StudioRadius.control)
        .help("\(assistantName) 컨트롤 타워 (⌘1)")
        .contextMenu { sectionMenu(.latte) }
    }

    private var inboxShortcutRow: some View {
        let selected = router.section == .inbox
        let hasItems = inboxCount > 0
        return Button {
            Haptics.tap()
            router.openInbox()
        } label: {
            HStack(spacing: 8) {
                Image(systemName: hasItems ? "hand.raised.fill" : "tray")
                    .font(.callout.weight(.medium))
                    .foregroundStyle(hasItems ? .orange : (selected ? Color.accentColor : .secondary))
                    .frame(width: 20)
                Text("확인 필요")
                    .font(.callout.weight(selected ? .semibold : .medium))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if hasItems {
                    StudioBadge(text: inboxCount > 99 ? "99+" : "\(inboxCount)", tint: .orange, filled: true)
                }
            }
            .padding(.horizontal, 8).padding(.vertical, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(sidebarSelectionBackground(selected: selected, tint: hasItems ? .orange : .accentColor))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .desktopHoverHighlight(cornerRadius: StudioRadius.control)
        .help(hasItems ? "확인 필요 \(inboxCount)건 (⌘3)" : "확인 필요 (⌘3)")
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
                            .font(.caption).foregroundStyle(.secondary)
                            .listRowBackground(Color.clear)
                    }
                } else {
                    ForEach(idle.rows(collapsed: search.isEmpty ? idle.parentIds.subtracting(expandedSessions) : [])) { row in
                        sessionRow(row, isWorkingSection: false)
                    }
                }
                if dev.nextCursor != nil {
                    HStack { Spacer(); ProgressView().controlSize(.small); Spacer() }
                        .listRowBackground(Color.clear)
                        .onAppear { Task { await dev.loadMore() } }
                }
            } header: {
                HStack(spacing: 6) {
                    Text(search.isEmpty ? "세션" : "검색 결과")
                    if !idle.roots.isEmpty {
                        Text("\(idle.roots.count)").monospacedDigit().foregroundStyle(.tertiary)
                    }
                    Spacer()
                    Button {
                        if showSearch {
                            collapseSearch()
                        } else {
                            withAnimation(.snappy(duration: 0.18)) { showSearch = true }
                            searchFocused = true
                        }
                    } label: {
                        Image(systemName: "magnifyingglass")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(showSearch ? Color.accentColor : .secondary)
                    }
                    .buttonStyle(.plain)
                    .help("세션 찾기 (⌘F)")
                    .accessibilityLabel("세션 찾기")

                    Button { router.openDevList() } label: {
                        Image(systemName: "house")
                            .font(.caption2)
                            .foregroundStyle(router.section == .dev && router.devSession == nil ? Color.accentColor : .secondary)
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
                                Image(systemName: "pin.fill").font(.system(size: 8)).foregroundStyle(.orange)
                            }
                            Text(s.title)
                                .font(row.isSubsession ? .caption : .callout.weight(selected ? .semibold : .regular))
                                .foregroundStyle(row.isSubsession ? .secondary : .primary)
                                .lineLimit(1).truncationMode(.tail)
                        }
                        if !row.isSubsession {
                            let subtitle = sessionSubtitle(s)
                            if !subtitle.isEmpty {
                                Text(subtitle).font(.caption2).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail)
                            }
                        }
                    }
                    .layoutPriority(1)
                    Spacer(minLength: 4)
                    if askCount > 0 {
                        Image(systemName: "questionmark.bubble.fill").font(.caption2).foregroundStyle(.teal)
                            .help("응답 대기 중인 질문 \(askCount)건")
                    }
                    if row.collapsed {
                        if row.workingBelowCount > 0 {
                            StudioBadge(text: "+\(row.workingBelowCount)", tint: .green)
                                .help("하위 세션 \(row.childCount)개 중 \(row.workingBelowCount)개 작업 중")
                        } else if row.childCount > 0 {
                            StudioBadge(text: "\(row.childCount)", tint: .secondary)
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
        .desktopHoverHighlight(cornerRadius: StudioRadius.control)
        .listRowBackground(sidebarSelectionBackground(selected: selected).padding(.horizontal, 4))
        .contextMenu { sessionMenu(s) }
    }

    private func sessionSubtitle(_ s: DevSession) -> String {
        var parts: [String] = []
        if !s.repoName.isEmpty { parts.append(s.repoName) }
        if let b = s.branch, !b.isEmpty, b != "main" { parts.append(b) }
        return parts.joined(separator: " · ")
    }

    private func sidebarSelectionBackground(selected: Bool, tint: Color = .accentColor) -> some View {
        let shape = RoundedRectangle(cornerRadius: StudioRadius.control, style: .continuous)
        return shape
            .fill(selected ? tint.opacity(0.14) : .clear)
            .overlay(shape.strokeBorder(selected ? tint.opacity(0.24) : .clear, lineWidth: 0.75))
            .overlay(alignment: .leading) {
                if selected {
                    RoundedRectangle(cornerRadius: 2).fill(tint).frame(width: 3).padding(.vertical, 5)
                }
            }
    }

    @ViewBuilder
    private func disclosure(_ row: DevTree.Row, isWorkingSection: Bool) -> some View {
        if row.childCount > 0 {
            Button {
                withAnimation(.snappy) {
                    if isWorkingSection {
                        if expandedWorking.contains(row.id) { expandedWorking.remove(row.id) } else { expandedWorking.insert(row.id) }
                    } else {
                        if expandedSessions.contains(row.id) { expandedSessions.remove(row.id) } else { expandedSessions.insert(row.id) }
                    }
                }
            } label: {
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                    .rotationEffect(.degrees(row.collapsed ? 0 : 90))
                    .frame(width: 12, height: 18).contentShape(.rect)
            }
            .buttonStyle(.plain)
            .help(row.collapsed ? "하위 세션 \(row.childCount)개 펼치기" : "하위 세션 접기")
            .accessibilityLabel(row.collapsed ? "하위 세션 펼치기" : "하위 세션 접기")
        } else {
            Color.clear.frame(width: 12, height: 18)
        }
    }

    @ViewBuilder
    private func statusIndicator(_ s: DevSession, rolledUpWorking: Bool) -> some View {
        let phase = s.phase()
        let effectiveWorking = rolledUpWorking && phase == .idle
        if effectiveWorking || phase != .idle {
            Group {
                if effectiveWorking || phase == .working {
                    Image(systemName: "circle.fill").font(.system(size: 6)).foregroundStyle(.green)
                        .symbolEffect(.pulse, options: .repeating)
                } else {
                    switch phase {
                    case .needsYou: Image(systemName: "hand.raised.fill").font(.caption2).foregroundStyle(.orange)
                    case .waitingOnWork: ProgressView().controlSize(.mini)
                    case .rateLimited: Image(systemName: "hourglass").font(.caption2).foregroundStyle(.orange)
                    case .failed: Image(systemName: "exclamationmark.circle.fill").font(.caption2).foregroundStyle(.red)
                    case .working, .idle: EmptyView()
                    }
                }
            }
            .frame(minWidth: 10)
            .help(effectiveWorking ? "하위 세션 작업 중" : phase.label)
            .accessibilityLabel(effectiveWorking ? "하위 세션 작업 중" : phase.label)
        }
    }

    // MARK: Context Menus & Archive Undo

    @ViewBuilder
    private func sectionMenu(_ s: AppSection) -> some View {
        if supportsMultiWindow {
            Button("새 창에서 열기", systemImage: "macwindow.badge.plus") {
                openWindow(id: "detached", value: s == .latte ? DetachedWindowTarget.room("") : .section(s.rawValue))
            }
        }
        Button("링크 복사", systemImage: "link") { Clipboard.copy("axstudio://\(s.rawValue)") }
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
        Button("보관하기", systemImage: "archivebox") { archiveSession(s) }
        Divider()
        Button("링크 복사", systemImage: "link") { Clipboard.copy(DetachedWindowTarget.devSession(s.id).deepLinkURL) }
        if s.canStop {
            Button("멈추기", systemImage: "stop.fill") { Task { await dev.stop(s.id) } }
        }
        if s.deletable == true {
            Button("지우기", systemImage: "trash", role: .destructive) { pendingDeleteSession = s }
        }
    }

    private func archiveSession(_ s: DevSession) {
        if router.devSession == s.id { router.devSession = nil }
        let label = s.title.isEmpty ? "세션" : s.title
        Task { await dev.archive([s.id], true) }
        undoTask?.cancel()
        archivedUndo = (s.id, label)
        store.toast = "‘\(label)’ 보관됨"
        undoTask = Task {
            try? await Task.sleep(for: .seconds(5))
            guard !Task.isCancelled else { return }
            archivedUndo = nil
        }
    }

    private func undoArchiveBar(_ undo: (id: String, title: String)) -> some View {
        HStack(spacing: 6) {
            Text("보관됨: \(undo.title)")
                .font(.caption2).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail)
            Spacer(minLength: 4)
            Button("되돌리기") {
                undoTask?.cancel()
                archivedUndo = nil
                Task { await dev.archive([undo.id], false) }
            }
            .font(.caption2.weight(.semibold))
            .buttonStyle(.bordered)
            .controlSize(.mini)
        }
        .padding(.horizontal, 10).padding(.vertical, 6)
        .background(.background.secondary)
        .overlay(alignment: .top) { Divider().opacity(0.6) }
    }

    // MARK: Footer (Zero duplicate usage bar — single clean chrome row)

    private var footer: some View {
        let settingsSelected = router.section == .fleet
        return VStack(spacing: 0) {
            Divider().opacity(0.6)
            HStack(spacing: 4) {
                Button {
                    #if os(macOS)
                    openSettings()
                    #else
                    router.openFleet(.connection)
                    #endif
                } label: {
                    HStack(spacing: 5) {
                        ConnectionBadge(size: 7)
                        Image(systemName: "gearshape")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(settingsSelected ? Color.accentColor : .secondary)
                        Text("설정")
                            .font(.caption.weight(settingsSelected ? .semibold : .medium))
                            .foregroundStyle(settingsSelected ? Color.accentColor : .secondary)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 6).padding(.vertical, 4)
                    .background(
                        RoundedRectangle(cornerRadius: StudioRadius.control, style: .continuous)
                            .fill(settingsSelected ? Color.accentColor.opacity(0.14) : Color.clear)
                    )
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                #if os(macOS)
                .help("설정 열기 (⌘,) · \(store.connection.label)")
                #else
                .help("설정 · CLI · 연결 (\(AppSection.fleet.shortcutLabel)) · \(store.connection.label)")
                #endif
                .desktopHoverHighlight(cornerRadius: StudioRadius.control)

                Spacer(minLength: 4)

                Button(action: openPairing) {
                    Image(systemName: "qrcode")
                        .font(.caption.weight(.medium)).foregroundStyle(.secondary)
                        .frame(width: 24, height: 22).contentShape(.rect)
                }
                .buttonStyle(.plain).fixedSize()
                .help("iPhone 연결 (⇧⌘P)").accessibilityLabel("iPhone 연결")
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
                .buttonStyle(.plain).fixedSize()
                .help("빠른 열기 (⌘K)").accessibilityLabel("빠른 열기")
                .desktopHoverHighlight(cornerRadius: 6)
            }
            .padding(.horizontal, 10).padding(.vertical, 6)
        }
        .background(.bar)
    }

    private func openPairing() {
        if let open = openMacPairingSheet { open() } else { router.showPairing = true }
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

    private var workingTree: DevTree { DevTree.workingTrees(in: visibleSessions) }

    private func nonWorkingTree(excluding workingIds: Set<String>) -> DevTree {
        let tree = DevTree(visibleSessions.filter { !workingIds.contains($0.id) })
        let pinned = tree.roots.filter { dev.org.isPinned($0.id) }
        let rest = tree.roots.filter { !dev.org.isPinned($0.id) }
        return DevTree(roots: pinned + rest)
    }

    private var inboxCount: Int { dev.attentionCount + store.approvalCount }
}

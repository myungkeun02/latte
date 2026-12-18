import SwiftUI
import StudioCore

/// ⌘K Quick Open / Command Palette for iPad and Mac: jump straight to any screen, room, dev session, or action.
struct QuickOpenSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.dismiss) private var dismiss
    @Environment(\.supportsMultiWindow) private var supportsMultiWindow
    var canToggleSidebar: Bool = true
    var canToggleInspector: Bool = true
    var canRefresh: Bool = true
    var onOpenNewWindow: ((DetachedWindowTarget) -> Void)?
    var onNavigate: ((QuickOpenItem.Destination) -> Bool)?

    @State private var query = ""
    @State private var selectedIndex = 0
    @State private var results: [QuickOpenItem] = []
    @FocusState private var queryFocused: Bool

    private var trimmedQuery: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// Lightweight fingerprint of inputs affecting Quick Open results so live session renames,
    /// unread count updates, and "확인 필요" badges refresh while the palette stays open.
    private var refreshSignature: Int {
        var h = Hasher()
        h.combine(query)
        h.combine(store.approvalCount)
        h.combine(store.unread(""))
        h.combine(dev.attentionCount)
        h.combine(canToggleSidebar)
        h.combine(canToggleInspector)
        h.combine(canRefresh)
        h.combine(dev.sessions.count)
        for s in dev.sessions {
            h.combine(s.id)
            h.combine(s.title)
            h.combine(s.updatedAt)
            h.combine(s.waiting?.id)
        }
        return h.finalize()
    }

    private func refreshResults() {
        results = QuickOpenEngine.items(
            query: query,
            capabilities: store.capabilities,
            // Dev-only shell: sections, agent sessions and actions (team rooms are not listed).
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
        if selectedIndex >= results.count { selectedIndex = max(0, results.count - 1) }
    }

    var body: some View {
        let items = results
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "magnifyingglass")
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(.secondary)
                TextField("화면·세션·동작 이름으로 찾기", text: $query)
                    .font(.title3)
                    .textFieldStyle(.plain)
                    .focused($queryFocused)
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    #endif
                    .onSubmit { activateSelected(in: items) }
                    .onKeyPress(.return, phases: .down) { press in
                        handleOptionReturn(press, in: items)
                    }
                if !query.isEmpty {
                    Button { query = "" } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(.secondary)
                            .frame(width: 22, height: 22)
                            .contentShape(.rect)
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
                ContentUnavailableView("일치하는 항목이 없어요", systemImage: "magnifyingglass",
                                       description: Text("세션 제목, 저장소 이름이나 영문 별칭(dev, inbox, fleet, usage 등)으로 찾아보세요."))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 4) {
                            ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
                                // When query is empty, items are grouped by category; during active search,
                                // results are ranked purely by relevance so suppress repeating headers.
                                if trimmedQuery.isEmpty && (idx == 0 || items[idx - 1].category != item.category) {
                                    Text(item.category.rawValue)
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(.secondary)
                                        .padding(.horizontal, 12)
                                        .padding(.top, idx == 0 ? 8 : 14)
                                        .padding(.bottom, 2)
                                }
                                Button { activate(item) } label: {
                                    row(item, selected: idx == selectedIndex)
                                }
                                .buttonStyle(.plain)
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
                if supportsMultiWindow && onOpenNewWindow != nil {
                    keyHint("⌥↩", "새 창")
                }
                Spacer()
                Text("\(items.count)개")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 16).padding(.vertical, 9)
            .background(.bar)
        }
        #if os(macOS)
        .frame(minWidth: 460, idealWidth: 560, minHeight: 420, idealHeight: 500)
        #else
        .frame(maxWidth: .infinity, minHeight: 460, maxHeight: .infinity)
        .presentationSizing(.form)
        #endif
        .onAppear {
            refreshResults()
            queryFocused = true
        }
        .onChange(of: query) { _, _ in
            selectedIndex = 0
        }
        .onChange(of: refreshSignature) { _, _ in
            refreshResults()
        }
        .onKeyPress(.downArrow) {
            guard !items.isEmpty else { return .ignored }
            selectedIndex = min(items.count - 1, selectedIndex + 1)
            return .handled
        }
        .onKeyPress(.upArrow) {
            guard !items.isEmpty else { return .ignored }
            selectedIndex = max(0, selectedIndex - 1)
            return .handled
        }
        .onKeyPress(.escape) {
            dismiss()
            return .handled
        }
        // Plain Return is handled solely by TextField.onSubmit (safe for Korean IME composition);
        // Option+Return opens the selected destination in a secondary window.
        .onKeyPress(.return, phases: .down) { press in
            handleOptionReturn(press, in: items)
        }
    }

    private func row(_ item: QuickOpenItem, selected: Bool) -> some View {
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
                    : [item.category.rawValue, item.subtitle].compactMap { $0 }.joined(separator: " · ")
                if let sub = subText {
                    Text(sub)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 8)
            if let badge = item.badge {
                Pill(text: badge, tint: item.urgent ? .orange : .accentColor)
            }
            if let hint = item.shortcutHint {
                Text(hint)
                    .font(.caption2.monospaced().weight(.semibold))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 6).padding(.vertical, 2)
                    .background(Color.primary.opacity(0.06), in: .rect(cornerRadius: 6))
            }
        }
        .padding(.horizontal, 10).padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(selected ? Color.accentColor.opacity(0.14) : Color.clear)
        )
        .desktopHoverHighlight(cornerRadius: 10)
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

    private func activateSelected(in items: [QuickOpenItem]) {
        guard items.indices.contains(selectedIndex) else { return }
        activate(items[selectedIndex])
    }

    private func handleOptionReturn(_ press: KeyPress, in items: [QuickOpenItem]) -> KeyPress.Result {
        guard press.modifiers.contains(.option),
              items.indices.contains(selectedIndex),
              let openNew = onOpenNewWindow,
              let target = detachedTarget(for: items[selectedIndex]) else { return .ignored }
        openNew(target)
        dismiss()
        return .handled
    }

    private func detachedTarget(for item: QuickOpenItem) -> DetachedWindowTarget? {
        switch item.destination {
        case .room(let id): .room(id)
        case .devSession(let id): .devSession(id)
        case .section(let key): .section(key)
        case .action: nil
        }
    }

    private func activate(_ item: QuickOpenItem) {
        if let onNavigate, onNavigate(item.destination) {
            dismiss()
            return
        }
        Self.apply(item.destination, router: router, onOpenNewWindow: onOpenNewWindow)
        dismiss()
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

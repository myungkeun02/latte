import SwiftUI
import StudioCore

/// Mac / iPad sidebar: 개발 and 라떼 up top, 확인 필요 below, then the live "작업 중" session trees for one-click jumps.
/// 플릿 & 사용량 stays one tap away through ⌘4, the mini usage line and the connection status in the footer.
struct AppSidebar: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.openWindow) private var openWindow
    @Environment(\.supportsMultiWindow) private var supportsMultiWindow
    @Environment(\.usageSceneId) private var usageSceneId
    @Environment(\.openMacPairingSheet) private var openMacPairingSheet
    @Binding var selection: AppSection?
    /// Main sessions whose subsessions are unfolded; every working tree starts collapsed.
    @State private var expandedWorking: Set<String> = []

    /// Top navigation, primary first.
    private static let primarySections: [AppSection] = [.dev, .latte]

    var body: some View {
        VStack(spacing: 0) {
            List(selection: $selection) {
                Section {
                    ForEach(Self.primarySections) { s in
                        sectionRow(s)
                    }
                    inboxRow
                }

                let tree = workingTree
                if !tree.roots.isEmpty {
                    Section {
                        ForEach(tree.rows(collapsed: tree.parentIds.subtracting(expandedWorking))) { row in
                            workingRow(row)
                        }
                    } header: {
                        Text("작업 중 \(tree.roots.count)").monospacedDigit()
                    }
                }
            }
            .listStyle(.sidebar)
            .animation(.snappy, value: expandedWorking)

            footer
        }
        .navigationTitle("AX DevStudio")
    }

    // MARK: Navigation rows

    private func sectionRow(_ s: AppSection) -> some View {
        HStack(spacing: 8) {
            Label(s == .latte ? (store.status?.assistant?.name ?? s.title) : s.title, systemImage: s.symbol)
            Spacer(minLength: 4)
            let n = badge(s)
            if n > 0 {
                countBadge(n, tint: badgeTint(s))
            }
        }
        .tag(s)
        .help("\(s.title) (\(s.shortcutLabel))")
        .contextMenu { sectionMenu(s) }
    }

    /// 확인 필요: an orange count when something waits for the owner, a quiet row otherwise.
    private var inboxRow: some View {
        let n = badge(.inbox)
        return HStack(spacing: 8) {
            Label(AppSection.inbox.title, systemImage: n > 0 ? AppSection.inbox.symbol : "tray")
                .foregroundStyle(n > 0 ? Color.primary : Color.secondary)
            Spacer(minLength: 4)
            if n > 0 {
                countBadge(n, tint: .orange)
            }
        }
        .tag(AppSection.inbox)
        .help(n > 0 ? "\(AppSection.inbox.title) \(n)건 (\(AppSection.inbox.shortcutLabel))" : "확인할 항목 없음 (\(AppSection.inbox.shortcutLabel))")
        .contextMenu { sectionMenu(.inbox) }
    }

    private func countBadge(_ n: Int, tint: Color) -> some View {
        Text(n > 99 ? "99+" : "\(n)")
            .font(.caption2.weight(.bold)).monospacedDigit()
            .foregroundStyle(.white)
            .padding(.horizontal, 6).padding(.vertical, 1)
            .background(Capsule().fill(tint))
            .contentTransition(.numericText())
    }

    @ViewBuilder
    private func sectionMenu(_ s: AppSection) -> some View {
        if s == .dev {
            Button("새 개발 세션", systemImage: "plus.circle") { router.openNewDevSession() }
        }
        if supportsMultiWindow {
            Button("새 창에서 열기", systemImage: "macwindow.badge.plus") {
                openWindow(id: "detached", value: s == .latte ? DetachedWindowTarget.room("") : .section(s.rawValue))
            }
        }
        Button("링크 복사", systemImage: "link") {
            Clipboard.copy("axstudio://\(s.rawValue)")
        }
    }

    // MARK: 작업 중

    private func workingRow(_ row: DevTree.Row) -> some View {
        let s = row.session
        let selected = router.section == .dev && router.devSession == s.id
        return HStack(spacing: 6) {
            disclosure(row)
            Button { router.openDev(s.id) } label: {
                HStack(spacing: 7) {
                    AgentLogo(vendor: s.vendor, size: row.isSubsession ? 13 : 16)
                    VStack(alignment: .leading, spacing: 0) {
                        Text(s.title)
                            .font(row.isSubsession ? .caption : .callout)
                            .foregroundStyle(row.isSubsession ? .secondary : .primary)
                            .lineLimit(1)
                        if !row.isSubsession, !s.repoName.isEmpty {
                            Text([s.repoName, s.branch].compactMap { $0 }.joined(separator: " · "))
                                .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                    Spacer(minLength: 4)
                    if row.collapsed, row.workingBelowCount > 0 {
                        Text("+\(row.workingBelowCount)")
                            .font(.caption2.weight(.semibold)).monospacedDigit()
                            .foregroundStyle(.green)
                            .help("하위 세션 \(row.workingBelowCount)개 작업 중")
                    }
                    statusIndicator(s)
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
        }
        .padding(.leading, CGFloat(row.depth) * 14)
        .listRowBackground(
            RoundedRectangle(cornerRadius: 8)
                .fill(Color.accentColor.opacity(selected ? 0.14 : 0))
                .padding(.horizontal, 6)
        )
        .contextMenu { sessionMenu(s) }
    }

    /// Chevron on a main session with subsessions; a matching spacer keeps titles aligned elsewhere.
    @ViewBuilder
    private func disclosure(_ row: DevTree.Row) -> some View {
        if row.childCount > 0 {
            Button {
                withAnimation(.snappy) {
                    if expandedWorking.contains(row.id) {
                        expandedWorking.remove(row.id)
                    } else {
                        expandedWorking.insert(row.id)
                    }
                }
            } label: {
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .rotationEffect(.degrees(row.collapsed ? 0 : 90))
                    .frame(width: 12, height: 16)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .help(row.collapsed ? "하위 세션 \(row.childCount)개 펼치기" : "하위 세션 접기")
            .accessibilityLabel(row.collapsed ? "하위 세션 펼치기" : "하위 세션 접기")
        } else {
            Color.clear.frame(width: 12, height: 16)
        }
    }

    /// Live state at a glance: pulsing green dot while a turn runs, a mini spinner while background work goes on.
    private func statusIndicator(_ s: DevSession) -> some View {
        let phase = s.phase()
        return Group {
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
                Circle().fill(Color.secondary.opacity(0.4)).frame(width: 6, height: 6)
            }
        }
        .frame(minWidth: 12)
        .help(phase.label)
        .accessibilityLabel(phase.label)
    }

    @ViewBuilder
    private func sessionMenu(_ s: DevSession) -> some View {
        if supportsMultiWindow {
            Button("새 창에서 열기", systemImage: "macwindow.badge.plus") {
                openWindow(id: "detached", value: DetachedWindowTarget.devSession(s.id))
            }
        }
        Button("링크 복사", systemImage: "link") {
            Clipboard.copy(DetachedWindowTarget.devSession(s.id).deepLinkURL)
        }
    }

    // MARK: Footer

    private var footer: some View {
        VStack(spacing: 0) {
            Divider()
            SidebarMiniUsageBar { router.openUsage(inScene: usageSceneId) }
                .padding(.horizontal, 14).padding(.top, 7).padding(.bottom, 3)
            HStack(spacing: 6) {
                Button { router.openFleet(.connection) } label: {
                    HStack(spacing: 6) {
                        ConnectionBadge(size: 7)
                        Text(store.connection.label)
                            .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .help("플릿 & 연결 (\(AppSection.fleet.shortcutLabel))")

                Spacer(minLength: 4)

                Button(action: openPairing) {
                    Image(systemName: "qrcode")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                        .frame(width: 22, height: 20)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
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
                .help("빠른 열기 (⌘K)")
                .accessibilityLabel("빠른 열기")
                .desktopHoverHighlight(cornerRadius: 6)
            }
            .padding(.horizontal, 14).padding(.top, 3).padding(.bottom, 8)
        }
        .background(.bar)
    }

    private func openPairing() {
        if let open = openMacPairingSheet { open() } else { router.showPairing = true }
    }

    // MARK: Data

    /// Root trees where the main session or any subsession is working, newest activity first.
    private var workingTree: DevTree {
        DevTree.workingTrees(in: dev.sessions.filter { !dev.org.isArchived($0.id) })
    }

    private func badge(_ s: AppSection) -> Int {
        switch s {
        case .latte: store.unread("")
        case .dev: dev.running.count
        case .inbox: dev.attentionCount + store.approvalCount
        case .fleet: fleetWarnings
        }
    }

    private func badgeTint(_ s: AppSection) -> Color {
        switch s {
        case .inbox, .fleet: .orange
        case .dev: .green
        case .latte: .accentColor
        }
    }

    private var fleetWarnings: Int {
        let offline = dev.hosts.filter { !$0.online }.count
        let anomalies = dev.usageSnapshot?.anomalies.count ?? 0
        return offline + anomalies
    }
}

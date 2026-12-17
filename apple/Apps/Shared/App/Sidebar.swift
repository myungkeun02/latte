import SwiftUI
import StudioCore

/// Mac / iPad sidebar: the four sections, then live agent sessions for one-click jumps.
struct AppSidebar: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.openWindow) private var openWindow
    @Environment(\.supportsMultiWindow) private var supportsMultiWindow
    @Binding var selection: AppSection?

    var body: some View {
        VStack(spacing: 0) {
            List(selection: $selection) {
                Section {
                    ForEach(AppSection.allCases) { s in
                        sectionRow(s)
                    }
                }

                let live = liveSessions
                if !live.isEmpty {
                    Section("진행 중인 세션") {
                        ForEach(live) { s in
                            sessionRow(s)
                        }
                    }
                }
            }
            .listStyle(.sidebar)

            footer
        }
        .navigationTitle("AX DevStudio")
    }

    // MARK: Rows

    private func sectionRow(_ s: AppSection) -> some View {
        HStack(spacing: 8) {
            Label(s.id == AppSection.latte.id ? (store.status?.assistant?.name ?? s.title) : s.title, systemImage: s.symbol)
            Spacer(minLength: 4)
            let n = badge(s)
            if n > 0 {
                Text(n > 99 ? "99+" : "\(n)")
                    .font(.caption2.weight(.bold)).monospacedDigit()
                    .foregroundStyle(.white)
                    .padding(.horizontal, 6).padding(.vertical, 1)
                    .background(Capsule().fill(badgeTint(s)))
            }
        }
        .tag(s)
        .help("\(s.title) (\(s.shortcutLabel))")
        .contextMenu {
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
    }

    private func sessionRow(_ s: DevSession) -> some View {
        Button { router.openDev(s.id) } label: {
            HStack(spacing: 8) {
                AgentLogo(vendor: s.vendor, size: 16)
                VStack(alignment: .leading, spacing: 0) {
                    Text(s.title).font(.callout).lineLimit(1)
                    if !s.repoName.isEmpty {
                        Text([s.repoName, s.branch].compactMap { $0 }.joined(separator: " · "))
                            .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
                Spacer(minLength: 4)
                if s.phase() == .needsYou {
                    Image(systemName: "hand.raised.fill").font(.caption2).foregroundStyle(.orange)
                } else {
                    Circle().fill(.green).frame(width: 6, height: 6)
                }
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .contextMenu {
            if supportsMultiWindow {
                Button("새 창에서 열기", systemImage: "macwindow.badge.plus") {
                    openWindow(id: "detached", value: DetachedWindowTarget.devSession(s.id))
                }
            }
            Button("링크 복사", systemImage: "link") {
                Clipboard.copy(DetachedWindowTarget.devSession(s.id).deepLinkURL)
            }
        }
    }

    private var footer: some View {
        HStack(spacing: 8) {
            ConnectionBadge()
            Text(store.connection.label).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            Spacer(minLength: 4)
            Button { router.showQuickOpen = true } label: {
                HStack(spacing: 3) {
                    Image(systemName: "command").font(.caption2)
                    Text("K").font(.caption2.monospaced().weight(.semibold))
                }
                .foregroundStyle(.secondary)
                .padding(.horizontal, 6).padding(.vertical, 3)
                .background(Color.primary.opacity(0.07), in: .rect(cornerRadius: 6))
            }
            .buttonStyle(.plain)
            .help("빠른 열기 (⌘K)")
            .desktopHoverHighlight(cornerRadius: 6)
        }
        .padding(.horizontal, 14).padding(.vertical, 8)
        .background(.bar)
    }

    // MARK: Data

    /// Sessions needing the owner first, then working ones (capped so the sidebar stays calm).
    private var liveSessions: [DevSession] {
        let now = Date()
        return dev.sessions
            .filter { !dev.org.isArchived($0.id) }
            .compactMap { s -> (DevSession, Int)? in
                switch s.phase(now: now) {
                case .needsYou: (s, 0)
                case .working, .waitingOnWork: (s, 1)
                default: nil
                }
            }
            .sorted { ($0.1, $1.0.updatedAt) < ($1.1, $0.0.updatedAt) }
            .prefix(8)
            .map { $0.0 }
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

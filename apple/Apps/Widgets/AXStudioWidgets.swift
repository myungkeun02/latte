import WidgetKit
import SwiftUI
import ActivityKit
import AppIntents
import StudioCore

@main
struct AXWidgetsBundle: WidgetBundle {
    var body: some Widget {
        NeedsYouWidget()
        DevWidget()
        UsageLimitWidget()
        LatteWidget()
        AgentLiveActivity()
        OpenLatteControl()
        NeedsYouControl()
    }
}

// MARK: - Interactive Widget Intents (#43)

struct RefreshWidgetsIntent: AppIntent {
    static let title: LocalizedStringResource = "위젯 새로고침"
    static let description = IntentDescription("서버에서 최신 세션·승인·사용량 한도를 불러와요.")

    func perform() async throws -> some IntentResult {
        let snap = await SnapshotProvider.fresh()
        SharedSnapshot.write(snap)
        WidgetCenter.shared.reloadAllTimelines()
        return .result()
    }
}

struct ApproveCardWidgetIntent: AppIntent {
    static let title: LocalizedStringResource = "결정 카드 승인"
    static let description = IntentDescription("대기 중인 라떼 결정 카드를 위젯에서 바로 승인해요.")

    @Parameter(title: "Card ID")
    var cardId: String

    init() { self.cardId = "" }
    init(cardId: String) { self.cardId = cardId }

    func perform() async throws -> some IntentResult {
        guard !cardId.isEmpty, let config = CredentialStore.load() else { return .result() }
        let client = APIClient(config: config)
        let encoded = cardId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? cardId
        let _: OKResponse? = try? await client.post("cards/\(encoded)", json: ["decision": .string("approve")])
        let snap = await SnapshotProvider.fresh()
        SharedSnapshot.write(snap)
        WidgetCenter.shared.reloadAllTimelines()
        return .result()
    }
}

// MARK: - Deep links

enum WidgetLink {
    static let inbox = URL(string: "axstudio://inbox")!
    static let devList = URL(string: "axstudio://dev")!
    static let latte = URL(string: "axstudio://latte")!
    static let usage = URL(string: "axstudio://usage")!

    static func dev(_ id: String) -> URL {
        URL(string: "axstudio://dev/\(id.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "")") ?? devList
    }
}

func vendorOf(_ s: String) -> Vendor { Vendor.from(providerId: s) ?? .claude }

// MARK: - Data

struct SnapshotEntry: TimelineEntry {
    var date: Date
    var snapshot: SharedSnapshot
}

struct SnapshotProvider: TimelineProvider {
    func placeholder(in context: Context) -> SnapshotEntry { SnapshotEntry(date: .now, snapshot: .sample) }

    func getSnapshot(in context: Context, completion: @escaping (SnapshotEntry) -> Void) {
        completion(SnapshotEntry(date: .now, snapshot: context.isPreview ? .sample : (SharedSnapshot.current ?? .sample)))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<SnapshotEntry>) -> Void) {
        Task {
            let snap = await Self.fresh()
            let busy = snap.dev.contains { $0.status == "waiting" || $0.status == "running" || $0.status == "reviewing" }
            let next = Date.now.addingTimeInterval(busy ? 5 * 60 : 15 * 60)
            completion(Timeline(entries: [SnapshotEntry(date: .now, snapshot: snap)], policy: .after(next)))
        }
    }

    static func fresh() async -> SharedSnapshot {
        var snap = SharedSnapshot.current ?? .empty
        guard let config = CredentialStore.load() else { return snap }
        let client = APIClient(config: config)
        if let v: ApprovalsView = try? await client.view("approvals") {
            snap.approvalCount = v.cards.count
            snap.approvals = v.cards.sorted { $0.seq > $1.seq }.prefix(4).map {
                .init(id: $0.cardId ?? "\($0.seq)", title: $0.summary ?? "확인 요청", detail: $0.author?.name ?? "", amount: $0.amount?.formatted)
            }
        }
        if let d: DevStudioList = try? await client.view("devstudio", query: ["limit": "12"]) {
            let ranked = d.sessions.sorted { (rank($0), $0.updatedAt) > (rank($1), $1.updatedAt) }
            snap.dev = ranked.prefix(8).map { s in
                .init(id: s.id, title: s.title, vendor: s.vendor.rawValue, status: s.waiting != nil ? "waiting" : s.status,
                      repo: s.repoName, host: s.host, lastLine: s.waiting?.shortLine ?? s.displayLine, updatedAt: s.updatedAt)
            }
        }
        snap.updatedAt = .now
        return snap
    }

    private static func rank(_ s: DevSession) -> Int {
        if s.waiting != nil { return 2 }
        return s.isRunning ? 1 : 0
    }
}

extension SharedSnapshot {
    static let sample = SharedSnapshot(
        updatedAt: .now,
        approvals: [.init(id: "1", title: "릴리스 노트를 이대로 올릴까요?", detail: "라떼")],
        approvalCount: 1, unread: 2, lastLine: "web-api 테스트가 모두 통과했어요. 리뷰를 시작할까요?",
        dev: [
            .init(id: "a", title: "PTY 리사이즈 버그 고치기", vendor: "claude", status: "waiting", repo: "ax-devstudio", host: "local", lastLine: "Bash: pnpm test 실행 허용?", updatedAt: .now),
            .init(id: "b", title: "인증 미들웨어 리팩터링", vendor: "codex", status: "running", repo: "web-api", host: "local", lastLine: "Edit src/auth/session.ts", updatedAt: .now),
            .init(id: "c", title: "위젯 다크 모드 다듬기", vendor: "agy", status: "idle", repo: "ax-devstudio", host: "local", lastLine: "테스트 12개 통과", updatedAt: .now.addingTimeInterval(-900)),
        ]
    )

    var waitingDev: [DevItem] { dev.filter { $0.status == "waiting" } }
    var runningDev: [DevItem] { dev.filter { $0.status == "running" || $0.status == "reviewing" } }
    var needsYouCount: Int { waitingDev.count + approvalCount }
}

// MARK: - Usage Limit Widget Data (#43)

struct UsageLimitWidgetEntry: TimelineEntry {
    struct QuotaItem: Identifiable, Sendable {
        var id: String
        var vendor: Vendor
        var label: String
        var windowLabel: String
        var usedPercent: Int
        var resetCompact: String?
        var isBlocked: Bool
    }
    var date: Date
    var todayTokens: Double
    var items: [QuotaItem]

    static let sample = UsageLimitWidgetEntry(
        date: .now,
        todayTokens: 1_420_000,
        items: [
            QuotaItem(id: "claude-5h", vendor: .claude, label: "Claude", windowLabel: "5시간", usedPercent: 64, resetCompact: "2시간", isBlocked: false),
            QuotaItem(id: "codex-5h", vendor: .codex, label: "Codex", windowLabel: "5시간", usedPercent: 32, resetCompact: "4시간", isBlocked: false),
            QuotaItem(id: "claude-7d", vendor: .claude, label: "Claude", windowLabel: "주간", usedPercent: 48, resetCompact: "3일", isBlocked: false),
        ]
    )
}

struct UsageLimitProvider: TimelineProvider {
    func placeholder(in context: Context) -> UsageLimitWidgetEntry { .sample }

    func getSnapshot(in context: Context, completion: @escaping (UsageLimitWidgetEntry) -> Void) {
        if context.isPreview { completion(.sample); return }
        Task { completion(await Self.fetch()) }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<UsageLimitWidgetEntry>) -> Void) {
        Task {
            let entry = await Self.fetch()
            let next = Date.now.addingTimeInterval(10 * 60)
            completion(Timeline(entries: [entry], policy: .after(next)))
        }
    }

    static func fetch() async -> UsageLimitWidgetEntry {
        guard let config = CredentialStore.load() else { return UsageLimitWidgetEntry(date: .now, todayTokens: 0, items: []) }
        let client = APIClient(config: config)
        guard let j: JSONValue = try? await client.view("usage", query: ["period": "day"]) else {
            return UsageLimitWidgetEntry(date: .now, todayTokens: 0, items: [])
        }
        let report = UsageReport(j)
        let now = Date()
        var items: [UsageLimitWidgetEntry.QuotaItem] = []
        for acc in report.byAccount {
            let vendor = acc.matchedVendor ?? .claude
            for (idx, w) in acc.displayWindows.enumerated() {
                let reset = w.resetsAt.map { UsageFormat.compactResetCountdown(to: $0, now: now) }
                items.append(.init(
                    id: "\(acc.account)-\(idx)",
                    vendor: vendor,
                    label: vendor.label,
                    windowLabel: w.windowLabel,
                    usedPercent: w.roundedPercent,
                    resetCompact: reset,
                    isBlocked: w.alert.lowercased() == "blocked" || w.roundedPercent >= 100
                ))
            }
        }
        items.sort { ($0.isBlocked ? 1 : 0, $0.usedPercent) > ($1.isBlocked ? 1 : 0, $1.usedPercent) }
        return UsageLimitWidgetEntry(date: now, todayTokens: report.totalTokens, items: Array(items.prefix(4)))
    }
}

struct UsageLimitWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "ax.usage", provider: UsageLimitProvider()) { e in
            UsageLimitWidgetView(entry: e).containerBackground(.fill.tertiary, for: .widget)
        }
        .configurationDisplayName("사용량 · 한도")
        .description("5시간 · 주간 AI 모델 구독 한도와 오늘 토큰을 확인해요.")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryCircular, .accessoryRectangular])
    }
}

struct UsageLimitWidgetView: View {
    @Environment(\.widgetFamily) private var family
    var entry: UsageLimitWidgetEntry

    private func tint(for item: UsageLimitWidgetEntry.QuotaItem) -> Color {
        if item.isBlocked || item.usedPercent >= 90 { return .red }
        if item.usedPercent >= 70 { return .orange }
        return .green
    }

    var body: some View {
        let top = entry.items.first
        switch family {
        case .accessoryCircular:
            let pct = Double(top?.usedPercent ?? 0)
            Gauge(value: min(100, pct), in: 0...100) {
                Text(top?.label.prefix(3) ?? "한도")
            } currentValueLabel: {
                Text("\(Int(pct))%")
            }
            .gaugeStyle(.accessoryCircularCapacity)
            .widgetURL(WidgetLink.usage)
        case .accessoryRectangular:
            VStack(alignment: .leading, spacing: 2) {
                Label(top.map { "\($0.label) \($0.windowLabel) \($0.usedPercent)%" } ?? "사용량 한도", systemImage: "gauge.with.dots.needle.67percent")
                    .font(.headline).lineLimit(1)
                Text(entry.todayTokens > 0 ? "오늘 \(UsageFormat.compactTokens(entry.todayTokens)) tok" : "한도 정보 대기 중")
                    .font(.caption).lineLimit(1)
            }
            .widgetURL(WidgetLink.usage)
        case .systemSmall:
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Image(systemName: "gauge.with.dots.needle.67percent").foregroundStyle(top.map(tint(for:)) ?? .indigo)
                    Spacer()
                    Button(intent: RefreshWidgetsIntent()) {
                        Image(systemName: "arrow.clockwise").font(.caption2).foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
                if let top {
                    HStack(spacing: 5) {
                        AgentLogo(vendor: top.vendor, size: 16)
                        Text(top.label).font(.caption.weight(.semibold)).lineLimit(1)
                        Text(top.windowLabel).font(.caption2).foregroundStyle(.secondary)
                    }
                    Text(top.isBlocked ? "한도 도달" : "\(top.usedPercent)%")
                        .font(.system(size: 28, weight: .bold, design: .rounded)).monospacedDigit()
                        .foregroundStyle(tint(for: top))
                    ProgressView(value: Double(min(100, top.usedPercent)), total: 100)
                        .tint(tint(for: top))
                } else {
                    Text("한도 정보 없음").font(.caption).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                if entry.todayTokens > 0 {
                    Text("오늘 \(UsageFormat.compactTokens(entry.todayTokens)) tok")
                        .font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
                }
            }
            .widgetURL(WidgetLink.usage)
        default:
            VStack(alignment: .leading, spacing: 7) {
                HStack {
                    Label("5시간 · 7일 한도", systemImage: "gauge.with.dots.needle.67percent").font(.headline)
                    Spacer()
                    if entry.todayTokens > 0 {
                        Text("오늘 \(UsageFormat.compactTokens(entry.todayTokens))")
                            .font(.caption2.weight(.semibold)).monospacedDigit().foregroundStyle(.indigo)
                    }
                    Button(intent: RefreshWidgetsIntent()) {
                        Image(systemName: "arrow.clockwise").font(.caption2).foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
                if entry.items.isEmpty {
                    Text("에이전트가 실행되면 구독 한도와 오늘 토큰이 여기에 표시돼요.")
                        .font(.caption).foregroundStyle(.secondary)
                } else {
                    ForEach(entry.items.prefix(3)) { item in
                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 5) {
                                AgentLogo(vendor: item.vendor, size: 14)
                                Text(item.label).font(.caption.weight(.semibold)).lineLimit(1)
                                Text(item.windowLabel).font(.caption2).foregroundStyle(.secondary)
                                Spacer()
                                if let r = item.resetCompact {
                                    Text(r == "곧" ? "곧 리셋" : "\(r) 후").font(.caption2.monospacedDigit()).foregroundStyle(.tertiary)
                                }
                                Text(item.isBlocked ? "한도" : "\(item.usedPercent)%")
                                    .font(.caption.weight(.bold)).monospacedDigit().foregroundStyle(tint(for: item))
                            }
                            ProgressView(value: Double(min(100, item.usedPercent)), total: 100)
                                .tint(tint(for: item))
                        }
                    }
                }
                Spacer(minLength: 0)
            }
            .widgetURL(WidgetLink.usage)
        }
    }
}

// MARK: - 확인 필요 (Needs You — with interactive refresh & 1-tap approve)

struct NeedsYouWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "ax.approvals", provider: SnapshotProvider()) { e in
            NeedsYouWidgetView(entry: e).containerBackground(.fill.tertiary, for: .widget)
        }
        .configurationDisplayName("확인 필요")
        .description("권한 승인, 에이전트 질문, 결정 카드를 바로 확인하고 승인해요.")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryCircular, .accessoryRectangular, .accessoryInline])
    }
}

struct NeedsYouWidgetView: View {
    @Environment(\.widgetFamily) private var family
    var entry: SnapshotEntry

    var body: some View {
        let s = entry.snapshot
        let n = s.needsYouCount
        let first = s.waitingDev.first
        switch family {
        case .accessoryCircular:
            Gauge(value: Double(min(n, 10)), in: 0...10) {
                Image(systemName: "hand.raised.fill")
            } currentValueLabel: {
                Text("\(n)")
            }
            .gaugeStyle(.accessoryCircularCapacity)
            .widgetURL(WidgetLink.inbox)
        case .accessoryInline:
            Label(n == 0 ? "확인할 일 없음" : "확인 필요 \(n)건", systemImage: "hand.raised.fill")
                .widgetURL(WidgetLink.inbox)
        case .accessoryRectangular:
            VStack(alignment: .leading, spacing: 1) {
                Label("확인 필요 \(n)", systemImage: "hand.raised.fill").font(.headline)
                Text(first.map { "\($0.title) · \($0.lastLine)" } ?? s.approvals.first?.title ?? "기다리는 일이 없어요")
                    .font(.caption).lineLimit(2)
            }
            .widgetURL(first.map { WidgetLink.dev($0.id) } ?? WidgetLink.inbox)
        case .systemSmall:
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Image(systemName: "hand.raised.fill").foregroundStyle(n > 0 ? .orange : .secondary)
                    Spacer()
                    Text("\(n)").font(.system(size: 32, weight: .bold, design: .rounded)).contentTransition(.numericText())
                }
                Spacer()
                Text("확인 필요").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                if let first {
                    HStack(spacing: 4) {
                        AgentLogo(vendor: vendorOf(first.vendor), size: 14)
                        Text(first.title).font(.caption.weight(.semibold)).lineLimit(1)
                    }
                    Text(first.lastLine).font(.caption2).foregroundStyle(.secondary).lineLimit(2)
                } else {
                    Text(s.approvals.first?.title ?? "기다리는 일이 없어요").font(.subheadline.weight(.semibold)).lineLimit(3)
                }
            }
            .widgetURL(first.map { WidgetLink.dev($0.id) } ?? WidgetLink.inbox)
        default:
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Label("확인 필요 \(n)건", systemImage: "hand.raised.fill").font(.headline).foregroundStyle(n > 0 ? .orange : .primary)
                    Spacer()
                    Button(intent: RefreshWidgetsIntent()) {
                        Image(systemName: "arrow.clockwise").font(.caption2).foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
                if n == 0 {
                    Text("기다리는 일이 없어요. 에이전트가 묻거나 승인을 요청하면 여기에 떠요.")
                        .font(.caption).foregroundStyle(.secondary)
                }
                ForEach(s.waitingDev.prefix(3)) { d in
                    Link(destination: WidgetLink.dev(d.id)) {
                        HStack(spacing: 8) {
                            AgentLogo(vendor: vendorOf(d.vendor), size: 18)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(d.title).font(.caption.weight(.semibold)).lineLimit(1)
                                Text(d.lastLine).font(.caption2).foregroundStyle(.orange).lineLimit(1)
                            }
                            Spacer(minLength: 0)
                            Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                        }
                    }
                }
                ForEach(s.approvals.prefix(max(0, 3 - s.waitingDev.count))) { a in
                    HStack(spacing: 8) {
                        Link(destination: WidgetLink.inbox) {
                            HStack(spacing: 8) {
                                Image(systemName: "checkmark.seal.fill").foregroundStyle(.orange).frame(width: 18)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(a.title).font(.caption.weight(.semibold)).lineLimit(1)
                                    if !a.detail.isEmpty { Text(a.detail).font(.caption2).foregroundStyle(.secondary).lineLimit(1) }
                                }
                                Spacer(minLength: 0)
                            }
                        }
                        Button(intent: ApproveCardWidgetIntent(cardId: a.id)) {
                            Text("승인")
                                .font(.caption2.weight(.bold))
                                .padding(.horizontal, 8).padding(.vertical, 3)
                                .background(Capsule().fill(Color.orange.opacity(0.18)))
                                .foregroundStyle(.orange)
                        }
                        .buttonStyle(.plain)
                    }
                }
                Spacer(minLength: 0)
            }
            .widgetURL(WidgetLink.inbox)
        }
    }
}

// MARK: - 개발 세션

struct DevWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "ax.dev", provider: SnapshotProvider()) { e in
            DevWidgetView(entry: e).containerBackground(.fill.tertiary, for: .widget)
        }
        .configurationDisplayName("개발 세션")
        .description("연결된 맥에서 코딩 에이전트가 무엇을 하는지 봐요.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryRectangular])
    }
}

struct DevWidgetView: View {
    @Environment(\.widgetFamily) private var family
    var entry: SnapshotEntry

    var body: some View {
        let s = entry.snapshot
        let list = s.dev
        let running = s.runningDev
        let waiting = s.waitingDev
        let headline = waiting.isEmpty ? (running.isEmpty ? "쉬는 중" : "작업 중 \(running.count)") : "대기 \(waiting.count) · 작업 \(running.count)"
        switch family {
        case .accessoryRectangular:
            VStack(alignment: .leading, spacing: 1) {
                Label(headline, systemImage: "chevron.left.forwardslash.chevron.right").font(.headline)
                Text((waiting.first ?? running.first ?? list.first)?.title ?? "세션 없음").font(.caption).lineLimit(2)
            }
            .widgetURL((waiting.first ?? running.first).map { WidgetLink.dev($0.id) } ?? WidgetLink.devList)
        case .systemSmall:
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 4) {
                    ForEach([Vendor.claude, .codex, .agy], id: \.self) { AgentLogo(vendor: $0, size: 18) }
                }
                Spacer()
                Text(headline).font(.headline).lineLimit(1).minimumScaleFactor(0.8)
                if let d = waiting.first ?? running.first ?? list.first {
                    Text(d.title).font(.caption.weight(.semibold)).lineLimit(2)
                    Text(d.lastLine).font(.caption2).foregroundStyle(d.status == "waiting" ? .orange : .secondary).lineLimit(2)
                }
            }
            .widgetURL((waiting.first ?? running.first).map { WidgetLink.dev($0.id) } ?? WidgetLink.devList)
        default:
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Label("개발", systemImage: "chevron.left.forwardslash.chevron.right").font(.headline)
                    Spacer()
                    Text(headline).font(.caption.weight(.semibold))
                        .foregroundStyle(!waiting.isEmpty ? Color.orange : running.isEmpty ? Color.secondary : Color.green)
                    Button(intent: RefreshWidgetsIntent()) {
                        Image(systemName: "arrow.clockwise").font(.caption2).foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
                if list.isEmpty {
                    Text("아직 세션이 없어요. 앱에서 새 개발 세션을 시작해 보세요.").font(.caption).foregroundStyle(.secondary)
                }
                ForEach(list.prefix(family == .systemLarge ? 6 : 3)) { d in
                    Link(destination: WidgetLink.dev(d.id)) { DevRow(item: d) }
                }
                Spacer(minLength: 0)
            }
            .widgetURL(WidgetLink.devList)
        }
    }
}

private struct DevRow: View {
    var item: SharedSnapshot.DevItem

    var body: some View {
        HStack(spacing: 8) {
            AgentLogo(vendor: vendorOf(item.vendor), size: 18)
            VStack(alignment: .leading, spacing: 1) {
                Text(item.title).font(.caption.weight(.semibold)).lineLimit(1)
                Text("\(item.repo) · \(item.lastLine)").font(.caption2)
                    .foregroundStyle(item.status == "waiting" ? Color.orange : Color.secondary).lineLimit(1)
            }
            Spacer(minLength: 0)
            switch item.status {
            case "waiting": Image(systemName: "hand.raised.fill").font(.caption2).foregroundStyle(.orange)
            case "running", "reviewing": Image(systemName: "circle.fill").font(.system(size: 6)).foregroundStyle(.green)
            case "error": Image(systemName: "exclamationmark.circle.fill").font(.caption2).foregroundStyle(.red)
            default: EmptyView()
            }
        }
    }
}

// MARK: - 라떼

struct LatteWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "ax.latte", provider: SnapshotProvider()) { e in
            LatteWidgetView(entry: e).containerBackground(.fill.tertiary, for: .widget)
        }
        .configurationDisplayName("라떼")
        .description("라떼 컨트롤 타워의 마지막 말을 보고 바로 지시해요.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}

struct LatteWidgetView: View {
    @Environment(\.widgetFamily) private var family
    var entry: SnapshotEntry

    var body: some View {
        let s = entry.snapshot
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "sparkles").foregroundStyle(.tint)
                Text("라떼").font(.headline)
                Spacer()
                if s.unread > 0 {
                    Text("\(s.unread)").font(.caption.bold()).monospacedDigit()
                        .padding(.horizontal, 6).padding(.vertical, 1)
                        .background(Capsule().fill(Color.accentColor)).foregroundStyle(.white)
                }
            }
            Text(s.lastLine.isEmpty ? "에이전트 작업을 라떼에게 물어보세요" : s.lastLine)
                .font(.subheadline).lineLimit(family == .systemSmall ? 4 : 3)
            Spacer(minLength: 0)
            if family == .systemMedium {
                HStack(spacing: 8) {
                    Label(s.runningDev.isEmpty ? "쉬는 중" : "작업 중 \(s.runningDev.count)", systemImage: "chevron.left.forwardslash.chevron.right")
                    if s.needsYouCount > 0 {
                        Label("확인 \(s.needsYouCount)", systemImage: "hand.raised.fill").foregroundStyle(.orange)
                    }
                    Spacer(minLength: 0)
                }
                .font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
            }
        }
        .widgetURL(WidgetLink.latte)
    }
}

// MARK: - Live Activity (Dynamic Island / Lock Screen)

struct AgentLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: AgentActivityAttributes.self) { ctx in
            HStack(spacing: 12) {
                AgentLogo(vendor: vendorOf(ctx.state.vendor), size: 30)
                VStack(alignment: .leading, spacing: 3) {
                    HStack {
                        Text(ctx.state.title).font(.headline).lineLimit(1)
                        Spacer()
                        StatusView(state: ctx.state)
                    }
                    if ctx.state.isWaiting {
                        WaitingLine(state: ctx.state).font(.subheadline)
                    } else {
                        Text(ctx.state.line.isEmpty ? "작업 중" : ctx.state.line).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
                    }
                    HStack(spacing: 8) {
                        Label(ctx.attributes.repo, systemImage: "folder").lineLimit(1)
                        if ctx.state.runningCount > 1 { Label("에이전트 \(ctx.state.runningCount)", systemImage: "person.2").lineLimit(1) }
                        if ctx.state.approvals > 0 {
                            Label("확인 \(ctx.state.approvals)", systemImage: "hand.raised").foregroundStyle(.orange).lineLimit(1).layoutPriority(0.5)
                        }
                        if let pct = ctx.state.rateLimitPct {
                            RateLimitLabel(pct: pct, vendor: ctx.state.rateLimitVendor, compact: false)
                        }
                    }
                    .font(.caption2).foregroundStyle(.secondary)
                }
            }
            .padding(16)
            .widgetURL(WidgetLink.dev(ctx.attributes.sessionId))
        } dynamicIsland: { ctx in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 6) {
                        AgentLogo(vendor: vendorOf(ctx.state.vendor), size: 22)
                        if ctx.state.runningCount > 1 { Text("+\(ctx.state.runningCount - 1)").font(.caption2.bold()) }
                    }
                    .padding(.leading, 4)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    StatusView(state: ctx.state).padding(.trailing, 4)
                }
                DynamicIslandExpandedRegion(.center) {
                    Text(ctx.state.title).font(.headline).lineLimit(1)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 6) {
                        if ctx.state.isWaiting { WaitingLine(state: ctx.state).font(.caption) }
                        else { Text(ctx.state.line.isEmpty ? "작업 중" : ctx.state.line).font(.caption).foregroundStyle(.secondary).lineLimit(2) }
                        HStack {
                            Label(ctx.attributes.repo, systemImage: "folder").lineLimit(1)
                            Spacer()
                            if let pct = ctx.state.rateLimitPct {
                                Link(destination: WidgetLink.usage) {
                                    RateLimitLabel(pct: pct, vendor: ctx.state.rateLimitVendor, compact: true)
                                }
                            }
                            if ctx.state.isWaiting {
                                Link(destination: WidgetLink.dev(ctx.attributes.sessionId)) {
                                    Label("응답하기", systemImage: "hand.raised.fill").foregroundStyle(.orange).lineLimit(1)
                                }
                            } else if ctx.state.approvals > 0 {
                                Link(destination: WidgetLink.inbox) {
                                    Label("확인 \(ctx.state.approvals)", systemImage: "hand.raised.fill").foregroundStyle(.orange).lineLimit(1)
                                }
                            }
                        }
                        .font(.caption2)
                    }
                }
            } compactLeading: {
                AgentLogo(vendor: vendorOf(ctx.state.vendor), size: 18)
            } compactTrailing: {
                if ctx.state.isWaiting {
                    Image(systemName: "hand.raised.fill").foregroundStyle(.orange).accessibilityLabel("승인 대기중")
                } else if ctx.state.status == "running" {
                    Text(ctx.state.startedAt, style: .timer).monospacedDigit().font(.caption2).frame(maxWidth: 44)
                } else {
                    Image(systemName: ctx.state.status == "error" ? "xmark.circle.fill" : "checkmark.circle.fill")
                        .foregroundStyle(ctx.state.status == "error" ? .red : .green)
                }
            } minimal: {
                if ctx.state.isWaiting {
                    Image(systemName: "hand.raised.fill").foregroundStyle(.orange).accessibilityLabel("승인 대기중")
                } else {
                    AgentLogo(vendor: vendorOf(ctx.state.vendor), size: 16)
                }
            }
            .keylineTint(ctx.state.isWaiting ? .orange : vendorOf(ctx.state.vendor).tint)
            .widgetURL(WidgetLink.dev(ctx.attributes.sessionId))
        }
    }
}

private struct RateLimitLabel: View {
    var pct: Int
    var vendor: String?
    var compact: Bool

    var body: some View {
        let short = vendor?.split(separator: "(").first.map { $0.trimmingCharacters(in: .whitespaces) }
        let text = pct >= 100
            ? (short.map { compact ? "\($0) 한도" : "\($0) 한도 도달" } ?? "한도 도달")
            : "\(short ?? "한도") \(pct)%"
        Label(text, systemImage: "gauge.with.dots.needle.67percent")
            .foregroundStyle(pct >= 95 ? .red : pct >= 80 ? .orange : .secondary)
            .lineLimit(1).fixedSize(horizontal: true, vertical: false).layoutPriority(1)
    }
}

struct StatusView: View {
    var state: AgentActivityAttributes.ContentState

    var body: some View {
        switch state.status {
        case "waiting": Label("승인 대기중", systemImage: "hand.raised.fill").font(.caption.weight(.semibold)).foregroundStyle(.orange)
        case "running": Text(state.startedAt, style: .timer).monospacedDigit().font(.caption.weight(.semibold)).foregroundStyle(.green).multilineTextAlignment(.trailing)
        case "error": Label("멈춤", systemImage: "xmark.circle.fill").font(.caption.weight(.semibold)).foregroundStyle(.red)
        default: Label("끝", systemImage: "checkmark.circle.fill").font(.caption.weight(.semibold)).foregroundStyle(.green)
        }
    }
}

struct WaitingLine: View {
    var state: AgentActivityAttributes.ContentState
    var body: some View {
        Label(state.waitingLine ?? "승인을 기다려요", systemImage: "hand.raised").foregroundStyle(.orange).lineLimit(2)
    }
}

// MARK: - Controls

struct OpenLatteControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "ax.control.latte") {
            ControlWidgetButton(action: OpenLatteIntent()) { Label("라떼", systemImage: "sparkles") }
        }
        .displayName("라떼에게 말하기")
    }
}

struct NeedsYouControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "ax.control.approvals") {
            ControlWidgetButton(action: OpenApprovalsIntent()) { Label("확인 필요", systemImage: "hand.raised.fill") }
        }
        .displayName("확인 필요 보기")
    }
}

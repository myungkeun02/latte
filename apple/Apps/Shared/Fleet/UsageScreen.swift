import SwiftUI
import Charts
import StudioCore

/// 사용량과 한도: unified LLM + Dev Studio token/cost dashboard, subscription 5h/7d limit forecasts,
/// burn rate, anomaly warnings, and per-provider / account / model / bot / session / task breakdowns.
/// Embedded in 플릿 & 사용량 (`FleetView`) and presented as a sheet from the Dev tab and usage chips.
struct UsageScreen: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.dismiss) private var dismiss
    @AppStorage("ax.usage.period") private var period = "day"
    /// Optional dismiss action when presented as a sheet (e.g. from Dev tab on Mac/iPad).
    var isSheet = false
    var initialAnchor: String? = nil
    /// Hosted inside `FleetView`: keeps the parent's navigation title instead of setting its own.
    var embedded = false
    @State private var report: UsageReport?
    @State private var scrolledAnchor = false
    @State private var loading = false
    @State private var loadGen = 0
    @State private var error: String?
    @State private var wide = false
    @State private var purposeLabels: [String: String] = [:]
    @ScaledMetric(relativeTo: .caption) private var scaledBarLabelWidth: CGFloat = 112
    private var barLabelWidth: CGFloat { min(168, max(100, scaledBarLabelWidth)) }

    private static let periods: [(id: String, label: String)] = [
        ("day", "오늘"), ("7d", "7일"), ("week", "이번 주"), ("month", "이번 달"), ("30d", "30일"),
    ]

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    HStack(spacing: 10) {
                        Picker("기간", selection: $period) {
                            ForEach(Self.periods, id: \.id) { p in Text(p.label).tag(p.id) }
                        }
                        .labelsHidden()
                        .pickerStyle(.segmented)
                        .frame(maxWidth: wide ? 460 : .infinity, alignment: .leading)
                        #if os(macOS)
                        if isSheet {
                            Spacer(minLength: 8)
                            Button { Task { await refreshAll() } } label: {
                                if loading { ProgressView().controlSize(.small) }
                                else { Label("새로고침", systemImage: "arrow.clockwise") }
                            }
                            .buttonStyle(.glass).controlSize(.small)
                            .disabled(loading)
                        }
                        #endif
                    }

                    UsageChipsBar(
                        style: .compactHeader,
                        fallbackReport: displayedReport,
                        showDetailsLink: false
                    )

                    if let d = displayedReport {
                        let isTransitioning = d.period != period
                        if d.isEmpty {
                            AIMessage(title: "\(periodWord)은 아직 쓴 기록이 없어요", symbol: "chart.bar.xaxis",
                                      detail: "AI를 부르거나 개발 세션을 실행하면 여기에 토큰과 한도가 쌓여요.")
                        } else {
                            content(d)
                                .opacity(isTransitioning ? 0.55 : 1)
                        }
                    } else if loading {
                        ProgressView("사용량을 모으는 중").frame(maxWidth: .infinity, minHeight: 320)
                    } else {
                        AIMessage(title: "사용량을 불러오지 못했어요", symbol: "exclamationmark.triangle",
                                  detail: error ?? "잠시 후 다시 해 주세요.") { await refreshAll() }
                    }
                    if displayedReport != nil { ExtraErrorLine(text: error) }
                }
                .padding(16)
                .frame(maxWidth: wide ? 1140 : 660)
                .frame(maxWidth: .infinity)
            }
            .onChange(of: displayedReport != nil) { _, ready in
                guard ready, !scrolledAnchor, let anchor = effectiveAnchor else { return }
                scrolledAnchor = true
                Task {
                    try? await Task.sleep(for: .milliseconds(120))
                    proxy.scrollTo(anchor, anchor: .top)
                }
            }
            .onChange(of: effectiveAnchor) { _, anchor in
                scrolledAnchor = false
                guard displayedReport != nil, let anchor else { return }
                scrolledAnchor = true
                Task {
                    try? await Task.sleep(for: .milliseconds(80))
                    proxy.scrollTo(anchor, anchor: .top)
                }
            }
        }
        .aiWideLayout($wide)
        .navigationTitle(embedded ? "플릿 & 사용량" : "토큰 사용량과 한도")
        .toolbar {
            if isSheet {
                ToolbarItem(placement: .cancellationAction) { Button("닫기") { dismiss() } }
            }
            #if os(macOS)
            if !isSheet {
                ToolbarItem(placement: .primaryAction) {
                    Button { Task { await refreshAll() } } label: {
                        if loading && displayedReport != nil {
                            ProgressView().controlSize(.small)
                        } else {
                            Label("새로고침", systemImage: "arrow.clockwise")
                        }
                    }
                    .disabled(loading)
                }
            }
            #else
            ToolbarItem(placement: .primaryAction) {
                Button { Task { await refreshAll() } } label: {
                    if loading && displayedReport != nil {
                        ProgressView()
                    } else {
                        Label("새로고침", systemImage: "arrow.clockwise")
                    }
                }
                .disabled(loading)
            }
            #endif
        }
        .task(id: period) {
            error = nil
            if let cached = dev.cachedUsageReport(for: period) {
                report = cached
            }
            await load(force: false)
        }
        .refreshable { await refreshAll() }
    }

    /// Instant cached report for the active period so opening or refreshing `UsageScreen` avoids a blank spinner.
    /// When switching to an uncached period, falls back to the previous non-empty report ONLY while loading without error
    /// so failed loads show the retry view and empty prior periods never masquerade as the newly selected period.
    private var displayedReport: UsageReport? {
        if let r = report, r.period == period { return r }
        if let cached = dev.cachedUsageReport(for: period) { return cached }
        if error == nil, let r = report, !r.isEmpty { return r }
        return nil
    }

    private func refreshAll() async {
        if period == "day" {
            await load(force: true)
        } else {
            async let a: () = load(force: true)
            async let b: () = dev.loadUsageChips(force: true)
            _ = await (a, b)
        }
    }

    private var effectiveAnchor: String? {
        // Prefer live router.usageAnchor so already-open macOS Usage windows and sheets scroll when re-opened with a new anchor.
        router.usageAnchor ?? initialAnchor
    }

    private var periodWord: String {
        Self.periods.first { $0.id == period }?.label ?? "오늘"
    }

    // MARK: - Main content

    @ViewBuilder private func content(_ d: UsageReport) -> some View {
        if !d.anomalies.isEmpty {
            anomaliesBanner(d.anomalies)
        }

        // Top KPI tiles
        let cols = Array(repeating: GridItem(.flexible(), spacing: 12, alignment: .top), count: wide ? 4 : 2)
        LazyVGrid(columns: cols, spacing: 12) {
            AIStatTile(
                title: "총 토큰",
                value: UsageFormat.compactTokens(d.totalTokens),
                detail: cacheTokenDetail(d),
                symbol: "sparkles",
                tint: .indigo,
                meter: d.cacheHitRate
            )
            // Total attempts (success + failure) matches both `llmCalls + devStudioTurns` and the `windowsStrip` tiles.
            let totalAttempts = d.calls + d.failures
            AIStatTile(
                title: "호출 · 개발 턴",
                value: "\(Int(totalAttempts).formatted())회",
                detail: d.devStudioTurns > 0
                    ? "비서·팀 \(Int(d.llmCalls).formatted()) · 개발 \(Int(d.devStudioTurns).formatted())턴"
                    : perDay(d),
                symbol: "bolt.fill",
                tint: .blue
            )
            AIStatTile(
                title: d.costKrw > 0 ? "실제 API 비용" : "구독 절감 가치",
                value: d.costKrw > 0 ? ExtraFormat.krw(d.costKrw) : ExtraFormat.krw(max(0, d.estKrw)),
                detail: costTileDetail(d),
                symbol: d.costKrw > 0 ? "wonsign.circle.fill" : "gift.fill",
                tint: d.costKrw > 0 ? .green : .purple,
                meter: d.budget.map { d.costKrw / max($0, 1) }
            )
            AIStatTile(
                title: "실패",
                value: "\(Int(d.failures).formatted())회",
                detail: d.failures > 0 ? "100번 중 \(String(format: "%.1f", d.failureRate * 100))번꼴" : "모두 잘 됐어요",
                symbol: d.failures > 0 ? "exclamationmark.triangle.fill" : "checkmark.circle.fill",
                tint: d.failureRate > 0.05 ? .red : d.failures > 0 ? .orange : .green
            )
        }

        // Horizon comparison (오늘 · 7일 · 30일)
        if d.todayWindow != nil || d.last7dWindow != nil || d.last30dWindow != nil {
            windowsStrip(d)
        }

        // Burn rate + Account subscription limits (disambiguate duplicate account labels in both cards)
        let labelCounts = Dictionary(grouping: d.byAccount, by: \.label).mapValues(\.count)
        let accountLabels = Dictionary(d.byAccount.map { a in
            let display = (labelCounts[a.label] ?? 1) > 1 ? "\(a.label) (\(a.account))" : a.label
            return (a.account, display)
        }, uniquingKeysWith: { a, _ in a })
        let estimatedBurnKeys: Set<String> = Set(d.byAccount.flatMap { a -> [String] in
            var keys: [String] = []
            let v = a.vendor.lowercased()
            if a.fiveHour?.estimated == true || (a.mostConstrained?.window == "five_hour" && a.mostConstrained?.estimated == true) {
                keys.append("\(v):\(a.account):five_hour")
                keys.append("\(v):\(a.account):5h")
            }
            if a.sevenDay?.estimated == true || (a.mostConstrained?.window == "seven_day" && a.mostConstrained?.estimated == true) {
                keys.append("\(v):\(a.account):seven_day")
                keys.append("\(v):\(a.account):7d")
            }
            return keys
        })
        if wide {
            if let br = d.burnRate {
                burnRateCard(br, accountLabels: accountLabels, estimatedKeys: estimatedBurnKeys).id("burn")
            }
            if !d.byAccount.isEmpty {
                accountsCard(d.byAccount, accountLabels: accountLabels).id("accounts")
            }
            HStack(alignment: .top, spacing: 12) {
                callsChart(d).frame(maxWidth: .infinity).id("charts")
                if !d.byProvider.isEmpty {
                    providerChartCard(d.byProvider).frame(width: 420)
                } else {
                    sideFacts(d).frame(width: 320)
                }
            }
            if !d.bySession.isEmpty {
                sessionsCard(d.bySession)
            }
            HStack(alignment: .top, spacing: 12) {
                breakdown("모델별", symbol: "cpu", d.byModel, showVendor: true).frame(maxWidth: .infinity)
                breakdown("봇 · 팀별", symbol: "person.3.fill", d.byBot).frame(maxWidth: .infinity)
            }
            HStack(alignment: .top, spacing: 12) {
                if !d.byTask.isEmpty { tasksCard(d.byTask).frame(maxWidth: .infinity) }
                breakdown("용도별", symbol: "square.stack.3d.up", d.byPurpose).frame(maxWidth: .infinity)
            }
            if !d.byProvider.isEmpty { sideFacts(d) }
        } else {
            if let br = d.burnRate { burnRateCard(br, accountLabels: accountLabels, estimatedKeys: estimatedBurnKeys).id("burn") }
            if !d.byAccount.isEmpty { accountsCard(d.byAccount, accountLabels: accountLabels).id("accounts") }
            callsChart(d).id("charts")
            if !d.byProvider.isEmpty { providerChartCard(d.byProvider) }
            if !d.bySession.isEmpty { sessionsCard(d.bySession) }
            breakdown("모델별", symbol: "cpu", d.byModel, showVendor: true)
            breakdown("봇 · 팀별", symbol: "person.3.fill", d.byBot)
            if !d.byTask.isEmpty { tasksCard(d.byTask) }
            breakdown("용도별", symbol: "square.stack.3d.up", d.byPurpose)
            sideFacts(d)
        }
    }

    // MARK: - Warnings / Anomalies

    private func anomaliesBanner(_ anomalies: [UsageAnomaly]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(anomalies) { a in
                let tint: Color = a.isCritical ? .red : .orange
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: a.symbol)
                        .font(.title3)
                        .foregroundStyle(tint)
                        .padding(.top, 2)
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Pill(text: a.kindLabel, tint: tint)
                            if a.subject != "fleet" {
                                Text(a.subject).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1)
                            }
                            Spacer(minLength: 4)
                            if let at = a.detectedAt {
                                Text(at.shortLabel).font(.caption2).foregroundStyle(.tertiary)
                            }
                        }
                        Text(a.summary).font(.subheadline.weight(.semibold))
                        if !a.recommendedAction.isEmpty {
                            Text(a.recommendedAction).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .card(cornerRadius: 18, tint: tint)
            }
        }
    }

    // MARK: - Horizon strip (오늘 / 7일 / 30일)

    private func windowsStrip(_ d: UsageReport) -> some View {
        let items: [(String, String, UsageWindowTotals)] = [
            ("day", "오늘", d.todayWindow),
            ("7d", "최근 7일", d.last7dWindow),
            ("30d", "최근 30일", d.last30dWindow),
        ].compactMap { id, label, w in w.map { (id, label, $0) } }

        return AICard(title: "기간별 한눈에 보기", symbol: "calendar.badge.clock", tint: .indigo) {
            let cols = Array(repeating: GridItem(.flexible(), spacing: 10), count: items.count)
            LazyVGrid(columns: cols, spacing: 10) {
                ForEach(items, id: \.0) { id, label, w in
                    let active = period == id
                    Button { period = id } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 4) {
                                Text(label).font(.caption.weight(.semibold)).foregroundStyle(active ? Color.accentColor : .secondary).lineLimit(1)
                                Spacer(minLength: 2)
                                if wide && w.devStudioTurns > 0 {
                                    Text("개발 \(Int(w.devStudioTurns))").font(.caption2).foregroundStyle(.tertiary)
                                }
                            }
                            Text(UsageFormat.compactTokens(w.totalTokens)).font(.headline.bold()).monospacedDigit().lineLimit(1).minimumScaleFactor(0.75)
                            let windowAttempts = Int(w.calls + w.failures)
                            if wide {
                                Text("환산 \(ExtraFormat.krw(w.estKrw)) · \(windowAttempts.formatted())회")
                                    .font(.caption2).monospacedDigit().foregroundStyle(.secondary).lineLimit(1)
                            } else {
                                Text(ExtraFormat.krw(w.estKrw))
                                    .font(.caption2).monospacedDigit().foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.8)
                                Text("\(windowAttempts.formatted())회")
                                    .font(.caption2).monospacedDigit().foregroundStyle(.tertiary).lineLimit(1)
                            }
                        }
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(active ? Color.accentColor.opacity(0.10) : Color.primary.opacity(0.03), in: RoundedRectangle(cornerRadius: 12))
                        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(active ? Color.accentColor.opacity(0.4) : .clear, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    // MARK: - Burn Rate & Backpressure

    private func burnRateCard(_ br: UsageBurnRate, accountLabels: [String: String], estimatedKeys: Set<String>) -> some View {
        let bpTint: Color = br.backpressureLevel == "critical" ? .red : br.backpressureLevel == "tight" ? .orange : .green
        // Prioritize active/burning windows; collapse duplicate 0%-idle windows to one representative row per account.
        let sortedBurn = br.accounts.sorted { ($0.usedPercent, $0.ratePerHourPct ?? 0) > ($1.usedPercent, $1.ratePerHourPct ?? 0) }
        var seenIdle = Set<String>()
        let visibleBurn = sortedBurn.filter { a in
            if a.usedPercent > 0 || (a.ratePerHourPct ?? 0) > 0 || a.alert != "none" {
                seenIdle.insert(a.account)
                return true
            }
            return seenIdle.insert(a.account).inserted
        }
        return AICard(title: "소진 속도와 한도 예측", symbol: "flame.fill", tint: .orange) {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 12) {
                    burnMetric("최근 1시간", value: "\(UsageFormat.compactTokens(br.tokensPerHour1h))/h", sub: "\(ExtraFormat.krw(br.estKrwPerHour))/h")
                    Divider().frame(height: 36)
                    burnMetric("24시간 평균", value: "\(UsageFormat.compactTokens(br.tokensPerHour24h))/h", sub: "하루 \(ExtraFormat.krw(br.estKrwPerDay))")
                    Divider().frame(height: 36)
                    burnMetric("월말 예상", value: ExtraFormat.krw(br.projectedMonthEstKrw), sub: "API 환산 기준")
                }

                if !visibleBurn.isEmpty {
                    Divider()
                    VStack(alignment: .leading, spacing: 8) {
                        Text("계정별 한도 도달 예측").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                        ForEach(visibleBurn) { a in
                            let tint: Color = UsageChipLevel.from(usedPercent: a.usedPercent, isBlocked: a.alert == "blocked", alert: a.alert).barTint
                            HStack(spacing: 8) {
                                if let v = a.resolvedVendor {
                                    AgentLogo(vendor: v, size: 16)
                                } else {
                                    Image(systemName: "cpu").foregroundStyle(.secondary).frame(width: 16, height: 16)
                                }
                                VStack(alignment: .leading, spacing: 1) {
                                    let isEst = estimatedKeys.contains("\(a.vendor.lowercased()):\(a.account):\(a.window)")
                                    HStack(spacing: 5) {
                                        Text(accountLabels[a.account] ?? a.account).font(.caption.weight(.semibold)).lineLimit(1)
                                        Pill(text: a.windowLabel, tint: .secondary)
                                        if isEst {
                                            Pill(text: "추정", tint: .secondary)
                                                .help("실시간 한도 응답이 없어 최근 집계 사용량으로 추정한 값이에요.")
                                        }
                                    }
                                    Text(burnAccountSubtitle(a)).font(.caption2).foregroundStyle(.secondary).lineLimit(2)
                                }
                                Spacer(minLength: 4)
                                VStack(alignment: .trailing, spacing: 1) {
                                    let isEst = estimatedKeys.contains("\(a.vendor.lowercased()):\(a.account):\(a.window)")
                                    let safePct = a.usedPercent.isFinite ? Int(min(100, max(0, a.usedPercent)).rounded()) : 0
                                    Text("\(isEst ? "~" : "")\(safePct)%").font(.subheadline.weight(.bold)).monospacedDigit().foregroundStyle(tint)
                                    if let r = a.ratePerHourPct, r.isFinite, r > 0 {
                                        Text("+\(String(format: "%.1f", r))%/h").font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
                                    }
                                }
                            }
                        }
                    }
                }

                if !br.backpressureReasons.isEmpty || !br.deferredJobs.isEmpty {
                    Divider()
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(br.backpressureReasons, id: \.self) { r in
                            Label(r, systemImage: "info.circle").font(.caption).foregroundStyle(bpTint)
                        }
                        if !br.deferredJobs.isEmpty {
                            Text("연기된 자동 작업: \(br.deferredJobs.joined(separator: ", "))")
                                .font(.caption2).foregroundStyle(.secondary)
                        }
                    }
                }
            }
        } trailing: {
            Pill(text: "부하 · \(br.backpressureLabel)",
                 symbol: br.backpressureLevel == "normal" ? "checkmark.circle.fill" : "exclamationmark.triangle.fill",
                 tint: bpTint)
        }
    }

    private func burnMetric(_ title: String, value: String, sub: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.caption2).foregroundStyle(.secondary)
            Text(value).font(.subheadline.bold()).monospacedDigit().lineLimit(1).minimumScaleFactor(0.75)
            Text(sub).font(.caption2).monospacedDigit().foregroundStyle(.tertiary).lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func burnAccountSubtitle(_ a: UsageBurnRateAccount) -> String {
        var parts: [String] = []
        if let full = a.projectedFullAt {
            parts.append("100% 도달 예상 \(UsageFormat.etaLabel(to: full))")
        } else if let th = a.projectedThresholdAt {
            parts.append("주의선(85%) 예상 \(UsageFormat.etaLabel(to: th))")
        }
        if let res = a.resetsAt {
            parts.append("리셋 \(res.shortLabel)")
        }
        return parts.isEmpty ? "현재 속도로 안정적이에요" : parts.joined(separator: " · ")
    }

    // MARK: - Accounts (5h / 7d Subscription Windows + Grouped Comparison Chart)

    private func accountsCard(_ accounts: [UsageAccountRow], accountLabels: [String: String]) -> some View {
        let charted = accounts.filter { $0.fiveHour != nil || $0.sevenDay != nil }
        return AICard(title: "구독 계정별 한도와 사용량", symbol: "person.badge.key.fill", tint: .purple) {
            VStack(alignment: .leading, spacing: 14) {
                if !charted.isEmpty {
                    accountUsageComparisonChart(charted, accountLabels: accountLabels, totalCount: accounts.count)
                }

                let detailCols = Array(repeating: GridItem(.flexible(), spacing: 10, alignment: .top), count: wide ? 2 : 1)
                TimelineView(.periodic(from: .now, by: 60)) { ctx in
                    LazyVGrid(columns: detailCols, spacing: 10) {
                        ForEach(accounts) { a in
                            VStack(alignment: .leading, spacing: 6) {
                                HStack(spacing: 8) {
                                    if let v = a.matchedVendor {
                                        AgentLogo(vendor: v, size: 18)
                                    } else {
                                        Image(systemName: "cpu").foregroundStyle(.secondary).frame(width: 18, height: 18)
                                    }
                                    VStack(alignment: .leading, spacing: 1) {
                                        HStack(spacing: 6) {
                                            Text(accountLabels[a.account] ?? a.label).font(.subheadline.weight(.semibold)).lineLimit(1)
                                            Pill(text: a.planDisplay, tint: a.isPlanUnknown ? .secondary : .purple, shrinks: true)
                                            if a.isBlocked {
                                                Pill(text: "차단", tint: .red)
                                            } else if let hr = a.headroom {
                                                Pill(text: String(format: "여유 %.1fx", hr), tint: hr < 0.4 ? .orange : .green)
                                            }
                                            if a.displayWindows.contains(where: \.estimated) {
                                                Pill(text: "추정", tint: .secondary)
                                                    .help("실시간 한도 응답이 없어 최근 집계 사용량으로 추정한 값이에요.")
                                            }
                                        }
                                        let summaryLine: String = {
                                            var s = "\(UsageFormat.compactTokens(a.totalTokens)) tok · \(Int(a.calls))회 · 환산 \(ExtraFormat.krw(a.estKrw))"
                                            if let reading = UsageRosterAccount.formatLastReading(a.lastReadingAt, now: ctx.date) {
                                                s += " · \(reading)"
                                            }
                                            return s
                                        }()
                                        Text(summaryLine)
                                            .font(.caption2).monospacedDigit().foregroundStyle(.secondary)
                                            .lineLimit(2)
                                            .fixedSize(horizontal: false, vertical: true)
                                    }
                                    Spacer()
                                }
                                if let reason = a.blockReasonLine(now: ctx.date), !a.displayWindows.contains(where: { $0.limitLine(now: ctx.date) == reason }) {
                                    Label(reason, systemImage: "nosign")
                                        .font(.caption.weight(.semibold)).foregroundStyle(.red)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                ForEach(Array(a.displayWindows.enumerated()), id: \.offset) { _, w in
                                    windowBar(w.windowLabel, w, now: ctx.date)
                                }
                                if let b = a.budget { budgetBars(b) }
                                if a.balance != nil || a.balanceError != nil { balanceLine(a) }
                                if let w = a.usageWindows { periodLine(w) }
                            }
                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                            .padding(10)
                            .background(Color.primary.opacity(0.03), in: RoundedRectangle(cornerRadius: 12))
                        }
                    }
                }
            }
        } trailing: {
            Text("\(accounts.count)개").font(.caption).foregroundStyle(.secondary)
        }
    }

    /// Grouped horizontal bar comparison with pixel-aligned per-account labels, exact X ticks, and an 85% warning guide.
    private func accountUsageComparisonChart(_ charted: [UsageAccountRow], accountLabels: [String: String], totalCount: Int) -> some View {
        let labelWidth: CGFloat = barLabelWidth
        let trailingAnnotation: CGFloat = 42
        let ticks: [Int] = wide ? [0, 25, 50, 75, 100] : [0, 50, 100]

        return VStack(alignment: .leading, spacing: 8) {
            VStack(alignment: .leading, spacing: 12) {
                ForEach(charted) { a in
                    let yLabel = accountLabels[a.account] ?? a.label
                    let summary = [
                        a.fiveHour.map { "\($0.windowLabel) \($0.roundedPercent)%" },
                        a.sevenDay.map { "\($0.windowLabel) \($0.roundedPercent)%" },
                    ].compactMap { $0 }.joined(separator: ", ")
                    HStack(alignment: .center, spacing: 10) {
                        Text(yLabel)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .frame(width: labelWidth, alignment: .trailing)
                        VStack(alignment: .leading, spacing: 5) {
                            if let f = a.fiveHour {
                                accountBarLine(percent: f.usedPercent, tint: Color.accentColor, trailingSpace: trailingAnnotation, estimated: f.estimated)
                            }
                            if let s = a.sevenDay {
                                accountBarLine(percent: s.usedPercent, tint: Color.purple.opacity(0.85), trailingSpace: trailingAnnotation, estimated: s.estimated)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(yLabel)
                    .accessibilityValue(summary)
                }
            }
            .padding(.vertical, 4)
            .background {
                HStack(spacing: 10) {
                    Color.clear.frame(width: labelWidth)
                    GeometryReader { g in
                        let barW = max(1, g.size.width - trailingAnnotation)
                        ZStack(alignment: .leading) {
                            ForEach(ticks, id: \.self) { t in
                                Path { p in
                                    let x = barW * CGFloat(t) / 100.0
                                    p.move(to: CGPoint(x: x, y: 0))
                                    p.addLine(to: CGPoint(x: x, y: g.size.height))
                                }
                                .stroke(Color.primary.opacity(0.1), style: StrokeStyle(lineWidth: 1, dash: [2, 3]))
                            }
                            Path { p in
                                let x = barW * 0.85
                                p.move(to: CGPoint(x: x, y: 0))
                                p.addLine(to: CGPoint(x: x, y: g.size.height))
                            }
                            .stroke(Color.orange.opacity(0.75), style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
                        }
                    }
                }
            }

            // X-axis tick labels mathematically anchored to the exact same bar width as the gridlines.
            HStack(spacing: 10) {
                Color.clear.frame(width: labelWidth)
                GeometryReader { g in
                    let barW = max(1, g.size.width - trailingAnnotation)
                    ZStack(alignment: .leading) {
                        ForEach(ticks, id: \.self) { t in
                            let x = barW * CGFloat(t) / 100.0
                            Text("\(t)%")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.secondary)
                                .fixedSize()
                                .position(x: t == 0 ? 10 : (t == 100 ? barW - 14 : x), y: 7)
                        }
                    }
                }
                .frame(height: 14)
            }

            // Legend
            HStack(spacing: 12) {
                HStack(spacing: 4) {
                    Circle().fill(Color.accentColor).frame(width: 7, height: 7)
                    Text("5시간")
                }
                HStack(spacing: 4) {
                    Circle().fill(Color.purple.opacity(0.85)).frame(width: 7, height: 7)
                    Text(longWindowLegend(charted))
                }
                HStack(spacing: 4) {
                    Rectangle().fill(Color.orange.opacity(0.85)).frame(width: 10, height: 1.5)
                    Text("85% 주의선")
                }
                Spacer()
            }
            .font(.caption2)
            .foregroundStyle(.secondary)

            if charted.contains(where: { $0.fiveHour?.estimated == true || $0.sevenDay?.estimated == true }) {
                Text("추정(~) 표시는 실측 한도 API를 읽을 수 없을 때 집계된 사용량에서 계산한 값이에요.")
                    .font(.caption2).foregroundStyle(.secondary)
            }
            if charted.count < totalCount {
                Text("한도 창이 보고되는 구독 계정 \(charted.count)개를 표시해요 (전체 \(totalCount)개)")
                    .font(.caption2).foregroundStyle(.secondary)
            }
        }
    }

    /// Legend for the second bar: server labels of the long windows ("주간", "30일"), never a hard-coded 7일.
    private func longWindowLegend(_ charted: [UsageAccountRow]) -> String {
        var seen: [String] = []
        for l in charted.compactMap({ $0.sevenDay?.windowLabel }) where !seen.contains(l) { seen.append(l) }
        return seen.isEmpty ? "긴 창" : seen.joined(separator: "·")
    }

    private func accountBarLine(percent: Double, tint: Color, trailingSpace: CGFloat, estimated: Bool = false) -> some View {
        let clamped = min(100, max(0, percent))
        return GeometryReader { g in
            let barW = max(1, g.size.width - trailingSpace)
            let fillW = clamped > 0 ? max(4, barW * clamped / 100.0) : 3
            HStack(spacing: 5) {
                RoundedRectangle(cornerRadius: 3, style: .continuous)
                    .fill(tint.opacity(clamped > 0 ? 1.0 : 0.35))
                    .frame(width: fillW, height: 10)
                Text(estimated ? "~\(Int(clamped.rounded()))%" : "\(Int(clamped.rounded()))%")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.secondary)
                    .fixedSize()
                Spacer(minLength: 0)
            }
        }
        .frame(height: 14)
    }

    /// API vendor budget (DeepSeek, Kimi): today and this month against the caps in policy/models.yaml.
    private func budgetBars(_ b: UsageAccountBudget) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            budgetBar("오늘", pct: b.dailyPct, used: b.usedTodayKrw, cap: b.dailyKrw, remaining: b.remainingTodayKrw)
            budgetBar("이번 달", pct: b.monthlyPct, used: b.usedMonthKrw, cap: b.monthlyKrw, remaining: b.remainingMonthKrw)
        }
    }

    private func budgetBar(_ label: String, pct: Double, used: Double, cap: Double, remaining: Double) -> some View {
        let safePct = pct.isFinite ? max(0, pct) : 0
        let tint: Color = safePct >= 100 ? .red : safePct >= 90 ? .orange : .green
        return VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                Text(label).font(.caption2.weight(.semibold)).foregroundStyle(.secondary).frame(width: 40, alignment: .leading)
                AIShareBar(ratio: min(1, max(0, safePct / 100.0)), tint: tint)
                Text("\(Int(min(9999, safePct).rounded()))%")
                    .font(.caption2.bold().monospacedDigit()).lineLimit(1).foregroundStyle(tint).frame(minWidth: 40, alignment: .trailing)
            }
            Text("\(ExtraFormat.krw(used)) / 예산 \(ExtraFormat.krw(cap)) · 남은 \(ExtraFormat.krw(remaining))")
                .font(.caption2).monospacedDigit().foregroundStyle(.tertiary)
                .padding(.leading, 46)
        }
    }

    /// Prepaid balance left at the provider (DeepSeek).
    private func balanceLine(_ a: UsageAccountRow) -> some View {
        HStack(spacing: 6) {
            Image(systemName: "wallet.pass").font(.caption2).foregroundStyle(.secondary)
            if let bal = a.balance {
                Text(bal.remainingLabel).font(.caption2.weight(.semibold)).monospacedDigit()
                if let g = bal.granted, g > 0 {
                    Text("(무료 지급 \(UsageAccountBalance.money(g, bal.currency)) 포함)").font(.caption2).foregroundStyle(.secondary)
                }
                if let at = bal.fetchedAt {
                    Text("· \(at.shortLabel) 기준").font(.caption2).foregroundStyle(.tertiary)
                }
            } else if let err = a.balanceError {
                Text("잔액 확인 안 됨 · \(err)").font(.caption2).foregroundStyle(.orange)
            }
        }
    }

    /// Spend over today / 7 days / 30 days (OpenCode).
    private func periodLine(_ w: UsageAccountPeriods) -> some View {
        func cell(_ label: String, _ p: UsageAccountPeriod) -> String {
            let cost = p.costUsd > 0 ? String(format: "$%.2f", p.costUsd) : ExtraFormat.krw(p.estKrw)
            return "\(label) \(cost) · \(UsageFormat.compactTokens(p.totalTokens)) tok"
        }
        return Text([cell("오늘", w.today), cell("7일", w.last7d), cell("30일", w.last30d)].joined(separator: "  |  "))
            .font(.caption2).monospacedDigit().foregroundStyle(.secondary)
            .lineLimit(2).fixedSize(horizontal: false, vertical: true)
    }

    private func windowBar(_ label: String, _ w: UsageAccountWindow, now: Date) -> some View {
        let tint = UsageChipLevel.from(usedPercent: w.safeUsedPercent, isBlocked: w.alert == "blocked", alert: w.alert).barTint
        return VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                Text(label).font(.caption2.weight(.semibold)).foregroundStyle(.secondary).frame(width: 34, alignment: .leading)
                AIShareBar(ratio: w.safeUsedPercent / 100.0, tint: tint)
                Text(w.estimated ? "~\(w.roundedPercent)%" : "\(w.roundedPercent)%")
                    .font(.caption2.bold().monospacedDigit()).lineLimit(1).foregroundStyle(tint).frame(minWidth: 40, alignment: .trailing)
            }
            HStack(spacing: 6) {
                if w.estimated {
                    Text("집계 기준 추정 ·")
                        .foregroundStyle(.tertiary)
                }
                if let eta = w.etaFull {
                    Text("한도 예상 \(UsageFormat.etaLabel(to: eta)) ·").foregroundStyle(.orange)
                } else if let eta = w.etaThreshold {
                    Text("85% 예상 \(UsageFormat.etaLabel(to: eta)) ·").foregroundStyle(.orange)
                }
                Text(w.limitLine(now: now)).foregroundStyle(.secondary)
                    .lineLimit(2).fixedSize(horizontal: false, vertical: true)
            }
            .font(.caption2)
            .padding(.leading, 40)
        }
    }

    // MARK: - Swift Charts: Time Series + Provider Breakdown

    private func callsChart(_ d: UsageReport) -> some View {
        AICard(title: d.hourly ? "시간별 호출" : "날짜별 호출", symbol: "chart.bar.fill", tint: .blue) {
            if d.daily.allSatisfy({ $0.calls == 0 && $0.failures == 0 }) {
                Text("이 기간에는 호출이 없었어요.").font(.subheadline).foregroundStyle(.secondary).frame(maxWidth: .infinity, minHeight: 120)
            } else {
                Chart {
                    ForEach(d.daily) { p in
                        BarMark(x: .value("때", p.label), y: .value("호출", max(0, p.calls - p.failures)))
                            .foregroundStyle(by: .value("결과", "성공"))
                            .cornerRadius(3)
                        if p.failures > 0 {
                            BarMark(x: .value("때", p.label), y: .value("호출", p.failures))
                                .foregroundStyle(by: .value("결과", "실패"))
                                .cornerRadius(3)
                        }
                    }
                }
                .chartForegroundStyleScale(["성공": Color.accentColor, "실패": Color.orange])
                .chartXAxis { AxisMarks(values: .automatic(desiredCount: wide ? 8 : 5)) }
                .chartLegend(d.daily.contains { $0.failures > 0 } ? .visible : .hidden)
                .frame(height: wide ? 220 : 180)
            }
        }
    }

    private func accountComparisonBar(percent: Double, color: Color) -> some View {
        let ratio = max(0, min(1, percent / 100))
        return GeometryReader { geo in
            ZStack(alignment: .leading) {
                RoundedRectangle(cornerRadius: 4, style: .continuous)
                    .fill(Color.secondary.opacity(0.12))
                RoundedRectangle(cornerRadius: 4, style: .continuous)
                    .fill(color)
                    .frame(width: min(geo.size.width, max(ratio > 0 ? 4 : 0, geo.size.width * ratio)))
            }
        }
        .frame(height: 11)
    }

    private func providerChartCard(_ providers: [UsageProviderRow]) -> some View {
        let sorted = providers.sorted { ($0.totalTokens, $0.estKrw) > ($1.totalTokens, $1.estKrw) }
        let maxTok = max(1, sorted.map(\.totalTokens).max() ?? 1)
        return AICard(title: "프로바이더별 토큰", symbol: "building.2.crop.circle", tint: .teal) {
            VStack(alignment: .leading, spacing: 12) {
                if sorted.contains(where: { $0.totalTokens > 0 }) {
                    VStack(alignment: .leading, spacing: 9) {
                        ForEach(sorted) { p in
                            let ratio = max(0, min(1, p.totalTokens / maxTok))
                            let tokText = UsageFormat.compactTokens(p.totalTokens)
                            HStack(alignment: .center, spacing: 10) {
                                Text(p.label)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                                    .frame(width: barLabelWidth, alignment: .trailing)
                                GeometryReader { geo in
                                    let barWidth = min(geo.size.width, max(ratio > 0 ? 6 : 0, geo.size.width * ratio))
                                    ZStack(alignment: .leading) {
                                        RoundedRectangle(cornerRadius: 5, style: .continuous)
                                            .fill(Color.secondary.opacity(0.10))
                                        RoundedRectangle(cornerRadius: 5, style: .continuous)
                                            .fill((p.vendor?.tint ?? Color.accentColor).gradient)
                                            .frame(width: barWidth)
                                    }
                                }
                                .frame(height: 16)
                                Text(tokText)
                                    .font(.caption2.weight(.semibold).monospacedDigit())
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.8)
                                    .frame(width: 46, alignment: .trailing)
                            }
                            .accessibilityElement(children: .ignore)
                            .accessibilityLabel(p.label)
                            .accessibilityValue(tokText)
                        }
                    }
                    .padding(.vertical, 2)
                }

                ForEach(sorted) { p in
                    HStack(spacing: 8) {
                        if let v = p.vendor { AgentLogo(vendor: v, size: 18) }
                        else { Image(systemName: "cpu").frame(width: 18).foregroundStyle(.secondary) }
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 5) {
                                Text(p.label).font(.subheadline.weight(.medium)).lineLimit(1)
                                ForEach(p.sources, id: \.self) { src in
                                    Pill(text: src == "dev-studio" ? "개발" : "비서·팀", tint: src == "dev-studio" ? .teal : .blue)
                                }
                            }
                            Text(providerSubline(p)).font(.caption2).monospacedDigit().foregroundStyle(.secondary)
                        }
                        Spacer(minLength: 4)
                        VStack(alignment: .trailing, spacing: 1) {
                            Text(UsageFormat.compactTokens(p.totalTokens)).font(.subheadline.weight(.semibold)).monospacedDigit()
                            Text(ExtraFormat.krw(p.estKrw)).font(.caption2).monospacedDigit().foregroundStyle(.secondary)
                        }
                    }
                }
            }
        }
    }

    private func providerSubline(_ p: UsageProviderRow) -> String {
        var parts = ["\(Int(p.calls))회"]
        if p.failures > 0 { parts.append("실패 \(Int(p.failures))") }
        if let chr = p.cacheHitRate { parts.append("캐시 \(Int((chr * 100).rounded()))%") }
        return parts.joined(separator: " · ")
    }

    // MARK: - Dev Sessions & Tasks Breakdowns

    private func sessionsCard(_ sessions: [UsageSessionRow]) -> some View {
        UsageSessionsCard(sessions: sessions, hostLabel: { id in
            dev.host(id)?.label ?? (id == "server" ? "서버 맥" : id)
        }) { sid in
            if isSheet { dismiss() }
            router.open(dev: sid)
        }
    }

    private func tasksCard(_ tasks: [UsageTaskRow]) -> some View {
        let sorted = tasks.sorted { ($0.totalTokens, $0.estKrw) > ($1.totalTokens, $1.estKrw) }
        let top = max(sorted.first?.totalTokens ?? 1, 1)
        return AICard(title: "작업별 사용량", symbol: "checklist", tint: .indigo) {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(sorted.prefix(8)) { t in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            Pill(text: t.kindLabel, tint: t.kind == "bot_work" ? .teal : .indigo)
                            Text(t.title).font(.subheadline.weight(.medium)).lineLimit(1)
                            Spacer(minLength: 4)
                            VStack(alignment: .trailing, spacing: 1) {
                                Text(UsageFormat.compactTokens(t.totalTokens)).font(.subheadline.weight(.semibold)).monospacedDigit()
                                Text("\(Int(t.calls))회 · \(ExtraFormat.krw(t.estKrw))").font(.caption2).monospacedDigit().foregroundStyle(.secondary)
                            }
                        }
                        AIShareBar(ratio: t.totalTokens / top, tint: t.failures > 0 ? .orange : .indigo)
                    }
                }
            }
        } trailing: {
            Text("\(sorted.count)건").font(.caption).foregroundStyle(.secondary)
        }
    }

    // MARK: - Side facts

    private func sideFacts(_ d: UsageReport) -> some View {
        AICard(title: "토큰·캐시 자세히", symbol: "info.circle", tint: .secondary) {
            VStack(alignment: .leading, spacing: 10) {
                fact("입력 토큰", "\(UsageFormat.compactTokens(d.inputTokens)) tok")
                fact("출력 토큰", "\(UsageFormat.compactTokens(d.outputTokens)) tok")
                if d.cacheReadTokens > 0 {
                    fact("캐시 읽기", "\(UsageFormat.compactTokens(d.cacheReadTokens)) tok\(d.cacheHitRate.map { " (\(Int(($0 * 100).rounded()))%)" } ?? "")", tint: .green)
                }
                if d.cacheWriteTokens > 0 {
                    fact("캐시 쓰기", "\(UsageFormat.compactTokens(d.cacheWriteTokens)) tok")
                }
                fact("쓴 모델", "\(d.byModel.filter { $0.calls > 0 }.count)개")
                fact("일한 팀", "\(d.byBot.filter { $0.calls > 0 }.count)곳")
                if !d.bySession.isEmpty {
                    fact("집계된 개발 세션", "\(d.bySession.count)개")
                }
                if !d.errors.isEmpty {
                    Divider()
                    Text("실패 이유").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                    ForEach(d.errors, id: \.kind) { e in fact(Self.errorLabel(e.kind), "\(e.count)회", tint: .orange) }
                }
                if let s = d.since {
                    Text("\(s.formatted(.dateTime.month().day().hour().minute()))부터 셌어요").font(.caption2).foregroundStyle(.tertiary)
                }
            }
        }
    }

    private func fact(_ k: String, _ v: String, tint: Color = .primary) -> some View {
        HStack {
            Text(k).font(.subheadline).foregroundStyle(.secondary)
            Spacer()
            Text(v).font(.subheadline.weight(.semibold)).monospacedDigit().foregroundStyle(tint)
        }
    }

    // MARK: - Helpers

    private func cacheTokenDetail(_ d: UsageReport) -> String {
        var parts = ["입 \(UsageFormat.compactTokens(d.inputTokens)) · 출 \(UsageFormat.compactTokens(d.outputTokens))"]
        if let chr = d.cacheHitRate { parts.append("캐시 \(Int((chr * 100).rounded()))%") }
        return parts.joined(separator: " · ")
    }

    private func costTileDetail(_ d: UsageReport) -> String {
        if d.costKrw > 0 {
            if let b = d.budget { return "예산 \(ExtraFormat.krw(b)) 중 \(AIFormat.percent(d.costKrw / max(b, 1)))" }
            return "구독 환산 \(ExtraFormat.krw(d.estKrw))"
        }
        return "구독 없이 API로 썼을 때 환산액"
    }

    private func perDay(_ d: UsageReport) -> String? {
        guard d.daily.count > 1 else { return nil }
        let avg = d.calls / Double(d.daily.count)
        return d.hourly ? "한 시간에 \(Int(avg.rounded()))회꼴" : "하루 \(Int(avg.rounded()).formatted())회꼴"
    }

    static func errorLabel(_ kind: String) -> String {
        switch kind {
        case "timeout": "시간 초과"
        case "rate_limit", "rateLimit", "quota": "사용 한도"
        case "auth": "로그인·키 문제"
        case "network": "연결 문제"
        case "overloaded": "서버 붐빔"
        case "other": "기타"
        default: kind
        }
    }

    private func breakdown(_ title: String, symbol: String, _ rows: [UsageBreakdownRow], showVendor: Bool = false) -> some View {
        UsageBreakdown(title: title, symbol: symbol, rows: rows.filter { $0.calls > 0 || $0.cost > 0 || $0.totalTokens > 0 }, showVendor: showVendor)
    }

    private func load(force: Bool = false) async {
        guard let client = store.client else { return }
        let startToken = store.config?.token
        loadGen += 1
        let gen = loadGen
        loading = true
        defer { if gen == loadGen { loading = false } }

        if purposeLabels.isEmpty && !dev.cachedPurposeLabels.isEmpty {
            purposeLabels = dev.cachedPurposeLabels
        }
        let requested = period
        let needLabels = purposeLabels.isEmpty && store.capabilities.hasView("models")
        let query: [String: String] = force ? ["period": requested, "fresh": "1"] : ["period": requested]

        // Fetch views/models (once) concurrently with views/usage so opening UsageScreen is never serialized behind models.
        async let modelsTask: JSONValue? = needLabels ? (try? await client.view("models")) : nil
        do {
            let j: JSONValue = try await client.view("usage", query: query)
            let m = await modelsTask
            guard gen == loadGen && requested == period && store.config?.token == startToken else { return }
            if let m {
                var map: [String: String] = [:]
                for p in m["purposes"]?.array ?? [] {
                    if let k = p["prefix"]?.string, let l = p["label"]?.string { map[k] = l }
                }
                if !map.isEmpty {
                    purposeLabels = map
                    dev.cachePurposeLabels(map)
                }
            }
            let labels = purposeLabels
            let parsed = UsageReport(j) { p in
                if let l = labels[p] { return l }
                var parts = p.split(separator: ".").map(String.init)
                while parts.count > 1 {
                    parts.removeLast()
                    if let l = labels[parts.joined(separator: ".")] { return l }
                }
                return nil
            }
            report = parsed
            dev.cacheUsageReport(parsed, for: requested)
            error = nil
        } catch is CancellationError {
        } catch {
            if gen == loadGen && requested == period && store.config?.token == startToken {
                self.error = (error as? LocalizedError)?.errorDescription ?? "잠시 후 다시 해 주세요."
            }
        }
    }
}

/// Dev sessions ranked by token consumption; tapping a row jumps straight to that Dev session.
private struct UsageSessionsCard: View {
    var sessions: [UsageSessionRow]
    var hostLabel: (String) -> String = { $0 }
    var onOpen: (String) -> Void
    @State private var showAll = false

    var body: some View {
        let sorted = sessions.sorted { ($0.totalTokens, $0.estKrw) > ($1.totalTokens, $1.estKrw) }
        let top = max(sorted.first?.totalTokens ?? 1, 1)
        AICard(title: "개발 세션별 사용량", symbol: "chevron.left.forwardslash.chevron.right", tint: .teal) {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(showAll ? sorted : Array(sorted.prefix(6))) { s in
                    Button { onOpen(s.sessionId) } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 8) {
                                if let v = s.matchedVendor {
                                    AgentLogo(vendor: v, size: 18)
                                } else {
                                    Image(systemName: "cpu")
                                        .font(.system(size: 13, weight: .semibold))
                                        .foregroundStyle(.secondary)
                                        .frame(width: 18, height: 18)
                                }
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(s.displayTitle).font(.subheadline.weight(.medium)).lineLimit(1)
                                    HStack(spacing: 5) {
                                        if let h = s.host { Pill(text: hostLabel(h), tint: h == "server" ? .indigo : .teal) }
                                        if let repo = s.repoName, !repo.isEmpty { Text(repo).font(.caption2).foregroundStyle(.secondary).lineLimit(1) }
                                        if let bot = s.botName, !bot.isEmpty { Pill(text: bot, tint: .purple) }
                                        if s.worktree { Pill(text: "워크트리", tint: .secondary) }
                                    }
                                }
                                Spacer(minLength: 6)
                                VStack(alignment: .trailing, spacing: 1) {
                                    Text(UsageFormat.compactTokens(s.totalTokens)).font(.subheadline.weight(.semibold)).monospacedDigit()
                                    Text("\(s.turns)턴 · \(ExtraFormat.krw(s.estKrw))").font(.caption2).monospacedDigit()
                                        .foregroundStyle(s.failures > 0 ? .orange : .secondary)
                                }
                                Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                            }
                            AIShareBar(ratio: s.totalTokens / top, tint: s.matchedVendor?.tint ?? .secondary)
                        }
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                }
            }
        } trailing: {
            if sorted.count > 6 {
                Button(showAll ? "접기" : "모두 \(sorted.count)개") { withAnimation(.snappy) { showAll.toggle() } }
                    .font(.caption.weight(.semibold)).buttonStyle(.borderless)
            } else {
                Text("\(sorted.count)개").font(.caption).foregroundStyle(.secondary)
            }
        }
    }
}

/// Top 6 rows of one breakdown with a share bar; "모두 보기" shows the rest.
private struct UsageBreakdown: View {
    var title: String
    var symbol: String
    var rows: [UsageBreakdownRow]
    var showVendor: Bool
    @State private var all = false

    var body: some View {
        let sorted = rows.sorted { ($0.totalTokens, $0.calls, $0.est) > ($1.totalTokens, $1.calls, $1.est) }
        let useTokens = sorted.contains { $0.totalTokens > 0 }
        let top = useTokens ? max(sorted.first?.totalTokens ?? 1, 1) : max(sorted.first?.calls ?? 1, 1)
        AICard(title: title, symbol: symbol) {
            if sorted.isEmpty {
                Text("이 기간에는 기록이 없어요.").font(.subheadline).foregroundStyle(.secondary)
            }
            VStack(alignment: .leading, spacing: 12) {
                ForEach(all ? sorted : Array(sorted.prefix(6))) { r in
                    VStack(alignment: .leading, spacing: 5) {
                        HStack(spacing: 8) {
                            if showVendor { vendorMark(r) }
                            VStack(alignment: .leading, spacing: 1) {
                                Text(r.name).font(.subheadline.weight(.medium)).lineLimit(1).truncationMode(.middle)
                                if let detail = r.detail { Text(detail).font(.caption2.monospaced()).foregroundStyle(.tertiary).lineLimit(1) }
                            }
                            Spacer(minLength: 6)
                            VStack(alignment: .trailing, spacing: 1) {
                                Text(r.totalTokens > 0 ? "\(UsageFormat.compactTokens(r.totalTokens)) · \(Int(r.calls).formatted())회" : "\(Int(r.calls).formatted())회")
                                    .font(.subheadline.weight(.semibold)).monospacedDigit()
                                Text(costLine(r)).font(.caption).monospacedDigit().foregroundStyle(r.failures > 0 ? .orange : .secondary)
                            }
                        }
                        let ratio = useTokens ? (r.totalTokens / top) : (r.calls / top)
                        AIShareBar(ratio: ratio, tint: r.failures > 0 ? .orange : .accentColor)
                    }
                }
            }
        } trailing: {
            if sorted.count > 6 {
                Button(all ? "접기" : "모두 \(sorted.count)개") { withAnimation(.snappy) { all.toggle() } }
                    .font(.caption.weight(.semibold)).buttonStyle(.borderless)
            } else if !sorted.isEmpty {
                Text("\(sorted.count)개").font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private func costLine(_ r: UsageBreakdownRow) -> String {
        var parts: [String] = []
        if r.failures > 0 { parts.append("실패 \(Int(r.failures))") }
        if r.cost > 0 { parts.append(ExtraFormat.krw(r.cost)) }
        else if r.est > 0 { parts.append("구독 · \(ExtraFormat.krw(r.est))어치") }
        else if r.subscription { parts.append("구독") }
        else { parts.append("₩0") }
        return parts.joined(separator: " · ")
    }

    @ViewBuilder private func vendorMark(_ r: UsageBreakdownRow) -> some View {
        let v: Vendor? = r.vendor.flatMap { Vendor.from(providerId: $0) } ?? Vendor.from(modelName: r.name)
        if let v { AgentLogo(vendor: v, size: 20) } else { Image(systemName: "cpu").foregroundStyle(.secondary).frame(width: 20) }
    }
}

/// Currency formatting for the usage dashboard (API-equivalent cost estimates), backed by `UsageFormat`.
enum ExtraFormat {
    static func krw(_ v: Double) -> String { UsageFormat.krw(v) }
    static func krw(_ v: Int) -> String { UsageFormat.krw(Double(v)) }
}

/// A one-line warning under data that is still shown after a refresh failed (the last report stays visible).
struct ExtraErrorLine: View {
    var text: String?

    var body: some View {
        if let text, !text.isEmpty {
            Label("새로 고치지 못했어요 · \(text)", systemImage: "exclamationmark.triangle.fill")
                .font(.caption)
                .foregroundStyle(.orange)
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

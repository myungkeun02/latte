import SwiftUI
import StudioCore

extension UsageChipLevel {
    var foregroundTint: Color {
        switch self {
        case .normal: .primary
        case .warn: .orange
        case .danger: .red
        }
    }

    var barTint: Color {
        switch self {
        case .normal: .green
        case .warn: .orange
        case .danger: .red
        }
    }

    var chipBackground: Color {
        switch self {
        case .normal: Color.primary.opacity(0.06)
        case .warn: Color.orange.opacity(0.14)
        case .danger: Color.red.opacity(0.16)
        }
    }

    var chipBorder: Color {
        switch self {
        case .normal: Color.primary.opacity(0.10)
        case .warn: Color.orange.opacity(0.32)
        case .danger: Color.red.opacity(0.38)
        }
    }
}

private struct UsageSceneIdKey: EnvironmentKey {
    static let defaultValue: UUID? = nil
}

extension EnvironmentValues {
    var usageSceneId: UUID? {
        get { self[UsageSceneIdKey.self] }
        set { self[UsageSceneIdKey.self] = newValue }
    }
}

struct ProviderFamilyIcon: View {
    var family: UsageProviderFamily
    var vendor: Vendor? = nil
    var size: CGFloat = 13

    var body: some View {
        AgentLogo(vendor: vendor ?? family.vendor, size: size)
    }
}

/// Self-contained per-provider usage chip row shared by the desktop status bar, iPhone compact header, and UsageScreen.
struct UsageChipsBar: View {
    enum Style { case sidebar, compactHeader, statusBar }

    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.isActiveTab) private var isActiveTab
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.usageSceneId) private var usageSceneId
    #if os(macOS)
    @Environment(\.controlActiveState) private var controlActiveState
    #endif
    @ScaledMetric(relativeTo: .caption2) private var scaledChipBase: CGFloat = 11

    var style: Style = .sidebar
    var fallbackReport: UsageReport? = nil
    var showDetailsLink: Bool = true
    var showLeadingTitle: Bool = true
    var onOpenUsageDetails: (() -> Void)? = nil

    @State private var instanceId = UUID()
    @State private var showRoster = false
    @State private var focusedFamily: UsageProviderFamily? = nil
    @State private var availableWidth: CGFloat = 0
    @State private var pendingOpenDetails = false

    private struct PollKey: Hashable {
        var token: String?
        var active: Bool
        var tabActive: Bool
        var windowActive: Bool
    }

    private var isWindowActive: Bool {
        #if os(macOS)
        return controlActiveState != .inactive
        #else
        return true
        #endif
    }

    private var usePopoverPresentation: Bool {
        #if os(macOS)
        return true
        #else
        return style == .sidebar || style == .statusBar || sizeClass == .regular
        #endif
    }

    private var usesGlobalCompactSheet: Bool {
        #if os(macOS)
        return false
        #else
        return !usePopoverPresentation && showDetailsLink && onOpenUsageDetails == nil
        #endif
    }

    private var popoverArrowEdge: Edge {
        switch style {
        case .sidebar:
            #if os(macOS)
            return .trailing
            #else
            return .leading
            #endif
        case .statusBar:
            #if os(macOS)
            return .top
            #else
            return .bottom
            #endif
        case .compactHeader:
            #if os(macOS)
            return .bottom
            #else
            return .top
            #endif
        }
    }

    private var isOnlineForUsage: Bool {
        store.isOnlineForUsage(hasRefreshError: dev.usageRefreshError != nil)
    }

    private var acceptsInlinePopoverDeepLink: Bool {
        guard style == .statusBar || style == .sidebar else { return false }
        if let target = router.usageTargetSceneId { return target == usageSceneId }
        #if os(macOS)
        return UsageMacWindowHelper.isKeyOrSoleMainWindow(controlActiveState)
        #else
        return scenePhase == .active
        #endif
    }

    private func consumeRosterDeepLinkIfEligible() {
        guard router.showUsageRoster, acceptsInlinePopoverDeepLink, availableWidth > 0 else { return }
        router.showUsageRoster = false
        router.usageTargetSceneId = nil
        focusedFamily = router.usageRosterFocusedFamily
        showRoster = true
    }

    var body: some View {
        TimelineView(UsageTickSchedule(active: isActiveTab && scenePhase == .active)) { ctx in
            let snap = dev.usageChipsSnapshot(fallbackReport: fallbackReport, isOnline: isOnlineForUsage, now: ctx.date)
            content(snap: snap, now: ctx.date)
        }
        .onChange(of: router.showUsageRoster) { _, req in if req { consumeRosterDeepLinkIfEligible() } }
        .onChange(of: router.rosterRequestNonce) { _, _ in consumeRosterDeepLinkIfEligible() }
        .onChange(of: scenePhase) { _, _ in consumeRosterDeepLinkIfEligible() }
        #if os(macOS)
        .onChange(of: controlActiveState) { _, _ in consumeRosterDeepLinkIfEligible() }
        #endif
        .onChange(of: router.dismissRosterNonce) { _, _ in
            pendingOpenDetails = false
            if showRoster { showRoster = false }
        }
        .onChange(of: showRoster) { _, open in
            if usePopoverPresentation {
                if open { router.openSidebarPopoverIds.insert(instanceId) }
                else { router.openSidebarPopoverIds.remove(instanceId) }
                if !open && router.usageOverlays.pendingOverlay == .usage {
                    #if os(macOS)
                    router.usageOverlays.consumePendingOverlayAfterDismiss(dismissed: .usageRoster)
                    #else
                    let startNonce = router.dismissUsageNonce
                    Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(350))
                        guard !showRoster, router.dismissUsageNonce == startNonce else { return }
                        router.usageOverlays.consumePendingOverlayAfterDismiss(dismissed: .usageRoster)
                    }
                    #endif
                }
            } else if !usesGlobalCompactSheet, open {
                router.openCompactRosterSheetIds.insert(instanceId)
            }
        }
        .onAppear { consumeRosterDeepLinkIfEligible() }
        .onDisappear {
            let owned = showRoster
                || router.openSidebarPopoverIds.remove(instanceId) != nil
                || router.openCompactRosterSheetIds.remove(instanceId) != nil
            pendingOpenDetails = false
            showRoster = false
            if owned, router.usageOverlays.pendingOverlay == .usage {
                router.usageOverlays.consumePendingOverlayAfterDismiss(dismissed: .usageRoster)
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width in
            if abs(width - availableWidth) > 1 { availableWidth = width }
            if width > 0 && router.showUsageRoster { consumeRosterDeepLinkIfEligible() }
        }
        .task(id: PollKey(token: store.config?.token, active: scenePhase == .active, tabActive: isActiveTab, windowActive: isWindowActive)) {
            guard store.config != nil, scenePhase == .active, isActiveTab, isWindowActive else { return }
            dev.retainUsageChipsPolling(triggerImmediate: store.connection.isLive)
            defer { dev.releaseUsageChipsPolling() }
            await awaitUsageTaskCancellation()
        }
        .onChange(of: store.connection.isLive) { wasLive, isLive in
            if !wasLive && isLive && store.config != nil && scenePhase == .active && isActiveTab && isWindowActive {
                let clearErr = dev.usageRefreshError != nil && !dev.refreshingUsage
                Task { await dev.loadUsageChips(force: clearErr) }
            }
        }
    }

    @ViewBuilder
    private func content(snap: UsageChipsSnapshot, now: Date) -> some View {
        let gap: CGFloat = style == .compactHeader ? 6 : 4
        let isCompactBar = style == .sidebar || style == .statusBar
        let showStaleTag: Bool = {
            switch snap.freshness {
            case .live, .neverLoaded: return false
            case .stale: return true
            case .loadFailed: return !snap.chips.isEmpty
            case .offline(let mins):
                if isCompactBar { return (mins ?? 0) > 0 }
                return !(style == .compactHeader && snap.chips.isEmpty)
            }
        }()
        let fontScale = max(1.0, Double(scaledChipBase / 11.0))
        let leadingReserve: Double = (style == .compactHeader && showLeadingTitle && !snap.chips.isEmpty) ? (58 * fontScale) : 0
        let staleReserve: Double = showStaleTag ? ((isCompactBar ? 56 : (snap.freshness.isOffline ? 112 : 62)) * fontScale) : 0
        let effectiveWidth = availableWidth > 0 ? max(60, Double(availableWidth) - staleReserve - leadingReserve) : (style == .statusBar ? 340 : 220)
        let layout = UsageChipsLayout.choose(
            availableWidth: effectiveWidth,
            chips: snap.chips.map { UsageChipsLayout.estimatedWidthSpec(for: $0, fontScale: fontScale) },
            chipGap: Double(gap),
            overflowChipWidth: (32 * fontScale).rounded(.up)
        )
        let chipById = Dictionary(uniqueKeysWithValues: snap.chips.map { ($0.id, $0) })
        let visibleChips = layout.visibleIds.compactMap { chipById[$0] }
        let collapsedChips = layout.collapsedIds.compactMap { chipById[$0] }

        let chipsCluster = HStack(spacing: gap) {
            if style == .compactHeader && showLeadingTitle && !snap.chips.isEmpty {
                Text("모델 사용량").font(.caption2.weight(.semibold)).foregroundStyle(.secondary).fixedSize(horizontal: true, vertical: false)
            }
            if snap.chips.isEmpty {
                emptyTrigger(snap: snap)
            } else {
                ForEach(visibleChips) { chip in
                    chipButton(chip: chip, showName: layout.mode == .detailed, snap: snap, now: now)
                }
                if !collapsedChips.isEmpty {
                    overflowChip(hidden: collapsedChips, snap: snap, now: now)
                }
            }
            if showStaleTag {
                Button { openRoster(family: nil) } label: { freshnessBadge(snap.freshness) }
                    .buttonStyle(.plain)
            }
        }
        .fixedSize(horizontal: true, vertical: false)
        .padding(.trailing, style == .statusBar ? 2 : 0)

        #if os(iOS)
        let rowHeight: CGFloat = style == .statusBar ? 22 : max(40, ceil(scaledChipBase * 3.6))
        #else
        let rowHeight: CGFloat = style == .statusBar ? 22 : max(26, ceil(scaledChipBase * 2.4))
        #endif

        Color.clear
            .frame(minWidth: 0, maxWidth: .infinity)
            .frame(height: rowHeight)
            .overlay(alignment: style == .statusBar ? .trailing : .leading) {
                if usePopoverPresentation {
                    let targetHeight = popoverTargetHeight(for: snap)
                    chipsCluster
                        .popover(isPresented: $showRoster, attachmentAnchor: .rect(.bounds), arrowEdge: popoverArrowEdge) {
                            rosterView(snap: snap, now: now, isSheet: false)
                                #if os(macOS)
                                .frame(width: 368, height: targetHeight)
                                #else
                                .frame(width: 368)
                                .frame(minHeight: 240, idealHeight: targetHeight, maxHeight: 520)
                                .presentationCompactAdaptation(.popover)
                                #endif
                        }
                        #if os(iOS)
                        .onChange(of: showRoster) { _, open in
                            if !open && pendingOpenDetails {
                                pendingOpenDetails = false
                                let startNonce = router.dismissUsageNonce
                                Task { @MainActor in
                                    try? await Task.sleep(for: .milliseconds(350))
                                    guard !showRoster, router.dismissUsageNonce == startNonce else { return }
                                    triggerOpenDetails()
                                }
                            }
                        }
                        #endif
                } else if usesGlobalCompactSheet {
                    chipsCluster
                } else {
                    chipsCluster
                        .sheet(isPresented: $showRoster, onDismiss: {
                            router.openCompactRosterSheetIds.remove(instanceId)
                            if pendingOpenDetails {
                                pendingOpenDetails = false
                                triggerOpenDetails()
                            } else {
                                router.usageOverlays.consumePendingOverlayAfterDismiss(dismissed: .usageRoster)
                            }
                        }) {
                            NavigationStack { rosterView(snap: snap, now: now, isSheet: true) }
                                .presentationDetents([.medium, .large])
                                .presentationDragIndicator(.visible)
                        }
                }
            }
            .clipped()
    }

    private func popoverTargetHeight(for snap: UsageChipsSnapshot) -> CGFloat {
        guard !snap.chips.isEmpty else { return 250 }
        let accountCount = snap.chips.reduce(0) { $0 + $1.accounts.count }
        return min(520, max(280, CGFloat(92 + snap.chips.count * 44 + accountCount * 120)))
    }

    private func openRoster(family: UsageProviderFamily?) {
        Haptics.tap()
        if usesGlobalCompactSheet {
            router.openUsageRoster(family: family, inScene: usageSceneId)
            return
        }
        focusedFamily = family
        router.usageOverlays.pendingOverlay = nil
        showRoster = true
    }

    private func openUsageDetails() {
        #if os(macOS)
        showRoster = false
        triggerOpenDetails()
        #else
        pendingOpenDetails = true
        showRoster = false
        #endif
    }

    private func triggerOpenDetails() {
        if let onOpenUsageDetails { onOpenUsageDetails() }
        else { router.openUsageScreen(inScene: usageSceneId) }
    }

    private func chipButton(chip: ProviderUsageChip, showName: Bool, snap: UsageChipsSnapshot, now: Date) -> some View {
        Button { openRoster(family: chip.family) } label: {
            HStack(spacing: 4) {
                ProviderFamilyIcon(family: chip.family, size: 11)
                if showName {
                    Text(chip.family.shortLabel)
                        .font(.caption2.weight(.medium)).foregroundStyle(.secondary).lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }
                Text(chip.percentText)
                    .font(.caption2.weight(.semibold)).monospacedDigit()
                    .foregroundStyle(chip.hasQuotaWindow ? chip.level.foregroundTint : .secondary)
                    .lineLimit(1).fixedSize(horizontal: true, vertical: false)
                if showName && chip.isEstimated && !chip.isBlocked {
                    Text("추정").font(.system(size: 9, weight: .semibold)).foregroundStyle(.secondary)
                        .padding(.horizontal, 4).padding(.vertical, 1)
                        .background(Capsule().fill(Color.primary.opacity(0.08)))
                        .lineLimit(1).fixedSize(horizontal: true, vertical: false)
                }
            }
            .padding(.horizontal, showName ? 7 : 5)
            .padding(.vertical, style == .compactHeader ? 4 : 2)
            #if os(iOS)
            .frame(minHeight: style == .statusBar ? 20 : 28)
            #endif
            .background(Capsule().fill(chip.level.chipBackground))
            .overlay {
                if chip.hasQuotaWindow {
                    let hotBorder = (chip.hasHotSeat ? chip.hotSeatLevel : nil).flatMap { $0 > chip.level ? $0 : nil }
                    Capsule().strokeBorder(hotBorder?.chipBorder ?? chip.level.chipBorder, lineWidth: hotBorder != nil ? 1 : 0.75)
                } else {
                    Capsule().strokeBorder(chip.level.chipBorder, style: StrokeStyle(lineWidth: 0.75, dash: [3, 2]))
                }
            }
            .overlay(alignment: .topTrailing) {
                if chip.hasHotSeat, let hotLevel = chip.hotSeatLevel {
                    Circle().fill(hotLevel.barTint)
                        .frame(width: style == .compactHeader ? 7 : 6, height: style == .compactHeader ? 7 : 6)
                        .overlay(Circle().strokeBorder(.background, lineWidth: 1))
                        .offset(x: 1, y: -1)
                }
            }
            .opacity(snap.freshness.isOffline ? 0.72 : 1)
            #if os(iOS)
            .padding(.vertical, style == .statusBar ? 1 : 6)
            .contentShape(Rectangle())
            #else
            .contentShape(Capsule())
            #endif
        }
        .buttonStyle(.plain)
        .help(chip.tooltipText(now: now, freshness: snap.freshness, periodIsDaily: snap.periodIsDaily))
        .accessibilityLabel(chipAccessibilityLabel(chip: chip, snap: snap, now: now))
    }

    private func chipAccessibilityLabel(chip: ProviderUsageChip, snap: UsageChipsSnapshot, now: Date) -> String {
        var parts: [String] = []
        if chip.hasQuotaWindow {
            if let win = chip.tightestWindow {
                let est = win.estimated ? " (추정)" : ""
                if chip.isBlocked, let reason = chip.accounts.compactMap({ $0.blockReasonLine(now: now) }).first {
                    parts.append("\(chip.family.displayName) \(reason)")
                } else {
                    parts.append("\(chip.family.displayName) \(win.limitLine(now: now))\(est)")
                }
            } else {
                parts.append("\(chip.family.displayName) \(chip.percentText)")
            }
        } else {
            parts.append("\(chip.family.displayName) 한도 없음 · \(snap.periodIsDaily ? "오늘" : "기간") \(chip.percentText) 토큰")
        }
        if chip.hasHotSeat, let hot = chip.hotSeatSummary {
            parts.append("\(chip.hotSeatLevel == .danger ? "다른 계정 한도 임박" : "다른 계정 주의"): \(hot)")
        }
        return parts.joined(separator: ", ")
    }

    private func overflowChip(hidden: [ProviderUsageChip], snap: UsageChipsSnapshot, now: Date) -> some View {
        let worst = hidden.map(\.level).max() ?? .normal
        let tip = hidden.map { $0.tooltipText(now: now, freshness: snap.freshness, periodIsDaily: snap.periodIsDaily) }.joined(separator: "\n")
        return Button { openRoster(family: nil) } label: {
            Text("+\(hidden.count)")
                .font(.caption2.weight(.semibold)).monospacedDigit().lineLimit(1).fixedSize(horizontal: true, vertical: false)
                .foregroundStyle(worst == .normal ? .secondary : worst.foregroundTint)
                .padding(.horizontal, 6).padding(.vertical, 2)
                #if os(iOS)
                .frame(minHeight: style == .statusBar ? 20 : 28)
                #endif
                .background(Capsule().fill(worst.chipBackground))
                .overlay(Capsule().strokeBorder(worst.chipBorder, lineWidth: 0.75))
                #if os(iOS)
                .padding(.vertical, style == .statusBar ? 1 : 6).contentShape(Rectangle())
                #else
                .contentShape(Capsule())
                #endif
        }
        .buttonStyle(.plain)
        .help(tip)
        .accessibilityLabel("추가 프로바이더 \(hidden.count)개 보기")
    }

    private func emptyTrigger(snap: UsageChipsSnapshot) -> some View {
        let isError = snap.freshness.isLoadFailed
        let iconName = snap.freshness.isOffline ? "wifi.slash" : (isError ? "exclamationmark.triangle" : "chart.bar.xaxis")
        let title: String = switch snap.freshness {
        case .neverLoaded: dev.refreshingUsage ? "사용량 불러오는 중" : "모델 사용량"
        case .loadFailed: "사용량 오류"
        case .offline: style == .compactHeader ? "오프라인" : "모델 사용량"
        default: "모델 사용량"
        }
        return Button {
            if isError { Task { await dev.loadUsageChips(force: true) } }
            openRoster(family: nil)
        } label: {
            HStack(spacing: 4) {
                if dev.refreshingUsage && snap.freshness == .neverLoaded { ProgressView().controlSize(.mini) }
                else { Image(systemName: iconName).font(.caption2) }
                Text(title).font(.caption2.weight(.medium)).lineLimit(1)
                if isError { Image(systemName: "arrow.clockwise").font(.system(size: 9, weight: .semibold)) }
            }
            .foregroundStyle(isError ? .orange : .secondary)
            .padding(.horizontal, 7).padding(.vertical, 2)
            #if os(iOS)
            .frame(minHeight: style == .statusBar ? 20 : 28)
            #endif
            .background(Capsule().fill(isError ? Color.orange.opacity(0.12) : Color.primary.opacity(0.05)))
            #if os(iOS)
            .padding(.vertical, style == .statusBar ? 1 : 6).contentShape(Rectangle())
            #else
            .contentShape(Capsule())
            #endif
        }
        .buttonStyle(.plain)
        .help("모델별 한도와 계정 사용량 보기")
    }

    private func freshnessBadge(_ freshness: UsageFreshness) -> some View {
        let hidesOffline = style == .sidebar || style == .statusBar
        let label: String = {
            if hidesOffline, case .offline(let mins) = freshness, let mins, mins > 0 { return UsageChipsFormat.ageMinutesLabel(mins) }
            return freshness.shortLabel
        }()
        let isAlert = freshness.isOffline || freshness.isLoadFailed
        let symbol = (freshness.isOffline && !hidesOffline) ? "wifi.slash" : (freshness.isLoadFailed ? "exclamationmark.triangle" : "clock.arrow.circlepath")
        return HStack(spacing: 3) {
            Image(systemName: symbol).font(.caption2.weight(.semibold))
            Text(label).font(.caption2.weight(.medium)).monospacedDigit().lineLimit(1).fixedSize(horizontal: true, vertical: false)
        }
        .foregroundStyle(isAlert ? .orange : .secondary)
        .help(freshness.isOffline ? "오프라인 · 캐시 데이터" : (freshness.isLoadFailed ? "사용량 불러오기 실패" : "마지막 갱신: \(freshness.shortLabel)"))
    }

    private func rosterView(snap: UsageChipsSnapshot, now: Date, isSheet: Bool) -> some View {
        UsageRosterPopoverView(
            snapshot: snap, now: now, focusedFamily: focusedFamily,
            isRefreshing: dev.refreshingUsage, refreshError: dev.usageRefreshError,
            isSheet: isSheet, showDetailsLink: showDetailsLink,
            onRefresh: { Task { await dev.loadUsageChips(force: true) } },
            onOpenDetails: { openUsageDetails() },
            onDismiss: { showRoster = false }
        )
    }
}

/// Account roster shown inside the Mac/iPad popover and iPhone sheet.
struct UsageRosterPopoverView: View {
    var snapshot: UsageChipsSnapshot
    var now: Date
    var focusedFamily: UsageProviderFamily?
    var isRefreshing: Bool
    var refreshError: String?
    var isSheet: Bool
    var showDetailsLink: Bool
    var onRefresh: () -> Void
    var onOpenDetails: () -> Void
    var onDismiss: () -> Void

    @ScaledMetric(relativeTo: .caption2) private var windowLabelWidth: CGFloat = 38

    private var orderedChips: [ProviderUsageChip] {
        let byUrgency = snapshot.chips.enumerated().sorted { a, b in
            a.element.level != b.element.level ? a.element.level > b.element.level : a.offset < b.offset
        }.map(\.element)
        guard let focused = focusedFamily else { return byUrgency }
        return byUrgency.filter { $0.family == focused } + byUrgency.filter { $0.family != focused }
    }

    var body: some View {
        VStack(spacing: 0) {
            if !isSheet {
                popoverHeader
                Divider()
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    if isSheet && !showDetailsLink && snapshot.todayTokens > 0 {
                        Text("\(snapshot.periodIsDaily ? "오늘" : "누적") \(UsageFormat.compactTokens(snapshot.todayTokens)) tok")
                            .font(.caption.weight(.semibold)).monospacedDigit().foregroundStyle(.secondary)
                    }
                    if !orderedChips.isEmpty && (snapshot.freshness.isOffline || refreshError != nil) {
                        HStack(spacing: 8) {
                            StudioBanner(
                                message: "\(snapshot.freshness.isOffline ? "오프라인" : "갱신 실패") · \(offlineOrErrorDetail)",
                                symbol: snapshot.freshness.isOffline ? "wifi.slash" : "exclamationmark.triangle.fill",
                                tint: .orange
                            )
                            Button("재시도", action: onRefresh)
                                .font(.caption2.weight(.semibold)).buttonStyle(.bordered).controlSize(.mini).disabled(isRefreshing)
                        }
                    }
                    if snapshot.anomalyCount > 0 {
                        let banner = StudioBanner(message: "사용량 이상 경고 \(snapshot.anomalyCount)건", symbol: "exclamationmark.triangle.fill", tint: .red)
                        if showDetailsLink {
                            Button(action: onOpenDetails) { banner }.buttonStyle(.plain)
                        } else {
                            banner
                        }
                    }
                    if orderedChips.isEmpty {
                        emptyState
                    } else {
                        ForEach(orderedChips) { providerSection($0) }
                    }
                }
                .padding(12)
            }
            if showDetailsLink {
                Divider()
                footerBar
            }
        }
        .modifier(SheetChromeModifier(isSheet: isSheet, freshness: snapshot.freshness, isRefreshing: isRefreshing, onRefresh: onRefresh, onDismiss: onDismiss))
    }

    @ViewBuilder
    private var emptyState: some View {
        VStack(spacing: 8) {
            if isRefreshing && snapshot.freshness == .neverLoaded {
                ProgressView()
                Text("사용량을 불러오고 있어요").font(.subheadline.weight(.medium)).foregroundStyle(.secondary)
            } else {
                let isErr = snapshot.freshness.isOffline || refreshError != nil
                Image(systemName: snapshot.freshness.isOffline ? "wifi.slash" : (isErr ? "exclamationmark.triangle.fill" : "chart.bar.xaxis"))
                    .font(.title2).foregroundStyle(isErr ? .orange : .secondary)
                Text(snapshot.freshness.isOffline ? "오프라인 상태예요" : (isErr ? "사용량을 불러오지 못했어요" : "표시할 프로바이더 사용량이 아직 없어요"))
                    .font(.subheadline.weight(.semibold))
                Text(isErr ? offlineOrErrorDetail : "AI를 호출하거나 개발 세션을 실행하면 계정별 한도가 여기에 모여요.")
                    .font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
                Button(isErr ? "다시 시도" : "지금 새로고침", action: onRefresh)
                    .buttonStyle(.bordered).controlSize(.small).disabled(isRefreshing)
            }
        }
        .frame(maxWidth: .infinity).padding(.vertical, 24)
    }

    private var popoverHeader: some View {
        let isAlert = snapshot.freshness.isOffline || snapshot.freshness.isLoadFailed
        let tint: Color = isAlert ? .orange : (snapshot.freshness == .live ? .green : .secondary)
        return HStack(spacing: 8) {
            Text("모델 사용량 · 한도").font(.subheadline.weight(.semibold))
            StudioBadge(text: snapshot.freshness.shortLabel, tint: tint)
            Spacer(minLength: 4)
            Button(action: onRefresh) {
                if isRefreshing { ProgressView().controlSize(.small) }
                else { Image(systemName: "arrow.clockwise").font(.caption.weight(.semibold)) }
            }
            .buttonStyle(.borderless).disabled(isRefreshing)
            .help("사용량과 한도 지금 새로고침").accessibilityLabel("새로고침")
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
    }

    private var offlineOrErrorDetail: String {
        switch snapshot.freshness {
        case .offline(let mins):
            if let mins, mins > 0 { return "마지막 데이터(\(UsageChipsFormat.ageMinutesLabel(mins)))를 표시 중이에요." }
            return snapshot.chips.isEmpty ? "연결이 복구되면 자동으로 불러와요." : "마지막 캐시 데이터를 표시 중이에요."
        default:
            return refreshError ?? "잠시 후 다시 시도해 주세요."
        }
    }

    private func providerSection(_ chip: ProviderUsageChip) -> some View {
        let isFocused = focusedFamily == chip.family
        return StudioCard(tint: isFocused ? .accentColor : nil, padding: 10, spacing: 8) {
            HStack(spacing: 6) {
                ProviderFamilyIcon(family: chip.family, size: 15)
                Text(chip.family.displayName).font(.subheadline.weight(.semibold))
                if chip.hasQuotaWindow {
                    StudioBadge(text: chip.percentText, tint: chip.level == .normal ? .secondary : chip.level.foregroundTint)
                    if chip.isEstimated && !chip.isBlocked { StudioBadge(text: "추정", tint: .secondary) }
                }
                Spacer(minLength: 4)
                if chip.todayTokens > 0 || chip.todayEstKrw > 0 || chip.todayCostKrw > 0 {
                    let spend = chip.todayCostKrw > 0 ? UsageFormat.krw(chip.todayCostKrw) : "환산 \(UsageFormat.krw(chip.todayEstKrw))"
                    Text("\(UsageFormat.compactTokens(chip.todayTokens)) · \(spend)")
                        .font(.caption2).monospacedDigit().foregroundStyle(.secondary)
                }
            }
            ForEach(chip.accounts) { accountRow($0, showPreferredBadge: chip.accounts.count > 1) }
        }
    }

    private func accountRow(_ account: UsageRosterAccount, showPreferredBadge: Bool) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .top, spacing: 6) {
                ProviderFamilyIcon(family: account.family, vendor: account.vendor, size: 14).padding(.top, 1)
                VStack(alignment: .leading, spacing: 2) {
                    Text(account.label).font(.caption.weight(.semibold)).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                    HStack(spacing: 5) {
                        Text(account.planDisplay).font(.caption2.weight(.medium))
                            .foregroundStyle(account.isPlanUnknown ? .tertiary : .secondary).lineLimit(1)
                        if showPreferredBadge && account.isPreferredByRouter {
                            StudioBadge(text: "라우터 우선", symbol: "sparkles", tint: .green)
                        }
                    }
                }
                .layoutPriority(1)
                Spacer(minLength: 4)
                if account.isBlocked {
                    StudioBadge(text: "차단", tint: .red)
                } else if let hr = account.headroom {
                    Text(String(format: "여유 %.1fx", hr))
                        .font(.caption2.monospacedDigit()).foregroundStyle(hr < 0.4 ? .orange : .secondary).fixedSize()
                }
            }
            if let reason = account.blockReasonLine(now: now), !account.limitLines(now: now).contains(reason) {
                Label(reason, systemImage: "nosign").font(.caption2.weight(.semibold)).foregroundStyle(.red).lineLimit(2)
            }
            ForEach(Array(account.allWindows.enumerated()), id: \.offset) { _, w in windowRow(w) }
            if let balance = account.balanceLabel {
                Label(balance, systemImage: "wallet.pass").font(.caption2.weight(.semibold)).monospacedDigit().foregroundStyle(.secondary)
            }
            if !account.hasQuotaWindow && account.balance == nil {
                Text("한도 추적 없음 · \(snapshot.periodIsDaily ? "오늘" : "기간") 사용량만 표시해요")
                    .font(.caption2).foregroundStyle(.tertiary)
            }
            HStack(spacing: 4) {
                let prefix = snapshot.periodIsDaily ? "오늘" : "기간"
                if account.todayTokens > 0 || account.todayCalls > 0 || account.todayEstKrw > 0 || account.todayCostKrw > 0 {
                    let calls = account.todayCalls > 0 ? " · \(Int(account.todayCalls))회" : ""
                    Text("\(prefix) \(UsageFormat.compactTokens(account.todayTokens)) tok · \(account.todaySpendLabel)\(calls)")
                        .font(.caption2).monospacedDigit().foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.85)
                } else {
                    Text("\(prefix) 사용 기록 없음").font(.caption2).foregroundStyle(.tertiary).lineLimit(1)
                }
                Spacer(minLength: 4)
                if account.isLiveReading {
                    HStack(spacing: 3) {
                        Circle().fill(.green).frame(width: 5, height: 5)
                        Text(account.lastReadingLabel(now: now).map { "실시간 · \($0)" } ?? "실시간")
                            .font(.caption2).monospacedDigit().foregroundStyle(.secondary).lineLimit(1).fixedSize()
                    }
                } else if let label = account.lastReadingLabel(now: now) {
                    Text(label).font(.caption2).monospacedDigit().foregroundStyle(.tertiary).lineLimit(1).fixedSize()
                }
            }
        }
        .padding(8)
        .background(RoundedRectangle(cornerRadius: StudioRadius.control, style: .continuous).fill(Color.primary.opacity(0.03)))
    }

    private func windowRow(_ w: UsageChipWindow) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                Text(w.displayLabel).font(.caption2.weight(.medium)).foregroundStyle(.secondary)
                    .lineLimit(1).frame(width: windowLabelWidth, alignment: .leading)
                StudioMeter(ratio: w.usedPercent / 100.0, tint: w.level.barTint, height: 5)
                Text(w.estimated ? "~\(w.roundedPercent)%" : "\(w.roundedPercent)%")
                    .font(.caption2.weight(.bold)).monospacedDigit().lineLimit(1)
                    .foregroundStyle(w.level == .normal ? .primary : w.level.foregroundTint)
                    .frame(minWidth: 38, alignment: .trailing)
            }
            HStack(spacing: 4) {
                if w.estimated { Text("추정 ·").foregroundStyle(.tertiary) }
                Text(w.limitLine(now: now))
                    .foregroundStyle(w.level == .normal ? .secondary : w.level.foregroundTint)
                    .lineLimit(2).fixedSize(horizontal: false, vertical: true)
            }
            .font(.caption2).monospacedDigit().padding(.leading, windowLabelWidth + 6)
        }
    }

    private var footerBar: some View {
        HStack(spacing: 8) {
            if snapshot.todayTokens > 0 || snapshot.todayEstKrw > 0 {
                Text("\(snapshot.periodIsDaily ? "오늘" : "누적") \(UsageFormat.compactTokens(snapshot.todayTokens)) · 환산 \(UsageFormat.krw(snapshot.todayEstKrw))")
                    .font(.caption2.weight(.medium)).monospacedDigit().foregroundStyle(.secondary).lineLimit(1)
            } else {
                Text("계정별 상세 사용량").font(.caption2).foregroundStyle(.secondary)
            }
            Spacer(minLength: 4)
            Button(action: onOpenDetails) {
                HStack(spacing: 4) {
                    Image(systemName: "chart.bar.xaxis").font(.caption)
                    Text("사용량 자세히").font(.caption.weight(.semibold))
                    Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.secondary)
                }
            }
            .buttonStyle(.borderless)
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
    }
}

private struct SheetChromeModifier: ViewModifier {
    var isSheet: Bool
    var freshness: UsageFreshness
    var isRefreshing: Bool
    var onRefresh: () -> Void
    var onDismiss: () -> Void

    private var freshnessTint: Color {
        (freshness.isOffline || freshness.isLoadFailed) ? .orange : (freshness == .live ? .green : .secondary)
    }

    func body(content: Content) -> some View {
        if isSheet {
            content
                .navigationTitle("모델 사용량 · 한도")
                #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
                #endif
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("닫기", action: onDismiss) }
                    ToolbarItem(placement: .principal) {
                        VStack(spacing: 1) {
                            Text("모델 사용량 · 한도").font(.subheadline.weight(.semibold))
                            HStack(spacing: 4) {
                                Circle().fill(freshnessTint).frame(width: 5, height: 5)
                                Text(freshness.shortLabel).font(.caption2.weight(.medium)).monospacedDigit()
                                    .foregroundStyle((freshness.isOffline || freshness.isLoadFailed) ? .orange : .secondary)
                            }
                        }
                    }
                    ToolbarItem(placement: .primaryAction) {
                        Button(action: onRefresh) {
                            if isRefreshing { ProgressView().controlSize(.small) }
                            else { Image(systemName: "arrow.clockwise") }
                        }
                        .disabled(isRefreshing).accessibilityLabel("새로고침")
                    }
                }
        } else {
            content
        }
    }
}

private func awaitUsageTaskCancellation() async {
    let stream = AsyncStream<Void> { _ in }
    for await _ in stream {}
}

struct UsageTickSchedule: TimelineSchedule {
    var active: Bool
    var interval: TimeInterval = 30

    struct Entries: Sequence, IteratorProtocol {
        var current: Date
        let interval: TimeInterval
        var remainingOnce: Bool

        mutating func next() -> Date? {
            if remainingOnce { remainingOnce = false; return current }
            guard interval > 0 else { return nil }
            let d = current
            current = current.addingTimeInterval(interval)
            return d
        }
    }

    func entries(from startDate: Date, mode: TimelineScheduleMode) -> Entries {
        Entries(current: startDate, interval: active ? interval : 0, remainingOnce: !active)
    }
}

#if os(macOS)
enum UsageMacWindowHelper {
    @MainActor
    static func isKeyOrSoleMainWindow(_ controlActiveState: ControlActiveState) -> Bool {
        if controlActiveState == .key { return true }
        let normalWindows = NSApp.windows.filter {
            $0.isVisible && $0.canBecomeKey && $0.level == .normal && !$0.isSheet && $0.sheetParent == nil
        }
        let mainGroup = normalWindows.filter { $0.identifier?.rawValue.hasPrefix("main") == true }
        let candidates = mainGroup.isEmpty
            ? normalWindows.filter { !($0.identifier?.rawValue.localizedCaseInsensitiveContains("settings") ?? false) }
            : mainGroup
        return candidates.count <= 1
    }
}
#endif

extension AppStore {
    func isOnlineForUsage(hasRefreshError: Bool) -> Bool {
        switch connection {
        case .live: true
        case .offline, .unpaired, .reconnecting: false
        case .connecting, .locked: !hasRefreshError
        }
    }
}

#if os(iOS)
struct UsageGlobalRosterSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(\.scenePhase) private var scenePhase

    var focusedFamily: UsageProviderFamily?
    var onOpenDetails: () -> Void
    var onDismiss: () -> Void

    private struct SheetPollKey: Hashable { var token: String?; var active: Bool }

    var body: some View {
        TimelineView(UsageTickSchedule(active: scenePhase == .active)) { ctx in
            let snap = dev.usageChipsSnapshot(isOnline: store.isOnlineForUsage(hasRefreshError: dev.usageRefreshError != nil), now: ctx.date)
            NavigationStack {
                UsageRosterPopoverView(
                    snapshot: snap, now: ctx.date, focusedFamily: focusedFamily,
                    isRefreshing: dev.refreshingUsage, refreshError: dev.usageRefreshError,
                    isSheet: true, showDetailsLink: true,
                    onRefresh: { Task { await dev.loadUsageChips(force: true) } },
                    onOpenDetails: onOpenDetails, onDismiss: onDismiss
                )
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .task(id: SheetPollKey(token: store.config?.token, active: scenePhase == .active)) {
            guard store.config != nil, scenePhase == .active else { return }
            dev.retainUsageChipsPolling(triggerImmediate: true)
            defer { dev.releaseUsageChipsPolling() }
            await awaitUsageTaskCancellation()
        }
    }
}

struct UsageChipsToolbarButton: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.isActiveTab) private var isActiveTab
    @Environment(\.usageSceneId) private var usageSceneId

    private struct PollKey: Hashable { var token: String?; var active: Bool; var tabActive: Bool }

    var body: some View {
        TimelineView(UsageTickSchedule(active: isActiveTab && scenePhase == .active)) { ctx in
            let snap = dev.usageChipsSnapshot(isOnline: store.isOnlineForUsage(hasRefreshError: dev.usageRefreshError != nil), now: ctx.date)
            let lead = snap.chips.max { a, b in
                (a.level, a.hotSeatLevel ?? .normal, -a.family.sortOrder) < (b.level, b.hotSeatLevel ?? .normal, -b.family.sortOrder)
            }
            let anyHot = snap.chips.compactMap { chip -> UsageChipLevel? in
                guard chip.hasHotSeat, let hot = chip.hotSeatLevel, hot > chip.level else { return nil }
                return hot
            }.max()
            let extra = max(0, snap.chips.count - 1)
            let isError = snap.freshness.isLoadFailed
            Button {
                Haptics.tap()
                if snap.chips.isEmpty && isError { Task { await dev.loadUsageChips(force: true) } }
                router.openUsageRoster(family: lead?.family, inScene: usageSceneId)
            } label: {
                HStack(spacing: 4) {
                    if let lead {
                        ProviderFamilyIcon(family: lead.family, size: 12)
                        Text(lead.percentText).font(.caption2.weight(.semibold)).monospacedDigit()
                            .foregroundStyle(lead.hasQuotaWindow ? lead.level.foregroundTint : .secondary).lineLimit(1)
                        if extra > 0 { Text("+\(extra)").font(.caption2.weight(.semibold)).monospacedDigit().foregroundStyle(.secondary) }
                        if let hot = anyHot { Circle().fill(hot.barTint).frame(width: 6, height: 6) }
                    } else if snap.freshness.isOffline {
                        Image(systemName: "wifi.slash").font(.caption2).foregroundStyle(.orange)
                        Text("오프라인").font(.caption2.weight(.medium)).foregroundStyle(.orange).lineLimit(1)
                    } else if isError {
                        Image(systemName: "exclamationmark.triangle").font(.caption2).foregroundStyle(.orange)
                        Text("사용량 재시도").font(.caption2.weight(.medium)).foregroundStyle(.orange).lineLimit(1)
                    } else {
                        Image(systemName: "chart.bar.xaxis").font(.caption2).foregroundStyle(.secondary)
                        Text("모델 사용량").font(.caption2.weight(.medium)).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
                .fixedSize(horizontal: true, vertical: false)
            }
            .accessibilityLabel(lead.map { "\($0.family.displayName) \($0.percentText)" } ?? "모델 사용량 보기")
        }
        .task(id: PollKey(token: store.config?.token, active: scenePhase == .active, tabActive: isActiveTab)) {
            guard store.config != nil, scenePhase == .active, isActiveTab else { return }
            dev.retainUsageChipsPolling(triggerImmediate: store.connection.isLive)
            defer { dev.releaseUsageChipsPolling() }
            await awaitUsageTaskCancellation()
        }
        .onChange(of: store.connection.isLive) { wasLive, isLive in
            if !wasLive && isLive && store.config != nil && scenePhase == .active && isActiveTab {
                let clearErr = dev.usageRefreshError != nil && !dev.refreshingUsage
                Task { await dev.loadUsageChips(force: clearErr) }
            }
        }
    }
}
#endif

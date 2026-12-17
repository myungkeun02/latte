import SwiftUI
import StudioCore

// Per-provider usage chips bar and account roster popover/sheet.
// Adapted from Orca's status-bar usage UI (stablyai/orca, MIT):
// - src/renderer/src/components/status-bar/StatusBarUsageArea.tsx
// - src/renderer/src/components/status-bar/usage/StatusBarProviderSegment.tsx
// - src/renderer/src/components/status-bar/usage/UsageRosterPanel.tsx
// - src/renderer/src/components/status-bar/usage/usage-overflow-chip.tsx
//
// Designed as a self-contained component shared by the Mac/iPad sidebar footer,
// iPhone Dev tab header, UsageScreen, and any window/menu status bar.

extension UsageChipLevel {
    /// Foreground text/accent color: <70 normal, 70–90 warn (orange), >90 or blocked danger (red).
    var foregroundTint: Color {
        switch self {
        case .normal: .primary
        case .warn: .orange
        case .danger: .red
        }
    }

    /// Bar fill color inside the roster popover/sheet (healthy emerald, warn orange, danger red).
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

/// Per-window / per-scene identifier injected by `RootView` so in-app sheet & popover triggers target only the originating window on macOS and iPadOS multi-window.
private struct UsageSceneIdKey: EnvironmentKey {
    static let defaultValue: UUID? = nil
}

extension EnvironmentValues {
    var usageSceneId: UUID? {
        get { self[UsageSceneIdKey.self] }
        set { self[UsageSceneIdKey.self] = newValue }
    }
}

/// Brand mark for a provider family or individual account vendor (reuses bundled `AgentLogo`).
struct ProviderFamilyIcon: View {
    var family: UsageProviderFamily
    var vendor: Vendor? = nil
    var size: CGFloat = 13

    var body: some View {
        AgentLogo(vendor: vendor ?? family.vendor, size: size)
    }
}

/// Self-contained per-provider usage chip row.
/// - Mac/iPad sidebar bottom: compact chips collapsing to icon+% (and `+N`) when narrow; click opens popover roster.
/// - iPhone Dev header & UsageScreen: compact chip row; tap opens the same roster as a sheet.
/// - Polls `GET views/usage?period=day` every 60s only while visible and active, and overlays live SSE rate-limit events.
struct UsageChipsBar: View {
    enum Style {
        /// Left-bottom sidebar footer on Mac & iPad.
        case sidebar
        /// Compact header strip on iPhone Dev tab & UsageScreen.
        case compactHeader
        /// Single-row strip suitable for a window status bar (shared integration hook for TOP-C's live status bar).
        case statusBar
    }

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

    /// iPadOS overrides `horizontalSizeClass` to `.compact` inside `NavigationSplitView`'s sidebar column,
    /// so `.sidebar` explicitly uses popover presentation on both macOS and iPadOS (`SplitRoot`).
    private var usePopoverPresentation: Bool {
        #if os(macOS)
        return true
        #else
        return style == .sidebar || style == .statusBar || sizeClass == .regular
        #endif
    }

    /// On compact iPhone (`TabRoot`), Dev header chips delegate to `TabRoot`'s global roster sheet so
    /// `axstudio://usage-roster` works from any tab and section deep links dismiss the sheet immediately.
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
            // On macOS NSPopover, `.trailing` opens to the right of the left sidebar; on iPadOS UIKit, `.leading` puts the arrow on the popover's left edge.
            #if os(macOS)
            return .trailing
            #else
            return .leading
            #endif
        case .statusBar:
            // Bottom window status bar: open popover above the bar.
            #if os(macOS)
            return .top
            #else
            return .bottom
            #endif
        case .compactHeader:
            // Top header inside UsageScreen: open popover below the chip row.
            #if os(macOS)
            return .bottom
            #else
            return .top
            #endif
        }
    }

    /// Treats `.connecting` as online while fresh REST fetches succeed (so initial load never flickers "오프라인");
    /// `.reconnecting` and `.offline` are treated as offline so reconnect drops surface staleness honestly.
    private var isOnlineForUsage: Bool {
        store.isOnlineForUsage(hasRefreshError: dev.usageRefreshError != nil)
    }

    /// In `SplitRoot` (Mac + iPad regular), the persistent `.statusBar` (or `.sidebar` when embedded directly) handles `axstudio://usage-roster`.
    /// Targets only the originating scene (when `usageTargetSceneId` is set) or the key/active window on external deep links.
    private var acceptsInlinePopoverDeepLink: Bool {
        guard style == .statusBar || style == .sidebar else { return false }
        if let target = router.usageTargetSceneId { return target == usageSceneId }
        #if os(macOS)
        return UsageMacWindowHelper.isKeyOrSoleMainWindow(controlActiveState)
        #else
        return scenePhase == .active
        #endif
    }

    private func consumeSidebarRosterDeepLinkIfEligible() {
        // Wait until the bar has a non-zero layout width so the popover anchor is positioned inside a visible frame.
        guard router.showUsageRoster, acceptsInlinePopoverDeepLink, availableWidth > 0 else { return }
        router.showUsageRoster = false
        router.usageTargetSceneId = nil
        focusedFamily = router.usageRosterFocusedFamily
        showRoster = true
    }

    var body: some View {
        // Keep 30s local countdown/freshness ticks running on visible Mac windows even when unfocused (second monitor);
        // only network polling (`retainUsageChipsPolling`) pauses when `isWindowActive` is false.
        TimelineView(UsageTickSchedule(active: isActiveTab && scenePhase == .active)) { ctx in
            let snap = dev.usageChipsSnapshot(
                fallbackReport: fallbackReport,
                isOnline: isOnlineForUsage,
                now: ctx.date
            )
            content(snap: snap, now: ctx.date)
        }
        .onChange(of: router.showUsageRoster) { _, requested in
            guard requested else { return }
            consumeSidebarRosterDeepLinkIfEligible()
        }
        .onChange(of: router.rosterRequestNonce) { _, _ in
            consumeSidebarRosterDeepLinkIfEligible()
        }
        .onChange(of: scenePhase) { _, _ in
            consumeSidebarRosterDeepLinkIfEligible()
        }
        #if os(macOS)
        .onChange(of: controlActiveState) { _, _ in
            consumeSidebarRosterDeepLinkIfEligible()
        }
        #endif
        .onChange(of: router.dismissRosterNonce) { _, _ in
            pendingOpenDetails = false
            if showRoster { showRoster = false }
        }
        .onChange(of: showRoster) { _, open in
            if usePopoverPresentation {
                if open {
                    router.openSidebarPopoverIds.insert(instanceId)
                } else {
                    router.openSidebarPopoverIds.remove(instanceId)
                }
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
            } else if !usesGlobalCompactSheet {
                // Local `.sheet` (e.g. UsageScreen on iPhone): register on open; remove in `.sheet(onDismiss:)` / `onDisappear`.
                if open { router.openCompactRosterSheetIds.insert(instanceId) }
            }
        }
        .onAppear {
            consumeSidebarRosterDeepLinkIfEligible()
        }
        .onDisappear {
            let ownedPopover = router.openSidebarPopoverIds.remove(instanceId) != nil
            let ownedSheet = router.openCompactRosterSheetIds.remove(instanceId) != nil
            let ownedOpen = showRoster || ownedPopover || ownedSheet
            pendingOpenDetails = false
            showRoster = false
            guard ownedOpen else { return }
            if router.usageOverlays.pendingOverlay == .usage {
                router.usageOverlays.consumePendingOverlayAfterDismiss(dismissed: .usageRoster)
            }
        }
        .onGeometryChange(for: CGFloat.self) { proxy in
            proxy.size.width
        } action: { width in
            if abs(width - availableWidth) > 1 { availableWidth = width }
            if width > 0 && router.showUsageRoster {
                consumeSidebarRosterDeepLinkIfEligible()
            }
        }
        .task(id: PollKey(
            token: store.config?.token,
            active: scenePhase == .active,
            tabActive: isActiveTab,
            windowActive: isWindowActive
        )) {
            guard store.config != nil, scenePhase == .active, isActiveTab, isWindowActive else { return }
            dev.retainUsageChipsPolling(triggerImmediate: store.connection.isLive)
            defer { dev.releaseUsageChipsPolling() }
            await awaitUsageTaskCancellation()
        }
        .onChange(of: store.connection.isLive) { wasLive, isLive in
            if !wasLive && isLive && store.config != nil && scenePhase == .active && isActiveTab && isWindowActive {
                let clearErrorImmediately = dev.usageRefreshError != nil && !dev.refreshingUsage
                Task { await dev.loadUsageChips(force: clearErrorImmediately) }
            }
        }
    }

    @ViewBuilder
    private func content(snap: UsageChipsSnapshot, now: Date) -> some View {
        let gap: CGFloat = style == .compactHeader ? 6 : 5
        // In the sidebar footer and bottom window status bar, connection state sits directly adjacent; avoid duplicating "오프라인" and only show staleness age.
        let showStaleTag: Bool = {
            switch snap.freshness {
            case .live, .neverLoaded: return false
            case .stale: return true
            case .loadFailed: return !snap.chips.isEmpty
            case .offline(let mins):
                if style == .sidebar || style == .statusBar { return (mins ?? 0) > 0 }
                // On compactHeader with empty chips, `emptyTrigger` itself renders the single offline pill.
                if style == .compactHeader && snap.chips.isEmpty { return false }
                return true
            }
        }()
        let fontScale = max(1.0, Double(scaledChipBase / 11.0))
        let leadingLabelReserve: Double = (style == .compactHeader && showLeadingTitle && !snap.chips.isEmpty) ? (58 * fontScale) : 0
        let staleReserve: Double = showStaleTag
            ? (((style == .sidebar || style == .statusBar) ? 56 : (snap.freshness.isOffline ? 112 : 62)) * fontScale)
            : 0
        let effectiveWidth = availableWidth > 0
            ? max(60, Double(availableWidth) - staleReserve - leadingLabelReserve)
            : (style == .statusBar ? 340 : 220)
        let specs = snap.chips.map { UsageChipsLayout.estimatedWidthSpec(for: $0, fontScale: fontScale) }
        let layout = UsageChipsLayout.choose(
            availableWidth: effectiveWidth,
            chips: specs,
            chipGap: Double(gap),
            overflowChipWidth: (32 * fontScale).rounded(.up)
        )
        let chipById = Dictionary(uniqueKeysWithValues: snap.chips.map { ($0.id, $0) })
        let visibleChips = layout.visibleIds.compactMap { chipById[$0] }
        let collapsedChips = layout.collapsedIds.compactMap { chipById[$0] }
        let showNames = layout.mode == .detailed

        let chipsCluster = HStack(spacing: gap) {
            if style == .compactHeader && showLeadingTitle && !snap.chips.isEmpty {
                Text("모델 사용량")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: true, vertical: false)
            }
            if snap.chips.isEmpty {
                emptyTrigger(snap: snap)
            } else {
                ForEach(visibleChips) { chip in
                    chipButton(chip: chip, showName: showNames, snap: snap, now: now)
                }
                if !collapsedChips.isEmpty {
                    overflowChip(hidden: collapsedChips, snap: snap, now: now)
                }
            }

            if showStaleTag {
                Button {
                    openRoster(family: nil)
                } label: {
                    freshnessBadge(snap.freshness)
                }
                .buttonStyle(.plain)
            }
        }
        .fixedSize(horizontal: true, vertical: false)
        .padding(.trailing, style == .statusBar ? 2 : 0)

        #if os(iOS)
        let rowHeight: CGFloat = style == .statusBar ? max(28, ceil(scaledChipBase * 2.55)) : max(40, ceil(scaledChipBase * 3.6))
        #else
        let rowHeight: CGFloat = max(28, ceil(scaledChipBase * 2.55))
        #endif

        // Decouple width measurement (`Color.clear`) from the tight `chipsCluster` so shrinking a window never locks layout
        // AND `.popover(attachmentAnchor: .rect(.bounds))` points directly at the actual chips/trigger instead of empty bar center.
        Color.clear
            .frame(minWidth: 0, maxWidth: .infinity)
            .frame(height: rowHeight)
            .overlay(alignment: style == .statusBar ? .trailing : .leading) {
                if usePopoverPresentation {
                    let targetHeight = popoverTargetHeight(for: snap)
                    chipsCluster
                        .popover(
                            isPresented: $showRoster,
                            attachmentAnchor: .rect(.bounds),
                            arrowEdge: popoverArrowEdge
                        ) {
                            rosterView(snap: snap, now: now, isSheet: false)
                                #if os(macOS)
                                .frame(width: 372, height: targetHeight)
                                #else
                                .frame(width: 372)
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
                                    // Wait for UIKit popover dismissal animation to finish before presenting UsageScreen sheet;
                                    // abort if a section deep link arrived or the user re-opened the popover while dismissing.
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
                            NavigationStack {
                                rosterView(snap: snap, now: now, isSheet: true)
                            }
                            .presentationDetents([.medium, .large])
                            .presentationDragIndicator(.visible)
                        }
                }
            }
            .clipped()
    }

    /// Computes content-appropriate popover height so macOS NSPopover fits 1-account setups snugly and multi-account setups without clipping.
    private func popoverTargetHeight(for snap: UsageChipsSnapshot) -> CGFloat {
        guard !snap.chips.isEmpty else { return 260 }
        let accountCount = snap.chips.reduce(0) { $0 + $1.accounts.count }
        let estimated = CGFloat(92 + snap.chips.count * 44 + accountCount * 124)
        return min(520, max(280, estimated))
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
        // On iOS/iPadOS, both popover and sheet are modal presentations; wait for dismiss so UIKit never drops UsageScreen.
        pendingOpenDetails = true
        showRoster = false
        #endif
    }

    private func triggerOpenDetails() {
        if let onOpenUsageDetails {
            onOpenUsageDetails()
        } else {
            router.openUsageScreen(inScene: usageSceneId)
        }
    }

    private func chipButton(
        chip: ProviderUsageChip,
        showName: Bool,
        snap: UsageChipsSnapshot,
        now: Date
    ) -> some View {
        Button {
            openRoster(family: chip.family)
        } label: {
            HStack(spacing: 4) {
                ProviderFamilyIcon(family: chip.family, size: 12)
                if showName {
                    Text(chip.family.shortLabel)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }
                Text(chip.percentText)
                    .font(.caption2.weight(.semibold))
                    .monospacedDigit()
                    .foregroundStyle(chip.hasQuotaWindow ? chip.level.foregroundTint : .secondary)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                if showName && chip.isEstimated && !chip.isBlocked {
                    Text("추정")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 4)
                        .padding(.vertical, 1)
                        .background(Capsule().fill(Color.primary.opacity(0.08)))
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }
            }
            .padding(.horizontal, showName ? 7 : 6)
            .padding(.vertical, style == .compactHeader ? 4 : 3)
            #if os(iOS)
            .frame(minHeight: style == .statusBar ? 22 : 28)
            #endif
            .background(Capsule().fill(chip.level.chipBackground))
            .overlay {
                if chip.hasQuotaWindow {
                    let hotBorder = (chip.hasHotSeat ? chip.hotSeatLevel : nil).flatMap { $0 > chip.level ? $0 : nil }
                    let borderColor: Color = hotBorder?.chipBorder ?? chip.level.chipBorder
                    Capsule().strokeBorder(borderColor, lineWidth: hotBorder != nil ? 1.0 : 0.75)
                } else {
                    // Subtle dashed capsule distinguishes token-only providers from quota-window % chips.
                    Capsule().strokeBorder(chip.level.chipBorder, style: StrokeStyle(lineWidth: 0.75, dash: [3, 2]))
                }
            }
            .overlay(alignment: .topTrailing) {
                if chip.hasHotSeat, let hotLevel = chip.hotSeatLevel {
                    let dotSize: CGFloat = style == .compactHeader ? 7.5 : 6.5
                    Circle()
                        .fill(hotLevel.barTint)
                        .frame(width: dotSize, height: dotSize)
                        .overlay(Circle().strokeBorder(.background, lineWidth: 1))
                        .offset(x: 1, y: -1)
                }
            }
            .opacity(snap.freshness.isOffline ? 0.72 : 1)
            #if os(iOS)
            // Keep the capsule compact visually while expanding the vertical tap target toward HIG 44pt on sidebar/compactHeader.
            .padding(.vertical, style == .statusBar ? 2 : 6)
            .contentShape(Rectangle())
            #else
            .contentShape(Capsule())
            #endif
        }
        .buttonStyle(.plain)
        .help(chip.tooltipText(now: now, freshness: snap.freshness, periodIsDaily: snap.periodIsDaily))
        .accessibilityLabel({
            var parts: [String] = []
            if chip.hasQuotaWindow {
                if let win = chip.tightestWindow {
                    let estSuffix = win.estimated ? " (추정)" : ""
                    if chip.isBlocked, let reason = chip.accounts.compactMap({ $0.blockReasonLine(now: now) }).first {
                        parts.append("\(chip.family.displayName) \(reason)")
                    } else {
                        parts.append("\(chip.family.displayName) \(win.limitLine(now: now))\(estSuffix)")
                    }
                } else {
                    parts.append("\(chip.family.displayName) \(chip.percentText)")
                }
            } else {
                let periodWord = snap.periodIsDaily ? "오늘" : "기간"
                parts.append("\(chip.family.displayName) 한도 없음 · \(periodWord) \(chip.percentText) 토큰")
            }
            if chip.hasHotSeat, let hot = chip.hotSeatSummary {
                let prefix = chip.hotSeatLevel == .danger ? "다른 계정 한도 임박" : "다른 계정 주의"
                parts.append("\(prefix): \(hot)")
            }
            return parts.joined(separator: ", ")
        }())
    }

    private func overflowChip(hidden: [ProviderUsageChip], snap: UsageChipsSnapshot, now: Date) -> some View {
        let worst = hidden.map(\.level).max() ?? .normal
        let tip = hidden.map { $0.tooltipText(now: now, freshness: snap.freshness, periodIsDaily: snap.periodIsDaily) }.joined(separator: "\n")
        return Button {
            openRoster(family: nil)
        } label: {
            Text("+\(hidden.count)")
                .font(.caption2.weight(.semibold))
                .monospacedDigit()
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
                .foregroundStyle(worst == .normal ? .secondary : worst.foregroundTint)
                .padding(.horizontal, 6)
                .padding(.vertical, 3)
                #if os(iOS)
                .frame(minHeight: style == .statusBar ? 22 : 28)
                #endif
                .background(Capsule().fill(worst.chipBackground))
                .overlay(Capsule().strokeBorder(worst.chipBorder, lineWidth: 0.75))
                #if os(iOS)
                .padding(.vertical, style == .statusBar ? 2 : 6)
                .contentShape(Rectangle())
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
        let iconName: String = {
            if snap.freshness.isOffline { return "wifi.slash" }
            if isError { return "exclamationmark.triangle" }
            return "chart.bar.xaxis"
        }()
        let title: String = {
            switch snap.freshness {
            case .neverLoaded: return dev.refreshingUsage ? "사용량을 불러오고 있어요" : "모델 사용량"
            case .loadFailed: return "사용량을 못 불러왔어요"
            case .offline: return style == .compactHeader ? "오프라인" : "모델 사용량"
            default: return "모델 사용량"
            }
        }()
        return Button {
            if isError {
                Task { await dev.loadUsageChips(force: true) }
            }
            openRoster(family: nil)
        } label: {
            HStack(spacing: 4) {
                if dev.refreshingUsage && snap.freshness == .neverLoaded {
                    ProgressView().controlSize(.mini)
                } else {
                    Image(systemName: iconName)
                        .font(.caption2)
                }
                Text(title)
                    .font(.caption2.weight(.medium))
                    .lineLimit(1)
                if isError {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 9, weight: .semibold))
                }
            }
            .foregroundStyle(isError ? .orange : .secondary)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            #if os(iOS)
            .frame(minHeight: style == .statusBar ? 22 : 28)
            #endif
            .background(Capsule().fill(isError ? Color.orange.opacity(0.12) : Color.primary.opacity(0.05)))
            #if os(iOS)
            .padding(.vertical, style == .statusBar ? 2 : 6)
            .contentShape(Rectangle())
            #else
            .contentShape(Capsule())
            #endif
        }
        .buttonStyle(.plain)
        .help("모델별 한도와 계정 사용량 보기")
    }

    private func freshnessBadge(_ freshness: UsageFreshness) -> some View {
        let hidesOfflineText = style == .sidebar || style == .statusBar
        let compactLabel: String = {
            if hidesOfflineText, case .offline(let mins) = freshness, let mins, mins > 0 {
                return UsageChipsFormat.ageMinutesLabel(mins)
            }
            return freshness.shortLabel
        }()
        let isAlert = freshness.isOffline || freshness.isLoadFailed
        let symbol: String = {
            if freshness.isOffline && !hidesOfflineText { return "wifi.slash" }
            if freshness.isLoadFailed { return "exclamationmark.triangle" }
            return "clock.arrow.circlepath"
        }()
        return HStack(spacing: 3) {
            Image(systemName: symbol)
                .font(.caption2.weight(.semibold))
            Text(compactLabel)
                .font(.caption2.weight(.medium))
                .monospacedDigit()
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
        }
        .foregroundStyle(isAlert ? .orange : .secondary)
        .help(freshness.isOffline ? "오프라인 상태예요 · 마지막으로 받은 사용량이에요" : (freshness.isLoadFailed ? "사용량을 불러오지 못했어요" : "마지막 갱신: \(freshness.shortLabel)"))
    }

    private func rosterView(snap: UsageChipsSnapshot, now: Date, isSheet: Bool) -> some View {
        UsageRosterPopoverView(
            snapshot: snap,
            now: now,
            focusedFamily: focusedFamily,
            isRefreshing: dev.refreshingUsage,
            refreshError: dev.usageRefreshError,
            isSheet: isSheet,
            showDetailsLink: showDetailsLink,
            onRefresh: { Task { await dev.loadUsageChips(force: true) } },
            onOpenDetails: { openUsageDetails() },
            onDismiss: { showRoster = false }
        )
    }
}

/// Account roster shown inside the Mac/iPad popover and iPhone sheet:
/// per-provider sections, per-account 5h/7d bars, reset countdowns, today's tokens/KRW,
/// router-preferred account badge, refresh button, and "사용량 자세히" link.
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
        // Default ordering prioritizes urgent providers (danger > warn > normal) while preserving canonical order on ties.
        let byUrgency = snapshot.chips.enumerated().sorted { a, b in
            if a.element.level != b.element.level { return a.element.level > b.element.level }
            return a.offset < b.offset
        }.map(\.element)
        guard let focused = focusedFamily else { return byUrgency }
        let matched = byUrgency.filter { $0.family == focused }
        let rest = byUrgency.filter { $0.family != focused }
        return matched + rest
    }

    var body: some View {
        VStack(spacing: 0) {
            if !isSheet {
                popoverHeader
                Divider()
            }

            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if isSheet && !showDetailsLink && snapshot.todayTokens > 0 {
                        sheetSummaryStrip
                    }

                    if !orderedChips.isEmpty && (snapshot.freshness.isOffline || refreshError != nil) {
                        staleOrOfflineBanner
                    }

                    if snapshot.anomalyCount > 0 {
                        if showDetailsLink {
                            Button(action: onOpenDetails) {
                                anomalyBannerBody(showChevron: true)
                            }
                            .buttonStyle(.plain)
                        } else {
                            anomalyBannerBody(showChevron: false)
                        }
                    }

                    if orderedChips.isEmpty && isRefreshing && snapshot.freshness == .neverLoaded {
                        VStack(spacing: 10) {
                            ProgressView()
                                .controlSize(.regular)
                            Text("사용량을 불러오고 있어요")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 32)
                    } else if orderedChips.isEmpty && (snapshot.freshness.isOffline || refreshError != nil) {
                        VStack(spacing: 8) {
                            Image(systemName: snapshot.freshness.isOffline ? "wifi.slash" : "exclamationmark.triangle.fill")
                                .font(.title2)
                                .foregroundStyle(.orange)
                            Text(snapshot.freshness.isOffline ? "오프라인 상태예요" : "사용량을 불러오지 못했어요")
                                .font(.subheadline.weight(.semibold))
                            Text(offlineOrErrorDetail)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .multilineTextAlignment(.center)
                            Button("다시 시도", action: onRefresh)
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                                .disabled(isRefreshing)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 24)
                    } else if orderedChips.isEmpty {
                        VStack(spacing: 8) {
                            Image(systemName: "chart.bar.xaxis")
                                .font(.title2)
                                .foregroundStyle(.secondary)
                            Text("표시할 프로바이더 사용량이 아직 없어요")
                                .font(.subheadline.weight(.medium))
                            Text("AI를 호출하거나 개발 세션을 실행하면 계정별 사용량과 한도가 여기에 모여요.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .multilineTextAlignment(.center)
                            Button("지금 새로고침", action: onRefresh)
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                                .disabled(isRefreshing)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 24)
                    } else {
                        ForEach(orderedChips) { chip in
                            providerSection(chip)
                        }
                    }
                }
                .padding(14)
            }

            if showDetailsLink {
                Divider()
                footerBar
            }
        }
        .modifier(SheetChromeModifier(
            isSheet: isSheet,
            freshness: snapshot.freshness,
            isRefreshing: isRefreshing,
            onRefresh: onRefresh,
            onDismiss: onDismiss
        ))
    }

    private var popoverHeader: some View {
        HStack(spacing: 8) {
            Text("모델 사용량 · 한도")
                .font(.subheadline.weight(.semibold))
            freshnessPill
            Spacer(minLength: 4)
            Button(action: onRefresh) {
                if isRefreshing {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: "arrow.clockwise")
                        .font(.caption.weight(.semibold))
                }
            }
            .buttonStyle(.borderless)
            .disabled(isRefreshing)
            .help("사용량과 한도 지금 새로고침")
            .accessibilityLabel("새로고침")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }

    private var sheetSummaryStrip: some View {
        HStack(spacing: 8) {
            Text("\(snapshot.periodIsDaily ? "오늘" : "누적") \(UsageFormat.compactTokens(snapshot.todayTokens)) tok")
                .font(.caption.weight(.semibold))
                .monospacedDigit()
                .foregroundStyle(.secondary)
            Spacer()
        }
    }

    private var freshnessPill: some View {
        let isAlert = snapshot.freshness.isOffline || snapshot.freshness.isLoadFailed
        let tint: Color = isAlert ? .orange : (snapshot.freshness == .live ? .green : .secondary)
        return HStack(spacing: 4) {
            Circle().fill(tint).frame(width: 6, height: 6)
            Text(snapshot.freshness.shortLabel)
                .font(.caption2.weight(.medium))
                .monospacedDigit()
                .foregroundStyle(isAlert ? .orange : .secondary)
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 2)
        .background(Capsule().fill(tint.opacity(0.12)))
    }

    private var staleOrOfflineBanner: some View {
        HStack(spacing: 8) {
            Image(systemName: snapshot.freshness.isOffline ? "wifi.slash" : "exclamationmark.triangle.fill")
                .font(.caption)
                .foregroundStyle(.orange)
            VStack(alignment: .leading, spacing: 2) {
                Text(snapshot.freshness.isOffline ? "오프라인 상태예요" : "최신 사용량을 불러오지 못했어요")
                    .font(.caption.weight(.semibold))
                Text(offlineOrErrorDetail)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
            Spacer(minLength: 4)
            Button("재시도", action: onRefresh)
                .font(.caption2.weight(.semibold))
                .buttonStyle(.bordered)
                .controlSize(.mini)
                .disabled(isRefreshing)
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 10).fill(Color.orange.opacity(0.10)))
    }

    private func anomalyBannerBody(showChevron: Bool) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.caption)
                .foregroundStyle(.red)
            Text("사용량 이상 경고 \(snapshot.anomalyCount)건이 있어요")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.primary)
            Spacer()
            if showChevron {
                Image(systemName: "chevron.right")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 10).fill(Color.red.opacity(0.10)))
    }

    private var offlineOrErrorDetail: String {
        switch snapshot.freshness {
        case .offline(let mins):
            if let mins, mins > 0 {
                return "마지막으로 받은 데이터(\(UsageChipsFormat.ageMinutesLabel(mins)))를 보여드리고 있어요."
            }
            if snapshot.chips.isEmpty {
                return "연결이 복구되면 사용량을 자동으로 불러와요."
            }
            return "마지막으로 받은 캐시 데이터를 보여드리고 있어요."
        default:
            return refreshError ?? "잠시 후 다시 시도해 주세요."
        }
    }

    private func providerSection(_ chip: ProviderUsageChip) -> some View {
        let isFocused = focusedFamily == chip.family
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                ProviderFamilyIcon(family: chip.family, size: 15)
                Text(chip.family.displayName)
                    .font(.subheadline.weight(.semibold))
                if chip.hasQuotaWindow {
                    Text(chip.percentText)
                        .font(.caption.weight(.bold))
                        .monospacedDigit()
                        .foregroundStyle(chip.level.foregroundTint)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(Capsule().fill(chip.level.chipBackground))
                    if chip.isEstimated && !chip.isBlocked {
                        Text("추정")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(Color.primary.opacity(0.08)))
                    }
                }
                Spacer(minLength: 4)
                if chip.todayTokens > 0 || chip.todayEstKrw > 0 || chip.todayCostKrw > 0 {
                    let spend = chip.todayCostKrw > 0 ? UsageFormat.krw(chip.todayCostKrw) : "환산 \(UsageFormat.krw(chip.todayEstKrw))"
                    Text("\(UsageFormat.compactTokens(chip.todayTokens)) · \(spend)")
                        .font(.caption2)
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                }
            }

            VStack(alignment: .leading, spacing: 8) {
                let showPreferred = chip.accounts.count > 1
                ForEach(chip.accounts) { account in
                    accountRow(account, showPreferredBadge: showPreferred)
                }
            }
        }
        .padding(10)
        .background(
            RoundedRectangle(cornerRadius: 12)
                .fill(isFocused ? Color.accentColor.opacity(0.06) : Color.primary.opacity(0.03))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12)
                .strokeBorder(isFocused ? Color.accentColor.opacity(0.28) : Color.primary.opacity(0.06), lineWidth: 0.75)
        )
    }

    private func accountRow(_ account: UsageRosterAccount, showPreferredBadge: Bool) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .top, spacing: 6) {
                ProviderFamilyIcon(family: account.family, vendor: account.vendor, size: 14)
                    .padding(.top, 1)
                VStack(alignment: .leading, spacing: 3) {
                    Text(account.label)
                        .font(.caption.weight(.semibold))
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                        .help(account.label)
                    Text(account.planDisplay)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(account.isPlanUnknown ? .tertiary : .secondary)
                        .lineLimit(1)
                    if showPreferredBadge && account.isPreferredByRouter {
                        HStack(spacing: 2) {
                            Image(systemName: "sparkles").font(.caption2.weight(.bold))
                            Text("라우터 우선").font(.caption2.weight(.semibold))
                        }
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                        .foregroundStyle(.green)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(Color.green.opacity(0.14)))
                        .help("지금 라우터가 다음 작업에 먼저 고르는 계정이에요")
                    }
                }
                .layoutPriority(1)
                Spacer(minLength: 4)
                if account.isBlocked {
                    Text("차단")
                        .font(.caption2.weight(.semibold))
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                        .foregroundStyle(.red)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(Capsule().fill(Color.red.opacity(0.14)))
                } else if let hr = account.headroom {
                    Text(String(format: "여유 %.1fx", hr))
                        .font(.caption2.monospacedDigit())
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                        .foregroundStyle(hr < 0.4 ? .orange : .secondary)
                }
            }

            if let reason = account.blockReasonLine(now: now), !account.limitLines(now: now).contains(reason) {
                Label(reason, systemImage: "nosign")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.red)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            ForEach(Array(account.allWindows.enumerated()), id: \.offset) { _, w in
                windowRow(w)
            }
            if let balance = account.balanceLabel {
                Label(balance, systemImage: "wallet.pass")
                    .font(.caption2.weight(.semibold))
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
            }
            if !account.hasQuotaWindow && account.balance == nil {
                let periodWord = snapshot.periodIsDaily ? "오늘" : "기간"
                Text("한도 추적 없음 · \(periodWord) 사용량만 표시해요")
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }

            HStack(spacing: 4) {
                let prefix = snapshot.periodIsDaily ? "오늘" : "기간"
                if account.todayTokens > 0 || account.todayCalls > 0 || account.todayEstKrw > 0 || account.todayCostKrw > 0 {
                    let callsSuffix = account.todayCalls > 0 ? " · \(Int(account.todayCalls))회" : ""
                    Text("\(prefix) \(UsageFormat.compactTokens(account.todayTokens)) tok · \(account.todaySpendLabel)\(callsSuffix)")
                        .font(.caption2)
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                } else {
                    Text("\(prefix) 사용 기록 없음")
                        .font(.caption2)
                        .foregroundStyle(.tertiary)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                if account.isLiveReading {
                    HStack(spacing: 3) {
                        Circle().fill(.green).frame(width: 5, height: 5)
                        Text(account.lastReadingLabel(now: now).map { "실시간 · \($0)" } ?? "실시간")
                            .font(.caption2)
                            .monospacedDigit()
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                } else if let readingLabel = account.lastReadingLabel(now: now) {
                    Text(readingLabel)
                        .font(.caption2)
                        .monospacedDigit()
                        .foregroundStyle(.tertiary)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }
            }
        }
        .padding(8)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.03)))
    }

    private func windowRow(_ w: UsageChipWindow) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                Text(w.displayLabel)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .frame(width: windowLabelWidth, alignment: .leading)
                UsageProgressBar(ratio: w.usedPercent / 100.0, tint: w.level.barTint)
                Text(w.estimated ? "~\(w.roundedPercent)%" : "\(w.roundedPercent)%")
                    .font(.caption2.weight(.bold))
                    .monospacedDigit()
                    .lineLimit(1)
                    .foregroundStyle(w.level == .normal ? .primary : w.level.foregroundTint)
                    .frame(minWidth: 38, alignment: .trailing)
            }
            HStack(spacing: 4) {
                if w.estimated {
                    Text("집계 기준 추정 ·")
                        .foregroundStyle(.tertiary)
                }
                Text(w.limitLine(now: now))
                    .foregroundStyle(w.level == .normal ? .secondary : w.level.foregroundTint)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .font(.caption2)
            .monospacedDigit()
            .padding(.leading, windowLabelWidth + 6)
        }
    }

    private var footerBar: some View {
        HStack(spacing: 8) {
            if snapshot.todayTokens > 0 || snapshot.todayEstKrw > 0 {
                let prefix = snapshot.periodIsDaily ? "오늘" : "누적"
                Text("\(prefix) \(UsageFormat.compactTokens(snapshot.todayTokens)) · 환산 \(UsageFormat.krw(snapshot.todayEstKrw))")
                    .font(.caption2.weight(.medium))
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            } else {
                Text("계정별 상세 사용량")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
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
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }
}

/// Pure SwiftUI linear progress bar so macOS dark mode respects green/orange/red urgency colors
/// (AppKit's `NSProgressIndicator`-backed `ProgressView(.linear)` falls back to system accent blue in dark mode).
private struct UsageProgressBar: View {
    var ratio: Double
    var tint: Color

    var body: some View {
        GeometryReader { geo in
            let clamped = min(1, max(0, ratio))
            let fillWidth = clamped > 0 ? min(geo.size.width, max(4, geo.size.width * clamped)) : 0
            ZStack(alignment: .leading) {
                Capsule().fill(Color.secondary.opacity(0.20))
                if fillWidth > 0 {
                    Capsule()
                        .fill(tint)
                        .frame(width: fillWidth)
                }
            }
        }
        .frame(height: 5)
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
                    ToolbarItem(placement: .cancellationAction) {
                        Button("닫기", action: onDismiss)
                    }
                    ToolbarItem(placement: .principal) {
                        VStack(spacing: 1) {
                            Text("모델 사용량 · 한도")
                                .font(.subheadline.weight(.semibold))
                            HStack(spacing: 4) {
                                Circle().fill(freshnessTint).frame(width: 5, height: 5)
                                Text(freshness.shortLabel)
                                    .font(.caption2.weight(.medium))
                                    .monospacedDigit()
                                    .foregroundStyle((freshness.isOffline || freshness.isLoadFailed) ? .orange : .secondary)
                            }
                        }
                    }
                    ToolbarItem(placement: .primaryAction) {
                        Button(action: onRefresh) {
                            if isRefreshing {
                                ProgressView().controlSize(.small)
                            } else {
                                Image(systemName: "arrow.clockwise")
                            }
                        }
                        .disabled(isRefreshing)
                        .accessibilityLabel("새로고침")
                    }
                }
        } else {
            content
        }
    }
}

/// Suspends cleanly until the owning SwiftUI `.task` is cancelled without periodic wakeups.
private func awaitUsageTaskCancellation() async {
    let stream = AsyncStream<Void> { _ in }
    for await _ in stream {}
}

/// Pauses periodic 30-second countdown ticks while the tab or scene is inactive to avoid background recalculation.
struct UsageTickSchedule: TimelineSchedule {
    var active: Bool
    var interval: TimeInterval = 30

    struct Entries: Sequence, IteratorProtocol {
        var current: Date
        let interval: TimeInterval
        var remainingOnce: Bool

        mutating func next() -> Date? {
            if remainingOnce {
                let d = current
                remainingOnce = false
                return d
            }
            guard interval > 0 else { return nil }
            let d = current
            current = current.addingTimeInterval(interval)
            return d
        }
    }

    func entries(from startDate: Date, mode: TimelineScheduleMode) -> Entries {
        if active {
            return Entries(current: startDate, interval: interval, remainingOnce: false)
        }
        return Entries(current: startDate, interval: 0, remainingOnce: true)
    }
}

#if os(macOS)
enum UsageMacWindowHelper {
    /// Counts only main `WindowGroup(id: "main")` windows (excluding `MenuBarExtra`'s `NSStatusBarWindow`,
    /// `Settings` windows, and attached sheets) so single-window deep links always fire even when Settings is key,
    /// while multi-window (`⌘N`) setups target only the key window.
    @MainActor
    static func isKeyOrSoleMainWindow(_ controlActiveState: ControlActiveState) -> Bool {
        if controlActiveState == .key { return true }
        let normalWindows = NSApp.windows.filter {
            $0.isVisible && $0.canBecomeKey && $0.level == .normal && !$0.isSheet && $0.sheetParent == nil
        }
        let mainGroupWindows = normalWindows.filter {
            $0.identifier?.rawValue.hasPrefix("main") == true
        }
        let candidates = mainGroupWindows.isEmpty
            ? normalWindows.filter { !($0.identifier?.rawValue.localizedCaseInsensitiveContains("settings") ?? false) }
            : mainGroupWindows
        return candidates.count <= 1
    }
}
#endif

extension AppStore {
    /// Treats `.reconnecting` (entered only after stream disconnect) as offline so usage chips dim and show
    /// the offline banner immediately instead of claiming "방금 갱신" until the next 60s poll fails.
    func isOnlineForUsage(hasRefreshError: Bool) -> Bool {
        switch connection {
        case .live: true
        case .offline, .unpaired, .reconnecting: false
        case .connecting, .locked: !hasRefreshError
        }
    }
}

#if os(iOS)
/// Global compact-width roster sheet hosted by `TabRoot` so `axstudio://usage-roster` works from any iPhone tab,
/// Dev header chips share one presentation, and section deep links dismiss the sheet cleanly.
struct UsageGlobalRosterSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.scenePhase) private var scenePhase

    var focusedFamily: UsageProviderFamily?
    var onOpenDetails: () -> Void
    var onDismiss: () -> Void

    private struct SheetPollKey: Hashable {
        var token: String?
        var active: Bool
    }

    private var isOnlineForUsage: Bool {
        store.isOnlineForUsage(hasRefreshError: dev.usageRefreshError != nil)
    }

    var body: some View {
        TimelineView(UsageTickSchedule(active: scenePhase == .active)) { ctx in
            let snap = dev.usageChipsSnapshot(
                isOnline: isOnlineForUsage,
                now: ctx.date
            )
            NavigationStack {
                UsageRosterPopoverView(
                    snapshot: snap,
                    now: ctx.date,
                    focusedFamily: focusedFamily,
                    isRefreshing: dev.refreshingUsage,
                    refreshError: dev.usageRefreshError,
                    isSheet: true,
                    showDetailsLink: true,
                    onRefresh: { Task { await dev.loadUsageChips(force: true) } },
                    onOpenDetails: onOpenDetails,
                    onDismiss: onDismiss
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

/// Ultra-compact navigation-bar usage chip summary for iPhone landscape (`vSizeClass == .compact`) where `iOSCompactUsageBar`
/// is hidden to preserve vertical space for the session list. Shows the hottest/first provider chip + `+N` count and opens the same roster sheet.
struct UsageChipsToolbarButton: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.isActiveTab) private var isActiveTab
    @Environment(\.usageSceneId) private var usageSceneId

    private struct PollKey: Hashable {
        var token: String?
        var active: Bool
        var tabActive: Bool
    }

    private var isOnlineForUsage: Bool {
        store.isOnlineForUsage(hasRefreshError: dev.usageRefreshError != nil)
    }

    var body: some View {
        TimelineView(UsageTickSchedule(active: isActiveTab && scenePhase == .active)) { ctx in
            let snap = dev.usageChipsSnapshot(isOnline: isOnlineForUsage, now: ctx.date)
            let lead = snap.chips.max { a, b in
                let aRank = (a.level, a.hotSeatLevel ?? .normal, -a.family.sortOrder)
                let bRank = (b.level, b.hotSeatLevel ?? .normal, -b.family.sortOrder)
                return aRank < bRank
            }
            let anyHotLevel: UsageChipLevel? = snap.chips.compactMap { chip in
                if chip.hasHotSeat, let hot = chip.hotSeatLevel, hot > chip.level { return hot }
                return nil
            }.max()
            let extraCount = max(0, snap.chips.count - 1)
            let isError = snap.freshness.isLoadFailed
            Button {
                Haptics.tap()
                if snap.chips.isEmpty && isError {
                    Task { await dev.loadUsageChips(force: true) }
                }
                router.openUsageRoster(family: lead?.family, inScene: usageSceneId)
            } label: {
                HStack(spacing: 4) {
                    if let lead {
                        ProviderFamilyIcon(family: lead.family, size: 12)
                        Text(lead.percentText)
                            .font(.caption2.weight(.semibold))
                            .monospacedDigit()
                            .foregroundStyle(lead.hasQuotaWindow ? lead.level.foregroundTint : .secondary)
                            .lineLimit(1)
                        if extraCount > 0 {
                            Text("+\(extraCount)")
                                .font(.caption2.weight(.semibold))
                                .monospacedDigit()
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                        if let hot = anyHotLevel {
                            Circle().fill(hot.barTint).frame(width: 6, height: 6)
                        }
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
            .accessibilityLabel({
                guard let lead else { return "모델 사용량 보기" }
                var text = "\(lead.family.displayName) \(lead.percentText)"
                if extraCount > 0 { text += " 외 \(extraCount)개 프로바이더" }
                if let hot = lead.hotSeatSummary { text += ", 다른 계정 주의: \(hot)" }
                return text
            }())
        }
        .task(id: PollKey(token: store.config?.token, active: scenePhase == .active, tabActive: isActiveTab)) {
            guard store.config != nil, scenePhase == .active, isActiveTab else { return }
            dev.retainUsageChipsPolling(triggerImmediate: store.connection.isLive)
            defer { dev.releaseUsageChipsPolling() }
            await awaitUsageTaskCancellation()
        }
        .onChange(of: store.connection.isLive) { wasLive, isLive in
            if !wasLive && isLive && store.config != nil && scenePhase == .active && isActiveTab {
                let clearErrorImmediately = dev.usageRefreshError != nil && !dev.refreshingUsage
                Task { await dev.loadUsageChips(force: clearErrorImmediately) }
            }
        }
    }
}
#endif

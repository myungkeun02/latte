import SwiftUI
import StudioCore

/// Per-window desktop command handlers routed via `@FocusedValue` so Stage Manager / multi-window
/// shortcuts (⌘1…4, ⌘K, ⌘N, ⇧⌘N, ⌥⌘N, ⌥⌘I, ⌃⌘1…3, ⌘F, ⌘R) always act on the focused window.
/// Reference-equated + `@Observable` so SwiftUI never churns `@FocusedValue` on view body re-evaluation
/// while menu commands still observe availability changes cleanly.
@MainActor @Observable
final class AXWindowActions: Equatable {
    var openQuickOpen: () -> Void = {}
    var selectSection: (AppSection) -> Void = { _ in }
    var openLatte: () -> Void = {}
    var newPrimaryItem: () -> Void = {}
    var newDevSession: () -> Void = {}
    var triggerSearch: () -> Void = {}
    var triggerRefresh: () -> Void = {}
    var toggleSidebar: () -> Void = {}
    var toggleInspector: () -> Void = {}
    var toggleVoiceInput: () -> Void = {}
    var applyDevLayout: (DevWorkspacePreset) -> Void = { _ in }
    var newWindow: (() -> Void)? = nil
    var openInNewWindow: (() -> Void)? = nil
    var isEnabled: Bool = true
    var canNewItem: Bool = true
    var canSearch: Bool = true
    var canRefresh: Bool = true
    var canToggleSidebar: Bool = true
    var canToggleInspector: Bool = true
    var canApplyDevLayout: Bool = false

    /// Used by auxiliary scenes (e.g. macOS Settings) so shortcuts pressed there never leak into a background main window.
    static let disabled: AXWindowActions = {
        let a = AXWindowActions()
        a.isEnabled = false
        a.canNewItem = false
        a.canSearch = false
        a.canRefresh = false
        a.canToggleSidebar = false
        a.canToggleInspector = false
        a.canApplyDevLayout = false
        a.newWindow = nil
        a.openInNewWindow = nil
        return a
    }()

    nonisolated static func == (lhs: AXWindowActions, rhs: AXWindowActions) -> Bool { lhs === rhs }

    /// Updates menu enablement flags for the currently visible screen so unavailable shortcuts stay greyed out.
    func updateCapabilities(
        section: AppSection,
        isCompact: Bool,
        hasDevSession: Bool,
        isSingleDevSession: Bool = false,
        canToggleSidebar: Bool,
        supportsSplitWorkspace: Bool
    ) {
        let caps = DesktopLayoutMetrics.CommandCapabilities.resolve(
            sectionKey: section.rawValue,
            showTerminal: false,
            isCompact: isCompact,
            inRoom: true,
            hasDevSession: hasDevSession,
            isSingleDevSession: isSingleDevSession,
            canToggleSidebar: canToggleSidebar,
            isCalendarWide: false
        )
        // ⌘N always starts a Dev session (the 라떼 section focuses its composer instead), so it stays enabled
        // everywhere except single-session detached windows, which have no list to add to.
        self.canNewItem = !isSingleDevSession
        self.canSearch = caps.canSearch
        self.canRefresh = caps.canRefresh
        self.canToggleSidebar = caps.canToggleSidebar
        self.canToggleInspector = caps.canToggleInspector
        self.canApplyDevLayout = supportsSplitWorkspace && hasDevSession && (section == .dev || isSingleDevSession)
    }
}

private struct AXWindowActionsKey: FocusedValueKey {
    typealias Value = AXWindowActions
}

extension FocusedValues {
    var axWindowActions: AXWindowActions? {
        get { self[AXWindowActionsKey.self] }
        set { self[AXWindowActionsKey.self] = newValue }
    }
}

/// Shared menu bar & hardware keyboard shortcuts for Mac and iPad (iPadOS 26 menu bar + Hold-⌘ HUD).
struct AXDesktopCommands: Commands {
    var store: AppStore
    var dev: DevStore
    /// Dynamically fetches the currently active window's Router when `@FocusedValue` is temporarily nil
    /// (e.g., right after dismissing a sheet or on cold launch).
    var fallbackRouter: @MainActor () -> Router?
    @FocusedValue(\.axWindowActions) private var actions
    @Environment(\.openWindow) private var openWindow

    private var assistantName: String { store.status?.assistant?.name ?? "라떼" }

    var body: some Commands {
        // Replace `.newItem` so ⌘N starts a Dev session and ⇧⌘N opens a fresh window.
        CommandGroup(replacing: .newItem) {
            Button("새 개발 세션") {
                if let actions { actions.newDevSession() }
                else { fallbackRouter()?.openNewDevSession() }
            }
            .keyboardShortcut("n", modifiers: .command)
            .disabled(actions?.canNewItem == false)

            if DeviceIdiom.supportsMultiWindow {
                Button("새 창") {
                    if let newWindow = actions?.newWindow { newWindow() }
                    else { openWindow(id: "detached", value: DetachedWindowTarget.room("")) }
                }
                .keyboardShortcut("n", modifiers: [.command, .shift])
                .disabled(actions?.isEnabled == false)

                Button("현재 화면 새 창에서 열기") { actions?.openInNewWindow?() }
                    .keyboardShortcut("n", modifiers: [.command, .option])
                    .disabled(actions?.openInNewWindow == nil)
            }

            Divider()
            Button("음성으로 말하기") {
                if let actions { actions.toggleVoiceInput() }
                else if let r = fallbackRouter() { r.voiceInputTrigger += 1 }
                else { NotificationCenter.default.post(name: .toggleVoiceInput, object: nil) }
            }
            .keyboardShortcut("m", modifiers: [.command, .shift])
            .disabled(actions?.isEnabled == false)
        }

        CommandMenu("이동") {
            Button("빠른 열기…") {
                if let actions { actions.openQuickOpen() }
                else { fallbackRouter()?.showQuickOpen = true }
            }
            .keyboardShortcut("k", modifiers: .command)
            .disabled(actions?.isEnabled == false)

            Button("이 화면에서 찾기") {
                if let actions { actions.triggerSearch() }
                else { fallbackRouter()?.searchTrigger += 1 }
            }
            .keyboardShortcut("f", modifiers: .command)
            .disabled(actions?.canSearch == false)

            Button("새로고침") {
                if let actions { actions.triggerRefresh() }
                else { fallbackRouter()?.refreshTrigger += 1 }
            }
            .keyboardShortcut("r", modifiers: .command)
            .disabled(actions?.canRefresh == false)

            Divider()

            ForEach(AppSection.allCases) { section in
                Button(section == .latte ? assistantName : section.title) {
                    if let actions { actions.selectSection(section) }
                    else if let r = fallbackRouter() {
                        if section == .latte { r.open(room: "") } else { r.open(section: section) }
                    }
                }
                .keyboardShortcut(KeyEquivalent(section.shortcutDigit), modifiers: .command)
                .disabled(actions?.isEnabled == false)
            }

            Divider()

            Button("\(assistantName)에게 바로 말하기") {
                if let actions { actions.openLatte() }
                else if let r = fallbackRouter() {
                    r.open(room: "")
                    r.pendingFocusComposer = true
                }
            }
            .keyboardShortcut("l", modifiers: [.command, .shift])
            .disabled(actions?.isEnabled == false)
        }

        CommandMenu("개발") {
            Button("새 개발 세션") {
                if let actions { actions.newDevSession() }
                else { fallbackRouter()?.openNewDevSession() }
            }
            .disabled(actions?.isEnabled == false)

            Divider()

            Section("작업 공간 레이아웃") {
                ForEach(Array(Router.devLayoutShortcuts.enumerated()), id: \.element.id) { idx, preset in
                    Button {
                        if let actions { actions.applyDevLayout(preset) }
                        else { fallbackRouter()?.requestDevLayout(preset) }
                    } label: {
                        Label(preset.title, systemImage: preset.symbol)
                    }
                    .keyboardShortcut(KeyEquivalent(Character("\(idx + 1)")), modifiers: [.command, .control])
                    .disabled(actions.map { !$0.canApplyDevLayout } ?? false)
                }
            }
        }

        #if os(macOS)
        // Insert after `.sidebar` on macOS so native "Hide Sidebar" (⌃⌘S) and "Enter Full Screen" (⌃⌘F) stay intact.
        CommandGroup(after: .sidebar) {
            Button("정보 패널 보기/숨기기") {
                if let actions { actions.toggleInspector() }
                else { fallbackRouter()?.inspectorToggleTrigger += 1 }
            }
            .keyboardShortcut("i", modifiers: [.command, .option])
            .disabled(actions?.canToggleInspector == false)
        }
        #else
        // Replace `.sidebar` on iPadOS to provide ⌥⌘S alongside ⌥⌘I without duplicating the system entry.
        CommandGroup(replacing: .sidebar) {
            Button("사이드바 보기/숨기기") {
                if let actions { actions.toggleSidebar() }
                else { fallbackRouter()?.sidebarToggleTrigger += 1 }
            }
            .keyboardShortcut("s", modifiers: [.command, .option])
            .disabled(actions?.canToggleSidebar == false)

            Button("정보 패널 보기/숨기기") {
                if let actions { actions.toggleInspector() }
                else { fallbackRouter()?.inspectorToggleTrigger += 1 }
            }
            .keyboardShortcut("i", modifiers: [.command, .option])
            .disabled(actions?.canToggleInspector == false)
        }
        #endif
    }
}

import AppIntents

/// Siri / Spotlight / Shortcuts entry points — one per top-level section.
struct AXShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: OpenLatteIntent(), phrases: ["\(.applicationName)에서 라떼에게 말하기", "\(.applicationName) 라떼"], shortTitle: "라떼", systemImageName: "cup.and.saucer.fill")
        AppShortcut(intent: OpenDevIntent(), phrases: ["\(.applicationName) 개발 세션", "\(.applicationName) 에이전트 세션"], shortTitle: "개발", systemImageName: "chevron.left.forwardslash.chevron.right")
        AppShortcut(intent: OpenApprovalsIntent(), phrases: ["\(.applicationName) 확인 필요", "\(.applicationName) 승인 대기 보기"], shortTitle: "확인 필요", systemImageName: "tray.full.fill")
        AppShortcut(intent: OpenFleetIntent(), phrases: ["\(.applicationName) 사용량", "\(.applicationName) 플릿 상태"], shortTitle: "플릿 & 사용량", systemImageName: "cpu")
    }
}

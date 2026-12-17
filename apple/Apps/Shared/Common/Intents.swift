import AppIntents
import Foundation

/// Where the app should go when a control, widget button or Shortcut opens it.
enum PendingRoute {
    static let key = "ax.pendingRoute"
    static var defaults: UserDefaults { UserDefaults(suiteName: "group.dev.axstudio") ?? .standard }
    static func set(_ url: String) { defaults.set(url, forKey: key) }
    static func take() -> URL? {
        guard let s = defaults.string(forKey: key) else { return nil }
        defaults.removeObject(forKey: key)
        return URL(string: s)
    }
}

/// ⌘1 · 라떼: the Dev-Only Latte Control Tower.
struct OpenLatteIntent: AppIntent {
    static let title: LocalizedStringResource = "라떼에게 말하기"
    static let description = IntentDescription("라떼 컨트롤 타워를 열어 에이전트 작업을 묻고 지시해요.")
    static let openAppWhenRun = true
    func perform() async throws -> some IntentResult { PendingRoute.set("axstudio://latte"); return .result() }
}

/// ⌘2 · 개발: every agent session across connected hosts.
struct OpenDevIntent: AppIntent {
    static let title: LocalizedStringResource = "개발 세션 보기"
    static let description = IntentDescription("연결된 호스트의 코딩 에이전트 세션을 열어요.")
    static let openAppWhenRun = true
    func perform() async throws -> some IntentResult { PendingRoute.set("axstudio://dev"); return .result() }
}

/// ⌘3 · 확인 필요: permissions, agent questions and decision cards waiting on you.
/// (Type name kept so existing widgets and controls keep working.)
struct OpenApprovalsIntent: AppIntent {
    static let title: LocalizedStringResource = "확인 필요 보기"
    static let description = IntentDescription("권한 승인, 에이전트 질문, 결정 카드를 한곳에서 확인해요.")
    static let openAppWhenRun = true
    func perform() async throws -> some IntentResult { PendingRoute.set("axstudio://inbox"); return .result() }
}

/// ⌘4 · 플릿 & 사용량: rate limits, token usage, hosts and pairing.
struct OpenFleetIntent: AppIntent {
    static let title: LocalizedStringResource = "플릿 & 사용량 보기"
    static let description = IntentDescription("사용량 한도, 토큰 사용량, 연결된 호스트를 확인해요.")
    static let openAppWhenRun = true
    func perform() async throws -> some IntentResult { PendingRoute.set("axstudio://fleet"); return .result() }
}

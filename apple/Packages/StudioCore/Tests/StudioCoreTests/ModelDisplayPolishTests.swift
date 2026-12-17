import XCTest
@testable import StudioCore

final class ModelDisplayPolishTests: XCTestCase {
    func testProviderKeepsOpenCodeGoAndDeepSeekAPIApart() {
        XCTAssertEqual(ModelDisplayName.provider(vendor: "opencode-go"), "OpenCode Go")
        XCTAssertEqual(ModelDisplayName.provider(vendor: "opencode", id: "opencode:opencode-go/deepseek-v4.1-flash"), "OpenCode Go")
        XCTAssertEqual(ModelDisplayName.provider(vendor: "", id: "opencode:opencode-go/kimi-k3"), "OpenCode Go")
        XCTAssertEqual(ModelDisplayName.provider(vendor: "opencode", id: "opencode:deepseek/deepseek-v4-pro"), "OpenCode · DeepSeek API")
        XCTAssertEqual(ModelDisplayName.provider(vendor: "opencode"), "OpenCode")
        XCTAssertEqual(ModelDisplayName.provider(vendor: "deepseek", id: "deepseek:deepseek-v4.1-flash"), "DeepSeek API")
        XCTAssertEqual(ModelDisplayName.provider(vendor: "deepseek-api"), "DeepSeek API")
        XCTAssertEqual(ModelDisplayName.provider(vendor: "codex", id: "codex:gpt-6.3-astra"), "Codex")
        XCTAssertEqual(ModelDisplayName.provider(vendor: "anthropic"), "Claude")
        XCTAssertEqual(ModelDisplayName.provider(vendor: " Mistral "), "Mistral")
        XCTAssertEqual(ModelDisplayName.provider(vendor: "", id: "gpt-6-luna"), "Codex")
        XCTAssertEqual(ModelDisplayName.provider(vendor: "", id: "unknown-model"), "")
    }

    func testPlainNameForModelsMissingFromServerList() {
        XCTAssertEqual(ModelDisplayName.plain("codex:gpt-6.3-astra"), "Codex · GPT-6.3-Astra")
        XCTAssertEqual(ModelDisplayName.plain("opencode:opencode-go/deepseek-v4.1-flash"), "OpenCode Go · deepseek-v4.1-flash")
        XCTAssertEqual(ModelDisplayName.plain("opencode:deepseek/deepseek-v4-pro"), "OpenCode · DeepSeek API · deepseek-v4-pro")
        XCTAssertEqual(ModelDisplayName.plain("deepseek:deepseek-v4.1-flash"), "DeepSeek API · deepseek-v4.1-flash")
        XCTAssertEqual(ModelDisplayName.plain("claude:opus"), "Claude · opus")
        XCTAssertEqual(ModelDisplayName.plain("agy:gemini-4-neon-high"), "agy · gemini-4-neon-high")
        XCTAssertEqual(ModelDisplayName.plain("codex:custom-model"), "Codex · custom-model")
        XCTAssertEqual(ModelDisplayName.plain("foo:bar"), "foo · bar")
        XCTAssertEqual(ModelDisplayName.plain("bare-model"), "bare-model")
        XCTAssertEqual(ModelDisplayName.plain(""), "")
    }

    func testEffortLabelsShareOneVocabulary() {
        XCTAssertEqual(EffortDisplay.choices.map(EffortDisplay.label), ["기본", "자동", "가볍게", "보통", "깊게", "아주 깊게", "최대"])
        XCTAssertEqual(EffortDisplay.label("  HIGH "), "깊게")
        XCTAssertEqual(EffortDisplay.label(""), "기본")
        XCTAssertEqual(EffortDisplay.label("turbo"), "turbo")
        XCTAssertTrue(EffortDisplay.isAuto(" Auto"))
        XCTAssertFalse(EffortDisplay.isAuto(nil))
        XCTAssertFalse(EffortDisplay.isAuto("high"))
    }
}

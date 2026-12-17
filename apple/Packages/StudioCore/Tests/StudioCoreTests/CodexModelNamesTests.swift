import XCTest
@testable import StudioCore

final class CodexModelNamesTests: XCTestCase {
    func testOfficialFallbackNamesWithoutChangingUnknownOrServerLabels() {
        XCTAssertEqual(ModelDisplayName.codex("codex:gpt-6.3-astra"), "Codex · GPT-6.3-Astra")
        XCTAssertEqual(ModelDisplayName.codex("gpt-6.2-sol"), "GPT-6.2-Sol")
        XCTAssertEqual(ModelDisplayName.codex("gpt-6.1-terra"), "GPT-6.1-Terra")
        XCTAssertEqual(ModelDisplayName.codex("gpt-6-luna"), "GPT-6-Luna")
        for raw in ["codex:custom-model", "claude:gpt-6-astra", "GPT-6.3-Astra", "Custom label", "gpt-6-astra-preview"] {
            XCTAssertNil(ModelDisplayName.codex(raw))
        }
    }

    func testUsageModelLabelPreservesIdentityAndMetrics() throws {
        let json = #"{"byModel":[{"model":"codex:gpt-6.3-astra","label":"Codex · GPT-6.3-Astra","calls":3,"inputTokens":100,"outputTokens":20,"estKrw":7}]}"#
        let report = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(json.utf8)))
        let row = try XCTUnwrap(report.byModel.first)
        XCTAssertEqual(row.name, "Codex · GPT-6.3-Astra")
        XCTAssertEqual(row.id, "m0-codex:gpt-6.3-astra")
        XCTAssertEqual(row.calls, 3)
        XCTAssertEqual(row.totalTokens, 120)
        XCTAssertEqual(row.est, 7)
    }

    func testUsageModelWithoutLabelKeepsRawModelAndFallbacks() throws {
        let json = #"{"byModel":[{"model":"gpt-6-astra"},{"model":"codex:custom-model","label":null},{"providerId":"openai"},{}]}"#
        let report = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(json.utf8)))
        XCTAssertEqual(report.byModel.map(\.name), ["GPT-6-Astra", "codex:custom-model", "openai", "알 수 없음"])
        XCTAssertEqual(report.byModel.map(\.id), ["m0-gpt-6-astra", "m1-codex:custom-model", "m2-openai", "m3-알 수 없음"])
    }

    func testCodexChipLabelAndDescriptionDecodeUnchanged() throws {
        let json = #"{"id":"codex:gpt-6.3-astra","vendor":"codex","model":"gpt-6.3-astra","label":"Codex · GPT-6.3-Astra","description":"Official model description"}"#
        let model = try JSONDecoder().decode(DevModel.self, from: Data(json.utf8))
        XCTAssertEqual(model.chipLabel, "Codex · GPT-6.3-Astra")
        XCTAssertEqual(model.label, model.chipLabel)
        XCTAssertEqual(model.id, "codex:gpt-6.3-astra")
        XCTAssertEqual(model.model, "gpt-6.3-astra")
        XCTAssertEqual(model.description, "Official model description")
    }

    func testLegacyDevModelWithoutDescriptionAndNullDescription() throws {
        for extra in ["", #", "description": null"#] {
            let json = #"{"id":"codex:gpt-6-astra","vendor":"codex","label":"Codex gpt-6-astra","summary":"Legacy summary""# + extra + "}"
            let model = try JSONDecoder().decode(DevModel.self, from: Data(json.utf8))
            XCTAssertNil(model.description)
            XCTAssertEqual(model.summary, "Legacy summary")
            XCTAssertEqual(model.chipLabel, "Codex gpt-6-astra")
        }
    }
}

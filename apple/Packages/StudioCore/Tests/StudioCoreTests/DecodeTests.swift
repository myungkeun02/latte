import XCTest
@testable import StudioCore

final class DecodeTests: XCTestCase {
    func testChannelsFixture() throws {
        let path = ProcessInfo.processInfo.environment["AX_CH_JSON"] ?? ""
        guard !path.isEmpty, let data = FileManager.default.contents(atPath: path) else { throw XCTSkip("no fixture") }
        do {
            let v = try AXJSON.decoder.decode(ViewEnvelope<ChannelsView>.self, from: data)
            XCTAssertGreaterThan(v.data.channels.count, 3)
        } catch { XCTFail("\(error)") }
    }

    func testPairLink() {
        let l = PairLink(string: "axstudio://pair?u=http%3A%2F%2F127.0.0.1%3A47790&n=dev&c=123456")
        XCTAssertEqual(l?.nonce, "dev")
        XCTAssertEqual(l?.code, "123456")
        XCTAssertEqual(l?.baseURL.port, 47790)
        XCTAssertNil(PairLink(string: "axstudio://pair?n=x"))
    }

    func testEventDecodingIsLenient() throws {
        let json = #"{"type":"card","seq":5,"at":"2026-12-02T01:02:03.456Z","cardId":"org:d:1","summary":"s","effects":["write"],"effectLabels":["저장"],"options":[{"id":"a","label":"A","tone":"primary"}],"amount":{"value":1850000,"currency":"KRW"},"weird":{"x":1},"selects":"bad"}"#
        let e = try AXJSON.decoder.decode(AppEvent.self, from: Data(json.utf8))
        XCTAssertEqual(e.kind, .card)
        XCTAssertEqual(e.options?.first?.isPrimary, true)
        XCTAssertNil(e.selects)
        XCTAssertEqual(e.amount?.value, 1_850_000)
    }

    func testReplyToDecodes() throws {
        let json = #"{"type":"message","seq":9,"at":"2026-12-03T12:00:00.000Z","role":"owner","text":"이거 바꿔 줘","replyTo":{"seq":7,"name":"라떼","text":"치과 예약 10시"}}"#
        let e = try AXJSON.decoder.decode(AppEvent.self, from: Data(json.utf8))
        XCTAssertEqual(e.replyTo, ReplyRef(seq: 7, name: "라떼", text: "치과 예약 10시"))
        let bad = #"{"type":"message","seq":10,"at":"2026-12-03T12:00:00.000Z","role":"owner","text":"x","replyTo":"7"}"#
        XCTAssertNil(try AXJSON.decoder.decode(AppEvent.self, from: Data(bad.utf8)).replyTo)
    }

    func testMentions() {
        let models = [
            DevModel(id: "claude:opus", label: "Opus", vendor: .claude),
            DevModel(id: "codex:gpt-5.5", label: "Codex", vendor: .codex),
            DevModel(id: "agy:gemini-4-neon-high", label: "Antigravity", vendor: .agy),
            DevModel(id: "opencode:default", label: "OpenCode", vendor: .opencode),
            DevModel(id: "deepseek:deepseek-chat", label: "DeepSeek", vendor: .deepseek),
            DevModel(id: "kimi:kimi-k2.5", label: "Kimi", vendor: .kimi),
            DevModel(id: "grok:default", label: "Grok", vendor: .grok),
            DevModel(id: "cursor:default", label: "Cursor", vendor: .cursor),
            DevModel(id: "copilot:default", label: "Copilot", vendor: .copilot),
            DevModel(id: "qwen:default", label: "Qwen", vendor: .qwen),
        ]
        XCTAssertEqual(Mentions.targets(in: "@codex 리뷰해 줘 @claude", models: models, participants: ["claude:opus"]), ["codex:gpt-5.5", "claude:opus"])
        XCTAssertEqual(Mentions.targets(in: "@gemini @opencode @deepseek @moonshot @grok @cursor @copilot @qwen", models: models, participants: []),
                       ["agy:gemini-4-neon-high", "opencode:default", "deepseek:deepseek-chat", "kimi:kimi-k2.5", "grok:default", "cursor:default", "copilot:default", "qwen:default"])
        // @gemini matches both gemini:default participants and vendor == .gemini models, while generic @google/@xai/@alibaba do not trigger false mentions.
        XCTAssertEqual(Mentions.targets(in: "@gemini 확인해 줘", models: [DevModel(id: "gemini:2.5-pro", label: "Gemini", vendor: .gemini)], participants: []), ["gemini:2.5-pro"])
        XCTAssertEqual(Mentions.targets(in: "@agy 확인해 줘", models: models, participants: ["gemini:default"]), ["gemini:default"])
        XCTAssertEqual(Mentions.targets(in: "@google @xai @alibaba 확인해 줘", models: models, participants: []), [])
        XCTAssertEqual(Mentions.targets(in: "그냥 해 줘", models: models, participants: []), [])
    }

    func testVendorResolutionAndRegression() throws {
        // Explicit vendor: prefix always beats substring matches (e.g. hosted third-party models).
        XCTAssertEqual(Vendor.of(model: "agy:kimi-k2"), .agy)
        XCTAssertEqual(Vendor.of(model: "codex:deepseek-r1"), .codex)
        XCTAssertEqual(Vendor.of(model: "cursor:deepseek-r1"), .cursor)
        XCTAssertEqual(Vendor.of(model: "copilot:deepseek-v3"), .copilot)
        XCTAssertEqual(Vendor.of(model: "opencode:opencode-go/deepseek-v4-pro"), .opencode)
        XCTAssertEqual(Vendor.of(model: "opencode-go/kimi-k3"), .opencode)

        // Existing baseline regressions & boundary-checked o1/o3/o4 prefixes.
        XCTAssertEqual(Vendor.of(model: "agy:gemini-4-neon-high"), .agy)
        XCTAssertEqual(Vendor.of(model: "codex:gpt-5.5"), .codex)
        XCTAssertEqual(Vendor.of(model: "o3-mini"), .codex)
        XCTAssertEqual(Vendor.of(model: "o4-mini"), .codex)
        XCTAssertNil(Vendor.from(modelName: "o10-preview"))
        XCTAssertNil(Vendor.from(modelName: "o365-helper"))
        XCTAssertEqual(Vendor.of(model: "google/gemini-2.5"), .gemini)
        XCTAssertEqual(Vendor.of(model: "gemini-2.5-pro"), .gemini)
        XCTAssertEqual(Vendor.of(model: "claude-opus-5-5"), .claude)
        XCTAssertEqual(Vendor.from(modelName: "opus"), .claude)
        XCTAssertEqual(Vendor.from(modelName: "sonnet-4"), .claude)
        XCTAssertEqual(Vendor.from(modelName: "haiku"), .claude)
        XCTAssertEqual(Vendor.of(model: "opus"), .claude)
        XCTAssertEqual(Vendor.of(model: "sonnet"), .claude)

        // Vendor JSON decoding resolves provider aliases directly.
        XCTAssertEqual(try JSONDecoder().decode(Vendor.self, from: Data(#""google""#.utf8)), .gemini)
        XCTAssertEqual(try JSONDecoder().decode(Vendor.self, from: Data(#""moonshot""#.utf8)), .kimi)
        XCTAssertEqual(try JSONDecoder().decode(Vendor.self, from: Data(#""opencode-go""#.utf8)), .opencode)

        // Direct API & ACP models.
        XCTAssertEqual(Vendor.of(model: "deepseek:deepseek-reasoner"), .deepseek)
        XCTAssertEqual(Vendor.of(model: "kimi:kimi-k2.5"), .kimi)
        XCTAssertEqual(Vendor.of(model: "moonshot-v1-8k"), .kimi)
        XCTAssertEqual(Vendor.of(model: "grok:default"), .grok)
        XCTAssertEqual(Vendor.of(model: "qwen:default"), .qwen)

        // Case-insensitive providerId lookup + unknown values return nil (no silent .claude fallback).
        XCTAssertEqual(Vendor.from(providerId: "Anthropic"), .claude)
        XCTAssertEqual(Vendor.from(providerId: "OpenAI"), .codex)
        XCTAssertEqual(Vendor.from(providerId: "Google"), .gemini)
        XCTAssertEqual(Vendor.from(providerId: "Antigravity"), .agy)
        XCTAssertEqual(Vendor.from(providerId: "Moonshot"), .kimi)
        XCTAssertEqual(Vendor.from(providerId: "xAI"), .grok)
        XCTAssertEqual(Vendor.from(providerId: "github-copilot"), .copilot)
        // Token-boundary fallback avoids matching "gpt" inside "chatgpt-style-qwen" while keeping chatgpt-<digit> OpenAI models.
        XCTAssertEqual(Vendor.of(model: "chatgpt-4o-latest"), .codex)
        XCTAssertEqual(Vendor.from(modelName: "chatgpt-style-qwen"), .qwen)
        XCTAssertNil(Vendor.from(providerId: "foo"))
        XCTAssertNil(Vendor.from(modelName: "foo-unknown-model"))

        // DevInstructions merges gemini into agy so "Antigravity" never renders twice.
        XCTAssertEqual(DevInstructions.title("agy"), "Antigravity")
        XCTAssertEqual(DevInstructions.title("gemini"), "Antigravity")
        XCTAssertEqual(DevInstructions.title("GEMINI"), "Antigravity")
        XCTAssertEqual(DevInstructions.title("opencode"), "OpenCode")
        XCTAssertEqual(DevInstructions.title("deepseek"), "DeepSeek")
        XCTAssertEqual(DevInstructions.title("kimi"), "Kimi")
        let instJson = #"{"cwd":"/x","files":[{"vendor":"opencode-go","scope":"project","label":"AGENTS.md","path":"/x/AGENTS.md","content":"hi"},{"vendor":"agy","scope":"project","label":"AGY.md","path":"/x/AGY.md","content":"hi"},{"vendor":"google","scope":"project","label":"GEMINI.md","path":"/x/GEMINI.md","content":"hi"},{"vendor":"antigravity","scope":"user","label":"USER.md","path":"/x/USER.md","content":"hi"},{"vendor":"moonshot","scope":"project","label":"KIMI.md","path":"/x/KIMI.md","content":"hi"},{"vendor":"claude","scope":"project","label":"CLAUDE.md","path":"/x/CLAUDE.md","content":"hi"},{"vendor":"CustomVendor","scope":"project","label":"CUSTOM.md","path":"/x/CUSTOM.md","content":"hi"}]}"#
        let inst = try JSONDecoder().decode(DevInstructions.self, from: Data(instJson.utf8))
        XCTAssertEqual(inst.groups.map(\.vendor), ["claude", "agy", "opencode", "kimi", "customvendor"])
        XCTAssertEqual(inst.groups.map(\.title), ["Claude", "Antigravity", "OpenCode", "Kimi", "CustomVendor"])
        XCTAssertEqual(inst.groups[1].files.count, 3)

        // UsageAccountRow.resolvedVendor handles non-canonical vendor slugs when providerId is empty.
        let acctSlugJson = #"{"byAccount":[{"account":"deepseek-api","vendor":"deepseek-api","providerId":"","label":"DeepSeek API","calls":3,"failures":0,"inputTokens":100,"outputTokens":50,"cacheReadTokens":0,"cacheWriteTokens":0,"totalTokens":150,"costKrw":10,"costUsd":0.01,"estKrw":10}]}"#
        let acctSlugReport = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(acctSlugJson.utf8)))
        XCTAssertEqual(acctSlugReport.byAccount.first?.resolvedVendor, .deepseek)

        // activeHeaderVendors unifies .gemini under .agy, preserves Vendor.allCases order, and falls back when empty.
        XCTAssertEqual(Vendor.activeHeaderVendors(from: []), [.claude, .codex, .agy])
        XCTAssertEqual(Vendor.activeHeaderVendors(from: [DevModel(id: "gemini:default", label: "Gemini", vendor: .gemini)]), [.agy])
        let sampleModels = [
            DevModel(id: "kimi:kimi-k2.5", label: "Kimi", vendor: .kimi),
            DevModel(id: "gemini:default", label: "Gemini", vendor: .gemini),
            DevModel(id: "claude:opus", label: "Claude", vendor: .claude),
            DevModel(id: "opencode:default", label: "OpenCode", vendor: .opencode),
        ]
        XCTAssertEqual(Vendor.activeHeaderVendors(from: sampleModels), [.claude, .agy, .opencode, .kimi])

        // Session vendor & sourceLabel for studio, claude-code, external opencode, and unknown source.
        let extOcJson = #"{"id":"oc:1","source":"opencode","title":"t","repoName":"r","repoPath":"/x","model":"deepseek-v4-pro","status":"idle","updatedAt":"2026-12-01T00:00:00.000Z","turnCount":1,"lastLine":"ok"}"#
        let extOc = try AXJSON.decoder.decode(DevSession.self, from: Data(extOcJson.utf8))
        XCTAssertEqual(extOc.vendor, .opencode)
        XCTAssertEqual(extOc.sourceLabel, "OpenCode")

        let studioDsJson = #"{"id":"st:1","source":"studio","title":"t","repoName":"r","repoPath":"/x","model":"deepseek:deepseek-chat","status":"idle","updatedAt":"2026-12-01T00:00:00.000Z","turnCount":1,"lastLine":"ok"}"#
        let studioDs = try AXJSON.decoder.decode(DevSession.self, from: Data(studioDsJson.utf8))
        XCTAssertEqual(studioDs.vendor, .deepseek)
        XCTAssertEqual(studioDs.sourceLabel, "AX 스튜디오")

        let claudeCodeJson = #"{"id":"cc:1","source":"claude-code","title":"t","repoName":"r","repoPath":"/x","model":"claude:opus","status":"idle","updatedAt":"2026-12-01T00:00:00.000Z","turnCount":1,"lastLine":"ok"}"#
        let claudeCode = try AXJSON.decoder.decode(DevSession.self, from: Data(claudeCodeJson.utf8))
        XCTAssertEqual(claudeCode.vendor, .claude)
        XCTAssertEqual(claudeCode.sourceLabel, "Claude Code")

        let unknownSrcJson = #"{"id":"u:1","source":"foo","title":"t","repoName":"r","repoPath":"/x","model":"kimi:kimi-k2.5","status":"idle","updatedAt":"2026-12-01T00:00:00.000Z","turnCount":1,"lastLine":"ok"}"#
        let unknownSrc = try AXJSON.decoder.decode(DevSession.self, from: Data(unknownSrcJson.utf8))
        XCTAssertEqual(unknownSrc.vendor, .kimi)
        XCTAssertEqual(unknownSrc.sourceLabel, "AX 스튜디오")
    }

    func testSSESplit() {
        XCTAssertEqual(SSE.split("data: {\"a\":1}").1, "{\"a\":1}")
        XCTAssertEqual(SSE.split("event:turn").1, "turn")
    }

    func testDevSessionV1Shape() throws {
        let json = #"{"id":"claude:abc","source":"claude-code","title":"t","repoName":"r","repoPath":"/x","model":"claude-opus-5-5","status":"idle","updatedAt":"2026-12-01T00:00:00.000Z","turnCount":3,"lastLine":"hi"}"#
        let s = try AXJSON.decoder.decode(DevSession.self, from: Data(json.utf8))
        XCTAssertEqual(s.host, "server")
        XCTAssertEqual(s.participants, ["claude-opus-5-5"])
        XCTAssertEqual(s.vendor, .claude)
    }
}

extension DevModel {
    init(id: String, label: String, vendor: Vendor) {
        let data = try! JSONSerialization.data(withJSONObject: ["id": id, "label": label, "vendor": vendor.rawValue])
        self = try! JSONDecoder().decode(DevModel.self, from: data)
    }
}

final class AccessTests: XCTestCase {
    func testPairLinkCarriesCloudflareAccess() {
        let l = PairLink(string: "axstudio://pair?u=https%3A%2F%2Fstudio.axdev.com&n=abc&c=111222&ci=id.access&cs=sec")
        XCTAssertEqual(l?.accessClientId, "id.access")
        XCTAssertEqual(l?.accessClientSecret, "sec")
        let c = ServerConfig(baseURL: URL(string: "https://studio.axdev.com")!, token: "t", deviceId: "d", deviceName: "n", accessClientId: "id.access", accessClientSecret: "sec")
        let r = APIClient(config: c).request(URL(string: "https://studio.axdev.com/m/v1/app/status")!)
        XCTAssertEqual(r.value(forHTTPHeaderField: "CF-Access-Client-Id"), "id.access")
        XCTAssertEqual(r.value(forHTTPHeaderField: "CF-Access-Client-Secret"), "sec")
    }
}

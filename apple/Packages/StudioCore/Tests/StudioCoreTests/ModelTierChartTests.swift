import XCTest
@testable import StudioCore

final class ModelTierChartTests: XCTestCase {
    func testUntrustedNumbersDoNotTrapOrProduceInvalidPercentages() throws {
        for raw in ["NaN", "Infinity", "-Infinity", "1e999"] {
            let status = try JSONDecoder().decode(ModelTierChart.LiveStatus.self,
                from: Data("{\"maxPct\":\"\(raw)\"}".utf8))
            XCTAssertNil(status.maxPct)
            XCTAssertEqual(status.level, .unknown)
            XCTAssertNil(status.percentageLabel)
        }
        let model = try JSONDecoder().decode(ModelTierChart.RankedModel.self,
            from: Data(#"{"name":"test","sweBench":1e100}"#.utf8))
        XCTAssertNotNil(model.sweBench)
        XCTAssertEqual(ModelTierChart.LiveStatus(maxPct: 87.6).percentageLabel, "88%")
        XCTAssertNotNil(ModelTierChart.LiveStatus(maxPct: 1e100).percentageLabel)
        XCTAssertNil(ModelTierChart.LiveStatus(maxPct: .nan).percentageLabel)
        XCTAssertNil(ModelTierChart.LiveStatus(maxPct: .infinity).percentageLabel)
        XCTAssertNil(ModelTierChart.LiveStatus(maxPct: -.infinity).percentageLabel)
    }

    func testProgrammaticNonFiniteMaxPctClassifiesAsUnknown() {
        for bad in [Double.nan, .infinity, -.infinity] {
            let status = ModelTierChart.LiveStatus(maxPct: bad)
            XCTAssertEqual(status.level, .unknown)
            XCTAssertEqual(status.displayLabel, "확인 중")
            XCTAssertNil(status.percentageLabel)
        }

        // Explicit textual state still takes precedence even if maxPct is non-finite.
        let withState = ModelTierChart.LiveStatus(state: "ok", maxPct: .nan)
        XCTAssertEqual(withState.level, .relaxed)
        XCTAssertEqual(withState.displayLabel, "여유")
        XCTAssertNil(withState.percentageLabel)

        // Finite threshold boundaries remain intact.
        XCTAssertEqual(ModelTierChart.LiveStatus(maxPct: 0).level, .relaxed)
        XCTAssertEqual(ModelTierChart.LiveStatus(maxPct: 79.9).level, .relaxed)
        XCTAssertEqual(ModelTierChart.LiveStatus(maxPct: 80).level, .warning)
        XCTAssertEqual(ModelTierChart.LiveStatus(maxPct: 94.9).level, .warning)
        XCTAssertEqual(ModelTierChart.LiveStatus(maxPct: 95).level, .blocked)
        XCTAssertEqual(ModelTierChart.LiveStatus(maxPct: 100).level, .blocked)
    }

    func testModelTiersViewDecodesTierChart() throws {
        let json = """
        {
          "tiers": [
            {"id": "S", "label": "S 깊게", "summary": "가장 똑똑해요", "models": [
              {"id": "claude-opus-5-5", "label": "Claude Opus 5.5", "provider": "Claude", "chosen": true}
            ]}
          ],
          "purposes": [
            {"id": "coding", "label": "코딩", "tier": "A", "chosen": false, "calls7d": 12}
          ],
          "changes": [
            {"at": "2026-12-15T10:00:00Z", "text": "Gemini 4 Neon 추가"}
          ],
          "tierChart": {
            "updatedAt": "2026-12-15",
            "sources": ["SWE-bench Verified", "LiveCodeBench"],
            "autoRouting": {
              "headline": "난이도에 맞춰 알아서 골라요",
              "rules": [
                {"difficulty": "light", "label": "가벼운 작업", "effort": "low", "models": ["DeepSeek Flash"], "note": "요약"},
                {"difficulty": "heavy", "label": "어려운 작업", "effort": "high", "models": ["Claude Opus 5.5"]}
              ]
            },
            "tiers": [
              {"grade": "S", "title": "S 등급", "subtitle": "최고 난도", "models": [
                {"id": "claude:opus", "name": "Claude Opus 5.5", "vendor": "claude", "tier": "S",
                 "sweBench": "82.4%", "liveCodeBench": "89.7%", "terminalBench": "72.5%",
                 "strengths": "설계 · 정밀 검토", "costTier": "high",
                 "recommendedDifficulty": "heavy", "recommendedEffort": "high",
                 "status": {"state": "relaxed", "label": "여유", "maxPct": 42}}
              ]},
              {"grade": "C", "title": "C 등급", "models": [
                {"id": "deepseek:flash", "name": "DeepSeek Flash", "vendor": "deepseek",
                 "sweBench": 68.7, "liveCodeBench": "76.4%", "terminalBench": "50.1%",
                 "status": {"status": "warning", "maxPct": "88"}}
              ]}
            ]
          }
        }
        """
        let view = try AXJSON.decoder.decode(ModelTiersView.self, from: Data(json.utf8))
        XCTAssertEqual(view.tiers.count, 1)
        XCTAssertEqual(view.purposes.first?.calls7d, 12)
        let chart = try XCTUnwrap(view.tierChart)
        XCTAssertEqual(chart.updatedAt, "2026-12-15")
        XCTAssertEqual(chart.sources, ["SWE-bench Verified", "LiveCodeBench"])

        let routing = try XCTUnwrap(chart.autoRouting)
        XCTAssertEqual(routing.headline, "난이도에 맞춰 알아서 골라요")
        XCTAssertEqual(routing.rules?.count, 2)
        XCTAssertEqual(routing.rules?.first?.difficultyTitle, "Light")
        XCTAssertEqual(routing.rules?.last?.difficultyTitle, "Heavy")
        XCTAssertEqual(routing.rules?.last?.effort, "high")

        XCTAssertEqual(chart.tiers.map(\.grade), ["S", "C"])
        let opus = try XCTUnwrap(chart.tiers.first?.models.first)
        XCTAssertEqual(opus.name, "Claude Opus 5.5")
        XCTAssertEqual(opus.vendor, "claude")
        XCTAssertEqual(opus.strengths, "설계 · 정밀 검토")
        XCTAssertEqual(opus.recommendedEffort, "high")
        XCTAssertEqual(opus.status?.level, .relaxed)
        XCTAssertEqual(opus.status?.displayLabel, "여유")
        XCTAssertEqual(opus.status?.maxPct, 42)

        let flash = try XCTUnwrap(chart.tiers.last?.models.first)
        XCTAssertEqual(flash.sweBench, "68.7", "numeric benchmark values decode to strings")
        XCTAssertEqual(flash.status?.state, "warning", "`status` is accepted as an alias of `state`")
        XCTAssertEqual(flash.status?.level, .warning)
        XCTAssertEqual(flash.status?.displayLabel, "주의")
        XCTAssertEqual(flash.status?.maxPct, 88)

        // The same payload reaches ModelsData as raw JSONValue; the jsonValue convenience decodes it identically.
        let raw = try AXJSON.decoder.decode(JSONValue.self, from: Data(json.utf8))
        XCTAssertEqual(raw["tierChart"].flatMap(ModelTierChart.init(jsonValue:)), chart)
    }

    func testModelTiersViewBackwardsCompatibleWithoutTierChart() throws {
        let json = """
        {
          "tiers": [{"id": "S", "label": "S 깊게", "models": [{"id": "opus", "label": "Claude Opus 5.5"}]}],
          "purposes": [{"id": "coding", "label": "코딩", "tier": "A"}]
        }
        """
        let view = try AXJSON.decoder.decode(ModelTiersView.self, from: Data(json.utf8))
        XCTAssertEqual(view.tiers.count, 1)
        XCTAssertNil(view.tierChart)

        // A malformed tierChart must not break the existing tiers/purposes payload.
        let malformed = """
        {"tiers": [{"id": "S", "models": []}], "purposes": [], "tierChart": "garbage"}
        """
        let view2 = try AXJSON.decoder.decode(ModelTiersView.self, from: Data(malformed.utf8))
        XCTAssertEqual(view2.tiers.count, 1)
        XCTAssertNil(view2.tierChart)

        let nestedBad = """
        {"tiers": [], "purposes": [], "tierChart": {"updatedAt": "2026-12-16", "tiers": "nope", "autoRouting": {"rules": [{"note": "no difficulty"}]}}}
        """
        let view3 = try AXJSON.decoder.decode(ModelTiersView.self, from: Data(nestedBad.utf8))
        XCTAssertEqual(view3.tierChart?.updatedAt, "2026-12-16")
        XCTAssertEqual(view3.tierChart?.tiers.count, 0)
        XCTAssertEqual(view3.tierChart?.autoRouting?.rules?.count, 0)
    }

    func testTierChartDropsMalformedEntriesLeniently() throws {
        let json = """
        {
          "updatedAt": "2026-12-15",
          "tiers": [
            {"grade": "S", "title": "S 등급", "models": [{"name": "Only Name"}, {"vendor": "claude"}]},
            {"title": "missing grade"},
            {"grade": "A", "models": [{"name": "Model A", "vendor": "codex", "status": {"state": "ok", "maxPct": 15}}]}
          ]
        }
        """
        let chart = try AXJSON.decoder.decode(ModelTierChart.self, from: Data(json.utf8))
        XCTAssertEqual(chart.tiers.map(\.grade), ["S", "A"])
        XCTAssertEqual(chart.tiers.first?.models.map(\.name), ["Only Name"])
        XCTAssertEqual(chart.tiers.last?.models.first?.status?.level, .relaxed)
    }

    func testLiveStatusBadgeVariants() throws {
        let cases: [(String, ModelTierChart.LiveStatus.Level, String)] = [
            (#"{"state":"relaxed","label":"여유","maxPct":30}"#, .relaxed, "여유"),
            (#"{"status":"warning","maxPct":85}"#, .warning, "주의"),
            (#"{"state":"blocked","maxPct":100}"#, .blocked, "한도 도달"),
            (#"{"status":"reached"}"#, .blocked, "한도 도달"),
            (#"{"state":"ok","maxPct":12}"#, .relaxed, "여유"),
            (#"{"status":"ok"}"#, .relaxed, "여유"),
            (#"{"maxPct":97}"#, .blocked, "한도 도달"),
            (#"{"maxPct":82}"#, .warning, "주의"),
            (#"{"state":"ok","label":"한도 도달"}"#, .blocked, "한도 도달"),
            (#""ok""#, .relaxed, "여유"),
            (#"{"foo":"bar"}"#, .unknown, "확인 중"),
            (#"{"state":"normal","max_pct":76.5}"#, .relaxed, "여유"),
            (#"{"state":"exhausted","label":"한도 도달"}"#, .blocked, "한도 도달"),
            (#"{"state":"broken"}"#, .blocked, "한도 도달"),
            (#"{"label":"한도 여유"}"#, .relaxed, "한도 여유"),
            (#"{"status":"allowed_warning","usedPercent":90}"#, .warning, "주의"),
            (#"{"state":"constrained","label":"80% 이상 (85%)","maxUtilizationPercent":85}"#, .warning, "80% 이상 (85%)"),
            (#"{"state":"constrained"}"#, .warning, "주의"),
            (#"{"label":"정상"}"#, .relaxed, "정상"),
            (#"{"label":"한도 차단"}"#, .blocked, "한도 차단"),
            (#"{"maxUtilizationPercent":85}"#, .warning, "주의"),
        ]
        for (json, level, label) in cases {
            let status = try AXJSON.decoder.decode(ModelTierChart.LiveStatus.self, from: Data(json.utf8))
            XCTAssertEqual(status.level, level, json)
            XCTAssertEqual(status.displayLabel, label, json)
        }

        let modelJSON = """
        {"id":"claude:opus","name":"Claude Opus 5.5","vendor":"claude","status":{"state":"relaxed","label":"여유","maxPct":42}}
        """
        let model = try AXJSON.decoder.decode(ModelTierChart.RankedModel.self, from: Data(modelJSON.utf8))
        XCTAssertEqual(model.status?.displayLabel, "여유")
        XCTAssertEqual(model.status?.level, .relaxed)

        let noStatus = try AXJSON.decoder.decode(ModelTierChart.RankedModel.self,
                                                 from: Data(#"{"id":"m","name":"M","vendor":"claude","status":null}"#.utf8))
        XCTAssertNil(noStatus.status)
    }

    func testDefaultFallbackCompleteness() throws {
        let chart = ModelTierChart.defaultFallback
        XCTAssertNotNil(chart.updatedAt)
        XCTAssertFalse(chart.updatedAt?.isEmpty ?? true)
        XCTAssertFalse(chart.sources?.isEmpty ?? true)
        XCTAssertEqual(chart.tiers.map(\.grade), ["S", "A", "B", "C"])
        XCTAssertTrue(chart.tiers.allSatisfy { !$0.title.isEmpty && !$0.models.isEmpty })

        let routing = try XCTUnwrap(chart.autoRouting)
        XCTAssertFalse(routing.headline?.isEmpty ?? true)
        let rules = try XCTUnwrap(routing.rules)
        XCTAssertEqual(rules.map(\.difficulty), ["light", "standard", "heavy"])
        XCTAssertEqual(rules.map(\.difficultyTitle), ["Light", "Standard", "Heavy"])
        XCTAssertEqual(rules.map(\.effort), ["low", "medium", "high"])
        XCTAssertTrue(rules.allSatisfy { !$0.models.isEmpty && !$0.label.isEmpty })
        XCTAssertTrue(rules.allSatisfy { ($0.note ?? "").isEmpty == false })

        let models = chart.tiers.flatMap(\.models)
        let expectedNames = [
            "Claude Opus 5.5", "GPT-6.3-Astra", "Gemini 4 Neon (High)",
            "DeepSeek V4.1 Flash", "GPT-6.2-Sol", "Gemini 4 Neon (Medium)",
            "Claude Sonnet 5.5", "GPT-6-Luna", "Gemini 4 Neon (Low)", "DeepSeek Flash",
        ]
        for name in expectedNames {
            XCTAssertTrue(models.contains { $0.name == name }, "missing fallback model: \(name)")
        }
        for model in models {
            XCTAssertFalse(model.id.isEmpty, model.name)
            XCTAssertFalse(model.vendor.isEmpty, model.name)
            XCTAssertFalse((model.sweBench ?? "").isEmpty, model.name)
            XCTAssertFalse((model.liveCodeBench ?? "").isEmpty, model.name)
            XCTAssertFalse((model.terminalBench ?? "").isEmpty, model.name)
            XCTAssertFalse((model.strengths ?? "").isEmpty, model.name)
            XCTAssertFalse((model.costTier ?? "").isEmpty, model.name)
            XCTAssertFalse((model.recommendedDifficulty ?? "").isEmpty, model.name)
            XCTAssertFalse((model.recommendedEffort ?? "").isEmpty, model.name)
            XCTAssertTrue(["low", "medium", "high"].contains(model.recommendedEffort ?? ""), model.name)
            XCTAssertNotNil(Vendor.from(providerId: model.vendor), "unknown vendor for \(model.name)")
        }
        XCTAssertEqual(Set(models.map(\.id)).count, models.count, "model ids must be unique")
    }

    func testAxHQModelLeaderboardPayloadDecodes() throws {
        // Mirrors ax-devstudio PR #384 `buildModelTierChart()` (src/policy/model-leaderboard.ts): one-string autoRouting,
        // benchmark/cost/recommended/live model keys, and maxUtilizationPercent on live quota objects.
        let autoRouting = "난이도 자동 배치 — Light(경량): DeepSeek V4.1 Flash·Gemini 4 Neon Low·Codex Sol/Luna, 추론강도 low · Standard(표준): Gemini 4 Neon Medium·DeepSeek V4.1 Flash·GPT-6.2-Sol·Claude Sonnet, 추론강도 medium · Heavy(고난도): Claude Opus·GPT-6.3-Astra·Gemini 4 Neon High·DeepSeek V4.1 Flash, 추론강도 high. effort=auto면 난이도에 따라 low/medium/high로 자동 해석하며, 오너가 고정한 모델·effort는 그대로 유지합니다."
        let liveConstrained = #"{"state":"constrained","label":"80% 이상 (85%)","blocked":null,"fiveHourPercent":85,"sevenDayPercent":40,"maxUtilizationPercent":85,"accounts":["claude-primary"]}"#
        let liveBlocked = #"{"state":"blocked","label":"한도 차단","blocked":"status","fiveHourPercent":100,"sevenDayPercent":30,"maxUtilizationPercent":100,"accounts":["codex-a"]}"#
        let liveNormal = #"{"state":"ok","label":"정상","blocked":null,"fiveHourPercent":null,"sevenDayPercent":null,"maxUtilizationPercent":null,"accounts":["agy-a"]}"#
        let liveSpare = #"{"state":"ok","label":"여유 (12%)","blocked":null,"fiveHourPercent":12,"sevenDayPercent":5,"maxUtilizationPercent":12,"accounts":["deepseek-a"]}"#
        let liveUnknown = #"{"state":"unknown","label":"측정 없음","blocked":null,"fiveHourPercent":null,"sevenDayPercent":null,"maxUtilizationPercent":null,"accounts":[]}"#

        func model(_ id: String, _ name: String, _ vendor: String, _ engineVendor: String,
                   _ benchmark: String, _ strengths: String, _ cost: String,
                   _ recommended: String, _ effort: String, _ live: String, rationale: String? = nil) -> String {
            let rationaleJSON = rationale.map { #","rationale":"\#($0)""# } ?? ""
            return """
            {"id":"\(id)","model":"\(id)","name":"\(name)","vendor":"\(vendor)","provider":"\(vendor)",
             "engineVendor":"\(engineVendor)","benchmark":"\(benchmark)","strengths":"\(strengths)",
             "cost":"\(cost)","recommended":"\(recommended)","effort":"\(effort)"\(rationaleJSON),
             "live":\(live),"liveStatus":\(live),"quota":\(live)}
            """
        }

        let json = """
        {
          "updatedAt": "2026-12-16",
          "sources": ["SWE-bench Verified/Pro", "LiveCodeBench", "Terminal-Bench 4.0", "Artificial Analysis"],
          "autoRouting": "\(autoRouting)",
          "tiers": [
            {"grade": "S", "title": "최상위", "subtitle": "고난도 아키텍처·멀티파일·심층 검수", "models": [
              \(model("claude:opus", "Claude Opus 5.5", "anthropic", "claude", "SWE-bench Pro ~89.9% · Terminal-Bench 4.0 ~64.8%", "멀티파일 리팩터링·UI 정밀 설계·심층 코드 리뷰", "높음", "고난도", "high", liveConstrained)),
              \(model("codex:gpt-6.3-astra", "GPT-6.3-Astra", "openai", "codex", "SWE-bench Verified/Pro 89~96%(고추론) · Terminal-Bench 최상위", "고난도 추론·터미널 자동화·복합 디버깅", "높음", "고난도", "high", liveBlocked, rationale: "토큰 소모가 커서 고난도 작업에 우선 배정")),
              \(model("agy:gemini-4-neon-high", "Gemini 4 Neon (High)", "google", "agy", "초대형 컨텍스트·멀티모달 강점", "전체 저장소 탐색·지휘(코디네이터)·대규모 교차 검증", "보통", "고난도·지휘", "high", liveNormal))
            ]},
            {"grade": "A", "title": "주력", "subtitle": "표준 기능 구현·균형형", "models": [
              \(model("opencode:opencode-go/deepseek-v4.1-flash", "DeepSeek V4.1 Flash", "deepseek", "opencode", "LiveCodeBench 93%+ 최상위권 · SWE-bench 80%+", "최강 가성비(최대 10배 절감)·알고리즘·백엔드·자동 파이프라인 주력", "매우 낮음", "경량~표준", "low~medium", liveSpare)),
              \(model("agy:gemini-4-neon-medium", "Gemini 4 Neon (Medium)", "google", "agy", "속도·품질·비용 균형", "일반 백엔드·기능 구현 주력", "낮음", "표준", "medium", liveNormal)),
              \(model("codex:gpt-6.2-sol", "GPT-6.2-Sol", "openai", "codex", "빠른 코딩·일상 개발용 Codex 주력(Astra 대비 토큰 절감)", "일상 개발·빠른 코드 수정·기능 구현", "보통", "표준", "medium", liveSpare)),
              \(model("claude:sonnet", "Claude Sonnet 5.5", "anthropic", "claude", "빠른 코드 수정·중간 난이도 UI/리뷰", "중간 난이도 UI·리뷰·빠른 코드 수정", "보통", "표준", "medium", liveConstrained))
            ]},
            {"grade": "B", "title": "경량", "subtitle": "고속·토큰 절감", "models": [
              \(model("agy:gemini-4-neon-low", "Gemini 4 Neon (Low)", "google", "agy", "초고속 응답", "단순 수정·문서·분류", "매우 낮음", "경량", "low", liveNormal)),
              \(model("codex:gpt-6-luna", "GPT-6-Luna", "openai", "codex", "빠르고 저렴한 Codex 경량 작업", "경량 코드 수정·빠른 확인 작업", "낮음", "경량", "low", liveBlocked))
            ]},
            {"grade": "C", "title": "초경량", "subtitle": "대량 자동화", "models": [
              \(model("deepseek:deepseek-flash", "DeepSeek Flash (API)", "deepseek", "deepseek", "대량 분류·요약·경량 백그라운드 자동화", "대량 분류·요약·경량 백그라운드 자동화", "최저", "경량", "low", liveUnknown))
            ]}
          ],
          "liveQuota": {
            "claude": \(liveConstrained),
            "codex": \(liveBlocked),
            "agy": \(liveNormal),
            "opencode": \(liveSpare),
            "deepseek": \(liveSpare)
          }
        }
        """
        let view = try AXJSON.decoder.decode(ModelTiersView.self, from: Data(("{\"tiers\":[],\"purposes\":[],\"tierChart\":\(json)}").utf8))
        let chart = try XCTUnwrap(view.tierChart)

        XCTAssertEqual(chart.updatedAt, "2026-12-16")
        XCTAssertEqual(chart.sources, ["SWE-bench Verified/Pro", "LiveCodeBench", "Terminal-Bench 4.0", "Artificial Analysis"])
        XCTAssertEqual(chart.autoRouting?.headline, autoRouting)
        XCTAssertNil(chart.autoRouting?.rules)
        XCTAssertEqual(chart.tiers.map(\.grade), ["S", "A", "B", "C"])
        XCTAssertEqual(chart.tiers.map(\.title), ["최상위", "주력", "경량", "초경량"])
        XCTAssertEqual(chart.tiers.map { $0.models.count }, [3, 4, 2, 1])
        XCTAssertEqual(chart.tiers.flatMap(\.models).map(\.name), [
            "Claude Opus 5.5", "GPT-6.3-Astra", "Gemini 4 Neon (High)",
            "DeepSeek V4.1 Flash", "Gemini 4 Neon (Medium)", "GPT-6.2-Sol", "Claude Sonnet 5.5",
            "Gemini 4 Neon (Low)", "GPT-6-Luna", "DeepSeek Flash (API)",
        ])

        let opus = try XCTUnwrap(chart.tiers.first?.models.first)
        XCTAssertEqual(opus.id, "claude:opus")
        XCTAssertEqual(opus.vendor, "anthropic")
        XCTAssertEqual(opus.benchmark, "SWE-bench Pro ~89.9% · Terminal-Bench 4.0 ~64.8%")
        XCTAssertEqual(opus.strengths, "멀티파일 리팩터링·UI 정밀 설계·심층 코드 리뷰")
        XCTAssertEqual(opus.costTier, "높음", "`cost` decodes into costTier")
        XCTAssertEqual(opus.recommendedDifficulty, "고난도", "`recommended` decodes into recommendedDifficulty")
        XCTAssertEqual(opus.recommendedEffort, "high", "`effort` decodes into recommendedEffort")
        XCTAssertEqual(opus.status?.state, "constrained")
        XCTAssertEqual(opus.status?.label, "80% 이상 (85%)")
        XCTAssertEqual(opus.status?.maxPct, 85, "`maxUtilizationPercent` decodes into maxPct")
        XCTAssertEqual(opus.status?.level, .warning)
        XCTAssertEqual(opus.status?.displayLabel, "80% 이상 (85%)")

        let astra = try XCTUnwrap(chart.tiers.first?.models.dropFirst().first)
        XCTAssertEqual(astra.status?.state, "blocked")
        XCTAssertEqual(astra.status?.level, .blocked)
        XCTAssertEqual(astra.status?.maxPct, 100)
        XCTAssertEqual(astra.recommendedDifficulty, "고난도")
        XCTAssertEqual(astra.recommendedEffort, "high")

        let neonHigh = try XCTUnwrap(chart.tiers.first?.models.last)
        XCTAssertEqual(neonHigh.vendor, "google")
        XCTAssertEqual(neonHigh.status?.state, "ok")
        XCTAssertEqual(neonHigh.status?.label, "정상")
        XCTAssertEqual(neonHigh.status?.level, .relaxed)
        XCTAssertNil(neonHigh.status?.maxPct)

        let allModels = chart.tiers.flatMap(\.models)
        let deepseekFlash = try XCTUnwrap(allModels.first { $0.id == "opencode:opencode-go/deepseek-v4.1-flash" })
        XCTAssertEqual(deepseekFlash.vendor, "deepseek")
        XCTAssertEqual(deepseekFlash.costTier, "매우 낮음")
        XCTAssertEqual(deepseekFlash.recommendedDifficulty, "경량~표준")
        XCTAssertEqual(deepseekFlash.recommendedEffort, "low~medium")
        XCTAssertEqual(deepseekFlash.benchmark, "LiveCodeBench 93%+ 최상위권 · SWE-bench 80%+")
        XCTAssertEqual(deepseekFlash.status?.state, "ok")
        XCTAssertEqual(deepseekFlash.status?.maxPct, 12)
        XCTAssertEqual(deepseekFlash.status?.level, .relaxed)

        let sonnet = try XCTUnwrap(allModels.first { $0.id == "claude:sonnet" })
        XCTAssertEqual(sonnet.vendor, "anthropic")
        XCTAssertEqual(sonnet.status?.state, "constrained")
        XCTAssertEqual(sonnet.status?.maxPct, 85)
        XCTAssertEqual(sonnet.status?.level, .warning)

        let apiFlash = try XCTUnwrap(allModels.last)
        XCTAssertEqual(apiFlash.costTier, "최저")
        XCTAssertEqual(apiFlash.recommendedDifficulty, "경량")
        XCTAssertEqual(apiFlash.status?.state, "unknown")
        XCTAssertEqual(apiFlash.status?.label, "측정 없음")
        XCTAssertEqual(apiFlash.status?.level, .unknown)
        XCTAssertNil(apiFlash.status?.maxPct)

        // Vendor names used by ax-devstudio resolve to logos/labels in the app.
        XCTAssertEqual(Vendor.from(providerId: "anthropic"), .claude)
        XCTAssertEqual(Vendor.from(providerId: "openai"), .codex)
        XCTAssertEqual(Vendor.from(providerId: "google"), .gemini)
        XCTAssertEqual(Vendor.from(providerId: "deepseek"), .deepseek)
    }

    func testServerTierChartAlwaysTakesPrecedenceOverFallback() throws {
        let serverJSON = """
        {
          "updatedAt": "2026-12-16",
          "sources": ["Server Bench"],
          "autoRouting": {"headline": "서버 규칙", "rules": []},
          "tiers": [
            {"grade": "S", "title": "서버 S 등급", "models": [
              {"id": "server:top", "name": "Server Top", "vendor": "claude",
               "status": {"state": "relaxed", "label": "여유", "maxPct": 20}}
            ]}
          ]
        }
        """
        let server = try AXJSON.decoder.decode(ModelTierChart.self, from: Data(serverJSON.utf8))
        let viewJSON = """
        {"tiers": [], "purposes": [], "tierChart": \(serverJSON)}
        """
        let view = try AXJSON.decoder.decode(ModelTiersView.self, from: Data(viewJSON.utf8))

        let selected = view.tierChart ?? ModelTierChart.defaultFallback
        XCTAssertEqual(selected, server)
        XCTAssertEqual(selected.updatedAt, "2026-12-16")
        XCTAssertEqual(selected.tiers.first?.title, "서버 S 등급")
        XCTAssertNotEqual(selected, ModelTierChart.defaultFallback)

        // Only an absent server chart falls back to the built-in 2026 benchmarks.
        let legacy = try AXJSON.decoder.decode(ModelTiersView.self, from: Data(#"{"tiers":[],"purposes":[]}"#.utf8))
        XCTAssertEqual(legacy.tierChart ?? ModelTierChart.defaultFallback, ModelTierChart.defaultFallback)
    }
}

import Foundation

// MARK: - 모델 계급도 (views/models · views/modeltiers `tierChart`)

/// The 2026 model tier chart ("모델 계급도") with S/A/B/C tiers, benchmark readings, live quota status,
/// and the difficulty-based auto routing rules. Every nested shape decodes leniently so an older server
/// without `tierChart`, or a newer server with a slightly different status key, never fails the screen.
public struct ModelTierChart: Codable, Sendable, Hashable {
    public struct AutoRoutingRule: Codable, Sendable, Hashable, Identifiable {
        /// `light` · `standard` · `heavy` (newer names are kept as-is).
        public var difficulty: String
        public var label: String
        /// `low` · `medium` · `high` · `auto` …
        public var effort: String
        public var models: [String]
        public var note: String?
        public var id: String { "\(difficulty)|\(label)" }

        public init(difficulty: String, label: String, effort: String, models: [String] = [], note: String? = nil) {
            self.difficulty = difficulty
            self.label = label
            self.effort = effort
            self.models = models
            self.note = note
        }

        private enum Keys: String, CodingKey {
            case difficulty, label, title, effort, reasoningEffort, models, note, detail
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: Keys.self)
            let difficulty = tierOptString(c, .difficulty) ?? tierOptString(c, .label) ?? ""
            let label = tierOptString(c, .label) ?? tierOptString(c, .title) ?? difficulty
            guard !difficulty.isEmpty || !label.isEmpty else {
                throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "empty routing rule"))
            }
            self.difficulty = difficulty
            self.label = label
            effort = tierOptString(c, .effort) ?? tierOptString(c, .reasoningEffort) ?? ""
            models = tierStringArray(c, .models) ?? []
            note = tierOptString(c, .note) ?? tierOptString(c, .detail)
        }

        /// "light" → "Light", "standard" → "Standard", "heavy" → "Heavy".
        public var difficultyTitle: String {
            switch difficulty.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            case "light", "easy", "trivial", "small": "Light"
            case "standard", "medium", "normal", "moderate": "Standard"
            case "heavy", "hard", "critical", "complex": "Heavy"
            default: difficulty.isEmpty ? label : difficulty.capitalized
            }
        }
    }

    public struct AutoRoutingSummary: Codable, Sendable, Hashable {
        public var headline: String?
        public var rules: [AutoRoutingRule]?

        public init(headline: String? = nil, rules: [AutoRoutingRule]? = nil) {
            self.headline = headline
            self.rules = rules
        }

        private enum Keys: String, CodingKey {
            case headline, title, summary, rules
        }

        public init(from decoder: Decoder) throws {
            // `ax-devstudio` sends `autoRouting` as one Korean summary string; older/other shapes use `{ headline, rules }`.
            if let single = try? decoder.singleValueContainer(), let s = try? single.decode(String.self) {
                let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    headline = trimmed
                    rules = nil
                    return
                }
            }
            let c = try decoder.container(keyedBy: Keys.self)
            headline = tierOptString(c, .headline) ?? tierOptString(c, .title) ?? tierOptString(c, .summary)
            if c.contains(.rules) {
                rules = tierLossyArray(AutoRoutingRule.self, c, .rules).filter { !$0.difficulty.isEmpty || !$0.label.isEmpty || !$0.models.isEmpty }
            } else {
                rules = nil
            }
        }
    }

    public struct LiveStatus: Codable, Sendable, Hashable {
        public enum Level: String, Sendable, Hashable {
            case relaxed, warning, blocked, unknown
        }

        /// Usually `ok` / `warning` / `blocked`, but the server may send `status` instead of `state`.
        public var state: String?
        public var label: String?
        public var maxPct: Double?

        public init(state: String? = nil, label: String? = nil, maxPct: Double? = nil) {
            self.state = state
            self.label = label
            self.maxPct = maxPct
        }

        private enum Keys: String, CodingKey {
            case state, status, kind
            case label, text, title, message
            case maxPct
            case max_pct
            case maxUtilizationPercent
            case max_utilization_percent
            case usedPct
            case usedPercent
            case percent
            case pct
        }

        public init(from decoder: Decoder) throws {
            // Some servers send a bare string ("ok" / "여유") instead of an object.
            if let single = try? decoder.singleValueContainer(), let s = try? single.decode(String.self), !s.isEmpty {
                state = s
                label = nil
                maxPct = nil
                return
            }
            let c = try decoder.container(keyedBy: Keys.self)
            state = tierOptString(c, .state) ?? tierOptString(c, .status) ?? tierOptString(c, .kind)
            label = tierOptString(c, .label) ?? tierOptString(c, .text) ?? tierOptString(c, .title) ?? tierOptString(c, .message)
            maxPct = tierOptDouble(c, .maxPct) ?? tierOptDouble(c, .max_pct)
                ?? tierOptDouble(c, .maxUtilizationPercent) ?? tierOptDouble(c, .max_utilization_percent)
                ?? tierOptDouble(c, .usedPct) ?? tierOptDouble(c, .usedPercent)
                ?? tierOptDouble(c, .percent) ?? tierOptDouble(c, .pct)
        }

        public var level: Level {
            let text = [state, label]
                .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
                .filter { !$0.isEmpty }
                .joined(separator: " ")
            if !text.isEmpty {
                if contains(text, ["block", "exhaust", "소진", "도달", "초과", "차단", "critical", "reached", "full", "red", "unavailable", "broken", "fail", "error", "offline"]) { return .blocked }
                if contains(text, ["warn", "tight", "near", "caution", "busy", "orange", "constrained", "80% 이상", "주의", "부족", "danger"]) { return .warning }
                if contains(text, ["ok", "good", "fine", "normal", "relax", "available", "allowed", "green", "여유", "정상", "충분", "원활"]) { return .relaxed }
            }
            if let p = maxPct, p.isFinite {
                if p >= 95 { return .blocked }
                if p >= 80 { return .warning }
                return .relaxed
            }
            return .unknown
        }

        /// Safe even for malformed percentages or programmatically constructed status values.
        public var percentageLabel: String? {
            guard let maxPct, maxPct.isFinite else { return nil }
            return String(format: "%.0f%%", maxPct)
        }

        /// The Korean pill label: the server's label when present, otherwise mapped from `state`/`maxPct`.
        public var displayLabel: String {
            if let l = label?.trimmingCharacters(in: .whitespacesAndNewlines), !l.isEmpty { return l }
            switch level {
            case .relaxed: return "여유"
            case .warning: return "주의"
            case .blocked: return "한도 도달"
            case .unknown:
                if let s = state?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty { return s }
                return "확인 중"
            }
        }

        private func contains(_ text: String, _ words: [String]) -> Bool {
            words.contains { text.contains($0) }
        }
    }

    public struct RankedModel: Codable, Sendable, Hashable, Identifiable {
        public var id: String
        public var name: String
        public var vendor: String
        public var tier: String?
        public var sweBench: String?
        public var liveCodeBench: String?
        public var terminalBench: String?
        public var benchmark: String?
        public var strengths: String?
        public var costTier: String?
        public var recommendedDifficulty: String?
        public var recommendedEffort: String?
        public var status: LiveStatus?

        public init(id: String, name: String, vendor: String, tier: String? = nil,
                    sweBench: String? = nil, liveCodeBench: String? = nil, terminalBench: String? = nil,
                    benchmark: String? = nil,
                    strengths: String? = nil, costTier: String? = nil,
                    recommendedDifficulty: String? = nil, recommendedEffort: String? = nil,
                    status: LiveStatus? = nil) {
            self.id = id
            self.name = name
            self.vendor = vendor
            self.tier = tier
            self.sweBench = sweBench
            self.liveCodeBench = liveCodeBench
            self.terminalBench = terminalBench
            self.benchmark = benchmark
            self.strengths = strengths
            self.costTier = costTier
            self.recommendedDifficulty = recommendedDifficulty
            self.recommendedEffort = recommendedEffort
            self.status = status
        }

        private enum Keys: String, CodingKey {
            case id, model, name, label, vendor, provider, tier
            case sweBench, swe_bench, liveCodeBench, live_code_bench, terminalBench, terminal_bench
            case benchmark, bench, strengths, strength, costTier, cost_tier, cost
            case recommendedDifficulty, recommended_difficulty, recommended
            case recommendedEffort, recommended_effort, effort
            case status, quota, live, liveStatus, live_status
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: Keys.self)
            let name = tierOptString(c, .name) ?? tierOptString(c, .label) ?? tierOptString(c, .id) ?? tierOptString(c, .model) ?? ""
            guard !name.isEmpty else {
                throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "model without a name"))
            }
            self.name = name
            id = tierOptString(c, .id) ?? tierOptString(c, .model) ?? name
            vendor = tierOptString(c, .vendor) ?? tierOptString(c, .provider) ?? ""
            tier = tierOptString(c, .tier)
            sweBench = tierOptString(c, .sweBench) ?? tierOptString(c, .swe_bench)
            liveCodeBench = tierOptString(c, .liveCodeBench) ?? tierOptString(c, .live_code_bench)
            terminalBench = tierOptString(c, .terminalBench) ?? tierOptString(c, .terminal_bench)
            benchmark = tierOptString(c, .benchmark) ?? tierOptString(c, .bench)
            strengths = tierOptString(c, .strengths) ?? tierOptString(c, .strength)
            costTier = tierOptString(c, .costTier) ?? tierOptString(c, .cost_tier) ?? tierOptString(c, .cost)
            recommendedDifficulty = tierOptString(c, .recommendedDifficulty) ?? tierOptString(c, .recommended_difficulty) ?? tierOptString(c, .recommended)
            recommendedEffort = tierOptString(c, .recommendedEffort) ?? tierOptString(c, .recommended_effort) ?? tierOptString(c, .effort)
            status = tierOptObject(LiveStatus.self, c, .status) ?? tierOptObject(LiveStatus.self, c, .quota)
                ?? tierOptObject(LiveStatus.self, c, .live) ?? tierOptObject(LiveStatus.self, c, .liveStatus)
                ?? tierOptObject(LiveStatus.self, c, .live_status)
        }
    }

    public struct TierGroup: Codable, Sendable, Hashable, Identifiable {
        /// "S" · "A" · "B" · "C"
        public var grade: String
        public var title: String
        public var subtitle: String?
        public var models: [RankedModel]
        public var id: String { grade }

        public init(grade: String, title: String, subtitle: String? = nil, models: [RankedModel] = []) {
            self.grade = grade
            self.title = title
            self.subtitle = subtitle
            self.models = models
        }

        private enum Keys: String, CodingKey {
            case grade, tier, id, title, label, subtitle, summary, description, models
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: Keys.self)
            let grade = (tierOptString(c, .grade) ?? tierOptString(c, .tier) ?? tierOptString(c, .id) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !grade.isEmpty else {
                throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "tier group without a grade"))
            }
            self.grade = grade.uppercased()
            title = tierOptString(c, .title) ?? tierOptString(c, .label) ?? "\(self.grade) 등급"
            subtitle = tierOptString(c, .subtitle) ?? tierOptString(c, .summary) ?? tierOptString(c, .description)
            models = tierLossyArray(RankedModel.self, c, .models)
        }
    }

    public var updatedAt: String?
    public var sources: [String]?
    public var autoRouting: AutoRoutingSummary?
    public var tiers: [TierGroup]

    public init(updatedAt: String? = nil, sources: [String]? = nil,
                autoRouting: AutoRoutingSummary? = nil, tiers: [TierGroup] = []) {
        self.updatedAt = updatedAt
        self.sources = sources
        self.autoRouting = autoRouting
        self.tiers = tiers
    }

    private enum Keys: String, CodingKey {
        case updatedAt, updated_at, sources, autoRouting, auto_routing, tiers
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        updatedAt = tierOptString(c, .updatedAt) ?? tierOptString(c, .updated_at)
        sources = tierStringArray(c, .sources)
        autoRouting = tierOptObject(AutoRoutingSummary.self, c, .autoRouting) ?? tierOptObject(AutoRoutingSummary.self, c, .auto_routing)
        tiers = tierLossyArray(TierGroup.self, c, .tiers)
    }

    /// Decodes a `tierChart` JSONValue from a raw `views/models` or `views/modeltiers` payload.
    public init?(jsonValue: JSONValue) {
        guard let data = try? JSONEncoder().encode(jsonValue),
              let chart = try? AXJSON.decoder.decode(ModelTierChart.self, from: data) else { return nil }
        self = chart
    }

    /// Built-in 2026 benchmark chart. Only shown when the server response doesn't carry `tierChart` yet;
    /// a server-provided chart always takes precedence.
    public static let defaultFallback: ModelTierChart = ModelTierChart(
        updatedAt: "2026-12-15",
        sources: ["SWE-bench Verified", "LiveCodeBench", "Terminal-Bench", "벤더 공식 벤치마크"],
        autoRouting: AutoRoutingSummary(
            headline: "작업 난이도에 맞춰 등급과 추론 강도를 알아서 골라요",
            rules: [
                AutoRoutingRule(
                    difficulty: "light", label: "가벼운 작업", effort: "low",
                    models: ["Gemini 4 Neon (Low)", "DeepSeek Flash", "GPT-6-Luna"],
                    note: "분류 · 요약 · 단순 추출"
                ),
                AutoRoutingRule(
                    difficulty: "standard", label: "표준 작업", effort: "medium",
                    models: ["Claude Sonnet 5.5", "Gemini 4 Neon (Medium)", "DeepSeek V4.1 Flash"],
                    note: "일반 구현 · 조사 · 정리"
                ),
                AutoRoutingRule(
                    difficulty: "heavy", label: "어려운 작업", effort: "high",
                    models: ["Claude Opus 5.5", "GPT-6.3-Astra", "Gemini 4 Neon (High)"],
                    note: "설계 · 복잡한 구현 · 정밀 검토"
                ),
            ]
        ),
        tiers: [
            TierGroup(grade: "S", title: "S 등급", subtitle: "최고 난도의 판단 · 설계 · 정밀 검토", models: [
                RankedModel(
                    id: "claude:claude-opus-5-5", name: "Claude Opus 5.5", vendor: "claude", tier: "S",
                    sweBench: "82.4%", liveCodeBench: "89.7%", terminalBench: "72.5%",
                    strengths: "깊은 설계 · 복잡한 구현 · 정밀 코드 검토",
                    costTier: "high", recommendedDifficulty: "heavy", recommendedEffort: "high"
                ),
                RankedModel(
                    id: "codex:gpt-6.3-astra", name: "GPT-6.3-Astra", vendor: "codex", tier: "S",
                    sweBench: "81.8%", liveCodeBench: "90.2%", terminalBench: "74.1%",
                    strengths: "최상위 추론 · 대규모 리팩터링 · 교차 검증",
                    costTier: "high", recommendedDifficulty: "heavy", recommendedEffort: "high"
                ),
            ]),
            TierGroup(grade: "A", title: "A 등급", subtitle: "중요한 구현 · 분석 · 교차 검토", models: [
                RankedModel(
                    id: "gemini:gemini-4-neon-high", name: "Gemini 4 Neon (High)", vendor: "gemini", tier: "A",
                    sweBench: "78.6%", liveCodeBench: "87.4%", terminalBench: "68.3%",
                    strengths: "넓은 맥락 분석 · 멀티모달 · 빠른 교차 검토",
                    costTier: "medium", recommendedDifficulty: "heavy", recommendedEffort: "high"
                ),
                RankedModel(
                    id: "deepseek:deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", vendor: "deepseek", tier: "A",
                    sweBench: "79.2%", liveCodeBench: "88.1%", terminalBench: "66.9%",
                    strengths: "1M 문맥 · 파일 탐색 · 가성비 좋은 코딩 에이전트",
                    costTier: "low", recommendedDifficulty: "heavy", recommendedEffort: "high"
                ),
                RankedModel(
                    id: "codex:gpt-6.2-sol", name: "GPT-6.2-Sol", vendor: "codex", tier: "A",
                    sweBench: "80.1%", liveCodeBench: "86.8%", terminalBench: "70.2%",
                    strengths: "안정적인 구현 · 테스트 작성 · 도구 호출",
                    costTier: "medium", recommendedDifficulty: "standard", recommendedEffort: "medium"
                ),
            ]),
            TierGroup(grade: "B", title: "B 등급", subtitle: "일상 구현 · 정리 · 빠른 답", models: [
                RankedModel(
                    id: "gemini:gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)", vendor: "gemini", tier: "B",
                    sweBench: "73.5%", liveCodeBench: "81.2%", terminalBench: "58.6%",
                    strengths: "빠른 분석 · 수정 · 일상적인 조사",
                    costTier: "medium", recommendedDifficulty: "standard", recommendedEffort: "medium"
                ),
                RankedModel(
                    id: "claude:claude-sonnet-5-5", name: "Claude Sonnet 5.5", vendor: "claude", tier: "B",
                    sweBench: "76.4%", liveCodeBench: "84.6%", terminalBench: "62.8%",
                    strengths: "빠른 구현 · 리팩터링 · 일반 작업",
                    costTier: "medium", recommendedDifficulty: "standard", recommendedEffort: "medium"
                ),
                RankedModel(
                    id: "codex:gpt-6-luna", name: "GPT-6-Luna", vendor: "codex", tier: "B",
                    sweBench: "72.8%", liveCodeBench: "80.5%", terminalBench: "57.4%",
                    strengths: "가벼운 코드 수정 · 문서 정리 · 빠른 응답",
                    costTier: "low", recommendedDifficulty: "light", recommendedEffort: "low"
                ),
            ]),
            TierGroup(grade: "C", title: "C 등급", subtitle: "요약 · 분류 · 대량 처리", models: [
                RankedModel(
                    id: "gemini:gemini-4-neon-low", name: "Gemini 4 Neon (Low)", vendor: "gemini", tier: "C",
                    sweBench: "65.3%", liveCodeBench: "71.8%", terminalBench: "46.2%",
                    strengths: "분류 · 요약 · 단순 추출",
                    costTier: "low", recommendedDifficulty: "light", recommendedEffort: "low"
                ),
                RankedModel(
                    id: "deepseek:deepseek-flash", name: "DeepSeek Flash", vendor: "deepseek", tier: "C",
                    sweBench: "68.7%", liveCodeBench: "76.4%", terminalBench: "50.1%",
                    strengths: "대량 처리 · 빠른 요약 · 저비용 추출",
                    costTier: "low", recommendedDifficulty: "light", recommendedEffort: "low"
                ),
            ]),
        ]
    )
}

// MARK: - lenient decoding helpers

private func tierOptString<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) -> String? {
    guard c.contains(key), (try? c.decodeNil(forKey: key)) != true else { return nil }
    if let s = try? c.decode(String.self, forKey: key) {
        let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
    }
    if let n = try? c.decode(Double.self, forKey: key) {
        guard n.isFinite else { return nil }
        return Int(exactly: n).map(String.init) ?? String(n)
    }
    return nil
}

private func tierOptDouble<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) -> Double? {
    guard c.contains(key), (try? c.decodeNil(forKey: key)) != true else { return nil }
    if let n = try? c.decode(Double.self, forKey: key), n.isFinite { return n }
    if let s = try? c.decode(String.self, forKey: key) {
        let cleaned = s.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "%", with: "")
        guard let n = Double(cleaned), n.isFinite else { return nil }
        return n
    }
    return nil
}

private func tierStringArray<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) -> [String]? {
    guard c.contains(key), (try? c.decodeNil(forKey: key)) != true else { return nil }
    guard let arr = try? c.decode([JSONValue].self, forKey: key) else { return nil }
    return arr.compactMap { value -> String? in
        guard let s = value.string?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
        return s
    }
}

@propertyWrapper
public struct Many<T: Decodable & Sendable & Hashable>: Decodable, Sendable, Hashable {
    public var wrappedValue: [T]
    public init(wrappedValue: [T] = []) { self.wrappedValue = wrappedValue }
    public init(from decoder: Decoder) throws {
        wrappedValue = ((try? decoder.singleValueContainer().decode([ParityLossy<T>].self)) ?? []).compactMap(\.value)
    }
}

extension KeyedDecodingContainer {
    public func decode<T>(_ type: Many<T>.Type, forKey key: Key) throws -> Many<T> {
        (try? decodeIfPresent(type, forKey: key)) ?? Many()
    }
}

public struct ModelTiersView: Decodable, Sendable {
    public struct Model: Decodable, Sendable, Hashable, Identifiable {
        public var id: String
        public var label: String?
        public var provider: String?
        public var available: Bool?
        public var note: String?
        public var chosen: Bool?
    }
    public struct Tier: Decodable, Sendable, Hashable, Identifiable {
        public var id: String
        public var label: String?
        public var summary: String?
        @Many public var models: [Model]
    }
    public struct Purpose: Decodable, Sendable, Hashable, Identifiable {
        public var id: String
        public var label: String?
        public var detail: String?
        public var tier: String?
        public var chosen: Bool?
        @Lenient public var calls7d: Int?
    }
    public struct Change: Decodable, Sendable, Hashable { public var at: Date?; public var text: String }
    @Many public var tiers: [Tier]
    @Many public var purposes: [Purpose]
    @Many public var changes: [Change]
    @Lenient public var tierChart: ModelTierChart?
}

private struct ParityLossy<T: Decodable>: Decodable {
    let value: T?
    init(from decoder: Decoder) throws {
        value = try? T(from: decoder)
    }
}

private func tierLossyArray<T: Decodable, K: CodingKey>(_ type: T.Type, _ c: KeyedDecodingContainer<K>, _ key: K) -> [T] {
    guard let raw = try? c.decode([ParityLossy<T>].self, forKey: key) else { return [] }
    return raw.compactMap(\.value)
}

private func tierOptObject<T: Decodable, K: CodingKey>(_ type: T.Type, _ c: KeyedDecodingContainer<K>, _ key: K) -> T? {
    guard c.contains(key), (try? c.decodeNil(forKey: key)) != true else { return nil }
    return try? c.decode(T.self, forKey: key)
}

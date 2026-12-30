import Foundation

/// A single structured answer within a multi-ask batch submission.
public struct DevOwnerAskAnswer: Codable, Sendable, Hashable, Identifiable {
    public var askId: String
    public var sessionId: String?
    public var choice: String?
    public var text: String?
    public var required: Bool

    public var id: String { askId }

    public init(
        askId: String,
        sessionId: String? = nil,
        choice: String? = nil,
        text: String? = nil,
        required: Bool = true
    ) {
        self.askId = askId
        self.sessionId = sessionId
        self.choice = choice
        self.text = text
        self.required = required
    }

    public var normalizedAskId: String { askId.nonEmptyTrimmed ?? "" }
    public var normalizedSessionId: String? { sessionId?.nonEmptyTrimmed }
    public var normalizedChoice: String? { choice?.nonEmptyTrimmed }
    public var normalizedText: String? { text?.nonEmptyTrimmed }
    public var resolvedAnswer: String? { Self.combineAnswer(choice: normalizedChoice, text: normalizedText) }
    public var isEmpty: Bool { resolvedAnswer == nil }

    /// Combines an optional option choice and custom free-text note into a single canonical answer string.
    public static func combineAnswer(choice: String?, text: String?) -> String? {
        let c = choice?.nonEmptyTrimmed
        let t = text?.nonEmptyTrimmed
        switch (c, t) {
        case (let c?, let t?):
            return c == t ? c : "\(c): \(t)"
        case (let c?, nil):
            return c
        case (nil, let t?):
            return t
        case (nil, nil):
            return nil
        }
    }

    /// Canonicalized copy with trimmed fields.
    public var normalized: DevOwnerAskAnswer {
        DevOwnerAskAnswer(
            askId: normalizedAskId,
            sessionId: normalizedSessionId,
            choice: normalizedChoice,
            text: normalizedText,
            required: required
        )
    }

    /// Canonical wire fields for `answerAsks` / `answerAsk` server actions.
    /// The shipped server's `normalizeAskAnswer` ignores `text`/`answer` whenever `choice` is non-empty,
    /// so when both a choice and a distinct free-text note are supplied we send the combined string in
    /// `text` and `answer` with `choice: nil`. Choice-only answers continue sending `choice`.
    public var wireFields: (choice: String?, text: String?, answer: String?) {
        let c = normalizedChoice
        let t = normalizedText
        switch (c, t) {
        case (let c?, let t?) where c != t:
            let combined = "\(c): \(t)"
            return (nil, combined, combined)
        case (let c?, _):
            return (c, nil, c)
        case (nil, let t?):
            return (nil, t, t)
        case (nil, nil):
            return (nil, nil, nil)
        }
    }

    /// Wire JSON object for `answerAsks` / `answerAsk` server actions.
    public func wireJSON(defaultSessionId: String? = nil) -> [String: JSONValue] {
        var obj: [String: JSONValue] = ["askId": .string(normalizedAskId)]
        if let sid = normalizedSessionId ?? defaultSessionId?.nonEmptyTrimmed {
            obj["sessionId"] = .string(sid)
        }
        let wire = wireFields
        if let c = wire.choice { obj["choice"] = .string(c) }
        if let t = wire.text { obj["text"] = .string(t) }
        if let ans = wire.answer { obj["answer"] = .string(ans) }
        return obj
    }

    enum CodingKeys: String, CodingKey {
        case askId, id, sessionId, choice, text, answer, required
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        if let aid = try c.decodeIfPresent(String.self, forKey: .askId) {
            askId = aid
        } else {
            askId = try c.decode(String.self, forKey: .id)
        }
        sessionId = try c.decodeIfPresent(String.self, forKey: .sessionId)
        choice = try c.decodeIfPresent(String.self, forKey: .choice)
        let decodedText = try c.decodeIfPresent(String.self, forKey: .text)
        let decodedAnswer = try c.decodeIfPresent(String.self, forKey: .answer)
        if decodedText != nil {
            text = decodedText
        } else if choice?.nonEmptyTrimmed == nil {
            text = decodedAnswer
        } else {
            text = nil
        }
        required = try c.decodeIfPresent(Bool.self, forKey: .required) ?? true
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(normalizedAskId, forKey: .askId)
        if let sid = normalizedSessionId { try c.encode(sid, forKey: .sessionId) }
        if let ch = normalizedChoice { try c.encode(ch, forKey: .choice) }
        if let tx = normalizedText { try c.encode(tx, forKey: .text) }
        if let ans = resolvedAnswer { try c.encode(ans, forKey: .answer) }
        if !required { try c.encode(false, forKey: .required) }
    }
}

/// Validation errors raised when constructing or submitting a multi-ask batch.
public enum DevOwnerAskBatchValidationError: Error, Sendable, Equatable, LocalizedError {
    case emptyBatch
    case invalidAskId
    case duplicateAskIds([String])
    case missingRequiredAnswers([String])
    case freeTextNotAllowed([String])

    public var errorDescription: String? {
        switch self {
        case .emptyBatch:
            "보낼 답변이 비어 있어요."
        case .invalidAskId:
            "유효하지 않은 질문 ID가 포함되어 있어요."
        case .duplicateAskIds(let ids):
            "중복된 질문 답변이 있어요: \(ids.joined(separator: ", "))"
        case .missingRequiredAnswers(let ids):
            "필수 질문 \(ids.count)건에 아직 답변이 비어 있어요."
        case .freeTextNotAllowed(let ids):
            "선택지만 고를 수 있는 질문(\(ids.count)건)에 직접 입력이 포함되었어요."
        }
    }
}

/// Validated, order-preserving payload for a batched `answerAsks` submission.
public struct DevOwnerAskBatchPayload: Codable, Sendable, Equatable {
    public var sessionId: String?
    public var answers: [DevOwnerAskAnswer]

    public init(sessionId: String? = nil, answers: [DevOwnerAskAnswer]) {
        self.sessionId = sessionId
        self.answers = answers
    }

    /// Validates per-question IDs, duplicates, required answers, and optional `DevOwnerAsk` constraints
    /// while preserving the exact original question order.
    public func validate(
        against asks: [DevOwnerAsk]? = nil,
        allowPartial: Bool = false
    ) throws -> DevOwnerAskBatchPayload {
        guard !answers.isEmpty else { throw DevOwnerAskBatchValidationError.emptyBatch }

        var seen = Set<String>()
        var duplicates: [String] = []
        var missingRequired: [String] = []
        var normalizedItems: [DevOwnerAskAnswer] = []
        normalizedItems.reserveCapacity(answers.count)

        for raw in answers {
            let item = raw.normalized
            guard !item.askId.isEmpty else { throw DevOwnerAskBatchValidationError.invalidAskId }
            if !seen.insert(item.askId).inserted {
                if !duplicates.contains(item.askId) { duplicates.append(item.askId) }
                continue
            }
            if item.isEmpty {
                if !allowPartial && item.required {
                    missingRequired.append(item.askId)
                }
                continue
            }
            normalizedItems.append(item)
        }

        if !duplicates.isEmpty {
            throw DevOwnerAskBatchValidationError.duplicateAskIds(duplicates)
        }
        if !missingRequired.isEmpty {
            throw DevOwnerAskBatchValidationError.missingRequiredAnswers(missingRequired)
        }
        guard !normalizedItems.isEmpty else {
            throw DevOwnerAskBatchValidationError.emptyBatch
        }

        if let asks, !asks.isEmpty {
            let byId = Dictionary(asks.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            var disallowed: [String] = []
            for item in normalizedItems {
                guard let ask = byId[item.askId], !ask.allowsFreeText else { continue }
                let options = Set(ask.options ?? [])
                if item.normalizedText != nil {
                    disallowed.append(item.askId)
                } else if !options.isEmpty, let chosen = item.normalizedChoice, !options.contains(chosen) {
                    disallowed.append(item.askId)
                }
            }
            if !disallowed.isEmpty {
                throw DevOwnerAskBatchValidationError.freeTextNotAllowed(disallowed)
            }
        }

        return DevOwnerAskBatchPayload(sessionId: sessionId?.nonEmptyTrimmed, answers: normalizedItems)
    }

    /// Encodes into the server wire payload for `POST views/devstudio/answerAsks`.
    public func wireBody() -> [String: JSONValue] {
        var body: [String: JSONValue] = [
            "answers": .array(answers.map { .object($0.wireJSON(defaultSessionId: sessionId)) })
        ]
        if let sid = sessionId?.nonEmptyTrimmed {
            body["sessionId"] = .string(sid)
        }
        return body
    }
}

/// Interactive draft state for answering multiple pending `DevOwnerAsk` cards in one submission.
public struct DevOwnerAskBatchDraft: Sendable, Equatable {
    public private(set) var orderedAskIds: [String]
    public private(set) var answersById: [String: DevOwnerAskAnswer]
    public var optionalAskIds: Set<String>

    public init(
        asks: [DevOwnerAsk] = [],
        existingDrafts: [String: DevOwnerAskAnswer] = [:],
        optionalAskIds: Set<String> = []
    ) {
        self.optionalAskIds = optionalAskIds
        var ids: [String] = []
        var map: [String: DevOwnerAskAnswer] = [:]
        for ask in asks {
            guard map[ask.id] == nil else { continue }
            ids.append(ask.id)
            if var existing = existingDrafts[ask.id] {
                if existing.sessionId == nil { existing.sessionId = ask.sessionId }
                existing.required = !optionalAskIds.contains(ask.id)
                map[ask.id] = existing
            } else {
                map[ask.id] = DevOwnerAskAnswer(
                    askId: ask.id,
                    sessionId: ask.sessionId,
                    required: !optionalAskIds.contains(ask.id)
                )
            }
        }
        self.orderedAskIds = ids
        self.answersById = map
    }

    /// Synchronizes draft order and entries with the latest list of pending asks while preserving in-progress edits.
    public mutating func sync(with asks: [DevOwnerAsk]) {
        var nextIds: [String] = []
        var nextMap: [String: DevOwnerAskAnswer] = [:]
        for ask in asks {
            guard nextMap[ask.id] == nil else { continue }
            nextIds.append(ask.id)
            if var existing = answersById[ask.id] {
                if existing.sessionId == nil { existing.sessionId = ask.sessionId }
                existing.required = !optionalAskIds.contains(ask.id)
                nextMap[ask.id] = existing
            } else {
                nextMap[ask.id] = DevOwnerAskAnswer(
                    askId: ask.id,
                    sessionId: ask.sessionId,
                    required: !optionalAskIds.contains(ask.id)
                )
            }
        }
        orderedAskIds = nextIds
        answersById = nextMap
    }

    /// Toggles an option chip for `askId` (selecting it, or deselecting if already selected).
    public mutating func toggleChoice(_ choice: String, for askId: String, sessionId: String? = nil) {
        let trimmed = choice.nonEmptyTrimmed
        var entry = ensureEntry(askId, sessionId: sessionId)
        if entry.normalizedChoice == trimmed {
            entry.choice = nil
        } else {
            entry.choice = trimmed
        }
        answersById[askId] = entry
    }

    public mutating func setChoice(_ choice: String?, for askId: String, sessionId: String? = nil) {
        var entry = ensureEntry(askId, sessionId: sessionId)
        entry.choice = choice?.nonEmptyTrimmed
        answersById[askId] = entry
    }

    public mutating func setText(_ text: String?, for askId: String, sessionId: String? = nil) {
        var entry = ensureEntry(askId, sessionId: sessionId)
        entry.text = text
        answersById[askId] = entry
    }

    public mutating func clear(askId: String) {
        guard var entry = answersById[askId] else { return }
        entry.choice = nil
        entry.text = nil
        answersById[askId] = entry
    }

    public func answer(for askId: String) -> DevOwnerAskAnswer? {
        answersById[askId]
    }

    public var orderedAnswers: [DevOwnerAskAnswer] {
        orderedAskIds.compactMap { answersById[$0] }
    }

    public var totalCount: Int { orderedAskIds.count }

    public var answeredCount: Int {
        orderedAnswers.filter { !$0.isEmpty }.count
    }

    public var hasAnyAnswer: Bool { answeredCount > 0 }

    public var missingRequiredAskIds: [String] {
        orderedAnswers.compactMap { ($0.required && $0.isEmpty) ? $0.askId : nil }
    }

    public var canSubmitAll: Bool {
        !orderedAskIds.isEmpty && missingRequiredAskIds.isEmpty && hasAnyAnswer
    }

    /// Builds and validates an order-preserving batch payload from the current draft.
    public func buildPayload(
        asks: [DevOwnerAsk]? = nil,
        defaultSessionId: String? = nil,
        allowPartial: Bool = false
    ) throws -> DevOwnerAskBatchPayload {
        let payload = DevOwnerAskBatchPayload(sessionId: defaultSessionId, answers: orderedAnswers)
        return try payload.validate(against: asks, allowPartial: allowPartial)
    }

    private mutating func ensureEntry(_ askId: String, sessionId: String?) -> DevOwnerAskAnswer {
        if let existing = answersById[askId] { return existing }
        if !orderedAskIds.contains(askId) { orderedAskIds.append(askId) }
        let created = DevOwnerAskAnswer(
            askId: askId,
            sessionId: sessionId,
            required: !optionalAskIds.contains(askId)
        )
        answersById[askId] = created
        return created
    }
}

/// Per-question outcome returned from `DevStore.answerAsks(...)`.
public struct DevOwnerAskBatchItemResult: Sendable, Equatable, Identifiable {
    public var askId: String
    public var sessionId: String?
    public var succeeded: Bool
    public var ask: DevOwnerAsk?
    public var error: String?

    public var id: String { askId }

    public init(
        askId: String,
        sessionId: String? = nil,
        succeeded: Bool,
        ask: DevOwnerAsk? = nil,
        error: String? = nil
    ) {
        self.askId = askId
        self.sessionId = sessionId
        self.succeeded = succeeded
        self.ask = ask
        self.error = error
    }
}

/// Aggregated outcome for a batched multi-ask submission.
public struct DevOwnerAskBatchResult: Sendable, Equatable {
    public var results: [DevOwnerAskBatchItemResult]
    public var usedBatchEndpoint: Bool
    public var validationError: DevOwnerAskBatchValidationError?

    public init(
        results: [DevOwnerAskBatchItemResult],
        usedBatchEndpoint: Bool,
        validationError: DevOwnerAskBatchValidationError? = nil
    ) {
        self.results = results
        self.usedBatchEndpoint = usedBatchEndpoint
        self.validationError = validationError
    }

    public var succeededIds: [String] { results.filter(\.succeeded).map(\.askId) }
    public var failedIds: [String] { results.filter { !$0.succeeded }.map(\.askId) }
    public var allSucceeded: Bool { validationError == nil && !results.isEmpty && results.allSatisfy(\.succeeded) }
    public var partialSuccess: Bool { !succeededIds.isEmpty && !failedIds.isEmpty }
}

extension APIClient {
    /// Submits a validated multi-ask batch to `POST views/devstudio/answerAsks`.
    public func answerAsks(
        _ payload: DevOwnerAskBatchPayload,
        against asks: [DevOwnerAsk]? = nil,
        allowPartial: Bool = false
    ) async throws -> JSONValue {
        let validated = try payload.validate(against: asks, allowPartial: allowPartial)
        return try await action("devstudio", "answerAsks", validated.wireBody())
    }
}

import Foundation
import XCTest
@testable import StudioCore

private final class Wave3BStubProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: (@Sendable (URLRequest) throws -> (HTTPURLResponse, Data))?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        do {
            let (resp, data) = try handler(request)
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }
    override func stopLoading() {}
}

private final class Wave3BRequestRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [(path: String, query: String, body: [String: Any]?)] = []

    func record(_ req: URLRequest) {
        let path = req.url?.path ?? ""
        let query = req.url?.query ?? ""
        let body = Self.decodeBody(req)
        lock.withLock { entries.append((path, query, body)) }
    }

    func snapshot() -> [(path: String, query: String, body: [String: Any]?)] {
        lock.withLock { entries }
    }

    private static func decodeBody(_ req: URLRequest) -> [String: Any]? {
        let data: Data?
        if let direct = req.httpBody {
            data = direct
        } else if let stream = req.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var buf = Data()
            var chunk = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let n = stream.read(&chunk, maxLength: chunk.count)
                if n > 0 { buf.append(chunk, count: n) } else { break }
            }
            data = buf
        } else {
            data = nil
        }
        guard let data, !data.isEmpty else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }
}

private func wave3BJSONResponse(_ url: URL, status: Int = 200, _ body: String) -> (HTTPURLResponse, Data) {
    let resp = HTTPURLResponse(
        url: url,
        statusCode: status,
        httpVersion: "HTTP/1.1",
        headerFields: ["Content-Type": "application/json"]
    )!
    return (resp, Data(body.utf8))
}

/// Mirrors `normalizeAskAnswer` in `packages/core/src/dev-studio/subsessions.ts`:
/// whenever `choice` is non-empty, the server returns `{ answer: choice, choice }` and ignores `text`/`answer`.
private func simulateServerNormalizeAskAnswer(_ body: [String: Any]) -> (answer: String, choice: String?) {
    if let rawChoice = (body["choice"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !rawChoice.isEmpty {
        return (rawChoice, rawChoice)
    }
    let rawText = (body["text"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let rawAnswer = (body["answer"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let resolved = !rawText.isEmpty ? rawText : rawAnswer
    return (resolved, nil)
}

@MainActor
final class Wave3BAppleParityTests: XCTestCase {
    private func makeClient(_ handler: @escaping @Sendable (URLRequest) throws -> (HTTPURLResponse, Data)) -> APIClient {
        Wave3BStubProtocol.handler = handler
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [Wave3BStubProtocol.self]
        let session = URLSession(configuration: cfg)
        return APIClient(
            config: ServerConfig(
                baseURL: URL(string: "http://127.0.0.1:9999")!,
                token: "test-tok",
                deviceId: "dev-test",
                deviceName: "TestMac"
            ),
            session: session
        )
    }

    // MARK: - Multi-Ask Batching: Encoding, Ordering, Validation

    func testBatchPayloadPreservesQuestionOrderAndEncodesWireJSON() throws {
        let raw = DevOwnerAskBatchPayload(
            sessionId: "  node-a/studio:coord  ",
            answers: [
                DevOwnerAskAnswer(askId: "ask-1", choice: "  스테이징  "),
                DevOwnerAskAnswer(askId: "ask-2", sessionId: "node-a/studio:worker-2", text: "  카나리 10%부터  "),
                DevOwnerAskAnswer(askId: "ask-3", choice: "프로덕션", text: "점검 후 배포"),
                DevOwnerAskAnswer(askId: "ask-opt", text: "   ", required: false),
            ]
        )

        let validated = try raw.validate()
        XCTAssertEqual(validated.sessionId, "node-a/studio:coord")
        XCTAssertEqual(validated.answers.map(\.askId), ["ask-1", "ask-2", "ask-3"])
        XCTAssertEqual(validated.answers[0].resolvedAnswer, "스테이징")
        XCTAssertEqual(validated.answers[1].resolvedAnswer, "카나리 10%부터")
        XCTAssertEqual(validated.answers[2].resolvedAnswer, "프로덕션: 점검 후 배포")

        let wire = validated.wireBody()
        XCTAssertEqual(wire["sessionId"]?.string, "node-a/studio:coord")
        let wireAnswers = wire["answers"]?.array ?? []
        XCTAssertEqual(wireAnswers.count, 3)

        XCTAssertEqual(wireAnswers[0]["askId"]?.string, "ask-1")
        XCTAssertEqual(wireAnswers[0]["sessionId"]?.string, "node-a/studio:coord")
        XCTAssertEqual(wireAnswers[0]["choice"]?.string, "스테이징")
        XCTAssertNil(wireAnswers[0]["text"])
        XCTAssertEqual(wireAnswers[0]["answer"]?.string, "스테이징")

        XCTAssertEqual(wireAnswers[1]["askId"]?.string, "ask-2")
        XCTAssertEqual(wireAnswers[1]["sessionId"]?.string, "node-a/studio:worker-2")
        XCTAssertNil(wireAnswers[1]["choice"])
        XCTAssertEqual(wireAnswers[1]["text"]?.string, "카나리 10%부터")
        XCTAssertEqual(wireAnswers[1]["answer"]?.string, "카나리 10%부터")

        XCTAssertEqual(wireAnswers[2]["askId"]?.string, "ask-3")
        XCTAssertNil(wireAnswers[2]["choice"])
        XCTAssertEqual(wireAnswers[2]["text"]?.string, "프로덕션: 점검 후 배포")
        XCTAssertEqual(wireAnswers[2]["answer"]?.string, "프로덕션: 점검 후 배포")

        // Codable round-trip preserves order and optional flag
        let encoded = try AXJSON.encoder.encode(raw)
        let decoded = try AXJSON.decoder.decode(DevOwnerAskBatchPayload.self, from: encoded)
        XCTAssertEqual(decoded.answers.map(\.askId), ["ask-1", "ask-2", "ask-3", "ask-opt"])
        XCTAssertFalse(decoded.answers[3].required)
        XCTAssertTrue(decoded.answers[0].required)
    }

    func testBatchValidationRejectsEmptyMissingRequiredDuplicatesAndDisallowedFreeText() throws {
        // Empty batch
        XCTAssertThrowsError(try DevOwnerAskBatchPayload(answers: []).validate()) { err in
            XCTAssertEqual(err as? DevOwnerAskBatchValidationError, .emptyBatch)
        }

        // Invalid blank askId
        XCTAssertThrowsError(
            try DevOwnerAskBatchPayload(answers: [DevOwnerAskAnswer(askId: "   ", text: "ok")]).validate()
        ) { err in
            XCTAssertEqual(err as? DevOwnerAskBatchValidationError, .invalidAskId)
        }

        // Duplicate ask IDs
        let dupPayload = DevOwnerAskBatchPayload(answers: [
            DevOwnerAskAnswer(askId: "ask-1", choice: "A"),
            DevOwnerAskAnswer(askId: "ask-2", choice: "B"),
            DevOwnerAskAnswer(askId: "ask-1", choice: "C"),
        ])
        XCTAssertThrowsError(try dupPayload.validate()) { err in
            XCTAssertEqual(err as? DevOwnerAskBatchValidationError, .duplicateAskIds(["ask-1"]))
        }

        // Missing required answers preserve exact order
        let missingPayload = DevOwnerAskBatchPayload(answers: [
            DevOwnerAskAnswer(askId: "ask-1", choice: "A"),
            DevOwnerAskAnswer(askId: "ask-2", text: "   "),
            DevOwnerAskAnswer(askId: "ask-3", choice: nil, text: nil),
        ])
        XCTAssertThrowsError(try missingPayload.validate()) { err in
            XCTAssertEqual(err as? DevOwnerAskBatchValidationError, .missingRequiredAnswers(["ask-2", "ask-3"]))
        }

        // allowPartial skips empty required answers and preserves answered order
        let partial = try missingPayload.validate(allowPartial: true)
        XCTAssertEqual(partial.answers.map(\.askId), ["ask-1"])

        // allowPartial still fails when everything is empty
        let allEmpty = DevOwnerAskBatchPayload(answers: [
            DevOwnerAskAnswer(askId: "ask-1", text: ""),
            DevOwnerAskAnswer(askId: "ask-2", text: "  "),
        ])
        XCTAssertThrowsError(try allEmpty.validate(allowPartial: true)) { err in
            XCTAssertEqual(err as? DevOwnerAskBatchValidationError, .emptyBatch)
        }

        // Choice-only ask rejects custom free-text when validated against DevOwnerAsk descriptors
        let asks = [
            DevOwnerAsk(id: "ask-strict", question: "선택만 가능", options: ["예", "아니오"], allowText: false),
            DevOwnerAsk(id: "ask-free", question: "자유 입력 가능", options: ["기본"], allowText: true),
        ]
        let badFreeText = DevOwnerAskBatchPayload(answers: [
            DevOwnerAskAnswer(askId: "ask-strict", text: "직접 입력"),
            DevOwnerAskAnswer(askId: "ask-free", text: "커스텀"),
        ])
        XCTAssertThrowsError(try badFreeText.validate(against: asks)) { err in
            XCTAssertEqual(err as? DevOwnerAskBatchValidationError, .freeTextNotAllowed(["ask-strict"]))
        }

        let validStrict = DevOwnerAskBatchPayload(answers: [
            DevOwnerAskAnswer(askId: "ask-strict", choice: "예"),
            DevOwnerAskAnswer(askId: "ask-free", text: "커스텀"),
        ])
        let validatedStrict = try validStrict.validate(against: asks)
        XCTAssertEqual(validatedStrict.answers.map(\.askId), ["ask-strict", "ask-free"])
    }

    func testBatchDraftInteractiveLifecycleAndSyncPreservesInProgressEdits() throws {
        let ask1 = DevOwnerAsk(id: "q1", question: "첫 번째 질문", options: ["옵션 A", "옵션 B"], sessionId: "s1")
        let ask2 = DevOwnerAsk(id: "q2", question: "두 번째 질문", options: ["X", "Y"], sessionId: "s1")
        let ask3 = DevOwnerAsk(id: "q3", question: "세 번째 질문", options: nil, allowText: true, sessionId: "s2")

        var draft = DevOwnerAskBatchDraft(asks: [ask1, ask2])
        XCTAssertEqual(draft.orderedAskIds, ["q1", "q2"])
        XCTAssertEqual(draft.answeredCount, 0)
        XCTAssertEqual(draft.missingRequiredAskIds, ["q1", "q2"])
        XCTAssertFalse(draft.canSubmitAll)

        draft.toggleChoice("옵션 A", for: "q1")
        XCTAssertEqual(draft.answer(for: "q1")?.choice, "옵션 A")
        XCTAssertEqual(draft.answeredCount, 1)
        XCTAssertEqual(draft.missingRequiredAskIds, ["q2"])

        // Toggling the same choice again deselects it
        draft.toggleChoice("옵션 A", for: "q1")
        XCTAssertNil(draft.answer(for: "q1")?.choice)
        XCTAssertEqual(draft.answeredCount, 0)

        draft.toggleChoice("옵션 B", for: "q1")
        draft.setText("직접 적은 메모", for: "q2")
        XCTAssertTrue(draft.canSubmitAll)

        // Syncing when q3 arrives preserves q1 and q2 edits and keeps order
        draft.sync(with: [ask1, ask2, ask3])
        XCTAssertEqual(draft.orderedAskIds, ["q1", "q2", "q3"])
        XCTAssertEqual(draft.answer(for: "q1")?.choice, "옵션 B")
        XCTAssertEqual(draft.answer(for: "q2")?.text, "직접 적은 메모")
        XCTAssertEqual(draft.missingRequiredAskIds, ["q3"])

        draft.setText("세 번째 답", for: "q3")
        let payload = try draft.buildPayload(asks: [ask1, ask2, ask3], defaultSessionId: "s1")
        XCTAssertEqual(payload.answers.map(\.askId), ["q1", "q2", "q3"])
        XCTAssertEqual(payload.answers.map(\.resolvedAnswer), ["옵션 B", "직접 적은 메모", "세 번째 답"])
    }

    // MARK: - Multi-Ask Batching: DevStore Network, Partial Failure, Fallback, Single-Ask Compat

    func testDevStoreAnswerAsksUsesBatchEndpointAndHandlesPartialSuccess() async throws {
        let rec = Wave3BRequestRecorder()
        let api = makeClient { req in
            rec.record(req)
            let url = req.url!
            if url.path.hasSuffix("/answerAsks") {
                return wave3BJSONResponse(url, """
                {
                  "ok": true,
                  "data": {
                    "results": [
                      {
                        "askId": "ask-1",
                        "ok": true,
                        "sessionId": "node-a/studio:s1",
                        "ask": {
                          "id": "ask-1",
                          "question": "Q1",
                          "state": "answered",
                          "choice": "스테이징",
                          "answer": "스테이징",
                          "sessionId": "node-a/studio:s1"
                        }
                      },
                      {
                        "askId": "ask-2",
                        "ok": false,
                        "error": "이미 만료된 질문이에요."
                      }
                    ]
                  }
                }
                """)
            }
            if url.query?.contains("asks=1") == true {
                return wave3BJSONResponse(url, #"{"ok":true,"data":{"asks":[{"id":"ask-2","question":"Q2","state":"pending","sessionId":"node-a/studio:s1"}]}}"#)
            }
            if url.query?.contains("attention=1") == true {
                return wave3BJSONResponse(url, #"{"ok":true,"data":{"items":[],"snoozed":[],"counts":{"total":0,"urgent":0,"snoozed":0,"byKind":{}}}}"#)
            }
            return wave3BJSONResponse(url, #"{"ok":true,"data":{}}"#)
        }

        let dev = DevStore(client: { api }, cacheURL: nil)
        dev.openAsks = [
            DevOwnerAsk(id: "ask-1", question: "Q1", options: ["스테이징", "프로덕션"], sessionId: "node-a/studio:s1"),
            DevOwnerAsk(id: "ask-2", question: "Q2", options: nil, sessionId: "node-a/studio:s1"),
        ]

        let outcome = await dev.answerAsks([
            DevOwnerAskAnswer(askId: "ask-1", choice: "스테이징"),
            DevOwnerAskAnswer(askId: "ask-2", text: "직접 입력"),
        ], defaultSessionId: "node-a/studio:s1")

        XCTAssertTrue(outcome.usedBatchEndpoint)
        XCTAssertEqual(outcome.succeededIds, ["ask-1"])
        XCTAssertEqual(outcome.failedIds, ["ask-2"])
        XCTAssertTrue(outcome.partialSuccess)
        XCTAssertFalse(outcome.allSucceeded)
        XCTAssertEqual(dev.lastAskError, "이미 만료된 질문이에요.")
        XCTAssertEqual(dev.effectiveOpenAsks.map(\.id), ["ask-2"])

        let batchCall = try XCTUnwrap(rec.snapshot().first(where: { $0.path.hasSuffix("/answerAsks") }))
        let sentAnswers = try XCTUnwrap(batchCall.body?["answers"] as? [[String: Any]])
        XCTAssertEqual(sentAnswers.map { $0["askId"] as? String }, ["ask-1", "ask-2"])
        XCTAssertEqual(sentAnswers[0]["choice"] as? String, "스테이징")
        XCTAssertEqual(sentAnswers[1]["text"] as? String, "직접 입력")
    }

    func testDevStoreAnswerAsksFallsBackToSequentialSingleAskOnLegacyServer() async throws {
        let rec = Wave3BRequestRecorder()
        let api = makeClient { req in
            rec.record(req)
            let url = req.url!
            if url.path.hasSuffix("/answerAsks") {
                return wave3BJSONResponse(url, status: 400, #"{"ok":false,"error":{"code":"unknown_action","message":"Unknown action answerAsks"}}"#)
            }
            if url.path.hasSuffix("/answerAsk") {
                let bodyData = req.httpBody ?? {
                    guard let s = req.httpBodyStream else { return Data() }
                    s.open(); defer { s.close() }
                    var d = Data(); var buf = [UInt8](repeating: 0, count: 1024)
                    while s.hasBytesAvailable { let n = s.read(&buf, maxLength: buf.count); if n > 0 { d.append(buf, count: n) } else { break } }
                    return d
                }()
                let json = (try? JSONSerialization.jsonObject(with: bodyData)) as? [String: Any] ?? [:]
                let aid = json["askId"] as? String ?? "unknown"
                let normalized = simulateServerNormalizeAskAnswer(json)
                let choiceField = normalized.choice.map { #","choice":"\#($0)""# } ?? ""
                return wave3BJSONResponse(url, """
                {"ok":true,"data":{"sessionId":"node-a/studio:s1","ask":{"id":"\(aid)","question":"Q","state":"answered","answer":"\(normalized.answer)"\(choiceField),"sessionId":"node-a/studio:s1"}}}
                """)
            }
            if url.query?.contains("asks=1") == true {
                return wave3BJSONResponse(url, #"{"ok":true,"data":{"asks":[]}}"#)
            }
            if url.query?.contains("attention=1") == true {
                return wave3BJSONResponse(url, #"{"ok":true,"data":{"items":[],"snoozed":[],"counts":{"total":0,"urgent":0,"snoozed":0,"byKind":{}}}}"#)
            }
            return wave3BJSONResponse(url, #"{"ok":true,"data":{}}"#)
        }

        let dev = DevStore(client: { api }, cacheURL: nil)
        dev.openAsks = [
            DevOwnerAsk(id: "ask-first", question: "1번", options: ["A"], sessionId: "node-a/studio:s1"),
            DevOwnerAsk(id: "ask-second", question: "2번", options: nil, sessionId: "node-a/studio:s1"),
            DevOwnerAsk(id: "ask-third", question: "3번", options: ["C"], sessionId: "node-a/studio:s1"),
        ]

        let outcome = await dev.answerAsks([
            DevOwnerAskAnswer(askId: "ask-first", choice: "A"),
            DevOwnerAskAnswer(askId: "ask-second", text: "자유 답변"),
            DevOwnerAskAnswer(askId: "ask-third", choice: "C", text: "메모"),
        ], defaultSessionId: "node-a/studio:s1")

        XCTAssertFalse(outcome.usedBatchEndpoint)
        XCTAssertTrue(outcome.allSucceeded)
        XCTAssertEqual(outcome.succeededIds, ["ask-first", "ask-second", "ask-third"])
        XCTAssertTrue(dev.effectiveOpenAsks.isEmpty)

        let calls = rec.snapshot()
        let singleCalls = calls.filter { $0.path.hasSuffix("/answerAsk") }
        XCTAssertEqual(singleCalls.map { $0.body?["askId"] as? String }, ["ask-first", "ask-second", "ask-third"])
        // Choice-only answer keeps `choice` for chip selection on the server
        XCTAssertEqual(singleCalls[0].body?["choice"] as? String, "A")
        XCTAssertNil(singleCalls[0].body?["text"])
        // Choice + free-text note omits `choice` so `normalizeAskAnswer` preserves the full combined note
        XCTAssertNil(singleCalls[2].body?["choice"])
        XCTAssertEqual(singleCalls[2].body?["text"] as? String, "C: 메모")
        XCTAssertEqual(singleCalls[2].body?["answer"] as? String, "C: 메모")
        XCTAssertEqual(outcome.results[2].ask?.resolvedAnswer, "C: 메모")
        // Refreshes open asks once after the whole fallback batch rather than per item
        XCTAssertEqual(calls.filter { $0.query.contains("asks=1") }.count, 1)
    }

    func testDevStoreAnswerAsksFallsBackOn404NotFoundFromLegacyServer() async throws {
        let rec = Wave3BRequestRecorder()
        let api = makeClient { req in
            rec.record(req)
            let url = req.url!
            if url.path.hasSuffix("/answerAsks") {
                return wave3BJSONResponse(url, status: 404, #"{"error":"unknown_action","message":"지원하지 않는 동작이에요."}"#)
            }
            if url.path.hasSuffix("/answerAsk") {
                return wave3BJSONResponse(url, #"{"ok":true,"data":{"sessionId":"s1","ask":{"id":"ask-404","question":"Q","state":"answered","answer":"예","sessionId":"s1"}}}"#)
            }
            if url.query?.contains("asks=1") == true {
                return wave3BJSONResponse(url, #"{"ok":true,"data":{"asks":[]}}"#)
            }
            return wave3BJSONResponse(url, #"{"ok":true,"data":{"items":[],"snoozed":[],"counts":{"total":0,"urgent":0,"snoozed":0,"byKind":{}}}}"#)
        }

        let dev = DevStore(client: { api }, cacheURL: nil)
        dev.openAsks = [DevOwnerAsk(id: "ask-404", question: "Q", options: ["예"], sessionId: "s1")]
        let outcome = await dev.answerAsks([DevOwnerAskAnswer(askId: "ask-404", choice: "예")], defaultSessionId: "s1")

        XCTAssertFalse(outcome.usedBatchEndpoint)
        XCTAssertTrue(outcome.allSucceeded)
        XCTAssertEqual(outcome.succeededIds, ["ask-404"])
        XCTAssertEqual(rec.snapshot().filter { $0.path.hasSuffix("/answerAsk") }.count, 1)
    }

    func testDevStoreAnswerAsksValidationFailureAvoidsNetworkCalls() async {
        let rec = Wave3BRequestRecorder()
        let api = makeClient { req in
            rec.record(req)
            return wave3BJSONResponse(req.url!, #"{"ok":true,"data":{}}"#)
        }
        let dev = DevStore(client: { api }, cacheURL: nil)

        let outcome = await dev.answerAsks([
            DevOwnerAskAnswer(askId: "ask-1", choice: "예"),
            DevOwnerAskAnswer(askId: "ask-2", text: "   "),
        ])

        XCTAssertFalse(outcome.allSucceeded)
        XCTAssertEqual(outcome.validationError, .missingRequiredAnswers(["ask-2"]))
        XCTAssertNotNil(dev.lastAskError)
        XCTAssertTrue(rec.snapshot().isEmpty)
    }

    func testSingleAskBackwardsCompatibilityRemainsIntact() async throws {
        let rec = Wave3BRequestRecorder()
        let api = makeClient { req in
            rec.record(req)
            let url = req.url!
            if url.path.hasSuffix("/answerAsk") {
                let bodyData = req.httpBody ?? {
                    guard let s = req.httpBodyStream else { return Data() }
                    s.open(); defer { s.close() }
                    var d = Data(); var buf = [UInt8](repeating: 0, count: 1024)
                    while s.hasBytesAvailable { let n = s.read(&buf, maxLength: buf.count); if n > 0 { d.append(buf, count: n) } else { break } }
                    return d
                }()
                let json = (try? JSONSerialization.jsonObject(with: bodyData)) as? [String: Any] ?? [:]
                let aid = json["askId"] as? String ?? "ask-single"
                let normalized = simulateServerNormalizeAskAnswer(json)
                let choiceField = normalized.choice.map { #","choice":"\#($0)""# } ?? ""
                return wave3BJSONResponse(url, """
                {"ok":true,"data":{"sessionId":"s1","ask":{"id":"\(aid)","question":"Q","state":"answered","answer":"\(normalized.answer)"\(choiceField),"sessionId":"s1"}}}
                """)
            }
            if url.query?.contains("asks=1") == true {
                return wave3BJSONResponse(url, #"{"ok":true,"data":{"asks":[]}}"#)
            }
            return wave3BJSONResponse(url, #"{"ok":true,"data":{"items":[],"snoozed":[],"counts":{"total":0,"urgent":0,"snoozed":0,"byKind":{}}}}"#)
        }
        let dev = DevStore(client: { api }, cacheURL: nil)
        let ok = await dev.answerAsk("s1", askId: "ask-single", answer: "확인했어요")
        XCTAssertTrue(ok)
        let singleCall = try XCTUnwrap(rec.snapshot().first(where: { $0.path.hasSuffix("/answerAsk") }))
        XCTAssertEqual(singleCall.body?["askId"] as? String, "ask-single")
        XCTAssertEqual(singleCall.body?["text"] as? String, "확인했어요")
        XCTAssertEqual(singleCall.body?["answer"] as? String, "확인했어요")
        XCTAssertNil(singleCall.body?["choice"])

        // Choice + free-text note omits wire `choice` so real `normalizeAskAnswer` keeps the note
        let okCombined = await dev.answerAsk("s1", askId: "ask-combined", choice: "프로덕션", text: "점검 후 배포")
        XCTAssertTrue(okCombined)
        let combinedCall = try XCTUnwrap(rec.snapshot().last(where: { $0.path.hasSuffix("/answerAsk") }))
        XCTAssertEqual(combinedCall.body?["askId"] as? String, "ask-combined")
        XCTAssertNil(combinedCall.body?["choice"])
        XCTAssertEqual(combinedCall.body?["text"] as? String, "프로덕션: 점검 후 배포")
        XCTAssertEqual(combinedCall.body?["answer"] as? String, "프로덕션: 점검 후 배포")
    }

    func testDevStoreAskDraftsPersistAcrossTwoToOneTransitionAndClearOnSettlement() {
        let dev = DevStore(client: { nil }, cacheURL: nil)
        let ask1 = DevOwnerAsk(id: "ask-1", question: "환경 선택", options: ["스테이징", "프로덕션"], sessionId: "s1")
        let ask2 = DevOwnerAsk(id: "ask-2", question: "배포 방식", options: ["카나리", "전체"], sessionId: "s1")
        dev.openAsks = [ask1, ask2]

        dev.toggleAskDraftChoice("스테이징", for: ask1.id, sessionId: "s1")
        dev.toggleAskDraftChoice("카나리", for: ask2.id, sessionId: "s1")
        dev.setAskDraftText("트래픽 10%부터 시작", for: ask2.id, sessionId: "s1")

        let batchDraft = dev.askBatchDraft(for: [ask1, ask2])
        XCTAssertEqual(batchDraft.answeredCount, 2)
        XCTAssertEqual(batchDraft.answer(for: "ask-2")?.choice, "카나리")
        XCTAssertEqual(batchDraft.answer(for: "ask-2")?.text, "트래픽 10%부터 시작")

        // Another device settles ask-1, dropping pending asks from 2 -> 1
        dev.applyAnsweredAskLocally("s1", askId: "ask-1", answer: "스테이징", choice: "스테이징")

        // ask-1's draft is cleared, while ask-2's choice + typed note remain intact for the single-ask card
        XCTAssertNil(dev.askDraft(for: "ask-1"))
        XCTAssertEqual(dev.askDraft(for: "ask-2")?.choice, "카나리")
        XCTAssertEqual(dev.askDraft(for: "ask-2")?.text, "트래픽 10%부터 시작")

        // Settling ask-2 clears its draft as well
        dev.applyAnsweredAskLocally("s1", askId: "ask-2", answer: "카나리: 트래픽 10%부터 시작")
        XCTAssertNil(dev.askDraft(for: "ask-2"))
    }

    // MARK: - Continuous Markdown Bubble Drag-Select & Copy Normalization

    func testContinuousSelectionCoalescesAdjacentProseBlocksAcrossBoundaries() {
        let markdown = """
        # 요약 리포트

        첫 번째 문단은 **강조**와 `인라인 코드`를 포함합니다.

        - 불릿 항목 1
        - 불릿 항목 2

        1. 순서 항목 하나
        2. 순서 항목 둘

        > 참고 인용구입니다.

        ```swift
        let x = 42
        ```

        코드 블록 뒤의 후속 문단입니다.
        """

        let doc = MarkdownSelectableDocument(markdown: markdown)
        XCTAssertEqual(doc.segments.count, 3)

        guard case .richText(let leadingProse) = doc.segments[0] else {
            return XCTFail("Expected leading prose blocks to coalesce into one richText segment")
        }
        XCTAssertEqual(leadingProse.count, 5) // heading, paragraph, bullet, numbered, quote

        guard case .code(let lang, let code) = doc.segments[1] else {
            return XCTFail("Expected fenced code block as middle segment")
        }
        XCTAssertEqual(lang, "swift")
        XCTAssertEqual(code, "let x = 42")

        guard case .richText(let trailingProse) = doc.segments[2] else {
            return XCTFail("Expected trailing prose segment after code block")
        }
        XCTAssertEqual(trailingProse, [.paragraph("코드 블록 뒤의 후속 문단입니다.")])
    }

    func testSelectableRichTextBuildsContinuousAttributedStringWithExactUTF16Ranges() throws {
        let blocks: [MarkdownTextBlock] = [
            .heading(level: 1, text: "배포 체크리스트 🚀"),
            .paragraph("자세한 내용은 [문서](https://example.com/docs)와 **중요 규칙**, `swift test`를 확인하세요."),
            .bullet(["항목 하나", "항목 둘"]),
            .numbered(["빌드 확인", "테스트 실행"]),
            .quote("모든 검사 통과 후 머지"),
        ]

        let rich = MarkdownSelectionNormalizer.buildSelectableRichText(from: blocks)
        let nsPlain = rich.plainText as NSString

        // One continuous text string spanning all 5 logical blocks (7 blockRange items)
        XCTAssertEqual(rich.blockRanges.count, 7)
        XCTAssertEqual(rich.blockRanges[0].kind, .heading(1))
        XCTAssertEqual(nsPlain.substring(with: rich.blockRanges[0].nsRange), "배포 체크리스트 🚀")

        XCTAssertEqual(rich.blockRanges[1].kind, .paragraph)
        XCTAssertEqual(
            nsPlain.substring(with: rich.blockRanges[1].nsRange),
            "자세한 내용은 문서와 중요 규칙, swift test를 확인하세요."
        )

        XCTAssertEqual(rich.blockRanges[2].kind, .bulletItem)
        XCTAssertEqual(nsPlain.substring(with: rich.blockRanges[2].nsRange), "• 항목 하나")
        XCTAssertEqual(rich.blockRanges[3].kind, .bulletItem)
        XCTAssertEqual(nsPlain.substring(with: rich.blockRanges[3].nsRange), "• 항목 둘")

        XCTAssertEqual(rich.blockRanges[4].kind, .numberedItem(1))
        XCTAssertEqual(nsPlain.substring(with: rich.blockRanges[4].nsRange), "1. 빌드 확인")
        XCTAssertEqual(rich.blockRanges[5].kind, .numberedItem(2))
        XCTAssertEqual(nsPlain.substring(with: rich.blockRanges[5].nsRange), "2. 테스트 실행")

        XCTAssertEqual(rich.blockRanges[6].kind, .quote)
        XCTAssertEqual(nsPlain.substring(with: rich.blockRanges[6].nsRange), "모든 검사 통과 후 머지")

        // Inline attributes (bold, inline code, link) survive inside the continuous AttributedString
        let hasStrong = rich.attributed.runs.contains { $0.inlinePresentationIntent?.contains(.stronglyEmphasized) == true }
        let hasCode = rich.attributed.runs.contains { $0.inlinePresentationIntent?.contains(.code) == true }
        let linkURL = rich.attributed.runs.compactMap(\.link).first
        XCTAssertTrue(hasStrong)
        XCTAssertTrue(hasCode)
        XCTAssertEqual(linkURL?.absoluteString, "https://example.com/docs")
    }

    func testNormalizeSelectedCopyTextCleansSeparatorsNBSPZeroWidthAndPreservesIndentation() {
        let raw = "\u{FEFF}\r\n\r\n\u{1B}[32m첫 줄\u{00A0}텍스트\u{1B}[0m   \u{2028}    들여쓰기 유지\u{200B}  \u{2029}\n\n\n마지막 줄\t \r\n\r\n"
        let normalized = MarkdownSelectionNormalizer.normalizeSelectedCopyText(raw)
        XCTAssertEqual(normalized, "첫 줄 텍스트\n    들여쓰기 유지\n\n마지막 줄")
    }

    func testNormalizeDocumentForCopyFormatsCompleteMarkdownBubbleCleanly() {
        let markdown = """
        \u{1B}[36m## 변경 사항\u{1B}[0m

        - **Multi-Ask** 배치 응답 추가 ([스펙](https://example.com/spec))
        - `SelectableRichTextView` 연속 드래그 복사 지원

        | 항목 | 상태 |
        | --- | --- |
        | 배치 응답 | 완료 |
        | 드래그 복사 | 완료 |

        ```swift
        let ready = true
        ```
        """

        let copyText = MarkdownSelectionNormalizer.normalizeDocumentForCopy(markdown)
        XCTAssertEqual(
            copyText,
            """
            변경 사항

            • Multi-Ask 배치 응답 추가 (스펙)
            • SelectableRichTextView 연속 드래그 복사 지원

            항목\t상태
            배치 응답\t완료
            드래그 복사\t완료

            let ready = true
            """
        )
    }
}

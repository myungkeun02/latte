import Foundation
import XCTest
@testable import StudioCore

final class Wave1AHardeningTests: XCTestCase {
    // MARK: - #47 Redirect Header Protection

    func testAPIRedirectDelegateBlocksCrossOriginCrossTenantAndDowngradeAndStripsExternalDownloadHeaders() {
        let base = URL(string: "https://relay.example.com/r/alice")!
        let apiDel = APIRedirectDelegate(baseURL: base, blockExternal: true)
        let dlDel = APIRedirectDelegate(baseURL: base, blockExternal: false)

        func makeReq(_ url: String) -> URLRequest {
            var r = URLRequest(url: URL(string: url)!)
            r.setValue("Bearer secret-tok", forHTTPHeaderField: "Authorization")
            r.setValue("cf-id", forHTTPHeaderField: "CF-Access-Client-Id")
            r.setValue("cf-sec", forHTTPHeaderField: "CF-Access-Client-Secret")
            return r
        }

        // Same origin + same tenant prefix -> allowed with credentials intact
        let sameTenant = apiDel.evaluateRedirect(originalURL: base, newRequest: makeReq("https://relay.example.com/r/alice/m/v1/app/status"))
        XCTAssertNotNil(sameTenant)
        XCTAssertEqual(sameTenant?.value(forHTTPHeaderField: "Authorization"), "Bearer secret-tok")

        // Cross-tenant (/r/bob) -> blocked on API, stripped on download
        XCTAssertNil(apiDel.evaluateRedirect(originalURL: base, newRequest: makeReq("https://relay.example.com/r/bob/m/v1/app/status")))
        let strippedTenant = dlDel.evaluateRedirect(originalURL: base, newRequest: makeReq("https://relay.example.com/r/bob/file.png"))
        XCTAssertNotNil(strippedTenant)
        XCTAssertNil(strippedTenant?.value(forHTTPHeaderField: "Authorization"))
        XCTAssertNil(strippedTenant?.value(forHTTPHeaderField: "CF-Access-Client-Id"))
        XCTAssertNil(strippedTenant?.value(forHTTPHeaderField: "CF-Access-Client-Secret"))

        // Cross-origin -> blocked on API, stripped on download
        XCTAssertNil(apiDel.evaluateRedirect(originalURL: base, newRequest: makeReq("https://evil.example/steal")))
        let strippedExt = dlDel.evaluateRedirect(originalURL: base, newRequest: makeReq("https://cdn.example/img.png"))
        XCTAssertNotNil(strippedExt)
        XCTAssertNil(strippedExt?.value(forHTTPHeaderField: "Authorization"))
        XCTAssertNil(strippedExt?.value(forHTTPHeaderField: "CF-Access-Client-Id"))

        // HTTPS -> HTTP downgrade -> blocked on both API and download
        XCTAssertNil(apiDel.evaluateRedirect(originalURL: base, newRequest: makeReq("http://relay.example.com/r/alice/m/v1/app/status")))
        XCTAssertNil(dlDel.evaluateRedirect(originalURL: base, newRequest: makeReq("http://relay.example.com/r/alice/file.png")))
    }

    // MARK: - #48 PairLink & Pairing.pair Strict URL Validation

    func testPairLinkStrictURLValidationAndDowngradeRejection() async {
        // Reject non-http(s) schemes and hostless URLs
        XCTAssertNil(PairLink(string: "axstudio://pair?u=httpx://evil.example&n=nonce1"))
        XCTAssertNil(PairLink(string: "axstudio://pair?u=http:///nohost&n=nonce1"))
        XCTAssertNil(PairLink(string: "axstudio://pair?u=javascript:alert(1)&n=nonce1"))
        XCTAssertNil(PairLink(string: "axstudio://pair?u=file:///etc/passwd&n=nonce1"))

        let valid = PairLink(string: "axstudio://pair?u=https://mac.ts.net&n=nonce1&c=123456")
        XCTAssertNotNil(valid)
        XCTAssertEqual(valid?.baseURL.absoluteString, "https://mac.ts.net")

        // Pairing.pair rejects HTTPS -> HTTP downgrade in server reply.baseUrl
        final class DowngradeProtocol: URLProtocol, @unchecked Sendable {
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let resp = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                let body = #"{"token":"tok1","deviceId":"dev1","deviceName":"iPhone","baseUrl":"http://mac.ts.net"}"#
                client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(body.utf8))
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [DowngradeProtocol.self]
        let session = URLSession(configuration: cfg)
        do {
            _ = try await Pairing.pair(valid!, code: "123456", session: session)
            XCTFail("Expected HTTPS -> HTTP downgrade to throw Failure.bad")
        } catch Pairing.Failure.bad {
            // pass
        } catch {
            XCTFail("Expected Failure.bad, got \(error)")
        }
    }

    // MARK: - #49 Server-Scoped Caches & disconnect() Cleanup

    @MainActor
    func testDevStoreScopedCachesWorkspaceScopeAndDisconnectCleanup() {
        let cfgA = ServerConfig(baseURL: URL(string: "https://relay.example.com/r/alice")!, token: "tokA", deviceId: "devA", deviceName: "Mac")
        let cfgB = ServerConfig(baseURL: URL(string: "https://relay.example.com/r/bob")!, token: "tokB", deviceId: "devB", deviceName: "Mac")
        let scopeA = AppStore.cacheScope(cfgA)
        let scopeB = AppStore.cacheScope(cfgB)
        XCTAssertNotEqual(scopeA, scopeB)
        XCTAssertNotEqual(DevStore.cacheURL(for: scopeA), DevStore.cacheURL(for: scopeB))
        XCTAssertNotEqual(DevStore.orgCacheURL(for: scopeA), DevStore.orgCacheURL(for: scopeB))
        XCTAssertNotEqual(DevStore.defaultAnnotationsURL(for: scopeA), DevStore.defaultAnnotationsURL(for: scopeB))

        // Workspace layout store isolates entries by scope
        let suiteName = "ax.test.scoped.layout.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let layoutStore = DevWorkspaceLayoutStore(defaults: defaults)
        layoutStore.setScope(scopeA)
        layoutStore.save(DevSessionWorkspaceState(root: DevWorkspacePreset.quad.makeTree(), previewURL: "localhost:3000"), for: "s1")
        XCTAssertEqual(layoutStore.state(for: "s1").root.leafCount, 4)
        layoutStore.setScope(scopeB)
        XCTAssertFalse(layoutStore.hasSavedState(for: "s1"))
        layoutStore.setScope(scopeA)
        XCTAssertTrue(layoutStore.hasSavedState(for: "s1"))

        // disconnect() clears drafts and diffAnnotations
        let tmpAnnotations = FileManager.default.temporaryDirectory.appendingPathComponent("ann-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: tmpAnnotations) }
        let dev = DevStore(client: { APIClient(config: cfgA) }, cacheURL: nil, annotationsCacheURL: tmpAnnotations)
        dev.setComposerDraftText("secret draft", for: "s1")
        dev.setComposerDraftFiles([DevDraftAttachment(data: Data([1, 2]), name: "a.png", contentType: "image/png")], for: "s1")
        dev.setComposerDraftSelection(DevComposerSelectionDraft(picked: "codex:default"), for: "s1")
        dev.addAnnotation(DiffAnnotation(filePath: "a.swift", side: .new, startLine: 1, endLine: 1, codeExcerpt: "let x = 1", comment: "fix"), to: "s1")
        XCTAssertTrue(FileManager.default.fileExists(atPath: tmpAnnotations.path))

        dev.disconnect(purgeDiskCaches: true)
        XCTAssertTrue(dev.composerDraftText.isEmpty)
        XCTAssertTrue(dev.composerDraftFiles.isEmpty)
        XCTAssertTrue(dev.composerDraftSelection.isEmpty)
        XCTAssertTrue(dev.diffAnnotations.isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: tmpAnnotations.path))
    }

    // MARK: - #50 CredentialStore Atomic 0o600 Write (macOS)

    #if os(macOS)
    func testCredentialStoreMacOSAtomicSaveUses0o600Permissions() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-cred-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let file = dir.appending(path: "server.json")
        let cfg = ServerConfig(baseURL: URL(string: "https://mac.ts.net")!, token: "super-secret", deviceId: "d1", deviceName: "Mac")

        XCTAssertTrue(CredentialStore.save(cfg, to: file))
        let attrs = try FileManager.default.attributesOfItem(atPath: file.path)
        let perms = (attrs[.posixPermissions] as? NSNumber)?.intValue
        XCTAssertEqual(perms, 0o600)

        // Overwrite atomically keeps 0o600 and leaves no temp files behind
        let cfg2 = ServerConfig(baseURL: URL(string: "https://relay.example.com/r/u1")!, token: "rotated-secret", deviceId: "d1", deviceName: "Mac")
        XCTAssertTrue(CredentialStore.save(cfg2, to: file))
        let decoded = try JSONDecoder().decode(ServerConfig.self, from: Data(contentsOf: file))
        XCTAssertEqual(decoded.token, "rotated-secret")
        let children = try FileManager.default.contentsOfDirectory(atPath: dir.path)
        XCTAssertEqual(children, ["server.json"])
    }
    #endif

    // MARK: - #51 Standard WHATWG SSE Parser

    func testSSEStreamMultilineDataCRLFRetryAndEventSizeCap() async throws {
        final class MultilineSSEProtocol: URLProtocol, @unchecked Sendable {
            nonisolated(unsafe) static var payload: Data = Data()
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let resp = HTTPURLResponse(
                    url: request.url!,
                    statusCode: 200,
                    httpVersion: nil,
                    headerFields: ["Content-Type": "text/event-stream"]
                )!
                client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Self.payload)
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [MultilineSSEProtocol.self]
        let session = URLSession(configuration: cfg)
        let req = URLRequest(url: URL(string: "https://ax.local/m/v1/app/stream")!)

        // UTF-8 BOM + comment + retry + multi-line data + CRLF dispatch + second event
        let raw = "\u{FEFF}: keepalive\r\nretry: 2500\r\nevent: turn\r\nid: 42\r\ndata: line1\r\ndata: line2\r\ndata: line3\r\n\r\ndata: single\n\n"
        MultilineSSEProtocol.payload = Data(raw.utf8)

        var received: [SSEMessage] = []
        for try await msg in SSE.stream(req, session: session, announceOpen: true) {
            received.append(msg)
        }
        XCTAssertEqual(received.count, 3)
        XCTAssertEqual(received[0].event, SSE.openEvent)
        XCTAssertEqual(received[1].event, "turn")
        XCTAssertEqual(received[1].id, "42")
        XCTAssertEqual(received[1].data, "line1\nline2\nline3")
        XCTAssertEqual(received[1].retry, 2500)
        XCTAssertEqual(received[2].event, "message")
        XCTAssertEqual(received[2].data, "single")

        // Oversized event exceeds maxEventBytes -> throws 413 sse_event_too_large
        let huge = "data: " + String(repeating: "a", count: 512) + "\n\n"
        MultilineSSEProtocol.payload = Data(huge.utf8)
        do {
            for try await _ in SSE.stream(req, session: session, maxEventBytes: 128) {}
            XCTFail("Expected sse_event_too_large error")
        } catch let APIError.server(status, code, _) {
            XCTAssertEqual(status, 413)
            XCTAssertEqual(code, "sse_event_too_large")
        }
    }

    // MARK: - #54 AppStore Single-Flight backfill() & adopt() Outbox Restore

    @MainActor
    func testAppStoreSingleFlightBackfillAndAdoptOutboxRestore() async throws {
        final class BackfillProtocol: URLProtocol, @unchecked Sendable {
            static let lock = NSLock()
            nonisolated(unsafe) static var eventsHits = 0
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let path = request.url?.path ?? ""
                let body: String
                if path.hasSuffix("/status") {
                    body = #"{"lastSeq":10}"#
                } else if path.hasSuffix("/events") {
                    Self.lock.withLock { Self.eventsHits += 1 }
                    Thread.sleep(forTimeInterval: 0.08)
                    body = #"{"events":[{"type":"message","seq":10,"at":"2026-12-20T00:00:00Z","role":"assistant","text":"hi"}],"lastSeq":10}"#
                } else {
                    body = #"{"ok":true}"#
                }
                let resp = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(body.utf8))
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }

        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-bf-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let serverCfg = ServerConfig(baseURL: URL(string: "https://bf.local")!, token: "tok", deviceId: "bf-dev-\(UUID().uuidString)", deviceName: "Test")
        let scope = AppStore.cacheScope(serverCfg)
        let pendingKey = "ax.studio.pending.\(scope)"
        defer { UserDefaults.standard.removeObject(forKey: pendingKey) }

        // Pre-seed unsent outbox before adopt()
        let savedOutbox = [PendingMessage(id: "cid-restore-1", channel: "", text: "unsent msg", at: .now, failed: false)]
        UserDefaults.standard.set(try JSONEncoder().encode(savedOutbox), forKey: pendingKey)

        let store = AppStore(cache: EventCache(directory: dir), loadCredentials: { nil }, clearCredentials: {})
        store.adopt(serverCfg)
        XCTAssertEqual(store.pending.map(\.id), ["cid-restore-1"], "adopt() must restore persisted outbox items")

        // Inject mock URLSession via client override? Use URLProtocol registration on ephemeral via a helper client check:
        // Verify single-flight backfill using a store whose client uses BackfillProtocol:
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [BackfillProtocol.self]
        let mockClient = APIClient(config: serverCfg, session: URLSession(configuration: cfg))
        store.seedDebugState(client: mockClient)
        BackfillProtocol.lock.withLock { BackfillProtocol.eventsHits = 0 }

        async let b1: () = store.backfill()
        async let b2: () = store.backfill()
        async let b3: () = store.backfill()
        _ = await (b1, b2, b3)
        let hits = BackfillProtocol.lock.withLock { BackfillProtocol.eventsHits }
        XCTAssertEqual(hits, 1, "Concurrent backfill() calls must coalesce into a single in-flight fetch")
    }

    // MARK: - #55 Optimistic Rollbacks, clientId, 410 vs 500, and organize() Serialization

    @MainActor
    func testDevStoreRollbacksClientIdAndPermissionErrorSemantics() async throws {
        final class ActionMockProtocol: URLProtocol, @unchecked Sendable {
            static let lock = NSLock()
            nonisolated(unsafe) static var statusByAction: [String: Int] = [:]
            nonisolated(unsafe) static var lastBodies: [String: [String: Any]] = [:]
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let action = request.url?.lastPathComponent ?? ""
                var data = request.httpBody
                if data == nil, let stream = request.httpBodyStream {
                    stream.open()
                    var buf = [UInt8](repeating: 0, count: 4096)
                    var out = Data()
                    while stream.hasBytesAvailable {
                        let n = stream.read(&buf, maxLength: buf.count)
                        if n > 0 { out.append(buf, count: n) } else { break }
                    }
                    stream.close()
                    data = out
                }
                if let data, let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    Self.lock.withLock { Self.lastBodies[action] = obj }
                }
                let status = Self.lock.withLock { Self.statusByAction[action] ?? 200 }
                let body = status == 200 ? #"{"ok":true,"data":{}}"# : #"{"error":"fail","message":"boom"}"#
                let resp = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(body.utf8))
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [ActionMockProtocol.self]
        let api = APIClient(
            config: ServerConfig(baseURL: URL(string: "https://ax.local")!, token: "tok", deviceId: "d1", deviceName: "Mac"),
            session: URLSession(configuration: cfg)
        )
        let dev = DevStore(client: { api }, cacheURL: nil)
        let json = #"{"id":"s1","host":"h1","source":"studio","title":"t","repoName":"r","repoPath":"/r","model":"claude:opus","participants":["claude:opus"],"status":"idle","updatedAt":"2026-12-10T10:00:00Z","turnCount":1,"lastLine":"ok","waiting":{"kind":"permission","id":"p1","title":"Bash","count":1}}"#
        var s = try AXJSON.decoder.decode(DevSession.self, from: Data(json.utf8))
        let perm = DevPermission(id: "p1", tool: "Bash", title: "echo hi", detail: nil, kind: "execute", state: "pending", forSession: nil, auto: nil, reason: nil)
        var turn = DevTurn(id: "t1", role: "assistant", text: "", status: "running")
        turn.permissions = [perm]
        s.turns = [turn]
        let listPayload = #"{"hosts":[],"models":[],"repos":[],"sessions":[\#(json)]}"#
        dev.apply(try AXJSON.decoder.decode(DevStudioList.self, from: Data(listPayload.utf8)), append: false)
        dev.details["s1"] = s

        // 1) send passes clientId and rolls back both details & list row status on 500
        ActionMockProtocol.lock.withLock { ActionMockProtocol.statusByAction = ["send": 500] }
        let sent = await dev.send("s1", prompt: "hello", targets: ["claude:opus"], mode: "each", images: [])
        XCTAssertFalse(sent)
        let sendBody = ActionMockProtocol.lock.withLock { ActionMockProtocol.lastBodies["send"] }
        XCTAssertNotNil(sendBody?["clientId"] as? String)
        XCTAssertEqual(dev.details["s1"]?.status, "idle")
        XCTAssertEqual(dev.sessions.first?.status, "idle")

        // 2) invite & uninvite roll back on 500
        ActionMockProtocol.lock.withLock { ActionMockProtocol.statusByAction = ["invite": 500, "uninvite": 500] }
        await dev.invite("s1", model: "codex:default")
        XCTAssertFalse(dev.details["s1"]!.participants.contains("codex:default"))
        await dev.uninvite("s1", model: "claude:opus")
        XCTAssertTrue(dev.details["s1"]!.participants.contains("claude:opus"))

        // 3) permission answer: 500 rolls back to pending & keeps waiting; 410 Gone marks expired
        ActionMockProtocol.lock.withLock { ActionMockProtocol.statusByAction = ["permission": 500] }
        await dev.answer("s1", permission: perm, decision: "allow")
        XCTAssertEqual(dev.details["s1"]?.turns?.first?.permissions?.first?.state, "pending")
        XCTAssertEqual(dev.details["s1"]?.waiting?.id, "p1")
        XCTAssertNotNil(dev.error)

        ActionMockProtocol.lock.withLock { ActionMockProtocol.statusByAction = ["permission": 410] }
        await dev.answer("s1", permission: perm, decision: "allow")
        XCTAssertEqual(dev.details["s1"]?.turns?.first?.permissions?.first?.state, "expired")
        XCTAssertNil(dev.error)

        // 4) setProject rolls back on 500
        ActionMockProtocol.lock.withLock { ActionMockProtocol.statusByAction = ["setProject": 500] }
        let moved = await dev.setProject(["s1"], projectId: "proj-x")
        XCTAssertFalse(moved)
        XCTAssertNil(dev.sessions.first?.projectId)
        XCTAssertNil(dev.details["s1"]?.projectId)
    }

    // MARK: - #56 Transport Switch Preserves Caches

    @MainActor
    func testAppStoreAndDevStoreTransportSwitchPreservesCaches() {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-tx-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let tsCfg = ServerConfig(baseURL: URL(string: "https://mac.ts.net")!, token: "shared-tok", deviceId: "dev-same", deviceName: "iPhone")
        let relayCfg = ServerConfig(baseURL: URL(string: "https://relay.example.com/r/u1")!, token: "shared-tok", deviceId: "dev-same", deviceName: "iPhone")

        let appStore = AppStore(cache: EventCache(directory: dir), loadCredentials: { nil }, clearCredentials: {})
        appStore.adopt(tsCfg)
        appStore.ingest(AppEvent(type: "message", seq: 1, at: .now, channel: "", role: "assistant", text: "keep me"), live: false)
        XCTAssertEqual(appStore.timeline("").count, 1)

        // Switching Tailscale -> Relay for same deviceId + token preserves timelines & lastSeq
        appStore.adopt(relayCfg)
        XCTAssertEqual(appStore.timeline("").count, 1)
        XCTAssertEqual(appStore.lastSeq, 1)
        XCTAssertEqual(appStore.config?.baseURL, relayCfg.baseURL)

        // DevStore tracks (baseURL, deviceId, token) and preserves details on URL-only switch
        var activeClient = APIClient(config: tsCfg)
        let dev = DevStore(client: { activeClient }, cacheURL: nil)
        XCTAssertTrue(dev.resetUsageChipsStateIfTokenChanged(tsCfg.token))
        let dummy = try! AXJSON.decoder.decode(DevSession.self, from: Data(#"{"id":"s1","title":"keep"}"#.utf8))
        dev.details["s1"] = dummy

        activeClient = APIClient(config: relayCfg)
        XCTAssertTrue(dev.resetUsageChipsStateIfTokenChanged(relayCfg.token), "URL-only transport switch must return true and reconnect SSE")
        XCTAssertNotNil(dev.details["s1"], "Transport switch for same deviceId+token must preserve details cache")
        dev.disconnect()
    }

    // MARK: - #57 3-Way Parallel Upload, Header Sanitization, & FileCache Session Pooling

    @MainActor
    func testSanitizedFileNameHeaderAndParallelAttachOrderAndFileCachePooling() async throws {
        // X-File-Name sanitization strips path traversal and control chars
        let header = APIClient.sanitizedUploadFileNameHeader("../../evil\r\nname/report 1.pdf")
        XCTAssertFalse(header.contains("/"))
        XCTAssertFalse(header.contains("\r"))
        XCTAssertFalse(header.contains("\n"))
        XCTAssertFalse(header.contains(".."))
        XCTAssertTrue(header.hasSuffix(".pdf"))

        // 3-way parallel upload preserves exact file ordering
        final class UploadStubProtocol: URLProtocol, @unchecked Sendable {
            static let lock = NSLock()
            nonisolated(unsafe) static var inFlight = 0
            nonisolated(unsafe) static var peakInFlight = 0
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                Self.lock.withLock {
                    Self.inFlight += 1
                    if Self.inFlight > Self.peakInFlight { Self.peakInFlight = Self.inFlight }
                }
                let name = request.value(forHTTPHeaderField: "X-File-Name") ?? "f"
                let url = request.url!
                DispatchQueue.global().asyncAfter(deadline: .now() + 0.06) {
                    Self.lock.withLock { Self.inFlight -= 1 }
                    let body = #"{"id":"id-\#(name)","name":"\#(name)","url":"/m/v1/app/dev/attach/id-\#(name)"}"#
                    let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                    self.client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
                    self.client?.urlProtocol(self, didLoad: Data(body.utf8))
                    self.client?.urlProtocolDidFinishLoading(self)
                }
            }
            override func stopLoading() {}
        }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [UploadStubProtocol.self]
        let api = APIClient(
            config: ServerConfig(baseURL: URL(string: "https://ax.local")!, token: "tok", deviceId: "d1", deviceName: "Mac"),
            session: URLSession(configuration: cfg)
        )
        let dev = DevStore(client: { api }, cacheURL: nil)
        let files = (0..<6).map { i in
            DevDraftAttachment(data: Data([UInt8(i)]), name: "f\(i).txt", contentType: "text/plain")
        }
        let uploaded = await dev.attachAllWithResults(files)
        XCTAssertEqual(uploaded?.map(\.file.name), files.map(\.name))
        XCTAssertEqual(uploaded?.map(\.result.id), (0..<6).map { "id-f\($0).txt" })
        let peak = UploadStubProtocol.lock.withLock { UploadStubProtocol.peakInFlight }
        XCTAssertGreaterThanOrEqual(peak, 2, "Expected concurrent uploads up to 3-way")
        XCTAssertLessThanOrEqual(peak, 3, "Concurrency must be capped at 3")

        // FileCache pools URLSessions by (allowsExpensive, allowsConstrained)
        final class PoolFileProtocol: URLProtocol, @unchecked Sendable {
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let body = Data("hello".utf8)
                let resp = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Length": "\(body.count)"])!
                client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: body)
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-pool-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let pCfg = URLSessionConfiguration.ephemeral
        pCfg.protocolClasses = [PoolFileProtocol.self]
        let pClient = APIClient(
            config: ServerConfig(baseURL: URL(string: "https://ax.local")!, token: "tok", deviceId: "d1", deviceName: "Mac"),
            session: URLSession(configuration: pCfg)
        )
        let fc = FileCache(rootURL: dir)
        _ = try await fc.resolve(FileDescriptor(id: "p1", name: "1.txt", source: .remote(ref: "files/1")), client: pClient)
        _ = try await fc.resolve(FileDescriptor(id: "p2", name: "2.txt", source: .remote(ref: "files/2")), client: pClient)
        let count1 = await fc.pooledSessionCount
        XCTAssertEqual(count1, 1)
        _ = try await fc.resolve(FileDescriptor(id: "p3", name: "3.txt", source: .remote(ref: "files/3")), client: pClient, allowsExpensiveNetworkAccess: false)
        let count2 = await fc.pooledSessionCount
        XCTAssertEqual(count2, 2)
    }

    // MARK: - #58 Performance & Polish

    @MainActor
    func testUsageReportEqualityAndTerminalDashCwdAndReconnectSetsActive() async throws {
        // UsageReport.== distinguishes estKrw and burnRate differences
        let r1 = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(#"{"period":"7d","totals":{"calls":10,"totalTokens":1000,"estKrw":100}}"#.utf8)))
        let r2 = UsageReport(try JSONDecoder().decode(JSONValue.self, from: Data(#"{"period":"7d","totals":{"calls":10,"totalTokens":1000,"estKrw":500}}"#.utf8)))
        XCTAssertNotEqual(r1, r2)

        // DevTerminalBridge handles `-`-prefixed cwd safely with `cd --`
        let dashJson = #"{"id":"s1","host":"h1","source":"studio","title":"t","repoName":"r","repoPath":"-weird-dir","model":"claude:opus","status":"idle","updatedAt":"2026-12-10T10:00:00Z","turnCount":0,"lastLine":""}"#
        let dashSession = try AXJSON.decoder.decode(DevSession.self, from: Data(dashJson.utf8))
        XCTAssertEqual(DevTerminalBridge.attachShellCommand(for: dashSession, mode: .shellOnly), "cd -- '-weird-dir'")

        // reconnectOnForeground sets isAppActive = true
        let dev = DevStore(client: { nil }, cacheURL: nil)
        dev.setAppActive(false)
        XCTAssertFalse(dev.isAppActive)
        await dev.reconnectOnForeground()
        XCTAssertTrue(dev.isAppActive)
    }
}

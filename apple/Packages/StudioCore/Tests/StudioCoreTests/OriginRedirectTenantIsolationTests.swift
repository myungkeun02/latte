import Foundation
import Network
import Synchronization
import XCTest
@testable import StudioCore

/// Redirect isolation on a shared Cloud Relay (`https://relay.example/r/<tenant>`): credentials of one paired tenant
/// must never reach a sibling path on the same origin, whichever transport sent the request.
@MainActor
final class OriginRedirectTenantIsolationTests: XCTestCase {
    private let alice = "https://relay.example/r/alice"
    private let bob = "https://relay.example/r/bob/collect"

    override func tearDown() {
        RedirectStubProtocol.reset()
        super.tearDown()
    }

    private func makeClient(_ base: String? = nil) -> APIClient {
        APIClient(
            config: ServerConfig(baseURL: URL(string: base ?? alice)!, token: "alice-token", deviceId: "d1", deviceName: "M",
                                 accessClientId: "cf-id", accessClientSecret: "cf-secret"),
            session: RedirectStubProtocol.session()
        )
    }

    private func request(_ api: APIClient, _ path: String = "start") -> URLRequest {
        var r = api.request(api.url(path))
        r.setValue("cf-jwt", forHTTPHeaderField: "CF-Access-Jwt-Assertion")
        return r
    }

    /// Nothing outside `/r/alice` was contacted at all, so nothing can have leaked.
    private func assertOnlyAliceContacted(_ label: String, file: StaticString = #filePath, line: UInt = #line) {
        let outside = RedirectStubProtocol.requests.filter { !($0.url?.absoluteString.hasPrefix(alice + "/") ?? false)
            || $0.url?.absoluteString.contains("..") == true || $0.url?.absoluteString.contains("%2e") == true }
        XCTAssertEqual(outside.map { "\($0.url?.absoluteString ?? "") auth=\($0.value(forHTTPHeaderField: "Authorization") ?? "-")" }, [],
                       "\(label): redirect left the paired tenant", file: file, line: line)
    }

    func testAPIClientNeverFollowsAuthenticatedRedirectOutOfTenant() async {
        for target in [
            bob,
            "https://relay.example/",
            "https://relay.example/r/alice2/collect",
            "https://relay.example/r/alice/../bob/collect",
            "https://relay.example/r/alice/%2e%2e/bob/collect",
            // Normalizes to `/r/alice/…`, but goes out as written: a relay routing on the raw path hands it to bob.
            "https://relay.example/r/bob/..%2Falice/collect",
            "https://relay.example/r/bob/%2e%2e/alice/collect",
            "https://relay.example/r/alice/a%2Fb/../../bob/collect",
            "https://relay.example//r/alice/collect",
            "https://relay.example/r%2Falice/collect",
        ] {
            RedirectStubProtocol.reset()
            RedirectStubProtocol.route = { $0.url?.lastPathComponent == "start" ? .redirect(302, target) : .ok }
            let api = makeClient()
            _ = try? await api.perform(request(api))
            XCTAssertEqual(RedirectStubProtocol.requests.count, 1, target)
            assertOnlyAliceContacted(target)
        }
    }

    func testAPIClientOwnURLJudgesThePathAsSent() throws {
        let api = makeClient()
        for ref in ["/r/bob/..%2Falice/f", "/r/bob/%2e%2e/alice/f", "/r/bob/../alice/f", "/r/bob/..%5Calice/f",
                    "/r/alice/a%2Fb/../../bob/f", "/r/alice/..%2Fbob/f", "//r/alice/f", "/r%2Falice/f"] {
            let url = "https://relay.example" + ref
            XCTAssertFalse(api.isOwnURL(URL(string: url)!), url)
            XCTAssertNil(try api.downloadRequest(for: url).value(forHTTPHeaderField: "Authorization"), url)
        }
        for ref in ["/r/alice", "/r/alice/", "/r/alice/f", "/r/alice/m/v1/app/files/a%2Fb..c", "/r/%61lice/f", "/r/alice//f"] {
            XCTAssertTrue(api.isOwnURL(URL(string: "https://relay.example" + ref)!), ref)
        }
        // Percent-encoded and trailing-slash base prefixes still match the URLs built from them.
        for base in ["https://relay.example/r/a%7Cb", "https://relay.example/r/alice/", "https://relay.example/r/%ED%95%9C"] {
            let other = makeClient(base)
            XCTAssertTrue(other.isOwnURL(other.url("files/1")), base)
        }
    }

    func testAPIClientMultiHopRedirectStopsAtTenantBoundary() async {
        let target = bob
        RedirectStubProtocol.route = { [alice] req in
            switch req.url?.lastPathComponent {
            case "start": .redirect(302, alice + "/m/v1/app/hop")
            case "hop": .redirect(302, target)
            default: .ok
            }
        }
        let api = makeClient()
        _ = try? await api.perform(request(api))
        XCTAssertEqual(RedirectStubProtocol.requests.compactMap { $0.url?.lastPathComponent }, ["start", "hop"])
        assertOnlyAliceContacted("multi-hop")
    }

    func testAPIClientPOSTRedirectNeverReplaysBodyToSiblingTenant() async {
        let target = bob
        RedirectStubProtocol.route = { $0.url?.lastPathComponent == "messages" ? .redirect(307, target) : .ok }
        let api = makeClient()
        let reply: OKResponse? = try? await api.post("messages", json: ["note": "private"])
        XCTAssertNil(reply)
        assertOnlyAliceContacted("POST 307")
    }

    func testAPIClientKeepsCredentialsInsideTenant() async throws {
        RedirectStubProtocol.route = { [alice] in
            $0.url?.lastPathComponent == "start" ? .redirect(302, alice + "/m/v1/app/end") : .ok
        }
        let api = makeClient()
        let (_, response) = try await api.perform(request(api))
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let final = try XCTUnwrap(RedirectStubProtocol.requests.last)
        XCTAssertEqual(final.url?.absoluteString, alice + "/m/v1/app/end")
        XCTAssertEqual(final.value(forHTTPHeaderField: "Authorization"), "Bearer alice-token")
        XCTAssertEqual(final.value(forHTTPHeaderField: "CF-Access-Client-Id"), "cf-id")
        XCTAssertEqual(final.value(forHTTPHeaderField: "CF-Access-Client-Secret"), "cf-secret")
        XCTAssertEqual(final.value(forHTTPHeaderField: "CF-Access-Jwt-Assertion"), "cf-jwt")
    }

    func testSSEStreamNeverFollowsRedirectOutOfTenant() async {
        // With and without an explicit `baseURL`: the tenant is then inferred from the request path.
        for base in [URL(string: alice), nil] {
            for target in [bob, "https://relay.example/r/bob/..%2Falice/collect"] {
                RedirectStubProtocol.reset()
                RedirectStubProtocol.route = { $0.url?.lastPathComponent == "stream" ? .redirect(302, target) : .ok }
                let api = makeClient()
                do {
                    for try await _ in SSE.stream(request(api, "stream"), session: api.session, baseURL: base, announceOpen: true) {
                        XCTFail("a refused redirect must not open the stream: \(target)")
                    }
                    XCTFail("a refused redirect must fail the stream: \(target)")
                } catch {}
                XCTAssertEqual(RedirectStubProtocol.requests.count, 1, target)
                assertOnlyAliceContacted("SSE \(target)")
            }
        }
    }

    /// The terminal socket carries the same credentials: `task.delegate` must see its handshake redirect.
    func testWebSocketHandshakeRedirectStaysInTenant() async throws {
        let server = try await LoopbackRedirectServer.start()
        defer { server.stop() }
        for (path, expected) in [("leak", ["/r/alice/leak"]), ("stay", ["/r/alice/stay", "/r/alice/m/v1/app/end"])] {
            let seen = server.heads.count
            var r = URLRequest(url: URL(string: "ws://127.0.0.1:\(server.port)/r/alice/\(path)")!)
            r.setValue("Bearer alice-token", forHTTPHeaderField: "Authorization")
            let session = URLSession(configuration: .ephemeral)
            defer { session.invalidateAndCancel() }
            let socket = session.webSocketTask(with: r)
            socket.delegate = APIRedirectDelegate(baseURL: URL(string: "http://127.0.0.1:\(server.port)/r/alice")!)
            socket.resume()
            _ = try? await socket.receive()
            XCTAssertEqual(server.heads.dropFirst(seen).compactMap { $0.split(separator: " ").dropFirst().first.map(String.init) }, expected)
        }
    }

    func testOriginRedirectPairingCodeNeverReachesSiblingTenant() async throws {
        // No Cloudflare Access pair: the request has no credential header, but its body is the pairing code.
        let target = bob
        RedirectStubProtocol.route = { $0.url?.path.contains("/m/p/") == true ? .redirect(307, target) : .ok }
        let link = try XCTUnwrap(PairLink(string: "axstudio://pair?u=https%3A%2F%2Frelay.example%2Fr%2Falice&n=n1&c=123456"))
        _ = try? await Pairing.pair(link, code: "123456", session: RedirectStubProtocol.session())
        XCTAssertEqual(RedirectStubProtocol.requests.count, 1)
        assertOnlyAliceContacted("pairing")
    }

    /// Same checks over a real socket: Foundation's own HTTP stack, not a URLProtocol stub, makes the redirect.
    func testOriginRedirectTenantBoundaryOverLoopbackHTTP() async throws {
        let server = try await LoopbackRedirectServer.start()
        defer { server.stop() }
        let base = "http://127.0.0.1:\(server.port)/r/alice"
        let api = APIClient(config: ServerConfig(baseURL: URL(string: base)!, token: "alice-token", deviceId: "d1", deviceName: "M",
                                                 accessClientId: "cf-id", accessClientSecret: "cf-secret"))
        let (_, blocked) = try await api.perform(api.request(api.url("leak")))
        XCTAssertEqual((blocked as? HTTPURLResponse)?.statusCode, 302, "the refused redirect response itself is returned")
        XCTAssertEqual(server.heads.filter { $0.contains("/r/bob") }, [])

        let (_, followed) = try await api.perform(api.request(api.url("stay")))
        XCTAssertEqual((followed as? HTTPURLResponse)?.statusCode, 200)
        let final = try XCTUnwrap(server.heads.last)
        XCTAssertTrue(final.hasPrefix("GET /r/alice/m/v1/app/end "), final)
        XCTAssertTrue(final.contains("Bearer alice-token"), final)

        // File downloads may follow to the sibling path, but only stripped of every credential.
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-loopback-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let cache = FileCache(rootURL: dir)
        _ = try await cache.resolve(FileDescriptor(id: "leak", name: "leak.bin", source: .remote(ref: "leak")), client: api)
        let stripped = try XCTUnwrap(server.heads.last)
        XCTAssertTrue(stripped.hasPrefix("GET /r/bob/collect "), stripped)
        XCTAssertFalse(stripped.contains("alice-token") || stripped.contains("cf-id") || stripped.contains("cf-secret"), stripped)
    }
}

/// `StreamingFileDownloader` redirect policy: no plaintext downgrade, no non-HTTP(S) scheme, full credential strip.
final class StreamingFileDownloaderRedirectTests: XCTestCase {
    override func tearDown() {
        RedirectStubProtocol.reset()
        super.tearDown()
    }

    private static let credentials = [
        "Authorization": "Bearer tok", "CF-Access-Client-Id": "cf-id",
        "CF-Access-Client-Secret": "cf-secret", "CF-Access-Jwt-Assertion": "cf-jwt",
    ]

    /// Downloads `url` with credentials attached and returns the cached bytes, or nil when the download failed.
    private func download(_ url: String, baseURL: String? = nil) async -> Data? {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-dl-redirect-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        var request = URLRequest(url: URL(string: url)!)
        for (k, v) in Self.credentials { request.setValue(v, forHTTPHeaderField: k) }
        let file = try? await FileCache(rootURL: dir).streamToCache(
            request: request, session: RedirectStubProtocol.session(), baseURL: baseURL.flatMap(URL.init(string:)),
            validate: { try APIClient.mapHTTPResponse($0, data: $1) }, key: "k", fileName: "f.bin"
        )
        return file.flatMap { try? Data(contentsOf: $0) }
    }

    func testDowngradeAndNonHTTPSchemesAreCancelled() async {
        for target in ["http://cdn.example/f", "http://hub.example/f", "HTTP://hub.example/f",
                       "file:///etc/hosts", "ftp://hub.example/f"] {
            for base in [nil, "https://hub.example"] {
                RedirectStubProtocol.reset()
                RedirectStubProtocol.route = { $0.url?.lastPathComponent == "start" ? .redirect(302, target) : .ok }
                let data = await download("https://hub.example/start", baseURL: base)
                XCTAssertNil(data, "\(target) must not be cached (base=\(base ?? "nil"))")
                XCTAssertEqual(RedirectStubProtocol.requests.map { $0.url?.absoluteString }, ["https://hub.example/start"],
                               "\(target) must not be followed (base=\(base ?? "nil"))")
            }
        }
    }

    func testDowngradeAfterUpgradeHopIsCancelled() async {
        RedirectStubProtocol.route = {
            switch $0.url?.lastPathComponent {
            case "start": .redirect(302, "https://hub.example/secure")
            case "secure": .redirect(302, "http://hub.example/plain")
            default: .ok
            }
        }
        let data = await download("http://hub.example/start", baseURL: "http://hub.example")
        XCTAssertNil(data)
        XCTAssertEqual(RedirectStubProtocol.requests.compactMap { $0.url?.lastPathComponent }, ["start", "secure"])
    }

    func testCrossOriginHTTPSRedirectStripsEveryCredentialIncludingJwtAssertion() async throws {
        let targets = [("https://cdn.example/f", nil), ("https://hub.example:8443/f", nil),
                       ("https://cdn.example/f", "https://hub.example/r/alice"),
                       ("https://hub.example/r/bob/f", "https://hub.example/r/alice")]
        for (target, base) in targets {
            RedirectStubProtocol.reset()
            RedirectStubProtocol.route = { $0.url?.lastPathComponent == "start" ? .redirect(302, target) : .ok }
            let data = await download("https://hub.example/r/alice/start", baseURL: base)
            XCTAssertEqual(data, Data("{}".utf8), "public HTTPS redirects stay downloadable: \(target)")
            let final = try XCTUnwrap(RedirectStubProtocol.requests.last)
            XCTAssertEqual(final.url?.absoluteString, target)
            for field in Self.credentials.keys {
                XCTAssertNil(final.value(forHTTPHeaderField: field), "\(field) leaked to \(target)")
            }
        }
    }

    func testDefaultPortSameOriginStaysInBoundaryWithoutBaseURL() async throws {
        for (source, target) in [("https://hub.example/start", "https://hub.example/end"),
                                 ("https://hub.example/start", "https://hub.example:443/end"),
                                 ("https://hub.example:443/start", "https://hub.example/end"),
                                 ("http://hub.example/start", "http://hub.example/end"),
                                 ("http://hub.example/start", "http://hub.example:80/end")] {
            RedirectStubProtocol.reset()
            RedirectStubProtocol.route = { $0.url?.lastPathComponent == "start" ? .redirect(302, target) : .ok }
            let data = await download(source)
            XCTAssertNotNil(data)
            let final = try XCTUnwrap(RedirectStubProtocol.requests.last)
            XCTAssertEqual(final.url?.absoluteString, target)
            for (field, value) in Self.credentials {
                XCTAssertEqual(final.value(forHTTPHeaderField: field), value, "\(field) dropped: \(source) -> \(target)")
            }
        }
    }

    /// `APIClient.data(_:)` shares the policy: public HTTPS redirects are followed without credentials, nothing weaker is.
    func testAPIClientDataRedirectPolicyMatchesFileDownloads() async throws {
        let api = APIClient(config: ServerConfig(baseURL: URL(string: "https://hub.example")!, token: "tok", deviceId: "d", deviceName: "d",
                                                 accessClientId: "cf-id", accessClientSecret: "cf-secret"), session: RedirectStubProtocol.session())
        for target in ["http://cdn.example/f", "file:///etc/hosts", "ftp://hub.example/f"] {
            RedirectStubProtocol.reset()
            RedirectStubProtocol.route = { $0.url?.lastPathComponent == "start" ? .redirect(302, target) : .ok }
            let data = try? await api.data("start")
            XCTAssertNil(data, target)
            XCTAssertEqual(RedirectStubProtocol.requests.count, 1, target)
        }
        let delegate = APIRedirectDelegate(baseURL: URL(string: "https://hub.example")!, blockExternal: false)
        var next = URLRequest(url: URL(string: "https://cdn.example/f")!)
        for (k, v) in Self.credentials { next.setValue(v, forHTTPHeaderField: k) }
        let followed = try XCTUnwrap(delegate.evaluateRedirect(originalURL: URL(string: "https://hub.example/start"), newRequest: next))
        for field in Self.credentials.keys { XCTAssertNil(followed.value(forHTTPHeaderField: field), field) }
    }

    /// A URLSession keeps its delegate alive until it is invalidated: the cache must do that for its pooled sessions.
    func testFileCacheReleasesPooledSessionsWhenDeallocated() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-dl-pool-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        var cache: FileCache? = FileCache(rootURL: dir)
        _ = try await cache?.streamToCache(
            request: URLRequest(url: URL(string: "https://hub.example/f")!), session: RedirectStubProtocol.session(),
            validate: { try APIClient.mapHTTPResponse($0, data: $1) }, key: "k", fileName: "f.bin"
        )
        weak let delegate = await cache?.pooledDelegates.first
        XCTAssertNotNil(delegate)
        cache = nil
        let deadline = Date().addingTimeInterval(3)
        while delegate != nil, Date() < deadline { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertNil(delegate, "the pooled URLSession and its delegate leaked")
    }
}

// MARK: - Stubs

/// Records every request that reaches the network layer and answers with 200 `{}` or a redirect.
private final class RedirectStubProtocol: URLProtocol {
    enum Reply: Sendable {
        case ok
        case redirect(Int, String)
    }

    private struct State {
        var route: (@Sendable (URLRequest) -> Reply)?
        var requests: [URLRequest] = []
    }

    private static let state = Mutex(State())
    private let stopped = Mutex(false)

    static var route: (@Sendable (URLRequest) -> Reply)? {
        get { state.withLock { $0.route } }
        set { state.withLock { $0.route = newValue } }
    }
    static var requests: [URLRequest] { state.withLock { $0.requests } }
    static func reset() { state.withLock { $0 = State() } }

    static func session() -> URLSession {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [RedirectStubProtocol.self]
        return URLSession(configuration: cfg)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let current = request
        let reply = Self.state.withLock { state -> Reply in
            state.requests.append(current)
            return state.route?(current) ?? .ok
        }
        switch reply {
        case .ok:
            let response = HTTPURLResponse(url: current.url!, statusCode: 200, httpVersion: "HTTP/1.1",
                                           headerFields: ["Content-Type": "application/json"])!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data("{}".utf8))
            client?.urlProtocolDidFinishLoading(self)
        case .redirect(let status, let location):
            let response = HTTPURLResponse(url: current.url!, statusCode: status, httpVersion: "HTTP/1.1",
                                           headerFields: ["Location": location])!
            var next = current
            next.url = URL(string: location)
            client?.urlProtocol(self, wasRedirectedTo: next, redirectResponse: response)
            // Foundation leaves a stub pending when the delegate refuses the redirect: end it so the test does not
            // wait for the request timeout. A followed redirect has already stopped this instance.
            nonisolated(unsafe) let stub = self
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.25) {
                guard !stub.stopped.withLock({ $0 }) else { return }
                stub.client?.urlProtocol(stub, didFailWithError: URLError(.badServerResponse))
            }
        }
    }

    override func stopLoading() { stopped.withLock { $0 = true } }
}

/// Minimal loopback HTTP/1.1 server: `…/leak` redirects to `/r/bob/collect`, `…/stay` to a path in the same tenant.
private final class LoopbackRedirectServer: Sendable {
    private let listener: NWListener
    private let received = Mutex<[String]>([])
    var port: UInt16 { listener.port?.rawValue ?? 0 }
    var heads: [String] { received.withLock { $0 } }

    private init() throws {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: params)
    }

    static func start() async throws -> LoopbackRedirectServer {
        let server = try LoopbackRedirectServer()
        server.listener.newConnectionHandler = { [weak server] connection in
            connection.start(queue: .global())
            server?.serve(connection, buffer: Data())
        }
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            let pending = Mutex<CheckedContinuation<Void, Error>?>(cont)
            server.listener.stateUpdateHandler = { state in
                switch state {
                case .ready: pending.withLock { $0?.resume(); $0 = nil }
                case .failed(let error): pending.withLock { $0?.resume(throwing: error); $0 = nil }
                default: break
                }
            }
            server.listener.start(queue: .global())
        }
        return server
    }

    func stop() { listener.cancel() }

    private func serve(_ connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, done, error in
            guard let self, error == nil else { return connection.cancel() }
            let all = buffer + (data ?? Data())
            let head = String(decoding: all, as: UTF8.self)
            guard head.contains("\r\n\r\n") else {
                return done ? connection.cancel() : self.serve(connection, buffer: all)
            }
            self.received.withLock { $0.append(head) }
            let path = head.split(separator: " ").dropFirst().first.map(String.init) ?? ""
            let location = path.hasSuffix("/leak") ? "/r/bob/collect" : path.hasSuffix("/stay") ? "/r/alice/m/v1/app/end" : nil
            let status = location.map { "302 Found\r\nLocation: \($0)" } ?? "200 OK"
            let reply = "HTTP/1.1 \(status)\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}"
            connection.send(content: Data(reply.utf8), completion: .contentProcessed { _ in connection.cancel() })
        }
    }
}

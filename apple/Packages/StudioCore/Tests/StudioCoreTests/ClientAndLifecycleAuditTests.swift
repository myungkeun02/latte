import Foundation
import XCTest
@testable import StudioCore

final class ClientAndLifecycleAuditTests: XCTestCase {
    private final class MockProtocol: URLProtocol {
        private static let lock = NSLock()
        nonisolated(unsafe) private static var _handler: (@Sendable (URLRequest) throws -> (HTTPURLResponse, Data))?

        static func setHandler(_ handler: (@Sendable (URLRequest) throws -> (HTTPURLResponse, Data))?) {
            lock.withLock { _handler = handler }
        }

        private static func currentHandler() -> (@Sendable (URLRequest) throws -> (HTTPURLResponse, Data))? {
            lock.withLock { _handler }
        }

        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

        override func startLoading() {
            guard let h = Self.currentHandler() else {
                client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
                return
            }
            do {
                let (resp, data) = try h(request)
                client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
                if !data.isEmpty {
                    client?.urlProtocol(self, didLoad: data)
                }
                client?.urlProtocolDidFinishLoading(self)
            } catch {
                client?.urlProtocol(self, didFailWithError: error)
            }
        }

        override func stopLoading() {}
    }

    override func tearDown() {
        MockProtocol.setHandler(nil)
        super.tearDown()
    }

    private func makeMockSession() -> URLSession {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [MockProtocol.self]
        return URLSession(configuration: cfg)
    }

    private func makeClient(base: String = "https://ax.local", session: URLSession? = nil) -> APIClient {
        APIClient(
            config: ServerConfig(baseURL: URL(string: base)!, token: "tok", deviceId: "dev1", deviceName: "Test"),
            session: session ?? makeMockSession()
        )
    }

    // MARK: - APIClient.resolve & isOwnURL

    func testResolvePreservesQueryAndFragmentAndRejectsUnsafeRefs() {
        let client = makeClient(base: "https://ax.local")

        // Relative path with query + already-encoded value
        let u1 = client.resolve("files/123?download=1&token=a%2Fb")
        XCTAssertEqual(u1?.absoluteString, "https://ax.local/m/v1/app/files/123?download=1&token=a%2Fb")

        // Leading slash /m/v1/app/ with spaces, Korean, query, and fragment
        let u2 = client.resolve("/m/v1/app/files/보고서 1.pdf?v=2#page=3")
        XCTAssertNotNil(u2)
        XCTAssertEqual(u2?.query, "v=2")
        XCTAssertEqual(u2?.fragment, "page=3")
        XCTAssertTrue(u2?.path.hasSuffix("/m/v1/app/files/보고서 1.pdf") == true)

        // Dev attachment IDs containing colons must still resolve
        let u3 = client.resolve("dev/attach/claude:abc")
        XCTAssertEqual(u3?.absoluteString, "https://ax.local/m/v1/app/dev/attach/claude:abc")

        // Unsafe / empty refs return nil
        XCTAssertNil(client.resolve(""))
        XCTAssertNil(client.resolve("   \n  "))
        XCTAssertNil(client.resolve("file:///etc/passwd"))
        XCTAssertNil(client.resolve("javascript:alert(1)"))
        XCTAssertNil(client.resolve("data:text/html,hi"))
        XCTAssertNil(client.resolve("//evil.example/steal"))
        XCTAssertNil(client.resolve("ftp://ax.local/file.txt"))
    }

    func testIsOwnURLNormalizesDefaultPortsAndEnforcesOriginSafety() {
        let httpsClient = makeClient(base: "https://ax.local")
        XCTAssertTrue(httpsClient.isOwnURL(URL(string: "https://ax.local/m/v1/app/files/1")!))
        XCTAssertTrue(httpsClient.isOwnURL(URL(string: "https://ax.local:443/m/v1/app/files/1")!))
        XCTAssertFalse(httpsClient.isOwnURL(URL(string: "https://ax.local:8443/m/v1/app/files/1")!))
        XCTAssertFalse(httpsClient.isOwnURL(URL(string: "http://ax.local/m/v1/app/files/1")!))
        XCTAssertFalse(httpsClient.isOwnURL(URL(string: "https://other.local/m/v1/app/files/1")!))

        let httpClient = makeClient(base: "http://ax.local:80")
        XCTAssertTrue(httpClient.isOwnURL(URL(string: "http://ax.local/files/1")!))
        XCTAssertTrue(httpClient.isOwnURL(URL(string: "https://ax.local/files/1")!))
        XCTAssertTrue(httpClient.isOwnURL(URL(string: "https://ax.local:443/files/1")!))
        XCTAssertFalse(httpClient.isOwnURL(URL(string: "https://ax.local:8443/files/1")!))
    }

    // MARK: - SSE Error Decoding & URLError Mapping

    func testSSEMapsProxy401HTMLAsProxyServerErrorNotUnauthorized() async {
        let session = makeMockSession()
        MockProtocol.setHandler { req in
            let resp = HTTPURLResponse(
                url: req.url!,
                statusCode: 401,
                httpVersion: nil,
                headerFields: ["Content-Type": "text/html; charset=utf-8"]
            )!
            return (resp, Data("<html><body>Cloudflare Access</body></html>".utf8))
        }

        let req = URLRequest(url: URL(string: "https://ax.local/m/v1/app/stream")!)
        do {
            for try await _ in SSE.stream(req, session: session, announceOpen: true) {}
            XCTFail("Expected proxy 401 error")
        } catch let err as APIError {
            if case .server(let status, let code, _) = err {
                XCTAssertEqual(status, 401)
                XCTAssertEqual(code, "proxy")
            } else {
                XCTFail("Expected .server(401, proxy), got \(err)")
            }
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }

    func testSSEMaps401JSONAsUnauthorizedAndDecodes423RetryAfterAnd410Gone() async {
        let session = makeMockSession()
        let req = URLRequest(url: URL(string: "https://ax.local/m/v1/app/stream")!)

        // 401 JSON -> .unauthorized
        MockProtocol.setHandler { r in
            let resp = HTTPURLResponse(url: r.url!, statusCode: 401, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (resp, Data(#"{"error":"revoked"}"#.utf8))
        }
        do {
            for try await _ in SSE.stream(req, session: session) {}
            XCTFail("Expected .unauthorized")
        } catch let err as APIError {
            XCTAssertEqual(err, .unauthorized)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }

        // 423 JSON -> .locked(retryAfter: 120)
        MockProtocol.setHandler { r in
            let resp = HTTPURLResponse(url: r.url!, statusCode: 423, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (resp, Data(#"{"retryAfterSec":120}"#.utf8))
        }
        do {
            for try await _ in SSE.stream(req, session: session) {}
            XCTFail("Expected .locked(120)")
        } catch let err as APIError {
            XCTAssertEqual(err, .locked(retryAfter: 120))
        } catch {
            XCTFail("Unexpected error: \(error)")
        }

        // 410 -> .gone
        MockProtocol.setHandler { r in
            let resp = HTTPURLResponse(url: r.url!, statusCode: 410, httpVersion: nil, headerFields: nil)!
            return (resp, Data())
        }
        do {
            for try await _ in SSE.stream(req, session: session) {}
            XCTFail("Expected .gone")
        } catch let err as APIError {
            XCTAssertEqual(err, .gone)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }

        // 503 JSON -> .server with code & message
        MockProtocol.setHandler { r in
            let resp = HTTPURLResponse(url: r.url!, statusCode: 503, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (resp, Data(#"{"error":"overloaded","message":"서버가 바빠요"}"#.utf8))
        }
        do {
            for try await _ in SSE.stream(req, session: session) {}
            XCTFail("Expected .server(503)")
        } catch let err as APIError {
            XCTAssertEqual(err, .server(status: 503, code: "overloaded", message: "서버가 바빠요"))
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }

    func testSSEMapsURLErrorOfflineAndCancelled() async {
        let session = makeMockSession()
        let req = URLRequest(url: URL(string: "https://ax.local/m/v1/app/stream")!)

        MockProtocol.setHandler { _ in throw URLError(.notConnectedToInternet) }
        do {
            for try await _ in SSE.stream(req, session: session) {}
            XCTFail("Expected .offline")
        } catch let err as APIError {
            XCTAssertEqual(err, .offline)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }

        MockProtocol.setHandler { _ in throw URLError(.cancelled) }
        do {
            for try await _ in SSE.stream(req, session: session) {}
            XCTFail("Expected CancellationError")
        } catch is CancellationError {
            // pass
        } catch {
            XCTFail("Expected CancellationError, got \(error)")
        }
    }
}

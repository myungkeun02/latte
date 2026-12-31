import XCTest
@testable import StudioCore

final class DevPreviewAndSelectionParityTests: XCTestCase {

    // MARK: - DevListSelectionGuard

    func testSelectionGuardRejectsSyntheticPrefixesAndWhitespace() {
        let rejected = [
            nil,
            "",
            "   ",
            "\n\t  ",
            "single:ask-1",
            "SINGLE:ask-1",
            "  single:ask-2  ",
            "batch:s1",
            "BATCH:multi",
            "attn:perm-1",
            "orch:coord-1",
            "fanout:g-1",
            "trigger:bot-9",
        ]
        for candidate in rejected {
            XCTAssertTrue(DevListSelectionGuard.isSyntheticOrInvalid(candidate), "Expected invalid: \(String(describing: candidate))")
            XCTAssertNil(DevListSelectionGuard.validSessionId(candidate), "Expected nil for: \(String(describing: candidate))")
        }
    }

    func testSelectionGuardAcceptsValidSessionIDsAndTrimsWhitespace() {
        XCTAssertEqual(DevListSelectionGuard.validSessionId("studio:abc-123"), "studio:abc-123")
        XCTAssertEqual(DevListSelectionGuard.validSessionId("  mac-node/studio:worker-2  "), "mac-node/studio:worker-2")
        XCTAssertEqual(DevListSelectionGuard.validSessionId("claude-code:xyz"), "claude-code:xyz")
        XCTAssertFalse(DevListSelectionGuard.isSyntheticOrInvalid("studio:abc-123"))
    }

    func testSanitizeSelectionUpdatePreservesCurrentOnSyntheticCandidate() {
        // Explicit nil clears selection
        XCTAssertNil(DevListSelectionGuard.sanitizeSelectionUpdate(candidate: nil, current: "studio:1"))
        // Valid candidate updates selection
        XCTAssertEqual(
            DevListSelectionGuard.sanitizeSelectionUpdate(candidate: "studio:2", current: "studio:1"),
            "studio:2"
        )
        // Synthetic candidate preserves current valid session
        XCTAssertEqual(
            DevListSelectionGuard.sanitizeSelectionUpdate(candidate: "single:ask-1", current: "studio:1"),
            "studio:1"
        )
        XCTAssertEqual(
            DevListSelectionGuard.sanitizeSelectionUpdate(candidate: "batch:group-1", current: "studio:1"),
            "studio:1"
        )
        XCTAssertEqual(
            DevListSelectionGuard.sanitizeSelectionUpdate(candidate: "attn:1", current: "studio:1"),
            "studio:1"
        )
        XCTAssertEqual(
            DevListSelectionGuard.sanitizeSelectionUpdate(candidate: "orch:1", current: "studio:1"),
            "studio:1"
        )
        XCTAssertEqual(
            DevListSelectionGuard.sanitizeSelectionUpdate(candidate: "fanout:1", current: "studio:1"),
            "studio:1"
        )
        XCTAssertEqual(
            DevListSelectionGuard.sanitizeSelectionUpdate(candidate: "   ", current: "studio:1"),
            "studio:1"
        )
        // Synthetic candidate with synthetic/nil current returns nil
        XCTAssertNil(DevListSelectionGuard.sanitizeSelectionUpdate(candidate: "attn:1", current: nil))
        XCTAssertNil(DevListSelectionGuard.sanitizeSelectionUpdate(candidate: "attn:1", current: "orch:bad"))
    }

    func testResolveSessionIdForOwnerAskFallsBackSafely() {
        let askWithSession = DevOwnerAsk(
            id: "a1",
            question: "진행할까요?",
            sessionId: "mac-node/studio:worker-1",
            parentSessionId: "mac-node/studio:coord-1"
        )
        XCTAssertEqual(DevListSelectionGuard.resolveSessionId(for: askWithSession), "mac-node/studio:worker-1")

        let askWithSyntheticSession = DevOwnerAsk(
            id: "a2",
            question: "진행할까요?",
            sessionId: "single:a2",
            parentSessionId: "mac-node/studio:coord-1"
        )
        XCTAssertEqual(DevListSelectionGuard.resolveSessionId(for: askWithSyntheticSession), "mac-node/studio:coord-1")

        let askWithBlankSession = DevOwnerAsk(
            id: "a3",
            question: "진행할까요?",
            sessionId: "   ",
            parentSessionId: "studio:parent"
        )
        XCTAssertEqual(DevListSelectionGuard.resolveSessionId(for: askWithBlankSession), "studio:parent")

        let askWithFallbackOnly = DevOwnerAsk(
            id: "a4",
            question: "진행할까요?",
            sessionId: "batch:a4",
            parentSessionId: "orch:coord"
        )
        XCTAssertEqual(
            DevListSelectionGuard.resolveSessionId(for: askWithFallbackOnly, fallback: "studio:fallback"),
            "studio:fallback"
        )
        XCTAssertNil(DevListSelectionGuard.resolveSessionId(for: askWithFallbackOnly, fallback: "fanout:nope"))
    }

    @MainActor
    func testDevStoreOpenIgnoresSyntheticSessionIDs() async {
        let cfg = ServerConfig(
            baseURL: URL(string: "https://studio.axdev.com")!,
            token: "tok",
            deviceId: "d1",
            deviceName: "Mac"
        )
        let api = APIClient(config: cfg)
        let store = DevStore(client: { api }, cacheURL: nil)

        for bad in ["", "   ", "single:ask-1", "batch:1", "attn:x", "orch:c1", "fanout:f1", "trigger:t1"] {
            await store.open(bad)
            XCTAssertNil(store.openFailed[bad], "Synthetic ID \(bad) must not trigger open failure state")
        }
    }

    // MARK: - DevPreviewLinkRouter

    func testPreviewLinkRouterRoutesLocalhostIPv4AndIPv6URLs() {
        XCTAssertEqual(
            DevPreviewLinkRouter.route(url: URL(string: "http://localhost:3000/dashboard")!, defaultHost: "mac-node"),
            .proxied(host: "mac-node", port: 3000, path: "/dashboard")
        )
        XCTAssertEqual(
            DevPreviewLinkRouter.route(url: URL(string: "https://localhost:8443/app")!, defaultHost: "server"),
            .proxied(host: "server", port: 8443, path: "/app")
        )
        XCTAssertEqual(
            DevPreviewLinkRouter.route(url: URL(string: "http://localhost/health")!, defaultHost: "server"),
            .proxied(host: "server", port: 80, path: "/health")
        )
        XCTAssertEqual(
            DevPreviewLinkRouter.route(url: URL(string: "https://localhost/health")!, defaultHost: "server"),
            .proxied(host: "server", port: 443, path: "/health")
        )
        XCTAssertEqual(
            DevPreviewLinkRouter.route(url: URL(string: "http://127.0.0.1:5173/settings?tab=1#top")!, defaultHost: "mac-node"),
            .proxied(host: "mac-node", port: 5173, path: "/settings?tab=1#top")
        )
        XCTAssertEqual(
            DevPreviewLinkRouter.route(url: URL(string: "http://127.0.0.1/")!, defaultHost: "server"),
            .proxied(host: "server", port: 80, path: "/")
        )
        XCTAssertEqual(
            DevPreviewLinkRouter.route(url: URL(string: "http://[::1]:8080/api/v1")!, defaultHost: "mac-node"),
            .proxied(host: "mac-node", port: 8080, path: "/api/v1")
        )
        XCTAssertEqual(
            DevPreviewLinkRouter.route(url: URL(string: "https://[::1]/status")!, defaultHost: "server"),
            .proxied(host: "server", port: 443, path: "/status")
        )
    }

    func testPreviewLinkRouterHandlesSchemeSeparatorsInsideQueryAndFragmentSafely() {
        let withQueryAndFragment = URL(string: "http://localhost:3000/auth?next=https://example.com/cb#redir=http://foo.bar/x")!
        XCTAssertEqual(
            DevPreviewLinkRouter.route(url: withQueryAndFragment, defaultHost: "mac-node"),
            .proxied(host: "mac-node", port: 3000, path: "/auth?next=https://example.com/cb#redir=http://foo.bar/x")
        )

        // Bare string without leading scheme whose query & fragment contain `://` must NOT mis-parse `localhost` as a scheme.
        XCTAssertEqual(
            DevPreviewLinkRouter.route(raw: "localhost:3000/auth?next=https://example.com/cb#redir=http://foo.bar/x", defaultHost: "mac-node"),
            .proxied(host: "mac-node", port: 3000, path: "/auth?next=https://example.com/cb#redir=http://foo.bar/x")
        )
        XCTAssertEqual(
            DevPreviewLinkRouter.route(raw: "[::1]:8080/preview?target=https://docs.example.com#section://intro", defaultHost: "server"),
            .proxied(host: "server", port: 8080, path: "/preview?target=https://docs.example.com#section://intro")
        )
        XCTAssertEqual(
            DevPreviewLinkRouter.route(raw: "127.0.0.1:5173/?callback=https://oauth.example.com/done", defaultHost: "server"),
            .proxied(host: "server", port: 5173, path: "/?callback=https://oauth.example.com/done")
        )

        // DevPreviewTarget.parse must also round-trip display labels containing `://` in query/fragment.
        XCTAssertEqual(
            DevPreviewTarget.parse("localhost:3000/auth?next=https://example.com/cb#redir=http://foo.bar/x", defaultHost: "mac-node"),
            .proxied(host: "mac-node", port: 3000, path: "/auth?next=https://example.com/cb#redir=http://foo.bar/x")
        )
        XCTAssertEqual(
            DevPreviewTarget.parse("http://[::1]:8080/api?next=https://example.com", defaultHost: "mac-node"),
            .proxied(host: "mac-node", port: 8080, path: "/api?next=https://example.com")
        )
    }

    func testPreviewTargetParsePreservesDotlessHostnamesWhileRejectingDangerousSchemes() {
        XCTAssertEqual(
            DevPreviewTarget.parse("devmac:3000", defaultHost: "server"),
            .direct(URL(string: "http://devmac:3000")!)
        )
        XCTAssertEqual(
            DevPreviewTarget.parse("mac-mini:8080/app?next=https://example.com", defaultHost: "server"),
            .direct(URL(string: "http://mac-mini:8080/app?next=https://example.com")!)
        )
        XCTAssertEqual(
            DevPreviewTarget.parse("http://devmac:3000", defaultHost: "server"),
            .direct(URL(string: "http://devmac:3000")!)
        )
        // Dotless remote hostnames are NOT proxied as local loopback links
        XCTAssertNil(DevPreviewLinkRouter.route(raw: "devmac:3000", defaultHost: "server"))
        XCTAssertNil(DevPreviewLinkRouter.route(raw: "http://devmac:3000", defaultHost: "server"))
        // Dangerous / non-HTTP(S) schemes remain rejected
        XCTAssertNil(DevPreviewTarget.parse("file:///etc/passwd", defaultHost: "server"))
        XCTAssertNil(DevPreviewTarget.parse("javascript:alert(1)", defaultHost: "server"))
        XCTAssertNil(DevPreviewTarget.parse("data:text/html,hello", defaultHost: "server"))
        XCTAssertNil(DevPreviewTarget.parse("ftp://devmac:21", defaultHost: "server"))
        XCTAssertNil(DevPreviewTarget.parse("tel:12345", defaultHost: "server"))
        XCTAssertNil(DevPreviewTarget.parse("mailto:user@devmac", defaultHost: "server"))
    }

    func testPreviewLinkRouterRouteURLHandlesRelativeDevWebAndBareLocalhostURLs() {
        XCTAssertEqual(
            DevPreviewLinkRouter.route(url: URL(string: "/m/v1/app/dev/web/mac-node/3000/app?tab=1")!, defaultHost: "server"),
            .proxied(host: "mac-node", port: 3000, path: "/app?tab=1")
        )
        XCTAssertEqual(
            DevPreviewLinkRouter.route(url: URL(string: "dev/web/server/5173/home#sec://1")!, defaultHost: "server"),
            .proxied(host: "server", port: 5173, path: "/home#sec://1")
        )
        XCTAssertEqual(
            DevPreviewLinkRouter.route(url: URL(string: "localhost:3000/dashboard?next=https://example.com")!, defaultHost: "mac-node"),
            .proxied(host: "mac-node", port: 3000, path: "/dashboard?next=https://example.com")
        )
        XCTAssertEqual(
            DevPreviewLinkRouter.route(raw: "127.0.0.1:5173/settings", defaultHost: "mac-node"),
            .proxied(host: "mac-node", port: 5173, path: "/settings")
        )
        // Normal workspace paths & dangerous URLs must still return nil
        XCTAssertNil(DevPreviewLinkRouter.route(url: URL(string: "/Users/theo/README.md")!, defaultHost: "server"))
        XCTAssertNil(DevPreviewLinkRouter.route(url: URL(string: "file:///Users/theo/dev/web/server/3000/app")!, defaultHost: "server"))
        XCTAssertNil(DevPreviewLinkRouter.route(url: URL(string: "localhost:alert(1)")!, defaultHost: "server"))
    }

    func testPreviewLinkRouterRoutesDevWebProxyURLsAndBlocksSpoofOrTraversal() {
        let hubBase = URL(string: "https://studio.axdev.com")!
        let hubProxy = URL(string: "https://studio.axdev.com/m/v1/app/dev/web/mac-node/5173/dashboard?next=https://example.com#top")!
        XCTAssertEqual(
            DevPreviewLinkRouter.route(url: hubProxy, defaultHost: "server", hubBaseURL: hubBase),
            .proxied(host: "mac-node", port: 5173, path: "/dashboard?next=https://example.com#top")
        )

        // Paired relay with path prefix
        let relayHub = URL(string: "https://relay.example.com/r/alice")!
        let relayProxy = URL(string: "https://relay.example.com/r/alice/m/v1/app/dev/web/local/3000/index.html")!
        XCTAssertEqual(
            DevPreviewLinkRouter.route(url: relayProxy, defaultHost: "server", hubBaseURL: relayHub),
            .proxied(host: "local", port: 3000, path: "/index.html")
        )

        // Local loopback hub URL routes to proxied host/port instead of wrapping port 47617
        let localHub = URL(string: "http://127.0.0.1:47617")!
        let localHubProxy = URL(string: "http://127.0.0.1:47617/m/v1/app/dev/web/mac-node/5173/settings")!
        XCTAssertEqual(
            DevPreviewLinkRouter.route(url: localHubProxy, defaultHost: "server", hubBaseURL: localHub),
            .proxied(host: "mac-node", port: 5173, path: "/settings")
        )

        // Relative dev/web paths
        XCTAssertEqual(
            DevPreviewLinkRouter.route(raw: "/m/v1/app/dev/web/mac-node/3000/app?next=https://example.com", defaultHost: "server"),
            .proxied(host: "mac-node", port: 3000, path: "/app?next=https://example.com")
        )
        XCTAssertEqual(
            DevPreviewLinkRouter.route(raw: "dev/web/server/5173/home#sec://1", defaultHost: "server"),
            .proxied(host: "server", port: 5173, path: "/home#sec://1")
        )

        // Spoofed external host claiming /m/v1/app/dev/web/ must be ignored when hubBaseURL is known
        let spoof = URL(string: "https://evil.example/m/v1/app/dev/web/mac-node/5173/admin")!
        XCTAssertNil(DevPreviewLinkRouter.route(url: spoof, defaultHost: "server", hubBaseURL: hubBase))

        // Path traversal rejected on both hub proxy and local URLs
        let proxyTraversal = URL(string: "https://studio.axdev.com/m/v1/app/dev/web/mac-node/5173/%2e%2e/%2e%2e/views/usage")!
        XCTAssertNil(DevPreviewLinkRouter.route(url: proxyTraversal, defaultHost: "server", hubBaseURL: hubBase))

        let localTraversal = URL(string: "http://localhost:3000/a/%2e%2e/%2e%2e/etc/passwd")!
        XCTAssertNil(DevPreviewLinkRouter.route(url: localTraversal, defaultHost: "server"))
    }

    func testPreviewLinkRouterIgnoresNonLocalURLsAndRejectsDangerousSchemes() {
        // Non-local external URLs must return nil so they open externally
        let externalURLs = [
            "https://github.com/myungkeun02/latte",
            "https://example.com/?redirect=http://localhost:3000",
            "http://localhost.evil.com:3000/",
            "http://127.0.0.1.evil.com:5173/",
            "http://localhost:22/",
            "http://127.0.0.1:1023/",
        ]
        for raw in externalURLs {
            XCTAssertNil(DevPreviewLinkRouter.route(raw: raw, defaultHost: "server"), "Expected nil for \(raw)")
            if let u = URL(string: raw) {
                XCTAssertNil(DevPreviewLinkRouter.route(url: u, defaultHost: "server"), "Expected nil for URL \(raw)")
            }
        }

        // Dangerous or non-HTTP(S) schemes must be rejected
        let dangerous = [
            "file:///Users/theo/index.html",
            "file://localhost/Users/theo/index.html",
            "javascript:alert(1)",
            "javascript://localhost:3000/%0aalert(1)",
            "data:text/html,<a href='http://localhost:3000'>x</a>",
            "ftp://localhost:3000/file.txt",
            "ws://localhost:3000/socket",
            "wss://127.0.0.1:5173/hmr",
            "mailto:dev@localhost",
            "axstudio://dev/studio:1",
            "http:localhost:3000/missing-slashes",
            "",
            "   ",
        ]
        for raw in dangerous {
            XCTAssertNil(DevPreviewLinkRouter.route(raw: raw, defaultHost: "server"), "Expected rejection for \(raw)")
            if let u = URL(string: raw) {
                XCTAssertNil(DevPreviewLinkRouter.route(url: u, defaultHost: "server"), "Expected rejection for URL \(raw)")
            }
        }
    }

    func testMarkdownInlineAutoLinksBareIPv6AndLocalhostURLsOutsideInlineCode() {
        let md = "IPv6 서버: http://[::1]:8080/app?next=https://example.com. IPv4: http://localhost:3000/dashboard. 코드는 `http://[::1]:9999/code` 참고."
        let attr = MarkdownSelectionNormalizer.parseInlineAttributed(md)
        let links = attr.runs.compactMap(\.link).map(\.absoluteString)
        XCTAssertEqual(
            links,
            [
                "http://[::1]:8080/app?next=https://example.com",
                "http://localhost:3000/dashboard",
            ]
        )
    }
}

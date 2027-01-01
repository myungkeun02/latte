import Foundation
import XCTest
@testable import StudioCore

/// Address bar defaults and in-page `localhost` rewriting of the built-in web preview.
final class DevPreviewNavigationTests: XCTestCase {
    private func direct(_ raw: String) -> String? {
        guard case .direct(let url) = DevPreviewTarget.parse(raw, defaultHost: "mac-node") else { return nil }
        return url.absoluteString
    }

    func testParseDefaultsPublicHostsToHTTPS() {
        for (raw, expected) in [
            "example.com": "https://example.com",
            "Example.COM/a?b=1#c": "https://Example.COM/a?b=1#c",
            "example.com:8443/x": "https://example.com:8443/x",
            "docs.example.com/login?next=http://localhost:3000": "https://docs.example.com/login?next=http://localhost:3000",
            "8.8.8.8": "https://8.8.8.8",
            "172.32.0.1": "https://172.32.0.1",
            "100.128.0.1": "https://100.128.0.1",
            "[2606:4700::1111]": "https://[2606:4700::1111]",
            // Look-alikes of the local suffixes and ranges are public names.
            "10.0.0.5.example.com": "https://10.0.0.5.example.com",
            "evil-ts.net": "https://evil-ts.net",
            "notlocal.localx": "https://notlocal.localx",
        ] {
            XCTAssertEqual(direct(raw), expected, raw)
        }
    }

    func testParseKeepsHTTPForLocalHosts() {
        for raw in ["devmac:3000", "devmac", "studio.local:5173/app", "STUDIO.LOCAL", "mac.tail1234.ts.net:3000", "192.168.1.20:3000",
                    "10.0.0.5:8000", "172.16.0.1:3000", "172.31.255.1", "169.254.1.1", "100.64.0.1:3000", "127.0.0.2:3000",
                    "[fe80::1]:3000", "[fd00::1]:3000", "studio.local.:3000", "localhost:22"] {
            XCTAssertEqual(direct(raw), "http://" + raw, raw)
        }
        for raw in ["localhost:3000", "127.0.0.1:3000", "[::1]:3000"] {
            XCTAssertEqual(DevPreviewTarget.parse(raw, defaultHost: "mac-node"), .proxied(host: "mac-node", port: 3000, path: "/"), raw)
        }
    }

    func testParseRespectsExplicitSchemeAndRejectsNonHTTP() {
        XCTAssertEqual(direct("http://example.com"), "http://example.com")
        XCTAssertEqual(direct("https://devmac:3000"), "https://devmac:3000")
        for raw in ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "about:blank", "ftp://example.com", "https://"] {
            XCTAssertNil(DevPreviewTarget.parse(raw, defaultHost: "mac-node"), raw)
        }
    }

    /// The address bar text is saved and parsed again on restore: it must come back to the same URL.
    func testAddressLabelRoundTripsThroughParse() {
        for (url, label) in ["http://devmac:3000/a": "devmac:3000/a", "http://example.com/a": "http://example.com/a",
                             "https://example.com/a": "https://example.com/a", "http://192.168.0.2:80/": "192.168.0.2:80/"] {
            XCTAssertEqual(DevPreviewTarget.addressLabel(for: url), label)
            XCTAssertEqual(direct(label), url)
        }
        XCTAssertEqual(DevPreviewTarget.addressLabel(for: "http://localhost:3000/a"), "localhost:3000/a")
    }

    private let hub = URL(string: "https://relay.example/r/alice")!

    private func rewrite(_ raw: String, host: String? = "mac-node", hub: URL? = nil) -> String? {
        DevBrowserNavigationPolicy.rewrittenLoopbackProxyURL(for: URL(string: raw), proxyHost: host, hubBaseURL: hub ?? self.hub) {
            URL(string: "https://relay.example/r/alice/m/v1/app/dev/web/\($0)/\($1)\($2)")
        }?.absoluteString
    }

    func testInPageLoopbackNavigationIsRewrittenThroughActiveProxy() {
        let base = "https://relay.example/r/alice/m/v1/app/dev/web/mac-node"
        XCTAssertEqual(rewrite("http://localhost:3000/cb?code=a%20b&next=http://x.y/z#top"), base + "/3000/cb?code=a%20b&next=http://x.y/z#top")
        XCTAssertEqual(rewrite("http://127.0.0.1:5173"), base + "/5173/")
        XCTAssertEqual(rewrite("http://[::1]:8080/a/"), base + "/8080/a/")
        XCTAssertEqual(rewrite("https://LOCALHOST:3000/a"), base + "/3000/a")
        XCTAssertEqual(rewrite("http://localhost/a"), base + "/80/a")
    }

    func testInPageRewriteLeavesEverythingElseAlone() {
        for raw in ["https://example.com/?next=http://localhost:3000", "http://localhost.example.com:3000/", "http://devmac:3000/",
                    "http://localhost:22/", "http://user:pw@localhost:3000/", "http://localhost:3000/%2e%2e/%2e%2e/views",
                    "http://localhost:3000//evil.example/x", "ws://localhost:3000/", "file:///etc/passwd", "javascript:alert(1)", "about:blank"] {
            XCTAssertNil(rewrite(raw), raw)
        }
        // No proxied preview on screen, or a target that is the hub itself (a local daemon): never touched.
        XCTAssertNil(rewrite("http://localhost:3000/", host: nil))
        XCTAssertNil(rewrite("http://localhost:3000/", host: " "))
        let localHub = URL(string: "http://127.0.0.1:47617")!
        XCTAssertNil(rewrite("http://127.0.0.1:47617/m/v1/app/dev/web/mac-node/3000/", hub: localHub))
        XCTAssertNil(rewrite("http://127.0.0.1:47617/m/v1/app/views/usage", hub: localHub))
        XCTAssertNotNil(rewrite("http://127.0.0.1:3000/", hub: localHub))
    }
}

import Foundation

public struct DevDesignElement: Codable, Hashable, Sendable {
    public struct Rect: Codable, Hashable, Sendable {
        public var x: Double; public var y: Double; public var width: Double; public var height: Double
        public init(x: Double, y: Double, width: Double, height: Double) { self.x = x; self.y = y; self.width = width; self.height = height }
    }
    public var tagName: String; public var selector: String; public var readablePath: String; public var outerHTML: String
    public var textSnippet: String?; public var computedStyles: [String: String]; public var reactComponents: String?
    public var sourceFile: String?; public var rectViewport: Rect; public var viewportWidth: Double
    public var viewportHeight: Double; public var pageURL: String; public var pageTitle: String

    public init(tagName: String, selector: String, readablePath: String, outerHTML: String, textSnippet: String? = nil,
                computedStyles: [String: String] = [:], reactComponents: String? = nil, sourceFile: String? = nil,
                rectViewport: Rect, viewportWidth: Double, viewportHeight: Double, pageURL: String, pageTitle: String = "") {
        self.tagName = tagName; self.selector = selector; self.readablePath = readablePath; self.outerHTML = outerHTML
        self.textSnippet = textSnippet; self.computedStyles = computedStyles; self.reactComponents = reactComponents
        self.sourceFile = sourceFile; self.rectViewport = rectViewport; self.viewportWidth = viewportWidth
        self.viewportHeight = viewportHeight; self.pageURL = pageURL; self.pageTitle = pageTitle
    }

    public var shortLabel: String {
        let head = selector.split(separator: ">").last.map { $0.trimmingCharacters(in: .whitespaces) } ?? tagName
        return "\(head) · \(Int(rectViewport.width.rounded()))×\(Int(rectViewport.height.rounded()))"
    }
}

public enum DevPreviewTarget: Equatable, Sendable {
    case proxied(host: String, port: Int, path: String)
    case direct(URL)

    public static func isAllowedProxyPort(_ port: Int) -> Bool { port == 80 || port == 443 || (1024...65535).contains(port) }

    public var displayLabel: String {
        switch self {
        case .proxied(_, let port, let path): "localhost:\(port)\(path.isEmpty ? "/" : (path.hasPrefix("/") ? path : "/" + path))"
        case .direct(let url): url.absoluteString
        }
    }

    public static func parseProxiedHubURL(_ url: URL, hubBaseURL: URL? = nil) -> DevPreviewTarget? {
        if let hub = hubBaseURL, !DevBrowserNavigationPolicy.sameOrigin(url, hub) { return nil }
        guard let comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let stripped = DevBrowserNavigationPolicy.strippingPairedHubPrefix(from: comps.percentEncodedPath, hubBaseURL: hubBaseURL),
              let m = stripped.firstMatch(of: /^\/m\/v1\/app\/dev\/web\/([A-Za-z0-9][A-Za-z0-9_-]{0,30})\/(\d{2,5})(\/.*)?$/),
              let port = Int(m.2), Self.isAllowedProxyPort(port) else { return nil }
        var rest = m.3.map(String.init) ?? "/"
        if rest.isEmpty { rest = "/" }
        if let q = comps.percentEncodedQuery, !q.isEmpty { rest += "?" + q }
        if let f = comps.percentEncodedFragment, !f.isEmpty { rest += "#" + f }
        return .proxied(host: String(m.1), port: port, path: rest)
    }

    /// Whether an address typed without a scheme means `http://`: loopback, `.local`, `.ts.net`, private/link-local/CGNAT
    /// IP literals and dotless LAN names (`devmac:3000`). Anything else is a public name, where App Transport Security
    /// refuses plain HTTP (-1022).
    private static func prefersHTTPDefault(for host: String) -> Bool {
        let host = host.hasSuffix(".") ? String(host.dropLast()) : host
        if host.contains(":") {
            guard host != "::1" else { return true }
            guard let first = host.split(separator: ":", omittingEmptySubsequences: false).first.flatMap({ UInt16($0, radix: 16) }) else { return false }
            return first & 0xFE00 == 0xFC00 || first & 0xFFC0 == 0xFE80
        }
        if !host.contains(".") { return true }
        if [".local", ".localhost", ".ts.net"].contains(where: host.hasSuffix) { return true }
        let octets = host.split(separator: ".", omittingEmptySubsequences: false).map { UInt8($0) }
        guard octets.count == 4, !octets.contains(nil), let a = octets[0], let b = octets[1] else { return false }
        switch (a, b) {
        case (127, _), (10, _), (172, 16...31), (192, 168), (169, 254), (100, 64...127): return true
        default: return false
        }
    }

    /// Address bar text for a page URL. Hides `http://` only where `parse` puts it back, so a saved address reopens the same URL.
    public static func addressLabel(for url: String) -> String {
        guard url.hasPrefix("http://"), let host = DevPreviewLinkRouter.normalizedHost(URL(string: url)?.host),
              prefersHTTPDefault(for: host) else { return url }
        return String(url.dropFirst(7))
    }

    /// Parses an address typed without or with a scheme: `3000`, `:5173/settings`, `localhost:3000/app`, `devmac:3000`, `example.com`.
    public static func parse(_ raw: String, defaultHost: String) -> DevPreviewTarget? {
        guard let trimmed = raw.nonEmptyTrimmed else { return nil }
        let bare = trimmed.hasPrefix(":") ? String(trimmed.dropFirst()) : trimmed
        if let m = bare.firstMatch(of: /^(\d{2,5})(\/.*)?$/), let port = Int(m.1), Self.isAllowedProxyPort(port) {
            return .proxied(host: defaultHost, port: port, path: m.2.map(String.init) ?? "/")
        }
        let detectedScheme = DevPreviewLinkRouter.leadingScheme(of: trimmed)
        if let detectedScheme, !(detectedScheme.hasAuthoritySlashes && (detectedScheme.scheme == "http" || detectedScheme.scheme == "https")) {
            return nil
        }
        let hasLeadingScheme = detectedScheme != nil
        guard let url = URL(string: hasLeadingScheme ? trimmed : "http://" + trimmed),
              let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = DevPreviewLinkRouter.normalizedHost(url.host) else { return nil }
        if ["localhost", "127.0.0.1", "::1"].contains(host),
           let port = url.port ?? (hasLeadingScheme ? DevBrowserNavigationPolicy.effectivePort(for: url) : nil),
           Self.isAllowedProxyPort(port) {
            let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
            var path = comps?.percentEncodedPath ?? ""
            if path.isEmpty { path = "/" }
            if let q = comps?.percentEncodedQuery, !q.isEmpty { path += "?" + q }
            if let f = comps?.percentEncodedFragment, !f.isEmpty { path += "#" + f }
            return .proxied(host: defaultHost, port: port, path: path)
        }
        if !hasLeadingScheme && !prefersHTTPDefault(for: host) { return URL(string: "https://" + trimmed).map { .direct($0) } }
        return .direct(url)
    }
}

public enum DevDesignModeFormatter {
    private static let sensitiveQueryKeys: Set<String> = [
        "token", "access_token", "refresh_token", "api_key", "apikey", "key", "secret", "auth", "password", "passwd", "jwt", "session", "code",
    ]
    private static let trivialStyleValues: Set<String> = [
        "", "none", "normal", "auto", "0px", "rgba(0, 0, 0, 0)", "transparent", "static", "visible", "1",
    ]

    public static func normalizePageURL(_ raw: String, proxyHost: String? = nil, proxyPort: Int? = nil, hubBaseURL: URL? = nil) -> String {
        guard var comps = URLComponents(string: raw) else { return raw }
        if let items = comps.queryItems, !items.isEmpty {
            let filtered = items.filter { !sensitiveQueryKeys.contains($0.name.lowercased()) }
            comps.queryItems = filtered.isEmpty ? nil : filtered
        }
        let originOK = hubBaseURL.map { hub in comps.url.map { DevBrowserNavigationPolicy.sameOrigin($0, hub) } ?? false } ?? true
        if originOK,
           let stripped = DevBrowserNavigationPolicy.strippingPairedHubPrefix(from: comps.percentEncodedPath, hubBaseURL: hubBaseURL),
           let m = stripped.firstMatch(of: /^\/m\/v1\/app\/dev\/web\/([A-Za-z0-9_-]+)\/(\d{2,5})(\/.*)?$/),
           let port = Int(m.2), DevPreviewTarget.isAllowedProxyPort(port) {
            let rest = m.3.map(String.init) ?? "/"
            var local = URLComponents()
            local.scheme = "http"; local.host = "localhost"; local.port = port
            local.percentEncodedPath = rest.isEmpty ? "/" : rest
            local.queryItems = comps.queryItems; local.fragment = comps.fragment
            return local.string ?? "http://localhost:\(port)\(rest)"
        }
        return comps.string ?? raw
    }

    public static func redactSecrets(in text: String) -> String {
        let patterns: [(String, String)] = [
            (#"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}"#, "[redacted-jwt]"),
            (#"(?i)bearer\s+[A-Za-z0-9._~+/=-]{16,}"#, "Bearer [redacted]"),
            (#"\b(?:(?:sk|pk)[-_]|(?:ghp|gho|ghu|ghs)_|(?:xoxb|xoxp)-|AIza)[-_A-Za-z0-9]{16,}\b"#, "[redacted-key]"),
        ]
        return patterns.reduce(text) { $0.replacingOccurrences(of: $1.0, with: $1.1, options: .regularExpression) }
    }

    public static func cropRect(for rect: DevDesignElement.Rect, viewportWidth: Double, viewportHeight: Double, padding: Double = 16, minSize: Double = 44) -> DevDesignElement.Rect {
        let vw = max(1, viewportWidth), vh = max(1, viewportHeight)
        let w = min(vw, max(minSize, rect.width + padding * 2)), h = min(vh, max(minSize, rect.height + padding * 2))
        let x = min(max(0, rect.x + rect.width / 2 - w / 2), max(0, vw - w))
        let y = min(max(0, rect.y + rect.height / 2 - h / 2), max(0, vh - h))
        return .init(x: x.rounded(.down), y: y.rounded(.down), width: max(1, w.rounded(.up)), height: max(1, h.rounded(.up)))
    }

    public static func codeFence(for content: String) -> String {
        var maxRun = 0, run = 0
        for ch in content { if ch == "`" { run += 1; maxRun = max(maxRun, run) } else { run = 0 } }
        return String(repeating: "`", count: max(3, maxRun + 1))
    }

    private static func safeInline(_ raw: String) -> String {
        redactSecrets(in: raw).replacingOccurrences(of: "`", with: "'").replacingOccurrences(of: "\r", with: " ").replacingOccurrences(of: "\n", with: " ")
    }

    public static func formatPrompt(element: DevDesignElement, note: String? = nil, proxyHost: String? = nil,
                                    proxyPort: Int? = nil, hasScreenshot: Bool = false, hubBaseURL: URL? = nil) -> String {
        var lines: [String] = []
        if let n = note?.nonEmptyTrimmed { lines.append(contentsOf: [n, ""]) }
        lines.append("[Design Mode 선택 요소]")
        let url = redactSecrets(in: normalizePageURL(element.pageURL, proxyHost: proxyHost, proxyPort: proxyPort, hubBaseURL: hubBaseURL))
        let safeTitle = safeInline(element.pageTitle)
        if !url.isEmpty { lines.append("- 페이지: \(url)\(safeTitle.isEmpty ? "" : " (\(safeTitle))")") }
        let safeSel = safeInline(element.selector), safePath = safeInline(element.readablePath)
        lines.append("- 셀렉터: `\(safeSel)`")
        if !safePath.isEmpty && safePath != safeSel { lines.append("- 경로: `\(safePath)`") }
        if let react = element.reactComponents, !react.isEmpty { lines.append("- React 컴포넌트(페이지 보고값 · 검증 안 됨): `\(safeInline(react))`") }
        if let src = element.sourceFile, !src.isEmpty { lines.append("- 소스 위치(페이지 보고값 · 검증 안 됨): `\(safeInline(src))`") }
        let r = element.rectViewport
        lines.append("- 크기/위치: \(Int(r.width.rounded()))×\(Int(r.height.rounded()))px (x:\(Int(r.x.rounded())), y:\(Int(r.y.rounded())), viewport \(Int(element.viewportWidth))×\(Int(element.viewportHeight)))")
        if hasScreenshot { lines.append("- 스크린샷: 첨부된 크롭 이미지를 참고해 주세요.") }

        let orderedKeys = ["display", "position", "flexDirection", "justifyContent", "alignItems", "gap", "width", "height", "padding", "margin",
                           "fontFamily", "fontSize", "fontWeight", "lineHeight", "color", "backgroundColor", "border", "borderRadius", "boxShadow", "opacity", "zIndex"]
        let extraKeys = element.computedStyles.keys.filter { !orderedKeys.contains($0) }.sorted()
        let stylePairs: [String] = (orderedKeys + extraKeys).compactMap { k in
            guard let v = element.computedStyles[k]?.trimmed, !trivialStyleValues.contains(v) else { return nil }
            return "\(k): \(redactSecrets(in: v))"
        }
        if !stylePairs.isEmpty {
            let body = stylePairs.joined(separator: ";\n") + ";", fence = codeFence(for: body)
            lines.append(contentsOf: ["", "\(fence)css", body, fence])
        }
        let html = redactSecrets(in: element.outerHTML).trimmed
        if !html.isEmpty {
            let clipped = html.count > 1600 ? String(html.prefix(1600)) + "…" : html, fence = codeFence(for: clipped)
            lines.append(contentsOf: ["", "\(fence)html", clipped, fence])
        }
        return lines.joined(separator: "\n")
    }
}

public enum DevBrowserNavigationPolicy {
    public enum Decision: Equatable, Sendable { case allow, cancel, reloadUnauthenticated(URL) }

    public static func effectivePort(for url: URL) -> Int? {
        if let port = url.port { return port }
        return switch url.scheme?.lowercased() { case "http": 80; case "https": 443; default: nil }
    }

    static func sameOrigin(_ a: URL, _ b: URL) -> Bool {
        a.scheme?.lowercased() == b.scheme?.lowercased() && a.host?.lowercased() == b.host?.lowercased() && effectivePort(for: a) == effectivePort(for: b)
    }

    private static func validatedSegments(of path: String) -> [String]? {
        guard !path.contains("\\") else { return nil }
        var out: [String] = []
        for raw in path.split(separator: "/", omittingEmptySubsequences: true) {
            guard let dec = String(raw).removingPercentEncoding,
                  !dec.isEmpty, dec != ".", dec != "..", !dec.contains("/"), !dec.contains("\\") else { return nil }
            out.append(dec)
        }
        return out
    }

    public static func strippingPairedHubPrefix(from percentEncodedPath: String, hubBaseURL: URL?) -> String? {
        guard let hub = hubBaseURL else { return percentEncodedPath }
        let prefix = APIClient.normalizedPathPrefix(of: hub)
        guard !prefix.isEmpty else { return percentEncodedPath }
        let prefixSegs = prefix.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        guard let allSegs = validatedSegments(of: percentEncodedPath), allSegs.count > prefixSegs.count,
              Array(allSegs.prefix(prefixSegs.count)) == prefixSegs else { return nil }
        var cursor = percentEncodedPath.startIndex, matched = 0
        while cursor < percentEncodedPath.endIndex && matched < prefixSegs.count {
            while cursor < percentEncodedPath.endIndex && percentEncodedPath[cursor] == "/" { cursor = percentEncodedPath.index(after: cursor) }
            while cursor < percentEncodedPath.endIndex && percentEncodedPath[cursor] != "/" { cursor = percentEncodedPath.index(after: cursor) }
            matched += 1
        }
        let remainder = String(percentEncodedPath[cursor...])
        return remainder.hasPrefix("/") ? remainder : nil
    }

    public static func isSafeHubProxyPath(_ url: URL, hubBaseURL: URL? = nil) -> Bool {
        guard let comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let stripped = strippingPairedHubPrefix(from: comps.percentEncodedPath, hubBaseURL: hubBaseURL),
              let r = validatedSegments(of: stripped), r.count >= 7,
              r[0] == "m", r[1] == "v1", r[2] == "app", r[3] == "dev", r[4] == "web",
              r[5].wholeMatch(of: /^[A-Za-z0-9][A-Za-z0-9_-]{0,30}$/) != nil,
              let port = Int(r[6]), DevPreviewTarget.isAllowedProxyPort(port) else { return false }
        return true
    }

    public static func shouldAttachAuth(url: URL, hubBaseURL: URL?) -> Bool {
        guard let hub = hubBaseURL else { return false }
        return sameOrigin(url, hub) && isSafeHubProxyPath(url, hubBaseURL: hub)
    }

    public static func parseProxiedHubURL(_ url: URL, hubBaseURL: URL? = nil) -> (host: String, port: Int, path: String)? {
        guard case .proxied(let host, let port, let path) = DevPreviewTarget.parseProxiedHubURL(url, hubBaseURL: hubBaseURL) else { return nil }
        return (host, port, path)
    }

    /// The hub proxy URL for an in-page navigation to a loopback dev server (`http://localhost:3000/callback`) while a preview
    /// of `proxyHost` is on screen: `localhost` there means that host, not the device showing the page.
    /// `nil` for anything else, including the hub itself when it runs on loopback.
    public static func rewrittenLoopbackProxyURL(
        for url: URL?, proxyHost: String?, hubBaseURL: URL?,
        buildProxyURL: (_ host: String, _ port: Int, _ path: String) -> URL?
    ) -> URL? {
        guard let url, url.user == nil, url.password == nil, let proxyHost, let hub = hubBaseURL,
              !(url.host?.lowercased() == hub.host?.lowercased() && effectivePort(for: url) == effectivePort(for: hub)),
              url.scheme?.lowercased() == "http" || url.scheme?.lowercased() == "https",
              case .proxied(let host, let port, let path) = DevPreviewLinkRouter.route(url: url, defaultHost: proxyHost, hubBaseURL: hub)
        else { return nil }
        return buildProxyURL(host, port, path)
    }

    public static func isDirectSendAllowed(activeTarget: DevPreviewTarget?, capturedPageURL: String?, hubBaseURL: URL?) -> Bool {
        guard case .proxied = activeTarget else { return false }
        if let raw = capturedPageURL, !raw.isEmpty {
            guard let u = URL(string: raw), DevPreviewTarget.parseProxiedHubURL(u, hubBaseURL: hubBaseURL) != nil else { return false }
        }
        return true
    }

    public static func evaluate(url: URL?, hasAuthHeaders: Bool, hubBaseURL: URL?) -> Decision {
        guard let url else { return .cancel }
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "about" { return .allow }
        guard scheme == "http" || scheme == "https" else { return .cancel }
        if let hub = hubBaseURL, url.host?.lowercased() == hub.host?.lowercased(), effectivePort(for: url) == effectivePort(for: hub) {
            return (url.scheme?.lowercased() == hub.scheme?.lowercased() && isSafeHubProxyPath(url, hubBaseURL: hub)) ? .allow : .cancel
        }
        return hasAuthHeaders ? .reloadUnauthenticated(url) : .allow
    }
}

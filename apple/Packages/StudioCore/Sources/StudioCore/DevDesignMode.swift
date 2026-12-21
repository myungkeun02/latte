import Foundation

/// Extracted element context from built-in browser Design Mode.
/// Context extraction & formatting adapted from Orca's element-grab design (`src/main/browser/element-grab/grab-guest-element-context-script.ts`,
/// `grab-guest-content-script.ts`, `grab-guest-react-script.ts`, MIT).
public struct DevDesignElement: Codable, Hashable, Sendable {
    public struct Rect: Codable, Hashable, Sendable {
        public var x: Double
        public var y: Double
        public var width: Double
        public var height: Double

        public init(x: Double, y: Double, width: Double, height: Double) {
            self.x = x; self.y = y; self.width = width; self.height = height
        }
    }

    public var tagName: String
    public var selector: String
    public var readablePath: String
    public var outerHTML: String
    public var textSnippet: String?
    public var computedStyles: [String: String]
    public var reactComponents: String?
    public var sourceFile: String?
    public var rectViewport: Rect
    public var viewportWidth: Double
    public var viewportHeight: Double
    public var pageURL: String
    public var pageTitle: String

    public init(
        tagName: String,
        selector: String,
        readablePath: String,
        outerHTML: String,
        textSnippet: String? = nil,
        computedStyles: [String: String] = [:],
        reactComponents: String? = nil,
        sourceFile: String? = nil,
        rectViewport: Rect,
        viewportWidth: Double,
        viewportHeight: Double,
        pageURL: String,
        pageTitle: String = ""
    ) {
        self.tagName = tagName
        self.selector = selector
        self.readablePath = readablePath
        self.outerHTML = outerHTML
        self.textSnippet = textSnippet
        self.computedStyles = computedStyles
        self.reactComponents = reactComponents
        self.sourceFile = sourceFile
        self.rectViewport = rectViewport
        self.viewportWidth = viewportWidth
        self.viewportHeight = viewportHeight
        self.pageURL = pageURL
        self.pageTitle = pageTitle
    }

    /// Short display badge such as `<button.submit> · 120×36`.
    public var shortLabel: String {
        let w = Int(rectViewport.width.rounded())
        let h = Int(rectViewport.height.rounded())
        let head = selector.split(separator: ">").last.map { $0.trimmingCharacters(in: .whitespaces) } ?? tagName
        return "\(head) · \(w)×\(h)"
    }
}

/// Target resolved from the built-in browser URL bar (proxied localhost port on a host, or direct http/https URL).
public enum DevPreviewTarget: Equatable, Sendable {
    case proxied(host: String, port: Int, path: String)
    case direct(URL)

    /// Allowed localhost dev-server ports for hub proxying: unprivileged ports (`1024...65535`) plus `80` and `443`.
    public static func isAllowedProxyPort(_ port: Int) -> Bool {
        port == 80 || port == 443 || (1024...65535).contains(port)
    }

    public var displayLabel: String {
        switch self {
        case .proxied(_, let port, let path):
            let clean = path.isEmpty ? "/" : (path.hasPrefix("/") ? path : "/" + path)
            return "localhost:\(port)\(clean)"
        case .direct(let url):
            return url.absoluteString
        }
    }

    /// Parses a paired hub proxy URL (`/m/v1/app/dev/web/<host>/<port>/<path>` or `<pairedPrefix>/m/v1/app/dev/web/<host>/<port>/<path>`)
    /// back into `.proxied(host:port:path:)` without losing `host`.
    /// When `hubBaseURL` is provided, requires the exact same origin (scheme, host, effective port) AND paired normalized path prefix
    /// so external URLs or sibling relay tenants (`/r/bob/...` when paired with `/r/alice`) cannot spoof `localhost:<port>`.
    public static func parseProxiedHubURL(_ url: URL, hubBaseURL: URL? = nil) -> DevPreviewTarget? {
        if let hub = hubBaseURL {
            guard url.scheme?.lowercased() == hub.scheme?.lowercased(),
                  url.host?.lowercased() == hub.host?.lowercased(),
                  DevBrowserNavigationPolicy.effectivePort(for: url) == DevBrowserNavigationPolicy.effectivePort(for: hub) else {
                return nil
            }
        }
        guard let comps = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        guard let strippedPath = DevBrowserNavigationPolicy.strippingPairedHubPrefix(from: comps.percentEncodedPath, hubBaseURL: hubBaseURL) else {
            return nil
        }
        guard let m = strippedPath.firstMatch(of: /^\/m\/v1\/app\/dev\/web\/([A-Za-z0-9][A-Za-z0-9_-]{0,30})\/(\d{2,5})(\/.*)?$/) else {
            return nil
        }
        guard let port = Int(m.2), Self.isAllowedProxyPort(port) else { return nil }
        var rest = m.3.map(String.init) ?? "/"
        if rest.isEmpty { rest = "/" }
        if let q = comps.percentEncodedQuery, !q.isEmpty { rest += "?" + q }
        if let f = comps.percentEncodedFragment, !f.isEmpty { rest += "#" + f }
        return .proxied(host: String(m.1), port: port, path: rest)
    }

    /// Parses user input like `3000`, `:5173/settings`, `localhost:3000/app`, `http://127.0.0.1:8080/x`, or `https://example.com`.
    public static func parse(_ raw: String, defaultHost: String) -> DevPreviewTarget? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        // Bare port (`3000`, `80`, `10000`) or `:3000/path`
        let barePortStr = trimmed.hasPrefix(":") ? String(trimmed.dropFirst()) : trimmed
        if let match = barePortStr.firstMatch(of: /^(\d{2,5})(\/.*)?$/) {
            if let port = Int(match.1), Self.isAllowedProxyPort(port) {
                let path = match.2.map(String.init) ?? "/"
                return .proxied(host: defaultHost, port: port, path: path)
            }
        }

        // `localhost:port/path` or `127.0.0.1:port/path` (with or without scheme)
        let candidate = trimmed.contains("://") ? trimmed : "http://" + trimmed
        guard let url = URL(string: candidate), let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = url.host?.lowercased() else {
            return nil
        }
        if (host == "localhost" || host == "127.0.0.1" || host == "::1"), let port = url.port, Self.isAllowedProxyPort(port) {
            let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
            var path = comps?.percentEncodedPath ?? ""
            if path.isEmpty { path = "/" }
            if let q = comps?.percentEncodedQuery, !q.isEmpty { path += "?" + q }
            if let f = comps?.percentEncodedFragment, !f.isEmpty { path += "#" + f }
            return .proxied(host: defaultHost, port: port, path: path)
        }
        return .direct(url)
    }
}

/// Pure helpers for Design Mode URL normalization, secret redaction, snapshot crop math, and prompt formatting.
public enum DevDesignModeFormatter {
    private static let sensitiveQueryKeys: Set<String> = [
        "token", "access_token", "refresh_token", "api_key", "apikey", "key", "secret", "auth", "password", "passwd", "jwt", "session", "code",
    ]

    /// Maps hub proxy URLs (`/m/v1/app/dev/web/<host>/<port>/path`) back to `http://localhost:<port>/path` and strips secret query params.
    /// When `hubBaseURL` is given, only rewrites URLs from that exact origin so external sites cannot spoof `localhost:<port>`.
    public static func normalizePageURL(_ raw: String, proxyHost: String? = nil, proxyPort: Int? = nil, hubBaseURL: URL? = nil) -> String {
        guard var comps = URLComponents(string: raw) else { return raw }
        if let items = comps.queryItems, !items.isEmpty {
            let filtered = items.filter { !sensitiveQueryKeys.contains($0.name.lowercased()) }
            comps.queryItems = filtered.isEmpty ? nil : filtered
        }
        let originMatchesHub: Bool = {
            guard let hub = hubBaseURL else { return true }
            guard let parsed = comps.url else { return false }
            return parsed.scheme?.lowercased() == hub.scheme?.lowercased()
                && parsed.host?.lowercased() == hub.host?.lowercased()
                && DevBrowserNavigationPolicy.effectivePort(for: parsed) == DevBrowserNavigationPolicy.effectivePort(for: hub)
        }()
        if originMatchesHub,
           let strippedPath = DevBrowserNavigationPolicy.strippingPairedHubPrefix(from: comps.percentEncodedPath, hubBaseURL: hubBaseURL),
           let m = strippedPath.firstMatch(of: /^\/m\/v1\/app\/dev\/web\/([A-Za-z0-9_-]+)\/(\d{2,5})(\/.*)?$/),
           let parsedPort = Int(m.2),
           DevPreviewTarget.isAllowedProxyPort(parsedPort) {
            let port = parsedPort
            let rest = m.3.map(String.init) ?? "/"
            var local = URLComponents()
            local.scheme = "http"
            local.host = "localhost"
            local.port = port
            local.percentEncodedPath = rest.isEmpty ? "/" : rest
            local.queryItems = comps.queryItems
            local.fragment = comps.fragment
            return local.string ?? "http://localhost:\(port)\(rest)"
        }
        return comps.string ?? raw
    }

    /// Masks common secret patterns (JWTs, Bearer tokens, OpenAI/GitHub/Anthropic keys) before placing HTML in an agent prompt.
    public static func redactSecrets(in text: String) -> String {
        var out = text
        let patterns: [(String, String)] = [
            (#"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}"#, "[redacted-jwt]"),
            (#"(?i)bearer\s+[A-Za-z0-9._~+/=-]{16,}"#, "Bearer [redacted]"),
            // Require explicit key separator (`sk-`, `sk_`, `pk_`, `ghp_`, `xoxb-`, `AIza`) so normal CSS classes like `skeleton-loader-wrapper` never false-positive.
            (#"\b(?:(?:sk|pk)[-_]|(?:ghp|gho|ghu|ghs)_|(?:xoxb|xoxp)-|AIza)[-_A-Za-z0-9]{16,}\b"#, "[redacted-key]"),
        ]
        for (pattern, replacement) in patterns {
            out = out.replacingOccurrences(of: pattern, with: replacement, options: .regularExpression)
        }
        return out
    }

    /// Computes a clamped snapshot crop rect around the element in viewport coordinates.
    public static func cropRect(
        for rect: DevDesignElement.Rect,
        viewportWidth: Double,
        viewportHeight: Double,
        padding: Double = 16,
        minSize: Double = 44
    ) -> DevDesignElement.Rect {
        let vw = max(1, viewportWidth)
        let vh = max(1, viewportHeight)
        let targetW = max(minSize, rect.width + padding * 2)
        let targetH = max(minSize, rect.height + padding * 2)
        let cx = rect.x + rect.width / 2
        let cy = rect.y + rect.height / 2
        let w = min(vw, targetW)
        let h = min(vh, targetH)
        let x = min(max(0, cx - w / 2), max(0, vw - w))
        let y = min(max(0, cy - h / 2), max(0, vh - h))
        return DevDesignElement.Rect(x: x.rounded(.down), y: y.rounded(.down), width: max(1, w.rounded(.up)), height: max(1, h.rounded(.up)))
    }

    private static let trivialStyleValues: Set<String> = [
        "", "none", "normal", "auto", "0px", "rgba(0, 0, 0, 0)", "transparent", "static", "visible", "1",
    ]

    /// Picks a Markdown backtick fence guaranteed not to collide with any backtick sequence in `content`.
    public static func codeFence(for content: String) -> String {
        var maxRun = 0
        var run = 0
        for ch in content {
            if ch == "`" {
                run += 1
                if run > maxRun { maxRun = run }
            } else {
                run = 0
            }
        }
        return String(repeating: "`", count: max(3, maxRun + 1))
    }

    /// Strips backticks and newlines from single-line inline code spans so page-controlled metadata cannot break Markdown formatting.
    private static func sanitizeInlineCode(_ raw: String) -> String {
        raw.replacingOccurrences(of: "`", with: "'")
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
    }

    /// Formats a clicked element + optional owner note into a clean Markdown context block for the coding agent.
    public static func formatPrompt(
        element: DevDesignElement,
        note: String? = nil,
        proxyHost: String? = nil,
        proxyPort: Int? = nil,
        hasScreenshot: Bool = false,
        hubBaseURL: URL? = nil
    ) -> String {
        var lines: [String] = []
        let trimmedNote = note?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !trimmedNote.isEmpty {
            lines.append(trimmedNote)
            lines.append("")
        }
        lines.append("[Design Mode 선택 요소]")
        let url = redactSecrets(in: normalizePageURL(element.pageURL, proxyHost: proxyHost, proxyPort: proxyPort, hubBaseURL: hubBaseURL))
        let safeTitle = sanitizeInlineCode(redactSecrets(in: element.pageTitle))
        if !url.isEmpty {
            lines.append("- 페이지: \(url)\(safeTitle.isEmpty ? "" : " (\(safeTitle))")")
        }
        let safeSelector = sanitizeInlineCode(redactSecrets(in: element.selector))
        lines.append("- 셀렉터: `\(safeSelector)`")
        let safePath = sanitizeInlineCode(redactSecrets(in: element.readablePath))
        if !safePath.isEmpty && safePath != safeSelector {
            lines.append("- 경로: `\(safePath)`")
        }
        if let react = element.reactComponents, !react.isEmpty {
            lines.append("- React 컴포넌트(페이지 보고값 · 검증 안 됨): `\(sanitizeInlineCode(redactSecrets(in: react)))`")
        }
        if let src = element.sourceFile, !src.isEmpty {
            lines.append("- 소스 위치(페이지 보고값 · 검증 안 됨): `\(sanitizeInlineCode(redactSecrets(in: src)))`")
        }
        let w = Int(element.rectViewport.width.rounded())
        let h = Int(element.rectViewport.height.rounded())
        let x = Int(element.rectViewport.x.rounded())
        let y = Int(element.rectViewport.y.rounded())
        lines.append("- 크기/위치: \(w)×\(h)px (x:\(x), y:\(y), viewport \(Int(element.viewportWidth))×\(Int(element.viewportHeight)))")
        if hasScreenshot {
            lines.append("- 스크린샷: 첨부된 크롭 이미지를 참고해 주세요.")
        }

        let orderedStyleKeys = [
            "display", "position", "flexDirection", "justifyContent", "alignItems", "gap",
            "width", "height", "padding", "margin",
            "fontFamily", "fontSize", "fontWeight", "lineHeight",
            "color", "backgroundColor", "border", "borderRadius", "boxShadow", "opacity", "zIndex",
        ]
        var stylePairs: [String] = []
        for k in orderedStyleKeys {
            guard let v = element.computedStyles[k]?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !trivialStyleValues.contains(v) else { continue }
            stylePairs.append("\(k): \(redactSecrets(in: v))")
        }
        for (k, v) in element.computedStyles.sorted(by: { $0.key < $1.key }) where !orderedStyleKeys.contains(k) {
            let trimmed = v.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trivialStyleValues.contains(trimmed) { stylePairs.append("\(k): \(redactSecrets(in: trimmed))") }
        }
        if !stylePairs.isEmpty {
            let cssBody = stylePairs.joined(separator: ";\n") + ";"
            let fence = codeFence(for: cssBody)
            lines.append("")
            lines.append("\(fence)css")
            lines.append(cssBody)
            lines.append(fence)
        }

        let cleanHtml = redactSecrets(in: element.outerHTML).trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanHtml.isEmpty {
            let clipped = cleanHtml.count > 1600 ? String(cleanHtml.prefix(1600)) + "…" : cleanHtml
            let fence = codeFence(for: clipped)
            lines.append("")
            lines.append("\(fence)html")
            lines.append(clipped)
            lines.append(fence)
        }
        return lines.joined(separator: "\n")
    }
}

/// Pure navigation/redirect security boundary for the built-in browser preview `WKWebView`.
public enum DevBrowserNavigationPolicy {
    public enum Decision: Equatable, Sendable {
        case allow
        case cancel
        /// Cancel the request carrying hub auth headers and re-load `url` as a clean unauthenticated request.
        case reloadUnauthenticated(URL)
    }

    /// Normalizes default ports (`http` -> 80, `https` -> 443) so `https://hub:443/...` matches `https://hub/...`.
    public static func effectivePort(for url: URL) -> Int? {
        if let port = url.port { return port }
        switch url.scheme?.lowercased() {
        case "http": return 80
        case "https": return 443
        default: return nil
        }
    }

    /// Strips ONLY the exact paired `hubBaseURL` normalized path prefix (e.g. `/r/alice`) from `percentEncodedPath`,
    /// returning the remaining path (always starting with `/`) or `nil` if the prefix does not match or contains traversal segments.
    /// When `hubBaseURL` is `nil` or has an empty path prefix, returns `percentEncodedPath` unchanged.
    public static func strippingPairedHubPrefix(from percentEncodedPath: String, hubBaseURL: URL?) -> String? {
        guard let hub = hubBaseURL else { return percentEncodedPath }
        let prefix = APIClient.normalizedPathPrefix(of: hub)
        guard !prefix.isEmpty else { return percentEncodedPath }
        if percentEncodedPath.contains("\\") { return nil }
        let rawSegments = percentEncodedPath.split(separator: "/", omittingEmptySubsequences: true)
        let prefixSegments = prefix.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        guard rawSegments.count > prefixSegments.count else { return nil }
        for (idx, expected) in prefixSegments.enumerated() {
            guard let decoded = String(rawSegments[idx]).removingPercentEncoding,
                  !decoded.isEmpty, decoded != ".", decoded != "..",
                  !decoded.contains("/"), !decoded.contains("\\"),
                  decoded == expected else {
                return nil
            }
        }
        for rawSeg in rawSegments.dropFirst(prefixSegments.count) {
            guard let decoded = String(rawSeg).removingPercentEncoding,
                  !decoded.isEmpty, decoded != ".", decoded != "..",
                  !decoded.contains("/"), !decoded.contains("\\") else {
                return nil
            }
        }
        var cursor = percentEncodedPath.startIndex
        var matched = 0
        while cursor < percentEncodedPath.endIndex && matched < prefixSegments.count {
            while cursor < percentEncodedPath.endIndex && percentEncodedPath[cursor] == "/" {
                cursor = percentEncodedPath.index(after: cursor)
            }
            while cursor < percentEncodedPath.endIndex && percentEncodedPath[cursor] != "/" {
                cursor = percentEncodedPath.index(after: cursor)
            }
            matched += 1
        }
        let remainder = String(percentEncodedPath[cursor...])
        guard remainder.hasPrefix("/") else { return nil }
        return remainder
    }

    /// Validates that `url`'s path stays strictly inside the paired `hubBaseURL` path prefix (if non-empty, e.g. `/r/alice`)
    /// followed by `/m/v1/app/dev/web/<host>/<port>/` after decoding percent-encoded segments,
    /// blocking `%2e%2e`, `..%2f`, backslashes, dot-segment traversal bypasses, and sibling relay tenant prefixes.
    public static func isSafeHubProxyPath(_ url: URL, hubBaseURL: URL? = nil) -> Bool {
        guard let comps = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return false }
        guard let stripped = strippingPairedHubPrefix(from: comps.percentEncodedPath, hubBaseURL: hubBaseURL) else {
            return false
        }
        if stripped.contains("\\") { return false }
        var resolved: [String] = []
        for rawSeg in stripped.split(separator: "/", omittingEmptySubsequences: true) {
            let s = String(rawSeg)
            // Reject encoded slashes/backslashes or dot segments before and after percent-decoding.
            guard let decoded = s.removingPercentEncoding else { return false }
            if decoded.isEmpty || decoded == "." || decoded == ".." || decoded.contains("/") || decoded.contains("\\") {
                return false
            }
            resolved.append(decoded)
        }
        guard resolved.count >= 7,
              resolved[0] == "m",
              resolved[1] == "v1",
              resolved[2] == "app",
              resolved[3] == "dev",
              resolved[4] == "web",
              resolved[5].wholeMatch(of: /^[A-Za-z0-9][A-Za-z0-9_-]{0,30}$/) != nil,
              let port = Int(resolved[6]), DevPreviewTarget.isAllowedProxyPort(port) else {
            return false
        }
        return true
    }

    /// Returns `true` only when `url` matches `hubBaseURL`'s exact origin (scheme, host, effective port)
    /// AND stays inside the paired hub's validated `/m/v1/app/dev/web/<host>/<port>/` proxy path prefix.
    public static func shouldAttachAuth(url: URL, hubBaseURL: URL?) -> Bool {
        guard let hub = hubBaseURL else { return false }
        return url.scheme?.lowercased() == hub.scheme?.lowercased()
            && url.host?.lowercased() == hub.host?.lowercased()
            && effectivePort(for: url) == effectivePort(for: hub)
            && isSafeHubProxyPath(url, hubBaseURL: hub)
    }

    /// Convenience forwarding parser matching `DevPreviewTarget.parseProxiedHubURL(_:hubBaseURL:)`.
    public static func parseProxiedHubURL(_ url: URL, hubBaseURL: URL? = nil) -> (host: String, port: Int, path: String)? {
        guard case .proxied(let host, let port, let path) = DevPreviewTarget.parseProxiedHubURL(url, hubBaseURL: hubBaseURL) else {
            return nil
        }
        return (host, port, path)
    }

    /// Direct Design Mode send is permitted only when BOTH the current preview target and the captured element's
    /// actual `pageURL` belong to the hub's proxied local dev server (blocks prompt injection from external pages).
    public static func isDirectSendAllowed(
        activeTarget: DevPreviewTarget?,
        capturedPageURL: String?,
        hubBaseURL: URL?
    ) -> Bool {
        guard case .proxied = activeTarget else { return false }
        if let raw = capturedPageURL, !raw.isEmpty {
            guard let u = URL(string: raw),
                  DevPreviewTarget.parseProxiedHubURL(u, hubBaseURL: hubBaseURL) != nil else {
                return false
            }
        }
        return true
    }

    /// Evaluates a `WKWebView` navigation request against scheme allowlist, hub proxy prefix, and auth-header stripping rules.
    public static func evaluate(
        url: URL?,
        hasAuthHeaders: Bool,
        hubBaseURL: URL?
    ) -> Decision {
        guard let url else { return .cancel }
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "about" { return .allow }
        guard scheme == "http" || scheme == "https" else { return .cancel }

        let isHubOrigin: Bool = {
            guard let hub = hubBaseURL else { return false }
            return url.host?.lowercased() == hub.host?.lowercased()
                && effectivePort(for: url) == effectivePort(for: hub)
        }()

        if isHubOrigin {
            // Never allow a proxied dev page to navigate or redirect into non-preview hub API endpoints (`/m/v1/app/views/...`)
            // or another tenant's relay prefix (`/r/bob/...` when paired with `/r/alice`).
            guard url.scheme?.lowercased() == hubBaseURL?.scheme?.lowercased() else { return .cancel }
            guard isSafeHubProxyPath(url, hubBaseURL: hubBaseURL) else { return .cancel }
            return .allow
        }

        // External origin: strip hub Bearer / Cloudflare Access headers if the navigation inherited them via redirect.
        if hasAuthHeaders {
            return .reloadUnauthenticated(url)
        }
        return .allow
    }
}

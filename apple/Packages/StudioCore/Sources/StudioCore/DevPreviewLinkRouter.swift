import Foundation

/// Pure router that identifies local dev server URLs (`localhost`, `127.0.0.1`, `[::1]`) and
/// paired hub `dev/web` proxy URLs so taps in Markdown/chat route into the built-in web preview.
///
/// Rejects non-HTTP(S) schemes (`file://`, `javascript:`, `data:`, `ftp://`, `ws://`, etc.),
/// ignores external web URLs, prevents path traversal, and safely handles `://` inside query/fragment strings.
public enum DevPreviewLinkRouter {
    private static let loopbackHosts: Set<String> = ["localhost", "127.0.0.1", "::1"]
    /// Well-known URI schemes that must never be treated as dotless `host:port` authorities.
    private static let reservedNonHostSchemes: Set<String> = [
        "http", "https", "file", "ftp", "ftps", "ws", "wss",
        "javascript", "data", "mailto", "tel", "sms", "fax",
        "about", "blob", "vbscript", "urn", "axstudio",
    ]

    /// Detects an RFC 3986 URI scheme (`scheme:` or `scheme://`) strictly before any `/`, `?`, or `#` delimiter,
    /// so `://` inside query or fragment strings is never mistaken for a leading scheme.
    ///
    /// Returns `nil` when `raw` starts with a bare `host:port` (including dotless LAN hostnames like
    /// `devmac:3000`, `mac-mini:8080/`, `localhost:3000/...`, `127.0.0.1:5173/...`, `[::1]:8080/...`) or a path.
    public static func leadingScheme(of raw: String) -> (scheme: String, hasAuthoritySlashes: Bool)? {
        guard let first = raw.first, first.isASCII, first.isLetter else { return nil }
        var idx = raw.startIndex
        while idx < raw.endIndex {
            let ch = raw[idx]
            if ch == ":" {
                let candidate = String(raw[..<idx]).lowercased()
                let afterColon = raw.index(after: idx)
                let rest = raw[afterColon...]
                if rest.hasPrefix("//") {
                    return (candidate, true)
                }
                let afterUntilDelim = rest.prefix { $0 != "/" && $0 != "?" && $0 != "#" }
                if !reservedNonHostSchemes.contains(candidate),
                   !candidate.contains("+"),
                   !afterUntilDelim.isEmpty,
                   afterUntilDelim.count <= 5,
                   afterUntilDelim.allSatisfy({ $0.isASCII && $0.isNumber }),
                   let port = Int(afterUntilDelim),
                   (1...65535).contains(port) {
                    return nil
                }
                return (candidate, false)
            }
            if ch == "/" || ch == "?" || ch == "#" {
                return nil
            }
            guard ch.isASCII && (ch.isLetter || ch.isNumber || ch == "+" || ch == "-" || ch == ".") else {
                return nil
            }
            idx = raw.index(after: idx)
        }
        return nil
    }

    /// Normalizes a `URL`/`URLComponents` host value, stripping optional IPv6 brackets (`[::1]` → `::1`).
    public static func normalizedHost(_ rawHost: String?) -> String? {
        guard var host = rawHost?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !host.isEmpty else {
            return nil
        }
        if host.hasPrefix("[") && host.hasSuffix("]") && host.count >= 2 {
            host = String(host.dropFirst().dropLast())
        }
        return host.isEmpty ? nil : host
    }

    /// Validates that a percent-encoded path portion contains no traversal segments, backslashes,
    /// protocol-relative prefixes, or embedded `://` authority delimiters.
    /// Does not inspect query or fragment strings (which may legitimately contain `://`).
    public static func isSafeRelativePath(_ percentEncodedPath: String) -> Bool {
        if percentEncodedPath.isEmpty || percentEncodedPath == "/" { return true }
        if percentEncodedPath.contains("\\") || percentEncodedPath.hasPrefix("//") || percentEncodedPath.contains("://") {
            return false
        }
        for rawSeg in percentEncodedPath.split(separator: "/", omittingEmptySubsequences: true) {
            guard let decoded = String(rawSeg).removingPercentEncoding else { return false }
            if decoded.isEmpty || decoded == "." || decoded == ".." || decoded.contains("/") || decoded.contains("\\") {
                return false
            }
        }
        return true
    }

    /// Routes an already-parsed `URL` into a `.proxied` `DevPreviewTarget` when it points to either
    /// a paired hub `dev/web` proxy endpoint, a relative `dev/web` link, a bare `localhost:port` Markdown link,
    /// or a local loopback dev server (`localhost`, `127.0.0.1`, `[::1]`).
    /// Returns `nil` for external URLs, disallowed ports, unsafe paths, and non-HTTP(S) schemes.
    public static func route(
        url: URL,
        defaultHost: String = "server",
        hubBaseURL: URL? = nil
    ) -> DevPreviewTarget? {
        let lowerScheme = url.scheme?.lowercased()
        // Markdown links such as `[preview](/m/v1/app/dev/web/...)`, `[preview](dev/web/...)`, or
        // `[preview](localhost:3000/...)` produce `URL` values with `scheme == nil` or `scheme == "localhost"`.
        if lowerScheme == nil || lowerScheme == "localhost" {
            return route(raw: url.absoluteString, defaultHost: defaultHost, hubBaseURL: hubBaseURL)
        }
        guard let scheme = lowerScheme, scheme == "http" || scheme == "https" else {
            return nil
        }
        guard let comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let host = normalizedHost(comps.host ?? url.host) else {
            return nil
        }

        // 1. Check hub `dev/web` proxy URLs first (including local loopback hubs such as 127.0.0.1:47617/m/v1/app/dev/web/...).
        if let proxied = DevPreviewTarget.parseProxiedHubURL(url, hubBaseURL: hubBaseURL),
           DevBrowserNavigationPolicy.isSafeHubProxyPath(url, hubBaseURL: hubBaseURL) {
            return proxied
        }

        // 2. Check local loopback dev server URLs (`localhost`, `127.0.0.1`, `[::1]`).
        guard loopbackHosts.contains(host) else {
            return nil
        }
        let targetHost = defaultHost.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isValidProxyHostId(targetHost) else { return nil }

        let port = comps.port ?? url.port ?? (scheme == "https" ? 443 : 80)
        guard DevPreviewTarget.isAllowedProxyPort(port) else {
            return nil
        }

        let encodedPath = comps.percentEncodedPath
        guard isSafeRelativePath(encodedPath) else {
            return nil
        }

        var path = encodedPath.isEmpty ? "/" : (encodedPath.hasPrefix("/") ? encodedPath : "/" + encodedPath)
        if let q = comps.percentEncodedQuery, !q.isEmpty {
            path += "?" + q
        }
        if let f = comps.percentEncodedFragment, !f.isEmpty {
            path += "#" + f
        }
        return .proxied(host: targetHost, port: port, path: path)
    }

    /// Routes a raw link string (absolute URL, bare `localhost:port/...`, `[::1]:port/...`, or relative `dev/web/...` path)
    /// into a `.proxied` `DevPreviewTarget`. Safely ignores `://` inside query/fragment strings and rejects dangerous schemes.
    public static func route(
        raw: String,
        defaultHost: String = "server",
        hubBaseURL: URL? = nil
    ) -> DevPreviewTarget? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !trimmed.contains(where: { $0.isWhitespace || $0.isNewline }) else {
            return nil
        }

        if let detected = leadingScheme(of: trimmed) {
            guard detected.hasAuthoritySlashes,
                  detected.scheme == "http" || detected.scheme == "https",
                  let url = URL(string: trimmed) else {
                return nil
            }
            return route(url: url, defaultHost: defaultHost, hubBaseURL: hubBaseURL)
        }

        // Relative `dev/web` proxy path (e.g. `/m/v1/app/dev/web/server/3000/app` or `dev/web/server/3000/app`).
        if let relativeProxy = parseRelativeProxyPath(trimmed) {
            return relativeProxy
        }

        // Bare local loopback host without scheme (e.g. `localhost:3000/cb?next=https://example.com#a://b`).
        let authority = String(trimmed.prefix { $0 != "/" && $0 != "?" && $0 != "#" })
        guard isBareLoopbackAuthority(authority),
              let url = URL(string: "http://" + trimmed) else {
            return nil
        }
        return route(url: url, defaultHost: defaultHost, hubBaseURL: hubBaseURL)
    }

    private static func isValidProxyHostId(_ host: String) -> Bool {
        host.wholeMatch(of: /^[A-Za-z0-9][A-Za-z0-9_-]{0,30}$/) != nil
    }

    private static func isBareLoopbackAuthority(_ authority: String) -> Bool {
        let lower = authority.lowercased()
        if lower == "localhost" || lower.hasPrefix("localhost:") { return true }
        if lower == "127.0.0.1" || lower.hasPrefix("127.0.0.1:") { return true }
        if lower == "[::1]" || lower.hasPrefix("[::1]:") { return true }
        return false
    }

    private static func parseRelativeProxyPath(_ raw: String) -> DevPreviewTarget? {
        var pathPart = raw
        var fragmentPart: String?
        var queryPart: String?
        if let hash = pathPart.firstIndex(of: "#") {
            fragmentPart = String(pathPart[pathPart.index(after: hash)...])
            pathPart = String(pathPart[..<hash])
        }
        if let qmark = pathPart.firstIndex(of: "?") {
            queryPart = String(pathPart[pathPart.index(after: qmark)...])
            pathPart = String(pathPart[..<qmark])
        }
        guard isSafeRelativePath(pathPart) else { return nil }

        let normalized = pathPart.hasPrefix("/") ? pathPart : "/" + pathPart
        let match = normalized.firstMatch(of: /^\/(?:m\/v1\/app\/)?dev\/web\/([A-Za-z0-9][A-Za-z0-9_-]{0,30})\/(\d{2,5})(\/.*)?$/)
        guard let m = match,
              let port = Int(m.2),
              DevPreviewTarget.isAllowedProxyPort(port) else {
            return nil
        }
        var rest = m.3.map(String.init) ?? "/"
        if rest.isEmpty { rest = "/" }
        guard isSafeRelativePath(rest) else { return nil }
        if let q = queryPart, !q.isEmpty { rest += "?" + q }
        if let f = fragmentPart, !f.isEmpty { rest += "#" + f }
        return .proxied(host: String(m.1), port: port, path: rest)
    }
}

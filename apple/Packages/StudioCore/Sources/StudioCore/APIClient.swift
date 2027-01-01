import Foundation

/// Where the app is paired and with which device token. Stored in the shared keychain.
public struct ServerConfig: Codable, Hashable, Sendable {
    public var baseURL: URL
    public var token: String
    public var deviceId: String
    public var deviceName: String
    public var pairedAt: Date
    /// Cloudflare Access service token, when the server is reached through the Cloudflare tunnel (`ci`/`cs` in the pair link).
    public var accessClientId: String?
    public var accessClientSecret: String?
    public init(baseURL: URL, token: String, deviceId: String, deviceName: String, pairedAt: Date = .now, accessClientId: String? = nil, accessClientSecret: String? = nil) {
        self.baseURL = baseURL; self.token = token; self.deviceId = deviceId; self.deviceName = deviceName; self.pairedAt = pairedAt
        self.accessClientId = accessClientId; self.accessClientSecret = accessClientSecret
    }

    /// Adds the Cloudflare Access headers when this server needs them.
    public func applyAccess(to r: inout URLRequest) {
        if let id = accessClientId, let secret = accessClientSecret, !id.isEmpty, !secret.isEmpty {
            r.setValue(id, forHTTPHeaderField: "CF-Access-Client-Id")
            r.setValue(secret, forHTTPHeaderField: "CF-Access-Client-Secret")
        }
    }
}

public enum APIError: Error, LocalizedError, Equatable, Sendable {
    case unauthorized
    case locked(retryAfter: Int)
    case rateLimited
    case gone
    case notFound
    case server(status: Int, code: String?, message: String?)
    case offline
    case decoding(String)

    public var errorDescription: String? {
        switch self {
        case .unauthorized: "연결이 끊겼어요. 다시 연결해 주세요."
        case .locked(let s): "잠시 잠겼어요. \(max(1, s / 60))분 뒤에 다시 해 주세요."
        case .rateLimited: "요청이 많아요. 잠시 뒤에 다시 해 주세요."
        case .gone: "이미 끝난 일이에요."
        case .notFound: "찾지 못했어요."
        case .server(_, _, let message): message ?? "잠시 후 다시 해 주세요."
        case .offline: "서버에 닿지 않아요. 네트워크를 확인해 주세요."
        case .decoding: "응답을 읽지 못했어요."
        }
    }
}

/// The client's identity, sent on every request so the server can track which app version each device runs.
public enum AppIdentity {
    public static var version: String {
        let v = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
        let b = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0"
        return "\(v)(\(b))"
    }
    public static var marketingVersion: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0" }
    public static var build: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0" }
    public static var commit: String? {
        let c = Bundle.main.object(forInfoDictionaryKey: "AXGitCommit") as? String
        return (c?.isEmpty == false && c != "$(AX_GIT_COMMIT)") ? c : nil
    }
    public static var platform: String {
        #if os(macOS)
        "macos"
        #else
        "ios"
        #endif
    }
}

/// Shared `URLSessionTaskDelegate` that enforces `APIClient.isOwnURL(_:baseURL:)` on HTTP redirects.
/// On cross-origin or cross-tenant (e.g. `/r/alice` -> `/r/bob`) redirects it either blocks the redirect completely
/// (API/SSE/pairing/terminal requests) or strips sensitive auth/access headers (external file downloads).
/// HTTPS -> HTTP downgrades and non-HTTP(S) targets are never followed, on any hop.
public final class APIRedirectDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    public let baseURL: URL
    public let blockExternal: Bool

    public static let sensitiveHeaders: [String] = [
        "Authorization",
        "CF-Access-Client-Id",
        "CF-Access-Client-Secret",
        "CF-Access-Jwt-Assertion",
        "X-App-Version",
        "X-App-Platform",
    ]

    public init(baseURL: URL, blockExternal: Bool = true) {
        self.baseURL = baseURL
        self.blockExternal = blockExternal
    }

    /// Evaluates whether a redirect from `originalURL` to `newRequest` stays within `baseURL`'s origin/tenant boundary.
    /// `hopURL` is the URL that answered with this redirect, when it differs from `originalURL` (multi-hop chains).
    /// `originalHeaders` restores the credentials Foundation drops from every redirected request, only while the whole
    /// step stays inside the tenant.
    public func evaluateRedirect(
        originalURL: URL?, newRequest: URLRequest, hopURL: URL? = nil, originalHeaders: [String: String] = [:]
    ) -> URLRequest? {
        guard let dest = newRequest.url.map(Self.httpEquivalent) else { return nil }
        let sources = [originalURL, hopURL].compactMap { $0.map(Self.httpEquivalent) }
        // Stripping credentials is not enough here: the fetched bytes would still be shown as the requested resource.
        let cameFromHTTPS = sources.contains { $0.scheme?.lowercased() == "https" }
        switch dest.scheme?.lowercased() {
        case "https": break
        case "http" where !cameFromHTTPS: break
        default: return nil
        }
        var next = newRequest
        if APIClient.isOwnURL(dest, baseURL: baseURL) {
            if sources.allSatisfy({ APIClient.isOwnURL($0, baseURL: baseURL) }) {
                for header in Self.sensitiveHeaders where next.value(forHTTPHeaderField: header) == nil {
                    if let value = originalHeaders[header] { next.setValue(value, forHTTPHeaderField: header) }
                }
            }
            return next
        }
        if blockExternal { return nil }
        for header in Self.sensitiveHeaders {
            next.setValue(nil, forHTTPHeaderField: header)
        }
        return next
    }

    /// A WebSocket handshake is an HTTP request to the same server: judge `ws`/`wss` as `http`/`https`.
    private static func httpEquivalent(_ url: URL) -> URL {
        let scheme: String
        switch url.scheme?.lowercased() {
        case "ws": scheme = "http"
        case "wss": scheme = "https"
        default: return url
        }
        var comps = URLComponents(url: url, resolvingAgainstBaseURL: true)
        comps?.scheme = scheme
        return comps?.url ?? url
    }

    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(evaluateRedirect(
            originalURL: task.originalRequest?.url, newRequest: request, hopURL: response.url,
            originalHeaders: task.originalRequest?.allHTTPHeaderFields ?? [:]
        ))
    }
}

public final class APIClient: Sendable {
    public let config: ServerConfig
    let session: URLSession
    let apiRedirectDelegate: APIRedirectDelegate
    let downloadRedirectDelegate: APIRedirectDelegate

    public init(config: ServerConfig, session: URLSession = .shared) {
        self.config = config
        self.session = session
        self.apiRedirectDelegate = APIRedirectDelegate(baseURL: config.baseURL, blockExternal: true)
        self.downloadRedirectDelegate = APIRedirectDelegate(baseURL: config.baseURL, blockExternal: false)
    }

    public func url(_ path: String, query: [String: String] = [:]) -> URL {
        let base = config.baseURL.appending(path: "m/v1/app/" + path, directoryHint: .notDirectory)
        guard !query.isEmpty, var comps = URLComponents(url: base, resolvingAgainstBaseURL: false) else {
            return base
        }
        comps.queryItems = query.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) }
        return comps.url ?? base
    }

    /// Resolves a server-relative URL (`files/<id>`, `dev/attach/<id>`, with optional query/fragment)
    /// or returns an absolute HTTP(S) URL as is. Rejects empty refs, protocol-relative `//`, and non-HTTP(S) schemes.
    public func resolve(_ ref: String) -> URL? {
        let trimmed = ref.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let lower = trimmed.lowercased()
        if lower.hasPrefix("http://") || lower.hasPrefix("https://") {
            return URL(string: trimmed)
        }
        if trimmed.hasPrefix("//") || trimmed.contains("://")
            || lower.hasPrefix("javascript:") || lower.hasPrefix("data:")
            || lower.hasPrefix("file:") || lower.hasPrefix("mailto:") {
            return nil
        }
        let withoutLeadingSlash = trimmed.hasPrefix("/") ? String(trimmed.dropFirst()) : trimmed
        let (beforeFrag, fragPart): (String, String?) = {
            if let i = withoutLeadingSlash.firstIndex(of: "#") {
                return (String(withoutLeadingSlash[..<i]), String(withoutLeadingSlash[withoutLeadingSlash.index(after: i)...]))
            }
            return (withoutLeadingSlash, nil)
        }()
        let (pathPart, queryPart): (String, String?) = {
            if let i = beforeFrag.firstIndex(of: "?") {
                return (String(beforeFrag[..<i]), String(beforeFrag[beforeFrag.index(after: i)...]))
            }
            return (beforeFrag, nil)
        }()
        guard !pathPart.isEmpty else { return nil }
        let fullPath = pathPart.hasPrefix("m/v1/app/") ? pathPart : "m/v1/app/" + pathPart
        let baseWithPath = config.baseURL.appending(path: fullPath, directoryHint: .notDirectory)
        guard queryPart != nil || fragPart != nil else { return baseWithPath }
        guard var comps = URLComponents(url: baseWithPath, resolvingAgainstBaseURL: false) else { return baseWithPath }
        if let queryPart {
            if let parsed = URLComponents(string: "http://x/?" + queryPart) {
                comps.percentEncodedQuery = parsed.percentEncodedQuery
            } else {
                comps.query = queryPart
            }
        }
        if let fragPart {
            if let parsed = URLComponents(string: "http://x/#" + fragPart) {
                comps.percentEncodedFragment = parsed.percentEncodedFragment
            } else {
                comps.fragment = fragPart
            }
        }
        return comps.url
    }

    public func request(_ url: URL, method: String = "GET") -> URLRequest {
        var r = URLRequest(url: url)
        r.httpMethod = method
        r.setValue("Bearer \(config.token)", forHTTPHeaderField: "Authorization")
        r.setValue(AppIdentity.version, forHTTPHeaderField: "X-App-Version")
        r.setValue(AppIdentity.platform, forHTTPHeaderField: "X-App-Platform")
        config.applyAccess(to: &r)
        r.timeoutInterval = 30
        return r
    }

    /// Whether `url` belongs to this server with matching host/port, non-downgraded scheme
    /// (same scheme with matching effective port, or `http -> https` upgrade; never `https -> http` downgrade,
    /// external hosts, or hostless URLs), and matching base path prefix when `baseURL` is path-scoped
    /// (e.g. `/r/alice` on a shared Cloud Relay). Path traversal (`..`, `%2e%2e`, `..%2f`) is rejected there.
    public func isOwnURL(_ url: URL) -> Bool {
        Self.isOwnURL(url, baseURL: config.baseURL)
    }

    /// Static tenant-boundary check shared by `APIClient` and `FileCache` redirect handling.
    public static func isOwnURL(_ url: URL, baseURL: URL) -> Bool {
        guard let host = url.host?.lowercased(),
              let baseHost = baseURL.host?.lowercased(),
              !host.isEmpty,
              host == baseHost else { return false }
        let baseScheme = baseURL.scheme?.lowercased()
        let targetScheme = url.scheme?.lowercased()
        let defaultPort: (String?) -> Int? = { scheme in
            switch scheme {
            case "http": 80
            case "https": 443
            default: nil
            }
        }
        let originMatches: Bool
        if targetScheme == baseScheme {
            let basePort = baseURL.port ?? defaultPort(baseScheme)
            let targetPort = url.port ?? defaultPort(targetScheme)
            originMatches = basePort == targetPort
        } else if baseScheme == "http" && targetScheme == "https" {
            let baseIsDefault = baseURL.port == nil || baseURL.port == 80
            let targetIsDefault = url.port == nil || url.port == 443
            originMatches = (baseIsDefault && targetIsDefault) || url.port == baseURL.port
        } else {
            originMatches = false
        }
        guard originMatches else { return false }

        if normalizedPathPrefix(of: baseURL).isEmpty { return true }
        // Judge the path as it is sent, not as it normalizes: URLSession keeps `/r/bob/..%2Falice/x` as written, so a
        // relay routing on the raw path hands it to bob although it normalizes into alice. A path whose meaning depends
        // on who decodes it (any dot-segment, encoded or not) is never ours.
        let target = decodedPathSegments(of: url)
        let isAmbiguous = target.contains { segment in
            segment.split(whereSeparator: { $0 == "/" || $0 == "\\" }).contains { $0 == "." || $0 == ".." }
        }
        guard !isAmbiguous else { return false }
        var base = decodedPathSegments(of: baseURL)
        while base.last == "" { base.removeLast() }
        return target.starts(with: base)
    }

    /// Path segments split on the literal `/` of the encoded path, then percent-decoded: an encoded `%2F` stays inside
    /// its segment and empty segments are kept, so `//r/alice` and `/r%2Falice` do not look like `/r/alice`.
    private static func decodedPathSegments(of url: URL) -> [String] {
        url.absoluteURL.path(percentEncoded: true).split(separator: "/", omittingEmptySubsequences: false)
            .dropFirst().map { $0.removingPercentEncoding ?? String($0) }
    }

    /// Normalizes a URL's path by standardizing dot-segments (including percent-decoded `.` / `..` / `%2f`)
    /// and stripping trailing slashes. Returns `""` for root (`/` or empty).
    public static func normalizedPathPrefix(of url: URL) -> String {
        let raw = url.standardized.path
        var stack: [Substring] = []
        for segment in raw.split(separator: "/", omittingEmptySubsequences: true) {
            if segment == "." { continue }
            if segment == ".." {
                if !stack.isEmpty { stack.removeLast() }
                continue
            }
            stack.append(segment)
        }
        guard !stack.isEmpty else { return "" }
        return "/" + stack.joined(separator: "/")
    }

    public func get<T: Decodable>(_ path: String, query: [String: String] = [:], as type: T.Type = T.self) async throws -> T {
        try await send(request(url(path, query: query)))
    }

    public func post<T: Decodable>(_ path: String, json: [String: JSONValue] = [:], as type: T.Type = T.self) async throws -> T {
        var r = request(url(path), method: "POST")
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = try AXJSON.encoder.encode(json)
        return try await send(r)
    }

    /// Sanitizes an untrusted filename for the `X-File-Name` HTTP header (strips traversal, control characters, and slashes).
    public static func sanitizedUploadFileNameHeader(_ fileName: String) -> String {
        let cleanName = FileCache.sanitizeFileName(fileName)
        let noControl = String(cleanName.unicodeScalars.filter { $0.value >= 0x20 && $0.value != 0x7F && !(0x80...0x9F).contains($0.value) })
        let base = noControl.isEmpty ? "file" : noControl
        let allowed = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/\\"))
        return base.addingPercentEncoding(withAllowedCharacters: allowed) ?? "file"
    }

    public func upload<T: Decodable>(_ path: String, data: Data, contentType: String, fileName: String, headers: [String: String] = [:], as type: T.Type = T.self) async throws -> T {
        var r = request(url(path), method: "POST")
        r.setValue(contentType, forHTTPHeaderField: "Content-Type")
        r.setValue(Self.sanitizedUploadFileNameHeader(fileName), forHTTPHeaderField: "X-File-Name")
        for (k, v) in headers { r.setValue(v, forHTTPHeaderField: k) }
        r.httpBody = data
        r.timeoutInterval = 120
        return try await send(r)
    }

    public func data(_ ref: String) async throws -> Data {
        let r = try downloadRequest(for: ref)
        let (data, response) = try await perform(r, allowExternalRedirect: true)
        try check(response, data)
        return data
    }

    /// Builds a GET request for a server-relative or external file reference, attaching device credentials
    /// strictly when the resolved URL targets this paired server.
    public func downloadRequest(for ref: String, timeout: TimeInterval = 300) throws -> URLRequest {
        guard let u = resolve(ref) else { throw APIError.notFound }
        var r = isOwnURL(u) ? request(u) : URLRequest(url: u)
        r.timeoutInterval = timeout
        return r
    }

    /// Validates an HTTP response using the client's standard status mapping.
    public func validateResponse(_ response: URLResponse, data: Data = Data()) throws {
        try check(response, data)
    }

    /// Underlying URLSession used for streaming file downloads. It knows nothing about this server's tenant boundary:
    /// send authenticated requests through `perform(_:)` instead.
    public var urlSession: URLSession { session }

    public func view<T: Decodable>(_ name: String, query: [String: String] = [:], as type: T.Type = T.self) async throws -> T {
        let env: ViewEnvelope<T> = try await get("views/\(name)", query: query)
        return env.data
    }

    public func action<T: Decodable>(_ view: String, _ action: String, _ body: [String: JSONValue] = [:], as type: T.Type = T.self) async throws -> T {
        let env: ViewEnvelope<T> = try await post("views/\(view)/\(action)", json: body)
        return env.data
    }

    public func dictate(_ bytes: Data, contentType: String = "audio/mp4") async throws -> DictationAnswer {
        var r = request(url("dictation"), method: "POST")
        r.setValue(contentType, forHTTPHeaderField: "Content-Type")
        r.httpBody = bytes
        r.timeoutInterval = 120
        return try await send(r)
    }

    /// Sends `r` and returns the raw response. A redirect out of this server's origin + path prefix is refused, or
    /// followed without credentials when `allowExternalRedirect` is set.
    public func perform(_ r: URLRequest, allowExternalRedirect: Bool = false) async throws -> (Data, URLResponse) {
        let delegate = allowExternalRedirect ? downloadRedirectDelegate : apiRedirectDelegate
        do { return try await session.data(for: r, delegate: delegate) }
        catch let e as URLError { throw Self.mapURLError(e) }
    }

    static func mapURLError(_ e: URLError) -> Error {
        if [.notConnectedToInternet, .cannotFindHost, .cannotConnectToHost, .timedOut, .networkConnectionLost, .dnsLookupFailed].contains(e.code) {
            return APIError.offline
        }
        // A cancelled call (pull-to-refresh let go, screen closed) is not a failure to show: callers ignore CancellationError.
        if e.code == .cancelled { return CancellationError() }
        return e
    }

    func send<T: Decodable>(_ r: URLRequest) async throws -> T {
        let (data, response) = try await perform(r)
        try check(response, data)
        do { return try AXJSON.decoder.decode(T.self, from: data) }
        catch { throw APIError.decoding(String(describing: error)) }
    }

    func check(_ response: URLResponse, _ data: Data) throws {
        try Self.mapHTTPResponse(response, data: data)
    }

    static func mapHTTPResponse(_ response: URLResponse, data: Data) throws {
        guard let http = response as? HTTPURLResponse else { return }
        switch http.statusCode {
        case 200..<300: return
        case 401:
            // A proxy (Cloudflare Access) answers 401 with an HTML page: that is not our device token being revoked.
            let type = (http.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased()
            if type.contains("html") { throw APIError.server(status: 401, code: "proxy", message: "중간 서버가 막았어요. 네트워크(Tailscale, Cloudflare)를 확인해 주세요.") }
            throw APIError.unauthorized
        case 404: throw APIError.notFound
        case 410: throw APIError.gone
        case 423:
            let body = try? AXJSON.decoder.decode(JSONValue.self, from: data)
            throw APIError.locked(retryAfter: body?["retryAfterSec"]?.int ?? 900)
        case 429: throw APIError.rateLimited
        default:
            let body = try? AXJSON.decoder.decode(JSONValue.self, from: data)
            let code = body?["error"]?.string ?? body?["error"]?["code"]?.string ?? body?["code"]?.string
            let message = body?["message"]?.string ?? body?["error"]?["message"]?.string ?? body?["detail"]?.string
            throw APIError.server(status: http.statusCode, code: code, message: message)
        }
    }
}

public struct ViewEnvelope<T: Decodable>: Decodable {
    public var data: T

    private enum CodingKeys: String, CodingKey { case data }

    public init(data: T) {
        self.data = data
    }

    public init(from decoder: Decoder) throws {
        if let container = try? decoder.container(keyedBy: CodingKeys.self),
           container.contains(.data),
           (try? container.decodeNil(forKey: .data)) != true {
            self.data = try container.decode(T.self, forKey: .data)
        } else {
            self.data = try T(from: decoder)
        }
    }
}

public struct DictationAnswer: Decodable, Sendable {
    public var text: String?
    public var message: String?
}

public struct OKResponse: Decodable, Sendable {
    public var ok: Bool?
    public var seq: Int?
    public var duplicate: Bool?
    public var state: String?
    public var reply: String?
    public var answer: String?
    public var token: String?
    public var changed: Bool?
}

import Foundation
import Security

public struct PairLink: Equatable, Sendable {
    public var baseURL: URL
    public var nonce: String
    public var code: String?
    public var accessClientId: String?
    public var accessClientSecret: String?

    public init(
        baseURL: URL,
        nonce: String,
        code: String? = nil,
        accessClientId: String? = nil,
        accessClientSecret: String? = nil
    ) {
        self.baseURL = baseURL
        self.nonce = nonce
        self.code = code
        self.accessClientId = accessClientId
        self.accessClientSecret = accessClientSecret
    }

    /// Validates that `url` uses strictly `http` or `https` and carries a non-empty host.
    public static func isValidHTTPURL(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = url.host,
              !host.isEmpty else { return false }
        return true
    }

    /// `axstudio://pair?u=<baseUrl>&n=<nonce>&c=<code>` (or the same query on an https link).
    public init?(string: String) {
        guard let comps = URLComponents(string: string.trimmingCharacters(in: .whitespacesAndNewlines)) else { return nil }
        let items = Dictionary((comps.queryItems ?? []).map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { $1 })
        guard let u = items["u"], let url = URL(string: u), Self.isValidHTTPURL(url), let n = items["n"], !n.isEmpty else { return nil }
        baseURL = url; nonce = n; code = items["c"].flatMap { $0.isEmpty ? nil : $0 }
        accessClientId = items["ci"].flatMap { $0.isEmpty ? nil : $0 }
        accessClientSecret = items["cs"].flatMap { $0.isEmpty ? nil : $0 }
    }

    /// Best-effort transport classification for UI badges (`tailscale`, `relay`, or `local`).
    public var detectedMode: RemoteConnectionMode {
        Self.classifyURL(baseURL)
    }

    public static func classifyURL(_ url: URL) -> RemoteConnectionMode {
        let host = (url.host() ?? "").lowercased()
        if host.hasSuffix(".ts.net") || isTailscaleCGNAT(host) {
            return .tailscale
        }
        return .relay
    }

    public static func isTailscaleCGNAT(_ host: String) -> Bool {
        let parts = host.split(separator: ".").compactMap { Int($0) }
        guard parts.count == 4, parts[0] == 100 else { return false }
        return (64...127).contains(parts[1])
    }
}

public enum Pairing {
    struct Reply: Decodable { var deviceId: String?; var deviceName: String?; var baseUrl: String?; var token: String?; var error: String?; var attemptsLeft: Int? }

    public enum Failure: Error, LocalizedError {
        case wrongCode(attemptsLeft: Int?), expired, unreachable, bad
        public var errorDescription: String? {
            switch self {
            case .wrongCode(let n): n.map { "코드가 틀렸어요. \($0)번 남았어요." } ?? "코드가 틀렸어요."
            case .expired: "연결 링크가 만료됐어요. 맥에서 새로 만들어 주세요."
            case .unreachable: "서버에 닿지 않아요. 데몬 또는 릴레이 연결을 확인해 주세요."
            case .bad: "연결하지 못했어요."
            }
        }
    }

    public static func pair(_ link: PairLink, code: String, session: URLSession = .shared) async throws -> ServerConfig {
        guard PairLink.isValidHTTPURL(link.baseURL) else { throw Failure.bad }
        var r = URLRequest(url: link.baseURL.appending(path: "m/p/\(link.nonce)/app"))
        r.httpMethod = "POST"
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.setValue(AppIdentity.version, forHTTPHeaderField: "X-App-Version")
        r.setValue(AppIdentity.platform, forHTTPHeaderField: "X-App-Platform")
        r.httpBody = try JSONEncoder().encode(["code": code])
        ServerConfig(baseURL: link.baseURL, token: "", deviceId: "", deviceName: "", accessClientId: link.accessClientId, accessClientSecret: link.accessClientSecret).applyAccess(to: &r)
        r.timeoutInterval = 20
        let redirectDelegate = APIRedirectDelegate(baseURL: link.baseURL, blockExternal: true)
        let data: Data, response: URLResponse
        do { (data, response) = try await session.data(for: r, delegate: redirectDelegate) } catch { throw Failure.unreachable }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let reply = try? JSONDecoder().decode(Reply.self, from: data)
        switch status {
        case 200:
            guard let token = reply?.token, !token.isEmpty, let id = reply?.deviceId, !id.isEmpty else { throw Failure.bad }
            let base: URL
            if let rawBase = reply?.baseUrl, !rawBase.isEmpty {
                guard let candidate = URL(string: rawBase), PairLink.isValidHTTPURL(candidate) else {
                    throw Failure.bad
                }
                if link.baseURL.scheme?.lowercased() == "https", candidate.scheme?.lowercased() != "https" {
                    throw Failure.bad
                }
                base = candidate
            } else {
                base = link.baseURL
            }
            return ServerConfig(baseURL: base, token: token, deviceId: id, deviceName: reply?.deviceName ?? "기기",
                                accessClientId: link.accessClientId, accessClientSecret: link.accessClientSecret)
        case 403: throw Failure.wrongCode(attemptsLeft: reply?.attemptsLeft)
        case 410: throw Failure.expired
        default: throw Failure.bad
        }
    }
}

/// Keychain storage of the server config, shared with the widgets through the keychain access group.
public enum CredentialStore {
    static let service = "dev.axstudio.v1"
    static let account = "server"

    static var accessGroup: String? {
        Bundle.main.object(forInfoDictionaryKey: "AXKeychainGroup") as? String
    }

    static func query() -> [String: Any] {
        var q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
        if let g = accessGroup, !g.isEmpty, !g.contains("$(") { q[kSecAttrAccessGroup as String] = g }
        return q
    }

    #if os(macOS)
    /// Mac: the app's own sandbox container (other apps can't read it). The keychain would prompt after every
    /// re-signed build, which blocks the app at launch.
    static var fileURL: URL? {
        guard let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?.appending(path: "AXDevStudio", directoryHint: .isDirectory) else { return nil }
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        return dir.appending(path: "server.json")
    }

    public static func load() -> ServerConfig? {
        guard let url = fileURL, let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(ServerConfig.self, from: data)
    }

    @discardableResult
    public static func save(_ config: ServerConfig) -> Bool {
        guard let url = fileURL else { return false }
        return save(config, to: url)
    }

    @discardableResult
    static func save(_ config: ServerConfig, to url: URL) -> Bool {
        guard let data = try? JSONEncoder().encode(config) else { return false }
        let fm = FileManager.default
        let dir = url.deletingLastPathComponent()
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let tmpURL = dir.appending(path: ".\(url.lastPathComponent).\(UUID().uuidString).tmp")
        var moved = false
        defer {
            if !moved { try? fm.removeItem(at: tmpURL) }
        }
        guard fm.createFile(atPath: tmpURL.path, contents: data, attributes: [.posixPermissions: 0o600]) else {
            return false
        }
        if rename(tmpURL.path, url.path) == 0 {
            moved = true
            return true
        }
        do {
            _ = try fm.replaceItemAt(url, withItemAt: tmpURL)
            moved = true
            return true
        } catch {
            return false
        }
    }

    public static func clear() { if let url = fileURL { try? FileManager.default.removeItem(at: url) } }
    #else
    public static func load() -> ServerConfig? {
        var q = query()
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        var status = SecItemCopyMatching(q as CFDictionary, &out)
        if status != errSecSuccess {
            // Unsigned or differently signed builds (tests, previews) have no access group.
            q.removeValue(forKey: kSecAttrAccessGroup as String)
            status = SecItemCopyMatching(q as CFDictionary, &out)
        }
        guard status == errSecSuccess, let data = out as? Data else { return simulatorFallback() }
        return try? JSONDecoder().decode(ServerConfig.self, from: data)
    }

    private static func upsertKeychain(query base: [String: Any], data: Data) -> OSStatus {
        let updateAttrs: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        var status = SecItemUpdate(base as CFDictionary, updateAttrs as CFDictionary)
        if status == errSecItemNotFound {
            var add = base
            add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            status = SecItemAdd(add as CFDictionary, nil)
        }
        return status
    }

    @discardableResult
    public static func save(_ config: ServerConfig) -> Bool {
        guard let data = try? JSONEncoder().encode(config) else { return false }
        var q = query()
        var status = upsertKeychain(query: q, data: data)
        if status != errSecSuccess {
            q.removeValue(forKey: kSecAttrAccessGroup as String)
            status = upsertKeychain(query: q, data: data)
        }
        #if targetEnvironment(simulator)
        // Unsigned simulator builds have no keychain entitlement; keep the dev token in defaults there only.
        if status != errSecSuccess { UserDefaults.standard.set(data, forKey: fallbackKey); return true }
        #endif
        return status == errSecSuccess
    }

    static let fallbackKey = "ax.studio.server.sim"

    static func simulatorFallback() -> ServerConfig? {
        #if targetEnvironment(simulator)
        if let d = UserDefaults.standard.data(forKey: fallbackKey) { return try? JSONDecoder().decode(ServerConfig.self, from: d) }
        #endif
        return nil
    }

    public static func clear() {
        UserDefaults.standard.removeObject(forKey: fallbackKey)
        SecItemDelete(query() as CFDictionary)
        var q = query()
        q.removeValue(forKey: kSecAttrAccessGroup as String)
        SecItemDelete(q as CFDictionary)
    }
    #endif
}

import CryptoKit
import Foundation

/// Policy controlling single-file size limits, total disk budget, and TTL for cached viewer files.
public struct FileCachePolicy: Hashable, Sendable {
    /// Reject downloads larger than this many bytes (default: 150 MB).
    public var maxSingleFileBytes: Int64
    /// Total on-disk cache budget before least-recently-used entries are evicted (default: 300 MB).
    public var maxTotalCacheBytes: Int64
    /// Maximum age of cached entries before they expire (default: 7 days).
    public var maxAgeSeconds: TimeInterval

    public init(
        maxSingleFileBytes: Int64 = 150 * 1_048_576,
        maxTotalCacheBytes: Int64 = 300 * 1_048_576,
        maxAgeSeconds: TimeInterval = 7 * 24 * 3600
    ) {
        let single = max(1, maxSingleFileBytes)
        self.maxSingleFileBytes = single
        // Total budget must hold at least one maximum-size file so a newly stored file never evicts itself.
        self.maxTotalCacheBytes = max(single, maxTotalCacheBytes)
        self.maxAgeSeconds = max(1, maxAgeSeconds)
    }

    public static let `default` = FileCachePolicy()
}

/// Live streaming download progress reported while fetching a file into `FileCache`.
public struct FileDownloadProgress: Hashable, Sendable {
    public var receivedBytes: Int64
    public var expectedBytes: Int64?

    public init(receivedBytes: Int64, expectedBytes: Int64? = nil) {
        self.receivedBytes = receivedBytes
        self.expectedBytes = expectedBytes
    }

    /// 0.0...1.0 when `expectedBytes` is known and positive; nil for indeterminate streams.
    public var fraction: Double? {
        guard let expectedBytes, expectedBytes > 0 else { return nil }
        return min(1.0, max(0.0, Double(receivedBytes) / Double(expectedBytes)))
    }
}

/// Summary of the on-disk viewer cache.
public struct FileCacheStats: Hashable, Sendable {
    public var fileCount: Int
    public var totalBytes: Int64

    public init(fileCount: Int, totalBytes: Int64) {
        self.fileCount = fileCount
        self.totalBytes = totalBytes
    }
}

/// Errors produced while caching or streaming files for `FileViewer`.
public enum FileCacheError: Error, LocalizedError, Equatable, Sendable {
    case fileTooLarge(actualBytes: Int64?, limitBytes: Int64)
    case invalidSource
    case missingClient
    case writeFailed(String)

    public var errorDescription: String? {
        switch self {
        case .fileTooLarge(let actual, let limit):
            let limitStr = ByteCountFormatter.string(fromByteCount: limit, countStyle: .file)
            if let actual {
                let actualStr = ByteCountFormatter.string(fromByteCount: actual, countStyle: .file)
                return "파일 크기(\(actualStr))가 제한(\(limitStr))을 넘어서 열 수 없어요."
            }
            return "파일이 너무 커서 열 수 없어요 (최대 \(limitStr))."
        case .invalidSource:
            return "파일 경로가 올바르지 않아요."
        case .missingClient:
            return "서버에 연결되지 않았어요."
        case .writeFailed(let detail):
            return "파일을 저장하지 못했어요: \(detail)"
        }
    }
}

/// Disk cache + streaming downloader for `FileViewer`.
///
/// Layout: `<root>/<sha256(key)>/<sanitizedFileName>`.
/// Each cache key owns its own hashed directory so duplicate filenames never overwrite one another,
/// while preserving the real file extension required by QuickLook, PDFKit, and AVKit.
public actor FileCache {
    public static let shared = FileCache()

    public nonisolated let rootURL: URL
    public let policy: FileCachePolicy
    private let fm = FileManager.default
    private let now: @Sendable () -> Date
    /// Keys currently open in an active viewer (protected from LRU eviction while displayed).
    private var pinnedHashes: [String: Int] = [:]
    /// Monotonically incremented by `clearAll(force: true)` so in-flight downloads never recreate cache after unpair.
    private var purgeGeneration: UInt64 = 0
    /// Every active streaming downloader (coalesced or not) so `clearAll(force: true)` aborts all transfers immediately.
    private var activeDownloaders: [UUID: StreamingFileDownloader] = [:]
    /// Coalesced downloads keyed by scoped cache key, fanning progress out to all waiters and supporting per-waiter cancellation.
    private var coalesced: [String: CoalescedEntry] = [:]
    /// Pooled `URLSession`s keyed by `(allowsExpensive, allowsConstrained)` (plus custom `protocolClasses` signature for tests)
    /// so repeated downloads reuse HTTP/2 connections instead of allocating and invalidating a session per file.
    private var sessionPool: [SessionPoolKey: PooledDownloadSession] = [:]

    private struct SessionPoolKey: Hashable {
        var allowsExpensive: Bool
        var allowsConstrained: Bool
        var protocolSignature: String
    }

    private final class PooledDownloadSession {
        let session: URLSession
        let delegate: PooledDownloadSessionDelegate
        init(configuration: URLSessionConfiguration) {
            let del = PooledDownloadSessionDelegate()
            self.delegate = del
            self.session = URLSession(configuration: configuration, delegate: del, delegateQueue: nil)
        }
    }

    private func pooledSession(
        for sourceSession: URLSession,
        allowsExpensive: Bool,
        allowsConstrained: Bool
    ) -> PooledDownloadSession {
        let sig = (sourceSession.configuration.protocolClasses ?? [])
            .map { NSStringFromClass($0) }
            .joined(separator: ",")
        let key = SessionPoolKey(
            allowsExpensive: allowsExpensive,
            allowsConstrained: allowsConstrained,
            protocolSignature: sig
        )
        if let existing = sessionPool[key] {
            return existing
        }
        let cfg = sourceSession.configuration
        cfg.urlCache = nil
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.allowsExpensiveNetworkAccess = allowsExpensive
        cfg.allowsConstrainedNetworkAccess = allowsConstrained
        let created = PooledDownloadSession(configuration: cfg)
        sessionPool[key] = created
        return created
    }

    /// Number of pooled `URLSession` instances currently held (exposed for unit tests).
    internal var pooledSessionCount: Int { sessionPool.count }

    private struct CoalescedWaiter {
        var continuation: CheckedContinuation<URL, Error>
        var onProgress: (@Sendable (FileDownloadProgress) -> Void)?
    }

    private final class CoalescedEntry {
        let id = UUID()
        let maxBytes: Int64
        let allowsExpensive: Bool
        let allowsConstrained: Bool
        var task: Task<Void, Never>?
        var waiters: [UUID: CoalescedWaiter] = [:]
        var lastProgress: FileDownloadProgress?

        init(maxBytes: Int64, allowsExpensive: Bool, allowsConstrained: Bool) {
            self.maxBytes = maxBytes
            self.allowsExpensive = allowsExpensive
            self.allowsConstrained = allowsConstrained
        }
    }

    public init(
        rootURL: URL? = nil,
        policy: FileCachePolicy = .default,
        now: @escaping @Sendable () -> Date = { .now }
    ) {
        if let rootURL {
            self.rootURL = rootURL
        } else {
            let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
                ?? FileManager.default.temporaryDirectory
            self.rootURL = base.appendingPathComponent("ax-file-viewer", isDirectory: true)
        }
        self.policy = policy
        self.now = now
    }

    // MARK: - Path & Sanitization

    /// Sanitizes an untrusted filename so it cannot traverse directories, stays within filesystem limits,
    /// and preserves its file extension for native viewers.
    public static func sanitizeFileName(_ raw: String) -> String {
        let last = (raw as NSString).lastPathComponent
        let cleaned = last
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "\\", with: "_")
            .replacingOccurrences(of: "\0", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)

        // Strip leading dots to avoid hidden/dot-traversal names like "." or ".."
        let stripped = String(cleaned.drop(while: { $0 == "." }))
        guard !stripped.isEmpty else { return "file" }

        let ns = stripped as NSString
        let ext = ns.pathExtension
        let stem = ns.deletingPathExtension
        let maxTotal = 120
        if stripped.count <= maxTotal { return stripped }

        if !ext.isEmpty && ext.count <= 16 {
            let maxStem = max(1, maxTotal - ext.count - 1)
            return "\(String(stem.prefix(maxStem))).\(ext)"
        }
        return String(stripped.prefix(maxTotal))
    }

    /// Deterministic lowercase hex SHA-256 key hash used as a per-file subdirectory name.
    public static func keyHash(_ key: String) -> String {
        let digest = SHA256.hash(data: Data(key.utf8))
        return digest.prefix(16).map { String(format: "%02x", $0) }.joined()
    }

    public func cacheDirectory(forKey key: String) -> URL {
        rootURL.appendingPathComponent(Self.keyHash(key), isDirectory: true)
    }

    public func cacheURL(forKey key: String, fileName: String) -> URL {
        cacheDirectory(forKey: key).appendingPathComponent(Self.sanitizeFileName(fileName), isDirectory: false)
    }

    /// Scopes server-backed keys by server origin (`scheme://host:port`), normalized base path prefix (e.g. `/r/alice`),
    /// and `deviceId` so switching servers or sharing a path-based Cloud Relay host never collides in disk cache or in-flight dedupe.
    public nonisolated static func scopedKey(for descriptor: FileDescriptor, client: APIClient?) -> String {
        switch descriptor.source {
        case .remote, .macFile:
            guard let config = client?.config else { return descriptor.id }
            let base = config.baseURL
            let scheme = base.scheme?.lowercased() ?? "http"
            let host = base.host?.lowercased() ?? ""
            let port = DevBrowserNavigationPolicy.effectivePort(for: base).map(String.init) ?? ""
            let pathPrefix = APIClient.normalizedPathPrefix(of: base)
            return "\(scheme)://\(host):\(port)\(pathPrefix)|\(config.deviceId)|\(descriptor.id)"
        case .local, .data:
            return descriptor.id
        }
    }

    /// Pins a cache key so LRU eviction will not delete files currently open in `FileViewer` / `AVPlayer` / `QuickLook`.
    public func pin(key: String) {
        let h = Self.keyHash(key)
        pinnedHashes[h, default: 0] += 1
    }

    /// Releases a previously pinned cache key.
    public func unpin(key: String) {
        let h = Self.keyHash(key)
        guard let count = pinnedHashes[h] else { return }
        if count <= 1 { pinnedHashes.removeValue(forKey: h) } else { pinnedHashes[h] = count - 1 }
    }

    /// Atomically unpins an old key and pins a new key in a single actor turn (preserves ordering).
    public func repin(old: String?, new: String?) {
        if let old { unpin(key: old) }
        if let new { pin(key: new) }
    }

    // MARK: - Lookup & Storage

    /// Returns the cached local URL if it exists and is within TTL.
    /// Set `touch: false` for passive lookups (e.g. thumbnail rendering while scrolling) so TTL/LRU are not artificially extended.
    public func cachedURL(forKey key: String, fileName: String, touch: Bool = true) -> URL? {
        let url = cacheURL(forKey: key, fileName: fileName)
        guard fm.fileExists(atPath: url.path) else { return nil }

        let current = now()
        let h = Self.keyHash(key)
        if pinnedHashes[h] == nil,
           let attrs = try? fm.attributesOfItem(atPath: url.path),
           let mod = attrs[.modificationDate] as? Date,
           current.timeIntervalSince(mod) > policy.maxAgeSeconds {
            // Remove only the expired file (never the directory) so any concurrent `.part` download in it stays intact.
            try? fm.removeItem(at: url)
            return nil
        }
        if touch {
            // Touch modification date so LRU eviction keeps recently opened files.
            try? fm.setAttributes([.modificationDate: current], ofItemAtPath: url.path)
        }
        return url
    }

    /// Writes in-memory bytes atomically into the cache, enforcing size limits and LRU budget.
    @discardableResult
    public func store(data: Data, forKey key: String, fileName: String) throws -> URL {
        let size = Int64(data.count)
        guard size <= policy.maxSingleFileBytes else {
            throw FileCacheError.fileTooLarge(actualBytes: size, limitBytes: policy.maxSingleFileBytes)
        }
        let dir = cacheDirectory(forKey: key)
        let dest = cacheURL(forKey: key, fileName: fileName)
        do {
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            let part = dir.appendingPathComponent(".\(UUID().uuidString).part")
            try data.write(to: part, options: .atomic)
            try replaceItem(at: dest, with: part)
            try? fm.setAttributes([.modificationDate: now()], ofItemAtPath: dest.path)
        } catch let e as FileCacheError {
            throw e
        } catch {
            throw FileCacheError.writeFailed(error.localizedDescription)
        }
        evictIfNeeded(protectingKey: key)
        return dest
    }

    /// Moves a temporary file atomically into the cache, enforcing size limits and LRU budget.
    @discardableResult
    public func storeFile(at tempURL: URL, forKey key: String, fileName: String, maxBytes: Int64? = nil) throws -> URL {
        let limit = min(policy.maxSingleFileBytes, maxBytes ?? policy.maxSingleFileBytes)
        let size = fileSize(at: tempURL)
        guard size <= limit else {
            try? fm.removeItem(at: tempURL)
            throw FileCacheError.fileTooLarge(actualBytes: size, limitBytes: limit)
        }
        let dir = cacheDirectory(forKey: key)
        let dest = cacheURL(forKey: key, fileName: fileName)
        do {
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            try replaceItem(at: dest, with: tempURL)
            try? fm.setAttributes([.modificationDate: now()], ofItemAtPath: dest.path)
        } catch {
            try? fm.removeItem(at: tempURL)
            throw FileCacheError.writeFailed(error.localizedDescription)
        }
        evictIfNeeded(protectingKey: key)
        return dest
    }

    /// Removes one cached entry by key.
    public func evict(key: String) {
        try? fm.removeItem(at: cacheDirectory(forKey: key))
    }

    /// Aborts in-flight downloads, clears coalesced/pinned in-memory state, and purges cached files on server switch.
    public func resetForServerSwitch() {
        clearAll(force: true)
    }

    /// Removes cached files. When `force` is false (user "캐시 비우기"), keeps pinned open files and active downloads;
    /// when `force` is true (e.g. `AppStore.unpair()`), cancels ALL active downloads, bumps `purgeGeneration`,
    /// clears pins, and purges `rootURL` completely.
    public func clearAll(force: Bool = false) {
        if force {
            purgeGeneration &+= 1
            let active = Array(activeDownloaders.values)
            activeDownloaders.removeAll()
            for d in active { d.abortForPurge() }

            let entries = Array(coalesced.values)
            coalesced.removeAll()
            for entry in entries {
                entry.task?.cancel()
                for waiter in entry.waiters.values {
                    waiter.continuation.resume(throwing: CancellationError())
                }
                entry.waiters.removeAll()
            }
            pinnedHashes.removeAll()
            try? fm.removeItem(at: rootURL)
            return
        }
        guard let subdirs = try? fm.contentsOfDirectory(at: rootURL, includingPropertiesForKeys: nil) else { return }
        let current = now()
        for dir in subdirs {
            let hash = dir.lastPathComponent
            if pinnedHashes[hash] != nil { continue }
            let items = (try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
            let hasActivePart = items.contains { item in
                guard item.lastPathComponent.hasSuffix(".part") else { return false }
                let mod = (try? item.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                return current.timeIntervalSince(mod) <= 3600
            }
            if hasActivePart { continue }
            try? fm.removeItem(at: dir)
        }
        if (try? fm.contentsOfDirectory(atPath: rootURL.path).isEmpty) == true {
            try? fm.removeItem(at: rootURL)
        }
    }

    /// Returns current file count and total byte size of the cache.
    public func stats() -> FileCacheStats {
        let entries = scanEntries()
        let total = entries.reduce(Int64(0)) { $0 + $1.size }
        return FileCacheStats(fileCount: entries.count, totalBytes: total)
    }

    /// Evicts expired entries, stale `.part` files, and least-recently-used entries over `maxTotalCacheBytes`.
    /// Active `.part` directories, pinned keys, and `protectingKey` are never removed.
    public func evictIfNeeded(protectingKey: String? = nil) {
        let current = now()
        let protectedHash = protectingKey.map(Self.keyHash)
        guard let subdirs = try? fm.contentsOfDirectory(at: rootURL, includingPropertiesForKeys: nil) else { return }

        struct Entry {
            var dir: URL
            var hash: String
            var size: Int64
            var modified: Date
            var hasActivePart: Bool
        }

        var kept: [Entry] = []
        for dir in subdirs {
            let hash = dir.lastPathComponent
            guard let items = try? fm.contentsOfDirectory(
                at: dir,
                includingPropertiesForKeys: [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey]
            ) else {
                try? fm.removeItem(at: dir)
                continue
            }
            var dirSize: Int64 = 0
            var newest: Date = .distantPast
            var liveFiles = 0
            var hasActivePart = false

            for item in items {
                let name = item.lastPathComponent
                let vals = try? item.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey])
                let mod = vals?.contentModificationDate ?? .distantPast
                if name.hasSuffix(".part") {
                    // Clean up orphaned partial downloads older than 1 hour; protect active in-flight ones.
                    if current.timeIntervalSince(mod) > 3600 {
                        try? fm.removeItem(at: item)
                    } else {
                        hasActivePart = true
                    }
                    continue
                }
                if hash != protectedHash, pinnedHashes[hash] == nil, current.timeIntervalSince(mod) > policy.maxAgeSeconds {
                    try? fm.removeItem(at: item)
                    continue
                }
                liveFiles += 1
                dirSize += Int64(vals?.fileSize ?? 0)
                if mod > newest { newest = mod }
            }

            if liveFiles == 0 {
                if !hasActivePart && pinnedHashes[hash] == nil && hash != protectedHash,
                   (try? fm.contentsOfDirectory(atPath: dir.path).isEmpty) == true {
                    try? fm.removeItem(at: dir)
                }
            } else {
                kept.append(Entry(dir: dir, hash: hash, size: dirSize, modified: newest, hasActivePart: hasActivePart))
            }
        }

        var total = kept.reduce(Int64(0)) { $0 + $1.size }
        guard total > policy.maxTotalCacheBytes else { return }

        // Oldest modification date first (LRU), skipping protected, pinned, or actively downloading directories.
        kept.sort { $0.modified < $1.modified }
        for entry in kept {
            guard total > policy.maxTotalCacheBytes else { break }
            if entry.hasActivePart || entry.hash == protectedHash || pinnedHashes[entry.hash] != nil { continue }
            try? fm.removeItem(at: entry.dir)
            total -= entry.size
        }
    }

    // MARK: - Streaming Fetch

    /// Resolves any `FileDescriptor` to a local file URL, streaming remote files to disk with live progress
    /// and cancellation support.
    public func resolve(
        _ descriptor: FileDescriptor,
        client: APIClient?,
        forceRefresh: Bool = false,
        maxBytesOverride: Int64? = nil,
        allowsExpensiveNetworkAccess: Bool = true,
        allowsConstrainedNetworkAccess: Bool = true,
        onProgress: (@Sendable (FileDownloadProgress) -> Void)? = nil
    ) async throws -> URL {
        let limit = min(policy.maxSingleFileBytes, maxBytesOverride ?? policy.maxSingleFileBytes)
        let key = Self.scopedKey(for: descriptor, client: client)

        switch descriptor.source {
        case .local(let url):
            guard fm.fileExists(atPath: url.path) else { throw APIError.notFound }
            return url

        case .data(let data):
            if !forceRefresh, let hit = cachedURL(forKey: key, fileName: descriptor.name) {
                return hit
            }
            return try store(data: data, forKey: key, fileName: descriptor.name)

        case .remote(let ref):
            if !forceRefresh, let hit = cachedURL(forKey: key, fileName: descriptor.name) {
                return hit
            }
            if let expected = descriptor.size, expected > limit {
                throw FileCacheError.fileTooLarge(actualBytes: expected, limitBytes: limit)
            }
            guard let client else { throw FileCacheError.missingClient }
            let startGen = purgeGeneration
            let request = try client.downloadRequest(for: ref)
            return try await coalescedDownload(
                key: key,
                coalescable: !forceRefresh,
                maxBytes: limit,
                expectedSize: descriptor.size,
                allowsExpensive: allowsExpensiveNetworkAccess,
                allowsConstrained: allowsConstrainedNetworkAccess,
                onProgress: onProgress
            ) { fanProgress in
                try await self.streamToCache(
                    request: request,
                    session: client.urlSession,
                    baseURL: client.config.baseURL,
                    validate: { try client.validateResponse($0, data: $1) },
                    key: key,
                    fileName: descriptor.name,
                    maxBytes: limit,
                    expectedGeneration: startGen,
                    allowsExpensiveNetworkAccess: allowsExpensiveNetworkAccess,
                    allowsConstrainedNetworkAccess: allowsConstrainedNetworkAccess,
                    onProgress: fanProgress
                )
            }

        case .macFile(let path):
            if !forceRefresh, let hit = cachedURL(forKey: key, fileName: descriptor.name) {
                return hit
            }
            if let expected = descriptor.size, expected > limit {
                throw FileCacheError.fileTooLarge(actualBytes: expected, limitBytes: limit)
            }
            guard let client else { throw FileCacheError.missingClient }
            let startGen = purgeGeneration
            return try await coalescedDownload(
                key: key,
                coalescable: !forceRefresh,
                maxBytes: limit,
                expectedSize: descriptor.size,
                allowsExpensive: allowsExpensiveNetworkAccess,
                allowsConstrained: allowsConstrainedNetworkAccess,
                onProgress: onProgress
            ) { fanProgress in
                let opened: MacOpenRef = try await client.action("files", "open", ["path": .string(path)])
                if let s = opened.size, Int64(s) > limit {
                    throw FileCacheError.fileTooLarge(actualBytes: Int64(s), limitBytes: limit)
                }
                let request = try client.downloadRequest(for: opened.url)
                // Keep lookup and storage filename consistent so symlinked or renamed responses still hit cache.
                let name = descriptor.name.isEmpty ? opened.name : descriptor.name
                return try await self.streamToCache(
                    request: request,
                    session: client.urlSession,
                    baseURL: client.config.baseURL,
                    validate: { try client.validateResponse($0, data: $1) },
                    key: key,
                    fileName: name,
                    maxBytes: limit,
                    expectedGeneration: startGen,
                    allowsExpensiveNetworkAccess: allowsExpensiveNetworkAccess,
                    allowsConstrainedNetworkAccess: allowsConstrainedNetworkAccess,
                    onProgress: fanProgress
                )
            }
        }
    }

    /// Coalesces concurrent requests for the same cache key (including callers with `onProgress` and
    /// compatible thumbnail prefetches), supports immediate per-waiter cancellation, and clears the slot
    /// synchronously inside the actor on completion so immediate retries never observe a stale failure.
    private func coalescedDownload(
        key: String,
        coalescable: Bool,
        maxBytes: Int64,
        expectedSize: Int64?,
        allowsExpensive: Bool,
        allowsConstrained: Bool,
        onProgress: (@Sendable (FileDownloadProgress) -> Void)?,
        operation: @escaping @Sendable ((@Sendable (FileDownloadProgress) -> Void)?) async throws -> URL
    ) async throws -> URL {
        guard coalescable else { return try await operation(onProgress) }

        if let existing = coalesced[key] {
            let sizeFitsExisting = existing.maxBytes >= maxBytes || (expectedSize != nil && expectedSize! <= existing.maxBytes)
            let netCompatible = (existing.allowsExpensive || !allowsExpensive) && (existing.allowsConstrained || !allowsConstrained)
            if sizeFitsExisting && netCompatible {
                return try await joinCoalesced(entry: existing, key: key, shouldStart: false, onProgress: onProgress, operation: operation)
            } else if sizeFitsExisting {
                // Existing transfer is a constrained prefetch while caller is an explicit user tap:
                // join to avoid duplicating bytes, falling back to an unconstrained transfer if the prefetch fails.
                do {
                    return try await joinCoalesced(entry: existing, key: key, shouldStart: false, onProgress: onProgress, operation: operation)
                } catch is CancellationError {
                    throw CancellationError()
                } catch {
                    return try await operation(onProgress)
                }
            } else {
                return try await operation(onProgress)
            }
        }

        let entry = CoalescedEntry(maxBytes: maxBytes, allowsExpensive: allowsExpensive, allowsConstrained: allowsConstrained)
        coalesced[key] = entry
        return try await joinCoalesced(entry: entry, key: key, shouldStart: true, onProgress: onProgress, operation: operation)
    }

    private func joinCoalesced(
        entry: CoalescedEntry,
        key: String,
        shouldStart: Bool,
        onProgress: (@Sendable (FileDownloadProgress) -> Void)?,
        operation: @escaping @Sendable ((@Sendable (FileDownloadProgress) -> Void)?) async throws -> URL
    ) async throws -> URL {
        let waiterID = UUID()
        let entryID = entry.id
        if let latest = entry.lastProgress {
            onProgress?(latest)
        }

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<URL, Error>) in
                if Task.isCancelled {
                    cont.resume(throwing: CancellationError())
                    if shouldStart && entry.waiters.isEmpty {
                        coalesced.removeValue(forKey: key)
                    }
                    return
                }
                entry.waiters[waiterID] = CoalescedWaiter(continuation: cont, onProgress: onProgress)
                if shouldStart {
                    let fanOut: @Sendable (FileDownloadProgress) -> Void = { [weak self] prog in
                        Task { await self?.broadcastProgress(prog, forKey: key, entryID: entryID) }
                    }
                    entry.task = Task { [weak self] in
                        let result: Result<URL, Error>
                        do {
                            result = .success(try await operation(fanOut))
                        } catch {
                            result = .failure(error)
                        }
                        await self?.finishCoalesced(key: key, entryID: entryID, result: result)
                    }
                }
            }
        } onCancel: {
            Task { await self.cancelCoalescedWaiter(waiterID, forKey: key, entryID: entryID) }
        }
    }

    private func broadcastProgress(_ progress: FileDownloadProgress, forKey key: String, entryID: UUID) {
        guard let entry = coalesced[key], entry.id == entryID else { return }
        entry.lastProgress = progress
        for waiter in entry.waiters.values {
            waiter.onProgress?(progress)
        }
    }

    private func finishCoalesced(key: String, entryID: UUID, result: Result<URL, Error>) {
        guard let entry = coalesced[key], entry.id == entryID else { return }
        coalesced.removeValue(forKey: key)
        let waiters = Array(entry.waiters.values)
        entry.waiters.removeAll()
        for waiter in waiters {
            waiter.continuation.resume(with: result)
        }
    }

    private func cancelCoalescedWaiter(_ waiterID: UUID, forKey key: String, entryID: UUID) {
        guard let entry = coalesced[key], entry.id == entryID,
              let waiter = entry.waiters.removeValue(forKey: waiterID) else { return }
        waiter.continuation.resume(throwing: CancellationError())
        if entry.waiters.isEmpty {
            coalesced.removeValue(forKey: key)
            entry.task?.cancel()
        }
    }

    /// Streams an HTTP request directly to a `.part` file on disk, enforcing `maxBytes`
    /// both on `Content-Length` and while bytes arrive, then atomically moves it into the cache.
    /// Pins `key` for the duration of the download, disables `URLCache` to avoid leaking files into
    /// `URLCache.shared`, and aborts cleanly if `clearAll(force: true)` runs mid-transfer.
    public func streamToCache(
        request: URLRequest,
        session: URLSession,
        baseURL: URL? = nil,
        validate: @escaping @Sendable (URLResponse, Data) throws -> Void,
        key: String,
        fileName: String,
        maxBytes: Int64? = nil,
        expectedGeneration: UInt64? = nil,
        allowsExpensiveNetworkAccess: Bool = true,
        allowsConstrainedNetworkAccess: Bool = true,
        onProgress: (@Sendable (FileDownloadProgress) -> Void)? = nil
    ) async throws -> URL {
        let startGeneration = expectedGeneration ?? purgeGeneration
        try Task.checkCancellation()
        guard purgeGeneration == startGeneration else { throw CancellationError() }
        pin(key: key)
        defer { unpin(key: key) }

        let dir = cacheDirectory(forKey: key)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let partURL = dir.appendingPathComponent(".\(UUID().uuidString).part")
        let effectiveMax = min(policy.maxSingleFileBytes, maxBytes ?? policy.maxSingleFileBytes)

        // Reuse a pooled URLSession keyed by (allowsExpensive, allowsConstrained) with URLCache disabled.
        let pooled = pooledSession(
            for: session,
            allowsExpensive: allowsExpensiveNetworkAccess,
            allowsConstrained: allowsConstrainedNetworkAccess
        )

        var effectiveRequest = request
        effectiveRequest.allowsExpensiveNetworkAccess = allowsExpensiveNetworkAccess
        effectiveRequest.allowsConstrainedNetworkAccess = allowsConstrainedNetworkAccess

        let dlID = UUID()
        let downloader = StreamingFileDownloader(
            session: pooled.session,
            muxDelegate: pooled.delegate,
            destination: partURL,
            maxBytes: effectiveMax,
            baseURL: baseURL,
            validate: validate,
            onProgress: onProgress
        )
        activeDownloaders[dlID] = downloader
        defer { activeDownloaders.removeValue(forKey: dlID) }

        do {
            try await downloader.download(request: effectiveRequest)
            guard purgeGeneration == startGeneration else {
                try? fm.removeItem(at: partURL)
                throw CancellationError()
            }
            return try storeFile(at: partURL, forKey: key, fileName: fileName, maxBytes: effectiveMax)
        } catch {
            try? fm.removeItem(at: partURL)
            throw error
        }
    }

    // MARK: - Helpers

    private func replaceItem(at dest: URL, with source: URL) throws {
        if fm.fileExists(atPath: dest.path) {
            _ = try fm.replaceItemAt(dest, withItemAt: source)
        } else {
            try fm.moveItem(at: source, to: dest)
        }
    }

    private func fileSize(at url: URL) -> Int64 {
        let vals = try? url.resourceValues(forKeys: [.fileSizeKey])
        return Int64(vals?.fileSize ?? 0)
    }

    private func scanEntries() -> [(url: URL, size: Int64, modified: Date)] {
        guard let subdirs = try? fm.contentsOfDirectory(at: rootURL, includingPropertiesForKeys: nil) else { return [] }
        var out: [(URL, Int64, Date)] = []
        for dir in subdirs {
            guard let items = try? fm.contentsOfDirectory(
                at: dir,
                includingPropertiesForKeys: [.fileSizeKey, .contentModificationDateKey]
            ) else { continue }
            for item in items where !item.lastPathComponent.hasSuffix(".part") {
                let vals = try? item.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey])
                out.append((item, Int64(vals?.fileSize ?? 0), vals?.contentModificationDate ?? .distantPast))
            }
        }
        return out
    }
}

private struct MacOpenRef: Decodable {
    var url: String
    var name: String
    var size: Int?
}

/// Multiplexes `URLSessionDataDelegate` callbacks from a pooled `URLSession` to each active `StreamingFileDownloader` by `taskIdentifier`.
final class PooledDownloadSessionDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var handlers: [Int: StreamingFileDownloader] = [:]

    func register(_ downloader: StreamingFileDownloader, for taskId: Int) {
        lock.withLock { handlers[taskId] = downloader }
    }

    func unregister(taskId: Int) {
        lock.withLock { _ = handlers.removeValue(forKey: taskId) }
    }

    private func handler(for taskId: Int) -> StreamingFileDownloader? {
        lock.withLock { handlers[taskId] }
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        if let h = handler(for: task.taskIdentifier) {
            h.handleRedirection(session, task: task, response: response, newRequest: request, completionHandler: completionHandler)
        } else {
            completionHandler(nil)
        }
    }

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        if let h = handler(for: dataTask.taskIdentifier) {
            h.handleResponse(session, dataTask: dataTask, response: response, completionHandler: completionHandler)
        } else {
            completionHandler(.cancel)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        handler(for: dataTask.taskIdentifier)?.handleData(session, dataTask: dataTask, data: data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let h = lock.withLock { handlers.removeValue(forKey: task.taskIdentifier) }
        h?.handleCompletion(session, task: task, error: error)
    }
}

/// Streams a `URLRequest` chunk-by-chunk straight into a file on disk using a pooled `URLSession`.
/// Fails fast on non-2xx HTTP responses or oversized `Content-Length`, enforces the byte cap while streaming,
/// reports progress, and cancels immediately when the parent Swift `Task` is cancelled.
final class StreamingFileDownloader: @unchecked Sendable {
    private let session: URLSession
    private let muxDelegate: PooledDownloadSessionDelegate
    private let destination: URL
    private let maxBytes: Int64
    private let baseURL: URL?
    private let validate: @Sendable (URLResponse, Data) throws -> Void
    private let onProgress: (@Sendable (FileDownloadProgress) -> Void)?

    private let lock = NSLock()
    private var continuation: CheckedContinuation<Void, Error>?
    private var task: URLSessionDataTask?
    private var taskIdentifier: Int?
    private var handle: FileHandle?
    private var expectedBytes: Int64?
    private var receivedBytes: Int64 = 0
    private var errorBuffer = Data()
    private var failingResponse: URLResponse?
    private var terminalError: Error?
    private var finished = false
    private var lastProgressReport: TimeInterval = 0
    private var initialOrigin: (scheme: String?, host: String?, port: Int?)?

    init(
        session: URLSession,
        muxDelegate: PooledDownloadSessionDelegate,
        destination: URL,
        maxBytes: Int64,
        baseURL: URL? = nil,
        validate: @escaping @Sendable (URLResponse, Data) throws -> Void,
        onProgress: (@Sendable (FileDownloadProgress) -> Void)?
    ) {
        self.session = session
        self.muxDelegate = muxDelegate
        self.destination = destination
        self.maxBytes = maxBytes
        self.baseURL = baseURL
        self.validate = validate
        self.onProgress = onProgress
    }

    func download(request: URLRequest) async throws {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                lock.lock()
                if finished {
                    let err = terminalError ?? CancellationError()
                    lock.unlock()
                    cont.resume(throwing: err)
                    return
                }
                self.continuation = cont
                if let u = request.url {
                    self.initialOrigin = (
                        u.scheme?.lowercased(),
                        u.host?.lowercased(),
                        DevBrowserNavigationPolicy.effectivePort(for: u)
                    )
                }
                let t = session.dataTask(with: request)
                self.task = t
                self.taskIdentifier = t.taskIdentifier
                muxDelegate.register(self, for: t.taskIdentifier)
                lock.unlock()
                t.resume()
            }
        } onCancel: {
            self.cancel(with: CancellationError())
        }
    }

    func abortForPurge() {
        cancel(with: CancellationError())
    }

    private func cancel(with error: Error) {
        lock.lock()
        let taskToCancel = task
        let tid = taskIdentifier
        taskIdentifier = nil
        if terminalError == nil { terminalError = error }
        let shouldFinish = !finished
        if shouldFinish { finished = true }
        let cont = shouldFinish ? continuation : nil
        continuation = nil
        let h = handle
        handle = nil
        lock.unlock()

        if let tid { muxDelegate.unregister(taskId: tid) }
        try? h?.close()
        taskToCancel?.cancel()
        cont?.resume(throwing: error)
    }

    private func complete(with result: Result<Void, Error>) {
        lock.lock()
        guard !finished else {
            lock.unlock()
            return
        }
        finished = true
        let cont = continuation
        continuation = nil
        let tid = taskIdentifier
        taskIdentifier = nil
        let h = handle
        handle = nil
        lock.unlock()

        if let tid { muxDelegate.unregister(taskId: tid) }
        try? h?.close()
        switch result {
        case .success: cont?.resume()
        case .failure(let error): cont?.resume(throwing: error)
        }
    }

    func handleRedirection(
        _ session: URLSession,
        task: URLSessionTask,
        response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        lock.lock()
        let origin = initialOrigin
        let isDone = finished
        lock.unlock()

        guard !isDone else {
            completionHandler(nil)
            return
        }

        // Strip sensitive credentials and Cloudflare Access headers whenever a redirect leaves
        // the paired server's origin + normalized path prefix (e.g. `/r/alice` -> `/r/bob`) or downgrades scheme.
        var next = request
        if let dest = request.url {
            let staysInBoundary: Bool
            if let pairedBase = baseURL {
                let downgradedFromInitial = origin?.scheme == "https" && dest.scheme?.lowercased() == "http"
                staysInBoundary = !downgradedFromInitial && APIClient.isOwnURL(dest, baseURL: pairedBase)
            } else if let origin {
                staysInBoundary = dest.scheme?.lowercased() == origin.scheme
                    && dest.host?.lowercased() == origin.host
                    && DevBrowserNavigationPolicy.effectivePort(for: dest) == origin.port
            } else {
                staysInBoundary = false
            }
            if !staysInBoundary {
                for header in ["Authorization", "CF-Access-Client-Id", "CF-Access-Client-Secret", "X-App-Version", "X-App-Platform"] {
                    next.setValue(nil, forHTTPHeaderField: header)
                }
            }
        }
        completionHandler(next)
    }

    func handleResponse(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        lock.lock()
        if finished {
            lock.unlock()
            completionHandler(.cancel)
            return
        }
        lock.unlock()

        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            lock.lock()
            if finished {
                lock.unlock()
                completionHandler(.cancel)
                return
            }
            failingResponse = response
            lock.unlock()
            // Allow a small error body (up to 16 KB) so `validateResponse` can decode server error JSON.
            completionHandler(.allow)
            return
        }

        // If HTTP response is compressed (gzip/br/deflate), URLSession delivers decompressed bytes while
        // `expectedContentLength` reports compressed wire length; treat expected length as unknown so we never
        // falsely fail small compressed files as truncated.
        let contentEncoding = (response as? HTTPURLResponse)?
            .value(forHTTPHeaderField: "Content-Encoding")?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        let isCompressed = contentEncoding != nil && !contentEncoding!.isEmpty && contentEncoding != "identity"
        let expected: Int64? = (!isCompressed && response.expectedContentLength > 0) ? response.expectedContentLength : nil
        if let expected, expected > maxBytes {
            cancel(with: FileCacheError.fileTooLarge(actualBytes: expected, limitBytes: maxBytes))
            completionHandler(.cancel)
            return
        }

        do {
            // `streamToCache` already created the parent directory; never recreate it here so a racing
            // `clearAll(force: true)` purge cannot have `rootURL` resurrected by an in-flight response.
            guard FileManager.default.createFile(atPath: destination.path, contents: nil) else {
                throw FileCacheError.writeFailed("임시 파일을 만들지 못했어요.")
            }
            let h = try FileHandle(forWritingTo: destination)
            lock.lock()
            if finished {
                lock.unlock()
                try? h.close()
                try? FileManager.default.removeItem(at: destination)
                completionHandler(.cancel)
                return
            }
            expectedBytes = expected
            handle = h
            lock.unlock()
            onProgress?(FileDownloadProgress(receivedBytes: 0, expectedBytes: expected))
            completionHandler(.allow)
        } catch {
            cancel(with: FileCacheError.writeFailed(error.localizedDescription))
            completionHandler(.cancel)
        }
    }

    func handleData(_ session: URLSession, dataTask: URLSessionDataTask, data: Data) {
        lock.lock()
        if finished {
            lock.unlock()
            return
        }
        if failingResponse != nil {
            if errorBuffer.count < 16_384 {
                errorBuffer.append(data.prefix(16_384 - errorBuffer.count))
            }
            let reachedCap = errorBuffer.count >= 16_384
            let resp = failingResponse!
            let buf = errorBuffer
            lock.unlock()
            if reachedCap {
                // Abort oversized non-2xx error responses immediately instead of reading up to timeout.
                let err: Error
                do {
                    try validate(resp, buf)
                    err = APIError.server(status: (resp as? HTTPURLResponse)?.statusCode ?? 500, code: nil, message: nil)
                } catch {
                    err = error
                }
                cancel(with: err)
            }
            return
        }

        let nextTotal = receivedBytes + Int64(data.count)
        if nextTotal > maxBytes {
            lock.unlock()
            cancel(with: FileCacheError.fileTooLarge(actualBytes: nextTotal, limitBytes: maxBytes))
            return
        }
        guard let h = handle else {
            lock.unlock()
            return
        }
        do {
            try h.write(contentsOf: data)
            receivedBytes = nextTotal
            let expected = expectedBytes
            let now = CFAbsoluteTimeGetCurrent()
            let shouldReport = (now - lastProgressReport) >= 0.05 || (expected != nil && nextTotal >= expected!)
            if shouldReport { lastProgressReport = now }
            lock.unlock()
            if shouldReport {
                onProgress?(FileDownloadProgress(receivedBytes: nextTotal, expectedBytes: expected))
            }
        } catch {
            lock.unlock()
            cancel(with: FileCacheError.writeFailed(error.localizedDescription))
        }
    }

    func handleCompletion(_ session: URLSession, task: URLSessionTask, error: Error?) {
        lock.lock()
        let failedResp = failingResponse
        let errBuf = errorBuffer
        let storedErr = terminalError
        let received = receivedBytes
        let expected = expectedBytes
        lock.unlock()

        if let storedErr {
            complete(with: .failure(storedErr))
            return
        }
        if let failedResp {
            do {
                try validate(failedResp, errBuf)
                complete(with: .failure(APIError.server(status: (failedResp as? HTTPURLResponse)?.statusCode ?? 500, code: nil, message: nil)))
            } catch {
                complete(with: .failure(error))
            }
            return
        }
        if let error {
            if let urlErr = error as? URLError {
                if urlErr.code == .cancelled {
                    complete(with: .failure(CancellationError()))
                    return
                }
                if [.notConnectedToInternet, .cannotFindHost, .cannotConnectToHost, .timedOut, .networkConnectionLost, .dnsLookupFailed].contains(urlErr.code) {
                    complete(with: .failure(APIError.offline))
                    return
                }
            }
            complete(with: .failure(error))
            return
        }
        if let expected, received < expected {
            complete(with: .failure(APIError.offline))
            return
        }
        onProgress?(FileDownloadProgress(receivedBytes: received, expectedBytes: expected ?? received))
        complete(with: .success(()))
    }
}

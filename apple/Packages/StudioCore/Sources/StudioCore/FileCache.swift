import CryptoKit
import Foundation

public struct FileCachePolicy: Hashable, Sendable {
    public var maxSingleFileBytes: Int64
    public var maxTotalCacheBytes: Int64
    public var maxAgeSeconds: TimeInterval
    /// RAM budget for optimistic seeded bytes not yet consumed by a viewer (default: 32 MB).
    public var maxSeedBytes: Int64

    public init(
        maxSingleFileBytes: Int64 = 150 * 1_048_576,
        maxTotalCacheBytes: Int64 = 300 * 1_048_576,
        maxAgeSeconds: TimeInterval = 7 * 24 * 3600,
        maxSeedBytes: Int64 = 32 * 1_048_576
    ) {
        let single = max(1, maxSingleFileBytes)
        self.maxSingleFileBytes = single
        self.maxTotalCacheBytes = max(single, maxTotalCacheBytes)
        self.maxAgeSeconds = max(1, maxAgeSeconds)
        self.maxSeedBytes = max(0, maxSeedBytes)
    }
    public static let `default` = FileCachePolicy()
}

public struct FileDownloadProgress: Hashable, Sendable {
    public var receivedBytes: Int64
    public var expectedBytes: Int64?
    public init(receivedBytes: Int64, expectedBytes: Int64? = nil) { self.receivedBytes = receivedBytes; self.expectedBytes = expectedBytes }
    public var fraction: Double? { expectedBytes.flatMap { $0 > 0 ? min(1, max(0, Double(receivedBytes) / Double($0))) : nil } }
}

public struct FileCacheStats: Hashable, Sendable {
    public var fileCount: Int
    public var totalBytes: Int64
    public init(fileCount: Int, totalBytes: Int64) { self.fileCount = fileCount; self.totalBytes = totalBytes }
}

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
                return "파일 크기(\(ByteCountFormatter.string(fromByteCount: actual, countStyle: .file)))가 제한(\(limitStr))을 넘어서 열 수 없어요."
            }
            return "파일이 너무 커서 열 수 없어요 (최대 \(limitStr))."
        case .invalidSource: return "파일 경로가 올바르지 않아요."
        case .missingClient: return "서버에 연결되지 않았어요."
        case .writeFailed(let detail): return "파일을 저장하지 못했어요: \(detail)"
        }
    }
}

/// Disk cache + streaming downloader for `FileViewer` (`<root>/<sha256(key)>/<sanitizedFileName>`).
public actor FileCache {
    public static let shared = FileCache()
    public nonisolated let rootURL: URL
    public let policy: FileCachePolicy
    private let fm = FileManager.default
    private let now: @Sendable () -> Date
    private var pinnedHashes: [String: Int] = [:]
    private var purgeGeneration: UInt64 = 0
    private var activeDownloaders: [UUID: StreamingFileDownloader] = [:]
    private var coalesced: [String: CoalescedEntry] = [:]
    private var sessionPool: [SessionPoolKey: PooledDownloadSession] = [:]
    /// Optimistic bytes uploaded from this app keyed by server-scoped cache key, cleared on server switch.
    private var seeded: [String: (data: Data, at: Date)] = [:]
    /// Keys of `seeded`, least recently used first.
    private var seedOrder: [String] = []
    /// Total bytes currently held in `seeded`.
    private var seedBytes: Int64 = 0

    private struct SessionPoolKey: Hashable { var allowsExpensive: Bool; var allowsConstrained: Bool; var protocolSignature: String }
    private final class PooledDownloadSession {
        let session: URLSession
        let delegate = PooledDownloadSessionDelegate()
        init(configuration: URLSessionConfiguration) {
            self.session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
        }
        /// A URLSession retains its delegate (and itself) until it is invalidated.
        deinit { session.finishTasksAndInvalidate() }
    }

    private func pooledSession(for sourceSession: URLSession, allowsExpensive: Bool, allowsConstrained: Bool) -> PooledDownloadSession {
        let sig = (sourceSession.configuration.protocolClasses ?? []).map { NSStringFromClass($0) }.joined(separator: ",")
        let key = SessionPoolKey(allowsExpensive: allowsExpensive, allowsConstrained: allowsConstrained, protocolSignature: sig)
        if let existing = sessionPool[key] { return existing }
        let cfg = sourceSession.configuration
        cfg.urlCache = nil; cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.allowsExpensiveNetworkAccess = allowsExpensive; cfg.allowsConstrainedNetworkAccess = allowsConstrained
        let created = PooledDownloadSession(configuration: cfg)
        sessionPool[key] = created
        return created
    }

    internal var pooledSessionCount: Int { sessionPool.count }
    internal var pooledDelegates: [PooledDownloadSessionDelegate] { sessionPool.values.map(\.delegate) }

    private struct CoalescedWaiter { var continuation: CheckedContinuation<URL, Error>; var onProgress: (@Sendable (FileDownloadProgress) -> Void)? }
    private final class CoalescedEntry {
        let id = UUID(); let maxBytes: Int64; let allowsExpensive: Bool; let allowsConstrained: Bool
        var task: Task<Void, Never>?; var waiters: [UUID: CoalescedWaiter] = [:]; var lastProgress: FileDownloadProgress?
        init(maxBytes: Int64, allowsExpensive: Bool, allowsConstrained: Bool) {
            self.maxBytes = maxBytes; self.allowsExpensive = allowsExpensive; self.allowsConstrained = allowsConstrained
        }
    }

    public init(rootURL: URL? = nil, policy: FileCachePolicy = .default, now: @escaping @Sendable () -> Date = { .now }) {
        self.rootURL = rootURL ?? (FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory)
            .appendingPathComponent("ax-file-viewer", isDirectory: true)
        self.policy = policy; self.now = now
    }

    // MARK: - Path & Pinning

    public static func sanitizeFileName(_ raw: String) -> String {
        let cleaned = (raw as NSString).lastPathComponent
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "\\", with: "_").replacingOccurrences(of: "\0", with: "").trimmed
        let stripped = String(cleaned.drop { $0 == "." })
        guard !stripped.isEmpty else { return "file" }
        guard stripped.count > 120 else { return stripped }
        let ns = stripped as NSString, ext = ns.pathExtension, stem = ns.deletingPathExtension
        if !ext.isEmpty && ext.count <= 16 { return "\(String(stem.prefix(max(1, 119 - ext.count)))).\(ext)" }
        return String(stripped.prefix(120))
    }

    public static func keyHash(_ key: String) -> String {
        SHA256.hash(data: Data(key.utf8)).prefix(16).map { String(format: "%02x", $0) }.joined()
    }

    public func cacheDirectory(forKey key: String) -> URL { rootURL.appendingPathComponent(Self.keyHash(key), isDirectory: true) }
    public func cacheURL(forKey key: String, fileName: String) -> URL {
        cacheDirectory(forKey: key).appendingPathComponent(Self.sanitizeFileName(fileName), isDirectory: false)
    }

    public nonisolated static func scopedKey(for descriptor: FileDescriptor, client: APIClient?) -> String {
        switch descriptor.source {
        case .remote, .macFile:
            guard let cfg = client?.config else { return descriptor.id }
            let base = cfg.baseURL
            let port = DevBrowserNavigationPolicy.effectivePort(for: base).map(String.init) ?? ""
            return "\(base.scheme?.lowercased() ?? "http")://\(base.host?.lowercased() ?? ""):\(port)\(APIClient.normalizedPathPrefix(of: base))|\(cfg.deviceId)|\(descriptor.id)"
        case .local, .data: return descriptor.id
        }
    }

    public func pin(key: String) { pinnedHashes[Self.keyHash(key), default: 0] += 1 }
    public func unpin(key: String) {
        let h = Self.keyHash(key)
        guard let c = pinnedHashes[h] else { return }
        pinnedHashes[h] = c <= 1 ? nil : c - 1
    }
    public func repin(old: String?, new: String?) { if let old { unpin(key: old) }; if let new { pin(key: new) } }

    // MARK: - Lookup, Storage & Eviction

    public func cachedURL(forKey key: String, fileName: String, touch: Bool = true) -> URL? {
        let url = cacheURL(forKey: key, fileName: fileName)
        guard fm.fileExists(atPath: url.path) else { return nil }
        let current = now()
        if pinnedHashes[Self.keyHash(key)] == nil,
           let mod = (try? fm.attributesOfItem(atPath: url.path))?[.modificationDate] as? Date,
           current.timeIntervalSince(mod) > policy.maxAgeSeconds {
            try? fm.removeItem(at: url); return nil
        }
        if touch { try? fm.setAttributes([.modificationDate: current], ofItemAtPath: url.path) }
        return url
    }

    @discardableResult
    public func store(data: Data, forKey key: String, fileName: String) throws -> URL {
        let size = Int64(data.count)
        guard size <= policy.maxSingleFileBytes else { throw FileCacheError.fileTooLarge(actualBytes: size, limitBytes: policy.maxSingleFileBytes) }
        let dir = cacheDirectory(forKey: key), dest = cacheURL(forKey: key, fileName: fileName)
        do {
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            let part = dir.appendingPathComponent(".\(UUID().uuidString).part")
            try data.write(to: part, options: .atomic)
            try replaceItem(at: dest, with: part)
            try? fm.setAttributes([.modificationDate: now()], ofItemAtPath: dest.path)
        } catch let e as FileCacheError { throw e }
        catch { throw FileCacheError.writeFailed(error.localizedDescription) }
        evictIfNeeded(protectingKey: key)
        return dest
    }

    @discardableResult
    public func storeFile(at tempURL: URL, forKey key: String, fileName: String, maxBytes: Int64? = nil) throws -> URL {
        let limit = min(policy.maxSingleFileBytes, maxBytes ?? policy.maxSingleFileBytes)
        let size = Int64((try? tempURL.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
        guard size <= limit else { try? fm.removeItem(at: tempURL); throw FileCacheError.fileTooLarge(actualBytes: size, limitBytes: limit) }
        let dir = cacheDirectory(forKey: key), dest = cacheURL(forKey: key, fileName: fileName)
        do {
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            try replaceItem(at: dest, with: tempURL)
            try? fm.setAttributes([.modificationDate: now()], ofItemAtPath: dest.path)
        } catch {
            try? fm.removeItem(at: tempURL); throw FileCacheError.writeFailed(error.localizedDescription)
        }
        evictIfNeeded(protectingKey: key)
        return dest
    }

    public func evict(key: String) {
        dropSeed(key)
        try? fm.removeItem(at: cacheDirectory(forKey: key))
    }

    /// Seeds bytes for a cache key so `resolve` returns them immediately without a network round-trip.
    /// Least recently used seeds are evicted first once `maxSeedBytes` is exceeded.
    public func seed(_ data: Data, for key: String) {
        dropSeed(key)
        guard !key.isEmpty, !data.isEmpty, Int64(data.count) <= min(policy.maxSingleFileBytes, policy.maxSeedBytes) else { return }
        seeded[key] = (data, now())
        seedOrder.append(key)
        seedBytes += Int64(data.count)
        while seedBytes > policy.maxSeedBytes, let oldest = seedOrder.first {
            dropSeed(oldest)
        }
    }

    private func dropSeed(_ key: String) {
        seedOrder.removeAll { $0 == key }
        if let removed = seeded.removeValue(forKey: key) {
            seedBytes = max(0, seedBytes - Int64(removed.data.count))
        }
    }

    /// Convenience: seeds by a `FileDescriptor` using the same server-scoped key `resolve(_:client:)` uses.
    public func seed(_ data: Data, for descriptor: FileDescriptor, client: APIClient?) {
        seed(data, for: Self.scopedKey(for: descriptor, client: client))
    }

    /// Returns seeded bytes for `key` if still fresh and refreshes LRU recency.
    public func seededData(forKey key: String) -> Data? {
        guard let entry = seeded[key] else { return nil }
        if now().timeIntervalSince(entry.at) > policy.maxAgeSeconds {
            dropSeed(key)
            return nil
        }
        seedOrder.removeAll { $0 == key }
        seedOrder.append(key)
        return entry.data
    }

    public func resetForServerSwitch() { clearAll(force: true) }

    public func clearAll(force: Bool = false) {
        seeded.removeAll()
        seedOrder.removeAll()
        seedBytes = 0
        if force {
            purgeGeneration &+= 1
            let active = Array(activeDownloaders.values); activeDownloaders.removeAll()
            for d in active { d.abortForPurge() }
            let entries = Array(coalesced.values); coalesced.removeAll()
            for entry in entries {
                entry.task?.cancel()
                for w in entry.waiters.values { w.continuation.resume(throwing: CancellationError()) }
                entry.waiters.removeAll()
            }
            pinnedHashes.removeAll()
            try? fm.removeItem(at: rootURL)
            return
        }
        guard let subdirs = try? fm.contentsOfDirectory(at: rootURL, includingPropertiesForKeys: nil) else { return }
        let current = now()
        for dir in subdirs where pinnedHashes[dir.lastPathComponent] == nil {
            let items = (try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
            let hasActivePart = items.contains {
                $0.lastPathComponent.hasSuffix(".part") &&
                current.timeIntervalSince((try? $0.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast) <= 3600
            }
            if !hasActivePart { try? fm.removeItem(at: dir) }
        }
        if (try? fm.contentsOfDirectory(atPath: rootURL.path).isEmpty) == true { try? fm.removeItem(at: rootURL) }
    }

    public func stats() -> FileCacheStats {
        let entries = scanEntries()
        return FileCacheStats(fileCount: entries.count, totalBytes: entries.reduce(Int64(0)) { $0 + $1.size })
    }

    public func evictIfNeeded(protectingKey: String? = nil) {
        let current = now(), protectedHash = protectingKey.map(Self.keyHash)
        guard let subdirs = try? fm.contentsOfDirectory(at: rootURL, includingPropertiesForKeys: nil) else { return }
        var kept: [(dir: URL, hash: String, size: Int64, modified: Date, hasActivePart: Bool)] = []
        for dir in subdirs {
            let hash = dir.lastPathComponent
            guard let items = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey]) else {
                try? fm.removeItem(at: dir); continue
            }
            var dirSize: Int64 = 0, newest: Date = .distantPast, liveFiles = 0, hasActivePart = false
            for item in items {
                let vals = try? item.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey])
                let mod = vals?.contentModificationDate ?? .distantPast
                if item.lastPathComponent.hasSuffix(".part") {
                    if current.timeIntervalSince(mod) > 3600 { try? fm.removeItem(at: item) } else { hasActivePart = true }
                    continue
                }
                if hash != protectedHash, pinnedHashes[hash] == nil, current.timeIntervalSince(mod) > policy.maxAgeSeconds {
                    try? fm.removeItem(at: item); continue
                }
                liveFiles += 1; dirSize += Int64(vals?.fileSize ?? 0); if mod > newest { newest = mod }
            }
            if liveFiles == 0 {
                if !hasActivePart && pinnedHashes[hash] == nil && hash != protectedHash,
                   (try? fm.contentsOfDirectory(atPath: dir.path).isEmpty) == true { try? fm.removeItem(at: dir) }
            } else {
                kept.append((dir, hash, dirSize, newest, hasActivePart))
            }
        }
        var total = kept.reduce(Int64(0)) { $0 + $1.size }
        guard total > policy.maxTotalCacheBytes else { return }
        for e in kept.sorted(by: { $0.modified < $1.modified }) {
            guard total > policy.maxTotalCacheBytes else { break }
            if e.hasActivePart || e.hash == protectedHash || pinnedHashes[e.hash] != nil { continue }
            try? fm.removeItem(at: e.dir); total -= e.size
        }
    }

    // MARK: - Streaming Fetch & Coalescing

    public func resolve(_ descriptor: FileDescriptor, client: APIClient?, forceRefresh: Bool = false, maxBytesOverride: Int64? = nil,
                        allowsExpensiveNetworkAccess: Bool = true, allowsConstrainedNetworkAccess: Bool = true,
                        onProgress: (@Sendable (FileDownloadProgress) -> Void)? = nil) async throws -> URL {
        let limit = min(policy.maxSingleFileBytes, maxBytesOverride ?? policy.maxSingleFileBytes)
        let key = Self.scopedKey(for: descriptor, client: client)

        switch descriptor.source {
        case .local(let url):
            guard fm.fileExists(atPath: url.path) else { throw APIError.notFound }
            return url
        case .data(let data):
            if !forceRefresh, let hit = cachedURL(forKey: key, fileName: descriptor.name) { return hit }
            return try store(data: data, forKey: key, fileName: descriptor.name)
        case .remote(let ref):
            return try await resolveRemote(descriptor: descriptor, key: key, client: client, forceRefresh: forceRefresh, limit: limit,
                                           allowsExpensive: allowsExpensiveNetworkAccess, allowsConstrained: allowsConstrainedNetworkAccess,
                                           onProgress: onProgress) { client in (try client.downloadRequest(for: ref), descriptor.name) }
        case .macFile(let path):
            return try await resolveRemote(descriptor: descriptor, key: key, client: client, forceRefresh: forceRefresh, limit: limit,
                                           allowsExpensive: allowsExpensiveNetworkAccess, allowsConstrained: allowsConstrainedNetworkAccess,
                                           onProgress: onProgress) { client in
                let opened: MacOpenRef = try await client.action("files", "open", ["path": .string(path)])
                if let s = opened.size, Int64(s) > limit { throw FileCacheError.fileTooLarge(actualBytes: Int64(s), limitBytes: limit) }
                return (try client.downloadRequest(for: opened.url), descriptor.name.isEmpty ? opened.name : descriptor.name)
            }
        }
    }

    private func resolveRemote(
        descriptor: FileDescriptor, key: String, client: APIClient?, forceRefresh: Bool, limit: Int64,
        allowsExpensive: Bool, allowsConstrained: Bool, onProgress: (@Sendable (FileDownloadProgress) -> Void)?,
        buildRequest: @escaping @Sendable (APIClient) async throws -> (URLRequest, String)
    ) async throws -> URL {
        if !forceRefresh, let hit = cachedURL(forKey: key, fileName: descriptor.name) { return hit }
        if !forceRefresh, let optimistic = seededData(forKey: key) {
            if Int64(optimistic.count) > limit {
                throw FileCacheError.fileTooLarge(actualBytes: Int64(optimistic.count), limitBytes: limit)
            }
            let url = try store(data: optimistic, forKey: key, fileName: descriptor.name)
            dropSeed(key)
            return url
        }
        if let expected = descriptor.size, expected > limit { throw FileCacheError.fileTooLarge(actualBytes: expected, limitBytes: limit) }
        guard let client else { throw FileCacheError.missingClient }
        let startGen = purgeGeneration
        return try await coalescedDownload(key: key, coalescable: !forceRefresh, maxBytes: limit, expectedSize: descriptor.size,
                                           allowsExpensive: allowsExpensive, allowsConstrained: allowsConstrained, onProgress: onProgress) { fanProgress in
            let (request, name) = try await buildRequest(client)
            return try await self.streamToCache(
                request: request, session: client.urlSession, baseURL: client.config.baseURL,
                validate: { try client.validateResponse($0, data: $1) }, key: key, fileName: name,
                maxBytes: limit, expectedGeneration: startGen, allowsExpensiveNetworkAccess: allowsExpensive,
                allowsConstrainedNetworkAccess: allowsConstrained, onProgress: fanProgress)
        }
    }

    private func coalescedDownload(
        key: String, coalescable: Bool, maxBytes: Int64, expectedSize: Int64?,
        allowsExpensive: Bool, allowsConstrained: Bool, onProgress: (@Sendable (FileDownloadProgress) -> Void)?,
        operation: @escaping @Sendable ((@Sendable (FileDownloadProgress) -> Void)?) async throws -> URL
    ) async throws -> URL {
        guard coalescable else { return try await operation(onProgress) }
        if let existing = coalesced[key] {
            let sizeFits = existing.maxBytes >= maxBytes || (expectedSize.map { $0 <= existing.maxBytes } ?? false)
            let netCompat = (existing.allowsExpensive || !allowsExpensive) && (existing.allowsConstrained || !allowsConstrained)
            if sizeFits && netCompat { return try await joinCoalesced(entry: existing, key: key, shouldStart: false, onProgress: onProgress, operation: operation) }
            if sizeFits {
                do { return try await joinCoalesced(entry: existing, key: key, shouldStart: false, onProgress: onProgress, operation: operation) }
                catch is CancellationError { throw CancellationError() }
                catch { return try await operation(onProgress) }
            }
            return try await operation(onProgress)
        }
        let entry = CoalescedEntry(maxBytes: maxBytes, allowsExpensive: allowsExpensive, allowsConstrained: allowsConstrained)
        coalesced[key] = entry
        return try await joinCoalesced(entry: entry, key: key, shouldStart: true, onProgress: onProgress, operation: operation)
    }

    private func joinCoalesced(
        entry: CoalescedEntry, key: String, shouldStart: Bool, onProgress: (@Sendable (FileDownloadProgress) -> Void)?,
        operation: @escaping @Sendable ((@Sendable (FileDownloadProgress) -> Void)?) async throws -> URL
    ) async throws -> URL {
        let waiterID = UUID(), entryID = entry.id
        if let latest = entry.lastProgress { onProgress?(latest) }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<URL, Error>) in
                if Task.isCancelled {
                    cont.resume(throwing: CancellationError())
                    if shouldStart && entry.waiters.isEmpty { coalesced.removeValue(forKey: key) }
                    return
                }
                entry.waiters[waiterID] = CoalescedWaiter(continuation: cont, onProgress: onProgress)
                if shouldStart {
                    let fanOut: @Sendable (FileDownloadProgress) -> Void = { [weak self] prog in
                        Task { await self?.broadcastProgress(prog, forKey: key, entryID: entryID) }
                    }
                    entry.task = Task { [weak self] in
                        let result: Result<URL, Error>
                        do { result = .success(try await operation(fanOut)) } catch { result = .failure(error) }
                        await self?.finishCoalesced(key: key, entryID: entryID, result: result)
                    }
                }
            }
        } onCancel: { Task { await self.cancelCoalescedWaiter(waiterID, forKey: key, entryID: entryID) } }
    }

    private func broadcastProgress(_ progress: FileDownloadProgress, forKey key: String, entryID: UUID) {
        guard let entry = coalesced[key], entry.id == entryID else { return }
        entry.lastProgress = progress
        for w in entry.waiters.values { w.onProgress?(progress) }
    }

    private func finishCoalesced(key: String, entryID: UUID, result: Result<URL, Error>) {
        guard let entry = coalesced[key], entry.id == entryID else { return }
        coalesced.removeValue(forKey: key)
        let waiters = Array(entry.waiters.values); entry.waiters.removeAll()
        for w in waiters { w.continuation.resume(with: result) }
    }

    private func cancelCoalescedWaiter(_ waiterID: UUID, forKey key: String, entryID: UUID) {
        guard let entry = coalesced[key], entry.id == entryID, let w = entry.waiters.removeValue(forKey: waiterID) else { return }
        w.continuation.resume(throwing: CancellationError())
        if entry.waiters.isEmpty { coalesced.removeValue(forKey: key); entry.task?.cancel() }
    }

    public func streamToCache(
        request: URLRequest, session: URLSession, baseURL: URL? = nil,
        validate: @escaping @Sendable (URLResponse, Data) throws -> Void, key: String, fileName: String,
        maxBytes: Int64? = nil, expectedGeneration: UInt64? = nil,
        allowsExpensiveNetworkAccess: Bool = true, allowsConstrainedNetworkAccess: Bool = true,
        onProgress: (@Sendable (FileDownloadProgress) -> Void)? = nil
    ) async throws -> URL {
        let startGen = expectedGeneration ?? purgeGeneration
        try Task.checkCancellation()
        guard purgeGeneration == startGen else { throw CancellationError() }
        pin(key: key); defer { unpin(key: key) }

        let dir = cacheDirectory(forKey: key)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let partURL = dir.appendingPathComponent(".\(UUID().uuidString).part")
        let effectiveMax = min(policy.maxSingleFileBytes, maxBytes ?? policy.maxSingleFileBytes)
        let pooled = pooledSession(for: session, allowsExpensive: allowsExpensiveNetworkAccess, allowsConstrained: allowsConstrainedNetworkAccess)

        var req = request
        req.allowsExpensiveNetworkAccess = allowsExpensiveNetworkAccess
        req.allowsConstrainedNetworkAccess = allowsConstrainedNetworkAccess

        let dlID = UUID()
        let downloader = StreamingFileDownloader(session: pooled.session, muxDelegate: pooled.delegate, destination: partURL,
                                                 maxBytes: effectiveMax, baseURL: baseURL, validate: validate, onProgress: onProgress)
        activeDownloaders[dlID] = downloader
        defer { activeDownloaders.removeValue(forKey: dlID) }
        do {
            try await downloader.download(request: req)
            guard purgeGeneration == startGen else { try? fm.removeItem(at: partURL); throw CancellationError() }
            return try storeFile(at: partURL, forKey: key, fileName: fileName, maxBytes: effectiveMax)
        } catch {
            try? fm.removeItem(at: partURL); throw error
        }
    }

    private func replaceItem(at dest: URL, with source: URL) throws {
        if fm.fileExists(atPath: dest.path) { _ = try fm.replaceItemAt(dest, withItemAt: source) }
        else { try fm.moveItem(at: source, to: dest) }
    }

    private func scanEntries() -> [(url: URL, size: Int64, modified: Date)] {
        guard let subdirs = try? fm.contentsOfDirectory(at: rootURL, includingPropertiesForKeys: nil) else { return [] }
        return subdirs.flatMap { dir -> [(URL, Int64, Date)] in
            let items = (try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.fileSizeKey, .contentModificationDateKey])) ?? []
            return items.filter { !$0.lastPathComponent.hasSuffix(".part") }.map { item in
                let vals = try? item.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey])
                return (item, Int64(vals?.fileSize ?? 0), vals?.contentModificationDate ?? .distantPast)
            }
        }
    }
}

private struct MacOpenRef: Decodable { var url: String; var name: String; var size: Int? }

final class PooledDownloadSessionDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var handlers: [Int: StreamingFileDownloader] = [:]
    func register(_ downloader: StreamingFileDownloader, for taskId: Int) { lock.withLock { handlers[taskId] = downloader } }
    func unregister(taskId: Int) { lock.withLock { _ = handlers.removeValue(forKey: taskId) } }
    private func handler(for taskId: Int) -> StreamingFileDownloader? { lock.withLock { handlers[taskId] } }

    func urlSession(_ s: URLSession, task: URLSessionTask, willPerformHTTPRedirection r: HTTPURLResponse, newRequest req: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        if let h = handler(for: task.taskIdentifier) { h.handleRedirection(s, task: task, response: r, newRequest: req, completionHandler: completionHandler) }
        else { completionHandler(nil) }
    }
    func urlSession(_ s: URLSession, dataTask: URLSessionDataTask, didReceive r: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        if let h = handler(for: dataTask.taskIdentifier) { h.handleResponse(s, dataTask: dataTask, response: r, completionHandler: completionHandler) }
        else { completionHandler(.cancel) }
    }
    func urlSession(_ s: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        handler(for: dataTask.taskIdentifier)?.handleData(s, dataTask: dataTask, data: data)
    }
    func urlSession(_ s: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        lock.withLock { handlers.removeValue(forKey: task.taskIdentifier) }?.handleCompletion(s, task: task, error: error)
    }
}

final class StreamingFileDownloader: @unchecked Sendable {
    private let session: URLSession; private let muxDelegate: PooledDownloadSessionDelegate; private let destination: URL
    private let maxBytes: Int64; private let baseURL: URL?
    private let validate: @Sendable (URLResponse, Data) throws -> Void
    private let onProgress: (@Sendable (FileDownloadProgress) -> Void)?
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Void, Error>?; private var task: URLSessionDataTask?; private var taskIdentifier: Int?
    private var handle: FileHandle?; private var expectedBytes: Int64?; private var receivedBytes: Int64 = 0
    private var errorBuffer = Data(); private var failingResponse: URLResponse?; private var terminalError: Error?
    private var finished = false; private var lastProgressReport: TimeInterval = 0

    init(session: URLSession, muxDelegate: PooledDownloadSessionDelegate, destination: URL, maxBytes: Int64,
         baseURL: URL? = nil, validate: @escaping @Sendable (URLResponse, Data) throws -> Void, onProgress: (@Sendable (FileDownloadProgress) -> Void)?) {
        self.session = session; self.muxDelegate = muxDelegate; self.destination = destination; self.maxBytes = maxBytes
        self.baseURL = baseURL; self.validate = validate; self.onProgress = onProgress
    }

    func download(request: URLRequest) async throws {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                let started: URLSessionDataTask? = lock.withLock {
                    if finished { cont.resume(throwing: terminalError ?? CancellationError()); return nil }
                    continuation = cont
                    let t = session.dataTask(with: request)
                    task = t; taskIdentifier = t.taskIdentifier
                    muxDelegate.register(self, for: t.taskIdentifier)
                    return t
                }
                started?.resume()
            }
        } onCancel: { self.cancel(with: CancellationError()) }
    }

    func abortForPurge() { cancel(with: CancellationError()) }

    private func cancel(with error: Error) {
        let (taskToCancel, tid, h, cont) = lock.withLock { () -> (URLSessionDataTask?, Int?, FileHandle?, CheckedContinuation<Void, Error>?) in
            let tc = task, id = taskIdentifier; taskIdentifier = nil
            if terminalError == nil { terminalError = error }
            let cont = finished ? nil : continuation
            finished = true; continuation = nil
            let h = handle; handle = nil
            return (tc, id, h, cont)
        }
        if let tid { muxDelegate.unregister(taskId: tid) }
        try? h?.close(); taskToCancel?.cancel(); cont?.resume(throwing: error)
    }

    private func complete(with result: Result<Void, Error>) {
        let state = lock.withLock { () -> (Int?, FileHandle?, CheckedContinuation<Void, Error>?)? in
            guard !finished else { return nil }
            finished = true
            let out = (taskIdentifier, handle, continuation)
            taskIdentifier = nil; handle = nil; continuation = nil
            return out
        }
        guard let (tid, h, cont) = state else { return }
        if let tid { muxDelegate.unregister(taskId: tid) }
        try? h?.close(); cont?.resume(with: result)
    }

    private func validationError(for resp: URLResponse, data: Data) -> Error {
        do { try validate(resp, data); return APIError.server(status: (resp as? HTTPURLResponse)?.statusCode ?? 500, code: nil, message: nil) }
        catch { return error }
    }

    func handleRedirection(_ session: URLSession, task: URLSessionTask, response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        // Without a paired server the boundary is the origin of the first request.
        guard !lock.withLock({ finished }), let original = task.originalRequest?.url,
              let boundary = baseURL ?? URL(string: "/", relativeTo: original)?.absoluteURL else { completionHandler(nil); return }
        APIRedirectDelegate(baseURL: boundary, blockExternal: false)
            .urlSession(session, task: task, willPerformHTTPRedirection: response, newRequest: request, completionHandler: completionHandler)
    }

    func handleResponse(_ session: URLSession, dataTask: URLSessionDataTask, response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            let ok = lock.withLock { () -> Bool in guard !finished else { return false }; failingResponse = response; return true }
            completionHandler(ok ? .allow : .cancel); return
        }
        if lock.withLock({ finished }) { completionHandler(.cancel); return }
        let enc = (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Encoding")?.trimmed.lowercased()
        let compressed = enc.map { !$0.isEmpty && $0 != "identity" } ?? false
        let expected: Int64? = (!compressed && response.expectedContentLength > 0) ? response.expectedContentLength : nil
        if let expected, expected > maxBytes {
            cancel(with: FileCacheError.fileTooLarge(actualBytes: expected, limitBytes: maxBytes)); completionHandler(.cancel); return
        }
        do {
            guard FileManager.default.createFile(atPath: destination.path, contents: nil) else { throw FileCacheError.writeFailed("임시 파일을 만들지 못했어요.") }
            let h = try FileHandle(forWritingTo: destination)
            let accepted = lock.withLock { () -> Bool in
                guard !finished else { return false }
                expectedBytes = expected; handle = h; return true
            }
            guard accepted else { try? h.close(); try? FileManager.default.removeItem(at: destination); completionHandler(.cancel); return }
            onProgress?(FileDownloadProgress(receivedBytes: 0, expectedBytes: expected))
            completionHandler(.allow)
        } catch {
            cancel(with: FileCacheError.writeFailed(error.localizedDescription)); completionHandler(.cancel)
        }
    }

    func handleData(_ session: URLSession, dataTask: URLSessionDataTask, data: Data) {
        enum Action { case none, failError(URLResponse, Data), failSize(Int64), failWrite(Error), progress(Int64, Int64?) }
        let action: Action = lock.withLock {
            if finished { return .none }
            if let resp = failingResponse {
                if errorBuffer.count < 16_384 { errorBuffer.append(data.prefix(16_384 - errorBuffer.count)) }
                return errorBuffer.count >= 16_384 ? .failError(resp, errorBuffer) : .none
            }
            let nextTotal = receivedBytes + Int64(data.count)
            if nextTotal > maxBytes { return .failSize(nextTotal) }
            guard let h = handle else { return .none }
            do {
                try h.write(contentsOf: data)
                receivedBytes = nextTotal
                let now = CFAbsoluteTimeGetCurrent()
                if (now - lastProgressReport) >= 0.05 || (expectedBytes.map { nextTotal >= $0 } ?? false) {
                    lastProgressReport = now; return .progress(nextTotal, expectedBytes)
                }
                return .none
            } catch { return .failWrite(error) }
        }
        switch action {
        case .none: break
        case .failError(let resp, let buf): cancel(with: validationError(for: resp, data: buf))
        case .failSize(let actual): cancel(with: FileCacheError.fileTooLarge(actualBytes: actual, limitBytes: maxBytes))
        case .failWrite(let err): cancel(with: FileCacheError.writeFailed(err.localizedDescription))
        case .progress(let rec, let exp): onProgress?(FileDownloadProgress(receivedBytes: rec, expectedBytes: exp))
        }
    }

    func handleCompletion(_ session: URLSession, task: URLSessionTask, error: Error?) {
        let snap = lock.withLock { (failingResponse, errorBuffer, terminalError, receivedBytes, expectedBytes) }
        if let stored = snap.2 { complete(with: .failure(stored)); return }
        if let failedResp = snap.0 { complete(with: .failure(validationError(for: failedResp, data: snap.1))); return }
        if let error { complete(with: .failure((error as? URLError).map(APIClient.mapURLError) ?? error)); return }
        if let exp = snap.4, snap.3 < exp { complete(with: .failure(APIError.offline)); return }
        onProgress?(FileDownloadProgress(receivedBytes: snap.3, expectedBytes: snap.4 ?? snap.3))
        complete(with: .success(()))
    }
}

import Foundation

/// How the owner arranges the 개발 list (server view `devorg`, one document on the hub so Mac and iPhone match).
public struct DevOrg: Codable, Sendable, Hashable {
    public struct Folder: Codable, Sendable, Hashable, Identifiable { public var id: String; public var name: String }
    public var folders: [Folder] = []
    /// New names for any folder key (a workspace key or an `f_…` id).
    public var names: [String: String] = [:]
    /// sessionId → folder key it was moved to.
    public var assign: [String: String] = [:]
    public var pinned: [String] = []
    public var archived: [String] = []

    public init() {}

    public func folderKey(of s: DevSession) -> String { movedTo(s.id) ?? s.repoKey }
    public func isCustom(_ key: String) -> Bool { folders.contains { $0.id == key } }
    public func name(of key: String, fallback: String) -> String {
        if let n = names[key], !n.isEmpty { return n }
        if let f = folders.first(where: { $0.id == key }) { return f.name }
        return fallback
    }
    public func isPinned(_ id: String) -> Bool { pinned.contains(id) }
    public func isArchived(_ id: String) -> Bool { archived.contains(id) }
}

struct DevOrgEnvelope: Decodable {
    var org: DevOrg

    private enum CodingKeys: String, CodingKey { case org }

    init(from decoder: Decoder) throws {
        if let c = try? decoder.container(keyedBy: CodingKeys.self), c.contains(.org) {
            self.org = try c.decode(DevOrg.self, forKey: .org)
        } else {
            self.org = try DevOrg(from: decoder)
        }
    }
}

extension DevOrg {
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        folders = (try? c.decode([Folder].self, forKey: .folders)) ?? []
        names = (try? c.decode([String: String].self, forKey: .names)) ?? [:]
        assign = (try? c.decode([String: String].self, forKey: .assign)) ?? [:]
        pinned = (try? c.decode([String].self, forKey: .pinned)) ?? []
        archived = (try? c.decode([String].self, forKey: .archived)) ?? []
    }
}

extension DevStore {
    static var orgCacheURL: URL {
        orgCacheURL(for: "default")
    }

    static func orgCacheURL(for scope: String) -> URL {
        let safe = scope.isEmpty ? "default" : scope
        return (FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first ?? URL(fileURLWithPath: NSTemporaryDirectory()))
            .appending(path: "ax-studio-dev-org-\(safe).json")
    }

    var effectiveOrgCacheURL: URL? {
        guard usesScopedListCache, let cfg = client()?.config else { return nil }
        return Self.orgCacheURL(for: AppStore.cacheScope(cfg))
    }

    public func loadOrg() async {
        let connGen = connectionGen
        if org == DevOrg(),
           let cacheURL = effectiveOrgCacheURL,
           let data = try? Data(contentsOf: cacheURL),
           let v = try? AXJSON.decoder.decode(DevOrg.self, from: data) {
            org = v
        }
        let version = orgVersion
        guard let client = client(), let env: DevOrgEnvelope = try? await client.view("devorg") else { return }
        // the 15 s poll must not undo a change made (or still saving) while it loaded or cross server boundaries
        guard connGen == connectionGen, version == orgVersion, orgSaving == 0 else { return }
        org = env.org
        if let cacheURL = effectiveOrgCacheURL, let data = try? AXJSON.encoder.encode(env.org) {
            try? data.write(to: cacheURL, options: .atomic)
        }
    }

    /// Serializes org mutations in FIFO order with `connectionGen` guards so concurrent operations
    /// never race or roll back another mutation, and stale replies after `disconnect()` are discarded.
    @discardableResult
    public func organize(_ op: String, _ body: [String: JSONValue] = [:], local: ((inout DevOrg) -> Void)? = nil) async -> String? {
        let connGen = connectionGen
        let previous = orgSerialTask
        var finishBarrier: (() -> Void)?
        let barrier = Task<Void, Never> {
            await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                finishBarrier = { cont.resume() }
            }
        }
        orgSerialTask = barrier
        defer { finishBarrier?() }

        if let previous {
            await previous.value
        }
        guard connGen == connectionGen else { return nil }

        let before = org
        local?(&org)
        orgVersion += 1
        guard let client = client() else {
            org = before
            return nil
        }
        var b = body; b["op"] = .string(op)
        orgSaving += 1
        do {
            let env: DevOrgResult = try await client.action("devorg", "set", b)
            guard connGen == connectionGen else { return nil }
            orgSaving = max(0, orgSaving - 1)
            orgVersion += 1
            if orgSaving == 0 {
                org = env.org
                if let cacheURL = effectiveOrgCacheURL, let data = try? AXJSON.encoder.encode(env.org) {
                    try? data.write(to: cacheURL, options: .atomic)
                }
            }
            error = nil
            return env.folderId
        } catch {
            guard connGen == connectionGen else { return nil }
            orgSaving = max(0, orgSaving - 1)
            orgVersion += 1
            org = before
            self.error = error.localizedDescription
            await loadOrg() // e.g. a folder another device deleted
            return nil
        }
    }

    public func pin(_ id: String, _ on: Bool) async {
        await organize("pin", ["sessionId": .string(id), "on": .bool(on)]) { o in
            o.pinned.removeAll { $0 == id }; if on { o.pinned.insert(id, at: 0) }
        }
    }
    public func archive(_ ids: [String], _ on: Bool) async {
        await organize("archive", ["sessionIds": .array(ids.map(JSONValue.string)), "on": .bool(on)]) { o in
            if on { o.archived.append(contentsOf: ids.filter { !o.archived.contains($0) }); o.pinned.removeAll { ids.contains($0) } }
            else { o.archived.removeAll { ids.contains($0) } }
        }
    }
    public func move(_ ids: [String], to key: String?) async {
        await organize("move", ["sessionIds": .array(ids.map(JSONValue.string)), "folder": .string(key ?? "")]) { o in
            for id in ids { if let key { o.assign[id] = key } else { o.assign[id] = nil } }
        }
    }
    public func createFolder(_ name: String, with ids: [String] = []) async {
        await organize("createFolder", ["name": .string(name), "sessionIds": .array(ids.map(JSONValue.string))])
    }
    public func renameFolder(_ key: String, _ name: String) async {
        await organize("renameFolder", ["key": .string(key), "name": .string(name)]) { o in
            if let i = o.folders.firstIndex(where: { $0.id == key }) { o.folders[i].name = name } else { o.names[key] = name.isEmpty ? nil : name }
        }
    }
    public func deleteFolder(_ key: String) async {
        await organize("deleteFolder", ["key": .string(key)]) { o in
            o.folders.removeAll { $0.id == key }
            o.assign = o.assign.filter { $0.value != key }
        }
    }
}

struct DevOrgResult: Decodable {
    var org: DevOrg
    var folderId: String?

    private enum CodingKeys: String, CodingKey { case org, folderId }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.folderId = try? c.decodeIfPresent(String.self, forKey: .folderId)
        if c.contains(.org) {
            self.org = try c.decode(DevOrg.self, forKey: .org)
        } else {
            self.org = try DevOrg(from: decoder)
        }
    }
}

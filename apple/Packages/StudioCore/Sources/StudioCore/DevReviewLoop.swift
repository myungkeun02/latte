import Foundation

// MARK: - #8 Issues

public struct DevIssueRef: Codable, Sendable, Hashable {
    public var source: String; public var identifier: String; public var number: Int?; public var url: String; public var title: String?
    public init(source: String, identifier: String, number: Int? = nil, url: String = "", title: String? = nil) {
        self.source = source; self.identifier = identifier; self.number = number; self.url = url; self.title = title
    }
}

public struct DevIssueLabel: Codable, Sendable, Hashable {
    public var name: String; public var color: String?
}

public struct DevIssue: Codable, Sendable, Hashable, Identifiable {
    public var source: String; public var id: String; public var number: Int?; public var identifier: String
    public var title: String; public var body: String?; public var state: String; public var url: String
    public var author: String?; public var labels: [DevIssueLabel]; public var assignees: [String]
    public var updatedAt: Date?; public var priority: Int?; public var suggestedBranch: String?; public var linkedSessionId: String?
    public var isLinear: Bool { source == "linear" }

    enum CodingKeys: String, CodingKey {
        case source, id, number, identifier, title, body, state, url, author, labels, assignees, updatedAt, priority, suggestedBranch, linkedSessionId
    }

    public init(source: String, id: String, number: Int? = nil, identifier: String, title: String, body: String? = nil,
                state: String = "OPEN", url: String = "", author: String? = nil, labels: [DevIssueLabel] = [],
                assignees: [String] = [], updatedAt: Date? = nil, priority: Int? = nil, suggestedBranch: String? = nil, linkedSessionId: String? = nil) {
        self.source = source; self.id = id; self.number = number; self.identifier = identifier; self.title = title
        self.body = body; self.state = state; self.url = url; self.author = author; self.labels = labels
        self.assignees = assignees; self.updatedAt = updatedAt; self.priority = priority
        self.suggestedBranch = suggestedBranch; self.linkedSessionId = linkedSessionId
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        source = c.decodeString(.source, default: "github"); identifier = c.decodeString(.identifier)
        id = c.decodeString(.id, default: "\(source):\(identifier)"); number = c.decodeLossy(.number)
        title = c.decodeString(.title); body = c.decodeLossy(.body); state = c.decodeString(.state, default: "OPEN")
        url = c.decodeString(.url); author = c.decodeLossy(.author); labels = c.decodeLossy(.labels, default: [])
        assignees = c.decodeLossy(.assignees, default: []); updatedAt = c.decodeLossy(.updatedAt)
        priority = c.decodeLossy(.priority); suggestedBranch = c.decodeLossy(.suggestedBranch); linkedSessionId = c.decodeLossy(.linkedSessionId)
    }
}

public struct DevIssueList: Decodable, Sendable {
    public var issues: [DevIssue]; public var linearEnabled: Bool; public var linearError: String?; public var githubError: String?
    enum CodingKeys: String, CodingKey { case issues, linearEnabled, linearError, githubError }
    public init(issues: [DevIssue] = [], linearEnabled: Bool = false, linearError: String? = nil, githubError: String? = nil) {
        self.issues = issues; self.linearEnabled = linearEnabled; self.linearError = linearError; self.githubError = githubError
    }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        issues = c.decodeLossy(.issues, default: []); linearEnabled = c.decodeBool(.linearEnabled)
        linearError = c.decodeLossy(.linearError); githubError = c.decodeLossy(.githubError)
    }
}

// MARK: - #1 Fan-out

public struct DevFanoutSummary: Codable, Sendable, Hashable {
    public var groupId: String; public var variantCount: Int; public var status: String; public var isWinner: Bool?
}

public struct DevFanoutVariant: Decodable, Sendable, Hashable, Identifiable {
    public var sessionId: String; public var model: String; public var branch: String; public var worktreePath: String
    public var status: String; public var pickedHunks: Int?; public var error: String?
    public var id: String { sessionId.isEmpty ? "\(model)-\(branch)" : sessionId }

    enum CodingKeys: String, CodingKey { case sessionId, model, branch, worktreePath, status, pickedHunks, error }
    public init(sessionId: String, model: String, branch: String = "", worktreePath: String = "", status: String = "done", pickedHunks: Int? = nil, error: String? = nil) {
        self.sessionId = sessionId; self.model = model; self.branch = branch; self.worktreePath = worktreePath
        self.status = status; self.pickedHunks = pickedHunks; self.error = error
    }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = c.decodeString(.sessionId); model = c.decodeString(.model); branch = c.decodeString(.branch)
        worktreePath = c.decodeString(.worktreePath); status = c.decodeString(.status, default: "error")
        pickedHunks = c.decodeLossy(.pickedHunks); error = c.decodeLossy(.error)
    }
    public var statusLabel: String {
        switch status {
        case "running": "작업 중"
        case "done": "완료"
        case "picked": "채택됨"
        case "discarded": "정리됨"
        case "error": "오류"
        default: status
        }
    }
}

public struct DevFanoutGroup: Decodable, Sendable, Hashable, Identifiable {
    public var id: String; public var host: String?; public var title: String; public var prompt: String; public var repoPath: String
    public var baseRef: String?; public var baseSha: String?; public var branchPrefix: String?; public var status: String
    public var winnerSessionId: String?; public var variants: [DevFanoutVariant]; public var createdAt: Date?; public var updatedAt: Date?

    enum CodingKeys: String, CodingKey { case id, host, title, prompt, repoPath, baseRef, baseSha, branchPrefix, status, winnerSessionId, variants, createdAt, updatedAt }
    public init(id: String, host: String? = nil, title: String = "", prompt: String = "", repoPath: String = "",
                baseRef: String? = nil, baseSha: String? = nil, branchPrefix: String? = nil, status: String = "ready",
                winnerSessionId: String? = nil, variants: [DevFanoutVariant] = [], createdAt: Date? = nil, updatedAt: Date? = nil) {
        self.id = id; self.host = host; self.title = title; self.prompt = prompt; self.repoPath = repoPath
        self.baseRef = baseRef; self.baseSha = baseSha; self.branchPrefix = branchPrefix; self.status = status
        self.winnerSessionId = winnerSessionId; self.variants = variants; self.createdAt = createdAt; self.updatedAt = updatedAt
    }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        guard let decodedId: String = c.decodeLossy(.id), !decodedId.isEmpty else {
            throw DecodingError.keyNotFound(CodingKeys.id, .init(codingPath: decoder.codingPath, debugDescription: "Missing fanout group id"))
        }
        id = decodedId; host = c.decodeLossy(.host); title = c.decodeString(.title, default: "병렬 비교")
        prompt = c.decodeString(.prompt); repoPath = c.decodeString(.repoPath); baseRef = c.decodeLossy(.baseRef)
        baseSha = c.decodeLossy(.baseSha); branchPrefix = c.decodeLossy(.branchPrefix); status = c.decodeString(.status, default: "ready")
        winnerSessionId = c.decodeLossy(.winnerSessionId); variants = c.decodeLossy(.variants, default: [])
        createdAt = c.decodeLossy(.createdAt); updatedAt = c.decodeLossy(.updatedAt)
    }
    public var statusLabel: String {
        if status == "ready", winnerSessionId?.isEmpty == false { return "채택 완료" }
        return switch status {
        case "running": "경쟁 실행 중"
        case "ready": "비교 가능"
        case "picked": "채택 완료"
        case "merged": "병합 완료"
        case "discarded": "정리됨"
        default: status
        }
    }
    public var needsAttention: Bool {
        status == "running" || (status == "ready" && (winnerSessionId?.trimmed.isEmpty ?? true))
    }
}

public struct DevFanoutCompareVariant: Decodable, Sendable, Identifiable {
    public var variant: DevFanoutVariant; public var session: DevSession?; public var diff: DevDiff
    public var id: String { variant.id }
    enum CodingKeys: String, CodingKey { case variant, session, diff }
    public init(variant: DevFanoutVariant, session: DevSession? = nil, diff: DevDiff = DevDiff()) {
        self.variant = variant; self.session = session; self.diff = diff
    }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        variant = try c.decode(DevFanoutVariant.self, forKey: .variant)
        session = c.decodeLossy(.session); diff = c.decodeLossy(.diff, default: DevDiff())
    }
    public var totalAdditions: Int { (diff.files ?? []).reduce(0) { $0 + ($1.additions ?? 0) } }
    public var totalDeletions: Int { (diff.files ?? []).reduce(0) { $0 + ($1.deletions ?? 0) } }
    public var fileCount: Int { diff.files?.count ?? 0 }
}

public struct DevFanoutCompare: Decodable, Sendable { public var group: DevFanoutGroup; public var variants: [DevFanoutCompareVariant] }

public struct DevFanoutListResponse: Decodable, Sendable {
    public var fanouts: [DevFanoutGroup]
    enum CodingKeys: String, CodingKey { case fanouts }
    public init(fanouts: [DevFanoutGroup] = []) { self.fanouts = fanouts }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        guard var arr = try? c.nestedUnkeyedContainer(forKey: .fanouts) else { fanouts = []; return }
        var items: [DevFanoutGroup] = []
        while !arr.isAtEnd {
            if let g = try? arr.decode(DevFanoutGroup.self) { items.append(g) } else { _ = try? arr.decode(JSONValue.self) }
        }
        fanouts = items
    }
}

public enum FanoutHunkSelection {
    public static func key(sessionId: String, file: String, hunk: ParsedDiffHunk) -> String {
        "\(sessionId)|\(file)|\(hunk.header)|\(hunk.lines.map(\.raw).joined(separator: "\n"))"
    }
    public static func pruneWinnerKeys(_ pickedKeys: Set<String>, winnerSessionId: String) -> Set<String> {
        winnerSessionId.isEmpty ? pickedKeys : pickedKeys.filter { !$0.hasPrefix("\(winnerSessionId)|") }
    }
    public static func buildPatches(variants: [DevFanoutCompareVariant], parsedBySession: [String: [ParsedDiffFile]],
                                    pickedKeys: Set<String>, excludingWinner winnerSessionId: String) -> [DevFanoutHunkPatch] {
        var out: [DevFanoutHunkPatch] = []
        for item in variants {
            let sid = item.variant.sessionId
            guard !sid.isEmpty, sid != winnerSessionId, item.variant.status != "discarded", item.diff.truncated != true else { continue }
            for file in parsedBySession[sid] ?? UnifiedDiffParser.parse(item.diff.patch ?? "") {
                let ids = Set(file.hunks.filter { pickedKeys.contains(key(sessionId: sid, file: file.displayPath, hunk: $0)) }.map(\.id))
                if !ids.isEmpty {
                    let patch = file.standalonePatch(forHunkIndices: ids)
                    if !patch.isEmpty { out.append(DevFanoutHunkPatch(file: file.displayPath, patch: patch)) }
                }
            }
        }
        return out
    }
}

public struct DevFanoutHunkPatch: Codable, Sendable, Hashable {
    public var file: String; public var patch: String
    public init(file: String, patch: String) { self.file = file; self.patch = patch }
}

public struct DevFanoutPickResult: Decodable, Sendable {
    public var fanout: DevFanoutGroup?; public var winnerSessionId: String?; public var mode: String?
    public var mergedCommit: String?; public var appliedHunks: Int?; public var discarded: [String]?
}

public enum FanoutMergePolicy {
    public static func canMerge(adoptedWinnerId: String?, selectedWinnerId: String) -> Bool {
        adoptedWinnerId?.isEmpty == false && !selectedWinnerId.isEmpty && adoptedWinnerId == selectedWinnerId
    }
    public static func shouldAllowProtected(mode: String, explicitlyAllowed: Bool) -> Bool { mode == "merge" && explicitlyAllowed }
    public static func targetAfterVariantBrowse(currentTarget: String, adoptedWinnerId: String?, isSettled: Bool) -> String {
        (isSettled && adoptedWinnerId?.isEmpty == false) ? adoptedWinnerId! : currentTarget
    }
    public static func protectedKeepSessionId(adoptedWinnerId: String?, selectedWinnerId: String, keepWinner: Bool) -> String? {
        if let adopted = adoptedWinnerId, !adopted.isEmpty { return adopted }
        return (keepWinner && !selectedWinnerId.isEmpty) ? selectedWinnerId : nil
    }
    public static func restoredDraftOnFailure(currentDraft: String, savedDraft: String, sentPrompt _: String) -> String {
        if savedDraft.trimmed.isEmpty { return currentDraft }
        if currentDraft.trimmed.isEmpty { return savedDraft }
        return "\(savedDraft)\n\(currentDraft)"
    }
    public static func isProtectedBranch(_ baseRef: String?) -> Bool {
        guard var norm = baseRef?.nonEmptyTrimmed else { return true }
        for prefix in ["refs/remotes/origin/", "refs/heads/", "origin/"] where norm.hasPrefix(prefix) {
            norm = String(norm.dropFirst(prefix.count))
        }
        let lower = norm.lowercased()
        return ["main", "master", "production", "prod"].contains(lower) || lower.hasPrefix("release/")
    }
    public static func visibleFanouts(_ groups: [DevFanoutGroup], maxSettled: Int = 2) -> [DevFanoutGroup] {
        let active = groups.filter { $0.status != "discarded" }
        return active.filter(\.needsAttention) + active.filter { !$0.needsAttention }.prefix(max(0, maxSettled))
    }
    public static func canProceedWithMerge(baseRef: String?, allowProtected: Bool) -> Bool { !isProtectedBranch(baseRef) || allowProtected }
    public static func effectiveDiscardKeepSessionId(keepIdForDiscard: String?, discardableOthersCount: Int) -> String? {
        guard let keep = keepIdForDiscard, !keep.isEmpty, discardableOthersCount > 0 else { return nil }
        return keep
    }
    public static func shouldShowSideBySide(availableWidth: Double, variantCount: Int, isRegularOrMac: Bool) -> Bool {
        isRegularOrMac && variantCount >= 2 && availableWidth >= Double(variantCount) * 340.0
    }
}

// MARK: - #5 Git / PR / CI Loop

public struct DevGitStatus: Decodable, Sendable, Hashable {
    public var branch: String; public var upstream: String?; public var ahead: Int; public var behind: Int
    public var staged: Int; public var unstaged: Int; public var untracked: Int; public var clean: Bool
    enum CodingKeys: String, CodingKey { case branch, upstream, ahead, behind, staged, unstaged, untracked, clean }
    public init(branch: String = "", upstream: String? = nil, ahead: Int = 0, behind: Int = 0, staged: Int = 0, unstaged: Int = 0, untracked: Int = 0, clean: Bool = true) {
        self.branch = branch; self.upstream = upstream; self.ahead = ahead; self.behind = behind
        self.staged = staged; self.unstaged = unstaged; self.untracked = untracked; self.clean = clean
    }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        branch = c.decodeString(.branch); upstream = c.decodeLossy(.upstream)
        ahead = c.decodeInt(.ahead); behind = c.decodeInt(.behind)
        staged = c.decodeInt(.staged); unstaged = c.decodeInt(.unstaged); untracked = c.decodeInt(.untracked)
        clean = c.decodeBool(.clean, default: staged + unstaged + untracked == 0)
    }
    public var totalDirty: Int { staged + unstaged + untracked }
}

public struct DevGitDraft: Decodable, Sendable { public var title: String; public var body: String; public var branch: String; public var base: String }
public struct DevGitCommitResult: Decodable, Sendable {
    public var committed: Bool; public var sha: String?; public var branch: String?; public var summary: String?
    public var hookFailed: Bool?; public var output: String?; public var stagedFiles: [String]?; public var fixPrompt: String?
}
public struct DevGitPushResult: Decodable, Sendable { public var pushed: Bool; public var branch: String; public var behindRemote: Bool?; public var output: String? }
public struct DevGitCreatePrResult: Decodable, Sendable {
    public var number: Int; public var url: String; public var title: String; public var isDraft: Bool?; public var branch: String?; public var base: String?
}

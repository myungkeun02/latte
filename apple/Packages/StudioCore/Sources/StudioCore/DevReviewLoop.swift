import Foundation

/// Models for Orca-parity Review Loop:
///   - #1 Multi-agent Worktree Fan-out & Side-by-Side Diff Compare / Pick / Cherry-pick / Merge
///   - #5 Git Commit / Push / PR / CI Status Loop
///   - #8 GitHub & Optional Linear Issues Drawer

// MARK: - #8 Issues

public struct DevIssueRef: Codable, Sendable, Hashable {
    public var source: String
    public var identifier: String
    public var number: Int?
    public var url: String
    public var title: String?

    public init(source: String, identifier: String, number: Int? = nil, url: String = "", title: String? = nil) {
        self.source = source
        self.identifier = identifier
        self.number = number
        self.url = url
        self.title = title
    }
}

public struct DevIssueLabel: Codable, Sendable, Hashable {
    public var name: String
    public var color: String?
}

public struct DevIssue: Codable, Sendable, Hashable, Identifiable {
    public var source: String
    public var id: String
    public var number: Int?
    public var identifier: String
    public var title: String
    public var body: String?
    public var state: String
    public var url: String
    public var author: String?
    public var labels: [DevIssueLabel]
    public var assignees: [String]
    public var updatedAt: Date?
    public var priority: Int?
    public var suggestedBranch: String?
    public var linkedSessionId: String?

    public var isLinear: Bool { source == "linear" }

    enum CodingKeys: String, CodingKey {
        case source, id, number, identifier, title, body, state, url, author, labels, assignees, updatedAt, priority, suggestedBranch, linkedSessionId
    }

    public init(
        source: String,
        id: String,
        number: Int? = nil,
        identifier: String,
        title: String,
        body: String? = nil,
        state: String = "OPEN",
        url: String = "",
        author: String? = nil,
        labels: [DevIssueLabel] = [],
        assignees: [String] = [],
        updatedAt: Date? = nil,
        priority: Int? = nil,
        suggestedBranch: String? = nil,
        linkedSessionId: String? = nil
    ) {
        self.source = source; self.id = id; self.number = number; self.identifier = identifier; self.title = title
        self.body = body; self.state = state; self.url = url; self.author = author; self.labels = labels
        self.assignees = assignees; self.updatedAt = updatedAt; self.priority = priority
        self.suggestedBranch = suggestedBranch; self.linkedSessionId = linkedSessionId
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func opt<T: Decodable>(_ k: CodingKeys) -> T? { try? c.decodeIfPresent(T.self, forKey: k) }
        source = opt(.source) ?? "github"
        identifier = opt(.identifier) ?? ""
        id = opt(.id) ?? "\(source):\(identifier)"
        number = opt(.number)
        title = opt(.title) ?? ""
        body = opt(.body)
        state = opt(.state) ?? "OPEN"
        url = opt(.url) ?? ""
        author = opt(.author)
        labels = opt(.labels) ?? []
        assignees = opt(.assignees) ?? []
        updatedAt = opt(.updatedAt)
        priority = opt(.priority)
        suggestedBranch = opt(.suggestedBranch)
        linkedSessionId = opt(.linkedSessionId)
    }
}

public struct DevIssueList: Decodable, Sendable {
    public var issues: [DevIssue]
    public var linearEnabled: Bool
    public var linearError: String?
    public var githubError: String?

    enum CodingKeys: String, CodingKey { case issues, linearEnabled, linearError, githubError }

    public init(issues: [DevIssue] = [], linearEnabled: Bool = false, linearError: String? = nil, githubError: String? = nil) {
        self.issues = issues; self.linearEnabled = linearEnabled; self.linearError = linearError; self.githubError = githubError
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        issues = (try? c.decodeIfPresent([DevIssue].self, forKey: .issues)) ?? []
        linearEnabled = (try? c.decodeIfPresent(Bool.self, forKey: .linearEnabled)) ?? false
        linearError = try? c.decodeIfPresent(String.self, forKey: .linearError)
        githubError = try? c.decodeIfPresent(String.self, forKey: .githubError)
    }
}

// MARK: - #1 Fan-out

public struct DevFanoutSummary: Codable, Sendable, Hashable {
    public var groupId: String
    public var variantCount: Int
    public var status: String
    public var isWinner: Bool?
}

public struct DevFanoutVariant: Decodable, Sendable, Hashable, Identifiable {
    public var sessionId: String
    public var model: String
    public var branch: String
    public var worktreePath: String
    public var status: String
    public var pickedHunks: Int?
    public var error: String?
    public var id: String { sessionId.isEmpty ? "\(model)-\(branch)" : sessionId }

    enum CodingKeys: String, CodingKey {
        case sessionId, model, branch, worktreePath, status, pickedHunks, error
    }

    public init(
        sessionId: String,
        model: String,
        branch: String = "",
        worktreePath: String = "",
        status: String = "done",
        pickedHunks: Int? = nil,
        error: String? = nil
    ) {
        self.sessionId = sessionId; self.model = model; self.branch = branch; self.worktreePath = worktreePath
        self.status = status; self.pickedHunks = pickedHunks; self.error = error
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = (try? c.decodeIfPresent(String.self, forKey: .sessionId)) ?? ""
        model = (try? c.decodeIfPresent(String.self, forKey: .model)) ?? ""
        branch = (try? c.decodeIfPresent(String.self, forKey: .branch)) ?? ""
        worktreePath = (try? c.decodeIfPresent(String.self, forKey: .worktreePath)) ?? ""
        status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? "error"
        pickedHunks = try? c.decodeIfPresent(Int.self, forKey: .pickedHunks)
        error = try? c.decodeIfPresent(String.self, forKey: .error)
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
    public var id: String
    public var host: String?
    public var title: String
    public var prompt: String
    public var repoPath: String
    public var baseRef: String?
    public var baseSha: String?
    public var branchPrefix: String?
    public var status: String
    public var winnerSessionId: String?
    public var variants: [DevFanoutVariant]
    public var createdAt: Date?
    public var updatedAt: Date?

    enum CodingKeys: String, CodingKey {
        case id, host, title, prompt, repoPath, baseRef, baseSha, branchPrefix, status, winnerSessionId, variants, createdAt, updatedAt
    }

    public init(
        id: String,
        host: String? = nil,
        title: String = "",
        prompt: String = "",
        repoPath: String = "",
        baseRef: String? = nil,
        baseSha: String? = nil,
        branchPrefix: String? = nil,
        status: String = "ready",
        winnerSessionId: String? = nil,
        variants: [DevFanoutVariant] = [],
        createdAt: Date? = nil,
        updatedAt: Date? = nil
    ) {
        self.id = id; self.host = host; self.title = title; self.prompt = prompt; self.repoPath = repoPath
        self.baseRef = baseRef; self.baseSha = baseSha; self.branchPrefix = branchPrefix; self.status = status
        self.winnerSessionId = winnerSessionId; self.variants = variants; self.createdAt = createdAt; self.updatedAt = updatedAt
    }

    /// Lenient decoding so a partially populated or legacy fan-out group never drops the entire list.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func opt<T: Decodable>(_ k: CodingKeys) -> T? { try? c.decodeIfPresent(T.self, forKey: k) }
        guard let decodedId: String = opt(.id), !decodedId.isEmpty else {
            throw DecodingError.keyNotFound(CodingKeys.id, .init(codingPath: decoder.codingPath, debugDescription: "Missing fanout group id"))
        }
        id = decodedId
        host = opt(.host)
        title = opt(.title) ?? "병렬 비교"
        prompt = opt(.prompt) ?? ""
        repoPath = opt(.repoPath) ?? ""
        baseRef = opt(.baseRef)
        baseSha = opt(.baseSha)
        branchPrefix = opt(.branchPrefix)
        status = opt(.status) ?? "ready"
        winnerSessionId = opt(.winnerSessionId)
        variants = opt(.variants) ?? []
        createdAt = opt(.createdAt)
        updatedAt = opt(.updatedAt)
    }

    public var statusLabel: String {
        if status == "ready", let w = winnerSessionId, !w.isEmpty { return "채택 완료" }
        return switch status {
        case "running": "경쟁 실행 중"
        case "ready": "비교 가능"
        case "picked": "채택 완료"
        case "merged": "병합 완료"
        case "discarded": "정리됨"
        default: status
        }
    }

    /// True while the fan-out group still awaits an owner decision (running or ready without a chosen winner).
    public var needsAttention: Bool {
        if status == "running" { return true }
        if status == "ready" { return (winnerSessionId ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        return false
    }
}

public struct DevFanoutCompareVariant: Decodable, Sendable, Identifiable {
    public var variant: DevFanoutVariant
    public var session: DevSession?
    public var diff: DevDiff
    public var id: String { variant.id }

    enum CodingKeys: String, CodingKey { case variant, session, diff }

    public init(variant: DevFanoutVariant, session: DevSession? = nil, diff: DevDiff = DevDiff()) {
        self.variant = variant
        self.session = session
        self.diff = diff
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        variant = try c.decode(DevFanoutVariant.self, forKey: .variant)
        session = try? c.decodeIfPresent(DevSession.self, forKey: .session)
        diff = (try? c.decodeIfPresent(DevDiff.self, forKey: .diff)) ?? DevDiff()
    }

    public var totalAdditions: Int { (diff.files ?? []).reduce(0) { $0 + ($1.additions ?? 0) } }
    public var totalDeletions: Int { (diff.files ?? []).reduce(0) { $0 + ($1.deletions ?? 0) } }
    public var fileCount: Int { diff.files?.count ?? 0 }
}

public struct DevFanoutCompare: Decodable, Sendable {
    public var group: DevFanoutGroup
    public var variants: [DevFanoutCompareVariant]
}

public struct DevFanoutListResponse: Decodable, Sendable {
    public var fanouts: [DevFanoutGroup]

    enum CodingKeys: String, CodingKey { case fanouts }

    public init(fanouts: [DevFanoutGroup] = []) {
        self.fanouts = fanouts
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        guard var arr = try? c.nestedUnkeyedContainer(forKey: .fanouts) else {
            fanouts = []
            return
        }
        var items: [DevFanoutGroup] = []
        while !arr.isAtEnd {
            if let g = try? arr.decode(DevFanoutGroup.self) {
                items.append(g)
            } else {
                // Skip malformed entry instead of failing the entire fan-out list.
                _ = try? arr.decode(JSONValue.self)
            }
        }
        fanouts = items
    }
}

/// Pure helper for selecting non-winner hunks across fan-out variants so winner worktrees never re-apply their own patches.
public enum FanoutHunkSelection {
    public static func key(sessionId: String, file: String, hunk: ParsedDiffHunk) -> String {
        let body = hunk.lines.map(\.raw).joined(separator: "\n")
        return "\(sessionId)|\(file)|\(hunk.header)|\(body)"
    }

    public static func pruneWinnerKeys(_ pickedKeys: Set<String>, winnerSessionId: String) -> Set<String> {
        guard !winnerSessionId.isEmpty else { return pickedKeys }
        let prefix = "\(winnerSessionId)|"
        return pickedKeys.filter { !$0.hasPrefix(prefix) }
    }

    public static func buildPatches(
        variants: [DevFanoutCompareVariant],
        parsedBySession: [String: [ParsedDiffFile]],
        pickedKeys: Set<String>,
        excludingWinner winnerSessionId: String
    ) -> [DevFanoutHunkPatch] {
        var out: [DevFanoutHunkPatch] = []
        for item in variants {
            let sid = item.variant.sessionId
            guard !sid.isEmpty,
                  sid != winnerSessionId,
                  item.variant.status != "discarded",
                  item.diff.truncated != true else { continue }
            let files = parsedBySession[sid] ?? UnifiedDiffParser.parse(item.diff.patch ?? "")
            for file in files {
                let ids = Set(file.hunks.filter { pickedKeys.contains(key(sessionId: sid, file: file.displayPath, hunk: $0)) }.map(\.id))
                if !ids.isEmpty {
                    let patch = file.standalonePatch(forHunkIndices: ids)
                    if !patch.isEmpty {
                        out.append(DevFanoutHunkPatch(file: file.displayPath, patch: patch))
                    }
                }
            }
        }
        return out
    }
}

public struct DevFanoutHunkPatch: Codable, Sendable, Hashable {
    public var file: String
    public var patch: String
    public init(file: String, patch: String) {
        self.file = file
        self.patch = patch
    }
}

public struct DevFanoutPickResult: Decodable, Sendable {
    public var fanout: DevFanoutGroup?
    public var winnerSessionId: String?
    public var mode: String?
    public var mergedCommit: String?
    public var appliedHunks: Int?
    public var discarded: [String]?
}

/// Pure policy for fan-out merge gating, target preservation, and safe discard protection.
public enum FanoutMergePolicy {
    public static func canMerge(adoptedWinnerId: String?, selectedWinnerId: String) -> Bool {
        guard let adopted = adoptedWinnerId, !adopted.isEmpty, !selectedWinnerId.isEmpty else { return false }
        return adopted == selectedWinnerId
    }

    public static func shouldAllowProtected(mode: String, explicitlyAllowed: Bool) -> Bool {
        mode == "merge" && explicitlyAllowed
    }

    /// Browsing another variant never silently mutates the active target (prevents cherry-pick deadlocks and adopted-winner clobbering).
    public static func targetAfterVariantBrowse(currentTarget: String, adoptedWinnerId: String?, isSettled: Bool) -> String {
        if isSettled, let adopted = adoptedWinnerId, !adopted.isEmpty { return adopted }
        return currentTarget
    }

    /// When a winner has already been adopted, discard operations must ALWAYS preserve the adopted winner rather than a transient selection.
    public static func protectedKeepSessionId(adoptedWinnerId: String?, selectedWinnerId: String, keepWinner: Bool) -> String? {
        if let adopted = adoptedWinnerId, !adopted.isEmpty { return adopted }
        guard keepWinner, !selectedWinnerId.isEmpty else { return nil }
        return selectedWinnerId
    }

    /// Computes draft text to restore in the composer after a failed send without losing either the failed prompt or text typed in flight.
    public static func restoredDraftOnFailure(currentDraft: String, savedDraft: String, sentPrompt _: String) -> String {
        let hasSaved = !savedDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let hasCurrent = !currentDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if !hasSaved { return currentDraft }
        if !hasCurrent { return savedDraft }
        return "\(savedDraft)\n\(currentDraft)"
    }

    /// True when the merge target branch is treated as protected (or unspecified default branch).
    public static func isProtectedBranch(_ baseRef: String?) -> Bool {
        let trimmed = (baseRef ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return true }
        var normalized = trimmed
        for prefix in ["refs/remotes/origin/", "refs/heads/", "origin/"] {
            if normalized.hasPrefix(prefix) {
                normalized = String(normalized.dropFirst(prefix.count))
            }
        }
        let lower = normalized.lowercased()
        return lower == "main" || lower == "master" || lower == "production" || lower == "prod"
            || lower.hasPrefix("release/")
    }

    /// Filters fan-out groups for the overview/list section: always shows undecided groups (`needsAttention`)
    /// plus at most `maxSettled` recent settled (`picked`/`merged`) groups so completed comparisons never pile up unboundedly.
    public static func visibleFanouts(_ groups: [DevFanoutGroup], maxSettled: Int = 2) -> [DevFanoutGroup] {
        var undecided: [DevFanoutGroup] = []
        var settled: [DevFanoutGroup] = []
        for g in groups where g.status != "discarded" {
            if g.needsAttention {
                undecided.append(g)
            } else if settled.count < max(0, maxSettled) {
                settled.append(g)
            }
        }
        return undecided + settled
    }

    /// Gates the merge confirmation button so protected branches require explicit opt-in before firing the server call.
    public static func canProceedWithMerge(baseRef: String?, allowProtected: Bool) -> Bool {
        !isProtectedBranch(baseRef) || allowProtected
    }

    /// Resolves the `keepSessionId` passed to `fanoutDiscard`: when there are no other discardable variants ("전체 정리"), pass `nil` so the lone un-adopted worktree is actually deleted.
    public static func effectiveDiscardKeepSessionId(keepIdForDiscard: String?, discardableOthersCount: Int) -> String? {
        guard let keep = keepIdForDiscard, !keep.isEmpty, discardableOthersCount > 0 else { return nil }
        return keep
    }

    /// Requires at least 340pt per side-by-side column so iPad portrait (3 agents) and narrow windows fall back cleanly to segmented view.
    public static func shouldShowSideBySide(availableWidth: Double, variantCount: Int, isRegularOrMac: Bool) -> Bool {
        guard isRegularOrMac, variantCount >= 2 else { return false }
        return availableWidth >= Double(variantCount) * 340.0
    }
}

// MARK: - #5 Git / PR / CI Loop

public struct DevGitStatus: Decodable, Sendable, Hashable {
    public var branch: String
    public var upstream: String?
    public var ahead: Int
    public var behind: Int
    public var staged: Int
    public var unstaged: Int
    public var untracked: Int
    public var clean: Bool

    enum CodingKeys: String, CodingKey {
        case branch, upstream, ahead, behind, staged, unstaged, untracked, clean
    }

    public init(
        branch: String = "",
        upstream: String? = nil,
        ahead: Int = 0,
        behind: Int = 0,
        staged: Int = 0,
        unstaged: Int = 0,
        untracked: Int = 0,
        clean: Bool = true
    ) {
        self.branch = branch; self.upstream = upstream; self.ahead = ahead; self.behind = behind
        self.staged = staged; self.unstaged = unstaged; self.untracked = untracked; self.clean = clean
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func opt<T: Decodable>(_ k: CodingKeys) -> T? { try? c.decodeIfPresent(T.self, forKey: k) }
        branch = opt(.branch) ?? ""
        upstream = opt(.upstream)
        ahead = opt(.ahead) ?? 0
        behind = opt(.behind) ?? 0
        staged = opt(.staged) ?? 0
        unstaged = opt(.unstaged) ?? 0
        untracked = opt(.untracked) ?? 0
        clean = opt(.clean) ?? (staged + unstaged + untracked == 0)
    }

    public var totalDirty: Int { staged + unstaged + untracked }
}

public struct DevGitDraft: Decodable, Sendable {
    public var title: String
    public var body: String
    public var branch: String
    public var base: String
}

public struct DevGitCommitResult: Decodable, Sendable {
    public var committed: Bool
    public var sha: String?
    public var branch: String?
    public var summary: String?
    public var hookFailed: Bool?
    public var output: String?
    public var stagedFiles: [String]?
    public var fixPrompt: String?
}

public struct DevGitPushResult: Decodable, Sendable {
    public var pushed: Bool
    public var branch: String
    public var behindRemote: Bool?
    public var output: String?
}

public struct DevGitCreatePrResult: Decodable, Sendable {
    public var number: Int
    public var url: String
    public var title: String
    public var isDraft: Bool?
    public var branch: String?
    public var base: String?
}

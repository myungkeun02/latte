import Foundation

/// Sessions as a tree, the way the Claude desktop sidebar nests them: a child under its parent, a grandchild under the
/// child. Built from one list (a folder, the pinned section…): a session whose parent is not in that list is a root
/// there, and its row says "↳ parent". Every session appears exactly once, even when parent links form a loop.
public struct DevTree: Sendable {
    public struct Node: Sendable, Identifiable {
        public var session: DevSession
        public var children: [Node]
        /// Latest activity in this subtree: a busy child keeps its parent near the top.
        public var latest: Date
        public var id: String { session.id }
    }

    /// One visible line of the tree.
    public struct Row: Sendable, Identifiable, Hashable {
        public var session: DevSession
        public var depth: Int
        public var childCount: Int
        public var collapsed: Bool
        /// Something below this row works or waits for the owner (shown on a collapsed parent).
        public var activeBelow: Bool
        /// Exact count of working or waiting descendants under this node.
        public var activeBelowCount: Int
        /// Exact count of descendants currently running, waiting on background work, or rate-limited.
        public var workingBelowCount: Int
        /// The parent id when the parent is not in this list (another folder, archived, not loaded).
        public var detachedParent: String?
        /// True when this row is the last sibling under its parent (used to render `└` vs `├` tree rails).
        public var isLastSibling: Bool
        /// For each ancestor depth (0..<max(0, depth - 1)), whether a vertical continuation rail (`│`) should be drawn.
        public var ancestorHasNext: [Bool]
        public var id: String { session.id }

        /// True when this session itself is working-like or any descendant under it is working-like.
        public var isEffectivelyWorking: Bool { session.isWorkingLike || workingBelowCount > 0 }

        /// True when this row represents a subsession (nested under a parent or pointing to a detached parent).
        public var isSubsession: Bool { depth > 0 || detachedParent != nil }

        public init(
            session: DevSession,
            depth: Int,
            childCount: Int,
            collapsed: Bool,
            activeBelow: Bool,
            activeBelowCount: Int = 0,
            workingBelowCount: Int = 0,
            detachedParent: String? = nil,
            isLastSibling: Bool = true,
            ancestorHasNext: [Bool] = []
        ) {
            self.session = session
            self.depth = depth
            self.childCount = childCount
            self.collapsed = collapsed
            self.activeBelow = activeBelow
            self.activeBelowCount = activeBelowCount
            self.workingBelowCount = workingBelowCount
            self.detachedParent = detachedParent
            self.isLastSibling = isLastSibling
            self.ancestorHasNext = ancestorHasNext
        }
    }

    public let roots: [Node]

    public init(roots: [Node]) {
        self.roots = roots
    }

    public init(_ sessions: [DevSession]) {
        var byId: [String: DevSession] = [:]
        var order: [String] = []
        for s in sessions where byId[s.id] == nil { byId[s.id] = s; order.append(s.id) }
        func parentHere(_ s: DevSession) -> String? {
            guard let p = s.parentId, p != s.id, byId[p] != nil else { return nil }
            return p
        }
        var kids: [String: [String]] = [:]
        for id in order { if let p = parentHere(byId[id]!) { kids[p, default: []].append(id) } }

        var placed = Set<String>()
        func node(_ id: String) -> Node {
            placed.insert(id)
            var children: [Node] = []
            for c in kids[id] ?? [] where !placed.contains(c) { children.append(node(c)) }
            children.sort { $0.latest > $1.latest }
            let s = byId[id]!
            return Node(session: s, children: children, latest: children.map(\.latest).reduce(s.updatedAt, max))
        }
        var roots: [Node] = []
        for id in order where parentHere(byId[id]!) == nil { roots.append(node(id)) }
        // links that loop back on themselves never reach a root: the first of them in list order becomes one
        for id in order where !placed.contains(id) { roots.append(node(id)) }
        self.roots = roots.sorted { $0.latest > $1.latest }
    }

    /// Builds the full tree of `sessions`, keeping ONLY root trees where the root OR any descendant is working
    /// (`isWorkingLike`), sorted by latest subtree activity.
    public static func workingTrees(in sessions: [DevSession], now: Date = .now) -> DevTree {
        let full = DevTree(sessions)
        let kept = full.roots.filter { Self.hasWorking($0, now: now) }
        return DevTree(roots: kept)
    }

    /// Every session ID present in this tree (roots and all descendants), so lower sections can exclude whole trees
    /// without splitting a parent from its subsessions.
    public var allSessionIds: Set<String> {
        var ids = Set<String>()
        func collect(_ n: Node) {
            ids.insert(n.id)
            for c in n.children { collect(c) }
        }
        for r in roots { collect(r) }
        return ids
    }

    /// IDs of every node in this tree that has at least one child (useful for default-collapsing working trees).
    public var parentIds: Set<String> {
        var ids = Set<String>()
        func collect(_ n: Node) {
            if !n.children.isEmpty { ids.insert(n.id) }
            for c in n.children { collect(c) }
        }
        for r in roots { collect(r) }
        return ids
    }

    /// The visible lines, depth first; a collapsed session hides everything below it.
    /// Runs in O(N) via a single bottom-up pass for descendant active/working counts and O(1) membership lookup.
    public func rows(collapsed: Set<String> = [], now: Date = .now) -> [Row] {
        var allIds = Set<String>()
        var subtreeStats: [String: (activeBelow: Int, workingBelow: Int)] = [:]

        func computeStats(_ n: Node) -> (active: Int, working: Int) {
            allIds.insert(n.id)
            var activeBelow = 0
            var workingBelow = 0
            for c in n.children {
                let childStats = computeStats(c)
                activeBelow += childStats.active
                workingBelow += childStats.working
            }
            subtreeStats[n.id] = (activeBelow, workingBelow)
            let selfActive = Self.isActiveNode(n.session, now: now) ? 1 : 0
            let selfWorking = n.session.isWorkingLike(now: now) ? 1 : 0
            return (activeBelow + selfActive, workingBelow + selfWorking)
        }
        for r in roots { _ = computeStats(r) }

        var out: [Row] = []
        out.reserveCapacity(allIds.count)
        func walk(_ n: Node, depth: Int, isRoot: Bool, isLast: Bool, ancestorHasNext: [Bool]) {
            let folded = collapsed.contains(n.id) && !n.children.isEmpty
            let detached = isRoot && n.session.parentId != nil && n.session.parentId != n.id && !allIds.contains(n.session.parentId!)
            let stats = subtreeStats[n.id] ?? (0, 0)
            out.append(Row(
                session: n.session,
                depth: depth,
                childCount: n.children.count,
                collapsed: folded,
                activeBelow: stats.activeBelow > 0,
                activeBelowCount: stats.activeBelow,
                workingBelowCount: stats.workingBelow,
                detachedParent: detached ? n.session.parentId : nil,
                isLastSibling: isLast,
                ancestorHasNext: ancestorHasNext
            ))
            if !folded {
                let nextAncestors = depth > 0 ? (ancestorHasNext + [!isLast]) : ancestorHasNext
                for (idx, c) in n.children.enumerated() {
                    walk(c, depth: depth + 1, isRoot: false, isLast: idx == n.children.count - 1, ancestorHasNext: nextAncestors)
                }
            }
        }
        for (idx, r) in roots.enumerated() {
            walk(r, depth: 0, isRoot: true, isLast: idx == roots.count - 1, ancestorHasNext: [])
        }
        return out
    }

    public var count: Int { roots.reduce(0) { $0 + Self.size($1) } }

    public func contains(_ id: String) -> Bool { roots.contains { Self.find(id, in: $0) } }

    static func size(_ n: Node) -> Int { 1 + n.children.reduce(0) { $0 + size($1) } }
    static func find(_ id: String, in n: Node) -> Bool { n.id == id || n.children.contains { find(id, in: $0) } }
    static func active(_ n: Node) -> Bool { countActive(n, now: .now) > 0 }
    static func isActiveNode(_ s: DevSession, now: Date) -> Bool {
        s.isWorkingLike(now: now) || s.waiting != nil || s.openAskCount > 0 || s.phase(now: now) == .needsYou
    }
    static func countActive(_ n: Node, now: Date) -> Int {
        (isActiveNode(n.session, now: now) ? 1 : 0) + n.children.reduce(0) { $0 + countActive($1, now: now) }
    }
    static func countWorking(_ n: Node, now: Date) -> Int {
        (n.session.isWorkingLike(now: now) ? 1 : 0) + n.children.reduce(0) { $0 + countWorking($1, now: now) }
    }
    static func hasWorking(_ n: Node, now: Date) -> Bool {
        n.session.isWorkingLike(now: now) || n.children.contains { hasWorking($0, now: now) }
    }
}

extension DevOrg {
    /// The folder a session is listed in: where the owner moved it (or an ancestor); else its tree's root repository,
    /// so a tree stays together (worktree children often carry another repository name).
    public func folderKey(of s: DevSession, in byId: [String: DevSession]) -> String {
        var seen: Set<String> = []
        var cur = s
        while seen.insert(cur.id).inserted {
            if let k = movedTo(cur.id) { return k }
            guard let p = attachedParent(of: cur, in: byId) else { break }
            cur = p
        }
        return cur.repoKey
    }

    /// Pinned, or under a pinned parent: the pinned section shows the whole tree, like the desktop sidebar.
    public func isPinnedTree(_ s: DevSession, in byId: [String: DevSession]) -> Bool {
        var seen: Set<String> = []
        var cur: DevSession? = s
        while let c = cur, seen.insert(c.id).inserted {
            if isPinned(c.id) { return true }
            cur = attachedParent(of: c, in: byId)
        }
        return false
    }

    /// The parent a session stays with: loaded and not archived (an archived parent leaves its children where they are).
    func attachedParent(of s: DevSession, in byId: [String: DevSession]) -> DevSession? {
        guard let p = s.parentId, p != s.id, let parent = byId[p], !isArchived(p) else { return nil }
        return parent
    }

    /// The folder the owner moved this session to, if that folder still exists.
    func movedTo(_ id: String) -> String? {
        guard let k = assign[id], !k.hasPrefix("f_") || folders.contains(where: { $0.id == k }) else { return nil }
        return k
    }
}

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
        /// The parent id when the parent is not in this list (another folder, archived, not loaded).
        public var detachedParent: String?
        public var id: String { session.id }
    }

    public let roots: [Node]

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

    /// The visible lines, depth first; a collapsed session hides everything below it.
    public func rows(collapsed: Set<String> = []) -> [Row] {
        var out: [Row] = []
        func walk(_ n: Node, depth: Int, isRoot: Bool) {
            let folded = collapsed.contains(n.id) && !n.children.isEmpty
            let detached = isRoot && n.session.parentId != nil && n.session.parentId != n.id && !contains(n.session.parentId!)
            out.append(Row(session: n.session, depth: depth, childCount: n.children.count, collapsed: folded,
                           activeBelow: n.children.contains(where: Self.active), detachedParent: detached ? n.session.parentId : nil))
            if !folded { for c in n.children { walk(c, depth: depth + 1, isRoot: false) } }
        }
        for r in roots { walk(r, depth: 0, isRoot: true) }
        return out
    }

    public var count: Int { roots.reduce(0) { $0 + Self.size($1) } }

    public func contains(_ id: String) -> Bool { roots.contains { Self.find(id, in: $0) } }

    static func size(_ n: Node) -> Int { 1 + n.children.reduce(0) { $0 + size($1) } }
    static func find(_ id: String, in n: Node) -> Bool { n.id == id || n.children.contains { find(id, in: $0) } }
    static func active(_ n: Node) -> Bool { n.session.isRunning || n.session.waiting != nil || n.children.contains(where: active) }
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

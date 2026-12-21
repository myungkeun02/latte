import Foundation

public enum DevPaneKind: String, Codable, Hashable, Sendable, CaseIterable, Identifiable {
    case chat, diff, preview, simulator, terminal, pr, issues, sessions
    public var id: String { rawValue }
    public var title: String {
        switch self {
        case .chat: "채팅"
        case .diff: "변경"
        case .preview: "미리보기"
        case .simulator: "시뮬레이터"
        case .terminal: "터미널"
        case .pr: "PR"
        case .issues: "이슈"
        case .sessions: "세션"
        }
    }
    public var symbol: String {
        switch self {
        case .chat: "bubble.left.and.bubble.right"
        case .diff: "plusminus"
        case .preview: "globe"
        case .simulator: "iphone"
        case .terminal: "terminal"
        case .pr: "arrow.triangle.pull"
        case .issues: "smallcircle.filled.circle"
        case .sessions: "point.3.connected.trianglepath.dotted"
        }
    }
}

public enum DevSplitAxis: String, Codable, Hashable, Sendable { case horizontal, vertical }

public indirect enum DevSplitNode: Codable, Hashable, Sendable, Identifiable {
    case leaf(id: UUID, kind: DevPaneKind)
    case split(id: UUID, axis: DevSplitAxis, ratio: Double, first: DevSplitNode, second: DevSplitNode)

    public static let minRatio: Double = 0.18
    public static let maxRatio: Double = 0.82
    public static let maxLeaves: Int = DevPaneKind.allCases.count

    public var id: UUID { switch self { case .leaf(let id, _), .split(let id, _, _, _, _): id } }
    public static func clampRatio(_ value: Double) -> Double { value.isFinite ? min(maxRatio, max(minRatio, value)) : 0.5 }

    public static func clampedRatio(_ value: Double, usablePoints: Double, minFirstPoints: Double, minSecondPoints: Double) -> Double {
        let base = clampRatio(value)
        guard usablePoints.isFinite, usablePoints > 1 else { return base }
        let minA = max(0, minFirstPoints), minB = max(0, minSecondPoints)
        guard minA + minB > 0 else { return base }
        if usablePoints <= minA + minB { return clampRatio(minA / (minA + minB)) }
        let lower = max(minRatio, minA / usablePoints), upper = min(maxRatio, 1.0 - (minB / usablePoints))
        return lower >= upper ? clampRatio((lower + upper) / 2.0) : min(upper, max(lower, base))
    }

    public func minExtent(for axis: DevSplitAxis, dividerThickness: Double = 6) -> Double {
        switch self {
        case .leaf(_, let kind): return axis == .horizontal ? (kind == .chat ? 340 : 280) : 180
        case .split(_, let splitAxis, _, let a, let b):
            let ea = a.minExtent(for: axis, dividerThickness: dividerThickness), eb = b.minExtent(for: axis, dividerThickness: dividerThickness)
            return splitAxis == axis ? (ea + eb + dividerThickness) : max(ea, eb)
        }
    }

    public static func single(_ kind: DevPaneKind = .chat, id: UUID = UUID()) -> DevSplitNode { .leaf(id: id, kind: kind) }
    public var leafCount: Int { switch self { case .leaf: 1; case .split(_, _, _, let a, let b): a.leafCount + b.leafCount } }
    public var allKinds: [DevPaneKind] { switch self { case .leaf(_, let k): [k]; case .split(_, _, _, let a, let b): a.allKinds + b.allKinds } }
    public func contains(_ kind: DevPaneKind) -> Bool { switch self { case .leaf(_, let k): k == kind; case .split(_, _, _, let a, let b): a.contains(kind) || b.contains(kind) } }
    public func firstLeafId(of kind: DevPaneKind) -> UUID? { switch self { case .leaf(let id, let k): k == kind ? id : nil; case .split(_, _, _, let a, let b): a.firstLeafId(of: kind) ?? b.firstLeafId(of: kind) } }
    public var lastLeafId: UUID { switch self { case .leaf(let id, _): id; case .split(_, _, _, _, let b): b.lastLeafId } }
    public func kindOf(leafId: UUID) -> DevPaneKind? { switch self { case .leaf(let id, let k): id == leafId ? k : nil; case .split(_, _, _, let a, let b): a.kindOf(leafId: leafId) ?? b.kindOf(leafId: leafId) } }

    public func splitting(leafId: UUID, axis: DevSplitAxis, adding kind: DevPaneKind, ratio: Double = 0.5) -> DevSplitNode {
        guard leafCount < Self.maxLeaves, !contains(kind) else { return self }
        return splittingInner(leafId: leafId, axis: axis, adding: kind, ratio: Self.clampRatio(ratio))
    }

    private func splittingInner(leafId: UUID, axis: DevSplitAxis, adding kind: DevPaneKind, ratio: Double) -> DevSplitNode {
        switch self {
        case .leaf(let id, _): id == leafId ? .split(id: UUID(), axis: axis, ratio: ratio, first: self, second: .leaf(id: UUID(), kind: kind)) : self
        case .split(let id, let ax, let r, let a, let b):
            .split(id: id, axis: ax, ratio: r, first: a.splittingInner(leafId: leafId, axis: axis, adding: kind, ratio: ratio),
                   second: b.splittingInner(leafId: leafId, axis: axis, adding: kind, ratio: ratio))
        }
    }

    public func replacing(leafId: UUID, with kind: DevPaneKind) -> DevSplitNode {
        guard let cur = kindOf(leafId: leafId), cur != kind else { return self }
        return replacingInner(leafId: leafId, with: kind, swapLeafId: firstLeafId(of: kind), swapKind: cur)
    }

    private func replacingInner(leafId: UUID, with kind: DevPaneKind, swapLeafId: UUID?, swapKind: DevPaneKind) -> DevSplitNode {
        switch self {
        case .leaf(let id, _):
            if id == leafId { return .leaf(id: id, kind: kind) }
            if id == swapLeafId { return .leaf(id: id, kind: swapKind) }
            return self
        case .split(let id, let ax, let r, let a, let b):
            return .split(id: id, axis: ax, ratio: r,
                          first: a.replacingInner(leafId: leafId, with: kind, swapLeafId: swapLeafId, swapKind: swapKind),
                          second: b.replacingInner(leafId: leafId, with: kind, swapLeafId: swapLeafId, swapKind: swapKind))
        }
    }

    private static func collapse(id: UUID, axis: DevSplitAxis, ratio: Double, _ a: DevSplitNode?, _ b: DevSplitNode?) -> DevSplitNode? {
        switch (a, b) {
        case (nil, nil): nil
        case (let k?, nil), (nil, let k?): k
        case (let ka?, let kb?): .split(id: id, axis: axis, ratio: ratio, first: ka, second: kb)
        }
    }

    public func closing(leafId: UUID) -> DevSplitNode? {
        switch self {
        case .leaf(let id, _): id == leafId ? nil : self
        case .split(let id, let ax, let r, let a, let b): Self.collapse(id: id, axis: ax, ratio: r, a.closing(leafId: leafId), b.closing(leafId: leafId))
        }
    }

    public func normalized() -> DevSplitNode {
        var seen: Set<DevPaneKind> = []
        return normalizedInner(seen: &seen) ?? .single(.chat)
    }

    private func normalizedInner(seen: inout Set<DevPaneKind>) -> DevSplitNode? {
        switch self {
        case .leaf(let id, let kind): (seen.count < Self.maxLeaves && seen.insert(kind).inserted) ? .leaf(id: id, kind: kind) : nil
        case .split(let id, let ax, let r, let a, let b):
            Self.collapse(id: id, axis: ax, ratio: Self.clampRatio(r), a.normalizedInner(seen: &seen), b.normalizedInner(seen: &seen))
        }
    }

    public func updatingRatio(splitId: UUID, ratio: Double) -> DevSplitNode {
        switch self {
        case .leaf: self
        case .split(let id, let ax, let r, let a, let b):
            .split(id: id, axis: ax, ratio: id == splitId ? Self.clampRatio(ratio) : r,
                   first: a.updatingRatio(splitId: splitId, ratio: ratio), second: b.updatingRatio(splitId: splitId, ratio: ratio))
        }
    }

    public func ensuring(_ kind: DevPaneKind, axis: DevSplitAxis = .horizontal, ratio: Double = 0.55) -> DevSplitNode {
        if contains(kind) { return self }
        if case .leaf(let id, _) = self { return splitting(leafId: id, axis: axis, adding: kind, ratio: ratio) }
        return splitting(leafId: lastLeafId, axis: .vertical, adding: kind, ratio: 0.5)
    }

    public func toggling(_ kind: DevPaneKind) -> DevSplitNode {
        guard let id = firstLeafId(of: kind) else { return ensuring(kind) }
        if leafCount <= 1 { return kind == .chat ? self : .single(.chat) }
        return closing(leafId: id) ?? .single(.chat)
    }

    public func suggestedNextKind(from current: DevPaneKind) -> DevPaneKind? {
        let preferred: [DevPaneKind] = [.diff, .preview, .simulator, .terminal, .chat, .pr, .issues, .sessions]
        return preferred.first { $0 != current && !contains($0) }
    }
}

public enum DevWorkspacePreset: String, CaseIterable, Identifiable, Sendable {
    case singleChat, chatDiff, chatPreview, chatTerminal, chatDiffPreview, quad
    public var id: String { rawValue }
    public var title: String {
        switch self {
        case .singleChat: "채팅만"
        case .chatDiff: "채팅 | 변경"
        case .chatPreview: "채팅 | 미리보기"
        case .chatTerminal: "채팅 | 터미널"
        case .chatDiffPreview: "채팅 | 변경 · 미리보기"
        case .quad: "4분할 (채팅·터미널·변경·미리보기)"
        }
    }
    public var symbol: String {
        switch self {
        case .singleChat: "rectangle"
        case .chatDiff: "rectangle.split.2x1"
        case .chatPreview: "macwindow.on.rectangle"
        case .chatTerminal: "terminal"
        case .chatDiffPreview: "rectangle.rightthird.inset.filled"
        case .quad: "rectangle.split.2x2"
        }
    }
    public func makeTree() -> DevSplitNode {
        switch self {
        case .singleChat: .single(.chat)
        case .chatDiff: .split(id: UUID(), axis: .horizontal, ratio: 0.56, first: .single(.chat), second: .single(.diff))
        case .chatPreview: .split(id: UUID(), axis: .horizontal, ratio: 0.50, first: .single(.chat), second: .single(.preview))
        case .chatTerminal: .split(id: UUID(), axis: .horizontal, ratio: 0.56, first: .single(.chat), second: .single(.terminal))
        case .chatDiffPreview:
            .split(id: UUID(), axis: .horizontal, ratio: 0.50, first: .single(.chat),
                   second: .split(id: UUID(), axis: .vertical, ratio: 0.48, first: .single(.diff), second: .single(.preview)))
        case .quad:
            .split(id: UUID(), axis: .horizontal, ratio: 0.52,
                   first: .split(id: UUID(), axis: .vertical, ratio: 0.64, first: .single(.chat), second: .single(.terminal)),
                   second: .split(id: UUID(), axis: .vertical, ratio: 0.48, first: .single(.diff), second: .single(.preview)))
        }
    }
}

public struct DevSessionWorkspaceState: Codable, Hashable, Sendable {
    public var root: DevSplitNode; public var previewURL: String?; public var previewHost: String?; public var terminalMode: String?; public var updatedAt: Date
    public init(root: DevSplitNode = .single(.chat), previewURL: String? = nil, previewHost: String? = nil, terminalMode: String? = nil, updatedAt: Date = .now) {
        self.root = root; self.previewURL = previewURL; self.previewHost = previewHost; self.terminalMode = terminalMode; self.updatedAt = updatedAt
    }
}

public final class DevWorkspaceLayoutStore: @unchecked Sendable {
    public static let shared = DevWorkspaceLayoutStore()
    public static let defaultStoreKey = "ax.dev.workspaceLayouts.v1"
    public static let maxStoredSessions = 200

    private let defaults: UserDefaults; private let baseStoreKey: String; private let lock = NSLock()
    private var activeScope = ""; private var cachedAll: [String: DevSessionWorkspaceState]?

    public init(defaults: UserDefaults = .standard, storeKey: String = defaultStoreKey, scope: String = "") {
        self.defaults = defaults; self.baseStoreKey = storeKey; self.activeScope = scope
    }
    public static func storeKey(for scope: String, base: String = defaultStoreKey) -> String { scope.isEmpty ? base : "\(base).\(scope)" }
    public func setScope(_ scope: String) { lock.withLock { guard scope != activeScope else { return }; activeScope = scope; cachedAll = nil } }
    public var currentScope: String { lock.withLock { activeScope } }
    public func clearCurrentScope() { lock.withLock { cachedAll = [:]; defaults.removeObject(forKey: effectiveKeyLocked()) } }
    private func effectiveKeyLocked() -> String { Self.storeKey(for: activeScope, base: baseStoreKey) }
    public func state(for sessionId: String) -> DevSessionWorkspaceState { lock.withLock { loadAllLocked()[sessionId] ?? DevSessionWorkspaceState() } }
    public func hasSavedState(for sessionId: String) -> Bool { lock.withLock { loadAllLocked()[sessionId] != nil } }

    public func save(_ state: DevSessionWorkspaceState, for sessionId: String) {
        guard !sessionId.isEmpty else { return }
        lock.withLock {
            var all = loadAllLocked(), stamped = state
            stamped.root = stamped.root.normalized(); stamped.updatedAt = .now
            all[sessionId] = stamped
            if all.count > Self.maxStoredSessions {
                all = Dictionary(uniqueKeysWithValues: all.sorted { $0.value.updatedAt > $1.value.updatedAt }.prefix(Self.maxStoredSessions).map { ($0.key, $0.value) })
            }
            cachedAll = all; persistLocked(all)
        }
    }

    public func reset(for sessionId: String) {
        lock.withLock { var all = loadAllLocked(); all.removeValue(forKey: sessionId); cachedAll = all; persistLocked(all) }
    }

    private struct LossyEntry: Decodable {
        let value: DevSessionWorkspaceState?
        init(from decoder: Decoder) {
            if var s = try? DevSessionWorkspaceState(from: decoder) { s.root = s.root.normalized(); value = s } else { value = nil }
        }
    }

    private func loadAllLocked() -> [String: DevSessionWorkspaceState] {
        if let cachedAll { return cachedAll }
        guard let data = defaults.data(forKey: effectiveKeyLocked()),
              let raw = try? JSONDecoder().decode([String: LossyEntry].self, from: data) else { cachedAll = [:]; return [:] }
        let out = raw.compactMapValues(\.value)
        cachedAll = out; return out
    }

    private func persistLocked(_ all: [String: DevSessionWorkspaceState]) {
        if let data = try? JSONEncoder().encode(all) { defaults.set(data, forKey: effectiveKeyLocked()) }
    }
}

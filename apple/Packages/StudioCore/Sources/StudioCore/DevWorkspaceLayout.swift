import Foundation

/// Pane types that can be freely arranged side-by-side or stacked inside a Dev Studio session on Mac/iPad.
/// Inspired by Orca's split-anything pane tree (`src/renderer/src/runtime/workspace-layout/frames/workspace-layout-frame-pane-trees.ts`, MIT).
public enum DevPaneKind: String, Codable, Hashable, Sendable, CaseIterable, Identifiable {
    case chat
    case diff
    case preview
    case simulator
    case terminal
    case pr
    case issues
    case sessions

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

public enum DevSplitAxis: String, Codable, Hashable, Sendable {
    case horizontal
    case vertical
}

/// Binary split-pane layout tree with clamped ratios (`0.18...0.82`) and up to `maxLeaves` simultaneous panes.
public indirect enum DevSplitNode: Codable, Hashable, Sendable, Identifiable {
    case leaf(id: UUID, kind: DevPaneKind)
    case split(id: UUID, axis: DevSplitAxis, ratio: Double, first: DevSplitNode, second: DevSplitNode)

    public static let minRatio: Double = 0.18
    public static let maxRatio: Double = 0.82
    public static let maxLeaves: Int = DevPaneKind.allCases.count

    public var id: UUID {
        switch self {
        case .leaf(let id, _): id
        case .split(let id, _, _, _, _): id
        }
    }

    public static func clampRatio(_ value: Double) -> Double {
        guard value.isFinite else { return 0.5 }
        return min(maxRatio, max(minRatio, value))
    }

    /// Clamps a split ratio against both `[minRatio, maxRatio]` and concrete minimum pixel dimensions for each side
    /// so narrow split panes (e.g. Chat composer or Preview toolbar) never crush into unreadable strips.
    public static func clampedRatio(
        _ value: Double,
        usablePoints: Double,
        minFirstPoints: Double,
        minSecondPoints: Double
    ) -> Double {
        let base = clampRatio(value)
        guard usablePoints.isFinite, usablePoints > 1 else { return base }
        let minA = max(0, minFirstPoints)
        let minB = max(0, minSecondPoints)
        guard minA + minB > 0 else { return base }
        if usablePoints <= minA + minB {
            return clampRatio(minA / (minA + minB))
        }
        let lower = max(minRatio, minA / usablePoints)
        let upper = min(maxRatio, 1.0 - (minB / usablePoints))
        if lower >= upper {
            return clampRatio((lower + upper) / 2.0)
        }
        return min(upper, max(lower, base))
    }

    /// Minimum pixel extent required for this subtree along `axis` (recursive sum along same axis, max across perpendicular axis).
    public func minExtent(for axis: DevSplitAxis, dividerThickness: Double = 6) -> Double {
        switch self {
        case .leaf(_, let kind):
            switch axis {
            case .horizontal: return kind == .chat ? 340 : 280
            case .vertical: return 180
            }
        case .split(_, let splitAxis, _, let first, let second):
            let a = first.minExtent(for: axis, dividerThickness: dividerThickness)
            let b = second.minExtent(for: axis, dividerThickness: dividerThickness)
            return splitAxis == axis ? (a + b + dividerThickness) : max(a, b)
        }
    }

    public static func single(_ kind: DevPaneKind = .chat, id: UUID = UUID()) -> DevSplitNode {
        .leaf(id: id, kind: kind)
    }

    public var leafCount: Int {
        switch self {
        case .leaf: 1
        case .split(_, _, _, let a, let b): a.leafCount + b.leafCount
        }
    }

    public var allKinds: [DevPaneKind] {
        switch self {
        case .leaf(_, let k): [k]
        case .split(_, _, _, let a, let b): a.allKinds + b.allKinds
        }
    }

    public func contains(_ kind: DevPaneKind) -> Bool {
        switch self {
        case .leaf(_, let k): k == kind
        case .split(_, _, _, let a, let b): a.contains(kind) || b.contains(kind)
        }
    }

    public func firstLeafId(of kind: DevPaneKind) -> UUID? {
        switch self {
        case .leaf(let id, let k): k == kind ? id : nil
        case .split(_, _, _, let a, let b): a.firstLeafId(of: kind) ?? b.firstLeafId(of: kind)
        }
    }

    public var lastLeafId: UUID {
        switch self {
        case .leaf(let id, _): id
        case .split(_, _, _, _, let b): b.lastLeafId
        }
    }

    public func kindOf(leafId: UUID) -> DevPaneKind? {
        switch self {
        case .leaf(let id, let k): id == leafId ? k : nil
        case .split(_, _, _, let a, let b): a.kindOf(leafId: leafId) ?? b.kindOf(leafId: leafId)
        }
    }

    /// Splits the leaf matching `leafId` into `(original, newLeaf)` along `axis`.
    /// No-ops if `leafCount >= maxLeaves`, `kind` is already open (each pane kind is unique), or `leafId` is not found.
    public func splitting(leafId: UUID, axis: DevSplitAxis, adding kind: DevPaneKind, ratio: Double = 0.5) -> DevSplitNode {
        guard leafCount < Self.maxLeaves, !contains(kind) else { return self }
        return splittingInner(leafId: leafId, axis: axis, adding: kind, ratio: Self.clampRatio(ratio))
    }

    private func splittingInner(leafId: UUID, axis: DevSplitAxis, adding kind: DevPaneKind, ratio: Double) -> DevSplitNode {
        switch self {
        case .leaf(let id, _):
            guard id == leafId else { return self }
            return .split(id: UUID(), axis: axis, ratio: ratio, first: self, second: .leaf(id: UUID(), kind: kind))
        case .split(let id, let ax, let r, let a, let b):
            return .split(
                id: id,
                axis: ax,
                ratio: r,
                first: a.splittingInner(leafId: leafId, axis: axis, adding: kind, ratio: ratio),
                second: b.splittingInner(leafId: leafId, axis: axis, adding: kind, ratio: ratio)
            )
        }
    }

    /// Changes the pane type displayed in `leafId`. If `kind` is already open in another leaf, swaps the two leaves
    /// so duplicate pane instances (two terminal views or two composers) can never coexist.
    public func replacing(leafId: UUID, with kind: DevPaneKind) -> DevSplitNode {
        guard let currentKind = kindOf(leafId: leafId), currentKind != kind else { return self }
        let otherId = firstLeafId(of: kind)
        return replacingInner(leafId: leafId, with: kind, swapLeafId: otherId, swapKind: currentKind)
    }

    private func replacingInner(leafId: UUID, with kind: DevPaneKind, swapLeafId: UUID?, swapKind: DevPaneKind) -> DevSplitNode {
        switch self {
        case .leaf(let id, _):
            if id == leafId { return .leaf(id: id, kind: kind) }
            if let swapLeafId, id == swapLeafId { return .leaf(id: id, kind: swapKind) }
            return self
        case .split(let id, let ax, let r, let a, let b):
            return .split(
                id: id,
                axis: ax,
                ratio: r,
                first: a.replacingInner(leafId: leafId, with: kind, swapLeafId: swapLeafId, swapKind: swapKind),
                second: b.replacingInner(leafId: leafId, with: kind, swapLeafId: swapLeafId, swapKind: swapKind)
            )
        }
    }

    /// Removes `leafId` and collapses its parent split to the surviving sibling. Returns nil only if removing the sole root leaf.
    public func closing(leafId: UUID) -> DevSplitNode? {
        switch self {
        case .leaf(let id, _):
            return id == leafId ? nil : self
        case .split(let id, let ax, let r, let a, let b):
            let na = a.closing(leafId: leafId)
            let nb = b.closing(leafId: leafId)
            switch (na, nb) {
            case (nil, nil): return nil
            case (let keep?, nil): return keep
            case (nil, let keep?): return keep
            case (let ka?, let kb?): return .split(id: id, axis: ax, ratio: r, first: ka, second: kb)
            }
        }
    }

    /// Normalizes a decoded/persisted tree: clamps ratios, drops duplicate pane kinds, and enforces `maxLeaves`.
    public func normalized() -> DevSplitNode {
        var seen: Set<DevPaneKind> = []
        return normalizedInner(seen: &seen) ?? .single(.chat)
    }

    private func normalizedInner(seen: inout Set<DevPaneKind>) -> DevSplitNode? {
        switch self {
        case .leaf(let id, let kind):
            guard seen.count < Self.maxLeaves, seen.insert(kind).inserted else { return nil }
            return .leaf(id: id, kind: kind)
        case .split(let id, let ax, let r, let a, let b):
            let na = a.normalizedInner(seen: &seen)
            let nb = b.normalizedInner(seen: &seen)
            switch (na, nb) {
            case (nil, nil): return nil
            case (let keep?, nil): return keep
            case (nil, let keep?): return keep
            case (let ka?, let kb?): return .split(id: id, axis: ax, ratio: Self.clampRatio(r), first: ka, second: kb)
            }
        }
    }

    /// Updates a split node's ratio, clamped to `minRatio...maxRatio`.
    public func updatingRatio(splitId: UUID, ratio: Double) -> DevSplitNode {
        switch self {
        case .leaf:
            return self
        case .split(let id, let ax, let r, let a, let b):
            return .split(
                id: id,
                axis: ax,
                ratio: id == splitId ? Self.clampRatio(ratio) : r,
                first: a.updatingRatio(splitId: splitId, ratio: ratio),
                second: b.updatingRatio(splitId: splitId, ratio: ratio)
            )
        }
    }

    /// Ensures `kind` is visible in the workspace (splits the root/rightmost leaf if absent).
    public func ensuring(_ kind: DevPaneKind, axis: DevSplitAxis = .horizontal, ratio: Double = 0.55) -> DevSplitNode {
        if contains(kind) { return self }
        if case .leaf(let id, _) = self {
            return splitting(leafId: id, axis: axis, adding: kind, ratio: ratio)
        }
        return splitting(leafId: lastLeafId, axis: .vertical, adding: kind, ratio: 0.5)
    }

    /// Toggles `kind`: closes it when already open (returning to `.chat` if it was the sole remaining non-chat pane),
    /// or splits to open it.
    public func toggling(_ kind: DevPaneKind) -> DevSplitNode {
        if let id = firstLeafId(of: kind) {
            if leafCount <= 1 {
                return kind == .chat ? self : .single(.chat)
            }
            return closing(leafId: id) ?? .single(.chat)
        }
        return ensuring(kind)
    }

    /// Picks a sensible unopened pane kind to add when splitting `current`, or `nil` if every pane kind is already open.
    public func suggestedNextKind(from current: DevPaneKind) -> DevPaneKind? {
        let preferred: [DevPaneKind] = [.diff, .preview, .simulator, .terminal, .chat, .pr, .issues, .sessions]
        for k in preferred where k != current && !contains(k) {
            return k
        }
        return nil
    }
}

/// One-click layout presets for Mac & iPad wide screens.
public enum DevWorkspacePreset: String, CaseIterable, Identifiable, Sendable {
    case singleChat
    case chatDiff
    case chatPreview
    case chatTerminal
    case chatDiffPreview
    case quad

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
        case .singleChat:
            return .single(.chat)
        case .chatDiff:
            return .split(id: UUID(), axis: .horizontal, ratio: 0.56, first: .single(.chat), second: .single(.diff))
        case .chatPreview:
            return .split(id: UUID(), axis: .horizontal, ratio: 0.50, first: .single(.chat), second: .single(.preview))
        case .chatTerminal:
            return .split(id: UUID(), axis: .horizontal, ratio: 0.56, first: .single(.chat), second: .single(.terminal))
        case .chatDiffPreview:
            let right = DevSplitNode.split(id: UUID(), axis: .vertical, ratio: 0.48, first: .single(.diff), second: .single(.preview))
            return .split(id: UUID(), axis: .horizontal, ratio: 0.50, first: .single(.chat), second: right)
        case .quad:
            let left = DevSplitNode.split(id: UUID(), axis: .vertical, ratio: 0.64, first: .single(.chat), second: .single(.terminal))
            let right = DevSplitNode.split(id: UUID(), axis: .vertical, ratio: 0.48, first: .single(.diff), second: .single(.preview))
            return .split(id: UUID(), axis: .horizontal, ratio: 0.52, first: left, second: right)
        }
    }
}

/// Per-session remembered workspace state (split pane tree + preview URL/host + terminal mode).
public struct DevSessionWorkspaceState: Codable, Hashable, Sendable {
    public var root: DevSplitNode
    public var previewURL: String?
    /// Host ID of the proxied dev server (`server`, `workstation`, `build-mini`, etc.) so cross-host previews restore cleanly.
    public var previewHost: String?
    /// `"log"` (live command/tool log) or `"ssh"` (interactive SwiftTerm SSH shell).
    public var terminalMode: String?
    public var updatedAt: Date

    public init(
        root: DevSplitNode = .single(.chat),
        previewURL: String? = nil,
        previewHost: String? = nil,
        terminalMode: String? = nil,
        updatedAt: Date = .now
    ) {
        self.root = root
        self.previewURL = previewURL
        self.previewHost = previewHost
        self.terminalMode = terminalMode
        self.updatedAt = updatedAt
    }
}

/// Persists split pane trees and per-session workspace settings in `UserDefaults`, LRU-capped at 200 sessions.
/// Caches decoded entries in memory so SwiftUI view re-initialization stays O(1) without repeated JSON decoding.
public final class DevWorkspaceLayoutStore: @unchecked Sendable {
    public static let shared = DevWorkspaceLayoutStore()
    public static let defaultStoreKey = "ax.dev.workspaceLayouts.v1"
    public static let maxStoredSessions = 200

    private let defaults: UserDefaults
    private let baseStoreKey: String
    private let lock = NSLock()
    private var activeScope: String = ""
    private var cachedAll: [String: DevSessionWorkspaceState]?

    public init(defaults: UserDefaults = .standard, storeKey: String = defaultStoreKey, scope: String = "") {
        self.defaults = defaults
        self.baseStoreKey = storeKey
        self.activeScope = scope
    }

    public static func storeKey(for scope: String, base: String = defaultStoreKey) -> String {
        scope.isEmpty ? base : "\(base).\(scope)"
    }

    /// Switches persistence to a server+device-scoped key (`AppStore.cacheScope`) so layouts never leak across servers.
    public func setScope(_ scope: String) {
        lock.lock(); defer { lock.unlock() }
        guard scope != activeScope else { return }
        activeScope = scope
        cachedAll = nil
    }

    public var currentScope: String {
        lock.lock(); defer { lock.unlock() }
        return activeScope
    }

    public func clearCurrentScope() {
        lock.lock(); defer { lock.unlock() }
        cachedAll = [:]
        defaults.removeObject(forKey: effectiveStoreKeyLocked())
    }

    private func effectiveStoreKeyLocked() -> String {
        Self.storeKey(for: activeScope, base: baseStoreKey)
    }

    public func state(for sessionId: String) -> DevSessionWorkspaceState {
        lock.lock(); defer { lock.unlock() }
        return loadAllLocked()[sessionId] ?? DevSessionWorkspaceState()
    }

    public func hasSavedState(for sessionId: String) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return loadAllLocked()[sessionId] != nil
    }

    public func save(_ state: DevSessionWorkspaceState, for sessionId: String) {
        guard !sessionId.isEmpty else { return }
        lock.lock(); defer { lock.unlock() }
        var all = loadAllLocked()
        var stamped = state
        stamped.root = stamped.root.normalized()
        stamped.updatedAt = .now
        all[sessionId] = stamped
        if all.count > Self.maxStoredSessions {
            let sorted = all.sorted { $0.value.updatedAt > $1.value.updatedAt }.prefix(Self.maxStoredSessions)
            all = Dictionary(uniqueKeysWithValues: sorted.map { ($0.key, $0.value) })
        }
        cachedAll = all
        persistLocked(all)
    }

    public func reset(for sessionId: String) {
        lock.lock(); defer { lock.unlock() }
        var all = loadAllLocked()
        all.removeValue(forKey: sessionId)
        cachedAll = all
        persistLocked(all)
    }

    /// Per-entry lossy wrapper so one corrupt or future-schema session layout never wipes all other sessions on load.
    private struct LossyWorkspaceEntry: Decodable {
        let value: DevSessionWorkspaceState?
        init(from decoder: Decoder) {
            if var state = try? DevSessionWorkspaceState(from: decoder) {
                state.root = state.root.normalized()
                self.value = state
            } else {
                self.value = nil
            }
        }
    }

    private func loadAllLocked() -> [String: DevSessionWorkspaceState] {
        if let cachedAll { return cachedAll }
        guard let data = defaults.data(forKey: effectiveStoreKeyLocked()),
              let raw = try? JSONDecoder().decode([String: LossyWorkspaceEntry].self, from: data) else {
            cachedAll = [:]
            return [:]
        }
        var out: [String: DevSessionWorkspaceState] = [:]
        out.reserveCapacity(raw.count)
        for (key, entry) in raw {
            if let value = entry.value { out[key] = value }
        }
        cachedAll = out
        return out
    }

    private func persistLocked(_ all: [String: DevSessionWorkspaceState]) {
        if let data = try? JSONEncoder().encode(all) {
            defaults.set(data, forKey: effectiveStoreKeyLocked())
        }
    }
}

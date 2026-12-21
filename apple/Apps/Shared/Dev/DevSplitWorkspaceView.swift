import SwiftUI
import StudioCore
#if os(macOS)
import AppKit
#endif

/// Resizable recursive split-pane workspace for Mac & iPad Dev Studio sessions.
/// Exposes the unified 4-tab inspector model (`변경 · Git`, `미리보기`, `터미널`, `컨텍스트`)
/// mapped seamlessly onto `DevPaneKind` persisted in `DevWorkspaceLayoutStore`.
struct DevSplitWorkspaceView<ChatContent: View>: View {
    var sessionId: String
    @Binding var workspace: DevSessionWorkspaceState
    var browserController: DevBrowserController
    var onPersist: (DevSessionWorkspaceState) -> Void
    @ViewBuilder var chatContent: () -> ChatContent

    var body: some View {
        GeometryReader { geo in
            DevSplitNodeView(
                node: workspace.root,
                size: geo.size,
                onResize: { splitId, ratio, ended in
                    workspace.root = workspace.root.updatingRatio(splitId: splitId, ratio: ratio)
                    if ended { onPersist(workspace) }
                },
                leafBuilder: { leafId, kind, leafSize in
                    VStack(spacing: 0) {
                        if workspace.root.leafCount > 1 || kind != .chat {
                            paneHeader(leafId: leafId, kind: kind, leafSize: leafSize)
                            Divider()
                        }
                        paneContent(kind: kind)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                    .id(leafId)
                    .clipped()
                }
            )
        }
    }

    private static var splitDividerThickness: Double {
        #if os(iOS)
        16
        #else
        6
        #endif
    }

    private func paneHeader(leafId: UUID, kind: DevPaneKind, leafSize: CGSize) -> some View {
        let activeTab = DevPanelTab.from(paneKind: kind)
        let nextSplitKind = suggestedNextUnifiedKind(from: kind)
        let requiredH: CGFloat = nextSplitKind.map {
            CGFloat(DevSplitNode.single(kind).minExtent(for: .horizontal, dividerThickness: Self.splitDividerThickness)
                + DevSplitNode.single($0).minExtent(for: .horizontal, dividerThickness: Self.splitDividerThickness)
                + Self.splitDividerThickness)
        } ?? 566
        let requiredV: CGFloat = CGFloat(360 + Self.splitDividerThickness)
        let canSplitH = leafSize.width == 0 || leafSize.width >= requiredH
        let canSplitV = leafSize.height == 0 || leafSize.height >= requiredV

        return HStack(spacing: 6) {
            if kind == .chat {
                paneKindMenu(leafId: leafId, kind: kind)
                Spacer(minLength: 4)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 4) {
                        ForEach(DevPanelTab.allCases) { tab in
                            let selected = activeTab == tab
                            let openElsewhere = !selected && tab.matchingPaneKinds.contains(where: { workspace.root.contains($0) })
                            Button {
                                guard !selected else { return }
                                withAnimation(.snappy) {
                                    workspace.root = workspace.root.replacing(leafId: leafId, with: tab.primaryPaneKind)
                                }
                                onPersist(workspace)
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: tab.symbol).font(.caption2.weight(.semibold))
                                    Text(tab.title).font(.caption.weight(selected ? .semibold : .medium)).lineLimit(1)
                                    if openElsewhere {
                                        Circle().fill(Color.accentColor.opacity(0.65)).frame(width: 4, height: 4)
                                    }
                                }
                                .fixedSize(horizontal: true, vertical: false)
                                .foregroundStyle(selected ? AnyShapeStyle(Color.accentColor) : AnyShapeStyle(.secondary))
                                .padding(.horizontal, 8).padding(.vertical, 4)
                                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(selected ? Color.accentColor.opacity(0.14) : .clear))
                                .contentShape(.rect(cornerRadius: 8, style: .continuous))
                            }
                            .buttonStyle(.plain)
                            .help(openElsewhere ? "\(tab.title) (다른 분할과 자리 바꾸기)" : tab.title)
                            .accessibilityAddTraits(selected ? .isSelected : [])
                        }
                    }
                }
                .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            }

            HStack(spacing: 2) {
                if let next = nextSplitKind, workspace.root.leafCount < DevSplitNode.maxLeaves {
                    Button {
                        withAnimation(.snappy) {
                            workspace.root = workspace.root.splitting(leafId: leafId, axis: .horizontal, adding: next)
                        }
                        onPersist(workspace)
                    } label: {
                        Image(systemName: "rectangle.split.2x1").font(.caption)
                            .frame(minWidth: 24, minHeight: 24).contentShape(.rect)
                    }
                    .buttonStyle(.plain).foregroundStyle(.secondary)
                    .disabled(!canSplitH).opacity(canSplitH ? 1 : 0.35)
                    .accessibilityLabel("오른쪽으로 분할")
                    .help(canSplitH ? "오른쪽으로 분할 (\(DevPanelTab.from(paneKind: next)?.title ?? next.title))" : "패널 너비가 좁아 오른쪽으로 더 나눌 수 없어요")

                    Button {
                        withAnimation(.snappy) {
                            workspace.root = workspace.root.splitting(leafId: leafId, axis: .vertical, adding: next)
                        }
                        onPersist(workspace)
                    } label: {
                        Image(systemName: "rectangle.split.1x2").font(.caption)
                            .frame(minWidth: 24, minHeight: 24).contentShape(.rect)
                    }
                    .buttonStyle(.plain).foregroundStyle(.secondary)
                    .disabled(!canSplitV).opacity(canSplitV ? 1 : 0.35)
                    .accessibilityLabel("아래로 분할")
                    .help(canSplitV ? "아래로 분할 (\(DevPanelTab.from(paneKind: next)?.title ?? next.title))" : "패널 높이가 좁아 아래로 더 나눌 수 없어요")
                }

                if workspace.root.leafCount > 1 {
                    Button {
                        if let updated = workspace.root.closing(leafId: leafId) {
                            withAnimation(.snappy) { workspace.root = updated }
                            onPersist(workspace)
                        }
                    } label: {
                        Image(systemName: "xmark").font(.caption2.weight(.bold))
                            .frame(minWidth: 24, minHeight: 24).contentShape(.rect)
                    }
                    .buttonStyle(.plain).foregroundStyle(.secondary)
                    .accessibilityLabel("패널 닫기")
                    .help("패널 닫기")
                }
            }
            .fixedSize()
        }
        .padding(.horizontal, 10).padding(.vertical, 5)
        .background(Color.primary.opacity(0.025))
    }

    private func suggestedNextUnifiedKind(from current: DevPaneKind) -> DevPaneKind? {
        let preferred: [DevPaneKind] = [.diff, .preview, .terminal, .pr, .chat]
        for k in preferred where k != current && !workspace.root.contains(k) { return k }
        return workspace.root.suggestedNextKind(from: current)
    }

    private func paneKindMenu(leafId: UUID, kind: DevPaneKind) -> some View {
        Menu {
            Toggle("채팅", isOn: Binding(get: { kind == .chat }, set: { _ in
                withAnimation(.snappy) { workspace.root = workspace.root.replacing(leafId: leafId, with: .chat) }
                onPersist(workspace)
            }))
            ForEach(DevPanelTab.allCases) { tab in
                let isCurrent = DevPanelTab.from(paneKind: kind) == tab
                let alreadyOpen = !isCurrent && tab.matchingPaneKinds.contains(where: { workspace.root.contains($0) })
                Toggle(alreadyOpen ? "\(tab.title) (자리 바꾸기)" : tab.title, isOn: Binding(get: { isCurrent }, set: { _ in
                    withAnimation(.snappy) { workspace.root = workspace.root.replacing(leafId: leafId, with: tab.primaryPaneKind) }
                    onPersist(workspace)
                }))
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: kind.symbol).font(.caption)
                Text(DevPanelTab.from(paneKind: kind)?.title ?? kind.title).font(.caption.weight(.semibold))
                Image(systemName: "chevron.down").font(.system(size: 8, weight: .bold)).foregroundStyle(.secondary)
            }
            .fixedSize()
            .padding(.horizontal, 6).padding(.vertical, 3)
            .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
        .accessibilityLabel("\(kind.title) 패널 바꾸기")
        .help("\(kind.title) 패널 바꾸기")
    }

    private func ensureChatPaneOpen() {
        if !workspace.root.contains(.chat) {
            withAnimation(.snappy) {
                workspace.root = workspace.root.ensuring(.chat, axis: .horizontal, ratio: 0.5)
            }
            onPersist(workspace)
        }
    }

    @ViewBuilder
    private func paneContent(kind: DevPaneKind) -> some View {
        switch kind {
        case .chat:
            chatContent()
        case .diff:
            ChangesPanel(sessionId: sessionId, onOpenPRTab: {
                withAnimation(.snappy) { workspace.root = workspace.root.ensuring(.pr, axis: .horizontal, ratio: 0.5) }
                onPersist(workspace)
            })
        case .preview, .simulator:
            DevUnifiedPreviewPane(
                sessionId: sessionId,
                initialSubTab: kind == .simulator ? .simulator : .web,
                browserController: browserController,
                previewURL: workspace.previewURL,
                previewHost: workspace.previewHost,
                onTargetChange: { urlText, host in
                    workspace.previewURL = urlText
                    workspace.previewHost = host
                    onPersist(workspace)
                },
                onOpenChatPane: ensureChatPaneOpen
            )
        case .terminal:
            DevTerminalPaneView(
                sessionId: sessionId,
                initialMode: workspace.terminalMode,
                onModeChange: { mode in
                    workspace.terminalMode = mode
                    onPersist(workspace)
                },
                onQuoteToChat: ensureChatPaneOpen
            )
            .id(sessionId)
        case .pr, .issues, .sessions:
            let initialSub: DevContextSubTab = kind == .issues ? .issues : (kind == .sessions ? .sessions : .pr)
            DevContextPane(sessionId: sessionId, initialSubTab: initialSub, onOpenChangesTab: {
                withAnimation(.snappy) { workspace.root = workspace.root.ensuring(.diff, axis: .horizontal, ratio: 0.5) }
                onPersist(workspace)
            })
        }
    }
}

/// Recursive SwiftUI layout node with draggable resize dividers.
private struct DevSplitNodeView<LeafView: View>: View {
    var node: DevSplitNode
    var size: CGSize
    var onResize: (_ splitId: UUID, _ ratio: Double, _ ended: Bool) -> Void
    @ViewBuilder var leafBuilder: (UUID, DevPaneKind, CGSize) -> LeafView

    @State private var liveRatio: Double?

    private static var dividerThickness: CGFloat {
        #if os(iOS)
        16
        #else
        6
        #endif
    }

    var body: some View {
        Group {
            switch node {
            case .leaf(let id, let kind):
                leafBuilder(id, kind, size)
            case .split(let splitId, let axis, let ratio, let first, let second):
                let spaceName = "ax.split.\(splitId.uuidString)"
                let total = axis == .horizontal ? size.width : size.height
                let usable = max(1, total - Self.dividerThickness)
                let minFirst = first.minExtent(for: axis, dividerThickness: Double(Self.dividerThickness))
                let minSecond = second.minExtent(for: axis, dividerThickness: Double(Self.dividerThickness))
                let clamped = DevSplitNode.clampedRatio(
                    liveRatio ?? ratio,
                    usablePoints: Double(usable),
                    minFirstPoints: minFirst,
                    minSecondPoints: minSecond
                )
                let firstSize = usable * clamped
                let secondSize = max(1, usable - firstSize)

                let divider = SplitResizeDivider(
                    axis: axis,
                    thickness: Self.dividerThickness,
                    spaceName: spaceName,
                    currentRatio: clamped,
                    onDrag: { pos, ended in
                        let next = DevSplitNode.clampedRatio(
                            Double((pos - Self.dividerThickness / 2) / usable),
                            usablePoints: Double(usable),
                            minFirstPoints: minFirst,
                            minSecondPoints: minSecond
                        )
                        if ended { liveRatio = nil; onResize(splitId, next, true) }
                        else { liveRatio = next }
                    },
                    onAdjustStep: { delta in
                        let next = DevSplitNode.clampedRatio(
                            clamped + delta,
                            usablePoints: Double(usable),
                            minFirstPoints: minFirst,
                            minSecondPoints: minSecond
                        )
                        liveRatio = nil
                        onResize(splitId, next, true)
                    },
                    onCancel: { liveRatio = nil },
                    onReset: { liveRatio = nil; onResize(splitId, 0.5, true) }
                )

                Group {
                    if axis == .horizontal {
                        HStack(spacing: 0) {
                            DevSplitNodeView(node: first, size: CGSize(width: firstSize, height: size.height), onResize: onResize, leafBuilder: leafBuilder)
                                .frame(width: firstSize, height: size.height).clipped()
                            divider
                            DevSplitNodeView(node: second, size: CGSize(width: secondSize, height: size.height), onResize: onResize, leafBuilder: leafBuilder)
                                .frame(width: secondSize, height: size.height).clipped()
                        }
                    } else {
                        VStack(spacing: 0) {
                            DevSplitNodeView(node: first, size: CGSize(width: size.width, height: firstSize), onResize: onResize, leafBuilder: leafBuilder)
                                .frame(width: size.width, height: firstSize).clipped()
                            divider
                            DevSplitNodeView(node: second, size: CGSize(width: size.width, height: secondSize), onResize: onResize, leafBuilder: leafBuilder)
                                .frame(width: size.width, height: secondSize).clipped()
                        }
                    }
                }
                .coordinateSpace(name: spaceName)
            }
        }
        .onChange(of: node.id) { _, _ in liveRatio = nil }
    }
}

private struct SplitResizeDivider: View {
    var axis: DevSplitAxis
    var thickness: CGFloat
    var spaceName: String
    var currentRatio: Double
    var onDrag: (_ position: CGFloat, _ ended: Bool) -> Void
    var onAdjustStep: (_ delta: Double) -> Void
    var onCancel: () -> Void
    var onReset: () -> Void

    @State private var hovering = false
    @State private var endedNormally = false
    @GestureState private var dragging = false

    var body: some View {
        ZStack {
            Rectangle().fill(Color.clear)
            Rectangle()
                .fill(dragging || hovering ? Color.accentColor.opacity(0.65) : Color.primary.opacity(0.12))
                .frame(width: axis == .horizontal ? (dragging || hovering ? 2.5 : 1) : nil,
                       height: axis == .vertical ? (dragging || hovering ? 2.5 : 1) : nil)
            #if os(iOS)
            Capsule()
                .fill(dragging ? Color.accentColor : Color.primary.opacity(0.22))
                .frame(width: axis == .horizontal ? 4 : 28, height: axis == .vertical ? 4 : 28)
            #endif
        }
        .frame(width: axis == .horizontal ? thickness : nil, height: axis == .vertical ? thickness : nil)
        .contentShape(.rect)
        #if os(macOS)
        .onHover { isOver in
            guard isOver != hovering else { return }
            hovering = isOver
            if isOver { (axis == .horizontal ? NSCursor.resizeLeftRight : NSCursor.resizeUpDown).set() }
            else if !dragging { NSCursor.arrow.set() }
        }
        .onDisappear {
            if hovering || dragging { hovering = false; NSCursor.arrow.set() }
        }
        #endif
        .onChange(of: dragging) { wasDragging, isDragging in
            if isDragging {
                endedNormally = false
            } else if wasDragging {
                if !endedNormally { onCancel() }
                endedNormally = false
                #if os(macOS)
                if !hovering { NSCursor.arrow.set() }
                #endif
            }
        }
        .gesture(
            DragGesture(minimumDistance: 2, coordinateSpace: .named(spaceName))
                .updating($dragging) { _, state, _ in state = true }
                .onChanged { value in
                    onDrag(axis == .horizontal ? value.location.x : value.location.y, false)
                }
                .onEnded { value in
                    endedNormally = true
                    #if os(macOS)
                    if !hovering { NSCursor.arrow.set() }
                    #endif
                    onDrag(axis == .horizontal ? value.location.x : value.location.y, true)
                }
        )
        .onTapGesture(count: 2) { onReset() }
        .accessibilityElement()
        .accessibilityLabel(axis == .horizontal ? "패널 좌우 크기 조절" : "패널 상하 크기 조절")
        .accessibilityValue("\(Int((currentRatio * 100).rounded()))%")
        .accessibilityAdjustableAction { direction in
            switch direction {
            case .increment: onAdjustStep(0.05)
            case .decrement: onAdjustStep(-0.05)
            @unknown default: break
            }
        }
        .help("드래그해 패널 크기 조절 · 더블클릭으로 50:50 초기화")
    }
}

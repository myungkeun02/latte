import SwiftUI
import StudioCore
#if os(macOS)
import AppKit
#endif

/// Resizable recursive split-pane workspace for Mac & iPad Dev Studio sessions.
/// Any unique combination of `chat | diff | preview | terminal | pr | sessions` can sit side-by-side or stacked,
/// with draggable boundaries remembered per session via `DevWorkspaceLayoutStore`.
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

    private static var rightPaneTabs: [DevPaneKind] { [.diff, .pr, .issues, .preview, .simulator, .terminal, .sessions] }

    private func paneHeader(leafId: UUID, kind: DevPaneKind, leafSize: CGSize) -> some View {
        let nextSplitKind = workspace.root.suggestedNextKind(from: kind)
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
                ScrollViewReader { proxy in
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 4) {
                            ForEach(Self.rightPaneTabs) { option in
                                let selected = option == kind
                                let openElsewhere = !selected && workspace.root.contains(option)
                                Button {
                                    guard !selected else { return }
                                    withAnimation(.snappy) {
                                        workspace.root = workspace.root.replacing(leafId: leafId, with: option)
                                    }
                                    onPersist(workspace)
                                } label: {
                                    HStack(spacing: 4) {
                                        Image(systemName: option.symbol)
                                            .font(.caption2.weight(.semibold))
                                        Text(option.title)
                                            .font(.caption.weight(selected ? .semibold : .medium))
                                            .lineLimit(1)
                                        if openElsewhere {
                                            Circle()
                                                .fill(Color.accentColor.opacity(0.65))
                                                .frame(width: 4, height: 4)
                                        }
                                    }
                                    .fixedSize(horizontal: true, vertical: false)
                                    .foregroundStyle(selected ? AnyShapeStyle(Color.accentColor) : AnyShapeStyle(.secondary))
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(
                                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                                            .fill(selected ? Color.accentColor.opacity(0.14) : Color.clear)
                                    )
                                    .contentShape(.rect(cornerRadius: 7, style: .continuous))
                                }
                                .buttonStyle(.plain)
                                .help(openElsewhere ? "\(option.title) (다른 분할과 자리 바꾸기)" : option.title)
                                .accessibilityAddTraits(selected ? .isSelected : [])
                                .id(option)
                            }
                        }
                        .padding(.trailing, 14)
                    }
                    .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
                    .mask(
                        HStack(spacing: 0) {
                            Color.black
                            LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing)
                                .frame(width: 14)
                        }
                    )
                    .onAppear { proxy.scrollTo(kind, anchor: .center) }
                    .onChange(of: kind) { _, next in
                        withAnimation(.snappy) { proxy.scrollTo(next, anchor: .center) }
                    }
                }
            }

            HStack(spacing: 2) {
                if let next = nextSplitKind, workspace.root.leafCount < DevSplitNode.maxLeaves {
                    Button {
                        withAnimation(.snappy) {
                            workspace.root = workspace.root.splitting(leafId: leafId, axis: .horizontal, adding: next)
                        }
                        onPersist(workspace)
                    } label: {
                        Image(systemName: "rectangle.split.2x1")
                            .font(.caption)
                            .frame(minWidth: 24, minHeight: 24)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain).foregroundStyle(.secondary)
                    .disabled(!canSplitH)
                    .opacity(canSplitH ? 1 : 0.35)
                    .help(canSplitH ? "오른쪽으로 분할 (\(next.title))" : "패널 너비가 좁아 오른쪽으로 더 나눌 수 없어요")

                    Button {
                        withAnimation(.snappy) {
                            workspace.root = workspace.root.splitting(leafId: leafId, axis: .vertical, adding: next)
                        }
                        onPersist(workspace)
                    } label: {
                        Image(systemName: "rectangle.split.1x2")
                            .font(.caption)
                            .frame(minWidth: 24, minHeight: 24)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain).foregroundStyle(.secondary)
                    .disabled(!canSplitV)
                    .opacity(canSplitV ? 1 : 0.35)
                    .help(canSplitV ? "아래로 분할 (\(next.title))" : "패널 높이가 좁아 아래로 더 나눌 수 없어요")
                }

                if workspace.root.leafCount > 1 {
                    Button {
                        if let updated = workspace.root.closing(leafId: leafId) {
                            withAnimation(.snappy) { workspace.root = updated }
                            onPersist(workspace)
                        }
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption2.weight(.bold))
                            .frame(minWidth: 24, minHeight: 24)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain).foregroundStyle(.secondary)
                    .help("패널 닫기")
                }
            }
            .fixedSize()
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(Color.primary.opacity(0.025))
    }

    private func paneKindMenu(leafId: UUID, kind: DevPaneKind) -> some View {
        Menu {
            ForEach(DevPaneKind.allCases) { option in
                let alreadyOpen = option != kind && workspace.root.contains(option)
                Toggle(
                    alreadyOpen ? "\(option.title) (자리 바꾸기)" : option.title,
                    isOn: Binding(
                        get: { option == kind },
                        set: { _ in
                            withAnimation(.snappy) {
                                workspace.root = workspace.root.replacing(leafId: leafId, with: option)
                            }
                            onPersist(workspace)
                        }
                    )
                )
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: kind.symbol).font(.caption)
                Text(kind.title).font(.caption.weight(.semibold))
                Image(systemName: "chevron.down").font(.system(size: 8, weight: .bold)).foregroundStyle(.secondary)
            }
            .fixedSize()
            .padding(.horizontal, 6).padding(.vertical, 3)
            .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 6))
        }
        .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
        .help("\(kind.title) 패널 바꾸기")
    }

    @ViewBuilder
    private func paneContent(kind: DevPaneKind) -> some View {
        switch kind {
        case .chat:
            chatContent()
        case .diff:
            ChangesPanel(sessionId: sessionId, onOpenPRTab: {
                withAnimation(.snappy) {
                    workspace.root = workspace.root.ensuring(.pr, axis: .horizontal, ratio: 0.5)
                }
                onPersist(workspace)
            })
        case .preview:
            DevBrowserPreviewView(
                sessionId: sessionId,
                initialURLText: workspace.previewURL,
                initialHost: workspace.previewHost,
                externalController: browserController,
                onTargetChange: { urlText, host in
                    workspace.previewURL = urlText
                    workspace.previewHost = host
                    onPersist(workspace)
                },
                onOpenChatPane: {
                    if !workspace.root.contains(.chat) {
                        withAnimation(.snappy) {
                            workspace.root = workspace.root.ensuring(.chat, axis: .horizontal, ratio: 0.5)
                        }
                        onPersist(workspace)
                    }
                }
            )
            .id(sessionId)
        case .simulator:
            DevSimulatorPaneView(sessionId: sessionId)
                .id(sessionId)
        case .terminal:
            DevTerminalPaneView(
                sessionId: sessionId,
                initialMode: workspace.terminalMode,
                onModeChange: { mode in
                    workspace.terminalMode = mode
                    onPersist(workspace)
                },
                onQuoteToChat: {
                    if !workspace.root.contains(.chat) {
                        withAnimation(.snappy) {
                            workspace.root = workspace.root.ensuring(.chat, axis: .horizontal, ratio: 0.5)
                        }
                        onPersist(workspace)
                    }
                }
            )
            .id(sessionId)
        case .pr:
            PRPanel(sessionId: sessionId, onOpenChangesTab: {
                withAnimation(.snappy) {
                    workspace.root = workspace.root.ensuring(.diff, axis: .horizontal, ratio: 0.5)
                }
                onPersist(workspace)
            })
        case .issues:
            IssuesPanel(sessionId: sessionId)
        case .sessions:
            SessionsPanel(sessionId: sessionId)
        }
    }
}

/// Recursive SwiftUI layout node with draggable resize dividers.
/// Holds the in-flight drag ratio locally so dragging never invalidates unrelated sibling panes every frame.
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

                Group {
                    if axis == .horizontal {
                        HStack(spacing: 0) {
                            DevSplitNodeView(node: first, size: CGSize(width: firstSize, height: size.height), onResize: onResize, leafBuilder: leafBuilder)
                                .frame(width: firstSize, height: size.height)
                                .clipped()
                            SplitResizeDivider(axis: .horizontal, thickness: Self.dividerThickness, spaceName: spaceName) { pos, ended in
                                let next = DevSplitNode.clampedRatio(
                                    Double((pos - Self.dividerThickness / 2) / usable),
                                    usablePoints: Double(usable),
                                    minFirstPoints: minFirst,
                                    minSecondPoints: minSecond
                                )
                                if ended {
                                    liveRatio = nil
                                    onResize(splitId, next, true)
                                } else {
                                    liveRatio = next
                                }
                            } onCancel: {
                                liveRatio = nil
                            } onReset: {
                                liveRatio = nil
                                onResize(splitId, 0.5, true)
                            }
                            DevSplitNodeView(node: second, size: CGSize(width: secondSize, height: size.height), onResize: onResize, leafBuilder: leafBuilder)
                                .frame(width: secondSize, height: size.height)
                                .clipped()
                        }
                    } else {
                        VStack(spacing: 0) {
                            DevSplitNodeView(node: first, size: CGSize(width: size.width, height: firstSize), onResize: onResize, leafBuilder: leafBuilder)
                                .frame(width: size.width, height: firstSize)
                                .clipped()
                            SplitResizeDivider(axis: .vertical, thickness: Self.dividerThickness, spaceName: spaceName) { pos, ended in
                                let next = DevSplitNode.clampedRatio(
                                    Double((pos - Self.dividerThickness / 2) / usable),
                                    usablePoints: Double(usable),
                                    minFirstPoints: minFirst,
                                    minSecondPoints: minSecond
                                )
                                if ended {
                                    liveRatio = nil
                                    onResize(splitId, next, true)
                                } else {
                                    liveRatio = next
                                }
                            } onCancel: {
                                liveRatio = nil
                            } onReset: {
                                liveRatio = nil
                                onResize(splitId, 0.5, true)
                            }
                            DevSplitNodeView(node: second, size: CGSize(width: size.width, height: secondSize), onResize: onResize, leafBuilder: leafBuilder)
                                .frame(width: size.width, height: secondSize)
                                .clipped()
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
    var onDrag: (_ position: CGFloat, _ ended: Bool) -> Void
    var onCancel: () -> Void
    var onReset: () -> Void

    @State private var hovering = false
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
            if isOver {
                (axis == .horizontal ? NSCursor.resizeLeftRight : NSCursor.resizeUpDown).set()
            } else if !dragging {
                NSCursor.arrow.set()
            }
        }
        .onDisappear {
            if hovering || dragging {
                hovering = false
                NSCursor.arrow.set()
            }
        }
        #endif
        .onChange(of: dragging) { wasDragging, isDragging in
            if wasDragging && !isDragging {
                onCancel()
                #if os(macOS)
                if !hovering { NSCursor.arrow.set() }
                #endif
            }
        }
        .gesture(
            DragGesture(minimumDistance: 2, coordinateSpace: .named(spaceName))
                .updating($dragging) { _, state, _ in state = true }
                .onChanged { value in
                    let pos = axis == .horizontal ? value.location.x : value.location.y
                    onDrag(pos, false)
                }
                .onEnded { value in
                    #if os(macOS)
                    if !hovering { NSCursor.arrow.set() }
                    #endif
                    let pos = axis == .horizontal ? value.location.x : value.location.y
                    onDrag(pos, true)
                }
        )
        .onTapGesture(count: 2) { onReset() }
        .help("드래그해 패널 크기 조절 · 더블클릭으로 50:50 초기화")
    }
}

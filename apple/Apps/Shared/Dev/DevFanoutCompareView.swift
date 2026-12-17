import SwiftUI
import StudioCore

/// #1 Side-by-side diff compare view for multi-agent worktree fan-out:
/// compare parallel agents' diffs side-by-side, pick one winner, cherry-pick individual change blocks (hunks)
/// across variants, merge into primary branch, or cleanly discard losing worktrees with explicit confirmation.
/// Inspired by Orca's worktree fan-out workflow (stablyai/orca, MIT: docs/site/content/docs/model/worktrees.mdx).
struct DevFanoutCompareView: View {
    @Environment(DevStore.self) private var dev
    @Environment(Router.self) private var router
    @Environment(\.dismiss) private var dismiss
    @Environment(\.horizontalSizeClass) private var sizeClass

    var fanoutId: String

    @State private var selectedFile: String?
    @State private var activeCompactVariant: String?
    @State private var winnerTarget: String = ""
    /// Cached parsed files per variant session id (recomputed only when compare updates).
    @State private var parsedCache: [String: [ParsedDiffFile]] = [:]
    /// Selected hunks for cherry-pick keyed by content fingerprint (`sessionId|file|header|body`) so live diff updates never shift selections.
    @State private var pickedHunkKeys: Set<String> = []
    /// Non-destructive default: keep other worktrees until the owner explicitly asks to clean them up.
    @State private var discardOthers = false
    @State private var busy = false
    @State private var feedback: String?
    @State private var feedbackError = false

    @State private var confirmDiscard = false
    @State private var confirmMerge = false
    @State private var pendingOpenSessionId: String?
    @State private var allowProtectedMerge = false
    @State private var confirmPickWithDiscard = false
    @State private var confirmCherryPickWithDiscard = false
    @State private var availableWidth: CGFloat = 0

    private var compare: DevFanoutCompare? { dev.fanoutCompares[fanoutId] }
    private var loadError: String? { dev.fanoutCompareErrors[fanoutId] }

    var body: some View {
        NavigationStack {
            Group {
                if let cmp = compare {
                    content(cmp)
                } else if let err = loadError {
                    ContentUnavailableView {
                        Label("병렬 비교를 불러오지 못했어요", systemImage: "exclamationmark.triangle")
                    } description: {
                        Text(err)
                    } actions: {
                        Button("다시 시도") { Task { await refresh() } }
                            .buttonStyle(.glassProminent)
                    }
                } else {
                    ProgressView("비교 Diff를 불러오는 중…")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .navigationTitle(compare?.group.title ?? "병렬 비교")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("닫기") { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        Task { await refresh() }
                    } label: {
                        Label("새로 고침", systemImage: "arrow.clockwise")
                    }
                    .disabled(busy)
                }
            }
            .task(id: fanoutId) {
                // Immediately hydrate parsedCache and winnerTarget from cached compare so re-opening never flashes empty or locks offline.
                if let cached = compare { syncFromCompare(cached) }
                await refresh()
            }
            .task(id: "\(fanoutId)|\(compare?.group.status == "running")") {
                // Poll automatically while agents are still running (also restarts after manual retry from transient load error).
                guard compare?.group.status == "running" else { return }
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(4))
                    guard !Task.isCancelled, compare?.group.status == "running" else { break }
                    if !busy { await refresh() }
                }
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { _, w in
            if abs(w - availableWidth) > 1 { availableWidth = w }
        }
        #if os(macOS)
        .frame(minWidth: 920, idealWidth: 1180, minHeight: 680, idealHeight: 820)
        #endif
    }

    private func content(_ cmp: DevFanoutCompare) -> some View {
        let activeVariants = cmp.variants.filter { $0.variant.status != "discarded" && !$0.variant.sessionId.isEmpty }
        let allFiles = unionFiles(activeVariants)
        let showSideBySide = FanoutMergePolicy.shouldShowSideBySide(
            availableWidth: Double(availableWidth),
            variantCount: activeVariants.count,
            isRegularOrMac: isWideLayout
        )
        let isSettled = cmp.group.status == "merged" || cmp.group.status == "discarded"
        let hasAdoptedWinner = cmp.group.winnerSessionId?.isEmpty == false
        let winnerName = activeVariants.first(where: { $0.variant.sessionId == winnerTarget }).map { modelLabel($0.variant.model) } ?? ""
        // Protected keep id always preserves an already-adopted winner so browsing another variant can never delete it.
        let keepIdForDiscard = FanoutMergePolicy.protectedKeepSessionId(
            adoptedWinnerId: cmp.group.winnerSessionId,
            selectedWinnerId: winnerTarget,
            keepWinner: !winnerTarget.isEmpty
        )
        let keepNameForDiscard = keepIdForDiscard
            .flatMap { kid in cmp.variants.first(where: { $0.variant.sessionId == kid }).map { modelLabel($0.variant.model) } }
            ?? (winnerName.isEmpty ? "채택된" : winnerName)
        let discardableOthersCount = keepIdForDiscard.map { kid in activeVariants.filter { $0.variant.sessionId != kid }.count } ?? activeVariants.count
        let othersCount = activeVariants.filter { $0.variant.sessionId != winnerTarget }.count
        let discardLabel = keepIdForDiscard != nil && discardableOthersCount > 0 ? "나머지 정리" : "전체 정리"

        return VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    Pill(text: cmp.group.statusLabel, symbol: "arrow.triangle.branch", tint: statusTint(cmp.group.status))
                    Text(cmp.group.prompt).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                    Spacer()
                    if !isSettled && !activeVariants.isEmpty && (!hasAdoptedWinner || discardableOthersCount > 0) {
                        Button(discardLabel, systemImage: "trash", role: .destructive) {
                            confirmDiscard = true
                        }
                        .buttonStyle(.glass).controlSize(.small).disabled(busy)
                    }
                }

                if let err = loadError {
                    HStack(spacing: 6) {
                        Image(systemName: "wifi.exclamationmark").foregroundStyle(.orange)
                        Text(err).font(.caption)
                        Spacer()
                        Button("다시 시도") { Task { await refresh() } }
                            .buttonStyle(.glass).controlSize(.mini).disabled(busy)
                    }
                    .padding(8)
                    .background(Color.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 10))
                }

                if let feedback {
                    HStack(spacing: 6) {
                        Image(systemName: feedbackError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                            .foregroundStyle(feedbackError ? .orange : .green)
                        Text(feedback).font(.caption)
                        Spacer()
                    }
                    .padding(8)
                    .background((feedbackError ? Color.orange : Color.green).opacity(0.12), in: RoundedRectangle(cornerRadius: 10))
                }

                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 10) {
                        ForEach(cmp.variants) { item in
                            variantHeaderCard(item, group: cmp.group, showSideBySide: showSideBySide, isSettled: isSettled)
                        }
                    }
                }
            }
            .padding(12)

            Divider()

            if !allFiles.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        fileChip(nil, title: "모든 파일 (\(allFiles.count))")
                        ForEach(allFiles, id: \.self) { path in
                            fileChip(path, title: URL(fileURLWithPath: path).lastPathComponent, fullPath: path)
                        }
                    }
                    .padding(.horizontal, 12).padding(.vertical, 8)
                }
                Divider()
            }

            if activeVariants.isEmpty {
                EmptyState(title: "비교할 작업 트리가 남아 있지 않아요", symbol: "checkmark.circle", detail: "모든 비교 작업 트리가 정리됐어요.")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if showSideBySide {
                HStack(alignment: .top, spacing: 0) {
                    ForEach(Array(activeVariants.enumerated()), id: \.element.id) { idx, item in
                        if idx > 0 { Divider() }
                        variantDiffColumn(item, isSettled: isSettled, showSideBySide: true, winnerName: winnerName)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                }
            } else {
                VStack(spacing: 0) {
                    if activeVariants.count > 1,
                       let currentCompact = activeVariants.first(where: { $0.id == activeCompactVariant })?.id ?? activeVariants.first?.id {
                        Picker("보기 에이전트", selection: Binding(
                            get: { currentCompact },
                            set: { nextId in
                                // Switching the viewer tab never silently mutates the adopt/apply target so cherry-picking and adopted winners stay safe.
                                activeCompactVariant = nextId
                                winnerTarget = FanoutMergePolicy.targetAfterVariantBrowse(
                                    currentTarget: winnerTarget,
                                    adoptedWinnerId: cmp.group.winnerSessionId,
                                    isSettled: isSettled
                                )
                            }
                        )) {
                            ForEach(activeVariants) { v in
                                Text(modelLabel(v.variant.model)).tag(v.id)
                            }
                        }
                        .pickerStyle(.segmented)
                        .padding(10)
                    }
                    let shown = activeVariants.first(where: { $0.id == activeCompactVariant }) ?? activeVariants.first
                    if let shown {
                        variantDiffColumn(shown, isSettled: isSettled, showSideBySide: false, winnerName: winnerName)
                    }
                }
            }

            Divider()
            actionFooter(cmp, activeVariants: activeVariants, isSettled: isSettled, winnerName: winnerName)
        }
        .onChange(of: winnerTarget) { _, next in
            pickedHunkKeys = FanoutHunkSelection.pruneWinnerKeys(pickedHunkKeys, winnerSessionId: next)
        }
        .confirmationDialog(
            keepIdForDiscard != nil && discardableOthersCount > 0 ? "나머지 작업 트리 \(discardableOthersCount)개 정리" : "모든 작업 트리 정리",
            isPresented: $confirmDiscard,
            titleVisibility: .visible
        ) {
            Button(discardLabel, role: .destructive) {
                let effectiveKeepId = FanoutMergePolicy.effectiveDiscardKeepSessionId(
                    keepIdForDiscard: keepIdForDiscard,
                    discardableOthersCount: discardableOthersCount
                )
                Task { await discardNonWinners(keepSessionId: effectiveKeepId) }
            }
            Button("취소", role: .cancel) {}
        } message: {
            if keepIdForDiscard != nil && discardableOthersCount > 0 {
                Text("\(keepNameForDiscard) 작업 트리는 남기고, 나머지 \(discardableOthersCount)개 작업 트리(커밋되지 않은 변경 포함)와 임시 브랜치·세션을 삭제해요. 되돌릴 수 없어요.")
            } else {
                Text("채택되지 않은 작업 트리 \(activeVariants.count)개(커밋되지 않은 변경 포함)와 임시 브랜치·세션을 삭제해요. 되돌릴 수 없어요.")
            }
        }
        .sheet(isPresented: $confirmMerge, onDismiss: {
            if let sid = pendingOpenSessionId {
                pendingOpenSessionId = nil
                router.devSession = sid
                dismiss()
            }
        }) {
            mergeConfirmSheet(cmp, winnerName: winnerName, othersCount: othersCount)
        }
        .confirmationDialog("선택한 구현 채택 및 나머지 정리", isPresented: $confirmPickWithDiscard, titleVisibility: .visible) {
            Button("채택하고 나머지 \(othersCount)개 삭제", role: .destructive) {
                Task { await pickWinner(mode: "keep") }
            }
            Button("취소", role: .cancel) {}
        } message: {
            Text("\(winnerName) 구현을 채택하고, 나머지 \(othersCount)개 작업 트리(커밋되지 않은 변경 포함)와 임시 브랜치를 삭제해요. 되돌릴 수 없어요.")
        }
        .confirmationDialog("변경 블록 적용 및 나머지 정리", isPresented: $confirmCherryPickWithDiscard, titleVisibility: .visible) {
            Button("적용하고 나머지 \(othersCount)개 삭제", role: .destructive) {
                Task { await applyCherryPick(cmp) }
            }
            Button("취소", role: .cancel) {}
        } message: {
            Text("선택한 \(pickedHunkKeys.count)개 변경 블록을 \(winnerName)에 적용한 뒤 나머지 \(othersCount)개 작업 트리(커밋되지 않은 변경 포함)와 임시 브랜치를 삭제해요. 되돌릴 수 없어요.")
        }
    }

    private func variantHeaderCard(_ item: DevFanoutCompareVariant, group: DevFanoutGroup, showSideBySide: Bool, isSettled: Bool) -> some View {
        let isSelected = winnerTarget == item.variant.sessionId && !item.variant.sessionId.isEmpty
        let isAdoptedWinner = group.winnerSessionId == item.variant.sessionId && !item.variant.sessionId.isEmpty
        let vendor = Vendor.of(model: item.variant.model)
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                AgentLogo(vendor: vendor, size: 16)
                Text(modelLabel(item.variant.model)).font(.caption.weight(.bold)).lineLimit(1)
                Spacer(minLength: 4)
                if isAdoptedWinner {
                    Pill(text: "채택됨", symbol: "checkmark.seal.fill", tint: .green)
                } else {
                    Pill(text: item.variant.statusLabel, tint: variantTint(item.variant.status))
                }
            }
            HStack(spacing: 6) {
                Text("파일 \(item.fileCount)").font(.caption2).foregroundStyle(.secondary)
                Text("+\(item.totalAdditions)").font(.caption2.monospaced()).foregroundStyle(.green)
                Text("-\(item.totalDeletions)").font(.caption2.monospaced()).foregroundStyle(.red)
                Spacer()
                if !item.variant.sessionId.isEmpty && item.variant.status != "discarded" {
                    Button("세션 열기") {
                        router.devSession = item.variant.sessionId
                        dismiss()
                    }
                    .font(.caption2.weight(.semibold))
                    .buttonStyle(.glass)
                    .controlSize(.mini)
                }
            }
            if item.variant.status == "error", let err = item.variant.error, !err.isEmpty {
                Label(err, systemImage: "exclamationmark.triangle.fill")
                    .font(.caption2)
                    .foregroundStyle(.red)
                    .lineLimit(2)
            } else {
                Text(item.variant.branch).font(.caption2.monospaced()).foregroundStyle(.tertiary).lineLimit(1).truncationMode(.middle)
            }
        }
        .padding(10)
        .frame(minWidth: 230, alignment: .leading)
        .card(cornerRadius: 14, tint: isSelected ? .accentColor : nil)
        .onTapGesture {
            if !item.variant.sessionId.isEmpty && item.variant.status != "discarded" {
                // Header card tap switches viewer focus without silently changing the adopt/apply target.
                activeCompactVariant = item.id
            }
        }
    }

    private func variantDiffColumn(_ item: DevFanoutCompareVariant, isSettled: Bool, showSideBySide: Bool, winnerName: String) -> some View {
        let parsed = parsedCache[item.variant.sessionId] ?? []
        let visibleFiles = selectedFile.map { p in parsed.filter { $0.displayPath == p || $0.newPath == p || $0.oldPath == p } } ?? parsed
        let truncated = item.diff.truncated == true
        let isWinnerColumn = !winnerTarget.isEmpty && item.variant.sessionId == winnerTarget
        let allowPick = !truncated && !isSettled && !isWinnerColumn

        return ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 6) {
                    AgentLogo(vendor: Vendor.of(model: item.variant.model), size: 14)
                    Text(modelLabel(item.variant.model)).font(.subheadline.weight(.semibold)).lineLimit(1)
                    if isWinnerColumn && !isSettled {
                        Pill(text: "채택 대상", tint: .accentColor)
                    } else if !isWinnerColumn && !isSettled {
                        Button("대상 선택") {
                            winnerTarget = item.variant.sessionId
                            Haptics.tap()
                        }
                        .font(.caption2.weight(.semibold))
                        .buttonStyle(.glass)
                        .controlSize(.mini)
                        .lineLimit(1)
                    }
                    Spacer()
                    Text("+\(item.totalAdditions) −\(item.totalDeletions)")
                        .font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1)
                }

                if !isWinnerColumn && !isSettled && !winnerName.isEmpty && !truncated && !visibleFiles.isEmpty {
                    Text("원하는 변경 블록만 골라 \(winnerName) 작업 트리에 적용할 수 있어요.")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }

                if truncated {
                    Label("Diff가 길어 일부가 잘렸어요. 잘린 상태에서는 변경 블록 개별 선택을 막아 패치 손상을 방지해요.", systemImage: "exclamationmark.triangle")
                        .font(.caption2)
                        .foregroundStyle(.orange)
                        .padding(8)
                        .background(Color.orange.opacity(0.1), in: RoundedRectangle(cornerRadius: 8))
                }

                if visibleFiles.isEmpty {
                    EmptyState(
                        title: item.variant.status == "running" ? "에이전트가 아직 작업 중이에요" : "표시할 Diff가 없어요",
                        symbol: item.variant.status == "running" ? "hourglass" : "doc.text"
                    )
                } else {
                    ForEach(visibleFiles) { file in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 6) {
                                Text(file.displayPath).font(.caption.monospaced().weight(.semibold)).lineLimit(1).truncationMode(.head)
                                Spacer()
                                Text("+\(file.additions)").font(.caption2.monospaced()).foregroundStyle(.green)
                                Text("-\(file.deletions)").font(.caption2.monospaced()).foregroundStyle(.red)
                            }
                            ForEach(file.hunks) { hunk in
                                hunkCompareCard(item: item, file: file, hunk: hunk, allowPick: allowPick)
                            }
                        }
                    }
                }
            }
            .padding(12)
        }
    }

    private func hunkCompareCard(item: DevFanoutCompareVariant, file: ParsedDiffFile, hunk: ParsedDiffHunk, allowPick: Bool) -> some View {
        let key = hunkKey(sessionId: item.variant.sessionId, file: file.displayPath, hunk: hunk)
        let picked = pickedHunkKeys.contains(key)

        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                if allowPick {
                    Button {
                        if picked { pickedHunkKeys.remove(key) } else { pickedHunkKeys.insert(key) }
                        Haptics.tap()
                    } label: {
                        Label(picked ? "선택됨" : "변경 블록 선택", systemImage: picked ? "checkmark.square.fill" : "square")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(picked ? Color.indigo : .secondary)
                    }
                    .buttonStyle(.plain)
                }
                Text(hunk.header).font(.system(size: 10, design: .monospaced)).foregroundStyle(.purple).lineLimit(1)
                Spacer()
            }
            .padding(.horizontal, 8).padding(.vertical, 5)
            .background(picked ? Color.indigo.opacity(0.14) : Color.purple.opacity(0.07))

            ScrollView(.horizontal, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(hunk.lines) { line in
                        HStack(spacing: 6) {
                            Text(line.newLine.map(String.init) ?? line.oldLine.map(String.init) ?? "")
                                .font(.system(size: 10, design: .monospaced))
                                .foregroundStyle(.tertiary)
                                .frame(width: 28, alignment: .trailing)
                            Text(line.raw.isEmpty ? " " : line.raw)
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(line.kind == .addition ? .green : line.kind == .deletion ? .red : .primary)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .padding(.horizontal, 6).padding(.vertical, 1)
                        .background(line.kind == .addition ? Color.green.opacity(0.08) : line.kind == .deletion ? Color.red.opacity(0.08) : .clear)
                    }
                }
                .textSelection(.enabled)
            }
        }
        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color.primary.opacity(0.04)))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(picked ? Color.indigo : Color.clear, lineWidth: 1.5)
        )
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    @ViewBuilder
    private func actionFooter(_ cmp: DevFanoutCompare, activeVariants: [DevFanoutCompareVariant], isSettled: Bool, winnerName: String) -> some View {
        let hasValidWinner = activeVariants.contains(where: { $0.variant.sessionId == winnerTarget })
        let othersCount = activeVariants.filter { $0.variant.sessionId != winnerTarget }.count
        let isAlreadyAdopted = FanoutMergePolicy.canMerge(adoptedWinnerId: cmp.group.winnerSessionId, selectedWinnerId: winnerTarget)

        if isSettled {
            HStack(spacing: 8) {
                Image(systemName: cmp.group.status == "merged" ? "checkmark.seal.fill" : "trash.circle.fill")
                    .foregroundStyle(cmp.group.status == "merged" ? .green : .secondary)
                Text(cmp.group.status == "merged" ? "기본 브랜치에 병합이 완료됐어요." : "모든 비교 작업 트리가 정리됐어요.")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                if cmp.group.status == "merged" && othersCount > 0 {
                    Button("나머지 정리", systemImage: "trash", role: .destructive) {
                        confirmDiscard = true
                    }
                    .buttonStyle(.glass).controlSize(.small).disabled(busy)
                }
            }
            .padding(12)
        } else {
            // Automatically fall back to the 2-row compact footer whenever width is too tight (e.g. iPad portrait with 3 buttons).
            ViewThatFits(in: .horizontal) {
                wideActionFooter(cmp, activeVariants: activeVariants, hasValidWinner: hasValidWinner, othersCount: othersCount, isAlreadyAdopted: isAlreadyAdopted)
                compactActionFooter(cmp, activeVariants: activeVariants, hasValidWinner: hasValidWinner, othersCount: othersCount, isAlreadyAdopted: isAlreadyAdopted, winnerName: winnerName)
            }
            .padding(12)
        }
    }

    private func mergeConfirmSheet(_ cmp: DevFanoutCompare, winnerName: String, othersCount: Int) -> some View {
        let trimmedBase = cmp.group.baseRef?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let targetDesc = trimmedBase.isEmpty ? "현재 기본 브랜치" : "'\(trimmedBase)' 브랜치"
        let isProtected = FanoutMergePolicy.isProtectedBranch(cmp.group.baseRef)
        let canMergeNow = FanoutMergePolicy.canProceedWithMerge(baseRef: cmp.group.baseRef, allowProtected: allowProtectedMerge)
        let adoptedSessionId = cmp.group.winnerSessionId ?? winnerTarget
        return NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text("\(winnerName)의 채택된 변경을 \(targetDesc)에 병합해요.")
                        .font(.subheadline.weight(.semibold))
                    if discardOthers && othersCount > 0 {
                        Label("병합 후 나머지 \(othersCount)개 작업 트리(커밋되지 않은 변경 포함)도 함께 삭제돼요.", systemImage: "exclamationmark.triangle.fill")
                            .font(.caption)
                            .foregroundStyle(.orange)
                    }
                    if isProtected {
                        Toggle("보호 브랜치(main 등) 직접 병합 허용", isOn: $allowProtectedMerge)
                            .font(.caption)
                        Text(allowProtectedMerge
                            ? "직접 병합이 허용됐어요. 기본 브랜치에 바로 반영되니 주의해 주세요."
                            : "보호 브랜치 직접 병합이 꺼져 있어 지금은 안전하게 막혀 있어요. PR을 거쳐 병합하거나, 직접 병합하려면 위 옵션을 켜 주세요.")
                            .font(.caption2)
                            .foregroundStyle(allowProtectedMerge ? .orange : .secondary)
                    }
                    let cancelBtn = Button("취소") { confirmMerge = false }
                        .buttonStyle(.glass)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                    let prMergeBtn = Button("PR로 병합하기", systemImage: "arrow.triangle.pull") {
                        pendingOpenSessionId = adoptedSessionId
                        confirmMerge = false
                    }
                    .buttonStyle(.glassProminent)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                    let mergeBtn = Button("병합 진행", systemImage: "arrow.triangle.merge", role: .destructive) {
                        confirmMerge = false
                        Task { await pickWinner(mode: "merge") }
                    }
                    .buttonStyle(.glassProminent)
                    .tint(.red)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                    .disabled(busy || !canMergeNow)
                    let showPrAlternative = isProtected && !allowProtectedMerge && !adoptedSessionId.isEmpty

                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 10) {
                            cancelBtn
                            Spacer(minLength: 6)
                            if showPrAlternative { prMergeBtn }
                            mergeBtn
                        }
                        VStack(alignment: .trailing, spacing: 8) {
                            HStack(spacing: 10) {
                                cancelBtn
                                Spacer(minLength: 6)
                                if showPrAlternative { prMergeBtn }
                            }
                            mergeBtn
                        }
                    }
                    .padding(.top, 4)
                }
                .padding(16)
            }
            .navigationTitle("기본 브랜치에 병합")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
        }
        #if os(macOS)
        .frame(minWidth: 440, idealWidth: 460)
        .fixedSize(horizontal: false, vertical: true)
        #else
        .presentationDetents([.medium, .large])
        #endif
    }

    private func wideActionFooter(
        _ cmp: DevFanoutCompare,
        activeVariants: [DevFanoutCompareVariant],
        hasValidWinner: Bool,
        othersCount: Int,
        isAlreadyAdopted: Bool
    ) -> some View {
        HStack(spacing: 10) {
            if hasValidWinner {
                Text(pickedHunkKeys.isEmpty ? (isAlreadyAdopted ? "채택된 구현" : "채택할 구현") : "적용 대상").font(.caption).foregroundStyle(.secondary).lineLimit(1).fixedSize()
                Picker("채택할 구현", selection: $winnerTarget) {
                    ForEach(activeVariants) { v in
                        Text(modelLabel(v.variant.model)).tag(v.variant.sessionId)
                    }
                }
                .labelsHidden()
                .pickerStyle(.menu)
                .controlSize(.small)
                .fixedSize()
            }
            if othersCount > 0 {
                Toggle("나머지 작업 트리 삭제", isOn: $discardOthers)
                    .font(.caption)
                    #if os(macOS)
                    .toggleStyle(.checkbox)
                    #endif
                    .lineLimit(1)
                    .fixedSize()
            }
            Spacer(minLength: 12)
            actionButtons(cmp, hasValidWinner: hasValidWinner, othersCount: othersCount, isAlreadyAdopted: isAlreadyAdopted)
        }
    }

    private func compactActionFooter(
        _ cmp: DevFanoutCompare,
        activeVariants: [DevFanoutCompareVariant],
        hasValidWinner: Bool,
        othersCount: Int,
        isAlreadyAdopted: Bool,
        winnerName: String
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                if hasValidWinner {
                    Text(pickedHunkKeys.isEmpty ? (isAlreadyAdopted ? "채택된 구현" : "채택할 구현") : "적용 대상")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .fixedSize()
                    Picker("채택할 구현", selection: $winnerTarget) {
                        ForEach(activeVariants) { v in
                            Text(modelLabel(v.variant.model)).lineLimit(1).tag(v.variant.sessionId)
                        }
                    }
                    .labelsHidden()
                    .pickerStyle(.menu)
                    .controlSize(.small)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                }
                Spacer(minLength: 4)
                if othersCount > 0 {
                    Toggle("나머지 삭제", isOn: $discardOthers)
                        .font(.caption)
                        .lineLimit(1)
                        .fixedSize()
                }
            }
            HStack(spacing: 8) {
                if !pickedHunkKeys.isEmpty {
                    Button("블록 적용 (\(pickedHunkKeys.count))", systemImage: "scissors") {
                        if discardOthers && othersCount > 0 { confirmCherryPickWithDiscard = true }
                        else { Task { await applyCherryPick(cmp) } }
                    }
                    .buttonStyle(.glassProminent)
                    .tint(.indigo)
                    .controlSize(.small)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                    .disabled(busy || !hasValidWinner)
                }
                Spacer(minLength: 4)
                if isAlreadyAdopted {
                    Button("기본 브랜치 병합", systemImage: "arrow.triangle.merge") {
                        allowProtectedMerge = false
                        confirmMerge = true
                    }
                    .buttonStyle(.glassProminent)
                    .controlSize(.small)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                    .disabled(busy || !hasValidWinner)
                } else if !pickedHunkKeys.isEmpty {
                    Button(winnerName.isEmpty ? "이 구현 채택" : "\(winnerName) 채택", systemImage: "checkmark.seal.fill") {
                        if discardOthers && othersCount > 0 { confirmPickWithDiscard = true }
                        else { Task { await pickWinner(mode: "keep") } }
                    }
                    .buttonStyle(.glass)
                    .controlSize(.small)
                    .lineLimit(1)
                    .disabled(busy || !hasValidWinner)
                } else {
                    Button(winnerName.isEmpty ? "이 구현 채택" : "\(winnerName) 채택", systemImage: "checkmark.seal.fill") {
                        if discardOthers && othersCount > 0 { confirmPickWithDiscard = true }
                        else { Task { await pickWinner(mode: "keep") } }
                    }
                    .buttonStyle(.glassProminent)
                    .controlSize(.small)
                    .lineLimit(1)
                    .disabled(busy || !hasValidWinner)
                }
            }
        }
    }

    @ViewBuilder
    private func actionButtons(_ cmp: DevFanoutCompare, hasValidWinner: Bool, othersCount: Int, isAlreadyAdopted: Bool) -> some View {
        if !pickedHunkKeys.isEmpty {
            Button("선택한 변경 블록 적용 (\(pickedHunkKeys.count))", systemImage: "scissors") {
                if discardOthers && othersCount > 0 { confirmCherryPickWithDiscard = true }
                else { Task { await applyCherryPick(cmp) } }
            }
            .buttonStyle(.glassProminent)
            .tint(.indigo)
            .controlSize(.small)
            .lineLimit(1)
            .fixedSize()
            .disabled(busy || !hasValidWinner)
        }
        if isAlreadyAdopted {
            Pill(text: "채택됨", symbol: "checkmark.seal.fill", tint: .green)
                .fixedSize()

            Button("기본 브랜치에 병합", systemImage: "arrow.triangle.merge") {
                allowProtectedMerge = false
                confirmMerge = true
            }
            .buttonStyle(.glassProminent)
            .controlSize(.small)
            .lineLimit(1)
            .fixedSize()
            .disabled(busy || !hasValidWinner)
        } else {
            Button("이 구현 채택", systemImage: "checkmark.seal.fill") {
                if discardOthers && othersCount > 0 { confirmPickWithDiscard = true }
                else { Task { await pickWinner(mode: "keep") } }
            }
            .buttonStyle(.glassProminent)
            .controlSize(.small)
            .lineLimit(1)
            .fixedSize()
            .disabled(busy || !hasValidWinner)
        }
    }

    // MARK: - Actions

    private func refresh() async {
        if let cmp = await dev.loadFanoutCompare(fanoutId) {
            syncFromCompare(cmp)
        }
    }

    private func syncFromCompare(_ cmp: DevFanoutCompare) {
        var nextCache: [String: [ParsedDiffFile]] = [:]
        var validKeys = Set<String>()
        for v in cmp.variants where v.variant.status != "discarded" && !v.variant.sessionId.isEmpty {
            let parsed = UnifiedDiffParser.parse(v.diff.patch ?? "")
            nextCache[v.variant.sessionId] = parsed
            // Truncated diffs are never cherry-pickable; drop any prior selections if a live diff became truncated.
            if v.diff.truncated != true {
                for file in parsed {
                    for hunk in file.hunks {
                        validKeys.insert(hunkKey(sessionId: v.variant.sessionId, file: file.displayPath, hunk: hunk))
                    }
                }
            }
        }
        parsedCache = nextCache
        // Drop selections whose diff content changed or vanished on refresh so unintended hunks are never applied.
        pickedHunkKeys.formIntersection(validKeys)

        let active = cmp.variants.filter { $0.variant.status != "discarded" && !$0.variant.sessionId.isEmpty }
        let settled = cmp.group.status == "merged" || cmp.group.status == "discarded"
        if settled {
            winnerTarget = cmp.group.winnerSessionId ?? ""
        } else if winnerTarget.isEmpty || !active.contains(where: { $0.variant.sessionId == winnerTarget }) {
            winnerTarget = cmp.group.winnerSessionId ?? active.first?.variant.sessionId ?? ""
        }
        pickedHunkKeys = FanoutHunkSelection.pruneWinnerKeys(pickedHunkKeys, winnerSessionId: winnerTarget)
        if activeCompactVariant == nil || !active.contains(where: { $0.id == activeCompactVariant }) {
            activeCompactVariant = active.first?.id
        }
        if let sf = selectedFile, !unionFiles(active).contains(sf) {
            selectedFile = nil
        }
    }

    /// Prevents `DevSessionView` from hanging on a deleted variant session after closing this sheet.
    private func redirectIfCurrentSessionDiscarded(_ discarded: [String], preferredWinner: String?) {
        guard let cur = router.devSession, discarded.contains(cur) else { return }
        if let preferredWinner, !preferredWinner.isEmpty, !discarded.contains(preferredWinner), dev.session(preferredWinner) != nil {
            router.devSession = preferredWinner
        } else {
            router.devSession = nil
        }
    }

    private func pickWinner(mode: String) async {
        guard !winnerTarget.isEmpty else { return }
        busy = true
        defer { busy = false }
        if let res = await dev.fanoutPick(
            fanoutId: fanoutId,
            winnerSessionId: winnerTarget,
            mode: mode,
            discardOthers: discardOthers,
            forceDiscard: discardOthers,
            allowProtected: FanoutMergePolicy.shouldAllowProtected(mode: mode, explicitlyAllowed: allowProtectedMerge)
        ) {
            Haptics.success()
            let discarded = res.discarded ?? []
            redirectIfCurrentSessionDiscarded(discarded, preferredWinner: res.winnerSessionId ?? winnerTarget)
            let dropped = discarded.count
            let commitNote = (res.mergedCommit?.isEmpty == false) ? " (\(res.mergedCommit!))" : ""
            if mode == "merge" {
                feedback = "기본 브랜치에 병합했어요\(commitNote).\(dropped > 0 ? " 나머지 \(dropped)개 작업 트리를 정리했어요." : "")"
            } else {
                feedback = "선택한 구현을 채택했어요.\(dropped > 0 ? " 나머지 \(dropped)개 작업 트리를 정리했어요." : "")"
            }
            feedbackError = false
            if let cmp = dev.fanoutCompares[fanoutId] { syncFromCompare(cmp) }
        } else {
            feedback = dev.error ?? "작업을 완료하지 못했어요."
            feedbackError = true
        }
    }

    private func applyCherryPick(_ cmp: DevFanoutCompare) async {
        let patches = buildSelectedHunkPatches(cmp)
        guard !patches.isEmpty else { return }
        busy = true
        defer { busy = false }
        if let res = await dev.fanoutPick(
            fanoutId: fanoutId,
            winnerSessionId: winnerTarget.isEmpty ? nil : winnerTarget,
            mode: "cherryPick",
            hunks: patches,
            discardOthers: discardOthers,
            forceDiscard: discardOthers
        ) {
            Haptics.success()
            redirectIfCurrentSessionDiscarded(res.discarded ?? [], preferredWinner: res.winnerSessionId ?? winnerTarget)
            pickedHunkKeys.removeAll()
            feedback = "선택한 \(res.appliedHunks ?? patches.count)개 변경 블록을 안전하게 적용했어요."
            feedbackError = false
            if let updated = dev.fanoutCompares[fanoutId] { syncFromCompare(updated) }
        } else {
            feedback = dev.error ?? "선택한 변경 블록에 충돌이 있어 적용하지 않았어요."
            feedbackError = true
        }
    }

    private func discardNonWinners(keepSessionId: String?) async {
        busy = true
        defer { busy = false }
        if let discarded = await dev.fanoutDiscard(fanoutId: fanoutId, keepSessionId: keepSessionId, forceDiscard: true) {
            Haptics.tap()
            redirectIfCurrentSessionDiscarded(discarded, preferredWinner: keepSessionId)
            feedback = keepSessionId != nil ? "선택한 구현을 제외한 나머지 작업 트리를 정리했어요." : "모든 미채택 작업 트리를 정리했어요."
            feedbackError = false
            if let updated = dev.fanoutCompares[fanoutId] { syncFromCompare(updated) }
        } else {
            feedback = dev.error ?? "작업 트리를 정리하지 못했어요."
            feedbackError = true
        }
    }

    private func buildSelectedHunkPatches(_ cmp: DevFanoutCompare) -> [DevFanoutHunkPatch] {
        FanoutHunkSelection.buildPatches(
            variants: cmp.variants,
            parsedBySession: parsedCache,
            pickedKeys: pickedHunkKeys,
            excludingWinner: winnerTarget
        )
    }

    // MARK: - Helpers

    private var isWideLayout: Bool {
        #if os(macOS)
        return true
        #else
        return sizeClass == .regular
        #endif
    }

    private func hunkKey(sessionId: String, file: String, hunk: ParsedDiffHunk) -> String {
        FanoutHunkSelection.key(sessionId: sessionId, file: file, hunk: hunk)
    }

    private func unionFiles(_ variants: [DevFanoutCompareVariant]) -> [String] {
        var seen = Set<String>()
        var out: [String] = []
        for v in variants {
            for f in v.diff.files ?? [] where seen.insert(f.path).inserted {
                out.append(f.path)
            }
        }
        return out
    }

    private func fileChip(_ path: String?, title: String, fullPath: String? = nil) -> some View {
        let on = selectedFile == path
        return Button { selectedFile = path } label: {
            Text(title)
                .font(.caption.monospaced().weight(on ? .bold : .regular))
                .padding(.horizontal, 10).padding(.vertical, 5)
        }
        .buttonStyle(.plain)
        .glassEffect(on ? .regular.tint(Color.accentColor.opacity(0.3)).interactive() : .regular.interactive(), in: .capsule)
        .help(fullPath ?? title)
    }

    private func modelLabel(_ id: String) -> String {
        dev.model(id)?.chipLabel ?? plainModelName(id)
    }

    private func statusTint(_ s: String) -> Color {
        switch s {
        case "running": .blue
        case "ready": .purple
        case "picked", "merged": .green
        default: .secondary
        }
    }

    private func variantTint(_ s: String) -> Color {
        switch s {
        case "running": .blue
        case "done": .teal
        case "picked": .green
        case "error": .red
        default: .secondary
        }
    }
}

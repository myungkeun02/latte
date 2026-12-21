import SwiftUI
import StudioCore

/// New session: which Mac, which repository, which AIs, and the first instruction.
struct NewSessionSheet: View {
    @Environment(DevStore.self) private var dev
    @Environment(\.dismiss) private var dismiss
    var opened: (String) -> Void
    var openedFanout: ((String) -> Void)? = nil
    @State private var host = "server"
    @State private var repo: DevRepo?
    @State private var repoSearch = ""
    @State private var prompt = ""
    @State private var models: [String] = []
    @State private var worktree = false
    @State private var fanoutMode = false
    @State private var baseRef = ""
    @State private var branchPrefix = ""
    @State private var files: [OutgoingFile] = []
    @State private var dropNote: String?
    @State private var busy = false
    @State private var submitError: String?
    @FocusState private var promptFocused: Bool
    /// The 개발 탭 project this session belongs to (nil = a plain repo session).
    @State private var projectId: String?
    @State private var editingProject: DevProject?
    @State private var addingProject = false
    var initialProjectId: String? = nil

    private var project: DevProject? { dev.project(projectId) }

    var body: some View {
        NavigationStack {
            Form {
                if !dev.projects.isEmpty || dev.models.contains(where: DevProjectRules.canCoordinate) {
                    Section {
                        DevProjectPicker(selection: $projectId, onAdd: { addingProject = true })
                        if let project {
                            DevProjectRolesSummary(project: project)
                            Button("프로젝트 설정 바꾸기") { editingProject = project }.font(.caption)
                        }
                    } header: {
                        Text("프로젝트")
                    } footer: {
                        if project != nil {
                            Text("이 세션이 지휘를 맡아요. 지시를 보내면 일을 나눠 화면·백엔드 AI의 하위 세션을 띄우고, 다른 회사 AI가 검토해요.")
                        }
                    }
                }
                if project == nil, dev.hosts.count > 1 {
                    Picker("맥", selection: $host) {
                        ForEach(dev.hosts) { h in Text(h.label + (h.online ? "" : " (오프라인)")).tag(h.id) }
                    }
                    .pickerStyle(.segmented)
                    .onChange(of: host) { _, _ in
                        // Clear selection so a previous host's repoPath is never submitted to another Mac.
                        if (repo?.host ?? "server") != host { repo = nil }
                    }
                }
                Section("레포") {
                    if project == nil { TextField("레포 찾기", text: $repoSearch) }
                    ForEach(repos.prefix(8)) { r in
                        Button { repo = r } label: {
                            HStack {
                                Image(systemName: repo?.id == r.id ? "checkmark.circle.fill" : "folder").foregroundStyle(repo?.id == r.id ? Color.accentColor : .secondary)
                                VStack(alignment: .leading) {
                                    Text(r.name)
                                    HStack(spacing: 4) {
                                        if let b = r.branch, !b.isEmpty { Text(b).lineLimit(1).layoutPriority(1); Text("·") }
                                        // the folder name is the row title: show the path's end, never cut the branch
                                        Text(r.path.replacingOccurrences(of: #"^/(Users|home)/[^/]+"#, with: "~", options: .regularExpression)).lineLimit(1).truncationMode(.head)
                                    }
                                    .font(.caption2).foregroundStyle(.secondary)
                                }
                                Spacer()
                                if let d = r.dirtyCount, d > 0 { Pill(text: "변경 \(d)", tint: .orange) }
                            }
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                    }
                    if repos.isEmpty {
                        Text(repoSearch.isEmpty ? "이 맥에 등록된 레포가 없어요." : "‘\(repoSearch)’와 일치하는 레포가 없어요.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else if repos.count > 8 {
                        Label("외 \(repos.count - 8)개 더 있어요 — 검색으로 찾기", systemImage: "magnifyingglass")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                Section(project == nil ? "함께 일할 AI" : "지휘할 AI (첫 번째)") {
                    ForEach(dev.models) { m in
                        Toggle(isOn: Binding(get: { models.contains(m.id) }, set: { on in if on { models.append(m.id) } else { models.removeAll { $0 == m.id } } })) {
                            HStack(spacing: 8) {
                                AgentLogo(vendor: m.vendor, size: 18)
                                VStack(alignment: .leading) { Text(m.label); if let s = m.summary { Text(s).font(.caption).foregroundStyle(.secondary) } }
                            }
                        }
                    }
                    if models.count > 1 && project == nil {
                        Picker("멀티 AI 실행 방식", selection: $fanoutMode) {
                            Text("한 세션 협업").tag(false)
                            Text("작업 트리 병렬 비교").tag(true)
                        }
                        .pickerStyle(.segmented)
                        if fanoutMode {
                            Text("선택한 \(models.count)개 AI가 같은 지시를 각자의 독립 작업 트리에서 동시에 구현해요. 끝나면 Diff를 나란히 비교해 채택·변경 블록 적용·병합하고 나머지를 정리할 수 있어요.")
                                .font(.caption).foregroundStyle(.secondary)
                        } else {
                            Text("첫 번째(\(dev.model(models[0])?.label ?? ""))가 기본으로 답하고, 나머지는 @이름이나 답할 AI 고르기로 불러요.")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
                Section("첫 지시") {
                    TextField("무엇을 할까요?", text: $prompt, axis: .vertical).lineLimit(3...10)
                        .focused($promptFocused)
                        .composerClipboardPaste(isFocused: { promptFocused }) { pasted, skipped in
                            if !pasted.isEmpty { files.append(contentsOf: pasted) }
                            if skipped > 0 { dropNote = OutgoingFile.skippedMessage(count: skipped) }
                        }
                    if let dropNote {
                        Label(dropNote, systemImage: "exclamationmark.circle")
                            .font(.caption)
                            .foregroundStyle(.orange)
                    }
                    AttachmentTray(files: $files)
                    AttachMenu(files: $files) { skipped in
                        dropNote = OutgoingFile.skippedMessage(count: skipped)
                    }
                    if !(fanoutMode && models.count > 1) {
                        Toggle("새 작업 트리에서 작업 (main은 그대로)", isOn: $worktree)
                    }
                    if worktree || (fanoutMode && models.count > 1) {
                        DisclosureGroup("작업 트리 옵션 (기준 ref · 브랜치 접두사)") {
                            TextField("기준 ref (비우면 현재 HEAD, 예: origin/main)", text: $baseRef)
                                .font(.caption.monospaced())
                            TextField("브랜치 접두사 (기본: \(fanoutMode && models.count > 1 ? "ax/fanout" : "ax"))", text: $branchPrefix)
                                .font(.caption.monospaced())
                        }
                        .font(.caption)
                    }
                }
                if let submitError {
                    Section {
                        Label(submitError, systemImage: "exclamationmark.triangle.fill")
                            .font(.caption)
                            .foregroundStyle(.red)
                    }
                }
            }
            .formStyle(.grouped)
            .navigationTitle("새 개발 세션")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("취소") {
                        OutgoingFile.evictPreviewCache(files)
                        dismiss()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("시작") { Task { await start() } }
                        .disabled(repo == nil || (prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && files.isEmpty) || models.isEmpty || busy)
                }
            }
            .onAppear {
                if models.isEmpty, let first = dev.models.first { models = [first.id] }
                if let h = dev.hosts.first(where: \.online) { host = h.id }
                if let initialProjectId, dev.project(initialProjectId) != nil { projectId = initialProjectId; applyProject() }
            }
            .onChange(of: projectId) { _, _ in applyProject() }
            .sheet(isPresented: $addingProject) {
                DevProjectEditorSheet(existing: nil) { p in projectId = p.id; applyProject() }
            }
            .sheet(item: $editingProject) { p in
                DevProjectEditorSheet(existing: p) { _ in applyProject() }
            }
        }
        .fileViewerPresenter()
        .dropAttachments(enabled: true, showOverlay: true) { added, skipped in
            if !added.isEmpty { files.append(contentsOf: added) }
            if skipped > 0 { dropNote = OutgoingFile.skippedMessage(count: skipped) }
        }
        .task(id: dropNote) {
            guard dropNote != nil else { return }
            try? await Task.sleep(for: .seconds(4))
            if !Task.isCancelled { dropNote = nil }
        }
        #if os(macOS)
        .frame(minWidth: 540, idealWidth: 580, minHeight: 640, idealHeight: 720)
        #endif
    }

    var repos: [DevRepo] {
        if let project {
            // the project's repos, in its order; a repo the scanner has not listed yet still shows by path
            return project.repos.map { path in
                dev.repos.first { $0.path == path && ($0.host ?? "server") == project.host }
                    ?? DevRepo(id: path, name: (path as NSString).lastPathComponent, path: path, host: project.host)
            }
        }
        return dev.repos.filter { ($0.host ?? "server") == host && (repoSearch.isEmpty || $0.name.localizedCaseInsensitiveContains(repoSearch) || $0.path.localizedCaseInsensitiveContains(repoSearch)) }
    }

    /// Picking a project fills in its Mac, its main repo, its coordinator AI and its work-tree default.
    func applyProject() {
        guard let project else { return }
        host = project.host
        repo = repos.first { $0.path == project.primaryRepo } ?? repos.first
        let coord = project.roles.coordinator
        models = dev.models.contains(where: { $0.id == coord }) ? [coord] : models
        worktree = project.worktree
        fanoutMode = false
    }

    func start() async {
        guard let repo else { return }
        busy = true
        submitError = nil
        guard let ids = await dev.attachAll(files.map {
            DevDraftAttachment(data: $0.data, name: $0.name, contentType: $0.contentType)
        }) else {
            submitError = dev.error ?? "첨부 파일을 올리지 못했어요. 다시 시도해 주세요."
            busy = false
            return
        }
        let trimmedPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectivePrompt = trimmedPrompt.isEmpty ? "첨부한 파일을 봐 주세요." : trimmedPrompt
        let baseOpt = baseRef.trimmingCharacters(in: .whitespacesAndNewlines)
        let prefixOpt = branchPrefix.trimmingCharacters(in: .whitespacesAndNewlines)
        if fanoutMode && models.count >= 2 {
            if let res = await dev.fanoutCreate(
                host: host,
                repoPath: repo.path,
                prompt: effectivePrompt,
                models: models,
                images: ids,
                baseRef: baseOpt.isEmpty ? nil : baseOpt,
                branchPrefix: prefixOpt.isEmpty ? nil : prefixOpt
            ) {
                OutgoingFile.evictPreviewCache(files)
                if openedFanout != nil {
                    openedFanout?(res.fanoutId)
                } else if let first = res.sessionIds.first {
                    opened(first)
                }
                dismiss()
            } else {
                submitError = dev.error ?? "병렬 비교 세션을 시작하지 못했어요."
            }
        } else if let id = await dev.create(
            host: host,
            repoPath: repo.path,
            prompt: effectivePrompt,
            models: models,
            images: ids,
            worktree: worktree,
            baseRef: (worktree && !baseOpt.isEmpty) ? baseOpt : nil,
            branchPrefix: (worktree && !prefixOpt.isEmpty) ? prefixOpt : nil,
            projectId: projectId
        ) {
            OutgoingFile.evictPreviewCache(files)
            opened(id)
            dismiss()
        } else {
            submitError = dev.error ?? "세션을 만들지 못했어요."
        }
        busy = false
    }
}

/// Split a piece of work into a child session (own worktree/branch), which reports back to the parent when done.
struct ForkSheet: View {
    @Environment(DevStore.self) private var dev
    @Environment(\.dismiss) private var dismiss
    var parent: DevSession
    var opened: (String) -> Void
    @State private var prompt = ""
    @State private var title = ""
    @State private var model = ""
    @State private var worktree = true
    @State private var busy = false
    @State private var errorText: String?

    var body: some View {
        NavigationStack {
            Form {
                Section { Text("‘\(parent.title)’에서 갈라져 나온 하위 세션이에요. 끝나면 요약이 상위 세션으로 돌아가요.").font(.footnote).foregroundStyle(.secondary) }
                TextField("이름 (선택)", text: $title)
                Picker("맡길 AI", selection: $model) {
                    ForEach(dev.models) { m in Text(m.label).tag(m.id) }
                }
                TextField("맡길 일", text: $prompt, axis: .vertical).lineLimit(3...10)
                Toggle("새 worktree·브랜치에서 작업", isOn: $worktree)
                if let errorText {
                    Section {
                        Label(errorText, systemImage: "exclamationmark.triangle.fill")
                            .font(.caption)
                            .foregroundStyle(.red)
                    }
                }
            }
            .formStyle(.grouped)
            .navigationTitle("하위 세션")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("취소") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        guard !busy else { return }
                        let trimmedPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !trimmedPrompt.isEmpty else { return }
                        let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
                        Task {
                            busy = true
                            errorText = nil
                            if let id = await dev.fork(parent.id, prompt: trimmedPrompt, model: model, worktree: worktree, title: trimmedTitle.isEmpty ? nil : trimmedTitle) {
                                Haptics.tap()
                                opened(id)
                                dismiss()
                            } else {
                                errorText = dev.error ?? "하위 세션을 만들지 못했어요. 다시 시도해 주세요."
                            }
                            busy = false
                        }
                    } label: {
                        if busy { ProgressView().controlSize(.small) } else { Text("나누기") }
                    }
                    .disabled(prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || model.isEmpty || busy)
                }
            }
            .onAppear { if model.isEmpty { model = parent.participants.first ?? dev.models.first?.id ?? "" } }
        }
        .presentationDetents([.medium, .large])
        #if os(macOS)
        .frame(minWidth: 480, idealWidth: 520, minHeight: 400, idealHeight: 440)
        #endif
    }
}

/// Send a note (or a question to answer) from this session to another one, on either Mac.
struct MessageSheet: View {
    @Environment(DevStore.self) private var dev
    @Environment(\.dismiss) private var dismiss
    var from: DevSession
    @State private var target: String?
    @State private var text = ""
    @State private var run = true
    @State private var search = ""
    @State private var sending = false
    @State private var sent = false
    @State private var errorText: String?

    var body: some View {
        NavigationStack {
            Form {
                Section("받을 세션") {
                    TextField("찾기", text: $search)
                    ForEach(candidates.prefix(10)) { s in
                        Button { target = s.id } label: {
                            HStack {
                                Image(systemName: target == s.id ? "checkmark.circle.fill" : "circle").foregroundStyle(target == s.id ? Color.accentColor : .secondary)
                                DevSessionRow(session: s, showRepo: true)
                            }
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                    }
                    if candidates.isEmpty {
                        Text(search.isEmpty ? "보낼 수 있는 다른 세션이 없어요." : "‘\(search)’와 일치하는 세션이 없어요.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else if candidates.count > 10 {
                        Label("외 \(candidates.count - 10)개 더 있어요 — 검색으로 찾기", systemImage: "magnifyingglass")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                Section("메시지") {
                    TextField("예: API 응답 모양이 바뀌었어요. 앱 쪽도 맞춰 주세요.", text: $text, axis: .vertical).lineLimit(3...10)
                    Toggle("받은 세션의 AI가 바로 이어서 일하기", isOn: $run)
                }
                if sent {
                    Section {
                        Label("보냈어요", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
                    }
                }
                if let errorText {
                    Section {
                        Label(errorText, systemImage: "exclamationmark.triangle.fill")
                            .font(.caption)
                            .foregroundStyle(.red)
                    }
                }
            }
            .formStyle(.grouped)
            .navigationTitle("세션에 보내기")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("닫기") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task {
                            guard let target, !sending else { return }
                            sending = true
                            errorText = nil
                            if await dev.message(to: target, from: from.id, text: text.trimmingCharacters(in: .whitespacesAndNewlines), run: run) {
                                sent = true; Haptics.success(); try? await Task.sleep(for: .seconds(0.8)); dismiss()
                            } else {
                                errorText = dev.error ?? "메시지를 보내지 못했어요. 다시 시도해 주세요."
                            }
                            sending = false
                        }
                    } label: {
                        if sending { ProgressView().controlSize(.small) } else { Text("보내기") }
                    }
                    .disabled(target == nil || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || sending)
                }
            }
        }
        .presentationDetents([.large])
        #if os(macOS)
        .frame(minWidth: 520, idealWidth: 560, minHeight: 540, idealHeight: 600)
        #endif
    }

    var candidates: [DevSession] {
        dev.sessions.filter { $0.id != from.id && (search.isEmpty || $0.title.localizedCaseInsensitiveContains(search) || $0.repoName.localizedCaseInsensitiveContains(search)) }
            .sorted { ($0.repoKey == from.repoKey ? 1 : 0, $0.updatedAt) > ($1.repoKey == from.repoKey ? 1 : 0, $1.updatedAt) }
    }
}

/// Ask a different AI to review the session's work (cross-model review).
struct ReviewSheet: View {
    @Environment(DevStore.self) private var dev
    @Environment(\.dismiss) private var dismiss
    var session: DevSession
    @State private var reviewer = ""
    @State private var focus = ""
    @State private var busy = false
    @State private var errorText: String?

    var body: some View {
        NavigationStack {
            Form {
                Picker("리뷰할 AI", selection: $reviewer) {
                    ForEach(dev.models) { m in HStack { Text(m.label) }.tag(m.id) }
                }
                TextField("특히 볼 점 (선택)", text: $focus, axis: .vertical).lineLimit(2...6)
                if let errorText {
                    Section {
                        Label(errorText, systemImage: "exclamationmark.triangle.fill")
                            .font(.caption)
                            .foregroundStyle(.red)
                    }
                }
            }
            .formStyle(.grouped)
            .navigationTitle("교차 리뷰")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("취소") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        guard !busy else { return }
                        busy = true
                        errorText = nil
                        Task {
                            let ok = await dev.review(session.id, reviewer: reviewer, focus: focus)
                            busy = false
                            if ok { dismiss() } else { errorText = dev.error ?? "교차 리뷰를 시작하지 못했어요. 다시 시도해 주세요." }
                        }
                    } label: {
                        if busy { ProgressView().controlSize(.small) } else { Text("맡기기") }
                    }
                    .disabled(reviewer.isEmpty || busy)
                }
            }
            .onAppear {
                let mine = dev.model(session.model)?.vendor ?? session.vendor
                reviewer = dev.models.first { $0.vendor != mine }?.id ?? dev.models.first?.id ?? ""
            }
        }
        .presentationDetents([.medium])
        #if os(macOS)
        .frame(minWidth: 440, idealWidth: 480, minHeight: 300, idealHeight: 340)
        #endif
    }
}

/// 지침·메모리 보기: what this session's agents load (CLAUDE.md, AGENTS.md, memory, config, the AX harness brief).
/// Read-only: nothing here can be edited.
struct InstructionsSheet: View {
    @Environment(DevStore.self) private var dev
    @Environment(\.dismiss) private var dismiss
    var sessionId: String
    @State private var data: DevInstructions?
    @State private var failure: String?
    @State private var loading = false

    var body: some View {
        NavigationStack {
            Group {
                if let data {
                    List {
                        if !data.cwd.isEmpty {
                            Section {
                                Text(data.cwd).font(.caption.monospaced()).foregroundStyle(.secondary).textSelection(.enabled)
                            } header: { Text("작업 폴더") }
                        }
                        if data.files.isEmpty {
                            Section { Text("이 세션이 읽는 지침 파일이 없어요.").foregroundStyle(.secondary) }
                        }
                        ForEach(data.groups, id: \.vendor) { g in
                            Section {
                                ForEach(g.files) { f in InstructionFileRow(file: f) }
                            } header: {
                                HStack(spacing: 6) {
                                    if let v = Vendor.devHost(for: g.vendor) { AgentLogo(vendor: v, size: 14) } else { Image(systemName: "gearshape.2") }
                                    Text(g.title)
                                }
                            }
                        }
                        if !data.notes.isEmpty {
                            Section {
                                ForEach(Array(data.notes.enumerated()), id: \.offset) { _, n in
                                    Label(n, systemImage: "info.circle").font(.footnote).foregroundStyle(.secondary)
                                }
                            } header: { Text("참고") }
                        }
                    }
                    #if os(macOS)
                    .listStyle(.inset)
                    #endif
                } else if let failure {
                    ContentUnavailableView {
                        Label("지침을 불러오지 못했어요", systemImage: "exclamationmark.triangle")
                    } description: {
                        Text(failure)
                    } actions: {
                        Button("다시 시도") { Task { await load() } }.buttonStyle(.glass)
                    }
                } else {
                    ProgressView("불러오는 중…").frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .navigationTitle("지침·메모리")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("닫기") { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Button { Task { await load() } } label: { Label("새로 고침", systemImage: "arrow.clockwise") }.disabled(loading)
                }
            }
            .task { if data == nil { await load() } }
        }
        .presentationDetents([.large])
        #if os(macOS)
        .frame(minWidth: 560, minHeight: 520)
        #endif
    }

    func load() async {
        loading = true
        defer { loading = false }
        do {
            data = try await dev.instructions(sessionId)
            failure = nil
        } catch {
            if data == nil { failure = error.localizedDescription }
        }
    }
}

/// One instruction file: label, path; opens to its content (monospaced, selectable, scrollable, read-only).
struct InstructionFileRow: View {
    var file: DevInstructions.File
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button { withAnimation(.snappy) { open.toggle() } } label: {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                        .rotationEffect(.degrees(open ? 90 : 0))
                    Text(file.label).font(.subheadline.weight(.semibold)).foregroundStyle(.primary)
                    Spacer(minLength: 4)
                    Pill(text: file.scopeLabel)
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            if !file.path.isEmpty {
                Text(file.path).font(.caption2.monospaced()).foregroundStyle(.secondary).textSelection(.enabled)
                    .lineLimit(open ? nil : 1).truncationMode(.head)
            }
            if open {
                ScrollView([.vertical]) {
                    Text(file.content)
                        .font(.caption.monospaced())
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(10)
                }
                .frame(maxHeight: 360)
                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.primary.opacity(0.05)))
                if file.truncated == true {
                    Label("길어서 앞부분만 보여요", systemImage: "scissors").font(.caption2).foregroundStyle(.secondary)
                }
            }
        }
        .padding(.vertical, 2)
    }
}

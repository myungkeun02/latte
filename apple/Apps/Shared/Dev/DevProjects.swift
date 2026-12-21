import SwiftUI
import StudioCore

/// Coordinators must be able to open child sessions (Claude, Codex, OpenCode); agy and plain API models can only be workers.
enum DevProjectRules {
    static func canCoordinate(_ m: DevModel) -> Bool {
        m.vendor == .claude || m.vendor == .codex || m.vendor == .opencode
    }
}

/// Picks the project for a new session: the projects as chips, plus "새 프로젝트" and "프로젝트 없이".
struct DevProjectPicker: View {
    @Environment(DevStore.self) private var dev
    @Binding var selection: String?
    var onAdd: () -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(dev.projects) { p in
                    chip(p.name, symbol: "folder.fill", on: selection == p.id) { selection = p.id }
                }
                chip("새 프로젝트", symbol: "plus", on: false, action: onAdd)
                chip("프로젝트 없이", symbol: "circle.dashed", on: selection == nil) { selection = nil }
            }
            .padding(.vertical, 2)
        }
    }

    private func chip(_ title: String, symbol: String, on: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(title, systemImage: symbol)
                .font(.subheadline.weight(on ? .semibold : .regular))
                .padding(.horizontal, 12).padding(.vertical, 7)
                .background(on ? Color.accentColor.opacity(0.18) : Color.primary.opacity(0.06), in: Capsule())
                .overlay(Capsule().strokeBorder(on ? Color.accentColor : .clear, lineWidth: 1))
        }
        .buttonStyle(.plain)
    }
}

/// One line per role: which AI does screens, backend and review in this project.
struct DevProjectRolesSummary: View {
    @Environment(DevStore.self) private var dev
    let project: DevProject

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            row("지휘", [project.roles.coordinator], symbol: "point.3.connected.trianglepath.dotted")
            row("화면", project.roles.ui, symbol: "macwindow")
            row("백엔드", project.roles.backend, symbol: "server.rack")
            row("검토", project.roles.review, symbol: "checkmark.seal")
            HStack(spacing: 6) {
                Image(systemName: project.orchestration == "off" ? "pause.circle" : "arrow.triangle.branch")
                    .foregroundStyle(.secondary)
                Text(project.orchestrationLabel + (project.worktree ? " · 작업 트리" : ""))
                    .foregroundStyle(.secondary)
            }
            .font(.caption)
        }
    }

    private func row(_ title: String, _ ids: [String], symbol: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Label(title, systemImage: symbol).font(.caption.weight(.semibold)).frame(width: 74, alignment: .leading)
            Text(ids.isEmpty ? "—" : ids.map { dev.model($0)?.chipLabel ?? plainModelName($0) }.joined(separator: ", "))
                .font(.caption).foregroundStyle(.secondary).lineLimit(2)
        }
    }
}

/// Add or edit a project: name, repos, and which AI does which kind of work.
struct DevProjectEditorSheet: View {
    @Environment(DevStore.self) private var dev
    @Environment(\.dismiss) private var dismiss
    var existing: DevProject?
    var saved: (DevProject) -> Void

    @State private var name = ""
    @State private var host = "local"
    @State private var repos: [String] = []
    @State private var primaryRepo = ""
    @State private var repoSearch = ""
    @State private var coordinator = "claude:opus"
    @State private var ui: [String] = []
    @State private var backend: [String] = []
    @State private var review: [String] = []
    @State private var orchestration = "visible"
    @State private var worktree = true
    @State private var testCommand = ""
    @State private var notes = ""
    @State private var busy = false
    @State private var errorText: String?
    @State private var confirmDelete = false

    var body: some View {
        NavigationStack {
            Form {
                Section("프로젝트") {
                    TextField("이름 (예: 가지)", text: $name)
                    if dev.hosts.count > 1 {
                        Picker("맥", selection: $host) {
                            ForEach(dev.hosts) { h in Text(h.label + (h.online ? "" : " (오프라인)")).tag(h.id) }
                        }
                    }
                }
                Section {
                    TextField("레포 찾기", text: $repoSearch)
                    ForEach(hostRepos.prefix(12)) { r in
                        Button { toggleRepo(r.path) } label: {
                            HStack {
                                Image(systemName: repos.contains(r.path) ? "checkmark.circle.fill" : "circle")
                                    .foregroundStyle(repos.contains(r.path) ? Color.accentColor : .secondary)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(r.name)
                                    Text(shortPath(r.path)).font(.caption2).foregroundStyle(.secondary).lineLimit(1).truncationMode(.head)
                                }
                                Spacer()
                                if primaryRepo == r.path { Pill(text: "기본", tint: .accentColor) }
                            }
                        }
                        .buttonStyle(.plain)
                    }
                    if hostRepos.count > 12 {
                        Label("외 \(hostRepos.count - 12)개 더 있어요 — 검색으로 찾기", systemImage: "magnifyingglass")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    if repos.count > 1 {
                        Picker("기본 레포", selection: $primaryRepo) {
                            ForEach(repos, id: \.self) { Text(($0 as NSString).lastPathComponent).tag($0) }
                        }
                    }
                } header: {
                    Text("레포 (\(repos.count)개)")
                } footer: {
                    Text("프로젝트 세션은 기본 레포에서 시작하고, 하위 세션은 이 레포들 중 일에 맞는 곳에서 열려요.")
                }
                Section {
                    Picker("지휘 (프로젝트 세션)", selection: $coordinator) {
                        ForEach(dev.models.filter(DevProjectRules.canCoordinate)) { m in Text(m.chipLabel).tag(m.id) }
                    }
                    modelMenu("화면 개발", selection: $ui)
                    modelMenu("백엔드 개발", selection: $backend)
                    modelMenu("검토", selection: $review)
                } header: {
                    Text("일별 AI")
                } footer: {
                    Text("지휘 AI가 지시를 나눠 화면은 화면 AI에게, 백엔드는 백엔드 AI에게 하위 세션으로 맡기고, 다른 회사 AI가 검토해요. agy·API 모델은 지휘는 못 하고 하위 작업만 해요.")
                }
                Section("하위 세션") {
                    Picker("하위 세션", selection: $orchestration) {
                        Text("보이게").tag("visible")
                        Text("백그라운드").tag("background")
                        Text("끔").tag("off")
                    }
                    .pickerStyle(.segmented)
                    Toggle("작업 트리에서 작업 (main은 그대로)", isOn: $worktree)
                    TextField("테스트 명령 (선택, 예: pnpm test)", text: $testCommand).font(.callout.monospaced())
                    TextField("지휘 AI에게 줄 메모 (선택)", text: $notes, axis: .vertical).lineLimit(2...6)
                }
                if let reason = saveDisabledReason, !busy {
                    Section {
                        Label(reason, systemImage: "info.circle")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                if let errorText {
                    Section { Label(errorText, systemImage: "exclamationmark.triangle.fill").font(.caption).foregroundStyle(.orange) }
                }
                if existing != nil {
                    Section {
                        Button("프로젝트 삭제", role: .destructive) { confirmDelete = true }
                    } footer: {
                        Text("세션은 지워지지 않고 그대로 남아요.")
                    }
                }
            }
            .formStyle(.grouped)
            .navigationTitle(existing == nil ? "새 프로젝트" : "프로젝트 설정")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("취소") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("저장") { Task { await save() } }
                        .disabled(busy || saveDisabledReason != nil)
                }
            }
            .confirmationDialog("‘\(existing?.name ?? "")’ 프로젝트를 삭제할까요?", isPresented: $confirmDelete, titleVisibility: .visible) {
                Button("삭제", role: .destructive) {
                    Task {
                        if let id = existing?.id, await dev.deleteProject(id) { dismiss() } else { errorText = dev.error ?? "삭제하지 못했어요." }
                    }
                }
            }
            .onAppear(perform: load)
        }
        #if os(macOS)
        .frame(minWidth: 560, minHeight: 700)
        #endif
    }

    private var hostRepos: [DevRepo] {
        let list = dev.repos.filter { ($0.host ?? "server") == host }
        let q = repoSearch.trimmingCharacters(in: .whitespaces)
        let filtered = q.isEmpty ? list : list.filter { $0.name.localizedCaseInsensitiveContains(q) || $0.path.localizedCaseInsensitiveContains(q) }
        // picked ones first so they stay visible
        return filtered.sorted { (repos.contains($0.path) ? 0 : 1, $0.name) < (repos.contains($1.path) ? 0 : 1, $1.name) }
    }

    private func toggleRepo(_ path: String) {
        if let i = repos.firstIndex(of: path) {
            repos.remove(at: i)
            if primaryRepo == path { primaryRepo = repos.first ?? "" }
        } else {
            repos.append(path)
            if primaryRepo.isEmpty { primaryRepo = path }
        }
    }

    private func shortPath(_ p: String) -> String {
        p.replacingOccurrences(of: #"^/(Users|home)/[^/]+"#, with: "~", options: .regularExpression)
    }

    private func modelMenu(_ title: String, selection: Binding<[String]>) -> some View {
        Menu {
            ForEach(dev.models) { m in
                Button {
                    if let i = selection.wrappedValue.firstIndex(of: m.id) { selection.wrappedValue.remove(at: i) } else { selection.wrappedValue.append(m.id) }
                } label: {
                    if selection.wrappedValue.contains(m.id) { Label(m.chipLabel, systemImage: "checkmark") } else { Text(m.chipLabel) }
                }
            }
        } label: {
            HStack {
                Text(title).foregroundStyle(.primary)
                Spacer()
                Text(selection.wrappedValue.isEmpty ? "고르기" : selection.wrappedValue.map { dev.model($0)?.chipLabel ?? plainModelName($0) }.joined(separator: ", "))
                    .foregroundStyle(.secondary).lineLimit(1)
            }
        }
    }

    private var saveDisabledReason: String? {
        if name.trimmingCharacters(in: .whitespaces).isEmpty { return "프로젝트 이름을 입력해 주세요." }
        if repos.isEmpty { return "레포를 1개 이상 선택해 주세요." }
        if ui.isEmpty { return "화면 개발 AI를 1개 이상 선택해 주세요." }
        if backend.isEmpty { return "백엔드 개발 AI를 1개 이상 선택해 주세요." }
        return nil
    }

    private func load() {
        let ids = Set(dev.models.map(\.id))
        let firstModel = dev.models.first?.id
        let fallbackSecond = dev.models.dropFirst().first?.id ?? firstModel
        if let p = existing {
            name = p.name; host = p.host; repos = p.repos; primaryRepo = p.primaryRepo
            coordinator = p.roles.coordinator; ui = p.roles.ui; backend = p.roles.backend; review = p.roles.review
            orchestration = p.orchestration; worktree = p.worktree; testCommand = p.testCommand ?? ""; notes = p.notes ?? ""
            if !ids.contains(coordinator), let c = dev.models.first(where: DevProjectRules.canCoordinate) { coordinator = c.id }
        } else {
            if let h = dev.hosts.first(where: { $0.id == "local" && $0.online }) ?? dev.hosts.first(where: \.online) { host = h.id }
            func pick(_ wanted: [String]) -> [String] { wanted.filter(ids.contains) }
            ui = pick(["claude:opus"])
            if ui.isEmpty, let m = firstModel { ui = [m] }
            backend = pick(["opencode:opencode-go/deepseek-v4.1-flash", "agy:gemini-4-neon-high"])
            if backend.isEmpty, let m = fallbackSecond { backend = [m] }
            review = pick(["agy:gemini-4-neon-high", "opencode:opencode-go/deepseek-v4.1-flash", "claude:opus"])
            if review.isEmpty, let m = dev.models.first(where: { !ui.contains($0.id) })?.id ?? firstModel { review = [m] }
            if !ids.contains(coordinator), let c = dev.models.first(where: DevProjectRules.canCoordinate) { coordinator = c.id }
        }
    }

    private func save() async {
        busy = true
        errorText = nil
        let p = DevProject(
            id: existing?.id ?? "", name: name.trimmingCharacters(in: .whitespaces), aliases: existing?.aliases, host: host,
            folder: existing?.folder, repos: repos, primaryRepo: primaryRepo.isEmpty ? (repos.first ?? "") : primaryRepo,
            roles: .init(coordinator: coordinator, ui: ui, backend: backend, review: review),
            orchestration: orchestration, worktree: worktree,
            testCommand: testCommand.trimmingCharacters(in: .whitespaces).isEmpty ? nil : testCommand.trimmingCharacters(in: .whitespaces),
            notes: notes.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : notes,
            mainSessionId: existing?.mainSessionId
        )
        if let s = await dev.saveProject(p, isNew: existing == nil) {
            saved(s)
            dismiss()
        } else {
            errorText = dev.error ?? "저장하지 못했어요."
        }
        busy = false
    }
}
